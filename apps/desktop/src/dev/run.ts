/**
 * Dev-only port of run_plan.rs and commands::run_info (T-087): the anchors
 * a run must stop before, and the run the sheet proposes. Prayer times are
 * previewPrayerTimes' fixed ones, not the `salah` maths.
 */
import { type Conn } from "./conn";
import { previewPrayerTimes } from "./prayer";
import { localToEpoch } from "../capture/when";
import {
  ANCHOR_LEAD_MIN,
  capRun,
  RUN_MIN,
  type RunAnchor,
  type RunInfo,
} from "../features/focus/runPlan";
import { PRAYER_SETTINGS_SQL, readPrayerSettings } from "../features/prayer/prayer";
import { upNextParams, upNextSql } from "../features/tasks/upNext";
import { localDate } from "../kernel/dates";

/** run_plan::OFFER_ROWS */
const OFFER_ROWS = 20;
const MIN = 60_000;

/** run_plan::anchors: timed calendar events, timed open tasks, prayers' quiet windows. */
export function runAnchors(conn: Conn, now: number, until: number): RunAnchor[] {
  const found: RunAnchor[] = [];
  for (const row of conn.all(
    `SELECT summary, start_at FROM cal_occurrences
     WHERE deleted_at IS NULL AND all_day = 0 AND start_at > ? AND start_at < ?`,
    [now, until],
  ))
    found.push({ label: String(row.summary), at: Number(row.start_at) });
  for (const row of conn.all(
    `SELECT title, due_at FROM task_items
     WHERE deleted_at IS NULL AND status = 'todo' AND due_at > ? AND due_at < ?`,
    [now, until],
  ))
    found.push({ label: String(row.title), at: Number(row.due_at) });
  const settings = readPrayerSettings(
    conn.all(PRAYER_SETTINGS_SQL) as { key: string; value_json: string | null }[],
  );
  if (settings.enabled) {
    for (const date of [localDate(now), localDate(now + 24 * 60 * MIN)]) {
      const times = previewPrayerTimes(date, settings, now);
      const prayers: [string, number][] = [
        ["Fajr", times.fajr],
        times.jumuah === null ? ["Dhuhr", times.dhuhr] : ["Jumu'ah", times.jumuah],
        ["Asr", times.asr],
        ["Maghrib", times.maghrib],
        ["Isha", times.isha],
      ];
      for (const [label, minutes] of prayers) {
        const at = localToEpoch(date, minutes + settings.notifyAfterMin);
        if (at > now && at < until) found.push({ label, at });
      }
    }
  }
  return found.sort((a, b) => a.at - b.at);
}

/** run_plan::capped */
export function cappedRun(conn: Conn, now: number, minutes: number) {
  const until = now + (Math.max(minutes, 1) + ANCHOR_LEAD_MIN) * MIN;
  return capRun(now, minutes, runAnchors(conn, now, until));
}

/** commands::run_info */
export function runInfo(conn: Conn, now: number): RunInfo {
  const cap = cappedRun(conn, now, RUN_MIN);
  const tasks = conn.all(upNextSql, upNextParams(now, OFFER_ROWS)).map((row) => {
    const area =
      row.area_id === null
        ? undefined
        : conn.all("SELECT name FROM area_items WHERE id = ?", [row.area_id ?? null])[0];
    return {
      id: String(row.id),
      title: String(row.title),
      area_id: typeof row.area_id === "string" ? row.area_id : null,
      area: area ? String(area.name) : null,
      estimate_min: row.estimate_min === null ? null : Number(row.estimate_min),
    };
  });
  return { ...cap, tasks };
}
