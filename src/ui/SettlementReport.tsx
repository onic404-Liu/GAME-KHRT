import { SCENARIOS } from '../data/scenarios';
import { useGameStore } from '../store/useGameStore';
import { formatNtd } from './formatters';

interface StackSegment {
  id: string;
  label: string;
  amount: number;
  color: string;
}

export function SettlementReport() {
  const scenarioId = useGameStore((s) => s.scenarioId);
  const report = useGameStore((s) => s.report);
  const validation = useGameStore((s) => s.validation);
  const setMareyOpen = useGameStore((s) => s.setMareyOpen);

  const scenario = SCENARIOS[scenarioId];

  if (!report) {
    return (
      <section className="rounded-2xl bg-slate-900/85 border border-slate-800 p-4 text-center space-y-2 shadow-lg">
        <h2 className="text-sm font-bold text-slate-100">📊 單日營運損益結算與考核評鑑</h2>
        <p className="text-xs text-rose-300">
          目前班表存在配線或車隊超限衝突，請先於上方調度台排除紅燈警訊以產出損益結算。
        </p>
      </section>
    );
  }

  const { pnl, balking, ridership, psiBreakdown, eventSlaResults, objectiveChecks } = report;
  const eveningPsi: number | undefined = report.eveningPsiScore;

  const grossRevenue =
    pnl.fareRevenueTpass +
    pnl.fareRevenueSingle +
    pnl.fareRevenueTourist +
    pnl.commercialAndIpRevenue +
    pnl.eventBonusRevenue;

  const totalCost =
    pnl.electricityCost +
    pnl.driverWageCost +
    pnl.standbyOvertimeCost +
    pnl.rollingStockMaintCost +
    pnl.fixedStationAndAdminCost +
    pnl.slaPenaltyCost;

  const totalOpportunityLoss =
    balking.preTripLostRevenueNtd + balking.platformBalkedRevenueNtd;

  const totalPlatformBalkedRiders =
    balking.platformBalkedByClass.TPASS +
    balking.platformBalkedByClass.SINGLE +
    balking.platformBalkedByClass.TOURIST;

  const revenueSegments: StackSegment[] = [
    { id: 'tpass', label: 'TPASS 月票', amount: pnl.fareRevenueTpass, color: '#38bdf8' },
    { id: 'single', label: '一般單程票', amount: pnl.fareRevenueSingle, color: '#34d399' },
    { id: 'tourist', label: '觀光／活動票', amount: pnl.fareRevenueTourist, color: '#fbbf24' },
    { id: 'comm', label: '商業與阿橘IP', amount: pnl.commercialAndIpRevenue, color: '#fb923c' },
    { id: 'bonus', label: '疏運市府獎金', amount: pnl.eventBonusRevenue, color: '#fde047' },
  ].filter((seg) => seg.amount > 0);

  const costSegments: StackSegment[] = [
    { id: 'elec', label: '分時電費', amount: pnl.electricityCost, color: '#fb7185' },
    { id: 'driver', label: '司機薪資', amount: pnl.driverWageCost, color: '#818cf8' },
    { id: 'standby', label: '預藏待機加班', amount: pnl.standbyOvertimeCost, color: '#e879f9' },
    { id: 'maint', label: '車公里維修', amount: pnl.rollingStockMaintCost, color: '#60a5fa' },
    { id: 'fixed', label: '機電行政固定', amount: pnl.fixedStationAndAdminCost, color: '#64748b' },
    { id: 'penalty', label: 'SLA 違約罰款', amount: pnl.slaPenaltyCost, color: '#ef4444' },
  ].filter((seg) => seg.amount > 0);

  // SVG Waterfall / Stacked Comparison Chart coordinate helpers
  const svgW = 680;
  const svgH = 186;
  const barLeft = 108;
  const barRightPad = 128;
  const barMaxW = svgW - barLeft - barRightPad;
  const axisMax = Math.max(1, grossRevenue + totalOpportunityLoss, totalCost) * 1.02;
  const toW = (val: number) => Math.max(0, (val / axisMax) * barMaxW);

  const revTotalW = toW(grossRevenue);
  const oppLossW = toW(totalOpportunityLoss);
  const costTotalW = toW(totalCost);
  const bridgeStartX = barLeft + Math.min(revTotalW, costTotalW);
  const bridgeW = Math.max(2, Math.abs(revTotalW - costTotalW));

  // Next-day multiplier delta & regime
  const baseM = scenario.baseMultiplier;
  const nextM = report.nextDayMultiplier;
  const deltaM = nextM - baseM;
  const multiplierRegime =
    report.psiScore < 75
      ? '服務崩壞流失期 (α=0.14)'
      : baseM < 1.0
        ? '低谷復原期 (α=0.10)'
        : '口碑飽和成長期 (α=0.06 + 阻尼)';

  const psiFactors = [
    {
      id: 'wait',
      label: '候車時間扣分',
      weightLabel: '權重 30%',
      rawScore: psiBreakdown.waitPenalty,
      weightedDeduction: 0.3 * psiBreakdown.waitPenalty,
      barColor: 'bg-amber-400',
    },
    {
      id: 'balk',
      label: '棄乘與留置扣分',
      weightLabel: '權重 25%',
      rawScore: psiBreakdown.balkLeftPenalty,
      weightedDeduction: 0.25 * psiBreakdown.balkLeftPenalty,
      barColor: 'bg-rose-500',
    },
    {
      id: 'crowd',
      label: '車廂擁擠扣分',
      weightLabel: '權重 25%',
      rawScore: psiBreakdown.crowdPenalty,
      weightedDeduction: 0.25 * psiBreakdown.crowdPenalty,
      barColor: 'bg-orange-400',
    },
    {
      id: 'punctuality',
      label: `準點率扣分（誤點率 ${(psiBreakdown.delayedTripRatio * 100).toFixed(1)}%）`,
      weightLabel: '權重 20%',
      rawScore: psiBreakdown.punctualityPenalty,
      weightedDeduction: 0.2 * psiBreakdown.punctualityPenalty,
      barColor: 'bg-indigo-400',
    },
  ];

  const eventSla = eventSlaResults[0] ?? null;

  return (
    <section className="rounded-2xl bg-slate-900/85 border border-slate-800 p-3.5 space-y-4 shadow-lg">
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-2.5">
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-sm font-bold tracking-wide text-slate-100">
              📊 單日營運損益表 (P&amp;L)、滿意度與執照考核結算
            </h2>
            {!validation.isValid && (
              <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-rose-500/20 text-rose-300 border border-rose-500/40">
                ⚠️ 顯示修改前最後合法班表結果
              </span>
            )}
          </div>
          <p className="text-[11px] text-slate-400 font-mono tabular-nums">
            全日總運量 {ridership.totalBoarded.toLocaleString()} 人次（TPASS{' '}
            {ridership.byClass.TPASS.toLocaleString()} · 單程{' '}
            {ridership.byClass.SINGLE.toLocaleString()} · 觀光{' '}
            {ridership.byClass.TOURIST.toLocaleString()}）｜滿載留置{' '}
            {ridership.leftBehindCount.toLocaleString()} 人次
          </p>
        </div>

        <button
          type="button"
          onClick={() => setMareyOpen(true)}
          className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-amber-300 border border-slate-700 text-xs font-semibold transition cursor-pointer"
        >
          📈 對照運行圖診斷
        </button>
      </div>

      {/* Top KPI Strip: Net Income, Full-Day PSI, Evening PSI, Next-Day Multiplier */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <div className="rounded-xl bg-slate-950/85 border border-slate-800 p-2.5">
          <div className="text-[11px] text-slate-400">單日營運淨利</div>
          <div
            className={`text-base sm:text-lg font-mono tabular-nums font-bold mt-0.5 ${
              pnl.netIncomeNtd >= 0 ? 'text-emerald-400' : 'text-rose-400'
            }`}
          >
            {formatNtd(pnl.netIncomeNtd, true)}
          </div>
          <div className="text-[10px] font-mono tabular-nums text-slate-500">
            營收 {formatNtd(grossRevenue)}
          </div>
        </div>

        <div className="rounded-xl bg-slate-950/85 border border-slate-800 p-2.5">
          <div className="text-[11px] text-slate-400">全日加權 PSI</div>
          <div
            className={`text-base sm:text-lg font-mono tabular-nums font-bold mt-0.5 ${
              report.psiScore >= scenario.objectives.minPsi
                ? 'text-emerald-300'
                : 'text-rose-400'
            }`}
          >
            {report.psiScore.toFixed(1)}{' '}
            <span className="text-xs font-normal text-slate-400">
              / 門檻 {scenario.objectives.minPsi}
            </span>
          </div>
          <div className="text-[10px] font-mono text-slate-500">早晚尖峰 1.4x 權重</div>
        </div>

        <div className="rounded-xl bg-slate-950/85 border border-slate-800 p-2.5">
          <div className="text-[11px] text-slate-400">
            {eveningPsi !== undefined ? '晚間 PSI (19:30–23:00)' : '機會流失總額'}
          </div>
          {eveningPsi !== undefined ? (
            <>
              <div
                className={`text-base sm:text-lg font-mono tabular-nums font-bold mt-0.5 ${
                  eveningPsi >= 75 ? 'text-amber-300' : 'text-rose-300'
                }`}
              >
                {eveningPsi.toFixed(1)}
              </div>
              <div className="text-[10px] font-mono text-slate-500">
                反映晚間區間車服務品質
              </div>
            </>
          ) : (
            <>
              <div className="text-base sm:text-lg font-mono tabular-nums font-bold mt-0.5 text-rose-300">
                {formatNtd(-totalOpportunityLoss)}
              </div>
              <div className="text-[10px] font-mono text-slate-500">勸退＋棄乘蒸發票收</div>
            </>
          )}
        </div>

        <div className="rounded-xl bg-slate-950/85 border border-slate-800 p-2.5">
          <div className="text-[11px] text-slate-400">次日客流乘數 M₍d+1₎</div>
          <div className="text-base sm:text-lg font-mono tabular-nums font-bold mt-0.5 text-slate-100 flex items-baseline gap-1.5">
            <span>{nextM.toFixed(3)}x</span>
            <span
              className={`text-[11px] ${
                deltaM >= 0 ? 'text-emerald-400' : 'text-rose-400'
              }`}
            >
              ({deltaM >= 0 ? '+' : ''}
              {deltaM.toFixed(3)})
            </span>
          </div>
          <div className="text-[10px] font-mono text-slate-500 truncate">
            {multiplierRegime}
          </div>
        </div>
      </div>

      {/* Pure React <svg> Revenue vs Cost Stacked / Waterfall Comparison Chart */}
      <div className="rounded-xl bg-slate-950/85 border border-slate-800 p-3 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-bold text-slate-200">
            營收結構 vs. 營運成本水平堆疊瀑布圖（含潛在勸退／棄乘機會流失）
          </h3>
          <span className="text-[10px] font-mono text-slate-400">
            純向量即時繪製 · 單位：新臺幣 (NT$)
          </span>
        </div>

        <div className="w-full overflow-x-auto">
          <svg
            viewBox={`0 0 ${svgW} ${svgH}`}
            className="w-full min-w-[500px] h-auto select-none"
            role="img"
            aria-label="單日營業收入與成本水平堆疊瀑布比較圖"
          >
            <defs>
              <pattern
                id="oppLossHatch"
                width="8"
                height="8"
                patternTransform="rotate(45 0 0)"
                patternUnits="userSpaceOnUse"
              >
                <line
                  x1="0"
                  y1="0"
                  x2="0"
                  y2="8"
                  stroke="#fb7185"
                  strokeWidth="2"
                  strokeOpacity="0.45"
                />
              </pattern>
            </defs>

            {/* Subtle vertical reference gridlines */}
            {[0, 0.25, 0.5, 0.75, 1].map((tick) => {
              const x = barLeft + tick * barMaxW;
              return (
                <line
                  key={tick}
                  x1={x}
                  y1={12}
                  x2={x}
                  y2={172}
                  stroke="#1e293b"
                  strokeWidth="1"
                  strokeDasharray={tick === 0 ? undefined : '3 3'}
                />
              );
            })}

            {/* ROW 1: Gross Revenue Stacked Bar + Opportunity Loss Ghost Extension */}
            <text
              x={barLeft - 10}
              y={39}
              textAnchor="end"
              fill="#e2e8f0"
              fontSize="12"
              fontWeight="700"
            >
              營業總收入
            </text>
            <rect
              x={barLeft}
              y={20}
              width={barMaxW}
              height={28}
              rx={5}
              fill="#0f172a"
            />
            {(() => {
              let cursorX = barLeft;
              return revenueSegments.map((seg) => {
                const w = toW(seg.amount);
                const x = cursorX;
                cursorX += w;
                return (
                  <rect
                    key={seg.id}
                    x={x}
                    y={20}
                    width={Math.max(0, w)}
                    height={28}
                    fill={seg.color}
                  >
                    <title>
                      {seg.label}: {formatNtd(seg.amount)}
                    </title>
                  </rect>
                );
              });
            })()}
            {totalOpportunityLoss > 0 && (
              <g>
                <rect
                  x={barLeft + revTotalW}
                  y={20}
                  width={oppLossW}
                  height={28}
                  fill="url(#oppLossHatch)"
                  stroke="#fb7185"
                  strokeWidth="1"
                  strokeDasharray="3 2"
                >
                  <title>
                    事前勸退＋月台棄乘機會流失: {formatNtd(-totalOpportunityLoss)}
                  </title>
                </rect>
              </g>
            )}
            <text
              x={barLeft + revTotalW + oppLossW + 8}
              y={38}
              fill="#34d399"
              fontSize="12"
              fontWeight="700"
              fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
            >
              {formatNtd(grossRevenue)}
            </text>

            {/* ROW 2: Total Operating Cost Stacked Bar */}
            <text
              x={barLeft - 10}
              y={97}
              textAnchor="end"
              fill="#e2e8f0"
              fontSize="12"
              fontWeight="700"
            >
              營業總支出
            </text>
            <rect
              x={barLeft}
              y={78}
              width={barMaxW}
              height={28}
              rx={5}
              fill="#0f172a"
            />
            {(() => {
              let cursorX = barLeft;
              return costSegments.map((seg) => {
                const w = toW(seg.amount);
                const x = cursorX;
                cursorX += w;
                return (
                  <rect
                    key={seg.id}
                    x={x}
                    y={78}
                    width={Math.max(0, w)}
                    height={28}
                    fill={seg.color}
                  >
                    <title>
                      {seg.label}: {formatNtd(seg.amount)}
                    </title>
                  </rect>
                );
              });
            })()}
            <text
              x={barLeft + costTotalW + 8}
              y={96}
              fill="#fda4af"
              fontSize="12"
              fontWeight="700"
              fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
            >
              {formatNtd(totalCost)}
            </text>

            {/* Waterfall Connector Drop Lines */}
            <line
              x1={barLeft + revTotalW}
              y1={48}
              x2={barLeft + revTotalW}
              y2={136}
              stroke="#475569"
              strokeWidth="1"
              strokeDasharray="3 3"
            />
            <line
              x1={barLeft + costTotalW}
              y1={106}
              x2={barLeft + costTotalW}
              y2={136}
              stroke="#475569"
              strokeWidth="1"
              strokeDasharray="3 3"
            />

            {/* ROW 3: Waterfall Net Income Bridge */}
            <text
              x={barLeft - 10}
              y={154}
              textAnchor="end"
              fill={pnl.netIncomeNtd >= 0 ? '#6ee7b7' : '#fda4af'}
              fontSize="12"
              fontWeight="700"
            >
              單日淨利差額
            </text>
            <rect
              x={barLeft}
              y={136}
              width={barMaxW}
              height={26}
              rx={5}
              fill="#0f172a"
            />
            <rect
              x={bridgeStartX}
              y={136}
              width={bridgeW}
              height={26}
              rx={4}
              fill={pnl.netIncomeNtd >= 0 ? '#10b981' : '#f43f5e'}
            />
            <text
              x={bridgeStartX + bridgeW + 8}
              y={153}
              fill={pnl.netIncomeNtd >= 0 ? '#34d399' : '#fb7185'}
              fontSize="12.5"
              fontWeight="800"
              fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
            >
              {formatNtd(pnl.netIncomeNtd, true)}
            </text>
          </svg>
        </div>

        {/* Compact Color Swatch Legend */}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] font-mono text-slate-300 pt-1 border-t border-slate-800/80">
          {revenueSegments.map((seg) => (
            <span key={seg.id} className="inline-flex items-center gap-1">
              <i
                className="w-2.5 h-2.5 rounded-xs inline-block"
                style={{ backgroundColor: seg.color }}
              />
              {seg.label}
            </span>
          ))}
          {totalOpportunityLoss > 0 && (
            <span className="inline-flex items-center gap-1 text-rose-300">
              <i className="w-2.5 h-2.5 rounded-xs border border-dashed border-rose-400 inline-block" />
              勸退／棄乘流失
            </span>
          )}
          <span className="text-slate-600">|</span>
          {costSegments.map((seg) => (
            <span key={seg.id} className="inline-flex items-center gap-1">
              <i
                className="w-2.5 h-2.5 rounded-xs inline-block"
                style={{ backgroundColor: seg.color }}
              />
              {seg.label}
            </span>
          ))}
        </div>
      </div>

      {/* Detailed P&L Financial Table (tabular-nums) */}
      <div className="rounded-xl bg-slate-950/85 border border-slate-800 overflow-hidden">
        <table className="w-full text-xs font-mono tabular-nums border-collapse">
          <thead>
            <tr className="bg-slate-900/90 border-b border-slate-800 text-slate-400 text-[11px]">
              <th className="text-left py-2 px-3 font-semibold">會計科目與營運明細</th>
              <th className="text-right py-2 px-3 font-semibold">單日金額 (NT$)</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/70">
            {/* Revenues Section */}
            <tr className="bg-emerald-950/20">
              <td colSpan={2} className="py-1.5 px-3 text-[11px] font-bold text-emerald-300">
                ➕ 營業收入 (Operating Revenues)
              </td>
            </tr>
            <tr>
              <td className="py-1.5 px-3 text-slate-200">
                TPASS 通勤月票分攤票收{' '}
                <span className="text-[10px] text-slate-400">
                  ({ridership.byClass.TPASS.toLocaleString()} 人次 · 0.48x 折算)
                </span>
              </td>
              <td className="py-1.5 px-3 text-right text-emerald-300">
                {formatNtd(pnl.fareRevenueTpass, true)}
              </td>
            </tr>
            <tr>
              <td className="py-1.5 px-3 text-slate-200">
                一般單程／電子票證票收{' '}
                <span className="text-[10px] text-slate-400">
                  ({ridership.byClass.SINGLE.toLocaleString()} 人次 · 0.85x 折算)
                </span>
              </td>
              <td className="py-1.5 px-3 text-right text-emerald-300">
                {formatNtd(pnl.fareRevenueSingle, true)}
              </td>
            </tr>
            <tr>
              <td className="py-1.5 px-3 text-slate-200">
                觀光／高鐵／活動全額票收{' '}
                <span className="text-[10px] text-slate-400">
                  ({ridership.byClass.TOURIST.toLocaleString()} 人次 · 1.00x 全額)
                </span>
              </td>
              <td className="py-1.5 px-3 text-right text-emerald-300">
                {formatNtd(pnl.fareRevenueTourist, true)}
              </td>
            </tr>
            <tr>
              <td className="py-1.5 px-3 text-slate-200">
                車站商業與阿橘站長 IP 收入{' '}
                <span className="text-[10px] text-slate-400">(S/A/B/C 分級店鋪與聯名周邊)</span>
              </td>
              <td className="py-1.5 px-3 text-right text-emerald-300">
                {formatNtd(pnl.commercialAndIpRevenue, true)}
              </td>
            </tr>
            <tr>
              <td className="py-1.5 px-3 text-slate-200">
                大型活動疏運市府獎金{' '}
                {eventSla && (
                  <span className="text-[10px] text-amber-300">
                    ({eventSla.grade} · {eventSla.clearDurationMin.toFixed(1)}m 清空)
                  </span>
                )}
              </td>
              <td className="py-1.5 px-3 text-right text-amber-300 font-semibold">
                {formatNtd(pnl.eventBonusRevenue, pnl.eventBonusRevenue > 0)}
              </td>
            </tr>

            {/* Highlighted Opportunity / Balking Losses Section (per DESIGN_PLAN.md v2.2) */}
            <tr className="bg-amber-950/35">
              <td
                colSpan={2}
                className="py-1.5 px-3 text-[11px] font-bold text-amber-300 flex flex-wrap items-center justify-between gap-1"
              >
                <span>⚠️ 潛在票收機會流失診斷（已自上方實收票款扣除，不重複扣減）</span>
              </td>
            </tr>
            <tr className="bg-rose-950/20">
              <td className="py-1.5 px-3 text-amber-100">
                因班距過長流失（事前勸退）{' '}
                <span className="text-[10px] text-rose-300">
                  (班距 &gt;12m 轉移流失 {balking.preTripLostTrips.toLocaleString()} 旅次)
                </span>
              </td>
              <td className="py-1.5 px-3 text-right text-rose-300 font-semibold">
                {balking.preTripLostRevenueNtd > 0
                  ? formatNtd(-balking.preTripLostRevenueNtd)
                  : 'NT$0'}
              </td>
            </tr>
            <tr className="bg-rose-950/20">
              <td className="py-1.5 px-3 text-amber-100">
                <div>月台超預期延誤棄乘流失</div>
                <div className="text-[10px] text-rose-300/90 mt-0.5">
                  共 {totalPlatformBalkedRiders.toLocaleString()} 人棄乘（TPASS{' '}
                  {balking.platformBalkedByClass.TPASS.toLocaleString()} / 單程{' '}
                  {balking.platformBalkedByClass.SINGLE.toLocaleString()} / 觀光{' '}
                  {balking.platformBalkedByClass.TOURIST.toLocaleString()}）
                  {balking.worstStationId ? ` · 重災站 ${balking.worstStationId}` : ''}
                </div>
              </td>
              <td className="py-1.5 px-3 text-right text-rose-300 font-semibold align-top">
                {balking.platformBalkedRevenueNtd > 0
                  ? formatNtd(-balking.platformBalkedRevenueNtd)
                  : 'NT$0'}
              </td>
            </tr>

            {/* Operating Costs Section */}
            <tr className="bg-rose-950/25">
              <td colSpan={2} className="py-1.5 px-3 text-[11px] font-bold text-rose-300">
                ➖ 營業成本與罰款支出 (Operating Costs &amp; Penalties)
              </td>
            </tr>
            <tr>
              <td className="py-1.5 px-3 text-slate-200">
                牽引與車站分時電費{' '}
                <span className="text-[10px] text-slate-400">
                  (尖峰 2.15x / 平峰 1.45x / 空車迴送 0.65x)
                </span>
              </td>
              <td className="py-1.5 px-3 text-right text-rose-300">
                {formatNtd(-pnl.electricityCost)}
              </td>
            </tr>
            <tr>
              <td className="py-1.5 px-3 text-slate-200">
                司機員執勤薪資{' '}
                <span className="text-[10px] text-slate-400">(深夜收班 1.35x 加成)</span>
              </td>
              <td className="py-1.5 px-3 text-right text-rose-300">
                {formatNtd(-pnl.driverWageCost)}
              </td>
            </tr>
            <tr>
              <td className="py-1.5 px-3 text-slate-200">
                預藏待命與夜間加班津貼{' '}
                <span className="text-[10px] text-slate-400">
                  (袋型軌／北機廠預藏待命 1.35x 津貼)
                </span>
              </td>
              <td className="py-1.5 px-3 text-right text-fuchsia-300">
                {pnl.standbyOvertimeCost > 0
                  ? formatNtd(-pnl.standbyOvertimeCost)
                  : 'NT$0'}
              </td>
            </tr>
            <tr>
              <td className="py-1.5 px-3 text-slate-200">電聯車車公里維修攤提</td>
              <td className="py-1.5 px-3 text-right text-rose-300">
                {formatNtd(-pnl.rollingStockMaintCost)}
              </td>
            </tr>
            <tr>
              <td className="py-1.5 px-3 text-slate-200">每日車站機電與行政固定成本</td>
              <td className="py-1.5 px-3 text-right text-rose-300">
                {formatNtd(-pnl.fixedStationAndAdminCost)}
              </td>
            </tr>
            <tr>
              <td className="py-1.5 px-3 text-slate-200">SLA 違約與疏運失敗罰款</td>
              <td
                className={`py-1.5 px-3 text-right ${
                  pnl.slaPenaltyCost > 0 ? 'text-rose-400 font-bold' : 'text-slate-500'
                }`}
              >
                {pnl.slaPenaltyCost > 0 ? formatNtd(-pnl.slaPenaltyCost) : 'NT$0'}
              </td>
            </tr>

            {/* Bottom Line Net Income */}
            <tr className="bg-slate-900 border-t-2 border-slate-700">
              <td className="py-2.5 px-3 text-sm font-bold text-slate-100">
                單日營運淨利 (Net Income)
              </td>
              <td
                className={`py-2.5 px-3 text-right text-sm sm:text-base font-extrabold ${
                  pnl.netIncomeNtd >= 0 ? 'text-emerald-400' : 'text-rose-400'
                }`}
              >
                {formatNtd(pnl.netIncomeNtd, true)}
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      {/* Event SLA Card (when scenario has eventSlaResults) */}
      {eventSla && (
        <div className="rounded-xl bg-slate-950/85 border border-amber-500/35 p-3 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-bold text-amber-300">
              🏟️ 大型活動散場 SLA 結算（{eventSla.stationId} · 總散場{' '}
              {eventSla.totalDispersalRiders.toLocaleString()} 人）
            </span>
            <span
              className={`text-xs font-mono font-bold px-2.5 py-0.5 rounded border ${
                eventSla.grade === 'GOLD'
                  ? 'bg-amber-400/20 text-amber-300 border-amber-400/60'
                  : eventSla.grade === 'PASS'
                    ? 'bg-emerald-500/20 text-emerald-300 border-emerald-400/50'
                    : 'bg-rose-500/25 text-rose-300 border-rose-400/60'
              }`}
            >
              評等：{eventSla.grade}（清場 {eventSla.clearDurationMin.toFixed(1)} 分鐘）
            </span>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px] font-mono tabular-nums">
            <div className="bg-slate-900 rounded-lg px-2.5 py-1.5 border border-slate-800">
              <div className="text-slate-400">南下清場耗時</div>
              <div className="text-slate-100 font-bold">
                {eventSla.southboundClearMin.toFixed(1)} 分
              </div>
            </div>
            <div className="bg-slate-900 rounded-lg px-2.5 py-1.5 border border-slate-800">
              <div className="text-slate-400">北上清場耗時</div>
              <div className="text-slate-100 font-bold">
                {eventSla.northboundClearMin.toFixed(1)} 分
              </div>
            </div>
            <div className="bg-slate-900 rounded-lg px-2.5 py-1.5 border border-slate-800">
              <div className="text-slate-400">收班未載完滯留</div>
              <div
                className={`font-bold ${
                  eventSla.remainingUnserved > 0 ? 'text-rose-400' : 'text-emerald-300'
                }`}
              >
                {eventSla.remainingUnserved.toLocaleString()} 人
              </div>
            </div>
            <div className="bg-slate-900 rounded-lg px-2.5 py-1.5 border border-slate-800">
              <div className="text-slate-400">獎懲結算金額</div>
              <div
                className={`font-bold ${
                  eventSla.bonusOrPenaltyNtd >= 0 ? 'text-amber-300' : 'text-rose-400'
                }`}
              >
                {formatNtd(eventSla.bonusOrPenaltyNtd, true)}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* PSI 4-Factor Penalty Breakdown + Objective Checklist */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {/* PSI 4-Factor Penalty Bars */}
        <div className="rounded-xl bg-slate-950/85 border border-slate-800 p-3 space-y-2.5">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-bold text-slate-200">
              旅客服務滿意度 (PSI) 四大扣分因子拆解
            </h3>
            <span className="text-xs font-mono tabular-nums font-bold text-amber-300">
              PSI {report.psiScore.toFixed(1)} / 100
            </span>
          </div>

          <div className="space-y-2">
            {psiFactors.map((f) => (
              <div key={f.id} className="space-y-1 text-[11px] font-mono tabular-nums">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-300 truncate">{f.label}</span>
                  <span className="text-slate-400 shrink-0">
                    {f.weightLabel} · 扣{' '}
                    <strong className="text-rose-300">
                      -{f.weightedDeduction.toFixed(1)}
                    </strong>
                  </span>
                </div>
                <div className="h-2 rounded-full bg-slate-900 border border-slate-800 overflow-hidden">
                  <div
                    className={`h-full ${f.barColor} transition-all duration-200`}
                    style={{ width: `${Math.min(100, Math.max(0, f.rawScore))}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* License Exam Objective Checks */}
        <div className="rounded-xl bg-slate-950/85 border border-slate-800 p-3 space-y-2.5 flex flex-col justify-between">
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-bold text-slate-200">
                行控員執照考核達標檢核表
              </h3>
              <span
                className={`text-[11px] font-mono font-bold px-2 py-0.5 rounded border ${
                  report.passedObjectives
                    ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
                    : 'bg-rose-500/15 text-rose-300 border-rose-500/40'
                }`}
              >
                {report.passedObjectives ? '✅ 全數通過' : '❌ 尚未過關'}
              </span>
            </div>

            <div className="space-y-1.5">
              {objectiveChecks.map((chk, idx) => (
                <div
                  key={`${chk.label}-${idx}`}
                  className={`rounded-lg px-2.5 py-2 border flex items-start justify-between gap-2 text-xs ${
                    chk.passed
                      ? 'bg-emerald-950/20 border-emerald-500/30 text-slate-200'
                      : 'bg-rose-950/25 border-rose-500/35 text-rose-100'
                  }`}
                >
                  <div className="flex items-start gap-2 min-w-0">
                    <span className="shrink-0">{chk.passed ? '✅' : '❌'}</span>
                    <span className="font-semibold">{chk.label}</span>
                  </div>
                  <span className="font-mono tabular-nums text-[11px] text-slate-300 shrink-0">
                    {chk.detail}
                  </span>
                </div>
              ))}
            </div>
          </div>

          <div className="text-[10px] text-slate-400 pt-1 border-t border-slate-800/80">
            💡 調整排班表後系統即時於背景完成 6,900 ticks 全日精算，可搭配上方倍速播放或運行圖檢視瓶頸時段。
          </div>
        </div>
      </div>
    </section>
  );
}
