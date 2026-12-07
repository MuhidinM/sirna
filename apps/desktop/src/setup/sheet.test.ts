import { describe, expect, it } from "vitest";

import { type RunInfo } from "../features/focus/runPlan";
import {
  actionsLine,
  addable,
  addRow,
  addRowById,
  blockLabel,
  choices,
  confirmText,
  defaultChoice,
  enterStarts,
  liveRows,
  moveRow,
  OTHER,
  PLAIN,
  rowMeta,
  RUN,
  runArea,
  runName,
  runningBlock,
  runRows,
  shiftRow,
  type SetupInfo,
  type SheetBlock,
  shortName,
  startProblem,
  targetOf,
  tickedIds,
  visibleChecklist,
} from "./sheet";

describe("actionsLine", () => {
  it("says what Enter will open and minimize", () => {
    expect(
      actionsLine({
        open: ["https://www.linkedin.com/jobs/", "D:\\Docs\\CV\\"],
        minimize: ["Telegram.exe", "Discord"],
        checklist: [],
      }),
    ).toBe("Opens linkedin.com, CV · Minimizes Telegram, Discord");
  });

  it("is empty for an empty kit", () => {
    expect(actionsLine({ open: [], minimize: [], checklist: ["Water"] })).toBe("");
  });
});

describe("Do not disturb on the sheet", () => {
  const kit = {
    open: [],
    minimize: [],
    checklist: ["Phone in another room", "Do not disturb on (Win+N)"],
  };

  it("says it and drops the manual tick when Sirna does it", () => {
    expect(actionsLine(kit, true)).toBe("Do not disturb on");
    expect(visibleChecklist(kit, true)).toEqual(["Phone in another room"]);
  });

  it("keeps the tick as the fallback when it can't", () => {
    expect(actionsLine(kit, false)).toBe("");
    expect(visibleChecklist(kit, false)).toEqual(kit.checklist);
  });
});

describe("shortName", () => {
  it("keeps commands and long names readable", () => {
    expect(shortName("code D:\\Projects\\sirna")).toBe("sirna");
    expect(shortName("a".repeat(40))).toHaveLength(32);
  });
});

describe("confirmText", () => {
  it("asks for the second Enter only when needed", () => {
    expect(confirmText("confirm-stop")).toMatch(/hard stop/);
    expect(confirmText("confirm")).toMatch(/long break/);
    expect(confirmText("started")).toBeUndefined();
    expect(confirmText("already")).toBeUndefined();
  });
});

// 2026-11-23 10:00 Addis (07:00 UTC).
const NOW = Date.UTC(2026, 10, 23, 7, 0);
const MIN = 60_000;

function block(id: string, startMin: number, endMin: number, title: string): SheetBlock {
  return {
    id,
    title,
    start_at: NOW + startMin * MIN,
    end_at: NOW + endMin * MIN,
    kind: "area",
    area_id: null,
  };
}

function info(over: Partial<SetupInfo> = {}): SetupInfo {
  return {
    title: "Focus",
    minutes: 25,
    kit: { open: [], minimize: [], checklist: [] },
    dnd: false,
    notes: [],
    block_id: null,
    blocks: [block("lunch", -30, 30, "Lunch"), block("code", 60, 150, "Coding skills")],
    areas: [
      { id: "jobhunt", name: "Job hunt" },
      { id: "quran", name: "Quran" },
    ],
    ...over,
  };
}

describe("what the session is for (spec §1 rule 7)", () => {
  it("defaults to the block asked for, else the block now, else Just focus", () => {
    expect(defaultChoice(info({ block_id: "code" }), NOW)).toBe("block:code");
    // Any block counts, a fixed one too.
    expect(defaultChoice(info(), NOW)).toBe("block:lunch");
    expect(defaultChoice(info({ blocks: [] }), NOW)).toBe(PLAIN);
  });

  it("offers today's blocks, the areas, Just focus and Other…", () => {
    const list = choices(info(), NOW);
    expect(list.map((choice) => choice.value)).toEqual([
      "block:lunch",
      "block:code",
      "area:jobhunt",
      "area:quran",
      PLAIN,
      OTHER,
    ]);
    expect(list[0]?.label).toBe("Now · Lunch");
    expect(list[1]?.label).toBe("11:00–12:30 · Coding skills");
    expect(list[2]?.group).toBe("Areas");
  });

  it("keeps the block asked for when it isn't today's", () => {
    const list = choices(info({ block_id: "old", title: "Job hunt" }), NOW);
    expect(list[0]).toEqual({ value: "block:old", label: "Job hunt", group: "Today" });
  });

  it("picks the latest-starting block when two run now", () => {
    const blocks = [block("a", -60, 60, "Job A"), block("b", -10, 20, "Call")];
    expect(runningBlock(blocks, NOW)?.id).toBe("b");
    expect(runningBlock(blocks, NOW + 90 * MIN)).toBeUndefined();
    expect(blockLabel(blocks[1] as SheetBlock, NOW + 30 * MIN)).toBe("09:50–10:20 · Call");
  });

  it("turns a choice into the target Rust takes", () => {
    expect(targetOf("block:b1")).toEqual({ blockId: "b1" });
    expect(targetOf("area:quran")).toEqual({ areaId: "quran" });
    expect(targetOf(PLAIN)).toEqual({});
    expect(targetOf(OTHER, "  Read a book ")).toEqual({ other: "Read a book" });
  });

  it("asks for a name before starting Other…", () => {
    expect(startProblem(OTHER, "  ")).toMatch(/what this session is for/);
    expect(startProblem(OTHER, "Read")).toBeUndefined();
    expect(startProblem("area:quran", "")).toBeUndefined();
  });
});

describe("a run from Up next (T-087)", () => {
  const task = (id: string, estimate_min: number | null, area: string | null = "Job A") => ({
    id,
    title: id,
    area_id: area === null ? null : area.toLowerCase().replace(/ /g, ""),
    area,
    estimate_min,
  });
  const run: RunInfo = {
    minutes: 30,
    ends_at: NOW + 30 * MIN,
    anchor: null,
    tasks: [task("Kifiya", 10), task("Login bug", null), task("Invoice", 15), task("Read", 5)],
  };

  it("is the default when opened with no block and Up next has tasks", () => {
    expect(defaultChoice(info(), NOW, true)).toBe(RUN);
    expect(defaultChoice(info({ block_id: "code" }), NOW, true)).toBe("block:code");
    expect(choices(info(), NOW, true)[0]).toEqual({
      value: RUN,
      label: "A run from Up next",
      group: "",
    });
    expect(choices(info(), NOW).some((choice) => choice.value === RUN)).toBe(false);
  });

  it("applies a kit only when every ticked task shares one area", () => {
    const row = (area: string | null, ticked = true) => ({ task: task("t", 10, area), ticked });
    expect(runArea([row("Job A"), row("Job A")])).toBe("joba");
    expect(runArea([row("Job A"), row("Job B")])).toBeUndefined();
    expect(runArea([row("Job A"), row("Job B", false)])).toBe("joba");
    expect(runArea([row("Job A"), row(null)])).toBeUndefined();
    expect(runArea([row("Job A", false)])).toBeUndefined();
    expect(runArea([])).toBeUndefined();
  });

  it("adds any Up next task and reorders the rows (#248)", () => {
    const rows = runRows(run);
    expect(addable(rows, run).map((t) => t.id)).toEqual(["Invoice", "Read"]);
    const withRead = addRowById(rows, run, "Read");
    expect(withRead.map((row) => row.task.id)).toEqual(["Kifiya", "Login bug", "Read"]);
    expect(addRowById(withRead, run, "Read")).toHaveLength(3);
    expect(addRowById(withRead, run, "gone")).toHaveLength(3);
    const moved = shiftRow(withRead, 2, -1);
    expect(tickedIds(moved)).toEqual(["Kifiya", "Read", "Login bug"]);
    expect(shiftRow(moved, 0, -1)).toEqual(moved);
  });

  it("ticks the tasks that fill the run; unticked rows stay; + Add takes the next", () => {
    const rows = runRows(run);
    expect(tickedIds(rows)).toEqual(["Kifiya", "Login bug"]);
    expect(runName(rows)).toBe("Kifiya +1");
    const unticked = rows.map((row, index) => ({ ...row, ticked: index !== 0 }));
    expect(tickedIds(unticked)).toEqual(["Login bug"]);
    expect(runName(unticked)).toBe("Login bug");
    const added = addRow(unticked, run);
    expect(added.map((row) => [row.task.id, row.ticked])).toEqual([
      ["Kifiya", false],
      ["Login bug", true],
      ["Invoice", true],
    ]);
    const all = addRow(addRow(added, run), run);
    expect(all).toHaveLength(4);
    expect(runName(all.map((row) => ({ ...row, ticked: false })))).toBe("Pick a task");
  });

  it("shows each row's area and time guess", () => {
    expect(rowMeta(task("a", 45))).toBe("Job A · ~45 min · your typing");
    expect(rowMeta(task("a", null, null))).toBe("~30 min · default");
    expect(
      rowMeta({
        ...task("a", 40),
        estimate_source: "history",
        estimate_basis: 'like your past "fix bug" tasks',
      }),
    ).toBe('Job A · ~40 min · like your past "fix bug" tasks');
    expect(rowMeta({ ...task("a", 60), estimate_source: "ai" })).toBe("Job A · ~1 h · AI guess");
  });

  it("drops a row only once its task left Up next (Can't now applied), keeping the ticks", () => {
    const rows = runRows(run).map((row, index) => ({ ...row, ticked: index === 0 }));
    // Can't now opened but cancelled: Up next is the same, the rows stay.
    expect(liveRows(rows, run)).toEqual(rows);
    // Can't now applied to Kifiya: it left Up next.
    const after = { ...run, tasks: run.tasks.filter((task) => task.id !== "Kifiya") };
    expect(liveRows(rows, after).map((row) => [row.task.id, row.ticked])).toEqual([
      ["Login bug", false],
    ]);
  });

  it("moves between rows with Up and Down", () => {
    expect(moveRow(0, "ArrowDown", 3)).toBe(1);
    expect(moveRow(2, "ArrowDown", 3)).toBe(2);
    expect(moveRow(0, "ArrowUp", 3)).toBe(0);
    expect(moveRow(1, " ", 3)).toBe(1);
    expect(moveRow(0, "ArrowDown", 0)).toBe(-1);
  });
});

describe("enterStarts", () => {
  const key = (over: Partial<Parameters<typeof enterStarts>[0]> = {}) => ({
    key: "Enter",
    repeat: false,
    isComposing: false,
    altKey: false,
    ctrlKey: false,
    shiftKey: false,
    metaKey: false,
    ...over,
  });

  it("starts on a plain Enter on the closed For list", () => {
    expect(enterStarts(key())).toBe(true);
  });

  it("ignores held, composed, modified and other keys", () => {
    expect(enterStarts(key({ repeat: true }))).toBe(false);
    expect(enterStarts(key({ isComposing: true }))).toBe(false);
    expect(enterStarts(key({ altKey: true }))).toBe(false);
    expect(enterStarts(key({ ctrlKey: true }))).toBe(false);
    expect(enterStarts(key({ shiftKey: true }))).toBe(false);
    expect(enterStarts(key({ key: " " }))).toBe(false);
    expect(enterStarts(key({ key: "ArrowDown" }))).toBe(false);
  });
});
