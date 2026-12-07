/** Pure helpers for the focus set-up sheet, so they can be tested. */
import { proposeRun, type RunInfo, type RunTask } from "../features/focus/runPlan";
import { formatEstimate } from "../features/plan/now";
import { shownEstimate } from "../features/tasks/estimate";
import { HOME_TIME_ZONE } from "../kernel/dates";

export interface Kit {
  open: string[];
  minimize: string[];
  checklist: string[];
}

export interface SetupInfo {
  title: string;
  minutes: number;
  kit: Kit;
  /** Do not disturb is switched on automatically (T-029). */
  dnd: boolean;
  /** The area's cheat sheet lines (T-031). */
  notes: string[];
  /** The block the sheet was opened for, if any. */
  block_id: string | null;
  /** Today's blocks and the active areas: what else the session can be for. */
  blocks: SheetBlock[];
  areas: SheetArea[];
}

export interface SheetBlock {
  id: string;
  title: string;
  start_at: number;
  end_at: number;
  kind: string;
  area_id: string | null;
}

export interface SheetArea {
  id: string;
  name: string;
}

/** What the session is for, as Rust's `SetupTarget` takes it. */
export interface Target {
  blockId?: string;
  areaId?: string;
  other?: string;
}

/** One option in the "For" list. `value` is "run", "block:<id>", "area:<id>", "plain" or "other". */
export interface Choice {
  value: string;
  label: string;
  group: "Today" | "Areas" | "";
}

export const OTHER = "other";
export const PLAIN = "plain";
/** A run of Up next tasks (T-087): the sheet's default when opened with no block. */
export const RUN = "run";

const clockTime = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  timeZone: HOME_TIME_ZONE,
});

/** "09:00–10:30 · Job hunt", with "now" on the running block. */
export function blockLabel(block: SheetBlock, nowMs: number): string {
  const when = `${clockTime.format(block.start_at)}–${clockTime.format(block.end_at)}`;
  const running = block.start_at <= nowMs && nowMs < block.end_at;
  return `${running ? "Now" : when} · ${block.title}`;
}

/**
 * The "For" list (spec §1 rule 7): today's blocks, the areas, "Just focus"
 * (a plain session) and "Other…". The block the sheet was opened for stays
 * in the list even when it isn't today's.
 */
export function choices(info: SetupInfo, nowMs: number, run = false): Choice[] {
  const list: Choice[] = run ? [{ value: RUN, label: "A run from Up next", group: "" }] : [];
  if (info.block_id && !info.blocks.some((block) => block.id === info.block_id)) {
    list.push({ value: `block:${info.block_id}`, label: info.title, group: "Today" });
  }
  for (const block of info.blocks) {
    list.push({ value: `block:${block.id}`, label: blockLabel(block, nowMs), group: "Today" });
  }
  for (const area of info.areas) {
    list.push({ value: `area:${area.id}`, label: area.name, group: "Areas" });
  }
  list.push({ value: PLAIN, label: "Just focus", group: "" });
  list.push({ value: OTHER, label: "Other…", group: "" });
  return list;
}

/** The block running at `nowMs` (the latest-starting one when they overlap). */
export function runningBlock(blocks: SheetBlock[], nowMs: number): SheetBlock | undefined {
  return blocks
    .filter((block) => block.start_at <= nowMs && nowMs < block.end_at)
    .sort((a, b) => b.start_at - a.start_at)[0];
}

/**
 * The default choice: the block asked for, else a run when Up next has
 * tasks, else the block now, else "Just focus".
 */
export function defaultChoice(info: SetupInfo, nowMs: number, run = false): string {
  if (info.block_id) return `block:${info.block_id}`;
  if (run) return RUN;
  const now = runningBlock(info.blocks, nowMs);
  return now ? `block:${now.id}` : PLAIN;
}

/** The target to send for a choice; `other` is the typed name for "Other…". */
export function targetOf(value: string, other = ""): Target {
  if (value === OTHER) return { other: other.trim() };
  if (value.startsWith("block:")) return { blockId: value.slice("block:".length) };
  if (value.startsWith("area:")) return { areaId: value.slice("area:".length) };
  return {};
}

/** Why the sheet can't start yet, or undefined when it can. */
export function startProblem(value: string, other: string): string | undefined {
  return value === OTHER && other.trim() === "" ? "Type what this session is for." : undefined;
}

/** "Opens VS Code folder · Minimizes Telegram" — what Enter will do. */
export function actionsLine(kit: Kit, dnd = false): string {
  const parts: string[] = [];
  if (dnd) parts.push("Do not disturb on");
  if (kit.open.length > 0) parts.push(`Opens ${kit.open.map(shortName).join(", ")}`);
  if (kit.minimize.length > 0)
    parts.push(`Minimizes ${kit.minimize.map((name) => name.replace(/\.exe$/i, "")).join(", ")}`);
  return parts.join(" · ");
}

/** The last part of a path or URL, kept short. */
export function shortName(entry: string): string {
  const trimmed = entry.trim().replace(/[\\/]+$/, "");
  const url = /^https?:\/\/([^/]+)/i.exec(trimmed);
  if (url?.[1]) return url[1].replace(/^www\./, "");
  const last = trimmed.split(/[\\/]/).pop() ?? trimmed;
  return last.length > 32 ? `${last.slice(0, 31)}…` : last;
}

/** The checklist to show: the manual Do not disturb tick goes when Sirna does it. */
export function visibleChecklist(kit: Kit, dnd: boolean): string[] {
  return dnd ? kit.checklist.filter((item) => !/do not disturb/i.test(item)) : kit.checklist;
}

/** The second-tap question for a start that needs one; undefined otherwise. */
export function confirmText(result: string): string | undefined {
  if (result === "confirm") return "You're on a long break. Enter again to start anyway.";
  if (result === "confirm-stop") return "It's past your hard stop. Enter again to start anyway.";
  return undefined;
}

/** The parts of a keydown that decide whether Enter on the For list starts. */
export interface EnterKey {
  key: string;
  repeat: boolean;
  isComposing: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
}

/**
 * A select is not a text field, so Enter on it doesn't submit the form: a
 * plain, first (not held) Enter on the closed For list starts the session.
 * While the list's popup is open, WebView2 sends keys to the popup, not here.
 */
export function enterStarts(event: EnterKey): boolean {
  return (
    event.key === "Enter" &&
    !event.repeat &&
    !event.isComposing &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.metaKey
  );
}

/** A task row on the run sheet; unticked rows stay so they can be ticked again. */
export interface RunRow {
  task: RunTask;
  ticked: boolean;
}

/** The rows a run opens with: Up next's proposal, all ticked (runPlan.proposeRun). */
export function runRows(info: RunInfo): RunRow[] {
  const ids = proposeRun(info.tasks, info.minutes);
  return info.tasks.filter((task) => ids.includes(task.id)).map((task) => ({ task, ticked: true }));
}

/** The Up next tasks not on the sheet yet, in order: what "Add a task…" offers (#248). */
export function addable(rows: readonly RunRow[], info: RunInfo): RunInfo["tasks"] {
  return info.tasks.filter((task) => !rows.some((row) => row.task.id === task.id));
}

/** Adds the Up next task `id`, ticked, at the end. Unchanged when it is gone or already there. */
export function addRowById(rows: readonly RunRow[], info: RunInfo, id: string): RunRow[] {
  const task = addable(rows, info).find((one) => one.id === id);
  return task ? [...rows, { task, ticked: true }] : [...rows];
}

/** Row `index` moved up (-1) or down (+1): the first ticked row starts first. */
export function shiftRow(rows: readonly RunRow[], index: number, by: -1 | 1): RunRow[] {
  const out = [...rows];
  const to = index + by;
  if (index < 0 || index >= out.length || to < 0 || to >= out.length) return out;
  const [row] = out.splice(index, 1);
  if (row) out.splice(to, 0, row);
  return out;
}

/** + Add: the next Up next task not on the sheet joins, ticked. Unchanged when none is left. */
export function addRow(rows: readonly RunRow[], info: RunInfo): RunRow[] {
  const next = info.tasks.find((task) => !rows.some((row) => row.task.id === task.id));
  return next ? [...rows, { task: next, ticked: true }] : [...rows];
}

/**
 * The rows after Up next changed elsewhere (Can't now applied in the main
 * window, T-100): a row whose task left Up next goes; the rest keep their
 * order and ticks, with the task as Up next now has it.
 */
export function liveRows(rows: readonly RunRow[], info: RunInfo): RunRow[] {
  return rows.flatMap((row) => {
    const task = info.tasks.find((next) => next.id === row.task.id);
    return task ? [{ task, ticked: row.ticked }] : [];
  });
}

/** The ticked tasks, in order: what Enter starts. */
export const tickedIds = (rows: readonly RunRow[]) =>
  rows.filter((row) => row.ticked).map((row) => row.task.id);

/**
 * The area whose focus kit a run applies (focus::run_kit_area): the one area
 * every ticked task shares. Undefined when they span areas, one has no area,
 * or none is ticked: then the run applies no kit.
 */
export function runArea(rows: readonly RunRow[]): string | undefined {
  const areas = new Set(rows.filter((row) => row.ticked).map((row) => row.task.area_id));
  const [only] = areas;
  return areas.size === 1 && only ? only : undefined;
}

/** The run's name as the timer will show it: the first task, "+N" for the rest. */
export function runName(rows: readonly RunRow[]): string {
  const ticked = rows.filter((row) => row.ticked);
  const head = ticked[0];
  if (!head) return "Pick a task";
  return ticked.length > 1 ? `${head.task.title} +${ticked.length - 1}` : head.task.title;
}

/**
 * "Job A · ~45 min · AI guess" under a row: the time guess and where it came
 * from (T-091); a task with no estimate counts the default 30 min.
 */
export function rowMeta(task: RunTask): string {
  const shown = shownEstimate(task);
  const time = `${formatEstimate(shown.minutes)} · ${shown.note}`;
  return task.area ? `${task.area} · ${time}` : time;
}

/** Up/Down move between the rows (clamped); other keys leave the row as it is. */
export function moveRow(index: number, key: string, count: number): number {
  if (count === 0) return -1;
  if (key === "ArrowDown") return Math.min(index + 1, count - 1);
  if (key === "ArrowUp") return Math.max(index - 1, 0);
  return index;
}
