import { describe, expect, it } from "vitest";

import { amountText, nutrientTotals } from "./body";
import { foodFromReply, NUTRITION, type NutritionReply } from "./nutrition";
import { DEFAULT_PLAN, readPlan } from "./plan";

const avocado: NutritionReply = {
  known: true,
  name: "Avocado",
  unit: "1 medium (150 g)",
  protein: 3,
  kcal: 240,
  carbs: 13,
  fat: 22,
  fiber: 10,
  iron: 0.8,
  calcium: 18,
};

describe("nutrients beyond protein (#246)", () => {
  it("adds up the day and counts servings without a value", () => {
    const plan = readPlan(null);
    plan.foods.push({ id: "mango", name: "Mango", unit: "1", protein: 1 });
    const totals = nutrientTotals({ egg: 2, milk: 1, mango: 1 }, plan);
    const kcal = totals.find((n) => n.key === "kcal");
    expect(kcal).toMatchObject({ total: 2 * 72 + 150, target: 2800, unknown: 1, unit: "kcal" });
    expect(totals.find((n) => n.key === "calcium")?.total).toBe(2 * 28 + 300);
    expect(totals.map((n) => n.key)).toEqual(["kcal", "carbs", "fat", "fiber", "iron", "calcium"]);
  });

  it("writes amounts plainly", () => {
    expect([amountText(1850), amountText(12.46), amountText(0)]).toEqual(["1,850", "12.5", "0"]);
  });

  it("keeps targets and food values you saved, and drops bad ones", () => {
    const saved = {
      ...DEFAULT_PLAN,
      targets: { ...DEFAULT_PLAN.targets, kcal: 3200, iron: -1 },
      foods: [{ id: "x", name: "X", unit: "1", protein: 2, kcal: 90, fiber: "lots" }],
    };
    const plan = readPlan(JSON.stringify(saved));
    expect(plan.targets.kcal).toBe(3200);
    expect(plan.targets.iron).toBe(DEFAULT_PLAN.targets.iron);
    expect(plan.foods).toEqual([{ id: "x", name: "X", unit: "1", protein: 2, kcal: 90 }]);
  });
});

describe("the food lookup", () => {
  it("accepts a reply whose energy matches its macros", () => {
    expect(NUTRITION.ground(avocado, { food: "avocado" })).toBeNull();
    // Not a food is an answer, not a bad reply.
    expect(NUTRITION.ground({ ...avocado, known: false }, { food: "chair" })).toBeNull();
  });

  it("refuses energy far from the macros, or no serving", () => {
    expect(NUTRITION.ground({ ...avocado, kcal: 900 }, { food: "avocado" })).toMatch(/energy/);
    expect(NUTRITION.ground({ ...avocado, unit: " " }, { food: "avocado" })).toMatch(/serving/);
  });

  it("turns a reply into a food marked as an AI estimate", () => {
    expect(foodFromReply({ ...avocado, kcal: 240.4, iron: 0.84 }, "id1")).toEqual({
      id: "id1",
      name: "Avocado",
      unit: "1 medium (150 g)",
      protein: 3,
      ai: true,
      kcal: 240,
      carbs: 13,
      fat: 22,
      fiber: 10,
      iron: 0.8,
      calcium: 18,
    });
  });
});
