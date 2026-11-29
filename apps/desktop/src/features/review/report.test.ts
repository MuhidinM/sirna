import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openTestDb } from "../../test/sqlite";
import { REPORT } from "../ai/touchpoints";
import fixture from "./fixtures/open_loops.sql?raw";
import {
  AREAS_ON_DAY_SQL,
  jobReport,
  nothingTomorrow,
  REPORT_DONE_SQL,
  REPORT_JOBS_SQL,
  REPORT_NEXT_SQL,
  REPORT_PROGRESS_SQL,
  type ReportJob,
  type ReportTask,
  reportText,
} from "./report";

// Wednesday 11 Nov 2026, 21:30 in Addis Ababa.
const NOW = Date.parse("2026-11-11T21:30:00+03:00");
const DAY_START = Date.parse("2026-11-11T03:00:00+03:00");
const TODAY = "2026-11-11";
const TOMORROW = "2026-11-12";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

const JOB_A: ReportJob = { id: "joba", name: "Job A" };
const JOB_B: ReportJob = { id: "jobb", name: "Job B" };

describe("the job report draft", () => {
  it("builds Done today, In progress and Next from today's work and the ledger", () => {
    const db = openTestDb();
    db.exec(fixture);
    db.exec(`
      UPDATE task_items SET completed_at = ${NOW - 3600_000} WHERE id = 'c';
      INSERT INTO task_items (id, title, status, area_id, created_at, updated_at) VALUES
        ('n1', 'Release notes', 'todo', 'joba', 20, 0),
        ('n2', 'Payroll report', 'todo', 'jobb', 21, 0);
      INSERT INTO ledger_slots (task_id, logical_date, minutes, ink, computed_at) VALUES
        ('n1', '${TOMORROW}', 30, 1, ${NOW}),
        ('a', '${TOMORROW}', 30, 1, ${NOW}),
        ('n2', '2026-11-13', 60, 0, ${NOW}),
        ('n1', '${TODAY}', 30, 1, ${NOW});`);
    const jobs = db.prepare(REPORT_JOBS_SQL).all() as unknown as ReportJob[];
    expect(jobs.map((job) => job.id)).toEqual(["joba", "jobb"]);
    const done = db.prepare(REPORT_DONE_SQL).all(DAY_START) as unknown as ReportTask[];
    const progress = db.prepare(REPORT_PROGRESS_SQL).all(DAY_START) as unknown as ReportTask[];
    const next = db.prepare(REPORT_NEXT_SQL).all(TODAY) as unknown as ReportTask[];
    // Yesterday's run (g) is not today's progress; the login bug in progress isn't Next too.
    expect(jobReport(JOB_A, done, progress, next).lines).toEqual([
      "Done today: Done in its lane",
      "In progress: Login bug",
      "Next: Release notes",
    ]);
    expect(jobReport(JOB_B, done, progress, next).lines).toEqual([
      "Done today: nothing finished",
      "In progress: Invoice export",
      "Next: Payroll report",
    ]);
    const areas = new Set(
      (db.prepare(AREAS_ON_DAY_SQL).all(TOMORROW) as { area_id: string }[]).map((r) => r.area_id),
    );
    expect(nothingTomorrow(JOB_A, areas, true)).toBeNull();
    expect(nothingTomorrow(JOB_B, areas, true)).toBe(
      "Nothing planned for Job B tomorrow. Anything to report on?",
    );
    // Not a workday tomorrow: nothing to ask.
    expect(nothingTomorrow(JOB_B, areas, false)).toBeNull();
  });

  it("names four tasks a line and counts the rest", () => {
    const done = ["A", "B", "C", "D", "E", "F"].map((title) => ({
      id: title,
      title,
      area_id: "joba",
    }));
    const report = jobReport(JOB_A, done, [], []);
    expect(report.lines[0]).toBe("Done today: A; B; C; D (+2 more)");
    expect(reportText(report.lines)).toBe(
      "Done today: A; B; C; D (+2 more)\nIn progress: nothing open\nNext: nothing planned yet",
    );
  });
});

describe("the REPORT touchpoint", () => {
  const facts = {
    job: "Job A",
    lines: ["Done today: Login bug", "In progress: Invoice export", "Next: Release notes"],
  };

  it("sends only the job and its 3 lines", () => {
    expect(REPORT.facts(facts)).toBe(
      "job: Job A\nDone today: Login bug\nIn progress: Invoice export\nNext: Release notes",
    );
  });

  it("takes a polish that keeps to the facts", () => {
    expect(
      REPORT.ground(
        {
          lines: [
            "Done today: fixed the Login bug.",
            "In progress: the Invoice export.",
            "Next: Release notes.",
          ],
        },
        facts,
      ),
    ).toBeNull();
  });

  it("refuses new numbers, new names or a missing line", () => {
    expect(
      REPORT.ground(
        { lines: ["Done today: fixed 3 bugs.", "In progress: invoice export.", "Next: notes."] },
        facts,
      ),
    ).toBe("numbers not in the facts: 3");
    expect(
      REPORT.ground(
        {
          lines: [
            "Done today: fixed the login bug with Abebe.",
            "In progress: invoice export.",
            "Next: release notes.",
          ],
        },
        facts,
      ),
    ).toBe("names not in the facts: Abebe");
    expect(REPORT.ground({ lines: ["Done today: login bug."] }, facts)).toBe("1 lines, not 3");
  });
});
