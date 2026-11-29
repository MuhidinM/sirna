/**
 * Day marks (T-094, R-DAY-01; plan v3 "Call off the day, then come back").
 *
 * A logical day is normal, light, off or crunch. The mode comes from, first
 * match winning: a day_marks row, away mode (off), the rest day (off), else
 * normal. That order lives in queries/day_status.sql, shared with the tray
 * (Rust include_str!); `resolveMode` is the same rule as a pure function.
 *
 * Calling off the day (tray, Today, widget, `call off today`, `sick`) goes
 * through Rust (day_call_off): it ends the run, writes the mark and lists what
 * is due in the next 2 days. Marks for other days (`off tue`, `light fri`)
 * are plain logged ops. The app calculates; nothing here asks the AI.
 */
import { type Op } from "../../kernel/db";
import { logicalDate, showDate } from "../../kernel/dates";
import { logicalDayStart } from "../tasks/today";
import { shiftDate } from "./carry";
import { DEFAULT_GOOD_HOURS, type DayMode } from "./ledger";
import blankDaysSql from "./queries/blank_days.sql?raw";
import dayStatusSql from "./queries/day_status.sql?raw";
import dueSoonSql from "./queries/due_soon.sql?raw";

export { blankDaysSql, dayStatusSql, dueSoonSql };
export type { DayMode };

export const DAY_MODES: readonly DayMode[] = ["normal", "light", "off", "crunch"];

/** Why a day is marked (day_marks.reason). */
export type DayReason = "user" | "blank" | "sick" | "emergency" | "family" | "holiday";

/** Where the mode came from (day_status.sql `source`). */
export type ModeSource = "mark" | "away" | "rest" | "default";

/** The reason chips on Call off the day, in order: Other is a plain `user`. */
export const CALL_OFF_REASONS: readonly { reason: DayReason; label: string }[] = [
  { reason: "emergency", label: "Emergency" },
  { reason: "sick", label: "Sick" },
  { reason: "family", label: "Family" },
  { reason: "user", label: "Other" },
];

/** One focus run is 30 minutes: a good day of 4 h is 8 runs. */
export const RUN_MIN = 30;
/** The night review when setup didn't say (review.rs DEFAULT_REVIEW_MIN). */
export const DEFAULT_REVIEW_MIN = 21 * 60;

/** A day_status.sql row as the database returns it. */
export type DayStatusRow = {
  mode: string;
  source: string;
  reason: string | null;
  stopped_at: number | null;
  resumed_at: number | null;
  stopped: number;
  good_hours: string | null;
  review_time: string | null;
};

export interface DayStatus {
  date: string;
  mode: DayMode;
  source: ModeSource;
  reason: DayReason | null;
  stoppedAt: number | null;
  resumedAt: number | null;
  /** Called off and not resumed. */
  stopped: boolean;
  goodHours: number;
  /** The night review, local minutes after midnight. */
  reviewMin: number;
}

/**
 * The mode rule as a pure function (day_status.sql does the same in SQL):
 * a live mark, then away (off), then the rest day (off), then normal.
 */
export function resolveMode(input: {
  mark?: { mode: DayMode; deleted?: boolean } | null;
  away?: boolean;
  rest?: boolean;
}): { mode: DayMode; source: ModeSource } {
  if (input.mark && !input.mark.deleted) return { mode: input.mark.mode, source: "mark" };
  if (input.away) return { mode: "off", source: "away" };
  if (input.rest) return { mode: "off", source: "rest" };
  return { mode: "normal", source: "default" };
}

const asMode = (text: string | null | undefined): DayMode =>
  DAY_MODES.includes(text as DayMode) ? (text as DayMode) : "normal";

function jsonNumber(json: string | null): number | undefined {
  if (!json) return undefined;
  try {
    const value: unknown = JSON.parse(json);
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

/** "21:30" (as JSON) → 1290; undefined when it isn't a time. */
function jsonClock(json: string | null): number | undefined {
  if (!json) return undefined;
  try {
    const value: unknown = JSON.parse(json);
    if (typeof value !== "string") return undefined;
    const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
    if (!match) return undefined;
    const [hours, minutes] = [Number(match[1]), Number(match[2])];
    return hours < 24 && minutes < 60 ? hours * 60 + minutes : undefined;
  } catch {
    return undefined;
  }
}

/** A day_status.sql row read; no row (never happens) reads as a plain normal day. */
export function readDayStatus(date: string, row: DayStatusRow | undefined): DayStatus {
  return {
    date,
    mode: asMode(row?.mode),
    source: (["mark", "away", "rest"].includes(row?.source ?? "")
      ? row?.source
      : "default") as ModeSource,
    reason: (row?.reason ?? null) as DayReason | null,
    stoppedAt: row?.stopped_at ?? null,
    resumedAt: row?.resumed_at ?? null,
    stopped: row?.stopped === 1,
    goodHours: jsonNumber(row?.good_hours ?? null) ?? DEFAULT_GOOD_HOURS,
    reviewMin: jsonClock(row?.review_time ?? null) ?? DEFAULT_REVIEW_MIN,
  };
}

/** When the night review starts on a logical day (UTC epoch ms); 01:00 is the night after. */
export function reviewAt(date: string, reviewMin: number): number {
  const sinceStart = (reviewMin - 3 * 60 + 24 * 60) % (24 * 60);
  return logicalDayStart(date) + sinceStart * 60_000;
}

/**
 * How many 30-minute runs make the day's finish line:
 * - normal (and crunch): good hours × 2;
 * - light: half of that;
 * - off, or called off: 0;
 * - resumed after a call-off: cut to the runs that fit between Resume and the
 *   night review, never more than the day's own target.
 */
export function targetRuns(status: DayStatus): number {
  const base = Math.round(status.goodHours * (60 / RUN_MIN));
  if (status.stopped || status.mode === "off") return 0;
  const own = status.mode === "light" ? Math.round(base / 2) : base;
  if (status.stoppedAt !== null && status.resumedAt !== null) {
    const leftMin = Math.max(
      0,
      (reviewAt(status.date, status.reviewMin) - status.resumedAt) / 60_000,
    );
    return Math.min(own, Math.floor(leftMin / RUN_MIN));
  }
  return own;
}

/**
 * Whether work left on this day counts as a roll (a carry): never on an off
 * or called-off day. A day resumed after a call-off counts again.
 */
export function countsRolls(status: Pick<DayStatus, "mode" | "stopped">): boolean {
  return status.mode !== "off" && !status.stopped;
}

/**
 * The packer's capacity for a day by its mode: off 0, light half (ledger.ts
 * dayCapacity does the sum). Away is already an off day here.
 */
export function packMode(status: Pick<DayStatus, "mode" | "stopped">): DayMode {
  return status.stopped ? "off" : status.mode;
}

/**
 * Blank days, as blank_days.sql finds them: days before `today` (14 at most)
 * since the first logged day, with no unlock logged and no mark at all.
 */
export function blankDays(
  today: string,
  logged: readonly string[],
  marked: readonly string[],
): string[] {
  if (logged.length === 0) return [];
  const first = [...logged].sort()[0] ?? today;
  const seen = new Set([...logged, ...marked]);
  const out: string[] = [];
  for (let n = 14; n >= 1; n -= 1) {
    const date = shiftDate(today, -n);
    if (date >= first && !seen.has(date)) out.push(date);
  }
  return out;
}

/** A reason a call-off may carry; "other" or nothing is a plain `user` (daymark.rs). */
export function callOffReason(text: unknown): DayReason {
  const value = typeof text === "string" ? text.trim() : "";
  if (value === "" || value === "user" || value === "other") return "user";
  if (value === "emergency" || value === "sick" || value === "family") return value;
  throw `Unknown reason: ${value}`;
}

/**
 * What calling off `today` writes (daymark.rs call_off_ops): the day off with
 * its reason and when it stopped (a resume before is forgotten). Sick also
 * makes tomorrow light, unless tomorrow has a mark of its own.
 */
export function callOffOps(
  today: string,
  tomorrow: string,
  reason: DayReason,
  nowMs: number,
  tomorrowMarked: boolean,
): Op[] {
  const ops: Op[] = [
    {
      op: "upsert",
      table: "day_marks",
      id: today,
      values: { mode: "off", reason, stopped_at: nowMs, resumed_at: null },
    },
  ];
  if (reason === "sick" && !tomorrowMarked) ops.push(...markOps(tomorrow, "light", "sick"));
  return ops;
}

/** Resume day (daymark.rs resume_ops): normal again; stopped_at stays for the cut target. */
export function resumeOps(today: string, nowMs: number): Op[] {
  return [
    { op: "upsert", table: "day_marks", id: today, values: { mode: "normal", resumed_at: nowMs } },
  ];
}

/** A mark for one day: logged, undoable (capture, Today). */
export function markOps(date: string, mode: DayMode, reason: DayReason | null = null): Op[] {
  return [{ op: "upsert", table: "day_marks", id: date, values: { mode, reason } }];
}

/** Open tasks due on one day: what a day off warns about (`Tue off. Due Tue: …`). */
export const DUE_ON_SQL = `
  SELECT title FROM task_items
  WHERE deleted_at IS NULL AND status IN ('todo', 'waiting') AND deadline_stale = 0
    AND due_date = ?1
  ORDER BY COALESCE(due_at, 9e15), created_at, id
  LIMIT 5`;

/** Yesterday was blank and its money not asked about yet: the one-step question. */
export const BLANK_YESTERDAY_SQL = `
  SELECT m.logical_date FROM day_marks AS m
  WHERE m.logical_date = ?1 AND m.reason = 'blank' AND m.deleted_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM core_settings AS s
      WHERE s.key = 'day.blank_money_asked' AND s.value_json = json_quote(?1))`;

/** The setting that remembers the blank day whose money was asked about. */
export const BLANK_ASKED_KEY = "day.blank_money_asked";

/** Answering (or dismissing) the blank-day question: asked once. */
export function blankAskedOps(date: string): Op[] {
  return [
    {
      op: "upsert",
      table: "core_settings",
      id: BLANK_ASKED_KEY,
      values: { value_json: JSON.stringify(date) },
    },
  ];
}

/** The logical date before `today`. */
export const yesterdayOf = (today: string) => shiftDate(today, -1);

/** "Due soon: send report (Tue 1 Dec), invoice (Wed 2 Dec)" or nothing. */
export function dueSoonLine(
  rows: readonly { title: string; due_date: string }[],
  today: string,
): string {
  if (rows.length === 0) return "Nothing due in the next 2 days.";
  const parts = rows.map(
    (row) =>
      `${row.title} (${row.due_date === today ? "today" : showDate(row.due_date, today, { weekday: true })})`,
  );
  return `Due soon: ${parts.join(", ")}.`;
}

/** What the call-off said back (commands.rs CallOff). */
export interface CallOffResult {
  deadlines: { id: string; title: string; due_date: string }[];
  tomorrow_light: boolean;
}

/** The line Today shows after Call off the day. */
export function callOffLine(result: CallOffResult, nowMs: number): string {
  const today = logicalDate(nowMs);
  const light = result.tomorrow_light ? " Tomorrow is light." : "";
  return `Day called off.${light} ${dueSoonLine(result.deadlines, today)}`;
}

/** Today's banner for a marked or off day; null for a plain normal day. */
export function dayBanner(status: DayStatus, today: string): string | null {
  if (status.stopped) return "Day called off: no pushes, nothing counts as a roll.";
  if (status.stoppedAt !== null && status.resumedAt !== null)
    return `Resumed: the finish line is ${targetRuns(status)} runs.`;
  const when = status.date === today ? "Today" : showDate(status.date, today, { weekday: true });
  if (status.source === "away") return null; // the away banner says it
  if (status.mode === "off")
    return status.reason === "blank"
      ? `${when}: no PC, so it counts as off.`
      : status.source === "rest"
        ? `${when} is your rest day.`
        : `${when} is off.`;
  if (status.mode === "light")
    return `${when} is light${status.reason === "sick" ? " (sick yesterday)" : ""}: ${targetRuns(status)} runs.`;
  return null;
}
