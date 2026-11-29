import { describe, expect, it } from "vitest";

import { type LedgerSlot, type MovedTask, packWeek, type PackInput } from "./ledger";
import { movedLine, movedText, shortDay, undoMovedSlots } from "./moved";

// Wednesday 11 Nov 2026.
const days = ["2026-11-11", "2026-11-12", "2026-11-13", "2026-11-14"].map((date) => ({
  date,
  capacityMin: 120,
}));

const slot = (taskId: string, date: string, minutes: number, ink = false): LedgerSlot => ({
  taskId,
  date,
  minutes,
  ink,
});

describe("the Moved line", () => {
  it("says what moved, from which day to which and why", () => {
    const moved: MovedTask[] = [
      { taskId: "i", title: "Invoice", from: "2026-11-12", to: "2026-11-13", reason: "over" },
      { taskId: "p", title: "Payroll", from: "2026-11-13", to: "2026-11-14", reason: "day-off" },
    ];
    expect(shortDay("2026-11-12")).toBe("Thu");
    expect(movedLine(moved)).toBe("Moved 2: Invoice Thu→Fri (Thu full), Payroll Fri→Sat (Fri off)");
    expect(
      movedText({ taskId: "x", title: "Deck", from: "2026-11-13", to: null, reason: "over" }),
    ).toBe("Deck Fri→later (no room this week)");
    expect(
      movedText({
        taskId: "x",
        title: "Deck",
        from: "2026-11-13",
        to: "2026-11-14",
        reason: "finish-by",
      }),
    ).toBe("Deck Fri→Sat (room for a deadline)");
    expect(movedLine([])).toBeNull();
  });

  it("reads the packer's own moved list", () => {
    // Friday is now off: what the last run put there moves on.
    const input: PackInput = {
      today: "2026-11-11",
      days: [
        { date: "2026-11-11", capacityMin: 120 },
        { date: "2026-11-12", capacityMin: 120 },
        { date: "2026-11-13", capacityMin: 0 },
        { date: "2026-11-14", capacityMin: 120 },
        { date: "2026-11-15", capacityMin: 120 },
        { date: "2026-11-16", capacityMin: 120 },
        { date: "2026-11-17", capacityMin: 120 },
      ],
      workWeekdays: new Set([1, 2, 3, 4, 5]),
      reportDaily: new Set(),
      tasks: [
        {
          id: "i",
          title: "Invoice",
          areaId: null,
          areaKind: null,
          leftMin: 60,
          dueDate: null,
          dueAt: null,
          finishBy: null,
          plannedBy: "auto",
          plannedDate: null,
          createdDate: "2026-11-10",
          createdAt: Date.parse("2026-11-10T09:00:00+03:00"),
        },
      ],
      previous: { computedFor: "2026-11-10", slots: [slot("i", "2026-11-13", 60)] },
    };
    const result = packWeek(input);
    const line = movedLine(result.moved);
    expect(line).toMatch(/^Moved 1: Invoice Fri→/);
  });
});

describe("Undo of the night's moves", () => {
  const moved: MovedTask[] = [
    { taskId: "i", title: "Invoice", from: "2026-11-12", to: "2026-11-13", reason: "over" },
  ];

  it("writes back the slots from before when they still fit", () => {
    const previous = [slot("i", "2026-11-12", 60, true), slot("old", "2026-11-10", 30)];
    const current = [slot("i", "2026-11-13", 60)];
    expect(undoMovedSlots(previous, current, moved, days)).toEqual([
      slot("i", "2026-11-12", 60, true),
    ]);
  });

  it("puts back a task the re-pack pushed out of the week", () => {
    const later: MovedTask[] = [
      { taskId: "d", title: "Deck", from: "2026-11-13", to: null, reason: "over" },
    ];
    const previous = [slot("d", "2026-11-13", 90, true), slot("i", "2026-11-12", 60)];
    const current = [slot("i", "2026-11-12", 60)];
    expect(undoMovedSlots(previous, current, later, days)).toEqual(previous);
  });

  it("drops a task finished since, and refuses when it can't be done", () => {
    const previous = [slot("i", "2026-11-12", 60, true), slot("gone", "2026-11-12", 30)];
    expect(undoMovedSlots(previous, [slot("i", "2026-11-13", 60)], moved, days)).toEqual([
      slot("i", "2026-11-12", 60, true),
    ]);
    // A task the old plan never had would be left out.
    expect(
      undoMovedSlots(
        previous,
        [slot("i", "2026-11-13", 60), slot("new", "2026-11-12", 30)],
        moved,
        days,
      ),
    ).toBeNull();
    // Thursday would be far over what it holds.
    expect(
      undoMovedSlots(
        [slot("i", "2026-11-12", 100), slot("j", "2026-11-12", 60)],
        [slot("i", "2026-11-13", 100), slot("j", "2026-11-12", 60)],
        moved,
        days,
      ),
    ).toBeNull();
    expect(undoMovedSlots(previous, [], [], days)).toBeNull();
  });
});
