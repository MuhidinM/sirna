import { describe, expect, it } from "vitest";

import { createFakeClock } from "../../kernel/clock";
import { logicalDate } from "../../kernel/dates";
import { openTestDb } from "../../test/sqlite";
import { nodeConn } from "../../dev/conn";
import { dbTx } from "../../dev/commands";
import { type BarRow } from "../forward/forward";
import { type WeekLedgerRow, weekView } from "../plan/weekView";
import {
  answeredKeys,
  answerOps,
  barBehind,
  finishLineDays,
  firstOpen,
  gapMove,
  jobGaps,
  jobSplit,
  MONTH_DUE_SQL,
  moveOps,
  movesOps,
  overMove,
  type Placed,
  RUN_MINUTES_SQL,
  runDays,
  RUNS_BY_DAY_SQL,
  runsByDayParams,
  suggestions,
  weekTotals,
} from "./model";

// Sunday 29 Nov 2026, 20:00 in Addis: the ledger's week is Sun 29 Nov – Sat 5 Dec.
const clock = createFakeClock(Date.parse("2026-11-29T20:00:00+03:00"));
const TODAY = logicalDate(clock.now());
const WORKDAYS = new Set([1, 2, 3, 4, 5]);
const JOBS = [
  { id: "joba", name: "Job A" },
  { id: "jobb", name: "Job B" },
];

function slot(
  day: string,
  id: string,
  minutes: number,
  area: string | null,
  ink = 0,
): WeekLedgerRow & { planned_date: string | null; planned_by: string | null } {
  return {
    day,
    task_id: id,
    minutes,
    ink,
    title: `Task ${id}`,
    area_id: area,
    color: null,
    planned_date: null,
    planned_by: null,
  };
}

/** Sun off; Mon–Fri 240 min each; Sat 120. Mon is over by 60. Wed has no Job B. */
const ROWS = [
  slot("2026-11-30", "a1", 120, "joba"),
  slot("2026-11-30", "b1", 60, "jobb", 1),
  slot("2026-11-30", "a2", 60, "joba"),
  slot("2026-11-30", "a3", 60, "joba"),
  slot("2026-12-01", "a4", 60, "joba"),
  slot("2026-12-01", "b2", 60, "jobb"),
  slot("2026-12-01", "b3", 30, "jobb"),
  slot("2026-12-02", "a5", 60, "joba"),
  slot("2026-12-03", "a6", 60, "joba"),
  slot("2026-12-03", "b4", 60, "jobb"),
  slot("2026-12-04", "a7", 30, "joba"),
  slot("2026-12-04", "b5", 30, "jobb"),
];
const CAPACITIES = new Map([
  ["2026-11-29", 0],
  ["2026-11-30", 240],
  ["2026-12-01", 240],
  ["2026-12-02", 240],
  ["2026-12-03", 240],
  ["2026-12-04", 240],
  ["2026-12-05", 120],
]);
const days = weekView(ROWS, TODAY, CAPACITIES);
const placed = new Map<string, Placed>(
  ROWS.map((row) => [row.task_id, { id: row.task_id, planned_date: null, planned_by: null }]),
);

describe("the week's load (R-DAY-07)", () => {
  it("adds the ledger's minutes against what fits, and names the days over", () => {
    expect(TODAY).toBe("2026-11-29");
    const totals = weekTotals(days);
    // 300 + 150 + 60 + 120 + 60 = 690 planned; 0 + 5×240 + 120 = 1320 fits.
    expect(totals.planned).toBe(690);
    expect(totals.capacity).toBe(1320);
    expect(totals.ratio).toBeCloseTo(690 / 1320);
    expect(totals.overDays).toEqual(["2026-11-30"]);
  });

  it("reads Infinity with work planned and no room, 0 with neither", () => {
    const none = weekView([slot("2026-11-29", "x", 30, null)], TODAY, new Map([["2026-11-29", 0]]));
    expect(weekTotals(none).ratio).toBe(Infinity);
    expect(weekTotals(weekView([], TODAY, new Map())).ratio).toBe(0);
  });
});

describe("jobs on each workday", () => {
  it("flags a workday a daily-report job has nothing on, never a day off or the weekend", () => {
    expect(jobGaps(days, JOBS, WORKDAYS)).toEqual([
      { date: "2026-12-02", jobId: "jobb", name: "Job B" },
    ]);
  });

  it("checks each job against its own days when setup saved them", () => {
    // Job B works Mon, Tue and Thu: Wed is not a gap for it. Job A works Mon–Sat:
    // Sat is.
    const own = new Map([
      ["jobb", new Set([1, 2, 4])],
      ["joba", new Set([1, 2, 3, 4, 5, 6])],
    ]);
    expect(jobGaps(days, JOBS, WORKDAYS, own)).toEqual([
      { date: "2026-12-05", jobId: "joba", name: "Job A" },
    ]);
  });

  it("splits the week's minutes and days per job", () => {
    expect(jobSplit(days, JOBS)).toEqual([
      { jobId: "joba", name: "Job A", minutes: 450, days: 5 },
      { jobId: "jobb", name: "Job B", minutes: 240, days: 4 },
    ]);
  });
});

describe("moving a task to another day", () => {
  it("sets the day as your choice and undoes to what it was", () => {
    const { ops, undo } = moveOps(
      { id: "t1", planned_date: "2026-12-01", planned_by: "auto" },
      "2026-12-03",
    );
    expect(ops).toEqual([
      {
        op: "update",
        table: "task_items",
        id: "t1",
        values: { planned_date: "2026-12-03", planned_by: "user" },
      },
    ]);
    expect(undo).toEqual([
      {
        op: "update",
        table: "task_items",
        id: "t1",
        values: { planned_date: "2026-12-01", planned_by: "auto" },
      },
    ]);
  });

  it("writes and undoes on the real schema", () => {
    const c = nodeConn(openTestDb());
    c.run(
      "INSERT INTO task_items (id, title, status, planned_date, planned_by, created_at, updated_at) VALUES ('t1', 'Invoice', 'todo', NULL, 'auto', 1, 1), ('t2', 'Report', 'todo', '2026-12-01', 'auto', 1, 1)",
    );
    const read = () =>
      c.all("SELECT id, planned_date, planned_by FROM task_items ORDER BY id") as unknown[];
    const before = read();
    const { ops, undo } = movesOps(
      [
        { id: "t1", planned_date: null, planned_by: null },
        { id: "t2", planned_date: "2026-12-01", planned_by: "auto" },
      ],
      "2026-12-03",
    );
    dbTx(c, { actor: "user", context: "week:move", ops }, clock.now());
    expect(read()).toEqual([
      { id: "t1", planned_date: "2026-12-03", planned_by: "user" },
      { id: "t2", planned_date: "2026-12-03", planned_by: "user" },
    ]);
    dbTx(c, { actor: "user", context: "week:move:undo", ops: undo }, clock.now() + 1000);
    expect(read()).toEqual(before);
  });
});

describe("one change", () => {
  it("moves a day's pencilled tasks, latest first, to the day with the most room", () => {
    // Mon is 300 of 240: a3 (60) is enough; b1 is ink and never moves. Wed and Fri
    // have 180 free each: the earlier one.
    expect(overMove(days, placed)).toEqual({
      from: "2026-11-30",
      to: "2026-12-02",
      tasks: [{ id: "a3", planned_date: null, planned_by: null }],
      minutes: 60,
    });
  });

  it("doesn't move a task you placed, nor to a day without the room", () => {
    const caps = new Map([
      ["2026-11-30", 240],
      ["2026-12-01", 240],
    ]);
    const tight = weekView([slot("2026-11-30", "i1", 300, "joba", 1)], TODAY, caps);
    const yours = new Map<string, Placed>([
      ["i1", { id: "i1", planned_date: "2026-11-30", planned_by: "user" }],
    ]);
    expect(overMove(tight, yours)).toBeNull();
    // Packed (not yours), it may move, ink day or not, but Tue has no room for 300.
    expect(overMove(tight, new Map())).toBeNull();
  });

  it("moves a task the packer put on an ink day (today or tomorrow)", () => {
    const week = weekView(
      [slot("2026-11-30", "p1", 200, null, 1), slot("2026-11-30", "p2", 60, null, 1)],
      TODAY,
      new Map([
        ["2026-11-30", 200],
        ["2026-12-01", 240],
      ]),
    );
    expect(overMove(week, new Map())).toMatchObject({
      from: "2026-11-30",
      to: "2026-12-01",
      tasks: [{ id: "p2" }],
    });
  });

  it("counts a day over only by 15 min or more, as the packer does", () => {
    const caps = new Map([
      ["2026-11-30", 240],
      ["2026-12-01", 240],
    ]);
    const near = weekView([slot("2026-11-30", "x", 250, null)], TODAY, caps);
    expect(weekTotals(near).overDays).toEqual([]);
    expect(overMove(near, new Map())).toBeNull();
    const past = weekView([slot("2026-11-30", "x", 255, null)], TODAY, caps);
    expect(weekTotals(past).overDays).toEqual(["2026-11-30"]);
  });

  it("never moves a task past its finish-by or deadline, a step, or a task spread over days", () => {
    const caps = new Map([
      ["2026-11-30", 240],
      ["2026-12-01", 30],
      ["2026-12-02", 240],
      ["2026-12-03", 480],
    ]);
    const by = (finishBy: string | null, dueDate: string | null = null) => ({
      ...slot("2026-11-30", "f", 60, null),
      finish_by: finishBy,
      due_date: dueDate,
    });
    // Yours: it stays on Mon.
    const base = slot("2026-11-30", "base", 240, null);
    const mine = new Map<string, Placed>([
      ["base", { id: "base", planned_date: "2026-11-30", planned_by: "user" }],
    ]);
    // Finish by Tue: Tue has no room for 60 more, so Wed and Thu are out.
    expect(overMove(weekView([base, by("2026-12-01")], TODAY, caps), mine)).toBeNull();
    // Finish by Wed (or due Wed): Wed, not the roomier Thu after it.
    expect(overMove(weekView([base, by("2026-12-02")], TODAY, caps), mine)?.to).toBe("2026-12-02");
    expect(overMove(weekView([base, by(null, "2026-12-02")], TODAY, caps), mine)?.to).toBe(
      "2026-12-02",
    );
    // A step keeps its order.
    const step = { ...slot("2026-11-30", "s", 60, null), parent_id: "parent" };
    expect(overMove(weekView([base, step], TODAY, caps), mine)).toBeNull();
    // A task spread over Mon and Tue moves as a whole: not by a suggestion.
    const spread = [base, slot("2026-11-30", "w", 60, null), slot("2026-12-01", "w", 30, null)];
    expect(overMove(weekView(spread, TODAY, caps), mine)).toBeNull();
  });

  it("finds a job task to spare for its empty workday", () => {
    // Job B has two on Tue (b2 pencil): one can go to Wed.
    expect(gapMove({ date: "2026-12-02", jobId: "jobb", name: "Job B" }, days, placed)?.id).toBe(
      "b2",
    );
  });

  it("doesn't spare a job task you placed, or one due before the empty day", () => {
    const gap = { date: "2026-12-02", jobId: "jobb", name: "Job B" };
    const yours = new Map(placed);
    yours.set("b2", { id: "b2", planned_date: "2026-12-01", planned_by: "user" });
    expect(gapMove(gap, days, yours)?.id).toBe("b3");
    yours.set("b3", { id: "b3", planned_date: "2026-12-01", planned_by: "user" });
    expect(gapMove(gap, days, yours)).toBeNull();
    const due = weekView(
      ROWS.map((row) =>
        row.task_id === "b2" || row.task_id === "b3" ? { ...row, finish_by: "2026-12-01" } : row,
      ),
      TODAY,
      CAPACITIES,
    );
    expect(gapMove(gap, due, placed)).toBeNull();
  });

  it("finds a job task to spare for its empty workday", () => {
    // Job B has two on Tue (b2 pencil): one can go to Wed.
    expect(gapMove({ date: "2026-12-02", jobId: "jobb", name: "Job B" }, days, placed)?.id).toBe(
      "b2",
    );
  });

  const bar = (done: number, target: number, unit: "count" | "minutes" = "count"): BarRow => ({
    id: "g1",
    kind: unit === "count" ? "apply" : "learn",
    unit,
    weekly_target: target,
    created_at: 0,
    done,
  });

  it("offers a bar it can meet once the week is mostly done, never before", () => {
    expect(barBehind([bar(1, 5)], false)).toBeNull();
    expect(barBehind([bar(1, 5)], true)).toMatchObject({ lower: 1 });
    expect(barBehind([bar(3, 5)], true)).toBeNull();
    expect(barBehind([bar(45, 240, "minutes")], true)).toMatchObject({ lower: 60 });
  });

  it("puts the over day first, then a job gap, a bar, and what Sirna learned", () => {
    const changes = suggestions({
      days,
      gaps: jobGaps(days, JOBS, WORKDAYS),
      bars: [bar(1, 5)],
      calib: [{ areaId: "joba", text: "Your 30 min tasks in Job A really take about 40 min" }],
      placed,
      weekMostlyDone: true,
    });
    expect(changes.map((change) => change.key)).toEqual([
      "over:2026-11-30",
      "gap:jobb:2026-12-02",
      "bar:g1",
      "calib:joba",
    ]);
    expect(changes[0]?.text).toBe("Mon is planned past what fits. Move 1 task (1 h) to Wed?");
    expect(changes[0]?.repack).toBe(true);
    expect(changes[1]?.apply).toEqual(moveOps(placed.get("b2") as Placed, "2026-12-02").ops);
    expect(changes[2]?.apply).toEqual([
      { op: "update", table: "forward_goals", id: "g1", values: { weekly_target: 1 } },
    ]);
    expect(changes[3]?.apply).toEqual([]);
    // No area targets for jobs any more.
    expect(changes.some((change) => change.key.startsWith("target:"))).toBe(false);
  });

  it("offers every job gap, so answering one brings up the next", () => {
    const gaps = [
      { date: "2026-12-02", jobId: "jobb", name: "Job B" },
      { date: "2026-12-04", jobId: "jobb", name: "Job B" },
    ];
    const changes = suggestions({
      days,
      gaps,
      bars: [],
      calib: [],
      placed,
      weekMostlyDone: false,
    }).filter((change) => change.key.startsWith("gap:"));
    expect(changes.map((change) => change.key)).toEqual([
      "gap:jobb:2026-12-02",
      "gap:jobb:2026-12-04",
    ]);
    const monday = "2026-11-30";
    const json = (
      answerOps(null, monday, "gap:jobb:2026-12-02")[0] as unknown as {
        values: { value_json: string };
      }
    ).values.value_json;
    expect(firstOpen(changes, json, monday)?.key).toBe("gap:jobb:2026-12-04");
  });

  it("shows the first change not answered this week; a new week starts clean", () => {
    const changes = suggestions({
      days,
      gaps: [],
      bars: [],
      calib: [{ areaId: "joba", text: "x" }],
      placed,
      weekMostlyDone: false,
    });
    const monday = "2026-11-23";
    const once = answerOps(null, monday, "over:2026-11-30");
    const json = (once[0] as unknown as { values: { value_json: string } }).values.value_json;
    expect(answeredKeys(json, monday)).toEqual(["over:2026-11-30"]);
    expect(firstOpen(changes, json, monday)?.key).toBe("calib:joba");
    expect(firstOpen(changes, json, "2026-11-30")?.key).toBe("over:2026-11-30");
    // The setting from before (one key) still reads.
    expect(answeredKeys(JSON.stringify({ monday, key: "a" }), monday)).toEqual(["a"]);
    expect(answeredKeys("not json", monday)).toEqual([]);
  });
});

describe("where time went", () => {
  const at = (iso: string) => Date.parse(`${iso}+03:00`);
  const start = Date.parse("2026-11-23T00:00:00Z");

  function seeded() {
    const db = openTestDb();
    db.exec(`
      INSERT INTO task_items (id, title, status, area_id, created_at, updated_at) VALUES
        ('t1', 'Payroll', 'todo', 'joba', 0, 0),
        ('t2', 'Rust course', 'todo', 'coding', 0, 0);
      -- A 60-min run on two lanes (no spans: shared equally), and a 30-min one on Wednesday.
      INSERT INTO focus_sessions (id, kind, started_at, planned_min, ended_at, paused_ms, outcome) VALUES
        ('r1', 'focus', ${at("2026-11-24T10:00:00")}, 60, ${at("2026-11-24T11:00:00")}, 0, 'completed'),
        ('r2', 'focus', ${at("2026-11-25T10:00:00")}, 30, ${at("2026-11-25T10:30:00")}, 0, 'completed'),
        ('r0', 'focus', ${at("2026-11-20T10:00:00")}, 30, ${at("2026-11-20T10:30:00")}, 0, 'completed');
      INSERT INTO focus_run_tasks (session_id, task_id, area_id, position) VALUES
        ('r1', 't1', 'joba', 1), ('r1', 't2', 'coding', 2), ('r2', 't1', 'joba', 1), ('r0', 't1', 'joba', 1);
    `);
    return db;
  }

  it("shares run minutes by job and area, jobs first, this week only", () => {
    const rows = seeded()
      .prepare(RUN_MINUTES_SQL)
      .all(start, at("2026-11-29T20:00:00")) as unknown as { id: string; minutes: number }[];
    expect(rows.map((row) => [row.id, row.minutes])).toEqual([
      ["joba", 60],
      ["coding", 30],
    ]);
  });

  it("counts runs per day against each day's finish line", () => {
    const runs = seeded()
      .prepare(RUNS_BY_DAY_SQL)
      .all(...runsByDayParams(start, at("2026-11-29T20:00:00"))) as unknown as {
      day: string;
      runs: number;
    }[];
    expect(runs).toEqual([
      { day: "2026-11-24", runs: 1 },
      { day: "2026-11-25", runs: 1 },
    ]);
    const week = runDays(
      ["2026-11-23", "2026-11-24", "2026-11-25"],
      runs,
      new Map([
        ["2026-11-23", 0],
        ["2026-11-24", 1],
        ["2026-11-25", 8],
      ]),
    );
    expect(week.map((day) => day.runs)).toEqual([0, 1, 1]);
    expect(finishLineDays(week)).toEqual({ met: 1, of: 2 });
  });
});

describe("the month calendar", () => {
  it("counts the days the ledger packed a task on, as well as planned and due days", () => {
    const db = openTestDb();
    db.exec(`
      INSERT INTO task_items (id, title, status, due_date, planned_date, created_at, updated_at) VALUES
        ('t1', 'Due one', 'todo', '2026-12-02', NULL, 0, 0),
        ('t2', 'Packed one', 'todo', NULL, NULL, 0, 0),
        ('t3', 'Done one', 'done', NULL, NULL, 0, 0);
      INSERT INTO ledger_slots (task_id, logical_date, minutes, ink, computed_at) VALUES
        ('t2', '2026-12-03', 60, 0, 1), ('t3', '2026-12-04', 30, 0, 1), ('t1', '2026-12-02', 30, 1, 1);
    `);
    const rows = db.prepare(MONTH_DUE_SQL).all("2026-12-01", "2026-12-31") as unknown as {
      day: string;
      title: string;
    }[];
    expect(rows).toEqual([
      { day: "2026-12-02", title: "Due one" },
      { day: "2026-12-03", title: "Packed one" },
    ]);
  });
});
