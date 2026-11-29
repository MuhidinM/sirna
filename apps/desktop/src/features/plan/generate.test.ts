import { describe, expect, it } from "vitest";

import { generateDay, type PlanInput, type TaskInput } from "./generate";
import { DEFAULT_ANSWERS, type Weekday } from "./routine";
import { blockRoutine } from "../../test/blockSetup";

/** The old wizard's week: job hours and focus slots beside the set times. */
const week = blockRoutine(DEFAULT_ANSWERS);
const templateFor = (weekday: Weekday) =>
  week.filter((block) => block.weekday === weekday).map(({ weekday: _w, ...block }) => block);

const task = (id: string, areaId: string | null): TaskInput => ({ id, title: id, areaId });

function input(overrides: Partial<PlanInput> = {}): PlanInput {
  return {
    date: "2026-11-11", // a Wednesday
    isRestDay: false,
    recentEnergy: [2, 3],
    template: templateFor(3),
    kept: [],
    jobAreaIds: ["joba", "jobb"],
    tasks: [],
    ...overrides,
  };
}

const slot = (startMin: number, durationMin: number, areaId: string | null = null) => ({
  startMin,
  durationMin,
  kind: "area" as const,
  areaId,
  title: "Focus block",
});
const ownBlocks = (plan: ReturnType<typeof generateDay>) => plan.blocks.filter((b) => b.fromTask);

describe("a day's set times (open days, ADR 0013)", () => {
  it("copies the routine blocks; job hours and focus slots are never planned", () => {
    const plan = generateDay(input());
    expect(plan.blocks.map((b) => b.title)).toEqual([
      "Quran",
      "Check email",
      "Check email",
      "Gym",
      "Night review",
    ]);
    expect(plan.blocks.some((b) => b.kind === "area")).toBe(false);
  });

  it("keeps a fixed block that isn't a job's", () => {
    const visit = { ...slot(14 * 60, 60), kind: "fixed" as const, title: "Visit mum" };
    expect(generateDay(input({ template: [visit] })).blocks.map((b) => b.title)).toEqual([
      "Visit mum",
    ]);
  });

  it("puts nothing in untimed tasks' way: they run from Up next", () => {
    const plan = generateDay(input({ tasks: [task("cv", "jobhunt"), task("milk", null)] }));
    expect(ownBlocks(plan)).toEqual([]);
  });

  it("marks a light day after two drained nights, and the rest day", () => {
    expect(generateDay(input({ recentEnergy: [1, 1] })).light).toBe(true);
    expect(generateDay(input({ recentEnergy: [1, 2] })).light).toBe(false);
    expect(generateDay(input({ isRestDay: true })).light).toBe(true);
  });

  it("plans around blocks you edited", () => {
    const quran = templateFor(3).find((b) => b.title === "Quran");
    if (!quran) throw new Error("expected a Quran block");
    const plan = generateDay(input({ kept: [{ startMin: quran.startMin, durationMin: 10 }] }));
    expect(plan.blocks.some((b) => b.title === "Quran")).toBe(false);
  });
});

describe("calendar events", () => {
  it("adds events as fixed blocks", () => {
    const plan = generateDay(
      input({
        template: [slot(9 * 60, 180)],
        events: [{ startMin: 10 * 60, durationMin: 60, title: "Dentist" }],
      }),
    );
    expect(plan.blocks).toEqual([
      {
        startMin: 600,
        durationMin: 60,
        kind: "fixed",
        areaId: null,
        taskId: null,
        title: "Dentist",
      },
    ]);
  });

  it("lets a block you edited win over an event", () => {
    const plan = generateDay(
      input({
        template: [],
        kept: [{ startMin: 600, durationMin: 60 }],
        events: [{ startMin: 600, durationMin: 30, title: "Clash" }],
      }),
    );
    expect(plan.blocks.some((b) => b.title === "Clash")).toBe(false);
  });
});

describe("a task with a time (time first, rule 1)", () => {
  it("gets its own block at its time", () => {
    const call = { ...task("Call bank", null), atMin: 15 * 60, estimateMin: 60 };
    const plan = generateDay(input({ template: [slot(14 * 60, 180)], tasks: [call] }));
    expect(plan.blocks).toEqual([
      {
        startMin: 900,
        durationMin: 60,
        kind: "area",
        areaId: null,
        taskId: "Call bank",
        title: "Call bank",
        fromTask: true,
      },
    ]);
  });

  it("is 30 minutes without an estimate and keeps the task's area", () => {
    const cv = { ...task("cv", "jobhunt"), atMin: 10 * 60 };
    expect(ownBlocks(generateDay(input({ template: [], tasks: [cv] })))).toEqual([
      expect.objectContaining({ startMin: 600, durationMin: 30, areaId: "jobhunt", title: "cv" }),
    ]);
  });

  it("may sit beside a fixed block", () => {
    const visit = { ...slot(8 * 60, 540), kind: "fixed" as const, title: "Visit mum" };
    const plan = generateDay(
      input({ template: [visit], tasks: [{ ...task("Dentist call", null), atMin: 11 * 60 }] }),
    );
    expect(plan.blocks.map((b) => b.title)).toEqual(["Visit mum", "Dentist call"]);
  });

  it("is listed inside its own area's block instead of a card beside it", () => {
    const gym = { ...slot(17 * 60, 90, "gym"), kind: "routine" as const, title: "Gym" };
    const stretch = { ...task("stretch", "gym"), atMin: 17 * 60 + 30 };
    const plan = generateDay(input({ template: [gym], tasks: [stretch] }));
    expect(plan.blocks.map((b) => b.title)).toEqual(["Gym"]);
    // A moved Gym you kept holds it too; one that ends before the task doesn't.
    const kept = {
      startMin: 17 * 60,
      durationMin: 60,
      kind: "routine" as const,
      areaId: "gym",
      title: "Gym",
    };
    expect(ownBlocks(generateDay(input({ kept: [kept], tasks: [stretch] })))).toEqual([]);
    const early = { ...kept, durationMin: 20 };
    expect(
      ownBlocks(generateDay(input({ kept: [early], tasks: [stretch] }))).map((b) => b.taskId),
    ).toEqual(["stretch"]);
  });

  it("stays on a light day", () => {
    const plan = generateDay(
      input({ recentEnergy: [1, 1], tasks: [{ ...task("Pharmacy", null), atMin: 18 * 60 }] }),
    );
    expect(plan.light).toBe(true);
    expect(ownBlocks(plan).map((b) => b.taskId)).toEqual(["Pharmacy"]);
  });

  it("doesn't make a block the same as one already there", () => {
    const gym = { ...slot(18 * 60, 60), kind: "routine" as const, title: "Gym" };
    const plan = generateDay(
      input({ template: [gym], tasks: [{ ...task("Gym", null), atMin: 18 * 60 }] }),
    );
    expect(plan.blocks.filter((b) => b.title === "Gym")).toHaveLength(1);
  });

  it("is cut at the end of its logical day (03:00)", () => {
    const late = { ...task("Night call", null), atMin: 26 * 60 + 30, estimateMin: 90 };
    const plan = generateDay(input({ template: [], tasks: [late] }));
    expect(plan.blocks.find((b) => b.taskId === "Night call")).toMatchObject({
      startMin: 26 * 60 + 30,
      durationMin: 30,
    });
  });

  it("isn't made again once you moved or deleted its block", () => {
    const call = { ...task("Call bank", null), atMin: 15 * 60 };
    const moved = generateDay(
      input({
        template: [],
        tasks: [call],
        kept: [{ startMin: 16 * 60, durationMin: 30, taskId: "Call bank" }],
      }),
    );
    expect(moved.blocks.some((b) => b.taskId === "Call bank")).toBe(false);
    const deleted = generateDay(input({ tasks: [call], removedTaskIds: ["Call bank"] }));
    expect(deleted.blocks.some((b) => b.taskId === "Call bank")).toBe(false);
  });

  it("has a block you added by hand with its title and time stand in for it", () => {
    const call = { ...task("Call bank", null), atMin: 15 * 60, estimateMin: 30 };
    const plan = generateDay(
      input({ tasks: [call], kept: [{ startMin: 15 * 60, durationMin: 30, title: "Call bank" }] }),
    );
    expect(plan.blocks.filter((block) => block.title === "Call bank")).toHaveLength(0);
  });
});

describe("blocks you deleted or moved", () => {
  it("doesn't copy a deleted routine block again, only that one", () => {
    const template = templateFor(3);
    const email = template.find((b) => b.title === "Check email");
    if (!email) throw new Error("expected a Check email block");
    const plan = generateDay(
      input({
        removedBlocks: [
          {
            startMin: email.startMin,
            durationMin: email.durationMin,
            kind: "routine",
            title: "Check email",
          },
        ],
      }),
    );
    const emails = plan.blocks.filter((b) => b.title === "Check email");
    expect(emails).toHaveLength(template.filter((b) => b.title === "Check email").length - 1);
    expect(emails.some((b) => b.startMin === email.startMin)).toBe(false);
  });

  it("doesn't copy a moved routine block again at its old time", () => {
    const quran = templateFor(3).find((b) => b.title === "Quran");
    if (!quran) throw new Error("expected a Quran block");
    const moved = {
      startMin: quran.startMin + 60,
      durationMin: 20,
      title: "Quran",
      kind: "routine" as const,
    };
    expect(generateDay(input({ kept: [moved] })).blocks.filter((b) => b.title === "Quran")).toEqual(
      [],
    );
  });

  it("has a moved block stand for one block only: the other one of the same name stays", () => {
    const emails = templateFor(3).filter((b) => b.title === "Check email");
    const [early, late] = emails;
    if (!early || !late) throw new Error("expected two Check email blocks");
    const moved = {
      startMin: early.startMin + 30,
      durationMin: 10,
      title: "Check email",
      kind: "routine" as const,
    };
    const plan = generateDay(input({ kept: [moved] }));
    expect(plan.blocks.filter((b) => b.title === "Check email").map((b) => b.startMin)).toEqual([
      late.startMin,
    ]);
  });

  it("doesn't copy an event you moved again at its old time", () => {
    const plan = generateDay(
      input({
        template: [],
        events: [{ startMin: 600, durationMin: 60, title: "Dentist" }],
        kept: [{ startMin: 900, durationMin: 60, title: "Dentist", kind: "fixed" }],
      }),
    );
    expect(plan.blocks.some((b) => b.title === "Dentist")).toBe(false);
  });
});
