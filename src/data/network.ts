import type {
  DayPeriodId,
  NetworkDataset,
  StationConfig,
  TrackSegment,
} from '../engine/types';

export interface DayPeriodSpec {
  id: DayPeriodId;
  label: string;
  timeRangeLabel: string;
  startSec: number;
  endSec: number;
  isPeak: boolean;
  psiWeight: number;
  electricityMultiplier: number;
  driverMultiplier: number;
}

/**
 * Six operating day periods covering 06:00 (21,600s) to 24:30 (88,200s).
 * AM_PEAK (07:00-09:00) and PM_PEAK (16:30-19:30) carry 1.4x PSI weight and 2.15x peak electricity.
 * MIDDAY and EVENING carry 1.45x semi-peak electricity; LATE_NIGHT carries 1.35x night-shift driver wage.
 */
export const DAY_PERIODS: ReadonlyArray<DayPeriodSpec> = [
  {
    id: 'EARLY_MORNING',
    label: '晨間離峰',
    timeRangeLabel: '06:00–07:00',
    startSec: 6 * 3600, // 21600
    endSec: 7 * 3600,   // 25200
    isPeak: false,
    psiWeight: 1.0,
    electricityMultiplier: 1.0,
    driverMultiplier: 1.0,
  },
  {
    id: 'AM_PEAK',
    label: '早尖峰',
    timeRangeLabel: '07:00–09:00',
    startSec: 7 * 3600, // 25200
    endSec: 9 * 3600,   // 32400
    isPeak: true,
    psiWeight: 1.4,
    electricityMultiplier: 2.15,
    driverMultiplier: 1.0,
  },
  {
    id: 'MIDDAY',
    label: '日間平峰',
    timeRangeLabel: '09:00–16:30',
    startSec: 9 * 3600,             // 32400
    endSec: 16 * 3600 + 30 * 60,    // 59400
    isPeak: false,
    psiWeight: 1.0,
    electricityMultiplier: 1.45,
    driverMultiplier: 1.0,
  },
  {
    id: 'PM_PEAK',
    label: '晚尖峰',
    timeRangeLabel: '16:30–19:30',
    startSec: 16 * 3600 + 30 * 60,  // 59400
    endSec: 19 * 3600 + 30 * 60,    // 70200
    isPeak: true,
    psiWeight: 1.4,
    electricityMultiplier: 2.15,
    driverMultiplier: 1.0,
  },
  {
    id: 'EVENING',
    label: '晚間次尖峰',
    timeRangeLabel: '19:30–23:00',
    startSec: 19 * 3600 + 30 * 60,  // 70200
    endSec: 23 * 3600,              // 82800
    isPeak: false,
    psiWeight: 1.0,
    electricityMultiplier: 1.45,
    driverMultiplier: 1.0,
  },
  {
    id: 'LATE_NIGHT',
    label: '深夜收班',
    timeRangeLabel: '23:00–24:30',
    startSec: 23 * 3600,             // 82800
    endSec: 24 * 3600 + 30 * 60,    // 88200
    isPeak: false,
    psiWeight: 1.0,
    electricityMultiplier: 1.0,
    driverMultiplier: 1.35,
  },
];

export const TOPOLOGY_SOURCE_NOTE =
  '配線來源：據鏡週刊報導（2026-11-19，轉引高捷粉專說明：https://www.mirrormedia.mg/story/20261119-158pol-151554），紅線北段演唱會實際儲車與折返節點為 R10 美麗島袋型軌、R19 楠梓科技園區袋型軌、R24 北機廠轉換軌與 RK1 岡山車站；R17 世運站無袋型軌。Phase 0 省略中間站之運量已按距離比例聚合至相鄰節點，並剔除同節點區內旅次。';

const STATIONS: StationConfig[] = [
  {
    stationId: 'R10',
    name: '美麗島',
    lineIds: ['R'],
    kmFromOrigin: 0.0,
    commercialTier: 'S',
    baseDwellSec: 40,
    turnback: {
      canTurnback: true,
      turnbackTimeSec: 180,
      pocketTrackCapacity: 2,
    },
  },
  {
    stationId: 'R14',
    name: '巨蛋',
    lineIds: ['R'],
    kmFromOrigin: 4.9,
    commercialTier: 'A',
    baseDwellSec: 30,
    turnback: {
      canTurnback: false,
      turnbackTimeSec: 0,
      pocketTrackCapacity: 0,
    },
  },
  {
    stationId: 'R16',
    name: '左營',
    lineIds: ['R'],
    kmFromOrigin: 7.9,
    commercialTier: 'A',
    baseDwellSec: 40,
    turnback: {
      canTurnback: false,
      turnbackTimeSec: 0,
      pocketTrackCapacity: 0,
    },
  },
  {
    stationId: 'R17',
    name: '世運',
    lineIds: ['R'],
    kmFromOrigin: 9.6,
    commercialTier: 'C',
    baseDwellSec: 30,
    turnback: {
      canTurnback: false,
      turnbackTimeSec: 0,
      pocketTrackCapacity: 0,
    },
  },
  {
    stationId: 'R19',
    name: '楠梓科技園區',
    lineIds: ['R'],
    kmFromOrigin: 12.3,
    commercialTier: 'B',
    baseDwellSec: 30,
    turnback: {
      canTurnback: true,
      turnbackTimeSec: 180,
      pocketTrackCapacity: 2,
    },
  },
  {
    stationId: 'RK1',
    name: '岡山車站',
    lineIds: ['R'],
    kmFromOrigin: 20.8,
    commercialTier: 'B',
    baseDwellSec: 40,
    turnback: {
      canTurnback: true,
      turnbackTimeSec: 210,
      pocketTrackCapacity: 0,
    },
  },
];

/**
 * Track segments between adjacent nodes on the Phase 0 6-station northern slice.
 * All runTimeSec values are strict multiples of 10s (1 tick), folding omitted intermediate stops:
 * - R10 <-> R19 one-way = (470 + 290 + 170 + 240) + intermediate dwells (30 + 40 + 30) = 1,270s (21m10s);
 *   cycle = 2 * 1,270 + 180 + 180 = 2,900s (48.33m).
 * - R10 <-> RK1 one-way = (470 + 290 + 170 + 240 + 840) + intermediate dwells (30 + 40 + 30 + 30) = 2,140s (35m40s);
 *   cycle = 2 * 2,140 + 180 + 210 = 4,670s (77.83m).
 * - R19 -> R17 runTimeSec = 240s (4m00s), so a staged train released at 21:26 arrives at R17 at 21:30.
 */
const SEGMENTS: TrackSegment[] = [
  { from: 'R10', to: 'R14', distanceKm: 4.9, runTimeSec: 470 },
  { from: 'R14', to: 'R16', distanceKm: 3.0, runTimeSec: 290 },
  { from: 'R16', to: 'R17', distanceKm: 1.7, runTimeSec: 170 },
  { from: 'R17', to: 'R19', distanceKm: 2.7, runTimeSec: 240 },
  { from: 'R19', to: 'RK1', distanceKm: 8.5, runTimeSec: 840 },
];

/**
 * Official KRTC distance-based single-journey fare tiers (NTD):
 * 0km: 0 | <5km: 20 | 5~7km: 25 | 7~9km: 30 | 9~11km: 35 | 11~13km: 40 |
 * 13~15km: 45 | 15~17km: 50 | 17~20km: 55 | >=20km: 60
 */
export function computeKrtcDistanceFare(distanceKm: number): number {
  const d = Math.abs(distanceKm);
  if (d === 0) return 0;
  if (d < 5) return 20;
  if (d < 7) return 25;
  if (d < 9) return 30;
  if (d < 11) return 35;
  if (d < 13) return 40;
  if (d < 15) return 45;
  if (d < 17) return 50;
  if (d < 20) return 55;
  return 60;
}

function buildFareMatrix(stations: ReadonlyArray<StationConfig>): Record<string, Record<string, number>> {
  const matrix: Record<string, Record<string, number>> = {};
  for (const origin of stations) {
    matrix[origin.stationId] = {};
    for (const dest of stations) {
      if (origin.stationId === dest.stationId) {
        matrix[origin.stationId][dest.stationId] = 0;
      } else {
        const dist = Math.abs(dest.kmFromOrigin - origin.kmFromOrigin);
        matrix[origin.stationId][dest.stationId] = computeKrtcDistanceFare(dist);
      }
    }
  }
  return matrix;
}

export const KMRT_NORTH_6_NETWORK: NetworkDataset = {
  schemaVersion: '2.2.0',
  scenarioId: 'PHASE0_KMRT_NORTH_6',
  topologyNote: TOPOLOGY_SOURCE_NOTE,
  fleet: {
    totalTrains: 18,
    maintenanceReserved: 3,
    availableTrains: 15,
    trainSpecs: {
      cars: 3,
      seats: 126,
      nominalCapacity: 750,
      crushCapacity: 1010,
    },
  },
  depots: [
    {
      depotId: 'NORTH_DEPOT_R24',
      name: 'R24 北機廠轉換軌',
      entryStationId: 'R19',
      entryDirection: 'SOUTHBOUND',
      deadheadTimeToEntrySec: 600,
      deadheadKm: 6.0,
      stagingCapacity: 3,
    },
  ],
  lines: [
    {
      lineId: 'R',
      name: '紅線（北段行控切片 R10–RK1）',
      color: '#E11D48',
      stationOrder: ['R10', 'R14', 'R16', 'R17', 'R19', 'RK1'],
    },
  ],
  stations: STATIONS,
  segments: SEGMENTS,
  fareMatrix: buildFareMatrix(STATIONS),
};

export function getSegmentBetween(
  network: NetworkDataset,
  stationA: string,
  stationB: string,
): TrackSegment | undefined {
  return network.segments.find(
    (seg) =>
      (seg.from === stationA && seg.to === stationB) ||
      (seg.from === stationB && seg.to === stationA),
  );
}

export function getDayPeriodForTime(timeSec: number): DayPeriodSpec {
  for (const period of DAY_PERIODS) {
    if (timeSec >= period.startSec && timeSec < period.endSec) {
      return period;
    }
  }
  return timeSec < DAY_PERIODS[0].startSec
    ? DAY_PERIODS[0]
    : DAY_PERIODS[DAY_PERIODS.length - 1];
}
