/**
 * The end-of-run check-out (T-088, R-RUN-05), as the sheet and Today show
 * it: which open task gets a "time left", the auto guess and its chips, and
 * what the sheet sends back. Pure, so it is tested; Rust stores the answer
 * (src-tauri/src/checkout.rs) under one undo context, `checkout:<session>`.
 */

/** A task gets a "time left" only when its estimate is over this. */
export const LEFT_FROM_MIN = 60;
/** An open task never shows less time left than this (plan: fixes bug 2). */
export const LEFT_FLOOR_MIN = 10;
/** What "Keep going" adds after a 10-minute starter (focus::KEEP_GOING_MIN). */
export const KEEP_GOING_MIN = 20;

/** An open task of a run (checkout::InfoTask). */
export interface CheckoutTask {
  id: string;
  title: string;
  area: string | null;
  estimate_min: number | null;
  /** Its share of this run, whole minutes. */
  effort_min: number;
  /** Time left before this run: the last time left (or the estimate) less effort since. */
  previous_left_min: number | null;
  first_step: string | null;
}

/** A run's check-out (checkout::Info). */
export interface CheckoutInfo {
  session_id: string;
  ended_at: number;
  minutes: number;
  pending: boolean;
  tasks: CheckoutTask[];
}

/** What checkout_info returns: `mode` when the sheet was opened for it ("Some…"). */
export interface CheckoutSheet {
  mode: boolean;
  info: CheckoutInfo | null;
}

/**
 * The time left the check-out fills in: the previous time left less this
 * run's effort, but never under a quarter of it (one run rarely finishes
 * three quarters of a big task) and never under LEFT_FLOOR_MIN.
 */
export function autoLeft(previous: number, effort: number): number {
  return Math.max(previous - effort, Math.round(previous * 0.25), LEFT_FLOOR_MIN);
}

export type LeftChip = "half" | "auto" | "same" | "more";

/** The chips under the time left, in order: −half · auto · same · +50%. */
export const LEFT_CHIPS: readonly { chip: LeftChip; label: string }[] = [
  { chip: "half", label: "−half" },
  { chip: "auto", label: "auto" },
  { chip: "same", label: "same" },
  { chip: "more", label: "+50%" },
];

/** The minutes a chip stands for, from the time left before the run. */
export function leftFor(chip: LeftChip, previous: number, effort: number): number {
  switch (chip) {
    case "half":
      return Math.max(Math.round(previous / 2), LEFT_FLOOR_MIN);
    case "auto":
      return autoLeft(previous, effort);
    case "same":
      return Math.max(previous, LEFT_FLOOR_MIN);
    case "more":
      return Math.max(Math.round(previous * 1.5), LEFT_FLOOR_MIN);
  }
}

/** The time left before the run: the stored one, else the estimate. */
export const previousLeft = (task: CheckoutTask) =>
  task.previous_left_min ?? task.estimate_min ?? LEFT_FLOOR_MIN;

/** A task on the check-out sheet. */
export interface CheckoutRow {
  task: CheckoutTask;
  done: boolean;
  chip: LeftChip;
  nextStep: string;
}

/** The sheet's rows: nothing ticked, "auto" chosen, the next step pre-filled. */
export function checkoutRows(info: CheckoutInfo): CheckoutRow[] {
  return info.tasks.map((task) => ({
    task,
    done: false,
    chip: "auto",
    nextStep: task.first_step ?? "",
  }));
}

/**
 * The one row that asks for time left: the first unticked task with an
 * estimate over LEFT_FROM_MIN. At most one per check-out.
 */
export function leftRowId(rows: readonly CheckoutRow[]): string | undefined {
  return rows.find((row) => !row.done && (row.task.estimate_min ?? 0) > LEFT_FROM_MIN)?.task.id;
}

/** "~1 h 30 min left" for a row's time left. */
export function leftText(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `~${rest} min left`;
  return rest === 0 ? `~${hours} h left` : `~${hours} h ${rest} min left`;
}

/** One task's answer, as checkout_answer takes it (checkout::TaskAnswer). */
export interface TaskAnswer {
  taskId: string;
  done: boolean;
  leftMin?: number;
  nextStep?: string;
}

/**
 * What Enter on the sheet sends: "all" when every row is ticked, else
 * "some" with each row; the time left only for the one row that asks, the
 * next step only when it was changed.
 */
export function checkoutAnswer(rows: readonly CheckoutRow[]): {
  answer: "all" | "some";
  tasks: TaskAnswer[];
} {
  const leftId = leftRowId(rows);
  const tasks = rows.map((row): TaskAnswer => {
    const answer: TaskAnswer = { taskId: row.task.id, done: row.done };
    if (row.done) return answer;
    if (row.task.id === leftId)
      answer.leftMin = leftFor(row.chip, previousLeft(row.task), row.task.effort_min);
    const step = row.nextStep.trim();
    if (step !== (row.task.first_step ?? "").trim()) answer.nextStep = step;
    return answer;
  });
  return { answer: rows.every((row) => row.done) ? "all" : "some", tasks };
}

/** "Login bug, Invoice export +2": at most three titles (checkout::titles_line). */
export function titlesLine(titles: readonly string[]): string {
  const shown = titles.slice(0, 3);
  const more = titles.length - shown.length;
  return more > 0 ? `${shown.join(", ")} +${more}` : shown.join(", ");
}

/** "Last run · 25 min · Login bug, Invoice export": the pending card's line. */
export function pendingLine(info: {
  minutes: number;
  tasks: readonly { title: string }[];
}): string {
  return `Last run · ${info.minutes} min · ${titlesLine(info.tasks.map((task) => task.title))}`;
}

/**
 * The newest pending check-out's open tasks, one row each (checkout::pending):
 * an ended run, not checked out, with a task still open. Today's card.
 */
export const PENDING_CHECKOUT_SQL = `
  WITH p AS (
    SELECT s.id, s.ended_at, s.started_at, s.paused_ms FROM focus_sessions AS s
    WHERE s.kind = 'focus' AND s.ended_at IS NOT NULL AND s.checked_out_at IS NULL
      AND EXISTS (SELECT 1 FROM focus_run_tasks AS r JOIN task_items AS t ON t.id = r.task_id
                  WHERE r.session_id = s.id AND t.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM v_run_done AS d WHERE d.session_id = r.session_id AND d.task_id = r.task_id))
    ORDER BY s.ended_at DESC, s.id DESC LIMIT 1)
  SELECT p.id AS session_id, p.ended_at,
         MAX(0, (p.ended_at - p.started_at - p.paused_ms) / 60000) AS minutes,
         t.id AS task_id, t.title
  FROM p JOIN focus_run_tasks AS r ON r.session_id = p.id
  JOIN task_items AS t ON t.id = r.task_id
  WHERE t.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM v_run_done AS d WHERE d.session_id = r.session_id AND d.task_id = r.task_id)
  ORDER BY r.position`;

/** The latest check-out you answered since ?1 (the day's start): Today's undo. */
export const LAST_CHECKOUT_SQL = `
  SELECT id AS session_id, checkout FROM focus_sessions
  WHERE kind = 'focus' AND checkout IN ('all', 'some', 'none') AND checked_out_at >= ?
  ORDER BY checked_out_at DESC, id DESC LIMIT 1`;

/** The pending card from PENDING_CHECKOUT_SQL's rows; undefined with none. */
export function pendingCard(
  rows: readonly { session_id: string; minutes: number; task_id: string; title: string }[],
): { sessionId: string; line: string } | undefined {
  const [head] = rows;
  if (!head) return undefined;
  return {
    sessionId: head.session_id,
    line: pendingLine({ minutes: head.minutes, tasks: rows.map((row) => ({ title: row.title })) }),
  };
}

/** "Checked out: all done" for the undo line. */
export function answeredText(checkout: string): string {
  if (checkout === "all") return "Last run checked out: all done";
  if (checkout === "none") return "Last run checked out: no progress";
  return "Last run checked out";
}
