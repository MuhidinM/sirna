import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type Row, type SqlValue } from "../../kernel/db";
import { calibReplace } from "../../dev/commands";
import { type Conn, nodeConn, type SqlScalar } from "../../dev/conn";
import { applyOps } from "../../dev/tx";
import { openTestDb } from "../../test/sqlite";
import {
  bucketOf,
  CALIB_SQL,
  calibInsights,
  type CalibRow,
  computeCalib,
  correctedMinutes,
  correctedShown,
  DEFAULT_P80,
  type DoneTask,
  ensureCalib,
  guessOf,
  multiplierOf,
  percentile,
  readCalib,
  resetCalibCheck,
  runCalib,
  type WriteCalib,
} from "./calib";
import { type Query } from "./dayplan";
import { loadPackInput } from "./ledgerRun";

const NOW = Date.parse("2026-11-29T20:00:00+03:00");
const DAY = 86_400_000;

const done = (overrides: Partial<DoneTask> = {}): DoneTask => ({
  areaId: "joba",
  estimateMin: 30,
  source: "typed",
  actualMin: 40,
  clean: true,
  completedAt: NOW - DAY,
  ...overrides,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

describe("calibration maths", () => {
  it("buckets guesses by size", () => {
    expect([10, 15, 16, 30, 45, 60, 90, 120, 121, 480].map(bucketOf)).toEqual([
      "15",
      "15",
      "30",
      "30",
      "60",
      "60",
      "120",
      "120",
      "more",
      "more",
    ]);
  });

  it("reads a task's guess as its row means it", () => {
    expect(guessOf({ estimateMin: null, source: "default" })).toEqual({
      minutes: 30,
      source: "default",
    });
    expect(guessOf({ estimateMin: 45, source: null })).toEqual({ minutes: 45, source: "typed" });
    expect(guessOf({ estimateMin: 45, source: "ai" })).toEqual({ minutes: 45, source: "ai" });
  });

  it("takes percentiles by interpolation", () => {
    expect(percentile([], 0.5)).toBe(0);
    expect(percentile([10], 0.8)).toBe(10);
    expect(percentile([10, 20, 30, 40, 50], 0.8)).toBe(42);
    expect(percentile([50, 10, 30, 20, 40], 0.4)).toBe(26);
  });

  it("shrinks the multiplier toward 1.3 and caps each actual at 4× its guess", () => {
    // No tasks: the prior alone.
    expect(multiplierOf([])).toBe(1.3);
    // (40 + 156) / (30 + 120) = 1.31
    expect(multiplierOf([{ guess: 30, actual: 40 }])).toBe(1.31);
    // A forgotten run of 500 min on a 30-min guess counts as 120.
    expect(multiplierOf([{ guess: 30, actual: 500 }])).toBe(
      multiplierOf([{ guess: 30, actual: 120 }]),
    );
    expect(multiplierOf([{ guess: 30, actual: 120 }])).toBe(1.84);
    // Many on-time tasks pull it toward 1.
    const onTime = Array.from({ length: 40 }, () => ({ guess: 30, actual: 30 }));
    expect(multiplierOf(onTime)).toBe(1.03);
  });

  it("learns per area, source and size, with an all-sizes row per area and source", () => {
    const rows = computeCalib(
      [
        done({ actualMin: 40 }),
        done({ actualMin: 50 }),
        done({ actualMin: 30 }),
        done({ estimateMin: 120, actualMin: 200 }),
        done({ areaId: "jobb", source: "ai", estimateMin: 15, actualMin: 20 }),
      ],
      NOW,
    );
    const find = (area: string, source: string, bucket: string) =>
      rows.find((r) => r.area_id === area && r.source === source && r.bucket === bucket);
    // (40+50+30+200 + 156) / (30·3+120 + 120) = 476 / 330
    expect(find("joba", "typed", "all")).toMatchObject({ n: 4, multiplier: 1.44 });
    expect(find("joba", "typed", "30")).toMatchObject({
      n: 3,
      p50_min: 40,
      // ratios 1, 1.33, 1.67: the 80th percentile is 1.53
      p80_ratio: 1.53,
      multiplier: 1.31, // (120 + 156) / (90 + 120) = 1.314
    });
    // One task in the bucket: too few for a median; the default 80th percentile.
    expect(find("joba", "typed", "120")).toMatchObject({ n: 1, p50_min: null, p80_ratio: 1.6 });
    expect(find("jobb", "ai", "15")).toMatchObject({ n: 1, p80_ratio: DEFAULT_P80 });
    expect(find("joba", "typed", "60")).toBeUndefined();
  });

  it("uses clean tasks for the median and every task for the multiplier", () => {
    const rows = computeCalib(
      [
        done({ actualMin: 30 }),
        done({ actualMin: 30 }),
        done({ actualMin: 120, clean: false }),
        done({ actualMin: 30, clean: false }),
      ],
      NOW,
    );
    const all = rows.find((r) => r.bucket === "all");
    // Only 2 clean: no median.
    expect(all?.p50_min).toBeNull();
    // (30+30+120+30 + 156) / (120 + 120) = 1.525
    expect(all?.multiplier).toBe(1.53);
  });

  it("never corrects history guesses, skips tasks with no focus and reads only 60 days", () => {
    const rows = computeCalib(
      [
        done({ source: "history", actualMin: 90 }),
        done({ actualMin: 0 }),
        done({ completedAt: NOW - 61 * DAY, actualMin: 300 }),
        done({ completedAt: NOW + 1000, actualMin: 300 }),
      ],
      NOW,
    );
    expect(rows.find((r) => r.source === "history" && r.bucket === "all")?.multiplier).toBe(1);
    expect(rows.filter((r) => r.source === "typed")).toEqual([]);
  });

  it("a guess without a minute value is the default's", () => {
    const rows = computeCalib([done({ estimateMin: null, source: null, actualMin: 45 })], NOW);
    expect(rows.map((r) => [r.source, r.bucket])).toEqual([
      ["default", "30"],
      ["default", "all"],
    ]);
  });
});

describe("the estimate chain with calibration", () => {
  const calib = readCalib([
    { area_id: "joba", source: "typed", multiplier: 1.3, area_name: "Job A" },
    { area_id: "joba", source: "history", multiplier: 1, area_name: "Job A" },
    { area_id: "", source: "default", multiplier: 1.5, area_name: null },
  ]);

  it("multiplies typed, AI and default guesses by their area's multiplier", () => {
    expect(correctedMinutes(30, "typed", "joba", calib)).toBe(39);
    expect(correctedMinutes(30, "ai", "joba", calib)).toBe(30);
    expect(correctedMinutes(30, "history", "joba", calib)).toBe(30);
    expect(correctedMinutes(30, "default", null, calib)).toBe(45);
    expect(correctedMinutes(30, "typed", "joba", undefined)).toBe(30);
  });

  it("shows the corrected time and why", () => {
    expect(correctedShown({ minutes: 30, source: "typed" }, "joba", calib)).toEqual({
      minutes: 40,
      note: "your Job A tasks run 1.3× your guesses",
    });
    expect(correctedShown({ minutes: 30, source: "default" }, null, calib)).toEqual({
      minutes: 45,
      note: "your tasks run 1.5× the default",
    });
    expect(correctedShown({ minutes: 30, source: "history" }, "joba", calib)).toBeNull();
    expect(correctedShown({ minutes: 30, source: "ai" }, "joba", calib)).toBeNull();
    // A change that rounds away shows nothing new.
    const small = readCalib([
      { area_id: "joba", source: "typed", multiplier: 1.05, area_name: "Job A" },
    ]);
    expect(correctedShown({ minutes: 30, source: "typed" }, "joba", small)).toBeNull();
    // A ratio near 1 that still moves the minutes says how much, not "1.0×".
    const near = readCalib([
      { area_id: "joba", source: "typed", multiplier: 1.04, area_name: "Job A" },
    ]);
    expect(correctedShown({ minutes: 120, source: "typed" }, "joba", near)).toEqual({
      minutes: 125,
      note: "your Job A tasks run 1.04× your guesses",
    });
  });
});

describe("the weekly insight", () => {
  const names = new Map([["joba", "Job A"]]);

  it("names a size when its area's multiplier moved 20% in 4 weeks", () => {
    const old = Array.from({ length: 6 }, (_, n) =>
      done({ actualMin: 30, completedAt: NOW - (40 + n) * DAY }),
    );
    const recent = Array.from({ length: 6 }, (_, n) =>
      done({ actualMin: 60, completedAt: NOW - (1 + n) * DAY }),
    );
    // Then: (180 + 156) / (180 + 120) = 1.12; now: (180 + 360 + 156) / (360 + 120) = 1.45
    expect(calibInsights([...old, ...recent], NOW, names)).toEqual([
      { areaId: "joba", text: "Your 30 min tasks in Job A really take about 45 min" },
    ]);
  });

  it("doesn't call a default a guess you made", () => {
    const untimed = { estimateMin: null, source: "default" as const };
    const old = Array.from({ length: 6 }, (_, n) =>
      done({ ...untimed, actualMin: 30, completedAt: NOW - (40 + n) * DAY }),
    );
    const recent = Array.from({ length: 6 }, (_, n) =>
      done({ ...untimed, actualMin: 60, completedAt: NOW - (1 + n) * DAY }),
    );
    expect(calibInsights([...old, ...recent], NOW, names)).toEqual([
      { areaId: "joba", text: "Tasks in Job A with no time given take about 45 min" },
    ]);
  });

  it("stays quiet on a small move, few tasks or no area", () => {
    const steady = Array.from({ length: 12 }, (_, n) =>
      done({ actualMin: 40, completedAt: NOW - (1 + n * 4) * DAY }),
    );
    expect(calibInsights(steady, NOW, names)).toEqual([]);
    const few = [done({ actualMin: 120 }), done({ completedAt: NOW - 40 * DAY, actualMin: 30 })];
    expect(calibInsights(few, NOW, names)).toEqual([]);
    const none = [
      ...Array.from({ length: 4 }, (_, n) =>
        done({ areaId: null, actualMin: 30, completedAt: NOW - (40 + n) * DAY }),
      ),
      ...Array.from({ length: 4 }, () => done({ areaId: null, actualMin: 120 })),
    ];
    expect(calibInsights(none, NOW, names)).toEqual([]);
  });
});

describe("the nightly run", () => {
  let conn: Conn;
  const query: Query = <T extends Row>(sql: string, params: SqlValue[] = []) =>
    Promise.resolve(
      conn.all(
        sql,
        params.map((value): SqlScalar => (typeof value === "boolean" ? Number(value) : value)),
      ) as T[],
    );
  const write: WriteCalib = (rows: CalibRow[]) =>
    Promise.resolve(calibReplace(conn, { rows }, Date.now()));

  /** A done task with one run of `minutes`, clean or not. */
  function doneTask(id: string, values: Record<string, SqlScalar>, minutes: number, clean = 1) {
    const end = NOW - 2 * DAY;
    applyOps(
      conn,
      "user",
      "test",
      [
        {
          op: "insert",
          table: "task_items",
          id,
          values: { title: id, status: "done", completed_at: end, ...values },
        },
      ],
      Date.now(),
    );
    conn.run(
      `INSERT INTO focus_sessions (id, kind, started_at, planned_min, ended_at, outcome)
       VALUES (?, 'focus', ?, ?, ?, 'completed')`,
      [`s-${id}`, end - minutes * 60_000, minutes, end],
    );
    conn.run(
      `INSERT INTO focus_run_tasks (session_id, task_id, area_id, position, clean)
       VALUES (?, ?, ?, 1, ?)`,
      [`s-${id}`, id, (values.area_id as string | undefined) ?? null, clean],
    );
  }

  beforeEach(() => {
    conn = nodeConn(openTestDb());
    resetCalibCheck();
  });

  it("learns from done tasks, stores it without undo, and the packer uses it", async () => {
    for (const [n, minutes] of [40, 50, 45].entries())
      doneTask(`t${n}`, { area_id: "joba", estimate_min: 30, estimate_source: "typed" }, minutes);
    const rows = await runCalib(query, write, Date.now());
    expect(rows.find((r) => r.bucket === "all")).toMatchObject({ area_id: "joba", n: 3 });
    const stored = conn.all(CALIB_SQL);
    // (135 + 156) / (90 + 120) = 1.39
    expect(stored).toEqual([
      { area_id: "joba", source: "typed", multiplier: 1.39, area_name: expect.any(String) },
    ]);
    expect(
      conn.all("SELECT count(*) AS n FROM core_activity WHERE entity_type = 'plan_calib'")[0]?.n,
    ).toBe(0);

    applyOps(
      conn,
      "user",
      "test",
      [
        {
          op: "insert",
          table: "task_items",
          id: "open",
          values: { title: "open", area_id: "joba", estimate_min: 30, estimate_source: "typed" },
        },
        {
          op: "insert",
          table: "task_items",
          id: "known",
          values: { title: "known", area_id: "joba", estimate_min: 30, estimate_source: "history" },
        },
      ],
      Date.now(),
    );
    const input = await loadPackInput(query, Date.now());
    expect(input.tasks.find((t) => t.id === "open")?.leftMin).toBe(42);
    expect(input.tasks.find((t) => t.id === "known")?.leftMin).toBe(30);
  });

  it("runs once a logical day at first open", async () => {
    doneTask("t1", { area_id: "joba", estimate_min: 30 }, 40);
    const calls: number[] = [];
    const counting: WriteCalib = (rows) => {
      calls.push(rows.length);
      return write(rows);
    };
    expect(await ensureCalib(query, counting, Date.now())).not.toBeNull();
    resetCalibCheck(); // a new window the same day: the stored run counts
    expect(await ensureCalib(query, counting, Date.now())).toBeNull();
    expect(calls).toHaveLength(1);
    vi.setSystemTime(NOW + DAY);
    expect(await ensureCalib(query, counting, Date.now())).not.toBeNull();
    expect(calls).toHaveLength(2);
  });
});
