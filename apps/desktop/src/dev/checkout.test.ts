// The check-out (checkout.rs, T-088) and the run edge cases (T-089), run
// against the port: the toasts and their buttons, Some…, undo, a sleep and
// the next run worked out when its button is clicked.
import { describe, expect, it } from "vitest";

import { openTestDb } from "../test/sqlite";
import { type Conn, nodeConn } from "./conn";
import { answer, checkoutSheet, pending, undo } from "./checkout";
import { applyDb, emptyMachine, focusedToday, handle } from "./focus";
import {
  dispatch,
  laneCommand,
  runStart,
  startFor,
  tickThrough,
  type Toast,
  toastAction,
  type World,
} from "./runtime";

const T0 = 1_794_387_600_000; // 2026-11-11 12:00 Addis
const minutes = (n: number) => n * 60_000;

function setup() {
  const c: Conn = nodeConn(openTestDb());
  c.exec(`INSERT INTO task_items (id, title, area_id, estimate_min, created_at, updated_at) VALUES
    ('a', 'Login bug', 'joba', 10, 1, 0),
    ('b', 'Payroll report', 'jobb', 120, 2, 0),
    ('c', 'Kifiya application', 'jobhunt', 15, 3, 0);
    INSERT INTO core_settings (key, value_json, updated_at) VALUES ('prayer.enabled', 'false', 0);`);
  let counter = 0;
  const toasts: Toast[] = [];
  const w: World = {
    conn: c,
    machine: emptyMachine(),
    nextCounter: () => counter++,
    emit: () => {},
    toast: (toast) => {
      for (let i = toasts.length - 1; i >= 0; i--)
        if (toast.tag && toasts[i]?.tag === toast.tag) toasts.splice(i, 1);
      toasts.push(toast);
    },
  };
  const press = (action: string, at: number) => {
    const toast = [...toasts].reverse().find((t) => t.buttons.some((b) => b.action === action));
    if (!toast) throw new Error(`no ${action}`);
    return toastAction(w, toast, action, at);
  };
  const status = (id: string) =>
    String(c.all("SELECT status FROM task_items WHERE id = ?", [id])[0]?.status);
  const checkout = (id: string) =>
    c.all("SELECT checkout FROM focus_sessions WHERE id = ?", [id])[0]?.checkout ?? null;
  const lastRun = () =>
    String(
      c.all(
        "SELECT id FROM focus_sessions WHERE kind = 'focus' ORDER BY started_at DESC LIMIT 1",
      )[0]?.id,
    );
  return { c, w, toasts, press, status, checkout, lastRun };
}

describe("the check-out", () => {
  it("asks nothing when every task was ticked done", () => {
    const { w, toasts, checkout, lastRun } = setup();
    runStart(w, { taskIds: ["a"], minutes: 30 }, T0);
    laneCommand(w, "lane_done", { taskId: "a" }, T0 + minutes(10));
    tickThrough(w, T0, T0 + minutes(30));
    expect(toasts[0]?.title).toBe("Run 1 done · 1 of 8");
    // No question; only the break's "+5 min, once".
    expect(toasts[0]?.buttons.map((b) => b.action)).toEqual(["extend"]);
    expect(checkout(lastRun())).toBe("live");
  });

  it("All done marks the open tasks done; one undo takes it back", () => {
    const { c, w, toasts, press, status, lastRun } = setup();
    runStart(w, { taskIds: ["a", "c"], minutes: 30 }, T0);
    tickThrough(w, T0, T0 + minutes(30));
    const run = lastRun();
    expect(toasts.at(-1)?.title).toBe("What got finished?");
    expect(toasts.at(-1)?.body).toContain("Run 1 of 8 · Login bug, Kifiya application.");
    press("checkout:all", T0 + minutes(31));
    expect([status("a"), status("c")]).toEqual(["done", "done"]);
    expect(pending(c)).toBeUndefined();
    undo(c, run, T0 + minutes(32));
    expect([status("a"), status("c")]).toEqual(["todo", "todo"]);
    expect(pending(c)).toBe(run);
  });

  it("a second answer after an undo undoes only itself", () => {
    const { c, w, press, status, lastRun } = setup();
    runStart(w, { taskIds: ["a"], minutes: 30 }, T0);
    tickThrough(w, T0, T0 + minutes(30));
    const run = lastRun();
    press("checkout:all", T0 + minutes(31));
    undo(c, run, T0 + minutes(32));
    answer(c, run, "none", T0 + minutes(33));
    // Ticked done on Tasks after the second answer.
    c.run("UPDATE task_items SET status = 'done', completed_at = ? WHERE id = 'a'", [
      T0 + minutes(34),
    ]);
    undo(c, run, T0 + minutes(35));
    expect(status("a")).toBe("done");
  });

  it("None records no progress", () => {
    const { c, w, press, status, lastRun } = setup();
    runStart(w, { taskIds: ["a"], minutes: 30 }, T0);
    tickThrough(w, T0, T0 + minutes(30));
    press("checkout:none", T0 + minutes(31));
    expect(status("a")).toBe("todo");
    expect(c.all("SELECT result FROM focus_run_tasks WHERE session_id = ?", [lastRun()])).toEqual([
      { result: "same" },
    ]);
  });

  it("Some… opens the sheet; it saves ticks, time left and the next step", () => {
    const { c, w, press, status, lastRun } = setup();
    runStart(w, { taskIds: ["a", "b"], minutes: 30 }, T0);
    tickThrough(w, T0, T0 + minutes(30));
    const run = lastRun();
    expect(press("checkout:some", T0 + minutes(31))).toBe("open-checkout");
    const sheet = checkoutSheet(c, run);
    expect(sheet.mode).toBe(true);
    expect(sheet.info?.tasks.map((t) => [t.id, t.effort_min, t.previous_left_min])).toEqual([
      // a's lane ran the whole run; b never started.
      ["a", 30, 10],
      ["b", 0, 120],
    ]);
    answer(
      c,
      run,
      {
        some: [
          { taskId: "a", done: true },
          { taskId: "b", done: false, leftMin: 105, nextStep: "attach the data" },
        ],
      },
      T0 + minutes(32),
    );
    expect(status("a")).toBe("done");
    expect(c.all("SELECT left_min, left_at, first_step FROM task_items WHERE id = 'b'")[0]).toEqual(
      { left_min: 105, left_at: T0 + minutes(32), first_step: "attach the data" },
    );
    undo(c, run, T0 + minutes(33));
    expect(c.all("SELECT left_min, first_step FROM task_items WHERE id = 'b'")[0]).toEqual({
      left_min: null,
      first_step: null,
    });
  });

  it("a newer pending check-out turns the older one unknown and replaces its toast", () => {
    const { c, w, toasts, checkout } = setup();
    runStart(w, { taskIds: ["a"], minutes: 30 }, T0);
    tickThrough(w, T0, T0 + minutes(40));
    const first = String(c.all("SELECT id FROM focus_sessions WHERE kind = 'focus'")[0]?.id);
    runStart(w, { taskIds: ["c"], minutes: 30 }, T0 + minutes(40));
    tickThrough(w, T0 + minutes(40), T0 + minutes(70));
    expect(checkout(first)).toBe("unknown");
    expect(toasts.filter((t) => t.tag === "checkout")).toHaveLength(1);
    expect(() => answer(c, first, "all", T0 + minutes(71))).toThrow("already checked out");
  });
});

describe("the run's edges", () => {
  it("a session with no tasks gets the plain break toast, and none when stopped", () => {
    const { w, toasts } = setup();
    startFor(w, null, null, false, T0);
    dispatch(w, { type: "stop" }, T0 + minutes(12));
    expect(toasts).toEqual([]);
    startFor(w, null, null, false, T0 + minutes(20));
    tickThrough(w, T0 + minutes(20), T0 + minutes(70));
    expect(toasts[0]?.title).toMatch(/^Break · \d+ min$/);
    expect(toasts[0]?.buttons).toEqual([{ label: "+5 min, once", action: "extend" }]);
  });

  it("a run too short to count has no run number", () => {
    const { w, toasts } = setup();
    runStart(w, { taskIds: ["a"], minutes: 30 }, T0);
    laneCommand(w, "lane_done", { taskId: "a" }, T0 + minutes(5));
    dispatch(w, { type: "stop" }, T0 + minutes(6));
    expect(toasts.at(-1)?.title).toBe("Run done");
  });

  it("a starter stopped early is not asked to keep going", () => {
    const { w, toasts } = setup();
    runStart(w, { taskIds: ["a"], minutes: 30 }, T0);
    tickThrough(w, T0, T0 + minutes(36));
    toastAction(w, toasts.find((t) => t.tag === "next-run") as Toast, "starter", T0 + minutes(36));
    dispatch(w, { type: "stop" }, T0 + minutes(39));
    expect(toasts.at(-1)?.title).toBe("What got finished?");
    expect(toasts.at(-1)?.buttons.map((b) => b.action)).not.toContain("keep");
  });

  it("a sleep closes the run at the last tick and leaves the check-out pending", () => {
    const { c, w, toasts, lastRun } = setup();
    w.machine.minute_ticks = true;
    runStart(w, { taskIds: ["a"], minutes: 30 }, T0);
    tickThrough(w, T0, T0 + minutes(1));
    tickThrough(w, T0 + minutes(1), T0 + minutes(2));
    const effects = handle(w.machine, { type: "tick" }, T0 + minutes(50));
    expect(effects).toEqual([
      { type: "close", id: lastRun(), at: T0 + minutes(2), outcome: "interrupted" },
    ]);
    expect(w.machine.current).toBeNull();
    expect(toasts).toEqual([]);
    // Saved like Rust does it: the spans close at the last tick, the check-out waits.
    applyDb(c, effects);
    expect(c.all("SELECT end_at FROM focus_lane_spans")).toEqual([{ end_at: T0 + minutes(2) }]);
    expect(pending(c)).toBe(lastRun());
  });

  it("the daily cap counts every run", () => {
    const { c } = setup();
    c.exec(`INSERT INTO day_blocks (id, logical_date, start_at, end_at, kind, title, created_at, updated_at)
      VALUES ('job', '2026-11-11', 0, 1, 'fixed', 'Job A', 0, 0);
      INSERT INTO focus_sessions (id, block_id, kind, started_at, planned_min, paused_ms, ended_at) VALUES
        ('j', 'job', 'focus', ${T0 - minutes(60)}, 30, 0, ${T0 - minutes(30)}),
        ('r', NULL, 'focus', ${T0 - minutes(30)}, 30, 0, ${T0});`);
    expect(focusedToday(c, T0)).toBe(60);
  });

  it("the break-over toast works out its tasks when clicked", () => {
    const { c, w, toasts, press, lastRun } = setup();
    runStart(w, { taskIds: ["c"], minutes: 30 }, T0);
    tickThrough(w, T0, T0 + minutes(36));
    expect(toasts.at(-1)?.title).toBe("Run 2: Kifiya application, Login bug, Payroll report");
    press("checkout:none", T0 + minutes(36));
    // Ticked done during the break: [Start] no longer takes it.
    c.run("UPDATE task_items SET status = 'done' WHERE id = 'c'");
    press("start", T0 + minutes(37));
    expect(
      c.all("SELECT task_id FROM focus_run_tasks WHERE session_id = ? ORDER BY position", [
        lastRun(),
      ]),
    ).toEqual([{ task_id: "a" }, { task_id: "b" }]);
  });

  it("a 10-minute starter ends asking to keep going; Yes runs 20 more", () => {
    const { c, w, toasts, press, checkout } = setup();
    runStart(w, { taskIds: ["a"], minutes: 30 }, T0);
    tickThrough(w, T0, T0 + minutes(36));
    press("starter", T0 + minutes(36));
    const starter = String(
      c.all("SELECT id FROM focus_sessions WHERE starter = 1 AND kind = 'focus'")[0]?.id,
    );
    expect(starter).not.toBe("undefined");
    tickThrough(w, T0 + minutes(36), T0 + minutes(46));
    expect(toasts.at(-1)?.title).toBe("Keep going +20?");
    expect(toasts.at(-1)?.buttons[0]).toEqual({ label: "Yes ⏎", action: "keep" });
    press("keep", T0 + minutes(47));
    expect(w.machine.current?.planned_min).toBe(20);
    expect(w.machine.current?.lanes.map((l) => l.task_id)).toEqual(["a"]);
    expect(checkout(starter)).toBe("continued");
    expect(pending(c)).toBeUndefined();
  });
});
