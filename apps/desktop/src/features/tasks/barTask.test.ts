import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { nodeConn } from "../../dev/conn";
import { applyOps, type Op } from "../../dev/tx";
import { openTestDb } from "../../test/sqlite";
import { barTaskId, barTaskOps, ensureBarTasks } from "../forward/forward";
import { upNextParams, upNextSql } from "./upNext";

// Wednesday 11 Nov 2026, noon Addis; the week began Monday 9 Nov 03:00.
const now = Date.parse("2026-11-11T12:00:00+03:00");
const monday = Date.parse("2026-11-09T09:00:00+03:00");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
});
afterEach(() => vi.useRealTimers());

const ids = (db: ReturnType<typeof openTestDb>) =>
  db
    .prepare(upNextSql)
    .all(...upNextParams(Date.now(), 50))
    .map((row) => row.id);

function setUp() {
  const db = openTestDb();
  db.exec(`INSERT INTO forward_goals (id, kind, unit, weekly_target, created_at, updated_at)
    VALUES ('g-prep', 'prep', 'minutes', 180, 0, 0)`);
  db.exec(`INSERT INTO task_items (id, title, status, created_at, updated_at)
    VALUES ('job', 'Job task', 'todo', 0, 0)`);
  return db;
}

describe("the standing hours task (#236)", () => {
  it("is made once for an hours bar, in its own area", async () => {
    const db = setUp();
    const conn = nodeConn(db);
    const read = <T>(sql: string) => Promise.resolve(db.prepare(sql).all() as T[]);
    const write = (ops: Op[]) =>
      Promise.resolve(applyOps(conn, "system", "forward", ops, Date.now()));
    await ensureBarTasks(read, write);
    await ensureBarTasks(read, write);
    const rows = db
      .prepare(
        "SELECT id, title, area_id, evergreen, forward_kind FROM task_items WHERE evergreen = 1",
      )
      .all();
    expect(rows).toEqual([
      {
        id: barTaskId("prep"),
        title: "Interview prep",
        area_id: "jobhunt",
        evergreen: 1,
        forward_kind: "prep",
      },
    ]);
  });

  it("is offered in Up next while its bar is behind, and not once it is met", () => {
    const db = setUp();
    applyOps(nodeConn(db), "system", "forward", barTaskOps("prep", ["jobhunt"]), Date.now());
    expect(ids(db)).toContain(barTaskId("prep"));
    // Three hours of runs on it this week meet the bar.
    db.exec(`INSERT INTO focus_sessions (id, kind, started_at, ended_at, paused_ms, planned_min,
               task_id, area_id)
             VALUES ('s1', 'focus', ${monday}, ${monday + 180 * 60_000}, 0, 180,
               '${barTaskId("prep")}', 'jobhunt')`);
    expect(ids(db)).not.toContain(barTaskId("prep"));
    expect(ids(db)).toContain("job");
  });
});
