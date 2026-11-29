import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { logicalDate } from "../../kernel/dates";
import { openTestDb } from "../../test/sqlite";
import { type Conn, nodeConn } from "../../dev/conn";
import { applyOps, type Op } from "../../dev/tx";
import {
  blankDaysSql,
  callOffLine,
  callOffOps,
  callOffReason,
  countsRolls,
  dayOff,
  type DayStatus,
  type DayStatusRow,
  dayBanner,
  dayStatusSql,
  dueSoonLine,
  dueSoonSql,
  markOps,
  packMode,
  readDayStatus,
  resumeOps,
  reviewAt,
  targetRuns,
} from "./daymark";

// Wednesday 11 Nov 2026, 12:00 in Addis.
const NOON = Date.parse("2026-11-11T12:00:00+03:00");
const HOUR = 60 * 60 * 1000;

let conn: Conn;
const ops = (list: Op[], at = Date.now()) => applyOps(conn, "user", "test", list, at);
const statusOf = (date: string): DayStatus =>
  readDayStatus(date, conn.all(dayStatusSql, [date])[0] as DayStatusRow | undefined);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOON);
  conn = nodeConn(openTestDb());
});
afterEach(() => vi.useRealTimers());

const day = (part: Partial<DayStatus> = {}): DayStatus => ({
  date: "2026-11-11",
  mode: "normal",
  source: "default",
  reason: null,
  stoppedAt: null,
  resumedAt: null,
  stopped: false,
  goodHours: 4,
  reviewMin: 21 * 60,
  ...part,
});

describe("mode resolution", () => {
  it("day_status.sql takes a mark, then away, then the rest day, then normal", () => {
    type Case = { date: string; mark?: "light" | "off"; away?: boolean; rest?: boolean };
    const cases: [Case, { mode: string; source: string }][] = [
      [{ date: "2026-11-11" }, { mode: "normal", source: "default" }],
      [
        { date: "2026-11-11", rest: true },
        { mode: "off", source: "rest" },
      ],
      [
        { date: "2026-11-12", away: true },
        { mode: "off", source: "away" },
      ],
      [
        { date: "2026-11-11", rest: true, away: true },
        { mode: "off", source: "away" },
      ],
      [
        { date: "2026-11-12", mark: "light", away: true },
        { mode: "light", source: "mark" },
      ],
      [
        { date: "2026-11-11", mark: "off", rest: true },
        { mode: "off", source: "mark" },
      ],
    ];
    for (const [c, expected] of cases) {
      conn = nodeConn(openTestDb());
      // Wednesday (3) is the rest day in setup's answers.
      if (c.rest)
        conn.run(
          "INSERT INTO core_settings (key, value_json, updated_at) VALUES ('setup.answers', ?, 0)",
          [JSON.stringify({ restDay: new Date(`${c.date}T12:00:00Z`).getUTCDay() || 7 })],
        );
      if (c.away)
        conn.run(
          "INSERT INTO core_settings (key, value_json, updated_at) VALUES ('away.until', ?, 0)",
          [JSON.stringify("2026-11-20")],
        );
      if (c.mark) ops(markOps(c.date, c.mark));
      const status = statusOf(c.date);
      expect({ mode: status.mode, source: status.source }, JSON.stringify(c)).toEqual(expected);
    }
    // A removed mark falls through to the rule below it.
    ops([{ op: "delete", table: "day_marks", id: "2026-11-11" }]);
    expect(statusOf("2026-11-11").source).toBe("rest");
  });

  it("counts a rest day as a working day for the review, rolls and Call off", () => {
    const rest = day({ mode: "off", source: "rest" });
    expect(dayOff(rest)).toBe(false);
    expect(countsRolls(rest)).toBe(true);
    expect(targetRuns(rest)).toBe(0);
    expect(packMode(rest)).toBe("off");
    for (const source of ["mark", "away"] as const) {
      expect(dayOff(day({ mode: "off", source }))).toBe(true);
      expect(countsRolls(day({ mode: "off", source }))).toBe(false);
    }
    expect(dayOff(day({ mode: "light", source: "mark" }))).toBe(false);
    expect(dayOff(day({ mode: "off", source: "mark", stopped: true }))).toBe(true);
  });

  it("reads a routine's long Rest block as the rest day, and malformed settings as nothing", () => {
    conn.run(
      `INSERT INTO routine_blocks (id, weekday, start_min, duration_min, kind, title, created_at, updated_at)
       VALUES ('r1', 3, 480, 600, 'rest', 'Rest', 0, 0), ('r2', 4, 480, 60, 'rest', 'Nap', 0, 0)`,
    );
    expect(statusOf("2026-11-11").source).toBe("rest");
    expect(statusOf("2026-11-12").mode).toBe("normal");
    conn.run(
      "INSERT INTO core_settings (key, value_json, updated_at) VALUES ('away.until', 'junk', 0), ('day.good_hours', '5', 0)",
    );
    const status = statusOf("2026-11-12");
    expect(status.mode).toBe("normal");
    expect(status.goodHours).toBe(5);
  });
});

describe("the finish line", () => {
  it("is good hours × 2 runs, half on a light day, none off or called off", () => {
    expect(targetRuns(day())).toBe(8);
    expect(targetRuns(day({ goodHours: 3 }))).toBe(6);
    expect(targetRuns(day({ mode: "light" }))).toBe(4);
    expect(targetRuns(day({ mode: "off" }))).toBe(0);
    expect(targetRuns(day({ mode: "off", stopped: true, stoppedAt: NOON }))).toBe(0);
  });

  it("after Resume day, is cut to the runs that fit before the night review", () => {
    // Back at 18:00 with the review at 21:00: 3 h, 6 runs, under the day's 8.
    const back = Date.parse("2026-11-11T18:00:00+03:00");
    expect(targetRuns(day({ stoppedAt: NOON, resumedAt: back }))).toBe(6);
    // Back at 13:00: 8 h left, still only the day's own 8.
    expect(targetRuns(day({ stoppedAt: NOON, resumedAt: NOON + HOUR }))).toBe(8);
    // Back after the review: nothing left.
    expect(targetRuns(day({ stoppedAt: NOON, resumedAt: NOON + 10 * HOUR }))).toBe(0);
  });

  it("puts a review after midnight on the night of the same logical day (03:00)", () => {
    expect(reviewAt("2026-11-11", 21 * 60)).toBe(Date.parse("2026-11-11T21:00:00+03:00"));
    expect(reviewAt("2026-11-11", 60)).toBe(Date.parse("2026-11-12T01:00:00+03:00"));
    expect(reviewAt("2026-11-11", 3 * 60)).toBe(Date.parse("2026-11-11T03:00:00+03:00"));
    expect(logicalDate(reviewAt("2026-11-11", 2 * 60 + 59))).toBe("2026-11-11");
  });

  it("reads the review time and good hours from their settings", () => {
    conn.run(
      `INSERT INTO core_settings (key, value_json, updated_at) VALUES
       ('day.review', '"20:30"', 0), ('day.good_hours', '3', 0)`,
    );
    expect(statusOf("2026-11-11")).toMatchObject({ reviewMin: 20 * 60 + 30, goodHours: 3 });
  });
});

describe("Call off the day and Resume day", () => {
  it("calls off with a reason, sick making tomorrow light, and resumes", () => {
    ops(callOffOps("2026-11-11", "2026-11-12", "sick", NOON, false));
    const off = statusOf("2026-11-11");
    expect(off).toMatchObject({ mode: "off", reason: "sick", stopped: true, stoppedAt: NOON });
    expect(statusOf("2026-11-12")).toMatchObject({ mode: "light", reason: "sick" });
    expect(targetRuns(off)).toBe(0);
    expect(countsRolls(off)).toBe(false);
    expect(packMode(off)).toBe("off");
    ops(resumeOps("2026-11-11", NOON + HOUR), NOON + HOUR);
    const back = statusOf("2026-11-11");
    expect(back).toMatchObject({ mode: "normal", stopped: false, resumedAt: NOON + HOUR });
    expect(countsRolls(back)).toBe(true);
    // Calling off again forgets the resume.
    ops(callOffOps("2026-11-11", "2026-11-12", "user", NOON + 2 * HOUR, true));
    expect(statusOf("2026-11-11").stopped).toBe(true);
  });

  it("leaves a mark tomorrow already has, and `light today` ends a call-off", () => {
    expect(callOffOps("2026-11-11", "2026-11-12", "sick", NOON, true)).toHaveLength(1);
    expect(callOffOps("2026-11-11", "2026-11-12", "family", NOON, false)).toHaveLength(1);
    ops(callOffOps("2026-11-11", "2026-11-12", "emergency", NOON, false));
    ops(markOps("2026-11-11", "light"));
    expect(statusOf("2026-11-11")).toMatchObject({ mode: "light", stopped: false });
  });

  it("takes only the reason chips", () => {
    expect(callOffReason(undefined)).toBe("user");
    expect(callOffReason("other")).toBe("user");
    expect(callOffReason("family")).toBe("family");
    expect(() => callOffReason("blank")).toThrow();
  });

  it("lists what is due in the next 2 days", () => {
    const task = (id: string, due: string, extra: Record<string, string | number> = {}) =>
      ops([
        {
          op: "insert",
          table: "task_items",
          id,
          values: { title: id, status: "todo", due_date: due, ...extra },
        },
      ]);
    task("today", "2026-11-11");
    task("fri", "2026-11-13");
    task("later", "2026-11-14");
    task("stale", "2026-11-12", { deadline_stale: 1 });
    task("waits", "2026-11-12", { status: "waiting" });
    const rows = conn.all(dueSoonSql, ["2026-11-11"]) as { title: string; due_date: string }[];
    expect(rows.map((row) => row.title)).toEqual(["today", "waits", "fri"]);
    expect(dueSoonLine(rows, "2026-11-11")).toBe(
      "Due soon: today (today), waits (Thu 12 Nov), fri (Fri 13 Nov).",
    );
    expect(callOffLine({ deadlines: [], tomorrow_light: true }, NOON)).toBe(
      "Day called off. Tomorrow is light. Nothing due in the next 2 days.",
    );
  });

  it("says what kind of day it is on Today", () => {
    expect(dayBanner(day(), "2026-11-11")).toBeNull();
    expect(dayBanner(day({ mode: "light", reason: "sick" }), "2026-11-11")).toBe(
      "Today is light (sick yesterday): 4 runs.",
    );
    expect(dayBanner(day({ mode: "off", source: "rest" }), "2026-11-11")).toBe(
      "Today is your rest day.",
    );
    expect(dayBanner(day({ mode: "off", stopped: true, stoppedAt: NOON }), "2026-11-11")).toMatch(
      /^Day called off/,
    );
    expect(dayBanner(day({ mode: "off", source: "away" }), "2026-11-11")).toBeNull();
  });
});

describe("blank days", () => {
  const blank = (today: string) =>
    conn.all(blankDaysSql, [today]).map((row) => row.logical_date as string);
  const log = (...dates: string[]) => {
    for (const date of dates)
      conn.run("INSERT INTO day_log (logical_date, first_unlock_at) VALUES (?, 0)", [date]);
  };
  // Monday 2 Nov 2026, 12:00: before the days in these tests.
  const BEFORE = Date.parse("2026-11-02T12:00:00+03:00");

  it("are the days since the first logged one with no unlock, 14 back at most", () => {
    expect(blank("2026-11-06")).toEqual([]);
    log("2026-11-01", "2026-11-03");
    expect(blank("2026-11-06")).toEqual(["2026-11-02", "2026-11-04", "2026-11-05"]);
    conn = nodeConn(openTestDb());
    log("2026-11-01");
    expect(blank("2026-12-01")).toHaveLength(14);
  });

  it("include a day marked in advance, even one undone (no PC means off)", () => {
    log("2026-11-01", "2026-11-03");
    // `light wed`, set on Monday, and `off thu`, set and undone on Monday.
    ops(markOps("2026-11-04", "light"), BEFORE);
    ops(markOps("2026-11-05", "off", "user"), BEFORE);
    ops([{ op: "delete", table: "day_marks", id: "2026-11-05" }], BEFORE + HOUR);
    expect(blank("2026-11-06")).toEqual(["2026-11-02", "2026-11-04", "2026-11-05"]);
    // The same rows daymark.rs checks (the_shared_sql_matches_the_typescript_tests_fixture).
  });

  it("leave alone a blank mark you removed, and a mark written after the day", () => {
    log("2026-11-01", "2026-11-03");
    ops(markOps("2026-11-02", "off", "blank"), BEFORE);
    ops([{ op: "delete", table: "day_marks", id: "2026-11-02" }], BEFORE + HOUR);
    // Wednesday ends at 03:00 Thursday: a mark written from then on is
    // your answer for that day; one written a minute before is not.
    ops(markOps("2026-11-04", "light"), Date.parse("2026-11-05T02:59:00+03:00"));
    ops(markOps("2026-11-05", "light"), Date.parse("2026-11-06T03:00:00+03:00"));
    expect(blank("2026-11-06")).toEqual(["2026-11-04"]);
  });

  it("start at 03:00: the day of an unlock at 02:30 is the evening before", () => {
    const late = Date.parse("2026-11-12T02:30:00+03:00");
    const early = Date.parse("2026-11-12T03:00:00+03:00");
    expect(logicalDate(late)).toBe("2026-11-11");
    log(logicalDate(late));
    expect(blank(logicalDate(early))).toEqual([]);
    expect(blank("2026-11-13")).toEqual(["2026-11-12"]);
  });
});
