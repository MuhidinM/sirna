import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import checkoutRs from "../../../src-tauri/src/checkout.rs?raw";
import { openTestDb } from "../../test/sqlite";
import { type BlockRow } from "./now";
import {
  AHEAD_SQL,
  type AheadRow,
  aheadRows,
  DONE_TODAY_LIST_SQL,
  enterStartsRun,
  type EnterKey,
  INK_LEFT_SQL,
  nextRunText,
  RUN_COUNTS_FROM_MIN,
  RUNS_TODAY_SQL,
  runDots,
  runsTodayParams,
  routineStatus,
  routineTally,
  ROUTINE_WEEK_SQL,
  setTimeRows,
} from "./openToday";

// Wednesday 11 Nov 2026, 10:00 in Addis Ababa.
const NOW = Date.parse("2026-11-11T10:00:00+03:00");
const DAY_START = Date.parse("2026-11-11T03:00:00+03:00");
const TODAY = "2026-11-11";
const at = (hhmm: string, date = TODAY) => Date.parse(`${date}T${hhmm}:00+03:00`);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

describe("Enter to start", () => {
  const enter: EnterKey = {
    key: "Enter",
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    repeat: false,
    defaultPrevented: false,
  };

  it("starts the proposed run when nothing else has focus", () => {
    expect(enterStartsRun(enter, { tagName: "BODY" }, true)).toBe(true);
    expect(enterStartsRun(enter, null, true)).toBe(true);
  });

  it("leaves Enter to a focused control, a modifier, a held key, or no proposal", () => {
    expect(enterStartsRun(enter, { tagName: "BUTTON" }, true)).toBe(false);
    expect(enterStartsRun(enter, { tagName: "input" }, true)).toBe(false);
    expect(enterStartsRun(enter, { tagName: "TEXTAREA" }, true)).toBe(false);
    expect(enterStartsRun({ ...enter, ctrlKey: true }, null, true)).toBe(false);
    expect(enterStartsRun({ ...enter, repeat: true }, null, true)).toBe(false);
    expect(enterStartsRun({ ...enter, defaultPrevented: true }, null, true)).toBe(false);
    expect(enterStartsRun({ ...enter, key: " " }, null, true)).toBe(false);
    // A run already on, or nothing up next.
    expect(enterStartsRun(enter, null, false)).toBe(false);
  });
});

describe("At set times", () => {
  const block = (over: Partial<BlockRow>): BlockRow => ({
    id: "b",
    start_at: at("07:00"),
    end_at: at("08:00"),
    kind: "routine",
    area_id: null,
    task_id: null,
    title: "Gym",
    status: "planned",
    color: null,
    task_title: null,
    ...over,
  });

  it("lists anchors in time order, past, now or later, without the rest background", () => {
    const rows = setTimeRows(
      [
        block({
          id: "call",
          kind: "fixed",
          title: "Call",
          start_at: at("15:00"),
          end_at: at("15:00"),
          task_title: "Call the bank",
        }),
        block({ id: "gym" }),
        block({ id: "lunch", title: "Lunch", start_at: at("09:30"), end_at: at("10:30") }),
        block({ id: "rest", kind: "rest", start_at: at("03:00"), end_at: at("23:00") }),
        block({
          id: "review",
          title: "Night review",
          start_at: at("21:30"),
          end_at: at("21:45"),
          status: "skipped",
        }),
      ],
      NOW,
    );
    expect(rows.map((row) => [row.id, row.time, row.title, row.state])).toEqual([
      ["gym", "07:00–08:00", "Gym", "past"],
      ["lunch", "09:30–10:30", "Lunch", "now"],
      ["call", "15:00", "Call the bank", "later"],
      ["review", "21:30–21:45", "Night review", "later"],
    ]);
    expect(rows.at(-1)?.skipped).toBe(true);
  });
});

describe("the finish line and done today", () => {
  it("draws k of 8 runs as dots, and just the count on a day off", () => {
    expect(runDots(3, 8)).toEqual({ label: "3 of 8 runs", dots: "●●●○○○○○" });
    expect(runDots(9, 8)).toEqual({ label: "9 of 8 runs", dots: "●●●●●●●●●" });
    expect(runDots(1, 0)).toEqual({ label: "1 run", dots: "●" });
    expect(runDots(0, 0)).toEqual({ label: "0 runs", dots: "" });
  });

  it("counts today's runs as the check-out does, and lists what got done", () => {
    const db = openTestDb();
    db.exec(`
      INSERT INTO task_items (id, title, status, completed_at, created_at, updated_at) VALUES
        ('a', 'Login bug', 'done', ${at("08:20")}, 0, 0),
        ('b', 'Invoice', 'done', ${at("09:10")}, 0, 0),
        ('old', 'Yesterday', 'done', ${at("20:00", "2026-11-10")}, 0, 0),
        ('c', 'Open', 'todo', NULL, 0, 0);
      INSERT INTO focus_sessions (id, kind, started_at, planned_min, paused_ms, ended_at, run_of) VALUES
        ('r1', 'focus', ${at("08:00")}, 30, 0, ${at("08:30")}, NULL),
        ('short', 'focus', ${at("08:40")}, 30, 0, ${at("08:45")}, NULL),
        ('plus5', 'focus', ${at("08:30")}, 5, 0, ${at("08:35")}, 'r1'),
        ('r2', 'focus', ${at("09:00")}, 30, 0, ${at("09:30")}, NULL),
        ('going', 'focus', ${at("09:40")}, 30, 0, NULL, NULL),
        ('y', 'focus', ${at("20:00", "2026-11-10")}, 30, 0, ${at("20:30", "2026-11-10")}, NULL);
      INSERT INTO focus_run_tasks (session_id, task_id, position) VALUES
        ('r1', 'a', 1), ('short', 'c', 1), ('plus5', 'a', 1), ('r2', 'b', 1), ('going', 'c', 1), ('y', 'c', 1);`);
    expect(db.prepare(RUNS_TODAY_SQL).get(...runsTodayParams(DAY_START))).toEqual({ n: 2 });
    expect(
      db
        .prepare(DONE_TODAY_LIST_SQL)
        .all(DAY_START)
        .map((row) => row.id),
    ).toEqual(["b", "a"]);
  });
});

describe("what counts as a run", () => {
  it("uses checkout.rs's minimum, so Today counts as the toast's Run N", () => {
    const rust = /pub const RUN_COUNTS_FROM_MIN: i64 = (\d+);/.exec(checkoutRs)?.[1];
    expect(Number(rust)).toBe(RUN_COUNTS_FROM_MIN);
    expect(checkoutRs).toContain("features/focus/queries/counted_run.sql");
  });
});

describe("Ahead once today's ink is done", () => {
  it("offers the next day's tasks only when today's ink has nothing left", () => {
    const db = openTestDb();
    db.exec(`
      INSERT INTO task_items (id, title, status, created_at, updated_at) VALUES
        ('t1', 'Today ink', 'done', 1, 0),
        ('f1', 'Friday one', 'todo', 2, 0),
        ('f2', 'Friday two', 'todo', 3, 0),
        ('s1', 'Saturday', 'todo', 4, 0),
        ('up', 'In Up next', 'todo', 5, 0);
      INSERT INTO ledger_slots (task_id, logical_date, minutes, ink, computed_at) VALUES
        ('t1', '${TODAY}', 30, 1, 0),
        ('up', '2026-11-13', 30, 0, 0),
        ('f1', '2026-11-13', 30, 0, 0),
        ('f2', '2026-11-13', 30, 0, 0),
        ('s1', '2026-11-14', 30, 0, 0);`);
    const inkLeft = (db.prepare(INK_LEFT_SQL).get(TODAY) as { n: number }).n;
    expect(inkLeft).toBe(0);
    const rows = db.prepare(AHEAD_SQL).all(TODAY) as unknown as AheadRow[];
    const ahead = aheadRows(inkLeft, rows, new Set(["up"]));
    expect(ahead?.day).toBe("2026-11-13");
    expect(ahead?.tasks.map((task) => task.id)).toEqual(["f1", "f2"]);
    // Today's ink still has work: no Ahead rows.
    db.exec("UPDATE task_items SET status = 'todo' WHERE id = 't1'");
    const left = (db.prepare(INK_LEFT_SQL).get(TODAY) as { n: number }).n;
    expect(aheadRows(left, rows, new Set())).toBeNull();
    expect(aheadRows(0, [], new Set())).toBeNull();
  });
});

describe("the next run line", () => {
  it("names the first task and counts the rest", () => {
    expect(nextRunText(["Login bug", "Invoice", "Kifiya"])).toBe("Next run · Login bug +2");
    expect(nextRunText(["Login bug"])).toBe("Next run · Login bug");
    expect(nextRunText([])).toBe("Nothing up next");
  });
});

describe("routines on Today (#236)", () => {
  it("ticks Done or Skip, and the same button puts it back", () => {
    expect(routineStatus({ done: false, skipped: false }, "done")).toBe("done");
    expect(routineStatus({ done: true, skipped: false }, "done")).toBe("planned");
    expect(routineStatus({ done: true, skipped: false }, "skipped")).toBe("skipped");
    expect(routineStatus({ done: false, skipped: true }, "skipped")).toBe("planned");
  });

  it("counts each routine's week so far", () => {
    const db = openTestDb();
    const add = (id: string, date: string, status: string) =>
      db
        .prepare(
          `INSERT INTO day_blocks (id, logical_date, start_at, end_at, kind, title, status, created_at, updated_at)
           VALUES (?, ?, 0, 0, 'routine', 'Quran', ?, 0, 0)`,
        )
        .run(id, date, status);
    add("a", "2026-11-30", "done");
    add("b", "2026-12-01", "skipped");
    add("c", "2026-12-02", "planned");
    add("old", "2026-11-29", "done");
    const rows = db.prepare(ROUTINE_WEEK_SQL).all("2026-11-30", "2026-12-01") as {
      title: string;
      done: number;
      planned: number;
    }[];
    expect(rows).toEqual([{ title: "Quran", done: 1, planned: 2 }]);
    expect(routineTally(rows[0])).toBe("1 of 2 this week");
    expect(routineTally(undefined)).toBe("");
  });
});
