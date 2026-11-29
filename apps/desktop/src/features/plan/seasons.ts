/**
 * Holidays (T-104, R-FWD-02; plan v3 "Things you didn't ask about" 7).
 *
 * Ethiopian public holidays, worked out for any year 1900-2099: the fixed
 * ones by the Ethiopian calendar (New Year and Meskel move a day in the
 * Gregorian year before a leap year, Timket in a leap year), Fasika (Orthodox
 * Easter: Julian Easter moved to the Gregorian calendar) and Siklet two days
 * before it. Eid al-Fitr, Eid al-Adha and Mawlid follow the moon, so they are
 * a table for 2026-2030; moon sighting can move each a day either way.
 *
 * Three days before one, Today asks once: "Genna on Thu: [Off] [Light]
 * [Work]". Off and Light write the day's mark (reason holiday); Work only
 * remembers that it asked. Pure.
 */
import { type Op } from "../../kernel/db";
import { weekdayName } from "../../capture/when";
import { shiftDate } from "./carry";
import { markOps } from "./daymark";

export interface Holiday {
  /** Gregorian, YYYY-MM-DD. */
  date: string;
  name: string;
  /** Set by the moon: it may land a day either side. */
  approx?: boolean;
}

const pad = (n: number) => String(n).padStart(2, "0");
const iso = (year: number, month: number, day: number) => `${year}-${pad(month)}-${pad(day)}`;
const isLeap = (year: number) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

/**
 * Orthodox Easter (Fasika) in the Gregorian calendar: Meeus's Julian Easter,
 * then the Julian calendar's 13-day lag (true from 1900 to 2099).
 */
export function fasika(year: number): string {
  const a = year % 4;
  const b = year % 7;
  const c = year % 19;
  const d = (19 * c + 15) % 30;
  const e = (2 * a + 4 * b - d + 34) % 7;
  const month = Math.floor((d + e + 114) / 31);
  const day = ((d + e + 114) % 31) + 1;
  return shiftDate(iso(year, month, day), 13);
}

/** Eid and Mawlid by the moon, 2026-2030 (expected dates; sighting may move them a day). */
const LUNAR: readonly Holiday[] = [
  { date: "2026-03-20", name: "Eid al-Fitr" },
  { date: "2026-05-27", name: "Eid al-Adha" },
  { date: "2026-08-26", name: "Mawlid" },
  { date: "2027-03-10", name: "Eid al-Fitr" },
  { date: "2027-05-17", name: "Eid al-Adha" },
  { date: "2027-08-15", name: "Mawlid" },
  { date: "2028-02-27", name: "Eid al-Fitr" },
  { date: "2028-05-05", name: "Eid al-Adha" },
  { date: "2028-08-04", name: "Mawlid" },
  { date: "2029-02-14", name: "Eid al-Fitr" },
  { date: "2029-04-24", name: "Eid al-Adha" },
  { date: "2029-07-24", name: "Mawlid" },
  { date: "2030-02-05", name: "Eid al-Fitr" },
  { date: "2030-04-14", name: "Eid al-Adha" },
  { date: "2030-07-13", name: "Mawlid" },
].map((holiday) => ({ ...holiday, approx: true }));

/** Every holiday in a Gregorian year, by date. */
export function holidaysIn(year: number): Holiday[] {
  // Meskerem 1 is 12 September in the Gregorian year before a leap year.
  const late = isLeap(year + 1) ? 1 : 0;
  const easter = fasika(year);
  const list: Holiday[] = [
    { date: iso(year, 1, 7), name: "Genna" },
    { date: iso(year, 1, isLeap(year) ? 20 : 19), name: "Timket" },
    { date: iso(year, 3, 2), name: "Adwa Victory Day" },
    { date: shiftDate(easter, -2), name: "Siklet" },
    { date: easter, name: "Fasika" },
    { date: iso(year, 5, 1), name: "Labour Day" },
    { date: iso(year, 5, 5), name: "Patriots' Day" },
    { date: iso(year, 5, 28), name: "Derg Downfall Day" },
    { date: iso(year, 9, 11 + late), name: "Enkutatash" },
    { date: iso(year, 9, 27 + late), name: "Meskel" },
    ...LUNAR.filter((holiday) => holiday.date.startsWith(`${year}-`)),
  ];
  return list.sort((x, y) => x.date.localeCompare(y.date));
}

/** Holidays from `from` to `to`, both included. */
export function holidaysBetween(from: string, to: string): Holiday[] {
  const out: Holiday[] = [];
  for (let year = Number(from.slice(0, 4)); year <= Number(to.slice(0, 4)); year += 1)
    out.push(...holidaysIn(year).filter((h) => h.date >= from && h.date <= to));
  return out;
}

/** Today asks this many days ahead at most. */
export const ASK_DAYS_AHEAD = 3;
/** Remembers the holiday dates already asked about. */
export const HOLIDAY_ASKED_KEY = "holiday.asked";

export interface HolidayAsk {
  date: string;
  /** "Genna", or "Eid al-Adha and Labour Day" when two fall on one day. */
  name: string;
  approx: boolean;
}

/**
 * The holiday to ask about today, once: one to three days ahead, not asked
 * before and with no mark for its day yet. Null when there is none.
 */
export function holidayAsk(
  today: string,
  asked: readonly string[],
  marked: readonly string[],
): HolidayAsk | null {
  const days = holidaysBetween(shiftDate(today, 1), shiftDate(today, ASK_DAYS_AHEAD));
  const first = days.find((h) => !asked.includes(h.date) && !marked.includes(h.date));
  if (!first) return null;
  const same = days.filter((h) => h.date === first.date);
  return {
    date: first.date,
    name: same.map((h) => h.name).join(" and "),
    approx: same.some((h) => h.approx === true),
  };
}

/** "Genna on Thu", or "Eid al-Fitr on Sun (by the moon, ±1 day)" when the moon decides. */
export function askText(ask: HolidayAsk): string {
  return `${ask.name} on ${weekdayName(ask.date)}${ask.approx ? " (by the moon, ±1 day)" : ""}`;
}

/** The asked dates from the setting; anything unreadable is none. */
export function readAskedDates(valueJson: string | null | undefined): string[] {
  try {
    const value: unknown = JSON.parse(valueJson ?? "[]");
    return Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

export type HolidayChoice = "off" | "light" | "work";

/** The writes for an answer: the day's mark for Off or Light, and the asked date (last 20 kept). */
export function answerOps(ask: HolidayAsk, choice: HolidayChoice, asked: readonly string[]): Op[] {
  const ops: Op[] = choice === "work" ? [] : markOps(ask.date, choice, "holiday");
  ops.push({
    op: "upsert",
    table: "core_settings",
    id: HOLIDAY_ASKED_KEY,
    values: {
      value_json: JSON.stringify([...asked.filter((d) => d !== ask.date), ask.date].slice(-20)),
    },
  });
  return ops;
}

/** Days with a mark already, from ?1 to ?2: those aren't asked about. */
export const MARKED_SQL = `SELECT logical_date FROM day_marks
  WHERE logical_date BETWEEN ?1 AND ?2 AND deleted_at IS NULL`;
