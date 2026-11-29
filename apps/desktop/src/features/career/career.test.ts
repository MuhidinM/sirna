import { describe, expect, it } from "vitest";

import { createFakeClock } from "../../kernel/clock";
import { logicalDate } from "../../kernel/dates";
import { type Op } from "../../kernel/db";
import { openTestDb } from "../../test/sqlite";
import { nodeConn } from "../../dev/conn";
import { captureCommit, dbTx } from "../../dev/commands";
import { parseCapture } from "../../capture/parse";
import { echo, toOps } from "../../capture/ops";
import { proposal, type SmartContext } from "../../capture/smart";
import { STAR, sentences } from "../ai/touchpoints";
import { mock } from "../ai/providers";
import { plain, runTask } from "../ai/task";
import { readJsonl } from "../ai/evalset";
import {
  AFTER_SQL,
  type AfterRow,
  INTERVIEW_PREFIX,
  outcomeOp,
  prepTasks,
  questionsOps,
  readInterview,
} from "./interview";
import {
  answerOp,
  DUE_CARDS_SQL,
  DUE_COUNT_SQL,
  drillKey,
  dueAfter,
  dueLabel,
  INTERVALS,
  isDrillTask,
  newCardOp,
  nextBox,
} from "./drill";
import { applyDraft, formOf, readStar, saveOps, starFacts, undoDraft } from "./story";

// Saturday 28 Nov 2026, 10:00 in Addis.
const clock = createFakeClock(Date.parse("2026-11-28T10:00:00+03:00"));
const nowMs = clock.now();
const today = logicalDate(nowMs);
const areas = [
  { id: "jobhunt", name: "Job hunt" },
  { id: "coding", name: "Coding skills" },
];
const ids = () => {
  let n = 0;
  return () => `id${++n}`;
};
const inserts = (ops: Op[]): Record<string, unknown>[] =>
  ops.flatMap((op) => (op.op === "insert" ? [{ id: op.id, ...op.values }] : []));

describe("interview words", () => {
  it.each([
    ["kifiya interview", "Kifiya", "kifiya"],
    ["Kifiya phone interview", "Kifiya", "kifiya"],
    ["awash bank interview", "Awash Bank", "awash bank"],
    ["interview at Safaricom", "Safaricom", "safaricom"],
    ["interview with ethio telecom", "Ethio Telecom", "ethio telecom"],
    ["my final interview", null, null],
    ["mock interview", null, null],
    ["visa interview", null, null],
    ["US embassy interview", null, null],
    ["interview prep", null, null],
    ["prepare for the kifiya interview questions", null, null],
    ["bank of abyssinia interview", "Bank Of Abyssinia", "bank of abyssinia"],
    // Errands about an interview, not a company.
    ["prepare for kifiya interview", null, null],
    ["confirm kifiya interview", null, null],
    ["reschedule interview", null, null],
    ["reschedule kifiya interview", null, null],
    ["ask about kifiya interview", null, null],
    ["iron shirt for interview", null, null],
    ["call hr about interview", null, null],
    ["email recruiter after interview", null, null],
  ])("%s", (title, company, lead) => {
    const met = readInterview(title);
    expect(met?.company ?? null).toBe(company);
    expect(met?.lead ?? null).toBe(lead);
  });
});

describe("interview mode from the capture box", () => {
  const parsed = parseCapture("kifiya interview tue 10am", { nowMs, areas });

  it("reads the company, the time and the job hunt", () => {
    expect(parsed).toMatchObject({
      kind: "task",
      title: "Interview: Kifiya",
      interview: "Kifiya",
      lead: "kifiya",
      area: "jobhunt",
      dueDate: "2026-12-01",
      dueAt: Date.parse("2026-12-01T10:00:00+03:00"),
    });
    expect(echo(parsed, nowMs, undefined, undefined, { areas })).toBe(
      "Interview · Tue 1 Dec 10:00 · Job hunt · + 3 prep tasks",
    );
  });

  it("adds the interview and three prep tasks with their days", () => {
    const rows = inserts(toOps(parsed, { nowMs, newId: ids() }));
    expect(rows).toHaveLength(4);
    const at = Date.parse("2026-12-01T10:00:00+03:00");
    expect(rows[0]).toMatchObject({
      title: "Interview: Kifiya",
      due_date: "2026-12-01",
      due_at: at,
      remind_at: at - 60 * 60_000,
      area_id: "jobhunt",
      lead: "kifiya",
    });
    expect(rows[0]).not.toHaveProperty("forward_kind");
    expect(rows.slice(1).map((row) => [row.title, row.due_date, row.estimate_min])).toEqual([
      ["Research Kifiya", "2026-11-29", 45],
      ["Drill 10 interview cards", "2026-11-30", 30],
      ["Say “tell me about yourself” out loud", "2026-12-01", 10],
    ]);
    for (const row of rows.slice(1))
      expect(row).toMatchObject({ forward_kind: "prep", lead: "kifiya", area_id: "jobhunt" });
    expect(rows[3]).toMatchObject({ planned_window: "morning", planned_date: "2026-12-01" });
  });

  it("never dates prep before today", () => {
    expect(prepTasks("Kifiya", "2026-11-29", "2026-11-28").map((p) => p.dueDate)).toEqual([
      "2026-11-28",
      "2026-11-28",
      "2026-11-29",
    ]);
  });

  it.each([
    ["prepare for kifiya interview tue", "prep"],
    ["confirm kifiya interview tue", undefined],
    ["reschedule interview fri", undefined],
  ])("%s stays a task, not a new interview", (line, kind) => {
    const task = parseCapture(line, { nowMs, areas });
    expect(task.kind).toBe("task");
    if (task.kind !== "task") return;
    expect(task.interview).toBeUndefined();
    expect(task.title.startsWith(INTERVIEW_PREFIX)).toBe(false);
    expect(task.forwardKind).toBe(kind);
  });

  it("a line with no day stays a plain task", () => {
    const plainLine = parseCapture("kifiya interview", { nowMs, areas });
    expect(plainLine.kind === "task" ? plainLine.interview : undefined).toBeUndefined();
  });

  it("the smart COMMAND task row turns into the same interview", () => {
    const context: SmartContext = { nowMs, newId: ids(), areas, open: [] };
    const made = proposal(
      { intent: "task", title: "Kifiya interview", when_text: "tue 10am", confidence: "high" },
      context,
    );
    expect(made?.label).toBe("Interview: Kifiya · Tue 1 Dec · Job hunt · + 3 prep tasks");
    expect(inserts(made?.ops ?? []).map((row) => row.title)).toEqual([
      "Interview: Kifiya",
      "Research Kifiya",
      "Drill 10 interview cards",
      "Say “tell me about yourself” out loud",
    ]);
  });

  it("saves through the capture path, then asks after it and turns questions into cards", () => {
    const c = nodeConn(openTestDb());
    c.run(
      "INSERT INTO area_items (id, name, kind, color, priority_rank, created_at, updated_at) VALUES ('jobhunt', 'Job hunt', 'growth', 'growth', 9, 0, 0) ON CONFLICT(id) DO NOTHING",
    );
    captureCommit(
      c,
      {
        rawText: "kifiya interview tue 10am",
        ops: toOps(parsed, { nowMs, newId: ids() }),
        parser: "capture@1",
      },
      nowMs,
    );
    const at = Date.parse("2026-12-01T10:00:00+03:00");
    const after = (now: number) =>
      c.all(AFTER_SQL, [now, logicalDate(now)]) as unknown as AfterRow[];
    expect(after(at + 14 * 60_000)).toEqual([]);
    const [row] = after(at + 15 * 60_000);
    expect(row).toMatchObject({ id: "id1", title: `${INTERVIEW_PREFIX}Kifiya` });

    dbTx(c, { actor: "user", ops: [outcomeOp("id1", "good", at + 20 * 60_000)] }, at);
    const lines = "- Tell me about a conflict\n2. Why Kifiya?\n\n";
    const ops = questionsOps(row as AfterRow, lines, "2026-12-01", at, ids());
    dbTx(c, { actor: "user", ops }, at + 30 * 60_000);
    expect(after(at + 40 * 60_000)).toEqual([]);
    expect(c.all("SELECT status, interview_outcome FROM task_items WHERE id = 'id1'")).toEqual([
      { status: "done", interview_outcome: "good" },
    ]);
    const cards = c.all(DUE_CARDS_SQL, ["2026-12-01"]) as { title: string; box: number }[];
    expect(cards.map((card) => [card.title, card.box])).toEqual([
      ["Tell me about a conflict", 1],
      ["Why Kifiya?", 1],
    ]);
  });
});

describe("after an interview with no time", () => {
  it("shows on its day once answered or from 18:00, when the toast asks", () => {
    const c = nodeConn(openTestDb());
    c.run(
      "INSERT INTO task_items (id, title, status, due_date, lead, created_at, updated_at) VALUES ('a', 'Interview: Awash', 'todo', '2026-12-01', 'awash', 0, 0), ('l', 'interview: acme', 'todo', '2026-12-01', 'acme', 0, 0)",
    );
    const after = (now: number) =>
      (c.all(AFTER_SQL, [now, logicalDate(now)]) as unknown as AfterRow[]).map((row) => row.id);
    const at = (time: string) => Date.parse(`2026-12-01T${time}:00+03:00`);
    expect(after(at("17:59"))).toEqual([]);
    expect(after(at("18:00"))).toEqual(["a"]);
    // Answered from the toast before 18:00 (a snooze, say): Today asks for the questions.
    dbTx(c, { actor: "user", ops: [outcomeOp("a", "good", at("16:00"))] }, at("16:00"));
    expect(after(at("16:01"))).toEqual(["a"]);
    // The next day it still shows until noted.
    expect(after(Date.parse("2026-12-02T09:00:00+03:00"))).toEqual(["a"]);
  });
});

describe("drill cards (Leitner)", () => {
  it("good moves up a box, again goes back to 1, the top box stays", () => {
    expect(nextBox(null, "good")).toBe(2);
    expect(nextBox(1, "good")).toBe(2);
    expect(nextBox(4, "good")).toBe(5);
    expect(nextBox(5, "good")).toBe(5);
    expect(nextBox(5, "again")).toBe(1);
  });

  it("is due 1, 3, 7, 14, 30 days later by box", () => {
    expect(INTERVALS).toEqual([1, 3, 7, 14, 30]);
    expect([1, 2, 3, 4, 5].map((box) => dueAfter(box, "2026-11-28"))).toEqual([
      "2026-11-29",
      "2026-12-01",
      "2026-12-05",
      "2026-12-12",
      "2026-12-28",
    ]);
  });

  it("walks a card through the boxes in the database", () => {
    const c = nodeConn(openTestDb());
    dbTx(c, { actor: "user", ops: [newCardOp("Why us?", "Your mission", today, "d1")] }, nowMs);
    const due = (day: string) => (c.all(DUE_COUNT_SQL, [day])[0] as { n: number }).n;
    expect(due(today)).toBe(1);
    const card = () =>
      c.all("SELECT box, due_on, drilled_at FROM note_items WHERE id = 'd1'")[0] as {
        box: number;
        due_on: string;
        drilled_at: number;
      };
    dbTx(c, { actor: "user", ops: [answerOp({ id: "d1", box: 1 }, "good", today, nowMs)] }, nowMs);
    expect(card()).toEqual({ box: 2, due_on: "2026-12-01", drilled_at: nowMs });
    expect(due(today)).toBe(0);
    expect(due("2026-12-01")).toBe(1);
    dbTx(
      c,
      { actor: "user", ops: [answerOp({ id: "d1", box: 2 }, "again", "2026-12-01", nowMs)] },
      nowMs,
    );
    expect(card()).toMatchObject({ box: 1, due_on: "2026-12-02" });
  });

  it("Space reveals, then 1 is Again and 2 Good", () => {
    expect(drillKey(" ", false)).toBe("reveal");
    expect(drillKey("1", false)).toBeNull();
    expect(drillKey("1", true)).toBe("again");
    expect(drillKey("2", true)).toBe("good");
    expect(drillKey("Enter", true)).toBe("good");
    expect(drillKey("x", true)).toBeNull();
  });

  it("labels the due count and finds the drill prep task", () => {
    expect(dueLabel(0)).toBe("");
    expect(dueLabel(1)).toBe("1 card due");
    expect(dueLabel(4)).toBe("4 cards due");
    expect(isDrillTask("Drill 10 interview cards")).toBe(true);
    expect(isDrillTask("Research Kifiya")).toBe(false);
  });
});

describe("story bank and STAR drafts", () => {
  const story =
    "Last year at Kifiya the payments page was slow. I was asked to fix it before the launch. " +
    "I profiled it and cached the rates call. It loaded in 2 seconds instead of 9.";

  it("the draft fills the fields, undo puts them back, and only Save writes", () => {
    const form = { ...formOf(undefined), body: story };
    expect(starFacts(form)).toEqual({ story });
    const drafted = applyDraft(form, {
      s: "The payments page was slow.",
      t: "Fix it before launch.",
      a: "I profiled it and cached the rates call.",
      r: "It loaded in 2 seconds instead of 9.",
    });
    expect(drafted.star.r).toBe("It loaded in 2 seconds instead of 9.");
    expect(undoDraft(drafted).star).toEqual(form.star);
    const ops = saveOps(drafted, null, () => "s1") ?? [];
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({
      op: "insert",
      values: { kind: "story", title: "Last year at Kifiya the payments" },
    });
    const values = ops[0]?.op === "insert" ? ops[0].values : {};
    expect(readStar(values.star_json as string).a).toBe("I profiled it and cached the rates call.");
    expect(saveOps(formOf(undefined), null, () => "x")).toBeNull();
  });

  it("STAR grounding: numbers only from the story, at most 2 sentences a part", () => {
    const input = { story };
    const good = {
      s: "The payments page at Kifiya was slow.",
      t: "I had to fix it before launch.",
      a: "I profiled it. I cached the rates call.",
      r: "It loaded in 2 seconds instead of 9.",
    };
    expect(STAR.ground(good, input)).toBeNull();
    expect(STAR.ground({ ...good, r: "Conversions rose 30%." }, input)).toMatch(
      /numbers not in the facts: 30/,
    );
    expect(STAR.ground({ ...good, a: "One. Two. Three." }, input)).toMatch(/more than 2 sentences/);
    expect(STAR.ground({ ...good, t: " " }, input)).toBe("t is empty");
    expect(sentences("It took 1.5 days. Done!")).toBe(2);
  });

  it("an invented number from the model is thrown away (R-AI-04)", async () => {
    plain.bad = 0;
    plain.until = 0;
    const reply = JSON.stringify({
      s: "Slow page.",
      t: "Fix it.",
      a: "Cached it.",
      r: "Sales grew 40%.",
    });
    const result = await runTask(STAR, { story }, mock({ star: reply }), () => nowMs);
    expect(result).toEqual({ ok: false, code: "ungrounded:numbers not in the facts: 40" });
  });

  it("the eval set holds 5 rough stories", () => {
    const stories = readJsonl<{ ref: string; story: string }>("star.jsonl");
    expect(stories).toHaveLength(5);
    expect(new Set(stories.map((c) => c.ref)).size).toBe(5);
    for (const c of stories) expect(c.story.length).toBeGreaterThan(40);
  });
});
