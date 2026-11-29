import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type Row, type SqlValue } from "../../kernel/db";
import { openTestDb } from "../../test/sqlite";
import { type Conn, nodeConn, type SqlScalar } from "../../dev/conn";
import { ledgerReplace } from "../../dev/commands";
import { applyOps, type Op, undoContext } from "../../dev/tx";
import { movesOps } from "../week/model";
import { shiftDate } from "./carry";
import { type Query } from "./dayplan";
import {
  applyAndPack,
  applyFinishBy,
  dayWord,
  type FinishByDeps,
  finishByLines,
  finishByPreview,
  finishByShort,
  finishByText,
  newPackTask,
  undoFinishBy,
  weekdayLabel,
} from "./finishBy";
import { type LedgerSlot, type PackInput, type PackTask } from "./ledger";
import { followLedger, resetLedgerFollow, runLedger, type WriteLedger } from "./ledgerRun";

// Monday 30 Nov 2026; the week runs to Sunday 6 Dec.
const TODAY = "2026-11-30";
const TUE = "2026-12-01";
const WED = "2026-12-02";

let made = 0;
function task(id: string, over: Partial<PackTask> = {}): PackTask {
  made += 1;
  return {
    id,
    title: id,
    areaId: null,
    areaKind: null,
    leftMin: 60,
    dueDate: null,
    dueAt: null,
    finishBy: null,
    plannedBy: "auto",
    plannedDate: null,
    createdDate: TODAY,
    createdAt: made,
    ...over,
  };
}

function input(tasks: PackTask[]): PackInput {
  return {
    today: TODAY,
    days: Array.from({ length: 7 }, (_, n) => ({ date: shiftDate(TODAY, n), capacityMin: 144 })),
    workWeekdays: new Set([1, 2, 3, 4, 5]),
    tasks,
    reportDaily: new Set(),
  };
}

const small = ["Inbox zero", "Gym plan", "Read book", "Fix bike", "Clean desk", "Call mum"];

describe("finishByPreview", () => {
  it("packs the task first up to its finish-by and lists what moves", () => {
    const week = input([
      ...small.map((title) => task(title, { leftMin: 60 })),
      task("pay", { title: "Payroll report", leftMin: 300 }),
    ]);
    const preview = finishByPreview(week, "pay", WED);
    expect(preview).not.toBeNull();
    if (!preview) return;
    expect(preview.fits).toBe(true);
    expect(preview.taskPlan.map((day) => day.date)).toEqual([TODAY, TUE, WED]);
    expect(preview.taskPlan.reduce((sum, day) => sum + day.minutes, 0)).toBe(300);
    expect(preview.moved.length).toBeGreaterThan(0);
    for (const move of preview.moved) {
      expect(move.deadline).toBe(false);
      expect(move.to === null || move.to > move.from).toBe(true);
    }
    expect(preview.broken).toEqual([]);
    expect(finishByText(preview, TODAY)).toMatch(
      /^Payroll report: 2 h 24 min today, .+ tomorrow, .+ Wed\. Moves \d tasks with no deadline to \w{3}(–\w{3})?\. No other deadline breaks\.$/,
    );
  });

  it("says nothing moves when the week has room", () => {
    const preview = finishByPreview(
      input([task("pay", { title: "Payroll report", leftMin: 120 })]),
      "pay",
      TUE,
    );
    expect(preview && finishByLines(preview, TODAY)).toEqual([
      "Payroll report: 2 h today.",
      "Nothing else moves.",
      "No other deadline breaks.",
    ]);
    expect(preview && finishByShort(preview)).toBe("moves nothing");
  });

  it("names another deadline that would now be late", () => {
    const week = input([
      task("tax", { title: "Tax filing", leftMin: 200, finishBy: WED }),
      task("pay", { title: "Payroll report", leftMin: 250 }),
    ]);
    const preview = finishByPreview(week, "pay", TUE);
    expect(preview?.fits).toBe(true);
    expect(preview?.broken).toEqual([{ taskId: "tax", title: "Tax filing", finishBy: WED }]);
    expect(preview && finishByLines(preview, TODAY).at(-1)).toBe(
      "Would be late: Tax filing (by Wed).",
    );
    expect(preview && finishByShort(preview)).toContain("breaks 1");
  });

  it("says when the task can't all fit by its day", () => {
    const preview = finishByPreview(
      input([task("pay", { title: "Payroll report", leftMin: 400 })]),
      "pay",
      TUE,
    );
    expect(preview?.fits).toBe(false);
    expect(preview?.shortMin).toBe(400 - 288);
    expect(preview && finishByLines(preview, TODAY)[1]).toBe(
      "It won't all fit by tomorrow: 1 h 52 min short.",
    );
    expect(preview && finishByShort(preview)).toBe("moves nothing · won't fit");
  });

  it("previews a task about to be made, and is null for one the packer doesn't know", () => {
    const week = input([task("a", { leftMin: 60 })]);
    const fresh = newPackTask({
      id: "new",
      title: "Prepare: Board meeting",
      nowMs: Date.parse("2026-11-30T09:00:00+03:00"),
      dueDate: WED,
    });
    expect(fresh).toMatchObject({ leftMin: 30, createdDate: TODAY, finishBy: null });
    const preview = finishByPreview(week, "new", TUE, fresh);
    expect(preview?.taskPlan).toEqual([{ date: TODAY, minutes: 30 }]);
    expect(finishByPreview(week, "gone", TUE)).toBeNull();
  });

  it("labels days as today, tomorrow and weekdays, with a date past the week", () => {
    expect(dayWord(TODAY, TODAY)).toBe("today");
    expect(dayWord(TUE, TODAY)).toBe("tomorrow");
    expect(dayWord(WED, TODAY)).toBe("Wed");
    expect(weekdayLabel("2026-12-09", TODAY)).toBe("Wed 9 Dec");
  });
});

// --- Apply and undo, on the real schema --------------------------------------------

const MONDAY = Date.parse("2026-11-30T09:00:00+03:00");
let conn: Conn;
const query: Query = <T extends Row>(sql: string, params: SqlValue[] = []) =>
  Promise.resolve(
    conn.all(
      sql,
      params.map((value): SqlScalar => (typeof value === "boolean" ? Number(value) : value)),
    ) as T[],
  );
const write: WriteLedger = (slots: LedgerSlot[]) =>
  Promise.resolve(
    ledgerReplace(
      conn,
      {
        slots: slots.map((slot) => ({
          task_id: slot.taskId,
          logical_date: slot.date,
          minutes: slot.minutes,
          ink: slot.ink,
        })),
      },
      Date.now(),
    ),
  );
const deps: FinishByDeps = {
  query,
  transact: (ops, context) =>
    Promise.resolve(applyOps(conn, "user", context, ops as Op[], Date.now())),
  write,
};
const change = (actor: string, context: string, ops: Op[]) =>
  applyOps(conn, actor, context, ops, Date.now());
const addTask = (id: string, values: Record<string, SqlScalar> = {}) =>
  change("user", "test", [
    { op: "insert", table: "task_items", id, values: { title: id, status: "todo", ...values } },
  ]);
const ledger = () =>
  conn.all(
    "SELECT task_id, logical_date, minutes, ink FROM ledger_slots ORDER BY logical_date, task_id",
  );
const finishByOf = (id: string) =>
  conn.all("SELECT finish_by FROM task_items WHERE id = ?", [id])[0]?.finish_by;

describe("applyFinishBy and undoFinishBy", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(MONDAY);
    conn = nodeConn(openTestDb());
    resetLedgerFollow();
  });
  afterEach(() => vi.useRealTimers());

  it("sets the finish-by, packs the week, and one undo puts both back", async () => {
    for (const title of small) addTask(title, { estimate_min: 60 });
    addTask("pay", { title: "Payroll report", estimate_min: 300 });
    await runLedger(query, write, Date.now());
    const before = ledger();
    expect(before.some((row) => row.task_id === "pay" && row.logical_date === TODAY)).toBe(false);

    vi.setSystemTime(MONDAY + 60_000);
    const undo = await applyFinishBy(deps, { id: "pay", finishBy: null }, WED, Date.now());
    expect(finishByOf("pay")).toBe(WED);
    // The packer places it: planned_by stays auto.
    expect(conn.all("SELECT planned_by FROM task_items WHERE id = 'pay'")[0]?.planned_by).toBe(
      "auto",
    );
    expect(
      ledger()
        .filter((row) => row.task_id === "pay")
        .map((row) => row.logical_date),
    ).toEqual([TODAY, TUE, WED]);
    expect(undo.context).toBe(`finish-by:pay:${MONDAY + 60_000}`);
    // Nothing left for the follower to pack again.
    expect(await followLedger(query, write, Date.now())).toBeNull();

    vi.setSystemTime(MONDAY + 120_000);
    await undoFinishBy(deps, undo, Date.now());
    expect(finishByOf("pay")).toBeNull();
    expect(ledger()).toEqual(before);
    expect(await followLedger(query, write, Date.now())).toBeNull();
  });

  it("applyAndPack: a moved task goes back to its own day on undo, not where a repack leaves it", async () => {
    for (const title of [...small, "Plan trip", "Sort photos"])
      addTask(title, { estimate_min: 60 });
    await runLedger(query, write, Date.now());
    const before = ledger();
    const pencil = before.find((row) => String(row.logical_date) >= "2026-12-03");
    expect(pencil).toBeDefined();
    const id = String(pencil?.task_id);
    const from = String(pencil?.logical_date);
    const to = shiftDate(TODAY, 5);
    expect(from).not.toBe(to);

    vi.setSystemTime(MONDAY + 60_000);
    const move = movesOps([{ id, planned_date: null, planned_by: "auto" }], to);
    const undo = await applyAndPack(deps, move.ops, move.undo, `week:move:${to}`, Date.now());
    expect(
      ledger()
        .filter((row) => row.task_id === id)
        .map((row) => row.logical_date),
    ).toEqual([to]);

    vi.setSystemTime(MONDAY + 120_000);
    await undoFinishBy(deps, undo, Date.now());
    expect(conn.all("SELECT planned_date, planned_by FROM task_items WHERE id = ?", [id])).toEqual([
      { planned_date: null, planned_by: "auto" },
    ]);
    expect(ledger()).toEqual(before);
    // And the next pack keeps it there: the restored ledger is its previous run.
    await runLedger(query, write, Date.now());
    expect(
      ledger()
        .filter((row) => row.task_id === id)
        .map((row) => row.logical_date),
    ).toEqual([from]);
  });

  it("makes a new task with its finish-by, and undo removes it", async () => {
    addTask("a", { estimate_min: 60 });
    await runLedger(query, write, Date.now());
    vi.setSystemTime(MONDAY + 60_000);
    const undo = await applyFinishBy(deps, { id: "prep", finishBy: null }, TUE, Date.now(), {
      values: { title: "Prepare: Board meeting", status: "todo", due_date: TUE },
    });
    expect(conn.all("SELECT title, finish_by, due_date FROM task_items WHERE id = 'prep'")).toEqual(
      [{ title: "Prepare: Board meeting", finish_by: TUE, due_date: TUE }],
    );
    expect(ledger().some((row) => row.task_id === "prep")).toBe(true);
    vi.setSystemTime(MONDAY + 120_000);
    await undoFinishBy(deps, undo, Date.now());
    expect(
      conn.all("SELECT deleted_at FROM task_items WHERE id = 'prep'")[0]?.deleted_at,
    ).not.toBeNull();
    expect(ledger().some((row) => row.task_id === "prep")).toBe(false);
  });

  it("followLedger packs again after a finish-by changed elsewhere (a capture or its undo)", async () => {
    addTask("pay", { estimate_min: 60 });
    await runLedger(query, write, Date.now());
    expect(await followLedger(query, write, Date.now())).toBeNull();
    // Another change to the task doesn't count.
    vi.setSystemTime(MONDAY + 60_000);
    change("user", "test", [
      { op: "update", table: "task_items", id: "pay", values: { title: "Pay" } },
    ]);
    expect(await followLedger(query, write, Date.now())).toBeNull();
    vi.setSystemTime(MONDAY + 120_000);
    change("parser:finishby@1", "capture:1", [
      { op: "update", table: "task_items", id: "pay", values: { finish_by: TUE } },
    ]);
    expect(await followLedger(query, write, Date.now())).not.toBeNull();
    expect(await followLedger(query, write, Date.now())).toBeNull();
  });
  it("followLedger packs again when Ctrl+Z takes away a task made with a finish-by", async () => {
    addTask("a", { estimate_min: 60 });
    await runLedger(query, write, Date.now());
    vi.setSystemTime(MONDAY + 60_000);
    change("parser:capture@1", "capture:7", [
      {
        op: "insert",
        table: "task_items",
        id: "deck",
        values: { title: "Send the deck", status: "todo", finish_by: WED, estimate_min: 60 },
      },
    ]);
    expect(await followLedger(query, write, Date.now())).not.toBeNull();
    expect(ledger().some((row) => row.task_id === "deck")).toBe(true);
    vi.setSystemTime(MONDAY + 120_000);
    undoContext(conn, "user", "capture:7", Date.now());
    expect(await followLedger(query, write, Date.now())).not.toBeNull();
    expect(ledger().some((row) => row.task_id === "deck")).toBe(false);
  });

  it("followLedger doesn't pack an empty ledger again on every task change", async () => {
    change("user", "test", [
      {
        op: "insert",
        table: "task_items",
        id: "old",
        values: { title: "Old", status: "done", finish_by: TUE },
      },
    ]);
    await runLedger(query, write, Date.now());
    expect(ledger()).toEqual([]);
    vi.setSystemTime(MONDAY + 60_000);
    // The first look reads the log once; nothing it reads counts again.
    await followLedger(query, write, Date.now());
    vi.setSystemTime(MONDAY + 120_000);
    change("user", "test", [
      { op: "update", table: "task_items", id: "old", values: { title: "Older" } },
    ]);
    expect(await followLedger(query, write, Date.now())).toBeNull();
  });

  it("undo packs the week again when another finish-by ran since, keeping that one", async () => {
    for (const title of small) addTask(title, { estimate_min: 60 });
    addTask("a", { estimate_min: 120 });
    addTask("b", { estimate_min: 120 });
    await runLedger(query, write, Date.now());
    vi.setSystemTime(MONDAY + 60_000);
    const undoA = await applyFinishBy(deps, { id: "a", finishBy: null }, TUE, Date.now());
    vi.setSystemTime(MONDAY + 120_000);
    await applyFinishBy(deps, { id: "b", finishBy: null }, TUE, Date.now());
    const withB = ledger().filter((row) => row.task_id === "b");
    vi.setSystemTime(MONDAY + 180_000);
    await undoFinishBy(deps, undoA, Date.now());
    expect(finishByOf("a")).toBeNull();
    expect(finishByOf("b")).toBe(TUE);
    expect(ledger().filter((row) => row.task_id === "b")).toEqual(withB);
  });

  it("keeps the change and returns the undo when packing the week fails after it", async () => {
    addTask("a", { estimate_min: 60 });
    await runLedger(query, write, Date.now());
    const before = ledger();
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const failing: FinishByDeps = { ...deps, write: () => Promise.reject(new Error("disk")) };
    vi.setSystemTime(MONDAY + 60_000);
    const undo = await applyFinishBy(failing, { id: "a", finishBy: null }, TUE, Date.now());
    expect(error).toHaveBeenCalled();
    error.mockRestore();
    expect(finishByOf("a")).toBe(TUE);
    expect(undo.packedAt).toBeNull();
    expect(ledger()).toEqual(before);
    vi.setSystemTime(MONDAY + 120_000);
    await undoFinishBy(deps, undo, Date.now());
    expect(finishByOf("a")).toBeNull();
  });

  it("links the new task to its block, so a second Finish by finds it, and undo unlinks it", async () => {
    addTask("a", { estimate_min: 60 });
    change("user", "test", [
      {
        op: "insert",
        table: "day_blocks",
        id: "meet",
        values: {
          logical_date: TUE,
          start_at: MONDAY + 86_400_000,
          end_at: MONDAY + 90_000_000,
          kind: "fixed",
          title: "Board meeting",
        },
      },
    ]);
    await runLedger(query, write, Date.now());
    vi.setSystemTime(MONDAY + 60_000);
    const undo = await applyFinishBy(deps, { id: "prep", finishBy: null }, TUE, Date.now(), {
      values: { title: "Prepare: Board meeting", status: "todo", due_date: TUE },
      blockId: "meet",
    });
    const blockTask = () =>
      conn.all("SELECT task_id FROM day_blocks WHERE id = 'meet'")[0]?.task_id;
    expect(blockTask()).toBe("prep");
    vi.setSystemTime(MONDAY + 120_000);
    await undoFinishBy(deps, undo, Date.now());
    expect(blockTask()).toBeNull();
  });
});

describe("finishByPreview with a task about to be made", () => {
  it("doesn't count it twice once the week already holds it", () => {
    const prep = newPackTask({ id: "prep", title: "Prepare: X", nowMs: MONDAY, estimateMin: 60 });
    const once = finishByPreview(input([task("a")]), "prep", TUE, prep);
    const twice = finishByPreview(input([task("a"), { ...prep }]), "prep", TUE, prep);
    expect(twice?.taskPlan).toEqual(once?.taskPlan);
    expect(twice?.taskPlan.reduce((sum, day) => sum + day.minutes, 0)).toBe(60);
  });
});
