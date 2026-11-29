/**
 * Loads what the day's set times need, makes them, and saves the day
 * (plan §3.3; open days, ADR 0013). The SQL is exported so tests run it
 * against the real schema.
 */
import { type Op, type Row, type SqlValue } from "../../kernel/db";
import { logicalDate } from "../../kernel/dates";
import { localToEpoch } from "../../capture/when";
import { AWAY_SQL, awayUntil } from "./away";
import { TASK_SHARE_SQL } from "../focus/share";
import { isoWeekday, shiftDate, weekStart } from "./carry";
import {
  type DayPlan,
  generateDay,
  type KeptBlock,
  type PlannedBlock,
  type PlanInput,
  type TaskInput,
  type TemplateBlock,
} from "./generate";

export type Query = <T extends Row>(sql: string, params?: SqlValue[]) => Promise<T[]>;

/** The logical day starts at 03:00 (rule 4). */
const DAY_START_MIN = 180;

export { isoWeekday, shiftDate, weekStart };

export const PLAN_EXISTS_SQL =
  "SELECT count(*) AS n FROM day_blocks WHERE logical_date = ? AND deleted_at IS NULL";

export const TEMPLATE_SQL = `
  SELECT start_min, duration_min, kind, area_id, title FROM routine_blocks
  WHERE weekday = ? AND active = 1 AND deleted_at IS NULL ORDER BY start_min`;

/**
 * Open tasks on a day (?1), with what is left of their estimate after focus
 * time on them: a run charges each of its tasks its fair share
 * (v_focus_share, T-084), a session from before runs its own task in full.
 * The day's set times use the timed ones; a heal uses the rest to know a
 * task is still open.
 */
export const OPEN_TASKS_SQL = `
  SELECT t.id, t.title, t.area_id, t.project_id, t.created_at, t.due_at, t.planned_window, t.planned_date,
         t.estimate_min, t.parent_id, t.step_no,
         -- A later step of a split task: planned after the steps before it.
         EXISTS (SELECT 1 FROM task_items AS before_step
                 WHERE before_step.parent_id = t.parent_id AND before_step.step_no < t.step_no
                   AND before_step.status = 'todo' AND before_step.deleted_at IS NULL) AS waits,
         -- A deadline an old carry may have written isn't urgent until confirmed.
         CASE WHEN t.deadline_stale = 1 THEN NULL ELSE t.due_date END AS due_date,
         CASE WHEN t.estimate_min IS NULL THEN NULL
              ELSE MAX(0, t.estimate_min - CAST(COALESCE(spent.minutes, 0) AS INTEGER)) END
           AS remaining_min
  FROM task_items t
  LEFT JOIN (${TASK_SHARE_SQL}) AS spent ON spent.task_id = t.id
  WHERE t.deleted_at IS NULL AND t.status = 'todo'
    -- A task moved to a later day waits for that day (T-050).
    AND (t.planned_date IS NULL OR t.planned_date <= ?)
    -- A later step waits while a step before it is blocked (T-051); steps
    -- still to do are planned in order on the calendar.
    AND NOT EXISTS (
      SELECT 1 FROM task_items AS before_step
      WHERE before_step.parent_id = t.parent_id AND before_step.step_no < t.step_no
        AND before_step.status = 'waiting' AND before_step.deleted_at IS NULL)
  ORDER BY t.created_at`;

/** Job areas: a fixed block of theirs is old job hours, never planned (ADR 0013). */
export const JOB_AREAS_SQL = "SELECT id FROM area_items WHERE kind = 'work'";

/** The tasks you pinned to a day (First tomorrow, Waiting): the ledger keeps them there. */
export const CHOSEN_TOP_SQL =
  "SELECT task_id FROM task_daily_top WHERE logical_date = ? AND chosen_by = 'user' ORDER BY position";

/**
 * Blocks a replan keeps and plans around: yours, ones you edited, and ones a
 * focus session ran in (a capture heals today's plan mid-session).
 */
export const KEPT_BLOCKS_SQL = `
  SELECT id, start_at, end_at, task_id, title, kind, area_id, project_id FROM day_blocks
  WHERE logical_date = ? AND deleted_at IS NULL
    AND (source = 'user' OR user_edited_at IS NOT NULL
      OR EXISTS (SELECT 1 FROM focus_sessions f WHERE f.block_id = day_blocks.id))`;

/**
 * Tasks whose own block you deleted on this day after touching it (user_edited_at
 * set; the planner's own clean-up skips such blocks): not made again.
 */
export const REMOVED_TASK_BLOCKS_SQL = `
  SELECT DISTINCT b.task_id FROM day_blocks b
  JOIN task_items t ON t.id = b.task_id AND t.title = b.title
  WHERE b.logical_date = ? AND b.deleted_at IS NOT NULL AND b.user_edited_at IS NOT NULL`;

/**
 * Other planner blocks you deleted on this day (the board stamps
 * user_edited_at before it deletes): the planner leaves their time empty and
 * doesn't copy a routine block of the same name again. A task's own block is
 * handled by REMOVED_TASK_BLOCKS_SQL.
 */
export const REMOVED_BLOCKS_SQL = `
  SELECT b.start_at, b.end_at, b.kind, b.title FROM day_blocks b
  WHERE b.logical_date = ? AND b.deleted_at IS NOT NULL AND b.user_edited_at IS NOT NULL
    AND b.source IN ('template', 'generator')
    AND NOT EXISTS (SELECT 1 FROM task_items t WHERE t.id = b.task_id AND t.title = b.title)`;

/**
 * Timed calendar events that overlap a logical day, given its start and end
 * (an overnight flight counts on both days). All-day ones don't take time.
 */
export const DAY_EVENTS_SQL = `SELECT summary, start_at, end_at FROM cal_occurrences
  WHERE deleted_at IS NULL AND all_day = 0 AND start_at < ? AND end_at > ? ORDER BY start_at`;
export const REST_DAY_SQL = "SELECT value_json FROM core_settings WHERE key = 'setup.answers'";

/** Energy from the last two night reviews, newest first (plan §3.7: two 1s → light day). */
export const ENERGY_SQL = `
  SELECT energy FROM day_reviews
  WHERE logical_date IN (?, ?) AND energy IS NOT NULL
  ORDER BY logical_date DESC`;

export type OpenTaskRow = {
  id: string;
  title: string;
  area_id: string | null;
  due_at: number | null;
  planned_date: string | null;
  estimate_min: number | null;
};

/**
 * An open task as the day's set times see it on `date`: timed on that day →
 * its minute; set for a later day → not on this day (undefined). A time on a
 * day already gone is forgotten; a time still to come (`nowMs`) on an
 * earlier day keeps it there, off later days (reg1-3).
 */
export function taskOnDay(task: OpenTaskRow, date: string, nowMs?: number): TaskInput | undefined {
  const base: TaskInput = {
    id: task.id,
    title: task.title,
    areaId: task.area_id,
    estimateMin: task.estimate_min,
  };
  if (task.due_at === null) return base;
  const timedDay = logicalDate(task.due_at);
  // A move to another day (planned_date) outranks the old time.
  const day = task.planned_date ?? timedDay;
  if (day === date && timedDay === date)
    return { ...base, atMin: Math.round((task.due_at - localToEpoch(date, 0)) / 60000) };
  if (day > date) return undefined;
  if (nowMs !== undefined && task.due_at > nowMs && day === timedDay) return undefined;
  return base;
}

type KeptRow = {
  id: string;
  start_at: number;
  end_at: number;
  task_id: string | null;
  title: string;
  kind: string;
  area_id?: string | null;
  light_day?: number;
};

function keptOf(block: KeptRow, minuteOf: (epochMs: number) => number): KeptBlock {
  return {
    startMin: minuteOf(block.start_at),
    durationMin: minuteOf(block.end_at) - minuteOf(block.start_at),
    taskId: block.task_id,
    title: block.title,
    kind: block.kind as TemplateBlock["kind"],
    areaId: block.area_id ?? null,
  };
}

/** A Rest block this long makes a rest day; a shorter one is just time off. */
export const REST_DAY_MIN = 6 * 60;

/**
 * What the day's set times need for `date`. `nowMs` keeps a task whose time
 * is still to come on its own day.
 */
export async function loadPlanInput(
  query: Query,
  date: string,
  nowMs?: number,
): Promise<PlanInput> {
  const dayStartMs = localToEpoch(date, 0);
  const minuteOf = (epochMs: number) => Math.round((epochMs - dayStartMs) / 60000);

  const [template, jobs, tasks, kept, answers, events, removed, removedBlocks, energy] =
    await Promise.all([
      query<{
        start_min: number;
        duration_min: number;
        kind: string;
        area_id: string | null;
        title: string;
      }>(TEMPLATE_SQL, [isoWeekday(date)]),
      query<{ id: string }>(JOB_AREAS_SQL),
      query<OpenTaskRow>(OPEN_TASKS_SQL, [date]),
      query<KeptRow>(KEPT_BLOCKS_SQL, [date]),
      query<{ value_json: string }>(REST_DAY_SQL),
      query<{ summary: string; start_at: number; end_at: number }>(DAY_EVENTS_SQL, [
        localToEpoch(shiftDate(date, 1), DAY_START_MIN),
        localToEpoch(date, DAY_START_MIN),
      ]),
      query<{ task_id: string }>(REMOVED_TASK_BLOCKS_SQL, [date]),
      query<{ start_at: number; end_at: number; kind: string; title: string }>(REMOVED_BLOCKS_SQL, [
        date,
      ]),
      query<{ energy: number }>(ENERGY_SQL, [shiftDate(date, -1), shiftDate(date, -2)]),
    ]);

  let restDay: number | undefined;
  try {
    const parsed: unknown = answers[0] ? JSON.parse(answers[0].value_json) : undefined;
    if (
      parsed &&
      typeof parsed === "object" &&
      "restDay" in parsed &&
      typeof parsed.restDay === "number"
    ) {
      restDay = parsed.restDay;
    }
  } catch {
    restDay = undefined;
  }

  return {
    date,
    // The routine decides: a day with a Rest block is a rest day (My week can
    // move or remove it). Routines from before the editor fall back to the answer.
    isRestDay: template.length
      ? template.some((block) => block.kind === "rest" && block.duration_min >= REST_DAY_MIN)
      : restDay === isoWeekday(date),
    recentEnergy: energy.map((row) => row.energy),
    template: template.map((block) => ({
      startMin: block.start_min,
      durationMin: block.duration_min,
      kind: block.kind as TemplateBlock["kind"],
      areaId: block.area_id,
      title: block.title,
    })),
    kept: kept.map((block) => keptOf(block, minuteOf)),
    jobAreaIds: jobs.map((row) => row.id),
    removedTaskIds: removed.map((row) => row.task_id),
    removedBlocks: removedBlocks.map((block) => ({
      startMin: minuteOf(block.start_at),
      durationMin: minuteOf(block.end_at) - minuteOf(block.start_at),
      kind: block.kind as TemplateBlock["kind"],
      title: block.title,
    })),
    tasks: tasks.flatMap((task) => {
      const planned = taskOnDay(task, date, nowMs);
      return planned ? [planned] : [];
    }),
    // Clipped to the logical day (03:00 to 03:00).
    events: events.map((event) => {
      const start = Math.max(minuteOf(event.start_at), DAY_START_MIN);
      const end = Math.min(minuteOf(event.end_at), DAY_START_MIN + 24 * 60);
      return { startMin: start, durationMin: Math.max(0, end - start), title: event.summary };
    }),
  };
}

/** The writes for a day's set times: one insert per block. */
export function planOps(plan: DayPlan, date: string, newId: () => string): Op[] {
  return plan.blocks.map((block) => ({
    op: "insert",
    table: "day_blocks",
    id: newId(),
    values: {
      logical_date: date,
      start_at: localToEpoch(date, block.startMin),
      end_at: localToEpoch(date, block.startMin + block.durationMin),
      kind: block.kind,
      area_id: block.areaId,
      task_id: block.taskId,
      project_id: null,
      title: block.title,
      // A task's own block is stored as a generator block with task_id set
      // (the schema has no 'task' source), so a replan remakes it from the
      // task's current time.
      source: block.kind === "area" ? "generator" : "template",
      light_day: plan.light ? 1 : 0,
    },
  }));
}

/** One plan run per date at a time in this window (React may run effects twice). */
const running = new Map<string, Promise<boolean>>();

/**
 * Makes sure a day has its set times; makes them once if not. A day already
 * planned heals itself: a timed task that has no block there (captured after
 * the day was planned, or its time changed) gets one, and a block whose task
 * is gone goes (`healDay`). Returns true when it wrote. The day is today (the
 * logical date of `nowMs`) unless `date` names another logical date, e.g. a
 * day opened in Plan → Day.
 */
export function ensureDayPlan(
  query: Query,
  transact: (ops: Op[]) => Promise<unknown>,
  nowMs: number,
  newId: () => string,
  date: string = logicalDate(nowMs),
): Promise<boolean> {
  const inFlight = running.get(date);
  if (inFlight) return inFlight.then(() => false);
  const run = planOnce(query, transact, date, newId, nowMs).finally(() => running.delete(date));
  running.set(date, run);
  return run;
}

/** True when `date` falls before the away return day (`away till mon`). */
export async function isAwayOn(query: Query, date: string): Promise<boolean> {
  const [row] = await query<{ value_json: string }>(AWAY_SQL).catch(() => []);
  return awayUntil(row?.value_json, date) !== undefined;
}

/** A day's plan blocks Sirna made and you didn't touch. */
export const STALE_BLOCKS_SQL = `SELECT id, start_at, end_at, task_id, title, kind, area_id, light_day
  FROM day_blocks WHERE logical_date = ? AND deleted_at IS NULL
  AND source IN ('template', 'generator') AND user_edited_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM focus_sessions f WHERE f.block_id = day_blocks.id)`;

/**
 * What a replan of `date` starts from: the input and the untouched blocks it
 * replaces. On today, a block already started stays as it was (time gone
 * can't be planned again; the switch keeps today's started blocks, ADR 0013)
 * and counts as kept.
 */
async function replanInput(
  query: Query,
  date: string,
  nowMs?: number,
): Promise<{ input: PlanInput; stale: KeptRow[] }> {
  const loaded = await loadPlanInput(query, date, nowMs);
  const untouched = await query<KeptRow>(STALE_BLOCKS_SQL, [date]);
  if (nowMs === undefined || date !== logicalDate(nowMs))
    return { input: loaded, stale: untouched };
  const dayStartMs = localToEpoch(date, 0);
  const minuteOf = (epochMs: number) => Math.round((epochMs - dayStartMs) / 60000);
  const started = (block: KeptRow) => block.start_at <= nowMs;
  const past = untouched.filter(started).map((block) => {
    const kept = keptOf(block, minuteOf);
    const task = loaded.tasks.find((t) => t.id === block.task_id);
    // A task's own block holds it for the day, unless its time moved since.
    const holds =
      task !== undefined &&
      block.title === task.title &&
      (task.atMin === null || task.atMin === undefined || task.atMin === kept.startMin);
    return holds ? kept : { ...kept, taskId: null };
  });
  return {
    input: { ...loaded, kept: [...loaded.kept, ...past] },
    stale: untouched.filter((block) => !started(block)),
  };
}

/**
 * After the routine or calendar changes: a day that already has a plan gets
 * its set times again from the new routine. Blocks you added, edited or
 * focused in stay; on today, blocks already started stay too. A day not yet
 * planned is left alone (Today plans it when opened).
 */
export async function replanDay(
  query: Query,
  transact: (ops: Op[]) => Promise<unknown>,
  date: string,
  newId: () => string,
  nowMs?: number,
): Promise<void> {
  const [exists] = await query<{ n: number }>(PLAN_EXISTS_SQL, [date]);
  if ((exists?.n ?? 0) === 0) return;
  const { input, stale } = await replanInput(query, date, nowMs);
  const plan = generateDay(input);
  await transact([
    ...stale.map(({ id }): Op => ({ op: "delete", table: "day_blocks", id })),
    ...planOps(plan, date, newId),
  ]);
}

/** Days from today on that have a plan. */
export const PLANNED_FROM_SQL = `
  SELECT DISTINCT logical_date FROM day_blocks
  WHERE deleted_at IS NULL AND logical_date >= ? ORDER BY logical_date`;

/**
 * After the routine changes: every day from today on that already has a plan
 * gets its set times again (`replanDay`; today keeps the blocks already started).
 */
export async function replanFromToday(
  query: Query,
  transact: (ops: Op[]) => Promise<unknown>,
  nowMs: number,
  newId: () => string,
): Promise<void> {
  const today = logicalDate(nowMs);
  const days = await query<{ logical_date: string }>(PLANNED_FROM_SQL, [today]);
  for (const { logical_date: date } of days) await replanDay(query, transact, date, newId, nowMs);
}

/** A day's live blocks that hold a task. */
export const DAY_TASK_BLOCKS_SQL = `
  SELECT task_id, start_at, title FROM day_blocks
  WHERE logical_date = ? AND deleted_at IS NULL AND task_id IS NOT NULL`;

/**
 * The timed tasks whose own block the day would get but the saved day
 * doesn't have: none at all, or one at another time. Pure; empty means the
 * day is fine, so healing a day twice writes nothing the second time.
 */
export function missingTaskBlocks(
  plan: DayPlan,
  input: PlanInput,
  existing: { task_id: string; start_at: number; title: string }[],
): string[] {
  const timed = new Map(
    input.tasks
      .filter((task) => task.atMin !== null && task.atMin !== undefined)
      .map((task) => [task.id, task]),
  );
  const at = (minutes: number) => localToEpoch(input.date, minutes);
  return plan.blocks.flatMap((block) => {
    const task = block.fromTask && block.taskId ? timed.get(block.taskId) : undefined;
    if (!task) return [];
    const has = existing.some(
      (row) =>
        row.task_id === task.id && row.title === block.title && row.start_at === at(block.startMin),
    );
    return has ? [] : [task.id];
  });
}

/**
 * A planned day heals: a block whose task changed since (finished, dropped,
 * moved, lost its time) goes, a focus slot from before open days goes, and a
 * timed task without its block gets one (a task's old untouched block at the
 * wrong time goes). Returns true when it wrote.
 */
export async function healDay(
  query: Query,
  transact: (ops: Op[]) => Promise<unknown>,
  date: string,
  newId: () => string,
  nowMs?: number,
): Promise<boolean> {
  const { input, stale } = await replanInput(query, date, nowMs);
  if (input.template.length === 0) return false;
  const orphans = orphanOps(input, stale);
  const plan = generateDay(input);
  // Energy saved after the day was planned (the night review) made it light,
  // or no longer light: the untouched blocks are made again with the new mark.
  const flipped = stale.some((block) => (block.light_day ?? 0) !== (plan.light ? 1 : 0));
  if (flipped) {
    await replanDay(query, transact, date, newId, nowMs);
    return true;
  }
  const existing = await query<{ task_id: string; start_at: number; title: string }>(
    DAY_TASK_BLOCKS_SQL,
    [date],
  );
  const missing = missingTaskBlocks(plan, input, existing);
  if (missing.length === 0) {
    if (orphans.ops.length === 0) return false;
    await transact(orphans.ops);
    return true;
  }
  const live = (await query<LiveRow>(LIVE_BLOCKS_SQL, [date])).filter(
    (row) => !orphans.dropped.has(row.id),
  );
  const quick = healOps(plan, missing, date, newId, live, stale);
  if (quick) await transact([...orphans.ops, ...quick]);
  else await replanDay(query, transact, date, newId, nowMs);
  return true;
}

/**
 * Untouched blocks the day's set times no longer hold: a task's own block
 * whose task is gone or lost its time, and a focus slot from before open
 * days. Pure; a day already in step gives nothing, so healing twice writes once.
 */
export function orphanOps(
  input: PlanInput,
  stale: { id: string; task_id: string | null; title: string; kind: string }[],
): { ops: Op[]; dropped: Set<string> } {
  const tasks = new Map(input.tasks.map((task) => [task.id, task]));
  const ops: Op[] = [];
  const dropped = new Set<string>();
  for (const block of stale) {
    if (block.kind !== "area") continue;
    const task = block.task_id ? tasks.get(block.task_id) : undefined;
    // A timed task's own block stays (`missingTaskBlocks` moves it).
    if (task && task.atMin !== null && task.atMin !== undefined && block.title === task.title)
      continue;
    ops.push({ op: "delete", table: "day_blocks", id: block.id });
    dropped.add(block.id);
  }
  return { ops, dropped };
}

/** A day's live blocks, for `healOps`. */
export const LIVE_BLOCKS_SQL = `SELECT id, start_at, end_at, kind, task_id, title, area_id, light_day
  FROM day_blocks WHERE logical_date = ? AND deleted_at IS NULL`;

type LiveRow = {
  id: string;
  start_at: number;
  end_at: number;
  kind: string;
  task_id: string | null;
  title: string;
  area_id?: string | null;
  light_day?: number;
};

/**
 * The writes that add only the missing tasks' own blocks, and remove a
 * task's old own block that Sirna made and you didn't touch. Null when a new
 * block would clash with a live one of the same name and start (a full
 * replan then plans around it).
 */
export function healOps(
  plan: DayPlan,
  missing: string[],
  date: string,
  newId: () => string,
  live: LiveRow[],
  stale: { id: string }[],
): Op[] | null {
  const untouched = new Set(stale.map((block) => block.id));
  const wanted = new Set(missing);
  const adds: PlannedBlock[] = plan.blocks.filter(
    (block) => block.fromTask && block.taskId !== null && wanted.has(block.taskId),
  );
  const replaced = live.filter(
    (row) => row.task_id !== null && wanted.has(row.task_id) && untouched.has(row.id),
  );
  const gone = new Set(replaced.map((row) => row.id));
  const clash = adds.some((block) =>
    live.some(
      (row) =>
        !gone.has(row.id) &&
        row.title === block.title &&
        row.start_at === localToEpoch(date, block.startMin),
    ),
  );
  if (clash) return null;
  return [
    ...replaced.map(({ id }): Op => ({ op: "delete", table: "day_blocks", id })),
    ...planOps({ ...plan, blocks: adds }, date, newId),
  ];
}

/** Planned days from today on (a week ahead at most), for `healPlans`. */
export const PLANNED_DAYS_SQL = `
  SELECT DISTINCT logical_date FROM day_blocks
  WHERE deleted_at IS NULL AND logical_date BETWEEN ? AND ? ORDER BY logical_date`;

/**
 * Heals every planned day from today to a week ahead (after captures, and
 * when the window opens). Returns the dates it planned again.
 */
export async function healPlans(
  query: Query,
  transact: (ops: Op[]) => Promise<unknown>,
  nowMs: number,
  newId: () => string,
): Promise<string[]> {
  const today = logicalDate(nowMs);
  const days = await query<{ logical_date: string }>(PLANNED_DAYS_SQL, [
    today,
    shiftDate(today, 7),
  ]);
  // Each day's heal reads the same rows (the routine, open tasks): they are
  // read once until something is written.
  const memo = memoQuery(query);
  const write = (ops: Op[]) => {
    memo.clear();
    return transact(ops);
  };
  const healed: string[] = [];
  for (const { logical_date: date } of days) {
    if (await ensureDayPlan(memo.query, write, nowMs, newId, date)) healed.push(date);
  }
  return healed;
}

/**
 * `query` with each answer kept by its SQL and parameters until `clear` (a
 * write). Callers get their own copy of the list.
 */
export function memoQuery(query: Query): { query: Query; clear: () => void } {
  const seen = new Map<string, Promise<Row[]>>();
  const cached: Query = <T extends Row>(sql: string, params: SqlValue[] = []) => {
    const key = JSON.stringify([sql, params]);
    let answer = seen.get(key);
    if (!answer) {
      answer = query<Row>(sql, params);
      seen.set(key, answer);
      // A failed read is tried again next time.
      answer.catch(() => seen.delete(key));
    }
    return answer.then((rows) => rows.map((row) => ({ ...row })) as T[]);
  };
  return { query: cached, clear: () => seen.clear() };
}

async function planOnce(
  query: Query,
  transact: (ops: Op[]) => Promise<unknown>,
  date: string,
  newId: () => string,
  nowMs: number,
): Promise<boolean> {
  // Away days get no plan, and a plan made before stays as it was (plan
  // §3.11): you come back to a fresh plan, not one made while you were gone.
  if (await isAwayOn(query, date)) return false;
  const [exists] = await query<{ n: number }>(PLAN_EXISTS_SQL, [date]);
  // A day already gone stays as it was.
  if ((exists?.n ?? 0) > 0)
    return date < logicalDate(nowMs) ? false : healDay(query, transact, date, newId, nowMs);
  const input = await loadPlanInput(query, date, nowMs);
  if (input.template.length === 0) return false; // no routine yet (setup not done)
  await transact(planOps(generateDay(input), date, newId));
  return true;
}
