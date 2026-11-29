import { describe, expect, it } from "vitest";

import {
  checkCap,
  cleanSecret,
  DEFAULT_CAP_MIN,
  pushModeFrom,
  readSettings,
  SECRETS,
  settingsOps,
} from "./settings";

describe("readSettings", () => {
  it("uses the defaults when nothing is stored", () => {
    expect(readSettings([])).toEqual({
      capMin: DEFAULT_CAP_MIN,
      dnd: true,
      theme: "night",
      pushMode: "strict",
    });
  });

  it("reads stored values", () => {
    expect(
      readSettings([
        { key: "focus.daily_cap_min", value_json: "180" },
        { key: "focus.dnd", value_json: '"off"' },
        { key: "ui.theme", value_json: '"forest"' },
        { key: "push.mode", value_json: '"gentle"' },
      ]),
    ).toEqual({ capMin: 180, dnd: false, theme: "forest", pushMode: "gentle" });
    // The old light and dark choices read as Night.
    expect(readSettings([{ key: "ui.theme", value_json: '"light"' }]).theme).toBe("night");
  });

  it("ignores broken values", () => {
    expect(
      readSettings([
        { key: "focus.daily_cap_min", value_json: "nope" },
        { key: "ui.theme", value_json: null },
      ]),
    ).toEqual({ capMin: DEFAULT_CAP_MIN, dnd: true, theme: "night", pushMode: "strict" });
  });
});

describe("pushModeFrom", () => {
  it("reads the three modes and treats anything else as strict", () => {
    expect(pushModeFrom("strict")).toBe("strict");
    expect(pushModeFrom("gentle")).toBe("gentle");
    expect(pushModeFrom("off")).toBe("off");
    expect(pushModeFrom("loud")).toBe("strict");
    expect(pushModeFrom(undefined)).toBe("strict");
  });
});

describe("checkCap", () => {
  it("accepts whole minutes in range", () => {
    expect(checkCap(" 300 ")).toEqual({ minutes: 300 });
  });

  it.each(["", "10", "721", "2.5", "abc", "-60"])("rejects %j", (text) => {
    expect(checkCap(text)).toHaveProperty("error");
  });
});

describe("settingsOps", () => {
  it("writes JSON the Rust side reads", () => {
    const ops = settingsOps({ capMin: 200, dnd: false, theme: "forest", pushMode: "off" });
    expect(ops).toEqual([
      {
        op: "upsert",
        table: "core_settings",
        id: "focus.daily_cap_min",
        values: { value_json: "200" },
      },
      { op: "upsert", table: "core_settings", id: "focus.dnd", values: { value_json: '"off"' } },
      { op: "upsert", table: "core_settings", id: "ui.theme", values: { value_json: '"forest"' } },
      { op: "upsert", table: "core_settings", id: "push.mode", values: { value_json: '"off"' } },
    ]);
  });
});

describe("secrets", () => {
  it("only names the secrets Rust allows", () => {
    expect(SECRETS.map((secret) => secret.name)).toEqual(["gemini_api_key", "ical_url"]);
  });

  it("trims pasted values", () => {
    expect(cleanSecret("  AIza-key \n")).toBe("AIza-key");
  });
});
