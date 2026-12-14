import { useEffect } from 'react';
import { KMRT_NORTH_6_NETWORK } from './data/network';
import { type DeskViewFilter, useGameStore } from './store/useGameStore';
import { HeaderBriefing } from './ui/HeaderBriefing';
import { MareyChartCanvas } from './ui/MareyChartCanvas';
import { SettlementReport } from './ui/SettlementReport';
import { SpeedControlBar } from './ui/SpeedControlBar';
import { StationMonitor } from './ui/StationMonitor';
import { TimetableDesk } from './ui/TimetableDesk';

const DESK_FILTER_TABS: ReadonlyArray<{
  id: DeskViewFilter;
  label: string;
  shortLabel: string;
}> = [
  { id: 'ALL', label: '🖥️ 全景雙欄總覽', shortLabel: '總覽' },
  { id: 'MONITOR', label: '📡 路網與月台監控', shortLabel: '監控' },
  { id: 'TIMETABLE', label: '🎛️ 排班與藏車調度', shortLabel: '排班' },
  { id: 'REPORT', label: '📊 損益與考核結算', shortLabel: '損益' },
];

export default function App() {
  const isPlaying = useGameStore((s) => s.isPlaying);
  const advanceClock = useGameStore((s) => s.advanceClock);
  const deskFilter = useGameStore((s) => s.deskFilter);
  const setDeskFilter = useGameStore((s) => s.setDeskFilter);
  const setMareyOpen = useGameStore((s) => s.setMareyOpen);
  const validation = useGameStore((s) => s.validation);
  const report = useGameStore((s) => s.report);

  // Main requestAnimationFrame simulation playback loop
  useEffect(() => {
    if (!isPlaying) return;

    let rafId = 0;
    let lastTimestamp: number | null = null;

    const frame = (now: number) => {
      if (lastTimestamp !== null) {
        const dtMs = now - lastTimestamp;
        advanceClock(dtMs);
      }
      lastTimestamp = now;
      rafId = window.requestAnimationFrame(frame);
    };

    rafId = window.requestAnimationFrame(frame);
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [isPlaying, advanceClock]);

  const showMonitor = deskFilter === 'ALL' || deskFilter === 'MONITOR';
  const showTimetable = deskFilter === 'ALL' || deskFilter === 'TIMETABLE';
  const showReport = deskFilter === 'ALL' || deskFilter === 'REPORT';

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col pb-16 lg:pb-0">
      {/* Top Scenario Switcher, Mission Briefing & Mascot Ah-Ju */}
      <HeaderBriefing />

      {/* Sticky Operating Clock, 30x/180x/600x Controls, Timeline Scrubber & Smart Alert Banner */}
      <SpeedControlBar />

      {/* View Mode Filter Bar (One-handed mobile focus or full 2-column desktop dashboard) */}
      <div className="max-w-7xl w-full mx-auto px-3 pt-3">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-slate-900/80 border border-slate-800 px-2.5 py-1.5">
          <div
            className="flex flex-wrap items-center gap-1"
            role="tablist"
            aria-label="行控台檢視分頁切換"
          >
            {DESK_FILTER_TABS.map((tab) => {
              const active = deskFilter === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setDeskFilter(tab.id)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
                    active
                      ? 'bg-amber-400 text-slate-950 shadow-sm font-bold'
                      : 'text-slate-300 hover:bg-slate-800'
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          <div className="hidden sm:flex items-center gap-2 text-[11px] font-mono tabular-nums text-slate-400">
            <span>
              車隊狀態：
              <strong
                className={
                  validation.isValid ? 'text-emerald-400 ml-1' : 'text-rose-400 ml-1'
                }
              >
                {validation.peakRequiredTrains}/{validation.availableTrains} 列
              </strong>
            </span>
            {report && (
              <>
                <span>·</span>
                <span>
                  預估 PSI：
                  <strong className="text-amber-300 ml-1">
                    {report.psiScore.toFixed(1)}
                  </strong>
                </span>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Main Responsive Dashboard Content */}
      <main className="max-w-7xl w-full mx-auto px-3 py-3 flex-1">
        {deskFilter === 'ALL' ? (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-3.5 items-start">
            {/* Left Column (5 cols on lg): Live 6-Station Corridor Schematic + Inline Marey Preview */}
            <div className="lg:col-span-5 space-y-3.5">
              <StationMonitor />
              <MareyChartCanvas showInlinePreview />
            </div>

            {/* Right Column (7 cols on lg): Headway/Short-Turn/Staging Desk + P&L Settlement Report */}
            <div className="lg:col-span-7 space-y-3.5">
              <TimetableDesk />
              <SettlementReport />
            </div>
          </div>
        ) : (
          <div className="space-y-3.5">
            {showMonitor && <StationMonitor />}
            {/* Always keep MareyChartCanvas mounted so modal opens from any tab */}
            <MareyChartCanvas showInlinePreview={showMonitor} />
            {showTimetable && <TimetableDesk />}
            {showReport && <SettlementReport />}
          </div>
        )}
      </main>

      {/* Topology Citation & Non-Official Independent Simulation Disclaimer Footer */}
      <footer className="border-t border-slate-900 bg-slate-950/95 px-3 py-4 mt-4">
        <div className="max-w-7xl mx-auto space-y-1.5 text-[11px] text-slate-400 leading-relaxed">
          <p className="text-slate-300/90">{KMRT_NORTH_6_NETWORK.topologyNote}</p>
          <p className="text-slate-500">
            獨立開發聲明：本作品《港都行控中心：軌道調度模擬（KMRT Dispatch）》為獨立開發之交通運輸排班模擬遊戲，僅引用公開地理站名、票價級距與公開報導之軌道折返配線知識；遊戲內吉祥物「港都虎斑貓站長・阿橘」、介面視覺與模擬演算法均為 100% 原創資產，與高雄捷運股份有限公司（KRTC）及高雄市政府無任何官方隸屬、授權或背書關係。
          </p>
        </div>
      </footer>

      {/* One-Handed Mobile Bottom Thumb Bar (< lg screens) */}
      <nav
        aria-label="手機單手快速切換列"
        className="lg:hidden fixed bottom-0 inset-x-0 z-40 bg-slate-950/95 backdrop-blur-md border-t border-slate-800 px-2 pt-1.5 pb-[max(0.45rem,env(safe-area-inset-bottom))]"
      >
        <div className="grid grid-cols-5 gap-1">
          {DESK_FILTER_TABS.map((tab) => {
            const active = deskFilter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setDeskFilter(tab.id)}
                className={`py-1.5 rounded-lg text-[11px] font-bold transition cursor-pointer ${
                  active
                    ? 'bg-amber-400 text-slate-950'
                    : 'bg-slate-900 text-slate-300 border border-slate-800'
                }`}
              >
                {tab.shortLabel}
              </button>
            );
          })}
          <button
            type="button"
            onClick={() => setMareyOpen(true)}
            className="py-1.5 rounded-lg text-[11px] font-bold bg-amber-500/15 text-amber-300 border border-amber-400/40 cursor-pointer"
          >
            運行圖
          </button>
        </div>
      </nav>
    </div>
  );
}
