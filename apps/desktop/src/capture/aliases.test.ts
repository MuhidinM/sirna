import { describe, expect, it } from "vitest";

import { createFakeClock } from "../kernel/clock";
import { openTestDb } from "../test/sqlite";
import { nodeConn } from "../dev/conn";
import { captureCommit, captureOpsAllowed, captureReplace, captureUndo } from "../dev/commands";
import { COMMAND, type CommandItem } from "../features/ai/touchpoints";
import {
  type Alias,
  aliasAreas,
  ALIASES_SQL,
  knownPhrases,
  learnOps,
  phraseKey,
  trusted,
} from "./aliases";
import { parseCapture } from "./parse";
import {
  accepted,
  commandFacts,
  rowKey,
  rowsFor,
  type RowsState,
  type SmartContext,
} from "./smart";

// Saturday 28 Nov 2026, 10:00 in Addis.
const clock = createFakeClock(Date.parse("2026-11-28T10:00:00+03:00"));
const nowMs = clock.now();
const areas = [
  { id: "joba", name: "Job A" },
  { id: "jobb", name: "Job B" },
];
const alias = (phrase: string, target: string, hits: number, origin: Alias["origin"]): Alias => ({
  phrase,
  kind: "area",
  target_id: target,
  hits,
  origin,
});

function ids() {
  let n = 0;
  return () => `id${++n}`;
}

const task = (area: string | undefined, confidence: CommandItem["confidence"] = "high") =>
  ({
    intent: "task",
    title: "Send the report",
    area_phrase: "The  Client",
    confidence,
    ...(area ? { area } : {}),
  }) as CommandItem;

describe("which phrases are trusted", () => {
  it("yours at once; the AI's after 2 hits", () => {
    expect(trusted(alias("the client", "jobb", 1, "user"))).toBe(true);
    expect(trusted(alias("the client", "jobb", 1, "ai"))).toBe(false);
    expect(trusted(alias("the client", "jobb", 2, "ai"))).toBe(true);
  });

  it("only trusted area phrases for areas you still have become areas", () => {
    const list = [
      alias("the client", "jobb", 1, "user"),
      alias("payroll", "joba", 1, "ai"),
      alias("old job", "gone", 5, "user"),
    ];
    expect(aliasAreas(list, areas)).toEqual([{ id: "jobb", name: "the client", alias: true }]);
    expect(knownPhrases(list, areas)).toEqual([{ phrase: "the client", area: "jobb" }]);
  });

  it("the fact sheet carries at most 40, most used first", () => {
    const many = Array.from({ length: 45 }, (_, n) => alias(`word ${n}`, "joba", 50 - n, "ai"));
    const known = knownPhrases(many, areas);
    expect(known).toHaveLength(40);
    expect(known[0]?.phrase).toBe("word 0");
  });

  it("stores phrases in lowercase with single spaces", () => {
    expect(phraseKey("  The   Client ")).toBe("the client");
  });
});

describe("learning from the rows you accept", () => {
  it("a Tab away from the AI's area teaches the phrase (origin user)", () => {
    expect(learnOps([{ item: task("joba"), on: true, aiArea: "jobb" }], [])).toEqual([
      {
        op: "upsert",
        table: "capture_aliases",
        id: "the client",
        values: { kind: "area", target_id: "joba", hits: 1, origin: "user" },
      },
    ]);
  });

  it("a high-confidence pick you keep adds a hit; a low one teaches nothing", () => {
    expect(learnOps([{ item: task("jobb"), on: true, aiArea: "jobb" }], [])[0]).toMatchObject({
      values: { target_id: "jobb", hits: 1, origin: "ai" },
    });
    const once = [alias("the client", "jobb", 1, "ai")];
    expect(learnOps([{ item: task("jobb"), on: true, aiArea: "jobb" }], once)[0]).toMatchObject({
      values: { hits: 2, origin: "ai" },
    });
    expect(learnOps([{ item: task("jobb", "medium"), on: true, aiArea: "jobb" }], [])).toEqual([]);
  });

  it("never overwrites your phrase with the AI's other pick", () => {
    const yours = [alias("the client", "joba", 1, "user")];
    expect(learnOps([{ item: task("jobb"), on: true, aiArea: "jobb" }], yours)).toEqual([]);
    // ...but a pick that agrees with you counts.
    expect(learnOps([{ item: task("joba"), on: true, aiArea: "joba" }], yours)[0]).toMatchObject({
      values: { target_id: "joba", hits: 2, origin: "user" },
    });
  });

  it("Tab to no area forgets the phrase for the AI's area", () => {
    const known = [alias("the client", "jobb", 3, "ai")];
    expect(learnOps([{ item: task(undefined), on: true, aiArea: "jobb" }], known)).toEqual([
      { op: "delete", table: "capture_aliases", id: "the client" },
    ]);
  });

  it("rows turned off, or with no area words, teach nothing", () => {
    expect(learnOps([{ item: task("joba"), on: false, aiArea: "jobb" }], [])).toEqual([]);
    const { area_phrase: _, ...bare } = task("joba");
    expect(learnOps([{ item: bare, on: true, aiArea: "jobb" }], [])).toEqual([]);
  });

  it("the capture box allows these writes", () => {
    const ops = [
      ...learnOps([{ item: task("joba"), on: true, aiArea: "jobb" }], []),
      { op: "delete" as const, table: "capture_aliases" as const, id: "x" },
    ];
    expect(captureOpsAllowed(ops)).toBe(true);
    expect(
      captureOpsAllowed([
        {
          op: "upsert",
          table: "capture_aliases",
          id: "x",
          values: { kind: "place", target_id: "adama", hits: 1, origin: "user" },
        },
      ]),
    ).toBe(false);
  });
});

describe("Tab in the row preview, then Enter: learned with the capture, undone with it", () => {
  const context = (aliases: Alias[] = []): SmartContext => ({
    nowMs,
    newId: ids(),
    areas,
    open: [],
    aliases,
  });

  it("the client → Job A, and Ctrl+Z forgets it", () => {
    const c = nodeConn(openTestDb());
    const text = "send the report to the client tomorrow";
    const { result: rawId } = captureCommit(
      c,
      {
        rawText: text,
        ops: [
          {
            op: "insert",
            table: "note_items",
            id: "n1",
            values: { kind: "inbox", status: "inbox", body: text, origin: "capture" },
          },
        ],
        parser: "capture@1",
      },
      nowMs,
    );
    const items: CommandItem[] = [{ ...task("jobb"), when_text: "tomorrow" }];
    const start: RowsState = { rows: rowsFor(items, context()), cursor: 0 };
    expect(start.rows[0]?.aiArea).toBe("jobb");
    // Tab twice: Job B → none → Job A.
    let state = start;
    for (let n = 0; n < 2; n++) {
      const action = rowKey(
        state,
        "Tab",
        false,
        areas.map((a) => a.id),
      );
      if (action.kind !== "state") throw new Error("no state");
      state = action.state;
    }
    expect(state.rows[0]?.item.area).toBe("joba");
    const { ops } = accepted(state.rows, context());
    const { result: newId } = captureReplace(
      c,
      { rawId, rawText: text, ops, parser: "command@1" },
      nowMs + 1000,
    );
    const learned = () => c.all(ALIASES_SQL);
    expect(learned()).toEqual([
      { phrase: "the client", kind: "area", target_id: "joba", hits: 1, origin: "user" },
    ]);

    captureUndo(c, { rawId: newId }, nowMs + 2000);
    expect(learned()).toEqual([]);
  });

  it("accepting nothing learns nothing", () => {
    const rows = rowsFor([task("jobb")], context());
    const off = rows.map((row) => ({ ...row, on: false }));
    expect(accepted(off, context()).ops).toEqual([]);
  });
});

describe("the rules use what was learned, with no AI", () => {
  const withWords = [...areas, ...aliasAreas([alias("the client", "jobb", 1, "user")], areas)];
  const read = (text: string) => parseCapture(text, { nowMs, areas: withWords });

  it("a learned phrase anywhere in a task names its area", () => {
    expect(read("send the report to the client tomorrow")).toMatchObject({
      kind: "task",
      title: "send the report to the client",
      area: "jobb",
      areaKnown: true,
      dueDate: "2026-11-29",
    });
  });

  it("`for the client` and `#theclient` too", () => {
    expect(read("t: invoice for the client")).toMatchObject({ title: "invoice", area: "jobb" });
    expect(read("t: invoice #theclient")).toMatchObject({ area: "jobb" });
  });

  it("only whole words, and never a phrase's first word alone", () => {
    expect(read("t: email clientele")).not.toHaveProperty("area");
    expect(read("t: pay for the")).not.toHaveProperty("area");
    // Without what was learned, nothing changes.
    expect(parseCapture("t: email the client", { nowMs, areas })).not.toHaveProperty("area");
  });

  it("the AI is told the known phrases", () => {
    const facts = commandFacts(
      "call the client",
      nowMs,
      areas,
      [],
      [alias("the client", "jobb", 1, "user"), alias("payroll", "joba", 1, "ai")],
    );
    expect(facts.known).toEqual([{ phrase: "the client", area: "jobb" }]);
    expect(COMMAND.facts(facts)).toContain('known phrases: "the client" = jobb');
    expect(COMMAND.facts(commandFacts("call abel", nowMs, areas, []))).not.toContain(
      "known phrases",
    );
  });
});
