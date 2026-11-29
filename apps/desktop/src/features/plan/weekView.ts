/**
 * This week from the ledger (T-105; replaces the block forecast of T-069):
 * each of the next 7 days with the open tasks the week packer gave it, as
 * chips (ink first), and a load bar against the capacity the packer filled it
 * to (`weekCapacities`). Pure, plus the SQL it reads.
 */
import { shiftDate } from "./carry";

/** Days the view shows: today and the six after it, as the ledger packs them. */
export const WEEK_VIEW_DAYS = 7;

/**
 * Ledger slots of open tasks from ?1 to ?2 (logical dates), with the task's
 * title and area colour, day by day, ink first.
 */
export const WEEK_LEDGER_SQL = `
  SELECT l.logical_date AS day, l.task_id, l.minutes, l.ink, t.title, t.area_id, a.color,
         t.planned_date, t.planned_by, t.finish_by, t.due_date, t.parent_id
  FROM ledger_slots AS l
  JOIN task_items AS t ON t.id = l.task_id
  LEFT JOIN area_items AS a ON a.id = t.area_id
  WHERE l.logical_date BETWEEN ?1 AND ?2 AND t.deleted_at IS NULL AND t.status = 'todo'
  ORDER BY l.logical_date, l.ink DESC, t.created_at, t.id`;

export interface WeekLedgerRow {
  day: string;
  task_id: string;
  minutes: number;
  ink: number;
  title: string;
  area_id: string | null;
  color: string | null;
  planned_date?: string | null;
  planned_by?: string | null;
  finish_by?: string | null;
  due_date?: string | null;
  parent_id?: string | null;
}

export interface WeekChip {
  taskId: string;
  title: string;
  minutes: number;
  /**
   * On an ink day (today or tomorrow), which the next run keeps as it is;
   * later days are pencil and re-flow. Not who placed it: a task you put on
   * a pencil day is still pencil here (its planned_by says it is yours).
   */
  ink: boolean;
  color: string | null;
  areaId?: string | null;
  finishBy?: string | null;
  dueDate?: string | null;
  /** A step of a split task: it keeps its order after the step before it. */
  parentId?: string | null;
}

export interface WeekViewDay {
  date: string;
  chips: WeekChip[];
  /** Minutes the ledger put on the day. */
  minutes: number;
  /** What the packer could put on the day; null until it is known. */
  capacityMin: number | null;
  /** minutes / capacity, 0 with no or unknown capacity; above 1 is over. */
  load: number;
}

/** The days from `today` on, each with its chips and its load against `capacities`. */
export function weekView(
  rows: readonly WeekLedgerRow[],
  today: string,
  capacities: ReadonlyMap<string, number>,
  days = WEEK_VIEW_DAYS,
): WeekViewDay[] {
  return Array.from({ length: days }, (_, index) => {
    const date = shiftDate(today, index);
    const chips = rows
      .filter((row) => row.day === date)
      .map((row) => ({
        taskId: row.task_id,
        title: row.title,
        minutes: row.minutes,
        ink: row.ink === 1,
        color: row.color,
        areaId: row.area_id,
        finishBy: row.finish_by ?? null,
        dueDate: row.due_date ?? null,
        parentId: row.parent_id ?? null,
      }));
    const minutes = chips.reduce((sum, chip) => sum + chip.minutes, 0);
    const capacityMin = capacities.get(date) ?? null;
    const load = capacityMin != null && capacityMin > 0 ? minutes / capacityMin : 0;
    return { date, chips, minutes, capacityMin, load };
  });
}

/**
 * "2 h 30 of 2 h 24": the bar's words; "Nothing packed" on an empty day, and
 * the minutes alone while the capacity is unknown.
 */
export function loadText(day: Pick<WeekViewDay, "minutes" | "capacityMin">): string {
  if (day.minutes === 0) return "Nothing packed";
  if (day.capacityMin == null) return hours(day.minutes);
  return `${hours(day.minutes)} of ${hours(day.capacityMin)}`;
}

function hours(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  if (h === 0) return `${m} min`;
  return m === 0 ? `${h} h` : `${h} h ${String(m).padStart(2, "0")}`;
}
