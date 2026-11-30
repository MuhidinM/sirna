/**
 * The week packer (T-095, R-DAY-02; plan v3 "Ink and pencil"): every open task
 * gets a day, never a clock time. Today and tomorrow are ink: they hold what
 * the last run gave them. The five days after are pencil and re-flow.
 *
 * Built from the ideas of `carry.ts` (runChain/book): days are filled in
 * order and a task's minutes come off what it still needs, but a day here is
 * a bucket of minutes, not clock blocks, and an open task is never finished
 * at 0 (time left keeps its floor; left.ts). Pure: the loader and writer are
 * in ledgerRun.ts.
 *
 * Order of work:
 * 1. Ink days the last run already made keep their slots.
 * 2. Tasks you dated (or pinned, or pulled ahead) go on their day. A task
 *    the system moved to a later day ("Not today", a night carry: planned
 *    by auto with a future date) is not placed before that day.
 * 3. Pass 1: every other task keeps its pencil slot while that day is less
 *    than 15 min over and the slot is still before its finish-by.
 * 4. Pass 2: the rest, most urgent first: finish-by and hard deadlines by
 *    least slack, then by finish-by (a task with no deadline has a virtual
 *    one 14 days after it was made, so it can't starve). A task that would
 *    miss its finish-by takes room from less urgent tasks before it.
 * 5. Daily job mix: on a workday, each area that reports daily gets a task
 *    on each ink day.
 *
 * Forward time (#234): a day can keep minutes for the Forward bars
 * (`forwardMin`). Forward tasks fill them first; other tasks don't take them.
 */
import { isoWeekday, shiftDate } from "./carry";

/** Days the ledger covers: today and the six after it. */
export const LEDGER_DAYS = 7;
/** A day you'd call good, in hours, until you set `day.good_hours`. */
export const DEFAULT_GOOD_HOURS = 4;
/** Plans use 60% of the good day until Sirna learns your real pace (P6). */
export const COLD_START_FACTOR = 0.6;
/** A kept task moves only when its day would be this many minutes over. */
export const MOVE_OVER_MIN = 15;
/** The smallest daily chunk of a big task (or 25% of its time left). */
export const MIN_CHUNK_MIN = 30;
/** At most this many tasks spread over several days at once. */
export const MAX_MULTI_DAY = 2;
/** A task with no deadline gets a virtual finish-by this many days after it was made. */
export const VIRTUAL_DEADLINE_DAYS = 14;
/** A task with no estimate is planned as this long. */
export const DEFAULT_ESTIMATE_MIN = 30;

/** A day's mode (`day_marks`, #196): off plans nothing, light plans half. */
export type DayMode = "normal" | "light" | "off" | "crunch";

/**
 * The minutes a day can take: the good day (hours × 60) times the cold-start
 * factor, cut to the free time left after set times when that is known.
 * Off: 0 (an away day reads as off, day_status.sql). Light: half.
 */
export function dayCapacity({
  goodHours = DEFAULT_GOOD_HOURS,
  freeMin,
  mode = "normal",
}: {
  goodHours?: number;
  /** Free minutes after anchors (prayers, calls, timed tasks), when known. */
  freeMin?: number;
  mode?: DayMode;
}): number {
  if (mode === "off") return 0;
  const hours = Number.isFinite(goodHours) && goodHours > 0 ? goodHours : DEFAULT_GOOD_HOURS;
  const minutes = freeMin === undefined ? hours * 60 : Math.min(hours * 60, Math.max(0, freeMin));
  const capacity = minutes * COLD_START_FACTOR;
  return Math.round(mode === "light" ? capacity / 2 : capacity);
}

export interface PackTask {
  id: string;
  title: string;
  areaId: string | null;
  /** The area's kind: a 'work' area's deadline is hard. */
  areaKind: string | null;
  /** Minutes still needed (time left, with its floor). */
  leftMin: number;
  /** The deadline, local YYYY-MM-DD. */
  dueDate: string | null;
  /** Set for a timed deadline: it is hard. */
  dueAt: number | null;
  /** "Finish this by Wed", local YYYY-MM-DD. */
  finishBy: string | null;
  plannedBy: "user" | "auto";
  plannedDate: string | null;
  /** Chosen for today (your top pick): it stays on today. */
  pinned?: boolean;
  /** The logical date it was made. */
  createdDate: string;
  createdAt: number;
  /** A step of a split task: planned after the steps before it. */
  parentId?: string | null;
  stepNo?: number | null;
  /** Forward work (a forward_kind, or in a Forward area): it may use the day's Forward time. */
  forward?: boolean;
}

export interface PackDay {
  date: string;
  capacityMin: number;
  /** Minutes of the capacity kept for Forward work while a bar is behind (#234). */
  forwardMin?: number;
}

export interface LedgerSlot {
  taskId: string;
  date: string;
  minutes: number;
  ink: boolean;
}

export interface PackInput {
  /** The logical date the ledger starts on. */
  today: string;
  /** Today and the days after it, in order (LEDGER_DAYS of them). */
  days: PackDay[];
  /** ISO weekdays (Monday = 1) you work: the job mix and hard deadlines use them. */
  workWeekdays: ReadonlySet<number>;
  tasks: PackTask[];
  /** Areas that report daily (`area_items.report_daily`). */
  reportDaily: ReadonlySet<string>;
  /** The last run: its slots, and the logical date it ran on. */
  previous?: { computedFor: string | null; slots: LedgerSlot[] };
  /** Tasks you pulled ahead onto today. */
  aheadPull?: ReadonlySet<string>;
}

/**
 * Why a task left its day: its day got too full, the day is off, a task with
 * an earlier finish-by took the room, the daily job mix, you dated it
 * elsewhere, or the week re-flowed around it.
 */
export type MoveReason = "over" | "day-off" | "finish-by" | "job-mix" | "dated" | "reflow";

export interface MovedTask {
  taskId: string;
  title: string;
  from: string;
  /** null: no room this week. */
  to: string | null;
  reason: MoveReason;
}

export interface LateTask {
  taskId: string;
  title: string;
  finishBy: string;
  /** Minutes still missing at the end of the finish-by day. */
  shortMin: number;
}

export interface PackResult {
  slots: LedgerSlot[];
  /** Tasks whose first day changed since the last run (the night review line). */
  moved: MovedTask[];
  /** Tasks that won't make their finish-by within the week. */
  late: LateTask[];
}

interface Info {
  task: PackTask;
  need: number;
  /** The finish-by the packer aims at (before clamping to today). */
  finishBy: string;
  /** False for a virtual finish-by (no deadline). */
  real: boolean;
  /** A finish-by you set, or a hard deadline. */
  urgent: boolean;
  slack: number;
  rank: number;
  /** May go on an ink day the last run made. */
  canInk: boolean;
  /** The day it must start on: yours, a pin, or pulled ahead. */
  fixedDay: string | null;
  /** Not placed before this day: moved on by the system (planned by auto, a future date). */
  notBefore: string | null;
  /** Dated after the ledger's last day: no slot this week. */
  beyond: boolean;
  /** The open step before it, if any. */
  before: Info | null;
}

const DAY_MS = 86_400_000;

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

const maxDate = (a: string, b: string) => (a > b ? a : b);
const minDate = (a: string, b: string) => (a < b ? a : b);

/** The working day before `date` (deadline − 1 working day). */
export function workdayBefore(date: string, workWeekdays: ReadonlySet<number>): string {
  let day = shiftDate(date, -1);
  for (let i = 0; i < 7 && workWeekdays.size > 0; i++) {
    if (workWeekdays.has(isoWeekday(day))) return day;
    day = shiftDate(day, -1);
  }
  return shiftDate(date, -1);
}

/** The smallest daily chunk for a task with `left` minutes to go. */
export function chunkMin(left: number): number {
  return Math.min(left, Math.max(MIN_CHUNK_MIN, Math.ceil(left * 0.25)));
}

/** Where a task aims to be done: its finish-by, deadline, or the virtual one. */
function aimFor(
  task: PackTask,
  workWeekdays: ReadonlySet<number>,
): { finishBy: string; real: boolean; urgent: boolean } {
  const hard = task.dueAt !== null || task.areaKind === "work";
  const dates: string[] = [];
  if (task.finishBy) dates.push(task.finishBy);
  if (task.dueDate) dates.push(hard ? workdayBefore(task.dueDate, workWeekdays) : task.dueDate);
  if (dates.length === 0)
    return {
      finishBy: shiftDate(task.createdDate, VIRTUAL_DEADLINE_DAYS),
      real: false,
      urgent: false,
    };
  return {
    finishBy: dates.reduce(minDate),
    real: true,
    urgent: !!task.finishBy || (!!task.dueDate && hard),
  };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? (sorted[mid] ?? 0) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

/** Most urgent first. */
function compare(a: Info, b: Info): number {
  if (a.urgent !== b.urgent) return a.urgent ? -1 : 1;
  if (a.urgent && a.slack !== b.slack) return a.slack - b.slack;
  if (a.finishBy !== b.finishBy) return a.finishBy < b.finishBy ? -1 : 1;
  const aParent = a.task.parentId ?? null;
  if (aParent !== null && aParent === (b.task.parentId ?? null))
    return (a.task.stepNo ?? 0) - (b.task.stepNo ?? 0);
  return a.task.createdAt - b.task.createdAt || a.task.id.localeCompare(b.task.id);
}

export function packWeek(input: PackInput): PackResult {
  const { today } = input;
  const dates = input.days.map((day) => day.date);
  const capacity = new Map(input.days.map((day) => [day.date, Math.max(0, day.capacityMin)]));
  const last = dates[dates.length - 1] ?? today;
  const tomorrow = shiftDate(today, 1);
  const inkDates = dates.filter((date) => date <= tomorrow);
  const isWorkday = (date: string) => input.workWeekdays.has(isoWeekday(date));
  const cap = (date: string) => capacity.get(date) ?? 0;

  // Ink the last run made: its today and tomorrow, where they are still ahead.
  const ranOn = input.previous?.computedFor ?? null;
  const frozen = new Set<string>(
    ranOn !== null && ranOn <= today
      ? inkDates.filter((date) => date === ranOn || date === shiftDate(ranOn, 1))
      : [],
  );

  const typical = median([...capacity.values()].filter((minutes) => minutes > 0)) || 144;
  const pulled = input.aheadPull ?? new Set<string>();

  // --- Each task's aim and rank ---
  const infos: Info[] = input.tasks
    .filter((task) => task.leftMin > 0)
    .map((task) => {
      const aim = aimFor(task, input.workWeekdays);
      const clamped = maxDate(aim.finishBy, today);
      const need = Math.round(task.leftMin);
      const fixedDay =
        task.pinned || pulled.has(task.id)
          ? today
          : task.plannedBy === "user" && task.plannedDate && task.plannedDate >= today
            ? task.plannedDate
            : null;
      const notBefore =
        fixedDay === null &&
        task.plannedBy === "auto" &&
        task.plannedDate &&
        task.plannedDate > today
          ? task.plannedDate
          : null;
      return {
        task,
        need,
        finishBy: aim.finishBy,
        real: aim.real,
        urgent: aim.urgent,
        slack: daysBetween(today, clamped) + 1 - Math.ceil(need / typical),
        rank: 0,
        canInk: false,
        fixedDay,
        notBefore,
        beyond: (fixedDay ?? notBefore ?? today) > last,
        before: null,
      };
    });
  const byId = new Map(infos.map((info) => [info.task.id, info]));

  // Steps: a step is planned after the one before it, so it takes on the
  // urgency of the steps after it (they can't start before it ends).
  const chains = new Map<string, Info[]>();
  for (const info of infos) {
    const parent = info.task.parentId;
    if (parent) chains.set(parent, [...(chains.get(parent) ?? []), info]);
  }
  for (const chain of chains.values()) {
    chain.sort((a, b) => (a.task.stepNo ?? 0) - (b.task.stepNo ?? 0));
    for (let i = chain.length - 2; i >= 0; i--) {
      const step = chain[i];
      const next = chain[i + 1];
      if (!step || !next) continue;
      step.finishBy = minDate(step.finishBy, next.finishBy);
      step.urgent ||= next.urgent;
      step.real ||= next.real;
      step.slack = Math.min(step.slack, next.slack);
    }
    for (let i = 1; i < chain.length; i++) {
      const step = chain[i];
      if (step) step.before = chain[i - 1] ?? null;
    }
  }
  // Ink takes a finish-by placement only: a deadline by tomorrow, or a
  // finish-by (yours, or a hard deadline's working day before) inside the
  // week. place() tries pencil days first, so ink is used only when the
  // finish-by is on an ink day or the pencil days before it can't hold it.
  for (const info of infos) {
    const due = info.task.dueDate;
    info.canInk =
      (info.urgent && maxDate(info.finishBy, today) <= last) || (!!due && due <= tomorrow);
  }
  infos.sort(compare);
  infos.forEach((info, index) => (info.rank = index));

  // --- The ledger being built ---
  const load = new Map<string, number>();
  const placed = new Map<string, Map<string, number>>();
  const reasons = new Map<string, MoveReason>();
  const slotsOf = (id: string) => placed.get(id) ?? new Map<string, number>();
  const placedMin = (id: string) => [...slotsOf(id).values()].reduce((sum, m) => sum + m, 0);
  const remaining = (info: Info) => info.need - placedMin(info.task.id);
  // Forward time: what a day keeps for Forward work, less what Forward tasks
  // already took of it. Other tasks see the day that much smaller.
  const keep = new Map(input.days.map((day) => [day.date, Math.max(0, day.forwardMin ?? 0)]));
  const forwardIds = new Set(input.tasks.filter((task) => task.forward).map((task) => task.id));
  const forwardLoad = new Map<string, number>();
  const held = (date: string) =>
    Math.max(0, Math.min(keep.get(date) ?? 0, cap(date)) - (forwardLoad.get(date) ?? 0));
  const room = (date: string, info?: Info) =>
    cap(date) - (load.get(date) ?? 0) - (info?.task.forward ? 0 : held(date));
  const add = (id: string, date: string, minutes: number) => {
    if (minutes <= 0) return;
    const slots = slotsOf(id);
    slots.set(date, (slots.get(date) ?? 0) + minutes);
    placed.set(id, slots);
    load.set(date, (load.get(date) ?? 0) + minutes);
    if (forwardIds.has(id)) forwardLoad.set(date, (forwardLoad.get(date) ?? 0) + minutes);
  };
  const remove = (id: string, date: string) => {
    const slots = slotsOf(id);
    const minutes = slots.get(date) ?? 0;
    slots.delete(date);
    load.set(date, (load.get(date) ?? 0) - minutes);
    if (forwardIds.has(id)) forwardLoad.set(date, (forwardLoad.get(date) ?? 0) - minutes);
    return minutes;
  };
  /**
   * The first day `info` may start spreading over several days on: at most
   * MAX_MULTI_DAY such tasks are open at once, so with that many placed it
   * waits until the one that ends first is done. null: from any day.
   */
  const spreadFrom = (info: Info): string | null => {
    const ends = [...placed]
      .filter(([id, slots]) => id !== info.task.id && slots.size >= 2)
      .map(([, slots]) => [...slots.keys()].sort().pop() ?? today)
      .sort();
    const end = ends[ends.length - MAX_MULTI_DAY];
    return end === undefined ? null : shiftDate(end, 1);
  };
  const note = (id: string, reason: MoveReason) => {
    if (!reasons.has(id)) reasons.set(id, reason);
  };
  /** The first day a task may go on, or null while the step before it has no day. */
  const earliestFor = (info: Info): string | null => {
    let earliest = today;
    if (info.fixedDay) earliest = maxDate(earliest, info.fixedDay);
    if (info.notBefore) earliest = maxDate(earliest, info.notBefore);
    if (info.before) {
      const days = [...slotsOf(info.before.task.id).keys()].sort();
      const lastDay = days[days.length - 1];
      if (lastDay === undefined) return null;
      earliest = maxDate(earliest, lastDay);
    }
    return earliest;
  };

  const previous = new Map<string, Map<string, number>>();
  for (const slot of input.previous?.slots ?? []) {
    const slots = previous.get(slot.taskId) ?? new Map<string, number>();
    slots.set(slot.date, slot.minutes);
    previous.set(slot.taskId, slots);
  }

  // 1. Ink the last run made stays as it was. A task on your day keeps the
  //    chunks after that day only when the last run started it there too.
  for (const info of infos) {
    const id = info.task.id;
    const fixed = info.fixedDay;
    const startedThere = fixed !== null && !!previous.get(id)?.has(fixed);
    for (const [date, minutes] of [...(previous.get(id) ?? [])].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      if (!frozen.has(date)) continue;
      if (fixed !== null && (date < fixed || !startedThere)) {
        note(id, "dated");
        continue;
      }
      // Moved on ("Not today"): its ink moves to that day when that day is ink too.
      const later = info.notBefore;
      if (later !== null && date < later) {
        note(id, "dated");
        if (frozen.has(later) && cap(later) > 0) add(id, later, Math.min(minutes, remaining(info)));
        continue;
      }
      if (cap(date) === 0) {
        note(id, "day-off");
        continue;
      }
      add(id, date, Math.min(minutes, remaining(info)));
    }
  }

  // 2. Your days: dated, pinned or pulled ahead. A big one starts there and spreads on.
  for (const info of infos) {
    if (!info.fixedDay || info.beyond) continue;
    const day = info.fixedDay;
    const left = remaining(info);
    if (left <= 0 || slotsOf(info.task.id).has(day)) continue;
    add(info.task.id, day, Math.min(left, Math.max(room(day, info), chunkMin(info.need))));
  }

  // 3. Pass 1: keep pencil slots that still fit, most urgent first. Work
  //    done since comes off the earliest slots.
  for (const info of infos) {
    const id = info.task.id;
    if (info.beyond) continue;
    const before = previous.get(id);
    if (!before) continue;
    const earliest = earliestFor(info);
    const kept = [...before]
      .filter(([date]) => date >= today && date <= last && !frozen.has(date))
      .filter(([date]) => !info.fixedDay || date > info.fixedDay)
      .sort(([a], [b]) => a.localeCompare(b));
    let excess = kept.reduce((sum, [, minutes]) => sum + minutes, 0) - remaining(info);
    for (const [date, prevMinutes] of kept) {
      let minutes = prevMinutes;
      if (excess > 0) {
        const cut = Math.min(excess, minutes);
        minutes -= cut;
        excess -= cut;
      }
      if (minutes <= 0) continue;
      if (earliest === null || date < earliest) {
        note(id, "reflow");
        continue;
      }
      if (cap(date) === 0) {
        note(id, "day-off");
        continue;
      }
      if (info.real && date > maxDate(info.finishBy, today)) {
        note(id, "reflow");
        continue;
      }
      if (minutes - room(date, info) >= MOVE_OVER_MIN) {
        note(id, "over");
        continue;
      }
      add(id, date, Math.min(minutes, remaining(info)));
    }
  }

  // 4. Pass 2: the rest, most urgent first.
  const pending = new Set(infos.filter((info) => !info.beyond && remaining(info) > 0));
  const queued = () => [...pending].sort((a, b) => a.rank - b.rank)[0];

  /** Spreads `left` over `days` in chunks; commits only when all fit unless `partial`. */
  const spread = (info: Info, days: string[], partial: boolean): boolean => {
    let left = remaining(info);
    const chunk = chunkMin(left);
    const plan: [string, number][] = [];
    for (const date of days) {
      if (left <= 0) break;
      let take = Math.min(left, room(date, info));
      if (take < left && left - take < chunk) take = left - chunk; // no crumb left over
      // A full day always counts as a chunk, even when the chunk is bigger than a day.
      if (take < Math.min(chunk, cap(date)) && take < left) continue;
      plan.push([date, take]);
      left -= take;
    }
    if (left > 0 && !partial) return false;
    for (const [date, minutes] of plan) add(info.task.id, date, minutes);
    return plan.length > 0;
  };

  const whole = (info: Info, days: string[]): boolean => {
    const left = remaining(info);
    const day = days.find((date) => room(date, info) >= left);
    if (day === undefined) return false;
    add(info.task.id, day, left);
    return true;
  };

  /** Lowest-priority slot on `days` a task may take the room of. */
  const victimFor = (info: Info, days: string[]): [Info, string] | undefined => {
    let found: [Info, string] | undefined;
    for (const date of days)
      for (const [id, slots] of placed) {
        const other = byId.get(id);
        if (!other || other === info || !slots.has(date)) continue;
        if (other.rank <= info.rank || other.finishBy <= info.finishBy) continue;
        if (other.fixedDay || other.task.parentId || chains.has(id)) continue;
        if (frozen.has(date) && (other.urgent || other.canInk)) continue;
        if (
          !found ||
          other.rank > found[0].rank ||
          (other.rank === found[0].rank && date > found[1])
        )
          found = [other, date];
      }
    return found;
  };

  const place = (info: Info, after?: string, evict = true): void => {
    const earliest = earliestFor(info);
    if (earliest === null) return;
    const from = after ? maxDate(earliest, shiftDate(after, 1)) : earliest;
    const open = (withInk: boolean) =>
      dates.filter((date) => date >= from && cap(date) > 0 && (withInk || !frozen.has(date)));
    const free = info.urgent || slotsOf(info.task.id).size > 0 ? null : spreadFrom(info);
    const splitDays = (days: string[]) => (free ? days.filter((date) => date >= free) : days);
    const attempt = (days: string[]) => whole(info, days) || spread(info, splitDays(days), false);

    for (const withInk of info.canInk ? [false, true] : [false]) {
      const usable = open(withInk);
      const first = usable[0];
      if (first === undefined) continue;
      // Ink days come into it only when the finish-by is before the first pencil day.
      if (!withInk && info.canInk && first > maxDate(info.finishBy, today)) continue;
      const limit = maxDate(info.finishBy, first);
      const before = usable.filter((date) => date <= limit);
      if (attempt(before)) return;
      if (!evict || limit > last) continue;
      // A finish-by inside the week takes room from less urgent tasks.
      for (let victim = victimFor(info, before); victim; victim = victimFor(info, before)) {
        const [other, date] = victim;
        remove(other.task.id, date);
        note(other.task.id, "finish-by");
        pending.add(other);
        if (attempt(before)) return;
      }
    }
    // Missing its finish-by: the first day after it with room, or what fits.
    const usable = open(false);
    const limit = maxDate(info.finishBy, usable[0] ?? today);
    if (
      whole(
        info,
        usable.filter((date) => date > limit),
      )
    )
      return;
    spread(info, splitDays(usable), true);
  };

  for (let guard = 0; guard < infos.length * 8 + 16; guard++) {
    const info = queued();
    if (!info) break;
    pending.delete(info);
    if (remaining(info) > 0) place(info);
  }

  // 5. Daily job mix: on a workday, each area that reports daily gets a task
  //    on each ink day.
  for (const date of inkDates) {
    if (!isWorkday(date) || cap(date) === 0) continue;
    for (const area of [...input.reportDaily].sort()) {
      const own = infos.filter((info) => info.task.areaId === area && !info.beyond);
      if (own.length === 0 || own.some((info) => slotsOf(info.task.id).has(date))) continue;
      const pick = own.find((info) => {
        if (info.fixedDay) return false;
        const earliest = earliestFor(info);
        if (earliest === null || earliest > date) return false;
        return [...slotsOf(info.task.id).keys()].every((day) => day > date);
      });
      if (!pick) continue;
      const id = pick.task.id;
      const firstDay = [...slotsOf(id).keys()].sort()[0];
      if (firstDay !== undefined) add(id, date, remove(id, firstDay));
      else {
        const left = remaining(pick);
        add(id, date, left <= Math.max(room(date, pick), chunkMin(left)) ? left : chunkMin(left));
      }
      note(id, "job-mix");
      // Too full now: the least urgent task without a deadline that day steps out.
      // Forward time doesn't count here: only a day over its whole capacity.
      while ((load.get(date) ?? 0) - cap(date) >= MOVE_OVER_MIN) {
        const out = infos
          .filter((info) => {
            if (info === pick || !slotsOf(info.task.id).has(date)) return false;
            if (info.fixedDay || info.task.parentId || chains.has(info.task.id)) return false;
            if (info.urgent || info.canInk) return false;
            const its = info.task.areaId;
            if (its && input.reportDaily.has(its))
              return infos.some(
                (other) =>
                  other !== info && other.task.areaId === its && slotsOf(other.task.id).has(date),
              );
            return true;
          })
          .sort((a, b) => b.rank - a.rank)[0];
        if (!out) break;
        remove(out.task.id, date);
        note(out.task.id, "job-mix");
        place(out, date, false);
      }
    }
  }

  // --- The result ---
  const slots: LedgerSlot[] = infos
    .flatMap((info) =>
      [...slotsOf(info.task.id)]
        .filter(([, minutes]) => minutes > 0)
        .map(([date, minutes]) => ({
          taskId: info.task.id,
          date,
          minutes,
          ink: date <= tomorrow,
          rank: info.rank,
        })),
    )
    .sort((a, b) => a.date.localeCompare(b.date) || a.rank - b.rank)
    .map(({ taskId, date, minutes, ink }) => ({ taskId, date, minutes, ink }));

  const late: LateTask[] = infos
    .filter((info) => info.real && !info.beyond)
    .flatMap((info) => {
      const by = maxDate(info.finishBy, today);
      if (by > last) return [];
      const done = [...slotsOf(info.task.id)]
        .filter(([date]) => date <= by)
        .reduce((sum, [, minutes]) => sum + minutes, 0);
      return done >= info.need
        ? []
        : [
            {
              taskId: info.task.id,
              title: info.task.title,
              finishBy: by,
              shortMin: info.need - done,
            },
          ];
    })
    .sort((a, b) => a.finishBy.localeCompare(b.finishBy) || a.title.localeCompare(b.title));

  const moved: MovedTask[] = infos.flatMap((info) => {
    const was = [...(previous.get(info.task.id)?.keys() ?? [])].filter((date) => date >= today);
    if (was.length === 0) return [];
    const from = was.sort()[0] ?? today;
    const to = [...slotsOf(info.task.id).keys()].sort()[0] ?? null;
    if (from === to) return [];
    return [
      {
        taskId: info.task.id,
        title: info.task.title,
        from,
        to,
        reason: reasons.get(info.task.id) ?? (to === null ? "over" : "reflow"),
      },
    ];
  });

  return { slots, moved, late };
}
