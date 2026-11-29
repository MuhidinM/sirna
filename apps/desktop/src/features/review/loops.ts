/**
 * Open loops at night (T-099, R-DAY-05; plan v3 "Things you didn't ask about"
 * #4): paused lanes, unfinished run tasks, follow-ups due and lanes that
 * waited on an AI, each with [First tomorrow]. The list is open_loops.sql,
 * shared with the tray's count; this file pins a task as tomorrow's first.
 */
import { type Op } from "../../kernel/db";
import { todayParams } from "../tasks/today";
import openLoopsSql from "./queries/open_loops.sql?raw";

export { openLoopsSql };

export type LoopKind = "agent" | "paused" | "unfinished" | "waiting";

export interface OpenLoop extends Record<string, string | number | null> {
  id: string;
  title: string;
  area_id: string | null;
  kind: LoopKind;
}

/** What each kind says after the title. */
export const LOOP_LABEL: Record<LoopKind, string> = {
  agent: "paused a while · AI done?",
  paused: "paused",
  unfinished: "unfinished",
  waiting: "follow-up due",
};

/** open_loops.sql's parameters: logical date, its start, now. */
export function loopsParams(nowMs: number): [string, number, number] {
  const [date, start] = todayParams(nowMs);
  return [date, start, nowMs];
}

/** A day's pins (task_daily_top), in place order. */
export const DAY_TOP_SQL = `SELECT id, position, task_id, chosen_by FROM task_daily_top
  WHERE logical_date = ? ORDER BY position`;

export interface TopPin {
  id: string;
  position: number;
  task_id: string;
  chosen_by: string;
}

/** Places a day has for pins (task_daily_top.position 1–3). */
const PLACES = 3;

/**
 * Pins `taskId` as `date`'s first task (chosen by you): it takes place 1 and
 * the pins after it move down one; a fourth falls off. A task already pinned
 * that day moves up to first. `undo` puts every place back, valid while the
 * pins are still `after` (the task ids in place order once this is applied).
 */
export function firstOnOps(
  date: string,
  top: readonly TopPin[],
  taskId: string,
): { ops: Op[]; undo: Op[]; after: string[] } {
  const sorted = [...top].sort((a, b) => a.position - b.position);
  if (sorted[0]?.task_id === taskId && sorted[0].position === 1)
    return { ops: [], undo: [], after: sorted.map((row) => row.task_id) };
  const order = [
    { task_id: taskId, chosen_by: "user" },
    ...sorted.filter((row) => row.task_id !== taskId),
  ].slice(0, PLACES);
  const ops: Op[] = [];
  const undo: Op[] = [];
  for (let position = 1; position <= PLACES; position += 1) {
    const id = `${date}:${position}`;
    const had = sorted.find((row) => row.position === position);
    const want = order[position - 1];
    if (!want) {
      if (had) {
        ops.push({ op: "delete", table: "task_daily_top", id: had.id });
        undo.push({
          op: "insert",
          table: "task_daily_top",
          id: had.id,
          values: {
            logical_date: date,
            position,
            task_id: had.task_id,
            chosen_by: had.chosen_by,
          },
        });
      }
      continue;
    }
    if (had) {
      if (had.task_id === want.task_id && had.chosen_by === want.chosen_by) continue;
      ops.push({
        op: "update",
        table: "task_daily_top",
        id: had.id,
        values: { task_id: want.task_id, chosen_by: want.chosen_by },
      });
      undo.push({
        op: "update",
        table: "task_daily_top",
        id: had.id,
        values: { task_id: had.task_id, chosen_by: had.chosen_by },
      });
    } else {
      ops.push({
        op: "insert",
        table: "task_daily_top",
        id,
        values: { logical_date: date, position, task_id: want.task_id, chosen_by: want.chosen_by },
      });
      undo.push({ op: "delete", table: "task_daily_top", id });
    }
  }
  return { ops, undo, after: order.map((row) => row.task_id) };
}

/**
 * Takes `taskId`'s pin off `date`: the pins after it move up one place. For
 * an Undo after other pins have moved the places since.
 */
export function unpinOps(date: string, top: readonly TopPin[], taskId: string): Op[] {
  const sorted = [...top].sort((a, b) => a.position - b.position);
  if (!sorted.some((row) => row.task_id === taskId)) return [];
  const order = sorted.filter((row) => row.task_id !== taskId);
  const ops: Op[] = [];
  for (let position = 1; position <= PLACES; position += 1) {
    const had = sorted.find((row) => row.position === position);
    const want = order[position - 1];
    if (!want) {
      if (had) ops.push({ op: "delete", table: "task_daily_top", id: had.id });
    } else if (!had) {
      ops.push({
        op: "insert",
        table: "task_daily_top",
        id: `${date}:${position}`,
        values: { logical_date: date, position, task_id: want.task_id, chosen_by: want.chosen_by },
      });
    } else if (had.task_id !== want.task_id || had.chosen_by !== want.chosen_by) {
      ops.push({
        op: "update",
        table: "task_daily_top",
        id: had.id,
        values: { task_id: want.task_id, chosen_by: want.chosen_by },
      });
    }
  }
  return ops;
}

/**
 * Undo of a First tomorrow: the exact undo while the pins are as that pin
 * left them (`after`), so a pin it pushed off comes back; once another pin
 * has moved the places, just that task's pin comes off and the rest move up.
 */
export function undoFirstOps(
  date: string,
  top: readonly TopPin[],
  taskId: string,
  after: readonly string[],
  exact: readonly Op[],
): Op[] {
  const now = [...top].sort((a, b) => a.position - b.position).map((row) => row.task_id);
  if (now.length === after.length && now.every((id, i) => id === after[i])) return [...exact];
  return unpinOps(date, top, taskId);
}

/**
 * A waiting follow-up put first tomorrow goes back to to-do, or Up next and
 * Tomorrow starts with (both to-do only) would never show its pin. The undo
 * sets it waiting again.
 */
export function wakeOps(loop: Pick<OpenLoop, "id" | "kind">): { ops: Op[]; undo: Op[] } {
  if (loop.kind !== "waiting") return { ops: [], undo: [] };
  return {
    ops: [{ op: "update", table: "task_items", id: loop.id, values: { status: "todo" } }],
    undo: [{ op: "update", table: "task_items", id: loop.id, values: { status: "waiting" } }],
  };
}

/**
 * Tomorrow's start (?1 = tomorrow), best first: its pins in place order, then
 * the ledger's ink for it, finish-by and deadlines first, then oldest. The
 * night review shows the first ("Tomorrow starts with: …") and Swap cycles
 * through the next three.
 */
export const TOMORROW_START_SQL = `
  SELECT id, title FROM (
    SELECT t.id, t.title, 0 AS src, p.position AS k1, NULL AS k2, t.created_at
    FROM task_daily_top AS p
    JOIN task_items AS t ON t.id = p.task_id
    WHERE p.logical_date = ?1 AND t.deleted_at IS NULL AND t.status = 'todo'
    UNION ALL
    SELECT t.id, t.title, 1 AS src,
           CASE WHEN COALESCE(t.finish_by, CASE WHEN t.deadline_stale = 0 THEN t.due_date END)
                     IS NULL THEN 1 ELSE 0 END AS k1,
           COALESCE(t.finish_by, CASE WHEN t.deadline_stale = 0 THEN t.due_date END) AS k2,
           t.created_at
    FROM ledger_slots AS l
    JOIN task_items AS t ON t.id = l.task_id
    WHERE l.logical_date = ?1 AND l.ink = 1 AND t.deleted_at IS NULL AND t.status = 'todo'
      AND t.id NOT IN (SELECT task_id FROM task_daily_top WHERE logical_date = ?1)
  )
  ORDER BY src, k1, k2, created_at, id
  LIMIT 4`;

/** Swap: the next of the choices, back to the first after the last. */
export const swapIndex = (index: number, count: number) => (count > 0 ? (index + 1) % count : 0);
