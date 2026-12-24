/**
 * The Body plan as saved in Settings (#244), or the V-Taper plan until it is
 * edited, with the foods from their own rows (#256).
 */
import { useMemo } from "react";

import { FOODS_SQL, type FoodRow, withFoods } from "../features/body/foods";
import { type BodyPlan, PLAN_SQL, readPlan } from "../features/body/plan";
import { useLiveQuery } from "./useLiveQuery";

export function useBodyPlan(): BodyPlan {
  const saved = useLiveQuery<{ value_json: string | null }>(PLAN_SQL);
  const foods = useLiveQuery<FoodRow>(FOODS_SQL);
  const json = saved.rows[0]?.value_json ?? null;
  return useMemo(() => {
    const plan = readPlan(json);
    // The default foods until the rows are read, like the rest of the plan.
    return foods.loading ? plan : withFoods(plan, foods.rows);
  }, [json, foods.loading, foods.rows]);
}
