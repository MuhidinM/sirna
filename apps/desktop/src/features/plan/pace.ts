/**
 * Capacity from your real pace (T-103, plan v3 "Things you didn't ask about"
 * #1): a day holds what you actually finish on similar days, not your target,
 * so the plan stops failing every day. Your target (day.good_hours) stays the
 * finish line for pushes. Pure, apart from the SQL strings the ledger loads.
 */
import { percentile } from "./calib";
import { median } from "../tasks/estimate";
import { type DayMode, dayCapacity, DEFAULT_GOOD_HOURS } from "./ledger";

/** Same-mode days it looks back on. */
export const PACE_DAYS = 10;
/** Fewer same-mode days than this: the cold start (60% of the good day). */
export const PACE_MIN_DAYS = 5;
/** The percentile of those days' throughput a day is planned at. */
export const PACE_PERCENTILE = 0.4;
/** How far back same-mode days are looked for. */
export const PACE_LOOKBACK_DAYS = 42;
/** The days the interrupt reserve looks at. */
export const RESERVE_DAYS = 14;
/** A waking day, for free time after anchors. */
export const AWAKE_MIN = 16 * 60;
/** A day with fewer anchors than usual holds at most this much more. */
export const MAX_FREE_SCALE = 1.5;

/** A past day: its mode and the minutes of focus you put into tasks. */
export interface PastDay {
  date: string;
  mode: DayMode;
  throughputMin: number;
  /** Minutes of timed calendar events that day. */
  anchorMin: number;
}

/**
 * A day's capacity in minutes. Off: 0. With PACE_MIN_DAYS or more past days
 * of the same mode: the 40th percentile of the last PACE_DAYS of them, scaled
 * by this day's free time after anchors against those days' usual, never
 * more than the finish line (good hours; half on a light day). Before that:
 * the cold start, good hours × 60 × 0.6 (half on a light day).
 */
export function paceCapacity({
  goodHours = DEFAULT_GOOD_HOURS,
  mode = "normal",
  history,
  anchorMin = 0,
}: {
  goodHours?: number;
  mode?: DayMode;
  /** Past days with a day_log row, newest first; any mode (filtered here). */
  history: readonly PastDay[];
  /** Minutes of timed calendar events on the day planned. */
  anchorMin?: number;
}): number {
  if (mode === "off") return 0;
  const same = history.filter((day) => day.mode === mode).slice(0, PACE_DAYS);
  if (same.length < PACE_MIN_DAYS) return dayCapacity({ goodHours, mode });
  const pace = percentile(
    same.map((day) => day.throughputMin),
    PACE_PERCENTILE,
  );
  const usualFree = AWAKE_MIN - median(same.map((day) => day.anchorMin));
  const free = AWAKE_MIN - anchorMin;
  const scale =
    usualFree > 0 ? Math.min(MAX_FREE_SCALE, Math.max(0, free / usualFree)) : free > 0 ? 1 : 0;
  const hours = Number.isFinite(goodHours) && goodHours > 0 ? goodHours : DEFAULT_GOOD_HOURS;
  const finish = mode === "light" ? (hours * 60) / 2 : hours * 60;
  return Math.round(Math.min(finish, pace * scale));
}

/**
 * Room kept free today for what turns up: the median, over the days of the
 * last RESERVE_DAYS you were here, of the minutes spent on tasks captured
 * and done the same day. Days with none count as 0.
 */
export function interruptReserve(days: readonly { date: string; minutes: number }[]): number {
  if (days.length === 0) return 0;
  return Math.round(median(days.map((day) => day.minutes)));
}

// --- SQL --------------------------------------------------------------------------

/**
 * The days the PC saw (day_log) between ?1 and ?2 (logical dates), with the
 * focus minutes put into tasks that day (v_focus_share, dated as job hours
 * are: the session's UTC date is its logical date). Focus on an area with
 * no task is not task time, so it is left out.
 */
export const PACE_DAYS_SQL = `
  SELECT d.logical_date AS date,
         COALESCE((SELECT SUM(s.minutes) FROM v_focus_share AS s
                   WHERE s.task_id IS NOT NULL
                     AND date(s.started_at / 1000, 'unixepoch') = d.logical_date), 0)
           AS throughput_min
  FROM day_log AS d
  WHERE d.logical_date >= ?1 AND d.logical_date <= ?2
  ORDER BY d.logical_date DESC`;

/** Minutes of timed calendar events per logical date between ?1 and ?2 (a day's at most). */
export const ANCHOR_MIN_SQL = `
  SELECT date(start_at / 1000, 'unixepoch') AS date,
         SUM(MIN(1440, MAX(0, (end_at - start_at) / 60000))) AS minutes
  FROM cal_occurrences
  WHERE deleted_at IS NULL AND all_day = 0
    AND date(start_at / 1000, 'unixepoch') >= ?1 AND date(start_at / 1000, 'unixepoch') <= ?2
  GROUP BY 1`;

/**
 * Per day you were here between ?1 and ?2: focus minutes on tasks made and
 * finished that same logical day (the interrupts).
 */
export const RESERVE_SQL = `
  SELECT d.logical_date AS date,
         COALESCE((SELECT SUM(s.minutes)
                   FROM task_items AS t
                   JOIN v_focus_share AS s ON s.task_id = t.id
                   WHERE t.deleted_at IS NULL AND t.status = 'done'
                     AND date(t.created_at / 1000, 'unixepoch') = d.logical_date
                     AND date(t.completed_at / 1000, 'unixepoch') = d.logical_date), 0)
           AS minutes
  FROM day_log AS d
  WHERE d.logical_date >= ?1 AND d.logical_date <= ?2`;
