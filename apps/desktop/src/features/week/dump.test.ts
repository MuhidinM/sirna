import { describe, expect, it } from "vitest";

import { createFakeClock } from "../../kernel/clock";
import { openTestDb } from "../../test/sqlite";
import { nodeConn } from "../../dev/conn";
import { captureCommit, captureOpsAllowed, captureReplace, captureUndo } from "../../dev/commands";
import { toOps } from "../../capture/ops";
import { parseCapture, PARSER_ID } from "../../capture/parse";
import { accepted, needsAi, rowsFor, type SmartContext } from "../../capture/smart";
import { type CommandItem } from "../ai/touchpoints";
import { dumpLines, dumpRows, forNextWeek, readDumpLine, smartOps } from "./dump";

// Sunday 29 Nov 2026, 19:00 in Addis.
const clock = createFakeClock(Date.parse("2026-11-29T19:00:00+03:00"));
const nowMs = clock.now();
const areas = [
  { id: "joba", name: "Job A" },
  { id: "jobb", name: "Job B" },
];

function ids(prefix = "id") {
  let n = 0;
  return () => `${prefix}${++n}`;
}

const parse = (line: string) => parseCapture(line, { nowMs, areas });
const read = (line: string, strict = false) =>
  readDumpLine(line, parse(line), { nowMs, newId: ids(), areas, mode: { strict } });

describe("the dump box's lines", () => {
  it("splits on new lines, drops bullets, numbers and blank lines", () => {
    expect(
      dumpLines("- call the bank tue\n\n  2. invoice #jobb\n* gym\r\n• rust course\n"),
    ).toEqual(["call the bank tue", "invoice #jobb", "gym", "rust course"]);
    expect(dumpLines("  \n\n")).toEqual([]);
  });
});

describe("each line takes the capture bar's path (R-DAY-07)", () => {
  it("reads a clean line with the rules: the bar's own ops", () => {
    const line = "call the bank tue";
    const made = read(line);
    expect(made.kind).toBe("rules");
    if (made.kind !== "rules") return;
    const bar = toOps(parse(line), { nowMs, newId: ids(), areas });
    expect(made.ops).toEqual(forNextWeek(bar));
    // The task's title and day, not the bar's "Task".
    expect(made.label).toBe("call the bank · Tue 1 Dec");
    expect(read("invoice ~1h #jobb").kind === "rules" && read("invoice ~1h #jobb")).toMatchObject({
      label: "invoice · this week · ~1 h · Job B",
    });
    expect(captureOpsAllowed(made.ops)).toBe(true);
  });

  it("makes an undated task to do, not someday: the dump is next week's list", () => {
    const line = "write the cover letter";
    const bar = toOps(parse(line), { nowMs, newId: ids(), areas });
    const made = read(line);
    // The bar keeps it for someday; this one is unsure and goes to the AI…
    expect(bar[0]?.op === "insert" && bar[0].values.status).toBe("someday");
    expect(forNextWeek(bar)[0]).toMatchObject({ values: { status: "todo" } });
    // …unless the line is one the rules are sure of.
    expect(made.kind).toBe(needsAi(parse(line), line) ? "smart" : "rules");
  });

  it("sends the lines the rules are unsure of to the AI, as the bar does, and none in strict mode", () => {
    const line = "finish the payroll report for job a by wednesday and also email abel about it";
    expect(needsAi(parse(line), line)).toBe(true);
    const smart = read(line);
    expect(smart.kind).toBe("smart");
    if (smart.kind === "smart")
      // Store first: the line is saved as an inbox note before the AI reads it.
      expect(smart.note[0]).toMatchObject({
        op: "insert",
        table: "note_items",
        values: { kind: "inbox", body: line },
      });
    expect(read(line, true).kind).not.toBe("smart");
  });

  it("keeps as a note what needs the bar's own steps (away, call off)", () => {
    const away = read("away till fri");
    expect(away.kind).toBe("kept");
    if (away.kind === "kept")
      expect(away.ops[0]).toMatchObject({ table: "note_items", values: { kind: "inbox" } });
    expect(read("call off today").kind).toBe("kept");
  });

  it("accepts the AI's rows with the bar's ops, leaving out the ones that need a step after", () => {
    const context: SmartContext = { nowMs, newId: ids(), areas, open: [] };
    const items: CommandItem[] = [
      { intent: "task", title: "Write the cover letter", confidence: "high" },
      {
        intent: "task",
        title: "Payroll report",
        area: "joba",
        when_text: "wed",
        confidence: "high",
      },
      { intent: "question", title: "Search", span: "rent", confidence: "high" },
    ];
    const rows = rowsFor(items, context);
    expect(dumpRows(rows, context)).toHaveLength(2);
    const { ops, count } = smartOps(rows, { ...context, newId: ids() });
    const again = { ...context, newId: ids() };
    const bar = accepted(dumpRows(rows, again), again);
    expect(count).toBe(2);
    expect(ops).toEqual(forNextWeek(bar.ops));
    expect(ops[0]).toMatchObject({ table: "task_items", values: { status: "todo" } });
  });

  it("saves each line as its own capture, so the capture undo takes it back", () => {
    const c = nodeConn(openTestDb());
    const plain = read("call the bank tue");
    const smartLine = "draft the onboarding doc for job b and send it to hana before friday";
    const smart = read(smartLine);
    if (plain.kind !== "rules" || smart.kind !== "smart") throw new Error("unexpected reading");
    const { result: first } = captureCommit(
      c,
      { rawText: plain.line, ops: plain.ops, parser: PARSER_ID },
      nowMs,
    );
    const { result: note } = captureCommit(
      c,
      { rawText: smart.line, ops: smart.note, parser: PARSER_ID },
      nowMs,
    );
    const context: SmartContext = { nowMs, newId: ids("ai"), areas, open: [] };
    const rows = rowsFor(
      [{ intent: "task", title: "Draft the onboarding doc", area: "jobb", confidence: "high" }],
      context,
    );
    const { ops } = smartOps(rows, context);
    const { result: second } = captureReplace(
      c,
      { rawId: note, rawText: smart.line, ops, parser: "command@1" },
      nowMs + 1000,
    );
    const open = () =>
      c.all(
        "SELECT title, status FROM task_items WHERE deleted_at IS NULL ORDER BY title",
      ) as unknown[];
    expect(open()).toEqual([
      { title: "Draft the onboarding doc", status: "todo" },
      { title: expect.stringMatching(/call the bank/i) as unknown, status: "todo" },
    ]);
    expect(c.all("SELECT 1 FROM note_items WHERE deleted_at IS NULL")).toHaveLength(0);
    // Undo, last first, as the page does.
    captureUndo(c, { rawId: second }, nowMs + 2000);
    captureUndo(c, { rawId: first }, nowMs + 3000);
    expect(open()).toEqual([]);
  });
});
