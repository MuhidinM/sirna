import { describe, expect, it } from "vitest";

import { openTestDb } from "../../test/sqlite";
import { nodeConn } from "../../dev/conn";
import { dbTx } from "../../dev/commands";
import {
  answerOps,
  askText,
  fasika,
  HOLIDAY_ASKED_KEY,
  holidayAsk,
  holidaysIn,
  MARKED_SQL,
  readAskedDates,
} from "./seasons";

const on = (year: number, name: string) => holidaysIn(year).find((h) => h.name === name)?.date;

describe("holiday dates", () => {
  it("Fasika by the algorithm (Julian Easter, 13 days on)", () => {
    expect(fasika(2026)).toBe("2026-04-12");
    expect(fasika(2027)).toBe("2027-05-02");
    expect(fasika(2028)).toBe("2028-04-16");
    expect(fasika(2029)).toBe("2029-04-08");
    expect(fasika(2030)).toBe("2030-04-28");
    expect(on(2027, "Siklet")).toBe("2027-04-30");
  });

  it("the fixed Ethiopian holidays, with the leap-year shifts", () => {
    expect(on(2027, "Genna")).toBe("2027-01-07");
    expect(on(2027, "Timket")).toBe("2027-01-19");
    expect(on(2028, "Timket")).toBe("2028-01-20");
    expect(on(2026, "Enkutatash")).toBe("2026-09-11");
    expect(on(2027, "Enkutatash")).toBe("2027-09-12");
    expect(on(2027, "Meskel")).toBe("2027-09-28");
    expect(on(2028, "Meskel")).toBe("2028-09-27");
    expect(on(2029, "Adwa Victory Day")).toBe("2029-03-02");
    expect(on(2030, "Derg Downfall Day")).toBe("2030-05-28");
  });

  it("Eid and Mawlid every year 2026-2030, marked as by the moon", () => {
    for (let year = 2026; year <= 2030; year += 1)
      for (const name of ["Eid al-Fitr", "Eid al-Adha", "Mawlid"]) {
        const found = holidaysIn(year).find((h) => h.name === name);
        expect(found?.approx, `${name} ${year}`).toBe(true);
      }
    expect(holidaysIn(2026).length).toBe(13);
  });
});

describe("the 3-days-before ask", () => {
  it("asks 1 to 3 days ahead, once", () => {
    // Genna is Thu 7 Jan 2027.
    expect(holidayAsk("2027-01-03", [], [])).toBeNull();
    const ask = holidayAsk("2027-01-04", [], []);
    expect(ask).toEqual({ date: "2027-01-07", name: "Genna", approx: false });
    expect(ask && askText(ask)).toBe("Genna on Thu");
    expect(holidayAsk("2027-01-06", [], [])?.date).toBe("2027-01-07");
    expect(holidayAsk("2027-01-04", ["2027-01-07"], [])).toBeNull();
    expect(holidayAsk("2027-01-04", [], ["2027-01-07"])).toBeNull();
    expect(holidayAsk("2027-01-07", [], [])).toBeNull();
  });

  it("names two holidays on one day together and says the moon may move it", () => {
    // 2028-05-05: Eid al-Adha and Patriots' Day.
    const ask = holidayAsk("2028-05-03", [], []);
    expect(ask).toEqual({
      date: "2028-05-05",
      name: "Patriots' Day and Eid al-Adha",
      approx: true,
    });
    expect(ask && askText(ask)).toBe("Patriots' Day and Eid al-Adha on Fri (by the moon, ±1 day)");
  });

  it("Off and Light mark the day; Work only remembers; none asks again", () => {
    const c = nodeConn(openTestDb());
    const asked = () =>
      readAskedDates(
        (
          c.all("SELECT value_json FROM core_settings WHERE key = ?", [HOLIDAY_ASKED_KEY])[0] as
            { value_json: string } | undefined
        )?.value_json,
      );
    const marked = (today: string) =>
      (c.all(MARKED_SQL, [today, "2099-01-01"]) as { logical_date: string }[]).map(
        (row) => row.logical_date,
      );
    const now = Date.parse("2027-01-04T09:00:00+03:00");

    const genna = holidayAsk("2027-01-04", asked(), marked("2027-01-04"));
    if (!genna) throw new Error("no ask");
    dbTx(c, { actor: "user", ops: answerOps(genna, "off", asked()) }, now);
    expect(c.all("SELECT mode, reason FROM day_marks WHERE logical_date = '2027-01-07'")).toEqual([
      { mode: "off", reason: "holiday" },
    ]);
    expect(holidayAsk("2027-01-05", asked(), marked("2027-01-05"))).toBeNull();

    const timket = holidayAsk("2027-01-17", asked(), marked("2027-01-17"));
    expect(timket?.name).toBe("Timket");
    if (!timket) throw new Error("no ask");
    dbTx(c, { actor: "user", ops: answerOps(timket, "work", asked()) }, now);
    expect(marked("2027-01-17")).not.toContain("2027-01-19");
    expect(asked()).toEqual(["2027-01-07", "2027-01-19"]);
    expect(holidayAsk("2027-01-18", asked(), marked("2027-01-18"))).toBeNull();
  });

  it("an unreadable asked setting is none", () => {
    expect(readAskedDates("{oops")).toEqual([]);
    expect(readAskedDates('{"a":1}')).toEqual([]);
  });
});
