/**
 * The old setup wizard's writes (before open days, ADR 0013): job hours,
 * focus slots and weekly targets in the routine. Replaced by setup on one
 * screen (T-105); kept only as a test fixture, to build the data someone set
 * up before open days still has.
 */
import { type Op } from "../kernel/db";
import { type ClockStyle } from "../capture/when";
import {
  type BlockDraft,
  DEFAULT_ANSWERS,
  type JobAnswer,
  LUNCH_MIN,
  type SetupAnswers,
  type TimeRange,
  toMinutes,
  type Weekday,
} from "../features/plan/routine";
import { SETUP_DONE_KEY } from "../features/plan/setup";

export interface SetupChoices extends SetupAnswers {
  clockStyle: ClockStyle;
  /** Weekly target per area id, in hours. */
  targetsHours: Record<string, number>;
}

const json = (value: unknown) => JSON.stringify(value);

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
  for (const block of blockRoutine(choices)) {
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

/** A job as it may be saved: answers from before job parts have no `parts`. */
export type SavedJob = Omit<JobAnswer, "parts"> & { parts?: TimeRange[] };

/** The job's parts; an old save's single start and end is one part. */
export function jobParts(job: SavedJob): TimeRange[] {
  return job.parts ?? [{ start: job.start ?? "", end: job.end ?? "" }];
}

const ALL_DAYS: Weekday[] = [1, 2, 3, 4, 5, 6, 7];

/** Free gaps of a day, given the blocks already placed and the waking window. */
function gaps(blocks: BlockDraft[], from: number, to: number): [number, number][] {
  const busy = blocks
    .map((block) => [block.startMin, block.startMin + block.durationMin] as [number, number])
    .sort((a, b) => a[0] - b[0]);
  const free: [number, number][] = [];
  let cursor = from;
  for (const [start, end] of busy) {
    if (start > cursor) free.push([cursor, Math.min(start, to)]);
    cursor = Math.max(cursor, end);
    if (cursor >= to) break;
  }
  if (cursor < to) free.push([cursor, to]);
  return free.filter(([start, end]) => end - start > 0);
}

/**
 * The old wizard's routine (before open days): jobs as fixed blocks, Quran
 * after waking, gym on its days, two email checks on workdays, the night
 * review, a rest day, and "area" focus slots in the free gaps. Nothing
 * overlaps except 10-minute email checks set inside another block; the day
 * ends at the hard stop.
 */
export function blockRoutine(answers: SetupAnswers): BlockDraft[] {
  const wake = toMinutes(answers.wake);
  const stop = toMinutes(answers.hardStop);
  const review = toMinutes(answers.review);
  const active = new Set(answers.activeAreas);
  const blocks: BlockDraft[] = [];

  for (const day of ALL_DAYS) {
    const today: BlockDraft[] = [];
    const add = (block: Omit<BlockDraft, "weekday">) => today.push({ weekday: day, ...block });
    const isRestDay = day === answers.restDay;
    const isWorkday = answers.jobs.some((job) => active.has(job.areaId) && job.days.includes(day));

    if (active.has("quran"))
      add({ startMin: wake, durationMin: 20, kind: "routine", areaId: "quran", title: "Quran" });

    for (const job of answers.jobs) {
      if (!active.has(job.areaId) || !job.days.includes(day)) continue;
      // One fixed block per part, all with the job's name (setup checks the parts).
      for (const part of jobParts(job)) {
        const start = toMinutes(part.start);
        const end = toMinutes(part.end);
        if (end > start)
          add({
            startMin: start,
            durationMin: end - start,
            kind: "fixed",
            areaId: job.areaId,
            title: job.name,
          });
      }
    }

    // Lunch keeps the gap between job parts out of the focus-block filler.
    if (isWorkday && answers.lunch)
      add({
        startMin: toMinutes(answers.lunch),
        durationMin: LUNCH_MIN,
        kind: "routine",
        areaId: null,
        title: "Lunch",
      });

    if (isWorkday && active.has("admin")) {
      // Older saved answers have no list: they keep the two default checks.
      for (const time of answers.emailChecks ?? DEFAULT_ANSWERS.emailChecks)
        add({
          startMin: toMinutes(time),
          durationMin: 10,
          kind: "routine",
          areaId: "admin",
          title: "Check email",
        });
    }

    if (active.has("gym") && answers.gymDays.includes(day) && !isRestDay) {
      add({
        startMin: toMinutes(answers.gymTime),
        durationMin: 45,
        kind: "routine",
        areaId: "gym",
        title: "Gym",
      });
    }

    add({
      startMin: review,
      durationMin: 15,
      kind: "routine",
      areaId: null,
      title: "Night review",
    });

    if (isRestDay) {
      add({
        startMin: wake + 30,
        durationMin: Math.max(30, review - wake - 60),
        kind: "rest",
        areaId: null,
        title: "Rest day",
      });
    } else {
      // Area blocks in free gaps: a 15-minute buffer on both sides, 45–90
      // minutes long, at most 2 on a workday and 3 on a free day (plan §3.7).
      const from = wake + 30;
      const limit = Math.min(review, stop);
      const maxBlocks = isWorkday ? 2 : 3;
      let placed = 0;
      // A short routine (an email check) inside a longer block doesn't split
      // gaps; one at a free time does, so no focus block lands on it. Touching
      // a longer block counts as inside only where that block's edge gets the
      // 15-minute buffer (a check at 10:00 after a part ending at 10:00); at
      // the window's edges there is no buffer, so the check splits the gap.
      const inside = (block: BlockDraft) => {
        const end = block.startMin + block.durationMin;
        return today.some((other) => {
          const otherEnd = other.startMin + other.durationMin;
          if (other === block || other.durationMin <= block.durationMin) return false;
          if (other.startMin <= block.startMin && end <= otherEnd) return true;
          if (otherEnd === block.startMin) return otherEnd > from;
          if (end === other.startMin) return other.startMin < limit;
          return false;
        });
      };
      const anchors = today.filter((block) => block.durationMin > 15 || !inside(block));
      for (const [start, end] of gaps(anchors, from, limit)) {
        let cursor = start === from ? start : start + 15;
        const lastEnd = end === limit ? end : end - 15;
        while (placed < maxBlocks && lastEnd - cursor >= 45) {
          const duration = Math.min(90, lastEnd - cursor);
          add({
            startMin: cursor,
            durationMin: duration,
            kind: "area",
            areaId: null,
            title: "Focus block",
          });
          placed++;
          cursor += duration + 15;
        }
      }
    }

    blocks.push(...today.sort((a, b) => a.startMin - b.startMin));
  }
  return blocks;
}
