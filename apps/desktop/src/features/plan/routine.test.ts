import { describe, expect, it } from "vitest";

import {
  DEFAULT_ANSWERS,
  defaultRoutine,
  type JobAnswer,
  toHhmm,
  toMinutes,
  type Weekday,
} from "./routine";

const day = (weekday: Weekday, answers = DEFAULT_ANSWERS) =>
  defaultRoutine(answers)
    .filter((block) => block.weekday === weekday)
    .map((block) => `${toHhmm(block.startMin)} ${block.durationMin} ${block.kind} ${block.title}`);

describe("times", () => {
  it("converts both ways", () => {
    expect(toMinutes("06:00")).toBe(360);
    expect(toMinutes("22:30")).toBe(1350);
    expect(toHhmm(1350)).toBe("22:30");
    expect(() => toMinutes("25:00")).toThrow(RangeError);
    expect(() => toMinutes("6pm")).toThrow(RangeError);
  });
});

describe("defaultRoutine (set times only, ADR 0013)", () => {
  it("builds a workday from its set times: no job hours, no focus slots", () => {
    expect(day(1)).toEqual([
      "06:00 20 routine Quran",
      "10:00 10 routine Check email",
      "15:00 10 routine Check email",
      "17:30 45 routine Gym",
      "21:00 15 routine Night review",
    ]);
    const kinds = new Set(defaultRoutine(DEFAULT_ANSWERS).map((block) => block.kind));
    expect([...kinds].sort()).toEqual(["rest", "routine"]);
  });

  it("gives a free day Quran and the review only", () => {
    expect(day(6)).toEqual(["06:00 20 routine Quran", "21:00 15 routine Night review"]);
  });

  it("makes the rest day a rest block with Quran and the review", () => {
    expect(day(7)).toEqual([
      "06:00 20 routine Quran",
      "06:30 840 rest Rest day",
      "21:00 15 routine Night review",
    ]);
  });

  it("leaves out areas the user unticked", () => {
    const blocks = defaultRoutine({ ...DEFAULT_ANSWERS, activeAreas: ["joba", "jobb", "coding"] });
    expect(blocks.some((block) => block.areaId === "gym" || block.areaId === "quran")).toBe(false);
  });

  it("takes the workdays from the jobs: no email checks on a day without one", () => {
    const blocks = defaultRoutine({
      ...DEFAULT_ANSWERS,
      jobs: [{ areaId: "joba", name: "Kifiya", days: [2, 4], parts: [] }],
    });
    const checks = (weekday: Weekday) =>
      blocks.filter((block) => block.weekday === weekday && block.title === "Check email");
    expect(checks(1)).toEqual([]);
    expect(checks(2)).toHaveLength(2);
  });

  it("puts lunch on workdays only", () => {
    const job: JobAnswer = { areaId: "joba", name: "Job A", days: [1, 2, 3, 4, 5], parts: [] };
    const blocks = defaultRoutine({
      ...DEFAULT_ANSWERS,
      jobs: [job],
      activeAreas: ["joba"],
      lunch: "11:30",
    });
    expect(blocks.filter((block) => block.title === "Lunch").map((block) => block.weekday)).toEqual(
      [1, 2, 3, 4, 5],
    );
    expect(blocks.find((block) => block.title === "Lunch")).toMatchObject({
      startMin: 690,
      durationMin: 60,
      areaId: null,
    });
  });
});

describe("email check times", () => {
  const checks = (emailChecks: string[]) =>
    defaultRoutine({ ...DEFAULT_ANSWERS, emailChecks })
      .filter((block) => block.weekday === 1 && block.title === "Check email")
      .map((block) => toHhmm(block.startMin));

  it("uses the times you set", () => {
    expect(checks(["09:30"])).toEqual(["09:30"]);
    expect(checks(["11:00", "16:45"])).toEqual(["11:00", "16:45"]);
  });

  it("has none when the list is empty", () => {
    expect(checks([])).toEqual([]);
  });

  it("keeps the defaults for answers saved before the setting existed", () => {
    const old = { ...DEFAULT_ANSWERS } as Partial<typeof DEFAULT_ANSWERS>;
    delete old.emailChecks;
    const blocks = defaultRoutine(old as typeof DEFAULT_ANSWERS).filter(
      (block) => block.weekday === 1 && block.title === "Check email",
    );
    expect(blocks.map((block) => toHhmm(block.startMin))).toEqual(["10:00", "15:00"]);
  });
});
