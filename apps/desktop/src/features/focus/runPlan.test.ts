import { describe, expect, it } from "vitest";

import { localToEpoch } from "../../capture/when";
import cases from "./fixtures/run_fill.json";
import { capRun, endsLine, nextToAdd, pausedNote, proposeRun } from "./runPlan";

const at = (hhmm: string) => {
  const [h = 0, m = 0] = hhmm.split(":").map(Number);
  return localToEpoch("2026-11-12", h * 60 + m);
};

describe("a run's proposal", () => {
  // The same cases run_plan.rs checks, so the tray and the sheet agree.
  for (const c of cases.cases)
    it(c.name, () => {
      expect(proposeRun(c.rows, c.minutes)).toEqual(c.want);
    });
});

describe("a run cut short by an anchor", () => {
  it("ends five minutes before a call inside it and says so", () => {
    const run = capRun(at("10:30"), 30, [{ label: "Call", at: at("10:55") + 5 * 60_000 }]);
    expect(run.minutes).toBe(25);
    expect(endsLine(run)).toBe("Ends 10:55 · Call at 11:00");
  });

  it("leaves a run alone when nothing falls inside it", () => {
    const run = capRun(at("10:30"), 30, [{ label: "Later", at: at("11:30") }]);
    expect(run).toEqual({ minutes: 30, ends_at: at("11:00"), anchor: null });
    expect(endsLine(run)).toBe("30 min · ends 11:00");
  });

  it("stops at the anchor itself when the lead leaves too little", () => {
    expect(capRun(at("10:30"), 30, [{ label: "Soon", at: at("10:37") }]).minutes).toBe(7);
  });
});

describe("the paused-lane reminder", () => {
  const lane = { done: false, running: false, paused_min: 22 };
  it("asks after 20 minutes paused", () => {
    expect(pausedNote(lane)).toBe("Paused 22 min. AI done?");
    expect(pausedNote({ ...lane, paused_min: 20 })).toBe("Paused 20 min. AI done?");
  });
  it("stays quiet before that, while running, once done, or never started", () => {
    expect(pausedNote({ ...lane, paused_min: 19 })).toBeNull();
    expect(pausedNote({ ...lane, running: true })).toBeNull();
    expect(pausedNote({ ...lane, done: true })).toBeNull();
    expect(pausedNote({ ...lane, paused_min: null })).toBeNull();
  });
});

describe("+ Add", () => {
  it("takes the next Up next task not already in the run", () => {
    expect(nextToAdd([{ id: "a" }, { id: "b" }, { id: "c" }], ["a", "c"])).toBe("b");
    expect(nextToAdd([{ id: "a" }], ["a"])).toBeUndefined();
  });
});
