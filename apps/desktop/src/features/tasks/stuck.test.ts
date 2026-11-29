import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type Conn, nodeConn } from "../../dev/conn";
import { applyOps } from "../../dev/tx";
import { openTestDb } from "../../test/sqlite";
import {
  isStuck,
  nextStepOps,
  STUCK_ASKED_KEY,
  STUCK_EVENTS_SQL,
  type StuckEvent,
  stuckAskedOps,
  stuckToAsk,
} from "./stuck";

const NOW = Date.parse("2026-11-29T15:00:00+03:00");
const MIN = 60_000;
const run = (at: number, minutes: number, result: string | null = "open") => ({
  kind: "run" as const,
  at,
  value: minutes,
  result,
});
const told = (at: number, left: number) => ({
  kind: "told" as const,
  at,
  value: left,
  result: null,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

describe("the stuck check", () => {
  it("needs 2 runs", () => {
    expect(isStuck(30, [])).toBe(false);
    expect(isStuck(30, [run(1, 0, "same")])).toBe(false);
  });

  it("is not stuck while time left drops", () => {
    // 120 → 80 → 40
    expect(isStuck(120, [run(1, 40), run(2, 40)])).toBe(false);
    // 30 → 10 (floor) → 10: dropped over the first, flat over the last two
    expect(isStuck(30, [run(1, 20), run(2, 20)])).toBe(false);
  });

  it("is stuck once a task sits at its floor over 2 runs", () => {
    expect(isStuck(30, [run(1, 20), run(2, 20), run(3, 20)])).toBe(true);
    // No estimate: the default 30 min.
    expect(isStuck(null, [run(1, 40), run(2, 10), run(3, 10)])).toBe(true);
  });

  it("reads 'same' check-outs and the times you told", () => {
    expect(isStuck(120, [run(1, 30, "same"), run(2, 30, "same")])).toBe(true);
    // You told 100 left after each run: 120 → 100 → 100? It dropped once, then held.
    expect(isStuck(120, [run(1, 20), told(2, 100), run(3, 20), told(4, 100)])).toBe(false);
    expect(
      isStuck(120, [run(1, 20), told(2, 100), run(3, 20), told(4, 100), run(5, 20), told(6, 110)]),
    ).toBe(true);
    // +50% after two runs: more left than before them.
    expect(isStuck(60, [run(1, 30), told(2, 45), run(3, 30), told(4, 90)])).toBe(true);
  });

  it("asks once per task every 3 days", () => {
    const events: StuckEvent[] = [run(1, 30, "same"), run(2, 30, "same")].map((event) => ({
      ...event,
      task_id: "a",
    }));
    const tasks = [
      { id: "a", estimate_min: 60 },
      { id: "b", estimate_min: 60 },
    ];
    expect([...stuckToAsk(tasks, events, {}, "2026-11-29")]).toEqual(["a"]);
    expect([...stuckToAsk(tasks, events, { a: "2026-11-27" }, "2026-11-29")]).toEqual([]);
    expect([...stuckToAsk(tasks, events, { a: "2026-11-26" }, "2026-11-29")]).toEqual(["a"]);
  });

  it("answers mark the task asked and drop old marks; Next step saves the first step", () => {
    expect(stuckAskedOps("a", { b: "2026-11-20", c: "2026-11-28" }, "2026-11-29")).toEqual([
      {
        op: "upsert",
        table: "core_settings",
        id: STUCK_ASKED_KEY,
        values: { value_json: JSON.stringify({ c: "2026-11-28", a: "2026-11-29" }) },
      },
    ]);
    const ops = nextStepOps("a", "  open the log file ", {}, "2026-11-29");
    expect(ops[0]).toEqual({
      op: "update",
      table: "task_items",
      id: "a",
      values: { first_step: "open the log file" },
    });
    expect(nextStepOps("a", "  ", {}, "2026-11-29")).toHaveLength(1);
  });
});

describe("STUCK_EVENTS_SQL", () => {
  let conn: Conn;
  beforeEach(() => {
    conn = nodeConn(openTestDb());
  });

  function runOf(id: string, task: string, start: number, minutes: number, result = "open") {
    conn.run(
      `INSERT INTO focus_sessions (id, kind, started_at, planned_min, ended_at, outcome)
       VALUES (?, 'focus', ?, ?, ?, 'completed')`,
      [id, start, minutes, start + minutes * MIN],
    );
    conn.run(
      "INSERT INTO focus_run_tasks (session_id, task_id, position, result) VALUES (?, ?, 1, ?)",
      [id, task, result],
    );
  }

  it("lists runs and told times of open tasks touched by 2 runs, and flags the stuck one", () => {
    applyOps(
      conn,
      "user",
      "test",
      [
        {
          op: "insert",
          table: "task_items",
          id: "big",
          values: { title: "big", estimate_min: 120 },
        },
        { op: "insert", table: "task_items", id: "once", values: { title: "once" } },
      ],
      NOW - 10 * 60 * MIN,
    );
    runOf("r1", "big", NOW - 5 * 60 * MIN, 30);
    applyOps(
      conn,
      "user",
      "checkout:r1",
      [{ op: "update", table: "task_items", id: "big", values: { left_min: 100 } }],
      NOW - 4 * 60 * MIN,
    );
    runOf("r2", "big", NOW - 3 * 60 * MIN, 30);
    applyOps(
      conn,
      "user",
      "checkout:r2",
      [{ op: "update", table: "task_items", id: "big", values: { left_min: 130 } }],
      NOW - 2 * 60 * MIN,
    );
    runOf("r3", "once", NOW - 60 * MIN, 20);
    const events = conn.all(STUCK_EVENTS_SQL) as unknown as StuckEvent[];
    expect(events.map((event) => [event.kind, event.task_id, Math.round(event.value)])).toEqual([
      ["run", "big", 30],
      ["told", "big", 100],
      ["run", "big", 30],
      ["told", "big", 130],
    ]);
    expect([
      ...stuckToAsk(
        [
          { id: "big", estimate_min: 120 },
          { id: "once", estimate_min: null },
        ],
        events,
        {},
        "2026-11-29",
      ),
    ]).toEqual(["big"]);
  });

  it("keeps a time left you told again unchanged, so a task that holds is stuck", () => {
    applyOps(
      conn,
      "user",
      "test",
      [
        {
          op: "insert",
          table: "task_items",
          id: "held",
          values: { title: "held", estimate_min: 60 },
        },
      ],
      NOW - 10 * 60 * MIN,
    );
    const tell = (session: string, at: number) =>
      applyOps(
        conn,
        "user",
        `checkout:${session}`,
        [{ op: "update", table: "task_items", id: "held", values: { left_min: 45, left_at: at } }],
        at,
      );
    runOf("h1", "held", NOW - 6 * 60 * MIN, 20);
    tell("h1", NOW - 5 * 60 * MIN);
    runOf("h2", "held", NOW - 4 * 60 * MIN, 20);
    tell("h2", NOW - 3 * 60 * MIN);
    runOf("h3", "held", NOW - 2 * 60 * MIN, 20);
    tell("h3", NOW - 60 * MIN);
    // A change that leaves the time left alone is not a told time.
    applyOps(
      conn,
      "user",
      "test",
      [{ op: "update", table: "task_items", id: "held", values: { title: "held!" } }],
      NOW - 30 * MIN,
    );
    const events = conn.all(STUCK_EVENTS_SQL) as unknown as StuckEvent[];
    expect(events.map((event) => [event.kind, Math.round(event.value)])).toEqual([
      ["run", 20],
      ["told", 45],
      ["run", 20],
      ["told", 45],
      ["run", 20],
      ["told", 45],
    ]);
    expect(isStuck(60, events)).toBe(true);
  });
});
