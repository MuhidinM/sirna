/**
 * Sirna learns your pace (T-103, plan v3 "How big is a size?"): every night
 * it reads the tasks you finished in the last 60 days and learns, per area,
 * estimate source and size, how long they really took. The packer multiplies
 * a guess (typed, AI or default) by its area's multiplier, and the week card
 * says when a size moved. History guesses are already your real times, so
 * they never get the multiplier. The maths is pure; the loader and writer
 * follow the ledger's pattern: derived rows, one replace through Rust
 * (calib_replace), never in undo.
 */
import { invoke } from "@tauri-apps/api/core";

import { logicalDate } from "../../kernel/dates";
import { formatEstimate } from "./now";
import { type Query } from "./dayplan";
import { DEFAULT_GUESS_MIN, type EstimateSource, median, shownEstimate } from "../tasks/estimate";

/** The days of done tasks the calibration learns from. */
export const CALIB_DAYS = 60;
/** A real time counts at most this many times its guess (one forgotten run can't skew it). */
export const ACTUAL_CAP = 4;
/** The prior: as if you had already done 120 min of guesses that ran 1.3×. */
export const PRIOR_MIN = 120;
export const PRIOR_RATIO = 1.3;
/** Without enough clean tasks, the 80th percentile ratio is this. */
export const DEFAULT_P80 = 1.6;
/** Fewer clean tasks than this in a bucket: no median and the default 80th percentile. */
export const MIN_SAMPLE = 3;
/** The week card names a size when its area's multiplier moved this much in 4 weeks. */
export const MOVE_SHARE = 0.2;
export const MOVE_DAYS = 28;

export type Bucket = "15" | "30" | "60" | "120" | "more";
/** A bucket, or every size of the area and source together. */
export type CalibBucket = Bucket | "all";

/** The size bucket of a guess: ≤15, ≤30, ≤60, ≤120 or more minutes. */
export function bucketOf(estimateMin: number): Bucket {
  if (estimateMin <= 15) return "15";
  if (estimateMin <= 30) return "30";
  if (estimateMin <= 60) return "60";
  if (estimateMin <= 120) return "120";
  return "more";
}

/** A done task: its guess, where the guess came from and the focus time it really took. */
export interface DoneTask {
  areaId: string | null;
  estimateMin: number | null;
  source: string | null;
  /** Shared focus minutes (v_focus_share), all its runs. */
  actualMin: number;
  /** Finished live and mostly on its own in some run: its time is a clean sample. */
  clean: boolean;
  completedAt: number;
}

/** One row of plan_calib. */
export interface CalibRow {
  area_id: string;
  source: EstimateSource;
  bucket: CalibBucket;
  p50_min: number | null;
  p80_ratio: number;
  multiplier: number;
  n: number;
}

/** The p-th percentile (0–1) by linear interpolation; 0 for no values. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const at = (sorted.length - 1) * Math.min(1, Math.max(0, p));
  const low = Math.floor(at);
  const high = Math.ceil(at);
  const a = sorted[low] ?? 0;
  const b = sorted[high] ?? a;
  return a + (b - a) * (at - low);
}

/** The guess and its source as the task row shows them (shownEstimate). */
export function guessOf(task: Pick<DoneTask, "estimateMin" | "source">): {
  minutes: number;
  source: EstimateSource;
} {
  const { minutes, source } = shownEstimate({
    estimate_min: task.estimateMin,
    estimate_source: task.source,
  });
  return { minutes, source };
}

const round2 = (value: number) => Math.round(value * 100) / 100;

/**
 * (Σ actual + 120·1.3) / (Σ guess + 120), each actual capped at 4× its guess:
 * a few tasks move it a little, many move it a lot.
 */
export function multiplierOf(samples: readonly { guess: number; actual: number }[]): number {
  let actual = 0;
  let guess = 0;
  for (const sample of samples) {
    actual += Math.min(sample.actual, ACTUAL_CAP * sample.guess);
    guess += sample.guess;
  }
  return round2((actual + PRIOR_MIN * PRIOR_RATIO) / (guess + PRIOR_MIN));
}

interface Sample {
  area: string;
  source: EstimateSource;
  bucket: Bucket;
  guess: number;
  actual: number;
  clean: boolean;
}

function row(
  area: string,
  source: EstimateSource,
  bucket: CalibBucket,
  samples: Sample[],
): CalibRow {
  const clean = samples.filter((sample) => sample.clean);
  const enough = clean.length >= MIN_SAMPLE;
  return {
    area_id: area,
    source,
    bucket,
    p50_min: enough ? Math.round(median(clean.map((sample) => sample.actual))) : null,
    p80_ratio: enough
      ? round2(
          percentile(
            clean.map((sample) => sample.actual / sample.guess),
            0.8,
          ),
        )
      : DEFAULT_P80,
    // A history guess is already your real time: it is never corrected.
    multiplier: source === "history" ? 1 : multiplierOf(samples),
    n: samples.length,
  };
}

/**
 * The calibration as of `nowMs`: tasks done in the CALIB_DAYS before it,
 * per area × source × bucket plus an "all" row per area × source (the
 * multiplier the packer uses). Medians and the 80th percentile come from
 * clean tasks only; the multiplier from every task with focus time.
 */
export function computeCalib(tasks: readonly DoneTask[], nowMs: number): CalibRow[] {
  const from = nowMs - CALIB_DAYS * 86_400_000;
  const groups = new Map<string, Sample[]>();
  for (const task of tasks) {
    if (task.completedAt < from || task.completedAt >= nowMs || !(task.actualMin >= 1)) continue;
    const guess = guessOf(task);
    const sample: Sample = {
      area: task.areaId ?? "",
      source: guess.source,
      bucket: bucketOf(guess.minutes),
      guess: guess.minutes,
      actual: task.actualMin,
      clean: task.clean,
    };
    const key = `${sample.area}|${sample.source}`;
    groups.set(key, [...(groups.get(key) ?? []), sample]);
  }
  const rows: CalibRow[] = [];
  for (const samples of groups.values()) {
    const first = samples[0];
    if (!first) continue;
    rows.push(row(first.area, first.source, "all", samples));
    const buckets: Bucket[] = ["15", "30", "60", "120", "more"];
    for (const bucket of buckets) {
      const inBucket = samples.filter((sample) => sample.bucket === bucket);
      if (inBucket.length > 0) rows.push(row(first.area, first.source, bucket, inBucket));
    }
  }
  return rows.sort(
    (a, b) =>
      a.area_id.localeCompare(b.area_id) ||
      a.source.localeCompare(b.source) ||
      a.bucket.localeCompare(b.bucket),
  );
}

// --- The estimate chain ------------------------------------------------------------

/** An area × source multiplier and the area's name, for the packer and "~40 min". */
export interface CalibEntry {
  multiplier: number;
  areaName: string | null;
}
export type CalibMap = ReadonlyMap<string, CalibEntry>;

const calibKey = (areaId: string | null | undefined, source: string) => `${areaId ?? ""}|${source}`;

/** The packer's and the rows' multipliers: the "all" rows, with area names. */
export const CALIB_SQL = `
  SELECT c.area_id, c.source, c.multiplier, a.name AS area_name
  FROM plan_calib AS c
  LEFT JOIN area_items AS a ON a.id = c.area_id
  WHERE c.bucket = 'all'`;

export function readCalib(
  rows: readonly {
    area_id: string;
    source: string;
    multiplier: number;
    area_name: string | null;
  }[],
): CalibMap {
  return new Map(
    rows.map((each) => [
      calibKey(each.area_id, each.source),
      { multiplier: each.multiplier, areaName: each.area_name },
    ]),
  );
}

/** The guess the packer plans with: a typed, AI or default guess times its multiplier. */
export function correctedMinutes(
  minutes: number,
  source: EstimateSource,
  areaId: string | null | undefined,
  calib: CalibMap | undefined,
): number {
  if (source === "history" || !calib) return minutes;
  const entry = calib.get(calibKey(areaId, source));
  return entry ? Math.max(1, Math.round(minutes * entry.multiplier)) : minutes;
}

/** To the nearest 5 minutes, at least 5. */
const round5 = (minutes: number) => Math.max(5, Math.round(minutes / 5) * 5);

const GUESSED_BY: Record<Exclude<EstimateSource, "history">, string> = {
  typed: "your guesses",
  ai: "the AI's guesses",
  default: "the default",
};

/**
 * What a task row shows once Sirna has learned: "~40 min" and "your Job A
 * tasks run 1.3× your guesses". Null when nothing changes the guess shown.
 */
export function correctedShown(
  shown: { minutes: number; source: EstimateSource },
  areaId: string | null | undefined,
  calib: CalibMap | undefined,
): { minutes: number; note: string } | null {
  if (shown.source === "history" || !calib) return null;
  const entry = calib.get(calibKey(areaId, shown.source));
  if (!entry) return null;
  const minutes = round5(shown.minutes * entry.multiplier);
  if (minutes === round5(shown.minutes)) return null;
  const area = entry.areaName ? `${entry.areaName} tasks` : "tasks";
  // "1.0×" would say nothing changed while the minutes did: show 1.04×.
  const short = entry.multiplier.toFixed(1);
  const ratio = short === "1.0" ? String(entry.multiplier) : short;
  return {
    minutes,
    note: `your ${area} run ${ratio}× ${GUESSED_BY[shown.source]}`,
  };
}

// --- The weekly insight ------------------------------------------------------------

export interface CalibInsight {
  areaId: string;
  text: string;
}

/**
 * "Your 30 min tasks in Job A really take about 40 min": for each area whose
 * typed, AI or default multiplier moved MOVE_SHARE or more since 4 weeks ago,
 * with enough tasks both times. Names its most common guess. One per area,
 * the biggest move.
 */
export function calibInsights(
  tasks: readonly DoneTask[],
  nowMs: number,
  areaNames: ReadonlyMap<string, string>,
): CalibInsight[] {
  const now = computeCalib(tasks, nowMs).filter((each) => each.bucket === "all");
  const then = computeCalib(tasks, nowMs - MOVE_DAYS * 86_400_000).filter(
    (each) => each.bucket === "all",
  );
  const best = new Map<string, { move: number; text: string }>();
  for (const current of now) {
    if (current.source === "history" || !current.area_id || current.n < MIN_SAMPLE) continue;
    const before = then.find(
      (each) => each.area_id === current.area_id && each.source === current.source,
    );
    if (!before || before.n < MIN_SAMPLE) continue;
    const move = Math.abs(current.multiplier / before.multiplier - 1);
    if (move < MOVE_SHARE - 1e-9) continue;
    const name = areaNames.get(current.area_id);
    if (!name) continue;
    const guess = commonGuess(tasks, current.area_id, current.source, nowMs);
    const really = round5(guess * current.multiplier);
    if (really === guess) continue;
    const take = formatEstimate(really).replace(/^~/, "");
    // A default is not a guess you made: don't say it was.
    const text =
      current.source === "default"
        ? `Tasks in ${name} with no time given take about ${take}`
        : `Your ${formatEstimate(guess).replace(/^~/, "")} tasks in ${name} really take about ${take}`;
    const kept = best.get(current.area_id);
    if (!kept || move > kept.move) best.set(current.area_id, { move, text });
  }
  return [...best].map(([areaId, { text }]) => ({ areaId, text }));
}

/** The guess you gave most often in an area and source (the larger on a tie). */
function commonGuess(
  tasks: readonly DoneTask[],
  areaId: string,
  source: EstimateSource,
  nowMs: number,
): number {
  const from = nowMs - CALIB_DAYS * 86_400_000;
  const counts = new Map<number, number>();
  for (const task of tasks) {
    if ((task.areaId ?? "") !== areaId || task.completedAt < from || task.completedAt >= nowMs)
      continue;
    const guess = guessOf(task);
    if (guess.source !== source) continue;
    counts.set(guess.minutes, (counts.get(guess.minutes) ?? 0) + 1);
  }
  let pick = DEFAULT_GUESS_MIN;
  let most = 0;
  for (const [minutes, count] of counts)
    if (count > most || (count === most && minutes > pick)) {
      pick = minutes;
      most = count;
    }
  return pick;
}

// --- Loading and writing -------------------------------------------------------------

/**
 * Done tasks finished since ?1 (UTC ms) with the focus time they really took
 * and whether a run finished them cleanly. Evergreen tasks never finish.
 */
export const DONE_TASKS_SQL = `
  SELECT t.area_id, t.estimate_min, t.estimate_source, t.completed_at,
         COALESCE(s.minutes, 0) AS actual_min,
         EXISTS (SELECT 1 FROM focus_run_tasks AS r WHERE r.task_id = t.id AND r.clean = 1)
           AS clean
  FROM task_items AS t
  JOIN (SELECT task_id, SUM(minutes) AS minutes FROM v_focus_share
        WHERE task_id IS NOT NULL GROUP BY task_id) AS s ON s.task_id = t.id
  WHERE t.status = 'done' AND t.deleted_at IS NULL AND t.evergreen = 0
    AND t.completed_at >= ?1`;

export const CALIB_RAN_SQL = "SELECT MAX(computed_at) AS at FROM plan_calib";

type DoneRow = {
  area_id: string | null;
  estimate_min: number | null;
  estimate_source: string | null;
  completed_at: number;
  actual_min: number;
  clean: number;
};

/** Done tasks from `days` days before `nowMs`. */
export async function loadDoneTasks(
  query: Query,
  nowMs: number,
  days = CALIB_DAYS,
): Promise<DoneTask[]> {
  const rows = await query<DoneRow>(DONE_TASKS_SQL, [nowMs - days * 86_400_000]);
  return rows.map((each) => ({
    areaId: each.area_id,
    estimateMin: each.estimate_min,
    source: each.estimate_source,
    actualMin: Number(each.actual_min) || 0,
    clean: each.clean === 1,
    completedAt: each.completed_at,
  }));
}

/** Stores the calibration through Rust (calib_replace): one replace, no undo. */
export type WriteCalib = (rows: CalibRow[]) => Promise<unknown>;

export const replaceCalib: WriteCalib = (rows) => invoke<number>("calib_replace", { rows });

/** Learns from the last 60 days and stores it. */
export async function runCalib(
  query: Query,
  write: WriteCalib,
  nowMs: number,
): Promise<CalibRow[]> {
  const rows = computeCalib(await loadDoneTasks(query, nowMs), nowMs);
  await write(rows);
  return rows;
}

/** The logical day this window last checked. */
let checkedFor: string | null = null;

/** Forgets the day checked, for a fresh database (tests). */
export function resetCalibCheck(): void {
  checkedFor = null;
}

/**
 * The first open of a logical day: learns unless the night review (or an
 * earlier open) already did today. Null when nothing ran.
 */
export async function ensureCalib(
  query: Query,
  write: WriteCalib,
  nowMs: number,
): Promise<CalibRow[] | null> {
  const today = logicalDate(nowMs);
  if (checkedFor === today) return null;
  const [ran] = await query<{ at: number | null }>(CALIB_RAN_SQL);
  const rows =
    ran?.at && logicalDate(ran.at) === today ? null : await runCalib(query, write, nowMs);
  checkedFor = today; // only once it worked: a failed run tries again
  return rows;
}
