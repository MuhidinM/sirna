import { describe, expect, it } from "vitest";

import { openTestDb } from "../../test/sqlite";
import { readTaskTimes, TASK_TIMES_SQL, taskTimeText } from "./taskTime";

const T0 = Date.parse("2026-11-11T09:00:00+03:00");
const at = (minutes: number) => T0 + minutes * 60_000;

type Db = ReturnType<typeof openTestDb>;

/** A finished run of `tasks`, each lane running the whole run. */
function run(db: Db, id: string, from: number, to: number, tasks: string[]) {
  db.prepare(
    `INSERT INTO focus_sessions (id, kind, started_at, planned_min, paused_ms, ended_at, outcome)
     VALUES (?, 'focus', ?, ?, 0, ?, 'completed')`,
  ).run(id, at(from), to - from, at(to));
  tasks.forEach((task, position) => {
    db.prepare("INSERT INTO focus_run_tasks (session_id, task_id, position) VALUES (?, ?, ?)").run(
      id,
      task,
      position,
    );
    db.prepare(
      "INSERT INTO focus_lane_spans (session_id, task_id, start_at, end_at, end_kind) VALUES (?, ?, ?, ?, 'run_end')",
    ).run(id, task, at(from), at(to));
  });
}

describe("how long a task took (#250)", () => {
  it("adds up every run a task was in, shared runs split fairly", () => {
    const db = openTestDb();
    db.exec(`INSERT INTO task_items (id, title, created_at, updated_at) VALUES
      ('big', 'Big task', 0, 0), ('side', 'Side task', 0, 0)`);
    // Four runs of the big task: 30 + 30 + 25, and one 20-min run shared with another task.
    run(db, "r1", 0, 30, ["big"]);
    run(db, "r2", 40, 70, ["big"]);
    run(db, "r3", 80, 105, ["big"]);
    run(db, "r4", 120, 140, ["big", "side"]);
    const times = readTaskTimes(
      db.prepare(TASK_TIMES_SQL).all() as { task_id: string; minutes: number; runs: number }[],
    );
    expect(times.get("big")).toEqual({ minutes: 95, runs: 4 });
    expect(times.get("side")).toEqual({ minutes: 10, runs: 1 });
    expect(taskTimeText(times.get("big"))).toBe("1 h 35 min · 4 runs");
    expect(taskTimeText(times.get("side"))).toBe("10 min · 1 run");
  });

  it("gives a run's paused time to no task (#252)", () => {
    const db = openTestDb();
    db.exec(`INSERT INTO task_items (id, title, created_at, updated_at) VALUES
      ('a', 'A', 0, 0), ('b', 'B', 0, 0)`);
    // A 40-min run paused 10-30 (20 min of focus): a ran 0-10 and 30-40, b never.
    db.prepare(
      `INSERT INTO focus_sessions (id, kind, started_at, planned_min, paused_ms, ended_at, outcome)
       VALUES ('p', 'focus', ?, 30, ?, ?, 'completed')`,
    ).run(at(0), 20 * 60_000, at(40));
    for (const [task, position] of [
      ["a", 0],
      ["b", 1],
    ] as const)
      db.prepare(
        "INSERT INTO focus_run_tasks (session_id, task_id, position) VALUES ('p', ?, ?)",
      ).run(task, position);
    const span = db.prepare(
      "INSERT INTO focus_lane_spans (session_id, task_id, start_at, end_at, end_kind) VALUES ('p', 'a', ?, ?, ?)",
    );
    span.run(at(0), at(10), "pause");
    span.run(at(30), at(40), "run_end");
    db.prepare("INSERT INTO focus_pauses (session_id, start_at, end_at) VALUES ('p', ?, ?)").run(
      at(10),
      at(30),
    );
    const times = readTaskTimes(
      db.prepare(TASK_TIMES_SQL).all() as { task_id: string; minutes: number; runs: number }[],
    );
    expect(times.get("a")).toEqual({ minutes: 20, runs: 1 });
    expect(times.get("b")).toBeUndefined();
  });

  it("shows nothing before any time", () => {
    expect(taskTimeText(undefined)).toBeNull();
    expect(taskTimeText({ minutes: 0, runs: 1 })).toBeNull();
  });
});
