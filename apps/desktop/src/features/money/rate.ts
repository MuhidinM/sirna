/**
 * Birr per hour for each job (T-073; proposal 2.7): pay received this month
 * ÷ that job's hours, so a third job can be weighed. Before the switch to open
 * days hours come from the days Sirna planned (a day the app never opened has
 * no blocks); from it on, from your focused minutes in runs (#200). Pure.
 */
import { type Santim, SANTIM_PER_BIRR } from "../../kernel/money";
import { SESSION_DAY_SQL } from "../focus/share";
import { convert, newConversion, type Rates, rowCurrencySql } from "./currency";
import { realFlowSql } from "./flow";

/**
 * The open-days day (`plan.open_since`) as a parameter: before it, hours are
 * the job's blocks; from it on, the job's focused minutes in runs (ADR 0013).
 * Before the switch every day is a block day.
 */
export const NOT_OPEN = "9999-12-31";
export const openParam = (openSince: string | null | undefined): string => openSince ?? NOT_OPEN;

/**
 * Minutes of each job between ?1 and ?2, up to now (?3). Days before ?4 (the
 * switch to open days, `openParam`) count the job's blocks, skipped or moved
 * ones left out; days from ?4 on count its shared focus minutes
 * (v_focus_share, dated by SESSION_DAY_SQL as JOB_SHARE_MINUTES_SQL in focus/share.ts).
 */
export const JOB_MINUTES_SQL = `
  SELECT area_id, name, CAST(ROUND(SUM(minutes)) AS INTEGER) AS minutes FROM (
    SELECT b.area_id, a.name, (MIN(b.end_at, ?3) - b.start_at) / 60000 AS minutes
    FROM day_blocks b
    JOIN area_items a ON a.id = b.area_id AND a.kind = 'work'
    WHERE b.deleted_at IS NULL AND b.status NOT IN ('skipped', 'moved')
      AND b.logical_date >= ?1 AND b.logical_date <= ?2 AND b.start_at < ?3
      AND b.logical_date < ?4
    UNION ALL
    SELECT s.area_id, a.name, s.minutes
    FROM v_focus_share AS s
    JOIN area_items a ON a.id = s.area_id AND a.kind = 'work'
    WHERE ${SESSION_DAY_SQL} >= MAX(?1, ?4)
      AND ${SESSION_DAY_SQL} <= ?2
      AND s.started_at < ?3)
  GROUP BY area_id`;

/**
 * How an hour is named for the days `from`–`to`: a worked (block) hour before
 * the switch, a focused one after, and just an hour for a range that holds the
 * switch (block hours before it, focused ones from it).
 */
export function hourWord(openSince: string | null | undefined, from: string, to: string): string {
  if (!openSince || to < openSince) return "hour worked";
  return from >= openSince ? "focused hour" : "hour";
}

/** Pay received per job and currency between ?1 and ?2. */
export const JOB_PAY_SQL = `
  SELECT m.area_id, sum(m.amount_minor) AS minor, ${rowCurrencySql("m")} AS currency
  FROM money_txns m LEFT JOIN money_accounts acc ON acc.id = m.account
  WHERE m.deleted_at IS NULL AND ${realFlowSql("m")} AND m.amount_minor > 0
    AND m.area_id IS NOT NULL AND m.local_date >= ?1 AND m.local_date <= ?2
  GROUP BY m.area_id, ${rowCurrencySql("m")}`;

export interface JobRate {
  areaId: string;
  name: string;
  pay: Santim;
  minutes: number;
  /** Rounded down to whole birr; null with no hours or no pay yet. */
  perHour: Santim | null;
}

/** Pay in another currency counts at its rate (none without one). */
export function jobRates(
  minutes: { area_id: string; name: string; minutes: number }[],
  pay: { area_id: string; minor: number; currency?: string | null }[],
  rates: Rates = {},
): JobRate[] {
  const conversion = newConversion();
  return minutes
    .map((row) => {
      const paid = pay
        .filter((p) => p.area_id === row.area_id)
        .reduce((sum, p) => sum + (convert(conversion, rates, p.minor, p.currency) ?? 0), 0);
      const perHour =
        row.minutes > 0 && paid > 0
          ? Math.floor((paid * 60) / row.minutes / SANTIM_PER_BIRR) * SANTIM_PER_BIRR
          : null;
      return { areaId: row.area_id, name: row.name, pay: paid, minutes: row.minutes, perHour };
    })
    .sort((a, b) => (b.perHour ?? -1) - (a.perHour ?? -1) || a.name.localeCompare(b.name));
}
