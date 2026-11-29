/**
 * The Sunday screen (T-103, plan v3 "Jobs stay for pay" and P6): a fresh
 * start for overdue tasks with no deadline, time against pay per job over
 * the last 4 weeks, shots over 8 weeks and what Sirna learned about your
 * guesses. Shares and counts only: no amount here ever goes to the AI.
 * Pure apart from the SQL strings.
 */
import { type Op } from "../../kernel/db";
import { type Santim } from "../../kernel/money";
import { shiftDate, weekStart } from "../plan/carry";
import { shotsSql } from "../forward/forward";
import { convert, newConversion, type Rates } from "../money/currency";

// --- Fresh start -------------------------------------------------------------------

/**
 * Open tasks with no deadline whose planned day is before ?1 (today): the
 * overdue ones a fresh start moves. A task with a deadline or a finish-by
 * keeps its place; the evergreen "Find 3 leads" never moves.
 */
export const FRESH_START_SQL = `
  SELECT id, title, status, planned_date
  FROM task_items
  WHERE deleted_at IS NULL AND status = 'todo' AND evergreen = 0
    AND due_date IS NULL AND due_at IS NULL AND finish_by IS NULL
    AND planned_date IS NOT NULL AND planned_date < ?1
  ORDER BY planned_date, created_at, id`;

export interface OverdueTask {
  id: string;
  title: string;
  status: string;
  planned_date: string | null;
}

export type FreshStart = "next-week" | "someday";

/** The Monday after `today`'s week: tomorrow on a Sunday. */
export function nextMonday(today: string): string {
  return shiftDate(weekStart(today), 7);
}

/**
 * One tap: every overdue task moves to next Monday (the packer spreads them
 * from there) or to Someday, with the ops that put each one back.
 */
export function freshStartOps(
  tasks: readonly OverdueTask[],
  to: FreshStart,
  today: string,
): { ops: Op[]; undo: Op[] } {
  const monday = nextMonday(today);
  return {
    ops: tasks.map((task): Op => ({
      op: "update",
      table: "task_items",
      id: task.id,
      values:
        to === "someday" ? { status: "someday", planned_date: null } : { planned_date: monday },
    })),
    undo: tasks.map((task): Op => ({
      op: "update",
      table: "task_items",
      id: task.id,
      values: { status: task.status, planned_date: task.planned_date },
    })),
  };
}

// --- Time vs pay ---------------------------------------------------------------------

/** Days of time and pay compared. */
export const TIME_PAY_DAYS = 28;

/** The jobs, active or not, so a job paid this month but idle still has a name. */
export const JOB_NAMES_SQL = `
  SELECT id, name FROM area_items WHERE kind = 'work' AND deleted_at IS NULL ORDER BY name`;

/**
 * The days compared: the last 4 weeks up to today, from the switch to open
 * days at the earliest (focused minutes exist only after it). Null before it.
 */
export function timePayRange(
  today: string,
  openSince: string | null | undefined,
): { from: string; to: string } | null {
  if (!openSince || openSince > today) return null;
  const start = shiftDate(today, -(TIME_PAY_DAYS - 1));
  return { from: start > openSince ? start : openSince, to: today };
}

export interface JobShare {
  areaId: string;
  name: string;
  /** Whole percent of the jobs' focused minutes. */
  timePct: number;
  /** Whole percent of the jobs' pay (foreign pay at its rate). */
  payPct: number;
}

/**
 * Each job's share of your work time and of your pay. Empty unless there is
 * both time and pay to compare. Pay with no rate is left out.
 */
export function timeVsPay(
  minutes: readonly { area_id: string; minutes: number }[],
  pay: readonly { area_id: string; minor: Santim; currency?: string | null }[],
  names: ReadonlyMap<string, string>,
  rates: Rates = {},
): JobShare[] {
  const conversion = newConversion();
  const time = new Map<string, number>();
  for (const row of minutes)
    if (names.has(row.area_id))
      time.set(row.area_id, (time.get(row.area_id) ?? 0) + Math.max(0, row.minutes));
  const paid = new Map<string, number>();
  for (const row of pay)
    if (names.has(row.area_id))
      paid.set(
        row.area_id,
        (paid.get(row.area_id) ?? 0) +
          Math.max(0, convert(conversion, rates, row.minor, row.currency) ?? 0),
      );
  const totalTime = [...time.values()].reduce((sum, value) => sum + value, 0);
  const totalPay = [...paid.values()].reduce((sum, value) => sum + value, 0);
  if (totalTime <= 0 || totalPay <= 0) return [];
  const ids = new Set([...time.keys(), ...paid.keys()]);
  return [...ids]
    .map((areaId) => ({
      areaId,
      name: names.get(areaId) ?? "",
      timePct: Math.round(((time.get(areaId) ?? 0) / totalTime) * 100),
      payPct: Math.round(((paid.get(areaId) ?? 0) / totalPay) * 100),
    }))
    .filter((share) => share.timePct > 0 || share.payPct > 0)
    .sort((a, b) => b.timePct - a.timePct || b.payPct - a.payPct || a.name.localeCompare(b.name));
}

/** "Job B: 60% of your work time, 35% of your pay". */
export function shareText(share: JobShare): string {
  return `${share.name}: ${share.timePct}% of your work time, ${share.payPct}% of your pay`;
}

// --- Shots over 8 weeks ----------------------------------------------------------------

export const SHOT_WEEKS = 8;

/**
 * All shots of a week, one per lead: shots.sql's own `shots` (the same
 * rules the bars count by), counted on their own so a week with no bar set
 * still counts. ?1 = the week's start, ?2 = its end (shotsParams).
 */
export const WEEK_SHOTS_SQL = (() => {
  const match = /WITH shots AS \([\s\S]*?\n\),\s*\nspent AS/.exec(shotsSql);
  if (!match) throw new Error("shots.sql changed: its shots CTE is not found");
  const cte = match[0].replace(/,\s*\nspent AS$/, "");
  return `${cte}\nSELECT count(DISTINCT lead_key) AS shots FROM shots`;
})();

export interface ShotBar {
  monday: string;
  shots: number;
  /** 0–1 of the tallest week (0 when no week has any). */
  height: number;
}

/** The bars, oldest week first. */
export function shotBars(weeks: readonly { monday: string; shots: number }[]): ShotBar[] {
  const tallest = Math.max(0, ...weeks.map((week) => week.shots));
  return weeks.map((week) => ({
    ...week,
    height: tallest > 0 ? week.shots / tallest : 0,
  }));
}
