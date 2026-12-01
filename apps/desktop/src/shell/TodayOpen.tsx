/**
 * Today on open days (T-099, R-DAY-05): the next run, Up next, what is at set
 * times, the bars and what got done. The order and the rules are in
 * features/plan/openToday.ts; this draws them. Enter on the page (nothing
 * else focused) starts the proposed run, so a morning needs no mouse.
 */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { type ReactNode, useEffect, useState } from "react";

import { systemClock } from "../kernel/clock";
import { transact } from "../kernel/db";
import {
  endsLine,
  proposeRun,
  type RunInfo,
  type RunTask,
  STARTER_MIN,
} from "../features/focus/runPlan";
import {
  dayStatusSql,
  type DayStatusRow,
  readDayStatus,
  targetRuns,
} from "../features/plan/daymark";
import { shortDay } from "../features/plan/moved";
import { type BlockRow } from "../features/plan/now";
import {
  AHEAD_SQL,
  aheadRows,
  DONE_TODAY_LIST_SQL,
  enterStartsRun,
  INK_LEFT_SQL,
  RUNS_TODAY_SQL,
  runDots,
  ROUTINE_WEEK_SQL,
  routineStatus,
  routineTally,
  runsTodayParams,
  type SetTimeRow,
  setTimeRows,
} from "../features/plan/openToday";
import { logicalDate } from "../kernel/dates";
import { weekStart } from "../features/plan/carry";
import { type UpNextRow, upNextParams, upNextSql } from "../features/tasks/upNext";
import { CantNow } from "./CantNow";
import { CheckoutCard } from "./CheckoutCard";
import { Estimate } from "./Estimate";
import { FinishBy } from "./FinishBy";
import { type FocusStatus, FocusPanel, newestOnly, startFocus } from "./Focus";
import { ForwardBars } from "./Forward";
import { type BarRow, shotsParams, shotsSql } from "../features/forward/forward";
import { StuckAsk, useStuck } from "./Stuck";
import { SplitTask } from "./Today";
import { Button } from "./ui";
import { useLiveQuery } from "./useLiveQuery";

const clockFmt = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Africa/Addis_Ababa",
});

/** Up next rows Today shows. */
const UP_NEXT_ROWS = 5;

/**
 * Starts a run of these tasks. Past the hard stop or in a long break Rust
 * asks first: then the run sheet opens to ask, as from the tray.
 */
async function startRun(taskIds: readonly string[], minutes: number): Promise<void> {
  const result = await invoke<string>("run_start", { taskIds, minutes });
  if (result === "confirm" || result === "confirm-stop") await startFocus(null);
}

/** The run the sheet would propose now (run_info), read again on any change. */
function useRunProposal(idle: boolean): RunInfo | null {
  const [info, setInfo] = useState<RunInfo | null>(null);
  useEffect(() => {
    if (!idle) return;
    const load = newestOnly(
      () => invoke<RunInfo>("run_info").catch(() => null),
      (next) => setInfo(next),
    );
    load();
    const stops = [listen("data-changed", load), listen("focus-changed", load)];
    const minute = setInterval(load, 60_000);
    return () => {
      clearInterval(minute);
      for (const stop of stops) void stop.then((unlisten) => unlisten());
    };
  }, [idle]);
  return idle ? info : null;
}

/**
 * (a) The next run: Up next's proposal with [Start ⏎] [10 min] [Swap…] and
 * the pending check-out; while a run is on, its timer and lanes.
 */
export function NextRun({ focus, dayStart }: { focus: FocusStatus | undefined; dayStart: number }) {
  const idle = focus !== undefined && focus.kind === null;
  const info = useRunProposal(idle);
  const picked = info ? proposeRun(info.tasks, info.minutes) : [];
  const tasks = info ? info.tasks.filter((task) => picked.includes(task.id)) : [];
  const [problem, setProblem] = useState<string | null>(null);
  const start = (ids: readonly string[], minutes: number) => {
    setProblem(null);
    startRun(ids, minutes).catch((error: unknown) => setProblem(String(error)));
  };
  const canStart = idle && tasks.length > 0 && info !== null;

  // Enter on the page starts the proposed run (nothing else focused).
  useEffect(() => {
    if (!canStart || !info) return;
    const onKey = (event: KeyboardEvent) => {
      if (!enterStartsRun(event, document.activeElement, true)) return;
      event.preventDefault();
      start(
        tasks.map((task) => task.id),
        info.minutes,
      );
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  return (
    <section className="today-run" aria-labelledby="next-run">
      <h2 id="next-run">{focus && focus.kind !== null ? "This run" : "Next run"}</h2>
      <CheckoutCard dayStart={dayStart} />
      {focus && focus.kind !== null ? (
        <FocusPanel status={focus} />
      ) : !info ? (
        <p className="meta">Reading Up next…</p>
      ) : tasks.length === 0 ? (
        <p className="empty">Nothing up next. Capture a task, or take the time.</p>
      ) : (
        <div className="panel today-run-card">
          <p className="meta today-run-ends">{endsLine(info)}</p>
          <ul className="today-run-tasks" aria-label="Tasks in the next run">
            {tasks.map((task) => (
              <RunTaskLine key={task.id} task={task} />
            ))}
          </ul>
          <div className="row">
            <Button
              primary
              title="Enter starts it from anywhere on Today"
              onClick={() =>
                start(
                  tasks.map((task) => task.id),
                  info.minutes,
                )
              }
            >
              Start <kbd>⏎</kbd>
            </Button>
            <Button
              title="A short run when starting is the hard part"
              onClick={() =>
                start(
                  tasks.slice(0, 1).map((task) => task.id),
                  STARTER_MIN,
                )
              }
            >
              {STARTER_MIN} min
            </Button>
            <Button className="btn-ghost" onClick={() => void startFocus(null)}>
              Swap…
            </Button>
          </div>
          {problem && (
            <p role="alert" className="error">
              {problem}
            </p>
          )}
        </div>
      )}
    </section>
  );
}

function RunTaskLine({ task }: { task: RunTask }) {
  return (
    <li>
      <span className="grow">{task.title}</span>
      {task.area && <span className="meta">{task.area}</span>}
    </li>
  );
}

/** One Up next task: its time guess, Finish by…, Can't now and Stuck? (T-103). */
function UpNextLine({
  task,
  today,
  stuck = false,
  asked = {},
}: {
  task: UpNextRow;
  today: string;
  /** Its time left didn't drop over its last 2 runs (T-103): ask once. */
  stuck?: boolean;
  asked?: Record<string, string>;
}) {
  const [splitting, setSplitting] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [cantNow, setCantNow] = useState(false);
  const done = () =>
    void transact("user", [
      {
        op: "update",
        table: "task_items",
        id: task.id,
        values: { status: "done", completed_at: systemClock.now() },
      },
    ]);
  return (
    <li className="task">
      <label>
        <input type="checkbox" checked={false} onChange={done} />
        <span>{task.title}</span>
      </label>
      <span className="meta">
        <Estimate task={task} />
        {!finishing && (
          <Button className="split-button" onClick={() => setFinishing(true)}>
            Finish by…
          </Button>
        )}
        {!cantNow && (
          <Button className="split-button" onClick={() => setCantNow(true)}>
            Can&apos;t now
          </Button>
        )}
      </span>
      {stuck && !splitting && (
        <StuckAsk task={task} today={today} asked={asked} onSplit={() => setSplitting(true)} />
      )}
      {splitting && <SplitTask task={task} onClose={() => setSplitting(false)} />}
      {finishing && (
        <FinishBy
          taskId={task.id}
          defaultDate={task.due_date}
          onClose={() => setFinishing(false)}
        />
      )}
      {cantNow && <CantNow taskId={task.id} onClose={() => setCantNow(false)} />}
    </li>
  );
}

/**
 * (b) Up next: the next 5 in the shared order (up_next.sql), and once today's
 * ink is done, "Ahead: next from Fri" from the week ledger.
 */
export function UpNext({
  nowMs,
  today,
  children,
}: {
  nowMs: number;
  today: string;
  children?: ReactNode;
}) {
  const rows = useLiveQuery<UpNextRow & Record<string, string | number | null>>(
    upNextSql,
    upNextParams(nowMs, UP_NEXT_ROWS),
  );
  const ink = useLiveQuery<{ n: number }>(INK_LEFT_SQL, [today]);
  const later = useLiveQuery<UpNextRow & { day: string } & Record<string, string | number | null>>(
    AHEAD_SQL,
    [today],
  );
  const ahead =
    ink.loading || later.loading
      ? null
      : aheadRows(ink.rows[0]?.n ?? 0, later.rows, new Set(rows.rows.map((row) => row.id)));
  // Up next rows are all to-do (up_next.sql): Stuck? asks about them as on Top 3.
  const { stuck, asked } = useStuck(
    [...rows.rows, ...(ahead?.tasks ?? [])].map((task) => ({ ...task, status: "todo" })),
    today,
  );
  return (
    <section aria-labelledby="up-next">
      <h2 id="up-next">Up next</h2>
      {rows.error && (
        <p role="alert" className="error">
          Couldn&apos;t read Up next: {rows.error}
        </p>
      )}
      {rows.rows.length === 0 && !rows.loading ? (
        <p className="empty">Nothing up next. Capture a task with a day, or add one here.</p>
      ) : (
        <ul className="task-rows">
          {rows.rows.map((task) => (
            <UpNextLine
              key={task.id}
              task={task}
              today={today}
              stuck={stuck.has(task.id)}
              asked={asked}
            />
          ))}
        </ul>
      )}
      {ahead && ahead.tasks.length > 0 && (
        <>
          <p className="meta today-ahead">
            Today&apos;s plan is done. Ahead: next from {shortDay(ahead.day)}
          </p>
          <ul className="task-rows">
            {ahead.tasks.map((task) => (
              <UpNextLine
                key={task.id}
                task={task}
                today={today}
                stuck={stuck.has(task.id)}
                asked={asked}
              />
            ))}
          </ul>
        </>
      )}
      {children}
    </section>
  );
}

/** (c) At set times: prayer times, then today's anchors as a short list. */
export function SetTimes({
  blocks,
  nowMs,
  prayer,
}: {
  blocks: BlockRow[];
  nowMs: number;
  prayer: ReactNode;
}) {
  const rows = setTimeRows(blocks, nowMs);
  const today = logicalDate(nowMs);
  const week = useLiveQuery<{ title: string; done: number; planned: number }>(ROUTINE_WEEK_SQL, [
    weekStart(today),
    today,
  ]);
  const tallyOf = (title: string) => routineTally(week.rows.find((row) => row.title === title));
  return (
    <section aria-labelledby="set-times">
      <h2 id="set-times">At set times</h2>
      {prayer}
      {rows.length === 0 ? (
        <p className="empty">Nothing at a set time today: calls, gym and timed tasks show here.</p>
      ) : (
        <ul className="set-times" aria-label="Today at set times">
          {rows.map((row) => (
            <li
              key={row.id}
              className={[`set-time-${row.state}`, row.skipped ? "set-time-skipped" : ""]
                .filter(Boolean)
                .join(" ")}
            >
              <span className="set-time-at">{row.time}</span>
              <span className="grow">
                {row.title}
                {row.routine && tallyOf(row.title) && (
                  <span className="meta"> · {tallyOf(row.title)}</span>
                )}
              </span>
              {row.state === "now" && <span className="badge">now</span>}
              {row.routine && row.state !== "later" && <RoutineMarks row={row} />}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/**
 * Done / Skip on a routine that has started (#236): Quran or gym needs no
 * focus run, only an honest tick. Pressing the lit one again puts it back.
 */
function RoutineMarks({ row }: { row: SetTimeRow }) {
  const mark = (pick: "done" | "skipped") =>
    void transact(
      "user",
      [
        {
          op: "update",
          table: "day_blocks",
          id: row.id,
          values: { status: routineStatus(row, pick) },
        },
      ],
      "routine",
    );
  return (
    <span className="set-time-marks">
      <Button aria-pressed={row.done} onClick={() => mark("done")}>
        {row.done ? "✓ Done" : "Done"}
      </Button>
      <Button aria-pressed={row.skipped} onClick={() => mark("skipped")}>
        Skip
      </Button>
    </span>
  );
}

/** Today's runs against the finish line ("3 of 8 runs" and its dots). */
function useRuns(today: string, dayStart: number) {
  const runs = useLiveQuery<{ n: number }>(RUNS_TODAY_SQL, runsTodayParams(dayStart));
  const day = useLiveQuery<DayStatusRow>(dayStatusSql, [today]);
  return runDots(runs.rows[0]?.n ?? 0, targetRuns(readDayStatus(today, day.rows[0])));
}

/**
 * (d) Bars: this week's Forward bars, with how they get done. Today's runs
 * show once, under Done today (#234). Nothing with no bars set.
 */
export function Bars({ nowMs }: { nowMs: number }) {
  const bars = useLiveQuery<BarRow>(shotsSql, shotsParams(nowMs));
  if (bars.rows.length === 0) return null;
  return (
    <section aria-labelledby="bars">
      <h2 id="bars">Forward this week</h2>
      <ForwardBars nowMs={nowMs} />
      <p className="meta">
        The week plan keeps time for these each workday until they are met. Took a shot outside
        Sirna? Capture <kbd>applied to</kbd> and the company, and it counts.
      </p>
    </section>
  );
}

/** Unticks a task done by mistake: back to to-do, so it returns to Up next. */
const untick = (id: string) =>
  void transact("user", [
    {
      op: "update",
      table: "task_items",
      id,
      values: { status: "todo", completed_at: null },
    },
  ]);

/** (e) Done today: tasks finished today (untick one to undo it), and the runs as dots. */
export function DoneToday({ today, dayStart }: { today: string; dayStart: number }) {
  const done = useLiveQuery<{ id: string; title: string; completed_at: number }>(
    DONE_TODAY_LIST_SQL,
    [dayStart],
  );
  const { label, dots } = useRuns(today, dayStart);
  return (
    <section aria-labelledby="done-today">
      <h2 id="done-today">Done today</h2>
      <p className="today-dots" aria-label={label}>
        <span aria-hidden="true">{dots}</span> <span className="meta">{label}</span>
      </p>
      {done.rows.length === 0 ? (
        <p className="empty">Nothing ticked yet today.</p>
      ) : (
        <ul className="task-rows">
          {done.rows.map((task) => (
            <li key={task.id} className="task">
              <label>
                <input type="checkbox" checked onChange={() => untick(task.id)} />
                <span className="done">{task.title}</span>
              </label>
              <span className="meta">{clockFmt.format(task.completed_at)}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
