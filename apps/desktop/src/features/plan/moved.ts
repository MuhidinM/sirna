/**
 * The night review's Moved line (T-099, R-DAY-05; plan v3 "Ink and pencil"):
 * the re-pack at night says in one line which tasks changed day and why,
 * "Moved 2: Invoice Thu→Fri (Thu full)", with [Undo] that writes the slots
 * from before back when they still fit.
 */
import {
  type LedgerSlot,
  MOVE_OVER_MIN,
  type MovedTask,
  type MoveReason,
  type PackDay,
} from "./ledger";

const weekdayFmt = new Intl.DateTimeFormat("en-GB", { weekday: "short", timeZone: "UTC" });

/** "Thu" for a YYYY-MM-DD date. */
export const shortDay = (date: string) => weekdayFmt.format(Date.parse(`${date}T12:00:00Z`));

function why(reason: MoveReason, from: string): string {
  switch (reason) {
    case "over":
      return `${shortDay(from)} full`;
    case "day-off":
      return `${shortDay(from)} off`;
    case "finish-by":
      return "room for a deadline";
    case "job-mix":
      return "job mix";
    case "dated":
      return "you dated it";
    case "reflow":
      return "re-planned";
  }
}

/** One move: "Invoice Thu→Fri (Thu full)"; no room this week: "Invoice Thu→later (no room)". */
export function movedText(move: MovedTask): string {
  const to = move.to === null ? "later" : shortDay(move.to);
  const reason = move.to === null ? "no room this week" : why(move.reason, move.from);
  return `${move.title} ${shortDay(move.from)}→${to} (${reason})`;
}

/** "Moved 2: Invoice Thu→Fri (Thu full), …", or null when nothing moved. */
export function movedLine(moved: readonly MovedTask[]): string | null {
  if (moved.length === 0) return null;
  return `Moved ${moved.length}: ${moved.map(movedText).join(", ")}`;
}

/**
 * The slots to write back for Undo: the ones from before the re-pack, for
 * tasks still in the ledger or moved out of the week, from today on. Null when that can't be done:
 * nothing moved, a task now in the ledger had no slot before (it would be
 * left out), or a day would end up more than MOVE_OVER_MIN over what it holds.
 */
export function undoMovedSlots(
  previous: readonly LedgerSlot[],
  current: readonly LedgerSlot[],
  moved: readonly MovedTask[],
  days: readonly PackDay[],
): LedgerSlot[] | null {
  if (moved.length === 0) return null;
  const first = days[0]?.date;
  if (!first) return null;
  const before = previous.filter((slot) => slot.date >= first);
  const had = new Set(before.map((slot) => slot.taskId));
  const now = new Set(current.map((slot) => slot.taskId));
  for (const id of now) if (!had.has(id)) return null;
  // A task pushed out of the week ("→later") has no slot now but goes back too.
  const keep = new Set([...now, ...moved.map((move) => move.taskId)]);
  const restored = before.filter((slot) => keep.has(slot.taskId));
  for (const day of days) {
    const load = restored
      .filter((slot) => slot.date === day.date)
      .reduce((sum, slot) => sum + slot.minutes, 0);
    if (load > day.capacityMin + MOVE_OVER_MIN) return null;
  }
  return restored;
}
