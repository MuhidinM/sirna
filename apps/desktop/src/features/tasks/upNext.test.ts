import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openTestDb } from "../../test/sqlite";
import fixture from "./fixtures/up_next.sql?raw";
import forwardFixture from "./fixtures/forward_lead.sql?raw";
import { upNextParams, upNextSql } from "./upNext";

const now = Date.parse("2026-11-11T12:00:00+03:00");

/** The order the fixture must give; tasks.rs asserts the same list. */
const EXPECTED = [
  "hand",
  "due-past",
  "due-tom",
  "pinned",
  "stale",
  "planned",
  "ja1",
  "jb1",
  "due-far",
  "c1",
  "n1",
  "ja2",
  "jb2",
  "old-run",
  "step1",
];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
});
afterEach(() => vi.useRealTimers());

const order = (db: ReturnType<typeof openTestDb>, limit = 50) =>
  db
    .prepare(upNextSql)
    .all(...upNextParams(Date.now(), limit))
    .map((row) => row.id);

describe("Up next", () => {
  it("orders in hand, due soon, pinned, planned, then jobs taking turns, then oldest", () => {
    const db = openTestDb();
    db.exec(fixture);
    expect(order(db)).toEqual(EXPECTED);
  });

  it("says why each task is where it is", () => {
    const db = openTestDb();
    db.exec(fixture);
    const tiers = db
      .prepare(upNextSql)
      .all(...upNextParams(Date.now(), 7))
      .map((row) => row.tier);
    expect(tiers).toEqual([0, 1, 1, 2, 3, 3, 4]);
  });

  it("stops at the limit", () => {
    const db = openTestDb();
    db.exec(fixture);
    expect(order(db, 3)).toEqual(EXPECTED.slice(0, 3));
  });

  it("keeps a task in hand when its lane's done was undone, and offers a timed task once its time passes", () => {
    const db = openTestDb();
    db.exec(fixture);
    // The lane said done, then the task was reopened (undo): it is open work again.
    db.exec("UPDATE focus_run_tasks SET result = 'done' WHERE task_id = 'hand'");
    vi.setSystemTime(Date.parse("2026-11-11T15:30:00+03:00"));
    const ids = order(db);
    expect(ids[0]).toBe("hand");
    // Now past 15:00 and 14:00: both are offered.
    expect(ids).toContain("timed-later");
    expect(ids).toContain("remind-later");
    // A task done in its lane is not offered at all.
    db.exec("UPDATE task_items SET status = 'done' WHERE id = 'hand'");
    expect(order(db)[0]).toBe("due-past");
  });

  it("gives every job a turn before any job gets a second", () => {
    const db = openTestDb();
    const add = db.prepare(
      "INSERT INTO task_items (id, title, area_id, created_at, updated_at) VALUES (?, ?, ?, ?, 0)",
    );
    add.run("a1", "a1", "joba", 1);
    add.run("a2", "a2", "joba", 2);
    add.run("a3", "a3", "joba", 3);
    add.run("b1", "b1", "jobb", 4);
    add.run("h1", "h1", "jobhunt", 0);
    // The job hunt as a plain area here: a Forward area would lead (below).
    db.exec("UPDATE area_items SET forward = 0");
    expect(order(db)).toEqual(["a1", "b1", "h1", "a2", "a3"]);
  });
});

/** The order forward_lead.sql must give; tasks.rs asserts the same list. */
const FORWARD_EXPECTED = [
  "f-follow",
  "interview",
  "f-kifiya",
  "f-learn",
  "n1",
  "f-prep",
  "f-safari",
  "f-later",
];

describe("The Forward lead", () => {
  const forward = () => {
    const db = openTestDb();
    db.exec(forwardFixture);
    return db;
  };
  const first = (db: ReturnType<typeof openTestDb>) => {
    const row = db.prepare(upNextSql).get(...upNextParams(Date.now(), 50));
    return row ? [row.id, row.tier] : null;
  };

  it("puts one Forward task first, and an evergreen task only there", () => {
    const db = forward();
    expect(order(db)).toEqual(FORWARD_EXPECTED);
    expect(first(db)).toEqual(["f-follow", -1]);
  });

  it("follows the job-hunt honesty order: follow-up, drill, find leads, apply, learning", () => {
    const db = forward();
    // The due follow-up is sent: an interview is on Friday, so drill.
    db.exec("UPDATE task_items SET status = 'done' WHERE id = 'f-follow'");
    expect(first(db)).toEqual(["f-prep", -1]);
    // The interview is past: only 2 open leads, so find more.
    db.exec("DELETE FROM task_items WHERE id = 'interview'");
    expect(first(db)).toEqual(["f-find", -1]);
    // A third lead: apply to the oldest.
    db.exec(`INSERT INTO task_items (id, title, area_id, forward_kind, lead, created_at, updated_at)
             VALUES ('f-awash', 'Apply to Awash', 'jobhunt', 'apply', 'awash', 9, 0)`);
    expect(first(db)).toEqual(["f-kifiya", -1]);
    expect(order(db)).not.toContain("f-find");
  });

  it("offers learning first only while no count bar is behind", () => {
    const db = forward();
    db.exec("UPDATE task_items SET status = 'done' WHERE id = 'f-follow'");
    db.exec("DELETE FROM task_items WHERE id = 'interview'");
    // Bar met: 1 application a week, and one went out on Monday.
    db.exec("UPDATE forward_goals SET weekly_target = 1");
    db.exec(`INSERT INTO task_items (id, title, status, area_id, forward_kind, lead, completed_at, created_at, updated_at)
             VALUES ('sent', 'Apply to Zemen', 'done', 'jobhunt', 'apply', 'zemen', ${Date.parse("2026-11-09T10:00:00+03:00")}, 0, 0)`);
    expect(first(db)).toEqual(["f-learn", -1]);
    // Sent last week (Sunday night, before Monday 03:00): the bar is behind again.
    db.exec(
      `UPDATE task_items SET completed_at = ${Date.parse("2026-11-09T02:30:00+03:00")} WHERE id = 'sent'`,
    );
    expect(first(db)).toEqual(["f-find", -1]);
    // No bars at all: shots first.
    db.exec("DELETE FROM forward_goals");
    expect(first(db)).toEqual(["f-find", -1]);
  });

  it("stops leading once today has a Forward run of 20 min", () => {
    const db = forward();
    const start = Date.parse("2026-11-11T09:00:00+03:00");
    db.exec(`INSERT INTO focus_sessions (id, kind, started_at, planned_min, ended_at, outcome)
             VALUES ('r1', 'focus', ${start}, 25, ${start + 15 * 60_000}, 'completed')`);
    db.exec(
      "INSERT INTO focus_run_tasks (session_id, task_id, area_id, position) VALUES ('r1', 'f-learn', 'coding', 1)",
    );
    // 15 minutes is not enough.
    expect(first(db)?.[1]).toBe(-1);
    db.exec(`UPDATE focus_sessions SET ended_at = ${start + 20 * 60_000}`);
    const ids = order(db);
    // The run's task is in hand; nothing leads.
    expect(ids.slice(0, 2)).toEqual(["f-learn", "f-follow"]);
    expect(ids).not.toContain("f-find");
    // A run in a plain area doesn't count.
    db.exec("UPDATE focus_run_tasks SET task_id = 'n1', area_id = NULL");
    db.exec("UPDATE focus_sessions SET area_id = NULL");
    expect(first(db)).toEqual(["f-follow", -1]);
  });

  it("keeps an evergreen task to do when it is ticked, with the tick's time", () => {
    const db = forward();
    db.exec("UPDATE task_items SET status = 'done', completed_at = 42 WHERE id = 'f-find'");
    expect(
      db.prepare("SELECT status, completed_at FROM task_items WHERE id = 'f-find'").get(),
    ).toEqual({
      status: "todo",
      completed_at: 42,
    });
  });
});
