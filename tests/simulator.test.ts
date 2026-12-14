import { describe, expect, it } from 'vitest';
import { KMRT_NORTH_6_NETWORK } from '../src/data/network';
import { DEFAULT_SCHEDULE_PLANS, SCENARIOS } from '../src/data/scenarios';
import {
  TICK_SEC,
  calculateCycleTimeSec,
  calculateOneWayTimeSec,
  computeNextDayMultiplier,
  computeWeightedPsi,
  gradeEventDispersal,
  simulateDay,
  validateFleetPlan,
  type LineSchedulePlan,
} from '../src/engine';
import { buildPresetPlan } from '../src/store/useGameStore';

interface GridEvaluation {
  archetype: 'UNIFORM_FULL' | 'SHORT_TURN_MIX';
  label: string;
  netIncomeNtd: number;
  psiScore: number;
  peakTrains: number;
}

function makeFullLinePlan(peakH: number, offH: number): LineSchedulePlan {
  return {
    lineId: 'R',
    periodHeadwayMin: {
      EARLY_MORNING: 10,
      AM_PEAK: peakH,
      MIDDAY: offH,
      PM_PEAK: peakH,
      EVENING: offH,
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

function makeShortTurnPlan(
  peakH: number,
  offH: number,
  ratio: '1:1' | '2:1',
): LineSchedulePlan {
  return {
    lineId: 'R',
    periodHeadwayMin: {
      EARLY_MORNING: 10,
      AM_PEAK: peakH,
      MIDDAY: offH,
      PM_PEAK: peakH,
      EVENING: offH,
      LATE_NIGHT: 12,
    },
    shortTurnRules: [
      {
        id: 'st-r10-r19',
        enabled: true,
        originStationId: 'R10',
        turnbackStationId: 'R19',
        activePeriods: ['AM_PEAK', 'PM_PEAK', 'EVENING'],
        ratio,
      },
    ],
    stagedDispatches: [],
  };
}

function computeParetoFrontier(points: GridEvaluation[]): GridEvaluation[] {
  return points.filter(
    (candidate) =>
      !points.some(
        (other) =>
          other !== candidate &&
          other.netIncomeNtd >= candidate.netIncomeNtd &&
          other.psiScore >= candidate.psiScore &&
          (other.netIncomeNtd > candidate.netIncomeNtd || other.psiScore > candidate.psiScore),
      ),
  );
}

describe('Phase 0 KMRT North 6-Station Dispatch Verification', () => {
  it('(a) enforces fleet capacity, authentic track topology, 10s quantization, zero intra-node trips, and accurate expected-wait balking', () => {
    // 1. Cycle time invariants & 10s quantization across stations, segments, and depots
    expect(calculateOneWayTimeSec(KMRT_NORTH_6_NETWORK, 'R10', 'RK1')).toBe(2140);
    expect(calculateCycleTimeSec(KMRT_NORTH_6_NETWORK, 'R10', 'RK1')).toBe(4670);
    expect(calculateOneWayTimeSec(KMRT_NORTH_6_NETWORK, 'R10', 'R19')).toBe(1270);
    expect(calculateCycleTimeSec(KMRT_NORTH_6_NETWORK, 'R10', 'R19')).toBe(2900);

    for (const st of KMRT_NORTH_6_NETWORK.stations) {
      expect(st.baseDwellSec % TICK_SEC).toBe(0);
      expect(st.turnback.turnbackTimeSec % TICK_SEC).toBe(0);
    }
    for (const seg of KMRT_NORTH_6_NETWORK.segments) {
      expect(seg.runTimeSec % TICK_SEC).toBe(0);
    }
    for (const depot of KMRT_NORTH_6_NETWORK.depots) {
      expect(depot.deadheadTimeToEntrySec % TICK_SEC).toBe(0);
    }

    // 2. Full-line 4m (20 trains) and 5m (16 trains) exceed 15 available trains
    const full4mValidation = validateFleetPlan(KMRT_NORTH_6_NETWORK, makeFullLinePlan(4, 10));
    expect(full4mValidation.isValid).toBe(false);
    expect(full4mValidation.peakRequiredTrains).toBe(20);
    expect(full4mValidation.conflicts.some((c) => c.reason === 'FLEET_EXCEEDED')).toBe(true);

    const full5mValidation = validateFleetPlan(KMRT_NORTH_6_NETWORK, makeFullLinePlan(5, 10));
    expect(full5mValidation.isValid).toBe(false);
    expect(full5mValidation.peakRequiredTrains).toBe(16);
    expect(full5mValidation.conflicts.some((c) => c.reason === 'FLEET_EXCEEDED')).toBe(true);

    // 3. Strategies A (13), B (15), and C (13) are fleet-feasible
    const stratA = buildPresetPlan('EXAM_1_AM_PEAK', 'STRATEGY_A_UNIFORM');
    const stratB = buildPresetPlan('EXAM_1_AM_PEAK', 'STRATEGY_B_SHORT_TURN');
    const stratC = buildPresetPlan('EXAM_1_AM_PEAK', 'STRATEGY_C_ECO');

    const valA = validateFleetPlan(KMRT_NORTH_6_NETWORK, stratA);
    const valB = validateFleetPlan(KMRT_NORTH_6_NETWORK, stratB);
    const valC = validateFleetPlan(KMRT_NORTH_6_NETWORK, stratC);

    expect(valA.isValid).toBe(true);
    expect(valA.peakRequiredTrains).toBe(13);

    expect(valB.isValid).toBe(true);
    expect(valB.peakRequiredTrains).toBe(15);

    expect(valC.isValid).toBe(true);
    expect(valC.peakRequiredTrains).toBe(13);

    // 4. Authentic track topology: R17 has no pocket/crossover & Mirror Media citation exists
    const r17 = KMRT_NORTH_6_NETWORK.stations.find((s) => s.stationId === 'R17');
    expect(r17?.turnback.canTurnback).toBe(false);
    expect(r17?.turnback.pocketTrackCapacity).toBe(0);
    expect(KMRT_NORTH_6_NETWORK.topologyNote).toContain('據鏡週刊報導');
    expect(KMRT_NORTH_6_NETWORK.topologyNote).toContain('mirrormedia.mg/story/20261119');

    const r17ShortTurnInvalid: LineSchedulePlan = {
      ...makeFullLinePlan(8, 10),
      shortTurnRules: [
        {
          id: 'invalid-r17',
          enabled: true,
          originStationId: 'R10',
          turnbackStationId: 'R17',
          activePeriods: ['AM_PEAK', 'PM_PEAK'],
          ratio: '1:1',
        },
      ],
    };
    const valR17 = validateFleetPlan(KMRT_NORTH_6_NETWORK, r17ShortTurnInvalid);
    expect(valR17.isValid).toBe(false);
    expect(valR17.conflicts.some((c) => c.reason === 'NO_CROSSOVER')).toBe(true);

    // 5. R19 pocket-track occupancy conflict (2 staged trains block EVENING short-turn; 1 staged leaves 1 slot free)
    const r19ConflictPlan: LineSchedulePlan = {
      ...makeShortTurnPlan(9, 10, '1:1'),
      stagedDispatches: [
        {
          id: 'stage-r19-2',
          storageLocationId: 'R19_POCKET',
          stagedCount: 2,
          stagingWindowStartSec: 20 * 3600 + 45 * 60,
          releaseTimeSec: 21 * 3600 + 26 * 60,
          headwayBetweenReleasesSec: 150,
          loopSouthTerminalId: 'R10',
          loopNorthTurnbackId: 'R19',
        },
      ],
    };
    const valR19Conflict = validateFleetPlan(KMRT_NORTH_6_NETWORK, r19ConflictPlan);
    expect(valR19Conflict.isValid).toBe(false);
    expect(
      valR19Conflict.conflicts.some((c) => c.reason === 'POCKET_TRACK_OCCUPIED_BY_STAGING'),
    ).toBe(true);

    const r19OneStagedPlan: LineSchedulePlan = {
      ...makeShortTurnPlan(9, 10, '2:1'),
      stagedDispatches: [
        {
          id: 'stage-r19-1',
          storageLocationId: 'R19_POCKET',
          stagedCount: 1,
          stagingWindowStartSec: 20 * 3600 + 45 * 60,
          releaseTimeSec: 21 * 3600 + 26 * 60,
          headwayBetweenReleasesSec: 150,
          loopSouthTerminalId: 'R10',
          loopNorthTurnbackId: 'R19',
        },
      ],
    };
    const valR19OneStaged = validateFleetPlan(KMRT_NORTH_6_NETWORK, r19OneStagedPlan);
    expect(valR19OneStaged.isValid).toBe(true);

    // 6. Zero intra-node trips (originIdx !== destIdx) after omitted-station aggregation
    for (const scenario of Object.values(SCENARIOS)) {
      expect(scenario.demandRows.length).toBeGreaterThan(0);
      for (const row of scenario.demandRows) {
        expect(row[1]).not.toBe(row[2]);
      }
    }

    // 7. Expected-wait accuracy vs crush-load platform balking
    const exam1 = SCENARIOS.EXAM_1_AM_PEAK;
    const repA = simulateDay(KMRT_NORTH_6_NETWORK, exam1, stratA);
    const repC = simulateDay(KMRT_NORTH_6_NETWORK, exam1, stratC);
    expect(repA.balking.platformBalkedRevenueNtd).toBe(0);
    expect(repC.balking.platformBalkedRevenueNtd).toBe(0);
    expect(repA.passedObjectives).toBe(true);

    const sparsePlan = makeFullLinePlan(12, 15);
    expect(validateFleetPlan(KMRT_NORTH_6_NETWORK, sparsePlan).isValid).toBe(true);
    const repSparse = simulateDay(KMRT_NORTH_6_NETWORK, exam1, sparsePlan);
    expect(repSparse.ridership.leftBehindCount).toBeGreaterThan(0);
    expect(repSparse.balking.platformBalkedByClass.TPASS).toBeGreaterThan(0);
    expect(repSparse.balking.preTripLostTrips).toBeGreaterThan(0);
    expect(repSparse.balking.preTripLostRevenueNtd).toBeGreaterThan(0);
  });

  it('(b) grades concert dispersal FAIL / PASS / GOLD and verifies 3-scheme mutual non-domination', () => {
    const exam3 = SCENARIOS.EXAM_3_CONCERT_DISPERSAL;

    const defaultPlan = DEFAULT_SCHEDULE_PLANS.EXAM_3_CONCERT_DISPERSAL;
    const brutePlan = buildPresetPlan('EXAM_3_CONCERT_DISPERSAL', 'CONCERT_BRUTE_FORCE');
    const halfPlan = buildPresetPlan('EXAM_3_CONCERT_DISPERSAL', 'CONCERT_HALF_STAGING');
    const fullPlan = buildPresetPlan('EXAM_3_CONCERT_DISPERSAL', 'CONCERT_FULL_STAGING');

    expect(validateFleetPlan(KMRT_NORTH_6_NETWORK, defaultPlan).isValid).toBe(true);
    expect(validateFleetPlan(KMRT_NORTH_6_NETWORK, brutePlan).isValid).toBe(true);
    expect(validateFleetPlan(KMRT_NORTH_6_NETWORK, halfPlan).isValid).toBe(true);
    expect(validateFleetPlan(KMRT_NORTH_6_NETWORK, fullPlan).isValid).toBe(true);

    const repDefault = simulateDay(KMRT_NORTH_6_NETWORK, exam3, defaultPlan);
    const repBrute = simulateDay(KMRT_NORTH_6_NETWORK, exam3, brutePlan);
    const repHalf = simulateDay(KMRT_NORTH_6_NETWORK, exam3, halfPlan);
    const repFull = simulateDay(KMRT_NORTH_6_NETWORK, exam3, fullPlan);

    const slaDefault = repDefault.eventSlaResults[0];
    const slaBrute = repBrute.eventSlaResults[0];
    const slaHalf = repHalf.eventSlaResults[0];
    const slaFull = repFull.eventSlaResults[0];

    expect(slaDefault.grade).toBe('FAIL');
    expect(slaDefault.clearDurationMin).toBeGreaterThan(105);

    expect(slaBrute.grade).toBe('PASS');
    expect(slaBrute.clearDurationMin).toBeGreaterThan(70);
    expect(slaBrute.clearDurationMin).toBeLessThanOrEqual(105);

    expect(slaHalf.grade).toBe('GOLD');
    expect(slaHalf.clearDurationMin).toBeLessThanOrEqual(70);
    expect(repHalf.passedObjectives).toBe(true);

    expect(slaFull.grade).toBe('GOLD');
    expect(slaFull.clearDurationMin).toBeLessThanOrEqual(70);
    expect(repFull.passedObjectives).toBe(true);

    // Verify mutual non-domination across (netIncomeNtd ↑, eveningPsiScore ↑, -clearDurationMin ↑)
    const schemes = [
      {
        name: 'CONCERT_BRUTE_FORCE',
        net: repBrute.pnl.netIncomeNtd,
        evePsi: repBrute.eveningPsiScore,
        negClear: -slaBrute.clearDurationMin,
      },
      {
        name: 'CONCERT_HALF_STAGING',
        net: repHalf.pnl.netIncomeNtd,
        evePsi: repHalf.eveningPsiScore,
        negClear: -slaHalf.clearDurationMin,
      },
      {
        name: 'CONCERT_FULL_STAGING',
        net: repFull.pnl.netIncomeNtd,
        evePsi: repFull.eveningPsiScore,
        negClear: -slaFull.clearDurationMin,
      },
    ];

    for (let i = 0; i < schemes.length; i++) {
      for (let j = 0; j < schemes.length; j++) {
        if (i === j) continue;
        const a = schemes[i];
        const b = schemes[j];
        const aDominatesB =
          a.net >= b.net &&
          a.evePsi >= b.evePsi &&
          a.negClear >= b.negClear &&
          (a.net > b.net || a.evePsi > b.evePsi || a.negClear > b.negClear);
        expect(aDominatesB, `${a.name} should not dominate ${b.name}`).toBe(false);
      }
    }
  });

  it('(c) confirms Pareto frontier includes both UNIFORM_FULL and SHORT_TURN_MIX within <= 15% best net income gap', () => {
    for (const scenarioId of ['EXAM_1_AM_PEAK', 'EXAM_2_CORRIDOR_SHORT_TURN'] as const) {
      const scenario = SCENARIOS[scenarioId];
      const evaluations: GridEvaluation[] = [];

      // Sweep UNIFORM_FULL headways
      for (const peakH of [6, 7, 8, 9, 10, 12]) {
        for (const offH of [8, 9, 10, 12, 14]) {
          const plan = makeFullLinePlan(peakH, offH);
          const val = validateFleetPlan(KMRT_NORTH_6_NETWORK, plan);
          if (!val.isValid) continue;
          const rep = simulateDay(KMRT_NORTH_6_NETWORK, scenario, plan);
          evaluations.push({
            archetype: 'UNIFORM_FULL',
            label: `FULL-${peakH}/${offH}`,
            netIncomeNtd: rep.pnl.netIncomeNtd,
            psiScore: rep.psiScore,
            peakTrains: val.peakRequiredTrains,
          });
        }
      }

      // Sweep SHORT_TURN_MIX headways & ratios
      for (const ratio of ['1:1', '2:1'] as const) {
        for (const peakH of [8, 9, 10, 11, 12]) {
          for (const offH of [8, 9, 10, 12, 14]) {
            const plan = makeShortTurnPlan(peakH, offH, ratio);
            const val = validateFleetPlan(KMRT_NORTH_6_NETWORK, plan);
            if (!val.isValid) continue;
            const rep = simulateDay(KMRT_NORTH_6_NETWORK, scenario, plan);
            evaluations.push({
              archetype: 'SHORT_TURN_MIX',
              label: `MIX(${ratio})-${peakH}/${offH}`,
              netIncomeNtd: rep.pnl.netIncomeNtd,
              psiScore: rep.psiScore,
              peakTrains: val.peakRequiredTrains,
            });
          }
        }
      }

      const frontier = computeParetoFrontier(evaluations);
      const frontierArchetypes = new Set(frontier.map((p) => p.archetype));

      expect(frontierArchetypes.has('UNIFORM_FULL')).toBe(true);
      expect(frontierArchetypes.has('SHORT_TURN_MIX')).toBe(true);

      const bestFullNet = Math.max(
        ...evaluations
          .filter((e) => e.archetype === 'UNIFORM_FULL')
          .map((e) => e.netIncomeNtd),
      );
      const bestMixNet = Math.max(
        ...evaluations
          .filter((e) => e.archetype === 'SHORT_TURN_MIX')
          .map((e) => e.netIncomeNtd),
      );
      const relativeGap =
        Math.abs(bestFullNet - bestMixNet) / Math.max(Math.abs(bestFullNet), Math.abs(bestMixNet));
      expect(relativeGap).toBeLessThanOrEqual(0.15);
    }
  }, 60_000);

  it('validates v2.2 formula invariants (seamless SLA 70<T<=105, S_punctuality cap, and asymmetric M recovery)', () => {
    const spec = SCENARIOS.EXAM_3_CONCERT_DISPERSAL.events[0];

    expect(gradeEventDispersal(spec, 18500, 70, 50, 0).grade).toBe('GOLD');
    expect(gradeEventDispersal(spec, 18500, 70 + 10 / 60, 50, 0).grade).toBe('PASS');
    expect(gradeEventDispersal(spec, 18500, 105, 50, 0).grade).toBe('PASS');
    expect(gradeEventDispersal(spec, 18500, 105 + 10 / 60, 50, 0).grade).toBe('FAIL');

    // S_punctuality caps at 100 once weighted delayed trip ratio > 40%
    const psiAt65PctDelay = computeWeightedPsi({
      weightedDemandTotal: 10000,
      weightedPerceivedWaitSecSum: 150 * 10000,
      weightedWaitSampleWeight: 10000,
      weightedPlatformBalked: 0,
      weightedLeftBehind: 0,
      weightedPreTripLost: 0,
      weightedCrowdPenaltySum: 0,
      weightedCrowdSampleWeight: 10000,
      weightedDelayedTrips: 65,
      weightedTotalTrips: 100,
    });
    expect(psiAt65PctDelay.delayedTripRatio).toBe(0.65);
    expect(psiAt65PctDelay.punctualityPenalty).toBe(100);

    // Asymmetric M_{d+1} recovery checks:
    // 1) From M = 0.75 at PSI = 85 -> crosses >= 1.0 on day 25
    let mLow = 0.75;
    for (let day = 1; day <= 24; day++) {
      mLow = computeNextDayMultiplier(mLow, 85);
    }
    expect(mLow).toBeLessThan(1.0);
    mLow = computeNextDayMultiplier(mLow, 85);
    expect(mLow).toBeGreaterThanOrEqual(1.0);

    // 2) From M = 1.00 at PSI = 90 for 30 days -> ~1.19
    let mHigh = 1.0;
    for (let day = 1; day <= 30; day++) {
      mHigh = computeNextDayMultiplier(mHigh, 90);
    }
    expect(mHigh).toBeGreaterThanOrEqual(1.18);
    expect(mHigh).toBeLessThanOrEqual(1.2);
  });
});
