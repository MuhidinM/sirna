/**
 * The week for open days (R-PLAN-10, R-DAY-07): what the ledger put on each of
 * the next 7 days against what the packer could fit, the workdays a job that
 * reports daily has nothing on, and the one change worth making. Replaces the
 * block-era numbers (the routine's free time, area targets for jobs). Pure,
 * plus the SQL it reads; the page writes the ops it returns.
 */
import { type Op } from "../../kernel/db";
import { countedRunSql } from "../plan/openToday";
import { isoWeekday } from "../plan/carry";
import { MOVE_OVER_MIN } from "../plan/ledger";
import { RUN_COUNTS_FROM_MIN } from "../plan/openToday";
import { type WeekChip, type WeekViewDay } from "../plan/weekView";
import { type BarRow, barText, GOAL_NAMES, setTargetOp } from "../forward/forward";

// --- The week's load ----------------------------------------------------------------

export interface WeekTotals {
  /** Minutes the ledger put on the 7 days. */
  planned: number;
  /** What the packer could fit on them (known days only). */
  capacity: number;
  /** planned / capacity; Infinity with work planned and no room at all. */
  ratio: number;
  /** Days planned past what fits, in date order (by MOVE_OVER_MIN or more, as the packer counts it). */
  overDays: string[];
}

/** Planned past what fits by as much as the packer moves work for (15 min). */
export function isOver(day: Pick<WeekViewDay, "minutes" | "capacityMin">): boolean {
  return day.capacityMin != null && day.minutes - day.capacityMin >= MOVE_OVER_MIN;
}

export function weekTotals(days: readonly WeekViewDay[]): WeekTotals {
  const planned = days.reduce((sum, day) => sum + day.minutes, 0);
  const capacity = days.reduce((sum, day) => sum + (day.capacityMin ?? 0), 0);
  const ratio = capacity > 0 ? planned / capacity : planned > 0 ? Infinity : 0;
  const overDays = days.filter(isOver).map((day) => day.date);
  return { planned, capacity, ratio, overDays };
}

// --- Jobs on each workday -----------------------------------------------------------

export interface Job {
  id: string;
  name: string;
}

export interface JobGap {
  date: string;
  jobId: string;
  name: string;
}

/**
 * Workdays a job that reports daily has no task on: each job's own days
 * (`jobDays`, from setup), else your workdays. A day the packer can put
 * nothing on (off, away, called off) is never a gap.
 */
export function jobGaps(
  days: readonly WeekViewDay[],
  jobs: readonly Job[],
  workWeekdays: ReadonlySet<number>,
  jobDays: ReadonlyMap<string, ReadonlySet<number>> = new Map(),
): JobGap[] {
  const gaps: JobGap[] = [];
  for (const day of days) {
    if (day.capacityMin != null && day.capacityMin <= 0) continue;
    const weekday = isoWeekday(day.date);
    for (const job of jobs) {
      if (!(jobDays.get(job.id) ?? workWeekdays).has(weekday)) continue;
      if (!day.chips.some((chip) => chip.areaId === job.id))
        gaps.push({ date: day.date, jobId: job.id, name: job.name });
    }
  }
  return gaps;
}

/** Per job, the minutes the ledger gave it over the 7 days. */
export function jobSplit(
  days: readonly WeekViewDay[],
  jobs: readonly Job[],
): { jobId: string; name: string; minutes: number; days: number }[] {
  return jobs.map((job) => {
    let minutes = 0;
    let count = 0;
    for (const day of days) {
      const own = day.chips.filter((chip) => chip.areaId === job.id);
      if (own.length) count += 1;
      minutes += own.reduce((sum, chip) => sum + chip.minutes, 0);
    }
    return { jobId: job.id, name: job.name, minutes, days: count };
  });
}

// --- Moving a task to another day -----------------------------------------------------

export interface Placed {
  id: string;
  planned_date: string | null;
  planned_by: string | null;
}

/**
 * Puts a task on `to` as your choice (planned_by 'user'), so the packer keeps
 * it there, with the ops that put it back as it was.
 */
export function moveOps(task: Placed, to: string): { ops: Op[]; undo: Op[] } {
  return {
    ops: [
      {
        op: "update",
        table: "task_items",
        id: task.id,
        values: { planned_date: to, planned_by: "user" },
      },
    ],
    undo: [
      {
        op: "update",
        table: "task_items",
        id: task.id,
        // planned_by is never null in the table: a task nobody placed is 'auto'.
        values: { planned_date: task.planned_date, planned_by: task.planned_by ?? "auto" },
      },
    ],
  };
}

/** Several moves as one write, and one undo (in reverse). */
export function movesOps(tasks: readonly Placed[], to: string): { ops: Op[]; undo: Op[] } {
  const each = tasks.map((task) => moveOps(task, to));
  return { ops: each.flatMap((m) => m.ops), undo: each.flatMap((m) => m.undo).reverse() };
}

// --- One change -----------------------------------------------------------------------

export interface Change {
  /** What it is about, so No holds for the week. */
  key: string;
  text: string;
  /** Empty: nothing to apply, only to note (OK). */
  apply: Op[];
  undo: Op[];
  /** Pack the week again after applying (a task moved). */
  repack: boolean;
}

const MIN = (minutes: number) => {
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  if (h === 0) return `${m} min`;
  return m === 0 ? `${h} h` : `${h} h ${String(m).padStart(2, "0")}`;
};

const dayName = (date: string) =>
  new Intl.DateTimeFormat("en-GB", { weekday: "short", timeZone: "UTC" }).format(
    Date.parse(`${date}T00:00:00Z`),
  );

/** The last day a task may go on: its finish-by or deadline, whichever is first. */
function lastDayFor(chip: WeekChip): string | null {
  const ends = [chip.finishBy, chip.dueDate].filter((date): date is string => !!date).sort();
  return ends[0] ?? null;
}

/**
 * Tasks a suggestion may move: ones the packer placed (not yours: a task you
 * put on a day stays there), not a step of a split task (it keeps its order),
 * and on one day only (a task spread over days moves as a whole).
 */
function movable(
  chip: WeekChip,
  days: readonly WeekViewDay[],
  placed: ReadonlyMap<string, Placed>,
): boolean {
  if (placed.get(chip.taskId)?.planned_by === "user") return false;
  if (chip.parentId) return false;
  return days.filter((day) => day.chips.some((each) => each.taskId === chip.taskId)).length === 1;
}

const placedOf = (chip: WeekChip, placed: ReadonlyMap<string, Placed>): Placed =>
  placed.get(chip.taskId) ?? { id: chip.taskId, planned_date: null, planned_by: null };

/**
 * A day planned past what fits (by MOVE_OVER_MIN or more): tasks the packer
 * placed there, latest first, until it fits, moved to the day with the most
 * room that takes them all and is not after any of their finish-bys. Yours
 * never move. Null when nothing can.
 */
export function overMove(
  days: readonly WeekViewDay[],
  placed: ReadonlyMap<string, Placed>,
): { from: string; to: string; tasks: Placed[]; minutes: number } | null {
  for (const day of days) {
    if (!isOver(day)) continue;
    const over = day.minutes - (day.capacityMin ?? 0);
    const candidates = day.chips.filter((chip) => movable(chip, days, placed)).reverse();
    const pick: WeekChip[] = [];
    let moved = 0;
    for (const chip of candidates) {
      if (moved >= over) break;
      pick.push(chip);
      moved += chip.minutes;
    }
    if (moved < over || pick.length === 0) continue;
    const by = pick
      .map(lastDayFor)
      .filter((date): date is string => date !== null)
      .sort()[0];
    const target = days
      .filter((other) => other.date !== day.date && other.capacityMin != null)
      .filter((other) => by === undefined || other.date <= by)
      .map((other) => ({ date: other.date, room: (other.capacityMin ?? 0) - other.minutes }))
      .filter((other) => other.room >= moved)
      .sort((a, b) => b.room - a.room || a.date.localeCompare(b.date))[0];
    if (!target) continue;
    return {
      from: day.date,
      to: target.date,
      tasks: pick.map((chip) => placedOf(chip, placed)),
      minutes: moved,
    };
  }
  return null;
}

/**
 * A workday a job has nothing on: one of its tasks the packer placed, from a
 * day where it has two or more, moved there (never past its finish-by).
 * Without one to spare, a note.
 */
export function gapMove(
  gap: JobGap,
  days: readonly WeekViewDay[],
  placed: ReadonlyMap<string, Placed>,
): Placed | null {
  for (const day of days) {
    if (day.date === gap.date) continue;
    const own = day.chips.filter((chip) => chip.areaId === gap.jobId);
    if (own.length < 2) continue;
    const chip = own.find((each) => {
      const by = lastDayFor(each);
      return movable(each, days, placed) && (by === null || gap.date <= by);
    });
    if (chip) return placedOf(chip, placed);
  }
  return null;
}

/** A Forward bar under half done with the week mostly gone; the target it could meet. */
export function barBehind(
  bars: readonly BarRow[],
  weekMostlyDone: boolean,
): { bar: BarRow; lower: number } | null {
  if (!weekMostlyDone) return null;
  const bar = bars
    .filter((each) => each.weekly_target > 0 && each.done < each.weekly_target / 2)
    .sort((a, b) => a.done / a.weekly_target - b.done / b.weekly_target)[0];
  if (!bar) return null;
  const step = bar.unit === "minutes" ? 30 : 1;
  const lower = Math.max(step, Math.ceil(Math.max(bar.done, step) / step) * step);
  return lower < bar.weekly_target ? { bar, lower } : null;
}

export interface SuggestInput {
  days: readonly WeekViewDay[];
  gaps: readonly JobGap[];
  bars: readonly BarRow[];
  /** "Your 30 min tasks in Job A really take about 40 min". */
  calib: readonly { areaId: string; text: string }[];
  /** Each ledger task's planned day and by whom, for the undo. */
  placed: ReadonlyMap<string, Placed>;
  /** Friday on: a bar can be judged. */
  weekMostlyDone: boolean;
}

/**
 * Every change the week suggests, the most useful first: a day over what
 * fits, the workdays a job has nothing on, a Forward bar far behind, and
 * what Sirna learned about your guesses. The page shows the first one not
 * yet answered this week, so answering one gap brings up the next.
 */
export function suggestions(input: SuggestInput): Change[] {
  const out: Change[] = [];
  const over = overMove(input.days, input.placed);
  if (over) {
    const { ops, undo } = movesOps(over.tasks, over.to);
    const n = over.tasks.length;
    out.push({
      key: `over:${over.from}`,
      text: `${dayName(over.from)} is planned past what fits. Move ${n === 1 ? "1 task" : `${n} tasks`} (${MIN(over.minutes)}) to ${dayName(over.to)}?`,
      apply: ops,
      undo,
      repack: true,
    });
  }
  for (const gap of input.gaps) {
    const task = gapMove(gap, input.days, input.placed);
    if (task) {
      const { ops, undo } = moveOps(task, gap.date);
      out.push({
        key: `gap:${gap.jobId}:${gap.date}`,
        text: `${gap.name} has nothing on ${dayName(gap.date)}. Move one of its tasks there?`,
        apply: ops,
        undo,
        repack: true,
      });
    } else
      out.push({
        key: `gap:${gap.jobId}:${gap.date}`,
        text: `${gap.name} has nothing on ${dayName(gap.date)}. Add a task for it in Plan next week.`,
        apply: [],
        undo: [],
        repack: false,
      });
  }
  const behind = barBehind(input.bars, input.weekMostlyDone);
  if (behind) {
    const { bar, lower } = behind;
    const shown = bar.unit === "minutes" ? `${lower / 60} h` : String(lower);
    out.push({
      key: `bar:${bar.id}`,
      text: `${barText(bar)} this week. Lower the ${GOAL_NAMES[bar.kind].many} bar to ${shown} so it's one you can meet?`,
      apply: [setTargetOp(bar.id, lower)],
      undo: [setTargetOp(bar.id, bar.weekly_target)],
      repack: false,
    });
  }
  for (const insight of input.calib)
    out.push({
      key: `calib:${insight.areaId}`,
      text: `${insight.text}. The week already plans with that.`,
      apply: [],
      undo: [],
      repack: false,
    });
  return out;
}

/** One change a week per subject: what was applied or declined stays answered until Monday. */
export const DISMISSED_KEY = "week.change_dismissed";

/** The keys answered this week (the setting is `{ monday, keys }`; an older `{ monday, key }` reads too). */
export function answeredKeys(valueJson: string | null | undefined, monday: string): string[] {
  try {
    const saved = JSON.parse(valueJson ?? "null") as {
      monday?: string;
      key?: string;
      keys?: unknown;
    } | null;
    if (saved?.monday !== monday) return [];
    if (Array.isArray(saved.keys))
      return saved.keys.filter((key): key is string => typeof key === "string");
    return typeof saved.key === "string" ? [saved.key] : [];
  } catch {
    return [];
  }
}

/** Marks `key` answered for the week. */
export function answerOps(valueJson: string | null | undefined, monday: string, key: string): Op[] {
  const keys = answeredKeys(valueJson, monday);
  return [
    {
      op: "upsert",
      table: "core_settings",
      id: DISMISSED_KEY,
      values: {
        value_json: JSON.stringify({ monday, keys: keys.includes(key) ? keys : [...keys, key] }),
      },
    },
  ];
}

/** The first change not answered this week, or null. */
export function firstOpen(
  changes: readonly Change[],
  valueJson: string | null | undefined,
  monday: string,
): Change | null {
  const done = new Set(answeredKeys(valueJson, monday));
  return changes.find((change) => !done.has(change.key)) ?? null;
}

// --- Where time went --------------------------------------------------------------------

/**
 * Run minutes this week per area (jobs and the rest), shared fairly between a
 * run's lanes (v_focus_share): ?1 week start, ?2 now (ms). Ended runs only.
 * Minutes on a task with no area come back with a null id.
 */
export const RUN_MINUTES_SQL = `
  SELECT a.id, COALESCE(a.name, 'No area') AS name, a.color, a.kind,
         CAST(ROUND(SUM(s.minutes)) AS INTEGER) AS minutes
  FROM v_focus_share AS s
  LEFT JOIN task_items AS t ON t.id = s.task_id
  LEFT JOIN area_items AS a ON a.id = COALESCE(s.area_id, t.area_id)
  WHERE s.started_at >= ?1 AND s.started_at < ?2
  GROUP BY a.id
  HAVING SUM(s.minutes) >= 0.5
  ORDER BY a.kind != 'work', minutes DESC`;

export interface RunMinutes {
  id: string | null;
  name: string;
  color: string | null;
  kind: string | null;
  minutes: number;
}

/**
 * Runs per logical day (a run as Today counts it, counted_run.sql): ?1 week
 * start, ?2 now (ms). The logical day starts at 03:00 Addis, 00:00 UTC.
 */
export const RUNS_BY_DAY_SQL = `
  SELECT date(s.started_at / 1000, 'unixepoch') AS day, count(*) AS runs
  FROM focus_sessions AS s
  WHERE ${countedRunSql} AND s.started_at >= ?1 AND s.started_at < ?3
  GROUP BY day`;

export const runsByDayParams = (startMs: number, nowMs: number): [number, number, number] => [
  startMs,
  RUN_COUNTS_FROM_MIN * 60_000,
  nowMs,
];

export interface RunDay {
  date: string;
  runs: number;
  /** The day's finish line in runs (0 on a day off or the rest day). */
  target: number;
}

/** Monday to `today`, each with its runs and its finish line. */
export function runDays(
  dates: readonly string[],
  runs: readonly { day: string; runs: number }[],
  targets: ReadonlyMap<string, number>,
): RunDay[] {
  return dates.map((date) => ({
    date,
    runs: Number(runs.find((row) => row.day === date)?.runs ?? 0),
    target: targets.get(date) ?? 0,
  }));
}

/** Days that reached their finish line, of the days that had one. */
export function finishLineDays(days: readonly RunDay[]): { met: number; of: number } {
  const counted = days.filter((day) => day.target > 0);
  return { met: counted.filter((day) => day.runs >= day.target).length, of: counted.length };
}

// --- The month calendar -----------------------------------------------------------------

/**
 * Tasks due or planned on a day, and the days the week ledger packed a task
 * on (open days: most tasks have no planned day of their own). ?1–?2 dates.
 */
export const MONTH_DUE_SQL = `
  SELECT day, title FROM (
    SELECT COALESCE(planned_date, due_date) AS day, title FROM task_items
    WHERE deleted_at IS NULL AND status IN ('todo', 'waiting')
      AND COALESCE(planned_date, due_date) BETWEEN ?1 AND ?2
    UNION
    SELECT l.logical_date AS day, t.title FROM ledger_slots AS l
    JOIN task_items AS t ON t.id = l.task_id
    WHERE t.deleted_at IS NULL AND t.status = 'todo' AND l.logical_date BETWEEN ?1 AND ?2
  )
  ORDER BY day, title`;
