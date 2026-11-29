import { describe, expect, it } from "vitest";

import { createFakeClock } from "../../kernel/clock";
import { nodeConn } from "../../dev/conn";
import { dbTx } from "../../dev/commands";
import { openTestDb } from "../../test/sqlite";
import { toOps } from "../../capture/ops";
import { parseCapture } from "../../capture/parse";
import { proposal } from "../../capture/smart";
import {
  chipOps,
  ESTIMATE_CHIPS,
  fromHistory,
  guessEstimate,
  guessValues,
  overlap,
  PAST_EFFORT_SQL,
  type PastTask,
  shownEstimate,
  sourceNote,
  words,
} from "./estimate";

// Saturday 28 Nov 2026, 10:00 in Addis.
const clock = createFakeClock(Date.parse("2026-11-28T10:00:00+03:00"));
const nowMs = clock.now();

const past = (title: string, minutes: number, area = "joba"): PastTask => ({
  title,
  area_id: area,
  minutes,
});

describe("similar words", () => {
  it("drops filler words and case", () => {
    expect([...words("Fix the Login bug, on export")]).toEqual(["fix", "login", "bug", "export"]);
  });

  it("is the share of the new title's words found in the old one", () => {
    expect(overlap(words("fix bug"), words("fix login bug"))).toBe(1);
    expect(overlap(words("fix login bug on export"), words("fix bug"))).toBe(0.5);
    expect(overlap(words("fix login bug on export page"), words("fix bug"))).toBe(0.4);
    expect(overlap(words("write report"), words("fix bug"))).toBe(0);
    expect(overlap(words("the"), words("the"))).toBe(0);
  });
});

describe("the time-guess chain: typed > history > ai > default", () => {
  const history = [past("fix login bug", 40), past("fix export bug", 60), past("write docs", 90)];

  it("what you typed wins over everything", () => {
    expect(
      guessEstimate({ title: "fix bug", areaId: "joba", typedMin: 120, aiMin: 60, past: history }),
    ).toEqual({ minutes: 120, source: "typed" });
  });

  it("your past wins over the AI, blended with the area's usual time", () => {
    // 2 similar (40, 60 → 50); the area's median of 40, 60, 90 is 60:
    // (2·50 + 3·60) / 5 = 56 → 55.
    expect(guessEstimate({ title: "fix bug", areaId: "joba", aiMin: 15, past: history })).toEqual({
      minutes: 55,
      source: "history",
      basis: 'like your past "fix login bug" tasks',
    });
  });

  it("one similar task is enough, even with fewer than 3 in the area", () => {
    // n = 1 at 40, area median 40: (40 + 120) / 4 = 40.
    expect(fromHistory({ title: "fix bug", areaId: "joba", past: [past("fix bug", 40)] })).toEqual({
      minutes: 40,
      source: "history",
      basis: 'like your past "fix bug" tasks',
    });
  });

  it("with nothing similar, the area's time needs 3 done tasks", () => {
    const two = [past("write docs", 90), past("call client", 20)];
    expect(fromHistory({ title: "plan sprint", areaId: "joba", past: two })).toBeNull();
    expect(guessEstimate({ title: "plan sprint", areaId: "joba", aiMin: 60, past: two })).toEqual({
      minutes: 60,
      source: "ai",
    });
    const three = [...two, past("review pr", 30)];
    expect(
      fromHistory({ title: "plan sprint", areaId: "joba", areaName: "Job A", past: three }),
    ).toEqual({ minutes: 30, source: "history", basis: "like your past Job A tasks" });
  });

  it("only the same area counts, and a task with no area has no history", () => {
    const other = [past("fix bug", 40, "jobb"), past("fix bug", 50, "jobb")];
    expect(fromHistory({ title: "fix bug", areaId: "joba", past: other })).toBeNull();
    expect(fromHistory({ title: "fix bug", areaId: null, past: history })).toBeNull();
  });

  it("falls back to the default 30 min", () => {
    expect(guessEstimate({ title: "fix bug" })).toEqual({ minutes: 30, source: "default" });
  });

  it("the default writes no minutes; the others write theirs", () => {
    expect(guessValues({ minutes: 30, source: "default" })).toEqual({
      estimate_min: null,
      estimate_source: "default",
      estimate_basis: null,
    });
    expect(guessValues({ minutes: 55, source: "history", basis: "like x" })).toEqual({
      estimate_min: 55,
      estimate_source: "history",
      estimate_basis: "like x",
    });
  });
});

describe("what a task row shows", () => {
  it("the minutes and a note on where they came from", () => {
    expect(shownEstimate({ estimate_min: 45, estimate_source: "ai" })).toEqual({
      minutes: 45,
      source: "ai",
      note: "AI guess",
    });
    expect(
      shownEstimate({ estimate_min: 40, estimate_source: "history", estimate_basis: "like y" })
        .note,
    ).toBe("like y");
    expect(shownEstimate({ estimate_min: null, estimate_source: "default" })).toEqual({
      minutes: 30,
      source: "default",
      note: "default",
    });
    // Saved before sources were kept: minutes you set are yours.
    expect(shownEstimate({ estimate_min: 90 }).note).toBe("your typing");
    expect(shownEstimate({ estimate_min: null }).note).toBe("default");
    expect(sourceNote("typed")).toBe("your typing");
  });
});

describe("the chips", () => {
  it("offer 15m · 30m · 1h · 2h · half day · several days", () => {
    expect(ESTIMATE_CHIPS.map((chip) => `${chip.label}=${chip.minutes}`)).toEqual([
      "15m=15",
      "30m=30",
      "1h=60",
      "2h=120",
      "half day=240",
      "several days=480",
    ]);
  });

  it("a chip sets the minutes as typed and clears the basis", () => {
    const c = nodeConn(openTestDb());
    c.run(
      `INSERT INTO task_items (id, title, status, estimate_min, estimate_source, estimate_basis,
         created_at, updated_at) VALUES ('t1', 'Fix bug', 'todo', 55, 'history', 'like x', 1, 1)`,
    );
    dbTx(c, { actor: "user", ops: chipOps("t1", 240) }, nowMs);
    expect(
      c.all("SELECT estimate_min, estimate_source, estimate_basis FROM task_items WHERE id = 't1'"),
    ).toEqual([{ estimate_min: 240, estimate_source: "typed", estimate_basis: null }]);
  });
});

describe("captured tasks keep where their time came from", () => {
  const areas = [{ id: "joba", name: "Job A" }];
  const ids = () => {
    let n = 0;
    return () => `id${++n}`;
  };
  const values = (text: string, pastTasks: PastTask[] = []) => {
    const op = toOps(parseCapture(text, { nowMs, areas }), {
      nowMs,
      newId: ids(),
      past: pastTasks,
      areas,
    })[0];
    if (op?.op !== "insert") throw new Error("no insert");
    return op.values;
  };

  it("typed, history or default; status unchanged by a guess", () => {
    expect(values("t: fix bug ~2h")).toMatchObject({
      estimate_min: 120,
      estimate_source: "typed",
      status: "todo",
    });
    expect(values("t: fix bug for job a", [past("fix bug", 40)])).toMatchObject({
      estimate_min: 40,
      estimate_source: "history",
      estimate_basis: 'like your past "fix bug" tasks',
    });
    expect(values("t: fix bug")).toMatchObject({
      estimate_min: null,
      estimate_source: "default",
      status: "someday",
    });
  });

  it("the past is read from done tasks and their real focus minutes", () => {
    const c = nodeConn(openTestDb());
    c.run(
      "INSERT INTO area_items (id, name, kind, color, priority_rank, created_at, updated_at) VALUES ('joba', 'Job A', 'work', 'work', 1, 0, 0) ON CONFLICT(id) DO NOTHING",
    );
    c.run(
      `INSERT INTO task_items (id, title, status, area_id, created_at, updated_at, completed_at)
       VALUES ('d1', 'Fix bug', 'done', 'joba', 1, 1, 5), ('o1', 'Open one', 'todo', 'joba', 1, 1, NULL)`,
    );
    // A done step of d1 is part of it, not a past task of its own.
    c.run(
      `INSERT INTO task_items (id, title, status, area_id, parent_id, step_no, created_at, updated_at, completed_at)
       VALUES ('d1s', 'Outline', 'done', 'joba', 'd1', 1, 1, 1, 4)`,
    );
    c.run(
      `INSERT INTO focus_sessions (id, kind, task_id, area_id, started_at, planned_min, ended_at, paused_ms)
       VALUES ('s1', 'focus', 'd1', 'joba', 0, 45, 2400000, 0),
              ('s2', 'focus', 'o1', 'joba', 0, 25, 600000, 0),
              ('s3', 'focus', 'd1s', 'joba', 0, 25, 600000, 0)`,
    );
    expect(c.all(PAST_EFFORT_SQL)).toEqual([{ title: "Fix bug", area_id: "joba", minutes: 40 }]);
  });

  it("smart capture: the AI's size is an AI guess, and your past wins over it", () => {
    const item = {
      intent: "task" as const,
      title: "Fix bug",
      area: "joba",
      size: "l" as const,
      confidence: "high" as const,
    };
    const made = (pastTasks: PastTask[]) => {
      const row = proposal(item, { nowMs, newId: ids(), areas, open: [], past: pastTasks });
      const op = row?.ops[0];
      if (op?.op !== "insert") throw new Error("no insert");
      return { label: row?.label, values: op.values };
    };
    expect(made([])).toMatchObject({
      label: "Fix bug · Job A · ~2 h",
      values: { estimate_min: 120, estimate_source: "ai", status: "todo" },
    });
    expect(made([past("fix bug", 40)])).toMatchObject({
      label: "Fix bug · Job A · ~40 min",
      values: { estimate_min: 40, estimate_source: "history" },
    });
  });
});
