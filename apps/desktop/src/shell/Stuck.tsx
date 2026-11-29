/**
 * "Stuck? [Split] [Next step]" on a task row (T-103, plan v3 "Big tasks"):
 * shown when the task's time left didn't drop over its last 2 runs, at most
 * once every 3 days. Split opens the AI split; Next step edits the task's
 * first step. Any answer, Not now too, is the one ask for 3 days.
 */
import { useState } from "react";

import { query, transact } from "../kernel/db";
import { readAsked } from "../features/forward/forward";
import {
  nextStepOps,
  STUCK_ASKED_KEY,
  STUCK_EVENTS_SQL,
  type StuckEvent,
  stuckAskedOps,
  stuckToAsk,
} from "../features/tasks/stuck";
import { Button } from "./ui";
import { useLiveQuery } from "./useLiveQuery";

const ASKED_SQL = `SELECT value_json FROM core_settings WHERE key = '${STUCK_ASKED_KEY}'`;
const FIRST_STEP_SQL = "SELECT first_step FROM task_items WHERE id = ?";

/** The rows' stuck tasks to ask about today, and the asked map the answers write. */
export function useStuck(
  tasks: readonly { id: string; estimate_min: number | null; status: string }[],
  today: string,
): { stuck: ReadonlySet<string>; asked: Record<string, string> } {
  const events = useLiveQuery<StuckEvent & Record<string, string | number | null>>(
    STUCK_EVENTS_SQL,
  );
  const askedRows = useLiveQuery<{ value_json: string }>(ASKED_SQL);
  const asked = readAsked(askedRows.rows[0]?.value_json);
  if (events.loading || askedRows.loading) return { stuck: new Set(), asked };
  const open = tasks.filter((task) => task.status === "todo");
  return { stuck: stuckToAsk(open, events.rows, asked, today), asked };
}

export function StuckAsk({
  task,
  today,
  asked,
  onSplit,
}: {
  task: { id: string; title: string; estimate_min: number | null };
  today: string;
  asked: Record<string, string>;
  onSplit: () => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const save = (ops: Parameters<typeof transact>[1]) =>
    transact("user", ops, `stuck:${task.id}`).catch((failure: unknown) =>
      setError(`Couldn't save: ${failure instanceof Error ? failure.message : String(failure)}`),
    );
  if (editing !== null)
    return (
      <form
        className="stuck row"
        onSubmit={(event) => {
          event.preventDefault();
          void save(nextStepOps(task.id, editing, asked, today));
        }}
      >
        <label className="grow">
          <span className="visually-hidden">Next step for {task.title}</span>
          <input
            // eslint-disable-next-line jsx-a11y/no-autofocus -- opened on request
            autoFocus
            value={editing}
            placeholder="The very next thing to do"
            onChange={(event) => setEditing(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") setEditing(null);
            }}
          />
        </label>
        <Button primary type="submit">
          Save
        </Button>
        <Button onClick={() => setEditing(null)}>Cancel</Button>
        {error && <span className="error">{error}</span>}
      </form>
    );
  return (
    <p className="stuck row meta" role="status">
      <span>Stuck?</span>
      <Button
        className="split-button"
        disabled={!task.estimate_min}
        title={task.estimate_min ? undefined : "Give it an estimate first"}
        onClick={() => {
          void save(stuckAskedOps(task.id, asked, today));
          onSplit();
        }}
      >
        Split
      </Button>
      <Button
        className="split-button"
        onClick={() =>
          void query<{ first_step: string | null }>(FIRST_STEP_SQL, [task.id])
            .then(([row]) => setEditing(row?.first_step ?? ""))
            .catch(() => setEditing(""))
        }
      >
        Next step
      </Button>
      <button
        type="button"
        className="link-btn"
        onClick={() => void save(stuckAskedOps(task.id, asked, today))}
      >
        Not now
      </button>
      {error && <span className="error">{error}</span>}
    </p>
  );
}
