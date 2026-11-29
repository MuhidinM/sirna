/**
 * Drill cards (T-104, R-FWD-02; plan v3 "Interview mode"): a Leitner box.
 * A card is a note_items row of kind 'drill' (title the question, body the
 * answer). Good moves it up a box, Again sends it back to box 1; the box
 * says how many days until it is due again: 1 → 3 → 7 → 14 → 30. Pure.
 */
import { type Op } from "../../kernel/db";
import { shiftDate } from "../plan/carry";

/** Days until due again, by box (1-5). */
export const INTERVALS = [1, 3, 7, 14, 30] as const;
export const TOP_BOX = INTERVALS.length;

export type Answer = "again" | "good";

export interface DrillCard {
  id: string;
  title: string | null;
  body: string;
  box: number | null;
  due_on: string | null;
}

/** The box a card moves to after an answer. */
export function nextBox(box: number | null, answer: Answer): number {
  if (answer === "again") return 1;
  const current = Math.min(Math.max(box ?? 1, 1), TOP_BOX);
  return Math.min(current + 1, TOP_BOX);
}

/** The day a card in `box` is due again, counted from `today`. */
export function dueAfter(box: number, today: string): string {
  const days = INTERVALS[Math.min(Math.max(box, 1), TOP_BOX) - 1] ?? 1;
  return shiftDate(today, days);
}

/** The write for one answer: the new box, its due day and when it was drilled. */
export function answerOp(
  card: Pick<DrillCard, "id" | "box">,
  answer: Answer,
  today: string,
  nowMs: number,
): Op {
  const box = nextBox(card.box, answer);
  return {
    op: "update",
    table: "note_items",
    id: card.id,
    values: { box, due_on: dueAfter(box, today), drilled_at: nowMs },
  };
}

/** A new card, due today in box 1. */
export function newCardOp(
  question: string,
  answer: string,
  today: string,
  id: string,
  area: string | null = null,
): Op {
  return {
    op: "insert",
    table: "note_items",
    id,
    values: {
      kind: "drill",
      status: "kept",
      title: question.trim(),
      body: answer.trim(),
      area_id: area,
      box: 1,
      due_on: today,
      origin: "notes",
    },
  };
}

/** Cards due today or earlier, the most overdue first. ?1 = today. */
export const DUE_CARDS_SQL = `
  SELECT id, title, body, box, due_on FROM note_items
  WHERE kind = 'drill' AND status = 'kept' AND deleted_at IS NULL
    AND (due_on IS NULL OR due_on <= ?1)
  ORDER BY due_on IS NOT NULL, due_on, COALESCE(box, 1), created_at, id`;

/** How many cards are due today or earlier. ?1 = today. */
export const DUE_COUNT_SQL = `
  SELECT count(*) AS n FROM note_items
  WHERE kind = 'drill' AND status = 'kept' AND deleted_at IS NULL
    AND (due_on IS NULL OR due_on <= ?1)`;

/** Every card, for the list under the drill. */
export const ALL_CARDS_SQL = `
  SELECT id, title, body, box, due_on FROM note_items
  WHERE kind = 'drill' AND status = 'kept' AND deleted_at IS NULL
  ORDER BY COALESCE(due_on, ''), created_at, id`;

/** "3 cards due", or nothing. */
export function dueLabel(count: number): string {
  if (count <= 0) return "";
  return count === 1 ? "1 card due" : `${count} cards due`;
}

/** Whether a task is the drill prep task, so it can show the due count. */
export const isDrillTask = (title: string) => /\bdrill\b.*\binterview cards\b/i.test(title);

/**
 * The drill's keys: Space reveals the answer; once shown, 1 is Again and 2
 * is Good (Enter too, the default). Anything else is not the drill's.
 */
export function drillKey(key: string, revealed: boolean): "reveal" | Answer | null {
  if (!revealed) return key === " " || key === "Enter" ? "reveal" : null;
  if (key === "1") return "again";
  if (key === "2" || key === "Enter") return "good";
  return null;
}
