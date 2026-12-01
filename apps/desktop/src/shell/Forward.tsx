/**
 * Forward on Today and in Settings (T-097, R-FWD-01): the bars in one line,
 * "Follow up Thu?" after an application, the missed-bar question, and the
 * bars you set. The counting is shots.sql; this only draws and writes ops.
 */
import { useEffect, useState } from "react";

import { query, transact } from "../kernel/db";
import { ulid } from "../kernel/ulid";
import {
  addGoalOp,
  type AppliedRow,
  type BarRow,
  barsLine,
  ensureBarTasks,
  ensureEvergreen,
  FOLLOW_ASK_SQL,
  FOLLOW_SKIP_KEY,
  followAsk,
  followOps,
  forwardWeek,
  GOALS_SQL,
  type GoalKind,
  hours,
  MISSED_ASKED_KEY,
  missedAnswerOps,
  missedBar,
  missedQuestion,
  readAsked,
  readSkipped,
  removeGoalOp,
  setTargetOp,
  shotsParams,
  shotsSql,
  skipFollowOp,
  SUGGESTED_GOALS,
  unitOf,
} from "../features/forward/forward";
import { Button } from "./ui";
import { useLiveQuery } from "./useLiveQuery";

const SETTING_SQL = "SELECT value_json FROM core_settings WHERE key = ?";

/** This week's bars: "Applied 2/5 · Learn 1.5/4 h". Nothing when no bar is set. */
export function ForwardBars({ nowMs }: { nowMs: number }) {
  const bars = useLiveQuery<BarRow>(shotsSql, shotsParams(nowMs));
  const line = barsLine(bars.rows);
  if (!line) return null;
  return (
    <p className="meta forward-bars" aria-label="Forward bars this week">
      Forward: {line}
    </p>
  );
}

/**
 * On Today: makes the evergreen "Find 3 leads" on first use, asks "Follow up
 * Thu?" for each application ticked today, and asks once about a bar missed
 * two weeks running.
 */
export function ForwardAsks({
  today,
  dayStart,
  nowMs,
}: {
  today: string;
  dayStart: number;
  nowMs: number;
}) {
  useEffect(() => {
    void ensureEvergreen(
      (sql) => query<{ id: string }>(sql),
      (ops) => transact("system", ops, "forward"),
    ).catch(() => undefined);
  }, [today]);
  // An hours bar (Interview prep, Learning) gets its standing task (#236).
  const goals = useLiveQuery<{ id: string }>(GOALS_SQL);
  const goalCount = goals.rows.length;
  useEffect(() => {
    if (goalCount === 0) return;
    void ensureBarTasks(
      (sql) => query(sql),
      (ops) => transact("system", ops, "forward"),
    ).catch(() => undefined);
  }, [today, goalCount]);
  return (
    <>
      <FollowAsk today={today} dayStart={dayStart} />
      <MissedAsk nowMs={nowMs} />
    </>
  );
}

function FollowAsk({ today, dayStart }: { today: string; dayStart: number }) {
  const applied = useLiveQuery<AppliedRow>(FOLLOW_ASK_SQL, [dayStart]);
  const skipped = useLiveQuery<{ value_json: string }>(SETTING_SQL, [FOLLOW_SKIP_KEY]);
  const [busy, setBusy] = useState(false);
  const first = applied.rows[0];
  const write = (ops: Parameters<typeof transact>[1], context: string) => {
    setBusy(true);
    void transact("user", ops, context)
      .catch(() => undefined)
      .finally(() => setBusy(false));
  };
  const accept = () => {
    if (first && !busy) write(followOps(first, today, ulid()), `follow:${first.id}`);
  };
  // Enter says OK while nothing else has the keyboard.
  useEffect(() => {
    if (!first) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Enter" || event.defaultPrevented) return;
      const active = document.activeElement;
      if (active && active !== document.body) return;
      event.preventDefault();
      accept();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  if (!first) return null;
  return (
    <p className="row meta notice" role="status">
      {first.title} ✓. {followAsk(today)}
      <Button primary disabled={busy} onClick={accept}>
        OK ⏎
      </Button>
      <Button
        disabled={busy}
        onClick={() => {
          write([skipFollowOp(readSkipped(skipped.rows[0]?.value_json), first.id)], "forward");
        }}
      >
        Not now
      </Button>
    </p>
  );
}

/** "Keep 5 applications a week, or lower to 4?" [Keep] [Lower], once. */
function MissedAsk({ nowMs }: { nowMs: number }) {
  const last = useLiveQuery<BarRow>(shotsSql, shotsParams(nowMs, 1));
  const before = useLiveQuery<BarRow>(shotsSql, shotsParams(nowMs, 2));
  const asked = useLiveQuery<{ value_json: string }>(SETTING_SQL, [MISSED_ASKED_KEY]);
  const [busy, setBusy] = useState(false);
  if (last.loading || before.loading || asked.loading) return null;
  const monday = forwardWeek(nowMs).monday;
  const askedMap = readAsked(asked.rows[0]?.value_json);
  const bar = missedBar(last.rows, before.rows, forwardWeek(nowMs, 2).start, monday, askedMap);
  if (!bar) return null;
  const answer = (lower: boolean) => {
    setBusy(true);
    void transact("user", missedAnswerOps(bar, lower, askedMap, monday), "forward")
      .catch(() => undefined)
      .finally(() => setBusy(false));
  };
  return (
    <p className="row meta notice" role="status">
      Missed two weeks running. {missedQuestion(bar)}
      <Button disabled={busy} onClick={() => answer(false)}>
        Keep
      </Button>
      <Button disabled={busy} onClick={() => answer(true)}>
        Lower
      </Button>
    </p>
  );
}

const KIND_LABELS: Record<GoalKind, string> = {
  apply: "Applications",
  reach: "Reach-outs",
  follow: "Follow-ups",
  shots: "All shots",
  prep: "Interview prep",
  learn: "Learning",
};
const KINDS = Object.keys(KIND_LABELS) as GoalKind[];

/** The number typed for a target: a count, or hours for an hours bar. */
const toTarget = (kind: GoalKind, typed: string) => {
  const value = Number(typed);
  if (!Number.isFinite(value) || value <= 0) return null;
  return unitOf(kind) === "minutes" ? Math.round(value * 60) : Math.round(value);
};
const shown = (kind: GoalKind, target: number) =>
  unitOf(kind) === "minutes" ? hours(target) : String(target);

interface GoalRow extends Record<string, string | number | null> {
  id: string;
  kind: GoalKind;
  unit: string;
  weekly_target: number;
}

/** Settings → Forward: add, change and remove the weekly bars. */
export function ForwardSettings() {
  const goals = useLiveQuery<GoalRow>(GOALS_SQL);
  const [kind, setKind] = useState<GoalKind>("apply");
  const [typed, setTyped] = useState("5");
  const [note, setNote] = useState("");
  const save = (ops: Parameters<typeof transact>[1], done: string) =>
    void transact("user", ops, "forward")
      .then(() => setNote(done))
      .catch((error: unknown) =>
        setNote(`Couldn't save it: ${error instanceof Error ? error.message : String(error)}`),
      );
  const missing = SUGGESTED_GOALS.filter(
    (goal) => !goals.rows.some((row) => row.kind === goal.kind),
  );
  return (
    <div className="setting">
      <p className="meta">
        Bars show on Today and the widget, for example &ldquo;Applied 2/5 · Learn 1.5/4 h&rdquo;.
        Applications, reach-outs and follow-ups are shots: one per company a week counts. Learning
        and prep count your run time.
      </p>
      {goals.rows.length > 0 && (
        <ul className="list-rows">
          {goals.rows.map((goal) => (
            <li key={goal.id}>
              <span className="grow">{KIND_LABELS[goal.kind]}</span>
              <label className="field">
                <span className="visually-hidden">
                  {KIND_LABELS[goal.kind]} a week
                  {unitOf(goal.kind) === "minutes" ? ", hours" : ""}
                </span>
                <input
                  type="number"
                  min={unitOf(goal.kind) === "minutes" ? 0.5 : 1}
                  step={unitOf(goal.kind) === "minutes" ? 0.5 : 1}
                  defaultValue={shown(goal.kind, goal.weekly_target)}
                  onBlur={(event) => {
                    const target = toTarget(goal.kind, event.target.value);
                    if (target !== null && target !== goal.weekly_target)
                      save([setTargetOp(goal.id, target)], "Saved");
                  }}
                />
              </label>
              <span className="meta">
                {unitOf(goal.kind) === "minutes" ? "h a week" : "a week"}
              </span>
              <Button onClick={() => save([removeGoalOp(goal.id)], "Removed")}>Remove</Button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="row"
        onSubmit={(event) => {
          event.preventDefault();
          const target = toTarget(kind, typed);
          if (target === null) {
            setNote("Type a number above 0");
            return;
          }
          save([addGoalOp(kind, target, ulid())], "Added");
        }}
      >
        <label className="field">
          <span>Bar</span>
          <select
            value={kind}
            onChange={(event) => {
              const next = event.target.value as GoalKind;
              setKind(next);
              const suggested = SUGGESTED_GOALS.find((goal) => goal.kind === next);
              setTyped(suggested ? shown(next, suggested.target) : "1");
            }}
          >
            {KINDS.map((each) => (
              <option key={each} value={each}>
                {KIND_LABELS[each]}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>{unitOf(kind) === "minutes" ? "Hours a week" : "A week"}</span>
          <input
            type="number"
            min={unitOf(kind) === "minutes" ? 0.5 : 1}
            step={unitOf(kind) === "minutes" ? 0.5 : 1}
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
          />
        </label>
        <Button type="submit">Add bar</Button>
      </form>
      {missing.length > 0 && (
        <p className="meta">
          Suggested:{" "}
          {missing.map((goal) => (
            <Button
              key={goal.kind}
              onClick={() => save([addGoalOp(goal.kind, goal.target, ulid())], "Added")}
            >
              {KIND_LABELS[goal.kind]} {shown(goal.kind, goal.target)}
              {unitOf(goal.kind) === "minutes" ? " h" : ""}
            </Button>
          ))}
        </p>
      )}
      <span className="meta" role="status">
        {note}
      </span>
      <p className="meta set-aside">
        All shots counts applications, reach-outs and follow-ups together. A bar missed two weeks
        running is asked about once on Today: keep it or lower it. Sirna never changes a bar on its
        own.
      </p>
    </div>
  );
}
