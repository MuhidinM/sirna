/**
 * The night review on open days (T-099, R-DAY-05; plan v3 "A day with it"):
 * the day in one line, open loops with [First tomorrow], a 3-line report per
 * job with [Copy], the Moved line with [Undo], and "Tomorrow starts with".
 * The lines and lists are built in features/review/*; this draws them.
 */
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";

import { query, transact, type Op } from "../kernel/db";
import { ask } from "../features/ai/ask";
import { aiUnavailable } from "../features/ai/codes";
import { STRICT_SQL, strictOrNull } from "../features/ai/strict";
import { REPORT } from "../features/ai/touchpoints";
import { barsLine, type BarRow, shotsParams, shotsSql } from "../features/forward/forward";
import { isoWeekday } from "../features/plan/carry";
import {
  dayStatusSql,
  type DayStatusRow,
  readDayStatus,
  targetRuns,
} from "../features/plan/daymark";
import { packWeek, type LedgerSlot } from "../features/plan/ledger";
import {
  ACTIVE_JOBS_SQL,
  loadPackInput,
  replaceLedger,
  serialLedger,
  SETUP_ANSWERS_SQL,
  WORK_WEEKDAYS_SQL,
  workWeekdays,
} from "../features/plan/ledgerRun";
import { movedLine, undoMovedSlots } from "../features/plan/moved";
import {
  DONE_TODAY_LIST_SQL,
  RUNS_TODAY_SQL,
  runDots,
  runsTodayParams,
} from "../features/plan/openToday";
import {
  DAY_TOP_SQL,
  firstOnOps,
  LOOP_LABEL,
  loopsParams,
  type OpenLoop,
  openLoopsSql,
  swapIndex,
  TOMORROW_START_SQL,
  type TopPin,
  undoFirstOps,
  wakeOps,
} from "../features/review/loops";
import {
  AREAS_ON_DAY_SQL,
  jobReport,
  nothingTomorrow,
  REPORT_DONE_SQL,
  REPORT_JOBS_SQL,
  REPORT_NEXT_SQL,
  REPORT_PROGRESS_SQL,
  type ReportJob,
  type ReportTask,
  reportText,
} from "../features/review/report";
import { IconClock } from "./icons";
import { PanelHead } from "./kit";
import { Button } from "./ui";
import { useLiveQuery } from "./useLiveQuery";

/** Step 1 on open days: "7 of 8 runs · Applied 3/5 · Learn 1.5/4 h" and what got done. */
export function DayCard({
  today,
  dayStart,
  nowMs,
}: {
  today: string;
  dayStart: number;
  nowMs: number;
}) {
  const runs = useLiveQuery<{ n: number }>(RUNS_TODAY_SQL, runsTodayParams(dayStart));
  const day = useLiveQuery<DayStatusRow>(dayStatusSql, [today]);
  const bars = useLiveQuery<BarRow>(shotsSql, shotsParams(nowMs));
  const done = useLiveQuery<{ id: string; title: string }>(DONE_TODAY_LIST_SQL, [dayStart]);
  const { label } = runDots(runs.rows[0]?.n ?? 0, targetRuns(readDayStatus(today, day.rows[0])));
  const line = [label, barsLine(bars.rows)].filter(Boolean).join(" · ");
  return (
    <section className="card rv-card rv-wide" aria-labelledby="today-step">
      <PanelHead id="today-step" icon={<IconClock size={18} />} title="Today" sub={line} />
      {done.rows.length === 0 ? (
        <p className="empty">Nothing ticked today.</p>
      ) : (
        <ul className="task-rows">
          {done.rows.map((task) => (
            <li key={task.id} className="task">
              <span className="done">{task.title}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Pins a task as tomorrow's first (a waiting follow-up back to to-do too). */
async function pinFirst(
  tomorrow: string,
  taskId: string,
  wake: Op[] = [],
): Promise<{ after: string[]; exact: Op[] }> {
  const top = await query<TopPin & Record<string, string | number>>(DAY_TOP_SQL, [tomorrow]);
  const { ops, undo, after } = firstOnOps(tomorrow, top, taskId);
  if (ops.length + wake.length > 0)
    await transact("user", [...ops, ...wake], `review:first:${taskId}`);
  return { after, exact: undo };
}

/** What a pinned loop's Undo needs: the pins it left, their exact undo, the status back. */
interface PinUndo {
  after: string[];
  exact: Op[];
  wake: Op[];
}

/** Step 2: open loops, each with [First tomorrow] (and Undo). */
export function LoopsStep({
  tomorrow,
  nowMs,
  next,
}: {
  tomorrow: string;
  nowMs: number;
  next: () => void;
}) {
  // Read once: a pinned loop stays in the list with its Undo.
  const [loops, setLoops] = useState<OpenLoop[] | null>(null);
  const [pinned, setPinned] = useState<Map<string, PinUndo>>(() => new Map());
  useEffect(() => {
    let live = true;
    void query<OpenLoop>(openLoopsSql, loopsParams(nowMs))
      .then((rows) => live && setLoops(rows))
      .catch(() => live && setLoops([]));
    return () => {
      live = false;
    };
  }, [nowMs]);
  const first = (loop: OpenLoop) => {
    const wake = wakeOps(loop);
    void pinFirst(tomorrow, loop.id, wake.ops).then(({ after, exact }) =>
      setPinned((old) => new Map(old).set(loop.id, { after, exact, wake: wake.undo })),
    );
  };
  // Read the pins again: a later pin may have moved this one's place.
  const undo = (id: string) => {
    const back = pinned.get(id);
    if (!back) return;
    void query<TopPin & Record<string, string | number>>(DAY_TOP_SQL, [tomorrow])
      .then((top) => {
        const ops = [...undoFirstOps(tomorrow, top, id, back.after, back.exact), ...back.wake];
        return ops.length > 0 ? transact("user", ops, `review:first:${id}:undo`) : undefined;
      })
      .then(() =>
        setPinned((old) => {
          const left = new Map(old);
          left.delete(id);
          return left;
        }),
      );
  };
  return (
    <div className="rv-step-body">
      <div className="rv-grid">
        <section className="card rv-card rv-wide" aria-labelledby="loops">
          <PanelHead
            id="loops"
            title="Open loops"
            sub="Paused, unfinished or waiting: put one first tomorrow"
            action={
              loops && loops.length > 0 ? <span className="badge">{loops.length}</span> : undefined
            }
          />
          {loops === null ? (
            <p className="meta">Reading…</p>
          ) : loops.length === 0 ? (
            <p className="empty">No open loops tonight.</p>
          ) : (
            <ul className="task-rows">
              {loops.map((loop) => (
                <li key={loop.id} className="task">
                  <span>
                    {loop.title} <span className="meta">· {LOOP_LABEL[loop.kind]}</span>
                  </span>
                  {pinned.has(loop.id) ? (
                    <span className="rv-actions">
                      <span className="meta">First tomorrow.</span>
                      <button type="button" className="link-btn" onClick={() => undo(loop.id)}>
                        Undo
                      </button>
                    </span>
                  ) : (
                    <Button className="rv-pill" onClick={() => first(loop)}>
                      First tomorrow
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
      <div className="rv-foot">
        <Button primary onClick={next}>
          Next
        </Button>
      </div>
    </div>
  );
}

/** Copies text; falls back to a hidden field where the clipboard API is refused. */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const field = document.createElement("textarea");
    field.value = text;
    field.setAttribute("readonly", "");
    field.style.position = "fixed";
    field.style.opacity = "0";
    document.body.append(field);
    field.select();
    const copied = document.execCommand("copy");
    field.remove();
    return copied;
  }
}

/** One job's draft: 3 lines, [Copy], and Polish with AI when titles may be sent. */
function JobReportCard({
  job,
  lines,
  ask: askNothing,
  strict,
}: {
  job: ReportJob;
  lines: string[];
  ask: string | null;
  strict: boolean;
}) {
  const [polished, setPolished] = useState<string[] | null>(null);
  const [state, setState] = useState<string | null>(null);
  const [answered, setAnswered] = useState(false);
  const shown = polished ?? lines;
  const polish = () => {
    setState("Asking…");
    void ask(REPORT, { job: job.name, lines }).then((result) => {
      if (result.ok) {
        setPolished(result.value.lines);
        setState(null);
      } else setState(aiUnavailable(result.code));
    });
  };
  return (
    <section className="card rv-card" aria-labelledby={`report-${job.id}`}>
      <PanelHead id={`report-${job.id}`} title={job.name} sub="Your report for tomorrow" />
      <pre className={polished ? "rv-report ai-text" : "rv-report"}>{reportText(shown)}</pre>
      <p className="rv-actions">
        <Button
          className="rv-pill"
          onClick={() =>
            void copyText(reportText(shown)).then((ok) =>
              setState(ok ? "Copied." : "Couldn't copy."),
            )
          }
        >
          Copy
        </Button>
        {!strict && !polished && (
          <Button className="rv-pill" onClick={polish}>
            Polish with AI
          </Button>
        )}
        {polished && (
          <button type="button" className="link-btn" onClick={() => setPolished(null)}>
            Back to the draft
          </button>
        )}
        {state && <span className="meta">{state}</span>}
      </p>
      {askNothing && !answered && (
        <p className="meta rv-report-ask">
          {askNothing}{" "}
          <Button
            className="rv-pill"
            onClick={() => void invoke("open_capture").catch(() => undefined)}
          >
            Add
          </Button>
          <Button className="rv-pill" onClick={() => setAnswered(true)}>
            Fine
          </Button>
        </p>
      )}
    </section>
  );
}

/** Step 3: a 3-line report for each job that reports daily. */
export function ReportsStep({
  today,
  dayStart,
  tomorrow,
  next,
}: {
  today: string;
  dayStart: number;
  tomorrow: string;
  next: () => void;
}) {
  const jobs = useLiveQuery<ReportJob & Record<string, string>>(REPORT_JOBS_SQL);
  const done = useLiveQuery<ReportTask & Record<string, string | null>>(REPORT_DONE_SQL, [
    dayStart,
  ]);
  const progress = useLiveQuery<ReportTask & Record<string, string | null>>(REPORT_PROGRESS_SQL, [
    dayStart,
  ]);
  const ahead = useLiveQuery<ReportTask & Record<string, string | null>>(REPORT_NEXT_SQL, [today]);
  const areas = useLiveQuery<{ area_id: string }>(AREAS_ON_DAY_SQL, [tomorrow]);
  const answers = useLiveQuery<{ value_json: string | null }>(SETUP_ANSWERS_SQL);
  const active = useLiveQuery<{ id: string }>(ACTIVE_JOBS_SQL);
  const weekdays = useLiveQuery<{ weekday: number }>(WORK_WEEKDAYS_SQL);
  const strict = strictOrNull(useLiveQuery<{ value_json: string | null }>(STRICT_SQL)) ?? true;
  const workday = workWeekdays(
    answers.rows[0]?.value_json,
    active.rows.map((row) => row.id),
    weekdays.rows.map((row) => row.weekday),
  ).has(isoWeekday(tomorrow));
  const tomorrowAreas = new Set(areas.rows.map((row) => row.area_id));
  const loading = jobs.loading || done.loading || progress.loading || ahead.loading;
  return (
    <div className="rv-step-body">
      <div className="rv-grid">
        {loading ? (
          <p className="meta">Drafting…</p>
        ) : jobs.rows.length === 0 ? (
          <section className="card rv-card rv-wide">
            <p className="empty">No job reports daily. Settings → Areas turns Report daily on.</p>
          </section>
        ) : (
          jobs.rows.map((job) => (
            <JobReportCard
              key={job.id}
              job={job}
              lines={jobReport(job, done.rows, progress.rows, ahead.rows).lines}
              ask={nothingTomorrow(job, tomorrowAreas, workday)}
              strict={strict}
            />
          ))
        )}
      </div>
      <div className="rv-foot">
        <Button primary onClick={next}>
          Next
        </Button>
      </div>
    </div>
  );
}

/** `undone` lives here, not in the step, so going back to the step keeps it. */
type Packed = { line: string | null; undo: LedgerSlot[] | null; undone: boolean };
/** One pack per review (React may run an effect twice): keyed by the review's start. */
const packs = new Map<number, Promise<Packed>>();

function packOnce(nowMs: number): Promise<Packed> {
  const known = packs.get(nowMs);
  if (known) return known;
  const run = serialLedger(async () => {
    const input = await loadPackInput(query, nowMs);
    const result = packWeek(input);
    await replaceLedger(result.slots);
    return {
      line: movedLine(result.moved),
      undo: undoMovedSlots(input.previous?.slots ?? [], result.slots, result.moved, input.days),
      undone: false,
    };
  });
  packs.set(nowMs, run);
  run.catch(() => packs.delete(nowMs));
  return run;
}

/**
 * Step 4: the week re-packed with tonight's changes (once), and one line on
 * what moved with [Undo] when the old days still fit.
 */
export function MovedStep({
  nowMs,
  packed,
  next,
}: {
  nowMs: number;
  /** Set once the week is packed here, so closing the review doesn't pack it again. */
  packed: { current: boolean };
  next: () => void;
}) {
  const [state, setState] = useState<
    | { kind: "packing" }
    | { kind: "done"; line: string | null; undo: LedgerSlot[] | null; undone: boolean }
    | { kind: "failed"; why: string }
  >({ kind: "packing" });
  useEffect(() => {
    let live = true;
    void packOnce(nowMs)
      .then((result) => {
        packed.current = true;
        if (live) setState({ kind: "done", ...result });
      })
      .catch((error: unknown) => {
        if (live) setState({ kind: "failed", why: String(error) });
      });
    return () => {
      live = false;
    };
  }, [nowMs, packed]);
  const undo = () => {
    if (state.kind !== "done" || !state.undo) return;
    const slots = state.undo;
    void serialLedger(() => replaceLedger(slots))
      .then(() => packOnce(nowMs))
      .then((cached) => {
        cached.undone = true;
        setState({ ...state, undone: true });
      });
  };
  return (
    <div className="rv-step-body">
      <div className="rv-grid">
        <section className="card rv-card rv-wide" aria-labelledby="moved">
          <PanelHead
            id="moved"
            title="The week"
            sub="Today and tomorrow stay; later days re-flow"
          />
          {state.kind === "packing" ? (
            <p className="meta">Planning the week…</p>
          ) : state.kind === "failed" ? (
            <p role="alert" className="error">
              Couldn&apos;t plan the week: {state.why}
            </p>
          ) : state.line === null ? (
            <p className="empty">Nothing moved.</p>
          ) : (
            <p className="rv-moved" role="status">
              <span className={state.undone ? "done" : undefined}>{state.line}</span>{" "}
              {state.undone ? (
                <span className="meta">Undone.</span>
              ) : state.undo ? (
                <button type="button" className="link-btn" onClick={undo}>
                  Undo
                </button>
              ) : (
                <span className="meta">(the old days no longer fit)</span>
              )}
            </p>
          )}
        </section>
      </div>
      <div className="rv-foot">
        <Button primary onClick={next}>
          Next
        </Button>
      </div>
    </div>
  );
}

/** "Tomorrow starts with: <task>" [Keep] [Swap]; Keep pins the shown one first. */
export function TomorrowStart({ tomorrow }: { tomorrow: string }) {
  const [choices, setChoices] = useState<{ id: string; title: string }[] | null>(null);
  const [index, setIndex] = useState(0);
  const [kept, setKept] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void query<{ id: string; title: string }>(TOMORROW_START_SQL, [tomorrow])
      .then((rows) => live && setChoices(rows))
      .catch(() => live && setChoices([]));
    return () => {
      live = false;
    };
  }, [tomorrow]);
  if (!choices) return null;
  const shown = choices[index];
  return (
    <section className="card rv-card" aria-labelledby="tomorrow-start">
      <PanelHead id="tomorrow-start" title="Tomorrow starts with" />
      {!shown ? (
        <p className="empty">Nothing planned for tomorrow yet. Up next picks in the morning.</p>
      ) : (
        <p className="rv-actions">
          <strong className="grow">{shown.title}</strong>
          {kept === shown.id ? (
            <span className="meta">Kept.</span>
          ) : (
            <>
              <Button
                className="rv-pill"
                onClick={() => void pinFirst(tomorrow, shown.id).then(() => setKept(shown.id))}
              >
                Keep
              </Button>
              {choices.length > 1 && (
                <Button
                  className="rv-pill"
                  onClick={() => setIndex(swapIndex(index, choices.length))}
                >
                  Swap
                </Button>
              )}
            </>
          )}
        </p>
      )}
    </section>
  );
}
