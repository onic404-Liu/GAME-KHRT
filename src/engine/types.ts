// Core domain types for KMRT Dispatch (v2.2 specification)
// Pure TypeScript — zero DOM/React dependencies so Web Worker & Vitest share this contract.

export type LineId = 'R' | 'O';
export type Direction = 'NORTHBOUND' | 'SOUTHBOUND';
export type PassengerClass = 'TPASS' | 'SINGLE' | 'TOURIST';
export type CommercialTier = 'S' | 'A' | 'B' | 'C';
export type SimulationSpeed = 0 | 30 | 180 | 600;

export type DayPeriodId =
  | 'EARLY_MORNING' // 06:00 - 07:00
  | 'AM_PEAK'       // 07:00 - 09:00 (1.4x PSI weight, peak electricity)
  | 'MIDDAY'        // 09:00 - 16:30
  | 'PM_PEAK'       // 16:30 - 19:30 (1.4x PSI weight, peak electricity)
  | 'EVENING'       // 19:30 - 23:00
  | 'LATE_NIGHT';   // 23:00 - 24:30 (1.35x driver night shift)

export const TICK_SEC = 10;
export const SERVICE_START_SEC = 5 * 3600 + 50 * 60; // 05:50
export const SERVICE_END_SEC = 25 * 3600;            // 25:00 (01:00 next day)
export const TOTAL_TICKS = (SERVICE_END_SEC - SERVICE_START_SEC) / TICK_SEC; // 6900 ticks

/** Excess delay (actualWait - expectedWait) threshold in seconds before platform balking */
export const EXCESS_DELAY_BALK_SEC: Record<PassengerClass, number> = {
  TPASS: 300,   // 5 min beyond expected wait
  SINGLE: 480,  // 8 min beyond expected wait
  TOURIST: 600, // 10 min beyond expected wait
};

export const PASSENGER_YIELD_MULTIPLIER: Record<PassengerClass, number> = {
  TPASS: 0.48,
  SINGLE: 0.85,
  TOURIST: 1.0,
};

export interface TurnbackSpec {
  canTurnback: boolean;
  turnbackTimeSec: number; // multiple of 10s
  pocketTrackCapacity: number;
}

export interface StationConfig {
  stationId: string;
  name: string;
  lineIds: LineId[];
  kmFromOrigin: number;
  commercialTier: CommercialTier;
  baseDwellSec: number; // multiple of 10s
  turnback: TurnbackSpec;
}

export interface TrackSegment {
  from: string;
  to: string;
  distanceKm: number;
  runTimeSec: number; // multiple of 10s
}

export interface DepotConfig {
  depotId: string;
  name: string;
  entryStationId: string;
  entryDirection: Direction;
  deadheadTimeToEntrySec: number; // multiple of 10s
  deadheadKm: number;
  stagingCapacity: number;
}

export interface FleetConfig {
  totalTrains: number;
  maintenanceReserved: number;
  availableTrains: number;
  trainSpecs: {
    cars: number;
    seats: number;
    nominalCapacity: number; // 750
    crushCapacity: number;   // 1010
  };
}

export interface LineConfig {
  lineId: LineId;
  name: string;
  color: string;
  stationOrder: string[];
}

export interface NetworkDataset {
  schemaVersion: string;
  scenarioId: string;
  topologyNote: string;
  fleet: FleetConfig;
  depots: DepotConfig[];
  lines: LineConfig[];
  stations: StationConfig[];
  segments: TrackSegment[];
  fareMatrix: Record<string, Record<string, number>>;
}

/** Compact 15-min OD demand row: [bucketIdx (0..73), originIdx, destIdx, tpass, single, tourist] */
export type CompactDemandRow = [number, number, number, number, number, number];

export interface EventDispersalSpec {
  eventId: string;
  name: string;
  stationId: string;
  attendanceTotal: number;
  mrtModalSplit: number;        // e.g. 0.37
  southboundShare: number;      // e.g. 0.80
  ingressStartSec: number;
  ingressEndSec: number;
  dispersalStartSec: number;    // e.g. 21:30 = 77400
  dispersalSurgeDurationSec: number; // e.g. 2700s (45 min)
  goldClearMin: number;         // 70 min (unified)
  passClearMin: number;         // 105 min (unified)
  goldBonusNtd: number;
  passBonusNtd: number;
  failPenaltyNtd: number;
}

export interface ScenarioConfig {
  id: 'EXAM_1_AM_PEAK' | 'EXAM_2_CORRIDOR_SHORT_TURN' | 'EXAM_3_CONCERT_DISPERSAL';
  title: string;
  subtitle: string;
  briefing: string;
  dayType: 'weekday' | 'weekend';
  availableTrainsOverride?: number;
  baseMultiplier: number; // starting M_d
  demandRows: CompactDemandRow[];
  events: EventDispersalSpec[];
  objectives: {
    minPsi: number;
    minNetIncomeNtd?: number;
    requireEventGrade?: 'PASS' | 'GOLD';
    maxCoreHeadwayMin?: number;
  };
}

export interface ShortTurnRule {
  id: string;
  enabled: boolean;
  originStationId: string;   // e.g. 'R10'
  turnbackStationId: string; // e.g. 'R19' (must have canTurnback === true)
  activePeriods: DayPeriodId[];
  ratio: '1:1' | '2:1';
}

export interface StagedTrainDispatch {
  id: string;
  storageLocationId: 'R19_POCKET' | 'NORTH_DEPOT_R24' | 'R10_POCKET';
  stagedCount: number;
  stagingWindowStartSec: number; // e.g. 20:45 = 74700 (occupies pocket track!)
  releaseTimeSec: number;        // e.g. 21:26 = 77160
  headwayBetweenReleasesSec: 150 | 180;
  loopSouthTerminalId: string;   // 'R10'
  loopNorthTurnbackId: string;   // 'R19'
}

export interface LineSchedulePlan {
  lineId: LineId;
  periodHeadwayMin: Record<DayPeriodId, number>; // 3..20 min
  shortTurnRules: ShortTurnRule[];
  stagedDispatches: StagedTrainDispatch[];
}

export interface FleetValidationConflict {
  stationId: string;
  periodId?: DayPeriodId;
  timeSec?: number;
  reason:
    | 'FLEET_EXCEEDED'
    | 'NO_CROSSOVER'
    | 'POCKET_TRACK_OCCUPIED_BY_STAGING'
    | 'STAGING_CAPACITY_EXCEEDED'
    | 'HEADWAY_UNDER_120S';
  message: string;
}

export interface FleetValidationResult {
  isValid: boolean;
  peakRequiredTrains: number;
  availableTrains: number;
  requiredByPeriod: Record<DayPeriodId, number>;
  conflicts: FleetValidationConflict[];
}

export interface MareyTracePoint {
  tick: number;
  timeSec: number;
  kmPosition: number;
  loadRatio: number; // 0..1.35
  isDeadhead: boolean;
}

export interface MareyTripTrace {
  tripId: string;
  trainUnitId: string;
  serviceType: 'FULL' | 'SHORT_TURN' | 'STAGED_EXTRA';
  direction: Direction;
  points: MareyTracePoint[];
}

export interface SimulationAlertEvent {
  tick: number;
  timeSec: number;
  type: 'BALKING_IMMINENT' | 'EVENT_DISPERSAL_WARMUP' | 'POCKET_TRACK_CONFLICT';
  stationId: string;
  message: string;
  recommendedMaxSpeed: SimulationSpeed; // 30
}

export interface BalkingLossSummary {
  preTripLostTrips: number;
  preTripLostRevenueNtd: number;
  platformBalkedByClass: Record<PassengerClass, number>;
  platformBalkedRevenueNtd: number;
  worstStationId: string;
}

export interface EventSlaResult {
  eventId: string;
  stationId: string;
  totalDispersalRiders: number;
  southboundClearMin: number;
  northboundClearMin: number;
  clearDurationMin: number; // max(south, north)
  remainingUnserved: number;
  grade: 'GOLD' | 'PASS' | 'FAIL';
  bonusOrPenaltyNtd: number;
}

export interface DailySimulationReport {
  scenarioId: string;
  psiScore: number; // 0..100
  psiBreakdown: {
    waitPenalty: number;
    balkLeftPenalty: number;
    crowdPenalty: number;
    punctualityPenalty: number;
    delayedTripRatio: number;
  };
  nextDayMultiplier: number; // 0.55..1.25
  ridership: {
    totalBoarded: number;
    byClass: Record<PassengerClass, number>;
    leftBehindCount: number;
    stationBoardings: Record<string, number>;
    peakStationWaiting: Record<string, number>;
  };
  balking: BalkingLossSummary;
  eventSlaResults: EventSlaResult[];
  pnl: {
    fareRevenueTpass: number;
    fareRevenueSingle: number;
    fareRevenueTourist: number;
    commercialAndIpRevenue: number;
    eventBonusRevenue: number;
    electricityCost: number;
    driverWageCost: number;
    standbyOvertimeCost: number;
    rollingStockMaintCost: number;
    fixedStationAndAdminCost: number;
    slaPenaltyCost: number;
    netIncomeNtd: number;
  };
  alerts: SimulationAlertEvent[];
  mareyTraces: MareyTripTrace[];
  passedObjectives: boolean;
  objectiveChecks: Array<{ label: string; passed: boolean; detail: string }>;
}
