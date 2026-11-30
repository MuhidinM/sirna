import { describe, expect, it } from "vitest";

import { forwardTag } from "../features/forward/tag";
import { echo, toOps } from "./ops";
import { parseCapture } from "./parse";

const nowMs = Date.parse("2026-11-30T10:00:00+03:00");
const areas = [
  { id: "jobhunt", name: "Job hunt" },
  { id: "coding", name: "Coding" },
];

describe("a shot already taken (#234)", () => {
  it("reads past-tense shots as done, and plans the rest", () => {
    expect(forwardTag("applied to Kifiya")).toEqual({ kind: "apply", lead: "kifiya", done: true });
    expect(forwardTag("I reached out to the recruiter at Safaricom")).toMatchObject({
      kind: "reach",
      lead: "safaricom",
      done: true,
    });
    expect(forwardTag("followed up with Awash")?.done).toBe(true);
    expect(forwardTag("apply to Kifiya")?.done).toBeUndefined();
    expect(forwardTag("follow up with Awash")?.done).toBeUndefined();
  });

  it("saves `applied to Kifiya` done now, so the bar counts it", () => {
    const parsed = parseCapture("applied to Kifiya", { nowMs, areas });
    expect(parsed).toMatchObject({ kind: "task", forwardKind: "apply", shotDone: true });
    let n = 0;
    const [op] = toOps(parsed, { nowMs, newId: () => `id${++n}` });
    expect(op).toMatchObject({
      op: "insert",
      table: "task_items",
      values: { status: "done", completed_at: nowMs, forward_kind: "apply", lead: "kifiya" },
    });
    expect(echo(parsed, nowMs, undefined, undefined, { areas })).toBe(
      "Logged · done · Job hunt · counts on Forward",
    );
  });
});
