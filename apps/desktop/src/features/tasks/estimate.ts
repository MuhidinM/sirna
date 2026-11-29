/**
 * A task's time guess and where it came from (plan v3 "How big is a size?",
 * T-091). Best first: what you typed (`~2h`), your own past times for similar
 * tasks in that area blended with the area's usual time, the AI's size, then
 * the default 30 min. Pure: the capture box loads the past once per open.
 */
import { type Op } from "../../kernel/db";

export type EstimateSource = "typed" | "history" | "ai" | "default";

export const DEFAULT_GUESS_MIN = 30;
/** How much the area's usual time weighs against your similar tasks: (n·similar + 3·area)/(n+3). */
export const AREA_WEIGHT = 3;
/** An area's usual time counts on its own only from this many done tasks. */
export const AREA_MIN_TASKS = 3;
/** A past task is similar when at least this share of the new title's words are in it. */
export const SIMILAR_SHARE = 0.5;

/** A done task and the real focus minutes it took (v_focus_share). */
export interface PastTask {
  title: string;
  area_id: string | null;
  minutes: number;
}

/**
 * Done top-level tasks with the focus time they really took, newest first.
 * Split steps are left out: they are parts of a task, so they would pull the
 * area's usual time down for the whole tasks you capture.
 */
export const PAST_EFFORT_SQL = `
  SELECT t.title, t.area_id, SUM(s.minutes) AS minutes
  FROM task_items AS t
  JOIN v_focus_share AS s ON s.task_id = t.id
  WHERE t.status = 'done' AND t.deleted_at IS NULL AND t.area_id IS NOT NULL
    AND t.parent_id IS NULL
  GROUP BY t.id
  HAVING SUM(s.minutes) >= 1
  ORDER BY MAX(t.completed_at) DESC
  LIMIT 400`;

export interface Guess {
  minutes: number;
  source: EstimateSource;
  /** "like your past "fix bug" tasks": only for a guess from history. */
  basis?: string;
}

export interface GuessInput {
  title: string;
  areaId?: string | null | undefined;
  /** The area's name, for "like your past Job A tasks". */
  areaName?: string | undefined;
  /** `~2h` in the line. */
  typedMin?: number | undefined;
  /** The AI's size, in minutes. */
  aiMin?: number | undefined;
  past?: readonly PastTask[] | undefined;
}

/** Words that say nothing about the work. */
const STOP = new Set([
  "a",
  "an",
  "and",
  "the",
  "to",
  "for",
  "of",
  "on",
  "in",
  "at",
  "with",
  "my",
  "is",
  "it",
  "up",
]);

/** A title's words: lowercase, letters and digits, no small filler words. */
export function words(title: string): Set<string> {
  return new Set(
    title
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((word) => word && !STOP.has(word)),
  );
}

/** The share of `title`'s words found in `other` (0 when `title` has none). */
export function overlap(title: Set<string>, other: Set<string>): number {
  if (!title.size) return 0;
  let shared = 0;
  for (const word of title) if (other.has(word)) shared += 1;
  return shared / title.size;
}

export function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? (sorted[mid] ?? 0) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

/** To the nearest 5 minutes, at least 5. */
const round5 = (minutes: number) => Math.max(5, Math.round(minutes / 5) * 5);

/** Your past for this title and area, or null when there is too little of it. */
export function fromHistory(input: GuessInput): Guess | null {
  const { areaId, past = [] } = input;
  if (!areaId) return null;
  const inArea = past.filter((task) => task.area_id === areaId && task.minutes > 0);
  if (!inArea.length) return null;
  const mine = words(input.title);
  const similar = inArea
    .map((task) => ({ task, share: overlap(mine, words(task.title)) }))
    .filter((each) => each.share >= SIMILAR_SHARE);
  const n = similar.length;
  if (n === 0 && inArea.length < AREA_MIN_TASKS) return null;
  const area = median(inArea.map((task) => task.minutes));
  if (n === 0)
    return {
      minutes: round5(area),
      source: "history",
      basis: `like your past ${input.areaName ?? "area"} tasks`,
    };
  const like = median(similar.map((each) => each.task.minutes));
  const blended = (n * like + AREA_WEIGHT * area) / (n + AREA_WEIGHT);
  // The closest past title names the kind of task.
  const closest = [...similar].sort((a, b) => b.share - a.share)[0]?.task.title ?? input.title;
  return {
    minutes: round5(blended),
    source: "history",
    basis: `like your past "${closest}" tasks`,
  };
}

/** The guess, best first: typed > history > ai > default. */
export function guessEstimate(input: GuessInput): Guess {
  if (input.typedMin && input.typedMin > 0) return { minutes: input.typedMin, source: "typed" };
  const history = fromHistory(input);
  if (history) return history;
  if (input.aiMin && input.aiMin > 0) return { minutes: input.aiMin, source: "ai" };
  return { minutes: DEFAULT_GUESS_MIN, source: "default" };
}

/**
 * The task's columns for a guess. The default writes no minutes (NULL means
 * 30 to the planner and the packer), so a task with no real guess stays as
 * before; the others write theirs.
 */
export function guessValues(guess: Guess): {
  estimate_min: number | null;
  estimate_source: EstimateSource;
  estimate_basis: string | null;
} {
  return {
    estimate_min: guess.source === "default" ? null : guess.minutes,
    estimate_source: guess.source,
    estimate_basis: guess.basis ?? null,
  };
}

/** The muted note next to "~45 min". */
export function sourceNote(source: EstimateSource, basis?: string | null): string {
  switch (source) {
    case "typed":
      return "your typing";
    case "history":
      return basis || "like your past tasks";
    case "ai":
      return "AI guess";
    case "default":
      return "default";
  }
}

/**
 * What a task row shows: its minutes and source. A task saved before sources
 * were kept says "your typing" when it has minutes (you set them) and
 * "default" when it has none.
 */
export function shownEstimate(task: {
  estimate_min: number | null;
  estimate_source?: string | null;
  estimate_basis?: string | null;
}): { minutes: number; source: EstimateSource; note: string } {
  const known = ["typed", "history", "ai", "default"] as const;
  const stored = known.find((source) => source === task.estimate_source);
  const minutes =
    task.estimate_min && task.estimate_min > 0 ? task.estimate_min : DEFAULT_GUESS_MIN;
  const source: EstimateSource =
    task.estimate_min && task.estimate_min > 0
      ? stored && stored !== "default"
        ? stored
        : "typed"
      : "default";
  return { minutes, source, note: sourceNote(source, task.estimate_basis) };
}

/** The chips a click on the time offers: 15m · 30m · 1h · 2h · half day · several days. */
export const ESTIMATE_CHIPS: readonly { label: string; minutes: number }[] = [
  { label: "15m", minutes: 15 },
  { label: "30m", minutes: 30 },
  { label: "1h", minutes: 60 },
  { label: "2h", minutes: 120 },
  { label: "half day", minutes: 240 },
  { label: "several days", minutes: 480 },
];

/** A chip picked: your choice now, so it is typed. */
export function chipOps(taskId: string, minutes: number): Op[] {
  return [
    {
      op: "update",
      table: "task_items",
      id: taskId,
      values: { estimate_min: minutes, estimate_source: "typed", estimate_basis: null },
    },
  ];
}
