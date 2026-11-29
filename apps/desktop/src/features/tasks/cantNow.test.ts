import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type Op as DbOp } from "../../kernel/db";
import { logicalDate } from "../../kernel/dates";
import { openTestDb } from "../../test/sqlite";
import { type Conn, nodeConn, type SqlScalar } from "../../dev/conn";
import { applyOps, type Op } from "../../dev/tx";
import { countsRolls, dayStatusSql, readDayStatus, type DayStatusRow } from "../plan/daymark";
import { packWeek, type PackInput, type PackTask } from "../plan/ledger";
import { shiftDate } from "../plan/carry";
import {
  applyCantNow,
  asksAfterRolls,
  atClockOn,
  CANT_NOW_TASK_SQL,
  cantNowLine,
  type CantNowDeps,
  type CantNowTask,
  laterAt,
  laterChange,
  laterChoices,
  nextWorkday,
  notTodayChange,
  pinFirstOps,
  ROLLED_SQL,
  rollAnswerOps,
  TOP_ROWS_SQL,
  type TopRow,
  tooBigChange,
  undoCantNow,
  waitingChange,
  waitingPrefill,
} from "./cantNow";
import { upNextParams, upNextSql } from "./upNext";

// Monday 30 Nov 2026, 10:00 in Addis Ababa.
const NOW = Date.parse("2026-11-30T10:00:00+03:00");
const TODAY = "2026-11-30";
const TUE = "2026-12-01";
const WORKDAYS = new Set([1, 2, 3, 4, 5]);

let conn: Conn;
let clock = NOW;
const tick = () => (clock += 1000);

const change = (ops: DbOp[], context = "test") =>
  applyOps(conn, "user", context, ops as Op[], tick());
const transact = (ops: DbOp[], context: string) => Promise.resolve(change(ops, context));

function addTask(id: string, values: Record<string, SqlScalar> = {}) {
  change([
    { op: "insert", table: "task_items", id, values: { title: id, status: "todo", ...values } },
  ]);
}

function load(id: string): CantNowTask {
  const row = conn.all(CANT_NOW_TASK_SQL, [id])[0];
  if (!row) throw new Error(`no task ${id}`);
  return row as unknown as CantNowTask;
}

const topRows = () => conn.all(TOP_ROWS_SQL, [TODAY]) as unknown as TopRow[];
const upNext = () =>
  conn.all(upNextSql, upNextParams(Date.now(), 50) as SqlScalar[]).map((row) => row.id);

function lanesDeps(lanes: string[]): CantNowDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    transact,
    lanes: () => Promise.resolve([...lanes]),
    laneAdd: (id) => {
      calls.push(`add:${id}`);
      return Promise.resolve();
    },
    laneRemove: (id) => {
      calls.push(`remove:${id}`);
      return Promise.resolve();
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  clock = NOW;
  conn = nodeConn(openTestDb());
  change([
    {
      op: "insert",
      table: "area_items",
      id: "job-b",
      values: { name: "Job B", kind: "work", color: "work", priority_rank: 9 },
    },
  ]);
});
afterEach(() => vi.useRealTimers());

describe("Waiting on…", () => {
  it("prefills the job's name, else who it already waits on", () => {
    addTask("pay", { area_id: "job-b" });
    expect(waitingPrefill(load("pay"))).toBe("Job B");
    expect(waitingPrefill({ waiting_on: "Sara", area_name: "Job B" })).toBe("Sara");
    expect(waitingPrefill({ waiting_on: null, area_name: null })).toBe("");
  });

  it("follows up on the next working day: Friday's is Monday", () => {
    expect(nextWorkday(TODAY, WORKDAYS)).toBe(TUE);
    expect(nextWorkday("2026-12-04", WORKDAYS)).toBe("2026-12-07");
    expect(nextWorkday("2026-12-05", new Set([6]))).toBe("2026-12-12");
  });

  it("waits with a follow-up and leaves Up next; undo brings it back", async () => {
    addTask("pay", { area_id: "job-b", planned_date: TODAY });
    expect(upNext()).toContain("pay");
    const done = await applyCantNow(
      lanesDeps([]),
      waitingChange(load("pay"), " Job B ", TODAY, WORKDAYS, NOW),
      "pay",
    );
    expect(done.change.context).toBe(`cant-now:waiting:pay:${NOW}`);
    expect(
      conn.all("SELECT status, waiting_on, follow_up_date FROM task_items WHERE id = 'pay'"),
    ).toEqual([{ status: "waiting", waiting_on: "Job B", follow_up_date: TUE }]);
    expect(upNext()).not.toContain("pay");
    // The follow-up toast's view sees it at 09:00 on Tuesday.
    const followUp = conn.all(
      "SELECT fire_at FROM v_reminders_task WHERE kind = 'follow_up' AND entity_id = 'pay'",
    );
    expect(followUp).toEqual([{ fire_at: Date.parse("2026-12-01T09:00:00+03:00") }]);
    await undoCantNow(lanesDeps([]), done);
    expect(
      conn.all("SELECT status, waiting_on, follow_up_date FROM task_items WHERE id = 'pay'"),
    ).toEqual([{ status: "todo", waiting_on: null, follow_up_date: null }]);
    expect(upNext()).toContain("pay");
  });
});

describe("Later…", () => {
  it("offers In 1 h, 15:00 and this evening while they are ahead", () => {
    expect(laterChoices(NOW).map((c) => c.label)).toEqual(["In 1 h", "At 15:00", "This evening"]);
    expect(laterChoices(NOW)[1]?.at).toBe(Date.parse("2026-11-30T15:00:00+03:00"));
    expect(laterChoices(NOW)[2]?.at).toBe(Date.parse("2026-11-30T18:00:00+03:00"));
    const late = Date.parse("2026-11-30T16:00:00+03:00");
    expect(laterChoices(late).map((c) => c.label)).toEqual(["In 1 h", "This evening"]);
    const night = Date.parse("2026-11-30T21:00:00+03:00");
    expect(laterChoices(night).map((c) => c.label)).toEqual(["In 1 h"]);
  });

  it("reads a typed time later today; 01:00 is the night after, a past time is none", () => {
    expect(laterAt("16:30", NOW)).toBe(Date.parse("2026-11-30T16:30:00+03:00"));
    expect(laterAt("01:00", NOW)).toBe(Date.parse("2026-12-01T01:00:00+03:00"));
    expect(laterAt("09:00", NOW)).toBeNull();
    expect(laterAt("25:00", NOW)).toBeNull();
    expect(laterAt("soon", NOW)).toBeNull();
    // 00:30 still belongs to Monday's logical day.
    expect(atClockOn(TODAY, 30)).toBe(Date.parse("2026-12-01T00:30:00+03:00"));
    expect(logicalDate(atClockOn(TODAY, 30))).toBe(TODAY);
  });

  it("leaves Up next until the reminder, and fires then", async () => {
    addTask("call", { planned_date: TODAY });
    const at = Date.parse("2026-11-30T15:00:00+03:00");
    const done = await applyCantNow(lanesDeps([]), laterChange(load("call"), at, NOW), "call");
    expect(upNext()).not.toContain("call");
    expect(conn.all("SELECT fire_at FROM v_reminders_task WHERE entity_id = 'call'")).toEqual([
      { fire_at: at },
    ]);
    vi.setSystemTime(at);
    expect(upNext()).toContain("call");
    vi.setSystemTime(NOW);
    await undoCantNow(lanesDeps([]), done);
    expect(conn.all("SELECT remind_at FROM task_items WHERE id = 'call'")).toEqual([
      { remind_at: null },
    ]);
  });

  it("takes the task's lane out of a running run, and undo puts it back", async () => {
    addTask("call");
    const deps = lanesDeps(["call", "other"]);
    const done = await applyCantNow(deps, laterChange(load("call"), NOW + 3_600_000, NOW), "call");
    expect(done.removed).toBe("call");
    await undoCantNow(deps, done);
    expect(deps.calls).toEqual(["remove:call", "add:call"]);
  });

  it("leaves the run alone when the task is not in it", async () => {
    addTask("call");
    const deps = lanesDeps(["other"]);
    await applyCantNow(deps, laterChange(load("call"), NOW + 3_600_000, NOW), "call");
    expect(deps.calls).toEqual([]);
  });
});

describe("Not today", () => {
  it("moves to tomorrow, counts a roll, unpins today and clears today's reminder", async () => {
    addTask("gym", {
      planned_date: TODAY,
      carries: 1,
      remind_at: Date.parse("2026-11-30T17:00:00+03:00"),
    });
    change([
      {
        op: "insert",
        table: "task_daily_top",
        id: `${TODAY}:1`,
        values: { logical_date: TODAY, position: 1, task_id: "gym", chosen_by: "user" },
      },
    ]);
    const done = await applyCantNow(
      lanesDeps([]),
      notTodayChange(load("gym"), TODAY, true, topRows(), NOW),
      "gym",
    );
    expect(
      conn.all(
        "SELECT planned_date, planned_by, carries, remind_at FROM task_items WHERE id = 'gym'",
      ),
    ).toEqual([{ planned_date: TUE, planned_by: "auto", carries: 2, remind_at: null }]);
    expect(topRows()).toEqual([]);
    expect(upNext()).not.toContain("gym");
    await undoCantNow(lanesDeps([]), done);
    expect(
      conn.all("SELECT planned_date, carries, remind_at FROM task_items WHERE id = 'gym'"),
    ).toEqual([
      { planned_date: TODAY, carries: 1, remind_at: Date.parse("2026-11-30T17:00:00+03:00") },
    ]);
    expect(topRows().map((row) => row.task_id)).toEqual(["gym"]);
  });

  it("keeps a day you chose yours, and a reminder on a later day", () => {
    addTask("gym", {
      planned_date: TODAY,
      planned_by: "user",
      remind_at: Date.parse("2026-12-02T09:00:00+03:00"),
    });
    const [op] = notTodayChange(load("gym"), TODAY, true, [], NOW).ops;
    expect(op).toEqual({
      op: "update",
      table: "task_items",
      id: "gym",
      values: { planned_date: TUE, carries: 1 },
    });
  });

  it("counts no roll on a day off", () => {
    addTask("gym");
    change([
      {
        op: "upsert",
        table: "day_marks",
        id: TODAY,
        values: { mode: "off", reason: "sick" },
      },
    ]);
    const day = readDayStatus(TODAY, conn.all(dayStatusSql, [TODAY])[0] as DayStatusRow);
    expect(countsRolls(day)).toBe(false);
    const [op] = notTodayChange(load("gym"), TODAY, countsRolls(day), [], NOW).ops;
    expect(op?.op === "update" && op.values.carries).toBe(0);
    // A normal day counts it.
    const normal = readDayStatus(TUE, conn.all(dayStatusSql, [TUE])[0] as DayStatusRow);
    expect(countsRolls(normal)).toBe(true);
  });
});

describe("Not today in the week packer", () => {
  const task = (id: string, over: Partial<PackTask> = {}): PackTask => ({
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
    createdAt: 1,
    ...over,
  });
  const week = (tasks: PackTask[], previous?: PackInput["previous"]): PackInput => ({
    today: TODAY,
    days: Array.from({ length: 7 }, (_, n) => ({ date: shiftDate(TODAY, n), capacityMin: 144 })),
    workWeekdays: WORKDAYS,
    tasks,
    reportDaily: new Set(),
    ...(previous ? { previous } : {}),
  });

  it("doesn't place a task moved to tomorrow before tomorrow, even on today's ink", () => {
    const moved = task("gym", { plannedDate: TUE });
    const result = packWeek(
      week([moved], {
        computedFor: TODAY,
        slots: [{ taskId: "gym", date: TODAY, minutes: 60, ink: true }],
      }),
    );
    expect(result.slots.filter((slot) => slot.taskId === "gym").map((slot) => slot.date)).toEqual([
      TUE,
    ]);
  });

  it("still lets the packer move it later than tomorrow (it stays planned by auto)", () => {
    const tasks = [
      ...Array.from({ length: 3 }, (_, n) =>
        task(`fixed${n}`, { plannedBy: "user", plannedDate: TUE, createdAt: n }),
      ),
      task("gym", { plannedDate: TUE, createdAt: 9 }),
    ];
    const days = packWeek(week(tasks))
      .slots.filter((slot) => slot.taskId === "gym")
      .map((slot) => slot.date);
    expect(days.every((date) => date >= TUE)).toBe(true);
    expect(days[0]).not.toBe(TODAY);
  });

  it("an old planned date (today or before) changes nothing", () => {
    const result = packWeek(week([task("old", { plannedDate: shiftDate(TODAY, -3) })]));
    expect(result.slots.map((slot) => slot.date)).toEqual([TODAY]);
  });

  it("a task moved past the week gets no slot", () => {
    const result = packWeek(week([task("far", { plannedDate: shiftDate(TODAY, 9) })]));
    expect(result.slots).toEqual([]);
  });
});

describe("Too big", () => {
  const ids = () => {
    let n = 0;
    return () => `step${++n}`;
  };

  it("splits it, pins the first step first in Up next, and undo puts all back", async () => {
    addTask("deck", { estimate_min: 120, planned_date: TODAY, area_id: "job-b" });
    addTask("other", { planned_date: TODAY, due_date: TODAY });
    const made = tooBigChange(
      load("deck"),
      [
        { title: "Outline", minutes: 30 },
        { title: "Slides", minutes: 90 },
      ],
      ids(),
      TODAY,
      topRows(),
      [],
      NOW,
    );
    expect(made.firstStepId).toBe("step1");
    const done = await applyCantNow(lanesDeps([]), made, "deck", made.firstStepId);
    expect(
      conn.all("SELECT id, status, parent_id, step_no FROM task_items ORDER BY id").map((r) => r),
    ).toEqual([
      { id: "deck", status: "dropped", parent_id: null, step_no: null },
      { id: "other", status: "todo", parent_id: null, step_no: null },
      { id: "step1", status: "todo", parent_id: "deck", step_no: 1 },
      { id: "step2", status: "todo", parent_id: "deck", step_no: 2 },
    ]);
    expect(topRows()).toEqual([
      { id: `${TODAY}:1`, position: 1, task_id: "step1", chosen_by: "user" },
    ]);
    // Pinned comes after "due soon" only; step 2 waits for step 1.
    expect(upNext()).toEqual(["other", "step1"]);
    await undoCantNow(lanesDeps([]), done);
    expect(conn.all("SELECT status FROM task_items WHERE id = 'deck'")).toEqual([
      { status: "todo" },
    ]);
    expect(
      conn.all("SELECT id FROM task_items WHERE parent_id = 'deck' AND deleted_at IS NULL"),
    ).toEqual([]);
    expect(topRows()).toEqual([]);
  });

  it("in a run, adds the first step as a lane and keeps the big task's lane", async () => {
    addTask("deck", { estimate_min: 120 });
    const deps = lanesDeps(["deck"]);
    const made = tooBigChange(
      load("deck"),
      [
        { title: "Outline", minutes: 30 },
        { title: "Slides", minutes: null },
      ],
      ids(),
      TODAY,
      [],
      [],
      NOW,
    );
    const done = await applyCantNow(deps, made, "deck", made.firstStepId);
    expect(done.added).toBe("step1");
    expect(conn.all("SELECT estimate_min FROM task_items WHERE id = 'step2'")).toEqual([
      { estimate_min: null },
    ]);
    await undoCantNow(deps, done);
    expect(deps.calls).toEqual(["add:step1", "remove:step1"]);
  });

  it("splitting a step puts the later steps back on undo", async () => {
    addTask("big", { status: "dropped" });
    addTask("s1", { parent_id: "big", step_no: 1, estimate_min: 60 });
    addTask("s2", { parent_id: "big", step_no: 2 });
    const made = tooBigChange(
      load("s1"),
      [
        { title: "A", minutes: 30 },
        { title: "B", minutes: 30 },
      ],
      ids(),
      TODAY,
      [],
      [{ id: "s2", step_no: 2 }],
      NOW,
    );
    const done = await applyCantNow(lanesDeps([]), made, "s1");
    expect(conn.all("SELECT step_no FROM task_items WHERE id = 's2'")).toEqual([{ step_no: 3 }]);
    await undoCantNow(lanesDeps([]), done);
    expect(
      conn.all("SELECT id, status, parent_id, step_no FROM task_items WHERE id IN ('s1', 's2')"),
    ).toEqual([
      { id: "s1", status: "todo", parent_id: "big", step_no: 1 },
      { id: "s2", status: "todo", parent_id: "big", step_no: 2 },
    ]);
  });

  it("pins: the big task's place, else a free one, else the day plan's last pick, never yours", () => {
    const row = (position: number, task: string, by = "default"): TopRow => ({
      id: `${TODAY}:${position}`,
      position,
      task_id: task,
      chosen_by: by,
    });
    const own = pinFirstOps(TODAY, [row(1, "a"), row(2, "big")], "big", "s");
    expect(own.ops).toEqual([
      {
        op: "update",
        table: "task_daily_top",
        id: `${TODAY}:2`,
        values: { task_id: "s", chosen_by: "user" },
      },
    ]);
    expect(own.undo).toEqual([
      {
        op: "update",
        table: "task_daily_top",
        id: `${TODAY}:2`,
        values: { task_id: "big", chosen_by: "default" },
      },
    ]);
    const free = pinFirstOps(TODAY, [row(1, "a"), row(3, "c")], "big", "s");
    expect(free.ops[0]).toMatchObject({ op: "insert", id: `${TODAY}:2` });
    const full = pinFirstOps(
      TODAY,
      [row(1, "a", "user"), row(2, "b"), row(3, "c", "user")],
      "big",
      "s",
    );
    expect(full.ops[0]).toMatchObject({ id: `${TODAY}:2`, values: { task_id: "s" } });
    const mine = pinFirstOps(
      TODAY,
      [row(1, "a", "user"), row(2, "b", "user"), row(3, "c", "user")],
      "big",
      "s",
    );
    expect(mine).toEqual({ ops: [], undo: [] });
  });
});

describe("The 3-roll question", () => {
  it("asks once: the night the third roll moved it to tomorrow, never on a day off", () => {
    const task = { carries: 3, planned_date: TUE, status: "todo" };
    expect(asksAfterRolls(task, TUE, false)).toBe(true);
    expect(asksAfterRolls(task, TUE, true)).toBe(false);
    expect(asksAfterRolls({ ...task, carries: 2 }, TUE, false)).toBe(false);
    expect(asksAfterRolls({ ...task, carries: 4 }, TUE, false)).toBe(false);
    // The next night it is planned for today, not tomorrow: not asked again.
    expect(asksAfterRolls(task, shiftDate(TUE, 1), false)).toBe(false);
    expect(asksAfterRolls({ ...task, status: "someday" }, TUE, false)).toBe(false);
  });

  it("three Not todays bring the question; the query finds the task", async () => {
    addTask("gym", { planned_date: TODAY });
    for (let roll = 0; roll < 3; roll++)
      await applyCantNow(lanesDeps([]), notTodayChange(load("gym"), TODAY, true, [], NOW), "gym");
    expect(conn.all(ROLLED_SQL, [TUE]).map((row) => row.id)).toEqual(["gym"]);
    const row = conn.all(ROLLED_SQL, [TUE])[0] as {
      carries: number;
      planned_date: string;
      status: string;
    };
    expect(asksAfterRolls(row, TUE, false)).toBe(true);
  });

  it("Someday and Drop come with their undo", () => {
    addTask("gym");
    const drop = rollAnswerOps({ id: "gym", status: "todo" }, "dropped");
    change(drop.ops);
    expect(conn.all("SELECT status FROM task_items WHERE id = 'gym'")).toEqual([
      { status: "dropped" },
    ]);
    change(drop.undo);
    expect(conn.all("SELECT status FROM task_items WHERE id = 'gym'")).toEqual([
      { status: "todo" },
    ]);
    expect(rollAnswerOps({ id: "gym", status: "todo" }, "someday").ops[0]).toMatchObject({
      values: { status: "someday" },
    });
  });
});

describe("cantNowLine", () => {
  it("says what each exit did", () => {
    addTask("pay", { area_id: "job-b", carries: 1 });
    const task = load("pay");
    expect(cantNowLine(waitingChange(task, "Job B", TODAY, WORKDAYS, NOW), TODAY)).toBe(
      "Waiting on Job B · follow up Tue 1 Dec.",
    );
    expect(cantNowLine(waitingChange(task, " ", TODAY, WORKDAYS, NOW), TODAY)).toBe(
      "Waiting · follow up Tue 1 Dec.",
    );
    const at = Date.parse("2026-11-30T15:00:00+03:00");
    expect(cantNowLine(laterChange(task, at, NOW), TODAY)).toBe("Back in Up next at 15:00.");
    expect(cantNowLine(notTodayChange(task, TODAY, true, [], NOW), TODAY)).toBe(
      "Moved to tomorrow.",
    );
    expect(cantNowLine(notTodayChange(task, TODAY, false, [], NOW), TODAY)).toBe(
      "Moved to tomorrow. A day off: not counted as a roll.",
    );
    const big = tooBigChange(
      task,
      [
        { title: "A", minutes: 30 },
        { title: "B", minutes: 30 },
      ],
      (() => {
        let n = 0;
        return () => `x${++n}`;
      })(),
      TODAY,
      [],
      [],
      NOW,
    );
    expect(cantNowLine(big, TODAY, 2)).toBe("Split into 2 steps: the first one is up next.");
  });
});
