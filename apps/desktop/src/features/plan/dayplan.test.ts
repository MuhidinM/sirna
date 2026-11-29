import { type DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { type Op, type Row, type SqlValue } from "../../kernel/db";
import { openTestDb } from "../../test/sqlite";
import {
  ensureDayPlan,
  healPlans,
  isoWeekday,
  loadPlanInput,
  memoQuery,
  type OpenTaskRow,
  replanDay,
  replanFromToday,
  taskOnDay,
  weekStart,
} from "./dayplan";
import { deleteOps } from "./edit";
import { DEFAULT_ANSWERS } from "./routine";
import { setupOps } from "../../test/blockSetup";

const NOW = Date.parse("2026-11-11T12:00:00+03:00"); // Wednesday
/** Late on the same day: today has no free time left, so a later day gets the tasks. */
const LATE = Date.parse("2026-11-11T23:30:00+03:00");

/** Applies ops the way Rust does, enough for these tests (inserts and upserts). */
function apply(db: DatabaseSync, ops: Op[]) {
  for (const op of ops) {
    if (op.op === "delete") {
      // The top 3 has no deleted_at: Rust removes its rows.
      if (op.table === "task_daily_top")
        db.prepare("DELETE FROM task_daily_top WHERE id = ?").run(op.id);
      else db.prepare(`UPDATE ${op.table} SET deleted_at = 1 WHERE id = ?`).run(op.id);
      continue;
    }
    const idColumn = op.table === "core_settings" ? "key" : "id";
    const values: Record<string, SqlValue> = { ...op.values };
    const exists = db.prepare(`SELECT 1 FROM ${op.table} WHERE ${idColumn} = ?`).get(op.id);
    // An upsert revives a soft-deleted row (tx.rs).
    if (op.op === "upsert" && exists && op.table === "day_blocks") values.deleted_at = null;
    if (op.op === "update" || (op.op === "upsert" && exists)) {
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
  let n = 0;
  const newId = () => `id${++n}`;
  return { db, query, newId, transact: (ops: Op[]) => Promise.resolve(apply(db, ops)) };
}

describe("dates", () => {
  it("knows ISO weekdays and week starts", () => {
    expect(isoWeekday("2026-11-11")).toBe(3);
    expect(isoWeekday("2026-11-15")).toBe(7);
    expect(weekStart("2026-11-11")).toBe("2026-11-09");
    expect(weekStart("2026-11-09")).toBe("2026-11-09");
  });
});

describe("ensureDayPlan", () => {
  it("does nothing before setup has made a routine", async () => {
    const h = harness();
    expect(await ensureDayPlan(h.query, h.transact, NOW, h.newId)).toBe(false);
  });

  it("generates today's blocks once from the routine", async () => {
    const h = harness();
    apply(
      h.db,
      setupOps(
        { ...DEFAULT_ANSWERS, clockStyle: "western", targetsHours: {} },
        [],
        ["joba", "jobb", "jobhunt", "coding", "experiments", "gym", "quran", "admin"],
        h.newId,
      ),
    );
    h.db
      .prepare(
        "INSERT INTO task_items (id, title, status, area_id, due_date, created_at, updated_at) VALUES ('cv', 'Update CV', 'todo', 'jobhunt', '2026-11-12', 0, 0)",
      )
      .run();

    expect(await ensureDayPlan(h.query, h.transact, NOW, h.newId)).toBe(true);
    expect(await ensureDayPlan(h.query, h.transact, NOW, h.newId)).toBe(false);

    // Set times only (ADR 0013): no job hours, no focus slots, no default Top 3.
    const blocks = h.db
      .prepare(
        "SELECT kind, title, area_id, task_id FROM day_blocks WHERE logical_date = '2026-11-11' ORDER BY start_at",
      )
      .all();
    expect(blocks.map((b) => b.title)).toEqual([
      "Quran",
      "Check email",
      "Check email",
      "Gym",
      "Night review",
    ]);
    expect(blocks.some((b) => b.kind === "area" || b.task_id !== null)).toBe(false);
    expect(h.db.prepare("SELECT count(*) AS n FROM task_daily_top").get()).toEqual({ n: 0 });
  });

  it("plans no away day, and plans again once you are back (F48, plan §3.11)", async () => {
    const h = harness();
    apply(
      h.db,
      setupOps(
        { ...DEFAULT_ANSWERS, clockStyle: "western", targetsHours: {} },
        [],
        ["joba", "jobb", "jobhunt", "coding", "experiments", "gym", "quran", "admin"],
        h.newId,
      ),
    );
    // `away till mon` on Wednesday 11 Nov: back on Monday 16.
    h.db
      .prepare(
        "INSERT INTO core_settings (key, value_json, updated_at) VALUES ('away.until', '\"2026-11-16\"', 0)",
      )
      .run();
    expect(await ensureDayPlan(h.query, h.transact, NOW, h.newId)).toBe(false);
    expect(await ensureDayPlan(h.query, h.transact, NOW, h.newId, "2026-11-13")).toBe(false);
    expect(h.db.prepare("SELECT count(*) AS n FROM day_blocks").get()).toEqual({ n: 0 });
    expect(await ensureDayPlan(h.query, h.transact, NOW, h.newId, "2026-11-16")).toBe(true);
  });

  it("plans once even when asked twice at the same time", async () => {
    const h = harness();
    apply(
      h.db,
      setupOps({ ...DEFAULT_ANSWERS, clockStyle: "western", targetsHours: {} }, [], [], h.newId),
    );
    const results = await Promise.all([
      ensureDayPlan(h.query, h.transact, NOW, h.newId),
      ensureDayPlan(h.query, h.transact, NOW, h.newId),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const titles = h.db.prepare("SELECT title FROM day_blocks WHERE title = 'Quran'").all();
    expect(titles).toHaveLength(1);
  });

  it("the database refuses the same block twice", () => {
    const h = harness();
    const insert = () =>
      h.db
        .prepare(
          "INSERT INTO day_blocks (id, logical_date, start_at, end_at, kind, title, created_at, updated_at) VALUES (?, '2026-11-11', 0, 1, 'fixed', 'Job A', 0, 0)",
        )
        .run(h.newId());
    insert();
    expect(insert).toThrow(/UNIQUE/);
  });

  it("reads the rest day from setup", async () => {
    const h = harness();
    apply(
      h.db,
      setupOps(
        { ...DEFAULT_ANSWERS, restDay: 3, clockStyle: "western", targetsHours: {} },
        [],
        [],
        h.newId,
      ),
    );
    const input = await loadPlanInput(h.query, "2026-11-11");
    expect(input.isRestDay).toBe(true);
  });

  it("follows the routine when the rest block moves in My week", async () => {
    const h = harness();
    apply(
      h.db,
      setupOps(
        { ...DEFAULT_ANSWERS, restDay: 3, clockStyle: "western", targetsHours: {} },
        [],
        [],
        h.newId,
      ),
    );
    // Remove Wednesday's rest block by hand: the old answer no longer decides.
    h.db
      .prepare("UPDATE routine_blocks SET deleted_at = 1 WHERE weekday = 3 AND kind = 'rest'")
      .run();
    expect((await loadPlanInput(h.query, "2026-11-11")).isRestDay).toBe(false);
  });

  it("reads the last two nights' energy, newest first", async () => {
    const h = harness();
    h.db
      .prepare(
        `INSERT INTO day_reviews (logical_date, status, energy, created_at, updated_at) VALUES
       ('2026-11-10', 'done', 1, 0, 0),
       ('2026-11-09', 'done', 2, 0, 0),
       ('2026-11-08', 'done', 1, 0, 0),
       ('2026-11-11', 'done', 3, 0, 0)`,
      )
      .run();
    expect((await loadPlanInput(h.query, "2026-11-11")).recentEnergy).toEqual([1, 2]);
  });

  it("makes tomorrow light after two drained nights", async () => {
    const h = harness();
    apply(
      h.db,
      setupOps({ ...DEFAULT_ANSWERS, clockStyle: "western", targetsHours: {} }, [], [], h.newId),
    );
    h.db
      .prepare(
        `INSERT INTO day_reviews (logical_date, status, energy, created_at, updated_at) VALUES
       ('2026-11-10', 'done', 1, 0, 0), ('2026-11-09', 'done', 1, 0, 0)`,
      )
      .run();
    await ensureDayPlan(h.query, h.transact, NOW, h.newId);
    const marks = h.db
      .prepare("SELECT DISTINCT light_day FROM day_blocks WHERE logical_date = '2026-11-11'")
      .all()
      .map((row) => row.light_day);
    expect(marks).toEqual([1]);
  });
  it("makes an already planned day light when the second drained night is saved (F53)", async () => {
    const h = harness();
    apply(
      h.db,
      setupOps(
        { ...DEFAULT_ANSWERS, clockStyle: "western", targetsHours: {} },
        [],
        ["joba", "jobb", "jobhunt", "coding", "experiments", "gym", "quran", "admin"],
        h.newId,
      ),
    );
    h.db.exec(
      "INSERT INTO day_reviews (logical_date, status, energy, created_at, updated_at) VALUES ('2026-11-10', 'done', 1, 0, 0)",
    );
    // The review opened tomorrow before tonight's energy was saved.
    await ensureDayPlan(h.query, h.transact, NOW, h.newId, "2026-11-12");
    h.db.exec(
      "INSERT INTO day_reviews (logical_date, status, energy, created_at, updated_at) VALUES ('2026-11-11', 'done', 1, 0, 0)",
    );
    expect(await ensureDayPlan(h.query, h.transact, NOW, h.newId, "2026-11-12")).toBe(true);
    const blocks = h.db
      .prepare(
        "SELECT kind, light_day FROM day_blocks WHERE logical_date = '2026-11-12' AND deleted_at IS NULL",
      )
      .all() as { kind: string; light_day: number }[];
    expect(blocks.length).toBeGreaterThan(0);
    expect(blocks.every((b) => b.light_day === 1)).toBe(true);
    expect(await ensureDayPlan(h.query, h.transact, NOW, h.newId, "2026-11-12")).toBe(false);
  });
});

describe("replanning after a routine change", () => {
  it("rebuilds a planned day from the new routine and keeps the blocks you touched", async () => {
    const h = harness();
    apply(
      h.db,
      setupOps(
        { ...DEFAULT_ANSWERS, clockStyle: "western", targetsHours: {} },
        [],
        ["joba", "jobb", "jobhunt", "coding", "experiments", "gym", "quran", "admin"],
        h.newId,
      ),
    );
    await ensureDayPlan(h.query, h.transact, NOW, h.newId);
    // You started Quran this morning (a touched block)…
    h.db.prepare("UPDATE day_blocks SET user_edited_at = 1 WHERE title = 'Quran'").run();
    // …then moved Gym to 06:30 in My week.
    h.db.prepare("UPDATE routine_blocks SET start_min = 390 WHERE title = 'Gym'").run();
    await replanDay(h.query, h.transact, "2026-11-11", h.newId);
    const blocks = h.db
      .prepare(
        "SELECT title, start_at FROM day_blocks WHERE logical_date = '2026-11-11' AND deleted_at IS NULL ORDER BY start_at",
      )
      .all() as { title: string; start_at: number }[];
    const titles = blocks.map((b) => b.title);
    expect(titles.filter((t) => t === "Quran")).toHaveLength(1);
    expect(titles).toContain("Gym");
    const gym = blocks.find((b) => b.title === "Gym");
    // 06:30 in Addis is 03:30 UTC.
    expect(gym && new Date(gym.start_at).toISOString().slice(11, 16)).toBe("03:30");
  });

  it("reaches every planned day from today on, not just today and tomorrow (F17)", async () => {
    const h = harness();
    apply(
      h.db,
      setupOps(
        { ...DEFAULT_ANSWERS, clockStyle: "western", targetsHours: {} },
        [],
        ["joba", "jobb", "jobhunt", "coding", "experiments", "gym", "quran", "admin"],
        h.newId,
      ),
    );
    // Opening Fri 13 and Mon 16 in Plan → Day saved their plans.
    for (const date of ["2026-11-11", "2026-11-13", "2026-11-16"])
      await ensureDayPlan(h.query, h.transact, NOW, h.newId, date);
    h.db.prepare("UPDATE routine_blocks SET start_min = 1140 WHERE title = 'Gym'").run();
    await replanFromToday(h.query, h.transact, NOW, h.newId);
    const gyms = h.db
      .prepare(
        "SELECT logical_date, start_at FROM day_blocks WHERE title = 'Gym' AND deleted_at IS NULL ORDER BY logical_date",
      )
      .all() as { logical_date: string; start_at: number }[];
    expect(gyms.map((g) => g.logical_date)).toEqual(["2026-11-11", "2026-11-13", "2026-11-16"]);
    // 19:00 in Addis is 16:00 UTC.
    for (const gym of gyms)
      expect(new Date(gym.start_at).toISOString().slice(11, 16)).toBe("16:00");
  });

  it("leaves a day nobody planned yet alone", async () => {
    const h = harness();
    await replanDay(h.query, h.transact, "2026-11-12", h.newId);
    expect(h.db.prepare("SELECT count(*) AS n FROM day_blocks").get()).toEqual({ n: 0 });
  });

  it("treats a short Rest block as time off, not a rest day", async () => {
    const h = harness();
    apply(
      h.db,
      setupOps({ ...DEFAULT_ANSWERS, clockStyle: "western", targetsHours: {} }, [], [], h.newId),
    );
    h.db
      .prepare(
        "INSERT INTO routine_blocks (id, weekday, start_min, duration_min, kind, title, created_at, updated_at) VALUES ('off', 3, 840, 240, 'rest', 'Afternoon off', 0, 0)",
      )
      .run();
    expect((await loadPlanInput(h.query, "2026-11-11")).isRestDay).toBe(false);
  });
});

describe("time first: tasks with a time or a part of the day", () => {
  const row = (over: Partial<OpenTaskRow>): OpenTaskRow => ({
    id: "t",
    title: "Call bank",
    area_id: null,
    due_at: null,
    planned_date: null,
    estimate_min: null,
    ...over,
  });
  const at = (iso: string) => Date.parse(iso);

  it("reads a task's time as a minute of its day, and leaves it out of other days", () => {
    const timed = row({ due_at: at("2026-11-11T15:00:00+03:00") });
    expect(taskOnDay(timed, "2026-11-11")?.atMin).toBe(15 * 60);
    expect(taskOnDay(timed, "2026-11-10")).toBeUndefined();
    // A time already gone: planned like any other task.
    expect(taskOnDay(timed, "2026-11-12")?.atMin).toBeUndefined();
    // 01:00 belongs to the day before (the day starts at 03:00).
    const late = row({ due_at: at("2026-11-12T01:00:00+03:00") });
    expect(taskOnDay(late, "2026-11-11")?.atMin).toBe(25 * 60);
    // Moved to today from another day: the old time no longer holds.
    const moved = row({ due_at: at("2026-11-12T10:00:00+03:00"), planned_date: "2026-11-11" });
    expect(taskOnDay(moved, "2026-11-11")).toMatchObject({ id: "t" });
    expect(taskOnDay(moved, "2026-11-11")?.atMin).toBeUndefined();
  });

  it("keeps a time still to come off later days (reg1-3)", () => {
    const timed = row({ due_at: at("2026-11-11T18:30:00+03:00") });
    expect(taskOnDay(timed, "2026-11-13", at("2026-11-11T08:00:00+03:00"))).toBeUndefined();
    // Once its time is gone and it isn't done, it is an ordinary task.
    expect(taskOnDay(timed, "2026-11-13", at("2026-11-11T19:30:00+03:00"))).toMatchObject({
      id: "t",
    });
  });

  it("saves a timed task as its own block on any date it is asked to plan", async () => {
    const h = harness();
    apply(
      h.db,
      setupOps(
        { ...DEFAULT_ANSWERS, clockStyle: "western", targetsHours: {} },
        [],
        ["joba", "jobb", "jobhunt", "coding", "experiments", "gym", "quran", "admin"],
        h.newId,
      ),
    );
    h.db
      .prepare(
        "INSERT INTO task_items (id, title, status, due_date, due_at, estimate_min, created_at, updated_at) VALUES ('bank', 'Call bank', 'todo', '2026-11-13', ?, 45, 0, 0)",
      )
      .run(at("2026-11-13T15:00:00+03:00"));
    h.db
      .prepare(
        "INSERT INTO task_items (id, title, status, created_at, updated_at) VALUES ('milk', 'Buy milk', 'todo', 0, 0)",
      )
      .run();
    // Today is the 11th; Plan → Day asks for the 13th.
    expect(await ensureDayPlan(h.query, h.transact, NOW, h.newId, "2026-11-13")).toBe(true);
    const blocks = h.db
      .prepare(
        "SELECT logical_date, start_at, end_at, kind, area_id, task_id, title, source FROM day_blocks WHERE task_id IS NOT NULL",
      )
      .all();
    expect(blocks).toEqual([
      {
        logical_date: "2026-11-13",
        start_at: at("2026-11-13T15:00:00+03:00"),
        end_at: at("2026-11-13T15:45:00+03:00"),
        kind: "area",
        area_id: null,
        task_id: "bank",
        title: "Call bank",
        source: "generator",
      },
    ]);
    // Today has no plan yet: only the asked date was planned.
    expect(
      h.db.prepare("SELECT count(*) AS n FROM day_blocks WHERE logical_date = '2026-11-11'").get(),
    ).toEqual({ n: 0 });
  });

  it("keeps a task block you moved when the day is planned again", async () => {
    const h = harness();
    apply(
      h.db,
      setupOps({ ...DEFAULT_ANSWERS, clockStyle: "western", targetsHours: {} }, [], [], h.newId),
    );
    h.db
      .prepare(
        "INSERT INTO task_items (id, title, status, due_at, created_at, updated_at) VALUES ('bank', 'Call bank', 'todo', ?, 0, 0)",
      )
      .run(at("2026-11-11T15:00:00+03:00"));
    await ensureDayPlan(h.query, h.transact, NOW, h.newId);
    h.db
      .prepare(
        "UPDATE day_blocks SET start_at = ?, end_at = ?, user_edited_at = 1 WHERE task_id = 'bank'",
      )
      .run(at("2026-11-11T16:00:00+03:00"), at("2026-11-11T16:30:00+03:00"));
    await replanDay(h.query, h.transact, "2026-11-11", h.newId);
    const blocks = h.db
      .prepare("SELECT start_at FROM day_blocks WHERE task_id = 'bank' AND deleted_at IS NULL")
      .all();
    expect(blocks).toEqual([{ start_at: at("2026-11-11T16:00:00+03:00") }]);
  });
  it("doesn't make again a task block you touched and then deleted", async () => {
    const h = harness();
    apply(
      h.db,
      setupOps({ ...DEFAULT_ANSWERS, clockStyle: "western", targetsHours: {} }, [], [], h.newId),
    );
    h.db
      .prepare(
        "INSERT INTO task_items (id, title, status, due_at, created_at, updated_at) VALUES ('bank', 'Call bank', 'todo', ?, 0, 0)",
      )
      .run(at("2026-11-11T15:00:00+03:00"));
    await ensureDayPlan(h.query, h.transact, NOW, h.newId);
    h.db
      .prepare("UPDATE day_blocks SET user_edited_at = 1, deleted_at = 2 WHERE task_id = 'bank'")
      .run();
    await replanDay(h.query, h.transact, "2026-11-11", h.newId, NOW);
    expect(
      h.db
        .prepare(
          "SELECT count(*) AS n FROM day_blocks WHERE task_id = 'bank' AND deleted_at IS NULL",
        )
        .get(),
    ).toEqual({ n: 0 });
  });
});

describe("a planned day heals itself (time first §1 rule 1)", () => {
  const at = (iso: string) => Date.parse(iso);
  const DAY = "2026-11-11";

  function planned() {
    const h = harness();
    apply(
      h.db,
      setupOps(
        { ...DEFAULT_ANSWERS, clockStyle: "western", targetsHours: {} },
        [],
        ["joba", "jobb", "jobhunt", "coding", "experiments", "gym", "quran", "admin"],
        h.newId,
      ),
    );
    return h;
  }
  /** What tx.rs does for the user: an update stamps user_edited_at; a delete is soft. */
  function asUser(db: DatabaseSync, ops: Op[]) {
    for (const op of ops) {
      if (op.op === "delete") {
        db.prepare(`UPDATE ${op.table} SET deleted_at = 2 WHERE id = ?`).run(op.id);
      } else if (op.op === "update") {
        const names = Object.keys(op.values);
        db.prepare(
          `UPDATE ${op.table} SET ${[...names.map((n) => `${n} = ?`), "user_edited_at = 1"].join(", ")} WHERE id = ?`,
        ).run(...(Object.values(op.values) as never[]), op.id);
      } else throw new Error("only updates and deletes here");
    }
  }
  const addTask = (h: ReturnType<typeof harness>, id: string, title: string, dueAt: number) =>
    h.db
      .prepare(
        "INSERT INTO task_items (id, title, status, due_at, due_date, created_at, updated_at) VALUES (?, ?, 'todo', ?, ?, 5, 5)",
      )
      .run(id, title, dueAt, DAY);
  const blocksOf = (h: ReturnType<typeof harness>, taskId: string) =>
    h.db
      .prepare(
        "SELECT id, start_at FROM day_blocks WHERE task_id = ? AND deleted_at IS NULL ORDER BY start_at",
      )
      .all(taskId);

  it("gives a task captured after the day was planned its block, once", async () => {
    const h = planned();
    expect(await ensureDayPlan(h.query, h.transact, NOW, h.newId)).toBe(true);
    // "call bank today 3pm", typed at noon after the day was planned.
    addTask(h, "bank", "Call bank", at("2026-11-11T15:00:00+03:00"));
    expect(await ensureDayPlan(h.query, h.transact, NOW, h.newId)).toBe(true);
    expect(blocksOf(h, "bank")).toEqual([
      { id: expect.any(String), start_at: at("2026-11-11T15:00:00+03:00") },
    ]);
    // Nothing to heal the second time: no write.
    expect(await ensureDayPlan(h.query, h.transact, NOW, h.newId)).toBe(false);
  });

  it("moves the block when the task's time changes", async () => {
    const h = planned();
    addTask(h, "bank", "Call bank", at("2026-11-11T15:00:00+03:00"));
    await ensureDayPlan(h.query, h.transact, NOW, h.newId);
    h.db
      .prepare("UPDATE task_items SET due_at = ? WHERE id = 'bank'")
      .run(at("2026-11-11T17:00:00+03:00"));
    expect(await ensureDayPlan(h.query, h.transact, NOW, h.newId)).toBe(true);
    expect(blocksOf(h, "bank")).toEqual([
      { id: expect.any(String), start_at: at("2026-11-11T17:00:00+03:00") },
    ]);
  });

  it("keeps the blocks you edited while it heals", async () => {
    const h = planned();
    await ensureDayPlan(h.query, h.transact, NOW, h.newId);
    const gym = h.db
      .prepare(
        `SELECT id, start_at FROM day_blocks WHERE title = 'Gym' AND logical_date = '${DAY}'`,
      )
      .get() as { id: string; start_at: number };
    asUser(h.db, [
      { op: "update", table: "day_blocks", id: gym.id, values: { title: "Gym (legs)" } },
    ]);
    addTask(h, "bank", "Call bank", at("2026-11-11T15:00:00+03:00"));
    await ensureDayPlan(h.query, h.transact, NOW, h.newId);
    expect(
      h.db.prepare("SELECT title, deleted_at FROM day_blocks WHERE id = ?").get(gym.id),
    ).toEqual({ title: "Gym (legs)", deleted_at: null });
    expect(blocksOf(h, "bank")).toHaveLength(1);
  });

  it("heals later planned days too (Next 7 days, a capture with the window open)", async () => {
    const h = planned();
    await ensureDayPlan(h.query, h.transact, NOW, h.newId, "2026-11-13");
    h.db
      .prepare(
        "INSERT INTO task_items (id, title, status, due_at, due_date, created_at, updated_at) VALUES ('dentist', 'Dentist', 'todo', ?, '2026-11-13', 5, 5)",
      )
      .run(at("2026-11-13T10:00:00+03:00"));
    expect(await healPlans(h.query, h.transact, NOW, h.newId)).toEqual(["2026-11-13"]);
    expect(blocksOf(h, "dentist")).toHaveLength(1);
    expect(await healPlans(h.query, h.transact, NOW, h.newId)).toEqual([]);
  });

  it("leaves a day already gone as it was", async () => {
    const h = planned();
    await ensureDayPlan(h.query, h.transact, NOW, h.newId, "2026-11-11");
    addTask(h, "bank", "Call bank", at("2026-11-11T15:00:00+03:00"));
    const nextDay = at("2026-11-12T12:00:00+03:00");
    expect(await ensureDayPlan(h.query, h.transact, nextDay, h.newId, DAY)).toBe(false);
    expect(blocksOf(h, "bank")).toEqual([]);
  });

  it("keeps a block from before open days that a focus session ran in", async () => {
    const h = planned();
    await ensureDayPlan(h.query, h.transact, NOW, h.newId);
    // A focus slot planned before the switch, focused in this morning.
    h.db
      .prepare(
        `INSERT INTO day_blocks (id, logical_date, start_at, end_at, kind, area_id, title, source, created_at, updated_at)
         VALUES ('slot', '${DAY}', ?, ?, 'area', 'coding', 'Coding skills', 'generator', 0, 0)`,
      )
      .run(at("2026-11-11T13:00:00+03:00"), at("2026-11-11T14:00:00+03:00"));
    h.db
      .prepare(
        "INSERT INTO focus_sessions (id, block_id, kind, started_at, planned_min, paused_ms) VALUES ('s1', 'slot', 'focus', ?, 25, 0)",
      )
      .run(at("2026-11-11T13:00:00+03:00"));
    addTask(h, "bank", "Call bank", at("2026-11-11T15:00:00+03:00"));
    expect(await ensureDayPlan(h.query, h.transact, NOW, h.newId)).toBe(true);
    expect(h.db.prepare("SELECT deleted_at FROM day_blocks WHERE id = 'slot'").get()).toEqual({
      deleted_at: null,
    });
  });
  it("doesn't bring back a block you deleted on the board", async () => {
    const h = planned();
    addTask(h, "bank", "Call bank", at("2026-11-11T15:00:00+03:00"));
    await ensureDayPlan(h.query, h.transact, NOW, h.newId);
    const [own] = blocksOf(h, "bank") as { id: string }[];
    if (!own) throw new Error("expected the task's block");
    asUser(h.db, deleteOps(own));
    // A new capture makes the day heal (or Plan → Day replans it): it doesn't come back.
    addTask(h, "rent", "Pay rent", at("2026-11-11T19:00:00+03:00"));
    expect(await ensureDayPlan(h.query, h.transact, NOW, h.newId)).toBe(true);
    expect(blocksOf(h, "bank")).toEqual([]);
    expect(blocksOf(h, "rent")).toHaveLength(1);
  });
});

describe("review fixes: replans keep what you moved and what is over", () => {
  const at = (iso: string) => Date.parse(iso);
  const DAY = "2026-11-11";
  function planned() {
    const h = harness();
    apply(
      h.db,
      setupOps(
        { ...DEFAULT_ANSWERS, clockStyle: "western", targetsHours: {} },
        [],
        ["joba", "jobb", "jobhunt", "coding", "experiments", "gym", "quran", "admin"],
        h.newId,
      ),
    );
    return h;
  }
  const live = (h: ReturnType<typeof harness>, title: string) =>
    h.db
      .prepare(
        `SELECT id, start_at FROM day_blocks WHERE logical_date = '${DAY}' AND title = ? AND deleted_at IS NULL ORDER BY start_at`,
      )
      .all(title) as { id: string; start_at: number }[];

  it("doesn't bring a routine block you moved back at its old time", async () => {
    const h = planned();
    await ensureDayPlan(h.query, h.transact, NOW, h.newId);
    const [quran] = live(h, "Quran");
    if (!quran) throw new Error("expected a Quran block");
    const later = quran.start_at + 2 * 3600_000;
    h.db
      .prepare("UPDATE day_blocks SET start_at = ?, end_at = ?, user_edited_at = 1 WHERE id = ?")
      .run(later, later + 20 * 60_000, quran.id);
    await replanDay(h.query, h.transact, DAY, h.newId);
    expect(live(h, "Quran")).toEqual([{ id: quran.id, start_at: later }]);
  });

  it("keeps today's blocks already started when it heals, and adds only the missing one", async () => {
    const h = planned();
    // Planned at 07:00 with an 08:00 walk; at noon its block is over.
    const early = at("2026-11-11T07:00:00+03:00");
    h.db
      .prepare(
        "INSERT INTO task_items (id, title, status, due_at, due_date, created_at, updated_at) VALUES ('walk', 'Morning walk', 'todo', ?, ?, 5, 5)",
      )
      .run(at("2026-11-11T08:00:00+03:00"), DAY);
    expect(await ensureDayPlan(h.query, h.transact, early, h.newId)).toBe(true);
    const [walk] = live(h, "Morning walk");
    if (!walk) throw new Error("expected the walk's block");
    const before = h.db
      .prepare(`SELECT id FROM day_blocks WHERE logical_date = '${DAY}' AND deleted_at IS NULL`)
      .all() as { id: string }[];
    // At noon a capture with a time makes the day heal.
    h.db
      .prepare(
        "INSERT INTO task_items (id, title, status, due_at, due_date, created_at, updated_at) VALUES ('bank', 'Call bank', 'todo', ?, ?, 6, 6)",
      )
      .run(at("2026-11-11T20:15:00+03:00"), DAY);
    expect(await ensureDayPlan(h.query, h.transact, NOW, h.newId)).toBe(true);
    expect(live(h, "Morning walk")).toEqual([walk]);
    expect(live(h, "Call bank")).toHaveLength(1);
    // Nothing else changed: every block from before is still there.
    const after = new Set(
      (
        h.db
          .prepare(`SELECT id FROM day_blocks WHERE logical_date = '${DAY}' AND deleted_at IS NULL`)
          .all() as { id: string }[]
      ).map((row) => row.id),
    );
    for (const { id } of before) expect(after.has(id)).toBe(true);
    expect(await ensureDayPlan(h.query, h.transact, NOW, h.newId)).toBe(false);
  });
  it("keeps blocks already over on a full replan of today too", async () => {
    const h = planned();
    const early = at("2026-11-11T07:00:00+03:00");
    h.db
      .prepare(
        "INSERT INTO task_items (id, title, status, due_at, due_date, created_at, updated_at) VALUES ('walk', 'Morning walk', 'todo', ?, ?, 5, 5)",
      )
      .run(at("2026-11-11T08:00:00+03:00"), DAY);
    await ensureDayPlan(h.query, h.transact, early, h.newId);
    const [walk] = live(h, "Morning walk");
    expect(walk).toBeDefined();
    await replanDay(h.query, h.transact, DAY, h.newId, NOW);
    expect(live(h, "Morning walk")).toEqual([walk]);
  });

  it("still moves a task's block when its time moves from the morning to later", async () => {
    const h = planned();
    const early = at("2026-11-11T07:00:00+03:00");
    h.db
      .prepare(
        "INSERT INTO task_items (id, title, status, due_at, due_date, created_at, updated_at) VALUES ('bank', 'Call bank', 'todo', ?, ?, 5, 5)",
      )
      .run(at("2026-11-11T08:00:00+03:00"), DAY);
    await ensureDayPlan(h.query, h.transact, early, h.newId);
    h.db
      .prepare("UPDATE task_items SET due_at = ? WHERE id = 'bank'")
      .run(at("2026-11-11T17:00:00+03:00"));
    expect(await ensureDayPlan(h.query, h.transact, NOW, h.newId)).toBe(true);
    expect(live(h, "Call bank").map((b) => b.start_at)).toContain(at("2026-11-11T17:00:00+03:00"));
  });
});

describe("a planned day lets go of a task that changed (F10, F11, F13)", () => {
  const at = (iso: string) => Date.parse(iso);
  const DAY = "2026-11-11";
  const TOMORROW = "2026-11-12";
  function planned() {
    const h = harness();
    apply(
      h.db,
      setupOps(
        { ...DEFAULT_ANSWERS, clockStyle: "western", targetsHours: {} },
        [],
        ["joba", "jobb", "jobhunt", "coding", "experiments", "gym", "quran", "admin"],
        h.newId,
      ),
    );
    return h;
  }
  const addTimed = (h: ReturnType<typeof harness>, id: string, title: string, dueAt: number) =>
    h.db
      .prepare(
        "INSERT INTO task_items (id, title, status, due_at, due_date, created_at, updated_at) VALUES (?, ?, 'todo', ?, ?, 5, 5)",
      )
      .run(id, title, dueAt, DAY);
  const liveOf = (h: ReturnType<typeof harness>, taskId: string, date = DAY) =>
    h.db
      .prepare(
        "SELECT id, start_at, title, area_id FROM day_blocks WHERE task_id = ? AND logical_date = ? AND deleted_at IS NULL ORDER BY start_at",
      )
      .all(taskId, date) as { id: string; start_at: number; title: string; area_id: string }[];

  it("lets go of focus slots left from before open days, once", async () => {
    const h = planned();
    await ensureDayPlan(h.query, h.transact, LATE, h.newId, TOMORROW);
    h.db
      .prepare(
        "INSERT INTO task_items (id, title, status, area_id, created_at, updated_at) VALUES ('cv', 'Update CV', 'todo', 'jobhunt', 0, 0)",
      )
      .run();
    const slot = (id: string, from: string, to: string, title: string, task: string | null) =>
      h.db
        .prepare(
          `INSERT INTO day_blocks (id, logical_date, start_at, end_at, kind, area_id, task_id, title, source, created_at, updated_at)
           VALUES (?, '${TOMORROW}', ?, ?, 'area', 'jobhunt', ?, ?, 'generator', 0, 0)`,
        )
        .run(id, at(`${TOMORROW}T${from}:00+03:00`), at(`${TOMORROW}T${to}:00+03:00`), task, title);
    slot("s1", "10:00", "11:00", "Job hunt: Update CV", "cv");
    slot("s2", "13:00", "14:00", "Job hunt", null);
    expect(await healPlans(h.query, h.transact, LATE, h.newId)).toEqual([TOMORROW]);
    expect(
      h.db
        .prepare("SELECT id FROM day_blocks WHERE id IN ('s1', 's2') AND deleted_at IS NULL")
        .all(),
    ).toEqual([]);
    expect(await healPlans(h.query, h.transact, LATE, h.newId)).toEqual([]);
  });
  it("drops a deleted task's block, once", async () => {
    const h = planned();
    addTimed(h, "bank", "call bank", at("2026-11-11T14:00:00+03:00"));
    await ensureDayPlan(h.query, h.transact, NOW, h.newId);
    expect(liveOf(h, "bank")).toHaveLength(1);
    h.db.prepare("UPDATE task_items SET deleted_at = 9 WHERE id = 'bank'").run();
    expect(await ensureDayPlan(h.query, h.transact, NOW, h.newId)).toBe(true);
    expect(liveOf(h, "bank")).toEqual([]);
    expect(await ensureDayPlan(h.query, h.transact, NOW, h.newId)).toBe(false);
  });

  it("a fixed capture keeps only the new time's block", async () => {
    const h = planned();
    addTimed(h, "a", "call bank", at("2026-11-11T14:00:00+03:00"));
    await ensureDayPlan(h.query, h.transact, NOW, h.newId);
    // The fix deletes the old task and saves a new one at 16:00.
    h.db.prepare("UPDATE task_items SET deleted_at = 9 WHERE id = 'a'").run();
    addTimed(h, "b", "call bank", at("2026-11-11T16:00:00+03:00"));
    expect(await ensureDayPlan(h.query, h.transact, NOW, h.newId)).toBe(true);
    expect(liveOf(h, "a")).toEqual([]);
    expect(liveOf(h, "b").map((b) => b.start_at)).toEqual([at("2026-11-11T16:00:00+03:00")]);
    // Undo deletes the new one too: nothing is left.
    h.db.prepare("UPDATE task_items SET deleted_at = 9 WHERE id = 'b'").run();
    expect(await ensureDayPlan(h.query, h.transact, NOW, h.newId)).toBe(true);
    expect(liveOf(h, "b")).toEqual([]);
  });

  it("drops the block of a task done or moved to another day", async () => {
    const h = planned();
    addTimed(h, "bank", "call bank", at("2026-11-11T14:00:00+03:00"));
    addTimed(h, "rent", "pay rent", at("2026-11-11T19:00:00+03:00"));
    await ensureDayPlan(h.query, h.transact, NOW, h.newId);
    h.db.prepare("UPDATE task_items SET status = 'done' WHERE id = 'bank'").run();
    // The editor moved it to tomorrow and the time went with the old date.
    h.db
      .prepare("UPDATE task_items SET due_at = NULL, due_date = ? WHERE id = 'rent'")
      .run(TOMORROW);
    expect(await ensureDayPlan(h.query, h.transact, NOW, h.newId)).toBe(true);
    expect(liveOf(h, "bank")).toEqual([]);
    expect(liveOf(h, "rent")).toEqual([]);
    expect(await ensureDayPlan(h.query, h.transact, NOW, h.newId)).toBe(false);
  });
});

describe("memoQuery", () => {
  it("reads each query once until a write clears it", async () => {
    let reads = 0;
    const memo = memoQuery(<T extends Row>() => {
      reads += 1;
      return Promise.resolve([{ n: reads }] as unknown as T[]);
    });
    const first = await memo.query<{ n: number }>("SELECT ?", [1]);
    const [row] = first;
    if (row) row.n = 99;
    expect(await memo.query("SELECT ?", [1])).toEqual([{ n: 1 }]);
    expect(await memo.query("SELECT ?", [2])).toEqual([{ n: 2 }]);
    memo.clear();
    expect(await memo.query("SELECT ?", [1])).toEqual([{ n: 3 }]);
  });
});
