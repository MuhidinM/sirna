/**
 * "payroll report by wed", "finish payroll report by wed", "payroll report
 * must be done by wed" (T-096): read by the rules when the words name an
 * open task. Then the line sets that task's finish-by and the capture box
 * shows what making room for it does to the week. A line that names no open
 * task stays what it was: a new task due that day. Open means a task to do
 * the packer knows (todoItems): a someday or waiting task gets no finish-by.
 */
import { type Op } from "../kernel/db";
import { logicalDate } from "../kernel/dates";
import {
  finishByPreview,
  type FinishByPreview,
  finishByShort,
  weekdayLabel,
} from "../features/plan/finishBy";
import { type PackInput } from "../features/plan/ledger";
import { type OpenItem } from "./smart";
import { type ClockStyle, readWhen } from "./when";

export const FINISH_BY_PARSER_ID = "finishby@1";

/** Words that name nothing on their own. */
const STOP = new Set([
  "a",
  "an",
  "the",
  "my",
  "our",
  "for",
  "to",
  "of",
  "on",
  "in",
  "and",
  "with",
  "this",
  "that",
]);

/** A title's words, lower case, without the small ones. */
export function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word && !STOP.has(word));
}

/** How alike two titles are by their words (Dice: 2 × shared ÷ both), 0 to 1. */
export function overlap(a: string, b: string): number {
  const left = new Set(tokens(a));
  const right = new Set(tokens(b));
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  return (2 * shared) / (left.size + right.size);
}

/** A line names an open task when its words overlap the title this much. */
export const MATCH_AT = 0.6;

const FORMS: RegExp[] = [
  /^(?<what>.+?)\s+(?:must|has to|needs to|should|got to|have to)\s+be\s+(?:done|finished|ready|sent|out)\s+by\s+(?<by>.+)$/i,
  /^(?:finish|complete|get|wrap up)\s+(?<what>.+?)\s+(?:done\s+|finished\s+)?by\s+(?<by>.+)$/i,
  /^(?<what>.+?)\s+by\s+(?<by>.+)$/i,
];

export interface FinishByRead {
  target: OpenItem;
  /** The finish-by, local YYYY-MM-DD. */
  date: string;
}

/**
 * The line as a finish-by for an open task, or null: the words before "by"
 * must name an open task (MATCH_AT), and the words after it must be a day
 * and nothing else.
 */
export function readFinishBy(
  text: string,
  open: readonly OpenItem[],
  nowMs: number,
  style: ClockStyle = "western",
): FinishByRead | null {
  const line = text.trim().replace(/\s+/g, " ");
  for (const form of FORMS) {
    const found = form.exec(line)?.groups;
    if (!found?.what || !found.by) continue;
    const when = readWhen(found.by, nowMs, style);
    if (!when.date || when.rest.trim() !== "" || when.date < logicalDate(nowMs)) continue;
    let best: { item: OpenItem; score: number } | null = null;
    for (const item of open) {
      if (item.kind !== "task") continue;
      const score = overlap(found.what, item.title);
      if (score >= MATCH_AT && (!best || score > best.score)) best = { item, score };
    }
    if (best) return { target: best.item, date: when.date };
  }
  return null;
}

/** The tasks to do, as the packer knows them: every one, not just the latest. */
export function todoItems(pack: PackInput): OpenItem[] {
  return pack.tasks.map((task) => ({
    id: task.id,
    title: task.title,
    kind: "task",
    dueAt: task.dueAt,
  }));
}

/** The one op: the finish-by. The packer then places the task (planned_by stays). */
export function finishByOp(read: FinishByRead): Op {
  return {
    op: "update",
    table: "task_items",
    id: read.target.id,
    values: { finish_by: read.date },
  };
}

/** "Finish by Wed: Payroll report · moves 5", and the preview when the week is known. */
export function finishByChip(
  read: FinishByRead,
  nowMs: number,
  pack?: PackInput,
): { label: string; preview: FinishByPreview | null } {
  const today = logicalDate(nowMs);
  const head = `Finish by ${weekdayLabel(read.date, today)}: ${read.target.title}`;
  const preview = pack ? finishByPreview(pack, read.target.id, read.date) : null;
  return { label: preview ? `${head} · ${finishByShort(preview)}` : head, preview };
}
