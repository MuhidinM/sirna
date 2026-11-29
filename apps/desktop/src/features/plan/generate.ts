/**
 * The day's set times (plan §3.3; open days, ADR 0013). Pure: it gets
 * everything it needs as input and returns the day's blocks, so it is tested
 * with fixture days and never reads the clock or the database.
 *
 * A day holds only what is at a set time; work runs from Up next and the
 * week ledger (ledger.ts), not from blocks. Replaced by open days (T-105):
 * the focus-slot fill, part-of-day blocks, neutral task blocks, fixed job
 * blocks and the default Top 3.
 *
 * 1. Copy the weekday's routine, fixed and rest blocks (and keep blocks you
 *    edited). A job's fixed block (old job hours) is never planned.
 * 2. Calendar events are fixed blocks.
 * 3. A task with a time gets its own block at that time (its estimate long,
 *    else 30 min), unless a block of its own area already covers it.
 * 4. A light day (two drained nights, or the rest day) is marked as one.
 */

export interface TemplateBlock {
  startMin: number;
  durationMin: number;
  kind: "fixed" | "routine" | "area" | "rest";
  areaId: string | null;
  title: string;
}

export interface TaskInput {
  id: string;
  title: string;
  areaId: string | null;
  /** Its whole estimate: the length of its own block. */
  estimateMin?: number | null;
  /** Minute of this day (from local midnight) it is set for; null or absent when untimed. */
  atMin?: number | null;
}

/** A timed task's block length when it has no estimate. */
export const TASK_BLOCK_MIN = 30;
/** The logical day ends at 03:00 the next morning, in minutes from local midnight. */
export const DAY_END_MIN = 27 * 60;

/** A block you edited or added; regeneration keeps it and plans around it. */
export interface KeptBlock {
  startMin: number;
  durationMin: number;
  /** The task it holds: a task block you moved isn't made again. */
  taskId?: string | null;
  /** Its title: a new block with the same title and start would clash with it. */
  title?: string;
  /**
   * Its kind: a kept routine or calendar block stands for the template block
   * or event of the same kind and title, wherever you moved it.
   */
  kind?: TemplateBlock["kind"];
  /** Its area: a timed task of that area inside it is listed there. */
  areaId?: string | null;
}

export interface PlanInput {
  date: string; // logical date
  isRestDay: boolean;
  /** The last two evening energy ratings, newest first (1 = drained). */
  recentEnergy: number[];
  template: TemplateBlock[];
  kept: KeptBlock[];
  /** Job areas: their fixed blocks (job hours from before open days) are not planned. */
  jobAreaIds?: readonly string[];
  tasks: TaskInput[];
  /** Timed events from your calendar: fixed. */
  events?: CalendarEvent[];
  /** Tasks whose own block you deleted today: not made again. */
  removedTaskIds?: string[];
  /** Other blocks you deleted today: a routine or calendar block of the same name isn't copied again. */
  removedBlocks?: RemovedBlock[];
}

export interface RemovedBlock {
  startMin: number;
  durationMin: number;
  kind: TemplateBlock["kind"];
  title: string;
}

export interface CalendarEvent {
  startMin: number;
  durationMin: number;
  title: string;
}

export interface PlannedBlock {
  startMin: number;
  durationMin: number;
  kind: TemplateBlock["kind"];
  areaId: string | null;
  taskId: string | null;
  title: string;
  /** A timed task's own block, titled with the task. */
  fromTask?: boolean;
}

export interface DayPlan {
  light: boolean;
  blocks: PlannedBlock[];
}

function overlaps(
  a: { startMin: number; durationMin: number },
  b: { startMin: number; durationMin: number },
): boolean {
  return a.startMin < b.startMin + b.durationMin && b.startMin < a.startMin + a.durationMin;
}

/**
 * The template blocks and events a kept block stands for: one each, of the
 * same kind and title, the nearest in time (the same start first). A routine
 * or calendar block you moved isn't copied again at its old time.
 */
function keptStandIns(
  kept: KeptBlock[],
  template: TemplateBlock[],
  events: CalendarEvent[],
): Set<object> {
  const candidates = [
    ...template
      .filter((block) => block.kind !== "area")
      .map((block) => ({ source: block as object, kind: block.kind, ...pick(block) })),
    ...events.map((event) => ({ source: event as object, kind: "fixed" as const, ...pick(event) })),
  ];
  const taken = new Set<object>();
  const named = kept.filter((block) => block.kind && block.kind !== "area" && block.title);
  // Blocks still at their own time pair first, so a moved twin takes the other one.
  const ordered = [
    ...named.filter((block) =>
      candidates.some((c) => same(c, block) && c.startMin === block.startMin),
    ),
    ...named.filter(
      (block) => !candidates.some((c) => same(c, block) && c.startMin === block.startMin),
    ),
  ];
  for (const block of ordered) {
    const twin = candidates
      .filter((c) => !taken.has(c.source) && same(c, block))
      .sort(
        (a, b) => Math.abs(a.startMin - block.startMin) - Math.abs(b.startMin - block.startMin),
      )[0];
    if (twin) taken.add(twin.source);
  }
  return taken;
}

function pick(block: { title: string; startMin: number }) {
  return { title: block.title, startMin: block.startMin };
}

function same(candidate: { kind: string; title: string }, kept: KeptBlock): boolean {
  return candidate.kind === kept.kind && candidate.title === kept.title;
}

export function generateDay(input: PlanInput): DayPlan {
  const light =
    input.isRestDay ||
    (input.recentEnergy.length >= 2 && input.recentEnergy.slice(0, 2).every((e) => e <= 1));
  const free = (block: { startMin: number; durationMin: number }) =>
    !input.kept.some((kept) => overlaps(kept, block));
  const removed = input.removedBlocks ?? [];
  /** A routine or calendar block you deleted today (same name, same time) isn't copied again. */
  const notRemoved = (block: { title: string; startMin: number; durationMin: number }) =>
    !removed.some(
      (gone) => gone.kind !== "area" && gone.title === block.title && overlaps(gone, block),
    );

  const events = (input.events ?? []).filter((event) => event.durationMin > 0);
  const standIns = keptStandIns(input.kept, input.template, events);
  const notMoved = (block: object) => !standIns.has(block);

  const jobs = new Set(input.jobAreaIds ?? []);
  const notJob = (block: TemplateBlock) =>
    block.kind !== "fixed" || block.areaId === null || !jobs.has(block.areaId);
  // 1. Routine, fixed and rest blocks from the template (a focus slot is never planned).
  const blocks: PlannedBlock[] = input.template
    .filter((block) => block.kind !== "area")
    .filter(notJob)
    .filter(free)
    .filter(notRemoved)
    .filter(notMoved)
    .map((block) => ({ ...block, taskId: null }));
  // 2. Calendar events are fixed blocks; a block you edited still wins.
  for (const event of events.filter(notRemoved).filter(notMoved).filter(free))
    blocks.push({ ...event, kind: "fixed", areaId: null, taskId: null });

  const keptTasks = new Set([
    ...input.kept.flatMap((kept) => (kept.taskId ? [kept.taskId] : [])),
    ...(input.removedTaskIds ?? []),
  ]);
  const lengthOf = (task: TaskInput) =>
    task.estimateMin && task.estimateMin > 0 ? task.estimateMin : TASK_BLOCK_MIN;
  /**
   * A block of the task's own area (a routine) that already covers its time:
   * the task is listed inside that block, not given a card beside it.
   */
  const hostOf = (task: TaskInput, startMin: number, durationMin: number) =>
    task.areaId === null
      ? undefined
      : [...blocks, ...input.kept.filter((kept) => !kept.taskId)].find(
          (block) =>
            block.areaId === task.areaId &&
            block.kind !== "rest" &&
            block.startMin <= startMin &&
            startMin + durationMin <= block.startMin + block.durationMin,
        );

  // 3. A task with a time gets its own block at that time.
  for (const task of input.tasks) {
    if (keptTasks.has(task.id) || task.atMin === null || task.atMin === undefined) continue;
    const startMin = task.atMin;
    // A block never runs past the end of its logical day (03:00 next morning).
    const length = Math.max(1, Math.min(lengthOf(task), DAY_END_MIN - startMin));
    if (hostOf(task, startMin, length)) continue;
    // The same title at the same minute is already there (the database allows one).
    if (blocks.some((b) => b.startMin === startMin && b.title === task.title)) continue;
    blocks.push({
      startMin,
      durationMin: length,
      kind: "area",
      areaId: task.areaId,
      taskId: task.id,
      title: task.title,
      fromTask: true,
    });
  }

  blocks.sort((a, b) => a.startMin - b.startMin);

  // A block you kept with the same title at the same minute stands in for a
  // new one (the database allows one per day, title and start).
  const keptAlready = (block: { startMin: number; title: string }) =>
    input.kept.some((kept) => kept.title === block.title && kept.startMin === block.startMin);
  return { light, blocks: blocks.filter((block) => !keptAlready(block)) };
}
