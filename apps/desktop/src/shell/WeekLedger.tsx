import { useEffect, useState } from "react";

import { systemClock } from "../kernel/clock";
import { showDate } from "../kernel/dates";
import { query } from "../kernel/db";
import { shiftDate } from "../features/plan/carry";
import { weekCapacities } from "../features/plan/ledgerRun";
import { formatMinutes } from "../features/plan/now";
import {
  loadText,
  WEEK_LEDGER_SQL,
  WEEK_VIEW_DAYS,
  type WeekLedgerRow,
  weekView,
} from "../features/plan/weekView";
import { EventCard, toneOf } from "./kit";
import { useLiveQuery } from "./useLiveQuery";

const weekday = new Intl.DateTimeFormat("en-GB", { weekday: "short", timeZone: "UTC" });

/** A column shows this many chips, then "+N more". */
export const COLUMN_CHIPS = 6;

/**
 * This week (T-105; replaces Next 7 days, the block forecast of T-069): the
 * days the week packer filled, each with its tasks as chips (ink first) and
 * a load bar against what the packer could put on that day. A column opens that day in Plan → Day.
 */
export function WeekLedger({
  today,
  onOpenDay,
}: {
  today: string;
  onOpenDay?: ((date: string) => void) | undefined;
}) {
  const rows = useLiveQuery<WeekLedgerRow & Record<string, string | number | null>>(
    WEEK_LEDGER_SQL,
    [today, shiftDate(today, WEEK_VIEW_DAYS - 1)],
  );
  // Read again whenever the slots are (each data change), as the packer is.
  const [capacities, setCapacities] = useState<ReadonlyMap<string, number>>(new Map());
  useEffect(() => {
    let live = true;
    weekCapacities(query, systemClock.now())
      .then((next) => {
        if (live) setCapacities(next);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [rows.rows]);
  const days = weekView(rows.rows, today, capacities);
  return (
    <section className="pw-section pw-preview" aria-labelledby="week-preview">
      <div className="pw-section-head">
        <div>
          <h2 id="week-preview">Next 7 days</h2>
          <p className="meta">What the week packer gave each day; open a day for its set times.</p>
        </div>
      </div>
      {rows.error && (
        <p role="alert" className="error">
          Couldn&apos;t load the week: {rows.error}
        </p>
      )}
      <ol className="pw-days">
        {days.map((day) => {
          const ms = Date.parse(`${day.date}T00:00:00Z`);
          const isToday = day.date === today;
          const shown = day.chips.slice(0, COLUMN_CHIPS);
          const more = day.chips.length - shown.length;
          const open = onOpenDay ? () => onOpenDay(day.date) : undefined;
          const name = `${showDate(day.date, today, { weekday: true })}${isToday ? ", today" : ""}`;
          const load = loadText(day);
          return (
            <li key={day.date} className={isToday ? "pw-day today" : "pw-day"}>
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
              {day.chips.length === 0 ? (
                <p className="pw-day-empty">Nothing packed</p>
              ) : (
                <div className="pw-day-cards">
                  {shown.map((chip) => (
                    <EventCard
                      key={chip.taskId}
                      tone={toneOf(chip.color)}
                      label={`${formatMinutes(chip.minutes)}${chip.ink ? "" : " · pencil"}`}
                      title={chip.title}
                    />
                  ))}
                  {more > 0 && <span className="pw-more">+{more} more</span>}
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
