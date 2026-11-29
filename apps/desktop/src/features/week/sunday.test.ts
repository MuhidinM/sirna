import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type Conn, nodeConn } from "../../dev/conn";
import { applyOps } from "../../dev/tx";
import { openTestDb } from "../../test/sqlite";
import fixture from "../forward/fixtures/shots.sql?raw";
import { type BarRow, forwardWeek, shotsParams, shotsSql } from "../forward/forward";
import {
  FRESH_START_SQL,
  freshStartOps,
  nextMonday,
  type OverdueTask,
  shareText,
  SHOT_WEEKS,
  shotBars,
  timePayRange,
  timeVsPay,
  WEEK_SHOTS_SQL,
} from "./sunday";

// Sunday 29 Nov 2026, 18:00 in Addis.
const NOW = Date.parse("2026-11-29T18:00:00+03:00");
const TODAY = "2026-11-29";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

describe("Fresh start", () => {
  let conn: Conn;
  const ops = (list: Parameters<typeof applyOps>[3]) =>
    applyOps(conn, "user", "test", list, Date.now());
  const read = () =>
    conn.all("SELECT id, status, planned_date FROM task_items WHERE id LIKE 'f%' ORDER BY id");

  beforeEach(() => {
    conn = nodeConn(openTestDb());
    ops([
      {
        op: "insert",
        table: "task_items",
        id: "f1",
        values: { title: "late", planned_date: "2026-11-25" },
      },
      {
        op: "insert",
        table: "task_items",
        id: "f2",
        values: { title: "late 2", planned_date: "2026-11-28" },
      },
      // A deadline, a finish-by, today, someday and done keep their place.
      {
        op: "insert",
        table: "task_items",
        id: "f3",
        values: { title: "due", planned_date: "2026-11-25", due_date: "2026-12-01" },
      },
      {
        op: "insert",
        table: "task_items",
        id: "f4",
        values: { title: "finish", planned_date: "2026-11-25", finish_by: "2026-12-02" },
      },
      {
        op: "insert",
        table: "task_items",
        id: "f5",
        values: { title: "today", planned_date: TODAY },
      },
      {
        op: "insert",
        table: "task_items",
        id: "f6",
        values: { title: "done", planned_date: "2026-11-25", status: "done", completed_at: NOW },
      },
    ]);
  });

  it("finds overdue tasks with no deadline", () => {
    expect(conn.all(FRESH_START_SQL, [TODAY]).map((row) => row.id)).toEqual(["f1", "f2"]);
  });

  it("moves them to next week in one write, and Undo puts them back", () => {
    expect(nextMonday(TODAY)).toBe("2026-11-30");
    expect(nextMonday("2026-11-25")).toBe("2026-11-30");
    const before = read();
    const found = conn.all(FRESH_START_SQL, [TODAY]) as unknown as OverdueTask[];
    const { ops: forward, undo } = freshStartOps(found, "next-week", TODAY);
    applyOps(conn, "user", "fresh-start", forward, Date.now());
    expect(
      read()
        .filter((row) => row.planned_date === "2026-11-30")
        .map((row) => row.id),
    ).toEqual(["f1", "f2"]);
    applyOps(conn, "user", "fresh-start:undo", undo, Date.now());
    expect(read()).toEqual(before);
  });

  it("moves them to Someday, and Undo puts them back", () => {
    const before = read();
    const found = conn.all(FRESH_START_SQL, [TODAY]) as unknown as OverdueTask[];
    const { ops: away, undo } = freshStartOps(found, "someday", TODAY);
    applyOps(conn, "user", "fresh-start", away, Date.now());
    expect(read().filter((row) => row.status === "someday")).toEqual([
      { id: "f1", status: "someday", planned_date: null },
      { id: "f2", status: "someday", planned_date: null },
    ]);
    expect(conn.all(FRESH_START_SQL, [TODAY])).toEqual([]);
    applyOps(conn, "user", "fresh-start:undo", undo, Date.now());
    expect(read()).toEqual(before);
  });
});

describe("Time vs pay per job", () => {
  const names = new Map([
    ["joba", "Job A"],
    ["jobb", "Job B"],
  ]);

  it("compares the last 4 weeks from the switch to open days only", () => {
    expect(timePayRange(TODAY, null)).toBeNull();
    expect(timePayRange(TODAY, "2026-12-01")).toBeNull();
    expect(timePayRange(TODAY, "2026-09-01")).toEqual({ from: "2026-11-02", to: TODAY });
    expect(timePayRange(TODAY, "2026-11-20")).toEqual({ from: "2026-11-20", to: TODAY });
  });

  it("gives each job's share of work time and of pay", () => {
    const shares = timeVsPay(
      [
        { area_id: "joba", minutes: 800 },
        { area_id: "jobb", minutes: 1200 },
        { area_id: "coding", minutes: 999 },
      ],
      [
        { area_id: "joba", minor: 6_500_00, currency: null },
        { area_id: "jobb", minor: 3_500_00, currency: "ETB" },
      ],
      names,
    );
    expect(shares.map(shareText)).toEqual([
      "Job B: 60% of your work time, 35% of your pay",
      "Job A: 40% of your work time, 65% of your pay",
    ]);
  });

  it("converts foreign pay at its rate and leaves out pay with none", () => {
    const shares = timeVsPay(
      [
        { area_id: "joba", minutes: 60 },
        { area_id: "jobb", minutes: 60 },
      ],
      [
        { area_id: "joba", minor: 100_00, currency: "USD" },
        { area_id: "jobb", minor: 10_000_00, currency: null },
        { area_id: "jobb", minor: 5_00, currency: "EUR" },
      ],
      names,
      { USD: { rate: "100", set_on: "2026-11-01" } },
    );
    expect(shares.map((share) => [share.name, share.payPct])).toEqual([
      ["Job A", 50],
      ["Job B", 50],
    ]);
  });

  it("is empty without time or without pay", () => {
    expect(timeVsPay([{ area_id: "joba", minutes: 60 }], [], names)).toEqual([]);
    expect(timeVsPay([], [{ area_id: "joba", minor: 100, currency: null }], names)).toEqual([]);
  });
});

describe("Shots over 8 weeks", () => {
  it("counts each week's shots as the shots bar does, one per lead", () => {
    const db = openTestDb();
    db.exec(fixture);
    const at = Date.parse("2026-11-11T12:00:00+03:00");
    for (const back of [0, 1]) {
      const params = shotsParams(at, back);
      const bar = (db.prepare(shotsSql).all(...params) as unknown as BarRow[]).find(
        (row) => row.kind === "shots",
      );
      const week = db.prepare(WEEK_SHOTS_SQL).get(...params) as { shots: number };
      expect(week.shots).toBe(bar?.done);
    }
    expect((db.prepare(WEEK_SHOTS_SQL).get(...shotsParams(at, 0)) as { shots: number }).shots).toBe(
      5,
    );
  });

  it("counts with no bar set, and draws 8 bars against the tallest week", () => {
    const db = openTestDb();
    db.exec(fixture);
    db.exec("DELETE FROM forward_goals");
    const at = Date.parse("2026-11-11T12:00:00+03:00");
    const weeks = Array.from({ length: SHOT_WEEKS }, (_, n) => SHOT_WEEKS - 1 - n).map((back) => ({
      monday: forwardWeek(at, back).monday,
      shots: (db.prepare(WEEK_SHOTS_SQL).get(...shotsParams(at, back)) as { shots: number }).shots,
    }));
    expect(weeks).toHaveLength(8);
    expect(weeks[0]?.monday).toBe("2026-09-21");
    expect(weeks.at(-1)).toEqual({ monday: "2026-11-09", shots: 5 });
    const bars = shotBars(weeks);
    expect(bars.at(-1)?.height).toBe(1);
    expect(shotBars([{ monday: "x", shots: 0 }])[0]?.height).toBe(0);
    expect(
      shotBars([
        { monday: "a", shots: 2 },
        { monday: "b", shots: 4 },
      ]).map((bar) => bar.height),
    ).toEqual([0.5, 1]);
  });
});
