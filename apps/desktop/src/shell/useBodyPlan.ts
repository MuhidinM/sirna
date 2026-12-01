/** The Body plan as saved in Settings (#244), or the V-Taper plan until it is edited. */
import { useMemo } from "react";

import { type BodyPlan, PLAN_SQL, readPlan } from "../features/body/plan";
import { useLiveQuery } from "./useLiveQuery";

export function useBodyPlan(): BodyPlan {
  const saved = useLiveQuery<{ value_json: string | null }>(PLAN_SQL);
  const json = saved.rows[0]?.value_json ?? null;
  return useMemo(() => readPlan(json), [json]);
}
