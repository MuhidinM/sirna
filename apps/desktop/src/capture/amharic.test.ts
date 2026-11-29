import { describe, expect, it } from "vitest";

import { createFakeClock } from "../kernel/clock";
import { readWhen } from "./when";

// Saturday 28 Nov 2026, 10:00 in Addis.
const clock = createFakeClock(Date.parse("2026-11-28T10:00:00+03:00"));
const nowMs = clock.now();
const read = (text: string) => readWhen(text, nowMs);

describe("Amharic day words, offline (T-091)", () => {
  it.each([
    ["ዛሬ ዶክተር ቀጠሮ", "2026-11-28", "ዶክተር ቀጠሮ"],
    ["ነገ ዶክተር ቀጠሮ", "2026-11-29", "ዶክተር ቀጠሮ"],
    ["ከነገ ወዲያ ዶክተር ቀጠሮ", "2026-11-30", "ዶክተር ቀጠሮ"],
    ["call abel ነገ", "2026-11-29", "call abel"],
    ["call abel zare", "2026-11-28", "call abel"],
    ["call abel nege", "2026-11-29", "call abel"],
  ])("%s → %s", (text, date, rest) => {
    expect(read(text)).toMatchObject({ date, rest });
  });

  it.each([
    // Saturday today: each day name is the next such day; ቅዳሜ is a week on.
    ["እሁድ", "2026-11-29"],
    ["ሰኞ", "2026-11-30"],
    ["ማክሰኞ", "2026-12-01"],
    ["ረቡዕ", "2026-12-02"],
    ["ሐሙስ", "2026-12-03"],
    ["ዓርብ", "2026-12-04"],
    ["ቅዳሜ", "2026-12-05"],
  ])("%s anywhere in the line", (day, date) => {
    expect(read(`${day} ዶክተር ቀጠሮ`)).toMatchObject({ date, rest: "ዶክተር ቀጠሮ" });
    expect(read(`ዶክተር ${day} ቀጠሮ`)).toMatchObject({ date, rest: "ዶክተር ቀጠሮ" });
  });

  it.each([
    ["segno", "2026-11-30"],
    ["sanyo", "2026-11-30"],
    ["maksegno", "2026-12-01"],
    ["irob", "2026-12-02"],
    ["hamus", "2026-12-03"],
    ["kidame", "2026-12-05"],
  ])("Latin %s, as an English weekday is read", (day, date) => {
    expect(read(`call abel ${day}`)).toMatchObject({ date, rest: "call abel" });
    expect(read(`call abel on ${day}`)).toMatchObject({ date });
  });

  it.each([
    ["ehud", "2026-11-29"],
    ["rob", "2026-12-02"],
    ["arb", "2026-12-04"],
  ])("Latin %s is also a name: a day only after on/next/this", (day, date) => {
    expect(read(`call abel on ${day}`)).toMatchObject({ date, rest: "call abel" });
    expect(read(`call abel next ${day}`)).toMatchObject({ date });
    expect(read(`call abel on ${day} morning`)).toMatchObject({ date, window: "morning" });
  });

  it.each([
    ["call rob", "rob"],
    ["PR reviewed by rob", "rob"],
    ["lunch with ehud", "ehud"],
    ["ping arb", "arb"],
  ])("%s keeps the name and gets no date", (text, name) => {
    const when = readWhen(text, nowMs, "western", { taskLine: true });
    expect(when.date).toBeUndefined();
    expect(when.rest).toContain(name);
  });

  it("call rob morning: this morning, not Wednesday's", () => {
    expect(readWhen("call rob morning", nowMs, "western", { taskLine: true })).toMatchObject({
      date: "2026-11-28",
      window: "morning",
      rest: "call rob",
    });
  });

  it("a Latin word mid-line stays text, as English weekdays do", () => {
    expect(read("rob a bank")).toEqual({ rest: "rob a bank" });
  });

  it.each([
    ["ነገ ጠዋት ስብሰባ", "2026-11-29", "morning"],
    ["ዛሬ ከሰዓት ስብሰባ", "2026-11-28", "afternoon"],
    ["ሰኞ ማታ ስብሰባ", "2026-11-30", "evening"],
    ["ነገ ምሽት ስብሰባ", "2026-11-29", "evening"],
  ])("%s: a part of the day", (text, date, window) => {
    expect(read(text)).toMatchObject({ date, window, rest: "ስብሰባ" });
  });

  it("a time you gave wins over the part of the day", () => {
    const when = read("ነገ ጠዋት at 9am ስብሰባ");
    expect(when).toMatchObject({ date: "2026-11-29", minutes: 9 * 60 });
    expect(when.window).toBeUndefined();
  });

  it("other Amharic words are left alone", () => {
    expect(read("ዶክተር ቀጠሮ")).toEqual({ rest: "ዶክተር ቀጠሮ" });
  });
});
