import { describe, expect, it } from "vitest";

import { nodeConn } from "../../dev/conn";
import { applyOps, undoContext } from "../../dev/tx";
import { migrations, openTestDb } from "../../test/sqlite";
import { foodListOps, FOODS_SQL, type FoodRow, withFoods } from "./foods";
import { type BodyPlan, DEFAULT_PLAN, PLAN_SQL, planOp, readPlan } from "./plan";
import { type Food } from "./program";

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const name = "0042_body_foods";

/** A database from before 0042 holding this plan setting, then migrated. */
function migrated(valueJson?: string) {
  const db = openTestDb({ migrate: false });
  for (const migration of migrations()) if (migration.name < name) db.exec(migration.sql);
  if (valueJson !== undefined)
    db.prepare(
      "INSERT INTO core_settings (key, value_json, updated_at) VALUES ('body.plan', ?, 5)",
    ).run(valueJson);
  const sql = migrations().find((migration) => migration.name === name)?.sql;
  if (sql === undefined) throw new Error(`no migration ${name}`);
  db.exec(sql);
  const rows = () => db.prepare(FOODS_SQL).all() as unknown as FoodRow[];
  const setting = () =>
    (db.prepare(PLAN_SQL).get() as { value_json: string } | undefined)?.value_json;
  return { db, conn: nodeConn(db), rows, setting };
}

const food = (id: string, more: Partial<Food> = {}): Food => ({
  id,
  name: id.toUpperCase(),
  unit: "1",
  protein: 1,
  ...more,
});

/** A plan with these foods, as the screens hold it after reading the rows. */
const planOf = (foods: Food[], more: Partial<BodyPlan> = {}): BodyPlan => ({
  ...copy(DEFAULT_PLAN),
  starter: {},
  swimRefuel: {},
  foods,
  ...more,
});

describe("moving the foods out of the plan setting (#256)", () => {
  it("carries your edited foods over", () => {
    const { rows, setting } = migrated(
      JSON.stringify({
        week: DEFAULT_PLAN.week,
        foods: [
          { id: "egg", name: "Whole egg", unit: "1 egg", protein: 7 },
          { id: "shiro", name: "Shiro", unit: "1 bowl", protein: 12, kcal: 310 },
        ],
        starter: { egg: 2 },
        swimRefuel: { shiro: 1 },
      }),
    );
    expect(rows().map((r) => [r.id, r.name, r.unit, r.protein, r.kcal, r.starter, r.swim])).toEqual(
      [
        ["egg", "Whole egg", "1 egg", 7, null, 2, 0],
        ["shiro", "Shiro", "1 bowl", 12, 310, 0, 1],
      ],
    );
    expect(JSON.parse(setting() ?? "")).toEqual({ week: DEFAULT_PLAN.week });
  });

  it("carries every field of a whole saved plan, and leaves the rest of it alone", () => {
    const saved = copy(DEFAULT_PLAN);
    saved.proteinLow = 90;
    saved.foods = [
      food("z", { note: 'a "quoted" note', gold: true, fat: 0.5, iron: 0 }),
      food("a", { ai: true, kcal: 1, carbs: 2, fat: 3, fiber: 4, iron: 5, calcium: 6 }),
      food("m"),
    ];
    saved.starter = { m: 2, gone: 4 };
    saved.swimRefuel = { z: 1 };
    const { rows, setting } = migrated(JSON.stringify(saved));
    const plan = withFoods(readPlan(setting()), rows());
    expect(plan.foods).toEqual(saved.foods);
    expect(plan.starter).toEqual({ m: 2 });
    expect(plan.swimRefuel).toEqual({ z: 1 });
    const { foods, starter, swimRefuel, ...rest } = saved;
    expect([foods.length, starter.m, swimRefuel.z]).toEqual([3, 2, 1]);
    expect(JSON.parse(setting() ?? "")).toEqual(rest);
  });

  it("seeds the nine default foods when the plan was never edited", () => {
    const { rows, setting } = migrated();
    const plan = withFoods(readPlan(null), rows());
    expect(plan.foods).toHaveLength(9);
    expect(plan.foods).toEqual(DEFAULT_PLAN.foods);
    expect(plan.starter).toEqual(DEFAULT_PLAN.starter);
    expect(plan.swimRefuel).toEqual(DEFAULT_PLAN.swimRefuel);
    expect(setting()).toBeUndefined();
  });

  it("survives odd values", () => {
    const { rows } = migrated(
      JSON.stringify({
        foods: [
          { id: "a", name: "A", unit: 3, protein: "x", kcal: -5, fat: "9", note: 1, gold: "yes" },
          { id: "", name: "No id", protein: 1 },
          { id: "b", protein: 1 },
          { id: 7, name: "Number id", protein: 1 },
          "not a food",
          null,
          [1],
          { id: "c", name: "C", unit: "1", protein: -2 },
          { id: "a", name: "A again", unit: "1", protein: 9 },
        ],
        starter: { a: 1.5, c: "2" },
        swimRefuel: { a: -1, c: 3 },
      }),
    );
    expect(
      rows().map((r) => [r.id, r.name, r.unit, r.protein, r.kcal, r.fat, r.note, r.gold]),
    ).toEqual([
      ["a", "A", "", 0, null, null, null, 0],
      ["c", "C", "1", 0, null, null, null, 0],
    ]);
    expect(rows().map((r) => [r.position, r.starter, r.swim])).toEqual([
      [0, 0, 0],
      [1, 0, 3],
    ]);
  });

  it.each([
    "not json",
    "",
    "null",
    "[]",
    '"text"',
    "7",
    "{}",
    '{"foods":null}',
    '{"foods":"x"}',
    '{"foods":{"id":"x","name":"X"}}',
    '{"foods":[{"id":"x"}]}',
  ])("seeds the defaults from an unusable setting: %s", (json) => {
    const { rows, setting } = migrated(json);
    const plan = withFoods(readPlan(setting()), rows());
    expect(plan).toEqual({ ...DEFAULT_PLAN, positions: plan.positions });
  });

  it("does not choke on infinite or huge numbers", () => {
    const { rows } = migrated(
      '{"foods":[{"id":"a","name":"A","protein":1e999,"kcal":1e999}],"starter":{"a":1e999},"swimRefuel":{"a":99999999999999999999}}',
    );
    expect(rows().map((r) => [r.protein, r.kcal, r.starter, r.swim])).toEqual([[0, null, 0, 0]]);
  });

  it("keeps a list you emptied empty", () => {
    expect(migrated('{"foods":[]}').rows()).toEqual([]);
  });

  it("keeps the usual starter day when the setting never had one", () => {
    const { rows } = migrated('{"foods":[{"id":"egg","name":"Egg","protein":6}]}');
    expect(rows().map((r) => [r.starter, r.swim])).toEqual([[3, 0]]);
  });
});

describe("saving the food list (#256)", () => {
  it("foodListOps writes only what changed", () => {
    const before = planOf([food("a"), food("b"), food("c")]);
    expect(foodListOps(before, copy(before))).toEqual([]);

    const renamed = copy(before);
    renamed.foods[1] = food("b", { name: "Beans" });
    expect(foodListOps(before, renamed)).toEqual([
      { op: "update", table: "body_foods", id: "b", values: { name: "Beans" } },
    ]);

    const removed = planOf([food("a"), food("c")]);
    expect(foodListOps(before, removed)).toEqual([{ op: "delete", table: "body_foods", id: "b" }]);

    const moved = planOf([food("b"), food("a"), food("c")]);
    expect(foodListOps(before, moved)).toEqual([
      { op: "update", table: "body_foods", id: "b", values: { position: 0 } },
      { op: "update", table: "body_foods", id: "a", values: { position: 1 } },
    ]);
  });

  it("clears what you emptied and saves servings with their food", () => {
    const before = planOf([food("a", { note: "x", gold: true, kcal: 5 })], { starter: { a: 1 } });
    const after = planOf([food("a", { note: "" })], { swimRefuel: { a: 2 } });
    expect(foodListOps(before, after)).toEqual([
      {
        op: "update",
        table: "body_foods",
        id: "a",
        values: { kcal: null, note: null, gold: false, starter: 0, swim: 2 },
      },
    ]);
  });

  it("the plan setting no longer holds foods", () => {
    const op = planOp({ ...copy(DEFAULT_PLAN), positions: { egg: 0 } });
    if (op.op !== "upsert") throw new Error("expected an upsert");
    const saved = JSON.parse(String(op.values.value_json)) as Record<string, unknown>;
    for (const key of ["foods", "starter", "swimRefuel", "positions"])
      expect(saved).not.toHaveProperty(key);
    expect(saved.week).toEqual(DEFAULT_PLAN.week);
  });

  it("adding, renaming, moving and removing reads back the same, and undo restores it", () => {
    const { conn, rows } = migrated();
    const read = () => withFoods(readPlan(null), rows());
    let now = 10;
    const save = (change: (plan: BodyPlan) => void, context = "body") => {
      const before = read();
      const after = copy(before);
      change(after);
      applyOps(conn, "user", context, foodListOps(before, after), now++);
      expect(read().foods).toEqual(after.foods);
      // A removed food takes its servings with it.
      const kept = after.foods.flatMap(({ id }) =>
        after.starter[id] ? [[id, after.starter[id]]] : [],
      );
      expect(read().starter).toEqual(Object.fromEntries(kept));
    };
    const swap = (plan: BodyPlan, i: number) => {
      const [item] = plan.foods.splice(i, 1);
      if (item) plan.foods.splice(i + 1, 0, item);
    };
    // Removing leaves a gap in the positions; later moves must still land right.
    save((p) => p.foods.splice(1, 2));
    save((p) => swap(p, 4));
    save((p) => swap(p, 0));
    // A new food, moved up before it was ever saved.
    save((p) => {
      p.foods.push(food("shiro", { kcal: 310 }));
      p.starter.shiro = 1;
      swap(p, p.foods.length - 2);
    });
    const kept = read();
    save((p) => {
      p.foods.push(food("last"));
      p.foods.splice(0, 1);
      swap(p, 1);
      (p.foods[2] as Food).name = "Renamed";
    }, "edit");
    undoContext(conn, "user", "edit", now);
    expect(read()).toEqual(kept);
  });

  it("orders foods that share a position, as two devices can make them", () => {
    const before = planOf([food("a"), food("b"), food("c")], { positions: { a: 4, b: 4, c: 5 } });
    // Shared positions are fine until something moves.
    expect(foodListOps(before, copy(before))).toEqual([]);
    const after = { ...copy(before), foods: [food("b"), food("a"), food("c")] };
    // a drops to c's place, where its id still sorts it first.
    expect(foodListOps(before, after)).toEqual([
      { op: "update", table: "body_foods", id: "a", values: { position: 5 } },
    ]);
  });
});
