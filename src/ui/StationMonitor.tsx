import { useEffect, useMemo, useRef, useState } from 'react';
import { KMRT_NORTH_6_NETWORK } from '../data/network';
import { SCENARIOS } from '../data/scenarios';
import { useGameStore } from '../store/useGameStore';
import { formatSimTime, getDayPeriodAtSec } from './formatters';

const MAX_CORRIDOR_KM = 20.8; // R10 (0.0) .. RK1 (20.8)
// 單側月台設計容納上限（約 1.2 列滿載人潮），超出部分由站外管制池依序放行
const PLATFORM_DESIGN_CAP = 1200;
// 站外管制池放行補位速率（人 / 模擬秒），列車載客離站後月台會於數十模擬秒內重新補滿
const GATE_REFILL_PER_SIM_SEC = 14;

/**
 * Converts kmFromOrigin (0.0 at R10 South .. 20.8 at RK1 North) to vertical top percentage
 * so RK1 (North, 20.8km) sits at top (4%) and R10 (South, 0.0km) sits at bottom (96%).
 * Uses slight visual spacing blend (65% true km + 35% even station index) or pure linear km:
 * let's use pure linear km mapped to [6%, 94%] and double-check minimum spacing:
 * R19(12.3)->R17(9.6)=2.7km (11.4%), R17(9.6)->R16(7.9)=1.7km (7.2% ~ 38px on 530px track!).
 * On a 560px tall schematic, 7.2% is ~40px, plenty of room, OR even better: piecewise linear
 * through station row centers so EVERY station card aligns 100% pixel-accurately with its km node on the rail track!
 */
const STATION_NORTH_TO_SOUTH = [...KMRT_NORTH_6_NETWORK.stations].sort(
  (a, b) => b.kmFromOrigin - a.kmFromOrigin,
);

// Evenly spaced vertical slots (North-to-South: RK1 index 0 -> R10 index 5) for crisp card alignment,
// with piecewise-linear km interpolation between adjacent stations so moving train dots match every station node 100%!
function kmToVerticalPct(km: number): number {
  const n = STATION_NORTH_TO_SOUTH.length; // 6
  const topPad = 7;
  const bottomPad = 93;
  const slotPct = (idx: number) => topPad + (idx / (n - 1)) * (bottomPad - topPad);

  if (km >= STATION_NORTH_TO_SOUTH[0].kmFromOrigin) {
    // Above RK1 (e.g. deadhead from North Depot R24)
    const extra = Math.min(1, (km - MAX_CORRIDOR_KM) / 4);
    return Math.max(2, slotPct(0) - extra * 4.5);
  }
  if (km <= STATION_NORTH_TO_SOUTH[n - 1].kmFromOrigin) {
    return slotPct(n - 1);
  }

  for (let i = 0; i < n - 1; i++) {
    const northSt = STATION_NORTH_TO_SOUTH[i];
    const southSt = STATION_NORTH_TO_SOUTH[i + 1];
    if (km <= northSt.kmFromOrigin && km >= southSt.kmFromOrigin) {
      const span = northSt.kmFromOrigin - southSt.kmFromOrigin || 1;
      const ratio = (northSt.kmFromOrigin - km) / span;
      return slotPct(i) + ratio * (slotPct(i + 1) - slotPct(i));
    }
  }
  return 50;
}

export function StationMonitor() {
  const scenarioId = useGameStore((s) => s.scenarioId);
  const plan = useGameStore((s) => s.plan);
  const stagingUi = useGameStore((s) => s.stagingUi);
  const report = useGameStore((s) => s.report);
  const currentTimeSec = useGameStore((s) => s.currentTimeSec);

  const scenario = SCENARIOS[scenarioId];
  const concertEvent = scenario.events[0] ?? null;
  const eventSla = report?.eventSlaResults[0] ?? null;
  const currentPeriod = getDayPeriodAtSec(currentTimeSec);

  const shortTurnRule = plan.shortTurnRules.find(
    (r) => r.originStationId === 'R10' && r.turnbackStationId === 'R19',
  );
  const isShortTurnActiveNow = Boolean(
    shortTurnRule?.enabled && shortTurnRule.activePeriods.includes(currentPeriod.id),
  );

  // Interpolate active trains & station queues at currentTimeSec
  const liveFrame = useMemo(() => {
    const snaps = report?.timelineSnapshots;
    if (!snaps || snaps.length === 0) {
      return null;
    }
    let lo = 0;
    let hi = snaps.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (snaps[mid].timeSec <= currentTimeSec) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    const snapA = snaps[lo];
    const snapB = snaps[Math.min(snaps.length - 1, lo + 1)];
    const span = snapB.timeSec - snapA.timeSec;
    const alpha = span > 0 ? Math.max(0, Math.min(1, (currentTimeSec - snapA.timeSec) / span)) : 0;

    const nextTrainMap = new Map(snapB.activeTrains.map((t) => [t.tripId, t]));
    const trains = snapA.activeTrains.map((t) => {
      const next = nextTrainMap.get(t.tripId);
      const kmPosition =
        next && next.direction === t.direction
          ? t.kmPosition + alpha * (next.kmPosition - t.kmPosition)
          : t.kmPosition;
      return {
        ...t,
        kmPosition,
      };
    });

    return {
      trains,
      stationQueues: snapA.stationQueues,
    };
  }, [report, currentTimeSec]);

  const r17Queues = liveFrame?.stationQueues['R17'];
  const liveEventSouth = r17Queues?.eventSouth ?? 0;
  const liveEventNorth = r17Queues?.eventNorth ?? 0;
  const liveEventRemaining = liveEventSouth + liveEventNorth;

  // 全線 6 站月台動態候車人數（視覺層：上車驟降與閃爍提示 + 散場站外管制池補位回升，不影響模擬引擎數學）
  type StationAnimSlot = {
    prevEventS: number;
    prevEventN: number;
    prevTotalS: number;
    prevTotalN: number;
    targetS: number;
    targetN: number;
    displayS: number;
    displayN: number;
    lastBoardedS: number;
    lastBoardedN: number;
    flashUntilS: number;
    flashUntilN: number;
  };
  type StationAnimDisplay = {
    displayS: number;
    displayN: number;
    flashS: number;
    flashN: number;
  };

  const platformAnimRef = useRef<{
    prevTimeSec: number;
    stations: Record<string, StationAnimSlot>;
  }>({
    prevTimeSec: currentTimeSec,
    stations: {},
  });

  const [stationAnimDisplay, setStationAnimDisplay] = useState<
    Record<string, StationAnimDisplay>
  >({});

  useEffect(() => {
    const store = platformAnimRef.current;
    const dtSim = currentTimeSec - store.prevTimeSec;
    const nowMs = performance.now();
    const isJump = dtSim < 0 || dtSim > 120;

    for (const st of STATION_NORTH_TO_SOUTH) {
      const q = liveFrame?.stationQueues[st.stationId];
      const waitS = q?.waitingSouth ?? 0;
      const waitN = q?.waitingNorth ?? 0;
      const eventS = q?.eventSouth ?? 0;
      const eventN = q?.eventNorth ?? 0;
      const totalS = waitS + eventS;
      const totalN = waitN + eventN;
      const capS = eventS > 0 ? Math.min(PLATFORM_DESIGN_CAP, totalS) : waitS;
      const capN = eventN > 0 ? Math.min(PLATFORM_DESIGN_CAP, totalN) : waitN;

      let slot = store.stations[st.stationId];
      if (!slot || isJump) {
        slot = {
          prevEventS: eventS,
          prevEventN: eventN,
          prevTotalS: totalS,
          prevTotalN: totalN,
          targetS: capS,
          targetN: capN,
          displayS: capS,
          displayN: capN,
          lastBoardedS: 0,
          lastBoardedN: 0,
          flashUntilS: 0,
          flashUntilN: 0,
        };
        store.stations[st.stationId] = slot;
        continue;
      }

      if (dtSim > 0) {
        // 南下方向
        if (eventS > 0) {
          const dropS = slot.prevEventS - eventS;
          if (dropS > 80) {
            slot.targetS = Math.max(0, Math.min(capS, slot.targetS - dropS));
            slot.lastBoardedS = Math.round(dropS);
            slot.flashUntilS = nowMs + 1400;
          } else if (slot.targetS < capS) {
            slot.targetS = Math.min(capS, slot.targetS + dtSim * GATE_REFILL_PER_SIM_SEC);
          }
          slot.targetS = Math.min(capS, slot.targetS);
        } else {
          const dropS = slot.prevTotalS - totalS;
          if (dropS >= 15) {
            slot.lastBoardedS = Math.round(dropS);
            slot.flashUntilS = nowMs + 1200;
          }
          slot.targetS = capS;
        }

        // 北上方向
        if (eventN > 0) {
          const dropN = slot.prevEventN - eventN;
          if (dropN > 80) {
            slot.targetN = Math.max(0, Math.min(capN, slot.targetN - dropN));
            slot.lastBoardedN = Math.round(dropN);
            slot.flashUntilN = nowMs + 1400;
          } else if (slot.targetN < capN) {
            slot.targetN = Math.min(capN, slot.targetN + dtSim * GATE_REFILL_PER_SIM_SEC);
          }
          slot.targetN = Math.min(capN, slot.targetN);
        } else {
          const dropN = slot.prevTotalN - totalN;
          if (dropN >= 15) {
            slot.lastBoardedN = Math.round(dropN);
            slot.flashUntilN = nowMs + 1200;
          }
          slot.targetN = capN;
        }
      } else {
        slot.targetS = Math.min(capS, slot.targetS);
        slot.targetN = Math.min(capN, slot.targetN);
      }

      slot.prevEventS = eventS;
      slot.prevEventN = eventN;
      slot.prevTotalS = totalS;
      slot.prevTotalN = totalN;
    }

    store.prevTimeSec = currentTimeSec;

    let rafId = 0;
    const step = () => {
      const t = performance.now();
      let needsMore = false;
      const nextDisplay: Record<string, StationAnimDisplay> = {};

      for (const st of STATION_NORTH_TO_SOUTH) {
        const slot = store.stations[st.stationId];
        if (!slot) continue;

        const diffS = slot.targetS - slot.displayS;
        const diffN = slot.targetN - slot.displayN;
        slot.displayS = Math.abs(diffS) <= 0.8 ? slot.targetS : slot.displayS + diffS * 0.28;
        slot.displayN = Math.abs(diffN) <= 0.8 ? slot.targetN : slot.displayN + diffN * 0.28;

        const flashS = t < slot.flashUntilS ? slot.lastBoardedS : 0;
        const flashN = t < slot.flashUntilN ? slot.lastBoardedN : 0;

        if (
          Math.abs(slot.targetS - slot.displayS) > 0.8 ||
          Math.abs(slot.targetN - slot.displayN) > 0.8 ||
          flashS > 0 ||
          flashN > 0
        ) {
          needsMore = true;
        }

        nextDisplay[st.stationId] = {
          displayS: Math.round(slot.displayS),
          displayN: Math.round(slot.displayN),
          flashS,
          flashN,
        };
      }

      setStationAnimDisplay(nextDisplay);
      if (needsMore) {
        rafId = window.requestAnimationFrame(step);
      }
    };

    step();
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [currentTimeSec, liveFrame]);

  const totalConcertMrtRiders = concertEvent
    ? Math.round(concertEvent.attendanceTotal * concertEvent.mrtModalSplit)
    : 0;

  const elapsedConcertMin =
    concertEvent && currentTimeSec >= concertEvent.dispersalStartSec
      ? (currentTimeSec - concertEvent.dispersalStartSec) / 60
      : 0;

  const r19StagedCount = stagingUi.R19_POCKET.stagedCount;
  const r24StagedCount = stagingUi.NORTH_DEPOT_R24.stagedCount;
  const r19InPocketNow =
    r19StagedCount > 0 &&
    currentTimeSec >= stagingUi.R19_POCKET.stagingWindowStartSec &&
    currentTimeSec < stagingUi.R19_POCKET.releaseTimeSec;
  const r24InDepotNow =
    r24StagedCount > 0 &&
    currentTimeSec >= stagingUi.NORTH_DEPOT_R24.stagingWindowStartSec &&
    currentTimeSec < stagingUi.NORTH_DEPOT_R24.releaseTimeSec;

  return (
    <section className="rounded-2xl bg-slate-900/85 border border-slate-800 p-3.5 space-y-3 shadow-lg">
      {/* Header & Legend */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-2.5">
        <div>
          <h2 className="text-sm font-bold tracking-wide text-slate-100 flex items-center gap-2">
            <span>📡 北段走廊即時路網與月台監控</span>
            <span className="text-[11px] font-mono tabular-nums px-2 py-0.5 rounded bg-slate-800 text-emerald-300 border border-slate-700">
              線上列車 {liveFrame?.trains.length ?? 0} 列
            </span>
          </h2>
          <p className="text-[11px] text-slate-400">
            R10 美麗島（0.0 km）↔ RK1 岡山車站（20.8 km）＋ R24 北機廠轉換軌
          </p>
        </div>

        {/* Train Load Color Legend */}
        <div className="flex flex-wrap items-center gap-2 text-[10px] font-mono">
          <span className="inline-flex items-center gap-1 text-emerald-300">
            <i className="w-2 h-2 rounded-full bg-emerald-400 inline-block" /> &lt;70% 舒適
          </span>
          <span className="inline-flex items-center gap-1 text-amber-300">
            <i className="w-2 h-2 rounded-full bg-amber-400 inline-block" /> 70-100% 擁擠
          </span>
          <span className="inline-flex items-center gap-1 text-rose-300">
            <i className="w-2 h-2 rounded-full bg-rose-500 inline-block" /> &gt;100% 滿載
          </span>
          <span className="inline-flex items-center gap-1 text-cyan-300">
            <i className="w-2 h-2 rounded-full border border-dashed border-cyan-400 inline-block" /> 迴送
          </span>
        </div>
      </div>

      {/* R24 North Depot Staging Spur Telemetry Banner */}
      <div className="rounded-xl bg-slate-950/80 border border-slate-800/90 px-3 py-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-[11px] font-mono font-bold px-2 py-0.5 rounded bg-cyan-500/15 text-cyan-300 border border-cyan-500/30">
            R24 北機廠轉換軌
          </span>
          <span className="text-xs text-slate-300">
            連通 R19 北側（空車迴送 10 分鐘 / 6.0 km）
          </span>
        </div>
        <div className="flex items-center gap-2 text-[11px] font-mono tabular-nums">
          <span
            className={`px-2 py-0.5 rounded border ${
              r24StagedCount > 0
                ? r24InDepotNow
                  ? 'bg-amber-500/20 text-amber-300 border-amber-400/50'
                  : 'bg-cyan-500/15 text-cyan-300 border-cyan-400/40'
                : 'bg-slate-900 text-slate-400 border-slate-800'
            }`}
          >
            儲車配置 {r24StagedCount}/3 列
            {r24StagedCount > 0 &&
              `（${formatSimTime(stagingUi.NORTH_DEPOT_R24.releaseTimeSec, false)} 發車）`}
          </span>
        </div>
      </div>

      {/* R17 Concert Dispersal Queue Countdown Bar (Exam 3 / Event scenarios) */}
      {concertEvent && (
        <div className="rounded-xl bg-gradient-to-br from-rose-950/60 via-slate-950 to-slate-900 border border-rose-500/40 p-3 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] font-mono font-bold px-1.5 py-0.5 rounded bg-rose-500/20 text-rose-300 border border-rose-400/40">
                  R17 世運散場管制池
                </span>
                <span className="text-xs font-bold text-slate-100">{concertEvent.name}</span>
              </div>
              <p className="text-[11px] text-slate-400 font-mono tabular-nums mt-0.5">
                總散場捷運客 {totalConcertMrtRiders.toLocaleString()} 人（南下 80% / 北上 20%）·{' '}
                {formatSimTime(concertEvent.dispersalStartSec, false)} 啟動湧入
              </p>
            </div>

            {eventSla && (
              <div className="text-right font-mono tabular-nums">
                <span
                  className={`inline-block text-xs font-bold px-2.5 py-0.5 rounded border ${
                    eventSla.grade === 'GOLD'
                      ? 'bg-amber-400/20 text-amber-300 border-amber-400/60'
                      : eventSla.grade === 'PASS'
                        ? 'bg-emerald-500/20 text-emerald-300 border-emerald-400/50'
                        : 'bg-rose-500/25 text-rose-300 border-rose-400/60'
                  }`}
                >
                  {eventSla.grade === 'GOLD'
                    ? `🥇 金牌清場 ${eventSla.clearDurationMin.toFixed(1)}m (≤70m)`
                    : eventSla.grade === 'PASS'
                      ? `🥈 合格清場 ${eventSla.clearDurationMin.toFixed(1)}m (≤105m)`
                      : `❌ 疏運失敗 ${eventSla.clearDurationMin.toFixed(1)}m`}
                </span>
              </div>
            )}
          </div>

          {/* Live Southbound & Northbound Dispersal Queue Bars */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px] font-mono tabular-nums">
            <div className="bg-slate-900/90 rounded-lg p-2 border border-slate-800">
              <div className="flex justify-between text-slate-300 mb-1">
                <span>▼ 南下排隊池（主戰場）</span>
                <strong className="text-rose-300">{liveEventSouth.toLocaleString()} 人待疏運</strong>
              </div>
              <div className="h-2 rounded-full bg-slate-800 overflow-hidden">
                <div
                  className="h-full bg-rose-500 transition-all duration-150"
                  style={{
                    width: `${Math.min(
                      100,
                      (liveEventSouth / Math.max(1, totalConcertMrtRiders * 0.8)) * 100,
                    )}%`,
                  }}
                />
              </div>
            </div>

            <div className="bg-slate-900/90 rounded-lg p-2 border border-slate-800">
              <div className="flex justify-between text-slate-300 mb-1">
                <span>▲ 北上排隊池（分流）</span>
                <strong className="text-amber-300">{liveEventNorth.toLocaleString()} 人待疏運</strong>
              </div>
              <div className="h-2 rounded-full bg-slate-800 overflow-hidden">
                <div
                  className="h-full bg-amber-400 transition-all duration-150"
                  style={{
                    width: `${Math.min(
                      100,
                      (liveEventNorth / Math.max(1, totalConcertMrtRiders * 0.2)) * 100,
                    )}%`,
                  }}
                />
              </div>
            </div>
          </div>

          {/* SLA Countdown Progress Bar (0 .. 120 min with 70m Gold & 105m Pass markers) */}
          <div className="space-y-1">
            <div className="flex justify-between text-[10px] font-mono tabular-nums text-slate-400">
              <span>
                即時散場計時：
                <strong className="text-slate-200 ml-1">
                  {currentTimeSec < concertEvent.dispersalStartSec
                    ? '尚未散場'
                    : liveEventRemaining === 0 && elapsedConcertMin > 5 && eventSla
                      ? `已清空（${eventSla.clearDurationMin.toFixed(1)} 分鐘）`
                      : `${elapsedConcertMin.toFixed(1)} 分鐘`}
                </strong>
              </span>
              <span>🥇 金牌 ≤70m ｜ 🥈 合格 ≤105m</span>
            </div>
            <div className="relative h-2.5 rounded-full bg-slate-900 border border-slate-800 overflow-hidden">
              {/* 70 min Gold marker (70/120 = 58.33%) */}
              <div
                className="absolute top-0 bottom-0 w-0.5 bg-amber-400 z-10"
                style={{ left: `${(70 / 120) * 100}%` }}
              />
              {/* 105 min Pass marker (105/120 = 87.5%) */}
              <div
                className="absolute top-0 bottom-0 w-0.5 bg-emerald-400 z-10"
                style={{ left: `${(105 / 120) * 100}%` }}
              />
              <div
                className={`h-full transition-all duration-150 ${
                  (eventSla ? Math.min(elapsedConcertMin, eventSla.clearDurationMin) : elapsedConcertMin) <=
                  70
                    ? 'bg-amber-400'
                    : elapsedConcertMin <= 105
                      ? 'bg-emerald-400'
                      : 'bg-rose-500'
                }`}
                style={{
                  width: `${Math.min(
                    100,
                    ((liveEventRemaining === 0 && elapsedConcertMin > 5 && eventSla
                      ? eventSla.clearDurationMin
                      : elapsedConcertMin) /
                      120) *
                      100,
                  )}%`,
                }}
              />
            </div>
          </div>
        </div>
      )}

      {/* Vertical 6-Station Dual-Track Schematic + Station Telemetry Rows */}
      <div className="relative grid grid-cols-12 gap-2 pt-1">
        {/* Left 3 cols (or 76px fixed-feel): Dual Vertical Rail Tracks with Live Moving Train Dots */}
        <div className="col-span-3 sm:col-span-2 relative min-h-[470px] rounded-xl bg-slate-950 border border-slate-800/90 py-2 select-none">
          {/* Track Direction Headers */}
          <div className="absolute top-1.5 inset-x-1 flex justify-around text-[9px] font-mono text-slate-400">
            <span className="text-rose-300/90">▼南下</span>
            <span className="text-emerald-300/90">▲北上</span>
          </div>

          {/* Dual Rail Lines */}
          <div className="absolute top-[7%] bottom-[7%] left-[26%] w-0.5 bg-slate-700" />
          <div className="absolute top-[7%] bottom-[7%] left-[74%] w-0.5 bg-slate-700" />

          {/* R10-R19 Short-Turn Core Highlight Bracket */}
          {isShortTurnActiveNow && (
            <div
              className="absolute left-1/2 -translate-x-1/2 w-1 rounded-full bg-amber-400/35 z-0"
              style={{
                top: `${kmToVerticalPct(12.3)}%`,
                bottom: `${100 - kmToVerticalPct(0.0)}%`,
              }}
              title="R10↔R19 區間車加密核心走廊運作中"
            />
          )}

          {/* Horizontal Station Cross-Ties & Station Code Badges */}
          {STATION_NORTH_TO_SOUTH.map((st) => {
            const topPct = kmToVerticalPct(st.kmFromOrigin);
            const isConcertStation = Boolean(concertEvent && st.stationId === 'R17');
            const badgeTone = st.turnback.canTurnback
              ? 'bg-slate-900 border-amber-400 text-amber-300'
              : isConcertStation
                ? 'bg-rose-950 border-rose-400 text-rose-200'
                : 'bg-slate-900 border-slate-500 text-slate-200';
            return (
              <div
                key={st.stationId}
                className="absolute inset-x-2 flex items-center justify-between pointer-events-none"
                style={{ top: `${topPct}%`, transform: 'translateY(-50%)' }}
              >
                <div className="w-full h-px bg-slate-800" />
                <span
                  className={`absolute left-1/2 -translate-x-1/2 z-10 px-1 py-[1px] rounded border text-[9px] font-mono font-bold leading-none tracking-tight ${badgeTone}`}
                  title={`${st.stationId} ${st.name}`}
                >
                  {st.stationId}
                </span>
              </div>
            );
          })}

          {/* Live Moving Train Dots */}
          {liveFrame?.trains.map((train) => {
            const topPct = kmToVerticalPct(train.kmPosition);
            const isSouth = train.direction === 'SOUTHBOUND';
            const leftPct = isSouth ? '26%' : '74%';

            let dotStyle = 'bg-emerald-400 text-slate-950 border-emerald-200';
            if (train.isDeadhead) {
              dotStyle = 'bg-slate-900 text-cyan-300 border-dashed border-cyan-400';
            } else if (train.loadRatio > 1.0) {
              dotStyle = 'bg-rose-500 text-white border-rose-200 shadow-[0_0_8px_#f43f5e]';
            } else if (train.loadRatio >= 0.7) {
              dotStyle = 'bg-amber-400 text-slate-950 border-amber-200';
            }

            const tag =
              train.serviceType === 'STAGED_EXTRA'
                ? '加'
                : train.serviceType === 'SHORT_TURN'
                  ? '區'
                  : '全';

            return (
              <div
                key={train.tripId}
                className={`absolute -translate-x-1/2 -translate-y-1/2 z-20 px-1 py-0.2 min-w-[20px] h-4 rounded-full border text-[9px] font-mono font-bold flex items-center justify-center transition-[top] duration-75 ${dotStyle}`}
                style={{ top: `${topPct}%`, left: leftPct }}
                title={`${train.tripId} (${train.serviceType}) · ${
                  isSouth ? '南下' : '北上'
                } · ${train.kmPosition.toFixed(1)}km · 載客 ${train.passengers}人 (${Math.round(
                  train.loadRatio * 100,
                )}%)`}
              >
                {tag}
              </div>
            );
          })}
        </div>

        {/* Right 9/10 cols: 6 Station Cards (North RK1 -> South R10) */}
        <div className="col-span-9 sm:col-span-10 flex flex-col justify-between gap-2">
          {STATION_NORTH_TO_SOUTH.map((st) => {
            const q = liveFrame?.stationQueues[st.stationId];
            const waitS = q?.waitingSouth ?? 0;
            const waitN = q?.waitingNorth ?? 0;
            const eventS = q?.eventSouth ?? 0;
            const eventN = q?.eventNorth ?? 0;
            const balked = q?.balkedTotal ?? 0;
            const boarded = q?.boardedTotal ?? 0;

            const isR19 = st.stationId === 'R19';
            const isR17 = st.stationId === 'R17';
            const isR10 = st.stationId === 'R10';
            const isRK1 = st.stationId === 'RK1';

            const anim = stationAnimDisplay[st.stationId];
            const displayWaitS = anim ? anim.displayS : waitS;
            const displayWaitN = anim ? anim.displayN : waitN;
            const flashBoardedS = anim?.flashS ?? 0;
            const flashBoardedN = anim?.flashN ?? 0;
            const isSouthPlatformFull =
              eventS > 0 && displayWaitS >= PLATFORM_DESIGN_CAP - 5;
            const isNorthPlatformFull =
              eventN > 0 && displayWaitN >= PLATFORM_DESIGN_CAP - 5;

            return (
              <div
                key={st.stationId}
                className={`rounded-xl border px-3 py-2 transition ${
                  isR17 && concertEvent
                    ? 'bg-rose-950/25 border-rose-500/40'
                    : balked > 0
                      ? 'bg-slate-950/90 border-amber-500/40'
                      : 'bg-slate-950/75 border-slate-800/90'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  {/* Station Code, Name, Km & Commercial Tier */}
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="px-1.5 py-0.5 rounded bg-rose-600/90 text-white font-mono text-xs font-bold">
                      {st.stationId}
                    </span>
                    <span className="text-xs sm:text-sm font-bold text-slate-100">
                      {st.name}
                    </span>
                    <span className="text-[11px] font-mono tabular-nums text-slate-400">
                      {st.kmFromOrigin.toFixed(1)} km · 停靠 {st.baseDwellSec}s · {st.commercialTier}級商場
                    </span>
                  </div>

                  {/* Pocket Track & Turnback Topology Badges */}
                  <div className="flex flex-wrap items-center gap-1 text-[10px] font-mono">
                    {isRK1 && (
                      <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 border border-slate-700">
                        終點橫渡線 (折返 {st.turnback.turnbackTimeSec}s)
                      </span>
                    )}
                    {isR19 && (
                      <span
                        className={`px-1.5 py-0.5 rounded border ${
                          r19StagedCount >= 2
                            ? 'bg-rose-500/20 text-rose-300 border-rose-400/50'
                            : r19StagedCount === 1
                              ? 'bg-amber-500/20 text-amber-300 border-amber-400/50'
                              : isShortTurnActiveNow
                                ? 'bg-emerald-500/15 text-emerald-300 border-emerald-400/40'
                                : 'bg-slate-800 text-slate-300 border-slate-700'
                        }`}
                      >
                        袋型軌 {r19InPocketNow ? `待命 ${r19StagedCount}` : `預藏 ${r19StagedCount}`}/2股
                        {isShortTurnActiveNow ? ' · 區間折返中' : ''}
                      </span>
                    )}
                    {isR17 && (
                      <span className="px-1.5 py-0.5 rounded bg-slate-900 text-amber-300/90 border border-amber-500/30">
                        無袋型軌（真實配線）
                      </span>
                    )}
                    {isR10 && (
                      <span className="px-1.5 py-0.5 rounded bg-slate-800 text-emerald-300 border border-slate-700">
                        袋型軌 2股 (折返 {st.turnback.turnbackTimeSec}s)
                      </span>
                    )}
                  </div>
                </div>

                {/* Live Platform Queues Row */}
                <div className="mt-1.5 grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px] font-mono tabular-nums">
                  <div
                    className={`flex items-center justify-between rounded px-2 py-1 border ${
                      isSouthPlatformFull
                        ? 'bg-rose-950/35 border-rose-500/45'
                        : 'bg-slate-900/80 border-slate-800/80'
                    }`}
                    title={
                      isSouthPlatformFull
                        ? `南下月台設計容納 ${PLATFORM_DESIGN_CAP.toLocaleString()} 人已滿載（站外管制池尚餘 ${eventS.toLocaleString()} 人依序放行）`
                        : undefined
                    }
                  >
                    <span className="text-slate-400">▼ 南下候車</span>
                    <span className="flex items-center gap-1">
                      {flashBoardedS > 0 && (
                        <span className="text-[10px] font-bold text-emerald-400 animate-pulse">
                          -{flashBoardedS}
                        </span>
                      )}
                      <strong
                        className={
                          isSouthPlatformFull
                            ? 'text-rose-300'
                            : displayWaitS > 250
                              ? 'text-amber-300'
                              : 'text-slate-200'
                        }
                      >
                        {isR10
                          ? '終點下車'
                          : isSouthPlatformFull
                            ? `${displayWaitS.toLocaleString()} 人 (滿)`
                            : `${displayWaitS.toLocaleString()} 人`}
                      </strong>
                    </span>
                  </div>

                  <div
                    className={`flex items-center justify-between rounded px-2 py-1 border ${
                      isNorthPlatformFull
                        ? 'bg-rose-950/35 border-rose-500/45'
                        : 'bg-slate-900/80 border-slate-800/80'
                    }`}
                    title={
                      isNorthPlatformFull
                        ? `北上月台設計容納 ${PLATFORM_DESIGN_CAP.toLocaleString()} 人已滿載（站外管制池尚餘 ${eventN.toLocaleString()} 人依序放行）`
                        : undefined
                    }
                  >
                    <span className="text-slate-400">▲ 北上候車</span>
                    <span className="flex items-center gap-1">
                      {flashBoardedN > 0 && (
                        <span className="text-[10px] font-bold text-emerald-400 animate-pulse">
                          -{flashBoardedN}
                        </span>
                      )}
                      <strong
                        className={
                          isNorthPlatformFull
                            ? 'text-rose-300'
                            : displayWaitN > 250
                              ? 'text-amber-300'
                              : 'text-slate-200'
                        }
                      >
                        {isRK1
                          ? '終點下車'
                          : isNorthPlatformFull
                            ? `${displayWaitN.toLocaleString()} 人 (滿)`
                            : `${displayWaitN.toLocaleString()} 人`}
                      </strong>
                    </span>
                  </div>

                  <div className="flex items-center justify-between bg-slate-900/80 rounded px-2 py-1 border border-slate-800/80">
                    <span className="text-slate-400">累計上車</span>
                    <span className="text-emerald-300">{boarded.toLocaleString()}</span>
                  </div>

                  <div className="flex items-center justify-between bg-slate-900/80 rounded px-2 py-1 border border-slate-800/80">
                    <span className="text-slate-400">延誤棄乘</span>
                    <strong className={balked > 0 ? 'text-rose-400' : 'text-slate-500'}>
                      {balked.toLocaleString()} 人
                    </strong>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
