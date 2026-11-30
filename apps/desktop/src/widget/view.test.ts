import { describe, expect, it } from "vitest";

import { localToEpoch } from "../capture/when";
import { openTestDb } from "../test/sqlite";
import { clock, CHEATS_SQL, dayButton, NOTE_SQL, timerSummary, widgetView } from "./view";

const at = (hhmm: string) => {
  const [h = 0, m = 0] = hhmm.split(":").map(Number);
  return localToEpoch("2026-11-12", h * 60 + m);
};
const base = { focus: null, note: null, nowMs: at("10:00"), open: null };

describe("the desktop widget", () => {
  it("shows this week's Forward bars in one line, and nothing with none set", () => {
    expect(widgetView(base).bars).toBe("");
    const view = widgetView({
      ...base,
      bars: [
        { id: "a", kind: "apply", unit: "count", weekly_target: 5, created_at: 0, done: 2 },
        { id: "l", kind: "learn", unit: "minutes", weekly_target: 240, created_at: 0, done: 90 },
      ],
    });
    expect(view.bars).toBe("Applied 2/5 · Learn 1.5/4 h");
  });

  it("shows the next run, Up next and the finish-line dots (T-099)", () => {
    const open = {
      proposal: [{ title: "Login bug" }, { title: "Invoice export" }],
      upNext: [
        { id: "bug", title: "Login bug" },
        { id: "inv", title: "Invoice export" },
        { id: "k", title: "Kifiya" },
        { id: "gym", title: "Gym plan" },
      ],
      runs: 3,
      target: 8,
    };
    const view = widgetView({ ...base, open });
    expect(view.now).toBe("Next run · Login bug +1");
    expect(view.top.map((task) => task.title)).toEqual(["Login bug", "Invoice export", "Kifiya"]);
    // Each Up next row carries its task, so ▶ starts a run of it.
    expect(view.top.map((task) => task.id)).toEqual(["bug", "inv", "k"]);
    expect(view.finish).toBe("3 of 8 runs ●●●○○○○○");
    // Still loading: no line, no dots.
    expect(widgetView(base).now).toBe("Nothing planned right now");
    expect(widgetView(base).finish).toBe("");
    expect(widgetView({ ...base, open: { ...open, proposal: [] } }).now).toBe("Nothing up next");
    // A run on: its lanes stand in for Up next.
    const running = widgetView({
      ...base,
      open,
      focus: {
        kind: "focus",
        title: "Run",
        remaining_ms: 60_000,
        planned_min: 30,
        paused: false,
        lanes: [
          {
            id: "a",
            title: "Login bug",
            area_id: null,
            area: null,
            running: true,
            done: false,
            wall_min: 4,
            paused_min: null,
          },
        ],
      },
    });
    expect(running.lanes?.map((lane) => lane.title)).toEqual(["Login bug"]);
    // The proposal is the run you are in: not shown as the next one.
    expect(running.now).toBe("Run on");
    const resting = widgetView({
      ...base,
      open,
      focus: { kind: "break", title: "", remaining_ms: 60_000, planned_min: 5, paused: false },
    });
    expect(resting.now).toBe("On a break");
  });

  it("draws the timer ring from what is left", () => {
    const view = widgetView({
      ...base,
      focus: {
        kind: "focus",
        title: "Coding",
        remaining_ms: 10 * 60000,
        planned_min: 40,
        paused: false,
      },
    });
    expect(view.timer).toEqual({ label: "Coding", clock: "10:00", fraction: 0.25, paused: false });
    expect(timerSummary(view)).toBe("Coding, 10:00 left");
    const pause = widgetView({
      ...base,
      focus: { kind: "long_break", title: "", remaining_ms: 0, planned_min: 0, paused: true },
    });
    expect(pause.timer).toMatchObject({ label: "Long break", fraction: 0, paused: true });
    expect(
      widgetView({
        ...base,
        focus: { kind: null, title: "", remaining_ms: 0, planned_min: 0, paused: false },
      }).timer,
    ).toBeNull();
  });

  it("lists a run's lanes in place of Up next, with the paused reminder", () => {
    const lane = {
      area_id: "joba",
      area: "Job A",
      running: false,
      done: false,
      wall_min: 0,
      paused_min: null,
    };
    const focus = {
      kind: "focus" as const,
      title: "Kifiya +2",
      remaining_ms: 600_000,
      planned_min: 30,
      paused: false,
      lanes: [
        { ...lane, id: "k", title: "Kifiya", running: true, wall_min: 11 },
        { ...lane, id: "bug", title: "Login bug", wall_min: 6, paused_min: 22 },
        { ...lane, id: "inv", title: "Invoice", area: null, done: true, wall_min: 4 },
      ],
    };
    const view = widgetView({ ...base, focus });
    expect(view.lanes).toEqual([
      {
        id: "k",
        title: "Kifiya",
        area: "Job A",
        running: true,
        done: false,
        wall: "11 min",
        note: null,
      },
      {
        id: "bug",
        title: "Login bug",
        area: "Job A",
        running: false,
        done: false,
        wall: "6 min",
        note: "Paused 22 min. AI done?",
      },
      {
        id: "inv",
        title: "Invoice",
        area: null,
        running: false,
        done: true,
        wall: "4 min",
        note: null,
      },
    ]);
    // A break or a session with no task has no lanes to control.
    expect(widgetView({ ...base, focus: { ...focus, kind: "break" } }).lanes).toBeNull();
    expect(widgetView({ ...base, focus: { ...focus, lanes: [] } }).lanes).toBeNull();
    expect(widgetView(base).lanes).toBeNull();
  });

  it("shows the first lines of the pinned cheat sheet", () => {
    const body = ["", "one", "two  ", "three", "four", "five", "six", "seven"].join("\n");
    const view = widgetView({ ...base, note: { title: null, body } });
    expect(view.note).toEqual({
      title: "Cheat sheet",
      lines: ["one", "two", "three", "four", "five", "six"],
    });
  });

  it("formats the clock", () => {
    expect([clock(0), clock(61_000), clock(-5), clock(1)]).toEqual([
      "0:00",
      "1:01",
      "0:00",
      "0:01",
    ]);
  });

  it("finds the pinned cheat sheet, and nothing once it is deleted", () => {
    const db = openTestDb();
    db.prepare(
      "INSERT INTO note_items (id, kind, title, body, created_at, updated_at) VALUES ('n1', 'cheat', 'Git', 'git stash', 0, 0)",
    ).run();
    db.prepare(
      "INSERT INTO core_settings (key, value_json, updated_at) VALUES ('widget.note', '\"n1\"', 0)",
    ).run();
    expect(db.prepare(NOTE_SQL).all()).toEqual([{ title: "Git", body: "git stash" }]);
    expect(db.prepare(CHEATS_SQL).all()).toEqual([{ id: "n1", title: "Git" }]);
    db.prepare("UPDATE note_items SET deleted_at = 1").run();
    expect(db.prepare(NOTE_SQL).all()).toEqual([]);
  });
});

describe("the widget's day button (T-094)", () => {
  it("calls off a working day, resumes a called-off one, hides on a day off", () => {
    expect(dayButton({ mode: "normal", source: "default", stopped: false })).toEqual({
      label: "Call off the day",
      action: "call-off",
    });
    expect(dayButton({ mode: "light", source: "mark", stopped: false })?.action).toBe("call-off");
    expect(dayButton({ mode: "off", source: "mark", stopped: true })).toEqual({
      label: "Resume day",
      action: "resume",
    });
    expect(dayButton({ mode: "off", source: "mark", stopped: false })).toBeNull();
    expect(dayButton({ mode: "off", source: "away", stopped: false })).toBeNull();
    // The rest day is not a day off: you can still call it off.
    expect(dayButton({ mode: "off", source: "rest", stopped: false })?.action).toBe("call-off");
  });
});
