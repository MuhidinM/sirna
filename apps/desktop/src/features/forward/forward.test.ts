import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { nodeConn } from "../../dev/conn";
import { applyOps, type Op } from "../../dev/tx";
import { openTestDb } from "../../test/sqlite";
import fixture from "./fixtures/shots.sql?raw";
import {
  addGoalOp,
  addWorkdays,
  type BarRow,
  barsLine,
  ensureEvergreen,
  evergreenId,
  evergreenOps,
  followAsk,
  FOLLOW_ASK_SQL,
  followOps,
  forwardWeek,
  missedAnswerOps,
  missedBar,
  missedQuestion,
  readAsked,
  shotsParams,
  shotsSql,
  skipFollowOp,
  unitOf,
} from "./forward";

const now = Date.parse("2026-11-11T12:00:00+03:00");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
});
afterEach(() => vi.useRealTimers());

const bars = (db: ReturnType<typeof openTestDb>, back = 0) =>
  db.prepare(shotsSql).all(...shotsParams(Date.now(), back)) as unknown as BarRow[];

/** What shots.sql must give for the fixture; tasks.rs asserts the same. */
const EXPECTED = [
  ["g-apply", 3],
  ["g-reach", 3],
  ["g-shots", 5],
  ["g-learn", 90],
  ["g-prep", 45],
];

describe("The week", () => {
  it("starts on Monday at 03:00 Addis time", () => {
    expect(forwardWeek(Date.now())).toEqual({
      monday: "2026-11-09",
      start: Date.parse("2026-11-09T03:00:00+03:00"),
      end: Date.parse("2026-11-16T03:00:00+03:00"),
    });
    // Monday 02:59 is still Sunday's logical day: last week.
    expect(forwardWeek(Date.parse("2026-11-16T02:59:00+03:00")).monday).toBe("2026-11-09");
    expect(forwardWeek(Date.parse("2026-11-16T03:00:00+03:00")).monday).toBe("2026-11-16");
    expect(forwardWeek(Date.now(), 2).monday).toBe("2026-10-26");
  });
});

describe("Shots and bars", () => {
  it("counts one shot per lead a week, a shot with no lead on its own", () => {
    const db = openTestDb();
    db.exec(fixture);
    expect(bars(db).map((bar) => [bar.id, bar.done])).toEqual(EXPECTED);
  });

  it("adds shared run minutes for hours bars, and Forward-area time as learning", () => {
    const db = openTestDb();
    db.exec(fixture);
    // A run with two lanes and no lane times, 40 min: each task gets 20.
    const start = Date.parse("2026-11-11T13:00:00+03:00");
    db.exec(`INSERT INTO focus_sessions (id, kind, started_at, planned_min, ended_at, outcome)
             VALUES ('run', 'focus', ${start}, 40, ${start + 40 * 60_000}, 'completed')`);
    db.exec(`INSERT INTO focus_run_tasks (session_id, task_id, area_id, position) VALUES
             ('run', 'l1', 'coding', 1), ('run', 'n1', 'admin', 2)`);
    expect(bars(db).find((bar) => bar.id === "g-learn")?.done).toBe(110);
  });

  it("counts last week on its own", () => {
    const db = openTestDb();
    db.exec(fixture);
    const last = bars(db, 1);
    expect(last.find((bar) => bar.id === "g-apply")?.done).toBe(1);
    expect(last.find((bar) => bar.id === "g-learn")?.done).toBe(60);
  });

  it("reads as one line: Applied 3/5 · Learn 1.5/4 h", () => {
    const db = openTestDb();
    db.exec(fixture);
    expect(barsLine(bars(db))).toBe(
      "Applied 3/5 · Reached out 3/3 · Shots 5/10 · Learn 1.5/4 h · Prep 0.8/2 h",
    );
    expect(barsLine([])).toBe("");
  });

  it("writes bars as counts for shots and minutes for learning", () => {
    expect(unitOf("apply")).toBe("count");
    expect(unitOf("learn")).toBe("minutes");
    expect(addGoalOp("prep", 120, "g")).toEqual({
      op: "insert",
      table: "forward_goals",
      id: "g",
      values: { kind: "prep", unit: "minutes", weekly_target: 120 },
    });
  });
});

describe("Apply, then follow up", () => {
  it("is due 3 working days on", () => {
    expect(addWorkdays("2026-11-11", 3)).toBe("2026-11-16"); // Wed → Mon
    expect(addWorkdays("2026-11-09", 3)).toBe("2026-11-12"); // Mon → Thu
    expect(followAsk("2026-11-09")).toBe("Follow up Thu 12 Nov?");
  });

  it("asks once for an application ticked today, and one tap makes the follow-up", () => {
    const db = openTestDb();
    const dayStart = Date.parse("2026-11-11T03:00:00+03:00");
    const done = Date.now() - 60_000;
    db.exec(`INSERT INTO task_items (id, title, status, area_id, forward_kind, lead, completed_at, created_at, updated_at) VALUES
             ('a', 'Apply to Kifiya', 'done', 'jobhunt', 'apply', 'kifiya', ${done}, 0, 0),
             ('b', 'Applied at the bank', 'done', 'jobhunt', 'apply', NULL, ${done}, 0, 0),
             ('old', 'Apply to Zemen', 'done', 'jobhunt', 'apply', 'zemen', ${dayStart - 60_000}, 0, 0)`);
    const ask = () =>
      db
        .prepare(FOLLOW_ASK_SQL)
        .all(dayStart)
        .map((row) => row.id);
    expect(ask()).toEqual(["a", "b"]);
    const [op] = followOps(
      { id: "a", title: "Apply to Kifiya", lead: "kifiya", area_id: "jobhunt" },
      "2026-11-11",
      "f",
    );
    expect(op).toMatchObject({
      op: "insert",
      table: "task_items",
      values: {
        title: "Follow up: Kifiya",
        forward_kind: "follow",
        lead: "kifiya",
        area_id: "jobhunt",
        due_date: "2026-11-16",
      },
    });
    db.exec(`INSERT INTO task_items (id, title, status, area_id, forward_kind, lead, due_date, origin, created_at, updated_at)
             VALUES ('f', 'Follow up: Kifiya', 'todo', 'jobhunt', 'follow', 'kifiya', '2026-11-16', 'follow:a', ${Date.now()}, 0)`);
    expect(ask()).toEqual(["b"]);
    // Ticked again later, or its follow-up deleted: still answered.
    db.exec(`UPDATE task_items SET completed_at = ${Date.now() + 60_000} WHERE id = 'a'`);
    db.exec(`UPDATE task_items SET deleted_at = ${Date.now()} WHERE id = 'f'`);
    expect(ask()).toEqual(["b"]);
    // "Not now" on the other.
    const skip = skipFollowOp([], "b");
    if (skip.op !== "upsert") throw new Error("not an upsert");
    db.prepare(
      "INSERT INTO core_settings (key, value_json, updated_at) VALUES ('forward.follow_skip', ?, 0)",
    ).run(String(skip.values.value_json));
    expect(ask()).toEqual([]);
  });
});

describe("Find 3 leads", () => {
  const setup = () => {
    const db = openTestDb();
    const read = (sql: string) => Promise.resolve(db.prepare(sql).all() as { id: string }[]);
    const write = (ops: Op[]) => {
      applyOps(nodeConn(db), "system", "forward", ops, Date.now());
      return Promise.resolve();
    };
    const evergreen = () =>
      db.prepare("SELECT id, title, area_id, deleted_at FROM task_items WHERE evergreen = 1").all();
    return { db, read, write, evergreen };
  };

  it("is made once, in the job hunt", async () => {
    const { read, write, evergreen } = setup();
    await ensureEvergreen(read, write);
    await ensureEvergreen(read, write);
    expect(evergreen()).toEqual([
      { id: "find-leads:jobhunt", title: "Find 3 leads", area_id: "jobhunt", deleted_at: null },
    ]);
  });

  it("is made once when two first uses race (StrictMode runs the effect twice)", async () => {
    const { read, write, evergreen } = setup();
    const results = await Promise.allSettled([
      ensureEvergreen(read, write),
      ensureEvergreen(read, write),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(evergreen()).toHaveLength(1);
  });

  it("stays gone once deleted", async () => {
    const { read, write, evergreen } = setup();
    await ensureEvergreen(read, write);
    await write([{ op: "delete", table: "task_items", id: evergreenId("jobhunt") }]);
    await ensureEvergreen(read, write);
    expect(evergreen()).toEqual([expect.objectContaining({ deleted_at: expect.any(Number) })]);
  });

  it("is no shot and no learning when ticked and worked on", () => {
    const db = openTestDb();
    applyOps(nodeConn(db), "system", "forward", evergreenOps("jobhunt"), Date.now());
    applyOps(
      nodeConn(db),
      "user",
      null,
      [
        {
          op: "update",
          table: "task_items",
          id: evergreenId("jobhunt"),
          values: { status: "done", completed_at: Date.now() },
        },
      ],
      Date.now(),
    );
    db.exec(`INSERT INTO forward_goals (id, kind, unit, weekly_target, created_at, updated_at) VALUES
             ('g-shots', 'shots', 'count', 5, 1, 0), ('g-learn', 'learn', 'minutes', 60, 2, 0)`);
    db.exec(`INSERT INTO focus_sessions (id, kind, task_id, area_id, started_at, planned_min, ended_at, outcome)
             VALUES ('s', 'focus', '${evergreenId("jobhunt")}', 'jobhunt', ${now - 3_600_000}, 30,
                     ${now - 1_800_000}, 'completed')`);
    expect(bars(db).map((bar) => [bar.id, bar.done])).toEqual([
      ["g-shots", 0],
      ["g-learn", 0],
    ]);
    expect(
      db.prepare("SELECT status FROM task_items WHERE id = ?").get(evergreenId("jobhunt")),
    ).toEqual({ status: "todo" });
  });
});

describe("Missed bars", () => {
  const bar = (done: number, created = 0): BarRow => ({
    id: "g",
    kind: "apply",
    unit: "count",
    weekly_target: 5,
    created_at: created,
    done,
  });
  const start = Date.parse("2026-10-26T03:00:00+03:00");

  it("asks once after two missed weeks running", () => {
    const missed = missedBar([bar(3)], [bar(4)], start, "2026-11-09", {});
    expect(missed).toEqual({ id: "g", kind: "apply", unit: "count", target: 5, lower: 4 });
    expect(missed && missedQuestion(missed)).toBe("Keep 5 applications a week, or lower to 4?");
    // One week met: no question.
    expect(missedBar([bar(3)], [bar(5)], start, "2026-11-09", {})).toBeNull();
    // A bar set during those weeks: not yet.
    expect(missedBar([bar(3, start + 1)], [bar(4, start + 1)], start, "2026-11-09", {})).toBeNull();
    // Asked last week: not again; two weeks after asking it may ask again.
    expect(missedBar([bar(3)], [bar(4)], start, "2026-11-09", { g: "2026-11-02" })).toBeNull();
    expect(missedBar([bar(3)], [bar(4)], start, "2026-11-23", { g: "2026-11-09" })).not.toBeNull();
  });

  it("offers an hour less for an hours bar", () => {
    const hoursBar: BarRow = { ...bar(60), kind: "learn", unit: "minutes", weekly_target: 240 };
    const missed = missedBar([hoursBar], [hoursBar], start, "2026-11-09", {});
    expect(missed && missedQuestion(missed)).toBe(
      "Keep 4 hours of learning a week, or lower to 3?",
    );
  });

  it("Lower sets the bar; either answer is remembered", () => {
    const missed = missedBar([bar(3)], [bar(4)], start, "2026-11-09", {});
    if (!missed) throw new Error("no question");
    expect(missedAnswerOps(missed, true, {}, "2026-11-09")).toEqual([
      { op: "update", table: "forward_goals", id: "g", values: { weekly_target: 4 } },
      {
        op: "upsert",
        table: "core_settings",
        id: "forward.missed_asked",
        values: { value_json: '{"g":"2026-11-09"}' },
      },
    ]);
    expect(missedAnswerOps(missed, false, {}, "2026-11-09")).toHaveLength(1);
    expect(readAsked('{"g":"2026-11-09","x":3}')).toEqual({ g: "2026-11-09" });
    expect(readAsked("not json")).toEqual({});
  });
});
