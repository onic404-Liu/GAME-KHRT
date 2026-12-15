import { KMRT_NORTH_6_NETWORK } from '../data/network';
import { SCENARIO_LIST, SCENARIOS } from '../data/scenarios';
import { useGameStore } from '../store/useGameStore';
import { formatNtd } from './formatters';

function AhJuMascotAvatar({ mood }: { mood: 'alert' | 'gold' | 'normal' }) {
  const capAccent =
    mood === 'alert' ? '#fb7185' : mood === 'gold' ? '#fbbf24' : '#34d399';
  return (
    <svg
      viewBox="0 0 64 64"
      className="w-12 h-12 shrink-0 rounded-xl bg-slate-900 border border-amber-500/40 shadow-inner"
      aria-label="港都虎斑貓站長・阿橘"
    >
      {/* Background subtle radar grid */}
      <circle cx="32" cy="34" r="24" fill="#1e293b" />
      {/* Cat Ears */}
      <polygon points="14,26 17,10 27,20" fill="#ea580c" />
      <polygon points="16,24 18,13 25,20" fill="#fed7aa" />
      <polygon points="50,26 47,10 37,20" fill="#ea580c" />
      <polygon points="48,24 46,13 39,20" fill="#fed7aa" />
      {/* Head */}
      <ellipse cx="32" cy="37" rx="18" ry="15" fill="#f97316" />
      {/* Orange Tabby M-Stripes & Cheek Stripes */}
      <path
        d="M16 36 H21 M16 40 H20 M43 36 H48 M44 40 H48"
        stroke="#9a3412"
        strokeWidth="2"
        strokeLinecap="round"
      />
      {/* Cream Muzzle */}
      <ellipse cx="32" cy="41" rx="9" ry="6.5" fill="#ffedd5" />
      {/* Dispatcher Cap */}
      <path d="M16 23 Q32 13 48 23 L46 27 Q32 23 18 27 Z" fill="#0f172a" />
      <path d="M14 26 Q32 22 50 26 Q32 28 14 26 Z" fill="#334155" />
      <rect x="27" y="18" width="10" height="4" rx="1.5" fill={capAccent} />
      {/* Eyes */}
      <circle cx="25" cy="34" r="2.4" fill="#0f172a" />
      <circle cx="39" cy="34" r="2.4" fill="#0f172a" />
      <circle cx="24.3" cy="33.2" r="0.8" fill="#ffffff" />
      <circle cx="38.3" cy="33.2" r="0.8" fill="#ffffff" />
      {/* Nose & Smile */}
      <polygon points="30.2,39 33.8,39 32,41.4" fill="#e11d48" />
      <path
        d="M28.5 43 Q32 45.5 35.5 43"
        fill="none"
        stroke="#7c2d12"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
      {/* Dispatcher Collar & Gold Whistle Tie */}
      <path d="M21 50 L32 56 L43 50 L45 58 L19 58 Z" fill="#0f172a" />
      <polygon points="30,51 34,51 33,57 31,57" fill="#fbbf24" />
    </svg>
  );
}

const EXAM_BADGE_LABELS: Record<string, string> = {
  EXAM_1_AM_PEAK: '考核一',
  EXAM_2_CORRIDOR_SHORT_TURN: '考核二',
  EXAM_3_CONCERT_DISPERSAL: '考核三',
};

export function HeaderBriefing() {
  const scenarioId = useGameStore((s) => s.scenarioId);
  const selectScenario = useGameStore((s) => s.selectScenario);
  const validation = useGameStore((s) => s.validation);
  const report = useGameStore((s) => s.report);
  const setMareyOpen = useGameStore((s) => s.setMareyOpen);

  const scenario = SCENARIOS[scenarioId];
  const availableTrains =
    scenario.availableTrainsOverride ?? KMRT_NORTH_6_NETWORK.fleet.availableTrains;
  const totalTrains = KMRT_NORTH_6_NETWORK.fleet.totalTrains;

  const eventSla = report?.eventSlaResults[0];
  const isGold =
    Boolean(report?.passedObjectives) &&
    (eventSla ? eventSla.grade === 'GOLD' : (report?.psiScore ?? 0) >= scenario.objectives.minPsi + 5);

  const getAhJuAdvice = (): { mood: 'alert' | 'gold' | 'normal'; text: string } => {
    if (!validation.isValid && validation.conflicts.length > 0) {
      return {
        mood: 'alert',
        text: `喵嗚！排班表出現配線衝突：「${validation.conflicts[0].message}」請先排除紅燈警訊才能發車喔！`,
      };
    }
    if (scenarioId === 'EXAM_3_CONCERT_DISPERSAL') {
      if (eventSla?.grade === 'GOLD' && report?.passedObjectives) {
        return {
          mood: 'gold',
          text: `太神啦喵！世運 18,500 名歌迷僅耗時 ${eventSla.clearDurationMin.toFixed(1)} 分鐘全數清空（≤70m 金牌達標），晚間 PSI 與市府疏運獎金雙收！`,
        };
      }
      return {
        mood: 'normal',
        text: 'R17 世運站沒有袋型軌！想在 70 分鐘內搶下金牌獎金，試試在「R19 袋型軌藏 1 列（保住晚間區間車）＋北機廠轉換軌 3 列」，或停駛晚間區間車極限全藏 5 列喵！',
      };
    }
    if (scenarioId === 'EXAM_2_CORRIDOR_SHORT_TURN') {
      return {
        mood: report?.passedObjectives ? 'gold' : 'normal',
        text: '核心段 R10↔R19 要求班距 ≤5 分鐘！全線開 5 分鐘要 16 列會爆車隊上限，開啟「全程 9 分＋R10↔R19 區間 1:1 交路」剛好 15 列達成 4.5 分鐘班距，還能省北段電費喵！',
      };
    }
    return {
      mood: report?.passedObjectives ? 'gold' : 'normal',
      text: '早晚尖峰享有 1.4x PSI 滿意度權重！注意離峰班距若拉長超過 12 分鐘，每多 1 分鐘會觸發 2.5%「事前勸退」直接蒸發進站票收喔喵！',
    };
  };

  const ahJu = getAhJuAdvice();

  return (
    <header className="bg-slate-900/90 border-b border-slate-800 px-3 pt-[max(0.75rem,env(safe-area-inset-top))] pb-3">
      <div className="max-w-7xl mx-auto space-y-3">
        {/* Top Brand & Marey CTA Row */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <span className="inline-flex h-2.5 w-2.5 rounded-full bg-emerald-400 shadow-[0_0_8px_#34d399]" />
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h1 className="text-base sm:text-lg font-bold tracking-wider text-slate-100">
                  港都行控中心｜<span className="text-amber-400 font-mono">KMRT DISPATCH</span>
                </h1>
                <span className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 border border-slate-700">
                  北段 6 站配線 v2.2
                </span>
                <span
                  className="text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded bg-cyan-950/60 text-cyan-300 border border-cyan-500/35"
                  title={`建置版本 v${__APP_VERSION__} (${__GIT_SHA__}) · 建置時間 ${__BUILD_TIME__} (UTC+8)`}
                >
                  v{__APP_VERSION__} ({__GIT_SHA__}) · 更新 {__BUILD_TIME__}
                </span>
              </div>
              <p className="text-[11px] text-slate-400">
                獨立軌道排班調度模擬（原創 IP・非官方作品）｜可用車隊{' '}
                <span className="font-mono tabular-nums text-emerald-400 font-semibold">
                  {availableTrains}/{totalTrains} 列
                </span>
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setMareyOpen(true)}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 active:scale-[0.99] text-amber-300 border border-amber-400/40 text-xs sm:text-sm font-semibold tracking-wide transition cursor-pointer shadow-sm"
          >
            <span>📈 展開全螢幕運行圖 (Marey Chart)</span>
          </button>
        </div>

        {/* 3 License Exam Scenario Switcher */}
        <div
          className="grid grid-cols-1 sm:grid-cols-3 gap-2"
          role="tablist"
          aria-label="行控員執照考核劇本切換"
        >
          {SCENARIO_LIST.map((item) => {
            const isActive = item.id === scenarioId;
            const badge = EXAM_BADGE_LABELS[item.id] ?? item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => selectScenario(item.id)}
                className={`text-left rounded-xl px-3 py-2.5 border transition cursor-pointer ${
                  isActive
                    ? 'bg-slate-800/95 border-amber-400/70 shadow-[0_0_15px_rgba(251,191,36,0.12)]'
                    : 'bg-slate-950/60 border-slate-800 hover:border-slate-700 text-slate-400'
                }`}
              >
                <div className="flex items-center justify-between gap-2 mb-0.5">
                  <span
                    className={`text-[11px] font-mono font-bold px-1.5 py-0.5 rounded ${
                      isActive
                        ? 'bg-amber-400/20 text-amber-300 border border-amber-400/40'
                        : 'bg-slate-800 text-slate-400'
                    }`}
                  >
                    {badge}
                  </span>
                  <span className="text-[11px] font-mono text-slate-400">
                    {item.dayType === 'weekend' ? '週末活動日' : '平日通勤日'} · M₀=
                    {item.baseMultiplier.toFixed(2)}x
                  </span>
                </div>
                <div
                  className={`text-sm font-bold truncate ${
                    isActive ? 'text-slate-100' : 'text-slate-300'
                  }`}
                >
                  {item.title}
                </div>
                <div className="text-[11px] text-slate-400 truncate">{item.subtitle}</div>
              </button>
            );
          })}
        </div>

        {/* Scenario Mission Briefing + Objectives + Mascot Ah-Ju */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-2.5 items-stretch">
          <div className="lg:col-span-7 rounded-xl bg-slate-950/80 border border-slate-800 p-3 flex flex-col justify-between gap-2">
            <div className="flex items-start justify-between gap-2">
              <p className="text-xs text-slate-300 leading-relaxed">{scenario.briefing}</p>
              {report && validation.isValid && (
                <span
                  className={`shrink-0 text-[11px] font-mono font-bold px-2 py-0.5 rounded border ${
                    report.passedObjectives
                      ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
                      : 'bg-rose-500/15 text-rose-300 border-rose-500/40'
                  }`}
                >
                  {report.passedObjectives
                    ? isGold
                      ? '🥇 金牌達標'
                      : '✅ 考核通過'
                    : '⚠️ 尚未達標'}
                </span>
              )}
            </div>

            {/* Target Objective Chips */}
            <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-slate-800/80">
              <span className="text-[11px] text-slate-400 font-semibold mr-1">過關條件：</span>
              <span className="text-[11px] font-mono tabular-nums px-2 py-0.5 rounded bg-slate-900 border border-slate-700 text-slate-200">
                全日 PSI ≥ {scenario.objectives.minPsi}
              </span>
              {scenario.objectives.minNetIncomeNtd !== undefined && (
                <span className="text-[11px] font-mono tabular-nums px-2 py-0.5 rounded bg-slate-900 border border-slate-700 text-slate-200">
                  日結淨利 ≥ {formatNtd(scenario.objectives.minNetIncomeNtd)}
                </span>
              )}
              {scenario.objectives.maxCoreHeadwayMin !== undefined && (
                <span className="text-[11px] font-mono tabular-nums px-2 py-0.5 rounded bg-slate-900 border border-slate-700 text-amber-300">
                  尖峰核心段班距 ≤ {scenario.objectives.maxCoreHeadwayMin} 分
                </span>
              )}
              {scenario.objectives.requireEventGrade && (
                <span className="text-[11px] font-mono tabular-nums px-2 py-0.5 rounded bg-amber-500/15 border border-amber-400/40 text-amber-300">
                  世運疏運評等 ≥{' '}
                  {scenario.objectives.requireEventGrade === 'GOLD'
                    ? '🥇 GOLD (≤70m)'
                    : '🥈 PASS (≤105m)'}
                </span>
              )}
            </div>
          </div>

          {/* Original Mascot: 港都虎斑貓站長・阿橘 */}
          <div className="lg:col-span-5 rounded-xl bg-gradient-to-br from-amber-950/35 via-slate-900/90 to-slate-950 border border-amber-500/30 p-3 flex items-center gap-3">
            <AhJuMascotAvatar mood={ahJu.mood} />
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 mb-0.5">
                <span className="text-xs font-bold text-amber-300">
                  港都虎斑貓站長・阿橘
                </span>
                <span className="text-[10px] px-1.5 py-0.2 rounded bg-amber-500/15 text-amber-200 border border-amber-500/30">
                  原創行控顧問
                </span>
              </div>
              <p className="text-xs text-slate-200/95 leading-snug">{ahJu.text}</p>
            </div>
          </div>
        </div>
      </div>
    </header>
  );
}
