import { describe, expect, it } from "vitest";

import { nodeConn } from "../../dev/conn";
import { applyOps } from "../../dev/tx";
import { openTestDb } from "../../test/sqlite";
import {
  addCounts,
  bodySummary,
  CHECKS_SQL,
  checkOp,
  clearDayOps,
  exercisesFor,
  foodDayOps,
  FOOD_SQL,
  goalShare,
  kgText,
  LAST_SETS_SQL,
  lastTimeText,
  paceAdvice,
  parseKg,
  planFor,
  proteinStatus,
  proteinTotal,
  readyToMoveUp,
  refuelOps,
  ROUTINE_BLOCK_SQL,
  sessionDone,
  sessionPhases,
  type SetRow,
  setOp,
  setsByExercise,
  SETS_SQL,
  weightOp,
  WEIGHTS_SQL,
} from "./body";
import type { Op } from "../../kernel/db";
import { STARTER_DAY, SWIM_REFUEL } from "./program";

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("missing from the plan");
  return value;
}

// Thursday 3 Dec 2026 is push day; Tuesday 1 Dec is swim day.
const THU = "2026-12-03";
const row = (
  exercise_id: string,
  set_no: number,
  weight_g: number | null,
  reps: number | null,
): SetRow => ({
  exercise_id,
  set_no,
  weight_g,
  reps,
  done: 1,
});

describe("the plan", () => {
  it("maps each day of the week to its session", () => {
    expect(planFor("2026-11-30").label).toBe("Rest");
    expect(planFor("2026-12-01").type).toBe("swim");
    expect(planFor(THU).label).toBe("Push");
    expect(exercisesFor(planFor(THU)).map((e) => e.id)).toEqual([
      "idp",
      "sdsp",
      "lat1",
      "pu1",
      "tpd",
    ]);
    expect(exercisesFor(planFor("2026-12-06"))[0]?.sets).toBe(4);
  });

  it("reads kg as grams and back", () => {
    expect(parseKg("60.4")).toBe(60_400);
    expect(parseKg("7,5")).toBe(7_500);
    expect(parseKg("")).toBeNull();
    expect(parseKg("abc")).toBeNull();
    expect([kgText(60_400), kgText(8_000)]).toEqual(["60.4", "8"]);
  });
});

describe("last time and moving up", () => {
  const press = must(exercisesFor(planFor(THU))[0]);
  const plank = must(exercisesFor(planFor("2026-12-02")).find((e) => e.id === "plank"));
  const pushups = must(exercisesFor(planFor(THU)).find((e) => e.id === "pu1"));

  it("says what you did last time", () => {
    expect(lastTimeText(press, [])).toBeNull();
    expect(lastTimeText(press, [row("idp", 1, 8000, 12), row("idp", 2, 8000, 11)])).toBe(
      "8 kg × 12, 11",
    );
    expect(lastTimeText(plank, [row("plank", 1, null, 45)])).toBe("45 s");
    expect(lastTimeText(pushups, [row("pu1", 1, null, 10)])).toBe("10 reps");
  });

  it("moves up only when every set hit the top reps", () => {
    const top = [1, 2, 3].map((n) => row("idp", n, 8000, 12));
    expect(readyToMoveUp(press, top)).toBe(true);
    expect(readyToMoveUp(press, [...top.slice(0, 2), row("idp", 3, 8000, 11)])).toBe(false);
    expect(readyToMoveUp(press, top.slice(0, 2))).toBe(false);
    expect(
      readyToMoveUp(
        plank,
        [1, 2, 3].map((n) => row("plank", n, null, 60)),
      ),
    ).toBe(false);
  });
});

describe("a gym session", () => {
  it("counts each phase and knows when it is done", () => {
    const day = planFor(THU);
    const none = sessionPhases(day, new Set(), new Map());
    expect(none.map((p) => [p.key, p.done, p.total])).toEqual([
      ["pre", 0, 2],
      ["warm", 0, 8],
      ["main", 0, 15],
      ["cool", 0, 6],
    ]);
    expect(sessionDone(none)).toBe(false);
    const checked = new Set([
      "pre:water",
      "pre:carb",
      ...["walk", "circ", "roll", "open", "twist", "swing", "bwsq", "light"].map(
        (id) => `warm:${id}`,
      ),
      ...["chest", "cross", "tri", "latst", "breath", "home"].map((id) => `cool:${id}`),
    ]);
    const sets = new Map(
      exercisesFor(day).map((e) => [
        e.id,
        Array.from({ length: e.sets }, (_, i) => row(e.id, i + 1, null, 10)),
      ]),
    );
    expect(sessionDone(sessionPhases(day, checked, sets))).toBe(true);
  });
});

describe("protein", () => {
  it("adds the day up and says where it stands", () => {
    expect(proteinTotal(STARTER_DAY)).toBe(105);
    expect(proteinTotal(addCounts(STARTER_DAY, SWIM_REFUEL))).toBe(105 + 6 + 8 + 8 + 4);
    expect(proteinStatus(60)).toEqual({ text: "40 g to go", tone: "mute" });
    expect(proteinStatus(80).tone).toBe("warn");
    expect(proteinStatus(105).text).toBe("In the target zone");
    expect(proteinStatus(125).text).toBe("Goal smashed");
  });
});

describe("weigh-ins", () => {
  const w = (date: string, kg: number) => ({ logical_date: date, weight_g: Math.round(kg * 1000) });
  it("checks the pace against 0.25–0.5 kg a week", () => {
    expect(paceAdvice([w("2026-11-01", 60)]).title).toBe("Log your first Sunday weigh-in");
    expect(paceAdvice([w("a", 60), w("b", 60.4)]).title).toBe("Perfect pace");
    expect(paceAdvice([w("a", 60), w("b", 60.9)]).title).toBe("Faster than planned");
    expect(paceAdvice([w("a", 60), w("b", 60.1)]).title).toBe("A little slow");
    expect(paceAdvice([w("a", 60), w("b", 59.8)]).title).toBe("No gain this week");
    expect(paceAdvice([w("a", 60), w("b", 60.05), w("c", 60.1)]).title).toBe("Stalled for 2 weeks");
  });

  it("measures the way to the goal", () => {
    expect(goalShare(63_000, 60_000, 66_000)).toBe(0.5);
    expect(goalShare(59_000, 60_000, 66_000)).toBe(0);
    expect(goalShare(70_000, 60_000, 66_000)).toBe(1);
  });
});

describe("the body tables", () => {
  it("store sets, ticks, food and weigh-ins, and read last time", () => {
    const db = openTestDb();
    const conn = nodeConn(db);
    const write = (ops: Parameters<typeof applyOps>[3]) => applyOps(conn, "user", "body", ops, 0);
    write([
      setOp("2026-11-26", "idp", 1, { weight_g: 8000, reps: 12, done: true }),
      setOp("2026-11-26", "idp", 2, { weight_g: 8000, reps: 11 }),
      setOp(THU, "idp", 1, { done: true }),
      checkOp(THU, "pre:water", true),
      ...foodDayOps(THU, {}, STARTER_DAY),
      weightOp("2026-11-29", 60_400),
    ]);
    // A second tap on the same set updates it.
    write([setOp(THU, "idp", 1, { weight_g: 9000, reps: 10 })]);
    expect(db.prepare(SETS_SQL).all(THU)).toEqual([
      { exercise_id: "idp", set_no: 1, weight_g: 9000, reps: 10, done: 1 },
    ]);
    const last = setsByExercise(db.prepare(LAST_SETS_SQL).all(THU) as SetRow[]);
    expect(last.get("idp")?.map((r) => r.reps)).toEqual([12, 11]);
    expect(db.prepare(CHECKS_SQL).all(THU)).toEqual([{ item: "pre:water" }]);
    expect(
      (db.prepare(FOOD_SQL).all(THU) as { servings: number }[]).reduce((s, r) => s + r.servings, 0),
    ).toBe(12);
    expect(db.prepare(WEIGHTS_SQL).all()).toEqual([
      { logical_date: "2026-11-29", weight_g: 60_400 },
    ]);
    // Setting the day writes only what differs from what is shown, so a food
    // logged on another device, not seen here yet, isn't set back to 0.
    const servings = (ops: Op[]) =>
      ops.map((op) => [op.id, op.op !== "delete" && op.values.servings]);
    expect(foodDayOps(THU, STARTER_DAY, STARTER_DAY)).toEqual([]);
    expect(servings(foodDayOps(THU, { egg: 1 }, { egg: 3 }))).toEqual([[`${THU}:egg`, 3]]);
    expect(servings(foodDayOps(THU, { egg: 1 }, {}))).toEqual([[`${THU}:egg`, 0]]);
    // The refuel adds to the day and leaves the foods it doesn't have alone.
    const refuel = refuelOps(THU, STARTER_DAY);
    expect(refuel.map((op) => op.id).sort()).toEqual(
      Object.keys(SWIM_REFUEL)
        .map((id) => `${THU}:${id}`)
        .sort(),
    );
    write(refuel);
    const eaten = db.prepare(FOOD_SQL).all(THU) as { food_id: string; servings: number }[];
    expect(
      Object.fromEntries(eaten.filter((r) => r.servings > 0).map((r) => [r.food_id, r.servings])),
    ).toEqual(addCounts(STARTER_DAY, SWIM_REFUEL));
    write(clearDayOps(THU, ["pre:water"], [{ exercise_id: "idp", set_no: 1 }]));
    expect(db.prepare(CHECKS_SQL).all(THU)).toEqual([]);
    expect(db.prepare(SETS_SQL).all(THU)).toEqual([
      { exercise_id: "idp", set_no: 1, weight_g: null, reps: null, done: 0 },
    ]);
  });

  it("finds today's gym routine block to tick", () => {
    const db = openTestDb();
    db.prepare(
      `INSERT INTO day_blocks (id, logical_date, start_at, end_at, kind, area_id, title, status, created_at, updated_at)
       VALUES ('g', ?, 0, 0, 'routine', 'gym', 'Gym', 'planned', 0, 0)`,
    ).run(THU);
    expect(db.prepare(ROUTINE_BLOCK_SQL).all(THU, "gym")).toEqual([{ id: "g" }]);
    expect(db.prepare(ROUTINE_BLOCK_SQL).all(THU, "swim")).toEqual([]);
  });
});

describe("the day at a glance", () => {
  const base = { checked: new Set<string>(), sets: [], counts: {}, weights: [] };
  it("sums up a gym day, a swim day and a Sunday", () => {
    expect(bodySummary({ ...base, today: THU })).toMatchObject({
      label: "Push",
      workout: "0 of 15 sets",
      workoutDone: false,
      protein: 0,
      weight: null,
      weighInDue: false,
    });
    expect(
      bodySummary({
        ...base,
        today: "2026-12-01",
        checked: new Set(["swim:refuel"]),
        counts: STARTER_DAY,
      }),
    ).toMatchObject({ workout: "Refuel eaten", workoutDone: true, protein: 105 });
    const sunday = "2026-12-06";
    const weighed = [{ logical_date: "2026-11-29", weight_g: 60_400 }];
    expect(bodySummary({ ...base, today: sunday, weights: weighed })).toMatchObject({
      weight: "60.4 kg",
      weighInDue: true,
    });
    expect(
      bodySummary({
        ...base,
        today: sunday,
        weights: [...weighed, { logical_date: sunday, weight_g: 60_700 }],
      }).weighInDue,
    ).toBe(false);
    expect(bodySummary({ ...base, today: "2026-11-30" }).workout).toBe("Recovery day");
  });
});
