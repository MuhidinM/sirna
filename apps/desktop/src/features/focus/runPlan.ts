/**
 * Runs with lanes, as people see them (T-085, T-087; R-RUN-02, R-RUN-04):
 * which Up next tasks a run proposes, the line saying where it ends, and the
 * "AI done?" reminder on a lane paused too long. Pure, so it is tested; the
 * fill is the same rule as src-tauri/src/run_plan.rs (fixtures/run_fill.json).
 */
import { HOME_TIME_ZONE } from "../../kernel/dates";

/** A run's default length (focus::RUN_MIN). */
export const RUN_MIN = 30;
/** Most tasks a run proposes (run_plan::MAX_ROWS). */
export const MAX_ROWS = 5;
/** What a task with no estimate counts for (run_plan::NO_ESTIMATE_MIN). */
export const NO_ESTIMATE_MIN = 30;
/** The starter: a short run when starting is the hard part. */
export const STARTER_MIN = 10;
/** A lane paused this long asks whether the AI is done. */
export const PAUSED_REMIND_MIN = 20;
/** A run stops this long before an anchor (run_plan::ANCHOR_LEAD_MIN). */
export const ANCHOR_LEAD_MIN = 5;
/** How many Up next tasks a run is offered from (run_plan::OFFER_ROWS). */
export const OFFER_ROWS = 20;

/** A lane as focus_status reports it (focus::LaneStatus). */
export interface LaneStatus {
  id: string;
  title: string;
  area_id: string | null;
  area: string | null;
  running: boolean;
  done: boolean;
  /** Clock minutes the lane ran, shared or not. */
  wall_min: number;
  /** Minutes since it was paused; null unless paused. */
  paused_min: number | null;
}

/** Something at a set time a run must not cross (run_plan::Anchor). */
export interface RunAnchor {
  label: string;
  at: number;
}

/** A task the run sheet offers (commands::RunTask). */
export interface RunTask {
  id: string;
  title: string;
  area_id: string | null;
  area: string | null;
  estimate_min: number | null;
  /** Where the time guess came from (T-091); absent from older callers. */
  estimate_source?: string | null;
  estimate_basis?: string | null;
}

/** What run_info returns: Up next in order and the default run's length. */
export interface RunInfo {
  minutes: number;
  ends_at: number;
  anchor: RunAnchor | null;
  tasks: RunTask[];
}

/**
 * The tasks a run of `minutes` proposes, from Up next in order: each counts
 * its estimate (none, or zero: 30 min) until the run is full, at most five.
 * A first task that fills the run on its own goes alone.
 */
export function proposeRun(
  rows: readonly { id: string; estimate_min: number | null }[],
  minutes: number,
): string[] {
  let filled = 0;
  const picked: string[] = [];
  for (const row of rows) {
    if (picked.length >= MAX_ROWS || filled >= minutes) break;
    filled +=
      row.estimate_min !== null && row.estimate_min > 0 ? row.estimate_min : NO_ESTIMATE_MIN;
    picked.push(row.id);
  }
  return picked;
}

/** run_plan::cap: ends ANCHOR_LEAD_MIN before the first anchor inside the run. */
export function capRun(
  now: number,
  minutes: number,
  anchors: readonly RunAnchor[],
): { minutes: number; ends_at: number; anchor: RunAnchor | null } {
  const full = Math.max(minutes, 1);
  const end = now + full * 60_000;
  const lead = ANCHOR_LEAD_MIN * 60_000;
  const inside = anchors
    .filter((anchor) => anchor.at > now && anchor.at - lead < end)
    .sort((a, b) => a.at - b.at)[0];
  if (!inside) return { minutes: full, ends_at: end, anchor: null };
  const stop = inside.at - lead - now >= 5 * 60_000 ? inside.at - lead : inside.at;
  const capped = Math.min(Math.max(Math.floor((stop - now) / 60_000), 1), full);
  return { minutes: capped, ends_at: now + capped * 60_000, anchor: inside };
}

const clockTime = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  timeZone: HOME_TIME_ZONE,
});

/** "30 min · ends 10:30", or "Ends 10:55 · Standup at 11:00" when an anchor cuts it short. */
export function endsLine(run: { minutes: number; ends_at: number; anchor: RunAnchor | null }) {
  if (run.anchor)
    return `Ends ${clockTime.format(run.ends_at)} · ${run.anchor.label} at ${clockTime.format(run.anchor.at)}`;
  return `${run.minutes} min · ends ${clockTime.format(run.ends_at)}`;
}

/** "Paused 22 min. AI done?" on a lane paused PAUSED_REMIND_MIN or longer. */
export function pausedNote(lane: Pick<LaneStatus, "done" | "running" | "paused_min">) {
  if (lane.done || lane.running || lane.paused_min === null) return null;
  return lane.paused_min >= PAUSED_REMIND_MIN ? `Paused ${lane.paused_min} min. AI done?` : null;
}

/** The next Up next task not already in the run, for + Add. */
export function nextToAdd(
  rows: readonly { id: string }[],
  taken: readonly string[],
): string | undefined {
  return rows.find((row) => !taken.includes(row.id))?.id;
}

/** "12 min", the lane's wall time. */
export const wallText = (lane: Pick<LaneStatus, "wall_min">) => `${lane.wall_min} min`;
