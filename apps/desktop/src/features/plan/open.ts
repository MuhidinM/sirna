/**
 * The switch to open days (T-098, ADR 0013): one undoable action that stops
 * Sirna planning job blocks and focus slots. From `plan.open_since` on, a day
 * holds only what is at a set time (routine blocks, calendar events, timed
 * tasks); work comes from Up next and the week ledger. Nothing before that
 * day changes, so past pay per hour and streaks stay as they were.
 */
import { type Op, type Row, type SqlValue } from "../../kernel/db";
import { logicalDate } from "../../kernel/dates";

type Query = <T extends Row>(sql: string, params?: SqlValue[]) => Promise<T[]>;

export const OPEN_SINCE_KEY = "plan.open_since";
/** Set when you answered the one-time card on Today ("Not yet"). */
export const OPEN_OFFER_KEY = "plan.open_offer";

export const OPEN_SINCE_SQL = `SELECT value_json FROM core_settings WHERE key = '${OPEN_SINCE_KEY}'`;

/** What Today needs for the one-time card: setup done, the switch, the answer. */
export const OPEN_CARD_SQL = `SELECT key, value_json FROM core_settings
  WHERE key IN ('setup.done', '${OPEN_SINCE_KEY}', '${OPEN_OFFER_KEY}')`;

/** The areas the switch puts forward (#199 adds the column; until then nothing). */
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

/** True when `date` is planned as an open day. */
export function isOpenOn(openSince: string | null | undefined, date: string): boolean {
  return !!openSince && date >= openSince;
}

export async function loadOpenSince(query: Query): Promise<string | null> {
  const [row] = await query<{ value_json: string }>(OPEN_SINCE_SQL).catch(() => []);
  return readOpenSince(row?.value_json);
}

/** Shows the card once: setup is done, the switch hasn't run and you didn't say Not yet. */
export function showOpenCard(rows: readonly { key: string; value_json: string | null }[]): boolean {
  const has = (key: string) => rows.some((row) => row.key === key && row.value_json !== null);
  const done = rows.find((row) => row.key === "setup.done")?.value_json === "true";
  return done && !has(OPEN_SINCE_KEY) && !has(OPEN_OFFER_KEY);
}

/** "Not yet": the card doesn't come back (Routine → Start over still switches). */
export function notYetOps(): Op[] {
  return [
    {
      op: "upsert",
      table: "core_settings",
      id: OPEN_OFFER_KEY,
      values: { value_json: JSON.stringify("later") },
    },
  ];
}

/** Job hours and focus slots in the routine: the switch turns them off. */
export const OPEN_ROUTINE_SQL = `
  SELECT id, weekday, start_min, duration_min, kind, area_id, title, active FROM routine_blocks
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
  SELECT b.id, b.logical_date, b.start_at, b.end_at, b.kind, b.area_id, b.task_id, b.project_id,
         b.title, b.source, b.status, b.light_day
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
  weekday: number;
  start_min: number;
  duration_min: number;
  kind: string;
  area_id: string | null;
  title: string;
  active: number;
}

export interface DayBlockRow extends Row {
  id: string;
  logical_date: string;
  start_at: number;
  end_at: number;
  kind: string;
  area_id: string | null;
  task_id: string | null;
  project_id: string | null;
  title: string;
  source: string;
  status: string;
  light_day: number;
}

export interface OpenRows {
  today: string;
  routine: RoutineRow[];
  blocks: DayBlockRow[];
  /** Null when area_items has no `forward` column yet. */
  forward: { id: string; forward: number | null }[] | null;
}

export interface OpenSwitch {
  ops: Op[];
  /** Puts back exactly what `ops` changed; run as the system (see `undoOpen`). */
  undo: Op[];
}

/** The switch's writes and their undo. Pure. */
export function openOps(rows: OpenRows): OpenSwitch {
  const ops: Op[] = [
    {
      op: "upsert",
      table: "core_settings",
      id: OPEN_SINCE_KEY,
      values: { value_json: JSON.stringify(rows.today) },
    },
  ];
  const undo: Op[] = [];
  for (const block of rows.routine) {
    ops.push({ op: "delete", table: "routine_blocks", id: block.id });
    undo.push({
      op: "upsert",
      table: "routine_blocks",
      id: block.id,
      values: {
        weekday: block.weekday,
        start_min: block.start_min,
        duration_min: block.duration_min,
        kind: block.kind,
        area_id: block.area_id,
        title: block.title,
        active: block.active,
      },
    });
  }
  for (const block of rows.blocks) {
    ops.push({ op: "delete", table: "day_blocks", id: block.id });
    undo.push({
      op: "upsert",
      table: "day_blocks",
      id: block.id,
      values: {
        logical_date: block.logical_date,
        start_at: block.start_at,
        end_at: block.end_at,
        kind: block.kind,
        area_id: block.area_id,
        task_id: block.task_id,
        project_id: block.project_id,
        title: block.title,
        source: block.source,
        status: block.status,
        light_day: block.light_day,
      },
    });
  }
  for (const area of rows.forward ?? []) {
    if (area.forward === 1) continue;
    ops.push({ op: "update", table: "area_items", id: area.id, values: { forward: 1 } });
    undo.push({
      op: "update",
      table: "area_items",
      id: area.id,
      values: { forward: area.forward ?? 0 },
    });
  }
  undo.push({ op: "delete", table: "core_settings", id: OPEN_SINCE_KEY });
  return { ops, undo };
}

/** Reads what the switch changes, as of `nowMs`. */
export async function loadOpenRows(query: Query, nowMs: number): Promise<OpenRows> {
  const today = logicalDate(nowMs);
  const [routine, blocks, column] = await Promise.all([
    query<RoutineRow>(OPEN_ROUTINE_SQL),
    query<DayBlockRow>(OPEN_DAY_BLOCKS_SQL, [today, nowMs]),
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
 * Runs the switch once (as you, `plan:open`). Returns its undo, or null when
 * days were open already.
 */
export async function switchToOpen(deps: OpenDeps, nowMs: number): Promise<Op[] | null> {
  if ((await loadOpenSince(deps.query)) !== null) return null;
  const { ops, undo } = openOps(await loadOpenRows(deps.query, nowMs));
  const forward = (op: Op) => op.table === "area_items";
  try {
    await deps.transact("user", ops, OPEN_CONTEXT);
  } catch (error) {
    // The column exists but the write was refused (#199 left `forward` off
    // tx.rs's allowlist): switch anyway, nothing put forward.
    if (!ops.some(forward)) throw error;
    await deps.transact(
      "user",
      ops.filter((op) => !forward(op)),
      OPEN_CONTEXT,
    );
    return undo.filter((op) => !forward(op));
  }
  return undo;
}

/**
 * The undo as it can run now: a day block already back, or one whose place
 * (same day, start and name) a live block has taken since, stays as it is.
 * Run as the system, so the blocks it puts back stay untouched planner blocks.
 */
export async function undoOpenOps(query: Query, undo: Op[]): Promise<Op[]> {
  const ids = undo.filter((op) => op.table === "day_blocks").map((op) => op.id);
  if (ids.length === 0) return undo;
  const live = await query<{ id: string; logical_date: string; start_at: number; title: string }>(
    `SELECT id, logical_date, start_at, title FROM day_blocks WHERE deleted_at IS NULL
       AND logical_date IN (SELECT DISTINCT logical_date FROM day_blocks
                            WHERE id IN (${ids.map(() => "?").join(", ")}))`,
    ids,
  );
  return undo.filter((op) => {
    if (op.table !== "day_blocks" || op.op !== "upsert") return true;
    const values = op.values as { logical_date: string; start_at: number; title: string };
    return !live.some(
      (row) =>
        row.id === op.id ||
        (row.logical_date === values.logical_date &&
          row.start_at === values.start_at &&
          row.title === values.title),
    );
  });
}

export async function undoOpen(deps: OpenDeps, undo: Op[]): Promise<void> {
  await deps.transact("system", await undoOpenOps(deps.query, undo), `${OPEN_CONTEXT}:undo`);
}
