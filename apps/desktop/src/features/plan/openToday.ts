/**
 * Today on open days (T-099, R-DAY-05; plan v3 "What changes for you"): five
 * sections, in order: the next run, Up next, what is at set times, the bars
 * and what got done. Open days are the only mode (T-105). Pure parts, so they
 * are tested: Enter to start, the set-times list, the finish-line dots and
 * the "Ahead" rows once today's ink is done.
 */
import countedRunSql from "../focus/queries/counted_run.sql?raw";
import { type BlockRow } from "./now";

/** The bits of a keydown Enter-to-start looks at. */
export interface EnterKey {
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  repeat: boolean;
  defaultPrevented: boolean;
}

/**
 * Enter on Today starts the proposed run when nothing else has focus (the
 * page itself, or no element): a focused button, field or link keeps its own
 * Enter. Never with a modifier, a held key, a run already on or no proposal.
 */
export function enterStartsRun(
  event: EnterKey,
  focused: { tagName: string } | null,
  canStart: boolean,
): boolean {
  if (!canStart || event.key !== "Enter" || event.repeat || event.defaultPrevented) return false;
  if (event.ctrlKey || event.altKey || event.shiftKey || event.metaKey) return false;
  const tag = focused?.tagName.toUpperCase() ?? "BODY";
  return tag === "BODY" || tag === "HTML";
}

const clockFmt = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Africa/Addis_Ababa",
});

export interface SetTimeRow {
  id: string;
  /** "07:00–08:00", or "15:00" for a moment. */
  time: string;
  title: string;
  state: "past" | "now" | "later";
  skipped: boolean;
  /** A routine (Quran, gym): you tick it Done or Skip, and the week counts it (#236). */
  routine: boolean;
  done: boolean;
}

/**
 * Today's anchors as a compact list (not the hour board): routine blocks,
 * calendar events and timed tasks, in time order. A rest block is the day's
 * background, not a set time.
 */
export function setTimeRows(blocks: readonly BlockRow[], nowMs: number): SetTimeRow[] {
  return blocks
    .filter((block) => block.kind !== "rest" && block.kind !== "area")
    .sort((a, b) => a.start_at - b.start_at)
    .map((block) => ({
      id: block.id,
      time:
        block.end_at > block.start_at
          ? `${clockFmt.format(block.start_at)}–${clockFmt.format(block.end_at)}`
          : clockFmt.format(block.start_at),
      title: block.task_title ?? block.title,
      state: block.end_at <= nowMs ? "past" : block.start_at <= nowMs ? "now" : "later",
      skipped: block.status === "skipped",
      routine: block.kind === "routine" && block.title !== "Night review",
      done: block.status === "done",
    }));
}

/**
 * Each routine's tally this week so far (Monday to today): done of planned,
 * by title, so "Quran" reads "4 of 6 this week". ?1 = Monday, ?2 = today.
 */
export const ROUTINE_WEEK_SQL = `
  SELECT title, SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done, COUNT(*) AS planned
  FROM day_blocks
  WHERE deleted_at IS NULL AND kind = 'routine' AND logical_date >= ?1 AND logical_date <= ?2
  GROUP BY title`;

/** "4 of 6 this week"; empty before the routine has a day this week. */
export function routineTally(row: { done: number; planned: number } | undefined): string {
  if (!row || row.planned <= 0) return "";
  return `${row.done} of ${row.planned} this week`;
}

/** The write for a routine's Done or Skip; the same button again puts it back to planned. */
export function routineStatus(
  row: Pick<SetTimeRow, "done" | "skipped">,
  pick: "done" | "skipped",
): "done" | "skipped" | "planned" {
  const now = row.done ? "done" : row.skipped ? "skipped" : "planned";
  return now === pick ? "planned" : pick;
}

/** checkout.rs RUN_COUNTS_FROM_MIN: a run counts from this many focus minutes. */
export const RUN_COUNTS_FROM_MIN = 10;

/** A session `s` that counts as a run; shared with checkout.rs (?2 = minimum in ms). */
export { countedRunSql };

/** Runs today, as checkout.rs `runs_today` counts them: `runsTodayParams(dayStart)`. */
export const RUNS_TODAY_SQL = `SELECT count(*) AS n FROM focus_sessions AS s
  WHERE ${countedRunSql}
    AND s.started_at >= ?1`;

/** RUNS_TODAY_SQL's parameters: the start of the logical day, the minimum in ms. */
export const runsTodayParams = (dayStart: number): [number, number] => [
  dayStart,
  RUN_COUNTS_FROM_MIN * 60_000,
];

/** "3 of 8 runs" and its dots "●●●○○○○○"; with no finish line (a day off) just the count. */
export function runDots(done: number, target: number): { label: string; dots: string } {
  const runs = Math.max(0, done);
  if (target <= 0)
    return { label: `${runs} ${runs === 1 ? "run" : "runs"}`, dots: "●".repeat(runs) };
  return {
    label: `${runs} of ${target} runs`,
    dots:
      "●".repeat(Math.min(runs, target)) +
      "○".repeat(Math.max(0, target - runs)) +
      "●".repeat(Math.max(0, runs - target)),
  };
}

/** Tasks finished today (?1 = start of the logical day), newest first. */
export const DONE_TODAY_LIST_SQL = `
  SELECT id, title, area_id, completed_at FROM task_items
  WHERE deleted_at IS NULL AND status = 'done' AND completed_at >= ?
  ORDER BY completed_at DESC, id LIMIT 20`;

/** Open tasks the ledger still has on today (?1): today's ink left. */
export const INK_LEFT_SQL = `
  SELECT count(*) AS n FROM ledger_slots AS l
  JOIN task_items AS t ON t.id = l.task_id
  WHERE l.logical_date = ?1 AND t.deleted_at IS NULL AND t.status = 'todo'`;

/** Open tasks on the ledger's later days (?1 = today), day by day. */
export const AHEAD_SQL = `
  SELECT l.logical_date AS day, t.id, t.title, t.area_id, t.estimate_min,
         t.estimate_source, t.estimate_basis
  FROM ledger_slots AS l
  JOIN task_items AS t ON t.id = l.task_id
  WHERE l.logical_date > ?1 AND t.deleted_at IS NULL AND t.status = 'todo'
  ORDER BY l.logical_date, l.ink DESC, t.created_at, t.id`;

export interface AheadRow {
  day: string;
  id: string;
  title: string;
}

/**
 * "Ahead: next from Fri": once today's ink is done, the first later day that
 * still holds open tasks, those not already in Up next, at most `limit`.
 * Null while today's ink has work left, or with nothing ahead.
 */
export function aheadRows<T extends AheadRow>(
  inkLeft: number,
  rows: readonly T[],
  shown: ReadonlySet<string>,
  limit = 3,
): { day: string; tasks: T[] } | null {
  if (inkLeft > 0) return null;
  const fresh = rows.filter((row) => !shown.has(row.id));
  const day = fresh[0]?.day;
  if (!day) return null;
  const seen = new Set<string>();
  const tasks = fresh.filter((row) => {
    if (row.day !== day || seen.has(row.id)) return false;
    seen.add(row.id);
    return true;
  });
  return { day, tasks: tasks.slice(0, limit) };
}

/** "Next run · Login bug +2", the widget's and Today's one line for a proposal. */
export function nextRunText(titles: readonly string[]): string {
  const [first, ...rest] = titles;
  if (!first) return "Nothing up next";
  return rest.length > 0 ? `Next run · ${first} +${rest.length}` : `Next run · ${first}`;
}
