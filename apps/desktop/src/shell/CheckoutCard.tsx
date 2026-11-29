import { invoke } from "@tauri-apps/api/core";
import { useState } from "react";

import {
  answeredText,
  LAST_CHECKOUT_SQL,
  PENDING_CHECKOUT_SQL,
  pendingCard,
} from "../features/focus/checkout";
import { Button } from "./ui";
import { useLiveQuery } from "./useLiveQuery";

/**
 * The pending check-out on Today (T-088): "Last run · 25 min · Login bug.
 * What got finished?" [All done] [Some…] [None]. Once answered, one line
 * with [Undo] for the latest check-out you gave today.
 */
export function CheckoutCard({ dayStart }: { dayStart: number }) {
  const pending = useLiveQuery<{
    session_id: string;
    minutes: number;
    task_id: string;
    title: string;
  }>(PENDING_CHECKOUT_SQL);
  const last = useLiveQuery<{ session_id: string; checkout: string }>(LAST_CHECKOUT_SQL, [
    dayStart,
  ]);
  const [problem, setProblem] = useState<string | null>(null);
  const card = pendingCard(pending.rows);
  const answered = last.rows[0];

  const run = (command: string, args: Record<string, unknown>) => {
    setProblem(null);
    invoke(command, args).catch((error: unknown) => setProblem(String(error)));
  };

  if (card)
    return (
      <p className="row meta notice" role="status" aria-label="Check-out of the last run">
        {card.line}. What got finished?
        <Button
          onClick={() => run("checkout_answer", { sessionId: card.sessionId, answer: "all" })}
        >
          All done
        </Button>
        <Button onClick={() => run("checkout_open", { sessionId: card.sessionId })}>Some…</Button>
        <Button
          onClick={() => run("checkout_answer", { sessionId: card.sessionId, answer: "none" })}
        >
          None
        </Button>
        {problem && <span className="error">{problem}</span>}
      </p>
    );
  if (!answered) return null;
  return (
    <p className="row meta" role="status">
      {answeredText(answered.checkout)}.
      <Button onClick={() => run("checkout_undo", { sessionId: answered.session_id })}>Undo</Button>
      {problem && <span className="error">{problem}</span>}
    </p>
  );
}
