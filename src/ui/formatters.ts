import type { DayPeriodId } from '../engine/types';
import { DAY_PERIODS } from '../data/network';

/**
 * Formats railway operational seconds (05:50 = 21000 .. 25:00 = 90000)
 * in 30-hour railway dispatch format (e.g., 24:30:00 for 00:30 AM next day).
 */
export function formatSimTime(totalSec: number, includeSeconds = true): string {
  const clamped = Math.max(0, Math.round(totalSec));
  const hours = Math.floor(clamped / 3600);
  const mins = Math.floor((clamped % 3600) / 60);
  const secs = clamped % 60;
  const hh = String(hours).padStart(2, '0');
  const mm = String(mins).padStart(2, '0');
  if (!includeSeconds) {
    return `${hh}:${mm}`;
  }
  const ss = String(secs).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

/**
 * Formats NTD currency with crisp signs and thousands separators.
 */
export function formatNtd(amount: number, showPlus = false): string {
  const rounded = Math.round(amount);
  const absFormatted = Math.abs(rounded).toLocaleString('en-US');
  if (rounded < 0) {
    return `-NT$${absFormatted}`;
  }
  if (showPlus && rounded > 0) {
    return `+NT$${absFormatted}`;
  }
  return `NT$${absFormatted}`;
}

/**
 * Finds the active DayPeriod metadata for a given simulation timestamp.
 */
export function getDayPeriodAtSec(sec: number): (typeof DAY_PERIODS)[number] {
  for (const period of DAY_PERIODS) {
    if (sec >= period.startSec && sec < period.endSec) {
      return period;
    }
  }
  if (sec < DAY_PERIODS[0].startSec) {
    return DAY_PERIODS[0];
  }
  return DAY_PERIODS[DAY_PERIODS.length - 1];
}

export const SHORT_PERIOD_LABELS: Record<DayPeriodId, string> = {
  EARLY_MORNING: '早間',
  AM_PEAK: '早尖峰',
  MIDDAY: '日間離峰',
  PM_PEAK: '晚尖峰',
  EVENING: '晚間',
  LATE_NIGHT: '深夜',
};
