/**
 * How long a task really took (#250): every run it was in, added up. A run's
 * minutes are shared fairly between the lanes running at each moment
 * (v_focus_share), so a task worked on in 4 runs shows the time of all 4.
 * Pure apart from the SQL string; the screens read it through useTaskTimes.
 */
import { formatMinutes } from "../plan/now";

/** Each task's focused minutes and the runs it was in, from every finished run. */
export const TASK_TIMES_SQL = `
  SELECT task_id, SUM(minutes) AS minutes, COUNT(DISTINCT session_id) AS runs
  FROM v_focus_share
  WHERE task_id IS NOT NULL
  GROUP BY task_id
  HAVING SUM(minutes) >= 0.5`;

export interface TaskTime {
  minutes: number;
  runs: number;
}

/** The rows as a map by task id, minutes rounded. */
export function readTaskTimes(
  rows: readonly { task_id: string; minutes: number; runs: number }[],
): Map<string, TaskTime> {
  return new Map(
    rows.map((row) => [row.task_id, { minutes: Math.round(row.minutes), runs: row.runs }]),
  );
}

/** "1 h 50 min · 4 runs", "25 min · 1 run"; null for no time yet. */
export function taskTimeText(time: TaskTime | undefined): string | null {
  if (!time || time.minutes < 1) return null;
  return `${formatMinutes(time.minutes)} · ${time.runs} ${time.runs === 1 ? "run" : "runs"}`;
}
