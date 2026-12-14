import { create } from 'zustand';
import {
  SERVICE_END_SEC,
  SERVICE_START_SEC,
  type DayPeriodId,
  type FleetValidationResult,
  type LineSchedulePlan,
  type ScenarioConfig,
  type ShortTurnRule,
  type SimulationAlertEvent,
  type SimulationSpeed,
  type StagedTrainDispatch,
} from '../engine/types';
import { KMRT_NORTH_6_NETWORK } from '../data/network';
import { DEFAULT_SCHEDULE_PLANS, SCENARIOS } from '../data/scenarios';
import {
  simulateDay,
  validateFleetPlan,
  type ExtendedDailySimulationReport,
} from '../engine';

export type StrategyPresetId =
  | 'DEFAULT'
  | 'STRATEGY_A_UNIFORM'
  | 'STRATEGY_B_SHORT_TURN'
  | 'STRATEGY_C_ECO'
  | 'CONCERT_BRUTE_FORCE'
  | 'CONCERT_HALF_STAGING'
  | 'CONCERT_FULL_STAGING'
  | 'CUSTOM';

export interface StrategyPresetMeta {
  id: Exclude<StrategyPresetId, 'CUSTOM'>;
  label: string;
  shortDesc: string;
  concertOnly?: boolean;
}

export const STRATEGY_PRESETS: ReadonlyArray<StrategyPresetMeta> = [
  {
    id: 'DEFAULT',
    label: '預設基準班表',
    shortDesc: '劇本初始排班（待優化調校）',
  },
  {
    id: 'STRATEGY_A_UNIFORM',
    label: '策略A：均勻全程',
    shortDesc: '尖峰全線 6m（13列）・北段直達佳',
  },
  {
    id: 'STRATEGY_B_SHORT_TURN',
    label: '策略B：核心交路',
    shortDesc: '全程 9m + R19 區間 1:1（核心 4.5m・15列）',
  },
  {
    id: 'STRATEGY_C_ECO',
    label: '策略C：省電交路',
    shortDesc: '全程 10m + R19 區間 1:1（核心 5.0m・13列）',
  },
  {
    id: 'CONCERT_BRUTE_FORCE',
    label: '演唱會：全線加密',
    shortDesc: '晚間全線 6m 不藏車・穩健保合格',
    concertOnly: true,
  },
  {
    id: 'CONCERT_HALF_STAGING',
    label: '演唱會：半藏車混合',
    shortDesc: '保晚間區間車 + R19藏1列 + 北機廠2列',
    concertOnly: true,
  },
  {
    id: 'CONCERT_FULL_STAGING',
    label: '演唱會：極限全藏5列',
    shortDesc: '停晚間區間車・R19藏2列 + 北機廠3列衝金牌',
    concertOnly: true,
  },
];

export interface StagingSlotUiConfig {
  stagedCount: number;
  stagingWindowStartSec: number;
  releaseTimeSec: number;
  headwayBetweenReleasesSec: 150 | 180;
}

export interface ActiveAlertBanner {
  alert: SimulationAlertEvent;
  autoSlowed: boolean;
  previousSpeed: SimulationSpeed;
}

export const JUMP_MILESTONES: ReadonlyArray<{ timeSec: number; label: string }> = [
  { timeSec: 7 * 3600, label: '07:00 早尖峰' },
  { timeSec: 16 * 3600 + 30 * 60, label: '16:30 晚尖峰' },
  { timeSec: 21 * 3600 + 15 * 60, label: '21:15 散場整備' },
  { timeSec: SERVICE_END_SEC, label: '25:00 收班結算' },
];

const ALERT_COOLDOWN_SIM_SEC = 15 * 60; // 15 sim-minutes (90 ticks) merged cooldown

function clonePlan(plan: LineSchedulePlan): LineSchedulePlan {
  return {
    lineId: plan.lineId,
    periodHeadwayMin: { ...plan.periodHeadwayMin },
    shortTurnRules: plan.shortTurnRules.map((r) => ({
      ...r,
      activePeriods: [...r.activePeriods],
    })),
    stagedDispatches: plan.stagedDispatches.map((s) => ({ ...s })),
  };
}

function ensureShortTurnRule(plan: LineSchedulePlan): ShortTurnRule {
  const existing = plan.shortTurnRules.find(
    (r) => r.originStationId === 'R10' && r.turnbackStationId === 'R19',
  );
  if (existing) {
    return existing;
  }
  return {
    id: 'st-r10-r19',
    enabled: false,
    originStationId: 'R10',
    turnbackStationId: 'R19',
    activePeriods: ['AM_PEAK', 'PM_PEAK'],
    ratio: '1:1',
  };
}

function extractStagingUiConfigs(plan: LineSchedulePlan): {
  R19_POCKET: StagingSlotUiConfig;
  NORTH_DEPOT_R24: StagingSlotUiConfig;
} {
  const r19 = plan.stagedDispatches.find((d) => d.storageLocationId === 'R19_POCKET');
  const r24 = plan.stagedDispatches.find((d) => d.storageLocationId === 'NORTH_DEPOT_R24');
  return {
    R19_POCKET: {
      stagedCount: r19 ? r19.stagedCount : 0,
      stagingWindowStartSec: r19 ? r19.stagingWindowStartSec : 20 * 3600 + 45 * 60, // 20:45
      releaseTimeSec: r19 ? r19.releaseTimeSec : 21 * 3600 + 26 * 60, // 21:26 (+4m => 21:30 at R17)
      headwayBetweenReleasesSec: r19 ? r19.headwayBetweenReleasesSec : 150,
    },
    NORTH_DEPOT_R24: {
      stagedCount: r24 ? r24.stagedCount : 0,
      stagingWindowStartSec: r24 ? r24.stagingWindowStartSec : 20 * 3600 + 45 * 60, // 20:45
      releaseTimeSec: r24 ? r24.releaseTimeSec : 21 * 3600 + 20 * 60, // 21:20 (+10m deadhead +4m => 21:34 at R17)
      headwayBetweenReleasesSec: r24 ? r24.headwayBetweenReleasesSec : 150,
    },
  };
}

function buildStagedDispatches(configs: {
  R19_POCKET: StagingSlotUiConfig;
  NORTH_DEPOT_R24: StagingSlotUiConfig;
}): StagedTrainDispatch[] {
  const dispatches: StagedTrainDispatch[] = [];
  if (configs.R19_POCKET.stagedCount > 0) {
    dispatches.push({
      id: 'stage-r19-pocket',
      storageLocationId: 'R19_POCKET',
      stagedCount: configs.R19_POCKET.stagedCount,
      stagingWindowStartSec: configs.R19_POCKET.stagingWindowStartSec,
      releaseTimeSec: configs.R19_POCKET.releaseTimeSec,
      headwayBetweenReleasesSec: configs.R19_POCKET.headwayBetweenReleasesSec,
      loopSouthTerminalId: 'R10',
      loopNorthTurnbackId: 'R19',
    });
  }
  if (configs.NORTH_DEPOT_R24.stagedCount > 0) {
    dispatches.push({
      id: 'stage-north-depot-r24',
      storageLocationId: 'NORTH_DEPOT_R24',
      stagedCount: configs.NORTH_DEPOT_R24.stagedCount,
      stagingWindowStartSec: configs.NORTH_DEPOT_R24.stagingWindowStartSec,
      releaseTimeSec: configs.NORTH_DEPOT_R24.releaseTimeSec,
      headwayBetweenReleasesSec: configs.NORTH_DEPOT_R24.headwayBetweenReleasesSec,
      loopSouthTerminalId: 'R10',
      loopNorthTurnbackId: 'R19',
    });
  }
  return dispatches;
}

export function buildPresetPlan(
  scenarioId: ScenarioConfig['id'],
  presetId: Exclude<StrategyPresetId, 'CUSTOM'>,
): LineSchedulePlan {
  if (presetId === 'DEFAULT') {
    const base = clonePlan(DEFAULT_SCHEDULE_PLANS[scenarioId]);
    const rule = ensureShortTurnRule(base);
    base.shortTurnRules = [rule];
    return base;
  }

  if (presetId === 'STRATEGY_A_UNIFORM') {
    return {
      lineId: 'R',
      periodHeadwayMin: {
        EARLY_MORNING: 10,
        AM_PEAK: 6,
        MIDDAY: 9,
        PM_PEAK: 6,
        EVENING: 8,
        LATE_NIGHT: 12,
      },
      shortTurnRules: [
        {
          id: 'st-r10-r19',
          enabled: false,
          originStationId: 'R10',
          turnbackStationId: 'R19',
          activePeriods: ['AM_PEAK', 'PM_PEAK'],
          ratio: '1:1',
        },
      ],
      stagedDispatches: [],
    };
  }

  if (presetId === 'STRATEGY_B_SHORT_TURN') {
    return {
      lineId: 'R',
      periodHeadwayMin: {
        EARLY_MORNING: 10,
        AM_PEAK: 9,
        MIDDAY: 10,
        PM_PEAK: 9,
        EVENING: 10,
        LATE_NIGHT: 12,
      },
      shortTurnRules: [
        {
          id: 'st-r10-r19',
          enabled: true,
          originStationId: 'R10',
          turnbackStationId: 'R19',
          activePeriods: ['AM_PEAK', 'PM_PEAK', 'EVENING'],
          ratio: '1:1',
        },
      ],
      stagedDispatches: [],
    };
  }

  if (presetId === 'STRATEGY_C_ECO') {
    return {
      lineId: 'R',
      periodHeadwayMin: {
        EARLY_MORNING: 11,
        AM_PEAK: 10,
        MIDDAY: 11,
        PM_PEAK: 10,
        EVENING: 10,
        LATE_NIGHT: 12,
      },
      shortTurnRules: [
        {
          id: 'st-r10-r19',
          enabled: true,
          originStationId: 'R10',
          turnbackStationId: 'R19',
          activePeriods: ['AM_PEAK', 'PM_PEAK'],
          ratio: '1:1',
        },
      ],
      stagedDispatches: [],
    };
  }

  if (presetId === 'CONCERT_BRUTE_FORCE') {
    return {
      lineId: 'R',
      periodHeadwayMin: {
        EARLY_MORNING: 10,
        AM_PEAK: 8,
        MIDDAY: 9,
        PM_PEAK: 7,
        EVENING: 6,
        LATE_NIGHT: 8,
      },
      shortTurnRules: [
        {
          id: 'st-r10-r19',
          enabled: false,
          originStationId: 'R10',
          turnbackStationId: 'R19',
          activePeriods: ['AM_PEAK', 'PM_PEAK'],
          ratio: '1:1',
        },
      ],
      stagedDispatches: [],
    };
  }

  if (presetId === 'CONCERT_HALF_STAGING') {
    return {
      lineId: 'R',
      periodHeadwayMin: {
        EARLY_MORNING: 10,
        AM_PEAK: 9,
        MIDDAY: 9,
        PM_PEAK: 9,
        EVENING: 9,
        LATE_NIGHT: 10,
      },
      shortTurnRules: [
        {
          id: 'st-r10-r19',
          enabled: true,
          originStationId: 'R10',
          turnbackStationId: 'R19',
          activePeriods: ['AM_PEAK', 'PM_PEAK', 'EVENING'],
          ratio: '2:1',
        },
      ],
      stagedDispatches: [
        {
          id: 'stage-r19-pocket',
          storageLocationId: 'R19_POCKET',
          stagedCount: 1,
          stagingWindowStartSec: 20 * 3600 + 45 * 60,
          releaseTimeSec: 21 * 3600 + 26 * 60,
          headwayBetweenReleasesSec: 150,
          loopSouthTerminalId: 'R10',
          loopNorthTurnbackId: 'R19',
        },
        {
          id: 'stage-north-depot-r24',
          storageLocationId: 'NORTH_DEPOT_R24',
          stagedCount: 2,
          stagingWindowStartSec: 20 * 3600 + 45 * 60,
          releaseTimeSec: 21 * 3600 + 20 * 60,
          headwayBetweenReleasesSec: 150,
          loopSouthTerminalId: 'R10',
          loopNorthTurnbackId: 'R19',
        },
      ],
    };
  }

  // CONCERT_FULL_STAGING
  return {
    lineId: 'R',
    periodHeadwayMin: {
      EARLY_MORNING: 10,
      AM_PEAK: 9,
      MIDDAY: 9,
      PM_PEAK: 9,
      EVENING: 8,
      LATE_NIGHT: 10,
    },
    shortTurnRules: [
      {
        id: 'st-r10-r19',
        enabled: true,
        originStationId: 'R10',
        turnbackStationId: 'R19',
        activePeriods: ['AM_PEAK', 'PM_PEAK'], // EVENING intentionally disabled so R19 pocket holds 2 trains
        ratio: '1:1',
      },
    ],
    stagedDispatches: [
      {
        id: 'stage-r19-pocket',
        storageLocationId: 'R19_POCKET',
        stagedCount: 2,
        stagingWindowStartSec: 20 * 3600 + 45 * 60,
        releaseTimeSec: 21 * 3600 + 26 * 60,
        headwayBetweenReleasesSec: 150,
        loopSouthTerminalId: 'R10',
        loopNorthTurnbackId: 'R19',
      },
      {
        id: 'stage-north-depot-r24',
        storageLocationId: 'NORTH_DEPOT_R24',
        stagedCount: 3,
        stagingWindowStartSec: 20 * 3600 + 45 * 60,
        releaseTimeSec: 21 * 3600 + 20 * 60,
        headwayBetweenReleasesSec: 150,
        loopSouthTerminalId: 'R10',
        loopNorthTurnbackId: 'R19',
      },
    ],
  };
}

function evaluatePlan(
  scenarioId: ScenarioConfig['id'],
  plan: LineSchedulePlan,
  fallbackReport: ExtendedDailySimulationReport | null,
): {
  validation: FleetValidationResult;
  report: ExtendedDailySimulationReport | null;
} {
  const scenario = SCENARIOS[scenarioId];
  const validation = validateFleetPlan(
    KMRT_NORTH_6_NETWORK,
    plan,
    scenario.availableTrainsOverride,
  );
  if (!validation.isValid) {
    return { validation, report: fallbackReport };
  }
  const report = simulateDay(KMRT_NORTH_6_NETWORK, scenario, plan);
  return { validation, report };
}

export type DeskViewFilter = 'ALL' | 'MONITOR' | 'TIMETABLE' | 'REPORT';

export interface GameStoreState {
  scenarioId: ScenarioConfig['id'];
  plan: LineSchedulePlan;
  stagingUi: {
    R19_POCKET: StagingSlotUiConfig;
    NORTH_DEPOT_R24: StagingSlotUiConfig;
  };
  activePresetId: StrategyPresetId;
  validation: FleetValidationResult;
  report: ExtendedDailySimulationReport | null;

  // Playback & Auto-slowdown
  isPlaying: boolean;
  speed: SimulationSpeed;
  currentTimeSec: number;
  autoSlowdownEnabled: boolean;
  activeAlert: ActiveAlertBanner | null;
  lastAlertTimeByType: Partial<Record<SimulationAlertEvent['type'], number>>;

  // UI view controls
  isMareyOpen: boolean;
  deskFilter: DeskViewFilter;

  // Actions
  selectScenario: (scenarioId: ScenarioConfig['id']) => void;
  applyPreset: (presetId: Exclude<StrategyPresetId, 'CUSTOM'>) => void;
  setPeriodHeadway: (periodId: DayPeriodId, headwayMin: number) => void;
  setShortTurnEnabled: (enabled: boolean) => void;
  setShortTurnRatio: (ratio: '1:1' | '2:1') => void;
  toggleShortTurnPeriod: (periodId: DayPeriodId) => void;
  updateStagingSlot: (
    locationId: 'R19_POCKET' | 'NORTH_DEPOT_R24',
    patch: Partial<StagingSlotUiConfig>,
  ) => void;
  resolveR19EveningConflict: () => void;

  // Playback actions
  setPlaybackSpeed: (speed: SimulationSpeed) => void;
  togglePlayPause: () => void;
  resetDayClock: () => void;
  scrubToTime: (timeSec: number) => void;
  advanceClock: (realDeltaMs: number) => void;
  jumpToNextPeakOrEvent: () => void;
  setAutoSlowdownEnabled: (enabled: boolean) => void;
  resumeCruise600x: () => void;
  dismissAlert: () => void;

  // Modal & layout actions
  setMareyOpen: (open: boolean) => void;
  setDeskFilter: (filter: DeskViewFilter) => void;
}

const initialScenarioId: ScenarioConfig['id'] = 'EXAM_1_AM_PEAK';
const initialPlan = buildPresetPlan(initialScenarioId, 'DEFAULT');
const initialStagingUi = extractStagingUiConfigs(initialPlan);
const initialEval = evaluatePlan(initialScenarioId, initialPlan, null);

export const useGameStore = create<GameStoreState>((set, get) => {
  const commitPlanUpdate = (
    nextPlan: LineSchedulePlan,
    nextStagingUi: GameStoreState['stagingUi'],
    presetId: StrategyPresetId,
  ) => {
    const { scenarioId, report: prevReport } = get();
    const { validation, report } = evaluatePlan(scenarioId, nextPlan, prevReport);
    set((state) => ({
      plan: nextPlan,
      stagingUi: nextStagingUi,
      activePresetId: presetId,
      validation,
      report,
      // Pause playback if the edited plan becomes invalid so user fixes conflicts first
      isPlaying: validation.isValid ? state.isPlaying : false,
      speed: validation.isValid ? state.speed : 0,
      lastAlertTimeByType: {},
      activeAlert: null,
    }));
  };

  return {
    scenarioId: initialScenarioId,
    plan: initialPlan,
    stagingUi: initialStagingUi,
    activePresetId: 'DEFAULT',
    validation: initialEval.validation,
    report: initialEval.report,

    isPlaying: false,
    speed: 0,
    currentTimeSec: SERVICE_START_SEC,
    autoSlowdownEnabled: true,
    activeAlert: null,
    lastAlertTimeByType: {},

    isMareyOpen: false,
    deskFilter: 'ALL',

    selectScenario: (scenarioId) => {
      const nextPlan = buildPresetPlan(scenarioId, 'DEFAULT');
      const nextStagingUi = extractStagingUiConfigs(nextPlan);
      const { validation, report } = evaluatePlan(scenarioId, nextPlan, null);
      set({
        scenarioId,
        plan: nextPlan,
        stagingUi: nextStagingUi,
        activePresetId: 'DEFAULT',
        validation,
        report,
        isPlaying: false,
        speed: 0,
        currentTimeSec: SERVICE_START_SEC,
        activeAlert: null,
        lastAlertTimeByType: {},
      });
    },

    applyPreset: (presetId) => {
      const { scenarioId } = get();
      const nextPlan = buildPresetPlan(scenarioId, presetId);
      const nextStagingUi = extractStagingUiConfigs(nextPlan);
      commitPlanUpdate(nextPlan, nextStagingUi, presetId);
    },

    setPeriodHeadway: (periodId, headwayMin) => {
      const clamped = Math.max(3, Math.min(20, Math.round(headwayMin)));
      const { plan, stagingUi } = get();
      const nextPlan = clonePlan(plan);
      nextPlan.periodHeadwayMin[periodId] = clamped;
      commitPlanUpdate(nextPlan, stagingUi, 'CUSTOM');
    },

    setShortTurnEnabled: (enabled) => {
      const { plan, stagingUi } = get();
      const nextPlan = clonePlan(plan);
      const rule = ensureShortTurnRule(nextPlan);
      rule.enabled = enabled;
      if (enabled && rule.activePeriods.length === 0) {
        rule.activePeriods = ['AM_PEAK', 'PM_PEAK'];
      }
      nextPlan.shortTurnRules = [rule];
      commitPlanUpdate(nextPlan, stagingUi, 'CUSTOM');
    },

    setShortTurnRatio: (ratio) => {
      const { plan, stagingUi } = get();
      const nextPlan = clonePlan(plan);
      const rule = ensureShortTurnRule(nextPlan);
      rule.ratio = ratio;
      rule.enabled = true;
      nextPlan.shortTurnRules = [rule];
      commitPlanUpdate(nextPlan, stagingUi, 'CUSTOM');
    },

    toggleShortTurnPeriod: (periodId) => {
      const { plan, stagingUi } = get();
      const nextPlan = clonePlan(plan);
      const rule = ensureShortTurnRule(nextPlan);
      const has = rule.activePeriods.includes(periodId);
      const nextPeriods = has
        ? rule.activePeriods.filter((p) => p !== periodId)
        : [...rule.activePeriods, periodId];
      rule.activePeriods = nextPeriods;
      rule.enabled = nextPeriods.length > 0;
      nextPlan.shortTurnRules = [rule];
      commitPlanUpdate(nextPlan, stagingUi, 'CUSTOM');
    },

    updateStagingSlot: (locationId, patch) => {
      const { plan, stagingUi } = get();
      const maxCap = locationId === 'R19_POCKET' ? 2 : 3;
      const current = stagingUi[locationId];
      const updatedSlot: StagingSlotUiConfig = {
        ...current,
        ...patch,
      };
      updatedSlot.stagedCount = Math.max(0, Math.min(maxCap, Math.round(updatedSlot.stagedCount)));
      // Clamp releaseTimeSec to 21:15 (76500) .. 21:40 (78000), aligned to 10s ticks
      const minRelease = 21 * 3600 + 15 * 60;
      const maxRelease = 21 * 3600 + 40 * 60;
      updatedSlot.releaseTimeSec =
        Math.round(Math.max(minRelease, Math.min(maxRelease, updatedSlot.releaseTimeSec)) / 10) * 10;

      const nextStagingUi = {
        ...stagingUi,
        [locationId]: updatedSlot,
      };
      const nextPlan = clonePlan(plan);
      nextPlan.stagedDispatches = buildStagedDispatches(nextStagingUi);
      commitPlanUpdate(nextPlan, nextStagingUi, 'CUSTOM');
    },

    resolveR19EveningConflict: () => {
      const { plan, stagingUi } = get();
      const nextPlan = clonePlan(plan);
      const rule = ensureShortTurnRule(nextPlan);
      rule.activePeriods = rule.activePeriods.filter((p) => p !== 'EVENING');
      if (rule.activePeriods.length === 0) {
        rule.enabled = false;
      }
      nextPlan.shortTurnRules = [rule];
      commitPlanUpdate(nextPlan, stagingUi, 'CUSTOM');
    },

    setPlaybackSpeed: (targetSpeed) => {
      const { validation, currentTimeSec } = get();
      if (targetSpeed === 0) {
        set({ isPlaying: false, speed: 0 });
        return;
      }
      if (!validation.isValid) {
        return;
      }
      if (currentTimeSec >= SERVICE_END_SEC) {
        set({
          currentTimeSec: SERVICE_START_SEC,
          isPlaying: true,
          speed: targetSpeed,
          activeAlert: null,
          lastAlertTimeByType: {},
        });
        return;
      }
      set({ isPlaying: true, speed: targetSpeed });
    },

    togglePlayPause: () => {
      const { isPlaying, speed, setPlaybackSpeed } = get();
      if (isPlaying) {
        setPlaybackSpeed(0);
      } else {
        setPlaybackSpeed(speed === 0 ? 600 : speed);
      }
    },

    resetDayClock: () => {
      set({
        isPlaying: false,
        speed: 0,
        currentTimeSec: SERVICE_START_SEC,
        activeAlert: null,
        lastAlertTimeByType: {},
      });
    },

    scrubToTime: (timeSec) => {
      const clamped = Math.max(SERVICE_START_SEC, Math.min(SERVICE_END_SEC, timeSec));
      set((state) => {
        const cleanedCooldowns: Partial<Record<SimulationAlertEvent['type'], number>> = {};
        for (const [k, v] of Object.entries(state.lastAlertTimeByType)) {
          if (typeof v === 'number' && v <= clamped) {
            cleanedCooldowns[k as SimulationAlertEvent['type']] = v;
          }
        }
        return {
          currentTimeSec: clamped,
          lastAlertTimeByType: cleanedCooldowns,
          activeAlert:
            state.activeAlert && state.activeAlert.alert.timeSec > clamped
              ? null
              : state.activeAlert,
        };
      });
    },

    advanceClock: (realDeltaMs) => {
      const {
        isPlaying,
        speed,
        currentTimeSec,
        report,
        autoSlowdownEnabled,
        lastAlertTimeByType,
      } = get();
      if (!isPlaying || speed === 0) {
        return;
      }
      // Cap frame delta to 120ms so tab backgrounding doesn't skip half the day in one jump
      const safeDtMs = Math.min(120, Math.max(0, realDeltaMs));
      const prevSec = currentTimeSec;
      let nextSec = Math.min(SERVICE_END_SEC, prevSec + (safeDtMs / 1000) * speed);

      if (report && report.alerts.length > 0) {
        for (const alert of report.alerts) {
          if (alert.timeSec > prevSec && alert.timeSec <= nextSec) {
            const lastTriggered = lastAlertTimeByType[alert.type];
            const cooldownOk =
              lastTriggered === undefined ||
              alert.timeSec - lastTriggered >= ALERT_COOLDOWN_SIM_SEC;

            if (cooldownOk) {
              const nextCooldowns = {
                ...lastAlertTimeByType,
                [alert.type]: alert.timeSec,
              };

              const shouldSlow = autoSlowdownEnabled && (speed === 600 || speed === 180);
              if (shouldSlow) {
                const targetSlowSpeed: SimulationSpeed = alert.recommendedMaxSpeed || 30;
                set({
                  currentTimeSec: alert.timeSec,
                  speed: targetSlowSpeed,
                  lastAlertTimeByType: nextCooldowns,
                  activeAlert: {
                    alert,
                    autoSlowed: true,
                    previousSpeed: speed,
                  },
                });
                return;
              } else {
                set({
                  lastAlertTimeByType: nextCooldowns,
                  activeAlert: {
                    alert,
                    autoSlowed: false,
                    previousSpeed: speed,
                  },
                });
                break;
              }
            }
          }
        }
      }

      if (nextSec >= SERVICE_END_SEC) {
        set({
          currentTimeSec: SERVICE_END_SEC,
          isPlaying: false,
          speed: 0,
        });
      } else {
        set({ currentTimeSec: nextSec });
      }
    },

    jumpToNextPeakOrEvent: () => {
      const { currentTimeSec, report, autoSlowdownEnabled, speed, isPlaying } = get();
      const nextMilestone = JUMP_MILESTONES.find((m) => m.timeSec > currentTimeSec + 5);

      if (!nextMilestone) {
        // Wrap back to start of operating day (05:50)
        set({
          currentTimeSec: SERVICE_START_SEC,
          isPlaying: false,
          speed: 0,
          activeAlert: null,
          lastAlertTimeByType: {},
        });
        return;
      }

      const targetSec = nextMilestone.timeSec;
      if (targetSec >= SERVICE_END_SEC) {
        set({
          currentTimeSec: SERVICE_END_SEC,
          isPlaying: false,
          speed: 0,
        });
        return;
      }

      // Check if there is an alert right at this milestone (e.g. 21:15 Concert Warmup)
      const matchingAlert = report?.alerts.find(
        (a) => Math.abs(a.timeSec - targetSec) <= 60,
      );

      if (matchingAlert) {
        const shouldSlow = autoSlowdownEnabled && (speed === 600 || speed === 180);
        set((state) => ({
          currentTimeSec: targetSec,
          speed: shouldSlow ? 30 : isPlaying ? speed : 30,
          isPlaying: isPlaying || shouldSlow,
          lastAlertTimeByType: {
            ...state.lastAlertTimeByType,
            [matchingAlert.type]: matchingAlert.timeSec,
          },
          activeAlert: {
            alert: matchingAlert,
            autoSlowed: shouldSlow,
            previousSpeed: speed || 600,
          },
        }));
      } else {
        set({ currentTimeSec: targetSec });
      }
    },

    setAutoSlowdownEnabled: (enabled) => set({ autoSlowdownEnabled: enabled }),

    resumeCruise600x: () => {
      const { validation } = get();
      if (!validation.isValid) return;
      set({
        speed: 600,
        isPlaying: true,
        activeAlert: null,
      });
    },

    dismissAlert: () => set({ activeAlert: null }),

    setMareyOpen: (open) => set({ isMareyOpen: open }),
    setDeskFilter: (filter) => set({ deskFilter: filter }),
  };
});
