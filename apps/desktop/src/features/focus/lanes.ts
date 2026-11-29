/**
 * The lane controls the widget, Today and the tray share (T-085): ▶ ⏸ ✓ on a
 * lane, untick to take it out, and + Add for the next Up next task.
 */
import { invoke } from "@tauri-apps/api/core";

import { query } from "../../kernel/db";
import { upNextParams, upNextSql } from "../tasks/upNext";
import { nextToAdd, type LaneStatus, OFFER_ROWS } from "./runPlan";

export type LaneCommand = "lane_start" | "lane_pause" | "lane_done" | "lane_remove";

export const laneCommand = (command: LaneCommand, taskId: string) => invoke(command, { taskId });

/** ▶ on a paused lane, ⏸ on a running one. */
export const toggleLane = (lane: Pick<LaneStatus, "id" | "running">) =>
  laneCommand(lane.running ? "lane_pause" : "lane_start", lane.id);

/** + Add: the next Up next task not in the run joins it. False when there is none. */
export async function addNextLane(lanes: readonly { id: string }[], now: number) {
  const rows = await query<{ id: string }>(upNextSql, upNextParams(now, OFFER_ROWS));
  const id = nextToAdd(
    rows,
    lanes.map((lane) => lane.id),
  );
  if (id === undefined) return false;
  await invoke("lane_add", { taskId: id });
  return true;
}
