import { describe, expect, it } from "vitest";

import { forwardTag, leadIn, tagTask } from "./tag";

const AREAS = [
  { id: "jobhunt", name: "Job hunt" },
  { id: "coding", name: "Coding skills" },
  { id: "quran", name: "Quran" },
  { id: "joba", name: "Job A" },
];

describe("Forward words", () => {
  it.each([
    ["apply to Kifiya", { kind: "apply", lead: "kifiya" }],
    ["applied at Safaricom today", { kind: "apply", lead: "safaricom", done: true }],
    ["send application to Awash Bank", { kind: "apply", lead: "awash" }],
    ["apply to 5 companies", { kind: "apply" }],
    ["apply for the backend role", { kind: "apply" }],
    ["reach out to Abebe", { kind: "reach", lead: "abebe" }],
    ["message recruiter at Dashen", { kind: "reach", lead: "dashen" }],
    ["email recruiter", { kind: "reach" }],
    ["post on linkedin", { kind: "reach" }],
    ["follow up with Kifiya", { kind: "follow", lead: "kifiya" }],
    ["follow-up on Zemen application", { kind: "follow", lead: "zemen" }],
    ["interview prep", { kind: "prep" }],
    ["practice interview questions", { kind: "prep" }],
    ["mock interview with Sara", { kind: "prep" }],
    ["write STAR stories", { kind: "prep" }],
    ["learn rust traits", { kind: "learn" }],
    ["finish the react course", { kind: "learn" }],
    ["study system design", { kind: "learn" }],
    ["watch tutorial on sqlite", { kind: "learn" }],
  ])("%j", (title, expected) => {
    expect(forwardTag(title)).toEqual(expected);
  });

  it.each([
    "call mom",
    "start the report",
    "practice guitar",
    "message mom",
    "buy a star map",
    "Apply for passport at immigration",
    "telebirr application keeps crashing",
    "visa application",
    "apply sunscreen",
    "of course need milk",
  ])("%j is not Forward work", (title) => {
    expect(forwardTag(title)).toBeNull();
  });

  it("reads any apply word as an application once the line is in the job hunt", () => {
    expect(forwardTag("Kifiya application", true)).toEqual({ kind: "apply" });
    expect(tagTask({ title: "Kifiya application", area: "jobhunt" }, AREAS)).toMatchObject({
      forwardKind: "apply",
    });
  });

  it("takes the company after at before to", () => {
    expect(leadIn("reach out to Abebe at Kifiya")).toBe("kifiya");
    expect(leadIn("apply to the role")).toBeUndefined();
  });
});

describe("Tagging a captured task", () => {
  it("files shots under the job hunt and learning under coding, unless an area was said", () => {
    expect(tagTask({ title: "apply to Kifiya" }, AREAS)).toEqual({
      title: "apply to Kifiya",
      forwardKind: "apply",
      lead: "kifiya",
      area: "jobhunt",
      areaKnown: true,
    });
    expect(tagTask({ title: "rust course" }, AREAS)).toMatchObject({
      forwardKind: "learn",
      area: "coding",
    });
    expect(
      tagTask({ title: "apply to Kifiya", area: "joba", areaKnown: true }, AREAS),
    ).toMatchObject({ forwardKind: "apply", area: "joba" });
  });

  it("leaves learning words alone when another area is named", () => {
    expect(tagTask({ title: "study quran tafsir" }, AREAS)).toEqual({
      title: "study quran tafsir",
    });
    expect(tagTask({ title: "learn the policy", area: "joba" }, AREAS)).toEqual({
      title: "learn the policy",
      area: "joba",
    });
  });

  it("needs the area to exist to file it there", () => {
    expect(tagTask({ title: "apply to Kifiya" }, [])).toEqual({
      title: "apply to Kifiya",
      forwardKind: "apply",
      lead: "kifiya",
    });
  });
});
