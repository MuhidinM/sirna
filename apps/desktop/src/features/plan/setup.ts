/** Turns the setup answers into database writes (plan §3.1). Pure and tested. */
import { type Op } from "../../kernel/db";
import { type ClockStyle } from "../../capture/when";
import { areaId } from "./editor";
import { DEFAULT_ANSWERS, defaultRoutine, type JobAnswer, type SetupAnswers } from "./routine";

export const SETUP_DONE_KEY = "setup.done";

export interface SetupChoices extends SetupAnswers {
  clockStyle: ClockStyle;
  /** Weekly target per area id, in hours. */
  targetsHours: Record<string, number>;
}

const json = (value: unknown) => JSON.stringify(value);

/**
 * A new job row: the first free "Job A", "Job B", … name, Mon–Fri 09:00–17:00,
 * and an id no area has used ("Job C" → "job-c").
 */
export function newJob(takenIds: Iterable<string>, takenNames: Iterable<string>): JobAnswer {
  const names = new Set([...takenNames].map((name) => name.trim().toLowerCase()));
  const letter = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
    .split("")
    .find((l) => !names.has(`job ${l.toLowerCase()}`));
  const name = letter ? `Job ${letter}` : "Job";
  return {
    areaId: areaId(name, takenIds),
    name,
    days: [1, 2, 3, 4, 5],
    parts: [{ start: "09:00", end: "17:00" }],
  };
}

/**
 * `allAreaIds` are the saved areas setup switches on or off: every job (removed
 * ones too) and the fixed list. A job not in `existingAreaIds` is new and gets
 * its area row here, before the routine blocks that point at it; left out,
 * every job counts as saved.
 */
export function setupOps(
  choices: SetupChoices,
  existingBlockIds: string[],
  allAreaIds: string[],
  newId: () => string,
  existingAreaIds: Iterable<string> = choices.jobs.map((job) => job.areaId),
): Op[] {
  const ops: Op[] = [];
  const setting = (key: string, value: unknown) =>
    ops.push({
      op: "upsert",
      table: "core_settings",
      id: key,
      values: { value_json: json(value) },
    });

  setting("day.wake", choices.wake);
  setting("day.hard_stop", choices.hardStop);
  setting("day.review", choices.review);
  setting("capture.clock_style", choices.clockStyle);
  setting("setup.answers", {
    jobs: choices.jobs,
    restDay: choices.restDay,
    gymDays: choices.gymDays,
    gymTime: choices.gymTime,
    emailChecks: choices.emailChecks,
    lunch: choices.lunch ?? "",
  });

  const active = new Set(choices.activeAreas);
  for (const id of allAreaIds) {
    const values: Record<string, number> = { active: active.has(id) ? 1 : 0 };
    const hours = choices.targetsHours[id];
    if (hours !== undefined && Number.isFinite(hours) && hours >= 0)
      values.weekly_target_min = Math.round(hours * 60);
    ops.push({ op: "update", table: "area_items", id, values });
  }
  const saved = new Set(existingAreaIds);
  for (const job of choices.jobs) {
    if (saved.has(job.areaId)) {
      ops.push({ op: "update", table: "area_items", id: job.areaId, values: { name: job.name } });
      continue;
    }
    // Like the seeded Job A and Job B (migration 0007).
    ops.push({
      op: "insert",
      table: "area_items",
      id: job.areaId,
      values: {
        name: job.name,
        kind: "work",
        color: "work",
        weekly_target_min: 0,
        capped: 0,
        protected: 0,
        priority_rank: 2,
        report_daily: 1,
        active: active.has(job.areaId) ? 1 : 0,
      },
    });
  }

  // Running setup again replaces the routine.
  for (const id of existingBlockIds) ops.push({ op: "delete", table: "routine_blocks", id });
  for (const block of defaultRoutine(choices)) {
    ops.push({
      op: "insert",
      table: "routine_blocks",
      id: newId(),
      values: {
        weekday: block.weekday,
        start_min: block.startMin,
        duration_min: block.durationMin,
        kind: block.kind,
        area_id: block.areaId,
        title: block.title,
      },
    });
  }

  setting(SETUP_DONE_KEY, true);
  return ops;
}

// --- Setup on one screen (T-098, ADR 0013) ---------------------------------------

/** "A good day is … hours of focus" (`day.good_hours`). */
export const GOOD_HOURS = [3, 4, 5, 6] as const;

/** A job on the one screen: a name and its daily report switch; no hours. */
export interface OpenJob {
  areaId: string;
  name: string;
  reportDaily: boolean;
}

export interface OpenSetupChoices {
  wake: string; // "06:00"
  review: string; // "21:00"
  goodHours: number;
  jobs: OpenJob[];
  city: "addis" | "adama";
  pushMode: "strict" | "gentle" | "off";
  /** What setup saved before (gym, email checks, rest day, lunch): kept as it was. */
  previous?: Partial<SetupAnswers> | undefined;
  /** Areas on now (Quran, Gym, Life admin…); jobs are switched on by the screen. */
  activeAreas: string[];
}

/** What stops the jobs from saving, in words; null when they are fine. */
export function openJobProblem(jobs: { name: string }[]): string | null {
  const seen = new Set<string>();
  for (const job of jobs) {
    const name = job.name.trim();
    if (!name) return "Every job needs a name.";
    if (seen.has(name.toLowerCase()))
      return `Two jobs are called "${name}". Give each its own name.`;
    seen.add(name.toLowerCase());
  }
  return null;
}

/**
 * The one screen's writes. Jobs are names only: no hours, so the routine has
 * no job blocks and no focus slots, only the set times (Quran, gym, lunch,
 * email checks, the night review, the rest day). `savedJobIds` are the job
 * areas saved now: one left off the list switches off (its history, pay and
 * tasks stay); `takenIds` holds every area id ever used.
 */
export function openSetupOps(
  choices: OpenSetupChoices,
  existingBlockIds: string[],
  savedJobIds: string[],
  takenIds: Iterable<string>,
  newId: () => string,
): Op[] {
  const ops: Op[] = [];
  const setting = (key: string, value: unknown) =>
    ops.push({
      op: "upsert",
      table: "core_settings",
      id: key,
      values: { value_json: json(value) },
    });
  const previous = choices.previous ?? {};
  const listed = new Set(choices.jobs.map((job) => job.areaId));
  const jobs: JobAnswer[] = choices.jobs.map((job) => ({
    areaId: job.areaId,
    name: job.name.trim(),
    // Days only say which days are workdays (email checks, lunch); no hours.
    days: previous.jobs?.find((saved) => saved.areaId === job.areaId)?.days ?? [1, 2, 3, 4, 5],
    parts: [],
  }));
  const active = [
    ...choices.activeAreas.filter((id) => !savedJobIds.includes(id)),
    ...jobs.map((job) => job.areaId),
  ];
  const answers: SetupAnswers = {
    wake: choices.wake,
    hardStop: previous.hardStop ?? DEFAULT_ANSWERS.hardStop,
    review: choices.review,
    jobs,
    activeAreas: active,
    restDay: previous.restDay ?? DEFAULT_ANSWERS.restDay,
    gymDays: previous.gymDays ?? DEFAULT_ANSWERS.gymDays,
    gymTime: previous.gymTime ?? DEFAULT_ANSWERS.gymTime,
    emailChecks: previous.emailChecks ?? DEFAULT_ANSWERS.emailChecks,
    lunch: previous.lunch ?? "",
  };

  setting("day.wake", answers.wake);
  setting("day.hard_stop", answers.hardStop);
  setting("day.review", answers.review);
  setting("day.good_hours", choices.goodHours);
  setting("prayer.city", choices.city);
  setting("push.mode", choices.pushMode);
  setting("setup.answers", {
    jobs: answers.jobs,
    restDay: answers.restDay,
    gymDays: answers.gymDays,
    gymTime: answers.gymTime,
    emailChecks: answers.emailChecks,
    lunch: answers.lunch,
  });

  const taken = new Set(takenIds);
  for (const job of choices.jobs) {
    const values = { name: job.name.trim(), report_daily: job.reportDaily ? 1 : 0, active: 1 };
    if (taken.has(job.areaId)) {
      ops.push({ op: "upsert", table: "area_items", id: job.areaId, values });
      continue;
    }
    // An upsert, not an insert: when the save went through but what follows
    // it failed, pressing Start again (with the ids read before) still works.
    ops.push({
      op: "upsert",
      table: "area_items",
      id: job.areaId,
      values: {
        ...values,
        kind: "work",
        color: "work",
        weekly_target_min: 0,
        capped: 0,
        protected: 0,
        priority_rank: 2,
      },
    });
  }
  for (const id of savedJobIds)
    if (!listed.has(id)) ops.push({ op: "update", table: "area_items", id, values: { active: 0 } });

  // Running setup again replaces the routine: set times only.
  for (const id of existingBlockIds) ops.push({ op: "delete", table: "routine_blocks", id });
  for (const block of defaultRoutine(answers)) {
    if (block.kind === "area") continue;
    ops.push({
      op: "insert",
      table: "routine_blocks",
      id: newId(),
      values: {
        weekday: block.weekday,
        start_min: block.startMin,
        duration_min: block.durationMin,
        kind: block.kind,
        area_id: block.areaId,
        title: block.title,
      },
    });
  }

  setting(SETUP_DONE_KEY, true);
  return ops;
}

/** A new job on the one screen: the first free "Job A", "Job B", … name, daily report on. */
export function newOpenJob(takenIds: Iterable<string>, takenNames: Iterable<string>): OpenJob {
  const { areaId, name } = newJob(takenIds, takenNames);
  return { areaId, name, reportDaily: true };
}
