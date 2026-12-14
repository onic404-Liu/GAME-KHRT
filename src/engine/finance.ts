import { getDayPeriodForTime } from '../data/network';
import type { ExpandedTrip } from './timetableExpander';
import type {
  CommercialTier,
  EventDispersalSpec,
  EventSlaResult,
  NetworkDataset,
} from './types';

export const FINANCE_CONSTANTS = {
  /** Base traction & station HVAC electricity cost per train-km (multiplied by period 1.0x / 1.45x / 2.15x) */
  BASE_ELECTRICITY_PER_KM_NTD: 21,
  /** Deadhead empty-train traction factor (DESIGN_PLAN.md Section 2.2: 0.65x) */
  DEADHEAD_ELECTRICITY_FACTOR: 0.65,
  /** Rolling stock distance-based maintenance amortization per train-km */
  ROLLING_STOCK_MAINT_PER_KM_NTD: 15,
  /** Base driver duty wage per active operating hour (multiplied by 1.35x in LATE_NIGHT) */
  BASE_DRIVER_WAGE_PER_HR_NTD: 520,
  /** Special night-event standby call-out & overtime allowance per staged train unit */
  STAGED_CALLOUT_ALLOWANCE_NTD: 14500,
  /** Standby overtime hourly multiplier (DESIGN_PLAN.md Section 2.2: 1.35x) */
  STANDBY_OVERTIME_MULTIPLIER: 1.35,
  /** Daily fixed station MEP, OCC control room, and administrative cost for the 6-station slice */
  FIXED_STATION_AND_ADMIN_COST_NTD: 980000,
  /** Base daily commercial mall & Ah-Ju tabby-cat IP licensing revenue by station tier */
  COMMERCIAL_BASE_BY_TIER_NTD: {
    S: 52000,
    A: 34000,
    B: 18000,
    C: 9000,
  } satisfies Record<CommercialTier, number>,
  /** Variable retail & IP merchandise conversion per boarded passenger */
  COMMERCIAL_PER_BOARDED_PAX_NTD: 4.5,
  /** Municipal service SLA floor PSI below which daily service quality penalty applies */
  MUNICIPAL_SLA_MIN_PSI: 70,
  /** Penalty per PSI point below MUNICIPAL_SLA_MIN_PSI */
  MUNICIPAL_SLA_PENALTY_PER_PT_NTD: 6500,
} as const;

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * DESIGN_PLAN.md Section 3.1 Pre-trip Mode Shift:
 * - H <= 12 min => 0% loss
 * - H > 12 min  => min(0.30, 0.025 * (H - 12))
 */
export function computePreTripLossFraction(effectiveHeadwayMin: number): number {
  if (effectiveHeadwayMin <= 12) {
    return 0;
  }
  return Math.min(0.3, 0.025 * (effectiveHeadwayMin - 12));
}

export interface TripOperatingCostBreakdown {
  electricityCost: number;
  rollingStockMaintCost: number;
  driverWageCost: number;
  standbyOvertimeCost: number;
}

/**
 * Computes variable operating costs (electricity, rolling-stock km maintenance,
 * regular driver duty wages, and staged standby/night overtime) for a single ExpandedTrip.
 */
export function computeTripOperatingCosts(
  network: NetworkDataset,
  trip: ExpandedTrip,
  actualEndSec?: number,
): TripOperatingCostBreakdown {
  const period = getDayPeriodForTime(trip.departureTimeSec);

  // 1. Passenger service traction electricity & rolling stock maintenance
  let electricityCost =
    trip.distanceKm *
    FINANCE_CONSTANTS.BASE_ELECTRICITY_PER_KM_NTD *
    period.electricityMultiplier;

  let rollingStockMaintCost =
    trip.distanceKm * FINANCE_CONSTANTS.ROLLING_STOCK_MAINT_PER_KM_NTD;

  // Deadhead lead-in (e.g. R24 North Depot -> R19, 6.0 km at 0.65x electricity)
  if (trip.deadhead) {
    const dhPeriod = getDayPeriodForTime(trip.deadhead.startSec);
    electricityCost +=
      trip.deadhead.distanceKm *
      FINANCE_CONSTANTS.BASE_ELECTRICITY_PER_KM_NTD *
      dhPeriod.electricityMultiplier *
      FINANCE_CONSTANTS.DEADHEAD_ELECTRICITY_FACTOR;
    rollingStockMaintCost +=
      trip.deadhead.distanceKm * FINANCE_CONSTANTS.ROLLING_STOCK_MAINT_PER_KM_NTD;
  }

  // 2. Active duty duration (including terminal turnback preparation)
  const terminalSt = network.stations.find(
    (s) => s.stationId === trip.terminalStationId,
  );
  const turnbackSec = terminalSt?.turnback.turnbackTimeSec ?? 180;
  const endSec = Math.max(trip.endTimeSec, actualEndSec ?? trip.endTimeSec);
  const serviceDurationHr =
    Math.max(0, endSec - trip.departureTimeSec + turnbackSec) / 3600;

  let driverWageCost = 0;
  let standbyOvertimeCost = 0;

  if (trip.serviceType === 'STAGED_EXTRA') {
    // Base 1.0x active driving time goes to driverWageCost; 0.35x overtime premium + pocket/depot
    // standby wait (at 1.35x) + call-out mobilization goes to standbyOvertimeCost
    driverWageCost =
      serviceDurationHr * FINANCE_CONSTANTS.BASE_DRIVER_WAGE_PER_HR_NTD;

    const activeOvertimePremium =
      serviceDurationHr *
      FINANCE_CONSTANTS.BASE_DRIVER_WAGE_PER_HR_NTD *
      (FINANCE_CONSTANTS.STANDBY_OVERTIME_MULTIPLIER - 1.0);

    const deadheadHr = trip.deadhead
      ? (trip.deadhead.endSec - trip.deadhead.startSec) / 3600
      : 0;
    const deadheadOvertime =
      deadheadHr *
      FINANCE_CONSTANTS.BASE_DRIVER_WAGE_PER_HR_NTD *
      FINANCE_CONSTANTS.STANDBY_OVERTIME_MULTIPLIER;

    // Only the initial leg of a staged unit carries stagingWaitSec (> 0 or defined on leg 1)
    const isInitialStagedLeg = trip.prevTripId === undefined;
    const waitHr = (trip.stagingWaitSec ?? 0) / 3600;
    const pocketStandbyWage =
      waitHr *
      FINANCE_CONSTANTS.BASE_DRIVER_WAGE_PER_HR_NTD *
      FINANCE_CONSTANTS.STANDBY_OVERTIME_MULTIPLIER;

    const callout = isInitialStagedLeg
      ? FINANCE_CONSTANTS.STAGED_CALLOUT_ALLOWANCE_NTD
      : 0;

    standbyOvertimeCost =
      callout + pocketStandbyWage + deadheadOvertime + activeOvertimePremium;
  } else {
    driverWageCost =
      serviceDurationHr *
      FINANCE_CONSTANTS.BASE_DRIVER_WAGE_PER_HR_NTD *
      period.driverMultiplier;
  }

  return {
    electricityCost,
    rollingStockMaintCost,
    driverWageCost,
    standbyOvertimeCost,
  };
}

/**
 * Computes daily station commercial mall lease + original mascot Ah-Ju IP retail revenue.
 */
export function computeCommercialAndIpRevenue(
  network: NetworkDataset,
  totalBoarded: number,
  psiScore: number,
): number {
  let baseLease = 0;
  for (const st of network.stations) {
    baseLease += FINANCE_CONSTANTS.COMMERCIAL_BASE_BY_TIER_NTD[st.commercialTier];
  }
  const satisfactionFactor = clamp(0.72 + 0.28 * (psiScore / 85), 0.55, 1.08);
  const footfallRetail =
    totalBoarded *
    FINANCE_CONSTANTS.COMMERCIAL_PER_BOARDED_PAX_NTD *
    satisfactionFactor;
  return Math.round(baseLease + footfallRetail);
}

/**
 * DESIGN_PLAN.md Section 3.2 Asymmetric Next-Day Ridership Multiplier M_{d+1}:
 *   M_{d+1} = Clamp(M_d + alpha(PSI_d, M_d) * ((PSI_d - 75) / 100) - beta(M_d), 0.55, 1.25)
 * - PSI_d < 75: alpha = 0.14, beta = 0
 * - PSI_d >= 75 && M_d < 1.0: alpha = 0.10, beta = 0
 * - PSI_d >= 75 && M_d >= 1.0: alpha = 0.06, beta = 0.025 * (M_d - 1.0)
 */
export function computeNextDayMultiplier(
  currentMultiplier: number,
  psiScore: number,
): number {
  let alpha: number;
  let beta = 0;

  if (psiScore < 75) {
    alpha = 0.14;
  } else if (currentMultiplier < 1.0) {
    alpha = 0.1;
  } else {
    alpha = 0.06;
    beta = 0.025 * (currentMultiplier - 1.0);
  }

  const next = currentMultiplier + alpha * ((psiScore - 75) / 100) - beta;
  return Number(clamp(next, 0.55, 1.25).toFixed(4));
}

/**
 * DESIGN_PLAN.md Section 2.2 Unified Event Dispersal SLA Grading:
 * - remainingUnserved === 0 && clearDurationMin <= goldClearMin (70) => 'GOLD' (+goldBonusNtd)
 * - remainingUnserved === 0 && clearDurationMin <= passClearMin (105) => 'PASS' (+passBonusNtd)
 * - clearDurationMin > passClearMin (105) or remainingUnserved > 0 => 'FAIL' (-failPenaltyNtd)
 */
export function gradeEventDispersal(
  spec: EventDispersalSpec,
  totalDispersalRiders: number,
  southboundClearMin: number,
  northboundClearMin: number,
  remainingUnserved: number,
): EventSlaResult {
  const clearDurationMin = Number(
    Math.max(southboundClearMin, northboundClearMin).toFixed(2),
  );

  let grade: EventSlaResult['grade'];
  let bonusOrPenaltyNtd: number;

  if (remainingUnserved === 0 && clearDurationMin <= spec.goldClearMin) {
    grade = 'GOLD';
    bonusOrPenaltyNtd = spec.goldBonusNtd;
  } else if (remainingUnserved === 0 && clearDurationMin <= spec.passClearMin) {
    grade = 'PASS';
    bonusOrPenaltyNtd = spec.passBonusNtd;
  } else {
    grade = 'FAIL';
    bonusOrPenaltyNtd = -spec.failPenaltyNtd;
  }

  return {
    eventId: spec.eventId,
    stationId: spec.stationId,
    totalDispersalRiders,
    southboundClearMin: Number(southboundClearMin.toFixed(2)),
    northboundClearMin: Number(northboundClearMin.toFixed(2)),
    clearDurationMin,
    remainingUnserved,
    grade,
    bonusOrPenaltyNtd,
  };
}

export interface PsiAccumulatorInput {
  weightedDemandTotal: number;
  weightedPerceivedWaitSecSum: number;
  weightedWaitSampleWeight: number;
  weightedPlatformBalked: number;
  weightedLeftBehind: number;
  weightedPreTripLost: number;
  weightedCrowdPenaltySum: number;
  weightedCrowdSampleWeight: number;
  weightedDelayedTrips: number;
  weightedTotalTrips: number;
}

export interface ComputedPsiResult {
  psiScore: number;
  waitPenalty: number;
  balkLeftPenalty: number;
  crowdPenalty: number;
  punctualityPenalty: number;
  delayedTripRatio: number;
}

/**
 * Computes onboard passenger crowding discomfort score in [0, 100] for a segment traversal.
 * Reflects 3-car KMRT rolling stock (126 seats, 750 nominal capacity, 1,010 crush capacity):
 * - Seated / spacious <= 95 pax: 0..8
 * - Commuter standing 95..300 pax: 8..34
 * - Heavy standing 300..750 pax: 34..68
 * - Crush load 750..1,010 pax: 68..100
 */
export function computeSegmentCrowdSampleScore(
  onboard: number,
  seats: number,
  nominalCapacity: number,
  crushCapacity: number,
): number {
  if (onboard <= 0) return 0;
  const comfortCap = Math.max(60, Math.round(seats * 0.75));
  if (onboard <= comfortCap) {
    return 8 * (onboard / comfortCap);
  }
  const modStandingCap = Math.max(comfortCap + 50, Math.round(seats * 2.4));
  if (onboard <= modStandingCap) {
    return 8 + 26 * ((onboard - comfortCap) / (modStandingCap - comfortCap));
  }
  if (onboard <= nominalCapacity) {
    const ratio =
      (onboard - modStandingCap) / Math.max(1, nominalCapacity - modStandingCap);
    return 34 + 34 * ratio;
  }
  const crushSpan = Math.max(1, crushCapacity - nominalCapacity);
  const overRatio = Math.min(1, (onboard - nominalCapacity) / crushSpan);
  return 68 + 32 * overRatio;
}

/**
 * DESIGN_PLAN.md Section 3.2 Peak-Weighted Passenger Satisfaction Index (PSI_d):
 *   PSI_d = Clamp(100 - 0.30 * S_wait - 0.25 * S_balk_left - 0.25 * S_crowd - 0.20 * S_punctuality, 0, 100)
 */
export function computeWeightedPsi(acc: PsiAccumulatorInput): ComputedPsiResult {
  const avgPerceivedWaitSec =
    acc.weightedWaitSampleWeight > 0
      ? acc.weightedPerceivedWaitSecSum / acc.weightedWaitSampleWeight
      : 180;

  // S_wait in [0, 100]: 105s => 0, 185s => 27.6, 240s => 46.6, 305s => 69.0
  const waitPenalty = clamp((avgPerceivedWaitSec - 105) / 2.9, 0, 100);

  // S_balk_left in [0, 100]: captures platform balking, full-train left-behind, and pre-trip mode shift
  const denomDemand = Math.max(1, acc.weightedDemandTotal);
  const disruptedRatio =
    (acc.weightedPlatformBalked * 3.0 +
      acc.weightedLeftBehind * 1.35 +
      acc.weightedPreTripLost * 1.25) /
    denomDemand;
  const balkLeftPenalty = clamp(disruptedRatio * 360, 0, 100);

  // S_crowd in [0, 100]
  const crowdPenalty =
    acc.weightedCrowdSampleWeight > 0
      ? clamp(acc.weightedCrowdPenaltySum / acc.weightedCrowdSampleWeight, 0, 100)
      : 0;

  // S_punctuality = Clamp(weightedDelayedTripRatio * 250, 0, 100)
  const delayedTripRatio =
    acc.weightedTotalTrips > 0
      ? clamp(acc.weightedDelayedTrips / acc.weightedTotalTrips, 0, 1)
      : 0;
  const punctualityPenalty = clamp(delayedTripRatio * 250, 0, 100);

  const rawPsi =
    100 -
    0.3 * waitPenalty -
    0.25 * balkLeftPenalty -
    0.25 * crowdPenalty -
    0.2 * punctualityPenalty;

  return {
    psiScore: Number(clamp(rawPsi, 0, 100).toFixed(2)),
    waitPenalty: Number(waitPenalty.toFixed(2)),
    balkLeftPenalty: Number(balkLeftPenalty.toFixed(2)),
    crowdPenalty: Number(crowdPenalty.toFixed(2)),
    punctualityPenalty: Number(punctualityPenalty.toFixed(2)),
    delayedTripRatio: Number(delayedTripRatio.toFixed(4)),
  };
}
