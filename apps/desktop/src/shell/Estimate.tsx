/**
 * A task's time guess and where it came from: "~45 min · AI guess" (plan v3
 * "How big is a size?", T-091). Clicking it offers 15m · 30m · 1h · 2h ·
 * half day · several days; a chip is your choice, so it is saved as typed.
 * Once Sirna has learned how your guesses run in the task's area (T-103), it
 * shows the corrected time: "~40 min · your Job A tasks run 1.3× your guesses".
 */
import { useState } from "react";

import { transact } from "../kernel/db";
import { formatEstimate } from "../features/plan/now";
import { chipOps, ESTIMATE_CHIPS, shownEstimate } from "../features/tasks/estimate";
import { correctedShown } from "../features/plan/calib";
import { useCalib } from "./useCalib";

export interface EstimateTask {
  id: string;
  title: string;
  estimate_min: number | null;
  estimate_source?: string | null;
  estimate_basis?: string | null;
  area_id?: string | null;
}

export function Estimate({ task }: { task: EstimateTask }) {
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const shown = shownEstimate(task);
  const corrected = correctedShown(shown, task.area_id, useCalib());
  const minutes = corrected?.minutes ?? shown.minutes;
  const note = corrected?.note ?? shown.note;
  const pick = (minutes: number) => {
    setOpen(false);
    transact("user", chipOps(task.id, minutes)).then(
      () => setFailed(false),
      () => setFailed(true),
    );
  };
  return (
    <span className="estimate">
      <button
        type="button"
        className="estimate-time"
        aria-expanded={open}
        aria-label={`${task.title}: ${formatEstimate(minutes)}, ${note}. Change`}
        onClick={() => setOpen((was) => !was)}
      >
        {formatEstimate(minutes)}
        <span className="estimate-source">{note}</span>
      </button>
      {open && (
        <span className="estimate-chips" role="group" aria-label="How long it takes">
          {ESTIMATE_CHIPS.map((chip) => (
            <button
              key={chip.minutes}
              type="button"
              className="estimate-chip"
              aria-pressed={shown.source === "typed" && shown.minutes === chip.minutes}
              onClick={() => pick(chip.minutes)}
            >
              {chip.label}
            </button>
          ))}
        </span>
      )}
      {failed && <span className="error">Couldn&apos;t save the time</span>}
    </span>
  );
}
