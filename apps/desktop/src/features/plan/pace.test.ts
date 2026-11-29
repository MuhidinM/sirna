import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type Row, type SqlValue } from "../../kernel/db";
import { type Conn, nodeConn, type SqlScalar } from "../../dev/conn";
import { applyOps } from "../../dev/tx";
import { openTestDb } from "../../test/sqlite";
import { shiftDate } from "./carry";
import { type Query } from "./dayplan";
import { loadPackInput } from "./ledgerRun";
import { interruptReserve, PACE_DAYS_SQL, paceCapacity, type PastDay } from "./pace";

// Sunday 29 Nov 2026, 10:00 in Addis.
const NOW = Date.parse("2026-11-29T10:00:00+03:00");
const TODAY = "2026-11-29";

const day = (n: number, throughputMin: number, overrides: Partial<PastDay> = {}): PastDay => ({
  date: shiftDate(TODAY, -n),
  mode: "normal",
  throughputMin,
  anchorMin: 60,
  ...overrides,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

describe("capacity from your real pace", () => {
  it("stays at the cold start with fewer than 5 same-mode days", () => {
    const four = [1, 2, 3, 4].map((n) => day(n, 300));
    expect(paceCapacity({ goodHours: 4, history: four })).toBe(144);
    expect(paceCapacity({ goodHours: 4, mode: "light", history: four })).toBe(72);
    // Light days don't count for a normal day.
    const light = [1, 2, 3, 4, 5, 6].map((n) => day(n, 60, { mode: "light" }));
    expect(paceCapacity({ goodHours: 4, history: light })).toBe(144);
  });

  it("plans at the 40th percentile of the last 10 same-mode days", () => {
    const history = [100, 200, 120, 80, 160, 140, 90, 110, 130, 150, 10, 10].map((min, n) =>
      day(n + 1, min),
    );
    // Last 10: 80 90 100 110 120 130 140 150 160 200 → 40th percentile 116
    expect(paceCapacity({ goodHours: 4, history, anchorMin: 60 })).toBe(116);
    expect(paceCapacity({ goodHours: 4, mode: "off", history })).toBe(0);
  });

  it("compares light days with light days", () => {
    const history = [
      ...[1, 2, 3, 4, 5].map((n) => day(n, 60, { mode: "light" })),
      ...[6, 7, 8, 9, 10].map((n) => day(n, 200)),
    ];
    expect(paceCapacity({ goodHours: 4, mode: "light", history, anchorMin: 60 })).toBe(60);
    expect(paceCapacity({ goodHours: 4, history, anchorMin: 60 })).toBe(200);
  });

  it("scales by the day's free time after anchors against the usual", () => {
    const history = [1, 2, 3, 4, 5].map((n) => day(n, 150, { anchorMin: 0 }));
    // 4 h of meetings: 12 of the usual 16 free hours.
    expect(paceCapacity({ goodHours: 4, history, anchorMin: 240 })).toBe(113);
    // A whole day of anchors: nothing.
    expect(paceCapacity({ goodHours: 4, history, anchorMin: 960 })).toBe(0);
  });

  it("never plans past the finish line", () => {
    const history = [1, 2, 3, 4, 5].map((n) => day(n, 400));
    expect(paceCapacity({ goodHours: 4, history })).toBe(240);
    const light = [1, 2, 3, 4, 5].map((n) => day(n, 400, { mode: "light" }));
    expect(paceCapacity({ goodHours: 4, mode: "light", history: light })).toBe(120);
  });

  it("keeps the median interrupt minutes free", () => {
    expect(interruptReserve([])).toBe(0);
    expect(
      interruptReserve([0, 0, 20, 30, 45].map((minutes, n) => ({ date: `d${n}`, minutes }))),
    ).toBe(20);
  });
});

describe("the packer's days", () => {
  let conn: Conn;
  const query: Query = <T extends Row>(sql: string, params: SqlValue[] = []) =>
    Promise.resolve(
      conn.all(
        sql,
        params.map((value): SqlScalar => (typeof value === "boolean" ? Number(value) : value)),
      ) as T[],
    );

  /** A day you were here with one run of `minutes` at 09:00, on a task made then. */
  function pastDay(n: number, minutes: number, sameDay = false) {
    const date = shiftDate(TODAY, -n);
    const start = Date.parse(`${date}T09:00:00+03:00`);
    conn.run("INSERT INTO day_log (logical_date, first_unlock_at) VALUES (?, ?)", [date, start]);
    if (minutes === 0) return;
    applyOps(
      conn,
      "user",
      "test",
      [
        {
          op: "insert",
          table: "task_items",
          id: `t${n}`,
          values: {
            title: `t${n}`,
            status: "done",
            completed_at: start + minutes * 60_000,
          },
        },
      ],
      sameDay ? start : start - 3 * 86_400_000,
    );
    conn.run(
      `INSERT INTO focus_sessions (id, kind, started_at, planned_min, ended_at, outcome)
       VALUES (?, 'focus', ?, ?, ?, 'completed')`,
      [`s${n}`, start, minutes, start + minutes * 60_000],
    );
    conn.run(
      "INSERT INTO focus_run_tasks (session_id, task_id, position, clean) VALUES (?, ?, 1, 1)",
      [`s${n}`, `t${n}`],
    );
  }

  beforeEach(() => {
    conn = nodeConn(openTestDb());
  });

  it("uses the cold start with too little history", async () => {
    pastDay(1, 300);
    const input = await loadPackInput(query, Date.now());
    expect(input.days.map((d) => d.capacityMin)).toEqual(Array(7).fill(144));
  });

  it("plans from your pace and keeps today's interrupt reserve", async () => {
    // Six days you were here; two had a 30-min task captured and done that day.
    [100, 110, 120, 130, 140].forEach((minutes, n) => pastDay(n + 1, minutes));
    pastDay(6, 30, true);
    pastDay(7, 30, true);
    const input = await loadPackInput(query, Date.now());
    // Last 7 normal days: 30 30 100 110 120 130 140 → 40th percentile 104
    expect(input.days[1]?.capacityMin).toBe(104);
    // Reserve: the median of 0 0 0 0 0 30 30 = 0 → today keeps it all.
    expect(input.days[0]?.capacityMin).toBe(104);
  });

  it("takes the interrupt reserve from today only", async () => {
    [1, 2, 3, 4, 5].forEach((n) => pastDay(n, 60, true));
    const input = await loadPackInput(query, Date.now());
    expect(input.days[0]?.capacityMin).toBe(0);
    expect(input.days[1]?.capacityMin).toBe(60);
  });

  it("gives a day with a long meeting less", async () => {
    [1, 2, 3, 4, 5].forEach((n) => pastDay(n, 160));
    const tomorrow = shiftDate(TODAY, 1);
    const start = Date.parse(`${tomorrow}T10:00:00+03:00`);
    conn.run(
      `INSERT INTO cal_occurrences
         (id, ical_uid, summary, start_at, end_at, local_date, all_day, created_at, updated_at)
       VALUES ('m', 'u', 'Workshop', ?, ?, ?, 0, ?, ?)`,
      [start, start + 480 * 60_000, tomorrow, NOW, NOW],
    );
    const input = await loadPackInput(query, Date.now());
    // 8 of 16 free hours: half of 160.
    expect(input.days[1]?.capacityMin).toBe(80);
    expect(input.days[2]?.capacityMin).toBe(160);
  });
});

describe("PACE_DAYS_SQL", () => {
  it("counts focus on tasks, not focus with no task", () => {
    const db = openTestDb();
    const start = Date.parse("2026-11-28T09:00:00+03:00");
    db.prepare("INSERT INTO day_log (logical_date, first_unlock_at) VALUES ('2026-11-28', ?)").run(
      start,
    );
    db.prepare(
      "INSERT INTO task_items (id, title, status, created_at, updated_at) VALUES ('t1', 'Fix', 'todo', 0, 0)",
    ).run();
    const session = db.prepare(
      `INSERT INTO focus_sessions (id, kind, task_id, area_id, started_at, planned_min, ended_at, outcome)
       VALUES (?, 'focus', ?, NULL, ?, ?, ?, 'completed')`,
    );
    session.run("task", "t1", start, 120, start + 120 * 60_000);
    session.run("area", null, start + 3 * 3_600_000, 90, start + 3 * 3_600_000 + 90 * 60_000);
    expect(db.prepare(PACE_DAYS_SQL).all("2026-11-28", "2026-11-28")).toEqual([
      { date: "2026-11-28", throughput_min: 120 },
    ]);
  });
});
