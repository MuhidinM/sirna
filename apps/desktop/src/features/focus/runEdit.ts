/**
 * Your own run (#248): Sirna proposes the next run from Up next, and you can
 * change it before Start. Reorder the tasks (the first one starts first),
 * take any out, add any open task (not only the next in Up next) and pick
 * how long it runs. Pure, so it is tested; Today's Next run card uses it.
 */
import { ANCHOR_LEAD_MIN, NO_ESTIMATE_MIN, type RunInfo, type RunTask } from "./runPlan";

/** Run lengths offered, up to what fits before the next set time. */
export const LENGTHS = [10, 25, 30, 45, 60, 90] as const;
/** The longest run offered when nothing at a set time comes first. */
export const MAX_RUN_MIN = 120;

/** Every open to-do task a run can take, newest touched first, with its area's name. */
export const OPEN_RUN_TASKS_SQL = `
  SELECT t.id, t.title, t.area_id, a.name AS area, t.estimate_min, t.estimate_source,
         t.estimate_basis
  FROM task_items AS t
  LEFT JOIN area_items AS a ON a.id = t.area_id
  WHERE t.deleted_at IS NULL AND t.status = 'todo'
  ORDER BY t.updated_at DESC, t.id
  LIMIT 300`;

/** `ids` with the one at `index` moved up (-1) or down (+1); unchanged at an end. */
export function moveTask(ids: readonly string[], index: number, by: -1 | 1): string[] {
  const out = [...ids];
  const to = index + by;
  if (index < 0 || index >= out.length || to < 0 || to >= out.length) return out;
  const [id] = out.splice(index, 1);
  if (id !== undefined) out.splice(to, 0, id);
  return out;
}

/** `ids` with `id` added at the end (once). */
export const addTask = (ids: readonly string[], id: string): string[] =>
  ids.includes(id) ? [...ids] : [...ids, id];

/** `ids` without `id`. */
export const removeTask = (ids: readonly string[], id: string): string[] =>
  ids.filter((one) => one !== id);

/** Minutes of work picked: each task's estimate, or 30 min without one. */
export function workMinutes(tasks: readonly Pick<RunTask, "estimate_min">[]): number {
  return tasks.reduce(
    (sum, task) =>
      sum +
      (task.estimate_min !== null && task.estimate_min > 0 ? task.estimate_min : NO_ESTIMATE_MIN),
    0,
  );
}

/**
 * The longest run that fits now: up to ANCHOR_LEAD_MIN before the set time
 * that cut the proposal short, else MAX_RUN_MIN.
 */
export function longestRun(info: Pick<RunInfo, "anchor">, now: number): number {
  if (!info.anchor) return MAX_RUN_MIN;
  return Math.max(1, Math.floor((info.anchor.at - ANCHOR_LEAD_MIN * 60_000 - now) / 60_000));
}

/** The lengths to offer: the usual ones that fit, and the longest that fits when it isn't one. */
export function lengthChoices(longest: number): number[] {
  const fit = LENGTHS.filter((minutes) => minutes <= longest);
  return fit.includes(longest as (typeof LENGTHS)[number]) || longest > MAX_RUN_MIN - 1
    ? fit
    : [...fit, longest];
}

/**
 * Tasks to add, matching every word typed (title or area), not already in
 * the run: Up next's order first, then the other open tasks. At most `limit`.
 */
export function findTasks(
  upNext: readonly RunTask[],
  open: readonly RunTask[],
  taken: readonly string[],
  text: string,
  limit = 8,
): RunTask[] {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  const seen = new Set(taken);
  const out: RunTask[] = [];
  for (const task of [...upNext, ...open]) {
    if (seen.has(task.id)) continue;
    seen.add(task.id);
    const hay = `${task.title} ${task.area ?? ""}`.toLowerCase();
    if (words.every((word) => hay.includes(word))) out.push(task);
    if (out.length >= limit) break;
  }
  return out;
}

/** "~75 min of work in a 30-min run", or null when it fits. */
export function fitNote(work: number, minutes: number): string | null {
  if (work <= minutes) return null;
  return `~${work} min of work in a ${minutes}-min run: the rest carries on next run.`;
}
