/**
 * Body (#240): what the page reads and writes, and the small rules on top of
 * the plan (program.ts): last time, when to move up a weight, protein for the
 * day and the weigh-in pace. Pure apart from the SQL strings.
 */
import { type Op, type SqlValue } from "../../kernel/db";
import { isoWeekday } from "../plan/carry";
import { type BodyPlan, DEFAULT_PLAN } from "./plan";
import {
  type CheckItem,
  type Exercise,
  NUTRIENTS,
  type NutrientKey,
  type PlanDay,
} from "./program";

/** The plan's day for a logical date. */
export function planFor(date: string, plan: BodyPlan = DEFAULT_PLAN): PlanDay {
  const weekday = isoWeekday(date);
  return plan.week.find((day) => day.weekday === weekday) ?? (plan.week[0] as PlanDay);
}

export function exercisesFor(day: PlanDay, plan: BodyPlan = DEFAULT_PLAN): readonly Exercise[] {
  return day.type === "gym" ? (plan.workouts[day.weekday] ?? []) : [];
}

// --- Weights ------------------------------------------------------------------------------

/** "60.4" or "60,4" kg → grams; null for anything that isn't a weight. */
export function parseKg(text: string): number | null {
  const value = Number(text.trim().replace(",", "."));
  if (!text.trim() || !Number.isFinite(value) || value < 0 || value > 500) return null;
  return Math.round(value * 1000);
}

/** Grams as kg with at most one decimal: 60400 → "60.4", 7500 → "7.5", 8000 → "8". */
export function kgText(grams: number): string {
  return String(Math.round(grams / 100) / 10);
}

// --- Reading ----------------------------------------------------------------------------

export interface SetRow extends Record<string, string | number | null> {
  exercise_id: string;
  set_no: number;
  weight_g: number | null;
  reps: number | null;
  done: number;
}

/** The day's sets. ?1 = logical date. */
export const SETS_SQL = `SELECT exercise_id, set_no, weight_g, reps, done FROM body_sets
  WHERE logical_date = ?1 AND deleted_at IS NULL ORDER BY exercise_id, set_no`;

/**
 * Last time: for each exercise, the sets of the latest earlier day it was
 * logged with a weight or reps. ?1 = today (logical date).
 */
export const LAST_SETS_SQL = `SELECT s.exercise_id, s.set_no, s.weight_g, s.reps, s.done
  FROM body_sets AS s
  WHERE s.deleted_at IS NULL AND (s.weight_g IS NOT NULL OR s.reps IS NOT NULL)
    AND s.logical_date = (
      SELECT MAX(p.logical_date) FROM body_sets AS p
      WHERE p.exercise_id = s.exercise_id AND p.deleted_at IS NULL AND p.logical_date < ?1
        AND (p.weight_g IS NOT NULL OR p.reps IS NOT NULL))
  ORDER BY s.exercise_id, s.set_no`;

/** The day's ticked checklist items. ?1 = logical date. */
export const CHECKS_SQL = `SELECT item FROM body_checks
  WHERE logical_date = ?1 AND done = 1 AND deleted_at IS NULL`;

/** The day's food. ?1 = logical date. */
export const FOOD_SQL = `SELECT food_id, servings FROM body_food
  WHERE logical_date = ?1 AND deleted_at IS NULL`;

/** Every weigh-in, oldest first. */
export const WEIGHTS_SQL = `SELECT logical_date, weight_g FROM body_weights
  WHERE deleted_at IS NULL ORDER BY logical_date`;

/** Sets by exercise, each list indexed by set number − 1. */
export function setsByExercise(rows: readonly SetRow[]): Map<string, SetRow[]> {
  const out = new Map<string, SetRow[]>();
  for (const row of rows) {
    const list = out.get(row.exercise_id) ?? [];
    list[row.set_no - 1] = row;
    out.set(row.exercise_id, list);
  }
  return out;
}

/** "8 kg × 12, 12, 11", "12, 10 reps" or "45, 50 s"; null with nothing logged. */
export function lastTimeText(
  exercise: Exercise,
  previous: readonly (SetRow | undefined)[],
): string | null {
  const logged = previous.filter((row): row is SetRow => !!row);
  if (logged.length === 0) return null;
  const reps = logged.map((row) => (row.reps === null ? "–" : String(row.reps))).join(", ");
  if (exercise.timed) return `${reps} s`;
  const weight = logged.find((row) => row.weight_g !== null)?.weight_g;
  return weight != null && !exercise.bodyweight ? `${kgText(weight)} kg × ${reps}` : `${reps} reps`;
}

/** Double progression: every set last time reached the top reps, so go up a weight. */
export function readyToMoveUp(
  exercise: Exercise,
  previous: readonly (SetRow | undefined)[],
): boolean {
  if (!exercise.top || exercise.timed) return false;
  const first = previous.slice(0, exercise.sets);
  return (
    first.length >= exercise.sets &&
    first.every((row) => !!row && row.reps !== null && row.reps >= (exercise.top ?? Infinity))
  );
}

// --- A gym session -------------------------------------------------------------------------

export const tickable = (items: readonly CheckItem[]) => items.filter((item) => !item.group);

export interface Phase {
  key: "pre" | "warm" | "main" | "cool";
  done: number;
  total: number;
}

/** The four phases of a gym day and how far each got. */
export function sessionPhases(
  day: PlanDay,
  checked: ReadonlySet<string>,
  sets: ReadonlyMap<string, readonly (SetRow | undefined)[]>,
  plan: BodyPlan = DEFAULT_PLAN,
): Phase[] {
  const count = (prefix: string, items: readonly CheckItem[]) =>
    tickable(items).filter((item) => checked.has(`${prefix}:${item.id}`)).length;
  const exercises = exercisesFor(day, plan);
  const cool = day.stretch ? plan.coolDown[day.stretch] : [];
  return [
    { key: "pre", done: count("pre", plan.preGym), total: tickable(plan.preGym).length },
    { key: "warm", done: count("warm", plan.warmUp), total: tickable(plan.warmUp).length },
    {
      key: "main",
      done: exercises.reduce(
        (sum, exercise) =>
          sum +
          (sets.get(exercise.id) ?? []).slice(0, exercise.sets).filter((row) => row?.done === 1)
            .length,
        0,
      ),
      total: exercises.reduce((sum, exercise) => sum + exercise.sets, 0),
    },
    { key: "cool", done: count("cool", cool), total: tickable(cool).length },
  ];
}

export const sessionDone = (phases: readonly Phase[]) =>
  phases.length > 0 && phases.every((phase) => phase.total > 0 && phase.done >= phase.total);

/**
 * Today's routine block for the gym or a swim, not yet done: a finished
 * session ticks it, so the streak and the week card count it.
 * ?1 = logical date, ?2 = 'gym' or 'swim'.
 */
export const ROUTINE_BLOCK_SQL = `SELECT b.id FROM day_blocks AS b
  WHERE b.logical_date = ?1 AND b.deleted_at IS NULL AND b.kind = 'routine'
    AND b.status <> 'done'
    AND (b.area_id = ?2 OR lower(b.title) LIKE '%' || ?2 || '%')
  ORDER BY b.start_at LIMIT 1`;

// --- Writes ------------------------------------------------------------------------------

export const setId = (date: string, exerciseId: string, setNo: number) =>
  `${date}:${exerciseId}:${setNo}`;

/** One set's change: done, weight or reps. */
export function setOp(
  date: string,
  exerciseId: string,
  setNo: number,
  patch: { done?: boolean; weight_g?: number | null; reps?: number | null },
): Op {
  const values: Record<string, SqlValue> = {
    logical_date: date,
    exercise_id: exerciseId,
    set_no: setNo,
  };
  if (patch.done !== undefined) values.done = patch.done ? 1 : 0;
  if (patch.weight_g !== undefined) values.weight_g = patch.weight_g;
  if (patch.reps !== undefined) values.reps = patch.reps;
  return { op: "upsert", table: "body_sets", id: setId(date, exerciseId, setNo), values };
}

/** Ticks or unticks a checklist item ("pre:water", "swim:refuel"). */
export function checkOp(date: string, item: string, done: boolean): Op {
  return {
    op: "upsert",
    table: "body_checks",
    id: `${date}:${item}`,
    values: { logical_date: date, item, done: done ? 1 : 0 },
  };
}

/** Clears a gym day: its ticks and logged sets. */
export function clearDayOps(
  date: string,
  checked: Iterable<string>,
  sets: Iterable<{ exercise_id: string; set_no: number }>,
): Op[] {
  return [
    ...[...checked].map((item) => checkOp(date, item, false)),
    // Emptied, not deleted, so the same set can be logged again.
    ...[...sets].map((row) =>
      setOp(date, row.exercise_id, row.set_no, { done: false, weight_g: null, reps: null }),
    ),
  ];
}

export function foodOp(date: string, foodId: string, servings: number): Op {
  return {
    op: "upsert",
    table: "body_food",
    id: `${date}:${foodId}`,
    values: { logical_date: date, food_id: foodId, servings: Math.max(0, Math.round(servings)) },
  };
}

/**
 * The day's food taken from the `shown` counts to `counts` (the starter day,
 * Clear). Only the foods that differ: one written here wins over what another
 * device logged earlier, not seen here yet (sync).
 */
export function foodDayOps(
  date: string,
  shown: Readonly<Record<string, number>>,
  counts: Readonly<Record<string, number>>,
  plan: BodyPlan = DEFAULT_PLAN,
): Op[] {
  return plan.foods
    .filter((food) => (shown[food.id] ?? 0) !== (counts[food.id] ?? 0))
    .map((food) => foodOp(date, food.id, counts[food.id] ?? 0));
}

/**
 * The swim refuel on top of the day's `counts`. Only the foods it adds, as in
 * `foodDayOps`.
 */
export function refuelOps(
  date: string,
  counts: Readonly<Record<string, number>>,
  plan: BodyPlan = DEFAULT_PLAN,
): Op[] {
  const total = addCounts(counts, plan.swimRefuel);
  return plan.foods
    .filter((food) => (plan.swimRefuel[food.id] ?? 0) > 0)
    .map((food) => foodOp(date, food.id, total[food.id] ?? 0));
}

export function weightOp(date: string, grams: number): Op {
  return { op: "upsert", table: "body_weights", id: date, values: { weight_g: grams } };
}

export function deleteWeightOp(date: string): Op {
  return { op: "delete", table: "body_weights", id: date };
}

// --- Protein -----------------------------------------------------------------------------

export function proteinTotal(
  counts: Readonly<Record<string, number>>,
  plan: BodyPlan = DEFAULT_PLAN,
): number {
  return plan.foods.reduce((sum, food) => sum + food.protein * (counts[food.id] ?? 0), 0);
}

/** One nutrient for the day: the total of what is known, and how many eaten foods lack it. */
export interface NutrientTotal {
  key: NutrientKey;
  label: string;
  unit: string;
  total: number;
  target: number;
  /** Servings eaten of foods with no value for it. */
  unknown: number;
}

/** Every nutrient beyond protein for the day (#246). */
export function nutrientTotals(
  counts: Readonly<Record<string, number>>,
  plan: BodyPlan = DEFAULT_PLAN,
): NutrientTotal[] {
  return NUTRIENTS.map(({ key, label, unit }) => {
    let total = 0;
    let unknown = 0;
    for (const food of plan.foods) {
      const n = counts[food.id] ?? 0;
      if (n <= 0) continue;
      const amount = food[key];
      if (amount === undefined) unknown += n;
      else total += amount * n;
    }
    return {
      key,
      label,
      unit,
      total: Math.round(total * 10) / 10,
      target: plan.targets[key],
      unknown,
    };
  });
}

/** "1,850" kcal, "12.5" mg: whole numbers from 100 up, one decimal below. */
export function amountText(amount: number): string {
  return amount >= 100
    ? Math.round(amount).toLocaleString("en-US")
    : String(Math.round(amount * 10) / 10);
}

/** How the day stands against the target zone (100–120 g by default). */
export function proteinStatus(
  total: number,
  plan: BodyPlan = DEFAULT_PLAN,
): { text: string; tone: "ok" | "warn" | "mute" } {
  if (total >= plan.proteinHigh) return { text: "Goal smashed", tone: "ok" };
  if (total >= plan.proteinLow) return { text: "In the target zone", tone: "ok" };
  return {
    text: `${plan.proteinLow - total} g to go`,
    tone: total >= plan.proteinLow * 0.7 ? "warn" : "mute",
  };
}

/** Two counts added food by food (the swim refuel on top of the day). */
export function addCounts(
  a: Readonly<Record<string, number>>,
  b: Readonly<Record<string, number>>,
): Record<string, number> {
  const out: Record<string, number> = { ...a };
  for (const [id, n] of Object.entries(b)) out[id] = (out[id] ?? 0) + n;
  return out;
}

// --- Weigh-ins ---------------------------------------------------------------------------

export interface Weighing {
  logical_date: string;
  weight_g: number;
}

export interface Advice {
  tone: "ok" | "warn" | "info";
  title: string;
  body: string;
}

/** The pace check after each weekly weigh-in: 0.25–0.5 kg a week is the aim. */
export function paceAdvice(list: readonly Weighing[]): Advice {
  const n = list.length;
  const last = list[n - 1];
  const before = list[n - 2];
  if (!last || !before)
    return {
      tone: "info",
      title: "Log your first Sunday weigh-in",
      body: "Sunday morning, fasted, after the bathroom. Advice shows after your second weigh-in.",
    };
  const gain = (last.weight_g - before.weight_g) / 1000;
  const g = kgText(Math.abs(last.weight_g - before.weight_g));
  const twoBack = list[n - 3];
  if (twoBack && last.weight_g - twoBack.weight_g <= 100 && gain <= 0.1)
    return {
      tone: "warn",
      title: "Stalled for 2 weeks",
      body: "Add 1 cheap snack every day: extra bread and peanut butter, or a glass of milk.",
    };
  if (gain >= 0.25 && gain <= 0.5)
    return { tone: "ok", title: "Perfect pace", body: `+${g} kg this week. Keep eating the same.` };
  if (gain > 0.5)
    return {
      tone: "info",
      title: "Faster than planned",
      body: `+${g} kg this week. One week can be water. If it happens again, skip the extra snacks for a week.`,
    };
  if (gain > 0)
    return {
      tone: "info",
      title: "A little slow",
      body: `+${g} kg this week. Keep eating the same for one more week; if it stalls, add 1 cheap snack.`,
    };
  return {
    tone: "warn",
    title: "No gain this week",
    body: "Give it one more week. If it stalls again, add 1 cheap snack. Did Tuesday's swim get its refuel?",
  };
}

/** Share of the way from the start weight to the goal, 0 to 1. */
export function goalShare(currentG: number, startG: number, goalG: number): number {
  if (goalG <= startG) return 1;
  return Math.max(0, Math.min(1, (currentG - startG) / (goalG - startG)));
}

// --- The day at a glance (Today and the Body side card) -----------------------------------

export interface BodySummary {
  /** "Push", "Swim", "Rest". */
  label: string;
  type: PlanDay["type"];
  /** "4 of 15 sets", "Swim, then refuel", "Recovery day". */
  workout: string;
  /** The gym session is finished, or the swim refuel eaten. */
  workoutDone: boolean;
  protein: number;
  /** "60.4 kg", or null before the first weigh-in. */
  weight: string | null;
  /** Sunday with no weigh-in yet today. */
  weighInDue: boolean;
}

export function bodySummary({
  today,
  checked,
  sets,
  counts,
  weights,
  plan = DEFAULT_PLAN,
}: {
  plan?: BodyPlan;
  today: string;
  checked: ReadonlySet<string>;
  sets: readonly SetRow[];
  counts: Readonly<Record<string, number>>;
  weights: readonly Weighing[];
}): BodySummary {
  const day = planFor(today, plan);
  const phases = sessionPhases(day, checked, setsByExercise(sets), plan);
  const main = phases.find((phase) => phase.key === "main");
  const refuelled = checked.has("swim:refuel");
  const last = weights.at(-1);
  return {
    label: day.label,
    type: day.type,
    workout:
      day.type === "gym"
        ? sessionDone(phases)
          ? "Session complete"
          : `${main?.done ?? 0} of ${main?.total ?? 0} sets`
        : day.type === "swim"
          ? refuelled
            ? "Refuel eaten"
            : "Swim, then refuel"
          : "Recovery day",
    workoutDone: day.type === "gym" ? sessionDone(phases) : day.type === "swim" && refuelled,
    protein: proteinTotal(counts, plan),
    weight: last ? `${kgText(last.weight_g)} kg` : null,
    weighInDue: day.weekday === 7 && last?.logical_date !== today,
  };
}
