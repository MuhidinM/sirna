/**
 * The stuck check (T-103, plan v3 "Big tasks"): a task whose time left did
 * not drop over the last 2 runs that touched it gets "Stuck? [Split] [Next
 * step]" on its row, at most once every 3 days. Time left is what you last
 * told (the check-out's left_min) or the estimate less the focus time since,
 * never under the floor (left.ts), so a task that ran past its estimate twice,
 * or that you marked "same" twice, is stuck. Pure apart from the SQL.
 */
import { type Op } from "../../kernel/db";
import { shiftDate } from "../plan/carry";
import { leftFloor } from "../plan/left";
import { DEFAULT_GUESS_MIN } from "./estimate";

/** Runs that must have touched a task before it can be stuck. */
export const STUCK_RUNS = 2;
/** A task asked about is asked again only this many days later. */
export const STUCK_ASK_DAYS = 3;
export const STUCK_ASKED_KEY = "tasks.stuck_asked";

/**
 * What changed the time left of open tasks touched by STUCK_RUNS or more
 * ended runs, oldest first: each run (its end, the task's shared minutes,
 * the check-out's result) and each time left you told (left_min written).
 */
export const STUCK_EVENTS_SQL = `
  WITH touched AS (
    SELECT r.task_id
    FROM focus_run_tasks AS r
    JOIN focus_sessions AS f ON f.id = r.session_id AND f.ended_at IS NOT NULL
    JOIN task_items AS t ON t.id = r.task_id AND t.status = 'todo' AND t.deleted_at IS NULL
    GROUP BY r.task_id
    HAVING count(*) >= ${STUCK_RUNS}
  )
  SELECT 'run' AS kind, r.task_id, f.ended_at AS at, COALESCE(s.minutes, 0) AS value, r.result
  FROM focus_run_tasks AS r
  JOIN focus_sessions AS f ON f.id = r.session_id AND f.ended_at IS NOT NULL
  LEFT JOIN (SELECT session_id, task_id, SUM(minutes) AS minutes FROM v_focus_share
             GROUP BY session_id, task_id) AS s
    ON s.session_id = r.session_id AND s.task_id = r.task_id
  WHERE r.task_id IN (SELECT task_id FROM touched)
  UNION ALL
  SELECT 'told', a.entity_id, a.at, json_extract(a.after_json, '$.left_min'), NULL
  FROM core_activity AS a
  WHERE a.entity_type = 'task_items' AND a.entity_id IN (SELECT task_id FROM touched)
    AND json_extract(a.after_json, '$.left_min') IS NOT NULL
    -- Telling the same time left again still counts: left_at moves with it.
    AND (json_extract(a.before_json, '$.left_min') IS NOT json_extract(a.after_json, '$.left_min')
      OR json_extract(a.before_json, '$.left_at') IS NOT json_extract(a.after_json, '$.left_at'))
  ORDER BY 3, 1`;

export interface StuckEvent {
  kind: "run" | "told";
  task_id: string;
  at: number;
  /** A run's shared minutes, or the time left you told. */
  value: number;
  /** A run's check-out result: 'same' means nothing moved. */
  result: string | null;
}

/**
 * True when the time left after the task's last STUCK_RUNS runs is no lower
 * than just before the first of them. The events are replayed from the
 * estimate (30 min without one): a run takes its minutes off (none for a
 * "same" check-out), never under the floor; a time you told replaces it.
 */
export function isStuck(
  estimateMin: number | null,
  events: readonly Pick<StuckEvent, "kind" | "at" | "value" | "result">[],
): boolean {
  const estimate = estimateMin && estimateMin > 0 ? estimateMin : DEFAULT_GUESS_MIN;
  const floor = leftFloor({ estimateMin: estimate });
  const sorted = [...events].sort((a, b) => a.at - b.at || (a.kind === "run" ? -1 : 1));
  const runs = sorted.filter((event) => event.kind === "run");
  if (runs.length < STUCK_RUNS) return false;
  const first = runs[runs.length - STUCK_RUNS];
  let left = estimate;
  let before: number | null = null;
  for (const event of sorted) {
    if (event === first) before = left;
    if (event.kind === "told") left = Math.max(0, Number(event.value) || 0);
    else if (event.result !== "same") left = Math.max(floor, left - (Number(event.value) || 0));
  }
  return before !== null && left >= before;
}

/** The asked map's days not yet STUCK_ASK_DAYS old. */
function recent(asked: Record<string, string>, today: string): Record<string, string> {
  const since = shiftDate(today, -STUCK_ASK_DAYS);
  return Object.fromEntries(Object.entries(asked).filter(([, date]) => date > since));
}

/** The tasks to ask about today: stuck, and not asked in the last 3 days. */
export function stuckToAsk(
  tasks: readonly { id: string; estimate_min: number | null }[],
  events: readonly StuckEvent[],
  asked: Record<string, string>,
  today: string,
): Set<string> {
  const open = recent(asked, today);
  const out = new Set<string>();
  for (const task of tasks) {
    if (open[task.id]) continue;
    const mine = events.filter((event) => event.task_id === task.id);
    if (isStuck(task.estimate_min, mine)) out.add(task.id);
  }
  return out;
}

/** Any answer (Split, Next step, Not now): not asked again for 3 days. Old days are dropped. */
export function stuckAskedOps(taskId: string, asked: Record<string, string>, today: string): Op[] {
  return [
    {
      op: "upsert",
      table: "core_settings",
      id: STUCK_ASKED_KEY,
      values: { value_json: JSON.stringify({ ...recent(asked, today), [taskId]: today }) },
    },
  ];
}

/** Next step: the task's first step, with the asked mark, in one write. */
export function nextStepOps(
  taskId: string,
  step: string,
  asked: Record<string, string>,
  today: string,
): Op[] {
  const text = step.trim();
  return [
    ...(text
      ? [
          {
            op: "update",
            table: "task_items",
            id: taskId,
            values: { first_step: text },
          } satisfies Op,
        ]
      : []),
    ...stuckAskedOps(taskId, asked, today),
  ];
}
