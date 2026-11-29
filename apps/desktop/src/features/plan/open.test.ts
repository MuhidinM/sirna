import { type DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { logicalDate } from "../../kernel/dates";
import { type Op, type Row, type SqlValue } from "../../kernel/db";
import { openTestDb } from "../../test/sqlite";
import { ensureDayPlan } from "./dayplan";
import {
  isOpenOn,
  loadOpenRows,
  notYetOps,
  OPEN_CONTEXT,
  OPEN_SINCE_KEY,
  openOps,
  readOpenSince,
  showOpenCard,
  switchToOpen,
  undoOpen,
  undoOpenOps,
} from "./open";
import { DEFAULT_ANSWERS } from "./routine";
import { openSetupOps, setupOps } from "./setup";

/** Monday 30 Nov 2026, 10:00 in Addis. */
const NOW = Date.parse("2026-11-30T10:00:00+03:00");
const TODAY = "2026-11-30";
const at = (date: string, hhmm: string) => Date.parse(`${date}T${hhmm}:00+03:00`);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

const ID_COLUMN: Record<string, string> = { core_settings: "key" };

/**
 * Applies ops the way tx.rs does: deletes are soft where the table has
 * deleted_at (core_settings rows go), an upsert revives a soft-deleted row,
 * and a change by the user stamps user_edited_at on day_blocks.
 */
function apply(db: DatabaseSync, actor: string, ops: Op[]) {
  for (const op of ops) {
    const idColumn = ID_COLUMN[op.table] ?? "id";
    const soft = op.table !== "core_settings" && op.table !== "task_daily_top";
    if (op.op === "delete") {
      if (soft) db.prepare(`UPDATE ${op.table} SET deleted_at = 99 WHERE id = ?`).run(op.id);
      else db.prepare(`DELETE FROM ${op.table} WHERE ${idColumn} = ?`).run(op.id);
      continue;
    }
    const values: Record<string, SqlValue> = { ...op.values };
    const exists = db.prepare(`SELECT 1 FROM ${op.table} WHERE ${idColumn} = ?`).get(op.id);
    if (op.op === "update" || (op.op === "upsert" && exists)) {
      if (op.op === "upsert" && soft) values.deleted_at = null;
      if (op.table === "day_blocks" && actor === "user") values.user_edited_at = 99;
      const sets = Object.keys(values)
        .map((key) => `${key} = ?`)
        .join(", ");
      db.prepare(`UPDATE ${op.table} SET ${sets} WHERE ${idColumn} = ?`).run(
        ...(Object.values(values) as never[]),
        op.id,
      );
      continue;
    }
    const stamps =
      op.table === "core_settings" ? { updated_at: 0 } : { created_at: 0, updated_at: 0 };
    const all = { [idColumn]: op.id, ...values, ...stamps };
    const keys = Object.keys(all);
    db.prepare(
      `INSERT INTO ${op.table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`,
    ).run(...(Object.values(all) as never[]));
  }
}

function harness() {
  const db = openTestDb();
  const query = <T extends Row>(sql: string, params: SqlValue[] = []) =>
    Promise.resolve(db.prepare(sql).all(...(params as never[])) as T[]);
  const contexts: string[] = [];
  const transact = (actor: "user" | "system", ops: Op[], context: string) => {
    contexts.push(context);
    apply(db, actor, ops);
    return Promise.resolve();
  };
  let n = 0;
  const newId = () => `r${++n}`;
  // The old setup: Job A 08–12, Job B 13–17 on workdays, focus slots, Quran, gym…
  apply(
    db,
    "user",
    setupOps(
      { ...DEFAULT_ANSWERS, clockStyle: "western", targetsHours: {} },
      [],
      DEFAULT_ANSWERS.activeAreas,
      newId,
    ),
  );
  return { db, query, transact, contexts, deps: { query, transact } };
}

function block(
  db: DatabaseSync,
  id: string,
  date: string,
  from: string,
  to: string,
  values: {
    kind?: string;
    area?: string | null;
    task?: string;
    title?: string;
    edited?: boolean;
  } = {},
) {
  db.prepare(
    `INSERT INTO day_blocks (id, logical_date, start_at, end_at, kind, area_id, task_id, title, source, user_edited_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'generator', ?, 0, 0)`,
  ).run(
    id,
    date,
    at(date, from),
    at(date, to),
    values.kind ?? "area",
    values.area === undefined ? "coding" : values.area,
    values.task ?? null,
    values.title ?? id,
    values.edited ? 5 : null,
  );
}

/** Every routine and day block as stored, but the update stamp. */
function snapshot(db: DatabaseSync) {
  return {
    routine: db
      .prepare(
        "SELECT id, weekday, start_min, duration_min, kind, area_id, title, active, deleted_at FROM routine_blocks ORDER BY id",
      )
      .all(),
    days: db
      .prepare(
        "SELECT id, logical_date, start_at, end_at, kind, area_id, task_id, project_id, title, source, status, light_day, user_edited_at, deleted_at FROM day_blocks ORDER BY id",
      )
      .all(),
    settings: db.prepare("SELECT key, value_json FROM core_settings ORDER BY key").all(),
  };
}

function seedDays(db: DatabaseSync) {
  // Yesterday: before the switch, never touched.
  block(db, "past", "2026-11-29", "13:00", "14:00");
  // Today: one already started, one still to come, a job block still to come.
  block(db, "started", TODAY, "09:30", "10:30");
  block(db, "later", TODAY, "15:00", "16:00");
  block(db, "jobLater", TODAY, "13:00", "17:00", { kind: "fixed", area: "jobb", title: "Job B" });
  // Tomorrow: a job block, an edited slot, one with a session, a timed task's own block.
  block(db, "job", "2026-12-01", "08:00", "12:00", { kind: "fixed", area: "joba", title: "Job A" });
  block(db, "edited", "2026-12-01", "18:00", "19:00", { edited: true });
  block(db, "focused", "2026-12-01", "19:00", "20:00");
  db.prepare(
    "INSERT INTO focus_sessions (id, block_id, kind, started_at, planned_min) VALUES ('f1', 'focused', 'focus', ?, 25)",
  ).run(at("2026-12-01", "19:00"));
  db.prepare(
    "INSERT INTO task_items (id, title, due_at, created_at, updated_at) VALUES ('call', 'Call bank', ?, 0, 0)",
  ).run(at("2026-12-01", "14:00"));
  block(db, "timed", "2026-12-01", "14:00", "14:30", {
    area: null,
    task: "call",
    title: "Call bank",
  });
  // A routine block on the day (Quran): an anchor, it stays.
  block(db, "quran", "2026-12-01", "06:00", "06:20", { kind: "routine", area: "quran" });
}

describe("the switch to open days (T-098)", () => {
  it("is today's logical date: at 02:30 it is still the day before", () => {
    vi.setSystemTime(Date.parse("2026-12-01T02:30:00+03:00"));
    expect(logicalDate(Date.now())).toBe(TODAY);
  });

  it("turns off job hours and focus slots, keeps the routine's set times", async () => {
    const { db, query } = harness();
    const rows = await loadOpenRows(query, NOW);
    const kinds = new Set(rows.routine.map((r) => `${r.kind}:${r.area_id ?? ""}`));
    expect([...kinds].sort()).toEqual(["area:", "fixed:joba", "fixed:jobb"]);
    const { ops } = openOps(rows);
    apply(db, "user", ops);
    const left = db
      .prepare(
        "SELECT DISTINCT kind, title FROM routine_blocks WHERE deleted_at IS NULL ORDER BY kind, title",
      )
      .all()
      .map((r) => `${r.kind} ${r.title}`);
    expect(left).toEqual([
      "rest Rest day",
      "routine Check email",
      "routine Gym",
      "routine Night review",
      "routine Quran",
    ]);
    expect(
      readOpenSince(
        (
          db.prepare("SELECT value_json FROM core_settings WHERE key = ?").get(OPEN_SINCE_KEY) as {
            value_json: string;
          }
        ).value_json,
      ),
    ).toBe(TODAY);
  });

  it("removes untouched job blocks and slots from now on, nothing before or touched", async () => {
    const { db, query } = harness();
    seedDays(db);
    const { ops } = openOps(await loadOpenRows(query, NOW));
    const removed = ops.filter((op) => op.table === "day_blocks").map((op) => op.id);
    expect(removed.sort()).toEqual(["job", "jobLater", "later"]);
  });

  it("puts everything back exactly on undo", async () => {
    const { db, deps, contexts } = harness();
    seedDays(db);
    const before = snapshot(db);
    const undo = await switchToOpen(deps, NOW);
    expect(undo).not.toBeNull();
    expect(snapshot(db)).not.toEqual(before);
    await undoOpen(deps, undo ?? []);
    expect(snapshot(db)).toEqual(before);
    expect(contexts).toEqual([OPEN_CONTEXT, `${OPEN_CONTEXT}:undo`]);
  });

  it("keeps today's started slot through the heal after it, and undo restores all", async () => {
    const { db, query, transact, deps } = harness();
    seedDays(db);
    db.prepare(
      "INSERT INTO task_items (id, title, area_id, estimate_min, created_at, updated_at) VALUES ('fix', 'Fix login', 'coding', 60, 0, 0)",
    ).run();
    // A focus slot holding a task, started at 09:30, still on at 10:00.
    db.prepare(
      "UPDATE day_blocks SET task_id = 'fix', title = 'Coding: Fix login' WHERE id = 'started'",
    ).run();
    const before = snapshot(db);
    const write = (ops: Op[]) => transact("system", ops, "day-plan");
    let n = 0;
    const newId = () => `h${++n}`;
    const undo = (await switchToOpen(deps, NOW)) ?? [];
    // Today's card plans the day again right after the switch.
    await ensureDayPlan(query, write, NOW, newId);
    const started = db.prepare("SELECT deleted_at FROM day_blocks WHERE id = 'started'").get() as {
      deleted_at: number | null;
    };
    expect(started.deleted_at).toBeNull();
    await undoOpen(deps, undo);
    expect(snapshot(db)).toEqual(before);
  });

  it("runs once: a second switch does nothing", async () => {
    const { deps, contexts } = harness();
    expect(await switchToOpen(deps, NOW)).not.toBeNull();
    expect(await switchToOpen(deps, NOW + 60_000)).toBeNull();
    expect(contexts).toEqual([OPEN_CONTEXT]);
  });

  it("puts jobhunt and coding forward only once area_items has the column (#199)", async () => {
    const { db, query } = harness();
    expect((await loadOpenRows(query, NOW)).forward).toBeNull();
    db.exec("ALTER TABLE area_items ADD COLUMN forward INTEGER NOT NULL DEFAULT 0");
    db.prepare("UPDATE area_items SET forward = 1 WHERE id = 'coding'").run();
    const { ops, undo } = openOps(await loadOpenRows(query, NOW));
    expect(ops.filter((op) => op.table === "area_items")).toEqual([
      { op: "update", table: "area_items", id: "jobhunt", values: { forward: 1 } },
    ]);
    expect(undo).toContainEqual({
      op: "update",
      table: "area_items",
      id: "jobhunt",
      values: { forward: 0 },
    });
  });

  it("switches without putting areas forward when that write is refused", async () => {
    const { db, query, contexts } = harness();
    db.exec("ALTER TABLE area_items ADD COLUMN forward INTEGER NOT NULL DEFAULT 0");
    const transact = (actor: "user" | "system", ops: Op[], context: string) => {
      contexts.push(context);
      if (ops.some((op) => op.table === "area_items"))
        return Promise.reject(new Error("column not writable: area_items.forward"));
      apply(db, actor, ops);
      return Promise.resolve();
    };
    const undo = await switchToOpen({ query, transact }, NOW);
    expect(undo?.some((op) => op.table === "area_items")).toBe(false);
    expect(await loadOpenRows(query, NOW + 1)).toMatchObject({ routine: [] });
    expect(contexts).toEqual([OPEN_CONTEXT, OPEN_CONTEXT]);
  });

  it("doesn't bring a block back onto a place a live block has taken since", async () => {
    const { db, query, deps } = harness();
    seedDays(db);
    const undo = (await switchToOpen(deps, NOW)) ?? [];
    block(db, "new", "2026-12-01", "08:00", "12:00", {
      kind: "fixed",
      area: "joba",
      title: "Job A",
    });
    const kept = await undoOpenOps(query, undo);
    expect(kept.some((op) => op.id === "job")).toBe(false);
    expect(kept.some((op) => op.id === "later")).toBe(true);
  });

  it("plans an open day with set times only, and a day before the switch as before", async () => {
    const { db, query, transact } = harness();
    const write = (ops: Op[]) => transact("system", ops, "day-plan");
    let n = 0;
    const newId = () => `d${++n}`;
    // The day before the switch was planned the old way.
    await ensureDayPlan(query, write, at("2026-11-27", "05:00"), newId, "2026-11-27");
    const old = db
      .prepare("SELECT kind, area_id FROM day_blocks WHERE logical_date = '2026-11-27'")
      .all() as { kind: string; area_id: string | null }[];
    expect(old.some((b) => b.kind === "fixed" && b.area_id === "joba")).toBe(true);
    expect(old.some((b) => b.kind === "area")).toBe(true);

    await switchToOpen({ query, transact }, NOW);
    // A timed task and a part-of-day task on an open day.
    db.prepare(
      "INSERT INTO task_items (id, title, due_at, estimate_min, created_at, updated_at) VALUES ('t1', 'Dentist', ?, 60, 0, 0)",
    ).run(at("2026-12-01", "15:00"));
    db.prepare(
      "INSERT INTO task_items (id, title, area_id, planned_date, planned_window, estimate_min, created_at, updated_at) VALUES ('t2', 'Write report', 'joba', '2026-12-01', 'morning', 60, 0, 0)",
    ).run();
    db.prepare(
      "INSERT INTO task_items (id, title, estimate_min, created_at, updated_at) VALUES ('t3', 'Loose task', 45, 0, 0)",
    ).run();
    db.prepare(
      "INSERT INTO cal_occurrences (id, ical_uid, summary, start_at, end_at, local_date, all_day, created_at, updated_at) VALUES ('e1', 'u1', 'Call with Sara', ?, ?, '2026-12-01', 0, 0, 0)",
    ).run(at("2026-12-01", "11:00"), at("2026-12-01", "11:30"));
    await ensureDayPlan(query, write, NOW, newId, "2026-12-01");
    const open = db
      .prepare(
        "SELECT kind, title FROM day_blocks WHERE logical_date = '2026-12-01' AND deleted_at IS NULL ORDER BY start_at, kind DESC",
      )
      .all()
      .map((b) => `${b.kind} ${b.title}`);
    expect(open).toEqual([
      "routine Quran",
      "routine Check email",
      "fixed Call with Sara",
      "routine Check email",
      "area Dentist",
      "routine Night review",
    ]);
    // The day before is as it was.
    expect(
      db.prepare("SELECT kind, area_id FROM day_blocks WHERE logical_date = '2026-11-27'").all(),
    ).toEqual(old);
  });
});

describe("setup on one screen, saved (T-098)", () => {
  it("saves on the real schema, switches once, and plans set times only", async () => {
    const db = openTestDb();
    const query = <T extends Row>(sql: string, params: SqlValue[] = []) =>
      Promise.resolve(db.prepare(sql).all(...(params as never[])) as T[]);
    const transact = (actor: "user" | "system", ops: Op[]) => {
      apply(db, actor, ops);
      return Promise.resolve();
    };
    let n = 0;
    const newId = () => `s${++n}`;
    const areaIds = (db.prepare("SELECT id FROM area_items").all() as { id: string }[]).map(
      (row) => row.id,
    );
    apply(
      db,
      "user",
      openSetupOps(
        {
          wake: "06:00",
          review: "21:00",
          goodHours: 4,
          jobs: [{ areaId: "joba", name: "Acme", reportDaily: true }],
          city: "addis",
          pushMode: "strict",
          activeAreas: DEFAULT_ANSWERS.activeAreas,
        },
        [],
        ["joba", "jobb"],
        areaIds,
        newId,
      ),
    );
    expect(await switchToOpen({ query, transact }, NOW)).not.toBeNull();
    expect(await switchToOpen({ query, transact }, NOW)).toBeNull();
    await ensureDayPlan(query, (ops) => transact("system", ops), NOW, newId, "2026-12-01");
    const kinds = db
      .prepare(
        "SELECT DISTINCT kind FROM day_blocks WHERE logical_date = '2026-12-01' AND deleted_at IS NULL",
      )
      .all()
      .map((row) => row.kind);
    expect(kinds).toEqual(["routine"]);
    expect(
      db.prepare("SELECT name, report_daily, active FROM area_items WHERE kind = 'work'").all(),
    ).toEqual([
      { name: "Acme", report_daily: 1, active: 1 },
      { name: "Job B", report_daily: 1, active: 0 },
    ]);
  });
});

describe("setup saved twice with the ids read before the first save", () => {
  it("doesn't fail on a new job the first save added", () => {
    const db = openTestDb();
    const areaIds = (db.prepare("SELECT id FROM area_items").all() as { id: string }[]).map(
      (row) => row.id,
    );
    let n = 0;
    const ops = () =>
      openSetupOps(
        {
          wake: "06:00",
          review: "21:00",
          goodHours: 4,
          jobs: [{ areaId: "jobc", name: "Job C", reportDaily: false }],
          city: "addis",
          pushMode: "strict",
          activeAreas: DEFAULT_ANSWERS.activeAreas,
        },
        (
          db.prepare("SELECT id FROM routine_blocks WHERE deleted_at IS NULL").all() as {
            id: string;
          }[]
        ).map((row) => row.id),
        ["joba", "jobb"],
        areaIds,
        () => `t${++n}`,
      );
    apply(db, "user", ops());
    // The switch or autostart failed after the save; Start is pressed again.
    expect(() => apply(db, "user", ops())).not.toThrow();
    expect(db.prepare("SELECT name, kind, active FROM area_items WHERE id = 'jobc'").all()).toEqual(
      [{ name: "Job C", kind: "work", active: 1 }],
    );
  });
});

describe("the one-time card on Today", () => {
  const rows = (pairs: Record<string, string>) =>
    Object.entries(pairs).map(([key, value_json]) => ({ key, value_json }));

  it("shows once setup is done, until you switch or say Not yet", () => {
    expect(showOpenCard(rows({ "setup.done": "true" }))).toBe(true);
    expect(showOpenCard(rows({}))).toBe(false);
    expect(showOpenCard(rows({ "setup.done": "true", [OPEN_SINCE_KEY]: '"2026-11-30"' }))).toBe(
      false,
    );
    const [notYet] = notYetOps();
    expect(
      showOpenCard([
        { key: "setup.done", value_json: "true" },
        {
          key: notYet?.id ?? "",
          value_json: notYet && "values" in notYet ? String(notYet.values.value_json) : null,
        },
      ]),
    ).toBe(false);
  });

  it("reads the day and tells open days from earlier ones", () => {
    expect(readOpenSince('"2026-11-30"')).toBe(TODAY);
    expect(readOpenSince("true")).toBeNull();
    expect(readOpenSince(undefined)).toBeNull();
    expect(isOpenOn(TODAY, "2026-11-29")).toBe(false);
    expect(isOpenOn(TODAY, TODAY)).toBe(true);
    expect(isOpenOn(null, TODAY)).toBe(false);
  });
});
