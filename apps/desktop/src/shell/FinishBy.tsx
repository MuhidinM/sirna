import { type KeyboardEvent, useEffect, useMemo, useState } from "react";

import { systemClock } from "../kernel/clock";
import { logicalDate } from "../kernel/dates";
import { query, type SqlValue, transact } from "../kernel/db";
import { isoWeekday, shiftDate } from "../features/plan/carry";
import {
  applyFinishBy,
  dayWord,
  type FinishByDeps,
  finishByLines,
  finishByPreview,
  type FinishByUndo,
  newPackTask,
  undoFinishBy,
} from "../features/plan/finishBy";
import { type PackInput } from "../features/plan/ledger";
import { loadPackInput, replaceLedger } from "../features/plan/ledgerRun";
import { Button } from "./ui";

const deps: FinishByDeps = {
  query,
  transact: (ops, context) => transact("user", ops, context),
  write: replaceLedger,
};

/** Today, tomorrow and the next five weekdays after them. */
export function quickDays(today: string): string[] {
  const days = [today, shiftDate(today, 1)];
  for (let date = shiftDate(today, 2); days.length < 7; date = shiftDate(date, 1))
    if (isoWeekday(date) <= 5) days.push(date);
  return days;
}

const capital = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

/**
 * Finish by… (T-096): pick a day, see what making room for the task does to
 * the week, then [Do it ⏎] or [Cancel]. One Undo puts it all back. With
 * `make`, the task is made first (a calendar item with no task: "Prepare: …").
 */
export function FinishBy({
  taskId,
  make,
  defaultDate,
  onClose,
}: {
  taskId: string;
  make?: { title: string; dueDate: string; areaId?: string | null };
  defaultDate?: string | null;
  onClose: () => void;
}) {
  const [nowMs] = useState(() => systemClock.now());
  const today = logicalDate(nowMs);
  const [date, setDate] = useState(() =>
    defaultDate && defaultDate >= today ? defaultDate : shiftDate(today, 1),
  );
  const [input, setInput] = useState<PackInput | null>(null);
  const [state, setState] = useState<"ready" | "saving" | "undoing">("ready");
  const [done, setDone] = useState<FinishByUndo | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void loadPackInput(query, nowMs)
      .then((loaded) => live && setInput(loaded))
      .catch((failure: unknown) => live && setError(`Couldn't read the week: ${String(failure)}`));
    return () => {
      live = false;
    };
  }, [nowMs]);
  const makeTitle = make?.title;
  const makeDue = make?.dueDate;
  const makeArea = make?.areaId ?? null;
  const newTask = useMemo(
    () =>
      makeTitle && makeDue
        ? newPackTask({ id: taskId, title: makeTitle, nowMs, areaId: makeArea, dueDate: makeDue })
        : undefined,
    [makeTitle, makeDue, makeArea, taskId, nowMs],
  );
  const preview = useMemo(
    () => (input ? finishByPreview(input, taskId, date, newTask) : null),
    [input, taskId, date, newTask],
  );
  const current = input?.tasks.find((task) => task.id === taskId)?.finishBy ?? null;

  const doIt = () => {
    if (!preview || state !== "ready" || done) return;
    setState("saving");
    setError(null);
    const insert: Record<string, SqlValue> | undefined = make
      ? {
          title: make.title,
          status: "todo",
          due_date: make.dueDate,
          area_id: make.areaId ?? null,
          origin: "finish-by",
        }
      : undefined;
    applyFinishBy(deps, { id: taskId, finishBy: current }, date, systemClock.now(), insert)
      .then((undo) => {
        setDone(undo);
        setState("ready");
      })
      .catch((failure: unknown) => {
        setState("ready");
        setError(`Couldn't do it: ${failure instanceof Error ? failure.message : String(failure)}`);
      });
  };
  const undo = () => {
    if (!done || state !== "ready") return;
    setState("undoing");
    undoFinishBy(deps, done)
      .then(onClose)
      .catch((failure: unknown) => {
        setState("ready");
        setError(`Couldn't undo: ${failure instanceof Error ? failure.message : String(failure)}`);
      });
  };
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      onClose();
    } else if (event.key === "Enter" && !done && !(event.target instanceof HTMLButtonElement)) {
      event.preventDefault();
      doIt();
    }
  };

  const title = make?.title ?? preview?.title ?? "this task";
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Enter and Escape for the whole popover
    <div
      className="split finish-by"
      role="dialog"
      aria-label={`Finish ${title} by`}
      onKeyDown={onKey}
    >
      {done ? (
        <p className="finish-by-done" role="status">
          Finish by {dayWord(date, today)}: {title}.{" "}
          <Button className="btn-ghost" disabled={state !== "ready"} onClick={undo}>
            Undo
          </Button>
          <Button className="btn-ghost" onClick={onClose}>
            Close
          </Button>
        </p>
      ) : (
        <>
          <div className="finish-by-days" role="group" aria-label="Finish by">
            {quickDays(today).map((day) => (
              <button
                key={day}
                type="button"
                className="finish-by-day"
                aria-pressed={day === date}
                onClick={() => setDate(day)}
              >
                {capital(dayWord(day, today))}
              </button>
            ))}
            <input
              type="date"
              aria-label="Another day"
              value={date}
              min={today}
              onChange={(event) => {
                if (/^\d{4}-\d{2}-\d{2}$/.test(event.target.value)) setDate(event.target.value);
              }}
            />
          </div>
          {input && !preview && (
            <p className="meta">Only a task to do can get a finish-by: plan it first.</p>
          )}
          {!input && !error && <p className="meta">Reading the week…</p>}
          {preview && (
            <div className="finish-by-preview" aria-live="polite">
              {finishByLines(preview, today).map((line) => (
                <p key={line} className={line.startsWith("Would be late") ? "warn-text" : ""}>
                  {line}
                </p>
              ))}
            </div>
          )}
          <div className="row">
            <Button primary disabled={!preview || state !== "ready"} onClick={doIt}>
              {state === "saving" ? "Doing it…" : "Do it ⏎"}
            </Button>
            <Button onClick={onClose}>Cancel</Button>
          </div>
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
