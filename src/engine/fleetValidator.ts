import { DAY_PERIODS, getSegmentBetween } from '../data/network';
import type {
  DayPeriodId,
  FleetValidationConflict,
  FleetValidationResult,
  LineSchedulePlan,
  NetworkDataset,
  StationConfig,
} from './types';

/**
 * Computes pure one-way running + intermediate station base dwell time (in seconds)
 * between two stations on the same line. Origin and terminal dwell/turnback times are excluded.
 */
export function calculateOneWayTimeSec(
  network: NetworkDataset,
  originId: string,
  terminalId: string,
): number {
  if (originId === terminalId) {
    return 0;
  }

  const line = network.lines.find(
    (l) => l.stationOrder.includes(originId) && l.stationOrder.includes(terminalId),
  );
  if (!line) {
    throw new Error(`Stations ${originId} and ${terminalId} are not on a shared line.`);
  }

  const idxA = line.stationOrder.indexOf(originId);
  const idxB = line.stationOrder.indexOf(terminalId);
  const lo = Math.min(idxA, idxB);
  const hi = Math.max(idxA, idxB);

  const stationMap = new Map<string, StationConfig>(
    network.stations.map((s) => [s.stationId, s]),
  );

  let totalRunSec = 0;
  for (let i = lo; i < hi; i++) {
    const seg = getSegmentBetween(network, line.stationOrder[i], line.stationOrder[i + 1]);
    if (!seg) {
      throw new Error(
        `Missing track segment between ${line.stationOrder[i]} and ${line.stationOrder[i + 1]}.`,
      );
    }
    totalRunSec += seg.runTimeSec;
  }

  let intermediateDwellSec = 0;
  for (let i = lo + 1; i < hi; i++) {
    const st = stationMap.get(line.stationOrder[i]);
    if (st) {
      intermediateDwellSec += st.baseDwellSec;
    }
  }

  return totalRunSec + intermediateDwellSec;
}

/**
 * Computes complete round-trip cycle time (in seconds) between originId and terminalId:
 *   2 * (oneWayRunSec + intermediateBaseDwellSec) + originTurnbackSec + terminalTurnbackSec
 *
 * Phase 0 invariants:
 * - R10 <-> RK1 = 2 * 2,140 + 180 + 210 = 4,670s (77.833 min)
 * - R10 <-> R19 = 2 * 1,270 + 180 + 180 = 2,900s (48.333 min)
 */
export function calculateCycleTimeSec(
  network: NetworkDataset,
  originId: string,
  terminalId: string,
): number {
  if (originId === terminalId) {
    return 0;
  }

  const stationMap = new Map<string, StationConfig>(
    network.stations.map((s) => [s.stationId, s]),
  );
  const originSt = stationMap.get(originId);
  const terminalSt = stationMap.get(terminalId);
  if (!originSt || !terminalSt) {
    throw new Error(`Unknown station in cycle calculation: ${originId} <-> ${terminalId}`);
  }

  const oneWaySec = calculateOneWayTimeSec(network, originId, terminalId);
  return (
    2 * oneWaySec +
    originSt.turnback.turnbackTimeSec +
    terminalSt.turnback.turnbackTimeSec
  );
}

/**
 * Validates a LineSchedulePlan against fleet size, crossover/pocket-track topology,
 * staging capacity, R19 pocket-track staging vs short-turn occupancy, and 120s CBTC block headway.
 */
export function validateFleetPlan(
  network: NetworkDataset,
  plan: LineSchedulePlan,
  availableTrainsOverride?: number,
): FleetValidationResult {
  const availableTrains = availableTrainsOverride ?? network.fleet.availableTrains;
  const conflicts: FleetValidationConflict[] = [];

  const line =
    network.lines.find((l) => l.lineId === plan.lineId) ?? network.lines[0];
  const fullOriginId = line.stationOrder[0];
  const fullTerminalId = line.stationOrder[line.stationOrder.length - 1];

  const stationMap = new Map<string, StationConfig>(
    network.stations.map((s) => [s.stationId, s]),
  );

  const fullCycleSec = calculateCycleTimeSec(network, fullOriginId, fullTerminalId);

  // 1. Check NO_CROSSOVER on active short-turn terminals
  for (const rule of plan.shortTurnRules) {
    if (!rule.enabled || rule.activePeriods.length === 0) {
      continue;
    }
    for (const endpointId of [rule.originStationId, rule.turnbackStationId]) {
      const st = stationMap.get(endpointId);
      if (!st || !st.turnback.canTurnback) {
        conflicts.push({
          stationId: endpointId,
          reason: 'NO_CROSSOVER',
          message: `車站 ${st ? `${st.stationId} ${st.name}` : endpointId} 無折返袋型軌或橫渡線配線，無法作為區間車折返端點。`,
        });
      }
    }
  }

  // 2. Check STAGING_CAPACITY_EXCEEDED per storage location
  const stagedByLocation = new Map<string, number>();
  for (const dispatch of plan.stagedDispatches) {
    if (dispatch.stagedCount <= 0) continue;
    stagedByLocation.set(
      dispatch.storageLocationId,
      (stagedByLocation.get(dispatch.storageLocationId) ?? 0) + dispatch.stagedCount,
    );
  }

  for (const [locId, totalStaged] of stagedByLocation.entries()) {
    if (locId === 'R19_POCKET') {
      const cap = stationMap.get('R19')?.turnback.pocketTrackCapacity ?? 2;
      if (totalStaged > cap) {
        conflicts.push({
          stationId: 'R19',
          reason: 'STAGING_CAPACITY_EXCEEDED',
          message: `R19 楠梓科技園區袋型軌預藏 ${totalStaged} 列，超過儲車容量上限 ${cap} 列。`,
        });
      }
    } else if (locId === 'R10_POCKET') {
      const cap = stationMap.get('R10')?.turnback.pocketTrackCapacity ?? 2;
      if (totalStaged > cap) {
        conflicts.push({
          stationId: 'R10',
          reason: 'STAGING_CAPACITY_EXCEEDED',
          message: `R10 美麗島袋型軌預藏 ${totalStaged} 列，超過儲車容量上限 ${cap} 列。`,
        });
      }
    } else if (locId === 'NORTH_DEPOT_R24') {
      const depot = network.depots.find((d) => d.depotId === 'NORTH_DEPOT_R24');
      const cap = depot?.stagingCapacity ?? 3;
      if (totalStaged > cap) {
        conflicts.push({
          stationId: 'NORTH_DEPOT_R24',
          reason: 'STAGING_CAPACITY_EXCEEDED',
          message: `R24 北機廠轉換軌預藏 ${totalStaged} 列，超過儲車容量上限 ${cap} 列。`,
        });
      }
    }
  }

  // 3. Check POCKET_TRACK_OCCUPIED_BY_STAGING:
  // If R19_POCKET stages >= 2 trains (occupying all 2 pocket tracks), any active short-turn
  // turning back at R19 in a period overlapping [stagingWindowStartSec, releaseTimeSec] conflicts.
  // Staging 1 train in R19_POCKET leaves 1 pocket track free and is explicitly permitted.
  const r19PocketCap = stationMap.get('R19')?.turnback.pocketTrackCapacity ?? 2;
  const r19Dispatches = plan.stagedDispatches.filter(
    (d) => d.storageLocationId === 'R19_POCKET' && d.stagedCount > 0,
  );
  const r19TotalStaged = r19Dispatches.reduce((acc, d) => acc + d.stagedCount, 0);

  if (r19TotalStaged >= r19PocketCap && r19PocketCap > 0) {
    const minWindowStart = Math.min(...r19Dispatches.map((d) => d.stagingWindowStartSec));
    const maxWindowEnd = Math.max(...r19Dispatches.map((d) => d.releaseTimeSec));

    for (const rule of plan.shortTurnRules) {
      if (!rule.enabled || rule.activePeriods.length === 0) continue;
      const usesR19 =
        rule.originStationId === 'R19' || rule.turnbackStationId === 'R19';
      if (!usesR19) continue;

      for (const period of DAY_PERIODS) {
        if (!rule.activePeriods.includes(period.id)) continue;
        const overlaps =
          minWindowStart < period.endSec && maxWindowEnd > period.startSec;
        if (overlaps) {
          conflicts.push({
            stationId: 'R19',
            periodId: period.id,
            timeSec: minWindowStart,
            reason: 'POCKET_TRACK_OCCUPIED_BY_STAGING',
            message: `R19 楠梓科技園區袋型軌（容量 ${r19PocketCap} 股）預藏 ${r19TotalStaged} 列空車待命時，${period.label}無法同時供 R10↔R19 區間車折返（請停駛晚間區間車或改藏 1 列）。`,
          });
        }
      }
    }
  }

  // Also guard R10_POCKET if fully occupied by staging (>= 2 trains)
  const r10PocketCap = stationMap.get('R10')?.turnback.pocketTrackCapacity ?? 2;
  const r10Dispatches = plan.stagedDispatches.filter(
    (d) => d.storageLocationId === 'R10_POCKET' && d.stagedCount > 0,
  );
  const r10TotalStaged = r10Dispatches.reduce((acc, d) => acc + d.stagedCount, 0);
  if (r10TotalStaged >= r10PocketCap && r10PocketCap > 0) {
    const minWindowStart = Math.min(...r10Dispatches.map((d) => d.stagingWindowStartSec));
    const maxWindowEnd = Math.max(...r10Dispatches.map((d) => d.releaseTimeSec));
    for (const period of DAY_PERIODS) {
      if (minWindowStart < period.endSec && maxWindowEnd > period.startSec) {
        conflicts.push({
          stationId: 'R10',
          periodId: period.id,
          timeSec: minWindowStart,
          reason: 'POCKET_TRACK_OCCUPIED_BY_STAGING',
          message: `R10 美麗島袋型軌（容量 ${r10PocketCap} 股）滿額預藏 ${r10TotalStaged} 列空車，阻斷${period.label}正線列車折返。`,
        });
      }
    }
  }

  // 4. Per-period fleet requirement, HEADWAY_UNDER_120S, and FLEET_EXCEEDED
  const requiredByPeriod = {
    EARLY_MORNING: 0,
    AM_PEAK: 0,
    MIDDAY: 0,
    PM_PEAK: 0,
    EVENING: 0,
    LATE_NIGHT: 0,
  } satisfies Record<DayPeriodId, number>;

  let peakRequiredTrains = 0;

  for (const period of DAY_PERIODS) {
    const headwayMin = plan.periodHeadwayMin[period.id];
    const safeHeadwayMin = Math.max(0.5, headwayMin);
    const mainTrains = Math.ceil(fullCycleSec / 60 / safeHeadwayMin);

    let shortTurnTrains = 0;
    let combinedFreqPerSec = 1 / (safeHeadwayMin * 60);

    for (const rule of plan.shortTurnRules) {
      if (!rule.enabled || !rule.activePeriods.includes(period.id)) {
        continue;
      }
      const originSt = stationMap.get(rule.originStationId);
      const termSt = stationMap.get(rule.turnbackStationId);
      if (!originSt || !termSt || rule.originStationId === rule.turnbackStationId) {
        continue;
      }

      const oneWaySec = calculateOneWayTimeSec(
        network,
        rule.originStationId,
        rule.turnbackStationId,
      );
      const tbOrigin = originSt.turnback.turnbackTimeSec || 180;
      const tbTerm = termSt.turnback.turnbackTimeSec || 180;
      const shortCycleSec = 2 * oneWaySec + tbOrigin + tbTerm;

      const shortHeadwayMin = rule.ratio === '1:1' ? safeHeadwayMin : 2 * safeHeadwayMin;
      shortTurnTrains += Math.ceil(shortCycleSec / 60 / shortHeadwayMin);
      combinedFreqPerSec += 1 / (shortHeadwayMin * 60);
    }

    const combinedHeadwaySec = 1 / combinedFreqPerSec;
    if (combinedHeadwaySec < 120 - 1e-6) {
      conflicts.push({
        stationId: fullOriginId,
        periodId: period.id,
        reason: 'HEADWAY_UNDER_120S',
        message: `${period.label}（${period.timeRangeLabel}）重疊走廊平均班距僅 ${Math.round(
          combinedHeadwaySec,
        )} 秒，低於最小閉塞安全班距 120 秒。`,
      });
    }

    // Staged trains reserve fleet units across [stagingWindowStartSec, releaseTimeSec + 3600]
    let stagedTrainsInPeriod = 0;
    for (const dispatch of plan.stagedDispatches) {
      if (dispatch.stagedCount <= 0) continue;
      const activeStartSec = dispatch.stagingWindowStartSec;
      const activeEndSec = dispatch.releaseTimeSec + 3600;
      if (activeStartSec < period.endSec && activeEndSec > period.startSec) {
        stagedTrainsInPeriod += dispatch.stagedCount;
      }
    }

    const totalRequired = mainTrains + shortTurnTrains + stagedTrainsInPeriod;
    requiredByPeriod[period.id] = totalRequired;
    if (totalRequired > peakRequiredTrains) {
      peakRequiredTrains = totalRequired;
    }

    if (totalRequired > availableTrains) {
      conflicts.push({
        stationId: fullOriginId,
        periodId: period.id,
        reason: 'FLEET_EXCEEDED',
        message: `${period.label}（${period.timeRangeLabel}）需投入 ${totalRequired} 列車，超過可用車隊上限 ${availableTrains} 列。`,
      });
    }
  }

  return {
    isValid: conflicts.length === 0,
    peakRequiredTrains,
    availableTrains,
    requiredByPeriod,
    conflicts,
  };
}
