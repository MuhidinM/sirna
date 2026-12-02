/**
 * The Body plan you can edit (#244): the week, each gym day's exercises, the
 * checklists, the foods and the goals. Saved whole as one setting
 * (body.plan), so a change is one undoable write. Until you edit it, the
 * V-Taper plan (program.ts) is used. Reading is forgiving: a part that is
 * missing or malformed falls back to the default for that part.
 */
import { type Op } from "../../kernel/db";
import {
  type CheckItem,
  COOL_DOWN,
  type DayType,
  type Exercise,
  type Food,
  FOODS,
  NUTRIENT_TARGETS,
  NUTRIENTS,
  type NutrientKey,
  PHOTO_EVERY_WEEKS,
  type PlanDay,
  PRE_GYM,
  PROTEIN_HIGH,
  PROTEIN_LOW,
  STARTER_DAY,
  type StretchSet,
  SWIM_PREP,
  SWIM_REFUEL,
  WARM_UP,
  WEEK,
  WEIGHT_GOAL_G,
  WEIGHT_START_G,
  WEIGHT_STRETCH_G,
  WORKOUTS,
} from "./program";

export interface BodyPlan {
  /** Seven days, Monday (weekday 1) first. */
  week: PlanDay[];
  /** A gym day's exercises, by ISO weekday. */
  workouts: Record<number, Exercise[]>;
  preGym: CheckItem[];
  warmUp: CheckItem[];
  coolDown: Record<StretchSet, CheckItem[]>;
  swimPrep: CheckItem[];
  foods: Food[];
  /** "Load the starter day": servings by food id. */
  starter: Record<string, number>;
  /** What the swim-day refuel adds, by food id. */
  swimRefuel: Record<string, number>;
  proteinLow: number;
  proteinHigh: number;
  /** Daily targets beyond protein (#246). */
  targets: Record<NutrientKey, number>;
  weightStartG: number;
  weightGoalG: number;
  weightStretchG: number;
  photoEveryWeeks: number;
}

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export const DEFAULT_PLAN: BodyPlan = {
  week: copy([...WEEK]),
  workouts: copy(WORKOUTS) as Record<number, Exercise[]>,
  preGym: copy([...PRE_GYM]),
  warmUp: copy([...WARM_UP]),
  coolDown: copy(COOL_DOWN) as Record<StretchSet, CheckItem[]>,
  swimPrep: copy([...SWIM_PREP]),
  foods: copy([...FOODS]),
  starter: { ...STARTER_DAY },
  swimRefuel: { ...SWIM_REFUEL },
  proteinLow: PROTEIN_LOW,
  proteinHigh: PROTEIN_HIGH,
  targets: { ...NUTRIENT_TARGETS },
  weightStartG: WEIGHT_START_G,
  weightGoalG: WEIGHT_GOAL_G,
  weightStretchG: WEIGHT_STRETCH_G,
  photoEveryWeeks: PHOTO_EVERY_WEEKS,
};

export const PLAN_KEY = "body.plan";
export const PLAN_SQL = "SELECT value_json FROM core_settings WHERE key = 'body.plan'";

// --- Reading -------------------------------------------------------------------------------

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string";
const isWhole = (value: unknown, min = 0): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min;
const DAY_TYPES: readonly DayType[] = ["gym", "swim", "rest"];

function readDay(value: unknown, weekday: number): PlanDay | null {
  if (!isObject(value) || !isText(value.label) || !DAY_TYPES.includes(value.type as DayType))
    return null;
  const base = WEEK[weekday - 1] as PlanDay;
  const day: PlanDay = {
    weekday,
    short: base.short,
    full: base.full,
    label: value.label,
    type: value.type as DayType,
  };
  if (isText(value.sub) && value.sub) day.sub = value.sub;
  if (isText(value.banner) && value.banner) day.banner = value.banner;
  if (value.stretch === "upper" || value.stretch === "legs") day.stretch = value.stretch;
  else if (day.type === "gym") day.stretch = "upper";
  return day;
}

function readExercise(value: unknown): Exercise | null {
  if (!isObject(value) || !isText(value.id) || !value.id || !isText(value.name) || !value.name)
    return null;
  if (!isWhole(value.sets, 1) || !isWhole(value.rest, 0)) return null;
  const exercise: Exercise = {
    id: value.id,
    name: value.name,
    sets: value.sets,
    reps: isText(value.reps) ? value.reps : "",
    rest: value.rest,
    target: isText(value.target) ? value.target : "",
    setup: isText(value.setup) ? value.setup : "",
    move: isText(value.move) ? value.move : "",
    mistake: isText(value.mistake) ? value.mistake : "",
  };
  if (isWhole(value.top, 1)) exercise.top = value.top;
  if (value.timed === true) exercise.timed = true;
  if (value.bodyweight === true) exercise.bodyweight = true;
  if (value.star === true) exercise.star = true;
  return exercise;
}

function readItem(value: unknown): CheckItem | null {
  if (!isObject(value) || !isText(value.id) || !value.id || !isText(value.text)) return null;
  const item: CheckItem = { id: value.id, text: value.text };
  if (isText(value.detail) && value.detail) item.detail = value.detail;
  if (value.group === true) item.group = true;
  if (value.indent === true) item.indent = true;
  return item;
}

function readFood(value: unknown): Food | null {
  if (!isObject(value) || !isText(value.id) || !value.id || !isText(value.name) || !value.name)
    return null;
  if (typeof value.protein !== "number" || !(value.protein >= 0)) return null;
  const food: Food = {
    id: value.id,
    name: value.name,
    unit: isText(value.unit) ? value.unit : "",
    protein: value.protein,
  };
  if (isText(value.note) && value.note) food.note = value.note;
  if (value.gold === true) food.gold = true;
  if (value.ai === true) food.ai = true;
  for (const { key } of NUTRIENTS) {
    const amount = value[key];
    if (typeof amount === "number" && Number.isFinite(amount) && amount >= 0) food[key] = amount;
  }
  return food;
}

function readCounts(value: unknown): Record<string, number> | null {
  if (!isObject(value)) return null;
  const out: Record<string, number> = {};
  for (const [id, n] of Object.entries(value)) if (isWhole(n, 0)) out[id] = n;
  return out;
}

/** Every element read by `read`; null when any one is bad. */
function all<T>(value: unknown, read: (item: unknown) => T | null): T[] | null {
  if (!Array.isArray(value)) return null;
  const out: T[] = [];
  for (const item of value) {
    const one = read(item);
    if (one === null) return null;
    out.push(one);
  }
  return out;
}

/** The saved plan, part by part; the default for anything unreadable. */
export function readPlan(valueJson: string | null | undefined): BodyPlan {
  let saved: unknown;
  try {
    saved = valueJson ? JSON.parse(valueJson) : null;
  } catch {
    saved = null;
  }
  const plan = copy(DEFAULT_PLAN);
  if (!isObject(saved)) return plan;

  if (Array.isArray(saved.week) && saved.week.length === 7) {
    const week = saved.week.map((day, i) => readDay(day, i + 1));
    if (week.every((day): day is PlanDay => day !== null)) plan.week = week;
  }
  if (isObject(saved.workouts)) {
    const workouts: Record<number, Exercise[]> = {};
    let ok = true;
    for (const [key, list] of Object.entries(saved.workouts)) {
      const weekday = Number(key);
      const exercises = all(list, readExercise);
      if (!isWhole(weekday, 1) || weekday > 7 || !exercises) ok = false;
      else workouts[weekday] = exercises;
    }
    if (ok) plan.workouts = workouts;
  }
  const preGym = all(saved.preGym, readItem);
  if (preGym) plan.preGym = preGym;
  const warmUp = all(saved.warmUp, readItem);
  if (warmUp) plan.warmUp = warmUp;
  if (isObject(saved.coolDown)) {
    const upper = all(saved.coolDown.upper, readItem);
    const legs = all(saved.coolDown.legs, readItem);
    if (upper && legs) plan.coolDown = { upper, legs };
  }
  const swimPrep = all(saved.swimPrep, readItem);
  if (swimPrep) plan.swimPrep = swimPrep;
  const foods = all(saved.foods, readFood);
  if (foods) plan.foods = foods;
  const starter = readCounts(saved.starter);
  if (starter) plan.starter = starter;
  const swimRefuel = readCounts(saved.swimRefuel);
  if (swimRefuel) plan.swimRefuel = swimRefuel;

  if (
    isWhole(saved.proteinLow, 1) &&
    isWhole(saved.proteinHigh, 1) &&
    saved.proteinHigh >= saved.proteinLow
  ) {
    plan.proteinLow = saved.proteinLow;
    plan.proteinHigh = saved.proteinHigh;
  }
  const grams = (value: unknown): value is number => isWhole(value, 20_000) && value <= 300_000;
  if (grams(saved.weightStartG) && grams(saved.weightGoalG)) {
    plan.weightStartG = saved.weightStartG;
    plan.weightGoalG = saved.weightGoalG;
    plan.weightStretchG = grams(saved.weightStretchG) ? saved.weightStretchG : saved.weightGoalG;
  }
  if (isWhole(saved.photoEveryWeeks, 1)) plan.photoEveryWeeks = saved.photoEveryWeeks;
  if (isObject(saved.targets)) {
    const targets = saved.targets;
    for (const { key } of NUTRIENTS) {
      const amount = targets[key];
      if (typeof amount === "number" && Number.isFinite(amount) && amount > 0)
        plan.targets[key] = amount;
    }
  }
  return plan;
}

/** Saves the whole plan (one undoable write). */
export function planOp(plan: BodyPlan): Op {
  return {
    op: "upsert",
    table: "core_settings",
    id: PLAN_KEY,
    values: { value_json: JSON.stringify(plan) },
  };
}

/** Back to the V-Taper plan: the setting goes, so the default reads again. */
export function resetPlanOp(): Op {
  return { op: "delete", table: "core_settings", id: PLAN_KEY };
}
