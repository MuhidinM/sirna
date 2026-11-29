/**
 * Dev-only port of src-tauri/src/checkout.rs (T-088): the pending check-out,
 * its answers under one undo context per answer, `checkout:<session>:<at>`, the runs today,
 * and the words and buttons of the run-end and break-over toasts.
 */
import { type Conn, first, inTransaction } from "./conn";
import { logicalDay } from "./commands";
import { applyOps, type Op, undoContext } from "./tx";
import { KEEP_GOING_MIN, type TaskAnswer, titlesLine } from "../features/focus/checkout";

const MINUTE_MS = 60_000;
/** checkout::RUN_COUNTS_FROM_MIN */
export const RUN_COUNTS_FROM_MIN = 10;
/** checkout::DEFAULT_GOOD_HOURS */
export const DEFAULT_GOOD_HOURS = 4;

/** context: the run and when it was answered, so a second answer never replays the first. */
export const checkoutContext = (sessionId: string, checkedOutAt: number) =>
  `checkout:${sessionId}:${checkedOutAt}`;

/** open_tasks: a run's tasks not done nor deleted, in lane order. */
export function openTasks(conn: Conn, sessionId: string): [string, string][] {
  return conn
    .all(
      `SELECT r.task_id, t.title FROM focus_run_tasks AS r
       JOIN task_items AS t ON t.id = r.task_id
       WHERE r.session_id = ? AND t.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM v_run_done AS d WHERE d.session_id = r.session_id AND d.task_id = r.task_id)
       ORDER BY r.position`,
      [sessionId],
    )
    .map((row) => [String(row.task_id), String(row.title)]);
}

function pendingAll(conn: Conn): string[] {
  return conn
    .all(
      `SELECT s.id FROM focus_sessions AS s
       WHERE s.kind = 'focus' AND s.ended_at IS NOT NULL AND s.checked_out_at IS NULL
         AND EXISTS (SELECT 1 FROM focus_run_tasks AS r JOIN task_items AS t ON t.id = r.task_id
                     WHERE r.session_id = s.id AND t.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM v_run_done AS d WHERE d.session_id = r.session_id AND d.task_id = r.task_id))
       ORDER BY s.ended_at DESC, s.id DESC`,
    )
    .map((row) => String(row.id));
}

/** pending: the newest unanswered check-out. */
export const pending = (conn: Conn): string | undefined => pendingAll(conn)[0];

function expireExcept(conn: Conn, keep: string | undefined, at: number) {
  for (const id of pendingAll(conn)) {
    if (id === keep) continue;
    conn.run(
      `UPDATE focus_run_tasks SET result = 'unknown'
       WHERE session_id = ? AND result IS NULL
         AND NOT EXISTS (SELECT 1 FROM v_run_done AS d
                     WHERE d.session_id = focus_run_tasks.session_id AND d.task_id = focus_run_tasks.task_id)`,
      [id],
    );
    conn.run("UPDATE focus_sessions SET checked_out_at = ?, checkout = 'unknown' WHERE id = ?", [
      at,
      id,
    ]);
  }
}

/** on_close: all done → 'live'; else pending, older pending ones → 'unknown'. */
export function onClose(conn: Conn, sessionId: string, at: number) {
  const isRun = first(
    conn,
    `SELECT 1 AS yes FROM focus_sessions AS s JOIN focus_run_tasks AS r ON r.session_id = s.id
     WHERE s.id = ? AND s.kind = 'focus' AND s.checked_out_at IS NULL LIMIT 1`,
    [sessionId],
  );
  if (!isRun) return;
  if (openTasks(conn, sessionId).length === 0) {
    conn.run("UPDATE focus_sessions SET checked_out_at = ?, checkout = 'live' WHERE id = ?", [
      at,
      sessionId,
    ]);
    return;
  }
  expireExcept(conn, sessionId, at);
}

/** continued: "+5 min" or "Keep going" carried the open tasks on. */
export function continued(conn: Conn, sessionId: string, at: number) {
  conn.run(
    `UPDATE focus_run_tasks SET result = 'open'
     WHERE session_id = ? AND result IS NULL
       AND NOT EXISTS (SELECT 1 FROM v_run_done AS d
                     WHERE d.session_id = focus_run_tasks.session_id AND d.task_id = focus_run_tasks.task_id)`,
    [sessionId],
  );
  conn.run(
    `UPDATE focus_sessions SET checked_out_at = ?, checkout = 'continued'
     WHERE id = ? AND kind = 'focus' AND checked_out_at IS NULL`,
    [at, sessionId],
  );
}

export type Answer = "all" | "none" | { some: TaskAnswer[] };

/** answer: one undo context; throws when the run is gone, going or answered. */
export function answer(conn: Conn, sessionId: string, how: Answer, now: number) {
  const row = first(
    conn,
    `SELECT checked_out_at FROM focus_sessions
     WHERE id = ? AND kind = 'focus' AND ended_at IS NOT NULL`,
    [sessionId],
  );
  if (!row) throw "That run is gone or still going.";
  if (row.checked_out_at !== null) throw "That run is already checked out.";
  const ops: Op[] = [];
  const results: [string, string, string | null][] = [];
  for (const [taskId] of openTasks(conn, sessionId)) {
    const told: TaskAnswer | undefined =
      how === "all"
        ? { taskId, done: true }
        : how === "none"
          ? undefined
          : how.some.find((a) => a.taskId === taskId);
    const values: Record<string, string | number> = {};
    let result = how === "none" ? "same" : "open";
    let nextStep: string | null = null;
    if (told?.done) {
      values.status = "done";
      values.completed_at = now;
      result = "done";
    } else if (told) {
      if (told.leftMin !== undefined) {
        values.left_min = Math.max(told.leftMin, 0);
        values.left_at = now;
      }
      const step = told.nextStep?.trim() ?? "";
      if (step !== "") {
        values.first_step = step;
        nextStep = step;
      }
    }
    if (Object.keys(values).length > 0)
      ops.push({ op: "update", table: "task_items", id: taskId, values });
    results.push([taskId, result, nextStep]);
  }
  const kind = typeof how === "string" ? how : "some";
  inTransaction(conn, () => {
    if (ops.length > 0) applyOps(conn, "user", checkoutContext(sessionId, now), ops, now);
    for (const [taskId, result, nextStep] of results)
      conn.run(
        "UPDATE focus_run_tasks SET result = ?, next_step = ? WHERE session_id = ? AND task_id = ?",
        [result, nextStep, sessionId, taskId],
      );
    conn.run("UPDATE focus_sessions SET checked_out_at = ?, checkout = ? WHERE id = ?", [
      now,
      kind,
      sessionId,
    ]);
  });
}

/** undo: takes a check-out back; pending again when it is the newest unanswered. */
export function undo(conn: Conn, sessionId: string, now: number) {
  const row = first(conn, "SELECT checkout, checked_out_at FROM focus_sessions WHERE id = ?", [
    sessionId,
  ]);
  if (
    !row ||
    !["all", "some", "none"].includes(String(row.checkout)) ||
    row.checked_out_at === null
  )
    throw "That run has no check-out to undo.";
  const at = Number(row.checked_out_at);
  inTransaction(conn, () => {
    undoContext(conn, "user", checkoutContext(sessionId, at), now);
    conn.run(
      `UPDATE focus_run_tasks SET result = NULL, next_step = NULL
       WHERE session_id = ? AND (result IN ('open', 'same')
         OR (result = 'done' AND NOT EXISTS (SELECT 1 FROM v_run_done AS d
                     WHERE d.session_id = focus_run_tasks.session_id AND d.task_id = focus_run_tasks.task_id)))`,
      [sessionId],
    );
    conn.run("UPDATE focus_sessions SET checked_out_at = NULL, checkout = NULL WHERE id = ?", [
      sessionId,
    ]);
    expireExcept(conn, pending(conn), now);
  });
}

/** checkout::COUNTED_RUN: a session `s` that counts as a run (the last ? is the minimum in ms). */
const COUNTED_RUN = `s.kind = 'focus' AND s.run_of IS NULL AND s.ended_at IS NOT NULL
  AND s.ended_at - s.started_at - s.paused_ms >= ?
  AND EXISTS (SELECT 1 FROM focus_run_tasks AS r WHERE r.session_id = s.id)`;

/** runs_today: ended runs with tasks (not "+5 min") of at least RUN_COUNTS_FROM_MIN focus minutes. */
export function runsToday(conn: Conn, now: number): number {
  const [, dayStart] = logicalDay(now);
  return Number(
    first(
      conn,
      `SELECT count(*) AS n FROM focus_sessions AS s WHERE s.started_at >= ? AND ${COUNTED_RUN}`,
      [dayStart, RUN_COUNTS_FROM_MIN * MINUTE_MS],
    )?.n ?? 0,
  );
}

/** run_number: an ended run's "Run N", or null when it does not count. */
export function runNumber(conn: Conn, sessionId: string, now: number): number | null {
  const row = first(
    conn,
    `SELECT 1 AS ok FROM focus_sessions AS s WHERE s.id = ? AND ${COUNTED_RUN}`,
    [sessionId, RUN_COUNTS_FROM_MIN * MINUTE_MS],
  );
  return row ? runsToday(conn, now) : null;
}

/** run_target: day.good_hours × 2, 8 by default. */
export function runTarget(conn: Conn): number {
  const row = first(conn, "SELECT value_json FROM core_settings WHERE key = 'day.good_hours'");
  const hours = Number(String(row?.value_json ?? "").replace(/"/g, ""));
  const good = Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_GOOD_HOURS;
  return Math.max(Math.round(good * 2), 1);
}

/** info: what the sheet shows of a run's check-out. */
export function checkoutInfo(conn: Conn, sessionId: string) {
  const run = first(
    conn,
    `SELECT started_at, ended_at, paused_ms, checked_out_at FROM focus_sessions
     WHERE id = ? AND kind = 'focus' AND ended_at IS NOT NULL`,
    [sessionId],
  );
  if (!run) return null;
  const started = Number(run.started_at);
  const tasks = conn
    .all(
      `SELECT t.id, t.title, a.name, t.estimate_min, COALESCE(r.effort_min, 0) AS effort, t.first_step,
              COALESCE(t.left_min, t.estimate_min) AS base,
              (SELECT COALESCE(SUM(v.minutes), 0) FROM v_focus_share AS v
               WHERE v.task_id = t.id AND v.session_id != r.session_id AND v.started_at < ?
                 AND (t.left_at IS NULL OR v.started_at >= t.left_at)) AS before
       FROM focus_run_tasks AS r
       JOIN task_items AS t ON t.id = r.task_id
       LEFT JOIN area_items AS a ON a.id = t.area_id
       WHERE r.session_id = ? AND t.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM v_run_done AS d WHERE d.session_id = r.session_id AND d.task_id = r.task_id)
       ORDER BY r.position`,
      [started, sessionId],
    )
    .map((row) => ({
      id: String(row.id),
      title: String(row.title),
      area: row.name === null ? null : String(row.name),
      estimate_min: row.estimate_min === null ? null : Number(row.estimate_min),
      effort_min: Math.round(Number(row.effort)),
      previous_left_min:
        row.base === null ? null : Math.max(Number(row.base) - Math.round(Number(row.before)), 0),
      first_step: row.first_step === null ? null : String(row.first_step),
    }));
  return {
    session_id: sessionId,
    ended_at: Number(run.ended_at),
    minutes: Math.floor(
      Math.max(Number(run.ended_at) - started - Number(run.paused_ms), 0) / MINUTE_MS,
    ),
    pending: run.checked_out_at === null && tasks.length > 0,
    tasks,
  };
}

/** commands::checkout_sheet_at */
export function checkoutSheet(conn: Conn, asked: string | null) {
  const id = asked ?? pending(conn);
  return { mode: asked !== null, info: id === undefined ? null : checkoutInfo(conn, id) };
}

export interface Rest {
  minutes: number;
  long: boolean;
  can_extend: boolean;
}

export interface ToastText {
  title: string;
  body: string;
  buttons: { label: string; action: string }[];
}

function restLine(rest: Rest | null): string | null {
  if (!rest) return null;
  return rest.long
    ? `Long break · ${rest.minutes} min: walk around, rest your eyes.`
    : `Break · ${rest.minutes} min: stand up, drink water.`;
}

const extendButtons = (rest: Rest | null) =>
  rest?.can_extend ? [{ label: "+5 min, once", action: "extend" }] : [];

/** run_end_toast; `runNo` is null for a run too short to count. */
export function runEndToast(
  runNo: number | null,
  target: number,
  open: readonly string[],
  starter: boolean,
  rest: Rest | null,
): ToastText {
  const restText = restLine(rest);
  if (open.length === 0)
    return {
      title: runNo === null ? "Run done" : `Run ${runNo} done · ${runNo} of ${target}`,
      body: restText ?? "Every task in it is done.",
      buttons: extendButtons(rest),
    };
  const answers = [
    { label: "All done", action: "checkout:all" },
    { label: "Some…", action: "checkout:some" },
    { label: "None", action: "checkout:none" },
  ];
  const tasks = titlesLine(open);
  if (starter)
    return {
      title: `Keep going +${KEEP_GOING_MIN}?`,
      body: `10 min in · ${tasks}`,
      buttons: [{ label: "Yes ⏎", action: "keep" }, ...answers],
    };
  const run = runNo === null ? tasks : `Run ${runNo} of ${target} · ${tasks}`;
  return {
    title: "What got finished?",
    body: restText ? `${run}. ${restText}` : run,
    buttons: [...answers, ...extendButtons(rest)],
  };
}

/** break_toast: after a session with no run tasks, the break and "+5 min, once". */
export function breakToast(rest: Rest): ToastText {
  return rest.long
    ? {
        title: `Long break · ${rest.minutes} min`,
        body: "Four sessions done. Walk around, drink water, rest your eyes.",
        buttons: extendButtons(rest),
      }
    : {
        title: `Break · ${rest.minutes} min`,
        body: "Stand up, drink water, look away from the screen.",
        buttons: extendButtons(rest),
      };
}

/** break_over_toast */
export function breakOverToast(nextNo: number, titles: readonly string[]): ToastText {
  const buttons = [
    { label: "Start ⏎", action: "start" },
    { label: "10 min", action: "starter" },
    { label: "Later", action: "later" },
  ];
  if (titles.length === 0) return { title: "Break over", body: `Start run ${nextNo}?`, buttons };
  return { title: `Run ${nextNo}: ${titlesLine(titles)}`, body: "Break over.", buttons };
}
