import { describe, expect, it } from "vitest";

import { shiftDate } from "../plan/carry";
import { forwardNeedMin, forwardReserve, SHOT_PLAN_MIN } from "./forward";

// Wednesday 2 Dec 2026; the next week starts Monday 7 Dec.
const WED = "2026-12-02";
const NEXT = "2026-12-07";
const WORK = new Set([1, 2, 3, 4, 5]);
const days = Array.from({ length: 7 }, (_, n) => ({ date: shiftDate(WED, n), capacityMin: 240 }));
const apply = { unit: "count" as const, weekly_target: 7, done: 1 };
const learn = { unit: "minutes" as const, weekly_target: 240, done: 60 };

describe("Forward time in the week plan (#234)", () => {
  it("adds hours left and shots left at their planned time", () => {
    expect(forwardNeedMin([apply, learn])).toBe(6 * SHOT_PLAN_MIN + 180);
    expect(forwardNeedMin([{ ...apply, done: 9 }])).toBe(0);
  });

  it("shares what is left over this week's workdays, and next week's full targets", () => {
    const keep = forwardReserve([apply, learn], days, NEXT, WORK);
    // 360 min over Wed, Thu, Fri = 120 a day, under the 40% share (96 of 240).
    expect(keep.get(WED)).toBe(95);
    expect(keep.get(shiftDate(WED, 2))).toBe(95);
    // The weekend keeps nothing.
    expect(keep.has("2026-12-05")).toBe(false);
    expect(keep.has("2026-12-06")).toBe(false);
    // Next week: (7 × 30 + 240) / 5 workdays = 90.
    expect(keep.get(NEXT)).toBe(90);
  });

  it("keeps nothing once the bars are met, or on a day off", () => {
    const met = forwardReserve([{ ...apply, done: 7 }], days, NEXT, WORK);
    expect(met.get(WED)).toBeUndefined();
    const off = forwardReserve([apply], [{ date: WED, capacityMin: 0 }], NEXT, WORK);
    expect(off.size).toBe(0);
  });
});
