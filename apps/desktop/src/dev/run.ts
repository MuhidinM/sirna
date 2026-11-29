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
  OFFER_ROWS,
  proposeRun,
  RUN_MIN,
  type RunAnchor,
  type RunInfo,
} from "../features/focus/runPlan";
import { PRAYER_SETTINGS_SQL, readPrayerSettings } from "../features/prayer/prayer";
import { upNextParams, upNextSql } from "../features/tasks/upNext";
import { localDate } from "../kernel/dates";

const MIN = 60_000;

/** run_plan::anchors: timed calendar events, timed open tasks, each prayer's toast. */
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
      estimate_source: typeof row.estimate_source === "string" ? row.estimate_source : null,
      estimate_basis: typeof row.estimate_basis === "string" ? row.estimate_basis : null,
    };
  });
  return { ...cap, tasks };
}

/**
 * run_plan::next_run: the last run's open tasks first, then Up next, filled
 * for a run of `minutes` capped before the next anchor. Worked out when the
 * break-over toast's button is clicked.
 */
export function nextRun(conn: Conn, now: number, minutes: number) {
  const cap = cappedRun(conn, now, minutes);
  const rows = conn
    .all(
      `SELECT t.id, t.title, t.estimate_min FROM focus_run_tasks AS r
       JOIN task_items AS t ON t.id = r.task_id
       WHERE r.session_id = (
           SELECT s.id FROM focus_sessions AS s
           WHERE s.kind = 'focus' AND s.ended_at IS NOT NULL
             AND EXISTS (SELECT 1 FROM focus_run_tasks AS k WHERE k.session_id = s.id)
           ORDER BY s.ended_at DESC, s.id DESC LIMIT 1)
         AND t.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM v_run_done AS d WHERE d.session_id = r.session_id AND d.task_id = r.task_id)
       ORDER BY r.position`,
    )
    .map((row) => ({
      id: String(row.id),
      title: String(row.title),
      estimate_min: row.estimate_min === null ? null : Number(row.estimate_min),
    }));
  for (const row of conn.all(upNextSql, upNextParams(now, OFFER_ROWS)))
    if (!rows.some((r) => r.id === String(row.id)))
      rows.push({
        id: String(row.id),
        title: String(row.title),
        estimate_min: row.estimate_min === null ? null : Number(row.estimate_min),
      });
  const ids = proposeRun(rows, cap.minutes);
  return { tasks: rows.filter((row) => ids.includes(row.id)), cap };
}
