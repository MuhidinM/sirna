import "../theme/pages/plan-week.css";

import { listen } from "@tauri-apps/api/event";
import { useEffect, useRef, useState } from "react";

import { systemClock } from "../kernel/clock";
import { logicalDate, showDate } from "../kernel/dates";
import { query, transact } from "../kernel/db";
import { formatAmount, formatWhole, parseAmount } from "../kernel/money";
import { ask } from "../features/ai/ask";
import { STRICT_SQL, strictOrNull } from "../features/ai/strict";
import { WEEK } from "../features/ai/touchpoints";
import { isoWeekday, weekStart } from "../features/plan/dayplan";
import { hoursLabel, MAX_ACTIVE } from "../features/projects/capacity";
import {
  type AreaWeek,
  FOCUS_WEEK_SQL,
  type FocusWeek,
  HABIT_WEEK_SQL,
  historyWeeks,
  progressLabel,
  PROJECTS_WEEK_SQL,
  projectStatusOps,
  type ProjectWeek,
  share,
  SPEND_SINCE_SQL,
  SPEND_SQL,
  spendLines,
  spendParams,
  type SpendRow,
} from "../features/week/card";
import {
  answerOps,
  type Change,
  DISMISSED_KEY,
  finishLineDays,
  firstOpen,
  isOver,
  type Job,
  jobGaps,
  jobSplit,
  RUN_MINUTES_SQL,
  type RunDay,
  runDays,
  runsByDayParams,
  RUNS_BY_DAY_SQL,
  type RunMinutes,
  suggestions,
  type WeekTotals,
  weekTotals,
} from "../features/week/model";
import { type BarRow, barText, shotsParams, shotsSql } from "../features/forward/forward";
import {
  dayStatusSql,
  readDayStatus,
  type DayStatusRow,
  targetRuns,
} from "../features/plan/daymark";
import {
  calibInsights,
  CALIB_DAYS,
  type CalibInsight,
  loadDoneTasks,
  MOVE_DAYS,
} from "../features/plan/calib";

import { ulid } from "../kernel/ulid";
import { type GoalRow, GOALS_SQL, putAsideOps, WEEK_SAVED_SQL } from "../features/savings/savings";
import { type AccountRow, ACCOUNTS_SQL } from "../features/money/accounts";
import { shiftDate } from "../features/plan/dayplan";
import { overCap, weekSummary } from "../features/dashboard/insights";
import { InsightList } from "./Insights";
import { MonthReviewCard } from "./Money";
import { changeAndPack, undoChange, useWeek, type WeekData, WeekLedger } from "./WeekLedger";
import { PlanWeek } from "./PlanWeek";
import { SundayPanel } from "./Sunday";
import { IconChart, IconClock, IconMoney, IconPlan, IconProjects } from "./icons";
import { PanelHead } from "./kit";
import { MonthPanel } from "./MonthPanel";
import { isFirstSunday } from "../features/money/review";
import { previousMonthStart } from "../features/money/money";
import { approxMark, conversionNotes, RATES_SQL, readRates } from "../features/money/currency";
import { type AreaColor, Bar, Button } from "./ui";
import { useLiveQuery } from "./useLiveQuery";

const PARAGRAPH_KEY = "ai.week_paragraph";
/** The paragraph's facts since open days (no job targets). */
const PARAGRAPH_VERSION = 2;
const JOBS_SQL = `SELECT id, name FROM area_items
  WHERE report_daily = 1 AND active = 1 AND deleted_at IS NULL ORDER BY priority_rank, name`;
const SETTINGS_SQL = `SELECT key, value_json FROM core_settings WHERE key IN ('${DISMISSED_KEY}', '${PARAGRAPH_KEY}')`;
const pct = (ratio: number) => (Number.isFinite(ratio) ? `${Math.round(ratio * 100)}%` : "—");

/** The time now, moved on every minute so live numbers keep counting. */
function useMinute(): number {
  const [now, setNow] = useState(() => systemClock.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(systemClock.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** The AI's paragraph for card 1: once a week, from Friday, kept in settings. */
function WeekParagraph({
  monday,
  saved,
  areas,
  focus,
  next,
  ready,
}: {
  monday: string;
  saved: string | undefined;
  areas: AreaWeek[];
  focus: FocusWeek | undefined;
  next: WeekTotals | null;
  ready: boolean;
}) {
  const strict = strictOrNull(useLiveQuery<{ value_json: string | null }>(STRICT_SQL));
  const asked = useRef(false);
  let stored: { monday?: string; text?: string | null; v?: number } = {};
  try {
    stored = JSON.parse(saved ?? "{}") as typeof stored;
  } catch {
    stored = {};
  }
  // A paragraph written before open days (no `v`) spoke of job targets: ask again.
  const fresh = stored.monday === monday && stored.v === PARAGRAPH_VERSION;
  useEffect(() => {
    // Area names and numbers only, so strict mode changes nothing here; it still waits for it.
    if (!ready || fresh || asked.current || !focus || !next || strict === null) return;
    asked.current = true;
    void ask(WEEK, {
      areas: areas.map((a) => ({
        area: a.name,
        doneH: Math.round((a.done_min / 60) * 10) / 10,
        targetH: Math.round((a.target_min / 60) * 10) / 10,
      })),
      sessions: focus.sessions,
      distractions: focus.distractions,
      overrunDays: focus.overrun_days,
      nextWeekLoad: Number.isFinite(next.ratio) ? Math.round(next.ratio * 100) : 999,
    }).then((result) => {
      // Only a paragraph is kept; a failure is tried again next time the card opens.
      if (!result.ok) return;
      void transact(
        "system",
        [
          {
            op: "upsert",
            table: "core_settings",
            id: PARAGRAPH_KEY,
            values: {
              value_json: JSON.stringify({
                monday,
                v: PARAGRAPH_VERSION,
                text: result.value.paragraph,
              }),
            },
          },
        ],
        "ai:week",
      );
    });
  }, [ready, fresh, focus, next, strict, areas, monday]);
  if (fresh && stored.text) return <p className="ai-text">{stored.text}</p>;
  // Without the AI's paragraph (no key, offline, or before Friday): the numbers in plain words.
  if (!focus) return null;
  return (
    <p className="meta">
      {weekSummary({
        areas,
        sessions: focus.sessions,
        overrunDays: focus.overrun_days,
        nextWeekPercent: next && Number.isFinite(next.ratio) ? Math.round(next.ratio * 100) : null,
      })}
    </p>
  );
}

const ASKED_KEY = "week.saving_asked";

/** The Sunday question (plan §3.13): "Put anything aside this week?" */
function SavingQuestion({ monday, nowMs }: { monday: string; nowMs: number }) {
  const saved = useLiveQuery<{ minor: number }>(WEEK_SAVED_SQL, [monday, shiftDate(monday, 7)]);
  const goals = useLiveQuery<GoalRow & Record<string, string | number>>(GOALS_SQL);
  const accounts = useLiveQuery<AccountRow & Record<string, string | number | null>>(ACCOUNTS_SQL);
  const asked = useLiveQuery<{ value_json: string }>(
    `SELECT value_json FROM core_settings WHERE key = '${ASKED_KEY}'`,
  );
  const active = goals.rows.filter((goal) => goal.status === "active");
  const [amount, setAmount] = useState("");
  const [goalId, setGoalId] = useState("");
  const [note, setNote] = useState("");
  if (saved.loading || goals.loading || asked.loading || accounts.loading) return null;
  // Net of what came back out of savings: out and straight back is nothing.
  const minor = saved.rows[0]?.minor ?? 0;
  if (minor !== 0)
    return (
      <section className="panel pw-saving" aria-labelledby="saving">
        <PanelHead
          id="saving"
          icon={<IconMoney size={18} />}
          title={minor > 0 ? "Put aside" : "Taken out of savings"}
        />
        <p className="pw-big">{formatAmount(Math.abs(minor))}</p>
        <p className="meta">this week.</p>
      </section>
    );
  if (asked.rows[0]?.value_json === JSON.stringify(monday)) return null;
  return (
    <section className="panel pw-saving" aria-labelledby="saving">
      <PanelHead id="saving" icon={<IconMoney size={18} />} title="Put anything aside this week?" />
      <form
        className="pw-saving-form"
        onSubmit={(event) => {
          event.preventDefault();
          const value = parseAmount(amount);
          if (value === null || value <= 0) {
            setNote("An amount like 500 or 2k.");
            return;
          }
          const goal = goalId || (active.length === 1 ? (active[0]?.id ?? "") : "");
          if (active.length > 1 && !goal) {
            setNote("Pick the goal it's for.");
            return;
          }
          // Like Put aside on the goal card: the money moves into savings (F73).
          const put = putAsideOps({
            goalId: goal || null,
            amount: value,
            accounts: accounts.rows,
            nowMs,
            date: logicalDate(nowMs),
            newId: () => ulid(),
            origin: "week",
          });
          transact("user", put.ops, `week:${monday}`).catch((failure: unknown) =>
            setNote(
              `Couldn't save: ${failure instanceof Error ? failure.message : String(failure)}`,
            ),
          );
        }}
      >
        <input
          inputMode="decimal"
          aria-label="Amount put aside"
          placeholder="500"
          value={amount}
          onChange={(event) => setAmount(event.target.value)}
        />
        {active.length > 1 && (
          <select
            aria-label="Goal"
            value={goalId}
            onChange={(event) => setGoalId(event.target.value)}
          >
            <option value="">Pick a goal</option>
            {active.map((goal) => (
              <option key={goal.id} value={goal.id}>
                {goal.title}
              </option>
            ))}
          </select>
        )}
        <span className="pw-actions">
          <Button type="submit" className="btn-orange">
            Save
          </Button>
          <Button
            onClick={() =>
              void transact(
                "user",
                [
                  {
                    op: "upsert",
                    table: "core_settings",
                    id: ASKED_KEY,
                    values: { value_json: JSON.stringify(monday) },
                  },
                ],
                "settings",
              )
            }
          >
            No
          </Button>
        </span>
        <span className="meta" role="status">
          {note}
          {active.length === 0 ? "It joins the first savings goal you add on the Dashboard." : ""}
        </span>
      </form>
    </section>
  );
}

/** Reloads on any data change, for reads that take several queries. */
function useLoaded<T>(load: () => Promise<T>, deps: unknown[]): T | null {
  const [value, setValue] = useState<T | null>(null);
  useEffect(() => {
    let live = true;
    const run = () =>
      void load()
        .then((next) => {
          if (live) setValue(next);
        })
        .catch(() => undefined);
    run();
    const unlisten = listen("data-changed", run);
    return () => {
      live = false;
      void unlisten.then((stop) => stop());
    };
    // The caller names what the load depends on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return value;
}

const shortDay = new Intl.DateTimeFormat("en-GB", { weekday: "short", timeZone: "UTC" });
const dayShort = (date: string) => shortDay.format(Date.parse(`${date}T00:00:00Z`));

/**
 * Next 7 days (R-DAY-07): what the ledger planned against what the packer can
 * fit, tasks that won't make their finish-by, and each job that reports daily
 * against your workdays.
 */
function NextWeekCard({
  week,
  totals,
  jobs,
  today,
}: {
  week: WeekData;
  totals: WeekTotals;
  jobs: Job[];
  today: string;
}) {
  const pack = week.pack;
  const gaps = pack ? jobGaps(week.days, jobs, pack.workWeekdays, pack.jobDays) : [];
  const split = jobSplit(week.days, jobs);
  const over = totals.overDays.length > 0;
  return (
    <section className="panel pw-next" aria-labelledby="next">
      <PanelHead
        id="next"
        icon={<IconClock size={18} />}
        title="Next 7 days"
        sub="Planned against what fits"
      />
      {pack ? (
        <>
          <p className={over ? "pw-big over" : "pw-big"}>
            {pct(totals.ratio)}{" "}
            <span className="soft">
              {hoursLabel(totals.planned)} of {hoursLabel(totals.capacity)}
            </span>
          </p>
          <Bar value={Math.min(1, totals.ratio)} label="Next 7 days' load" />
          <ol className="pw-mini-days" aria-label="Load per day">
            {week.days.map((day) => (
              <li
                key={day.date}
                className={isOver(day) ? "over" : day.capacityMin === 0 ? "off" : undefined}
                title={`${dayShort(day.date)}: ${hoursLabel(day.minutes)}${day.capacityMin != null ? ` of ${hoursLabel(day.capacityMin)}` : ""}`}
              >
                <span className="pw-mini-bar">
                  <span style={{ height: `${Math.min(100, day.load * 100)}%` }} />
                </span>
                <span className="pw-mini-name">{dayShort(day.date).slice(0, 2)}</span>
              </li>
            ))}
          </ol>
          {over && (
            <p className="warn-text">
              Over on {totals.overDays.map(dayShort).join(", ")}. Move a task to a lighter day in
              Plan next week; today and tomorrow keep what they hold.
            </p>
          )}
          {pack.late.length > 0 && (
            <div className="pw-late">
              <h3>Won&apos;t make its finish-by</h3>
              <ul>
                {pack.late.map((task) => (
                  <li key={task.taskId}>
                    <b>{task.title}</b>{" "}
                    <span className="meta">
                      by {showDate(task.finishBy, today)} · {hoursLabel(task.shortMin)} short
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {split.length > 0 && (
            <ul className="pw-jobs">
              {split.map((job) => {
                const missing = gaps.filter((gap) => gap.jobId === job.jobId);
                return (
                  <li key={job.jobId}>
                    <span className="pw-bar-name">{job.name}</span>
                    <span className="pw-bar-value">
                      {hoursLabel(job.minutes)} · {job.days} day{job.days === 1 ? "" : "s"}
                    </span>
                    {missing.length > 0 && (
                      <span className="warn-text pw-job-gap">
                        Nothing on {missing.map((gap) => dayShort(gap.date)).join(", ")}
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      ) : (
        <p className="meta">Reading the week…</p>
      )}
    </section>
  );
}

/** A change that was applied, with what puts it back. */
interface Applied {
  undo: () => Promise<unknown>;
}

/**
 * One change from the ledger's week: Apply or No; a note only says OK. Once
 * applied, its key is answered and the next change shows, so the applied
 * one's Undo lives in the page (`applied`), not in this panel's state.
 */
function OneChange({
  change,
  monday,
  saved,
  applied,
  onApplied,
}: {
  change: Change | null;
  monday: string;
  saved: string | undefined;
  applied: Applied | null;
  onApplied: (applied: Applied | null) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const fail = (failure: unknown) =>
    setError(`Couldn't save: ${failure instanceof Error ? failure.message : String(failure)}`);
  const answer = (key: string) => transact("user", answerOps(saved, monday, key), "settings");
  const apply = (change: Change) => {
    setError(null);
    const ops = [...change.apply, ...answerOps(saved, monday, change.key)];
    const context = `week:${monday}:${change.key}`;
    const done: Promise<Applied> = change.repack
      ? changeAndPack(ops, change.undo, context).then((undo) => ({
          undo: () => undoChange(undo),
        }))
      : transact("user", ops, context).then(() => ({
          undo: () => transact("user", change.undo, `${context}:undo`),
        }));
    done.then(onApplied).catch(fail);
  };
  return (
    <section className="panel one-change" aria-labelledby="change">
      <PanelHead
        id="change"
        icon={<span className="pw-one">1</span>}
        title="One change"
        sub="For the days ahead"
      />
      {applied && (
        <p className="meta" role="status">
          Done.{" "}
          <button
            type="button"
            className="link-btn"
            onClick={() => {
              const was = applied;
              onApplied(null);
              was.undo().catch(fail);
            }}
          >
            Undo
          </button>
        </p>
      )}
      {change && (
        <>
          <p>{change.text}</p>
          <div className="pw-actions">
            {change.apply.length > 0 ? (
              <>
                <Button className="btn-orange" onClick={() => apply(change)}>
                  Apply
                </Button>
                <Button onClick={() => void answer(change.key).catch(fail)}>No</Button>
              </>
            ) : (
              <Button onClick={() => void answer(change.key).catch(fail)}>OK</Button>
            )}
          </div>
        </>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </section>
  );
}

/** Runs per day this week against each day's finish line. */
function useRunDays(monday: string, today: string, startMs: number, nowMs: number): RunDay[] {
  const runs = useLiveQuery<{ day: string; runs: number }>(
    RUNS_BY_DAY_SQL,
    runsByDayParams(startMs, nowMs),
  );
  const dates: string[] = [];
  for (let date = monday; date <= today; date = shiftDate(date, 1)) dates.push(date);
  const targets = useLoaded<Map<string, number>>(async () => {
    const rows = await Promise.all(dates.map((date) => query<DayStatusRow>(dayStatusSql, [date])));
    return new Map(dates.map((date, n) => [date, targetRuns(readDayStatus(date, rows[n]?.[0]))]));
  }, [monday, today]);
  return runDays(dates, runs.rows, targets ?? new Map());
}

/**
 * The week card (plan §3.10; R-CHK-04, R-DAY-07), Plan → This week. On Sunday
 * the planning flow opens at the top; "Plan next week" opens it any day.
 * `onOpenDay` opens Plan → Day on a date.
 */
export function WeekCard({ onOpenDay }: { onOpenDay?: (date: string) => void } = {}) {
  const nowMs = useMinute();
  const today = logicalDate(nowMs);
  const monday = weekStart(today);
  const startMs = Date.parse(`${monday}T00:00:00Z`); // 03:00 in Addis: the logical day's start
  const sunday = isoWeekday(today) === 7;
  const [planning, setPlanning] = useState(sunday);
  const week = useWeek(today);
  const totals = weekTotals(week.days);
  const areas = useLiveQuery<AreaWeek & Record<string, string | number>>(HABIT_WEEK_SQL, [
    startMs,
    nowMs,
  ]);
  const focus = useLiveQuery<FocusWeek & Record<string, number>>(FOCUS_WEEK_SQL, [startMs, nowMs]);
  const runMinutes = useLiveQuery<RunMinutes & Record<string, string | number | null>>(
    RUN_MINUTES_SQL,
    [startMs, nowMs],
  );
  const bars = useLiveQuery<BarRow>(shotsSql, shotsParams(nowMs));
  const jobRows = useLiveQuery<Job & Record<string, string>>(JOBS_SQL);
  const runs = useRunDays(monday, today, startMs, nowMs);
  const calib = useLoaded<CalibInsight[]>(async () => {
    const [tasks, names] = await Promise.all([
      loadDoneTasks(query, nowMs, CALIB_DAYS + MOVE_DAYS),
      query<{ id: string; name: string }>("SELECT id, name FROM area_items"),
    ]);
    return calibInsights(tasks, nowMs, new Map(names.map((area) => [area.id, area.name])));
  }, [today]);
  const projects = useLiveQuery<ProjectWeek & Record<string, string | number | null>>(
    PROJECTS_WEEK_SQL,
    [startMs, nowMs],
  );
  const spend = useLiveQuery<SpendRow & Record<string, string | number>>(
    SPEND_SQL,
    spendParams(monday),
  );
  const since = useLiveQuery<{ since: string | null }>(
    SPEND_SINCE_SQL,
    spendParams(monday).slice(0, 2),
  );
  const settings = useLiveQuery<{ key: string; value_json: string }>(SETTINGS_SQL);
  const rateRows = useLiveQuery<{ value_json: string }>(RATES_SQL);
  const [error, setError] = useState<string | null>(null);
  const [applied, setApplied] = useState<Applied | null>(null);

  const weekMostlyDone = isoWeekday(today) >= 5;
  const setting = (key: string) => settings.rows.find((row) => row.key === key)?.value_json;
  const jobs = jobRows.rows;
  const change = week.pack
    ? firstOpen(
        suggestions({
          days: week.days,
          gaps: jobGaps(week.days, jobs, week.pack.workWeekdays, week.pack.jobDays),
          bars: bars.rows,
          calib: calib ?? [],
          placed: week.placed,
          weekMostlyDone,
        }),
        setting(DISMISSED_KEY),
        monday,
      )
    : null;
  // Dollars count at the saved rate, not as birr (F4).
  const rates = readRates(rateRows.rows[0]?.value_json);
  const money = spendLines(spend.rows, historyWeeks(since.rows[0]?.since ?? null, monday), rates);
  const spendNotes = conversionNotes(money.conversion, rates);
  const approx = approxMark(spendNotes);
  const activeCount = projects.rows.filter((p) => p.status === "active").length;
  const write = (ops: Parameters<typeof transact>[1], context: string) =>
    transact("user", ops, context).catch((failure: unknown) =>
      setError(`Couldn't save: ${failure instanceof Error ? failure.message : String(failure)}`),
    );
  const ready = !areas.loading && !focus.loading && !settings.loading;
  const maxSpend = Math.max(1, ...money.lines.map((l) => Math.max(l.week, l.average ?? 0)));

  const runTotal = runMinutes.rows.reduce((sum, row) => sum + Number(row.minutes), 0);
  const maxRun = Math.max(1, ...runMinutes.rows.map((row) => Number(row.minutes)));
  const runCount = runs.reduce((sum, day) => sum + day.runs, 0);
  const line = finishLineDays(runs);
  const range = weekRange(monday, today);

  return (
    <main className="page plan-week">
      <div className="layout-split">
        <aside className="side" aria-label="The week at a glance">
          <NextWeekCard week={week} totals={totals} jobs={jobs} today={today} />
          {(change || applied) && (
            <OneChange
              change={change}
              monday={monday}
              saved={setting(DISMISSED_KEY)}
              applied={applied}
              onApplied={setApplied}
            />
          )}
          <MonthPanel today={today} />
          {isoWeekday(today) >= 6 && <SavingQuestion monday={monday} nowMs={nowMs} />}
        </aside>

        <div className="main">
          <section className="canvas pw-canvas" aria-labelledby="week-title">
            <header className="canvas-head">
              <h1 id="week-title" className="page-title">
                This week, <span className="soft">{range}</span>
              </h1>
              <span className="pw-chip">{weekMostlyDone ? "Wrapping up" : "So far"}</span>
              <span className="spacer" />
              {!planning && (
                <Button
                  primary
                  onClick={() => {
                    setPlanning(true);
                    requestAnimationFrame(() => document.getElementById("week-dump")?.focus());
                  }}
                >
                  <IconPlan size={16} /> Plan next week
                </Button>
              )}
            </header>
            <p className="visually-hidden">
              Week of {showDate(monday, today, { weekday: true })}
              {weekMostlyDone ? "" : " · so far"}
            </p>
            {error && (
              <p role="alert" className="error">
                {error}
              </p>
            )}

            {planning ? (
              <PlanWeek
                today={today}
                week={week}
                nowMs={nowMs}
                onOpenDay={onOpenDay}
                onClose={() => setPlanning(false)}
              />
            ) : (
              <WeekLedger today={today} week={week} onOpenDay={onOpenDay} />
            )}
          </section>

          <div className="panel-row">
            <section className="panel pw-time" aria-labelledby="time">
              <PanelHead
                id="time"
                icon={<IconChart size={18} />}
                title="Where time went"
                sub={
                  focus.rows[0] ? (
                    <>
                      {runCount} run{runCount === 1 ? "" : "s"} · {focus.rows[0].distractions}{" "}
                      distraction
                      {focus.rows[0].distractions === 1 ? "" : "s"} noted ·{" "}
                      {focus.rows[0].overrun_days} day
                      {focus.rows[0].overrun_days === 1 ? "" : "s"} past the cap
                    </>
                  ) : undefined
                }
              />
              <p className="pw-big">
                {hoursLabel(runTotal)} <span className="soft">in runs</span>
              </p>
              <ol className="pw-run-days" aria-label="Runs per day against the finish line">
                {runs.map((day) => (
                  <li
                    key={day.date}
                    className={
                      day.target > 0 && day.runs >= day.target
                        ? "met"
                        : day.target === 0
                          ? "off"
                          : undefined
                    }
                    title={`${dayShort(day.date)}: ${day.runs}${day.target > 0 ? ` of ${day.target}` : ""} runs`}
                  >
                    <span className="pw-run-count">
                      {day.runs}
                      {day.target > 0 && <span className="soft">/{day.target}</span>}
                    </span>
                    <span className="pw-mini-name">{dayShort(day.date).slice(0, 2)}</span>
                  </li>
                ))}
              </ol>
              {line.of > 0 && (
                <p className="meta">
                  Finish line reached on {line.met} of {line.of} day{line.of === 1 ? "" : "s"}.
                </p>
              )}
              {runMinutes.rows.length > 0 && (
                <>
                  <h3 className="pw-sub">By job and area</h3>
                  <ul className="pw-bars">
                    {runMinutes.rows.map((row) => (
                      <li key={row.id ?? "none"}>
                        <span className="pw-bar-name">
                          <i
                            className="pw-swatch"
                            style={{
                              background: row.color ? `var(--area-${row.color})` : "var(--line)",
                            }}
                            aria-hidden="true"
                          />
                          {row.name}
                          {row.kind === "work" ? <span className="soft"> · job</span> : null}
                        </span>
                        <span className="pw-bar-value">{hoursLabel(Number(row.minutes))}</span>
                        <Bar
                          value={Number(row.minutes) / maxRun}
                          {...(row.color ? { area: row.color as AreaColor } : {})}
                          label={`${row.name} this week`}
                        />
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {bars.rows.length > 0 && (
                <>
                  <h3 className="pw-sub">Forward bars</h3>
                  <ul className="pw-bars">
                    {bars.rows.map((bar) => (
                      <li key={bar.id}>
                        <span className="pw-bar-name">{barText(bar)}</span>
                        <Bar
                          value={bar.weekly_target > 0 ? bar.done / bar.weekly_target : 0}
                          area="jobhunt"
                          label={barText(bar)}
                        />
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {areas.rows.length > 0 && (
                <>
                  <h3 className="pw-sub">Habits and targets</h3>
                  <ul className="pw-bars">
                    {areas.rows.map((area) => (
                      <li key={area.id}>
                        <span className="pw-bar-name">
                          <i
                            className="pw-swatch"
                            style={{ background: `var(--area-${area.color})` }}
                            aria-hidden="true"
                          />
                          {area.name}
                        </span>
                        <span className={overCap(area) ? "pw-bar-value warn-text" : "pw-bar-value"}>
                          {hoursLabel(area.done_min)} of {hoursLabel(area.target_min)}
                          {overCap(area) ? " · over its cap" : ""}
                        </span>
                        <Bar
                          value={share(area)}
                          area={area.color as AreaColor}
                          label={`${area.name} this week`}
                        />
                      </li>
                    ))}
                  </ul>
                </>
              )}
              <WeekParagraph
                monday={monday}
                saved={setting(PARAGRAPH_KEY)}
                areas={areas.rows}
                focus={focus.rows[0] ? { ...focus.rows[0], sessions: runCount } : undefined}
                next={week.pack ? totals : null}
                ready={ready && weekMostlyDone}
              />
            </section>

            <section className="panel pw-money" aria-labelledby="money">
              <PanelHead
                id="money"
                icon={<IconMoney size={18} />}
                title="Money"
                sub={
                  money.average !== null
                    ? `Usually ${approx}${formatWhole(money.average)} a week`
                    : "Spent this week"
                }
              />
              <p className="pw-big">
                {approx}
                {formatAmount(money.week)} <span className="soft">spent this week</span>
              </p>
              {spendNotes.missing && <p className="warn-text">{spendNotes.missing}</p>}
              <ul className="pw-spend">
                {money.lines.map((line) => (
                  <li
                    key={line.category}
                    className={
                      line.average !== null && line.week > line.average ? "over" : undefined
                    }
                  >
                    <span className="pw-bar-name">{line.category}</span>
                    <span className="pw-bar-value">
                      {formatAmount(line.week)}
                      {line.average !== null ? ` · usually ${formatWhole(line.average)}` : ""}
                    </span>
                    <span className="pw-spend-pair">
                      <span
                        className="pw-spend-bar"
                        style={{ width: `${(line.week / maxSpend) * 100}%` }}
                        aria-label={`${line.category} this week ${formatAmount(line.week)}`}
                      />
                      {line.average !== null && (
                        <span
                          className="pw-spend-bar usual"
                          style={{ width: `${(line.average / maxSpend) * 100}%` }}
                          aria-label={`${line.category} usually ${formatWhole(line.average)}`}
                        />
                      )}
                    </span>
                  </li>
                ))}
              </ul>
              {money.lines.length > 0 && (
                <p className="pw-legend" aria-hidden="true">
                  <i className="sq cream" /> This week <i className="sq usual" /> Usual
                </p>
              )}
            </section>

            <section className="panel pw-projects" aria-labelledby="projects">
              <PanelHead
                id="projects"
                icon={<IconProjects size={18} />}
                title="Projects"
                sub={
                  activeCount > MAX_ACTIVE
                    ? `${activeCount} active (limit ${MAX_ACTIVE})`
                    : `${activeCount} of ${MAX_ACTIVE} active`
                }
              />
              {projects.rows.length === 0 && (
                <p className="empty">No projects running or next up. Add one on Projects.</p>
              )}
              <ul className="list-rows pw-project-rows">
                {projects.rows.map((project) => (
                  <li key={project.id}>
                    <span className={`pw-status ${project.status}`} aria-hidden="true" />
                    <span className="grow">
                      <b>{project.title}</b>
                      <span className="meta">
                        {project.status === "next_up" ? "next up · " : ""}
                        {progressLabel(project)}
                        {project.week_min ? ` · ${hoursLabel(project.week_min)} this week` : ""}
                        {project.forecast_finish
                          ? ` · finish ~${showDate(project.forecast_finish, today)}`
                          : ""}
                      </span>
                    </span>
                    <span className="pw-actions">
                      {project.status === "next_up" ? (
                        <Button
                          disabled={activeCount >= MAX_ACTIVE}
                          title={
                            activeCount >= MAX_ACTIVE
                              ? `${activeCount} projects are already active (limit ${MAX_ACTIVE}): pause or finish one first`
                              : undefined
                          }
                          onClick={() =>
                            void write(
                              projectStatusOps(project.id, "active"),
                              `project:${project.id}`,
                            )
                          }
                        >
                          Start
                        </Button>
                      ) : (
                        <Button
                          onClick={() =>
                            void write(
                              projectStatusOps(project.id, "paused"),
                              `project:${project.id}`,
                            )
                          }
                        >
                          Pause
                        </Button>
                      )}
                      <Button
                        onClick={() =>
                          void write(projectStatusOps(project.id, "done"), `project:${project.id}`)
                        }
                      >
                        Done
                      </Button>
                    </span>
                  </li>
                ))}
              </ul>
            </section>

            <SundayPanel today={today} nowMs={nowMs} />

            <section className="panel pw-insights" aria-labelledby="week-insights">
              <PanelHead id="week-insights" title="Insights" sub="From the last 4 weeks" />
              <InsightList today={today} />
            </section>

            {isFirstSunday(today) && (
              <MonthReviewCard month={previousMonthStart(today)} today={today} />
            )}
          </div>
        </div>
      </div>
    </main>
  );
}

/** "16 – 22 Nov", or "30 Nov – 6 Dec" across a month end. */
function weekRange(monday: string, today: string): string {
  const sunday = shiftDate(monday, 6);
  const end = showDate(sunday, today);
  // Same month and year: say the month (and year) once.
  return sunday.slice(0, 7) === monday.slice(0, 7)
    ? `${Number(monday.slice(8))} – ${end}`
    : `${showDate(monday, today)} – ${end}`;
}
