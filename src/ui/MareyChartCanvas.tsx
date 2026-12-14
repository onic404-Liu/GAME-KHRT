import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type TouchEvent as ReactTouchEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import {
  SERVICE_END_SEC,
  SERVICE_START_SEC,
  type MareyTripTrace,
} from '../engine/types';
import { DAY_PERIODS, KMRT_NORTH_6_NETWORK } from '../data/network';
import { SCENARIOS } from '../data/scenarios';
import { useGameStore } from '../store/useGameStore';
import { formatSimTime } from './formatters';

interface TimeWindowPreset {
  id: string;
  label: string;
  startSec: number;
  endSec: number;
  concertOnly?: boolean;
}

const TIME_WINDOW_PRESETS: ReadonlyArray<TimeWindowPreset> = [
  {
    id: 'FULL_DAY',
    label: '全日 06:00–25:00',
    startSec: SERVICE_START_SEC, // 05:50 so 06:00 departures have clean left margin
    endSec: SERVICE_END_SEC,     // 25:00
  },
  {
    id: 'AM_PEAK',
    label: '早尖峰 06:45–09:30',
    startSec: 6 * 3600 + 45 * 60,
    endSec: 9 * 3600 + 30 * 60,
  },
  {
    id: 'PM_PEAK',
    label: '晚尖峰 16:15–19:45',
    startSec: 16 * 3600 + 15 * 60,
    endSec: 19 * 3600 + 45 * 60,
  },
  {
    id: 'CONCERT_DISPERSAL',
    label: '世運散場 20:30–23:45',
    startSec: 20 * 3600 + 30 * 60,
    endSec: 23 * 3600 + 45 * 60,
  },
];

type ServiceFilter = 'ALL' | 'FULL' | 'SHORT_TURN' | 'STAGED_EXTRA';

const MIN_WINDOW_SPAN_SEC = 20 * 60; // 20 min max zoom-in
const MAX_WINDOW_SPAN_SEC = SERVICE_END_SEC - SERVICE_START_SEC; // 19h 10m full day
const MAX_STATION_KM = 20.8;

interface HoveredTraceInfo {
  tripId: string;
  trainUnitId: string;
  serviceType: MareyTripTrace['serviceType'];
  direction: MareyTripTrace['direction'];
  timeSec: number;
  kmPosition: number;
  loadRatio: number;
  isDeadhead: boolean;
  canvasX: number;
  canvasY: number;
}

function getStrokeColorForLoad(loadRatio: number, isDeadhead: boolean): string {
  if (isDeadhead) return '#22d3ee'; // cyan-400
  if (loadRatio > 1.0) return '#fb7185'; // rose-400/500 crush load
  if (loadRatio >= 0.7) return '#fbbf24'; // amber-400 crowded
  return '#34d399'; // emerald-400 comfortable
}

function clampViewWindow(startSec: number, spanSec: number): [number, number] {
  const clampedSpan = Math.max(
    MIN_WINDOW_SPAN_SEC,
    Math.min(MAX_WINDOW_SPAN_SEC, spanSec),
  );
  const maxStart = SERVICE_END_SEC - clampedSpan;
  const clampedStart = Math.max(SERVICE_START_SEC, Math.min(maxStart, startSec));
  return [clampedStart, clampedStart + clampedSpan];
}

function chooseTimeStepSec(spanSec: number): { majorSec: number; minorSec: number } {
  if (spanSec > 10 * 3600) {
    return { majorSec: 3600, minorSec: 1800 }; // 1h / 30m
  }
  if (spanSec > 4.5 * 3600) {
    return { majorSec: 1800, minorSec: 600 }; // 30m / 10m
  }
  if (spanSec > 1.8 * 3600) {
    return { majorSec: 900, minorSec: 300 }; // 15m / 5m
  }
  return { majorSec: 300, minorSec: 60 }; // 5m / 1m
}

export interface MareyChartCanvasProps {
  showInlinePreview?: boolean;
}

export function MareyChartCanvas({ showInlinePreview = true }: MareyChartCanvasProps) {
  const scenarioId = useGameStore((s) => s.scenarioId);
  const report = useGameStore((s) => s.report);
  const validation = useGameStore((s) => s.validation);
  const stagingUi = useGameStore((s) => s.stagingUi);
  const currentTimeSec = useGameStore((s) => s.currentTimeSec);
  const isMareyOpen = useGameStore((s) => s.isMareyOpen);
  const setMareyOpen = useGameStore((s) => s.setMareyOpen);
  const scrubToTime = useGameStore((s) => s.scrubToTime);

  const scenario = SCENARIOS[scenarioId];
  const concertEvent = scenario.events[0] ?? null;

  // Interactive viewport state for full-screen Marey modal
  const [viewWindow, setViewWindow] = useState<[number, number]>([
    SERVICE_START_SEC,
    SERVICE_END_SEC,
  ]);
  const [activePresetId, setActivePresetId] = useState<string>('FULL_DAY');
  const [serviceFilter, setServiceFilter] = useState<ServiceFilter>('ALL');
  const [followPlayhead, setFollowPlayhead] = useState<boolean>(false);
  const [hoveredInfo, setHoveredInfo] = useState<HoveredTraceInfo | null>(null);

  // Canvas & container refs
  const modalContainerRef = useRef<HTMLDivElement | null>(null);
  const modalCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [modalSize, setModalSize] = useState<{ width: number; height: number }>({
    width: 960,
    height: 520,
  });

  const miniContainerRef = useRef<HTMLDivElement | null>(null);
  const miniCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [miniSize, setMiniSize] = useState<{ width: number; height: number }>({
    width: 480,
    height: 176,
  });

  // Pointer / touch pan & pinch tracking
  const dragStateRef = useRef<{
    isDragging: boolean;
    startX: number;
    startViewStart: number;
    movedPx: number;
    pinchInitialDist: number | null;
    pinchInitialSpan: number;
    pinchCenterSec: number;
  }>({
    isDragging: false,
    startX: 0,
    startViewStart: SERVICE_START_SEC,
    movedPx: 0,
    pinchInitialDist: null,
    pinchInitialSpan: MAX_WINDOW_SPAN_SEC,
    pinchCenterSec: SERVICE_START_SEC,
  });

  const [viewStartSec, viewEndSec] = viewWindow;
  const viewSpanSec = viewEndSec - viewStartSec;

  // Determine maximum km across traces (in case North Depot R24 deadhead exceeds 20.8 km)
  const maxPlotKm = useMemo(() => {
    let maxKm = MAX_STATION_KM;
    const traces = report?.mareyTraces ?? [];
    for (const tr of traces) {
      for (const pt of tr.points) {
        if (pt.kmPosition > maxKm) {
          maxKm = pt.kmPosition;
        }
      }
    }
    return Math.max(21.4, Math.min(27.5, maxKm + 0.6));
  }, [report]);

  // Trip counts by serviceType
  const traceCounts = useMemo(() => {
    const traces = report?.mareyTraces ?? [];
    let full = 0;
    let shortTurn = 0;
    let staged = 0;
    for (const t of traces) {
      if (t.serviceType === 'FULL') full++;
      else if (t.serviceType === 'SHORT_TURN') shortTurn++;
      else if (t.serviceType === 'STAGED_EXTRA') staged++;
    }
    return { total: traces.length, full, shortTurn, staged };
  }, [report]);

  // Esc key closes full-screen Marey modal
  useEffect(() => {
    if (!isMareyOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMareyOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isMareyOpen, setMareyOpen]);

  // Follow playhead when enabled and zoomed in
  useEffect(() => {
    if (!isMareyOpen || !followPlayhead) return;
    setViewWindow(([curStart, curEnd]) => {
      const span = curEnd - curStart;
      if (span >= MAX_WINDOW_SPAN_SEC - 60) return [curStart, curEnd];
      if (currentTimeSec < curStart + span * 0.15 || currentTimeSec > curEnd - span * 0.15) {
        return clampViewWindow(currentTimeSec - span * 0.35, span);
      }
      return [curStart, curEnd];
    });
  }, [currentTimeSec, followPlayhead, isMareyOpen]);

  // Observe full-screen modal canvas container size
  useEffect(() => {
    if (!isMareyOpen) return;
    const el = modalContainerRef.current;
    if (!el) return;
    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setModalSize({
          width: Math.floor(rect.width),
          height: Math.floor(rect.height),
        });
      }
    };
    updateSize();
    const observer = new ResizeObserver(updateSize);
    observer.observe(el);
    return () => observer.disconnect();
  }, [isMareyOpen]);

  // Observe inline mini preview canvas container size
  useEffect(() => {
    if (!showInlinePreview) return;
    const el = miniContainerRef.current;
    if (!el) return;
    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setMiniSize({
          width: Math.floor(rect.width),
          height: Math.floor(rect.height),
        });
      }
    };
    updateSize();
    const observer = new ResizeObserver(updateSize);
    observer.observe(el);
    return () => observer.disconnect();
  }, [showInlinePreview]);

  const applyTimePreset = useCallback((preset: TimeWindowPreset) => {
    setFollowPlayhead(false);
    setActivePresetId(preset.id);
    setViewWindow(clampViewWindow(preset.startSec, preset.endSec - preset.startSec));
  }, []);

  const zoomByFactor = useCallback(
    (factor: number, anchorTimeSec?: number) => {
      setFollowPlayhead(false);
      setActivePresetId('CUSTOM');
      setViewWindow(([curStart, curEnd]) => {
        const curSpan = curEnd - curStart;
        const nextSpan = Math.max(
          MIN_WINDOW_SPAN_SEC,
          Math.min(MAX_WINDOW_SPAN_SEC, curSpan * factor),
        );
        const pivot =
          anchorTimeSec !== undefined ? anchorTimeSec : curStart + curSpan * 0.5;
        const ratio = curSpan > 0 ? (pivot - curStart) / curSpan : 0.5;
        const nextStart = pivot - ratio * nextSpan;
        return clampViewWindow(nextStart, nextSpan);
      });
    },
    [],
  );

  // Core Canvas 2D drawing routine shared between modal & inline preview
  const drawMareyToCanvas = useCallback(
    (
      canvas: HTMLCanvasElement,
      width: number,
      height: number,
      startSec: number,
      endSec: number,
      compact: boolean,
      hoveredTripId: string | null,
    ) => {
      const dpr = Math.min(window.devicePixelRatio || 1, 3);
      const targetW = Math.max(1, Math.floor(width * dpr));
      const targetH = Math.max(1, Math.floor(height * dpr));
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      ctx.save();
      ctx.scale(dpr, dpr);

      // Background
      ctx.fillStyle = '#020617'; // slate-950
      ctx.fillRect(0, 0, width, height);

      const padLeft = compact ? 52 : width < 640 ? 96 : 148;
      const padRight = compact ? 12 : 22;
      const padTop = compact ? 14 : 28;
      const padBottom = compact ? 22 : 38;

      const plotW = Math.max(40, width - padLeft - padRight);
      const plotH = Math.max(40, height - padTop - padBottom);
      const spanSec = Math.max(60, endSec - startSec);

      const timeToX = (sec: number) => padLeft + ((sec - startSec) / spanSec) * plotW;
      // North (RK1 20.8 km + depot headroom) at top, South (R10 0.0 km) at bottom
      const kmToY = (km: number) =>
        padTop + ((maxPlotKm - km) / Math.max(1, maxPlotKm)) * plotH;

      // 1. Shaded operational period bands (AM Peak, PM Peak, Concert Dispersal)
      ctx.save();
      ctx.beginPath();
      ctx.rect(padLeft, padTop, plotW, plotH);
      ctx.clip();

      for (const period of DAY_PERIODS) {
        if (!period.isPeak) continue;
        const x0 = Math.max(padLeft, timeToX(period.startSec));
        const x1 = Math.min(padLeft + plotW, timeToX(period.endSec));
        if (x1 > x0) {
          ctx.fillStyle = 'rgba(245, 158, 11, 0.07)'; // amber peak tint
          ctx.fillRect(x0, padTop, x1 - x0, plotH);
          if (!compact && x1 - x0 > 44) {
            ctx.fillStyle = 'rgba(251, 191, 36, 0.65)';
            ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
            ctx.fillText(`${period.label} (1.4x)`, x0 + 5, padTop + 13);
          }
        }
      }

      // Highlight R17 Concert Dispersal Gold 70m Window (21:30 .. 22:40) if concert exists
      if (concertEvent) {
        const dispStart = concertEvent.dispersalStartSec;
        const goldEnd = dispStart + concertEvent.goldClearMin * 60;
        const x0 = Math.max(padLeft, timeToX(dispStart));
        const x1 = Math.min(padLeft + plotW, timeToX(goldEnd));
        if (x1 > x0) {
          ctx.fillStyle = 'rgba(244, 63, 94, 0.10)';
          ctx.fillRect(x0, padTop, x1 - x0, plotH);
          if (!compact && x1 - x0 > 50) {
            ctx.fillStyle = 'rgba(251, 113, 133, 0.85)';
            ctx.font = '700 10px ui-monospace, SFMono-Regular, Menlo, monospace';
            ctx.fillText('R17 散場金牌窗 (≤70m)', x0 + 5, padTop + 25);
          }
        }
      }

      // Highlight R19 Pocket Track Staging Window if trains are staged there
      if (stagingUi.R19_POCKET.stagedCount > 0) {
        const stStart = stagingUi.R19_POCKET.stagingWindowStartSec;
        const stEnd = stagingUi.R19_POCKET.releaseTimeSec;
        const x0 = Math.max(padLeft, timeToX(stStart));
        const x1 = Math.min(padLeft + plotW, timeToX(stEnd));
        const yR19 = kmToY(12.3);
        if (x1 > x0) {
          ctx.fillStyle =
            stagingUi.R19_POCKET.stagedCount >= 2
              ? 'rgba(244, 63, 94, 0.22)'
              : 'rgba(251, 191, 36, 0.18)';
          ctx.fillRect(x0, yR19 - 7, x1 - x0, 14);
          if (!compact && x1 - x0 > 36) {
            ctx.fillStyle = '#fde68a';
            ctx.font = '600 9px ui-monospace, SFMono-Regular, Menlo, monospace';
            ctx.fillText(`R19藏${stagingUi.R19_POCKET.stagedCount}列`, x0 + 3, yR19 - 9);
          }
        }
      }

      // 2. Vertical Time Gridlines
      const { majorSec, minorSec } = chooseTimeStepSec(spanSec);
      const firstMinor = Math.ceil(startSec / minorSec) * minorSec;
      for (let t = firstMinor; t <= endSec; t += minorSec) {
        const x = timeToX(t);
        const isMajor = t % majorSec === 0;
        ctx.beginPath();
        ctx.moveTo(x, padTop);
        ctx.lineTo(x, padTop + plotH);
        ctx.strokeStyle = isMajor ? 'rgba(51, 65, 85, 0.72)' : 'rgba(30, 41, 59, 0.48)';
        ctx.lineWidth = isMajor ? 1 : 0.6;
        ctx.stroke();
      }

      // 3. Horizontal Station Guide Lines (R10 .. RK1)
      for (const st of KMRT_NORTH_6_NETWORK.stations) {
        const y = kmToY(st.kmFromOrigin);
        ctx.beginPath();
        ctx.moveTo(padLeft, y);
        ctx.lineTo(padLeft + plotW, y);
        const isKeyNode =
          st.stationId === 'R19' ||
          st.stationId === 'R17' ||
          st.stationId === 'R10' ||
          st.stationId === 'RK1';
        ctx.strokeStyle =
          st.stationId === 'R17' && concertEvent
            ? 'rgba(251, 113, 133, 0.45)'
            : st.stationId === 'R19'
              ? 'rgba(251, 191, 36, 0.38)'
              : isKeyNode
                ? 'rgba(71, 85, 105, 0.75)'
                : 'rgba(51, 65, 85, 0.55)';
        ctx.lineWidth = isKeyNode ? 1.1 : 0.8;
        if (st.stationId === 'R19') {
          ctx.setLineDash([4, 3]);
        } else {
          ctx.setLineDash([]);
        }
        ctx.stroke();
      }
      ctx.setLineDash([]);

      // 4. Plot every MareyTripTrace from report.mareyTraces
      const traces = report?.mareyTraces ?? [];
      for (const trace of traces) {
        if (!compact && serviceFilter !== 'ALL' && trace.serviceType !== serviceFilter) {
          continue;
        }
        const pts = trace.points;
        if (pts.length < 2) continue;

        // Fast viewport time culling
        const firstT = pts[0].timeSec;
        const lastT = pts[pts.length - 1].timeSec;
        if (lastT < startSec || firstT > endSec) continue;

        const isHovered = hoveredTripId === trace.tripId;
        const baseWidth = compact
          ? 1.05
          : isHovered
            ? 3.2
            : trace.serviceType === 'STAGED_EXTRA'
              ? 2.2
              : 1.55;

        for (let i = 0; i < pts.length - 1; i++) {
          const p0 = pts[i];
          const p1 = pts[i + 1];
          if (p1.timeSec < startSec || p0.timeSec > endSec) continue;

          // Skip implausible teleport jumps (> 1800s gap in one segment)
          if (p1.timeSec - p0.timeSec > 1800) continue;

          const x0 = timeToX(p0.timeSec);
          const y0 = kmToY(p0.kmPosition);
          const x1 = timeToX(p1.timeSec);
          const y1 = kmToY(p1.kmPosition);

          const deadheadSeg = p0.isDeadhead || p1.isDeadhead;
          const segLoad = Math.max(p0.loadRatio, p1.loadRatio);

          ctx.beginPath();
          ctx.moveTo(x0, y0);
          ctx.lineTo(x1, y1);
          ctx.strokeStyle = getStrokeColorForLoad(segLoad, deadheadSeg);
          ctx.lineWidth = baseWidth;
          ctx.globalAlpha =
            hoveredTripId && !isHovered ? 0.25 : deadheadSeg ? 0.9 : 0.92;

          if (deadheadSeg) {
            ctx.setLineDash(compact ? [3, 3] : [5, 4]);
          } else {
            ctx.setLineDash([]);
          }
          ctx.stroke();
        }
      }
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;

      // 5. Playhead Cursor at currentTimeSec
      if (currentTimeSec >= startSec && currentTimeSec <= endSec) {
        const px = timeToX(currentTimeSec);
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(px, padTop);
        ctx.lineTo(px, padTop + plotH);
        ctx.strokeStyle = '#f8fafc';
        ctx.lineWidth = compact ? 1.5 : 2;
        ctx.shadowColor = '#38bdf8';
        ctx.shadowBlur = 8;
        ctx.stroke();
        ctx.restore();

        if (!compact) {
          const badgeText = formatSimTime(currentTimeSec, false);
          ctx.font = '700 10px ui-monospace, SFMono-Regular, Menlo, monospace';
          const tw = ctx.measureText(badgeText).width + 10;
          const bx = Math.max(padLeft, Math.min(padLeft + plotW - tw, px - tw / 2));
          ctx.fillStyle = '#0ea5e9';
          ctx.fillRect(bx, 4, tw, 17);
          ctx.fillStyle = '#020617';
          ctx.fillText(badgeText, bx + 5, 16);
        }
      }

      ctx.restore(); // end plot clip

      // Plot frame border
      ctx.strokeStyle = '#1e293b';
      ctx.lineWidth = 1;
      ctx.strokeRect(padLeft, padTop, plotW, plotH);

      // 6. Y-axis Station Labels (R10 .. RK1)
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'right';
      for (const st of KMRT_NORTH_6_NETWORK.stations) {
        const y = kmToY(st.kmFromOrigin);
        if (compact) {
          ctx.font = '700 10px ui-monospace, SFMono-Regular, Menlo, monospace';
          ctx.fillStyle =
            st.stationId === 'R17' && concertEvent
              ? '#fda4af'
              : st.stationId === 'R19'
                ? '#fcd34d'
                : '#cbd5e1';
          ctx.fillText(st.stationId, padLeft - 6, y);
        } else {
          const label =
            width < 640
              ? `${st.stationId} ${st.kmFromOrigin.toFixed(1)}k`
              : `${st.stationId} ${st.name} (${st.kmFromOrigin.toFixed(1)}km)`;
          ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
          ctx.fillStyle =
            st.stationId === 'R17' && concertEvent
              ? '#fda4af'
              : st.stationId === 'R19'
                ? '#fcd34d'
                : '#e2e8f0';
          ctx.fillText(label, padLeft - 8, y);
        }
      }

      // 7. X-axis Time Labels
      ctx.textBaseline = 'top';
      ctx.textAlign = 'center';
      ctx.font = compact
        ? '600 9px ui-monospace, SFMono-Regular, Menlo, monospace'
        : '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.fillStyle = '#94a3b8';

      const labelStep = compact ? 3 * 3600 : majorSec;
      const firstLabel = Math.ceil(startSec / labelStep) * labelStep;
      for (let t = firstLabel; t <= endSec; t += labelStep) {
        const x = timeToX(t);
        if (x < padLeft + 16 || x > padLeft + plotW - 16) continue;
        ctx.fillText(formatSimTime(t, false), x, padTop + plotH + (compact ? 5 : 8));
      }

      ctx.restore();
    },
    [
      concertEvent,
      currentTimeSec,
      maxPlotKm,
      report,
      serviceFilter,
      stagingUi.R19_POCKET.releaseTimeSec,
      stagingUi.R19_POCKET.stagedCount,
      stagingUi.R19_POCKET.stagingWindowStartSec,
    ],
  );

  // Redraw full-screen modal canvas
  useEffect(() => {
    if (!isMareyOpen || !modalCanvasRef.current) return;
    drawMareyToCanvas(
      modalCanvasRef.current,
      modalSize.width,
      modalSize.height,
      viewStartSec,
      viewEndSec,
      false,
      hoveredInfo?.tripId ?? null,
    );
  }, [
    drawMareyToCanvas,
    hoveredInfo?.tripId,
    isMareyOpen,
    modalSize.height,
    modalSize.width,
    viewEndSec,
    viewStartSec,
  ]);

  // Redraw inline compact preview canvas
  useEffect(() => {
    if (!showInlinePreview || !miniCanvasRef.current) return;
    drawMareyToCanvas(
      miniCanvasRef.current,
      miniSize.width,
      miniSize.height,
      SERVICE_START_SEC,
      SERVICE_END_SEC,
      true,
      null,
    );
  }, [drawMareyToCanvas, miniSize.height, miniSize.width, showInlinePreview]);

  // Helper to convert modal canvas clientX/clientY to (timeSec, km)
  const getModalPlotMetrics = useCallback(() => {
    const width = modalSize.width;
    const height = modalSize.height;
    const padLeft = width < 640 ? 96 : 148;
    const padRight = 22;
    const padTop = 28;
    const padBottom = 38;
    const plotW = Math.max(40, width - padLeft - padRight);
    const plotH = Math.max(40, height - padTop - padBottom);
    return { width, height, padLeft, padTop, plotW, plotH };
  }, [modalSize.height, modalSize.width]);

  // Mouse wheel zoom & horizontal pan on modal canvas
  const handleWheel = (e: ReactWheelEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    const localX = e.clientX - rect.left;
    const { padLeft, plotW } = getModalPlotMetrics();

    if (Math.abs(e.deltaX) > Math.abs(e.deltaY) && !e.ctrlKey && !e.metaKey) {
      // Horizontal trackpad pan
      setFollowPlayhead(false);
      setActivePresetId('CUSTOM');
      const secPerPx = viewSpanSec / plotW;
      setViewWindow(([s, end]) => clampViewWindow(s + e.deltaX * secPerPx, end - s));
      return;
    }

    // Wheel zoom centered at cursor X
    const ratio = Math.max(0, Math.min(1, (localX - padLeft) / plotW));
    const anchorSec = viewStartSec + ratio * viewSpanSec;
    const zoomFactor = e.deltaY < 0 ? 0.78 : 1.28;
    zoomByFactor(zoomFactor, anchorSec);
  };

  const handleMouseDown = (e: ReactMouseEvent<HTMLCanvasElement>) => {
    dragStateRef.current.isDragging = true;
    dragStateRef.current.startX = e.clientX;
    dragStateRef.current.startViewStart = viewStartSec;
    dragStateRef.current.movedPx = 0;
  };

  const findNearestTraceAtPoint = useCallback(
    (localX: number, localY: number): HoveredTraceInfo | null => {
      const traces = report?.mareyTraces;
      if (!traces || traces.length === 0) return null;

      const { padLeft, padTop, plotW, plotH } = getModalPlotMetrics();
      if (
        localX < padLeft ||
        localX > padLeft + plotW ||
        localY < padTop ||
        localY > padTop + plotH
      ) {
        return null;
      }

      const spanSec = Math.max(60, viewEndSec - viewStartSec);
      const timeToX = (sec: number) => padLeft + ((sec - viewStartSec) / spanSec) * plotW;
      const kmToY = (km: number) =>
        padTop + ((maxPlotKm - km) / Math.max(1, maxPlotKm)) * plotH;

      let bestDistSq = 14 * 14; // 14px snap radius
      let bestMatch: HoveredTraceInfo | null = null;

      for (const tr of traces) {
        if (serviceFilter !== 'ALL' && tr.serviceType !== serviceFilter) continue;
        const pts = tr.points;
        if (pts.length < 2) continue;
        if (pts[pts.length - 1].timeSec < viewStartSec || pts[0].timeSec > viewEndSec) {
          continue;
        }

        for (let i = 0; i < pts.length - 1; i++) {
          const p0 = pts[i];
          const p1 = pts[i + 1];
          if (p1.timeSec < viewStartSec || p0.timeSec > viewEndSec) continue;

          const x0 = timeToX(p0.timeSec);
          const y0 = kmToY(p0.kmPosition);
          const x1 = timeToX(p1.timeSec);
          const y1 = kmToY(p1.kmPosition);

          const dx = x1 - x0;
          const dy = y1 - y0;
          const lenSq = dx * dx + dy * dy;
          const t =
            lenSq > 0
              ? Math.max(0, Math.min(1, ((localX - x0) * dx + (localY - y0) * dy) / lenSq))
              : 0;
          const projX = x0 + t * dx;
          const projY = y0 + t * dy;
          const distSq = (localX - projX) ** 2 + (localY - projY) ** 2;

          if (distSq < bestDistSq) {
            bestDistSq = distSq;
            bestMatch = {
              tripId: tr.tripId,
              trainUnitId: tr.trainUnitId,
              serviceType: tr.serviceType,
              direction: tr.direction,
              timeSec: p0.timeSec + t * (p1.timeSec - p0.timeSec),
              kmPosition: p0.kmPosition + t * (p1.kmPosition - p0.kmPosition),
              loadRatio: Math.max(p0.loadRatio, p1.loadRatio),
              isDeadhead: p0.isDeadhead || p1.isDeadhead,
              canvasX: localX,
              canvasY: localY,
            };
          }
        }
      }

      return bestMatch;
    },
    [getModalPlotMetrics, maxPlotKm, report?.mareyTraces, serviceFilter, viewEndSec, viewStartSec],
  );

  const handleMouseMove = (e: ReactMouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const localX = e.clientX - rect.left;
    const localY = e.clientY - rect.top;

    if (dragStateRef.current.isDragging) {
      const deltaPx = e.clientX - dragStateRef.current.startX;
      dragStateRef.current.movedPx = Math.max(
        dragStateRef.current.movedPx,
        Math.abs(deltaPx),
      );
      if (Math.abs(deltaPx) > 3) {
        setFollowPlayhead(false);
        setActivePresetId('CUSTOM');
        const { plotW } = getModalPlotMetrics();
        const secPerPx = viewSpanSec / plotW;
        const nextStart = dragStateRef.current.startViewStart - deltaPx * secPerPx;
        setViewWindow(clampViewWindow(nextStart, viewSpanSec));
      }
      return;
    }

    setHoveredInfo(findNearestTraceAtPoint(localX, localY));
  };

  const handleMouseUp = (e: ReactMouseEvent<HTMLCanvasElement>) => {
    const wasDragging = dragStateRef.current.isDragging;
    const moved = dragStateRef.current.movedPx;
    dragStateRef.current.isDragging = false;

    // Click without drag => scrub simulation clock to clicked X-axis time!
    if (wasDragging && moved <= 5) {
      const rect = e.currentTarget.getBoundingClientRect();
      const localX = e.clientX - rect.left;
      const { padLeft, plotW } = getModalPlotMetrics();
      if (localX >= padLeft && localX <= padLeft + plotW) {
        const ratio = (localX - padLeft) / plotW;
        scrubToTime(viewStartSec + ratio * viewSpanSec);
      }
    }
  };

  // Touch pan (1-finger) & pinch-zoom (2-finger) support
  const handleTouchStart = (e: ReactTouchEvent<HTMLCanvasElement>) => {
    if (e.touches.length === 1) {
      dragStateRef.current.isDragging = true;
      dragStateRef.current.startX = e.touches[0].clientX;
      dragStateRef.current.startViewStart = viewStartSec;
      dragStateRef.current.movedPx = 0;
      dragStateRef.current.pinchInitialDist = null;
    } else if (e.touches.length === 2) {
      dragStateRef.current.isDragging = false;
      const dx = e.touches[1].clientX - e.touches[0].clientX;
      const dy = e.touches[1].clientY - e.touches[0].clientY;
      dragStateRef.current.pinchInitialDist = Math.hypot(dx, dy);
      dragStateRef.current.pinchInitialSpan = viewSpanSec;

      const rect = e.currentTarget.getBoundingClientRect();
      const midX = (e.touches[0].clientX + e.touches[1].clientX) / 2 - rect.left;
      const { padLeft, plotW } = getModalPlotMetrics();
      const ratio = Math.max(0, Math.min(1, (midX - padLeft) / plotW));
      dragStateRef.current.pinchCenterSec = viewStartSec + ratio * viewSpanSec;
    }
  };

  const handleTouchMove = (e: ReactTouchEvent<HTMLCanvasElement>) => {
    if (e.touches.length === 2 && dragStateRef.current.pinchInitialDist) {
      const dx = e.touches[1].clientX - e.touches[0].clientX;
      const dy = e.touches[1].clientY - e.touches[0].clientY;
      const dist = Math.max(12, Math.hypot(dx, dy));
      const scale = dragStateRef.current.pinchInitialDist / dist;
      const nextSpan = Math.max(
        MIN_WINDOW_SPAN_SEC,
        Math.min(MAX_WINDOW_SPAN_SEC, dragStateRef.current.pinchInitialSpan * scale),
      );
      setFollowPlayhead(false);
      setActivePresetId('CUSTOM');
      const nextStart = dragStateRef.current.pinchCenterSec - nextSpan * 0.5;
      setViewWindow(clampViewWindow(nextStart, nextSpan));
      return;
    }

    if (e.touches.length === 1 && dragStateRef.current.isDragging) {
      const deltaPx = e.touches[0].clientX - dragStateRef.current.startX;
      dragStateRef.current.movedPx = Math.max(
        dragStateRef.current.movedPx,
        Math.abs(deltaPx),
      );
      if (Math.abs(deltaPx) > 3) {
        setFollowPlayhead(false);
        setActivePresetId('CUSTOM');
        const { plotW } = getModalPlotMetrics();
        const secPerPx = viewSpanSec / plotW;
        const nextStart = dragStateRef.current.startViewStart - deltaPx * secPerPx;
        setViewWindow(clampViewWindow(nextStart, viewSpanSec));
      }
    }
  };

  const handleTouchEnd = (e: ReactTouchEvent<HTMLCanvasElement>) => {
    if (
      dragStateRef.current.isDragging &&
      dragStateRef.current.movedPx <= 6 &&
      e.changedTouches.length === 1
    ) {
      const rect = e.currentTarget.getBoundingClientRect();
      const localX = e.changedTouches[0].clientX - rect.left;
      const localY = e.changedTouches[0].clientY - rect.top;
      const hit = findNearestTraceAtPoint(localX, localY);
      setHoveredInfo(hit);
      const { padLeft, plotW } = getModalPlotMetrics();
      if (localX >= padLeft && localX <= padLeft + plotW) {
        scrubToTime(viewStartSec + ((localX - padLeft) / plotW) * viewSpanSec);
      }
    }
    dragStateRef.current.isDragging = false;
    dragStateRef.current.pinchInitialDist = null;
  };

  const handleMiniPreviewClick = (e: ReactMouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const localX = e.clientX - rect.left;
    const padLeft = 52;
    const padRight = 12;
    const plotW = Math.max(40, miniSize.width - padLeft - padRight);
    if (localX >= padLeft && localX <= padLeft + plotW) {
      const ratio = (localX - padLeft) / plotW;
      scrubToTime(SERVICE_START_SEC + ratio * MAX_WINDOW_SPAN_SEC);
    }
  };

  const maxPanStartSec = Math.max(SERVICE_START_SEC, SERVICE_END_SEC - viewSpanSec);
  const canPan = viewSpanSec < MAX_WINDOW_SPAN_SEC - 30;

  return (
    <>
      {/* Inline Compact Marey Preview & Quick-Open Card */}
      {showInlinePreview && (
        <section className="rounded-2xl bg-slate-900/85 border border-slate-800 p-3.5 space-y-2.5 shadow-lg">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-bold tracking-wide text-slate-100 flex items-center gap-2">
                <span>📈 列車運行圖即時縮覽 (Marey Chart)</span>
                <span className="text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded bg-slate-800 text-amber-300 border border-slate-700">
                  共 {traceCounts.total} 趟車次
                </span>
              </h2>
              <p className="text-[11px] text-slate-400 font-mono tabular-nums">
                全程 {traceCounts.full} 趟 · 區間 {traceCounts.shortTurn} 趟 · 散場預藏加班{' '}
                {traceCounts.staged} 趟（點擊圖面可跳轉時刻）
              </p>
            </div>

            <button
              type="button"
              onClick={() => setMareyOpen(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-400/40 text-xs font-semibold transition cursor-pointer"
            >
              <span>🔍 展開全螢幕診斷室</span>
            </button>
          </div>

          <div
            ref={miniContainerRef}
            className="relative w-full h-44 rounded-xl overflow-hidden border border-slate-800 bg-slate-950"
          >
            <canvas
              ref={miniCanvasRef}
              onClick={handleMiniPreviewClick}
              className="block w-full h-full cursor-crosshair"
              aria-label="全日列車運行圖縮覽"
            />
            {!validation.isValid && (
              <div className="absolute top-2 right-2 px-2 py-0.5 rounded bg-rose-950/90 border border-rose-500/60 text-[10px] font-mono text-rose-200">
                ⚠️ 目前排班有衝突（顯示前一合法運行圖）
              </div>
            )}
          </div>
        </section>
      )}

      {/* Full-Screen / Landscape-Friendly Interactive Marey Chart Modal */}
      {isMareyOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="全螢幕列車運行圖診斷室 (Marey Chart)"
          className="fixed inset-0 z-50 bg-slate-950/95 backdrop-blur-md flex flex-col p-2.5 sm:p-4"
        >
          {/* Top Modal Header & Zoom / Filter Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-slate-800">
            <div className="flex items-center gap-2.5 flex-wrap">
              <h2 className="text-sm sm:text-base font-bold text-slate-100 flex items-center gap-2">
                <span>📈 港都行控運行圖診斷室 (Marey Chart)</span>
                <span className="text-[11px] font-mono tabular-nums px-2 py-0.5 rounded bg-slate-800 text-amber-300 border border-slate-700">
                  {formatSimTime(viewStartSec, false)}–{formatSimTime(viewEndSec, false)}
                </span>
              </h2>

              {/* Load Ratio Color Legend */}
              <div className="hidden md:flex items-center gap-2.5 text-[11px] font-mono text-slate-300 pl-2 border-l border-slate-800">
                <span className="inline-flex items-center gap-1">
                  <i className="w-3 h-0.5 bg-emerald-400 inline-block" /> &lt;70% 舒適
                </span>
                <span className="inline-flex items-center gap-1">
                  <i className="w-3 h-0.5 bg-amber-400 inline-block" /> 70–100% 擁擠
                </span>
                <span className="inline-flex items-center gap-1">
                  <i className="w-3 h-0.5 bg-rose-400 inline-block" /> &gt;100% 擠爆
                </span>
                <span className="inline-flex items-center gap-1 text-cyan-300">
                  <i className="w-3 h-0.5 border-t-2 border-dashed border-cyan-400 inline-block" /> 空車迴送
                </span>
              </div>
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => zoomByFactor(0.7)}
                className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-xs font-mono cursor-pointer"
                title="放大時間軸"
              >
                ＋放大
              </button>
              <button
                type="button"
                onClick={() => zoomByFactor(1.4)}
                className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-xs font-mono cursor-pointer"
                title="縮小時間軸"
              >
                －縮小
              </button>
              <button
                type="button"
                onClick={() => setFollowPlayhead((v) => !v)}
                className={`px-2.5 py-1 rounded-lg border text-xs font-mono cursor-pointer transition ${
                  followPlayhead
                    ? 'bg-sky-500/20 text-sky-300 border-sky-400/60'
                    : 'bg-slate-900 text-slate-400 border-slate-800 hover:border-slate-700'
                }`}
              >
                🎯 跟隨游標
              </button>
              <button
                type="button"
                onClick={() => setMareyOpen(false)}
                className="px-3 py-1 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 text-rose-200 border border-rose-400/50 text-xs font-bold cursor-pointer"
              >
                ✕ 關閉 (Esc)
              </button>
            </div>
          </div>

          {/* Time Window Presets & Service Type Filters */}
          <div className="flex flex-wrap items-center justify-between gap-2 py-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-slate-400 font-semibold mr-0.5">時段視窗：</span>
              {TIME_WINDOW_PRESETS.map((preset) => {
                const active = activePresetId === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => applyTimePreset(preset)}
                    className={`px-2.5 py-1 rounded-lg text-xs font-mono border transition cursor-pointer ${
                      active
                        ? 'bg-amber-400 text-slate-950 border-amber-200 font-bold'
                        : 'bg-slate-900 text-slate-300 border-slate-800 hover:border-slate-700'
                    }`}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>

            {/* Service Type Filter Pills */}
            <div className="flex flex-wrap items-center gap-1">
              <span className="text-[11px] text-slate-400 mr-0.5">交路篩選：</span>
              {(
                [
                  { id: 'ALL', label: `全部 (${traceCounts.total})` },
                  { id: 'FULL', label: `全程 (${traceCounts.full})` },
                  { id: 'SHORT_TURN', label: `R19區間 (${traceCounts.shortTurn})` },
                  { id: 'STAGED_EXTRA', label: `預藏加班 (${traceCounts.staged})` },
                ] as const
              ).map((item) => {
                const active = serviceFilter === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setServiceFilter(item.id)}
                    className={`px-2 py-1 rounded-lg text-[11px] font-mono border transition cursor-pointer ${
                      active
                        ? 'bg-emerald-500/20 text-emerald-300 border-emerald-400/60 font-semibold'
                        : 'bg-slate-900 text-slate-400 border-slate-800 hover:border-slate-700'
                    }`}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Main High-DPI Interactive Canvas Area */}
          <div
            ref={modalContainerRef}
            className="relative flex-1 min-h-[260px] rounded-2xl overflow-hidden border border-slate-800 bg-slate-950 select-none"
          >
            <canvas
              ref={modalCanvasRef}
              onWheel={handleWheel}
              onMouseDown={handleMouseDown}
              onMouseMove={handleMouseMove}
              onMouseUp={handleMouseUp}
              onMouseLeave={() => {
                dragStateRef.current.isDragging = false;
                setHoveredInfo(null);
              }}
              onTouchStart={handleTouchStart}
              onTouchMove={handleTouchMove}
              onTouchEnd={handleTouchEnd}
              className="block w-full h-full cursor-grab active:cursor-grabbing touch-none"
            />

            {/* Empty / Invalid Warning Overlay */}
            {!report && (
              <div className="absolute inset-0 flex items-center justify-center bg-slate-950/80 text-sm text-slate-400">
                尚無可繪製的合法班表數據，請先修正排班衝突。
              </div>
            )}

            {/* Hover / Tap Trip Telemetry Tooltip */}
            {hoveredInfo && (
              <div
                className="pointer-events-none absolute z-20 rounded-xl bg-slate-900/95 border border-slate-700 px-3 py-2 text-xs font-mono tabular-nums shadow-xl space-y-0.5"
                style={{
                  left: Math.min(modalSize.width - 230, Math.max(12, hoveredInfo.canvasX + 14)),
                  top: Math.min(modalSize.height - 96, Math.max(12, hoveredInfo.canvasY - 36)),
                }}
              >
                <div className="flex items-center gap-2 font-bold text-slate-100">
                  <span>{hoveredInfo.tripId}</span>
                  <span className="text-[10px] px-1.5 py-0.2 rounded bg-slate-800 text-amber-300 border border-slate-700">
                    {hoveredInfo.serviceType === 'STAGED_EXTRA'
                      ? '散場預藏加班'
                      : hoveredInfo.serviceType === 'SHORT_TURN'
                        ? 'R10↔R19 區間'
                        : 'R10↔RK1 全程'}
                  </span>
                </div>
                <div className="text-slate-300">
                  編組 {hoveredInfo.trainUnitId} ·{' '}
                  {hoveredInfo.direction === 'SOUTHBOUND' ? '▼ 南下' : '▲ 北上'} ·{' '}
                  {formatSimTime(hoveredInfo.timeSec, true)}
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-slate-400">
                    里程 {hoveredInfo.kmPosition.toFixed(1)} km
                  </span>
                  <span>·</span>
                  {hoveredInfo.isDeadhead ? (
                    <span className="text-cyan-300 font-semibold">空車迴送 (Deadhead)</span>
                  ) : (
                    <span
                      className={
                        hoveredInfo.loadRatio > 1.0
                          ? 'text-rose-400 font-bold'
                          : hoveredInfo.loadRatio >= 0.7
                            ? 'text-amber-300 font-semibold'
                            : 'text-emerald-300'
                      }
                    >
                      載客率 {Math.round(hoveredInfo.loadRatio * 100)}%
                    </span>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Horizontal Pan Slider & Interaction Footer */}
          <div className="pt-2.5 flex flex-wrap items-center justify-between gap-3 text-[11px] font-mono text-slate-400">
            <div className="flex items-center gap-2 flex-1 min-w-[220px]">
              <span className="shrink-0">水平平移：</span>
              <input
                type="range"
                min={SERVICE_START_SEC}
                max={maxPanStartSec}
                step={60}
                disabled={!canPan}
                value={Math.min(viewStartSec, maxPanStartSec)}
                onChange={(e) => {
                  setFollowPlayhead(false);
                  setActivePresetId('CUSTOM');
                  setViewWindow(clampViewWindow(Number(e.target.value), viewSpanSec));
                }}
                className="flex-1 accent-amber-400 cursor-pointer disabled:opacity-35 h-1.5 bg-slate-800 rounded-lg"
                aria-label="運行圖時間軸水平捲動"
              />
            </div>

            <div className="text-[11px] text-slate-400">
              💡 滾輪／雙指縮放時間軸 · 拖曳平移 · 點擊圖面任意時刻可同步跳轉模擬時鐘
            </div>
          </div>
        </div>
      )}
    </>
  );
}
