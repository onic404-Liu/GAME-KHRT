import { DAY_PERIODS, getDayPeriodForTime, getSegmentBetween } from '../data/network';
import {
  FINANCE_CONSTANTS,
  clamp,
  computeCommercialAndIpRevenue,
  computeNextDayMultiplier,
  computePreTripLossFraction,
  computeSegmentCrowdSampleScore,
  computeTripOperatingCosts,
  computeWeightedPsi,
  gradeEventDispersal,
  type PsiAccumulatorInput,
} from './finance';
import { expandTimetable, type ExpandedTrip } from './timetableExpander';
import {
  EXCESS_DELAY_BALK_SEC,
  PASSENGER_YIELD_MULTIPLIER,
  SERVICE_END_SEC,
  SERVICE_START_SEC,
  TICK_SEC,
  TOTAL_TICKS,
  type DailySimulationReport,
  type DayPeriodId,
  type Direction,
  type EventSlaResult,
  type LineSchedulePlan,
  type MareyTracePoint,
  type MareyTripTrace,
  type NetworkDataset,
  type PassengerClass,
  type ScenarioConfig,
  type SimulationAlertEvent,
} from './types';

export interface LiveTrainSnapshot {
  tripId: string;
  trainUnitId: string;
  kmPosition: number;
  direction: Direction;
  loadRatio: number;
  passengers: number;
  serviceType: 'FULL' | 'SHORT_TURN' | 'STAGED_EXTRA';
  isDeadhead: boolean;
}

export interface StationQueueSnapshot {
  waitingSouth: number;
  waitingNorth: number;
  eventSouth: number;
  eventNorth: number;
  balkedTotal: number;
  boardedTotal: number;
}

export interface LiveTickSnapshot {
  timeSec: number;
  activeTrains: LiveTrainSnapshot[];
  stationQueues: Record<string, StationQueueSnapshot>;
  cumulativeRevenueNtd: number;
  cumulativeCostNtd: number;
}

export interface ExtendedDailySimulationReport extends DailySimulationReport {
  eveningPsiScore: number;
  timelineSnapshots: LiveTickSnapshot[];
}

interface PassengerCohort {
  originIdx: number;
  destIdx: number;
  cls: PassengerClass;
  count: number;
  arrivalSec: number;
  expectedWaitSec: number;
  balkAtSec: number;
  psiWeight: number;
  isEvening: boolean;
  hEffMin: number;
  unitYieldFare: number;
}

interface EventTickInjection {
  eventIdx: number;
  southAdd: number;
  northToR19Add: number;
  northToTerminalAdd: number;
}

interface SimEventRuntime {
  eventIdx: number;
  stationIdx: number;
  totalDispersal: number;
  totalSouth: number;
  totalNorth: number;
  injectedSouth: number;
  injectedNorth: number;
  waitingSouth: number;
  waitingNorthToR19: number;
  waitingNorthToTerminal: number;
  southClearedSec: number | null;
  northClearedSec: number | null;
}

interface SimTrainRuntime {
  trip: ExpandedTrip;
  state: 'PENDING' | 'DEADHEAD' | 'DWELLING' | 'RUNNING' | 'COMPLETED';
  stopCursor: number;
  actualArrSec: number;
  actualDepSec: number;
  segmentDepSec: number;
  earliestNextArrSec: number;
  segRunTimeSec: number;
  kmPosition: number;
  onboardTotal: number;
  onboardByDest: number[];
  isDelayedOver120s: boolean;
  costBooked: boolean;
  tracePoints: MareyTracePoint[];
}

const SNAPSHOT_INTERVAL_TICKS = 3; // Every 30s (3 ticks) across 05:50..25:00
const ALERT_COOLDOWN_SEC = 15 * 60; // 900s (15 sim-minutes) per alert type
const SAFE_HEADWAY_SEC = 120; // 120s (12 ticks) minimum safe block headway

function createEmptyPsiAcc(): PsiAccumulatorInput {
  return {
    weightedDemandTotal: 0,
    weightedPerceivedWaitSecSum: 0,
    weightedWaitSampleWeight: 0,
    weightedPlatformBalked: 0,
    weightedLeftBehind: 0,
    weightedPreTripLost: 0,
    weightedCrowdPenaltySum: 0,
    weightedCrowdSampleWeight: 0,
    weightedDelayedTrips: 0,
    weightedTotalTrips: 0,
  };
}

function findNextDepAtOrAfter(sortedDeps: ReadonlyArray<number>, sec: number): number | undefined {
  let lo = 0;
  let hi = sortedDeps.length - 1;
  let ans: number | undefined;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sortedDeps[mid] >= sec) {
      ans = sortedDeps[mid];
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return ans;
}

function computeEffectiveCorridorHeadwayMin(
  plan: LineSchedulePlan,
  stationOrder: ReadonlyArray<string>,
  periodId: DayPeriodId,
  originIdx: number,
  destIdx: number,
): number {
  const baseH = plan.periodHeadwayMin[periodId];
  let freqPerMin = 1 / Math.max(0.5, baseH);

  for (const rule of plan.shortTurnRules) {
    if (!rule.enabled || !rule.activePeriods.includes(periodId)) {
      continue;
    }
    const idxA = stationOrder.indexOf(rule.originStationId);
    const idxB = stationOrder.indexOf(rule.turnbackStationId);
    if (idxA === -1 || idxB === -1 || idxA === idxB) {
      continue;
    }
    const lo = Math.min(idxA, idxB);
    const hi = Math.max(idxA, idxB);
    if (originIdx >= lo && originIdx <= hi && destIdx >= lo && destIdx <= hi) {
      const stH = rule.ratio === '1:1' ? baseH : 2 * baseH;
      freqPerMin += 1 / Math.max(0.5, stH);
    }
  }

  return 1 / freqPerMin;
}

/**
 * Runs a full operating day (05:50 to 25:00, 6,900 discrete 10-second ticks)
 * on the given NetworkDataset, ScenarioConfig, and LineSchedulePlan.
 */
export function simulateDay(
  network: NetworkDataset,
  scenario: ScenarioConfig,
  plan: LineSchedulePlan,
): ExtendedDailySimulationReport {
  const line =
    network.lines.find((l) => l.lineId === plan.lineId) ?? network.lines[0];
  const stationOrder = line.stationOrder;
  const numStations = stationOrder.length;

  const baseDwellByIdx = stationOrder.map(
    (id) => network.stations.find((s) => s.stationId === id)?.baseDwellSec ?? 30,
  );
  const kmByIdx = stationOrder.map(
    (id) => network.stations.find((s) => s.stationId === id)?.kmFromOrigin ?? 0,
  );

  // Precompute adjacent segment runTimeSec lookup
  const adjRunTimeSec: number[][] = Array.from({ length: numStations }, () =>
    new Array<number>(numStations).fill(0),
  );
  for (let i = 0; i < numStations - 1; i++) {
    const seg = getSegmentBetween(network, stationOrder[i], stationOrder[i + 1]);
    const rt = seg?.runTimeSec ?? 300;
    adjRunTimeSec[i][i + 1] = rt;
    adjRunTimeSec[i + 1][i] = rt;
  }

  const expandedTrips = expandTimetable(
    network,
    plan,
    scenario.availableTrainsOverride,
  );

  // Build scheduled reachable regular departures (FULL + SHORT_TURN) per (originIdx, destIdx)
  const reachableDeps: number[][][] = Array.from({ length: numStations }, () =>
    Array.from({ length: numStations }, () => []),
  );

  for (const trip of expandedTrips) {
    if (trip.serviceType === 'STAGED_EXTRA') {
      continue;
    }
    const stopLen = trip.stops.length;
    for (let a = 0; a < stopLen - 1; a++) {
      const oStop = trip.stops[a];
      for (let b = a + 1; b < stopLen; b++) {
        const dStop = trip.stops[b];
        reachableDeps[oStop.stationIdx][dStop.stationIdx].push(
          oStop.scheduledDepSec,
        );
      }
    }
  }
  for (let o = 0; o < numStations; o++) {
    for (let d = 0; d < numStations; d++) {
      reachableDeps[o][d].sort((x, y) => x - y);
    }
  }

  // PSI accumulators (all-day weighted + EVENING 19:30-23:00 specific)
  const allDayPsiAcc = createEmptyPsiAcc();
  const eveningPsiAcc = createEmptyPsiAcc();

  // Pre-trip mode shift & arrival tick bucketization
  const arrivalsByTick: PassengerCohort[][] = Array.from(
    { length: TOTAL_TICKS + 1 },
    () => [],
  );

  let preTripLostTrips = 0;
  let preTripLostRevenueNtd = 0;
  let preTripLossCarry = 0;

  const enqueueCohortAtSec = (
    originIdx: number,
    destIdx: number,
    cls: PassengerClass,
    count: number,
    rawArrivalSec: number,
    psiWeight: number,
    isEvening: boolean,
    hEffMin: number,
    unitYieldFare: number,
  ) => {
    if (count <= 0) return;
    const deps = reachableDeps[originIdx][destIdx];
    if (deps.length === 0) return;

    const lastDep = deps[deps.length - 1];
    const clampedSec = clamp(
      Math.round(rawArrivalSec / TICK_SEC) * TICK_SEC,
      SERVICE_START_SEC,
      lastDep,
    );
    const nextDep = findNextDepAtOrAfter(deps, clampedSec) ?? lastDep;
    const expectedWaitSec = Math.max(0, nextDep - clampedSec);
    const balkAtSec = clampedSec + expectedWaitSec + EXCESS_DELAY_BALK_SEC[cls];
    const tickIdx = Math.round((clampedSec - SERVICE_START_SEC) / TICK_SEC);

    arrivalsByTick[tickIdx].push({
      originIdx,
      destIdx,
      cls,
      count,
      arrivalSec: clampedSec,
      expectedWaitSec,
      balkAtSec,
      psiWeight,
      isEvening,
      hEffMin,
      unitYieldFare,
    });
  };

  const classes: ReadonlyArray<PassengerClass> = ['TPASS', 'SINGLE', 'TOURIST'];

  for (const row of scenario.demandRows) {
    const [bucketIdx, originIdx, destIdx, rawTpass, rawSingle, rawTourist] = row;
    if (
      originIdx === destIdx ||
      originIdx < 0 ||
      originIdx >= numStations ||
      destIdx < 0 ||
      destIdx >= numStations
    ) {
      continue;
    }

    const bucketStartSec = 6 * 3600 + bucketIdx * 900;
    const bucketEndSec = bucketStartSec + 900;
    const midSec = bucketStartSec + 450;
    const period = getDayPeriodForTime(midSec);
    const isEvening = period.id === 'EVENING';
    const hEffMin = computeEffectiveCorridorHeadwayMin(
      plan,
      stationOrder,
      period.id,
      originIdx,
      destIdx,
    );
    const lossFrac = computePreTripLossFraction(hEffMin);

    const originId = stationOrder[originIdx];
    const destId = stationOrder[destIdx];
    const baseFare = network.fareMatrix[originId]?.[destId] ?? 0;

    const rawCounts: Record<PassengerClass, number> = {
      TPASS: rawTpass,
      SINGLE: rawSingle,
      TOURIST: rawTourist,
    };

    const deps = reachableDeps[originIdx][destIdx];
    if (deps.length === 0) continue;
    const lastDep = deps[deps.length - 1];

    for (const cls of classes) {
      const scaledTotal = Math.round(rawCounts[cls] * scenario.baseMultiplier);
      if (scaledTotal <= 0) continue;

      const unitYieldFare = baseFare * PASSENGER_YIELD_MULTIPLIER[cls];
      let lost = 0;
      if (lossFrac > 0) {
        const exactLost = scaledTotal * lossFrac + preTripLossCarry;
        lost = Math.min(scaledTotal, Math.floor(exactLost + 1e-9));
        preTripLossCarry = exactLost - lost;
      }
      const entering = scaledTotal - lost;

      allDayPsiAcc.weightedDemandTotal += scaledTotal * period.psiWeight;
      if (isEvening) {
        eveningPsiAcc.weightedDemandTotal += scaledTotal;
      }

      if (lost > 0) {
        preTripLostTrips += lost;
        preTripLostRevenueNtd += lost * unitYieldFare;
        allDayPsiAcc.weightedPreTripLost += lost * period.psiWeight;
        if (isEvening) {
          eveningPsiAcc.weightedPreTripLost += lost;
        }
      }

      if (entering <= 0) continue;

      if (hEffMin <= 10) {
        // Uniform deterministic distribution across up to 18 pulses (50s spacing) in the 15-min bucket
        const winStart = Math.min(bucketStartSec, lastDep);
        const winEnd = Math.max(winStart, Math.min(bucketEndSec - TICK_SEC, lastDep));
        const spanTicks = Math.max(1, Math.floor((winEnd - winStart) / TICK_SEC) + 1);
        const slots = Math.min(entering, Math.min(18, spanTicks));
        const basePerSlot = Math.floor(entering / slots);
        const remainder = entering - basePerSlot * slots;

        for (let s = 0; s < slots; s++) {
          const c = basePerSlot + (s < remainder ? 1 : 0);
          const tickOffset = Math.floor(((s + 0.5) * spanTicks) / slots);
          const arrSec = winStart + tickOffset * TICK_SEC;
          enqueueCohortAtSec(
            originIdx,
            destIdx,
            cls,
            c,
            arrSec,
            period.psiWeight,
            isEvening,
            hEffMin,
            unitYieldFare,
          );
        }
      } else {
        // Timetable-aware arrivals: passengers arrive 120s..180s before scheduled departure
        let targetDeps = deps.filter(
          (dSec) => dSec >= bucketStartSec && dSec < bucketEndSec,
        );
        if (targetDeps.length === 0) {
          const fallbackDep = findNextDepAtOrAfter(deps, bucketStartSec) ?? lastDep;
          targetDeps = [fallbackDep];
        }

        const perDepBase = Math.floor(entering / targetDeps.length);
        const depRem = entering - perDepBase * targetDeps.length;

        for (let di = 0; di < targetDeps.length; di++) {
          const depCount = perDepBase + (di < depRem ? 1 : 0);
          if (depCount <= 0) continue;
          const dSec = targetDeps[di];
          const leadOffsets = [180, 160, 140, 120];
          const slots = Math.min(depCount, leadOffsets.length);
          const baseSlot = Math.floor(depCount / slots);
          const remSlot = depCount - baseSlot * slots;

          for (let si = 0; si < slots; si++) {
            const c = baseSlot + (si < remSlot ? 1 : 0);
            const arrSec = Math.max(SERVICE_START_SEC, dSec - leadOffsets[si]);
            enqueueCohortAtSec(
              originIdx,
              destIdx,
              cls,
              c,
              arrSec,
              period.psiWeight,
              isEvening,
              hEffMin,
              unitYieldFare,
            );
          }
        }
      }
    }
  }

  // Event Dispersal Queue Pool setup (e.g. R17 World Games 50k Concert)
  const eventInjectionsByTick: EventTickInjection[][] = Array.from(
    { length: TOTAL_TICKS + 1 },
    () => [],
  );
  const simEvents: SimEventRuntime[] = [];

  for (let ei = 0; ei < scenario.events.length; ei++) {
    const ev = scenario.events[ei];
    const stIdx = Math.max(0, stationOrder.indexOf(ev.stationId));
    const totalDispersal = Math.round(ev.attendanceTotal * ev.mrtModalSplit);
    const totalSouth = Math.round(totalDispersal * ev.southboundShare);
    const totalNorth = totalDispersal - totalSouth;

    simEvents.push({
      eventIdx: ei,
      stationIdx: stIdx,
      totalDispersal,
      totalSouth,
      totalNorth,
      injectedSouth: 0,
      injectedNorth: 0,
      waitingSouth: 0,
      waitingNorthToR19: 0,
      waitingNorthToTerminal: 0,
      southClearedSec: totalSouth === 0 ? ev.dispersalStartSec : null,
      northClearedSec: totalNorth === 0 ? ev.dispersalStartSec : null,
    });

    const startTick = clamp(
      Math.round((ev.dispersalStartSec - SERVICE_START_SEC) / TICK_SEC),
      0,
      TOTAL_TICKS,
    );
    // Surge into R17 controlled holding pool over 25 min (150 ticks) with 30% ready right at encore end
    const surgeTicks = Math.min(
      150,
      Math.max(1, Math.round(ev.dispersalSurgeDurationSec / TICK_SEC)),
    );

    const initSouth = Math.round(totalSouth * 0.3);
    const initNorth = Math.round(totalNorth * 0.3);
    const remSouth = totalSouth - initSouth;
    const remNorth = totalNorth - initNorth;

    let accSouth = 0;
    let accNorth = 0;
    for (let k = 0; k <= surgeTicks; k++) {
      const tIdx = Math.min(TOTAL_TICKS, startTick + k);
      let sAdd = 0;
      let nAdd = 0;
      if (k === 0) {
        sAdd = initSouth;
        nAdd = initNorth;
      } else {
        const targetS = Math.round((remSouth * k) / surgeTicks);
        const targetN = Math.round((remNorth * k) / surgeTicks);
        sAdd = targetS - accSouth;
        nAdd = targetN - accNorth;
        accSouth = targetS;
        accNorth = targetN;
      }
      if (sAdd > 0 || nAdd > 0) {
        const nToR19 = Math.round(nAdd * 0.62);
        const nToTerm = nAdd - nToR19;
        eventInjectionsByTick[tIdx].push({
          eventIdx: ei,
          southAdd: sAdd,
          northToR19Add: nToR19,
          northToTerminalAdd: nToTerm,
        });
      }
    }
  }

  // Alerts with 15 sim-minute (900s) merged cooldown per type
  const alerts: SimulationAlertEvent[] = [];
  const lastAlertSecByType: Partial<Record<SimulationAlertEvent['type'], number>> = {};

  const pushAlertWithCooldown = (
    tick: number,
    timeSec: number,
    type: SimulationAlertEvent['type'],
    stationId: string,
    message: string,
  ) => {
    const prev = lastAlertSecByType[type];
    if (prev !== undefined && timeSec - prev < ALERT_COOLDOWN_SEC) {
      return;
    }
    lastAlertSecByType[type] = timeSec;
    alerts.push({
      tick,
      timeSec,
      type,
      stationId,
      message,
      recommendedMaxSpeed: 30,
    });
  };

  // Pre-schedule 15-minute concert warmup alert (e.g. 21:15 for 21:30 dispersal)
  for (const ev of scenario.events) {
    const warmupSec = Math.max(SERVICE_START_SEC, ev.dispersalStartSec - 900);
    const warmupTick = Math.round((warmupSec - SERVICE_START_SEC) / TICK_SEC);
    pushAlertWithCooldown(
      warmupTick,
      warmupSec,
      'EVENT_DISPERSAL_WARMUP',
      ev.stationId,
      `${ev.name}將於 15 分鐘後散場（預估 ${Math.round(
        ev.attendanceTotal * ev.mrtModalSplit,
      ).toLocaleString()} 人湧入 ${ev.stationId}），請確認預藏空車釋出時機！`,
    );
  }

  // Check if an unvalidated pocket-track conflict exists in plan (for direct unit test simulation)
  const r19StagedTotal = plan.stagedDispatches
    .filter((d) => d.storageLocationId === 'R19_POCKET')
    .reduce((s, d) => s + d.stagedCount, 0);
  const r19EveningShortTurn = plan.shortTurnRules.some(
    (r) =>
      r.enabled &&
      r.activePeriods.includes('EVENING') &&
      (r.originStationId === 'R19' || r.turnbackStationId === 'R19'),
  );
  if (r19StagedTotal >= 2 && r19EveningShortTurn) {
    const conflictSec =
      plan.stagedDispatches.find((d) => d.storageLocationId === 'R19_POCKET')
        ?.stagingWindowStartSec ?? 20 * 3600 + 45 * 60;
    pushAlertWithCooldown(
      Math.round((conflictSec - SERVICE_START_SEC) / TICK_SEC),
      conflictSec,
      'POCKET_TRACK_CONFLICT',
      'R19',
      'R19 楠梓科技園區袋型軌滿額預藏 2 列空車，與晚間區間車折返發生股道衝突！',
    );
  }

  // Platform queues per station & direction: [stationIdx][0=NB, 1=SB]
  const platformQueues: PassengerCohort[][][] = Array.from(
    { length: numStations },
    () => [[], []],
  );
  const minBalkAtSec: number[][] = Array.from({ length: numStations }, () => [
    Infinity,
    Infinity,
  ]);
  const waitingCounts: number[][] = Array.from({ length: numStations }, () => [0, 0]);
  const stationBoardingsArr = new Array<number>(numStations).fill(0);
  const stationBalkedArr = new Array<number>(numStations).fill(0);
  const peakStationWaitingArr = new Array<number>(numStations).fill(0);

  let totalBoarded = 0;
  const boardedByClass: Record<PassengerClass, number> = {
    TPASS: 0,
    SINGLE: 0,
    TOURIST: 0,
  };
  let leftBehindCount = 0;

  const platformBalkedByClass: Record<PassengerClass, number> = {
    TPASS: 0,
    SINGLE: 0,
    TOURIST: 0,
  };
  let platformBalkedRevenueNtd = 0;

  let fareRevenueTpass = 0;
  let fareRevenueSingle = 0;
  let fareRevenueTourist = 0;

  let electricityCostTotal = 0;
  let rollingStockMaintCostTotal = 0;
  let driverWageCostTotal = 0;
  let standbyOvertimeCostTotal = 0;

  let liveCumulativeRevenueNtd = 0;
  let liveCumulativeCostNtd = 0;

  const fixedCostPerTick =
    FINANCE_CONSTANTS.FIXED_STATION_AND_ADMIN_COST_NTD / Math.max(1, TOTAL_TICKS);
  let baseCommercialLeasePerTick = 0;
  for (const st of network.stations) {
    baseCommercialLeasePerTick +=
      FINANCE_CONSTANTS.COMMERCIAL_BASE_BY_TIER_NTD[st.commercialTier];
  }
  baseCommercialLeasePerTick /= Math.max(1, TOTAL_TICKS);

  // Train runtime state & block signaling trackers
  const lastArrAtStationDir: number[][] = Array.from({ length: numStations }, () => [
    -99999,
    -99999,
  ]);
  const lastDepAtStationDir: number[][] = Array.from({ length: numStations }, () => [
    -99999,
    -99999,
  ]);

  const completedEndSecByTripId = new Map<string, number>();

  const simTrains: SimTrainRuntime[] = expandedTrips.map((trip) => ({
    trip,
    state: 'PENDING',
    stopCursor: 0,
    actualArrSec: trip.stops[0].scheduledArrSec,
    actualDepSec: trip.stops[0].scheduledDepSec,
    segmentDepSec: trip.stops[0].scheduledDepSec,
    earliestNextArrSec: trip.stops[0].scheduledArrSec,
    segRunTimeSec: 0,
    kmPosition: trip.deadhead ? trip.deadhead.fromKm : trip.stops[0].kmPosition,
    onboardTotal: 0,
    onboardByDest: new Array<number>(numStations).fill(0),
    isDelayedOver120s: false,
    costBooked: false,
    tracePoints: [],
  }));

  const pendingTrains: SimTrainRuntime[] = [...simTrains];
  let pendingHead = 0;
  const activeTrains: SimTrainRuntime[] = [];

  const { seats, nominalCapacity, crushCapacity } = network.fleet.trainSpecs;
  const timelineSnapshots: LiveTickSnapshot[] = [];

  // Helper to board passengers onto a dwelling train at its current station
  const boardPassengersAtCurrentStop = (tr: SimTrainRuntime, timeSec: number) => {
    let spare = crushCapacity - tr.onboardTotal;
    if (spare <= 0) return;

    const currStop = tr.trip.stops[tr.stopCursor];
    const sIdx = currStop.stationIdx;
    const dirIdx = tr.trip.direction === 'NORTHBOUND' ? 0 : 1;

    // Build bitmask of downstream stations served by this train
    let downstreamMask = 0;
    for (let k = tr.stopCursor + 1; k < tr.trip.stops.length; k++) {
      downstreamMask |= 1 << tr.trip.stops[k].stationIdx;
    }

    // 1. Board regular platform queue (FIFO)
    const queue = platformQueues[sIdx][dirIdx];
    let writeIdx = 0;
    let nextMinBalk = Infinity;
    for (let i = 0; i < queue.length; i++) {
      const cohort = queue[i];
      const canReach = (downstreamMask & (1 << cohort.destIdx)) !== 0;
      if (!canReach || spare <= 0) {
        queue[writeIdx++] = cohort;
        if (cohort.balkAtSec < nextMinBalk) nextMinBalk = cohort.balkAtSec;
        continue;
      }

      const take = Math.min(spare, cohort.count);
      cohort.count -= take;
      spare -= take;
      tr.onboardTotal += take;
      tr.onboardByDest[cohort.destIdx] += take;
      waitingCounts[sIdx][dirIdx] -= take;

      totalBoarded += take;
      boardedByClass[cohort.cls] += take;
      stationBoardingsArr[sIdx] += take;

      const rev = take * cohort.unitYieldFare;
      if (cohort.cls === 'TPASS') fareRevenueTpass += rev;
      else if (cohort.cls === 'SINGLE') fareRevenueSingle += rev;
      else fareRevenueTourist += rev;
      liveCumulativeRevenueNtd += rev + take * FINANCE_CONSTANTS.COMMERCIAL_PER_BOARDED_PAX_NTD;

      // Record perceived wait for PSI (monotonic across timetable-aware >10m boundary)
      const actualWaitSec = Math.max(0, timeSec - cohort.arrivalSec);
      const scheduleInconvenienceSec =
        cohort.hEffMin > 10 ? (cohort.hEffMin * 30 - 150) * 0.85 : 0;
      const perceivedWaitSec = actualWaitSec + scheduleInconvenienceSec;

      const w = take * cohort.psiWeight;
      allDayPsiAcc.weightedPerceivedWaitSecSum += perceivedWaitSec * w;
      allDayPsiAcc.weightedWaitSampleWeight += w;

      if (cohort.isEvening) {
        eveningPsiAcc.weightedPerceivedWaitSecSum += perceivedWaitSec * take;
        eveningPsiAcc.weightedWaitSampleWeight += take;
      }

      if (cohort.count > 0) {
        queue[writeIdx++] = cohort;
        if (cohort.balkAtSec < nextMinBalk) nextMinBalk = cohort.balkAtSec;
      }
    }
    queue.length = writeIdx;
    minBalkAtSec[sIdx][dirIdx] = nextMinBalk;

    // 2. Board Event Dispersal Queue Pool (if at event station, e.g. R17)
    if (spare > 0 && simEvents.length > 0) {
      for (const evRt of simEvents) {
        if (evRt.stationIdx !== sIdx || spare <= 0) continue;

        if (tr.trip.direction === 'SOUTHBOUND' && evRt.waitingSouth > 0) {
          // Southbound R17 fans alight across R16 (30%), R14 (28%), R10 (42%)
          const take = Math.min(spare, evRt.waitingSouth);
          evRt.waitingSouth -= take;
          spare -= take;
          tr.onboardTotal += take;

          const toR16 = (downstreamMask & (1 << 2)) !== 0 ? Math.round(take * 0.3) : 0;
          const toR14 = (downstreamMask & (1 << 1)) !== 0 ? Math.round(take * 0.28) : 0;
          const toR10 = take - toR16 - toR14;
          if (numStations > 2) tr.onboardByDest[2] += toR16;
          if (numStations > 1) tr.onboardByDest[1] += toR14;
          tr.onboardByDest[0] += toR10;

          recordEventBoardings(take, sIdx, [
            { destIdx: 2, count: toR16 },
            { destIdx: 1, count: toR14 },
            { destIdx: 0, count: toR10 },
          ]);

          if (
            evRt.waitingSouth === 0 &&
            evRt.injectedSouth >= evRt.totalSouth &&
            evRt.southClearedSec === null
          ) {
            evRt.southClearedSec = timeSec;
          }
        } else if (tr.trip.direction === 'NORTHBOUND') {
          const reachesTerminal =
            (downstreamMask & (1 << (numStations - 1))) !== 0;
          const reachesR19 =
            numStations > 4 && (downstreamMask & (1 << 4)) !== 0;

          let takenTerm = 0;
          if (reachesTerminal && evRt.waitingNorthToTerminal > 0 && spare > 0) {
            takenTerm = Math.min(spare, evRt.waitingNorthToTerminal);
            evRt.waitingNorthToTerminal -= takenTerm;
            spare -= takenTerm;
            tr.onboardTotal += takenTerm;
            tr.onboardByDest[numStations - 1] += takenTerm;
          }

          let takenR19 = 0;
          if (reachesR19 && evRt.waitingNorthToR19 > 0 && spare > 0) {
            takenR19 = Math.min(spare, evRt.waitingNorthToR19);
            evRt.waitingNorthToR19 -= takenR19;
            spare -= takenR19;
            tr.onboardTotal += takenR19;
            tr.onboardByDest[4] += takenR19;
          }

          const totalTakenNb = takenTerm + takenR19;
          if (totalTakenNb > 0) {
            recordEventBoardings(totalTakenNb, sIdx, [
              { destIdx: numStations - 1, count: takenTerm },
              { destIdx: Math.min(4, numStations - 1), count: takenR19 },
            ]);
          }

          if (
            evRt.waitingNorthToR19 + evRt.waitingNorthToTerminal === 0 &&
            evRt.injectedNorth >= evRt.totalNorth &&
            evRt.northClearedSec === null
          ) {
            evRt.northClearedSec = timeSec;
          }
        }
      }
    }
  };

  const recordEventBoardings = (
    take: number,
    originIdx: number,
    destSplits: ReadonlyArray<{ destIdx: number; count: number }>,
  ) => {
    const tp = Math.round(take * 0.18);
    const tr = Math.round(take * 0.35);
    const sg = Math.max(0, take - tp - tr);

    totalBoarded += take;
    boardedByClass.TPASS += tp;
    boardedByClass.SINGLE += sg;
    boardedByClass.TOURIST += tr;
    stationBoardingsArr[originIdx] += take;

    const originId = stationOrder[originIdx];
    let avgBaseFare = 0;
    for (const sp of destSplits) {
      if (sp.count <= 0) continue;
      const dId = stationOrder[sp.destIdx];
      avgBaseFare += (network.fareMatrix[originId]?.[dId] ?? 25) * (sp.count / take);
    }

    const rTp = tp * avgBaseFare * PASSENGER_YIELD_MULTIPLIER.TPASS;
    const rSg = sg * avgBaseFare * PASSENGER_YIELD_MULTIPLIER.SINGLE;
    const rTr = tr * avgBaseFare * PASSENGER_YIELD_MULTIPLIER.TOURIST;

    fareRevenueTpass += rTp;
    fareRevenueSingle += rSg;
    fareRevenueTourist += rTr;
    liveCumulativeRevenueNtd +=
      rTp + rSg + rTr + take * FINANCE_CONSTANTS.COMMERCIAL_PER_BOARDED_PAX_NTD;
  };

  // Main discrete 10-second tick loop (05:50 = 21,000s .. 25:00 = 90,000s)
  for (let tick = 0; tick <= TOTAL_TICKS; tick++) {
    const timeSec = SERVICE_START_SEC + tick * TICK_SEC;

    liveCumulativeRevenueNtd += baseCommercialLeasePerTick;
    liveCumulativeCostNtd += fixedCostPerTick;

    // 1. Inject regular passenger cohorts arriving at this tick
    const arrivingCohorts = arrivalsByTick[tick];
    for (let i = 0; i < arrivingCohorts.length; i++) {
      const c = arrivingCohorts[i];
      const dirIdx = c.originIdx < c.destIdx ? 0 : 1;
      platformQueues[c.originIdx][dirIdx].push(c);
      if (c.balkAtSec < minBalkAtSec[c.originIdx][dirIdx]) {
        minBalkAtSec[c.originIdx][dirIdx] = c.balkAtSec;
      }
      waitingCounts[c.originIdx][dirIdx] += c.count;
      const totalWaitHere =
        waitingCounts[c.originIdx][0] + waitingCounts[c.originIdx][1];
      if (totalWaitHere > peakStationWaitingArr[c.originIdx]) {
        peakStationWaitingArr[c.originIdx] = totalWaitHere;
      }
    }

    // 2. Inject event dispersal crowd waves into holding pool
    const evInjs = eventInjectionsByTick[tick];
    for (let i = 0; i < evInjs.length; i++) {
      const inj = evInjs[i];
      const evRt = simEvents[inj.eventIdx];
      evRt.injectedSouth += inj.southAdd;
      evRt.injectedNorth += inj.northToR19Add + inj.northToTerminalAdd;
      evRt.waitingSouth += inj.southAdd;
      evRt.waitingNorthToR19 += inj.northToR19Add;
      evRt.waitingNorthToTerminal += inj.northToTerminalAdd;
    }

    // 3. Activate any pending trips whose startTimeSec (or coupled prevTrip turnback) is reached
    while (
      pendingHead < pendingTrains.length &&
      pendingTrains[pendingHead].trip.startTimeSec <= timeSec
    ) {
      activeTrains.push(pendingTrains[pendingHead]);
      pendingHead++;
    }

    // Sort active trains so leading trains along each track process before trailing trains
    activeTrains.sort((a, b) => {
      if (a.trip.direction !== b.trip.direction) {
        return a.trip.direction === 'NORTHBOUND' ? -1 : 1;
      }
      if (a.trip.direction === 'NORTHBOUND') {
        return b.kmPosition - a.kmPosition;
      }
      return a.kmPosition - b.kmPosition;
    });

    // 4. Advance active trains (deadhead, station arrivals, boarding, dynamic dwell, 120s block departures)
    for (let ti = 0; ti < activeTrains.length; ti++) {
      const tr = activeTrains[ti];
      const trip = tr.trip;
      const dirIdx = trip.direction === 'NORTHBOUND' ? 0 : 1;

      if (tr.state === 'PENDING') {
        // If coupled to a previous leg (e.g. STAGED_EXTRA return/wave 2), wait until turnback completes
        if (trip.prevTripId) {
          const prevEnd = completedEndSecByTripId.get(trip.prevTripId);
          if (prevEnd === undefined) {
            continue;
          }
          const readySec = Math.max(
            trip.stops[0].scheduledDepSec,
            prevEnd + (trip.turnbackAfterPrevSec ?? 180),
          );
          if (timeSec < readySec) {
            continue;
          }
        }

        if (!tr.costBooked) {
          const estCosts = computeTripOperatingCosts(network, trip);
          liveCumulativeCostNtd +=
            estCosts.electricityCost +
            estCosts.rollingStockMaintCost +
            estCosts.driverWageCost +
            estCosts.standbyOvertimeCost;
          tr.costBooked = true;
        }

        if (trip.deadhead && timeSec < trip.deadhead.endSec) {
          tr.state = 'DEADHEAD';
          tr.kmPosition = trip.deadhead.fromKm;
          tr.tracePoints.push({
            tick,
            timeSec,
            kmPosition: trip.deadhead.fromKm,
            loadRatio: 0,
            isDeadhead: true,
          });
        } else {
          const firstStop = trip.stops[0];
          tr.state = 'DWELLING';
          tr.stopCursor = 0;
          tr.actualArrSec = timeSec;
          tr.kmPosition = firstStop.kmPosition;
        }
      }

      if (tr.state === 'DEADHEAD' && trip.deadhead) {
        if (timeSec < trip.deadhead.endSec) {
          const span = Math.max(10, trip.deadhead.endSec - trip.deadhead.startSec);
          const ratio = clamp((timeSec - trip.deadhead.startSec) / span, 0, 1);
          tr.kmPosition =
            trip.deadhead.fromKm + ratio * (trip.deadhead.toKm - trip.deadhead.fromKm);
          continue;
        } else {
          // Arrived at entry station (R19) from North Depot R24
          tr.tracePoints.push({
            tick,
            timeSec,
            kmPosition: trip.deadhead.toKm,
            loadRatio: 0,
            isDeadhead: true,
          });
          tr.state = 'DWELLING';
          tr.stopCursor = 0;
          tr.actualArrSec = timeSec;
          tr.kmPosition = trip.stops[0].kmPosition;
        }
      }

      if (tr.state === 'RUNNING') {
        const nextStop = trip.stops[tr.stopCursor + 1];
        const nextIdx = nextStop.stationIdx;
        const isTerminal = tr.stopCursor + 1 === trip.stops.length - 1;

        const arrHeadwayOk =
          timeSec >= lastArrAtStationDir[nextIdx][dirIdx] + SAFE_HEADWAY_SEC;
        const platformClearOk =
          isTerminal || timeSec >= lastDepAtStationDir[nextIdx][dirIdx] + TICK_SEC;

        if (timeSec >= tr.earliestNextArrSec && arrHeadwayOk && platformClearOk) {
          // Enter next station
          const incomingLoadRatio = Number(
            (tr.onboardTotal / nominalCapacity).toFixed(3),
          );
          tr.stopCursor++;
          tr.actualArrSec = timeSec;
          tr.kmPosition = nextStop.kmPosition;
          lastArrAtStationDir[nextIdx][dirIdx] = timeSec;

          if (timeSec - nextStop.scheduledArrSec > 120) {
            tr.isDelayedOver120s = true;
          }

          tr.tracePoints.push({
            tick,
            timeSec,
            kmPosition: nextStop.kmPosition,
            loadRatio: incomingLoadRatio,
            isDeadhead: false,
          });

          // Alight arriving passengers
          const alighting = tr.onboardByDest[nextIdx];
          if (alighting > 0) {
            tr.onboardTotal = Math.max(0, tr.onboardTotal - alighting);
            tr.onboardByDest[nextIdx] = 0;
          }

          if (isTerminal) {
            tr.state = 'COMPLETED';
            completedEndSecByTripId.set(trip.tripId, timeSec);
            continue;
          } else {
            tr.state = 'DWELLING';
          }
        } else {
          // Still running or held outside block signal
          const fromKm = trip.stops[tr.stopCursor].kmPosition;
          const toKm = nextStop.kmPosition;
          const elapsed = Math.max(0, timeSec - tr.segmentDepSec);
          const prog = clamp(
            elapsed / Math.max(TICK_SEC, tr.segRunTimeSec),
            0,
            0.96,
          );
          tr.kmPosition = fromKm + prog * (toKm - fromKm);
          continue;
        }
      }

      if (tr.state === 'DWELLING') {
        const currStop = trip.stops[tr.stopCursor];
        const sIdx = currStop.stationIdx;

        // Board waiting passengers during dwell
        boardPassengersAtCurrentStop(tr, timeSec);

        // Dynamic crowd dwell penalty (+10..30s above 750 nominal capacity)
        const crowdExtraDwellSec =
          tr.onboardTotal <= nominalCapacity
            ? 0
            : tr.onboardTotal <= 860
              ? 10
              : tr.onboardTotal <= 960
                ? 20
                : 30;

        const minDwellTargetSec =
          tr.stopCursor === 0
            ? Math.max(currStop.scheduledDepSec, tr.actualArrSec)
            : Math.max(
                currStop.scheduledDepSec,
                tr.actualArrSec + baseDwellByIdx[sIdx] + crowdExtraDwellSec,
              );

        const blockDepReadySec =
          lastDepAtStationDir[sIdx][dirIdx] + SAFE_HEADWAY_SEC;
        const targetDepSec = Math.max(minDwellTargetSec, blockDepReadySec);

        if (timeSec >= targetDepSec) {
          // Count left-behind regular passengers if departing full at crushCapacity (1,010)
          if (tr.onboardTotal >= crushCapacity) {
            let downstreamMask = 0;
            for (let k = tr.stopCursor + 1; k < trip.stops.length; k++) {
              downstreamMask |= 1 << trip.stops[k].stationIdx;
            }
            const q = platformQueues[sIdx][dirIdx];
            for (let qi = 0; qi < q.length; qi++) {
              const c = q[qi];
              if ((downstreamMask & (1 << c.destIdx)) !== 0 && c.count > 0) {
                leftBehindCount += c.count;
                allDayPsiAcc.weightedLeftBehind += c.count * c.psiWeight;
                if (c.isEvening) {
                  eveningPsiAcc.weightedLeftBehind += c.count;
                }
              }
            }
          }

          tr.actualDepSec = timeSec;
          tr.segmentDepSec = timeSec;
          lastDepAtStationDir[sIdx][dirIdx] = timeSec;
          if (tr.stopCursor === 0) {
            lastArrAtStationDir[sIdx][dirIdx] = Math.max(
              lastArrAtStationDir[sIdx][dirIdx],
              timeSec,
            );
          }

          // Record onboard crowding sample for this departing segment
          if (tr.onboardTotal > 0) {
            const depPeriod = getDayPeriodForTime(timeSec);
            const crowdScore = computeSegmentCrowdSampleScore(
              tr.onboardTotal,
              seats,
              nominalCapacity,
              crushCapacity,
            );
            const sampleW = tr.onboardTotal * depPeriod.psiWeight;
            allDayPsiAcc.weightedCrowdPenaltySum += crowdScore * sampleW;
            allDayPsiAcc.weightedCrowdSampleWeight += sampleW;

            if (depPeriod.id === 'EVENING') {
              eveningPsiAcc.weightedCrowdPenaltySum += crowdScore * tr.onboardTotal;
              eveningPsiAcc.weightedCrowdSampleWeight += tr.onboardTotal;
            }
          }

          const depLoadRatio = Number(
            (tr.onboardTotal / nominalCapacity).toFixed(3),
          );
          tr.tracePoints.push({
            tick,
            timeSec,
            kmPosition: currStop.kmPosition,
            loadRatio: depLoadRatio,
            isDeadhead: false,
          });

          const nextStop = trip.stops[tr.stopCursor + 1];
          const runSec = adjRunTimeSec[sIdx][nextStop.stationIdx];
          tr.segRunTimeSec = runSec;
          tr.earliestNextArrSec = timeSec + runSec;
          tr.state = 'RUNNING';
        }
      }
    }

    // Remove completed trains from activeTrains list
    let activeWrite = 0;
    for (let i = 0; i < activeTrains.length; i++) {
      if (activeTrains[i].state !== 'COMPLETED') {
        activeTrains[activeWrite++] = activeTrains[i];
      }
    }
    activeTrains.length = activeWrite;

    // 5. Evaluate exact v2.2 Excess-Delay Platform Balking across all station queues
    for (let sIdx = 0; sIdx < numStations; sIdx++) {
      for (let dirIdx = 0; dirIdx < 2; dirIdx++) {
        if (timeSec <= minBalkAtSec[sIdx][dirIdx]) {
          continue;
        }
        const queue = platformQueues[sIdx][dirIdx];
        if (queue.length === 0) {
          minBalkAtSec[sIdx][dirIdx] = Infinity;
          continue;
        }

        let writeIdx = 0;
        let balkedThisStationTick = 0;
        let nextMinBalk = Infinity;

        for (let i = 0; i < queue.length; i++) {
          const cohort = queue[i];
          if (timeSec > cohort.balkAtSec) {
            // Excess delay exceeded class threshold (300s / 480s / 600s) -> passenger balks!
            const cnt = cohort.count;
            waitingCounts[sIdx][dirIdx] -= cnt;
            stationBalkedArr[sIdx] += cnt;
            platformBalkedByClass[cohort.cls] += cnt;
            platformBalkedRevenueNtd += cnt * cohort.unitYieldFare;
            balkedThisStationTick += cnt;

            allDayPsiAcc.weightedPlatformBalked += cnt * cohort.psiWeight;
            if (cohort.isEvening) {
              eveningPsiAcc.weightedPlatformBalked += cnt;
            }
          } else {
            queue[writeIdx++] = cohort;
            if (cohort.balkAtSec < nextMinBalk) nextMinBalk = cohort.balkAtSec;
          }
        }
        queue.length = writeIdx;
        minBalkAtSec[sIdx][dirIdx] = nextMinBalk;

        if (balkedThisStationTick > 0) {
          const stId = stationOrder[sIdx];
          const stName =
            network.stations.find((s) => s.stationId === stId)?.name ?? stId;
          pushAlertWithCooldown(
            tick,
            timeSec,
            'BALKING_IMMINENT',
            stId,
            `${stId} ${stName}月台出現超預期延誤棄乘（單波流失 ${balkedThisStationTick} 人），請檢視班距與滿載瓶頸！`,
          );
        }
      }

      const curWaiting = waitingCounts[sIdx][0] + waitingCounts[sIdx][1];
      if (curWaiting > peakStationWaitingArr[sIdx]) {
        peakStationWaitingArr[sIdx] = curWaiting;
      }
    }

    // 6. Record 30-second LiveTickSnapshot for smooth UI scrubbing & live playback
    if (tick % SNAPSHOT_INTERVAL_TICKS === 0 || tick === TOTAL_TICKS) {
      const trainSnaps: LiveTrainSnapshot[] = activeTrains.map((tr) => ({
        tripId: tr.trip.tripId,
        trainUnitId: tr.trip.trainUnitId,
        kmPosition: Number(tr.kmPosition.toFixed(2)),
        direction: tr.trip.direction,
        loadRatio: Number((tr.onboardTotal / nominalCapacity).toFixed(3)),
        passengers: tr.onboardTotal,
        serviceType: tr.trip.serviceType,
        isDeadhead: tr.state === 'DEADHEAD',
      }));

      const stationQueues: Record<string, StationQueueSnapshot> = {};
      for (let sIdx = 0; sIdx < numStations; sIdx++) {
        const stId = stationOrder[sIdx];
        let evSouth = 0;
        let evNorth = 0;
        for (const evRt of simEvents) {
          if (evRt.stationIdx === sIdx) {
            evSouth += evRt.waitingSouth;
            evNorth += evRt.waitingNorthToR19 + evRt.waitingNorthToTerminal;
          }
        }
        stationQueues[stId] = {
          waitingSouth: waitingCounts[sIdx][1],
          waitingNorth: waitingCounts[sIdx][0],
          eventSouth: evSouth,
          eventNorth: evNorth,
          balkedTotal: stationBalkedArr[sIdx],
          boardedTotal: stationBoardingsArr[sIdx],
        };
      }

      timelineSnapshots.push({
        timeSec,
        activeTrains: trainSnaps,
        stationQueues,
        cumulativeRevenueNtd: Math.round(liveCumulativeRevenueNtd),
        cumulativeCostNtd: Math.round(liveCumulativeCostNtd),
      });
    }
  }

  // Finalize exact trip operating costs & punctuality statistics
  const mareyTraces: MareyTripTrace[] = [];

  for (const tr of simTrains) {
    const actualEnd = completedEndSecByTripId.get(tr.trip.tripId) ?? tr.trip.endTimeSec;
    const costs = computeTripOperatingCosts(network, tr.trip, actualEnd);
    electricityCostTotal += costs.electricityCost;
    rollingStockMaintCostTotal += costs.rollingStockMaintCost;
    driverWageCostTotal += costs.driverWageCost;
    standbyOvertimeCostTotal += costs.standbyOvertimeCost;

    const depPeriod = getDayPeriodForTime(tr.trip.departureTimeSec);
    allDayPsiAcc.weightedTotalTrips += depPeriod.psiWeight;
    if (tr.isDelayedOver120s) {
      allDayPsiAcc.weightedDelayedTrips += depPeriod.psiWeight;
    }

    if (depPeriod.id === 'EVENING') {
      eveningPsiAcc.weightedTotalTrips += 1;
      if (tr.isDelayedOver120s) {
        eveningPsiAcc.weightedDelayedTrips += 1;
      }
    }

    if (tr.tracePoints.length >= 2) {
      mareyTraces.push({
        tripId: tr.trip.tripId,
        trainUnitId: tr.trip.trainUnitId,
        serviceType: tr.trip.serviceType,
        direction: tr.trip.direction,
        points: tr.tracePoints,
      });
    }
  }

  // Compute all-day weighted PSI and EVENING-specific PSI
  const allDayPsi = computeWeightedPsi(allDayPsiAcc);
  const eveningPsi = computeWeightedPsi(eveningPsiAcc);

  // Evaluate Event Dispersal SLA Results
  const eventSlaResults: EventSlaResult[] = [];
  let eventBonusRevenue = 0;
  let slaPenaltyCost = 0;

  for (let ei = 0; ei < scenario.events.length; ei++) {
    const spec = scenario.events[ei];
    const rt = simEvents[ei];
    const maxWindowMin = (SERVICE_END_SEC - spec.dispersalStartSec) / 60;
    const sbClearMin =
      rt.southClearedSec !== null
        ? (rt.southClearedSec - spec.dispersalStartSec) / 60
        : maxWindowMin;
    const nbClearMin =
      rt.northClearedSec !== null
        ? (rt.northClearedSec - spec.dispersalStartSec) / 60
        : maxWindowMin;
    const remainingUnserved =
      rt.waitingSouth + rt.waitingNorthToR19 + rt.waitingNorthToTerminal;

    const sla = gradeEventDispersal(
      spec,
      rt.totalDispersal,
      sbClearMin,
      nbClearMin,
      remainingUnserved,
    );
    eventSlaResults.push(sla);

    if (sla.bonusOrPenaltyNtd >= 0) {
      eventBonusRevenue += sla.bonusOrPenaltyNtd;
    } else {
      slaPenaltyCost += Math.abs(sla.bonusOrPenaltyNtd);
    }
  }

  // Municipal service quality SLA penalty if all-day PSI falls below 70
  if (allDayPsi.psiScore < FINANCE_CONSTANTS.MUNICIPAL_SLA_MIN_PSI) {
    slaPenaltyCost += Math.round(
      (FINANCE_CONSTANTS.MUNICIPAL_SLA_MIN_PSI - allDayPsi.psiScore) *
        FINANCE_CONSTANTS.MUNICIPAL_SLA_PENALTY_PER_PT_NTD,
    );
  }

  // Finalize P&L statement
  const roundedTpassRev = Math.round(fareRevenueTpass);
  const roundedSingleRev = Math.round(fareRevenueSingle);
  const roundedTouristRev = Math.round(fareRevenueTourist);
  const commercialAndIpRevenue = computeCommercialAndIpRevenue(
    network,
    totalBoarded,
    allDayPsi.psiScore,
  );

  const electricityCost = Math.round(electricityCostTotal);
  const driverWageCost = Math.round(driverWageCostTotal);
  const standbyOvertimeCost = Math.round(standbyOvertimeCostTotal);
  const rollingStockMaintCost = Math.round(rollingStockMaintCostTotal);
  const fixedStationAndAdminCost =
    FINANCE_CONSTANTS.FIXED_STATION_AND_ADMIN_COST_NTD;

  const totalRevenue =
    roundedTpassRev +
    roundedSingleRev +
    roundedTouristRev +
    commercialAndIpRevenue +
    eventBonusRevenue;

  const totalCost =
    electricityCost +
    driverWageCost +
    standbyOvertimeCost +
    rollingStockMaintCost +
    fixedStationAndAdminCost +
    slaPenaltyCost;

  const netIncomeNtd = totalRevenue - totalCost;

  // Patch final snapshot cumulative totals to match end-of-day settlement including bonuses/penalties
  if (timelineSnapshots.length > 0) {
    const lastSnap = timelineSnapshots[timelineSnapshots.length - 1];
    lastSnap.cumulativeRevenueNtd = totalRevenue;
    lastSnap.cumulativeCostNtd = totalCost;
  }

  // Worst balking station
  let worstStationIdx = 0;
  for (let i = 1; i < numStations; i++) {
    if (stationBalkedArr[i] > stationBalkedArr[worstStationIdx]) {
      worstStationIdx = i;
    }
  }

  const stationBoardings: Record<string, number> = {};
  const peakStationWaiting: Record<string, number> = {};
  for (let i = 0; i < numStations; i++) {
    stationBoardings[stationOrder[i]] = stationBoardingsArr[i];
    peakStationWaiting[stationOrder[i]] = peakStationWaitingArr[i];
  }

  // Sort alerts chronologically
  alerts.sort((a, b) => a.timeSec - b.timeSec);

  // Evaluate scenario objectives
  const objectiveChecks: Array<{ label: string; passed: boolean; detail: string }> = [];

  const psiPassed = allDayPsi.psiScore >= scenario.objectives.minPsi;
  objectiveChecks.push({
    label: `全日旅客滿意度 PSI ≥ ${scenario.objectives.minPsi}`,
    passed: psiPassed,
    detail: `實測 ${allDayPsi.psiScore.toFixed(1)} 分`,
  });

  if (scenario.objectives.minNetIncomeNtd !== undefined) {
    const targetNet = scenario.objectives.minNetIncomeNtd;
    const netPassed = netIncomeNtd >= targetNet;
    const sign = netIncomeNtd < 0 ? '-' : '';
    objectiveChecks.push({
      label: `單日營運淨利 ≥ NT$${targetNet.toLocaleString('en-US')}`,
      passed: netPassed,
      detail: `實測 ${sign}NT$${Math.abs(netIncomeNtd).toLocaleString('en-US')}`,
    });
  }

  if (scenario.objectives.maxCoreHeadwayMin !== undefined) {
    const maxAllowed = scenario.objectives.maxCoreHeadwayMin;
    // Check AM_PEAK & PM_PEAK effective core corridor (R10 <-> R19) headway
    const coreOriginIdx = 0;
    const coreTurnIdx = Math.min(4, numStations - 1);
    const amCoreH = computeEffectiveCorridorHeadwayMin(
      plan,
      stationOrder,
      'AM_PEAK',
      coreOriginIdx,
      coreTurnIdx,
    );
    const pmCoreH = computeEffectiveCorridorHeadwayMin(
      plan,
      stationOrder,
      'PM_PEAK',
      coreOriginIdx,
      coreTurnIdx,
    );
    const worstPeakCoreH = Math.max(amCoreH, pmCoreH);
    const corePassed = worstPeakCoreH <= maxAllowed + 1e-6;
    objectiveChecks.push({
      label: `早晚尖峰核心段等效班距 ≤ ${maxAllowed} 分鐘`,
      passed: corePassed,
      detail: `早尖峰 ${amCoreH.toFixed(1)} 分 ／ 晚尖峰 ${pmCoreH.toFixed(1)} 分`,
    });
  }

  if (scenario.objectives.requireEventGrade !== undefined) {
    const reqGrade = scenario.objectives.requireEventGrade;
    const gradeRank: Record<'FAIL' | 'PASS' | 'GOLD', number> = {
      FAIL: 0,
      PASS: 1,
      GOLD: 2,
    };
    const evRes = eventSlaResults[0];
    const evPassed = evRes
      ? gradeRank[evRes.grade] >= gradeRank[reqGrade]
      : false;
    objectiveChecks.push({
      label: `世運散場疏運達 ${reqGrade} 評等${
        reqGrade === 'GOLD' ? ' (≤70 分鐘)' : ' (≤105 分鐘)'
      }`,
      passed: evPassed,
      detail: evRes
        ? `${evRes.grade}（清場耗時 ${evRes.clearDurationMin.toFixed(1)} 分鐘）`
        : '無活動紀錄',
    });
  }

  const passedObjectives = objectiveChecks.every((c) => c.passed);
  const nextDayMultiplier = computeNextDayMultiplier(
    scenario.baseMultiplier,
    allDayPsi.psiScore,
  );

  // Suppress unused warning on DAY_PERIODS / kmByIdx if not needed elsewhere
  void DAY_PERIODS;
  void kmByIdx;

  return {
    scenarioId: scenario.id,
    psiScore: allDayPsi.psiScore,
    eveningPsiScore: eveningPsi.psiScore,
    psiBreakdown: {
      waitPenalty: allDayPsi.waitPenalty,
      balkLeftPenalty: allDayPsi.balkLeftPenalty,
      crowdPenalty: allDayPsi.crowdPenalty,
      punctualityPenalty: allDayPsi.punctualityPenalty,
      delayedTripRatio: allDayPsi.delayedTripRatio,
    },
    nextDayMultiplier,
    ridership: {
      totalBoarded,
      byClass: boardedByClass,
      leftBehindCount,
      stationBoardings,
      peakStationWaiting,
    },
    balking: {
      preTripLostTrips,
      preTripLostRevenueNtd: Math.round(preTripLostRevenueNtd),
      platformBalkedByClass,
      platformBalkedRevenueNtd: Math.round(platformBalkedRevenueNtd),
      worstStationId: stationOrder[worstStationIdx],
    },
    eventSlaResults,
    pnl: {
      fareRevenueTpass: roundedTpassRev,
      fareRevenueSingle: roundedSingleRev,
      fareRevenueTourist: roundedTouristRev,
      commercialAndIpRevenue,
      eventBonusRevenue,
      electricityCost,
      driverWageCost,
      standbyOvertimeCost,
      rollingStockMaintCost,
      fixedStationAndAdminCost,
      slaPenaltyCost,
      netIncomeNtd,
    },
    alerts,
    mareyTraces,
    timelineSnapshots,
    passedObjectives,
    objectiveChecks,
  };
}
