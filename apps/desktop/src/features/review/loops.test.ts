import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type Op as DbOp } from "../../kernel/db";
import { openTestDb } from "../../test/sqlite";
import { type Conn, nodeConn } from "../../dev/conn";
import { applyOps, type Op } from "../../dev/tx";
import fixture from "./fixtures/open_loops.sql?raw";
import {
  DAY_TOP_SQL,
  firstOnOps,
  loopsParams,
  openLoopsSql,
  swapIndex,
  TOMORROW_START_SQL,
  type TopPin,
  undoFirstOps,
  wakeOps,
} from "./loops";

// Wednesday 11 Nov 2026, 21:30 in Addis Ababa: the night review.
const NOW = Date.parse("2026-11-11T21:30:00+03:00");
const TOMORROW = "2026-11-12";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

describe("open loops", () => {
  it("lists AI-waits, paused lanes, unfinished run tasks and follow-ups due, once each", () => {
    const db = openTestDb();
    db.exec(fixture);
    const rows = db.prepare(openLoopsSql).all(...loopsParams(Date.now()));
    // The same list tasks.rs asserts for the tray's count.
    expect(rows.map((row) => [row.id, row.kind])).toEqual([
      ["a", "agent"],
      ["f", "paused"],
      ["b", "paused"],
      ["e", "unfinished"],
      ["d", "unfinished"],
      ["w3", "waiting"],
      ["w1", "waiting"],
    ]);
  });

  it("drops a loop once it is done, and counts a lane started again as running", () => {
    const db = openTestDb();
    db.exec(fixture);
    db.exec(`UPDATE task_items SET status = 'done' WHERE id = 'a';
      INSERT INTO focus_run_tasks (session_id, task_id, area_id, position) VALUES ('r2', 'b', 'jobb', 3);
      INSERT INTO focus_lane_spans (session_id, task_id, start_at, end_at, end_kind)
        VALUES ('r2', 'b', ${Date.parse("2026-11-11T10:00:00+03:00")},
                ${Date.parse("2026-11-11T10:30:00+03:00")}, 'run_end');`);
    const rows = db.prepare(openLoopsSql).all(...loopsParams(Date.now()));
    expect(rows.map((row) => row.id)).not.toContain("a");
    expect(rows.find((row) => row.id === "b")?.kind).toBe("unfinished");
  });

  it("counts a pause in a run still going up to now", () => {
    const db = openTestDb();
    db.exec(fixture);
    db.exec("UPDATE focus_sessions SET ended_at = NULL WHERE id = 'r2'");
    // f paused at 10:20 and the run is still on at 21:30: well past 20 min.
    const rows = db.prepare(openLoopsSql).all(...loopsParams(Date.now()));
    expect(rows.find((row) => row.id === "f")?.kind).toBe("agent");
  });
});

describe("First tomorrow", () => {
  let conn: Conn;
  let clock = NOW;
  const change = (ops: DbOp[]) => applyOps(conn, "user", "test", ops as Op[], (clock += 1000));
  const pins = () =>
    (conn.all(DAY_TOP_SQL, [TOMORROW]) as unknown as TopPin[]).map((row) => [
      row.position,
      row.task_id,
      row.chosen_by,
    ]);

  beforeEach(() => {
    const db = openTestDb();
    db.exec(fixture);
    conn = nodeConn(db);
  });

  it("pins the task first, moves the others down and undoes in one step", () => {
    change([
      {
        op: "insert",
        table: "task_daily_top",
        id: `${TOMORROW}:1`,
        values: { logical_date: TOMORROW, position: 1, task_id: "d", chosen_by: "default" },
      },
      {
        op: "insert",
        table: "task_daily_top",
        id: `${TOMORROW}:2`,
        values: { logical_date: TOMORROW, position: 2, task_id: "e", chosen_by: "user" },
      },
    ]);
    const before = pins();
    const { ops, undo } = firstOnOps(
      TOMORROW,
      conn.all(DAY_TOP_SQL, [TOMORROW]) as unknown as TopPin[],
      "a",
    );
    change(ops);
    expect(pins()).toEqual([
      [1, "a", "user"],
      [2, "d", "default"],
      [3, "e", "user"],
    ]);
    change(undo);
    expect(pins()).toEqual(before);
  });

  it("moves a task already pinned up to first, and a fourth pin falls off", () => {
    const top: TopPin[] = [
      { id: `${TOMORROW}:1`, position: 1, task_id: "d", chosen_by: "default" },
      { id: `${TOMORROW}:2`, position: 2, task_id: "e", chosen_by: "default" },
      { id: `${TOMORROW}:3`, position: 3, task_id: "a", chosen_by: "default" },
    ];
    for (const row of top)
      change([
        {
          op: "insert",
          table: "task_daily_top",
          id: row.id,
          values: { logical_date: TOMORROW, position: row.position, task_id: row.task_id },
        },
      ]);
    change(firstOnOps(TOMORROW, top, "a").ops);
    expect(pins()).toEqual([
      [1, "a", "user"],
      [2, "d", "default"],
      [3, "e", "default"],
    ]);
    const now = conn.all(DAY_TOP_SQL, [TOMORROW]) as unknown as TopPin[];
    change(firstOnOps(TOMORROW, now, "b").ops);
    expect(pins().map((row) => row[1])).toEqual(["b", "a", "d"]);
    // Already first: nothing to do.
    expect(
      firstOnOps(TOMORROW, conn.all(DAY_TOP_SQL, [TOMORROW]) as unknown as TopPin[], "b"),
    ).toEqual({ ops: [], undo: [], after: ["b", "a", "d"] });
  });

  const top = () => conn.all(DAY_TOP_SQL, [TOMORROW]) as unknown as TopPin[];
  const status = (id: string) =>
    (conn.all("SELECT status FROM task_items WHERE id = ?", [id])[0] as { status: string }).status;

  it("undoes an earlier pin after a later one moved it: only that pin comes off", () => {
    const pinA = firstOnOps(TOMORROW, top(), "a");
    change(pinA.ops);
    const pinB = firstOnOps(TOMORROW, top(), "b");
    change(pinB.ops);
    expect(pins().map((row) => row[1])).toEqual(["b", "a"]);
    change(undoFirstOps(TOMORROW, top(), "a", pinA.after, pinA.undo));
    expect(pins()).toEqual([[1, "b", "user"]]);
    // The latest pin still undoes exactly.
    change(undoFirstOps(TOMORROW, top(), "b", pinB.after, pinB.undo));
    expect(pins()).toEqual([]);
  });

  it("brings back a pin that fell off when nothing changed since", () => {
    for (const [position, task] of [
      [1, "d"],
      [2, "e"],
      [3, "f"],
    ] as const)
      change([
        {
          op: "insert",
          table: "task_daily_top",
          id: `${TOMORROW}:${position}`,
          values: { logical_date: TOMORROW, position, task_id: task, chosen_by: "default" },
        },
      ]);
    const before = pins();
    const pin = firstOnOps(TOMORROW, top(), "a");
    change(pin.ops);
    expect(pins().map((row) => row[1])).toEqual(["a", "d", "e"]);
    change(undoFirstOps(TOMORROW, top(), "a", pin.after, pin.undo));
    expect(pins()).toEqual(before);
  });

  it("puts a waiting follow-up back to to-do so tomorrow shows it, and undo waits again", () => {
    const wake = wakeOps({ id: "w1", kind: "waiting" });
    const pin = firstOnOps(TOMORROW, top(), "w1");
    change([...pin.ops, ...wake.ops]);
    expect(status("w1")).toBe("todo");
    const start = conn.all(TOMORROW_START_SQL, [TOMORROW]) as { id: string }[];
    expect(start[0]?.id).toBe("w1");
    change([...undoFirstOps(TOMORROW, top(), "w1", pin.after, pin.undo), ...wake.undo]);
    expect(status("w1")).toBe("waiting");
    expect(pins()).toEqual([]);
    // Other kinds keep their status.
    expect(wakeOps({ id: "a", kind: "paused" })).toEqual({ ops: [], undo: [] });
  });
});

describe("Tomorrow starts with", () => {
  it("puts tomorrow's pins first, then its ink by deadline, and Swap cycles through them", () => {
    const db = openTestDb();
    db.exec(fixture);
    db.exec(`
      INSERT INTO task_items (id, title, status, finish_by, due_date, created_at, updated_at) VALUES
        ('ink-old', 'Old ink', 'todo', NULL, NULL, 1, 0),
        ('ink-due', 'Due Fri', 'todo', NULL, '2026-11-13', 30, 0),
        ('ink-by', 'Finish by Thu', 'todo', '2026-11-12', NULL, 31, 0),
        ('pencil', 'Later', 'todo', NULL, NULL, 0, 0);
      INSERT INTO ledger_slots (task_id, logical_date, minutes, ink, computed_at) VALUES
        ('ink-old', '${TOMORROW}', 30, 1, 0), ('ink-due', '${TOMORROW}', 30, 1, 0),
        ('ink-by', '${TOMORROW}', 30, 1, 0), ('a', '${TOMORROW}', 30, 1, 0),
        ('pencil', '2026-11-14', 30, 0, 0);
      INSERT INTO task_daily_top (id, logical_date, position, task_id, chosen_by, created_at, updated_at)
        VALUES ('${TOMORROW}:1', '${TOMORROW}', 1, 'a', 'user', 0, 0);`);
    const rows = db
      .prepare(TOMORROW_START_SQL)
      .all(TOMORROW)
      .map((row) => row.id);
    expect(rows).toEqual(["a", "ink-by", "ink-due", "ink-old"]);
    expect([0, 1, 2, 3].map((n) => swapIndex(n, 4))).toEqual([1, 2, 3, 0]);
    expect(swapIndex(0, 0)).toBe(0);
  });
});
