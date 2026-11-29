import { describe, expect, it } from "vitest";

import { createFakeClock } from "../kernel/clock";
import { logicalDate } from "../kernel/dates";
import { captureOpsAllowed } from "../dev/commands";
import { shiftDate } from "../features/plan/carry";
import { type PackInput } from "../features/plan/ledger";
import {
  finishByChip,
  finishByOp,
  MATCH_AT,
  overlap,
  readFinishBy,
  todoItems,
  tokens,
} from "./finishby";
import { parseCapture } from "./parse";
import { type OpenItem } from "./smart";

// Monday 30 Nov 2026, 10:00 in Addis.
const clock = createFakeClock(Date.parse("2026-11-30T10:00:00+03:00"));
const nowMs = clock.now();
const WED = "2026-12-02";

const open: OpenItem[] = [
  { id: "t1", title: "Payroll report for November", kind: "task" },
  { id: "t2", title: "Call the bank", kind: "task" },
  { id: "p1", title: "Portfolio site", kind: "project" },
];

describe("overlap", () => {
  it("compares titles by their words, without the small ones", () => {
    expect(tokens("Finish the Payroll report!")).toEqual(["finish", "payroll", "report"]);
    expect(overlap("payroll report", "Payroll report for November")).toBeCloseTo(0.8);
    expect(overlap("payroll", "Payroll report for November")).toBeLessThan(MATCH_AT);
    expect(overlap("", "anything")).toBe(0);
  });
});

describe("readFinishBy", () => {
  it.each([
    ["payroll report by wed"],
    ["finish payroll report by wed"],
    ["Finish the payroll report for november by Wed"],
    ["payroll report must be done by wed"],
    ["the payroll report has to be finished by wed"],
  ])("%s → the open task's finish-by", (text) => {
    expect(readFinishBy(text, open, nowMs)).toEqual({ target: open[0], date: WED });
    // The capture box tries it on a line the rules read as a task or a loose end.
    expect(["task", "inbox"]).toContain(parseCapture(text, { nowMs }).kind);
  });

  it.each([
    // No open task by that name: it stays a new task due that day.
    ["send the deck by wed"],
    // Too few of the title's words.
    ["payroll by wed"],
    // A project is not a task.
    ["portfolio site by wed"],
    // The words after "by" must be a day and nothing else.
    ["payroll report by the client"],
    ["payroll report by wed with Abel"],
    // No "by" at all.
    ["payroll report wed"],
  ])("%s → not a finish-by", (text) => {
    expect(readFinishBy(text, open, nowMs)).toBeNull();
  });

  it("picks the closest title when several match", () => {
    const two: OpenItem[] = [
      { id: "a", title: "Payroll report draft notes", kind: "task" },
      { id: "b", title: "Payroll report", kind: "task" },
    ];
    expect(readFinishBy("payroll report by wed", two, nowMs)?.target.id).toBe("b");
  });

  it("makes one op the capture commands allow", () => {
    const read = readFinishBy("payroll report by wed", open, nowMs);
    expect(read).not.toBeNull();
    if (!read) return;
    const op = finishByOp(read);
    expect(op).toEqual({
      op: "update",
      table: "task_items",
      id: "t1",
      values: { finish_by: WED },
    });
    expect(captureOpsAllowed([op])).toBe(true);
  });
});

describe("finishByChip", () => {
  it("names the day and the task, then what it moves once the week is known", () => {
    const read = { target: open[0] as OpenItem, date: WED };
    expect(finishByChip(read, nowMs).label).toBe("Finish by Wed: Payroll report for November");
    const today = logicalDate(nowMs);
    const pack: PackInput = {
      today,
      days: Array.from({ length: 7 }, (_, n) => ({ date: shiftDate(today, n), capacityMin: 144 })),
      workWeekdays: new Set([1, 2, 3, 4, 5]),
      reportDaily: new Set(),
      tasks: [
        {
          id: "t1",
          title: "Payroll report for November",
          areaId: null,
          areaKind: null,
          leftMin: 60,
          dueDate: null,
          dueAt: null,
          finishBy: null,
          plannedBy: "auto",
          plannedDate: null,
          createdDate: today,
          createdAt: 1,
        },
      ],
    };
    const chip = finishByChip(read, nowMs, pack);
    expect(chip.label).toBe("Finish by Wed: Payroll report for November · moves nothing");
    expect(chip.preview?.taskPlan).toEqual([{ date: today, minutes: 60 }]);
  });
});

describe("todoItems", () => {
  it("matches only tasks to do, every one the packer knows", () => {
    const today = logicalDate(nowMs);
    const todo = (id: string, title: string, createdAt: number) => ({
      id,
      title,
      areaId: null,
      areaKind: null,
      leftMin: 60,
      dueDate: null,
      dueAt: null,
      finishBy: null,
      plannedBy: "auto" as const,
      plannedDate: null,
      createdDate: today,
      createdAt,
    });
    // 30 tasks to do: the one named is the oldest, past the latest 22.
    const tasks = Array.from({ length: 30 }, (_, n) => todo(`t${n}`, `Chore ${n}`, n + 1));
    tasks[0] = todo("old", "Payroll report for November", 0);
    const pack: PackInput = {
      today,
      days: [],
      workWeekdays: new Set([1, 2, 3, 4, 5]),
      reportDaily: new Set(),
      tasks,
    };
    const items = todoItems(pack);
    expect(items).toHaveLength(30);
    expect(readFinishBy("payroll report by wed", items, nowMs)?.target.id).toBe("old");
    // A someday task "Tax return" is not in the packer's list: no finish-by.
    expect(readFinishBy("tax return by wed", items, nowMs)).toBeNull();
  });
});
