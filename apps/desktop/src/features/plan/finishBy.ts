/**
 * "We need to finish this by Wed" (T-096, R-DAY-03; plan v3): one task gets
 * a finish-by and the week packer makes room for it, first on the days up to
 * that date, today and tomorrow included. Before anything changes you see
 * what it does: the task's days, the tasks that move and any other deadline
 * that would now be late. One undo puts the finish-by and the ledger back.
 *
 * The preview is pure: it packs the week twice, as it stands and with the
 * finish-by, and compares the two, so it shows what this one change does.
 */
import { type Op, type SqlValue } from "../../kernel/db";
import { logicalDate } from "../../kernel/dates";
import { isoWeekday, shiftDate } from "./carry";
import { type Query } from "./dayplan";
import {
  DEFAULT_ESTIMATE_MIN,
  type LedgerSlot,
  type PackInput,
  type PackResult,
  type PackTask,
  packWeek,
} from "./ledger";
import { LEDGER_SQL, runLedger, serialLedger, type WriteLedger } from "./ledgerRun";
import { formatMinutes } from "./now";

export interface FinishByDay {
  date: string;
  minutes: number;
}

export interface FinishByMove {
  taskId: string;
  title: string;
  from: string;
  /** null: no room this week. */
  to: string | null;
  /** It has a due date or a finish-by of its own. */
  deadline: boolean;
}

export interface FinishByBroken {
  taskId: string;
  title: string;
  finishBy: string;
}

export interface FinishByPreview {
  taskId: string;
  title: string;
  finishBy: string;
  /** The task's days after the change. */
  taskPlan: FinishByDay[];
  /** Other tasks whose first day changes. */
  moved: FinishByMove[];
  /** Other deadlines that would now be late. */
  broken: FinishByBroken[];
  /** The task is done by its finish-by. */
  fits: boolean;
  /** Minutes still missing on the finish-by day when it doesn't fit. */
  shortMin: number;
}

/** The pack input with `taskId`'s finish-by set, or `newTask` added with it. */
export function withFinishBy(
  input: PackInput,
  taskId: string,
  finishBy: string,
  newTask?: PackTask,
): PackInput {
  const tasks = newTask
    ? [...input.tasks, { ...newTask, finishBy }]
    : input.tasks.map((task) => (task.id === taskId ? { ...task, finishBy } : task));
  return { ...input, tasks };
}

/** A task about to be made (a calendar item's "Prepare: …"), as the packer sees it. */
export function newPackTask(task: {
  id: string;
  title: string;
  nowMs: number;
  areaId?: string | null;
  estimateMin?: number | null;
  dueDate?: string | null;
}): PackTask {
  return {
    id: task.id,
    title: task.title,
    areaId: task.areaId ?? null,
    areaKind: null,
    leftMin: task.estimateMin ?? DEFAULT_ESTIMATE_MIN,
    dueDate: task.dueDate ?? null,
    dueAt: null,
    finishBy: null,
    plannedBy: "auto",
    plannedDate: null,
    createdDate: logicalDate(task.nowMs),
    createdAt: task.nowMs,
  };
}

function firstDays(result: PackResult): Map<string, string> {
  const first = new Map<string, string>();
  for (const slot of result.slots) {
    const was = first.get(slot.taskId);
    if (was === undefined || slot.date < was) first.set(slot.taskId, slot.date);
  }
  return first;
}

/**
 * What setting `taskId`'s finish-by to `finishBy` does to the week. With
 * `newTask`, the task is one about to be made. Null when the task is not
 * open (the packer doesn't know it).
 */
export function finishByPreview(
  input: PackInput,
  taskId: string,
  finishBy: string,
  newTask?: PackTask,
): FinishByPreview | null {
  const target = newTask ?? input.tasks.find((task) => task.id === taskId);
  if (!target) return null;
  const before = packWeek(input);
  const after = packWeek(withFinishBy(input, taskId, finishBy, newTask));
  const tasks = new Map(input.tasks.map((task) => [task.id, task]));
  const was = firstDays(before);
  const now = firstDays(after);
  const moved: FinishByMove[] = [];
  for (const [id, from] of was) {
    if (id === taskId) continue;
    const to = now.get(id) ?? null;
    if (to === from) continue;
    const task = tasks.get(id);
    moved.push({
      taskId: id,
      title: task?.title ?? id,
      from,
      to,
      deadline: !!(task?.dueDate || task?.finishBy || task?.dueAt),
    });
  }
  moved.sort((a, b) => (a.to ?? "~").localeCompare(b.to ?? "~") || a.title.localeCompare(b.title));
  const lateBefore = new Set(before.late.map((late) => late.taskId));
  const broken = after.late
    .filter((late) => late.taskId !== taskId && !lateBefore.has(late.taskId))
    .map(({ taskId: id, title, finishBy: by }) => ({ taskId: id, title, finishBy: by }));
  const own = after.late.find((late) => late.taskId === taskId);
  return {
    taskId,
    title: target.title,
    finishBy,
    taskPlan: after.slots
      .filter((slot) => slot.taskId === taskId)
      .map(({ date, minutes }) => ({ date, minutes })),
    moved,
    broken,
    fits: !own,
    shortMin: own?.shortMin ?? 0,
  };
}

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Wed", or "Wed 9 Dec" past the coming week. */
export function weekdayLabel(date: string, today: string): string {
  const name = WEEKDAYS[isoWeekday(date) - 1] ?? date;
  if (date >= today && date < shiftDate(today, 7)) return name;
  const [, month = "1", day = "1"] = date.split("-");
  return `${name} ${Number(day)} ${MONTHS[Number(month) - 1] ?? ""}`;
}

/** "today", "tomorrow", "Wed". */
export function dayWord(date: string, today: string): string {
  if (date === today) return "today";
  if (date === shiftDate(today, 1)) return "tomorrow";
  return weekdayLabel(date, today);
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * The preview as short lines: the task's days, what moves, what breaks.
 * "Payroll report: 3 h today, 2 h tomorrow." · "Moves 5 tasks with no
 * deadline to Thu–Mon." · "No other deadline breaks."
 */
export function finishByLines(preview: FinishByPreview, today: string): string[] {
  const lines: string[] = [];
  const by = dayWord(preview.finishBy, today);
  const days = preview.taskPlan.map(
    (day) => `${formatMinutes(day.minutes)} ${dayWord(day.date, today)}`,
  );
  lines.push(
    days.length ? `${preview.title}: ${days.join(", ")}.` : `${preview.title}: no room this week.`,
  );
  if (!preview.fits)
    lines.push(`It won't all fit by ${by}: ${formatMinutes(preview.shortMin)} short.`);

  const dated = preview.moved.filter((move) => move.to !== null);
  const out = preview.moved.length - dated.length;
  if (preview.moved.length === 0) lines.push("Nothing else moves.");
  if (dated.length > 0) {
    const tos = dated.map((move) => move.to ?? "").sort();
    const first = weekdayLabel(tos[0] ?? today, today);
    const last = weekdayLabel(tos[tos.length - 1] ?? today, today);
    const plain = dated.every((move) => !move.deadline) ? " with no deadline" : "";
    lines.push(
      `Moves ${plural(dated.length, "task")}${plain} to ${first === last ? first : `${first}–${last}`}.`,
    );
  }
  if (out > 0) lines.push(`${plural(out, "task")} won't fit this week.`);

  if (preview.broken.length === 0) lines.push("No other deadline breaks.");
  else
    lines.push(
      `Would be late: ${preview.broken
        .map((late) => `${late.title} (by ${dayWord(late.finishBy, today)})`)
        .join(", ")}.`,
    );
  return lines;
}

/** The whole preview as one sentence run. */
export function finishByText(preview: FinishByPreview, today: string): string {
  return finishByLines(preview, today).join(" ");
}

/** "moves 5", "moves nothing", "breaks 1", "won't fit": the capture row's tail. */
export function finishByShort(preview: FinishByPreview): string {
  const parts = [preview.moved.length ? `moves ${preview.moved.length}` : "moves nothing"];
  if (preview.broken.length) parts.push(`breaks ${preview.broken.length}`);
  if (!preview.fits) parts.push("won't fit");
  return parts.join(" · ");
}

// --- Apply and undo ------------------------------------------------------------------

export interface FinishByDeps {
  query: Query;
  /** One transaction as the user, logged under `context`. */
  transact: (ops: Op[], context: string) => Promise<unknown>;
  write: WriteLedger;
}

/** What one undo puts back: the task's finish-by and the ledger as it was. */
export interface FinishByUndo {
  ops: Op[];
  slots: LedgerSlot[];
  context: string;
}

type LedgerRow = { task_id: string; logical_date: string; minutes: number; ink: number };

/**
 * Sets the finish-by (or makes the task with it: `insert` is its other
 * values) in one transaction, then packs the week again and stores it. The
 * task stays planned by the packer (planned_by is left alone), so it is the
 * packer that places it.
 */
export function applyFinishBy(
  deps: FinishByDeps,
  task: { id: string; finishBy: string | null },
  date: string,
  nowMs: number,
  insert?: Record<string, SqlValue>,
): Promise<FinishByUndo> {
  return serialLedger(async () => {
    const rows = await deps.query<LedgerRow>(LEDGER_SQL);
    const slots = rows.map((row) => ({
      taskId: row.task_id,
      date: row.logical_date,
      minutes: row.minutes,
      ink: row.ink === 1,
    }));
    const ops: Op[] = insert
      ? [{ op: "insert", table: "task_items", id: task.id, values: { ...insert, finish_by: date } }]
      : [{ op: "update", table: "task_items", id: task.id, values: { finish_by: date } }];
    const context = `finish-by:${task.id}:${nowMs}`;
    await deps.transact(ops, context);
    await runLedger(deps.query, deps.write, nowMs);
    const undo: Op[] = insert
      ? [{ op: "delete", table: "task_items", id: task.id }]
      : [{ op: "update", table: "task_items", id: task.id, values: { finish_by: task.finishBy } }];
    return { ops: undo, slots, context };
  });
}

/**
 * Puts the finish-by back and the ledger as it was before, ink included: the
 * ledger has no undo of its own (ledger_replace), so the old rows are kept.
 */
export function undoFinishBy(deps: FinishByDeps, undo: FinishByUndo): Promise<void> {
  return serialLedger(async () => {
    await deps.transact(undo.ops, `${undo.context}:undo`);
    await deps.write(undo.slots);
  });
}
