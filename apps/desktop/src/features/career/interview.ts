/**
 * Interview mode (T-104, R-FWD-02; plan v3 "Things you didn't ask about" 6).
 *
 * `kifiya interview tue 10am` is one timed task, "Interview: Kifiya" in the
 * job hunt with the company as its lead, and three prep tasks before it:
 * research two days before, ten drill cards the day before and "tell me about
 * yourself" out loud that morning. 15 minutes after it a toast asks "How did
 * it go?" (reminders.rs); Today then asks for the questions they asked, and
 * each line becomes a drill card. Pure: no database, no clock.
 */
import { type Op } from "../../kernel/db";
import { shiftDate } from "../plan/carry";
import { type DayWindow } from "../../capture/when";
import { TASK_VERBS } from "../../capture/verbs";

/** The title every interview task starts with: Rust finds them by it (reminders.rs). */
export const INTERVIEW_PREFIX = "Interview: ";
/** The toast asks this long after the interview starts (reminders.rs INTERVIEW_ASK_MIN). */
export const ASK_AFTER_MIN = 15;
/**
 * With no time said, the toast asks at 18:00 Addis on the day: 15:00 UTC
 * (reminders.rs).
 */
const UNTIMED_ASK_HOUR_UTC = 15;
/** The interview's own reminder: an hour before, when pushes go quiet (push.rs). */
export const REMIND_BEFORE_MIN = 60;
/** How long the interview itself is planned for. */
export const INTERVIEW_MIN = 60;

export type Outcome = "good" | "meh" | "bad";
export const OUTCOMES: readonly { outcome: Outcome; label: string }[] = [
  { outcome: "good", label: "Good" },
  { outcome: "meh", label: "Meh" },
  { outcome: "bad", label: "Bad" },
];

/** Words about the kind of interview, not the company: "kifiya phone interview". */
const KIND_WORDS = new Set([
  "phone",
  "video",
  "online",
  "onsite",
  "final",
  "first",
  "second",
  "third",
  "tech",
  "technical",
  "hr",
  "job",
  "my",
  "the",
  "an",
  "a",
]);
/**
 * Not a job interview: "mock interview" is prep (forward/tag.ts), and a visa
 * or embassy interview is an errand, not a company.
 */
const NOT_A_COMPANY = new Set([
  "mock",
  "practice",
  "prep",
  "interview",
  "visa",
  "embassy",
  "consulate",
  "passport",
  "immigration",
  "dv",
  "residence",
  "medical",
  "doctor",
  "podcast",
  "radio",
  "tv",
]);

/**
 * Errands about an interview, not a company: "confirm kifiya interview",
 * "reschedule interview", "iron shirt for interview". The parser's task verbs
 * plus these may not open the company.
 */
const ERRAND_VERBS = new Set([
  "reschedule",
  "confirm",
  "prep",
  "iron",
  "dress",
  "wash",
  "attend",
  "join",
  "rehearse",
  "postpone",
  "move",
]);
/** A linking word means a phrase, not a name ("call hr about interview"). "of" stays: Bank of Abyssinia. */
const LINK_WORDS = new Set(["for", "about", "after", "before", "to", "with", "at", "on", "from"]);

const WORD = String.raw`[\p{L}\p{N}][\p{L}\p{N}&.'-]*`;
const COMPANY_FIRST = new RegExp(`^((?:${WORD}\\s+){0,3}?${WORD})\\s+interview$`, "iu");
const INTERVIEW_FIRST = new RegExp(
  `^interview\\s+(?:at|with|for)\\s+((?:${WORD}\\s+){0,2}?${WORD})$`,
  "iu",
);

const capitalise = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

/**
 * The company in "kifiya interview", "Kifiya phone interview", "interview at
 * Awash Bank". Null for anything else, and for "mock interview".
 */
export function readInterview(title: string): { company: string; lead: string } | null {
  const text = title.trim().replace(/\s+/g, " ");
  const match = COMPANY_FIRST.exec(text) ?? INTERVIEW_FIRST.exec(text);
  if (!match?.[1]) return null;
  const words = match[1].split(" ");
  while (words.length && KIND_WORDS.has(words[0]?.toLowerCase() ?? "")) words.shift();
  while (words.length && KIND_WORDS.has(words[words.length - 1]?.toLowerCase() ?? "")) words.pop();
  const first = words[0]?.toLowerCase() ?? "";
  if (TASK_VERBS.has(first) || ERRAND_VERBS.has(first)) return null;
  if (
    !words.length ||
    words.some(
      (word) => NOT_A_COMPANY.has(word.toLowerCase()) || LINK_WORDS.has(word.toLowerCase()),
    )
  )
    return null;
  const company = words.map(capitalise).join(" ");
  return { company, lead: words.join(" ").toLowerCase() };
}

/** "Interview: Kifiya". */
export const interviewTitle = (company: string) => `${INTERVIEW_PREFIX}${company}`;

/** The company back out of an interview task's title. */
export const companyOf = (title: string) =>
  title.startsWith(INTERVIEW_PREFIX) ? title.slice(INTERVIEW_PREFIX.length) : title;

export interface PrepTask {
  title: string;
  dueDate: string;
  estimateMin: number;
  plannedWindow?: DayWindow;
}

/**
 * The three prep tasks for an interview on `date`, never due before `today`:
 * an interview tomorrow gets its research today.
 */
export function prepTasks(company: string, date: string, today: string): PrepTask[] {
  const notBefore = (day: string) => (day < today ? today : day);
  return [
    { title: `Research ${company}`, dueDate: notBefore(shiftDate(date, -2)), estimateMin: 45 },
    { title: "Drill 10 interview cards", dueDate: notBefore(shiftDate(date, -1)), estimateMin: 30 },
    {
      title: "Say “tell me about yourself” out loud",
      dueDate: date,
      estimateMin: 10,
      plannedWindow: "morning",
    },
  ];
}

export interface InterviewInput {
  company: string;
  lead: string;
  /** The interview's logical day. */
  date: string;
  /** When it starts, if a time was said. */
  dueAt?: number;
  area: string | null;
  nowMs: number;
  today: string;
  newId: () => string;
}

/** The interview task and its three prep tasks, as inserts. */
export function interviewOps(input: InterviewInput): Op[] {
  const { company, lead, date, dueAt, area, nowMs, today, newId } = input;
  const remindAt =
    dueAt === undefined
      ? null
      : dueAt - REMIND_BEFORE_MIN * 60_000 > nowMs
        ? dueAt - REMIND_BEFORE_MIN * 60_000
        : dueAt;
  const ops: Op[] = [
    {
      op: "insert",
      table: "task_items",
      id: newId(),
      values: {
        title: interviewTitle(company),
        status: "todo",
        due_date: date,
        due_at: dueAt ?? null,
        remind_at: remindAt,
        estimate_min: INTERVIEW_MIN,
        estimate_source: "default",
        area_id: area,
        lead,
        origin: "capture",
      },
    },
  ];
  for (const prep of prepTasks(company, date, today))
    ops.push({
      op: "insert",
      table: "task_items",
      id: newId(),
      values: {
        title: prep.title,
        status: "todo",
        due_date: prep.dueDate,
        estimate_min: prep.estimateMin,
        estimate_source: "default",
        area_id: area,
        forward_kind: "prep",
        lead,
        origin: "capture",
        ...(prep.plannedWindow
          ? { planned_window: prep.plannedWindow, planned_date: prep.dueDate, planned_by: "user" }
          : {}),
      },
    });
  return ops;
}

// --- After the interview ----------------------------------------------------------

/** An interview that happened and whose questions aren't noted yet. */
export interface AfterRow {
  id: string;
  title: string;
  area_id: string | null;
  interview_outcome: string | null;
}

/**
 * Interviews to ask about on Today: started at least 15 minutes ago, within
 * the last week, questions not noted or skipped. With no time said it shows
 * from a day before today, or today once answered or once 18:00 has come (when
 * the toast asks, reminders.rs). The prefix test is exact-case, as in Rust.
 * ?1 = now (ms), ?2 = today.
 */
export const AFTER_SQL = `
  SELECT id, title, area_id, interview_outcome FROM task_items
  WHERE deleted_at IS NULL AND status != 'dropped' AND lead IS NOT NULL
    AND substr(title, 1, ${INTERVIEW_PREFIX.length}) = '${INTERVIEW_PREFIX}'
    AND interview_noted_at IS NULL
    AND ((due_at IS NOT NULL AND due_at + ${ASK_AFTER_MIN} * 60000 <= ?1
          AND due_at > ?1 - 7 * 86400000)
         OR (due_at IS NULL AND due_date < ?2 AND due_date >= date(?2, '-7 days'))
         OR (due_at IS NULL AND due_date = ?2
             AND (interview_outcome IS NOT NULL
                  OR ?1 >= CAST((julianday(?2) - 2440587.5) * 86400000 AS INTEGER)
                           + ${UNTIMED_ASK_HOUR_UTC} * 3600000)))
  ORDER BY COALESCE(due_at, 0), id
  LIMIT 1`;

/** The answer to "How did it go?" from Today (the toast writes the same column in Rust). */
export function outcomeOp(taskId: string, outcome: Outcome, nowMs: number): Op {
  return {
    op: "update",
    table: "task_items",
    id: taskId,
    values: { interview_outcome: outcome, status: "done", completed_at: nowMs },
  };
}

/** The questions they asked, one a line, as new drill cards plus the noted mark. */
export function questionsOps(
  task: { id: string; area_id: string | null },
  text: string,
  today: string,
  nowMs: number,
  newId: () => string,
): Op[] {
  const questions = text
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").trim())
    .filter((line) => line.length > 0);
  const ops: Op[] = questions.map((question) => ({
    op: "insert",
    table: "note_items",
    id: newId(),
    values: {
      kind: "drill",
      status: "kept",
      title: question,
      body: "",
      area_id: task.area_id,
      box: 1,
      due_on: today,
      origin: `interview:${task.id}`,
    },
  }));
  ops.push({
    op: "update",
    table: "task_items",
    id: task.id,
    values: { interview_noted_at: nowMs },
  });
  return ops;
}
