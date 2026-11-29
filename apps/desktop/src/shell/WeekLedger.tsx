import { listen } from "@tauri-apps/api/event";
import { type DragEvent, type KeyboardEvent, useEffect, useState } from "react";

import { systemClock } from "../kernel/clock";
import { showDate } from "../kernel/dates";
import { type Op, query, transact } from "../kernel/db";
import {
  applyAndPack,
  type FinishByDeps,
  type FinishByUndo,
  undoFinishBy,
} from "../features/plan/finishBy";
import { shiftDate } from "../features/plan/carry";
import { type LateTask } from "../features/plan/ledger";
import {
  jobWeekdays,
  ledgerDebug,
  replaceLedger,
  runLedger,
  serialLedger,
  SETUP_ANSWERS_SQL,
} from "../features/plan/ledgerRun";
import { formatMinutes } from "../features/plan/now";
import {
  loadText,
  WEEK_LEDGER_SQL,
  WEEK_VIEW_DAYS,
  type WeekLedgerRow,
  type WeekViewDay,
  weekView,
} from "../features/plan/weekView";
import { type Placed, movesOps } from "../features/week/model";
import { FinishBy } from "./FinishBy";
import { EventCard, toneOf } from "./kit";
import { Button } from "./ui";
import { useLiveQuery } from "./useLiveQuery";

const weekday = new Intl.DateTimeFormat("en-GB", { weekday: "short", timeZone: "UTC" });

/** A column shows this many chips, then "+N more". */
export const COLUMN_CHIPS = 6;

/** What the packer knows about the week beyond the stored slots. */
export interface WeekPack {
  capacities: ReadonlyMap<string, number>;
  /** Tasks that won't make their finish-by. */
  late: LateTask[];
  workWeekdays: ReadonlySet<number>;
  /** Each job's own days from setup; a job not in it works `workWeekdays`. */
  jobDays: ReadonlyMap<string, ReadonlySet<number>>;
  reportDaily: ReadonlySet<string>;
}

export interface WeekData {
  days: WeekViewDay[];
  rows: WeekLedgerRow[];
  /** Each ledger task's planned day and by whom, for a move's undo. */
  placed: Map<string, Placed>;
  pack: WeekPack | null;
  error: string | undefined;
}

/**
 * The ledger's next 7 days, and what the packer measured them against: read
 * again on every data change, as the packer is (a dry run; nothing written).
 */
export function useWeek(today: string): WeekData {
  const rows = useLiveQuery<WeekLedgerRow & Record<string, string | number | null>>(
    WEEK_LEDGER_SQL,
    [today, shiftDate(today, WEEK_VIEW_DAYS - 1)],
  );
  const [pack, setPack] = useState<WeekPack | null>(null);
  useEffect(() => {
    let live = true;
    const load = () =>
      void Promise.all([
        ledgerDebug(query, systemClock.now()),
        query<{ value_json: string | null }>(SETUP_ANSWERS_SQL),
      ])
        .then(([run, answers]) => {
          if (!live) return;
          setPack({
            capacities: new Map(run.input.days.map((day) => [day.date, day.capacityMin])),
            late: run.late,
            workWeekdays: run.input.workWeekdays,
            jobDays: jobWeekdays(answers[0]?.value_json),
            reportDaily: run.input.reportDaily,
          });
        })
        .catch(() => undefined);
    load();
    const unlisten = listen("data-changed", load);
    return () => {
      live = false;
      void unlisten.then((stop) => stop());
    };
  }, [today]);
  const days = weekView(rows.rows, today, pack?.capacities ?? new Map());
  const placed = new Map<string, Placed>(
    rows.rows.map((row) => [
      row.task_id,
      {
        id: row.task_id,
        planned_date: row.planned_date ?? null,
        planned_by: row.planned_by ?? null,
      },
    ]),
  );
  return { days, rows: rows.rows, placed, pack, error: rows.error };
}

/** Packs the week again from now and stores it, after the runs queued before. */
export function repack(): Promise<unknown> {
  return serialLedger(() => runLedger(query, replaceLedger, systemClock.now()));
}

const deps: FinishByDeps = {
  query,
  transact: (ops, context) => transact("user", ops, context),
  write: replaceLedger,
};

/**
 * Writes `ops` and packs the week again, keeping the ledger as it was: the
 * undo (`undoChange`) puts back the rows and every slot, so a moved task
 * goes back to its old day, not wherever a repack would leave it.
 */
export function changeAndPack(ops: Op[], undo: Op[], context: string): Promise<FinishByUndo> {
  return applyAndPack(deps, ops, undo, context, systemClock.now());
}

/** Undoes `changeAndPack`: the rows, then the ledger as it was (or a fresh pack if it ran since). */
export function undoChange(undo: FinishByUndo): Promise<void> {
  return undoFinishBy(deps, undo, systemClock.now());
}

/** Moves tasks to a day as your choice and packs the week again; resolves to the undo. */
export function moveTasks(tasks: readonly Placed[], to: string): Promise<FinishByUndo> {
  const { ops, undo } = movesOps(tasks, to);
  return changeAndPack(ops, undo, `week:move:${to}`);
}

/**
 * The next 7 days (T-105, R-DAY-07): the days the week packer filled, each
 * with its tasks as chips (ink first) and a load bar against what the packer
 * could put on that day. A column opens that day in Plan → Day. `editable`:
 * drag a chip to another day (or its ⋯ menu, Alt+← / Alt+→), and Finish by….
 */
export function WeekLedger({
  today,
  week,
  onOpenDay,
  editable = false,
  title = "Next 7 days",
}: {
  today: string;
  week: WeekData;
  onOpenDay?: ((date: string) => void) | undefined;
  editable?: boolean;
  title?: string;
}) {
  const { days, placed } = week;
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [menu, setMenu] = useState<string | null>(null);
  const [finishing, setFinishing] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [done, setDone] = useState<{ said: string; undo: FinishByUndo } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const dates = days.map((day) => day.date);

  const move = (taskId: string, title: string, to: string) => {
    const task = placed.get(taskId) ?? { id: taskId, planned_date: null, planned_by: null };
    setMenu(null);
    setError(null);
    moveTasks([task], to)
      .then((undo) =>
        setDone({ said: `Moved ${title} to ${showDate(to, today, { weekday: true })}.`, undo }),
      )
      .catch((failure: unknown) =>
        setError(
          `Couldn't move it: ${failure instanceof Error ? failure.message : String(failure)}`,
        ),
      );
  };
  const undo = () => {
    if (!done) return;
    const was = done.undo;
    setDone(null);
    undoChange(was).catch((failure: unknown) => setError(`Couldn't undo: ${String(failure)}`));
  };
  const onDrop = (date: string) => (event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    setOver(null);
    const [taskId, from, title] = event.dataTransfer.getData("text/plain").split("\u0000");
    setDragging(null);
    if (taskId && from !== date) move(taskId, title ?? "the task", date);
  };
  /** Alt+← / Alt+→ on a chip's ⋯: a day earlier or later. */
  const onChipKey = (taskId: string, title: string, date: string) => (event: KeyboardEvent) => {
    if (!event.altKey || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
    const at = dates.indexOf(date) + (event.key === "ArrowLeft" ? -1 : 1);
    const to = dates[at];
    if (!to) return;
    event.preventDefault();
    move(taskId, title, to);
  };

  return (
    <section className="pw-section pw-preview" aria-labelledby="week-preview">
      <div className="pw-section-head">
        <div>
          <h2 id="week-preview">{title}</h2>
          <p className="meta">
            {editable
              ? "Drag a task to another day, or use its ⋯ (Alt+← / Alt+→). Moved tasks stay where you put them."
              : "What the week packer gave each day; open a day for its set times."}
          </p>
        </div>
      </div>
      {week.error && (
        <p role="alert" className="error">
          Couldn&apos;t load the week: {week.error}
        </p>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {done && (
        <p className="meta pw-moved" role="status">
          {done.said}{" "}
          <button type="button" className="link-btn" onClick={undo}>
            Undo
          </button>
        </p>
      )}
      <ol className={editable ? "pw-days editable" : "pw-days"}>
        {days.map((day) => {
          const ms = Date.parse(`${day.date}T00:00:00Z`);
          const isToday = day.date === today;
          const all = expanded.has(day.date);
          const shown = all ? day.chips : day.chips.slice(0, COLUMN_CHIPS);
          const more = day.chips.length - shown.length;
          const open = onOpenDay ? () => onOpenDay(day.date) : undefined;
          const name = `${showDate(day.date, today, { weekday: true })}${isToday ? ", today" : ""}`;
          const load = loadText(day);
          const off = day.capacityMin === 0;
          return (
            <li
              key={day.date}
              className={[
                "pw-day",
                isToday ? "today" : "",
                over === day.date && dragging ? "drop" : "",
                off ? "off" : "",
              ]
                .filter(Boolean)
                .join(" ")}
              onDragOver={
                editable
                  ? (event) => {
                      event.preventDefault();
                      event.dataTransfer.dropEffect = "move";
                      if (over !== day.date) setOver(day.date);
                    }
                  : undefined
              }
              onDragLeave={editable ? () => setOver(null) : undefined}
              onDrop={editable ? onDrop(day.date) : undefined}
            >
              {open ? (
                <button
                  type="button"
                  className="pw-day-head pw-day-open"
                  aria-label={`Open ${name}`}
                  onClick={open}
                >
                  <span className="pw-day-name">{weekday.format(ms)}</span>
                  <span className="pw-day-num">{Number(day.date.slice(8))}</span>
                </button>
              ) : (
                <>
                  <span className="visually-hidden">{name}</span>
                  <div className="pw-day-head" aria-hidden="true">
                    <span className="pw-day-name">{weekday.format(ms)}</span>
                    <span className="pw-day-num">{Number(day.date.slice(8))}</span>
                  </div>
                </>
              )}
              <div
                className={day.load > 1 ? "pw-load over" : "pw-load"}
                role="meter"
                aria-label={`${name}: ${load}`}
                aria-valuemin={0}
                aria-valuemax={day.capacityMin ?? day.minutes}
                aria-valuenow={Math.min(day.minutes, day.capacityMin ?? day.minutes)}
                title={load}
              >
                <span style={{ width: `${Math.min(100, day.load * 100)}%` }} />
              </div>
              <p className={day.load > 1 ? "pw-load-text warn-text" : "pw-load-text"}>
                {day.minutes > 0
                  ? load
                  : off
                    ? "Off"
                    : day.capacityMin != null
                      ? `${formatMinutes(day.capacityMin)} free`
                      : ""}
              </p>
              {day.chips.length === 0 ? (
                <p className="pw-day-empty">{editable ? "Drop a task here" : "Nothing packed"}</p>
              ) : (
                <div className="pw-day-cards">
                  {shown.map((chip) => (
                    <div
                      key={chip.taskId}
                      className={
                        dragging === chip.taskId ? "pw-chip-wrap dragging" : "pw-chip-wrap"
                      }
                      draggable={editable}
                      onDragStart={
                        editable
                          ? (event) => {
                              event.dataTransfer.setData(
                                "text/plain",
                                [chip.taskId, day.date, chip.title].join("\u0000"),
                              );
                              event.dataTransfer.effectAllowed = "move";
                              setDragging(chip.taskId);
                            }
                          : undefined
                      }
                      onDragEnd={editable ? () => setDragging(null) : undefined}
                    >
                      <EventCard
                        tone={toneOf(chip.color)}
                        label={`${formatMinutes(chip.minutes)}${chip.ink ? "" : " · pencil"}${
                          chip.finishBy ? ` · by ${showDate(chip.finishBy, today)}` : ""
                        }`}
                        title={chip.title}
                      />
                      {editable && (
                        <button
                          type="button"
                          className="pw-chip-menu"
                          aria-label={`Move or finish by: ${chip.title}`}
                          aria-expanded={menu === chip.taskId}
                          onClick={() => setMenu(menu === chip.taskId ? null : chip.taskId)}
                          onKeyDown={onChipKey(chip.taskId, chip.title, day.date)}
                        >
                          ⋯
                        </button>
                      )}
                      {editable && menu === chip.taskId && (
                        <div className="pw-chip-pop" role="group" aria-label={chip.title}>
                          <label className="field">
                            <span>Move to</span>
                            <select
                              value={day.date}
                              onChange={(event) =>
                                move(chip.taskId, chip.title, event.target.value)
                              }
                            >
                              {days.map((each) => (
                                <option key={each.date} value={each.date}>
                                  {showDate(each.date, today, { weekday: true })}
                                </option>
                              ))}
                            </select>
                          </label>
                          <Button
                            onClick={() => {
                              setMenu(null);
                              setFinishing(chip.taskId);
                            }}
                          >
                            Finish by…
                          </Button>
                        </div>
                      )}
                      {finishing === chip.taskId && (
                        <FinishBy
                          taskId={chip.taskId}
                          defaultDate={chip.finishBy ?? null}
                          onClose={() => setFinishing(null)}
                        />
                      )}
                    </div>
                  ))}
                  {more > 0 && (
                    <button
                      type="button"
                      className="pw-more"
                      onClick={() => setExpanded(new Set([...expanded, day.date]))}
                    >
                      +{more} more
                    </button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
