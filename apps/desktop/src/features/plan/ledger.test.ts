import { describe, expect, it } from "vitest";

import { shiftDate } from "./carry";
import {
  chunkMin,
  dayCapacity,
  type LedgerSlot,
  MAX_MULTI_DAY,
  MOVE_OVER_MIN,
  type PackInput,
  type PackResult,
  type PackTask,
  packWeek,
  workdayBefore,
} from "./ledger";

// Monday 30 Nov 2026; the week runs to Sunday 6 Dec.
const TODAY = "2026-11-30";
const TOMORROW = "2026-12-01";
const day = (n: number) => shiftDate(TODAY, n);
const WORK = new Set([1, 2, 3, 4, 5]);
const CAP = 144;

let made = 0;
function task(id: string, over: Partial<PackTask> = {}): PackTask {
  made += 1;
  return {
    id,
    title: id,
    areaId: null,
    areaKind: null,
    leftMin: 60,
    dueDate: null,
    dueAt: null,
    finishBy: null,
    plannedBy: "auto",
    plannedDate: null,
    createdDate: TODAY,
    createdAt: made,
    ...over,
  };
}

const week = (cap: number | ((n: number) => number) = CAP, from = TODAY) =>
  Array.from({ length: 7 }, (_, n) => ({
    date: shiftDate(from, n),
    capacityMin: typeof cap === "number" ? cap : cap(n),
  }));

function pack(tasks: PackTask[], extra: Partial<PackInput> = {}): PackResult {
  return packWeek({
    today: TODAY,
    days: week(),
    workWeekdays: WORK,
    tasks,
    reportDaily: new Set(),
    ...extra,
  });
}

const daysOf = (result: PackResult, id: string) =>
  result.slots.filter((slot) => slot.taskId === id).map((slot) => slot.date);
const onDay = (result: PackResult, date: string) =>
  result.slots.filter((slot) => slot.date === date).map((slot) => slot.taskId);
const loadOf = (result: PackResult, date: string) =>
  result.slots.filter((slot) => slot.date === date).reduce((sum, slot) => sum + slot.minutes, 0);
const minutesOf = (result: PackResult, id: string) =>
  result.slots.filter((slot) => slot.taskId === id).reduce((sum, slot) => sum + slot.minutes, 0);
const previous = (result: PackResult, computedFor = TODAY) => ({
  computedFor,
  slots: result.slots,
});
const inkOf = (slots: LedgerSlot[]) => slots.filter((slot) => slot.date <= TOMORROW);

describe("dayCapacity", () => {
  it("is the good day at the cold-start factor, cut by free time, a light day and off", () => {
    expect(dayCapacity({})).toBe(144); // 4 h × 60 × 0.6
    expect(dayCapacity({ goodHours: 5 })).toBe(180);
    expect(dayCapacity({ freeMin: 100 })).toBe(60);
    expect(dayCapacity({ freeMin: 600 })).toBe(144);
    expect(dayCapacity({ mode: "light" })).toBe(72);
    expect(dayCapacity({ mode: "off" })).toBe(0);
    expect(dayCapacity({ goodHours: Number.NaN })).toBe(144);
  });
});

describe("helpers", () => {
  it("finds the working day before a deadline", () => {
    expect(workdayBefore("2026-12-02", WORK)).toBe("2026-12-01"); // Wed → Tue
    expect(workdayBefore("2026-11-30", WORK)).toBe("2026-11-27"); // Mon → Fri
  });

  it("chunks are at least 30 min or a quarter of what is left", () => {
    expect(chunkMin(400)).toBe(100);
    expect(chunkMin(80)).toBe(30);
    expect(chunkMin(20)).toBe(20);
  });
});

describe("packWeek", () => {
  it("gives every task a day, in order, without filling a day past its capacity", () => {
    const tasks = ["a", "b", "c", "d", "e"].map((id) => task(id));
    const result = pack(tasks);
    expect(onDay(result, TODAY)).toEqual(["a", "b"]);
    expect(onDay(result, TOMORROW)).toEqual(["c", "d"]);
    expect(onDay(result, day(2))).toEqual(["e"]);
    for (let n = 0; n < 7; n++) expect(loadOf(result, day(n))).toBeLessThanOrEqual(CAP);
    expect(result.slots.filter((slot) => slot.ink).map((slot) => slot.date)).toEqual([
      TODAY,
      TODAY,
      TOMORROW,
      TOMORROW,
    ]);
    expect(result.late).toEqual([]);
  });

  it("skips off and away days", () => {
    const result = pack(
      ["a", "b", "c"].map((id) => task(id)),
      { days: week((n) => (n === 0 || n === 1 ? 0 : CAP)) },
    );
    expect(onDay(result, TODAY)).toEqual([]);
    expect(onDay(result, day(2))).toEqual(["a", "b"]);
  });

  describe("ink and pencil", () => {
    const base = () => ["a", "b", "c", "d", "e", "f"].map((id) => task(id));

    it("a capture never changes an ink day, even an older-looking one", () => {
      const tasks = base();
      const first = pack(tasks);
      // Made weeks ago (its virtual finish-by has passed) but captured just now.
      const capture = task("new", { createdDate: day(-30), createdAt: 0 });
      const second = pack([...tasks, capture], { previous: previous(first) });
      expect(inkOf(second.slots)).toEqual(inkOf(first.slots));
      expect(daysOf(second, "new")[0]).toBe(day(2));
    });

    it("a capture due by tomorrow does go on an ink day", () => {
      const tasks = base();
      const first = pack(tasks);
      const urgent = task("bank", { dueDate: TOMORROW, leftMin: 30 });
      const second = pack([...tasks, urgent], { previous: previous(first) });
      expect([TODAY, TOMORROW]).toContain(daysOf(second, "bank")[0]);
      // It took the room of a task without a deadline, which is listed as moved.
      expect(second.moved.map((move) => move.reason)).toEqual(["finish-by"]);
      expect(second.moved[0]?.from).toBe(TOMORROW);
    });

    it("a far finish-by never goes on an ink day, even when the pencil days are full", () => {
      // Each pencil day is full with a task you dated; the ink days have room.
      const fill = [2, 3, 4, 5, 6].map((n) =>
        task(`f${n}`, { plannedBy: "user", plannedDate: day(n), leftMin: CAP }),
      );
      const first = pack(fill);
      expect(loadOf(first, TODAY)).toBe(0);
      const later = task("later", { finishBy: shiftDate(TODAY, 60), leftMin: 30 });
      const second = pack([...fill, later], { previous: previous(first) });
      expect(inkOf(second.slots)).toEqual(inkOf(first.slots));
      expect(daysOf(second, "later").every((date) => date > TOMORROW)).toBe(true);
    });

    it("a job's deadline the day after tomorrow uses tomorrow's ink, its finish-by", () => {
      const tasks = base();
      const first = pack(tasks);
      const job = task("report", { areaKind: "work", dueDate: day(2), leftMin: 60 });
      const second = pack([...tasks, job], { previous: previous(first) });
      expect(daysOf(second, "report").every((date) => date <= TOMORROW)).toBe(true);
      expect(second.late).toEqual([]);
    });

    it("on a new day, yesterday's tomorrow stays and the new tomorrow is filled from pencil", () => {
      const tasks = base();
      const yesterday = packWeek({
        today: day(-1),
        days: week(CAP, day(-1)),
        workWeekdays: WORK,
        tasks,
        reportDaily: new Set(),
      });
      // a and b were done yesterday.
      const open = tasks.filter((t) => t.id !== "a" && t.id !== "b");
      const result = pack(open, { previous: previous(yesterday, day(-1)) });
      expect(onDay(result, TODAY)).toEqual(onDay(yesterday, TODAY));
      expect(onDay(result, TOMORROW)).toEqual(onDay(yesterday, TOMORROW));
      expect(result.moved).toEqual([]);
    });

    it("re-running with its own result changes nothing", () => {
      const tasks = [
        ...base(),
        task("big", { leftMin: 400 }),
        task("dated", { plannedBy: "user", plannedDate: day(4), leftMin: 200 }),
        task("due", { dueDate: day(3), areaId: "joba", areaKind: "work", leftMin: 90 }),
        task("job", { areaId: "jobb", areaKind: "work", leftMin: 45 }),
      ];
      const extra = { reportDaily: new Set(["joba", "jobb"]) };
      const first = pack(tasks, extra);
      const second = pack(tasks, { ...extra, previous: previous(first) });
      expect(second.slots).toEqual(first.slots);
      expect(second.moved).toEqual([]);
      const third = pack(tasks, { ...extra, previous: previous(second) });
      expect(third.slots).toEqual(first.slots);
    });

    it("a pencil task stays put unless its day is 15 min or more over", () => {
      const tasks = ["a", "b", "c", "d", "e"].map((id) => task(id));
      const first = pack(tasks); // e on day 2
      // Day 2 shrinks: e would be 10 min over, so it stays.
      const stays = pack(tasks, {
        previous: previous(first),
        days: week((n) => (n === 2 ? 50 : CAP)),
      });
      expect(daysOf(stays, "e")).toEqual([day(2)]);
      expect(MOVE_OVER_MIN).toBe(15);
      // 20 min over: it moves, and the move is listed.
      const moves = pack(tasks, {
        previous: previous(first),
        days: week((n) => (n === 2 ? 40 : CAP)),
      });
      expect(daysOf(moves, "e")).toEqual([day(3)]);
      expect(moves.moved).toEqual([
        { taskId: "e", title: "e", from: day(2), to: day(3), reason: "over" },
      ]);
    });

    it("a day called off moves its tasks and says why", () => {
      const tasks = ["a", "b", "c", "d", "e"].map((id) => task(id));
      const first = pack(tasks);
      const result = pack(tasks, {
        previous: previous(first),
        days: week((n) => (n === 2 ? 0 : CAP)),
      });
      expect(result.moved).toEqual([
        { taskId: "e", title: "e", from: day(2), to: day(3), reason: "day-off" },
      ]);
    });

    it("work done since comes off the task's first slot", () => {
      const big = task("big", { leftMin: 300 });
      const yesterday = packWeek({
        today: day(-1),
        days: week(CAP, day(-1)),
        workWeekdays: WORK,
        tasks: [big],
        reportDaily: new Set(),
      });
      expect(daysOf(yesterday, "big")).toEqual([day(-1), TODAY, TOMORROW]);
      // A new day with yesterday's chunk done: the chunks still ahead stay.
      const left = minutesOf(yesterday, "big") - (yesterday.slots[0]?.minutes ?? 0);
      const today = pack([{ ...big, leftMin: left }], { previous: previous(yesterday, day(-1)) });
      expect(today.slots.map((slot) => [slot.date, slot.minutes])).toEqual(
        yesterday.slots.slice(1).map((slot) => [slot.date, slot.minutes]),
      );
      expect(today.moved).toEqual([]);
    });
  });

  describe("daily job mix", () => {
    const jobs = new Set(["joba", "jobb"]);
    const jobA = (id: string) => task(id, { areaId: "joba", areaKind: "work" });

    it("puts a task from each daily-report job on today and tomorrow", () => {
      const tasks = [
        jobA("a1"),
        jobA("a2"),
        jobA("a3"),
        jobA("a4"),
        jobA("a5"),
        task("b1", { areaId: "jobb", areaKind: "work" }),
        task("b2", { areaId: "jobb", areaKind: "work" }),
      ];
      const without = pack(tasks);
      expect(onDay(without, TODAY)).not.toContain("b1");
      const result = pack(tasks, { reportDaily: jobs });
      for (const date of [TODAY, TOMORROW]) {
        const areas = onDay(result, date).map((id) => tasks.find((t) => t.id === id)?.areaId);
        expect(areas, date).toContain("joba");
        expect(areas, date).toContain("jobb");
        expect(loadOf(result, date) - CAP).toBeLessThan(MOVE_OVER_MIN);
      }
    });

    it("leaves a job with no open tasks alone, and weekends unmixed", () => {
      const tasks = ["a", "b", "c", "d", "e"].map((id) => jobA(id));
      const result = pack(tasks, { reportDaily: jobs });
      expect(onDay(result, TODAY)).toEqual(["a", "b"]);
      const saturday = "2026-12-05";
      const weekend = packWeek({
        today: saturday,
        days: week(CAP, saturday),
        workWeekdays: WORK,
        tasks: [
          ...["a", "b", "c"].map((id) => task(id, { createdDate: saturday })),
          task("b1", { areaId: "jobb", areaKind: "work", createdDate: saturday }),
        ],
        reportDaily: jobs,
      });
      expect(onDay(weekend, saturday)).toEqual(["a", "b"]);
    });
  });

  describe("deadlines", () => {
    it("packs a finish-by first, taking the room of tasks without one", () => {
      const filler = Array.from({ length: 14 }, (_, n) => task(`f${n}`, { leftMin: 72 }));
      const urgent = task("payroll", { finishBy: day(2), leftMin: 300 });
      const first = pack(filler);
      const result = pack([...filler, urgent], { previous: previous(first) });
      expect(minutesOf(result, "payroll")).toBe(300);
      expect(daysOf(result, "payroll").every((date) => date <= day(2))).toBe(true);
      expect(result.late).toEqual([]);
      expect(result.moved.length).toBeGreaterThan(0);
      expect(result.moved.every((move) => move.reason === "finish-by")).toBe(true);
    });

    it("orders urgent tasks by least slack", () => {
      // Same finish-by; the bigger one has less slack and goes first.
      const small = task("small", { finishBy: day(3), leftMin: 30 });
      const big = task("big", { finishBy: day(3), leftMin: 400 });
      const result = pack([small, big]);
      expect(daysOf(result, "big")[0]).toBe(TODAY);
      expect(onDay(result, TODAY)[0]).toBe("big");
    });

    it("a job's deadline is hard: done a working day before", () => {
      const due = task("report", { areaId: "joba", areaKind: "work", dueDate: day(2) });
      const filler = Array.from({ length: 4 }, (_, n) => task(`f${n}`, { leftMin: 72 }));
      const result = pack([...filler, due]);
      expect([TODAY, TOMORROW]).toContain(daysOf(result, "report")[0]);
    });

    it("lists a task that can't make its finish-by", () => {
      const result = pack([task("huge", { finishBy: TOMORROW, leftMin: 600 })]);
      expect(result.late).toEqual([
        { taskId: "huge", title: "huge", finishBy: TOMORROW, shortMin: 600 - 288 },
      ]);
    });

    it("a task with no deadline can't starve: its virtual finish-by pulls it forward", () => {
      const newer = Array.from({ length: 10 }, (_, n) => task(`n${n}`, { leftMin: 72 }));
      const first = pack(newer); // fills the week
      const old = task("old", { createdDate: day(-20), createdAt: -1, leftMin: 72 });
      const result = pack([...newer, old], { previous: previous(first) });
      // Today and tomorrow are ink; the first pencil day takes the old task.
      expect(daysOf(result, "old")).toEqual([day(2)]);
    });
  });

  describe("big tasks", () => {
    it("splits into daily chunks of at least a quarter, on consecutive days", () => {
      const result = pack([task("thesis", { leftMin: 400 })]);
      const slots = result.slots.filter((slot) => slot.taskId === "thesis");
      expect(slots.map((slot) => slot.date)).toEqual([TODAY, TOMORROW, day(2)]);
      expect(slots.reduce((sum, slot) => sum + slot.minutes, 0)).toBe(400);
      for (const slot of slots) expect(slot.minutes).toBeGreaterThanOrEqual(100);
    });

    it("keeps at most two tasks spread over several days at once", () => {
      const ids = ["one", "two", "three"];
      const result = pack(ids.map((id) => task(id, { leftMin: 400 })));
      // The third waits for the first to end, then still gets a day.
      expect(daysOf(result, "one")).toEqual([TODAY, TOMORROW, day(2)]);
      const [start] = daysOf(result, "three");
      expect(start !== undefined && start > day(2)).toBe(true);
      for (let n = 0; n < 7; n++) {
        const open = ids.filter((id) => {
          const days = daysOf(result, id);
          const [from] = days;
          const to = days[days.length - 1];
          return days.length >= 2 && !!from && !!to && from <= day(n) && day(n) <= to;
        });
        expect(open.length).toBeLessThanOrEqual(MAX_MULTI_DAY);
      }
    });
  });

  describe("your days", () => {
    it("a task you dated stays on its day, even a full one", () => {
      const filler = Array.from({ length: 6 }, (_, n) => task(`f${n}`, { leftMin: 72 }));
      const dated = task("dentist prep", { plannedBy: "user", plannedDate: day(1), leftMin: 60 });
      const result = pack([...filler, dated]);
      expect(daysOf(result, "dentist prep")).toEqual([TOMORROW]);
      // Dated past the week: no slot yet.
      const far = pack([task("later", { plannedBy: "user", plannedDate: day(9) })]);
      expect(far.slots).toEqual([]);
    });

    it("a dated task bigger than a day keeps its ink when run again", () => {
      const big = task("big", { plannedBy: "user", plannedDate: TODAY, leftMin: 300 });
      const first = pack([big]);
      expect(daysOf(first, "big")).toEqual([TODAY, TOMORROW, day(2)]);
      const second = pack([big], { previous: previous(first) });
      expect(second.slots).toEqual(first.slots);
    });

    it("an auto task moved to a later day (Not today, a carry) is placed from that day on", () => {
      const result = pack([task("x", { plannedBy: "auto", plannedDate: day(4) })]);
      expect(daysOf(result, "x")).toEqual([day(4)]);
      // A planned day already past is no bound: the packer places it.
      const old = pack([task("y", { plannedBy: "auto", plannedDate: day(-2) })]);
      expect(daysOf(old, "y")).toEqual([TODAY]);
    });

    it("a pinned task and one pulled ahead go on today", () => {
      const tasks = ["a", "b", "c"].map((id) => task(id));
      const first = pack(tasks);
      const result = pack([...tasks, task("pin", { pinned: true })], {
        previous: previous(first),
        aheadPull: new Set(["c"]),
      });
      expect(onDay(result, TODAY)).toEqual(expect.arrayContaining(["pin", "c"]));
    });

    it("moving a task you dated is reported as dated", () => {
      const tasks = ["a", "b", "c"].map((id) => task(id));
      const first = pack(tasks);
      const redated = tasks.map((t) =>
        t.id === "c" ? { ...t, plannedBy: "user" as const, plannedDate: day(5) } : t,
      );
      const result = pack(redated, { previous: previous(first) });
      expect(result.moved).toEqual([
        { taskId: "c", title: "c", from: TOMORROW, to: day(5), reason: "dated" },
      ]);
    });
  });

  it("plans a later step after the step before it", () => {
    const steps = [
      task("s2", { parentId: "p", stepNo: 2, leftMin: 120 }),
      task("s1", { parentId: "p", stepNo: 1, leftMin: 120 }),
    ];
    const result = pack(steps);
    expect(daysOf(result, "s1")).toEqual([TODAY]);
    expect(daysOf(result, "s2")).toEqual([TOMORROW]);
  });
});

describe("Forward time (#234)", () => {
  // Each day keeps 60 of its 144 min for the Forward bars.
  const kept = week().map((d) => ({ ...d, forwardMin: 60 }));

  it("keeps the Forward time free of other work", () => {
    const result = pack([task("job", { leftMin: 120 })], { days: kept });
    // 144 − 60 = 84 a day for other work: 84 today, the rest tomorrow.
    expect(loadOf(result, TODAY)).toBe(84);
    expect(minutesOf(result, "job")).toBe(120);
  });

  it("lets a Forward task use it, and other work the rest", () => {
    const result = pack(
      [task("apply", { leftMin: 30, forward: true }), task("job", { leftMin: 120 })],
      { days: kept },
    );
    expect(daysOf(result, "apply")).toEqual([TODAY]);
    // The application took 30 of the 60 kept: other work still gets 84.
    const job = result.slots.find((slot) => slot.taskId === "job" && slot.date === TODAY);
    expect(job?.minutes).toBe(84);
  });

  it("keeps nothing with no Forward time set", () => {
    expect(loadOf(pack([task("job", { leftMin: 120 })]), TODAY)).toBe(120);
  });
});
