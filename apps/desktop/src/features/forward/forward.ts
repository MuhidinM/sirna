/**
 * Forward bars and shots (T-097, R-FWD-01; plan v3 "Shots, explained" and
 * "Can I set the bars?"). The counting is shots.sql; this file gives the
 * week it counts, the words the bars show in, the ops Settings writes, the
 * follow-up an application asks for, the evergreen "Find 3 leads" task and
 * the missed-bar question. Pure apart from the SQL strings.
 */
import { type Op } from "../../kernel/db";
import { logicalDate, showDate } from "../../kernel/dates";
import { isoWeekday, shiftDate, weekStart } from "../plan/carry";
import { type ForwardKind } from "./tag";
import shotsSql from "./queries/shots.sql?raw";

export { shotsSql };

export type GoalKind = ForwardKind | "shots";
export type GoalUnit = "count" | "minutes";

/** A bar and this week's progress, as shots.sql gives it. */
export interface BarRow extends Record<string, string | number | null> {
  id: string;
  kind: GoalKind;
  unit: GoalUnit;
  weekly_target: number;
  created_at: number;
  /** Shots (count) or whole minutes. */
  done: number;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** The week (Monday on, the day starting 03:00 Addis) `nowMs` falls in, `back` weeks ago. */
export function forwardWeek(
  nowMs: number,
  back = 0,
): { monday: string; start: number; end: number } {
  const monday = shiftDate(weekStart(logicalDate(nowMs)), -7 * back);
  const start = Date.parse(`${monday}T03:00:00+03:00`);
  return { monday, start, end: start + 7 * DAY_MS };
}

/** The parameters of shots.sql for that week. */
export function shotsParams(nowMs: number, back = 0): [number, number] {
  const { start, end } = forwardWeek(nowMs, back);
  return [start, end];
}

/** Bars are counts for shots, minutes for learning and prep. */
export function unitOf(kind: GoalKind): GoalUnit {
  return kind === "prep" || kind === "learn" ? "minutes" : "count";
}

/** What a bar is called on Today and the widget ("Applied 2/5"). */
const SHORT: Record<GoalKind, string> = {
  apply: "Applied",
  reach: "Reached out",
  follow: "Followed up",
  shots: "Shots",
  prep: "Prep",
  learn: "Learn",
};

/** What a bar is called in Settings and the missed-bar question. */
export const GOAL_NAMES: Record<GoalKind, { one: string; many: string }> = {
  apply: { one: "application", many: "applications" },
  reach: { one: "reach-out", many: "reach-outs" },
  follow: { one: "follow-up", many: "follow-ups" },
  shots: { one: "shot", many: "shots" },
  prep: { one: "hour of interview prep", many: "hours of interview prep" },
  learn: { one: "hour of learning", many: "hours of learning" },
};

/** Hours with at most one decimal: 90 → "1.5", 240 → "4". */
export function hours(minutes: number): string {
  return String(Math.round((minutes / 60) * 10) / 10);
}

/** One bar: "Applied 2/5" or "Learn 1.5/4 h". */
export function barText(bar: Pick<BarRow, "kind" | "unit" | "weekly_target" | "done">): string {
  return bar.unit === "minutes"
    ? `${SHORT[bar.kind]} ${hours(bar.done)}/${hours(bar.weekly_target)} h`
    : `${SHORT[bar.kind]} ${bar.done}/${bar.weekly_target}`;
}

/** The bars in one line: "Applied 2/5 · Learn 1.5/4 h"; empty with no bars. */
export function barsLine(bars: readonly BarRow[]): string {
  return bars.map(barText).join(" · ");
}

export const behind = (bar: Pick<BarRow, "done" | "weekly_target">) => bar.done < bar.weekly_target;

/** The bars Settings suggests: Applications 5/week, Reach-outs 3, Learn 4 h, Interview prep 2 h. */
export const SUGGESTED_GOALS: readonly { kind: GoalKind; target: number }[] = [
  { kind: "apply", target: 5 },
  { kind: "reach", target: 3 },
  { kind: "learn", target: 240 },
  { kind: "prep", target: 120 },
];

export const GOALS_SQL = `SELECT id, kind, unit, weekly_target, created_at FROM forward_goals
  WHERE deleted_at IS NULL ORDER BY CASE unit WHEN 'count' THEN 0 ELSE 1 END, created_at, id`;

/** A new bar; a minutes bar's target is in minutes. */
export function addGoalOp(kind: GoalKind, target: number, id: string): Op {
  return {
    op: "insert",
    table: "forward_goals",
    id,
    values: { kind, unit: unitOf(kind), weekly_target: Math.max(1, Math.round(target)) },
  };
}

export function setTargetOp(id: string, target: number): Op {
  return {
    op: "update",
    table: "forward_goals",
    id,
    values: { weekly_target: Math.max(1, Math.round(target)) },
  };
}

export function removeGoalOp(id: string): Op {
  return { op: "delete", table: "forward_goals", id };
}

// --- Apply → follow up ---------------------------------------------------------------

/** Working days after an application before you follow up. */
export const FOLLOW_UP_WORKDAYS = 3;

/** `date` moved on by working days (Monday to Friday). */
export function addWorkdays(date: string, days: number): string {
  let day = date;
  let left = days;
  while (left > 0) {
    day = shiftDate(day, 1);
    if (isoWeekday(day) <= 5) left -= 1;
  }
  return day;
}

export const FOLLOW_SKIP_KEY = "forward.follow_skip";

/**
 * Applications ticked today (in a lane, at check-out or in a list) that have
 * no follow-up yet and weren't waved off. ?1 = start of the logical day.
 * A follow-up made from the question (origin follow:<id>) answers it for
 * good, deleted or not, so a re-tick or an undone tick doesn't ask again.
 */
export const FOLLOW_ASK_SQL = `
  SELECT t.id, t.title, t.lead, t.area_id
  FROM task_items AS t
  WHERE t.deleted_at IS NULL AND t.status = 'done' AND t.evergreen = 0
    AND t.forward_kind = 'apply' AND t.completed_at >= ?1
    AND NOT EXISTS (
      SELECT 1 FROM task_items AS f
      WHERE f.origin = 'follow:' || t.id
         OR (f.deleted_at IS NULL AND f.forward_kind = 'follow'
             AND f.created_at >= t.completed_at
             AND (f.lead = t.lead OR f.title = 'Follow up: ' || t.title)))
    AND NOT EXISTS (
      SELECT 1 FROM core_settings AS s, json_each(s.value_json) AS j
      WHERE s.key = '${FOLLOW_SKIP_KEY}' AND j.value = t.id)
  ORDER BY t.completed_at, t.id`;

export interface AppliedRow extends Record<string, string | number | null> {
  id: string;
  title: string;
  lead: string | null;
  area_id: string | null;
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** "Follow up: Kifiya" for a lead, else after the application's own title. */
export function followTitle(applied: Pick<AppliedRow, "title" | "lead">): string {
  return `Follow up: ${applied.lead ? capital(applied.lead) : applied.title}`;
}

/** The question: "Follow up Thu 3 Dec?" */
export function followAsk(today: string): string {
  return `Follow up ${showDate(addWorkdays(today, FOLLOW_UP_WORKDAYS), today, { weekday: true })}?`;
}

/** The follow-up task, due 3 working days on, with the lead, in the application's area. */
export function followOps(applied: AppliedRow, today: string, id: string): Op[] {
  return [
    {
      op: "insert",
      table: "task_items",
      id,
      values: {
        title: followTitle(applied),
        status: "todo",
        forward_kind: "follow",
        lead: applied.lead,
        area_id: applied.area_id,
        due_date: addWorkdays(today, FOLLOW_UP_WORKDAYS),
        estimate_min: 15,
        origin: `follow:${applied.id}`,
      },
    },
  ];
}

/** "Not now": the application is not asked about again. */
export function skipFollowOp(skipped: readonly string[], id: string): Op {
  return {
    op: "upsert",
    table: "core_settings",
    id: FOLLOW_SKIP_KEY,
    // Only the newest few matter: the question is for today's ticks.
    values: { value_json: JSON.stringify([...skipped, id].slice(-20)) },
  };
}

// --- The evergreen "Find 3 leads" ---------------------------------------------------------

export const FIND_LEADS_TITLE = "Find 3 leads";

/**
 * The area applications go to (the job hunt, else the first Forward area)
 * when it never had an evergreen task: one you deleted stays deleted.
 */
export const EVERGREEN_NEEDED_SQL = `
  SELECT a.id FROM area_items AS a
  WHERE a.forward = 1 AND a.active = 1 AND a.deleted_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM task_items AS t
                    WHERE t.evergreen = 1 AND t.area_id = a.id)
    AND a.id = (SELECT b.id FROM area_items AS b
                WHERE b.forward = 1 AND b.active = 1 AND b.deleted_at IS NULL
                ORDER BY b.id = 'jobhunt' DESC, b.priority_rank, b.id LIMIT 1)`;

/** One id per area, so two first uses at once make one task (the second insert fails). */
export const evergreenId = (areaId: string) => `find-leads:${areaId}`;

/**
 * The evergreen task: never finished, 15 min, offered only as the Forward
 * lead. Not a shot (finding leads is not an outward action) and not learning.
 */
export function evergreenOps(areaId: string): Op[] {
  return [
    {
      op: "insert",
      table: "task_items",
      id: evergreenId(areaId),
      values: {
        title: FIND_LEADS_TITLE,
        status: "todo",
        area_id: areaId,
        evergreen: 1,
        estimate_min: 15,
        origin: "forward",
      },
    },
  ];
}

/** Creates the evergreen task on first use. */
export async function ensureEvergreen(
  read: (sql: string) => Promise<{ id: string }[]>,
  write: (ops: Op[]) => Promise<unknown>,
): Promise<void> {
  const [area] = await read(EVERGREEN_NEEDED_SQL);
  if (area) await write(evergreenOps(area.id));
}

// --- Missed bars ------------------------------------------------------------------------

export const MISSED_ASKED_KEY = "forward.missed_asked";

/** A bar missed both of the last two whole weeks, that existed all through them. */
export interface MissedBar {
  id: string;
  kind: GoalKind;
  unit: GoalUnit;
  target: number;
  /** The lower target offered: one fewer, or an hour less. */
  lower: number;
}

/**
 * The bar to ask about, if any: missed 2 weeks running, set before those
 * weeks began, and not asked about since (asked[id] holds the Monday of the
 * week it was asked in; it is asked again only after 2 more missed weeks).
 */
export function missedBar(
  lastWeek: readonly BarRow[],
  weekBefore: readonly BarRow[],
  weekBeforeStart: number,
  thisMonday: string,
  asked: Record<string, string>,
): MissedBar | null {
  for (const bar of lastWeek) {
    const before = weekBefore.find((row) => row.id === bar.id);
    if (!before || bar.created_at >= weekBeforeStart) continue;
    if (!behind(bar) || !behind(before)) continue;
    const when = asked[bar.id];
    if (when && when > shiftDate(thisMonday, -14)) continue;
    const step = bar.unit === "minutes" ? 60 : 1;
    const lower = bar.weekly_target - step;
    if (lower < 1) continue;
    return { id: bar.id, kind: bar.kind, unit: bar.unit, target: bar.weekly_target, lower };
  }
  return null;
}

/** "Keep 5 applications a week, or lower to 4?" */
export function missedQuestion(bar: MissedBar): string {
  const amount = (value: number) => (bar.unit === "minutes" ? hours(value) : String(value));
  const name =
    bar.target === (bar.unit === "minutes" ? 60 : 1)
      ? GOAL_NAMES[bar.kind].one
      : GOAL_NAMES[bar.kind].many;
  return `Keep ${amount(bar.target)} ${name} a week, or lower to ${amount(bar.lower)}?`;
}

/** Either answer: the bar is not asked about again for two weeks; Lower also sets it. */
export function missedAnswerOps(
  bar: MissedBar,
  lower: boolean,
  asked: Record<string, string>,
  thisMonday: string,
): Op[] {
  const ops: Op[] = [
    {
      op: "upsert",
      table: "core_settings",
      id: MISSED_ASKED_KEY,
      values: { value_json: JSON.stringify({ ...asked, [bar.id]: thisMonday }) },
    },
  ];
  if (lower) ops.unshift(setTargetOp(bar.id, bar.lower));
  return ops;
}

/** The asked map from its setting; anything unreadable is an empty map. */
export function readAsked(valueJson: string | null | undefined): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(valueJson ?? "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      return Object.fromEntries(
        Object.entries(parsed).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      );
  } catch {
    // An unreadable setting: ask as if never asked.
  }
  return {};
}

/** The skipped list from its setting. */
export function readSkipped(valueJson: string | null | undefined): string[] {
  try {
    const parsed: unknown = JSON.parse(valueJson ?? "[]");
    if (Array.isArray(parsed)) return parsed.filter((id): id is string => typeof id === "string");
  } catch {
    // Unreadable: nothing skipped.
  }
  return [];
}

// --- Forward time in the week plan (#234) ----------------------------------------------

/** Planned time for one shot (an application, a reach-out, a follow-up). */
export const SHOT_PLAN_MIN = 30;
/** Forward time never takes more than this share of a day. */
export const FORWARD_DAY_SHARE = 0.4;

/** Minutes a set of bars still needs: hours left, and shots left at SHOT_PLAN_MIN each. */
export function forwardNeedMin(
  bars: readonly Pick<BarRow, "unit" | "weekly_target" | "done">[],
): number {
  return bars.reduce((sum, bar) => {
    const left = Math.max(0, bar.weekly_target - bar.done);
    return sum + (bar.unit === "minutes" ? left : left * SHOT_PLAN_MIN);
  }, 0);
}

/**
 * The minutes each day keeps for Forward work (#234). This week's days share
 * what the bars still need over the workdays left; days in the next week
 * share the full targets. A day with no capacity, or not a workday, keeps
 * nothing; no day keeps more than FORWARD_DAY_SHARE of itself. Rounded to 5.
 */
export function forwardReserve(
  bars: readonly Pick<BarRow, "unit" | "weekly_target" | "done">[],
  days: readonly { date: string; capacityMin: number }[],
  /** The Monday the next week starts on (logical date). */
  nextMonday: string,
  workWeekdays: ReadonlySet<number>,
): Map<string, number> {
  const out = new Map<string, number>();
  const open = (date: string, capacity: number) =>
    capacity > 0 && workWeekdays.has(isoWeekday(date));
  const thisWeek = days.filter((day) => day.date < nextMonday && open(day.date, day.capacityMin));
  const nowNeed = forwardNeedMin(bars);
  const fullNeed = forwardNeedMin(bars.map((bar) => ({ ...bar, done: 0 })));
  const perWorkday = workWeekdays.size > 0 ? fullNeed / workWeekdays.size : 0;
  for (const day of days) {
    if (!open(day.date, day.capacityMin)) continue;
    const want =
      day.date < nextMonday ? (thisWeek.length > 0 ? nowNeed / thisWeek.length : 0) : perWorkday;
    const minutes = Math.round(Math.min(want, day.capacityMin * FORWARD_DAY_SHARE) / 5) * 5;
    if (minutes > 0) out.set(day.date, minutes);
  }
  return out;
}

// --- Standing hours tasks (#236) ---------------------------------------------------------

/** What a standing hours task is called, and the area it prefers. */
export const BAR_TASKS: Record<"prep" | "learn", { title: string; area: string }> = {
  prep: { title: "Interview prep", area: "jobhunt" },
  learn: { title: "Learning", area: "coding" },
};

/** One id per kind, so two first uses at once make one task. */
export const barTaskId = (kind: "prep" | "learn") => `bar-task:${kind}`;

/**
 * Hours bars set (prep, learn) whose standing task was never made, and the
 * Forward areas they can go to. One you deleted stays deleted.
 */
export const BAR_TASKS_NEEDED_SQL = `
  SELECT DISTINCT g.kind FROM forward_goals AS g
  WHERE g.deleted_at IS NULL AND g.unit = 'minutes' AND g.kind IN ('prep', 'learn')
    AND NOT EXISTS (SELECT 1 FROM task_items AS t WHERE t.id = 'bar-task:' || g.kind)`;

export const FORWARD_AREA_IDS_SQL = `
  SELECT id FROM area_items WHERE forward = 1 AND active = 1 AND deleted_at IS NULL
  ORDER BY priority_rank, id`;

/**
 * The standing task an hours bar works through (#236): never finished,
 * offered in Up next while the bar is behind, its run minutes count on the
 * bar. In the kind's own area, else the first Forward area.
 */
export function barTaskOps(kind: "prep" | "learn", areas: readonly string[]): Op[] {
  const { title, area } = BAR_TASKS[kind];
  return [
    {
      op: "insert",
      table: "task_items",
      id: barTaskId(kind),
      values: {
        title,
        status: "todo",
        area_id: areas.includes(area) ? area : (areas[0] ?? null),
        evergreen: 1,
        forward_kind: kind,
        estimate_min: 30,
        origin: "forward",
      },
    },
  ];
}

/** Makes the standing task for each hours bar that has none. */
export async function ensureBarTasks(
  read: <T extends Record<string, string | number | null>>(sql: string) => Promise<T[]>,
  write: (ops: Op[]) => Promise<unknown>,
): Promise<void> {
  const needed = await read<{ kind: string }>(BAR_TASKS_NEEDED_SQL);
  if (needed.length === 0) return;
  const areas = (await read<{ id: string }>(FORWARD_AREA_IDS_SQL)).map((row) => row.id);
  const ops = needed
    .map((row) => row.kind)
    .filter((kind): kind is "prep" | "learn" => kind === "prep" || kind === "learn")
    .flatMap((kind) => barTaskOps(kind, areas));
  if (ops.length > 0) await write(ops);
}
