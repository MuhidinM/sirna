/**
 * "Dump everything for next week" (R-DAY-07): each line goes through the same
 * path as the capture bar. The rules read it first; a line they are unsure of
 * is saved as a note, then read by one COMMAND call (capture/smart.ts) whose
 * rows you accept. Every line is its own capture (core_raw_items first, then
 * its records), so Undo is the capture undo. Pure: the page does the writes.
 */
import { type Op } from "../../kernel/db";
import {
  type AiMode,
  accepted,
  needsAi,
  proposal,
  type Row,
  type SmartContext,
} from "../../capture/smart";
import { dayLabel, echo, toOps } from "../../capture/ops";
import { formatEstimate } from "../plan/now";
import { type Parsed } from "../../capture/parse";
import { type PastTask } from "../tasks/estimate";

/** Lines in the box, bullets and numbering dropped; blank lines skipped. */
export function dumpLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:[-*•·]|\d+[.)])\s+/, "").trim())
    .filter((line) => line.length > 0);
}

/**
 * Readings the dump saves with the rules alone. The rest (away, back, a day
 * called off, a search, afford, an idea, a focus start, a block, savings)
 * need the capture bar's own steps after saving, so they are kept as a note
 * here and the review shows them tonight.
 */
const DUMP_KINDS: ReadonlySet<Parsed["kind"]> = new Set([
  "task",
  "note",
  "feedback",
  "inbox",
  "cheat",
  "expense",
  "income",
  "loan",
  "day",
  "city",
]);

function dumpable(parsed: Parsed): boolean {
  if (parsed.kind === "day") return !parsed.callOff;
  if (parsed.kind === "transfer") return parsed.saving === undefined;
  if (parsed.kind === "money")
    return parsed.items.every(
      (item) =>
        item.kind === "expense" ||
        item.kind === "income" ||
        item.kind === "loan" ||
        (item.kind === "transfer" && item.saving === undefined),
    );
  return DUMP_KINDS.has(parsed.kind);
}

/**
 * The dump is next week's list: a task it makes is to do, so the packer
 * places it, even with no day, size or area (the bar would leave that one
 * for someday). Everything else is the capture's own ops.
 */
export function forNextWeek(ops: Op[]): Op[] {
  return ops.map((op) =>
    op.op === "insert" &&
    op.table === "task_items" &&
    op.values.status === "someday" &&
    op.values.parent_id == null
      ? { ...op, values: { ...op.values, status: "todo" } }
      : op,
  );
}

export interface DumpContext {
  nowMs: number;
  newId: () => string;
  areas: readonly { id: string; name: string }[];
  past?: readonly PastTask[];
  /** Strict mode or no AI: the rules only. */
  mode?: AiMode;
}

export type DumpRead =
  /** Saved as the rules read it. */
  | { kind: "rules"; line: string; parsed: Parsed; ops: Op[]; label: string }
  /** Saved as a note first, then read by the AI. */
  | { kind: "smart"; line: string; parsed: Parsed; note: Op[] }
  /** A reading the dump can't finish (away, an idea…): kept as a note. */
  | { kind: "kept"; line: string; parsed: Parsed; ops: Op[]; label: string };

function noteOps(line: string, parsed: Parsed, context: DumpContext): Op[] {
  const body = line.trim().replace(/\s+/g, " ");
  const note: Parsed = parsed.kind === "inbox" && parsed.body ? parsed : { kind: "inbox", body };
  return toOps(note, { nowMs: context.nowMs, newId: context.newId });
}

/**
 * What a line makes, as the review lists it: the bar's echo, except a task
 * says its title and when ("Call the bank · Tue 1 Dec · ~1h · Job A"); with
 * no day it is "this week", as the packer places it.
 */
function dumpLabel(parsed: Parsed, context: DumpContext): string {
  const said = echo(parsed, context.nowMs, undefined, undefined, { areas: [...context.areas] });
  if (parsed.kind !== "task" || parsed.waitingOn || parsed.interview) return said;
  const area = parsed.area
    ? (context.areas.find((row) => row.id === parsed.area)?.name ?? `#${parsed.area}`)
    : undefined;
  return [
    parsed.title,
    parsed.dueDate ? dayLabel(parsed.dueDate, context.nowMs) : "this week",
    parsed.estimateMin ? formatEstimate(parsed.estimateMin) : undefined,
    area,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** One line as the capture bar would read it (`parsed` is parseCapture's reading). */
export function readDumpLine(line: string, parsed: Parsed, context: DumpContext): DumpRead {
  if (needsAi(parsed, line, context.mode))
    return { kind: "smart", line, parsed, note: noteOps(line, parsed, context) };
  if (!dumpable(parsed) || (parsed.kind === "inbox" && parsed.body === ""))
    return {
      kind: "kept",
      line,
      parsed,
      ops: noteOps(line, parsed, context),
      label: `Note: ${line} · the capture bar does this one`,
    };
  const known = {
    areas: context.areas,
    ...(context.past ? { past: context.past } : {}),
  };
  return {
    kind: "rules",
    line,
    parsed,
    ops: forNextWeek(toOps(parsed, { nowMs: context.nowMs, newId: context.newId, ...known })),
    label: dumpLabel(parsed, context),
  };
}

/**
 * The AI's rows the dump can take: a row that needs a step after saving
 * (away, a call-off, a search) is left out, as the dump doesn't run them.
 */
export function dumpRows(rows: readonly Row[], context: SmartContext): Row[] {
  return rows.filter((row) => !proposal(row.item, context)?.effect);
}

/** What accepting a smart line's rows writes over its note: the bar's own ops, made to-do. */
export function smartOps(rows: Row[], context: SmartContext): { ops: Op[]; count: number } {
  const { ops, count } = accepted(dumpRows(rows, context), context);
  return { ops: forNextWeek(ops), count };
}
