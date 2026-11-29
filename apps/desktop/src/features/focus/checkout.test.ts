import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openTestDb } from "../../test/sqlite";
import {
  answeredText,
  autoLeft,
  type CheckoutInfo,
  checkoutAnswer,
  checkoutRows,
  LAST_CHECKOUT_SQL,
  leftFor,
  leftRowId,
  leftText,
  PENDING_CHECKOUT_SQL,
  pendingCard,
  pendingLine,
  titlesLine,
} from "./checkout";

const T0 = Date.parse("2026-11-11T09:00:00+03:00");
const min = (n: number) => T0 + n * 60_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(min(120));
});
afterEach(() => vi.useRealTimers());

const info: CheckoutInfo = {
  session_id: "r1",
  ended_at: min(30),
  minutes: 30,
  pending: true,
  tasks: [
    {
      id: "a",
      title: "Login bug",
      area: "Job A",
      estimate_min: 20,
      effort_min: 10,
      previous_left_min: 20,
      first_step: null,
    },
    {
      id: "b",
      title: "Payroll report",
      area: "Job B",
      estimate_min: 180,
      effort_min: 20,
      previous_left_min: 120,
      first_step: "pull the data",
    },
    {
      id: "c",
      title: "Migration plan",
      area: "Job A",
      estimate_min: 240,
      effort_min: 0,
      previous_left_min: null,
      first_step: null,
    },
  ],
};

describe("time left", () => {
  it("takes this run's effort off, but at most three quarters", () => {
    expect(autoLeft(120, 20)).toBe(100);
    expect(autoLeft(120, 100)).toBe(30); // a quarter of 120
    expect(autoLeft(60, 200)).toBe(15);
  });

  it("never shows less than 10 minutes", () => {
    expect(autoLeft(20, 20)).toBe(10);
    expect(autoLeft(0, 0)).toBe(10);
  });

  it("has chips −half · auto · same · +50% from the time left before", () => {
    expect(leftFor("half", 120, 20)).toBe(60);
    expect(leftFor("auto", 120, 20)).toBe(100);
    expect(leftFor("same", 120, 20)).toBe(120);
    expect(leftFor("more", 120, 20)).toBe(180);
    expect(leftFor("half", 12, 0)).toBe(10);
  });

  it("reads as minutes and hours", () => {
    expect(leftText(45)).toBe("~45 min left");
    expect(leftText(120)).toBe("~2 h left");
    expect(leftText(100)).toBe("~1 h 40 min left");
  });
});

describe("the check-out view", () => {
  it("starts with nothing ticked, auto chosen and the next step pre-filled", () => {
    const rows = checkoutRows(info);
    expect(rows.map((row) => [row.task.id, row.done, row.chip, row.nextStep])).toEqual([
      ["a", false, "auto", ""],
      ["b", false, "auto", "pull the data"],
      ["c", false, "auto", ""],
    ]);
  });

  it("asks time left for one big task at most: the first one still open", () => {
    const rows = checkoutRows(info);
    expect(leftRowId(rows)).toBe("b");
    const bDone = rows.map((row) => (row.task.id === "b" ? { ...row, done: true } : row));
    expect(leftRowId(bDone)).toBe("c");
    expect(leftRowId(bDone.map((row) => ({ ...row, done: true })))).toBeUndefined();
  });

  it("sends each row; time left only for the big one, a next step only when changed", () => {
    const rows = checkoutRows(info).map((row) => {
      if (row.task.id === "a") return { ...row, done: true };
      if (row.task.id === "b") return { ...row, chip: "half" as const };
      return { ...row, nextStep: "  outline the steps " };
    });
    expect(checkoutAnswer(rows)).toEqual({
      answer: "some",
      tasks: [
        { taskId: "a", done: true },
        { taskId: "b", done: false, leftMin: 60 },
        { taskId: "c", done: false, nextStep: "outline the steps" },
      ],
    });
  });

  it("is all done when every row is ticked", () => {
    const rows = checkoutRows(info).map((row) => ({ ...row, done: true }));
    expect(checkoutAnswer(rows).answer).toBe("all");
  });

  it("names the run on the card", () => {
    expect(pendingLine(info)).toBe("Last run · 30 min · Login bug, Payroll report, Migration plan");
    expect(titlesLine(["A", "B", "C", "D"])).toBe("A, B, C +1");
    expect(answeredText("none")).toBe("Last run checked out: no progress");
  });
});

describe("Today's card", () => {
  function db() {
    const d = openTestDb();
    d.exec(`
      INSERT INTO task_items (id, title, status, created_at, updated_at) VALUES
        ('a', 'Login bug', 'todo', 0, 0),
        ('b', 'Invoice export', 'done', 0, 0),
        ('c', 'Kifiya application', 'todo', 0, 0);
      INSERT INTO focus_sessions (id, kind, started_at, planned_min, paused_ms, ended_at, checked_out_at, checkout) VALUES
        ('r1', 'focus', ${min(0)}, 30, 0, ${min(30)}, NULL, NULL),
        ('r0', 'focus', ${min(-60)}, 30, 0, ${min(-30)}, ${min(-29)}, 'some');
      INSERT INTO focus_run_tasks (session_id, task_id, position) VALUES
        ('r1', 'c', 2), ('r1', 'a', 1), ('r1', 'b', 3), ('r0', 'a', 1);`);
    return d;
  }

  it("shows the pending run's open tasks in lane order", () => {
    const d = db();
    const rows = d.prepare(PENDING_CHECKOUT_SQL).all() as {
      session_id: string;
      minutes: number;
      task_id: string;
      title: string;
    }[];
    expect(rows.map((row) => row.task_id)).toEqual(["a", "c"]);
    expect(pendingCard(rows)).toEqual({
      sessionId: "r1",
      line: "Last run · 30 min · Login bug, Kifiya application",
    });
    d.exec("UPDATE focus_sessions SET checked_out_at = 1, checkout = 'none' WHERE id = 'r1'");
    expect(pendingCard(d.prepare(PENDING_CHECKOUT_SQL).all() as never[])).toBeUndefined();
  });

  it("counts an evergreen task ticked in the run as done, though it stays to do", () => {
    const d = db();
    d.exec(`UPDATE task_items SET evergreen = 1, completed_at = ${min(-90)} WHERE id = 'c'`);
    const open = () =>
      (d.prepare(PENDING_CHECKOUT_SQL).all() as { task_id: string }[]).map((row) => row.task_id);
    // Ticked before the run began: still open in it.
    expect(open()).toEqual(["a", "c"]);
    d.exec(`UPDATE task_items SET status = 'done', completed_at = ${min(10)} WHERE id = 'c'`);
    expect(d.prepare("SELECT status FROM task_items WHERE id = 'c'").get()).toEqual({
      status: "todo",
    });
    expect(open()).toEqual(["a"]);
  });

  it("offers undo on the latest check-out you answered today", () => {
    const d = db();
    expect(d.prepare(LAST_CHECKOUT_SQL).all(min(-120))).toEqual([
      { session_id: "r0", checkout: "some" },
    ]);
    expect(d.prepare(LAST_CHECKOUT_SQL).all(min(0))).toEqual([]);
  });
});
