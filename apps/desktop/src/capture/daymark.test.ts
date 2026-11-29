// Day marks from the capture bar (T-094): `off tue`, `off tue errands`,
// `light fri`, `sick`, `call off today`.
import { describe, expect, it } from "vitest";

import { openTestDb } from "../test/sqlite";
import { type Conn, nodeConn } from "../dev/conn";
import { captureCommit, captureOpsAllowed, captureUndo } from "../dev/commands";
import { emptyMachine } from "../dev/focus";
import { pending } from "../dev/checkout";
import { dayCallOff, dayResume, runStart, type Toast, type World } from "../dev/runtime";
import { type Op } from "../dev/tx";
import {
  type DayStatusRow,
  DUE_ON_SQL,
  dayStatusSql,
  readDayStatus,
} from "../features/plan/daymark";
import { dayEcho, echo, toOps } from "./ops";
import { parseCapture, type Parsed } from "./parse";

// Saturday 28 Nov 2026, 10:00 in Addis.
const nowMs = Date.parse("2026-11-28T10:00:00+03:00");
const read = (text: string, at = nowMs) => parseCapture(text, { nowMs: at });
const ids = () => {
  let n = 0;
  return () => `id${++n}`;
};

describe("day lines", () => {
  it.each([
    ["off tue", { kind: "day", date: "2026-12-01", mode: "off", reason: "user" }],
    [
      "off tue errands",
      { kind: "day", date: "2026-12-01", mode: "off", reason: "user", note: "errands" },
    ],
    ["light fri", { kind: "day", date: "2026-12-04", mode: "light" }],
    ["light day tomorrow", { kind: "day", date: "2026-11-29", mode: "light" }],
    ["day off mon", { kind: "day", date: "2026-11-30", mode: "off", reason: "user" }],
    ["normal tue", { kind: "day", date: "2026-12-01", mode: "normal" }],
    ["sick", { kind: "day", date: "2026-11-28", mode: "off", reason: "sick", callOff: true }],
    [
      "I'm sick today",
      { kind: "day", date: "2026-11-28", mode: "off", reason: "sick", callOff: true },
    ],
    [
      "call off today",
      { kind: "day", date: "2026-11-28", mode: "off", reason: "user", callOff: true },
    ],
    [
      "call off the day",
      { kind: "day", date: "2026-11-28", mode: "off", reason: "user", callOff: true },
    ],
    ["off today", { kind: "day", date: "2026-11-28", mode: "off", reason: "user", callOff: true }],
  ])("%j", (line, expected) => {
    expect(read(line)).toEqual(expected);
  });

  it("follows the logical day: `off today` at 02:30 is the day before (03:00)", () => {
    const late = Date.parse("2026-11-29T02:30:00+03:00");
    expect(read("off today", late)).toMatchObject({ date: "2026-11-28", callOff: true });
    expect(read("off tomorrow", late)).toMatchObject({ date: "2026-11-29", mode: "off" });
    expect(read("off tomorrow", late)).not.toHaveProperty("callOff");
  });

  it("refuses a day that is over and leaves other lines alone", () => {
    expect(read("off yesterday")).toEqual({ kind: "inbox", body: "", why: "That day is over" });
    // A span is not one day: `off next week` would mark only its Monday.
    for (const line of [
      "off next week",
      "light this weekend",
      "off the week",
      "day off next month",
    ])
      expect(read(line), line).toEqual({
        kind: "inbox",
        body: "",
        why: "A mark is one day: say which (off mon)",
      });
    expect(read("off to the bank tomorrow").kind).not.toBe("day");
    expect(read("light bulb tomorrow").kind).toBe("task");
    expect(read("offer letter tue").kind).not.toBe("day");
  });

  it("writes a mark the capture window may write, and nothing for a call-off", () => {
    const off = read("off tue errands");
    const ops = toOps(off, { nowMs, newId: ids() });
    expect(ops).toEqual([
      {
        op: "upsert",
        table: "day_marks",
        id: "2026-12-01",
        values: { mode: "off", reason: "user" },
      },
    ]);
    expect(captureOpsAllowed(ops as Op[])).toBe(true);
    expect(toOps(read("light fri"), { nowMs, newId: ids() })[0]).toMatchObject({
      values: { mode: "light", reason: null },
    });
    expect(toOps(read("sick"), { nowMs, newId: ids() })).toEqual([]);
    // Only a day's mode and reason: no call-off times, no other table's key.
    const bad = (values: Record<string, string | number | null>, id = "2026-12-01"): Op[] => [
      { op: "upsert", table: "day_marks", id, values },
    ];
    expect(captureOpsAllowed(bad({ mode: "off", stopped_at: 1 }))).toBe(false);
    expect(captureOpsAllowed(bad({ mode: "away" }))).toBe(false);
    expect(captureOpsAllowed(bad({ reason: "blank" }))).toBe(false);
    expect(captureOpsAllowed(bad({ mode: "off" }, "tue"))).toBe(false);
  });

  it("echoes the day, and warns about what is due on a day off", () => {
    const off = read("off tue") as Extract<Parsed, { kind: "day" }>;
    expect(echo(off, nowMs)).toBe("Tue off");
    expect(dayEcho(off, nowMs, ["send report"])).toBe("Tue off. Due Tue: send report");
    expect(echo(read("off tue errands"), nowMs)).toBe("Tue off · errands");
    expect(echo(read("light fri"), nowMs)).toBe("Fri light");
    expect(dayEcho(read("light fri") as Extract<Parsed, { kind: "day" }>, nowMs, ["x"])).toBe(
      "Fri light",
    );
    expect(echo(read("off tomorrow"), nowMs)).toBe("Tomorrow off");
    expect(echo(read("off 20 dec"), nowMs)).toBe("Sun 20 Dec off");
    expect(echo(read("sick"), nowMs)).toBe("Call off today · sick: tomorrow is light");
    expect(echo(read("call off today"), nowMs)).toBe("Call off today · the run ends");
  });

  it("finds the tasks due on the day it warns about", () => {
    const conn = nodeConn(openTestDb());
    conn.run(
      `INSERT INTO task_items (id, title, status, due_date, created_at, updated_at) VALUES
       ('a', 'send report', 'todo', '2026-12-01', 0, 0),
       ('b', 'done one', 'done', '2026-12-01', 0, 0),
       ('c', 'other day', 'todo', '2026-12-02', 0, 0)`,
    );
    expect(conn.all(DUE_ON_SQL, ["2026-12-01"]).map((row) => row.title)).toEqual(["send report"]);
  });
});

describe("a day line saved and undone", () => {
  const T = nowMs;
  const world = (conn: Conn, toasts: Toast[] = []): World => {
    let counter = 0;
    return {
      conn,
      machine: emptyMachine(),
      nextCounter: () => counter++,
      emit: () => {},
      toast: (toast) => toasts.push(toast),
    };
  };
  const status = (conn: Conn, date: string) =>
    readDayStatus(date, conn.all(dayStatusSql, [date])[0] as DayStatusRow | undefined);

  it("`off tue` is logged under the capture, so undo takes it back", () => {
    const conn = nodeConn(openTestDb());
    const ops = toOps(read("off tue"), { nowMs: T, newId: ids() });
    const { result: rawId } = captureCommit(conn, { rawText: "off tue", ops }, T);
    expect(status(conn, "2026-12-01").mode).toBe("off");
    captureUndo(conn, { rawId }, T + 1000);
    expect(status(conn, "2026-12-01").mode).toBe("normal");
  });

  it("`sick` ends the run, calls off today, makes tomorrow light; undo puts it all back", () => {
    const conn = nodeConn(openTestDb());
    conn.run(
      `INSERT INTO task_items (id, title, due_date, created_at, updated_at) VALUES
       ('a', 'Send report', '2026-11-29', 0, 0)`,
    );
    conn.run(
      "INSERT INTO core_settings (key, value_json, updated_at) VALUES ('prayer.enabled', 'false', 0)",
    );
    const w = world(conn);
    runStart(w, { taskIds: ["a"], minutes: 30 }, T);
    expect(w.machine.current).not.toBeNull();
    const { result: rawId } = captureCommit(conn, { rawText: "sick", ops: [] }, T + 60_000);
    const result = dayCallOff(w, { reason: "sick", rawId }, T + 60_000);
    expect(w.machine.current).toBeNull();
    expect(conn.all("SELECT outcome FROM focus_sessions")).toEqual([{ outcome: "stopped" }]);
    expect(result).toEqual({
      deadlines: [{ id: "a", title: "Send report", due_date: "2026-11-29" }],
      tomorrow_light: true,
    });
    expect(status(conn, "2026-11-28")).toMatchObject({ stopped: true, reason: "sick" });
    expect(status(conn, "2026-11-29")).toMatchObject({ mode: "light", reason: "sick" });
    captureUndo(conn, { rawId }, T + 120_000);
    expect(status(conn, "2026-11-28").stopped).toBe(false);
    expect(status(conn, "2026-11-29").mode).toBe("normal");
  });

  it("a call-off shows no check-out toast and leaves the check-out pending", () => {
    const conn = nodeConn(openTestDb());
    conn.run(
      `INSERT INTO task_items (id, title, created_at, updated_at) VALUES ('a', 'Send report', 0, 0)`,
    );
    const toasts: Toast[] = [];
    const w = world(conn, toasts);
    runStart(w, { taskIds: ["a"], minutes: 30 }, T);
    const run = w.machine.current?.id;
    dayCallOff(w, { reason: "sick" }, T + 60_000);
    expect(toasts.filter((toast) => toast.tag === "checkout")).toEqual([]);
    expect(pending(conn)).toBe(run);
  });

  it("Resume day only while called off", () => {
    const conn = nodeConn(openTestDb());
    const w = world(conn);
    expect(() => dayResume(w, {}, T)).toThrow();
    dayCallOff(w, { reason: "emergency" }, T);
    dayResume(w, {}, T + 60_000);
    expect(status(conn, "2026-11-28")).toMatchObject({
      mode: "normal",
      stopped: false,
      resumedAt: T + 60_000,
    });
  });
});
