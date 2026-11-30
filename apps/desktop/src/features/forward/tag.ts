/**
 * Forward words (T-097): which kind of Forward work a task title is, and the
 * company or contact a shot is for. Capture's rules and the smart COMMAND
 * rows both tag through here, so "apply to Kifiya" counts the same either way.
 * Pure: no database, no clock.
 */
import { interviewTitle, readInterview } from "../career/interview";

export type ForwardKind = "apply" | "reach" | "follow" | "prep" | "learn";

/** The Forward areas the seed made (migration 0036): where tagged work goes by default. */
const FORWARD_IDS = new Set(["jobhunt", "coding"]);

/** Shots: outward actions that can lead to a job (plan v3, "Shots, explained"). */
export const SHOT_KINDS: readonly ForwardKind[] = ["apply", "reach", "follow"];

export interface ForwardTag {
  kind: ForwardKind;
  /** The company or contact, lowercase: one shot per lead a week counts. */
  lead?: string;
  /** "applied to Kifiya": a shot already taken, logged as done (#234). */
  done?: true;
}

/** A line that opens with a shot already taken: "applied to…", "I reached out to…". */
const TAKEN =
  /^\s*(?:i\s+(?:just\s+|already\s+)?)?(?:applied|reached\s+out|followed[\s-]*up|sent\s+(?:my\s+|an?\s+)?(?:cv|resume|application))\b/i;

const FOLLOW = /\bfollow(?:ed|ing)?[\s-]*up\b|\bfollowup\b/i;
/** "STAR stories": the capital letters only, so "start" or "star" stay plain words. */
const STAR = /\bSTAR\b/;
const PREP =
  /\binterview\s+(?:prep|practice|drill)\b|\bprep(?:are)?\s+for\b.*\binterview\b|\bmock\b|\bpracti[cs]e\s+(?:for\s+)?(?:the\s+|an?\s+|my\s+)?(?:interview|questions|leetcode|star)\b/i;
const REACH =
  /\breach(?:ed|ing)?\s+out\b|\blinkedin\b|\b(?:message|email|e-mail|dm|ping|text|contact|call)\s+(?:the\s+|a\s+|my\s+)?(?:recruiter|recruiters|hiring\s+manager|hr)\b/i;
const APPLY = /\b(?:apply|applied|applying|application|applications)\b/i;
/**
 * An apply word is a job application only with a sign of one: sent to or at
 * someone ("apply to Kifiya", "application to Awash") or a job word. "Apply
 * for passport", "visa application" and "apply sunscreen" are not shots.
 */
const APPLY_TO = /\b(?:apply|applied|applying|application|applications)\s+(?:to|at|with)\b/i;
const JOB_WORDS =
  /\b(?:jobs?|roles?|positions?|vacanc(?:y|ies)|internships?|openings?|company|companies|cv|resume|cover\s+letter|recruiters?|hiring)\b/i;
/** "of course" is not a course. */
const LEARN = /\b(?:learn|learning|study|studying|tutorial)\b|(?<!\bof\s+)\bcourse\b/i;

/** Words after "to"/"at" that are not a company. */
const NOT_A_LEAD = new Set([
  "the",
  "a",
  "an",
  "my",
  "this",
  "that",
  "some",
  "more",
  "job",
  "jobs",
  "role",
  "roles",
  "position",
  "positions",
  "company",
  "companies",
  "recruiter",
  "recruiters",
  "hr",
  "them",
  "him",
  "her",
  "linkedin",
]);

/** The first word after `at`, else after `to`/`with`/`on`, that names a company or person. */
export function leadIn(title: string): string | undefined {
  for (const words of [/\bat\s+([^\s,;:.!?]+)/gi, /\b(?:to|with|on)\s+([^\s,;:.!?]+)/gi]) {
    for (const match of title.matchAll(words)) {
      const word = (match[1] ?? "").toLowerCase().replace(/['’]s$/, "");
      if (!word || /^\d/.test(word) || NOT_A_LEAD.has(word)) continue;
      // "follow up on" isn't a lead; "up" never is.
      if (word === "up" || word === "out") continue;
      return word;
    }
  }
  return undefined;
}

/**
 * The Forward kind a title's words say, first match wins: a follow-up, then
 * interview prep, a reach-out, an application, learning. Null for anything else.
 * `jobHunt`: the line is already in the job hunt, so any apply word is a job
 * application.
 */
export function forwardTag(title: string, jobHunt = false): ForwardTag | null {
  const applies = APPLY.test(title) && (jobHunt || APPLY_TO.test(title) || JOB_WORDS.test(title));
  const kind: ForwardKind | null = FOLLOW.test(title)
    ? "follow"
    : PREP.test(title) || STAR.test(title)
      ? "prep"
      : REACH.test(title)
        ? "reach"
        : applies
          ? "apply"
          : LEARN.test(title)
            ? "learn"
            : null;
  if (!kind) return null;
  if (!SHOT_KINDS.includes(kind)) return { kind };
  const lead = leadIn(title.replace(FOLLOW, " "));
  const tag: ForwardTag = lead ? { kind, lead } : { kind };
  if (TAKEN.test(title)) tag.done = true;
  return tag;
}

/** The area a Forward task goes to when none was said: the job hunt, or coding for learning. */
export function forwardArea(
  kind: ForwardKind,
  areas: readonly { id: string; name: string }[],
): string | undefined {
  const id = kind === "learn" ? "coding" : "jobhunt";
  return areas.some((area) => area.id === id) ? id : undefined;
}

/**
 * Whether the title names one of your other areas by a word of its name
 * ("study quran"): learning words then mean that area, not coding.
 */
export function namesOtherArea(
  title: string,
  areas: readonly { id: string; name: string }[],
): boolean {
  const words = new Set(title.toLowerCase().split(/[^\p{L}\p{N}]+/u));
  return areas.some(
    (area) =>
      !FORWARD_IDS.has(area.id) &&
      (words.has(area.id.toLowerCase()) ||
        area.name
          .toLowerCase()
          .split(/\s+/)
          .some((word) => word.length > 3 && words.has(word))),
  );
}

/**
 * A captured task with its Forward kind, lead and, when no area was said, the
 * Forward area. Learning words in a line that names another area are left alone.
 */
export function tagTask<
  T extends {
    title: string;
    area?: string;
    areaKnown?: boolean;
    forwardKind?: ForwardKind;
    lead?: string;
    shotDone?: boolean;
    dueDate?: string;
    interview?: string;
  },
>(task: T, areas: readonly { id: string; name: string }[] = []): T {
  // `kifiya interview tue 10am` (T-104): an interview needs its day.
  const met = task.dueDate ? readInterview(task.title) : null;
  if (met) {
    const interview: T = {
      ...task,
      title: interviewTitle(met.company),
      interview: met.company,
      lead: met.lead,
    };
    if (!task.area && areas.some((area) => area.id === "jobhunt")) {
      interview.area = "jobhunt";
      interview.areaKnown = true;
    }
    return interview;
  }
  const tag = forwardTag(task.title, task.area === "jobhunt");
  if (!tag) return task;
  if (
    tag.kind === "learn" &&
    (namesOtherArea(task.title, areas) || (task.area && !FORWARD_IDS.has(task.area)))
  )
    return task;
  const tagged: T = { ...task, forwardKind: tag.kind };
  if (tag.lead) tagged.lead = tag.lead;
  if (tag.done) tagged.shotDone = true;
  if (!task.area) {
    const area = forwardArea(tag.kind, areas);
    if (area) {
      tagged.area = area;
      tagged.areaKnown = true;
    }
  }
  return tagged;
}
