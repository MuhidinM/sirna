/**
 * The one-time card on Today for people set up before open days (T-098,
 * ADR 0013): Switch now runs the switch (open.ts), Undo puts it back, Not yet
 * hides the card for good (Routine → Start over still switches).
 */
import { useState } from "react";

import { systemClock } from "../kernel/clock";
import { type Op, query, transact } from "../kernel/db";
import { ulid } from "../kernel/ulid";
import { ensureDayPlan } from "../features/plan/dayplan";
import {
  notYetOps,
  OPEN_CARD_SQL,
  type OpenDeps,
  showOpenCard,
  switchToOpen,
  undoOpen,
} from "../features/plan/open";
import { Button } from "./ui";
import { useLiveQuery } from "./useLiveQuery";

export const openDeps: OpenDeps = { query, transact };

/** Today's plan again after the switch or its undo, so the board follows at once. */
function replanToday() {
  const nowMs = systemClock.now();
  return ensureDayPlan(
    query,
    (ops) => transact("system", ops, "day-plan"),
    nowMs,
    () => ulid(),
  ).catch(() => false);
}

export function OpenDaysCard() {
  const rows = useLiveQuery<{ key: string; value_json: string | null }>(OPEN_CARD_SQL);
  const [undo, setUndo] = useState<Op[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    void work()
      .catch((problem: unknown) => setError(String(problem)))
      .finally(() => setBusy(false));
  };

  if (undo)
    return (
      <p className="row meta notice" role="status">
        Switched to open days: no job blocks, runs from Up next.
        <Button
          onClick={() =>
            run(async () => {
              await undoOpen(openDeps, undo);
              setUndo(null);
              await replanToday();
            })
          }
        >
          Undo
        </Button>
        {error && <span className="error">{error}</span>}
      </p>
    );
  if (rows.loading || !showOpenCard(rows.rows)) return null;
  return (
    <p className="row meta notice" role="status">
      Sirna now plans open days: no job blocks, runs from Up next.
      <Button
        primary
        onClick={() =>
          run(async () => {
            const made = await switchToOpen(openDeps, systemClock.now());
            if (made) setUndo(made);
            await replanToday();
          })
        }
      >
        Switch now
      </Button>
      <Button
        className="btn-ghost"
        onClick={() => run(() => transact("user", notYetOps(), "plan:open-offer").then(() => {}))}
      >
        Not yet
      </Button>
      {error && <span className="error">Couldn&apos;t switch: {error}</span>}
    </p>
  );
}
