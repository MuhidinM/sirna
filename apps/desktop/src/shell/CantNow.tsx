import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { systemClock } from "../kernel/clock";
import { logicalDate } from "../kernel/dates";
import { query, transact } from "../kernel/db";
import { ulid } from "../kernel/ulid";
import { ask } from "../features/ai/ask";
import { aiUnavailable } from "../features/ai/codes";
import { STRICT_SQL, strictOrNull } from "../features/ai/strict";
import { label, SPLIT } from "../features/ai/touchpoints";
import { laneCommand } from "../features/focus/lanes";
import {
  countsRolls,
  type DayStatusRow,
  dayStatusSql,
  readDayStatus,
} from "../features/plan/daymark";
import {
  WORK_WEEKDAYS_SQL,
  SETUP_ANSWERS_SQL,
  ACTIVE_JOBS_SQL,
  workWeekdays,
} from "../features/plan/ledgerRun";
import {
  applyCantNow,
  CANT_NOW_TASK_SQL,
  canCantNow,
  type CantNowChange,
  type CantNowDeps,
  type CantNowDone,
  type CantNowTask,
  cantNowLine,
  laterAt,
  laterChange,
  laterChoices,
  notTodayChange,
  TOP_ROWS_SQL,
  type TopRow,
  tooBigChange,
  undoCantNow,
  waitingChange,
  waitingPrefill,
} from "../features/tasks/cantNow";
import { LATER_STEPS_SQL } from "../features/tasks/list";
import { canSuggest, checkSteps, parseSteps, stepsText } from "../features/tasks/split";
import type { FocusStatus } from "./Focus";
import { Button } from "./ui";
import { useLiveQuery } from "./useLiveQuery";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The lanes of the run going on now: a break or no run has none. */
async function runLanes(): Promise<string[]> {
  const status = await invoke<FocusStatus>("focus_status");
  if (status.kind !== "focus") return [];
  return (status.lanes ?? []).filter((lane) => !lane.done).map((lane) => lane.id);
}

const deps: CantNowDeps = {
  transact: (ops, context) => transact("user", ops, context),
  lanes: runLanes,
  laneAdd: (taskId) => invoke("lane_add", { taskId }),
  laneRemove: (taskId) => laneCommand("lane_remove", taskId),
};

type Exit = "waiting" | "later" | "too-big";

/**
 * The last Can't now done in this window, with its Undo. It lives outside
 * the row: the row itself often leaves the list (waiting, tomorrow, split).
 */
type Last = { done: CantNowDone; line: string } | null;
let last: Last = null;
const listeners = new Set<() => void>();
function publish(next: Last) {
  last = next;
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** What the last Can't now did, with Undo and ✕; nothing when there is none. */
export function CantNowUndo() {
  const shown = useSyncExternalStore(subscribe, () => last);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!shown) return null;
  const undo = () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    undoCantNow(deps, shown.done)
      .then(() => publish(null))
      .catch((failure: unknown) => setError(`Couldn't undo: ${message(failure)}`))
      .finally(() => setBusy(false));
  };
  return (
    <p className="row meta notice cant-now-undo" role="status">
      {shown.line}
      <Button className="btn-ghost" disabled={busy} onClick={undo}>
        Undo
      </Button>
      <Button className="btn-ghost" aria-label="Dismiss" onClick={() => publish(null)}>
        ✕
      </Button>
      {error && <span className="error">{error}</span>}
    </p>
  );
}

/**
 * Can't now (T-100): four ways out of a task you can't do right now.
 * Waiting on… and Later… ask one thing, Not today is one tap, Too big splits
 * it. Each one is one change with an Undo. Escape closes it.
 */
export function CantNow({ taskId, onClose }: { taskId: string; onClose: () => void }) {
  const [nowMs] = useState(() => systemClock.now());
  const today = logicalDate(nowMs);
  const [task, setTask] = useState<CantNowTask | null | undefined>(undefined);
  const [open, setOpen] = useState<Exit | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void query<CantNowTask & Record<string, string | number | null>>(CANT_NOW_TASK_SQL, [taskId])
      .then(([row]) => live && setTask(row ?? null))
      .catch((failure: unknown) => live && setError(`Couldn't read the task: ${message(failure)}`));
    return () => {
      live = false;
    };
  }, [taskId]);

  // Escape closes only this box, before a form around it sees the key.
  const box = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  }, [onClose]);
  useEffect(() => {
    const node = box.current;
    if (!node) return;
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      close.current();
    };
    node.addEventListener("keydown", onEscape);
    return () => node.removeEventListener("keydown", onEscape);
  }, []);

  const run = (make: () => Promise<{ change: CantNowChange; first?: string; steps?: number }>) => {
    if (busy || !task) return;
    setBusy(true);
    setError(null);
    void make()
      .then(async ({ change, first, steps }) => {
        const applied = await applyCantNow(deps, change, task.id, first ?? null);
        publish({ done: applied, line: cantNowLine(change, today, steps) });
        onClose();
      })
      .catch((failure: unknown) => {
        setBusy(false);
        setError(`Couldn't do it: ${message(failure)}`);
      });
  };

  const waiting = (who: string) =>
    run(async () => {
      if (!task) throw new Error("no task");
      const [rows, answers, jobs] = await Promise.all([
        query<{ weekday: number }>(WORK_WEEKDAYS_SQL),
        query<{ value_json: string | null }>(SETUP_ANSWERS_SQL),
        query<{ id: string }>(ACTIVE_JOBS_SQL),
      ]);
      const days = workWeekdays(
        answers[0]?.value_json,
        jobs.map((row) => row.id),
        rows.map((row) => row.weekday),
      );
      return { change: waitingChange(task, who, today, days, systemClock.now()) };
    });
  const later = (at: number) =>
    run(async () => {
      if (!task) throw new Error("no task");
      const top = await query<TopRow & Record<string, string | number>>(TOP_ROWS_SQL, [today]);
      return { change: laterChange(task, at, today, top, systemClock.now()) };
    });
  const notToday = () =>
    run(async () => {
      if (!task) throw new Error("no task");
      const [days, top] = await Promise.all([
        query<DayStatusRow>(dayStatusSql, [today]),
        query<TopRow & Record<string, string | number>>(TOP_ROWS_SQL, [today]),
      ]);
      const counts = countsRolls(readDayStatus(today, days[0]));
      return { change: notTodayChange(task, today, counts, top, systemClock.now()) };
    });
  const tooBig = (steps: { title: string; minutes: number | null }[]) =>
    run(async () => {
      if (!task) throw new Error("no task");
      const [top, siblings] = await Promise.all([
        query<TopRow & Record<string, string | number>>(TOP_ROWS_SQL, [today]),
        task.parent_id && task.step_no
          ? query<{ id: string; step_no: number | null }>(LATER_STEPS_SQL, [
              task.parent_id,
              task.step_no,
            ])
          : Promise.resolve([]),
      ]);
      const change = tooBigChange(task, steps, ulid, today, top, siblings, systemClock.now());
      return { change, first: change.firstStepId, steps: steps.length };
    });

  const title = task?.title ?? "this task";
  return (
    <div ref={box} className="split cant-now" role="dialog" aria-label={`Can't do ${title} now`}>
      {task === undefined && !error && <p className="meta">Reading the task…</p>}
      {task === null && <p className="meta">This task is gone.</p>}
      {task && !canCantNow(task) && <p className="meta">Only a task still to do has a way out.</p>}
      {task && canCantNow(task) && (
        <>
          <div className="finish-by-days" role="group" aria-label="Can't now">
            <button
              type="button"
              className="finish-by-day"
              aria-pressed={open === "waiting"}
              // eslint-disable-next-line jsx-a11y/no-autofocus -- opened on request
              autoFocus
              onClick={() => setOpen("waiting")}
            >
              Waiting on…
            </button>
            <button
              type="button"
              className="finish-by-day"
              aria-pressed={open === "later"}
              onClick={() => setOpen("later")}
            >
              Later…
            </button>
            <button type="button" className="finish-by-day" disabled={busy} onClick={notToday}>
              Not today
            </button>
            <button
              type="button"
              className="finish-by-day"
              aria-pressed={open === "too-big"}
              onClick={() => setOpen("too-big")}
            >
              Too big
            </button>
            <Button className="btn-ghost" onClick={onClose}>
              Cancel
            </Button>
          </div>
          {open === "waiting" && <WaitingBox task={task} busy={busy} onSave={waiting} />}
          {open === "later" && <LaterBox nowMs={nowMs} busy={busy} onSave={later} />}
          {open === "too-big" && <TooBigBox task={task} busy={busy} onSave={tooBig} />}
        </>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </div>
  );
}

/** Who or what it waits on: one field, the job's name already in it. Enter saves. */
function WaitingBox({
  task,
  busy,
  onSave,
}: {
  task: CantNowTask;
  busy: boolean;
  onSave: (who: string) => void;
}) {
  const [who, setWho] = useState(() => waitingPrefill(task));
  return (
    <form
      className="row"
      onSubmit={(event) => {
        event.preventDefault();
        onSave(who);
      }}
    >
      <label className="field">
        <span>Waiting on</span>
        {/* eslint-disable-next-line jsx-a11y/no-autofocus -- opened on request */}
        <input autoFocus value={who} onChange={(event) => setWho(event.target.value)} />
      </label>
      <Button primary type="submit" disabled={busy}>
        Wait ⏎
      </Button>
    </form>
  );
}

/** In 1 h, At 15:00, This evening, or a time. Enter takes the time typed, else In 1 h. */
function LaterBox({
  nowMs,
  busy,
  onSave,
}: {
  nowMs: number;
  busy: boolean;
  onSave: (at: number) => void;
}) {
  const [time, setTime] = useState("");
  const choices = laterChoices(nowMs);
  const typed = time ? laterAt(time, systemClock.now()) : null;
  return (
    <form
      className="row"
      onSubmit={(event) => {
        event.preventDefault();
        const at = time ? typed : (choices[0]?.at ?? null);
        if (at !== null) onSave(at);
      }}
    >
      {choices.map((choice) => (
        <button
          key={choice.label}
          type="button"
          className="finish-by-day"
          disabled={busy}
          onClick={() => onSave(choice.at)}
        >
          {choice.label}
        </button>
      ))}
      <input
        type="time"
        aria-label="Another time today"
        value={time}
        onChange={(event) => setTime(event.target.value)}
      />
      <Button primary type="submit" disabled={busy || (time !== "" && typed === null)}>
        Later ⏎
      </Button>
      {time !== "" && typed === null && (
        <span className="meta">Pick a time still ahead today.</span>
      )}
    </form>
  );
}

/**
 * Too big: the AI suggests steps (when it can) into a box you can edit, or
 * you type them. "Split" makes the steps and puts the first one up next.
 */
function TooBigBox({
  task,
  busy,
  onSave,
}: {
  task: CantNowTask;
  busy: boolean;
  onSave: (steps: { title: string; minutes: number | null }[]) => void;
}) {
  const [text, setText] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [replied, setReplied] = useState(false);
  const strict = strictOrNull(useLiveQuery<{ value_json: string | null }>(STRICT_SQL));
  const suggest = canSuggest(task.estimate_min);
  const asking = suggest && strict !== null && !replied;
  useEffect(() => {
    if (!suggest || strict === null || !task.estimate_min) return;
    let live = true;
    void ask(SPLIT, {
      task: label(task.title, task.area_name, strict, "task"),
      area: task.area_name,
      estimateMin: task.estimate_min,
      due: task.due_date,
    }).then((result) => {
      if (!live) return;
      setReplied(true);
      if (result.ok) setText((old) => old || stepsText(result.value.steps));
      else setNote(`${aiUnavailable(result.code)} Type the steps instead.`);
    });
    return () => {
      live = false;
    };
  }, [suggest, strict, task]);
  const steps = parseSteps(text, task.estimate_min);
  const problem = checkSteps(steps);
  return (
    <form
      className="task-split"
      onSubmit={(event) => {
        event.preventDefault();
        if (problem) {
          setNote(problem);
          return;
        }
        onSave(steps);
      }}
    >
      <label className="field">
        <span>Steps, one per line; the first one goes up next</span>
        <textarea
          // eslint-disable-next-line jsx-a11y/no-autofocus -- opened on request
          autoFocus
          rows={4}
          value={text}
          placeholder={asking ? "Asking the AI for steps…" : "Outline — 30 min\nFirst draft — 1h"}
          onChange={(event) => {
            setNote(null);
            setText(event.target.value);
          }}
        />
      </label>
      {!suggest && (
        <p className="meta">
          Type the steps: the AI suggests some for a task of 20 min to 24 h with an estimate.
        </p>
      )}
      {note && <p className="meta">{note}</p>}
      <div className="row">
        <Button primary type="submit" disabled={busy || problem !== null}>
          Split
        </Button>
      </div>
    </form>
  );
}
