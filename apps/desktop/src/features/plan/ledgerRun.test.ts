import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type Row, type SqlValue } from "../../kernel/db";
import { openTestDb } from "../../test/sqlite";
import { type Conn, nodeConn, type SqlScalar } from "../../dev/conn";
import { ledgerReplace } from "../../dev/commands";
import { applyOps, type Op } from "../../dev/tx";
import { type Query } from "./dayplan";
import { type LedgerSlot } from "./ledger";
import {
  ensureLedger,
  jobWeekdays,
  loadPackInput,
  runLedger,
  weekCapacities,
  workWeekdays,
  type WriteLedger,
} from "./ledgerRun";
import { switchToOpen } from "./open";
import { DEFAULT_ANSWERS, type Weekday } from "./routine";
import { setupOps } from "../../test/blockSetup";

// Monday 30 Nov 2026, 02:30 in Addis: still Sunday's logical day (it starts at 03:00).
const BEFORE_THREE = Date.parse("2026-11-30T02:30:00+03:00");
const MONDAY = Date.parse("2026-11-30T09:00:00+03:00");

let conn: Conn;
const query: Query = <T extends Row>(sql: string, params: SqlValue[] = []) =>
  Promise.resolve(
    conn.all(
      sql,
      params.map((value): SqlScalar => (typeof value === "boolean" ? Number(value) : value)),
    ) as T[],
  );
/** ledger_replace as Rust runs it (the dev port), at the fake clock's time. */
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
const WORK_ROUTINE = `SELECT r.id FROM routine_blocks r JOIN area_items a ON a.id = r.area_id
  WHERE a.kind = 'work' AND r.deleted_at IS NULL`;
const ops = (list: Op[]) => applyOps(conn, "user", "test", list, Date.now());
const addTask = (id: string, values: Record<string, SqlScalar> = {}) =>
  ops([{ op: "insert", table: "task_items", id, values: { title: id, ...values } }]);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(MONDAY);
  conn = nodeConn(openTestDb());
});
afterEach(() => vi.useRealTimers());

describe("migrations 0031 and 0032", () => {
  it("jobs report daily, other areas don't, and new tasks are planned by the packer", () => {
    const areas = conn.all("SELECT id, report_daily FROM area_items ORDER BY id");
    expect(areas.filter((row) => row.report_daily === 1).map((row) => row.id)).toEqual([
      "joba",
      "jobb",
    ]);
    addTask("t1");
    expect(conn.all("SELECT planned_by FROM task_items WHERE id = 't1'")[0]?.planned_by).toBe(
      "auto",
    );
  });
});

describe("loadPackInput", () => {
  it("starts the week on the logical day (03:00) and reads tasks, caps and job areas", async () => {
    vi.setSystemTime(BEFORE_THREE);
    addTask("bug", { area_id: "joba", estimate_min: 45, due_date: "2026-12-02" });
    addTask("dated", { planned_date: "2026-12-03", planned_by: "user", finish_by: "2026-12-03" });
    addTask("stale", { due_date: "2026-11-01", deadline_stale: 1 });
    addTask("gone", { status: "done" });
    const input = await loadPackInput(query, Date.now());
    expect(input.today).toBe("2026-11-29");
    expect(input.days.map((day) => day.capacityMin)).toEqual([144, 144, 144, 144, 144, 144, 144]);
    expect([...input.reportDaily].sort()).toEqual(["joba", "jobb"]);
    expect([...input.workWeekdays].sort()).toEqual([1, 2, 3, 4, 5]);
    expect(input.previous).toEqual({ computedFor: null, slots: [] });
    const byId = new Map(input.tasks.map((task) => [task.id, task]));
    expect([...byId.keys()].sort()).toEqual(["bug", "dated", "stale"]);
    expect(byId.get("bug")).toMatchObject({ areaKind: "work", leftMin: 45, dueDate: "2026-12-02" });
    expect(byId.get("dated")).toMatchObject({
      plannedBy: "user",
      plannedDate: "2026-12-03",
      finishBy: "2026-12-03",
      leftMin: 30, // no estimate: the default
    });
    expect(byId.get("stale")?.dueDate).toBeNull();
  });

  it("keeps the saved job days as workdays after the switch to open days", async () => {
    // Job A Mon–Sat, Job B Mon–Thu, with job hours in the routine.
    const answers = {
      ...DEFAULT_ANSWERS,
      clockStyle: "western" as const,
      targetsHours: {},
      jobs: DEFAULT_ANSWERS.jobs.map((job) =>
        job.areaId === "joba"
          ? { ...job, days: [1, 2, 3, 4, 5, 6] as Weekday[] }
          : { ...job, days: [1, 2, 3, 4] as Weekday[] },
      ),
    };
    let n = 0;
    ops(setupOps(answers, [], DEFAULT_ANSWERS.activeAreas, () => `s${++n}`));
    const before = (await loadPackInput(query, Date.now())).workWeekdays;
    expect([...before].sort()).toEqual([1, 2, 3, 4, 5, 6]);
    const transact = (actor: "user" | "system", list: Op[], context: string) =>
      Promise.resolve(applyOps(conn, actor, context, list, Date.now()));
    expect(await switchToOpen({ query, transact }, Date.now())).not.toBeNull();
    expect(conn.all(WORK_ROUTINE)).toEqual([]);
    const after = (await loadPackInput(query, Date.now())).workWeekdays;
    expect([...after].sort()).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("reads workdays from the active jobs' saved days, then the routine, then Mon–Fri", () => {
    const saved = JSON.stringify({
      jobs: [
        { areaId: "joba", days: [1, 2, 6] },
        { areaId: "jobb", days: [7] },
      ],
    });
    expect([...workWeekdays(saved, ["joba"], [3])].sort()).toEqual([1, 2, 6]);
    expect([...workWeekdays(saved, [], [3, 4])].sort()).toEqual([3, 4]);
    expect([...workWeekdays("not json", ["joba"], [])].sort()).toEqual([1, 2, 3, 4, 5]);
    expect([...workWeekdays(null, [], [])].sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it("reads each job's own saved days; a job without them is left out", () => {
    const saved = JSON.stringify({
      jobs: [{ areaId: "joba", days: [1, 3, 9, "x"] }, { areaId: "jobb", days: [] }, { days: [2] }],
    });
    expect([...jobWeekdays(saved)].map(([id, days]) => [id, [...days].sort()])).toEqual([
      ["joba", [1, 3]],
    ]);
    expect(jobWeekdays("not json").size).toBe(0);
    expect(jobWeekdays(null).size).toBe(0);
  });

  it("uses the good-day setting, away days and time already told", async () => {
    ops([
      { op: "upsert", table: "core_settings", id: "day.good_hours", values: { value_json: "5" } },
      {
        op: "upsert",
        table: "core_settings",
        id: "away.until",
        values: { value_json: JSON.stringify("2026-12-02") },
      },
    ]);
    addTask("half", { estimate_min: 120, left_min: 50, left_at: MONDAY - 1000 });
    addTask("over", { estimate_min: 20, left_min: 5 });
    const input = await loadPackInput(query, Date.now());
    expect(input.days.map((day) => day.capacityMin)).toEqual([0, 0, 180, 180, 180, 180, 180]);
    const left = new Map(input.tasks.map((task) => [task.id, task.leftMin]));
    expect(left.get("half")).toBe(50);
    expect(left.get("over")).toBe(5); // under the 10-min floor only when told so
  });

  it("gives an off or called-off day nothing and a light day half (T-094)", async () => {
    // Today (Mon 30) called off, Wed off, Thu light; Sunday is the rest day.
    ops([
      {
        op: "upsert",
        table: "day_marks",
        id: "2026-11-30",
        values: { mode: "off", reason: "sick", stopped_at: MONDAY },
      },
      { op: "upsert", table: "day_marks", id: "2026-12-02", values: { mode: "off" } },
      { op: "upsert", table: "day_marks", id: "2026-12-03", values: { mode: "light" } },
      {
        op: "upsert",
        table: "core_settings",
        id: "setup.answers",
        values: { value_json: JSON.stringify({ restDay: 7 }) },
      },
    ]);
    const input = await loadPackInput(query, Date.now());
    expect(input.days.map((day) => [day.date, day.capacityMin])).toEqual([
      ["2026-11-30", 0],
      ["2026-12-01", 144],
      ["2026-12-02", 0],
      ["2026-12-03", 72],
      ["2026-12-04", 144],
      ["2026-12-05", 144],
      ["2026-12-06", 0],
    ]);
    // Resumed: the day packs again.
    ops([
      {
        op: "upsert",
        table: "day_marks",
        id: "2026-11-30",
        values: { mode: "normal", resumed_at: MONDAY + 1 },
      },
    ]);
    expect((await loadPackInput(query, Date.now())).days[0]?.capacityMin).toBe(144);
    // The week view measures each day against the same numbers (T-105).
    const capacities = await weekCapacities(query, Date.now());
    expect(capacities.get("2026-12-02")).toBe(0);
    expect(capacities.get("2026-12-03")).toBe(72);
    expect(capacities.get("2026-12-01")).toBe(144);
  });
});

describe("runLedger", () => {
  it("writes the ledger in one replace, outside the undo log, and keeps ink on a re-run", async () => {
    for (const id of ["a", "b", "c", "d", "e"]) addTask(id, { estimate_min: 60 });
    const logged = conn.all("SELECT count(*) AS n FROM core_activity")[0]?.n;
    const first = await runLedger(query, write, Date.now());
    const rows = conn.all(
      "SELECT task_id, logical_date, minutes, ink FROM ledger_slots ORDER BY logical_date, task_id",
    );
    expect(rows).toEqual([
      { task_id: "a", logical_date: "2026-11-30", minutes: 60, ink: 1 },
      { task_id: "b", logical_date: "2026-11-30", minutes: 60, ink: 1 },
      { task_id: "c", logical_date: "2026-12-01", minutes: 60, ink: 1 },
      { task_id: "d", logical_date: "2026-12-01", minutes: 60, ink: 1 },
      { task_id: "e", logical_date: "2026-12-02", minutes: 60, ink: 0 },
    ]);
    expect(conn.all("SELECT count(*) AS n FROM core_activity")[0]?.n).toBe(logged);
    expect(first.moved).toEqual([]);

    // A capture later the same day leaves today and tomorrow as they were.
    vi.setSystemTime(MONDAY + 3 * 3_600_000);
    addTask("capture", { estimate_min: 30 });
    const second = await runLedger(query, write, Date.now());
    expect(second.slots.filter((slot) => slot.ink)).toEqual(first.slots.filter((s) => s.ink));
    expect(second.slots.find((slot) => slot.taskId === "capture")?.date).toBe("2026-12-02");
  });

  it("runs once per logical day at first open", async () => {
    addTask("a", { estimate_min: 60 });
    const spy = vi.fn(write);
    expect(await ensureLedger(query, spy, Date.now())).not.toBeNull();
    expect(await ensureLedger(query, spy, Date.now())).toBeNull();
    expect(spy).toHaveBeenCalledTimes(1);
    // The next logical day starts at 03:00.
    vi.setSystemTime(Date.parse("2026-12-01T02:59:00+03:00"));
    expect(await ensureLedger(query, spy, Date.now())).toBeNull();
    vi.setSystemTime(Date.parse("2026-12-01T03:00:00+03:00"));
    expect(await ensureLedger(query, spy, Date.now())).not.toBeNull();
    expect(spy).toHaveBeenCalledTimes(2);
  });
});
