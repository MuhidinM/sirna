import { describe, expect, it } from "vitest";

import { openTestDb } from "../../test/sqlite";
import {
  addTask,
  findTasks,
  fitNote,
  lengthChoices,
  longestRun,
  moveTask,
  OPEN_RUN_TASKS_SQL,
  removeTask,
  workMinutes,
} from "./runEdit";
import { type RunTask } from "./runPlan";

const task = (
  id: string,
  title: string,
  area: string | null = null,
  estimate_min: number | null = null,
): RunTask => ({
  id,
  title,
  area_id: area ? area.toLowerCase() : null,
  area,
  estimate_min,
});

describe("your own run (#248)", () => {
  it("reorders, adds and removes tasks", () => {
    expect(moveTask(["a", "b", "c"], 2, -1)).toEqual(["a", "c", "b"]);
    expect(moveTask(["a", "b", "c"], 0, -1)).toEqual(["a", "b", "c"]);
    expect(moveTask(["a", "b", "c"], 0, 1)).toEqual(["b", "a", "c"]);
    expect(addTask(["a"], "z")).toEqual(["a", "z"]);
    expect(addTask(["a"], "a")).toEqual(["a"]);
    expect(removeTask(["a", "b"], "a")).toEqual(["b"]);
  });

  it("adds up the work and says when it overflows the run", () => {
    expect(workMinutes([task("a", "A", null, 45), task("b", "B")])).toBe(75);
    expect(fitNote(75, 30)).toMatch(/75 min of work in a 30-min run/);
    expect(fitNote(25, 30)).toBeNull();
  });

  it("offers lengths that fit before the next set time", () => {
    const now = Date.parse("2026-12-07T12:00:00+03:00");
    const dhuhr = { label: "Dhuhr", at: Date.parse("2026-12-07T12:45:00+03:00") };
    expect(longestRun({ anchor: null }, now)).toBe(120);
    expect(longestRun({ anchor: dhuhr }, now)).toBe(40);
    expect(lengthChoices(40)).toEqual([10, 25, 30, 40]);
    expect(lengthChoices(30)).toEqual([10, 25, 30]);
    expect(lengthChoices(120)).toEqual([10, 25, 30, 45, 60, 90]);
    expect(lengthChoices(6)).toEqual([6]);
  });

  it("finds any open task by its words, Up next first, none already in the run", () => {
    const upNext = [task("bug", "Fix login bug", "Job A"), task("inv", "Invoice export", "Job B")];
    const open = [
      task("inv", "Invoice export", "Job B"),
      task("cv", "Update CV", "Job hunt"),
      task("gym", "Gym plan"),
    ];
    expect(findTasks(upNext, open, ["bug"], "").map((t) => t.id)).toEqual(["inv", "cv", "gym"]);
    expect(findTasks(upNext, open, [], "job").map((t) => t.id)).toEqual(["bug", "inv", "cv"]);
    expect(findTasks(upNext, open, [], "update cv").map((t) => t.id)).toEqual(["cv"]);
    expect(findTasks(upNext, open, [], "", 2)).toHaveLength(2);
  });

  it("reads every open to-do task", () => {
    const db = openTestDb();
    db.exec(`INSERT INTO task_items (id, title, status, area_id, created_at, updated_at) VALUES
      ('a', 'Open one', 'todo', 'jobhunt', 0, 2),
      ('b', 'Done one', 'done', NULL, 0, 3),
      ('c', 'Waiting', 'waiting', NULL, 0, 4),
      ('d', 'Another', 'todo', NULL, 0, 1)`);
    const rows = db.prepare(OPEN_RUN_TASKS_SQL).all() as unknown as RunTask[];
    expect(rows.map((r) => r.id)).toEqual(["a", "d"]);
    expect(rows[0]?.area).toBe("Job hunt");
  });
});
