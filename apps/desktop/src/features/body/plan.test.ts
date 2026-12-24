import { describe, expect, it } from "vitest";

import { nodeConn } from "../../dev/conn";
import { applyOps } from "../../dev/tx";
import { openTestDb } from "../../test/sqlite";
import { exercisesFor, planFor, proteinStatus, sessionPhases } from "./body";
import { DEFAULT_PLAN, PLAN_SQL, planOp, readPlan, resetPlanOps } from "./plan";

const THU = "2026-12-03";
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("missing");
  return value;
}

describe("the editable Body plan (#244)", () => {
  it("is the V-Taper plan until you edit it", () => {
    expect(readPlan(null)).toEqual(DEFAULT_PLAN);
    expect(readPlan("not json")).toEqual(DEFAULT_PLAN);
    expect(planFor(THU, readPlan(null)).label).toBe("Push");
  });

  it("reads back what you saved", () => {
    const edited = copy(DEFAULT_PLAN);
    edited.week[3] = { ...must(edited.week[3]), label: "Chest day", sub: "" };
    edited.workouts[4] = [
      {
        id: "dips",
        name: "Dips",
        sets: 4,
        reps: "8–10",
        top: 10,
        rest: 120,
        target: "Chest",
        setup: "",
        move: "",
        mistake: "",
      },
    ];
    edited.proteinLow = 110;
    edited.proteinHigh = 130;
    edited.weightGoalG = 70_000;
    const plan = readPlan(JSON.stringify(edited));
    const day = planFor(THU, plan);
    expect(day.label).toBe("Chest day");
    expect(day.sub).toBeUndefined();
    expect(exercisesFor(day, plan).map((e) => e.name)).toEqual(["Dips"]);
    expect(
      sessionPhases(day, new Set(), new Map(), plan).find((p) => p.key === "main")?.total,
    ).toBe(4);
    expect(proteinStatus(105, plan).text).toBe("5 g to go");
    expect(plan.weightGoalG).toBe(70_000);
  });

  it("keeps the default for any part that is broken", () => {
    const broken = {
      ...copy(DEFAULT_PLAN),
      week: [{ label: "Only one day", type: "gym" }],
      proteinLow: 150,
      proteinHigh: 100,
      weightGoalG: 5,
    };
    const plan = readPlan(JSON.stringify(broken));
    expect(plan.week).toEqual(DEFAULT_PLAN.week);
    expect([plan.proteinLow, plan.proteinHigh]).toEqual([100, 120]);
    expect(plan.weightGoalG).toBe(DEFAULT_PLAN.weightGoalG);
  });

  it("a rest day has no exercises even if some are saved for it", () => {
    const edited = copy(DEFAULT_PLAN);
    edited.week[3] = { ...must(edited.week[3]), type: "rest" };
    const plan = readPlan(JSON.stringify(edited));
    expect(exercisesFor(planFor(THU, plan), plan)).toEqual([]);
  });

  it("saves as one setting and goes back to the default", () => {
    const db = openTestDb();
    const conn = nodeConn(db);
    const edited = copy(DEFAULT_PLAN);
    edited.proteinLow = 90;
    applyOps(conn, "user", "body", [planOp(edited)], 0);
    const row = db.prepare(PLAN_SQL).get() as { value_json: string };
    expect(readPlan(row.value_json).proteinLow).toBe(90);
    applyOps(conn, "user", "body", resetPlanOps(db.prepare(PLAN_SQL).all()), 0);
    expect(db.prepare(PLAN_SQL).all()).toEqual([]);
  });

  it("goes back to the default when the plan was never saved", () => {
    const db = openTestDb();
    const conn = nodeConn(db);
    expect(db.prepare(PLAN_SQL).all()).toEqual([]);
    applyOps(conn, "user", "body", resetPlanOps(db.prepare(PLAN_SQL).all()), 0);
    expect(db.prepare(PLAN_SQL).all()).toEqual([]);
  });
});
