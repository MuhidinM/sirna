import { describe, expect, it } from "vitest";

import { MAX_BUTTONS, popupView } from "./view";

describe("the important-notice pop-up", () => {
  it("shows the notice's title, text and buttons, in order", () => {
    const view = popupView({
      title: "Call bank · 10:00",
      body: "Sirna reminder",
      buttons: [
        { label: "Done", action: "done" },
        { label: "Snooze 10 min", action: "snooze" },
      ],
    });
    expect(view).toEqual({
      title: "Call bank · 10:00",
      body: "Sirna reminder",
      buttons: [
        { label: "Done", action: "done" },
        { label: "Snooze 10 min", action: "snooze" },
      ],
    });
  });

  it("gives a notice with no buttons an OK that only closes it", () => {
    const view = popupView({ title: "Asr · 15:34", body: "Time for salah.", buttons: [] });
    expect(view?.buttons).toEqual([{ label: "OK", action: null }]);
  });

  it("keeps at most five buttons, like a toast, and skips empty ones", () => {
    const buttons = Array.from({ length: 7 }, (_, n) => ({ label: `B${n}`, action: `b${n}` }));
    const view = popupView({
      title: "x",
      body: "",
      buttons: [{ label: " ", action: "blank" }, ...buttons],
    });
    expect(view?.buttons).toHaveLength(MAX_BUTTONS);
    expect(view?.buttons[0]).toEqual({ label: "B0", action: "b0" });
  });

  it("names Sirna when the title is empty, and shows nothing once answered", () => {
    expect(popupView({ title: " ", body: "b", buttons: [] })?.title).toBe("Sirna");
    expect(popupView(null)).toBeNull();
  });
});
