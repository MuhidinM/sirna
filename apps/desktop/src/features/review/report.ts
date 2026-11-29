/**
 * The daily job report (T-099, R-DAY-05; plan v3 "Every day must mix both
 * jobs"): at night each job that reports daily gets a 3-line draft to paste
 * to its manager. The lines are built here, from what you finished today,
 * what had run time today and is still open, and the job's next tasks in the
 * week ledger. The AI may only polish them (the REPORT touchpoint); a job
 * with nothing planned tomorrow is asked about.
 */

/** Jobs that report daily (`area_items.report_daily`), in planning order. */
export const REPORT_JOBS_SQL = `
  SELECT id, name FROM area_items
  WHERE kind = 'work' AND report_daily = 1 AND active = 1 AND deleted_at IS NULL
  ORDER BY priority_rank, name, id`;

/** Tasks finished today (?1 = start of the logical day), oldest first. */
export const REPORT_DONE_SQL = `
  SELECT id, title, area_id FROM task_items
  WHERE deleted_at IS NULL AND status = 'done' AND completed_at >= ?1 AND area_id IS NOT NULL
  ORDER BY completed_at, id`;

/** Tasks in one of today's runs (?1 = start of the day) and not finished. */
export const REPORT_PROGRESS_SQL = `
  SELECT t.id, t.title, t.area_id
  FROM task_items AS t
  JOIN (SELECT r.task_id, MIN(s.started_at) AS at FROM focus_run_tasks AS r
        JOIN focus_sessions AS s ON s.id = r.session_id
        WHERE s.kind = 'focus' AND s.started_at >= ?1
        GROUP BY r.task_id) AS ran ON ran.task_id = t.id
  WHERE t.deleted_at IS NULL AND t.status IN ('todo', 'waiting') AND t.area_id IS NOT NULL
  ORDER BY ran.at, t.id`;

/** Open tasks the week ledger places after today (?1 = today), first day first. */
export const REPORT_NEXT_SQL = `
  SELECT t.id, t.title, t.area_id, MIN(l.logical_date) AS day
  FROM ledger_slots AS l
  JOIN task_items AS t ON t.id = l.task_id
  WHERE t.deleted_at IS NULL AND t.status = 'todo' AND t.area_id IS NOT NULL
    AND l.logical_date > ?1
  GROUP BY t.id
  ORDER BY day, t.created_at, t.id`;

/**
 * Areas with an open task on a day (?1): planned or due that day, or placed
 * on it by the ledger.
 */
export const AREAS_ON_DAY_SQL = `
  SELECT DISTINCT t.area_id FROM task_items AS t
  WHERE t.deleted_at IS NULL AND t.status = 'todo' AND t.area_id IS NOT NULL
    AND (t.planned_date = ?1 OR (t.due_date = ?1 AND t.deadline_stale = 0)
         OR EXISTS (SELECT 1 FROM ledger_slots AS l
                    WHERE l.task_id = t.id AND l.logical_date = ?1))`;

export interface ReportJob {
  id: string;
  name: string;
}

export interface ReportTask {
  id: string;
  title: string;
  area_id: string | null;
}

/** Tasks a line names; more are counted ("+2 more"). */
export const REPORT_TASKS_PER_LINE = 4;

function listed(tasks: readonly ReportTask[], none: string): string {
  if (tasks.length === 0) return none;
  const shown = tasks.slice(0, REPORT_TASKS_PER_LINE).map((task) => task.title.trim());
  const more = tasks.length - shown.length;
  return more > 0 ? `${shown.join("; ")} (+${more} more)` : shown.join("; ");
}

export interface JobReport {
  job: ReportJob;
  lines: [string, string, string];
}

/**
 * A job's 3 lines: Done today, In progress, Next. A task in progress is not
 * repeated under Next.
 */
export function jobReport(
  job: ReportJob,
  done: readonly ReportTask[],
  progress: readonly ReportTask[],
  next: readonly ReportTask[],
): JobReport {
  const mine = (task: ReportTask) => task.area_id === job.id;
  const ours = { done: done.filter(mine), progress: progress.filter(mine) };
  const going = new Set(ours.progress.map((task) => task.id));
  const coming = next.filter((task) => mine(task) && !going.has(task.id));
  return {
    job,
    lines: [
      `Done today: ${listed(ours.done, "nothing finished")}`,
      `In progress: ${listed(ours.progress, "nothing open")}`,
      `Next: ${listed(coming, "nothing planned yet")}`,
    ],
  };
}

/** The report as it is copied: the 3 lines. */
export const reportText = (lines: readonly string[]) => lines.join("\n");

/** The question for a job with nothing planned tomorrow, or null when it has some. */
export function nothingTomorrow(
  job: ReportJob,
  areasTomorrow: ReadonlySet<string>,
  workday: boolean,
): string | null {
  if (!workday || areasTomorrow.has(job.id)) return null;
  return `Nothing planned for ${job.name} tomorrow. Anything to report on?`;
}
