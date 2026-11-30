/**
 * Loads the week packer's input, runs it and stores the ledger (T-095). It
 * runs at the first open of each logical day and after the night review.
 * Nothing shows it yet: Today, Up next and the night review read it once the
 * open-day switch lands (#200, #201). It runs again when a finish-by changes
 * (T-096, followLedger). In the browser preview `sirnaLedger()` returns a run
 * without writing it.
 */
import { invoke } from "@tauri-apps/api/core";

import { logicalDate } from "../../kernel/dates";
import { shiftDate } from "./carry";
import { type DayStatusRow, dayStatusSql, packMode, readDayStatus } from "./daymark";
import { CHOSEN_TOP_SQL, type Query } from "./dayplan";
import {
  DEFAULT_ESTIMATE_MIN,
  DEFAULT_GOOD_HOURS,
  LEDGER_DAYS,
  type LedgerSlot,
  type PackInput,
  type PackResult,
  type PackTask,
  packWeek,
} from "./ledger";
import { timeLeft } from "./left";
import { type CalibMap, CALIB_SQL, correctedMinutes, readCalib } from "./calib";
import {
  ANCHOR_MIN_SQL,
  interruptReserve,
  PACE_DAYS_SQL,
  PACE_LOOKBACK_DAYS,
  paceCapacity,
  type PastDay,
  RESERVE_DAYS,
  RESERVE_SQL,
} from "./pace";
import { shownEstimate } from "../tasks/estimate";
import {
  type BarRow,
  forwardReserve,
  forwardWeek,
  shotsParams,
  shotsSql,
} from "../forward/forward";

/**
 * Open to-do tasks with the effort since their time left was last told:
 * a run charges each of its tasks its fair share (v_focus_share). A later
 * step waits while a step before it is blocked (as OPEN_TASKS_SQL).
 */
export const LEDGER_TASKS_SQL = `
  SELECT t.id, t.title, t.area_id, a.kind AS area_kind, t.created_at, t.due_at, t.finish_by,
         CASE WHEN t.deadline_stale = 1 THEN NULL ELSE t.due_date END AS due_date,
         t.planned_by, t.planned_date, t.estimate_min, t.estimate_source, t.left_min,
         t.parent_id, t.step_no,
         (t.forward_kind IS NOT NULL OR COALESCE(a.forward, 0) = 1) AS forward,
         COALESCE(SUM(s.minutes), 0) AS spent_min
  FROM task_items AS t
  LEFT JOIN area_items AS a ON a.id = t.area_id
  LEFT JOIN v_focus_share AS s
    ON s.task_id = t.id AND (t.left_at IS NULL OR s.started_at >= t.left_at)
  WHERE t.deleted_at IS NULL AND t.status = 'todo'
    -- "Find 3 leads" is never finished: it is offered as the Forward lead, not packed.
    AND t.evergreen = 0
    AND NOT EXISTS (
      SELECT 1 FROM task_items AS before_step
      WHERE before_step.parent_id = t.parent_id AND before_step.step_no < t.step_no
        AND before_step.status = 'waiting' AND before_step.deleted_at IS NULL)
  GROUP BY t.id
  ORDER BY t.created_at, t.id`;

/** Areas whose work is reported every workday. */
export const REPORT_DAILY_SQL = `
  SELECT id FROM area_items WHERE report_daily = 1 AND active = 1 AND deleted_at IS NULL`;

/** The weekdays a job has routine time: your workdays. */
export const WORK_WEEKDAYS_SQL = `
  SELECT DISTINCT r.weekday FROM routine_blocks AS r
  JOIN area_items AS a ON a.id = r.area_id AND a.kind = 'work' AND a.active = 1
  WHERE r.active = 1 AND r.deleted_at IS NULL`;

/** The job days setup saved, and the jobs still active (open days have no job hours). */
export const SETUP_ANSWERS_SQL = "SELECT value_json FROM core_settings WHERE key = 'setup.answers'";
export const ACTIVE_JOBS_SQL = `
  SELECT id FROM area_items WHERE kind = 'work' AND active = 1 AND deleted_at IS NULL`;

export const GOOD_HOURS_SQL = "SELECT value_json FROM core_settings WHERE key = 'day.good_hours'";

export const LEDGER_SQL =
  "SELECT task_id, logical_date, minutes, ink, computed_at FROM ledger_slots";

export const LEDGER_RAN_SQL = "SELECT MAX(computed_at) AS at FROM ledger_slots";

/** Monday to Friday, until a job's days or routine say otherwise. */
const DEFAULT_WORK_WEEKDAYS = [1, 2, 3, 4, 5];

/**
 * Each job's own workdays, as setup saved them (ISO weekdays). A job with no
 * saved days is left out: it works your workdays (`workWeekdays`).
 */
export function jobWeekdays(answersJson: string | null | undefined): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  try {
    const answers: unknown = answersJson ? JSON.parse(answersJson) : undefined;
    const jobs = (answers as { jobs?: unknown } | undefined)?.jobs;
    if (!Array.isArray(jobs)) return out;
    for (const job of jobs as { areaId?: unknown; days?: unknown }[]) {
      if (typeof job.areaId !== "string" || !Array.isArray(job.days)) continue;
      const days = new Set(
        (job.days as unknown[]).filter(
          (day): day is number =>
            typeof day === "number" && Number.isInteger(day) && day >= 1 && day <= 7,
        ),
      );
      if (days.size > 0) out.set(job.areaId, days);
    }
  } catch {
    // Unreadable answers: every job works your workdays.
  }
  return out;
}

/**
 * Your workdays: the days setup saved for the active jobs, else the days a
 * job has routine time (before open days), else Monday to Friday. Open days
 * keep no job hours in the routine (ADR 0013), so the saved days come first.
 */
export function workWeekdays(
  answersJson: string | null | undefined,
  activeJobs: readonly string[],
  routineWeekdays: readonly number[],
): Set<number> {
  const days = new Set<number>();
  try {
    const answers: unknown = answersJson ? JSON.parse(answersJson) : undefined;
    const jobs = (answers as { jobs?: unknown } | undefined)?.jobs;
    if (Array.isArray(jobs))
      for (const job of jobs as { areaId?: unknown; days?: unknown }[]) {
        if (typeof job.areaId !== "string" || !activeJobs.includes(job.areaId)) continue;
        if (!Array.isArray(job.days)) continue;
        for (const day of job.days as unknown[])
          if (typeof day === "number" && Number.isInteger(day) && day >= 1 && day <= 7)
            days.add(day);
      }
  } catch {
    // Unreadable answers: fall back to the routine.
  }
  if (days.size > 0) return days;
  return new Set(routineWeekdays.length > 0 ? routineWeekdays : DEFAULT_WORK_WEEKDAYS);
}

export type LedgerTaskRow = {
  id: string;
  title: string;
  area_id: string | null;
  area_kind: string | null;
  created_at: number;
  due_at: number | null;
  finish_by: string | null;
  due_date: string | null;
  planned_by: string | null;
  planned_date: string | null;
  estimate_min: number | null;
  estimate_source?: string | null;
  left_min: number | null;
  parent_id: string | null;
  step_no: number | null;
  /** 1 for Forward work: a forward_kind, or in a Forward area. */
  forward?: number | null;
  spent_min: number;
};

type LedgerRow = {
  task_id: string;
  logical_date: string;
  minutes: number;
  ink: number;
  computed_at: number;
};

/**
 * A task row as the packer sees it. Time left: what you last told
 * (left_min) or the estimate (30 min without one) corrected by what Sirna
 * learned about your guesses in its area (calib.ts; never a history guess),
 * minus effort since, never under the floor while it is open (left.ts).
 */
export function packTask(
  row: LedgerTaskRow,
  pinned: ReadonlySet<string>,
  calib?: CalibMap,
): PackTask {
  const base =
    row.left_min ??
    correctedMinutes(
      row.estimate_min ?? DEFAULT_ESTIMATE_MIN,
      shownEstimate(row).source,
      row.area_id,
      calib,
    );
  const left =
    timeLeft({ remainingMin: Math.round(base - row.spent_min), estimateMin: base }) ?? base;
  return {
    id: row.id,
    title: row.title,
    areaId: row.area_id,
    areaKind: row.area_kind,
    leftMin: left,
    dueDate: row.due_date,
    dueAt: row.due_at,
    finishBy: row.finish_by,
    plannedBy: row.planned_by === "user" ? "user" : "auto",
    plannedDate: row.planned_date,
    pinned: pinned.has(row.id),
    createdDate: logicalDate(row.created_at),
    createdAt: row.created_at,
    parentId: row.parent_id,
    stepNo: row.step_no,
    forward: row.forward === 1,
  };
}

function goodHours(valueJson: string | null | undefined): number {
  if (!valueJson) return DEFAULT_GOOD_HOURS;
  try {
    const value: unknown = JSON.parse(valueJson);
    return typeof value === "number" && value > 0 ? value : DEFAULT_GOOD_HOURS;
  } catch {
    return DEFAULT_GOOD_HOURS;
  }
}

/** Everything the packer needs for the week from `nowMs`'s logical day. */
export async function loadPackInput(query: Query, nowMs: number): Promise<PackInput> {
  const today = logicalDate(nowMs);
  const dates = Array.from({ length: LEDGER_DAYS }, (_, n) => shiftDate(today, n));
  const lookFrom = shiftDate(today, -PACE_LOOKBACK_DAYS);
  const yesterday = shiftDate(today, -1);
  const [tasks, top, report, weekdays, answers, jobs, hours, previous, statuses, calibRows, past] =
    await Promise.all([
      query<LedgerTaskRow>(LEDGER_TASKS_SQL),
      query<{ task_id: string }>(CHOSEN_TOP_SQL, [today]),
      query<{ id: string }>(REPORT_DAILY_SQL),
      query<{ weekday: number }>(WORK_WEEKDAYS_SQL),
      query<{ value_json: string | null }>(SETUP_ANSWERS_SQL),
      query<{ id: string }>(ACTIVE_JOBS_SQL),
      query<{ value_json: string | null }>(GOOD_HOURS_SQL),
      query<LedgerRow>(LEDGER_SQL),
      // Each day's mode (day_status.sql): a mark, away, the rest day, or normal.
      Promise.all(dates.map((date) => query<DayStatusRow>(dayStatusSql, [date]))),
      query<{ area_id: string; source: string; multiplier: number; area_name: string | null }>(
        CALIB_SQL,
      ),
      query<{ date: string; throughput_min: number }>(PACE_DAYS_SQL, [lookFrom, yesterday]),
    ]);
  const [anchors, reserveRows, pastStatuses, bars] = await Promise.all([
    query<{ date: string; minutes: number }>(ANCHOR_MIN_SQL, [lookFrom, dates.at(-1) ?? today]),
    query<{ date: string; minutes: number }>(RESERVE_SQL, [
      shiftDate(today, -RESERVE_DAYS),
      yesterday,
    ]),
    // Each past day's mode, so a light day is compared with light days.
    Promise.all(past.map((day) => query<DayStatusRow>(dayStatusSql, [day.date]))),
    // This week's Forward bars: the week plan keeps time for the ones behind (#234).
    query<BarRow>(shotsSql, shotsParams(nowMs)),
  ]);
  const calib = readCalib(calibRows);
  const anchorOn = new Map(anchors.map((row) => [row.date, Number(row.minutes) || 0]));
  const history: PastDay[] = past.map((day, n) => ({
    date: day.date,
    mode: packMode(readDayStatus(day.date, pastStatuses[n]?.[0])),
    throughputMin: Number(day.throughput_min) || 0,
    anchorMin: anchorOn.get(day.date) ?? 0,
  }));
  const reserve = interruptReserve(reserveRows);
  const pinned = new Set(top.map((row) => row.task_id));
  const good = goodHours(hours[0]?.value_json);
  // Day marks (T-094): off and called-off days hold nothing. Each day holds
  // your real pace on days of its mode, scaled by its free time after
  // anchors (pace.ts; the cold start until there are 5 such days). Today
  // keeps room for what turns up (the interrupt reserve).
  const days = dates.map((date, n) => {
    const status = readDayStatus(date, statuses[n]?.[0]);
    const capacity = paceCapacity({
      goodHours: good,
      mode: packMode(status),
      history,
      anchorMin: anchorOn.get(date) ?? 0,
    });
    return { date, capacityMin: date === today ? Math.max(0, capacity - reserve) : capacity };
  });
  const work = workWeekdays(
    answers[0]?.value_json,
    jobs.map((row) => row.id),
    weekdays.map((row) => row.weekday),
  );
  const keep = forwardReserve(bars, days, shiftDate(forwardWeek(nowMs).monday, 7), work);
  for (const day of days) {
    const minutes = keep.get(day.date);
    if (minutes) Object.assign(day, { forwardMin: minutes });
  }
  const ranAt = previous.reduce((at, row) => Math.max(at, row.computed_at), 0);
  return {
    today,
    days,
    workWeekdays: work,
    tasks: tasks.map((row) => packTask(row, pinned, calib)),
    reportDaily: new Set(report.map((row) => row.id)),
    previous: {
      computedFor: previous.length > 0 ? logicalDate(ranAt) : null,
      slots: previous.map((row) => ({
        taskId: row.task_id,
        date: row.logical_date,
        minutes: row.minutes,
        ink: row.ink === 1,
      })),
    },
  };
}

/** Stores the ledger through Rust (ledger_replace): one replace, no undo. */
export type WriteLedger = (slots: LedgerSlot[]) => Promise<unknown>;

export const replaceLedger: WriteLedger = (slots) =>
  invoke<number>("ledger_replace", {
    slots: slots.map((slot) => ({
      task_id: slot.taskId,
      logical_date: slot.date,
      minutes: slot.minutes,
      ink: slot.ink,
    })),
  });

/** Packs the week from now and stores it. */
export async function runLedger(
  query: Query,
  write: WriteLedger,
  nowMs: number,
): Promise<PackResult> {
  const result = packWeek(await loadPackInput(query, nowMs));
  await write(result.slots);
  return result;
}

/** One run at a time in this window (React may run effects twice). */
let inFlight: Promise<PackResult | null> | null = null;
/** The logical day this window last checked, so an empty ledger isn't packed on every render. */
let checkedFor: string | null = null;

/**
 * The first open of a logical day: packs the week unless it was already
 * packed today. Cheap when it was (one MAX over a small table), so opening
 * Today stays fast. Returns null when nothing ran.
 */
export function ensureLedger(
  query: Query,
  write: WriteLedger,
  nowMs: number,
): Promise<PackResult | null> {
  if (inFlight) return inFlight.then(() => null);
  const today = logicalDate(nowMs);
  if (checkedFor === today) return Promise.resolve(null);
  const run = (async () => {
    const [row] = await query<{ at: number | null }>(LEDGER_RAN_SQL);
    const ran =
      row?.at && logicalDate(row.at) === today
        ? null
        : await serialLedger(() => runLedger(query, write, nowMs));
    checkedFor = today; // only once it worked: a failed run tries again
    return ran;
  })().finally(() => (inFlight = null));
  inFlight = run;
  return run;
}

/** The ledger's runs and restores in this window, one after another. */
let chain: Promise<unknown> = Promise.resolve();

/** Runs `job` after every ledger job queued before it, failed or not. */
export function serialLedger<T>(job: () => Promise<T>): Promise<T> {
  const run = chain.then(job, job);
  chain = run.catch(() => undefined);
  return run;
}

/**
 * A finish-by set, changed or put back since the ledger last ran (T-096):
 * from Finish by…, the capture box, its Ctrl+Z or an undo. A task with a
 * finish-by deleted or brought back counts too (Ctrl+Z on a capture that
 * made one). Read from the activity log, so a change made while this window
 * was closed counts too. Only rows after `?` (the last row this window
 * looked at) are read: a range on the rowid, not a scan of the log.
 */
export const FINISH_BY_CHANGED_SQL = `
  SELECT (SELECT MAX(id) FROM core_activity) AS last,
    EXISTS (
      SELECT 1 FROM core_activity
      WHERE id > ? AND entity_type = 'task_items'
        AND at > COALESCE((SELECT MAX(computed_at) FROM ledger_slots), 0)
        AND (json_extract(before_json, '$.finish_by') IS NOT json_extract(after_json, '$.finish_by')
          OR (COALESCE(json_extract(before_json, '$.finish_by'),
                       json_extract(after_json, '$.finish_by')) IS NOT NULL
            AND json_extract(before_json, '$.deleted_at')
              IS NOT json_extract(after_json, '$.deleted_at')))
    ) AS changed`;

/** The last activity row this window's follower read: later reads start after it. */
let followedTo = 0;

/** Forgets the follower's place, for a fresh database (tests). */
export function resetLedgerFollow(): void {
  followedTo = 0;
}

/** Packs the week again when a finish-by changed since the last run. Null when nothing ran. */
export function followLedger(
  query: Query,
  write: WriteLedger,
  nowMs: number,
): Promise<PackResult | null> {
  return serialLedger(async () => {
    const [row] = await query<{ last: number | null; changed: number }>(FINISH_BY_CHANGED_SQL, [
      followedTo,
    ]);
    const ran = row?.changed ? await runLedger(query, write, nowMs) : null;
    // Only once it worked: a failed run is tried again on the next change.
    if (row?.last != null) followedTo = Math.max(followedTo, row.last);
    return ran;
  });
}

/**
 * Each day's capacity as the packer fills it (mode, pace, anchors, today's
 * reserve), so the week view's bar measures what the packer measured.
 */
export async function weekCapacities(query: Query, nowMs: number): Promise<Map<string, number>> {
  const { days } = await loadPackInput(query, nowMs);
  return new Map(days.map((day) => [day.date, day.capacityMin]));
}

/** A run without writing it, for the browser preview's console. */
export async function ledgerDebug(
  query: Query,
  nowMs: number,
): Promise<PackResult & { input: PackInput }> {
  const input = await loadPackInput(query, nowMs);
  return { ...packWeek(input), input };
}
