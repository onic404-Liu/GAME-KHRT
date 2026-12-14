import { DAY_PERIODS, getDayPeriodForTime, getSegmentBetween } from '../data/network';
import type {
  Direction,
  LineSchedulePlan,
  NetworkDataset,
  StationConfig,
} from './types';

export interface ScheduledStop {
  stationId: string;
  stationIdx: number;
  kmPosition: number;
  scheduledArrSec: number;
  scheduledDepSec: number;
}

export interface DeadheadLeadIn {
  depotId: string;
  fromKm: number;
  toKm: number;
  startSec: number;
  endSec: number;
  distanceKm: number;
}

export interface ExpandedTrip {
  tripId: string;
  trainUnitId: string;
  serviceType: 'FULL' | 'SHORT_TURN' | 'STAGED_EXTRA';
  direction: Direction;
  originStationId: string;
  terminalStationId: string;
  departureTimeSec: number;
  startTimeSec: number;
  endTimeSec: number;
  distanceKm: number;
  deadhead?: DeadheadLeadIn;
  stops: ScheduledStop[];
  prevTripId?: string;
  turnbackAfterPrevSec?: number;
  stagingWaitSec?: number;
}

const FIRST_SERVICE_DEP_SEC = 6 * 3600;               // 06:00:00 (21,600s)
const LAST_FULL_SERVICE_DEP_SEC = 24 * 3600 + 24 * 60; // 24:24:00 (87,840s -> arrives terminal <= 24:59:40)

function alignToTick(sec: number): number {
  return Math.round(sec / 10) * 10;
}

function buildStopsForLeg(
  network: NetworkDataset,
  stationOrder: ReadonlyArray<string>,
  stationMap: Map<string, StationConfig>,
  fromIdx: number,
  toIdx: number,
  firstDepSec: number,
): { stops: ScheduledStop[]; distanceKm: number; direction: Direction } {
  const direction: Direction = fromIdx < toIdx ? 'NORTHBOUND' : 'SOUTHBOUND';
  const step = fromIdx < toIdx ? 1 : -1;
  const stops: ScheduledStop[] = [];

  const firstId = stationOrder[fromIdx];
  const firstSt = stationMap.get(firstId)!;
  let cursorSec = alignToTick(firstDepSec);

  stops.push({
    stationId: firstId,
    stationIdx: fromIdx,
    kmPosition: firstSt.kmFromOrigin,
    scheduledArrSec: cursorSec,
    scheduledDepSec: cursorSec,
  });

  for (let idx = fromIdx; idx !== toIdx; idx += step) {
    const nextIdx = idx + step;
    const currId = stationOrder[idx];
    const nextId = stationOrder[nextIdx];
    const seg = getSegmentBetween(network, currId, nextId);
    if (!seg) {
      throw new Error(`Missing segment between ${currId} and ${nextId}`);
    }
    const nextSt = stationMap.get(nextId)!;
    const arrSec = cursorSec + seg.runTimeSec;
    const isTerminal = nextIdx === toIdx;
    const depSec = isTerminal ? arrSec : arrSec + nextSt.baseDwellSec;

    stops.push({
      stationId: nextId,
      stationIdx: nextIdx,
      kmPosition: nextSt.kmFromOrigin,
      scheduledArrSec: arrSec,
      scheduledDepSec: depSec,
    });

    cursorSec = depSec;
  }

  const endSt = stationMap.get(stationOrder[toIdx])!;
  const distanceKm = Math.abs(endSt.kmFromOrigin - firstSt.kmFromOrigin);

  return { stops, distanceKm, direction };
}

function generateFullDepartureTimestamps(plan: LineSchedulePlan): number[] {
  const departures: number[] = [];
  let cursor = FIRST_SERVICE_DEP_SEC;

  while (cursor <= LAST_FULL_SERVICE_DEP_SEC) {
    departures.push(cursor);

    const periodIdx = DAY_PERIODS.findIndex(
      (p) => cursor >= p.startSec && cursor < p.endSec,
    );
    const activeIdx = periodIdx >= 0 ? periodIdx : DAY_PERIODS.length - 1;
    const activePeriod = DAY_PERIODS[activeIdx];
    const hSec = Math.max(
      120,
      alignToTick(plan.periodHeadwayMin[activePeriod.id] * 60),
    );

    let nextCursor = cursor + hSec;
    if (
      activeIdx < DAY_PERIODS.length - 1 &&
      cursor < activePeriod.endSec &&
      nextCursor > activePeriod.endSec
    ) {
      const nextPeriod = DAY_PERIODS[activeIdx + 1];
      const hNextSec = Math.max(
        120,
        alignToTick(plan.periodHeadwayMin[nextPeriod.id] * 60),
      );
      nextCursor = Math.max(
        activePeriod.endSec,
        cursor + Math.min(hSec, hNextSec),
      );
    }

    if (
      cursor < LAST_FULL_SERVICE_DEP_SEC &&
      nextCursor > LAST_FULL_SERVICE_DEP_SEC &&
      LAST_FULL_SERVICE_DEP_SEC - cursor >= 240
    ) {
      departures.push(LAST_FULL_SERVICE_DEP_SEC);
      break;
    }

    cursor = nextCursor;
  }

  return departures;
}

/**
 * Expands a LineSchedulePlan across 06:00..24:30 into concrete scheduled trips:
 * - FULL: Northbound (R10 -> RK1) & Southbound (RK1 -> R10)
 * - SHORT_TURN: Smoothly interleaved halfway between FULL corridor passages
 * - STAGED_EXTRA: R19_POCKET and NORTH_DEPOT_R24 (with 600s / 6.0 km deadhead) executing
 *   the 2-wave dispersal loop (Wave 1 SB R19->R10 -> NB Return R10->R19 -> Wave 2 SB R19->R10).
 */
export function expandTimetable(
  network: NetworkDataset,
  plan: LineSchedulePlan,
  _availableTrainsOverride?: number,
): ExpandedTrip[] {
  const line =
    network.lines.find((l) => l.lineId === plan.lineId) ?? network.lines[0];
  const stationOrder = line.stationOrder;
  const stationMap = new Map<string, StationConfig>(
    network.stations.map((s) => [s.stationId, s]),
  );

  const firstIdx = 0;
  const lastIdx = stationOrder.length - 1;
  const fullOriginId = stationOrder[firstIdx];
  const fullTerminalId = stationOrder[lastIdx];

  const trips: ExpandedTrip[] = [];
  const fullDeps = generateFullDepartureTimestamps(plan);

  const nbFullTrips: ExpandedTrip[] = [];
  const sbFullTrips: ExpandedTrip[] = [];

  // 1. Expand FULL line trips in both directions
  for (let i = 0; i < fullDeps.length; i++) {
    const depSec = fullDeps[i];

    const nbLeg = buildStopsForLeg(
      network,
      stationOrder,
      stationMap,
      firstIdx,
      lastIdx,
      depSec,
    );
    const nbTrip: ExpandedTrip = {
      tripId: `FULL_NB_${String(i + 1).padStart(3, '0')}`,
      trainUnitId: `MAIN_NB_${(i % Math.max(1, network.fleet.availableTrains)) + 1}`,
      serviceType: 'FULL',
      direction: 'NORTHBOUND',
      originStationId: fullOriginId,
      terminalStationId: fullTerminalId,
      departureTimeSec: depSec,
      startTimeSec: nbLeg.stops[0].scheduledArrSec,
      endTimeSec: nbLeg.stops[nbLeg.stops.length - 1].scheduledArrSec,
      distanceKm: nbLeg.distanceKm,
      stops: nbLeg.stops,
    };
    nbFullTrips.push(nbTrip);
    trips.push(nbTrip);

    const sbLeg = buildStopsForLeg(
      network,
      stationOrder,
      stationMap,
      lastIdx,
      firstIdx,
      depSec,
    );
    const sbTrip: ExpandedTrip = {
      tripId: `FULL_SB_${String(i + 1).padStart(3, '0')}`,
      trainUnitId: `MAIN_SB_${(i % Math.max(1, network.fleet.availableTrains)) + 1}`,
      serviceType: 'FULL',
      direction: 'SOUTHBOUND',
      originStationId: fullTerminalId,
      terminalStationId: fullOriginId,
      departureTimeSec: depSec,
      startTimeSec: sbLeg.stops[0].scheduledArrSec,
      endTimeSec: sbLeg.stops[sbLeg.stops.length - 1].scheduledArrSec,
      distanceKm: sbLeg.distanceKm,
      stops: sbLeg.stops,
    };
    sbFullTrips.push(sbTrip);
    trips.push(sbTrip);
  }

  // 2. Expand SHORT_TURN trips interleaved evenly between FULL corridor passages
  let stCounter = 1;
  for (const rule of plan.shortTurnRules) {
    if (!rule.enabled || rule.activePeriods.length === 0) {
      continue;
    }

    const idxA = stationOrder.indexOf(rule.originStationId);
    const idxB = stationOrder.indexOf(rule.turnbackStationId);
    if (idxA === -1 || idxB === -1 || idxA === idxB) {
      continue;
    }

    const southIdx = Math.min(idxA, idxB);
    const northIdx = Math.max(idxA, idxB);
    const southId = stationOrder[southIdx];
    const northId = stationOrder[northIdx];

    const earlyHeadwaySec = Math.max(
      120,
      alignToTick(plan.periodHeadwayMin.EARLY_MORNING * 60),
    );

    // Northbound short-turns interleaved against FULL departures at southIdx
    const nbAnchorDeps = nbFullTrips
      .map((tr) => tr.stops.find((s) => s.stationIdx === southIdx)?.scheduledDepSec)
      .filter((t): t is number => typeof t === 'number')
      .sort((a, b) => a - b);

    while (nbAnchorDeps.length > 0 && nbAnchorDeps[0] - earlyHeadwaySec >= FIRST_SERVICE_DEP_SEC - earlyHeadwaySec) {
      const candidate = nbAnchorDeps[0] - earlyHeadwaySec;
      if (candidate < FIRST_SERVICE_DEP_SEC - earlyHeadwaySec) break;
      nbAnchorDeps.unshift(candidate);
      if (nbAnchorDeps[0] <= FIRST_SERVICE_DEP_SEC - earlyHeadwaySec) break;
    }

    let nbRatioSlot = 0;
    for (let k = 0; k < nbAnchorDeps.length - 1; k++) {
      const tA = nbAnchorDeps[k];
      const tB = nbAnchorDeps[k + 1];
      const tMid = alignToTick((tA + tB) / 2);
      if (tMid < FIRST_SERVICE_DEP_SEC || tMid > LAST_FULL_SERVICE_DEP_SEC) {
        continue;
      }
      const period = getDayPeriodForTime(tMid);
      if (!rule.activePeriods.includes(period.id)) {
        continue;
      }
      const shouldEmit = rule.ratio === '1:1' || nbRatioSlot % 2 === 0;
      nbRatioSlot++;
      if (!shouldEmit) {
        continue;
      }

      const leg = buildStopsForLeg(
        network,
        stationOrder,
        stationMap,
        southIdx,
        northIdx,
        tMid,
      );
      trips.push({
        tripId: `ST_NB_${String(stCounter++).padStart(3, '0')}`,
        trainUnitId: `SHORT_NB_${stCounter}`,
        serviceType: 'SHORT_TURN',
        direction: 'NORTHBOUND',
        originStationId: southId,
        terminalStationId: northId,
        departureTimeSec: tMid,
        startTimeSec: leg.stops[0].scheduledArrSec,
        endTimeSec: leg.stops[leg.stops.length - 1].scheduledArrSec,
        distanceKm: leg.distanceKm,
        stops: leg.stops,
      });
    }

    // Southbound short-turns interleaved against FULL departures AT northIdx (e.g. R19),
    // accounting for the RK1 -> R19 travel offset so core R19 -> R10 headways are evenly halved!
    const sbAnchorDeps = sbFullTrips
      .map((tr) => tr.stops.find((s) => s.stationIdx === northIdx)?.scheduledDepSec)
      .filter((t): t is number => typeof t === 'number')
      .sort((a, b) => a - b);

    while (sbAnchorDeps.length > 0 && sbAnchorDeps[0] > FIRST_SERVICE_DEP_SEC - earlyHeadwaySec) {
      sbAnchorDeps.unshift(sbAnchorDeps[0] - earlyHeadwaySec);
    }

    let sbRatioSlot = 0;
    for (let k = 0; k < sbAnchorDeps.length - 1; k++) {
      const tA = sbAnchorDeps[k];
      const tB = sbAnchorDeps[k + 1];
      const tMid = alignToTick((tA + tB) / 2);
      if (tMid < FIRST_SERVICE_DEP_SEC || tMid > LAST_FULL_SERVICE_DEP_SEC) {
        continue;
      }
      const period = getDayPeriodForTime(tMid);
      if (!rule.activePeriods.includes(period.id)) {
        continue;
      }
      const shouldEmit = rule.ratio === '1:1' || sbRatioSlot % 2 === 0;
      sbRatioSlot++;
      if (!shouldEmit) {
        continue;
      }

      const leg = buildStopsForLeg(
        network,
        stationOrder,
        stationMap,
        northIdx,
        southIdx,
        tMid,
      );
      trips.push({
        tripId: `ST_SB_${String(stCounter++).padStart(3, '0')}`,
        trainUnitId: `SHORT_SB_${stCounter}`,
        serviceType: 'SHORT_TURN',
        direction: 'SOUTHBOUND',
        originStationId: northId,
        terminalStationId: southId,
        departureTimeSec: tMid,
        startTimeSec: leg.stops[0].scheduledArrSec,
        endTimeSec: leg.stops[leg.stops.length - 1].scheduledArrSec,
        distanceKm: leg.distanceKm,
        stops: leg.stops,
      });
    }
  }

  // 3. Expand STAGED_EXTRA 2-wave concert relief trains
  for (const dispatch of plan.stagedDispatches) {
    if (dispatch.stagedCount <= 0) {
      continue;
    }

    const southIdx = Math.max(0, stationOrder.indexOf(dispatch.loopSouthTerminalId));
    const northIdx = Math.max(
      southIdx + 1,
      stationOrder.indexOf(dispatch.loopNorthTurnbackId),
    );
    const southId = stationOrder[southIdx];
    const northId = stationOrder[northIdx];

    const southTurnbackSec =
      stationMap.get(southId)?.turnback.turnbackTimeSec || 180;
    const northTurnbackSec =
      stationMap.get(northId)?.turnback.turnbackTimeSec || 180;

    const depot =
      dispatch.storageLocationId === 'NORTH_DEPOT_R24'
        ? network.depots.find((d) => d.depotId === 'NORTH_DEPOT_R24')
        : undefined;

    for (let i = 0; i < dispatch.stagedCount; i++) {
      const releaseSec = alignToTick(
        dispatch.releaseTimeSec + i * dispatch.headwayBetweenReleasesSec,
      );
      const unitId = `STAGED_${dispatch.storageLocationId}_${i + 1}`;
      const stagingWaitSec = Math.max(
        0,
        releaseSec - dispatch.stagingWindowStartSec,
      );

      if (dispatch.storageLocationId === 'R10_POCKET') {
        // Symmetric Northbound -> Southbound loop if staged at R10_POCKET
        const nbLeg = buildStopsForLeg(
          network,
          stationOrder,
          stationMap,
          southIdx,
          northIdx,
          releaseSec,
        );
        const leg1Id = `${unitId}_W1_NB`;
        const leg1End = nbLeg.stops[nbLeg.stops.length - 1].scheduledArrSec;
        trips.push({
          tripId: leg1Id,
          trainUnitId: unitId,
          serviceType: 'STAGED_EXTRA',
          direction: 'NORTHBOUND',
          originStationId: southId,
          terminalStationId: northId,
          departureTimeSec: releaseSec,
          startTimeSec: releaseSec,
          endTimeSec: leg1End,
          distanceKm: nbLeg.distanceKm,
          stops: nbLeg.stops,
          stagingWaitSec,
        });

        const sbDep = leg1End + northTurnbackSec;
        const sbLeg = buildStopsForLeg(
          network,
          stationOrder,
          stationMap,
          northIdx,
          southIdx,
          sbDep,
        );
        trips.push({
          tripId: `${unitId}_W2_SB`,
          trainUnitId: unitId,
          serviceType: 'STAGED_EXTRA',
          direction: 'SOUTHBOUND',
          originStationId: northId,
          terminalStationId: southId,
          departureTimeSec: sbDep,
          startTimeSec: sbDep,
          endTimeSec: sbLeg.stops[sbLeg.stops.length - 1].scheduledArrSec,
          distanceKm: sbLeg.distanceKm,
          stops: sbLeg.stops,
          prevTripId: leg1Id,
          turnbackAfterPrevSec: northTurnbackSec,
        });
        continue;
      }

      // Standard R19_POCKET or NORTH_DEPOT_R24 2-Wave Southbound Dispersal Loop:
      // [Optional 600s / 6.0km Deadhead R24 -> R19] -> Wave 1 SB R19->R10 -> NB R10->R19 -> Wave 2 SB R19->R10
      let wave1DepR19Sec = releaseSec;
      let deadhead: DeadheadLeadIn | undefined;

      if (depot) {
        const entrySt = stationMap.get(depot.entryStationId) ?? stationMap.get(northId)!;
        const entryKm = entrySt.kmFromOrigin;
        wave1DepR19Sec = releaseSec + depot.deadheadTimeToEntrySec;
        deadhead = {
          depotId: depot.depotId,
          fromKm: Number((entryKm + depot.deadheadKm).toFixed(2)), // 18.3 km -> 12.3 km
          toKm: entryKm,
          startSec: releaseSec,
          endSec: wave1DepR19Sec,
          distanceKm: depot.deadheadKm,
        };
      }

      // Wave 1 Southbound: R19 -> R17 -> R16 -> R14 -> R10
      const wave1Leg = buildStopsForLeg(
        network,
        stationOrder,
        stationMap,
        northIdx,
        southIdx,
        wave1DepR19Sec,
      );
      const wave1Id = `${unitId}_W1_SB`;
      const wave1End = wave1Leg.stops[wave1Leg.stops.length - 1].scheduledArrSec;

      trips.push({
        tripId: wave1Id,
        trainUnitId: unitId,
        serviceType: 'STAGED_EXTRA',
        direction: 'SOUTHBOUND',
        originStationId: northId,
        terminalStationId: southId,
        departureTimeSec: wave1DepR19Sec,
        startTimeSec: deadhead ? deadhead.startSec : wave1DepR19Sec,
        endTimeSec: wave1End,
        distanceKm: wave1Leg.distanceKm,
        deadhead,
        stops: wave1Leg.stops,
        stagingWaitSec,
      });

      // Return Leg Northbound: R10 -> R14 -> R16 -> R17 -> R19 (carries northbound passengers too!)
      const nbReturnDepSec = wave1End + southTurnbackSec;
      const nbReturnLeg = buildStopsForLeg(
        network,
        stationOrder,
        stationMap,
        southIdx,
        northIdx,
        nbReturnDepSec,
      );
      const nbReturnId = `${unitId}_RET_NB`;
      const nbReturnEnd =
        nbReturnLeg.stops[nbReturnLeg.stops.length - 1].scheduledArrSec;

      trips.push({
        tripId: nbReturnId,
        trainUnitId: unitId,
        serviceType: 'STAGED_EXTRA',
        direction: 'NORTHBOUND',
        originStationId: southId,
        terminalStationId: northId,
        departureTimeSec: nbReturnDepSec,
        startTimeSec: nbReturnDepSec,
        endTimeSec: nbReturnEnd,
        distanceKm: nbReturnLeg.distanceKm,
        stops: nbReturnLeg.stops,
        prevTripId: wave1Id,
        turnbackAfterPrevSec: southTurnbackSec,
      });

      // Wave 2 Southbound: R19 -> R17 -> R16 -> R14 -> R10
      const wave2DepSec = nbReturnEnd + northTurnbackSec;
      const wave2Leg = buildStopsForLeg(
        network,
        stationOrder,
        stationMap,
        northIdx,
        southIdx,
        wave2DepSec,
      );
      const wave2Id = `${unitId}_W2_SB`;
      const wave2End = wave2Leg.stops[wave2Leg.stops.length - 1].scheduledArrSec;

      trips.push({
        tripId: wave2Id,
        trainUnitId: unitId,
        serviceType: 'STAGED_EXTRA',
        direction: 'SOUTHBOUND',
        originStationId: northId,
        terminalStationId: southId,
        departureTimeSec: wave2DepSec,
        startTimeSec: wave2DepSec,
        endTimeSec: wave2End,
        distanceKm: wave2Leg.distanceKm,
        stops: wave2Leg.stops,
        prevTripId: nbReturnId,
        turnbackAfterPrevSec: northTurnbackSec,
      });
    }
  }

  trips.sort((a, b) => a.startTimeSec - b.startTimeSec || a.tripId.localeCompare(b.tripId));
  return trips;
}
