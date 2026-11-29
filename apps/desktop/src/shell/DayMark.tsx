/**
 * Today's day mark (T-094, R-DAY-01): Call off the day with a reason chip,
 * Resume day while it is called off, a line for an off or light day, and
 * once, the morning after a blank day, the question about its money.
 */
import { invoke } from "@tauri-apps/api/core";
import { useState } from "react";

import { systemClock } from "../kernel/clock";
import { transact } from "../kernel/db";
import {
  BLANK_YESTERDAY_SQL,
  blankAskedOps,
  CALL_OFF_REASONS,
  type CallOffResult,
  callOffLine,
  dayBanner,
  dayOff,
  type DayReason,
  type DayStatusRow,
  dayStatusSql,
  readDayStatus,
  yesterdayOf,
} from "../features/plan/daymark";
import { Button } from "./ui";
import { useLiveQuery } from "./useLiveQuery";

export function DayMark({
  today,
  onOpenMoney,
}: {
  today: string;
  /** Opens Money's entry form on that date. */
  onOpenMoney?: ((date: string) => void) | undefined;
}) {
  const rows = useLiveQuery<DayStatusRow>(dayStatusSql, [today]);
  const yesterday = yesterdayOf(today);
  const blank = useLiveQuery<{ logical_date: string }>(BLANK_YESTERDAY_SQL, [yesterday]);
  const [choosing, setChoosing] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (rows.loading) return null;
  const status = readDayStatus(today, rows.rows[0]);
  // Away has its own banner and its own way back.
  if (status.source === "away") return null;
  const banner = dayBanner(status, today);

  const callOff = (reason: DayReason) => {
    if (busy) return;
    setBusy(true);
    void invoke<CallOffResult>("day_call_off", { reason })
      .then((result) => {
        setChoosing(false);
        setSaid(callOffLine(result, systemClock.now()));
      })
      .catch((error: unknown) => setSaid(`Couldn't call off the day: ${String(error)}`))
      .finally(() => setBusy(false));
  };
  const resume = () => {
    if (busy) return;
    setBusy(true);
    void invoke("day_resume")
      .then(() => setSaid(null))
      .catch((error: unknown) => setSaid(`Couldn't resume: ${String(error)}`))
      .finally(() => setBusy(false));
  };
  const asked = (open: boolean) => {
    void transact("user", blankAskedOps(yesterday), `day:blank-asked:${yesterday}`).then(() => {
      if (open) onOpenMoney?.(yesterday);
    });
  };

  return (
    <div className="day-mark">
      {blank.rows.length > 0 && (
        <p className="row meta notice" role="status">
          Yesterday: no PC. Anything spent or earned?
          <Button onClick={() => asked(true)}>Add money</Button>
          <Button className="btn-ghost" onClick={() => asked(false)}>
            Nothing
          </Button>
        </p>
      )}
      {status.stopped ? (
        <p className="row meta notice" role="status">
          {banner}
          <Button disabled={busy} onClick={resume}>
            Resume day
          </Button>
        </p>
      ) : (
        <p className="row meta day-mark-line">
          {banner && <span>{banner}</span>}
          {choosing ? (
            <span className="row day-mark-reasons" role="group" aria-label="Why call off the day">
              {CALL_OFF_REASONS.map(({ reason, label }) => (
                <Button key={reason} disabled={busy} onClick={() => callOff(reason)}>
                  {label}
                </Button>
              ))}
              <Button className="btn-ghost" onClick={() => setChoosing(false)}>
                Cancel
              </Button>
            </span>
          ) : (
            !dayOff(status) && (
              <Button className="btn-ghost" onClick={() => setChoosing(true)}>
                Call off the day
              </Button>
            )
          )}
        </p>
      )}
      {said && (
        <p className="meta" role="status">
          {said}
        </p>
      )}
    </div>
  );
}
