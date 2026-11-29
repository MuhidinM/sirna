/**
 * Builds the starting weekly routine from the setup answers (plan §3.1–3.2).
 * Pure: the same answers always give the same blocks, and it is tested.
 */

export type Weekday = 1 | 2 | 3 | 4 | 5 | 6 | 7; // Monday = 1 … Sunday = 7

export interface TimeRange {
  start: string; // "08:00"
  end: string; // "12:00"
}

export interface JobAnswer {
  /** Any work area: Job A, Job B, a third job… */
  areaId: string;
  name: string;
  days: Weekday[];
  parts: TimeRange[];
  /** @deprecated Saves before job parts had one range (job hours are not blocks now). */
  start?: string;
  /** @deprecated See `start`. */
  end?: string;
}

export interface SetupAnswers {
  wake: string; // "06:00"
  hardStop: string; // "22:30"
  review: string; // "21:00"
  jobs: JobAnswer[];
  activeAreas: string[]; // area ids the user keeps
  restDay: Weekday;
  gymDays: Weekday[];
  gymTime: string; // "17:30"
  /** 10-minute "Check email" reminders on workdays; empty for none. */
  emailChecks: string[]; // ["10:00", "15:00"]
  /** A 1-hour lunch on workdays; none when missing or "". */
  lunch?: string; // "12:00"
}

export const LUNCH_MIN = 60;

export interface BlockDraft {
  weekday: Weekday;
  startMin: number;
  durationMin: number;
  kind: "fixed" | "routine" | "area" | "rest";
  areaId: string | null;
  title: string;
}

export const DEFAULT_ANSWERS: SetupAnswers = {
  wake: "06:00",
  hardStop: "22:30",
  review: "21:00",
  jobs: [
    {
      areaId: "joba",
      name: "Job A",
      days: [1, 2, 3, 4, 5],
      parts: [{ start: "08:00", end: "12:00" }],
    },
    {
      areaId: "jobb",
      name: "Job B",
      days: [1, 2, 3, 4, 5],
      parts: [{ start: "13:00", end: "17:00" }],
    },
  ],
  activeAreas: ["joba", "jobb", "jobhunt", "coding", "experiments", "gym", "quran", "admin"],
  restDay: 7,
  gymDays: [1, 3, 5],
  gymTime: "17:30",
  emailChecks: ["10:00", "15:00"],
};

export function toMinutes(hhmm: string): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!match) throw new RangeError(`Not a time: ${hhmm}`);
  const minutes = Number(match[1]) * 60 + Number(match[2]);
  if (Number(match[1]) > 23 || Number(match[2]) > 59) throw new RangeError(`Not a time: ${hhmm}`);
  return minutes;
}

export function toHhmm(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

const ALL_DAYS: Weekday[] = [1, 2, 3, 4, 5, 6, 7];

/**
 * The starting routine, set times only (open days, ADR 0013): Quran after
 * waking, lunch and email checks on workdays, gym on its days, the night
 * review, and a rest day. Jobs give the workdays; their hours are not
 * blocks, and Sirna plans no focus slots.
 */
export function defaultRoutine(answers: SetupAnswers): BlockDraft[] {
  const wake = toMinutes(answers.wake);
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
    }

    blocks.push(...today.sort((a, b) => a.startMin - b.startMin));
  }
  return blocks;
}
