/**
 * The Body foods (#256): one row each in body_foods, so two devices can both
 * add one. Screens still read them inside the BodyPlan: `withFoods` puts the
 * rows in and `foodListOps` turns an edited list back into the rows that changed.
 */
import { type Op, type SqlValue } from "../../kernel/db";
import { type BodyPlan } from "./plan";
import { type Food, NUTRIENTS, type NutrientKey } from "./program";

/** Position ties go to the id, so every device shows the same order. */
export const FOODS_SQL = `SELECT id, name, unit, protein, kcal, carbs, fat, fiber, iron, calcium,
       note, gold, ai, position, starter, swim
  FROM body_foods WHERE deleted_at IS NULL ORDER BY position, id`;

export type FoodRow = {
  id: string;
  name: string;
  unit: string;
  protein: number;
  note: string | null;
  gold: number;
  ai: number;
  position: number;
  starter: number;
  swim: number;
} & Record<NutrientKey, number | null>;

/** The plan with its foods, starter day and swim refuel from the rows. */
export function withFoods(plan: BodyPlan, rows: readonly FoodRow[]): BodyPlan {
  const out: BodyPlan = { ...plan, foods: [], starter: {}, swimRefuel: {}, positions: {} };
  for (const row of rows) {
    const food: Food = { id: row.id, name: row.name, unit: row.unit, protein: row.protein };
    for (const { key } of NUTRIENTS) {
      const amount = row[key];
      if (amount !== null) food[key] = amount;
    }
    if (row.note) food.note = row.note;
    if (row.gold === 1) food.gold = true;
    if (row.ai === 1) food.ai = true;
    out.foods.push(food);
    if (row.starter > 0) out.starter[row.id] = row.starter;
    if (row.swim > 0) out.swimRefuel[row.id] = row.swim;
    out.positions = { ...out.positions, [row.id]: row.position };
  }
  return out;
}

/** A food's columns, without its position. */
function columns(plan: BodyPlan, food: Food): Record<string, SqlValue> {
  const values: Record<string, SqlValue> = {
    name: food.name,
    unit: food.unit,
    protein: food.protein,
  };
  for (const { key } of NUTRIENTS) values[key] = food[key] ?? null;
  values.note = food.note || null;
  values.gold = food.gold === true;
  values.ai = food.ai === true;
  values.starter = plan.starter[food.id] ?? 0;
  values.swim = plan.swimRefuel[food.id] ?? 0;
  return values;
}

/**
 * Positions for the new order. The foods that stay share out the positions
 * they already had (removing one leaves a gap), so only moved foods change.
 */
function positionsFor(foods: readonly Food[], old: ReadonlyMap<string, number>) {
  const free = foods.flatMap((food) => old.get(food.id) ?? []).sort((a, b) => a - b);
  const out = new Map<string, number>();
  let last: { id: string; position: number } | null = null;
  for (const { id } of foods) {
    let position: number = free.shift() ?? (last ? last.position + 1 : 0);
    // Must sort after the food above it, by position and then id.
    if (last && (position < last.position || (position === last.position && id < last.id)))
      position = last.position + 1;
    out.set(id, position);
    last = { id, position };
  }
  return out;
}

/** The writes that turn one food list into the other: only the foods and fields that changed. */
export function foodListOps(before: BodyPlan, after: BodyPlan): Op[] {
  const table = "body_foods";
  const old = new Map(before.foods.map((food) => [food.id, columns(before, food)]));
  const oldPositions = new Map(
    before.foods.map((food, i) => [food.id, before.positions?.[food.id] ?? i]),
  );
  const positions = positionsFor(after.foods, oldPositions);
  const ops: Op[] = [];
  for (const { id } of before.foods) if (!positions.has(id)) ops.push({ op: "delete", table, id });
  for (const food of after.foods) {
    const { id } = food;
    const was = old.get(id);
    const now = columns(after, food);
    const position = positions.get(id) ?? 0;
    if (!was) {
      ops.push({ op: "upsert", table, id, values: { ...now, position } });
      continue;
    }
    const values = Object.fromEntries(
      Object.entries(now).filter(([column, value]) => value !== was[column]),
    );
    if (position !== oldPositions.get(id)) values.position = position;
    if (Object.keys(values).length > 0) ops.push({ op: "update", table, id, values });
  }
  return ops;
}
