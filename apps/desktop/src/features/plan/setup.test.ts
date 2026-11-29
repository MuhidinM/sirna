import { describe, expect, it } from "vitest";

import { DEFAULT_ANSWERS, type JobAnswer } from "./routine";
import {
  newJob,
  newOpenJob,
  openJobProblem,
  openSetupOps,
  type OpenSetupChoices,
  SETUP_DONE_KEY,
  setupOps,
  type SetupChoices,
} from "./setup";

const choices: SetupChoices = {
  ...DEFAULT_ANSWERS,
  clockStyle: "western",
  targetsHours: { jobhunt: 5, coding: 3 },
};
const areas = ["joba", "jobb", "jobhunt", "coding", "experiments", "gym", "quran", "admin"];
let n = 0;
const newId = () => `b${++n}`;

describe("setupOps", () => {
  it("saves the day settings and marks setup done last", () => {
    const ops = setupOps(choices, [], areas, newId);
    const keys = ops.filter((op) => op.table === "core_settings").map((op) => op.id);
    expect(keys).toEqual([
      "day.wake",
      "day.hard_stop",
      "day.review",
      "capture.clock_style",
      "setup.answers",
      SETUP_DONE_KEY,
    ]);
    expect(ops.at(-1)).toMatchObject({
      op: "upsert",
      id: SETUP_DONE_KEY,
      values: { value_json: "true" },
    });
  });

  it("turns weekly hours into minutes and switches areas on and off", () => {
    const ops = setupOps({ ...choices, activeAreas: ["joba", "coding"] }, [], areas, newId);
    expect(ops).toContainEqual({
      op: "update",
      table: "area_items",
      id: "coding",
      values: { active: 1, weekly_target_min: 180 },
    });
    expect(ops).toContainEqual({
      op: "update",
      table: "area_items",
      id: "gym",
      values: { active: 0 },
    });
  });

  it("names the job areas after the jobs", () => {
    const ops = setupOps(choices, [], areas, newId);
    expect(ops).toContainEqual({
      op: "update",
      table: "area_items",
      id: "joba",
      values: { name: "Job A" },
    });
  });

  it("replaces an existing routine", () => {
    const ops = setupOps(choices, ["old1", "old2"], areas, newId);
    expect(ops.filter((op) => op.op === "delete").map((op) => op.id)).toEqual(["old1", "old2"]);
    expect(
      ops.filter((op) => op.op === "insert" && op.table === "routine_blocks").length,
    ).toBeGreaterThan(20);
  });

  it("adds a new job's area before the blocks that point at it", () => {
    const jobC = newJob(areas, ["Job A", "Job B"]);
    const ops = setupOps(
      {
        ...choices,
        jobs: [...choices.jobs, jobC],
        activeAreas: [...choices.activeAreas, jobC.areaId],
      },
      [],
      areas,
      newId,
      areas,
    );
    const insert = ops.findIndex((op) => op.op === "insert" && op.table === "area_items");
    expect(ops[insert]).toEqual({
      op: "insert",
      table: "area_items",
      id: "job-c",
      values: {
        name: "Job C",
        kind: "work",
        color: "work",
        weekly_target_min: 0,
        capped: 0,
        protected: 0,
        priority_rank: 2,
        report_daily: 1,
        active: 1,
      },
    });
    const firstBlock = ops.findIndex(
      (op) => op.op === "insert" && op.table === "routine_blocks" && op.values.area_id === "job-c",
    );
    expect(firstBlock).toBeGreaterThan(insert);
    // A saved job is only renamed, never inserted again.
    expect(ops.filter((op) => op.table === "area_items" && op.id === "joba")).toEqual([
      { op: "update", table: "area_items", id: "joba", values: { active: 1 } },
      { op: "update", table: "area_items", id: "joba", values: { name: "Job A" } },
    ]);
  });

  it("switches a removed job off and plans no blocks for it", () => {
    const jobs = choices.jobs.filter((job) => job.areaId !== "jobb");
    const ops = setupOps(
      { ...choices, jobs, activeAreas: choices.activeAreas.filter((id) => id !== "jobb") },
      [],
      areas,
      newId,
      areas,
    );
    expect(ops).toContainEqual({
      op: "update",
      table: "area_items",
      id: "jobb",
      values: { active: 0 },
    });
    expect(ops.some((op) => op.op === "delete" && op.table === "area_items")).toBe(false);
    expect(
      ops.some(
        (op) => op.op === "insert" && op.table === "routine_blocks" && op.values.area_id === "jobb",
      ),
    ).toBe(false);
  });
});

describe("newJob", () => {
  it("takes the next free letter and a fresh id", () => {
    expect(newJob(areas, ["Job A", "Job B"])).toEqual({
      areaId: "job-c",
      name: "Job C",
      days: [1, 2, 3, 4, 5],
      parts: [{ start: "09:00", end: "17:00" }],
    });
    expect(newJob([...areas, "job-c"], ["job a", "Job B"]).areaId).toBe("job-c-2");
    // A renamed job frees its letter.
    expect(newJob(areas, ["Kifiya", "Job B"]).name).toBe("Job A");
  });
});

describe("setup answers with job parts and lunch", () => {
  it("saves parts and lunch, and makes a block per part", () => {
    const jobs: JobAnswer[] = [
      {
        areaId: "joba",
        name: "Job A",
        days: [1],
        parts: [
          { start: "08:00", end: "10:00" },
          { start: "13:00", end: "15:00" },
        ],
      },
    ];
    const ops = setupOps({ ...choices, jobs, lunch: "11:30" }, [], areas, newId);
    const saved = ops.find((op) => op.id === "setup.answers");
    expect(saved?.op === "upsert" && JSON.parse(String(saved.values.value_json))).toMatchObject({
      jobs,
      lunch: "11:30",
    });
    const jobBlocks = ops.filter(
      (op) => op.op === "insert" && op.table === "routine_blocks" && op.values.area_id === "joba",
    );
    expect(jobBlocks).toHaveLength(2);
  });
});

describe("setup on one screen (T-098)", () => {
  const open: OpenSetupChoices = {
    wake: "05:30",
    review: "21:30",
    goodHours: 5,
    jobs: [
      { areaId: "joba", name: " Acme ", reportDaily: true },
      { areaId: "job-c", name: "Job C", reportDaily: false },
    ],
    city: "adama",
    pushMode: "gentle",
    activeAreas: ["joba", "jobb", "jobhunt", "coding", "gym", "quran", "admin"],
  };
  let m = 0;
  const id = () => `o${++m}`;

  it("saves the answers as settings and marks setup done last", () => {
    const ops = openSetupOps(open, [], ["joba", "jobb"], areas, id);
    const settings = Object.fromEntries(
      ops
        .filter((op) => op.table === "core_settings" && op.op === "upsert")
        .map((op) => [op.id, "values" in op ? op.values.value_json : null]),
    );
    expect(settings).toMatchObject({
      "day.wake": '"05:30"',
      "day.review": '"21:30"',
      "day.good_hours": "5",
      "prayer.city": '"adama"',
      "push.mode": '"gentle"',
    });
    expect(ops.at(-1)).toMatchObject({ id: SETUP_DONE_KEY, values: { value_json: "true" } });
  });

  it("keeps jobs as names with a daily report switch; a job left off switches off", () => {
    const ops = openSetupOps(open, [], ["joba", "jobb"], areas, id);
    expect(ops).toContainEqual({
      op: "upsert",
      table: "area_items",
      id: "joba",
      values: { name: "Acme", report_daily: 1, active: 1 },
    });
    expect(ops).toContainEqual(
      expect.objectContaining({
        op: "insert",
        id: "job-c",
        values: expect.objectContaining({ name: "Job C", kind: "work", report_daily: 0 }) as object,
      }),
    );
    expect(ops).toContainEqual({
      op: "update",
      table: "area_items",
      id: "jobb",
      values: { active: 0 },
    });
  });

  it("builds a routine of set times only: no job hours, no focus slots", () => {
    const ops = openSetupOps(open, ["old1"], ["joba", "jobb"], areas, id);
    expect(ops).toContainEqual({ op: "delete", table: "routine_blocks", id: "old1" });
    const blocks = ops.flatMap((op) =>
      op.table === "routine_blocks" && op.op === "insert" ? [op.values] : [],
    );
    expect(blocks.some((b) => b.kind === "area" || b.kind === "fixed")).toBe(false);
    const titles = new Set(blocks.map((b) => b.title));
    expect([...titles].sort()).toEqual(["Check email", "Gym", "Night review", "Quran", "Rest day"]);
    // Email checks only on workdays (Mon–Fri by default).
    expect(blocks.filter((b) => b.title === "Check email").map((b) => b.weekday)).toEqual([
      1, 1, 2, 2, 3, 3, 4, 4, 5, 5,
    ]);
  });

  it("keeps what setup saved before: gym, email checks, rest day, lunch", () => {
    const ops = openSetupOps(
      {
        ...open,
        previous: { gymDays: [2], gymTime: "07:00", emailChecks: [], restDay: 6, lunch: "12:30" },
      },
      [],
      ["joba", "jobb"],
      areas,
      id,
    );
    const blocks = ops.flatMap((op) =>
      op.table === "routine_blocks" && op.op === "insert" ? [op.values] : [],
    );
    expect(blocks.filter((b) => b.title === "Gym")).toEqual([
      expect.objectContaining({ weekday: 2, start_min: 420 }),
    ]);
    expect(blocks.some((b) => b.title === "Check email")).toBe(false);
    expect(blocks.filter((b) => b.title === "Lunch")).toHaveLength(5);
    expect(blocks.find((b) => b.kind === "rest")?.weekday).toBe(6);
  });

  it("needs a name for each job, and no two alike", () => {
    expect(openJobProblem([{ name: "A" }, { name: "B" }])).toBeNull();
    expect(openJobProblem([{ name: " " }])).toBe("Every job needs a name.");
    expect(openJobProblem([{ name: "Acme" }, { name: "acme" }])).toMatch(/Two jobs/);
  });

  it("adds a job with the next free name and its daily report on", () => {
    expect(newOpenJob(["joba", "jobb"], ["Job A", "Job B"])).toEqual({
      areaId: "job-c",
      name: "Job C",
      reportDaily: true,
    });
  });
});
