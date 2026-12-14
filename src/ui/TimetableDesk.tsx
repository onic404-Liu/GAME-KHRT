import { DAY_PERIODS, KMRT_NORTH_6_NETWORK } from '../data/network';
import { SCENARIOS } from '../data/scenarios';
import {
  STRATEGY_PRESETS,
  useGameStore,
} from '../store/useGameStore';
import { formatSimTime, SHORT_PERIOD_LABELS } from './formatters';

export function TimetableDesk() {
  const scenarioId = useGameStore((s) => s.scenarioId);
  const plan = useGameStore((s) => s.plan);
  const stagingUi = useGameStore((s) => s.stagingUi);
  const activePresetId = useGameStore((s) => s.activePresetId);
  const validation = useGameStore((s) => s.validation);

  const applyPreset = useGameStore((s) => s.applyPreset);
  const setPeriodHeadway = useGameStore((s) => s.setPeriodHeadway);
  const setShortTurnEnabled = useGameStore((s) => s.setShortTurnEnabled);
  const setShortTurnRatio = useGameStore((s) => s.setShortTurnRatio);
  const toggleShortTurnPeriod = useGameStore((s) => s.toggleShortTurnPeriod);
  const updateStagingSlot = useGameStore((s) => s.updateStagingSlot);
  const resolveR19EveningConflict = useGameStore((s) => s.resolveR19EveningConflict);

  const scenario = SCENARIOS[scenarioId];
  const hasConcert = scenario.events.length > 0;
  const totalFleet = KMRT_NORTH_6_NETWORK.fleet.totalTrains; // 18
  const availableTrains = validation.availableTrains; // 15
  const peakReq = validation.peakRequiredTrains;
  const isOverFleet = peakReq > availableTrains;
  const hasConflict = !validation.isValid;

  const shortTurnRule = plan.shortTurnRules.find(
    (r) => r.originStationId === 'R10' && r.turnbackStationId === 'R19',
  ) ?? {
    id: 'st-r10-r19',
    enabled: false,
    originStationId: 'R10',
    turnbackStationId: 'R19',
    activePeriods: [],
    ratio: '1:1' as const,
  };

  const r19PocketConflict = validation.conflicts.some(
    (c) => c.reason === 'POCKET_TRACK_OCCUPIED_BY_STAGING',
  );

  const visiblePresets = STRATEGY_PRESETS.filter(
    (p) => !p.concertOnly || hasConcert,
  );

  const r19Config = stagingUi.R19_POCKET;
  const r24Config = stagingUi.NORTH_DEPOT_R24;
  const totalStaged = r19Config.stagedCount + r24Config.stagedCount;

  // R19 -> R17 run time is 240s (4m); R24 deadhead to R19 is 600s (10m) + 240s = 840s (14m)
  const r19FirstArriveR17Sec = r19Config.releaseTimeSec + 240;
  const r24FirstArriveR17Sec = r24Config.releaseTimeSec + 600 + 240;

  return (
    <section className="rounded-2xl bg-slate-900/85 border border-slate-800 p-3.5 space-y-4 shadow-lg">
      {/* Section Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-2.5">
        <div>
          <h2 className="text-sm font-bold tracking-wide text-slate-100">
            🎛️ 班距排班、區間交路與預藏空車調度台
          </h2>
          <p className="text-[11px] text-slate-400">
            全程循環 77.8 分（4,670s）｜R10↔R19 區間循環 48.3 分（2,900s）｜最小閉塞班距 120s
          </p>
        </div>
        <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-slate-800 text-amber-300 border border-slate-700">
          {activePresetId === 'CUSTOM' ? '手動微調班表' : '策略範本已套用'}
        </span>
      </div>

      {/* Quick Strategy Presets */}
      <div className="space-y-1.5">
        <div className="text-[11px] font-semibold text-slate-400">
          快速策略範本（套用後仍可自由微調下方滑桿）：
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
          {visiblePresets.map((preset) => {
            const active = activePresetId === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                onClick={() => applyPreset(preset.id)}
                className={`text-left rounded-xl p-2 border transition cursor-pointer ${
                  active
                    ? 'bg-amber-500/15 border-amber-400 text-amber-200 shadow-sm'
                    : 'bg-slate-950/70 border-slate-800 hover:border-slate-700 text-slate-300'
                }`}
              >
                <div className="text-xs font-bold truncate">{preset.label}</div>
                <div className="text-[10px] text-slate-400 leading-tight mt-0.5">
                  {preset.shortDesc}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Fleet Usage Meter & Validation Conflicts */}
      <div
        className={`rounded-xl p-3 border transition ${
          hasConflict
            ? 'bg-rose-950/65 border-rose-500/80 shadow-[0_0_18px_rgba(244,63,94,0.18)]'
            : peakReq === availableTrains
              ? 'bg-amber-950/30 border-amber-500/40'
              : 'bg-slate-950/80 border-slate-800'
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
          <div className="flex items-center gap-2">
            <span className="text-xs font-bold text-slate-200">車隊周轉峰值需求</span>
            <span
              className={`text-xs font-mono tabular-nums font-bold px-2 py-0.5 rounded border ${
                hasConflict
                  ? 'bg-rose-500/25 text-rose-200 border-rose-400'
                  : 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
              }`}
            >
              峰值需求 {peakReq} / 可用 {availableTrains} 列
            </span>
          </div>
          <span className="text-[10px] font-mono text-slate-400">
            總車隊 {totalFleet} 列（定檢保留 {totalFleet - availableTrains} 列）
          </span>
        </div>

        {/* 18-Slot Visual Train Fleet Bar */}
        <div className="grid grid-cols-18 gap-1 mb-2">
          {Array.from({ length: totalFleet }).map((_, idx) => {
            const isMaintSlot = idx >= availableTrains;
            const isUsed = idx < Math.min(peakReq, availableTrains);
            let cellClass = 'bg-slate-800 border-slate-700';
            if (isMaintSlot) {
              cellClass =
                idx < peakReq
                  ? 'bg-rose-500 border-rose-300 animate-pulse'
                  : 'bg-slate-900/50 border-slate-800/70 opacity-45';
            } else if (isUsed) {
              cellClass = isOverFleet
                ? 'bg-rose-500 border-rose-300'
                : peakReq === availableTrains
                  ? 'bg-amber-400 border-amber-200'
                  : 'bg-emerald-400 border-emerald-200';
            }
            return (
              <div
                key={idx}
                className={`h-3 rounded-sm border ${cellClass}`}
                title={
                  isMaintSlot
                    ? `第 ${idx + 1} 列（定檢保留車）`
                    : `第 ${idx + 1} 列可用車`
                }
              />
            );
          })}
        </div>

        {/* Per-Period Fleet Breakdown Pills */}
        <div className="flex flex-wrap gap-1.5 text-[10px] font-mono tabular-nums">
          {DAY_PERIODS.map((p) => {
            const req = validation.requiredByPeriod[p.id] ?? 0;
            const over = req > availableTrains;
            return (
              <span
                key={p.id}
                className={`px-1.5 py-0.5 rounded border ${
                  over
                    ? 'bg-rose-500/25 text-rose-200 border-rose-400 font-bold'
                    : 'bg-slate-900 text-slate-300 border-slate-800'
                }`}
              >
                {SHORT_PERIOD_LABELS[p.id]} {req}列
              </span>
            );
          })}
        </div>

        {/* Exact FleetValidationConflict Warnings */}
        {validation.conflicts.length > 0 && (
          <div className="mt-2.5 pt-2.5 border-t border-rose-500/40 space-y-1.5">
            {validation.conflicts.map((conflict, i) => (
              <div
                key={`${conflict.reason}-${conflict.periodId ?? 'all'}-${i}`}
                className="flex flex-wrap items-center justify-between gap-2 text-xs text-rose-200 bg-rose-950/70 border border-rose-500/40 rounded-lg px-2.5 py-1.5"
              >
                <div className="flex items-start gap-1.5">
                  <span className="font-mono font-bold text-rose-300 shrink-0">
                    [{conflict.reason}]
                  </span>
                  <span>{conflict.message}</span>
                </div>
                {conflict.reason === 'POCKET_TRACK_OCCUPIED_BY_STAGING' && (
                  <button
                    type="button"
                    onClick={resolveR19EveningConflict}
                    className="px-2.5 py-1 rounded bg-amber-400 hover:bg-amber-300 text-slate-950 text-[11px] font-bold transition cursor-pointer shrink-0"
                  >
                    一鍵停駛晚間區間車
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 6-Period Headway Sliders (3..20 min) */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-bold text-slate-200">
            六大營運時段全程車班距（3 ～ 20 分鐘）
          </h3>
          <span className="text-[10px] font-mono text-slate-400">
            班距 &gt; 12 分鐘將觸發事前勸退流失
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {DAY_PERIODS.map((period) => {
            const headway = plan.periodHeadwayMin[period.id];
            const stActive =
              shortTurnRule.enabled && shortTurnRule.activePeriods.includes(period.id);
            const coreHeadway = stActive
              ? shortTurnRule.ratio === '1:1'
                ? headway / 2
                : (headway * 2) / 3
              : headway;
            const reqTrains = validation.requiredByPeriod[period.id] ?? 0;
            const preTripLossPct =
              headway > 12 ? Math.min(30, 2.5 * (headway - 12)) : 0;

            return (
              <div
                key={period.id}
                className={`rounded-xl p-2.5 border ${
                  reqTrains > availableTrains
                    ? 'bg-rose-950/35 border-rose-500/50'
                    : period.isPeak
                      ? 'bg-slate-950/90 border-amber-500/30'
                      : 'bg-slate-950/70 border-slate-800'
                }`}
              >
                <div className="flex items-center justify-between gap-1 mb-1">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-xs font-bold text-slate-100">
                      {period.label}
                    </span>
                    <span className="text-[10px] font-mono text-slate-400">
                      {period.timeRangeLabel}
                    </span>
                    {period.isPeak && (
                      <span className="text-[9px] font-mono px-1 py-0.2 rounded bg-amber-500/20 text-amber-300 border border-amber-500/30">
                        1.4x PSI
                      </span>
                    )}
                  </div>

                  <span
                    className={`text-[11px] font-mono tabular-nums font-bold ${
                      reqTrains > availableTrains ? 'text-rose-400' : 'text-slate-300'
                    }`}
                  >
                    需 {reqTrains} 列
                  </span>
                </div>

                {/* Slider + Stepper Buttons */}
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setPeriodHeadway(period.id, headway - 1)}
                    disabled={headway <= 3}
                    className="w-7 h-7 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-200 font-mono font-bold text-sm cursor-pointer"
                    aria-label={`${period.label}減少班距`}
                  >
                    -
                  </button>

                  <input
                    type="range"
                    min={3}
                    max={20}
                    step={1}
                    value={headway}
                    onChange={(e) => setPeriodHeadway(period.id, Number(e.target.value))}
                    className="flex-1 accent-amber-400 cursor-pointer h-2 bg-slate-800 rounded-lg"
                    aria-label={`${period.label}全程車班距`}
                  />

                  <button
                    type="button"
                    onClick={() => setPeriodHeadway(period.id, headway + 1)}
                    disabled={headway >= 20}
                    className="w-7 h-7 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-200 font-mono font-bold text-sm cursor-pointer"
                    aria-label={`${period.label}增加班距`}
                  >
                    +
                  </button>

                  <div className="w-16 text-right font-mono tabular-nums">
                    <span className="text-sm font-bold text-amber-300">{headway}</span>
                    <span className="text-[11px] text-slate-400"> 分</span>
                  </div>
                </div>

                {/* Effective Core Corridor Headway & Pre-trip Loss Telemetry */}
                <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1 text-[10px] font-mono tabular-nums">
                  <span className={stActive ? 'text-emerald-300' : 'text-slate-400'}>
                    {stActive
                      ? `核心 R10↔R19 加密班距：${coreHeadway.toFixed(1)} 分 (${shortTurnRule.ratio})`
                      : `全線均勻班距：${headway.toFixed(1)} 分`}
                  </span>
                  {preTripLossPct > 0 && (
                    <span className="text-rose-300 bg-rose-500/15 px-1.5 py-0.2 rounded border border-rose-500/30">
                      事前勸退 -{preTripLossPct.toFixed(1)}%
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* R10 <-> R19 Short-Turn Corridor Control Panel */}
      <div className="rounded-xl bg-slate-950/85 border border-slate-800 p-3 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-xs font-bold text-slate-100">
                🔄 核心重載走廊區間車交路（R10 美麗島 ↔ R19 楠梓科技園區）
              </h3>
              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                省北段 8.5km 牽引電費
              </span>
            </div>
            <p className="text-[11px] text-slate-400 mt-0.5">
              利用 R19 袋型軌（180s 折返）穿插發車，加密 R10–R14–R16–R17–R19 核心段運能
            </p>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={shortTurnRule.enabled}
            onClick={() => setShortTurnEnabled(!shortTurnRule.enabled)}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold font-mono border transition cursor-pointer ${
              shortTurnRule.enabled
                ? 'bg-emerald-500 text-slate-950 border-emerald-300 shadow'
                : 'bg-slate-800 text-slate-300 border-slate-700 hover:bg-slate-700'
            }`}
          >
            {shortTurnRule.enabled ? '區間車交路：已啟用' : '區間車交路：已關閉'}
          </button>
        </div>

        {/* Ratio 1:1 vs 2:1 + Active Period Pills */}
        <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 pt-1">
          <div className="sm:col-span-5 space-y-1">
            <span className="text-[11px] text-slate-400">全程 : 區間開行比例</span>
            <div className="grid grid-cols-2 gap-1.5">
              {(['1:1', '2:1'] as const).map((ratio) => {
                const active = shortTurnRule.enabled && shortTurnRule.ratio === ratio;
                return (
                  <button
                    key={ratio}
                    type="button"
                    onClick={() => setShortTurnRatio(ratio)}
                    className={`px-2.5 py-1.5 rounded-lg border text-xs font-mono font-semibold transition cursor-pointer ${
                      active
                        ? 'bg-amber-400/20 text-amber-300 border-amber-400'
                        : 'bg-slate-900 text-slate-400 border-slate-800 hover:border-slate-700'
                    }`}
                  >
                    {ratio} {ratio === '1:1' ? '(核心班距÷2)' : '(每2全程+1區間)'}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="sm:col-span-7 space-y-1">
            <span className="text-[11px] text-slate-400">區間車運行時段（點擊切換）：</span>
            <div className="flex flex-wrap gap-1.5">
              {DAY_PERIODS.map((p) => {
                const active =
                  shortTurnRule.enabled && shortTurnRule.activePeriods.includes(p.id);
                const isEveningConflict =
                  p.id === 'EVENING' && active && r19Config.stagedCount >= 2;
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => toggleShortTurnPeriod(p.id)}
                    className={`px-2.5 py-1 rounded-lg border text-xs font-mono transition cursor-pointer ${
                      isEveningConflict
                        ? 'bg-rose-500/30 text-rose-200 border-rose-400 font-bold'
                        : active
                          ? 'bg-emerald-500/20 text-emerald-300 border-emerald-400/60 font-semibold'
                          : 'bg-slate-900 text-slate-400 border-slate-800 hover:border-slate-700'
                    }`}
                  >
                    {SHORT_PERIOD_LABELS[p.id]}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      {/* Concert Empty-Train Staging Panel */}
      <div
        className={`rounded-xl border p-3 space-y-3 ${
          hasConcert
            ? 'bg-gradient-to-br from-slate-950 via-slate-950 to-amber-950/25 border-amber-500/40'
            : 'bg-slate-950/75 border-slate-800'
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="text-xs font-bold text-amber-300">
                🏟️ 演唱會散場預藏空車調度台（20:45 進駐待命 → 雙波南下疏運）
              </h3>
              <span className="text-[10px] font-mono tabular-nums px-2 py-0.5 rounded bg-slate-900 text-slate-200 border border-slate-700">
                已配置預藏空車：{totalStaged} / 5 列
              </span>
            </div>
            <p className="text-[11px] text-slate-400 mt-0.5">
              R17 世運站無袋型軌！預藏空車釋出後將執行「R19→R17→R10 折返 R19 再南下 R17→R10」兩波高密度載客
            </p>
          </div>
        </div>

        {/* Explicit Cost & R19 Pocket Track Conflict Notices */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
          {/* Slot 1: R19 Pocket Track (0..2 trains) */}
          <div
            className={`rounded-xl p-3 border space-y-2 ${
              r19PocketConflict
                ? 'bg-rose-950/50 border-rose-500/70'
                : 'bg-slate-900/90 border-slate-800'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="text-xs font-bold text-slate-100">
                  R19 楠梓科技園區・袋型軌
                </div>
                <div className="text-[10px] text-slate-400 font-mono">
                  容量上限 2 列｜發車後 +4m 直達 R17 世運月台
                </div>
              </div>
              <span className="text-xs font-mono tabular-nums font-bold text-amber-300">
                {r19Config.stagedCount} / 2 列
              </span>
            </div>

            {/* 0 / 1 / 2 Count Selector */}
            <div className="grid grid-cols-3 gap-1.5">
              {[0, 1, 2].map((cnt) => {
                const active = r19Config.stagedCount === cnt;
                return (
                  <button
                    key={cnt}
                    type="button"
                    onClick={() => updateStagingSlot('R19_POCKET', { stagedCount: cnt })}
                    className={`py-1.5 px-2 rounded-lg border text-xs font-mono font-semibold transition cursor-pointer ${
                      active
                        ? cnt === 2 && shortTurnRule.enabled && shortTurnRule.activePeriods.includes('EVENING')
                          ? 'bg-rose-500 text-white border-rose-300'
                          : 'bg-amber-400 text-slate-950 border-amber-200'
                        : 'bg-slate-950 text-slate-300 border-slate-800 hover:border-slate-700'
                    }`}
                  >
                    {cnt === 0 ? '0 列 (不藏)' : cnt === 1 ? '1 列 (保區間)' : '2 列 (滿袋型)'}
                  </button>
                );
              })}
            </div>

            {/* Release Time Slider (21:15 .. 21:40) */}
            <div className="space-y-1 pt-1">
              <div className="flex justify-between text-[11px] font-mono tabular-nums">
                <span className="text-slate-400">
                  釋出時刻：<strong className="text-slate-100">{formatSimTime(r19Config.releaseTimeSec, false)}</strong>
                </span>
                <span className="text-emerald-300">
                  首班抵 R17：{formatSimTime(r19FirstArriveR17Sec, false)}
                </span>
              </div>
              <input
                type="range"
                min={21 * 3600 + 15 * 60}
                max={21 * 3600 + 40 * 60}
                step={60}
                value={r19Config.releaseTimeSec}
                onChange={(e) =>
                  updateStagingSlot('R19_POCKET', { releaseTimeSec: Number(e.target.value) })
                }
                className="w-full accent-amber-400 cursor-pointer h-1.5 bg-slate-800 rounded-lg"
                aria-label="R19袋型軌預藏車發車時間"
              />
              <div className="flex items-center justify-between text-[10px] font-mono text-slate-500">
                <span>21:15</span>
                <div className="flex items-center gap-1">
                  <span>連發間隔:</span>
                  {([150, 180] as const).map((sec) => (
                    <button
                      key={sec}
                      type="button"
                      onClick={() =>
                        updateStagingSlot('R19_POCKET', { headwayBetweenReleasesSec: sec })
                      }
                      className={`px-1.5 py-0.2 rounded border cursor-pointer ${
                        r19Config.headwayBetweenReleasesSec === sec
                          ? 'bg-slate-700 text-amber-300 border-amber-400/50'
                          : 'bg-slate-950 text-slate-400 border-slate-800'
                      }`}
                    >
                      {sec}s
                    </button>
                  ))}
                </div>
                <span>21:40</span>
              </div>
            </div>

            {/* R19 Pocket Track Topology Warning */}
            <div
              className={`rounded-lg px-2.5 py-1.5 text-[11px] leading-snug border ${
                r19Config.stagedCount >= 2
                  ? 'bg-rose-500/15 border-rose-500/40 text-rose-200'
                  : 'bg-slate-950/80 border-slate-800 text-slate-400'
              }`}
            >
              ⚠️ <strong>袋型軌佔位約束</strong>：R19 袋型軌僅 2 股；預藏 <strong>2 列</strong>時{' '}
              <span className="font-mono">20:45</span> 起將封鎖晚間區間車折返（預藏 1 列則保留 1 股可共存）。
            </div>
          </div>

          {/* Slot 2: North Depot R24 Conversion Track (0..3 trains) */}
          <div className="rounded-xl p-3 border bg-slate-900/90 border-slate-800 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="text-xs font-bold text-slate-100">
                  R24 北機廠轉換軌・儲車股道
                </div>
                <div className="text-[10px] text-slate-400 font-mono">
                  容量上限 3 列｜迴送 10m 至 R19 + 4m 達 R17 世運
                </div>
              </div>
              <span className="text-xs font-mono tabular-nums font-bold text-cyan-300">
                {r24Config.stagedCount} / 3 列
              </span>
            </div>

            {/* 0 / 1 / 2 / 3 Count Selector */}
            <div className="grid grid-cols-4 gap-1.5">
              {[0, 1, 2, 3].map((cnt) => {
                const active = r24Config.stagedCount === cnt;
                return (
                  <button
                    key={cnt}
                    type="button"
                    onClick={() =>
                      updateStagingSlot('NORTH_DEPOT_R24', { stagedCount: cnt })
                    }
                    className={`py-1.5 px-2 rounded-lg border text-xs font-mono font-semibold transition cursor-pointer ${
                      active
                        ? 'bg-cyan-400 text-slate-950 border-cyan-200'
                        : 'bg-slate-950 text-slate-300 border-slate-800 hover:border-slate-700'
                    }`}
                  >
                    {cnt} 列
                  </button>
                );
              })}
            </div>

            {/* Release Time Slider (21:15 .. 21:40) */}
            <div className="space-y-1 pt-1">
              <div className="flex justify-between text-[11px] font-mono tabular-nums">
                <span className="text-slate-400">
                  機廠發車：<strong className="text-slate-100">{formatSimTime(r24Config.releaseTimeSec, false)}</strong>
                </span>
                <span className="text-cyan-300">
                  首班抵 R17：{formatSimTime(r24FirstArriveR17Sec, false)}
                </span>
              </div>
              <input
                type="range"
                min={21 * 3600 + 15 * 60}
                max={21 * 3600 + 40 * 60}
                step={60}
                value={r24Config.releaseTimeSec}
                onChange={(e) =>
                  updateStagingSlot('NORTH_DEPOT_R24', {
                    releaseTimeSec: Number(e.target.value),
                  })
                }
                className="w-full accent-cyan-400 cursor-pointer h-1.5 bg-slate-800 rounded-lg"
                aria-label="北機廠轉換軌預藏車發車時間"
              />
              <div className="flex items-center justify-between text-[10px] font-mono text-slate-500">
                <span>21:15</span>
                <div className="flex items-center gap-1">
                  <span>連發間隔:</span>
                  {([150, 180] as const).map((sec) => (
                    <button
                      key={sec}
                      type="button"
                      onClick={() =>
                        updateStagingSlot('NORTH_DEPOT_R24', {
                          headwayBetweenReleasesSec: sec,
                        })
                      }
                      className={`px-1.5 py-0.2 rounded border cursor-pointer ${
                        r24Config.headwayBetweenReleasesSec === sec
                          ? 'bg-slate-700 text-cyan-300 border-cyan-400/50'
                          : 'bg-slate-950 text-slate-400 border-slate-800'
                      }`}
                    >
                      {sec}s
                    </button>
                  ))}
                </div>
                <span>21:40</span>
              </div>
            </div>

            {/* Deadhead & Standby Overtime Notice */}
            <div className="rounded-lg px-2.5 py-1.5 text-[11px] leading-snug bg-slate-950/80 border border-slate-800 text-slate-400">
              💰 <strong>待機加班與迴送成本</strong>：不佔用 R19 袋型軌，但空跑 6.0 km 計{' '}
              <strong className="text-cyan-300">0.65x 迴送電費</strong>，且所有預藏車駕駛自 20:45 起計{' '}
              <strong className="text-amber-300">1.35x 夜間待機加班津貼</strong>。
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
