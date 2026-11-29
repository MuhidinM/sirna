/**
 * The Sunday section of the week card (T-103): a fresh start for overdue
 * tasks with no deadline, time vs pay per job over the last 4 weeks, shots
 * over 8 weeks, and what Sirna learned about your guesses. Each part shows
 * only once it has something to say. Shares only: no amounts go anywhere.
 */
import { listen } from "@tauri-apps/api/event";
import { useEffect, useState } from "react";

import { type Op, query, transact } from "../kernel/db";
import { forwardWeek, shotsParams } from "../features/forward/forward";
import { RATES_SQL, readRates } from "../features/money/currency";
import { JOB_PAY_SQL } from "../features/money/rate";
import { JOB_SHARE_MINUTES_SQL } from "../features/focus/share";
import {
  CALIB_DAYS,
  calibInsights,
  type CalibInsight,
  loadDoneTasks,
  MOVE_DAYS,
} from "../features/plan/calib";
import {
  FRESH_START_SQL,
  type FreshStart,
  freshStartOps,
  JOB_NAMES_SQL,
  type OverdueTask,
  shareText,
  SHOT_WEEKS,
  type ShotBar,
  shotBars,
  timePayRange,
  timeVsPay,
  WEEK_SHOTS_SQL,
} from "../features/week/sunday";
import { IconPlan } from "./icons";
import { PanelHead } from "./kit";
import { Bar, Button } from "./ui";
import { useLiveQuery } from "./useLiveQuery";
import { useOpenSince } from "./useOpenSince";

/** One tap moves every overdue task with no deadline; Undo puts them back. */
function FreshStartRow({ today }: { today: string }) {
  const overdue = useLiveQuery<OverdueTask & Record<string, string | null>>(FRESH_START_SQL, [
    today,
  ]);
  const [done, setDone] = useState<{ said: string; undo: Op[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fail = (failure: unknown) =>
    setError(`Couldn't save: ${failure instanceof Error ? failure.message : String(failure)}`);
  if (done)
    return (
      <div className="pw-sunday-part">
        <p className="row meta" role="status">
          {done.said}
          <button
            type="button"
            className="link-btn"
            onClick={() =>
              void transact("user", done.undo, `fresh-start:${today}:undo`)
                .then(() => setDone(null))
                .catch(fail)
            }
          >
            Undo
          </button>
        </p>
      </div>
    );
  const count = overdue.rows.length;
  if (count === 0) return null;
  const move = (to: FreshStart) => {
    const { ops, undo } = freshStartOps(overdue.rows, to, today);
    const tasks = `${count} task${count === 1 ? "" : "s"}`;
    void transact("user", ops, `fresh-start:${today}`)
      .then(() =>
        setDone({
          said: to === "someday" ? `Moved ${tasks} to Someday.` : `Moved ${tasks} to next week.`,
          undo,
        }),
      )
      .catch(fail);
  };
  return (
    <div className="pw-sunday-part">
      <h3>Fresh start</h3>
      <p className="meta">
        {count} overdue task{count === 1 ? "" : "s"} with no deadline.
      </p>
      <div className="row">
        <Button primary onClick={() => move("next-week")}>
          Next week
        </Button>
        <Button onClick={() => move("someday")}>Someday</Button>
      </div>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </div>
  );
}

/** "Job B: 60% of your work time, 35% of your pay", after the switch to open days. */
function TimePayRows({ today, nowMs }: { today: string; nowMs: number }) {
  const range = timePayRange(today, useOpenSince());
  const from = range?.from ?? today;
  const to = range?.to ?? today;
  const minutes = useLiveQuery<{ area_id: string; name: string; minutes: number }>(
    JOB_SHARE_MINUTES_SQL,
    [from, to, nowMs],
  );
  const pay = useLiveQuery<{ area_id: string; minor: number; currency: string | null }>(
    JOB_PAY_SQL,
    [from, to],
  );
  const names = useLiveQuery<{ id: string; name: string }>(JOB_NAMES_SQL);
  const rates = useLiveQuery<{ value_json: string }>(RATES_SQL);
  if (!range) return null;
  const shares = timeVsPay(
    minutes.rows,
    pay.rows,
    new Map(names.rows.map((row) => [row.id, row.name])),
    readRates(rates.rows[0]?.value_json),
  );
  if (shares.length < 2) return null;
  return (
    <div className="pw-sunday-part">
      <h3>Time vs pay</h3>
      <p className="meta">Your jobs over the last 4 weeks.</p>
      <ul className="pw-bars">
        {shares.map((share) => (
          <li key={share.areaId}>
            <span className="pw-bar-name">{shareText(share)}</span>
            <Bar value={share.timePct / 100} label={`${share.name}: share of your work time`} />
            <Bar
              value={share.payPct / 100}
              area="jobhunt"
              label={`${share.name}: share of your pay`}
            />
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Reloads on any data change, like useLiveQuery, for reads that take several queries. */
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

/** Shots per week, oldest first, as a small row of bars. */
function ShotsRow({ nowMs }: { nowMs: number }) {
  const week = forwardWeek(nowMs).monday;
  const bars = useLoaded<ShotBar[]>(async () => {
    const backs = Array.from({ length: SHOT_WEEKS }, (_, n) => SHOT_WEEKS - 1 - n);
    const counts = await Promise.all(
      backs.map((back) => query<{ shots: number }>(WEEK_SHOTS_SQL, shotsParams(nowMs, back))),
    );
    return shotBars(
      backs.map((back, n) => ({
        monday: forwardWeek(nowMs, back).monday,
        shots: counts[n]?.[0]?.shots ?? 0,
      })),
    );
    // A new week is a new row of bars.
  }, [week]);
  if (!bars || bars.every((bar) => bar.shots === 0)) return null;
  const total = bars.reduce((sum, bar) => sum + bar.shots, 0);
  return (
    <div className="pw-sunday-part">
      <h3>Shots</h3>
      <p className="meta">
        {total} in {SHOT_WEEKS} weeks · {bars.at(-1)?.shots ?? 0} this week
      </p>
      <ol className="pw-shots" aria-label="Shots per week, oldest first">
        {bars.map((bar) => (
          <li key={bar.monday} title={`Week of ${bar.monday}: ${bar.shots}`}>
            <span className="pw-shot-bar" style={{ height: `${Math.max(4, bar.height * 100)}%` }} />
            <span className="visually-hidden">
              Week of {bar.monday}: {bar.shots}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

/** "Your 30 min tasks in Job A really take about 40 min". */
function CalibRows({ nowMs, today }: { nowMs: number; today: string }) {
  const insights = useLoaded<CalibInsight[]>(async () => {
    const [tasks, areas] = await Promise.all([
      loadDoneTasks(query, nowMs, CALIB_DAYS + MOVE_DAYS),
      query<{ id: string; name: string }>("SELECT id, name FROM area_items"),
    ]);
    return calibInsights(tasks, nowMs, new Map(areas.map((area) => [area.id, area.name])));
    // Once a day is enough: it learns nightly.
  }, [today]);
  if (!insights || insights.length === 0) return null;
  return (
    <div className="pw-sunday-part">
      <h3>Your pace</h3>
      <ul className="insights">
        {insights.map((insight) => (
          <li key={insight.areaId}>{insight.text}</li>
        ))}
      </ul>
    </div>
  );
}

export function SundayPanel({ today, nowMs }: { today: string; nowMs: number }) {
  return (
    <section className="panel pw-sunday" aria-labelledby="sunday">
      <PanelHead
        id="sunday"
        icon={<IconPlan size={18} />}
        title="Looking back"
        sub="A fresh start, and what your weeks show"
      />
      <FreshStartRow today={today} />
      <TimePayRows today={today} nowMs={nowMs} />
      <ShotsRow nowMs={nowMs} />
      <CalibRows nowMs={nowMs} today={today} />
      <p className="meta pw-sunday-empty">Nothing overdue, and nothing new to show yet.</p>
    </section>
  );
}
