/**
 * Food lookup (#246): you type a food ("avocado", "injera firfir") and the AI
 * gives one usual serving and what it holds. These are estimates, like an
 * estimate for a project: you see them first, correct any number, and only
 * then is the food added. Only the food's name goes out.
 */
import { s } from "../ai/schema";
import { type AiTask } from "../ai/task";
import { type Food, NUTRIENTS } from "./program";

export interface NutritionFacts {
  food: string;
}

export interface NutritionReply {
  known: boolean;
  name: string;
  unit: string;
  protein: number;
  kcal: number;
  carbs: number;
  fat: number;
  fiber: number;
  iron: number;
  calcium: number;
}

const SYSTEM =
  "You are a careful nutrition reference. Give typical values from standard food tables for " +
  "one usual serving. For Ethiopian dishes (injera, firfir, shiro, tibs, kitfo, wot, genfo), " +
  "use how they are usually made and served in Ethiopia. Round sensibly; never invent a food.";

export const NUTRITION: AiTask<NutritionFacts, NutritionReply> = {
  id: "nutrition",
  version: "1",
  schema: s.object({
    known: s.boolean("False when the text is not a food or drink"),
    name: s.string({ maxLength: 60, description: "The food, plainly; keep its Ethiopian name" }),
    unit: s.string({ maxLength: 40, description: "One usual serving, e.g. 1 medium (150 g)" }),
    protein: s.number({ min: 0, max: 200, description: "Protein, g" }),
    kcal: s.number({ min: 0, max: 3000, description: "Energy, kcal" }),
    carbs: s.number({ min: 0, max: 500, description: "Carbohydrate, g" }),
    fat: s.number({ min: 0, max: 300, description: "Fat, g" }),
    fiber: s.number({ min: 0, max: 100, description: "Fiber, g" }),
    iron: s.number({ min: 0, max: 100, description: "Iron, mg" }),
    calcium: s.number({ min: 0, max: 3000, description: "Calcium, mg" }),
  }),
  system: SYSTEM,
  facts: (f) => `food: ${f.food}`,
  ask: () =>
    "Name this food, pick one usual serving, and give the energy and nutrients of that serving. If it is not a food or drink, set known to false.",
  ground: (o) => {
    // Not a food is a fine answer: the screen says so (not a bad reply).
    if (!o.known) return null;
    if (!o.name.trim() || !o.unit.trim()) return "no name or serving";
    // Energy should roughly match the macros (4 kcal/g protein and carbs, 9 for fat).
    const fromMacros = 4 * o.protein + 4 * o.carbs + 9 * o.fat;
    if (Math.abs(o.kcal - fromMacros) > Math.max(60, fromMacros * 0.35))
      return "energy doesn't match the macros";
    return null;
  },
};

const round = (n: number, places = 1) => {
  const f = 10 ** places;
  return Math.round(n * f) / f;
};

/** The reply as a food row, marked as an AI estimate. */
export function foodFromReply(reply: NutritionReply, id: string): Food {
  const food: Food = {
    id,
    name: reply.name.trim(),
    unit: reply.unit.trim(),
    protein: round(reply.protein),
    ai: true,
  };
  for (const { key } of NUTRIENTS) food[key] = round(reply[key], key === "kcal" ? 0 : 1);
  return food;
}
