/**
 * The Tasks page: every task in one place, to find, edit, finish, park or
 * bring back (plan §3.5 captures land here too). Pure and tested.
 */
import { parseRule, readRule, ruleText } from "../money/regulars";
import { type Op } from "../../kernel/db";
import { realDate } from "../projects/projects";
import { localToEpoch } from "../../capture/when";
import { clockOf, minuteOf, readClock } from "../plan/edit";
import { logicalDate } from "../../kernel/dates";

export type TaskView = "open" | "waiting" | "someday" | "done" | "dropped";

export const VIEWS: { view: TaskView; label: string; statuses: string[] }[] = [
  { view: "open", label: "To do", statuses: ["todo"] },
  { view: "waiting", label: "Waiting", statuses: ["waiting"] },
  { view: "someday", label: "Someday", statuses: ["someday"] },
  { view: "done", label: "Done", statuses: ["done"] },
  { view: "dropped", label: "Dropped", statuses: ["dropped", "archived"] },
];

export interface TaskListRow {
  id: string;
  title: string;
  status: string;
  notes: string | null;
  due_date: string | null;
  planned_date: string | null;
  /** "morning" / "afternoon" / "evening" (time first §1 rule 2); kept by Split. */
  planned_window: string | null;
  deadline_stale: number;
  /** Its time, if it has one (time first §1 rule 1); kept by Split on the first step. */
  due_at: number | null;
  /** When it reminds you (moves with its time in the editor). */
  remind_at?: number | null;
  /** The task it was split from, when it is a step; Split keeps its place. */
  parent_id: string | null;
  step_no: number | null;
  step_total: number | null;
  repeat_json: string | null;
  estimate_min: number | null;
  /** Where the time guess came from (T-091), and its words for a guess from your past. */
  estimate_source?: string | null;
  estimate_basis?: string | null;
  area_id: string | null;
  area_name: string | null;
  area_color: string | null;
  project_id: string | null;
  project_title: string | null;
  waiting_on: string | null;
  follow_up_date: string | null;
  completed_at: number | null;
  updated_at: number;
  /** For a dropped task: how many steps it was split into (0 when it wasn't split). */
  split_steps: number;
  /** ...and how many of those can't simply be taken back (done, or moved on). */
  split_settled: number;
}

/** "2/5" for the second of five steps of a split task; empty otherwise. */
export function stepLabel(
  stepNo: number | null | undefined,
  total: number | null | undefined,
): string {
  return stepNo && total && total > 1 ? `${stepNo}/${total}` : "";
}

/** ?1 status list as JSON; done and dropped show the last 60 days. */
export const TASKS_SQL = `
SELECT t.id, t.title, t.status, t.notes, t.due_date, t.planned_date, t.planned_window,
       t.deadline_stale, t.due_at, t.remind_at, t.parent_id,
       t.step_no, t.repeat_json, (SELECT count(*) FROM task_items AS step
                   WHERE step.parent_id = t.parent_id AND step.deleted_at IS NULL) AS step_total,
       t.estimate_min, t.estimate_source, t.estimate_basis, t.area_id,
       a.name AS area_name, a.color AS area_color, t.project_id, p.title AS project_title,
       t.waiting_on, t.follow_up_date, t.completed_at, t.updated_at,
       CASE WHEN t.status = 'dropped' THEN (SELECT count(*) FROM task_items AS s
         WHERE s.origin = 'split:' || t.id AND s.deleted_at IS NULL) ELSE 0 END AS split_steps,
       CASE WHEN t.status = 'dropped' THEN (SELECT count(*) FROM task_items AS s
         WHERE s.origin = 'split:' || t.id AND s.deleted_at IS NULL
           AND (s.status = 'done' OR s.parent_id IS NOT t.id)) ELSE 0 END AS split_settled
FROM task_items t
LEFT JOIN area_items a ON a.id = t.area_id
LEFT JOIN project_items p ON p.id = t.project_id AND p.deleted_at IS NULL
WHERE t.deleted_at IS NULL
  AND t.status IN (SELECT value FROM json_each(?1))
  AND (t.status NOT IN ('done', 'dropped', 'archived') OR t.updated_at >= ?2)
ORDER BY t.due_date IS NULL, t.due_date, t.follow_up_date, t.created_at DESC
LIMIT 500`;

/** The steps a task was split into (?1 the task), for undoing the split. */
export const SPLIT_STEPS_SQL = `
SELECT id FROM task_items
WHERE origin = 'split:' || ?1 AND parent_id = ?1 AND deleted_at IS NULL`;

/**
 * Undoing a split from the Dropped list: the task comes back and its steps go,
 * so the work isn't counted twice. Only offered while no step is done.
 */
export function undoSplitOps(row: Pick<TaskListRow, "id">, stepIds: string[], nowMs: number): Op[] {
  return [
    ...stepIds.map((id): Op => ({ op: "delete", table: "task_items", id })),
    ...statusOps(row, "todo", nowMs),
  ];
}

/** A step's later siblings (?1 parent, ?2 its number), for splitting a step. */
export const LATER_STEPS_SQL = `
SELECT id, step_no FROM task_items
WHERE parent_id = ?1 AND step_no > ?2 AND deleted_at IS NULL ORDER BY step_no`;

export const COUNTS_SQL = `
SELECT status, count(*) AS n FROM task_items
WHERE deleted_at IS NULL AND (status NOT IN ('done', 'dropped', 'archived') OR updated_at >= ?1)
GROUP BY status`;

export const KEEP_DAYS = 60;

export function viewParams(view: TaskView, nowMs: number): [string, number] {
  const statuses = VIEWS.find((v) => v.view === view)?.statuses ?? ["todo"];
  return [JSON.stringify(statuses), nowMs - KEEP_DAYS * 86_400_000];
}

/** Search in the title, notes, area, project and waiting-on; an area filter on top. */
export function filterTasks(rows: TaskListRow[], text: string, areaId: string): TaskListRow[] {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter((row) => {
    if (areaId === "none" ? row.area_id !== null : areaId && row.area_id !== areaId) return false;
    const hay = [row.title, row.notes, row.area_name, row.project_title, row.waiting_on]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return words.every((word) => hay.includes(word));
  });
}

export interface TaskDraft {
  title: string;
  status: "todo" | "waiting" | "someday" | "done";
  areaId: string;
  projectId: string;
  due: string;
  /** "14:00" on the due day; "" for none (time first §1 rule 1). */
  time: string;
  estimateHours: string;
  /** `every fri`, `monthly 1`…; "" for none (T-068). */
  repeat: string;
  waitingOn: string;
  followUp: string;
  notes: string;
}

export function taskDraftOf(row: TaskListRow): TaskDraft {
  return {
    title: row.title,
    status:
      row.status === "waiting" || row.status === "someday" || row.status === "done"
        ? row.status
        : "todo",
    areaId: row.area_id ?? "",
    projectId: row.project_id ?? "",
    due: row.due_date ?? "",
    time: row.due_at === null ? "" : clockOf(minuteOf(logicalDate(row.due_at), row.due_at)),
    estimateHours:
      row.estimate_min == null ? "" : String(Math.round((row.estimate_min / 60) * 100) / 100),
    waitingOn: row.waiting_on ?? "",
    followUp: row.follow_up_date ?? "",
    notes: row.notes ?? "",
    repeat: repeatText(row.repeat_json),
  };
}

/** The repeat in words for a form or a label; "" for none. */
export function repeatText(json: string | null | undefined): string {
  const rule = json ? readRule(json) : null;
  return rule ? ruleText(rule) : "";
}

export function checkTask(draft: TaskDraft): string | null {
  if (!draft.title.trim()) return "Give the task a name.";
  if (draft.due && !realDate(draft.due)) return "Due: pick a real date.";
  if (draft.time.trim() && !draft.due) return "Time: give it a due date too.";
  if (draft.time.trim() && readClock(draft.time) === null) return "Time: like 14:00.";
  if (draft.repeat.trim() && !parseRule(draft.repeat))
    return "Repeat: every fri, every weekday, daily, monthly 1 or monthly last.";
  if (draft.followUp && !realDate(draft.followUp)) return "Follow up: pick a real date.";
  const hours = draft.estimateHours.trim();
  if (hours) {
    const value = Number(hours);
    if (!Number.isFinite(value) || value <= 0 || value > 200)
      return "Estimate: hours from 0 to 200.";
  }
  if (draft.status === "waiting" && !draft.waitingOn.trim()) return "Waiting on whom?";
  return null;
}

const orNull = (text: string) => (text.trim() ? text.trim() : null);

/**
 * The update for an edited task. Its time is the time on the due date: a new
 * date keeps the time and moves the reminder with it (same lead); clearing
 * the time clears the reminder. A changed due date clears the planned day, so
 * the task follows the date you just typed; saving the form confirms the
 * deadline (T-050). Waiting fields only stay while waiting.
 */
export function taskEditOps(row: TaskListRow, draft: TaskDraft, nowMs: number): Op[] {
  const hours = draft.estimateHours.trim();
  const waiting = draft.status === "waiting";
  const values: Record<string, string | number | null> = {
    title: draft.title.trim(),
    status: draft.status,
    area_id: orNull(draft.areaId),
    project_id: orNull(draft.projectId),
    due_date: orNull(draft.due),
    estimate_min: hours ? Math.round(Number(hours) * 60) : null,
    waiting_on: waiting ? orNull(draft.waitingOn) : null,
    follow_up_date: waiting ? orNull(draft.followUp) : null,
    notes: orNull(draft.notes),
    deadline_stale: 0,
    repeat_json: draft.repeat.trim() ? JSON.stringify(parseRule(draft.repeat)) : null,
  };
  // A time you set here is yours: the guess and its source give way (T-091).
  if (values.estimate_min !== row.estimate_min) {
    values.estimate_source = values.estimate_min === null ? null : "typed";
    values.estimate_basis = null;
  }
  const due = orNull(draft.due);
  if (due !== row.due_date) values.planned_date = null;
  const minutes = due && draft.time.trim() ? readClock(draft.time) : null;
  const dueAt = due && minutes !== null ? localToEpoch(due, minutes) : null;
  if (dueAt !== row.due_at) {
    values.due_at = dueAt;
    const remind = row.remind_at ?? null;
    values.remind_at =
      dueAt === null
        ? null
        : row.due_at !== null && remind !== null
          ? remind + (dueAt - row.due_at)
          : dueAt;
  }
  if (draft.status !== "todo") values.started_at = null;
  // Finished stays finished on a title fix; a status change sets or clears the time.
  if (draft.status === "done" && row.status !== "done") values.completed_at = nowMs;
  if (draft.status !== "done" && row.status === "done") values.completed_at = null;
  return [{ op: "update", table: "task_items", id: row.id, values }];
}

/** Done, back to do, someday, drop or restore, in one write. */
export function statusOps(
  row: Pick<TaskListRow, "id">,
  to: "done" | "todo" | "someday" | "dropped",
  nowMs: number,
): Op[] {
  return [
    {
      op: "update",
      table: "task_items",
      id: row.id,
      values: {
        status: to,
        completed_at: to === "done" ? nowMs : null,
        ...(to === "todo" ? {} : { started_at: null }),
      },
    },
  ];
}
