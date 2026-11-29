import { describe, expect, it } from "vitest";

import { openTestDb } from "../../test/sqlite";
import { loadText, WEEK_LEDGER_SQL, type WeekLedgerRow, weekView } from "./weekView";

const TODAY = "2026-11-30";

const row = (day: string, id: string, minutes: number, ink = 0): WeekLedgerRow => ({
  day,
  task_id: id,
  minutes,
  ink,
  title: id,
  area_id: null,
  color: null,
});

describe("this week from the ledger (T-105)", () => {
  it("gives each of the next 7 days its chips and its load", () => {
    const days = weekView(
      [row(TODAY, "cv", 60, 1), row(TODAY, "bug", 90), row("2026-12-02", "gym plan", 30)],
      TODAY,
      new Map([
        [TODAY, 120],
        ["2026-12-01", 240],
        ["2026-12-02", 120],
      ]),
    );
    expect(days.map((day) => day.date)).toEqual([
      "2026-11-30",
      "2026-12-01",
      "2026-12-02",
      "2026-12-03",
      "2026-12-04",
      "2026-12-05",
      "2026-12-06",
    ]);
    expect(days[0]).toMatchObject({ minutes: 150, capacityMin: 120, load: 1.25 });
    expect(days[0]?.chips.map((chip) => [chip.title, chip.ink])).toEqual([
      ["cv", true],
      ["bug", false],
    ]);
    expect(days[1]).toMatchObject({ chips: [], minutes: 0, capacityMin: 240, load: 0 });
    expect(days[2]?.load).toBe(0.25);
    // Each day against its own capacity, not one good day for all.
    expect(days[3]?.capacityMin).toBeNull();
    // No capacity (a day off): no bar to fill.
    expect(weekView([row(TODAY, "cv", 60)], TODAY, new Map([[TODAY, 0]]))[0]?.load).toBe(0);
    // Not loaded yet: no bar either.
    expect(weekView([row(TODAY, "cv", 60)], TODAY, new Map())[0]?.load).toBe(0);
  });

  it("says the load in words", () => {
    expect(loadText({ minutes: 0, capacityMin: 144 })).toBe("Nothing packed");
    expect(loadText({ minutes: 150, capacityMin: 144 })).toBe("2 h 30 of 2 h 24");
    expect(loadText({ minutes: 45, capacityMin: 120 })).toBe("45 min of 2 h");
    expect(loadText({ minutes: 45, capacityMin: null })).toBe("45 min");
  });

  it("reads open tasks' slots in range, ink first, on the real schema", () => {
    const db = openTestDb();
    const task = (id: string, status = "todo", created = 0) =>
      db
        .prepare(
          "INSERT INTO task_items (id, title, area_id, status, created_at, updated_at) VALUES (?, ?, 'coding', ?, ?, 0)",
        )
        .run(id, id, status, created);
    const slot = (id: string, day: string, ink: number) =>
      db
        .prepare(
          "INSERT INTO ledger_slots (task_id, logical_date, minutes, ink, computed_at) VALUES (?, ?, 30, ?, 0)",
        )
        .run(id, day, ink);
    task("a", "todo", 1);
    task("b", "todo", 2);
    task("done", "done");
    slot("a", TODAY, 0);
    slot("b", TODAY, 1);
    slot("done", TODAY, 1);
    slot("a", "2026-12-07", 0);
    const rows = db.prepare(WEEK_LEDGER_SQL).all(TODAY, "2026-12-06") as unknown as WeekLedgerRow[];
    expect(rows.map((r) => [r.day, r.task_id, r.ink])).toEqual([
      [TODAY, "b", 1],
      [TODAY, "a", 0],
    ]);
    expect(rows[0]?.color).toBe("coding");
  });
});
