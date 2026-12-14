import { useMemo, type MouseEvent } from 'react';
import {
  SERVICE_END_SEC,
  SERVICE_START_SEC,
  type SimulationSpeed,
} from '../engine/types';
import { SCENARIOS } from '../data/scenarios';
import { JUMP_MILESTONES, useGameStore } from '../store/useGameStore';
import { formatNtd, formatSimTime, getDayPeriodAtSec } from './formatters';

const SPEED_OPTIONS: ReadonlyArray<{ speed: SimulationSpeed; label: string; sub: string }> = [
  { speed: 0, label: '⏸ 暫停', sub: '0x' },
  { speed: 30, label: '30x', sub: '精控' },
  { speed: 180, label: '180x', sub: '尖峰' },
  { speed: 600, label: '600x', sub: '巡航' },
];

export function SpeedControlBar() {
  const scenarioId = useGameStore((s) => s.scenarioId);
  const currentTimeSec = useGameStore((s) => s.currentTimeSec);
  const isPlaying = useGameStore((s) => s.isPlaying);
  const speed = useGameStore((s) => s.speed);
  const validation = useGameStore((s) => s.validation);
  const report = useGameStore((s) => s.report);
  const autoSlowdownEnabled = useGameStore((s) => s.autoSlowdownEnabled);
  const activeAlert = useGameStore((s) => s.activeAlert);

  const setPlaybackSpeed = useGameStore((s) => s.setPlaybackSpeed);
  const jumpToNextPeakOrEvent = useGameStore((s) => s.jumpToNextPeakOrEvent);
  const scrubToTime = useGameStore((s) => s.scrubToTime);
  const setAutoSlowdownEnabled = useGameStore((s) => s.setAutoSlowdownEnabled);
  const resumeCruise600x = useGameStore((s) => s.resumeCruise600x);
  const dismissAlert = useGameStore((s) => s.dismissAlert);

  const scenario = SCENARIOS[scenarioId];
  const hasConcert = scenario.events.length > 0;
  const activePeriod = getDayPeriodAtSec(currentTimeSec);

  const daySpanSec = SERVICE_END_SEC - SERVICE_START_SEC;
  const progressPct = Math.max(
    0,
    Math.min(100, ((currentTimeSec - SERVICE_START_SEC) / daySpanSec) * 100),
  );

  const nextMilestone = useMemo(
    () => JUMP_MILESTONES.find((m) => m.timeSec > currentTimeSec + 5),
    [currentTimeSec],
  );

  // Locate current snapshot for live cumulative revenue/cost ticker
  const liveSnapshot = useMemo(() => {
    const snaps = report?.timelineSnapshots;
    if (!snaps || snaps.length === 0) return null;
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
    return snaps[lo];
  }, [report, currentTimeSec]);

  const handleTimelineClick = (e: MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    scrubToTime(SERVICE_START_SEC + ratio * daySpanSec);
  };

  const toPct = (sec: number) =>
    Math.max(0, Math.min(100, ((sec - SERVICE_START_SEC) / daySpanSec) * 100));

  const liveNet =
    liveSnapshot !== null
      ? liveSnapshot.cumulativeRevenueNtd - liveSnapshot.cumulativeCostNtd
      : null;

  return (
    <section
      className="sticky top-0 z-30 bg-slate-950/95 backdrop-blur-md border-b border-slate-800 px-3 py-2.5 shadow-lg"
      aria-label="行控時間倍速與警報控制列"
    >
      <div className="max-w-7xl mx-auto space-y-2">
        {/* Main Clock + Speed Buttons Row */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          {/* Digital Clock & Period Telemetry */}
          <div className="flex items-center gap-3">
            <div className="bg-slate-900 border border-slate-700/80 rounded-lg px-2.5 py-1.5 flex items-baseline gap-2">
              <span className="font-mono tabular-nums text-xl sm:text-2xl font-bold tracking-tight text-amber-300">
                {formatSimTime(currentTimeSec, true)}
              </span>
              {currentTimeSec >= 24 * 3600 && (
                <span className="text-[10px] font-mono text-slate-400">次日</span>
              )}
            </div>

            <div className="space-y-0.5">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span
                  className={`text-xs font-bold px-2 py-0.5 rounded border ${
                    activePeriod.isPeak
                      ? 'bg-amber-500/20 text-amber-300 border-amber-400/50'
                      : 'bg-slate-800 text-slate-200 border-slate-700'
                  }`}
                >
                  {activePeriod.label}
                </span>
                {activePeriod.isPeak && (
                  <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-rose-500/15 text-rose-300 border border-rose-500/30">
                    1.4x PSI・尖峰電價 {activePeriod.electricityMultiplier}x
                  </span>
                )}
                {activePeriod.driverMultiplier > 1 && (
                  <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-indigo-500/15 text-indigo-300 border border-indigo-500/30">
                    夜班司機 {activePeriod.driverMultiplier}x
                  </span>
                )}
              </div>

              <div className="text-[11px] font-mono tabular-nums text-slate-400 flex items-center gap-2">
                <span>{activePeriod.timeRangeLabel}</span>
                {liveNet !== null && (
                  <>
                    <span>·</span>
                    <span>
                      累計營運收支{' '}
                      <strong
                        className={liveNet >= 0 ? 'text-emerald-400' : 'text-rose-400'}
                      >
                        {formatNtd(liveNet, true)}
                      </strong>
                    </span>
                  </>
                )}
              </div>
            </div>
          </div>

          {/* Playback Speed Buttons & Jump to Next Peak */}
          <div className="flex flex-wrap items-center gap-1.5">
            <div className="inline-flex rounded-lg bg-slate-900 p-0.5 border border-slate-800">
              {SPEED_OPTIONS.map((opt) => {
                const active =
                  opt.speed === 0 ? !isPlaying || speed === 0 : isPlaying && speed === opt.speed;
                const disabled = opt.speed > 0 && !validation.isValid;
                return (
                  <button
                    key={opt.speed}
                    type="button"
                    disabled={disabled}
                    onClick={() => setPlaybackSpeed(opt.speed)}
                    className={`px-2.5 py-1.5 rounded-md text-xs font-mono tabular-nums font-semibold transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                      active
                        ? opt.speed === 30 && activeAlert?.autoSlowed
                          ? 'bg-amber-500 text-slate-950 shadow'
                          : 'bg-emerald-500 text-slate-950 shadow'
                        : 'text-slate-300 hover:bg-slate-800'
                    }`}
                  >
                    <span>{opt.label}</span>
                    {opt.speed > 0 && (
                      <span
                        className={`ml-1 text-[10px] ${
                          active ? 'text-slate-900/80' : 'text-slate-500'
                        }`}
                      >
                        {opt.sub}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              onClick={jumpToNextPeakOrEvent}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-semibold text-slate-100 transition cursor-pointer"
              title="跳至下一營運波峰或散場事件節點"
            >
              <span>{nextMilestone ? '⏭ 跳至下一波峰' : '↺ 重置至 05:50'}</span>
              {nextMilestone && (
                <span className="text-[10px] font-mono text-amber-300">
                  ({nextMilestone.label.split(' ')[0]})
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => setAutoSlowdownEnabled(!autoSlowdownEnabled)}
              aria-pressed={autoSlowdownEnabled}
              className={`px-2.5 py-1.5 rounded-lg border text-[11px] font-mono transition cursor-pointer ${
                autoSlowdownEnabled
                  ? 'bg-amber-500/15 border-amber-400/40 text-amber-300'
                  : 'bg-slate-900 border-slate-800 text-slate-500'
              }`}
              title="於散場前 15 分鐘整備期、首次月台超額棄乘或袋型軌衝突時自動降至 30x（含 15 分鐘同類冷卻）"
            >
              智慧降速 30x: {autoSlowdownEnabled ? 'ON' : 'OFF'}
            </button>
          </div>
        </div>

        {/* Operating Day Timeline Progress Bar with Peak & Event Markers */}
        <div className="space-y-1">
          <div
            onClick={handleTimelineClick}
            className="relative h-3.5 rounded-full bg-slate-900 border border-slate-800 overflow-hidden cursor-pointer group"
            title="點擊時間軸任意位置可即時檢視該時刻路網狀態"
          >
            {/* AM Peak 07:00-09:00 */}
            <div
              className="absolute inset-y-0 bg-amber-500/20 border-x border-amber-400/30"
              style={{
                left: `${toPct(7 * 3600)}%`,
                width: `${toPct(9 * 3600) - toPct(7 * 3600)}%`,
              }}
            />
            {/* PM Peak 16:30-19:30 */}
            <div
              className="absolute inset-y-0 bg-amber-500/20 border-x border-amber-400/30"
              style={{
                left: `${toPct(16.5 * 3600)}%`,
                width: `${toPct(19.5 * 3600) - toPct(16.5 * 3600)}%`,
              }}
            />
            {/* Concert Dispersal Window 21:15-23:00 */}
            {hasConcert && (
              <div
                className="absolute inset-y-0 bg-rose-500/25 border-x border-rose-400/40"
                style={{
                  left: `${toPct(21.25 * 3600)}%`,
                  width: `${toPct(23 * 3600) - toPct(21.25 * 3600)}%`,
                }}
              />
            )}

            {/* Alert Tick Pips */}
            {report?.alerts.map((al, idx) => (
              <div
                key={`${al.type}-${al.tick}-${idx}`}
                className="absolute top-0 bottom-0 w-0.5 bg-rose-400/80"
                style={{ left: `${toPct(al.timeSec)}%` }}
              />
            ))}

            {/* Elapsed Fill */}
            <div
              className="absolute inset-y-0 left-0 bg-gradient-to-r from-emerald-500/50 via-emerald-400/60 to-amber-400/70 transition-[width] duration-75"
              style={{ width: `${progressPct}%` }}
            />

            {/* Playhead Cursor */}
            <div
              className="absolute top-0 bottom-0 w-1 bg-white shadow-[0_0_6px_#fff]"
              style={{ left: `calc(${progressPct}% - 2px)` }}
            />
          </div>

          <div className="flex justify-between text-[10px] font-mono tabular-nums text-slate-500 px-0.5">
            <span>05:50 發車</span>
            <span className="text-amber-400/80">07:00 早尖峰</span>
            <span>12:00 離峰</span>
            <span className="text-amber-400/80">16:30 晚尖峰</span>
            <span className={hasConcert ? 'text-rose-400 font-semibold' : ''}>
              {hasConcert ? '21:15 世運散場整備' : '21:15 晚間'}
            </span>
            <span>25:00 日結</span>
          </div>
        </div>

        {/* Smart Auto-Slowdown Alert Toast / Banner */}
        {activeAlert && (
          <div
            role="alert"
            className="rounded-xl bg-gradient-to-r from-rose-950/90 via-amber-950/85 to-slate-900 border border-amber-400/60 px-3 py-2 flex flex-wrap items-center justify-between gap-2 shadow-lg"
          >
            <div className="flex items-center gap-2.5 min-w-0">
              <span className="inline-flex items-center px-2 py-0.5 rounded bg-rose-500/25 border border-rose-400/50 text-rose-200 text-[11px] font-mono font-bold shrink-0">
                🚨 {formatSimTime(activeAlert.alert.timeSec, false)} · {activeAlert.alert.stationId}
              </span>
              <div className="min-w-0">
                <p className="text-xs font-semibold text-amber-100 truncate">
                  {activeAlert.alert.message}
                </p>
                <p className="text-[10px] text-amber-300/80 font-mono">
                  {activeAlert.autoSlowed
                    ? '已觸發智慧慢動作：自動由高速巡航降至 30x 事件精控（同類警報 15 遊戲分鐘合併冷卻）'
                    : '行控即時事件通報（15 遊戲分鐘冷卻合併）'}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={resumeCruise600x}
                className="px-3 py-1 rounded-lg bg-amber-400 hover:bg-amber-300 text-slate-950 text-xs font-bold font-mono transition cursor-pointer shadow"
              >
                ⚡ 恢復 600x 巡航
              </button>
              <button
                type="button"
                onClick={dismissAlert}
                className="px-2 py-1 rounded-lg bg-slate-800/80 hover:bg-slate-700 text-slate-300 text-xs transition cursor-pointer"
                aria-label="關閉警報橫幅"
              >
                ✕
              </button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
