import type {
  CompactDemandRow,
  LineSchedulePlan,
  ScenarioConfig,
} from '../engine/types';

/**
 * Phase 0 Corridor Sub-Zone Aggregation Model (DESIGN_PLAN.md Section 2)
 *
 * Node indices in KMRT_NORTH_6_NETWORK.stations:
 *   0: R10 美麗島 (aggregates southern downtown R3-R9 & Orange Line O1-O14 transfer flow)
 *   1: R14 巨蛋   (aggregates R11-R13 65% + R14 + R15 55%)
 *   2: R16 左營   (aggregates R15 45% + R16 Tri-Rail HSR/TRA hub)
 *   3: R17 世運   (aggregates R17 + R18 35%)
 *   4: R19 楠梓科技園區 (aggregates R18 65% + R19 + R20-R24 55%)
 *   5: RK1 岡山車站     (aggregates R20-R24 45% + RK1)
 *
 * Conservation & Intra-Node Filtering Rule:
 *   All omitted intermediate stations (R11-R13, R15, R18, R20-R24) are split by geographic
 *   distance proportion into adjacent Phase 0 nodes (notably R20-R24 split 55% / 45% into
 *   R19 and RK1). Any aggregated sub-flow where originIdx === destIdx is strictly excluded.
 */

type ZoneId =
  | 'Z_R10_CORE'
  | 'Z_R11_R13'
  | 'Z_R14_ARENA'
  | 'Z_R15_ECO'
  | 'Z_R16_HSR'
  | 'Z_R17_STADIUM'
  | 'Z_R18_OIL'
  | 'Z_R19_TECH'
  | 'Z_R20_R24_NORTH'
  | 'Z_RK1_GANGSHAN';

interface NodeSplit {
  nodeIdx: number;
  share: number;
}

const ZONE_TO_NODE_SPLITS: Record<ZoneId, ReadonlyArray<NodeSplit>> = {
  Z_R10_CORE: [{ nodeIdx: 0, share: 1.0 }],
  Z_R11_R13: [
    { nodeIdx: 0, share: 0.35 },
    { nodeIdx: 1, share: 0.65 },
  ],
  Z_R14_ARENA: [{ nodeIdx: 1, share: 1.0 }],
  Z_R15_ECO: [
    { nodeIdx: 1, share: 0.55 },
    { nodeIdx: 2, share: 0.45 },
  ],
  Z_R16_HSR: [{ nodeIdx: 2, share: 1.0 }],
  Z_R17_STADIUM: [{ nodeIdx: 3, share: 1.0 }],
  Z_R18_OIL: [
    { nodeIdx: 3, share: 0.35 },
    { nodeIdx: 4, share: 0.65 },
  ],
  Z_R19_TECH: [{ nodeIdx: 4, share: 1.0 }],
  // DESIGN_PLAN.md Section 2 explicit conservation split: R20-R24 -> 55% R19, 45% RK1
  Z_R20_R24_NORTH: [
    { nodeIdx: 4, share: 0.55 },
    { nodeIdx: 5, share: 0.45 },
  ],
  Z_RK1_GANGSHAN: [{ nodeIdx: 5, share: 1.0 }],
};

const ALL_ZONES: ReadonlyArray<ZoneId> = [
  'Z_R10_CORE',
  'Z_R11_R13',
  'Z_R14_ARENA',
  'Z_R15_ECO',
  'Z_R16_HSR',
  'Z_R17_STADIUM',
  'Z_R18_OIL',
  'Z_R19_TECH',
  'Z_R20_R24_NORTH',
  'Z_RK1_GANGSHAN',
];

interface ZoneProfile {
  residentialWeight: number;
  employmentWeight: number;
  commercialWeight: number;
  hsrHubWeight: number;
}

const ZONE_PROFILES: Record<ZoneId, ZoneProfile> = {
  Z_R10_CORE: { residentialWeight: 1.35, employmentWeight: 2.65, commercialWeight: 2.5, hsrHubWeight: 0.25 },
  Z_R11_R13: { residentialWeight: 1.25, employmentWeight: 1.55, commercialWeight: 1.3, hsrHubWeight: 0.2 },
  Z_R14_ARENA: { residentialWeight: 1.3, employmentWeight: 1.85, commercialWeight: 2.45, hsrHubWeight: 0.15 },
  Z_R15_ECO: { residentialWeight: 0.85, employmentWeight: 0.75, commercialWeight: 0.65, hsrHubWeight: 0.1 },
  Z_R16_HSR: { residentialWeight: 0.9, employmentWeight: 1.15, commercialWeight: 1.35, hsrHubWeight: 2.6 },
  Z_R17_STADIUM: { residentialWeight: 0.55, employmentWeight: 0.45, commercialWeight: 0.35, hsrHubWeight: 0.05 },
  Z_R18_OIL: { residentialWeight: 0.7, employmentWeight: 0.5, commercialWeight: 0.3, hsrHubWeight: 0.05 },
  Z_R19_TECH: { residentialWeight: 0.75, employmentWeight: 1.95, commercialWeight: 0.55, hsrHubWeight: 0.1 },
  Z_R20_R24_NORTH: { residentialWeight: 1.95, employmentWeight: 0.95, commercialWeight: 0.75, hsrHubWeight: 0.1 },
  Z_RK1_GANGSHAN: { residentialWeight: 1.45, employmentWeight: 0.85, commercialWeight: 0.8, hsrHubWeight: 0.15 },
};

function gaussianPulse(bucketIdx: number, centerBucket: number, widthBuckets: number): number {
  const z = (bucketIdx - centerBucket) / widthBuckets;
  return Math.exp(-0.5 * z * z);
}

interface ClassMix {
  tpass: number;
  single: number;
  tourist: number;
}

function getPassengerClassMix(
  originIdx: number,
  destIdx: number,
  dayType: 'weekday' | 'weekend',
  isEveningOrMidday: boolean,
): ClassMix {
  const involvesHsr = originIdx === 2 || destIdx === 2;
  const involvesCommercialCore =
    (originIdx === 0 && destIdx === 1) || (originIdx === 1 && destIdx === 0);
  const involvesTechOrNorth =
    originIdx === 4 || destIdx === 4 || originIdx === 5 || destIdx === 5;

  if (dayType === 'weekend') {
    if (involvesHsr) {
      return { tpass: 0.16, single: 0.42, tourist: 0.42 };
    }
    if (involvesCommercialCore) {
      return { tpass: 0.26, single: 0.52, tourist: 0.22 };
    }
    return { tpass: 0.34, single: 0.48, tourist: 0.18 };
  }

  // Weekday mix
  if (involvesHsr) {
    return isEveningOrMidday
      ? { tpass: 0.22, single: 0.43, tourist: 0.35 }
      : { tpass: 0.34, single: 0.42, tourist: 0.24 };
  }
  if (involvesTechOrNorth && !isEveningOrMidday) {
    return { tpass: 0.62, single: 0.32, tourist: 0.06 };
  }
  if (involvesCommercialCore && isEveningOrMidday) {
    return { tpass: 0.36, single: 0.49, tourist: 0.15 };
  }
  return { tpass: 0.52, single: 0.38, tourist: 0.10 };
}

interface DemandBuildOptions {
  dayType: 'weekday' | 'weekend';
  overallScale: number;
  coreCorridorBoost: number; // extra weight on R10..R19 core pairs
  northTailScale: number;    // calibration on RK1<->core pairs
  concertOverlay?: boolean;  // EXAM_3 pre-concert ingress & strong 19:30-21:15 core evening demand
  finalVolumeScale?: number;
  rushHourSpikeMultiplier?: number;
}

function buildScenarioDemandRows(opts: DemandBuildOptions): CompactDemandRow[] {
  const rows: CompactDemandRow[] = [];

  // 74 buckets of 15 min (900s) covering 06:00 (21,600s) to 24:30 (88,200s)
  for (let b = 0; b < 74; b++) {
    // Accumulate floating-point trips on the 6x6 aggregated node matrix
    const nodeMatrix: number[][] = Array.from({ length: 6 }, () => [0, 0, 0, 0, 0, 0]);

    const isMiddayOrEvening = (b >= 12 && b < 42) || (b >= 54 && b < 68);

    // Temporal wave envelopes across 06:00..24:30 (b = 0..73)
    let amCommute = 0;
    let pmReturn = 0;
    let commercialBase = 0;
    let hsrWave = 0;

    if (opts.dayType === 'weekday') {
      // AM Peak centered at 07:45-08:15 (buckets 7..8)
      amCommute = 25.5 * gaussianPulse(b, 7.4, 2.25) + 4.0 * gaussianPulse(b, 4.0, 2.2);
      // PM Peak centered at 17:45-18:15 (buckets 47..48)
      pmReturn = 21.5 * gaussianPulse(b, 47.2, 3.1) + 4.5 * gaussianPulse(b, 53.5, 2.8);
      // Daytime + evening commercial & inter-district baseline
      if (b < 4) {
        commercialBase = 2.4 + 0.6 * b;
      } else if (b < 42) {
        commercialBase = 6.2 + 1.8 * gaussianPulse(b, 26, 9.0);
      } else if (b < 61) {
        commercialBase = 7.2 + 3.4 * gaussianPulse(b, 55, 4.2);
      } else if (b < 68) {
        commercialBase = 4.2 - 0.35 * (b - 61);
      } else {
        commercialBase = Math.max(1.1, 2.2 - 0.22 * (b - 68));
      }
      hsrWave =
        2.6 +
        3.8 * gaussianPulse(b, 11, 4.5) +
        3.2 * gaussianPulse(b, 28, 8.0) +
        4.4 * gaussianPulse(b, 50, 5.5);
    } else {
      // Weekend profile: mild morning, rich midday/afternoon/evening commercial & HSR travel
      amCommute = 5.2 * gaussianPulse(b, 10.5, 3.8);
      pmReturn = 7.5 * gaussianPulse(b, 47.0, 5.0);
      if (b < 5) {
        commercialBase = 2.0 + 0.55 * b;
      } else if (b < 54) {
        commercialBase = 8.4 + 4.6 * gaussianPulse(b, 32, 11.5);
      } else if (b < 62) {
        commercialBase = 9.2 + 4.0 * gaussianPulse(b, 57.5, 3.2);
      } else if (b < 68) {
        commercialBase = 3.8 - 0.32 * (b - 62);
      } else {
        commercialBase = Math.max(1.0, 1.9 - 0.18 * (b - 68));
      }
      hsrWave =
        3.0 +
        5.2 * gaussianPulse(b, 18, 6.5) +
        5.8 * gaussianPulse(b, 44, 7.0) +
        4.5 * gaussianPulse(b, 57, 4.0);
    }

    // Generate raw zone-to-zone trips, then project onto the 6 Phase 0 nodes
    for (let oi = 0; oi < ALL_ZONES.length; oi++) {
      const oz = ALL_ZONES[oi];
      const op = ZONE_PROFILES[oz];
      for (let di = 0; di < ALL_ZONES.length; di++) {
        if (oi === di) continue;
        const dz = ALL_ZONES[di];
        const dp = ZONE_PROFILES[dz];

        // Distance decay across zone indices so adjacent/regional corridors dominate realistically
        const zoneGap = Math.abs(di - oi);
        const distDecay = 1 / (1 + 0.14 * Math.pow(zoneGap, 1.15));

        const rawZoneFlow =
          distDecay *
          (amCommute * op.residentialWeight * dp.employmentWeight * 0.42 +
            pmReturn * op.employmentWeight * dp.residentialWeight * 0.42 +
            commercialBase *
              (0.45 * op.residentialWeight * dp.commercialWeight +
                0.45 * op.commercialWeight * dp.residentialWeight +
                0.22 * op.commercialWeight * dp.commercialWeight) *
              0.24 +
            hsrWave *
              (op.hsrHubWeight * (dp.commercialWeight + dp.residentialWeight) +
                dp.hsrHubWeight * (op.commercialWeight + op.residentialWeight)) *
              0.22);

        if (rawZoneFlow <= 0) continue;

        const oSplits = ZONE_TO_NODE_SPLITS[oz];
        const dSplits = ZONE_TO_NODE_SPLITS[dz];
        for (const os of oSplits) {
          for (const ds of dSplits) {
            // STRICT RULE: Exclude all intra-node trips after station aggregation
            if (os.nodeIdx === ds.nodeIdx) continue;
            nodeMatrix[os.nodeIdx][ds.nodeIdx] += rawZoneFlow * os.share * ds.share;
          }
        }
      }
    }

    // Apply corridor & northern tail calibration multipliers
    for (let o = 0; o < 6; o++) {
      for (let d = 0; d < 6; d++) {
        if (o === d) continue;
        let val = nodeMatrix[o][d] * opts.overallScale;
        const isCorePair = o <= 4 && d <= 4;
        if (isCorePair) {
          val *= opts.coreCorridorBoost;
        } else {
          val *= opts.northTailScale;
        }
        nodeMatrix[o][d] = val;
      }
    }

    // EXAM_3 Concert Day overlays:
    // 1) 16:00-18:30 (buckets 40..49) pre-concert fan ingress to R17 (node 3)
    // 2) 19:30-21:15 (buckets 54..60) strong weekend evening shopping/HSR core demand on R10-R14-R16-R19
    //    so shutting down EVENING R10<->R19 short-turns to stage 2 trains in R19_POCKET visibly hurts eveningPsi!
    // 3) 21:30-23:15 (buckets 62..68) controlled regular Southbound RK1/R19 -> south through-flow so R17
    //    concert dispersal capacity matches realistic 6m PASS (~93m) vs staged GOLD (<=65m) physics.
    if (opts.concertOverlay) {
      if (b >= 40 && b <= 49) {
        const ingressPulse = gaussianPulse(b, 45.0, 2.6);
        nodeMatrix[0][3] += 420 * ingressPulse; // R10 -> R17
        nodeMatrix[1][3] += 290 * ingressPulse; // R14 -> R17
        nodeMatrix[2][3] += 360 * ingressPulse; // R16 (HSR fans) -> R17
        nodeMatrix[4][3] += 150 * ingressPulse; // R19 -> R17
        nodeMatrix[5][3] += 120 * ingressPulse; // RK1 -> R17
      }

      if (b >= 54 && b <= 60) {
        // 19:30 - 21:15 Arena / HSR / Nanzih evening surge on core R10..R19
        const eveCorePulse = gaussianPulse(b, 58.0, 2.2);
        nodeMatrix[1][0] += 620 * eveCorePulse; // R14 Arena -> R10
        nodeMatrix[2][0] += 360 * eveCorePulse; // R16 HSR -> R10
        nodeMatrix[2][1] += 240 * eveCorePulse; // R16 HSR -> R14
        nodeMatrix[4][0] += 210 * eveCorePulse; // R19 -> R10
        nodeMatrix[4][1] += 190 * eveCorePulse; // R19 -> R14
        nodeMatrix[0][1] += 480 * eveCorePulse; // R10 -> R14
        nodeMatrix[0][2] += 290 * eveCorePulse; // R10 -> R16
        nodeMatrix[1][4] += 210 * eveCorePulse; // R14 -> R19
        // Authentic northern RK1 evening return flow (rewards 6m full-line on RK1 wait PSI)
        nodeMatrix[0][5] += 135 * eveCorePulse;
        nodeMatrix[1][5] += 125 * eveCorePulse;
        nodeMatrix[2][5] += 85 * eveCorePulse;
      }

      if (b >= 62 && b <= 71) {
        // Post-21:30 late evening: taper regular Southbound RK1/R19 through R17 to ~175 pax/15m
        // while keeping Northbound R10/R14/R16 -> RK1 active for evening PSI differentiation.
        for (const northOrigin of [4, 5]) {
          for (const southDest of [0, 1, 2, 3]) {
            if (northOrigin !== southDest) {
              nodeMatrix[northOrigin][southDest] *= 0.48;
            }
          }
        }
        if (b <= 67) {
          nodeMatrix[0][5] += 85;
          nodeMatrix[1][5] += 75;
        }
      }
    }

    // Emit integer CompactDemandRow entries with strict originIdx !== destIdx enforcement
    const isRushSpikeBucket =
      opts.dayType === 'weekday' && ((b >= 6 && b <= 9) || (b >= 45 && b <= 49));
    const bucketPostMultiplier =
      (opts.finalVolumeScale ?? 1.0) *
      (isRushSpikeBucket ? (opts.rushHourSpikeMultiplier ?? 1.0) : 1.0);

    for (let o = 0; o < 6; o++) {
      for (let d = 0; d < 6; d++) {
        if (o === d) continue;
        const total = Math.round(nodeMatrix[o][d] * bucketPostMultiplier);
        if (total <= 0) continue;

        const isConcertIngress = Boolean(opts.concertOverlay && d === 3 && b >= 40 && b <= 49);
        const mix: ClassMix = isConcertIngress
          ? { tpass: 0.18, single: 0.47, tourist: 0.35 }
          : getPassengerClassMix(o, d, opts.dayType, isMiddayOrEvening);

        const tpass = Math.round(total * mix.tpass);
        const tourist = Math.round(total * mix.tourist);
        const single = Math.max(0, total - tpass - tourist);

        if (tpass + single + tourist <= 0) continue;
        rows.push([b, o, d, tpass, single, tourist]);
      }
    }
  }

  return rows;
}

const EXAM_1_DEMAND_ROWS = buildScenarioDemandRows({
  dayType: 'weekday',
  overallScale: 1.02,
  coreCorridorBoost: 1.04,
  northTailScale: 1.12,
  finalVolumeScale: 2.05,
  rushHourSpikeMultiplier: 1.85,
});

const EXAM_2_DEMAND_ROWS = buildScenarioDemandRows({
  dayType: 'weekday',
  overallScale: 1.08,
  coreCorridorBoost: 1.14,
  northTailScale: 1.06,
  finalVolumeScale: 2.25,
  rushHourSpikeMultiplier: 1.95,
});

const EXAM_3_DEMAND_ROWS = buildScenarioDemandRows({
  dayType: 'weekend',
  overallScale: 1.02,
  coreCorridorBoost: 1.08,
  northTailScale: 1.05,
  concertOverlay: true,
  finalVolumeScale: 1.55,
});

export const SCENARIOS: Record<ScenarioConfig['id'], ScenarioConfig> = {
  EXAM_1_AM_PEAK: {
    id: 'EXAM_1_AM_PEAK',
    title: '考核一：早尖峰保衛戰',
    subtitle: '15 列可用車隊限制下的南北通勤洪峰調度',
    briefing:
      '平日早晚通勤尖峰湧現大量南下市區（R14 巨蛋、R10 美麗島）與北上楠梓科技園區（R19）雙向潮汐客流，北段 RK1 岡山車站亦聚合了橋頭與後勁通勤族。請在 15 列可用車上限內調配 6 大時段班距，壓制月台超預期延誤棄乘與離峰事前勸退流失，達成 PSI ≥ 76 與日淨利 ≥ NT$150,000。',
    dayType: 'weekday',
    baseMultiplier: 1.0,
    demandRows: EXAM_1_DEMAND_ROWS,
    events: [],
    objectives: {
      minPsi: 76,
      minNetIncomeNtd: 150000,
    },
  },
  EXAM_2_CORRIDOR_SHORT_TURN: {
    id: 'EXAM_2_CORRIDOR_SHORT_TURN',
    title: '考核二：重載走廊交路',
    subtitle: '以 R10↔RK1 全程車＋R10↔R19 區間車平衡核心運能與北段電費',
    briefing:
      '重載工作日核心走廊（R10 美麗島 ↔ R14 巨蛋 ↔ R16 左營 ↔ R19 楠梓科技園區）通勤與商務客流顯著攀升，考核強制要求尖峰核心段等效班距 ≤ 5 分鐘。若全線直接加密至 5 分鐘將需 16 列車而超限報錯，請啟用 R10↔R19 袋型軌區間交路，兼顧高滿意度（PSI ≥ 78）與高淨利（≥ NT$200,000）。',
    dayType: 'weekday',
    baseMultiplier: 1.0,
    demandRows: EXAM_2_DEMAND_ROWS,
    events: [],
    objectives: {
      minPsi: 78,
      minNetIncomeNtd: 200000,
      maxCoreHeadwayMin: 5,
    },
  },
  EXAM_3_CONCERT_DISPERSAL: {
    id: 'EXAM_3_CONCERT_DISPERSAL',
    title: '考核三：世運散場大作戰',
    subtitle: '5 萬人演唱會散場疏運：R19 袋型軌藏車衝突與 ≤ 70 分鐘金牌清場',
    briefing:
      '週末夜晚 R17 世運主場館舉辦 5 萬人巡迴演唱會（捷運分擔率 37%，共 18,500 名散場旅客於 21:30 湧入，80% 南下 14,800 人、20% 北上 3,700 人），同時 19:30–21:30 R10–R14–R16 商圈與高鐵晚間客流正值高峰。R17 無袋型軌，請在「全線加密」、「半藏車混合（保留 R19 1 股道供晚間區間車折返）＋北機廠迴送」與「極限全藏 5 列」間權衡，奪取 ≤ 70 分鐘金牌清場（GOLD）並維持全線 PSI ≥ 74！',
    dayType: 'weekend',
    baseMultiplier: 1.0,
    demandRows: EXAM_3_DEMAND_ROWS,
    events: [
      {
        eventId: 'WORLD_GAMES_CONCERT_50K',
        name: '世運主場館 5 萬人巡迴演唱會',
        stationId: 'R17',
        attendanceTotal: 50000,
        mrtModalSplit: 0.37,
        southboundShare: 0.80,
        ingressStartSec: 16 * 3600,             // 16:00 (57600)
        ingressEndSec: 18 * 3600 + 30 * 60,     // 18:30 (66600)
        dispersalStartSec: 21 * 3600 + 30 * 60, // 21:30 (77400)
        dispersalSurgeDurationSec: 2700,        // 45 min surge window
        goldClearMin: 70,
        passClearMin: 105,
        goldBonusNtd: 450000,
        passBonusNtd: 150000,
        failPenaltyNtd: 400000,
      },
    ],
    objectives: {
      minPsi: 74,
      requireEventGrade: 'GOLD',
    },
  },
};

export const SCENARIO_LIST: ScenarioConfig[] = [
  SCENARIOS.EXAM_1_AM_PEAK,
  SCENARIOS.EXAM_2_CORRIDOR_SHORT_TURN,
  SCENARIOS.EXAM_3_CONCERT_DISPERSAL,
];

/**
 * Valid starting baseline plans for each exam scenario.
 * Intentionally under-optimized so players must adjust headways, short-turns,
 * or staged empty-train dispatches to achieve PASS / GOLD exam objectives.
 */
export const DEFAULT_SCHEDULE_PLANS: Record<ScenarioConfig['id'], LineSchedulePlan> = {
  EXAM_1_AM_PEAK: {
    lineId: 'R',
    periodHeadwayMin: {
      EARLY_MORNING: 12,
      AM_PEAK: 10,
      MIDDAY: 14,
      PM_PEAK: 10,
      EVENING: 12,
      LATE_NIGHT: 16,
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
  },
  EXAM_2_CORRIDOR_SHORT_TURN: {
    lineId: 'R',
    periodHeadwayMin: {
      EARLY_MORNING: 10,
      AM_PEAK: 7,
      MIDDAY: 12,
      PM_PEAK: 7,
      EVENING: 10,
      LATE_NIGHT: 15,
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
  },
  EXAM_3_CONCERT_DISPERSAL: {
    lineId: 'R',
    periodHeadwayMin: {
      EARLY_MORNING: 12,
      AM_PEAK: 10,
      MIDDAY: 10,
      PM_PEAK: 8,
      EVENING: 10,
      LATE_NIGHT: 14,
    },
    shortTurnRules: [
      {
        id: 'st-r10-r19',
        enabled: false,
        originStationId: 'R10',
        turnbackStationId: 'R19',
        activePeriods: ['PM_PEAK', 'EVENING'],
        ratio: '1:1',
      },
    ],
    stagedDispatches: [],
  },
};
