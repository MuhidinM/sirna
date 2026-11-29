/**
 * The switch to open days (T-098, ADR 0013): one action that stops Sirna
 * planning job blocks and focus slots. Open days are the only mode (T-105):
 * the app runs the switch once on startup for anyone set up before it
 * (`ensureOpen`), and setup runs it for new people. It is final: there is no
 * mode to go back to, and an undo would only be switched again next start.
 * A day holds only what is at a set time (routine blocks, calendar events,
 * timed tasks); work comes from Up next and the week ledger. Nothing before `plan.open_since` changes,
 * so past pay per hour and streaks stay as they were.
 */
import { type Op, type Row, type SqlValue } from "../../kernel/db";
import { logicalDate } from "../../kernel/dates";

type Query = <T extends Row>(sql: string, params?: SqlValue[]) => Promise<T[]>;

export const OPEN_SINCE_KEY = "plan.open_since";

export const OPEN_SINCE_SQL = `SELECT value_json FROM core_settings WHERE key = '${OPEN_SINCE_KEY}'`;

/** What the startup switch needs: setup done, and the switch. */
export const OPEN_STATE_SQL = `SELECT key, value_json FROM core_settings
  WHERE key IN ('setup.done', '${OPEN_SINCE_KEY}')`;

/** The areas the switch puts forward (`area_items.forward`, #199). */
export const FORWARD_AREAS = ["jobhunt", "coding"] as const;

/** The stored day, or null before the switch (or for anything not a date). */
export function readOpenSince(valueJson: string | null | undefined): string | null {
  if (valueJson == null) return null;
  try {
    const value = JSON.parse(valueJson) as unknown;
    return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
  } catch {
    return null;
  }
}

export async function loadOpenSince(query: Query): Promise<string | null> {
  const [row] = await query<{ value_json: string }>(OPEN_SINCE_SQL).catch(() => []);
  return readOpenSince(row?.value_json);
}

/** The switch is due: setup is done and it hasn't run. */
export function needsSwitch(rows: readonly { key: string; value_json: string | null }[]): boolean {
  const done = rows.find((row) => row.key === "setup.done")?.value_json === "true";
  return done && !rows.some((row) => row.key === OPEN_SINCE_KEY && row.value_json !== null);
}

/** Job hours and focus slots in the routine: the switch turns them off. */
export const OPEN_ROUTINE_SQL = `
  SELECT id, kind, area_id FROM routine_blocks
  WHERE deleted_at IS NULL
    AND (kind = 'area'
      OR (kind = 'fixed' AND area_id IN (SELECT id FROM area_items WHERE kind = 'work')))
  ORDER BY id`;

/**
 * Planned job blocks and focus slots from today (?1) on that Sirna made and
 * you never touched: not edited, no focus session in them, not a timed task's
 * own block, and on today not started yet (?2 = now).
 */
export const OPEN_DAY_BLOCKS_SQL = `
  SELECT b.id
  FROM day_blocks b
  WHERE b.deleted_at IS NULL AND b.logical_date >= ?1
    AND b.source IN ('template', 'generator') AND b.user_edited_at IS NULL
    AND (b.kind = 'area'
      OR (b.kind = 'fixed' AND b.area_id IN (SELECT id FROM area_items WHERE kind = 'work')))
    AND NOT (b.logical_date = ?1 AND b.start_at <= ?2)
    AND NOT EXISTS (SELECT 1 FROM focus_sessions f WHERE f.block_id = b.id)
    AND NOT EXISTS (SELECT 1 FROM task_items t
                    WHERE t.id = b.task_id AND t.title = b.title AND t.due_at IS NOT NULL)
  ORDER BY b.logical_date, b.start_at`;

export const FORWARD_COLUMN_SQL =
  "SELECT count(*) AS n FROM pragma_table_info('area_items') WHERE name = 'forward'";

export const FORWARD_AREAS_SQL = `SELECT id, forward FROM area_items
  WHERE deleted_at IS NULL AND id IN (${FORWARD_AREAS.map((id) => `'${id}'`).join(", ")})
  ORDER BY id`;

export interface RoutineRow extends Row {
  id: string;
  kind: string;
  area_id: string | null;
}

export interface OpenRows {
  today: string;
  routine: RoutineRow[];
  blocks: { id: string }[];
  /** Null when area_items has no `forward` column (a database before 0036). */
  forward: { id: string; forward: number | null }[] | null;
}

/** The switch's writes. Pure. Deletes are soft, so the rows stay as history. */
export function openOps(rows: OpenRows): Op[] {
  const ops: Op[] = [
    {
      op: "upsert",
      table: "core_settings",
      id: OPEN_SINCE_KEY,
      values: { value_json: JSON.stringify(rows.today) },
    },
  ];
  for (const block of rows.routine) {
    ops.push({ op: "delete", table: "routine_blocks", id: block.id });
  }
  for (const block of rows.blocks) {
    ops.push({ op: "delete", table: "day_blocks", id: block.id });
  }
  for (const area of rows.forward ?? []) {
    if (area.forward === 1) continue;
    ops.push({ op: "update", table: "area_items", id: area.id, values: { forward: 1 } });
  }
  return ops;
}

/** Reads what the switch changes, as of `nowMs`. */
export async function loadOpenRows(query: Query, nowMs: number): Promise<OpenRows> {
  const today = logicalDate(nowMs);
  const [routine, blocks, column] = await Promise.all([
    query<RoutineRow>(OPEN_ROUTINE_SQL),
    query<{ id: string }>(OPEN_DAY_BLOCKS_SQL, [today, nowMs]),
    query<{ n: number }>(FORWARD_COLUMN_SQL).catch(() => []),
  ]);
  const forward =
    (column[0]?.n ?? 0) > 0
      ? await query<{ id: string; forward: number | null }>(FORWARD_AREAS_SQL)
      : null;
  return { today, routine, blocks, forward };
}

export interface OpenDeps {
  query: Query;
  transact: (actor: "user" | "system", ops: Op[], context: string) => Promise<unknown>;
}

export const OPEN_CONTEXT = "plan:open";

/**
 * Runs the switch once (as you, `plan:open`). False when days were open
 * already.
 */
export async function switchToOpen(deps: OpenDeps, nowMs: number): Promise<boolean> {
  if ((await loadOpenSince(deps.query)) !== null) return false;
  await deps.transact("user", openOps(await loadOpenRows(deps.query, nowMs)), OPEN_CONTEXT);
  return true;
}

/**
 * On startup (T-105): someone set up before open days gets the switch once,
 * with no card to answer. False when nothing was due.
 */
export async function ensureOpen(deps: OpenDeps, nowMs: number): Promise<boolean> {
  const rows = await deps.query<{ key: string; value_json: string | null }>(OPEN_STATE_SQL);
  if (!needsSwitch(rows)) return false;
  return switchToOpen(deps, nowMs);
}
