import { describe, expect, it } from "vitest";

import {
  newJob,
  newOpenJob,
  openJobProblem,
  openSetupOps,
  type OpenSetupChoices,
  SETUP_DONE_KEY,
} from "./setup";

const areas = ["joba", "jobb", "jobhunt", "coding", "experiments", "gym", "quran", "admin"];

describe("newJob", () => {
  it("takes the next free letter and a fresh id", () => {
    expect(newJob(areas, ["Job A", "Job B"])).toEqual({
      areaId: "job-c",
      name: "Job C",
      days: [1, 2, 3, 4, 5],
      parts: [],
    });
    expect(newJob([...areas, "job-c"], ["job a", "Job B"]).areaId).toBe("job-c-2");
    // A renamed job frees its letter.
    expect(newJob(areas, ["Kifiya", "Job B"]).name).toBe("Job A");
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
        op: "upsert",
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
