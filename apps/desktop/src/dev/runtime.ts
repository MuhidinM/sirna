/**
 * Dev-only port of the focus runtime around the Machine: focus::dispatch,
 * start_for, the toasts and their buttons (checkout.rs: the check-out, keep
 * going, the next run), and the commands setup_start,
 * focus_start, focus_control, run_start and the lane commands. It runs on a
 * World the harness supplies
 * (one shared database and machine), so tests can drive it in node too.
 */
import { type Conn, first, inTransaction } from "./conn";
import {
  addOtherBlock,
  afterComplete,
  afterStart,
  applyDb,
  type Context,
  contextFor,
  contextForRun,
  contextForTarget,
  endsAt,
  type Effect,
  type Event,
  handle,
  laneFor,
  lastTarget,
  type Machine,
  newId,
  otherName,
  refreshDone,
  removeOtherBlock,
  resolveTarget,
  RUN_MIN,
  setIntent,
  type SetupTarget,
  startResult,
  stoppedNow,
} from "./focus";
import { cappedRun, nextRun } from "./run";
import { logicalDay, markParsed } from "./commands";
import { applyOps } from "./tx";
import {
  type CallOffResult,
  callOffOps,
  callOffReason,
  dayStatusSql,
  dueSoonSql,
  resumeOps,
} from "../features/plan/daymark";
import {
  answer,
  breakOverToast,
  continued,
  openTasks,
  pending,
  type Rest,
  runEndToast,
  runNumber,
  breakToast,
  runsToday,
  runTarget,
} from "./checkout";
import { KEEP_GOING_MIN, STARTER_MIN } from "./focus";

export interface Toast {
  at: number;
  title: string;
  body: string;
  buttons: { label: string; action: string }[];
  /** The run a check-out toast is about. */
  sessionId?: string | null;
  /** notify::show_tagged: a newer toast with the same tag replaces this one. */
  tag?: string;
}

export interface World {
  conn: Conn;
  machine: Machine;
  /** focus::new_id's process-wide counter. */
  nextCounter(): number;
  emit(event: string, payload: unknown): void;
  /** A toast Rust would show; the harness keeps a log of them. */
  toast(toast: Toast): void;
}

/** focus::show_toasts: the check-out when a run ended (its break in it), the next run after a break. */
function toastsFor(world: World, effects: readonly Effect[], now: number): Toast[] {
  const started = effects.find((e) => e.type === "break_started");
  const rest: Rest | null =
    started?.type === "break_started"
      ? { minutes: started.minutes, long: started.long, can_extend: started.can_extend }
      : null;
  const toasts: Toast[] = [];
  if (rest && !effects.some((e) => e.type === "run_ended"))
    toasts.push({ at: now, ...breakToast(rest) });
  for (const effect of effects) {
    if (effect.type === "run_ended") {
      const asked = pending(world.conn) === effect.id;
      const open = asked ? openTasks(world.conn, effect.id).map(([, title]) => title) : [];
      const runNo = runNumber(world.conn, effect.id, now);
      const text = runEndToast(runNo, runTarget(world.conn), open, effect.starter, rest);
      toasts.push({ at: now, ...text, sessionId: effect.id, tag: "checkout" });
    } else if (effect.type === "break_over") {
      const titles = nextRun(world.conn, now, RUN_MIN).tasks.map((task) => task.title);
      const text = breakOverToast(runsToday(world.conn, now) + 1, titles);
      toasts.push({ at: now, ...text, tag: "next-run" });
    }
  }
  return toasts;
}

/**
 * focus::dispatch: runs an event, saves, and reports what Rust would emit.
 * quiet is focus::dispatch_quiet: no check-out toast (a call-off).
 */
export function dispatch(world: World, event: Event, now: number, quiet = false): Effect[] {
  refreshDone(world.conn, world.machine);
  const effects = handle(world.machine, event, now);
  try {
    applyDb(world.conn, effects);
  } catch (error) {
    console.error("could not save the focus session:", error);
  }
  for (const toast of toastsFor(world, effects, now))
    if (!quiet || toast.tag !== "checkout") world.toast(toast);
  if (effects.some((e) => e.type === "close" && e.outcome === "completed")) {
    const capText = afterComplete(world.conn, now);
    if (capText) world.toast({ at: now, title: "Daily focus cap", body: capText, buttons: [] });
  }
  const tables = changedTables(effects);
  if (tables.length > 0) {
    world.emit("focus-changed", null);
    world.emit("data-changed", tables);
  }
  return effects;
}

/** changed_tables: what a set of effects wrote, for "data-changed". */
export function changedTables(effects: readonly Effect[]): string[] {
  const tables = new Set<string>();
  for (const effect of effects) {
    if (effect.type === "save" || effect.type === "close" || effect.type === "add_distraction")
      ["focus_sessions", "focus_run_tasks", "focus_lane_spans"].forEach((t) => tables.add(t));
    else if (
      effect.type === "span_open" ||
      effect.type === "span_close" ||
      effect.type === "lane_removed"
    )
      ["focus_run_tasks", "focus_lane_spans"].forEach((t) => tables.add(t));
    else if (effect.type === "task_done")
      ["focus_run_tasks", "task_items"].forEach((t) => tables.add(t));
    else if (effect.type === "continued")
      ["focus_sessions", "focus_run_tasks"].forEach((t) => tables.add(t));
  }
  return [...tables];
}

/** focus::start_for: a session for a block, an area with no block, or nothing. */
export function startFor(
  world: World,
  blockId: string | null,
  areaId: string | null,
  force: boolean,
  now: number,
): Effect[] {
  return startContext(world, contextForTarget(world.conn, blockId, areaId), force, now);
}

/** start_context: the hard stop, the machine, the cap. */
function startContext(world: World, context: Context, force: boolean, now: number): Effect[] {
  if (!force && stoppedNow(world.conn, now)) return [{ type: "past_hard_stop" }];
  const id = newId(now, world.nextCounter());
  const effects = dispatch(world, { type: "start", context, force, id }, now);
  if (effects.some((e) => e.type === "save" && e.session.id === id))
    afterStart(world.conn, id, now);
  return effects;
}

/**
 * The timer thread: Rust wakes at each deadline, so moving the clock from
 * `from` to `to` ticks at every session end in between, then at `to`.
 */
export function tickThrough(world: World, from: number, to: number) {
  for (let guard = 0; guard < 1000; guard++) {
    const session = world.machine.current;
    if (!session || session.paused_at !== null) break;
    const deadline = endsAt(session);
    if (deadline > to) break;
    dispatch(world, { type: "tick" }, Math.max(deadline, from));
    if (world.machine.current === session) break;
  }
  dispatch(world, { type: "tick" }, to);
  world.emit("focus-tick", null);
}

/** focus_start */
export function focusStart(
  world: World,
  args: { blockId?: unknown; force?: unknown },
  now: number,
): string {
  const block = typeof args.blockId === "string" ? args.blockId : null;
  return startResult(startFor(world, block, null, args.force === true, now));
}

/**
 * run_start: a run of tasks, the first task's lane running at once, ending
 * before the next set-time anchor inside it (focus::start_run).
 */
export function runStart(
  world: World,
  args: { taskIds?: unknown; minutes?: unknown; force?: unknown },
  now: number,
): string {
  const ids = Array.isArray(args.taskIds) ? args.taskIds.map(String) : [];
  const minutes = typeof args.minutes === "number" ? args.minutes : RUN_MIN;
  const context = contextForRun(world.conn, ids, cappedRun(world.conn, now, minutes).minutes);
  if (!context) throw "Pick at least one task for the run.";
  // "Just 10 min" and the break-over toast's [10 min]: a starter.
  context.starter = minutes === STARTER_MIN;
  return startResult(startContext(world, context, args.force === true, now));
}

/** lane_start, lane_pause, lane_done, lane_add and lane_remove. */
export function laneCommand(
  world: World,
  command: "lane_start" | "lane_pause" | "lane_done" | "lane_add" | "lane_remove",
  args: { taskId?: unknown },
  now: number,
) {
  const taskId = String(args.taskId);
  if (command === "lane_add") {
    const lane = laneFor(world.conn, taskId, 0);
    if (!lane) throw "That task is gone.";
    dispatch(world, { type: "lane_add", lane }, now);
  } else {
    dispatch(world, { type: command, task_id: taskId }, now);
  }
  return null;
}

/** focus_control */
export function focusControl(world: World, args: { action?: unknown }, now: number) {
  const action = String(args.action);
  const events: Record<string, Event> = {
    pause: { type: "pause" },
    resume: { type: "resume" },
    stop: { type: "stop" },
    distracted: { type: "distracted" },
  };
  const event = events[action];
  if (!event) throw `Unknown focus action: ${action}`;
  dispatch(world, event, now);
  return null;
}

export interface SetupStartArgs {
  intent?: unknown;
  force?: unknown;
  target?: unknown;
  /** A run from the sheet (T-087): { taskIds, minutes }. */
  run?: unknown;
}

/** setup_start with a run: the ticked tasks start; on "started" the sheet closes. */
function setupStartRun(
  world: World,
  args: SetupStartArgs,
  now: number,
): { result: string; closed: boolean } {
  const run = args.run as { taskIds?: unknown; minutes?: unknown };
  const result = runStart(world, { ...run, force: args.force }, now);
  if (result !== "started") return { result, closed: false };
  const intent = typeof args.intent === "string" ? args.intent.trim() : "";
  if (intent !== "" && setIntent(world.machine, world.conn, intent))
    world.emit("focus-changed", null);
  return { result, closed: true };
}

/**
 * setup_start: "Other…" adds its block first; then the session starts. On
 * "started" the sheet closes (`closed` is true) and the intent is saved.
 */
export function setupStart(
  world: World,
  args: SetupStartArgs,
  openedFor: string | null,
  now: number,
): { result: string; closed: boolean } {
  if (args.run && typeof args.run === "object") return setupStartRun(world, args, now);
  const target = (args.target ?? null) as SetupTarget | null;
  const name = otherName(target);
  if (target?.other !== undefined && target.other !== null && name === null)
    throw "Type what this session is for.";
  let added: string | null = null;
  if (name !== null) {
    const minutes = contextFor(world.conn, null).focus_min;
    try {
      added = inTransaction(world.conn, () =>
        addOtherBlock(world.conn, name, minutes, now, world.nextCounter()),
      );
    } catch (error) {
      throw error instanceof Error ? error.message : String(error);
    }
  }
  const [block, area] = added !== null ? [added, null] : resolveTarget(target, openedFor);
  const effects = startFor(world, block, area, args.force === true, now);
  const result = startResult(effects);
  if (result !== "started") {
    if (added !== null) removeOtherBlock(world.conn, added, now);
    return { result, closed: false };
  }
  if (added !== null) world.emit("data-changed", ["day_blocks"]);
  const intent = typeof args.intent === "string" ? args.intent.trim() : "";
  if (intent !== "" && setIntent(world.machine, world.conn, intent))
    world.emit("focus-changed", null);
  return { result, closed: true };
}

const CHECKOUT_TABLES = ["task_items", "focus_sessions", "focus_run_tasks"];

/** checkout::start_next: [Start ⏎] / [10 min]; the tasks are worked out now. */
export function startNext(world: World, minutes: number | null, now: number) {
  const ids = nextRun(world.conn, now, minutes ?? RUN_MIN).tasks.map((task) => task.id);
  if (ids.length === 0) {
    const [block, area] = lastTarget(world.conn);
    startFor(world, block, area, false, now);
    return;
  }
  runStart(world, { taskIds: ids, minutes: minutes ?? undefined }, now);
}

/** checkout::keep_going: the starter's open tasks go on for 20 minutes. */
export function keepGoing(world: World, sessionId: string, now: number) {
  const ids = openTasks(world.conn, sessionId).map(([id]) => id);
  if (ids.length === 0) return;
  const result = runStart(world, { taskIds: ids, minutes: KEEP_GOING_MIN, force: true }, now);
  if (result !== "started") return;
  continued(world.conn, sessionId, now);
  world.emit("data-changed", CHECKOUT_TABLES);
}

/**
 * A toast button, as notify::show's callback would get it. Returns
 * "open-checkout" when the sheet should open in check-out mode (Some…).
 */
export function toastAction(
  world: World,
  toast: Toast,
  action: string,
  now: number,
): "open-checkout" | undefined {
  const session = toast.sessionId ?? null;
  if (action === "extend") {
    dispatch(world, { type: "extend", id: newId(now, world.nextCounter()) }, now);
  } else if (action === "start") {
    startNext(world, null, now);
  } else if (action === "starter") {
    startNext(world, STARTER_MIN, now);
  } else if (action === "keep" && session) {
    keepGoing(world, session, now);
  } else if ((action === "checkout:all" || action === "checkout:none") && session) {
    try {
      answer(world.conn, session, action === "checkout:all" ? "all" : "none", now);
      world.emit("data-changed", CHECKOUT_TABLES);
      world.emit("focus-changed", null);
    } catch (error) {
      console.info("check-out not saved:", error);
    }
  } else if (action === "checkout:some" && session) {
    return "open-checkout";
  }
  return undefined;
}

// --- Day marks (daymark.rs) -----------------------------------------------------------

/** commands::day_call_off: the run ends, today goes off, what is due in 2 days comes back. */
export function dayCallOff(
  world: World,
  args: { reason?: unknown; rawId?: unknown },
  now: number,
): CallOffResult {
  const reason = callOffReason(args.reason);
  if (world.machine.current) dispatch(world, { type: "stop" }, now, true);
  const rawId = args.rawId === null || args.rawId === undefined ? null : Number(args.rawId);
  // daymark.rs day_context: one change set per call-off.
  const context = rawId === null ? `day:call-off:${now}` : `capture:${rawId}`;
  const [today, dayStart] = logicalDay(now);
  const [tomorrow] = logicalDay(dayStart + 25 * 60 * 60 * 1000);
  const { conn } = world;
  const result = inTransaction(conn, () => {
    const marked = first(
      conn,
      "SELECT 1 AS x FROM day_marks WHERE logical_date = ? AND deleted_at IS NULL",
      [tomorrow],
    );
    const ops = callOffOps(today, tomorrow, reason, now, marked !== undefined);
    applyOps(conn, "user", context, ops, now);
    if (rawId !== null) markParsed(conn, rawId, "day", now);
    const deadlines = conn.all(dueSoonSql, [today]) as CallOffResult["deadlines"];
    return { deadlines, tomorrow_light: ops.length > 1 };
  });
  world.emit("data-changed", rawId === null ? ["day_marks"] : ["day_marks", "core_raw_items"]);
  return result;
}

/** commands::day_resume: only while today is called off. */
export function dayResume(world: World, args: { rawId?: unknown }, now: number): null {
  const [today] = logicalDay(now);
  const { conn } = world;
  const row = first(conn, dayStatusSql, [today]);
  if (row?.stopped !== 1) throw "Today isn't called off";
  const rawId = args.rawId === null || args.rawId === undefined ? null : Number(args.rawId);
  inTransaction(conn, () => {
    applyOps(
      conn,
      "user",
      rawId === null ? `day:resume:${now}` : `capture:${rawId}`,
      resumeOps(today, now),
      now,
    );
    if (rawId !== null) markParsed(conn, rawId, "day", now);
  });
  world.emit("data-changed", rawId === null ? ["day_marks"] : ["day_marks", "core_raw_items"]);
  return null;
}
