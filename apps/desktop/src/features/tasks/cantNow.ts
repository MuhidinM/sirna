/**
 * Can't now (T-100, R-DAY-06; plan v3 "A task you can't do now"): an easy way
 * out for a task you can't do right now, from any task row. Four exits:
 *
 * - **Waiting on…**: someone or something else has the next move. The task
 *   waits, with a follow-up on the next working day (the 09:00 toast).
 * - **Later…**: not now, but today. A reminder at that time; the task leaves
 *   Up next until then (up_next.sql skips a reminder still ahead), and
 *   today's pin goes.
 * - **Not today**: tomorrow or later. The planned day moves to tomorrow (a
 *   later day already planned stays) and the packer places it from then on
 *   (ledger.ts `notBefore`). A time today moves a day. It counts as a roll
 *   when the task was on today, except on a day off.
 * - **Too big**: split it into steps (the SPLIT touchpoint, or typed) and put
 *   the first step first in Up next (today's pin).
 *
 * Each exit is one transaction under its own context with the writes that
 * undo it, so the row can offer Undo. Pure: the screen is shell/CantNow.tsx.
 */
import { type Op, type SqlValue } from "../../kernel/db";
import { logicalDate, showDate } from "../../kernel/dates";
import { isoWeekday, shiftDate } from "../plan/carry";
import { manualSplitOps } from "./split";
import { logicalDayStart } from "./today";

export type CantNowExit = "waiting" | "later" | "not-today" | "too-big";

/** A task as the menu needs it. */
export interface CantNowTask {
  id: string;
  title: string;
  status: string;
  area_id: string | null;
  area_name: string | null;
  estimate_min: number | null;
  due_date: string | null;
  due_at: number | null;
  remind_at: number | null;
  planned_date: string | null;
  planned_by: string | null;
  planned_window: string | null;
  deadline_stale: number;
  project_id: string | null;
  parent_id: string | null;
  step_no: number | null;
  carries: number;
  waiting_on: string | null;
  follow_up_date: string | null;
}

/** ?1 = the task. */
export const CANT_NOW_TASK_SQL = `
  SELECT t.id, t.title, t.status, t.area_id, a.name AS area_name, t.estimate_min,
         t.due_date, t.due_at, t.remind_at, t.planned_date, t.planned_by, t.planned_window,
         t.deadline_stale, t.project_id, t.parent_id, t.step_no, t.carries,
         t.waiting_on, t.follow_up_date
  FROM task_items AS t
  LEFT JOIN area_items AS a ON a.id = t.area_id
  WHERE t.id = ?1 AND t.deleted_at IS NULL`;

/** Today's top rows (?1 = logical date): Too big pins its first step there. */
export const TOP_ROWS_SQL = `
  SELECT id, position, task_id, chosen_by FROM task_daily_top
  WHERE logical_date = ?1 ORDER BY position`;

export interface TopRow {
  id: string;
  position: number;
  task_id: string;
  chosen_by: string;
}

/** What one exit writes, what undoes it, and the context it is logged under. */
export interface CantNowChange {
  exit: CantNowExit;
  ops: Op[];
  undo: Op[];
  context: string;
  /**
   * Not today: whether it counted as a roll; "day-off" when today is a day
   * off, "not-today" when the task wasn't on today (planned for a later day).
   */
  roll?: "counted" | "day-off" | "not-today";
}

/** Only a task still to do has a way out. */
export function canCantNow(task: { status: string }): boolean {
  return task.status === "todo";
}

export function cantNowContext(exit: CantNowExit, taskId: string, nowMs: number): string {
  return `cant-now:${exit}:${taskId}:${nowMs}`;
}

/** The task's values before `values` change them, for the undo. */
function before(task: CantNowTask, values: Record<string, SqlValue>): Record<string, SqlValue> {
  const old: Record<string, SqlValue> = {};
  for (const key of Object.keys(values))
    old[key] = (task as unknown as Record<string, SqlValue>)[key] ?? null;
  return old;
}

/** Today's pins of the task go (Later, Not today); the undo puts them back. */
function unpinOps(
  taskId: string,
  today: string,
  top: readonly TopRow[],
): { ops: Op[]; undo: Op[] } {
  const pins = top.filter((row) => row.task_id === taskId);
  return {
    ops: pins.map((row): Op => ({ op: "delete", table: "task_daily_top", id: row.id })),
    undo: pins.map((row): Op => ({
      op: "upsert",
      table: "task_daily_top",
      id: row.id,
      values: {
        logical_date: today,
        position: row.position,
        task_id: row.task_id,
        chosen_by: row.chosen_by,
      },
    })),
  };
}

function taskChange(
  exit: CantNowExit,
  task: CantNowTask,
  values: Record<string, SqlValue>,
  nowMs: number,
  extra: { ops: Op[]; undo: Op[] } = { ops: [], undo: [] },
): CantNowChange {
  return {
    exit,
    ops: [{ op: "update", table: "task_items", id: task.id, values }, ...extra.ops],
    undo: [
      ...extra.undo,
      { op: "update", table: "task_items", id: task.id, values: before(task, values) },
    ],
    context: cantNowContext(exit, task.id, nowMs),
  };
}

// --- Waiting on… -----------------------------------------------------------------------

/** The first working day after `today` (Monday to Friday until a job's routine says otherwise). */
export function nextWorkday(today: string, workWeekdays: ReadonlySet<number>): string {
  let day = shiftDate(today, 1);
  for (let i = 0; i < 7 && workWeekdays.size > 0; i++) {
    if (workWeekdays.has(isoWeekday(day))) return day;
    day = shiftDate(day, 1);
  }
  return shiftDate(today, 1);
}

/** Who to wait on, as the field opens: who it already waits on, else its job or area. */
export function waitingPrefill(task: Pick<CantNowTask, "waiting_on" | "area_name">): string {
  return task.waiting_on ?? task.area_name ?? "";
}

/** Waits on `who`, with a follow-up on the next working day (09:00 toast). */
export function waitingChange(
  task: CantNowTask,
  who: string,
  today: string,
  workWeekdays: ReadonlySet<number>,
  nowMs: number,
): CantNowChange {
  return taskChange(
    "waiting",
    task,
    {
      status: "waiting",
      waiting_on: who.trim() || null,
      follow_up_date: nextWorkday(today, workWeekdays),
    },
    nowMs,
  );
}

// --- Later… ----------------------------------------------------------------------------

/** A clock time (minutes after midnight) on a logical day: 01:00 is the night after. */
export function atClockOn(date: string, minute: number): number {
  const sinceStart = (((minute - 3 * 60) % 1440) + 1440) % 1440;
  return logicalDayStart(date) + sinceStart * 60_000;
}

export interface LaterChoice {
  label: string;
  at: number;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** "At 15:00" and "This evening" (18:00): the chips besides "In 1 h". */
export const LATER_AT_MIN = 15 * 60;
export const EVENING_MIN = 18 * 60;

/**
 * The chips: In 1 h, At 15:00 and This evening (18:00), each while it is
 * still ahead today (In 1 h after 02:00 would be tomorrow's logical day).
 */
export function laterChoices(nowMs: number): LaterChoice[] {
  const today = logicalDate(nowMs);
  const choices: LaterChoice[] = [];
  if (logicalDate(nowMs + HOUR_MS) === today)
    choices.push({ label: "In 1 h", at: nowMs + HOUR_MS });
  const three = atClockOn(today, LATER_AT_MIN);
  if (three > nowMs) choices.push({ label: "At 15:00", at: three });
  const evening = atClockOn(today, EVENING_MIN);
  if (evening > nowMs) choices.push({ label: "This evening", at: evening });
  return choices;
}

/** "16:30" typed into the time input, as a moment later today; null when it isn't one. */
export function laterAt(text: string, nowMs: number): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  const at = atClockOn(logicalDate(nowMs), hours * 60 + minutes);
  return at > nowMs ? at : null;
}

/**
 * A reminder at `at`; the task leaves Up next until then. Today's pin goes
 * too, so a pinned task leaves Today's top 3 (today_top.sql reads no reminders).
 */
export function laterChange(
  task: CantNowTask,
  at: number,
  today: string,
  top: readonly TopRow[],
  nowMs: number,
): CantNowChange {
  return taskChange("later", task, { remind_at: at }, nowMs, unpinOps(task.id, today, top));
}

// --- Not today -------------------------------------------------------------------------

/**
 * Tomorrow, or later: the planned day moves to tomorrow, or stays on a later
 * day it already had. Who planned it stays as it was, so the packer still
 * places a task it planned (from tomorrow on: ledger.ts `notBefore`), and a
 * day you chose stays yours. A task with a time today keeps its appointment a
 * day later, as the night carry does (review.ts carryOps: deadline, time and
 * reminder move a day); otherwise a reminder still ahead today goes. Today's
 * pin goes too. It counts as a roll (`carries`) only when the task was on
 * today (pinned, timed today, planned or due today or before, or undated) and
 * today is not a day off (`countRoll`).
 */
export function notTodayChange(
  task: CantNowTask,
  today: string,
  countRoll: boolean,
  top: readonly TopRow[],
  nowMs: number,
): CantNowChange {
  const tomorrow = shiftDate(today, 1);
  const unpin = unpinOps(task.id, today, top);
  const dueAt = task.due_at !== null && logicalDate(task.due_at) === today ? task.due_at : null;
  const day = task.planned_date ?? task.due_date;
  const onToday = unpin.ops.length > 0 || dueAt !== null || day === null || day <= today;
  const counted = countRoll && onToday;
  const values: Record<string, SqlValue> = {
    planned_date:
      task.planned_date !== null && task.planned_date > tomorrow ? task.planned_date : tomorrow,
    carries: task.carries + (counted ? 1 : 0),
  };
  if (dueAt !== null) {
    values.due_date = tomorrow;
    values.due_at = dueAt + DAY_MS;
  }
  if (task.remind_at !== null) {
    const remindDay = logicalDate(task.remind_at);
    if (dueAt !== null && remindDay === today) values.remind_at = task.remind_at + DAY_MS;
    else if (remindDay <= today) values.remind_at = null;
  }
  return {
    ...taskChange("not-today", task, values, nowMs, unpin),
    roll: counted ? "counted" : onToday ? "day-off" : "not-today",
  };
}

// --- Too big ---------------------------------------------------------------------------

/**
 * Puts `stepId` first in Up next: today's pin. It takes the big task's pin,
 * else a free place in the top 3, else the last one the day plan chose. Your
 * own three picks stay: then nothing is pinned.
 */
export function pinFirstOps(
  today: string,
  top: readonly TopRow[],
  bigId: string,
  stepId: string,
): { ops: Op[]; undo: Op[] } {
  const back = (row: TopRow): Op => ({
    op: "update",
    table: "task_daily_top",
    id: row.id,
    values: { task_id: row.task_id, chosen_by: row.chosen_by },
  });
  const take = (row: TopRow): { ops: Op[]; undo: Op[] } => ({
    ops: [
      {
        op: "update",
        table: "task_daily_top",
        id: row.id,
        values: { task_id: stepId, chosen_by: "user" },
      },
    ],
    undo: [back(row)],
  });
  const own = top.find((row) => row.task_id === bigId);
  if (own) return take(own);
  const free = [1, 2, 3].find((position) => !top.some((row) => row.position === position));
  if (free !== undefined) {
    const id = `${today}:${free}`;
    return {
      ops: [
        {
          op: "insert",
          table: "task_daily_top",
          id,
          values: { logical_date: today, position: free, task_id: stepId, chosen_by: "user" },
        },
      ],
      undo: [{ op: "delete", table: "task_daily_top", id }],
    };
  }
  const chosen = [...top].reverse().find((row) => row.chosen_by !== "user");
  return chosen ? take(chosen) : { ops: [], undo: [] };
}

/**
 * The task becomes its steps (as any split: manualSplitOps, under this exit's
 * context) and the first step is pinned first in Up next. Undo deletes the
 * steps, brings the task back and puts the pins back.
 */
export function tooBigChange(
  task: CantNowTask,
  steps: { title: string; minutes: number | null }[],
  newId: () => string,
  today: string,
  top: readonly TopRow[],
  later: { id: string; step_no: number | null }[],
  nowMs: number,
): CantNowChange & { firstStepId: string } {
  const ids: string[] = [];
  const made = () => {
    const id = newId();
    ids.push(id);
    return id;
  };
  const split = manualSplitOps(task, steps, made, later);
  const first = ids[0] ?? "";
  const pin = pinFirstOps(today, top, task.id, first);
  // The task's own update (dropped, out of its step order) is the last op of a split.
  const own = split[split.length - 1];
  const ownValues = own && own.op === "update" ? own.values : { status: "dropped" };
  const laterBack = later
    .filter((sibling) => sibling.id !== task.id)
    .map((sibling): Op => ({
      op: "update",
      table: "task_items",
      id: sibling.id,
      values: { step_no: sibling.step_no },
    }));
  return {
    exit: "too-big",
    ops: [...split, ...pin.ops],
    undo: [
      ...pin.undo,
      ...ids.map((id): Op => ({ op: "delete", table: "task_items", id })),
      ...(split.some((op) => op.op === "update" && op.id !== task.id) ? laterBack : []),
      { op: "update", table: "task_items", id: task.id, values: before(task, ownValues) },
    ],
    context: cantNowContext("too-big", task.id, nowMs),
    firstStepId: first,
  };
}

// --- The 3-roll question ---------------------------------------------------------------

/** After this many rolls the night review asks once: [Smaller] [Someday] [Drop]. */
export const ROLLS_TO_ASK = 3;

/**
 * Tasks to ask about tonight: still to do, planned for tomorrow (?1), whose
 * third roll was made today (?2 = start of today's logical day): a change
 * logged today took `carries` from 2 to 3. So it is asked the night of that
 * roll only, not again when something later plans it for tomorrow. The
 * review doesn't ask on a day off.
 */
export const ROLLED_SQL = `
  SELECT t.id, t.title, t.status, t.carries, t.planned_date, t.area_id, t.estimate_min,
         t.due_date, t.project_id, t.deadline_stale
  FROM task_items AS t
  WHERE t.deleted_at IS NULL AND t.status = 'todo' AND t.carries = ${ROLLS_TO_ASK}
    AND t.planned_date = ?1
    AND EXISTS (
      SELECT 1 FROM core_activity AS a
      WHERE a.entity_type = 'task_items' AND a.entity_id = t.id AND a.action = 'update'
        AND a.at >= ?2
        AND json_extract(a.before_json, '$.carries') = ${ROLLS_TO_ASK - 1}
        AND json_extract(a.after_json, '$.carries') = ${ROLLS_TO_ASK})
  ORDER BY t.created_at`;

export type RollAnswer = "someday" | "dropped";

/** [Someday] or [Drop] on the 3-roll question, with its undo. */
export function rollAnswerOps(
  task: { id: string; status: string },
  answer: RollAnswer,
): { ops: Op[]; undo: Op[] } {
  return {
    ops: [{ op: "update", table: "task_items", id: task.id, values: { status: answer } }],
    undo: [{ op: "update", table: "task_items", id: task.id, values: { status: task.status } }],
  };
}

// --- Apply and undo --------------------------------------------------------------------

export interface CantNowDeps {
  /** One transaction as the user, logged under `context`. */
  transact: (ops: Op[], context: string) => Promise<unknown>;
  /** The lanes of the run going on now (none without one). */
  lanes: () => Promise<string[]>;
  laneAdd: (taskId: string) => Promise<unknown>;
  laneRemove: (taskId: string) => Promise<unknown>;
}

/** A change made, and what its run's lanes did: the undo puts both back. */
export interface CantNowDone {
  change: CantNowChange;
  /** The task's lane taken out of the run (every exit but Too big). */
  removed: string | null;
  /** Too big in a run: the first step joined it as a lane. */
  added: string | null;
}

/**
 * Saves the change. In a run, the task's lane leaves it; Too big instead
 * adds the first step as a lane (the big task's lane keeps its time). A lane
 * that can't move doesn't undo the change.
 */
export async function applyCantNow(
  deps: CantNowDeps,
  change: CantNowChange,
  taskId: string,
  firstStepId: string | null = null,
): Promise<CantNowDone> {
  const lanes = await deps.lanes().catch(() => [] as string[]);
  await deps.transact(change.ops, change.context);
  const done: CantNowDone = { change, removed: null, added: null };
  if (!lanes.includes(taskId)) return done;
  try {
    if (change.exit === "too-big") {
      if (firstStepId) {
        await deps.laneAdd(firstStepId);
        done.added = firstStepId;
      }
    } else {
      await deps.laneRemove(taskId);
      done.removed = taskId;
    }
  } catch {
    // The change stands; the lane stays as it was.
  }
  return done;
}

/** Undo: the writes back under `<context>:undo`, and the lane as it was. */
export async function undoCantNow(deps: CantNowDeps, done: CantNowDone): Promise<void> {
  if (done.added) await deps.laneRemove(done.added).catch(() => undefined);
  await deps.transact(done.change.undo, `${done.change.context}:undo`);
  if (done.removed) await deps.laneAdd(done.removed).catch(() => undefined);
}

const clockFmt = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Africa/Addis_Ababa",
});

/** What the row says once an exit is done, next to its Undo. */
export function cantNowLine(change: CantNowChange, today: string, steps = 0): string {
  const values = change.ops[0]?.op === "update" ? change.ops[0].values : {};
  if (change.exit === "waiting") {
    const who =
      typeof values.waiting_on === "string" ? `Waiting on ${values.waiting_on}` : "Waiting";
    const date = typeof values.follow_up_date === "string" ? values.follow_up_date : null;
    return date ? `${who} · follow up ${showDate(date, today, { weekday: true })}.` : `${who}.`;
  }
  if (change.exit === "later")
    return typeof values.remind_at === "number"
      ? `Back in Up next at ${clockFmt.format(values.remind_at)}.`
      : "Later today.";
  if (change.exit === "not-today") {
    const date = typeof values.planned_date === "string" ? values.planned_date : null;
    const moved =
      date !== null && date > shiftDate(today, 1)
        ? `Stays on ${showDate(date, today, { weekday: true })}.`
        : "Moved to tomorrow.";
    return change.roll === "day-off" ? `${moved} A day off: not counted as a roll.` : moved;
  }
  return `Split into ${steps} steps: the first one is up next.`;
}
