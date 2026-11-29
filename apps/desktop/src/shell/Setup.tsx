import "../theme/pages/plan-routine.css";

import { invoke } from "@tauri-apps/api/core";
import { type FormEvent, useEffect, useRef, useState } from "react";

import { systemClock } from "../kernel/clock";
import { logicalDate } from "../kernel/dates";
import { query, transact } from "../kernel/db";
import { ulid } from "../kernel/ulid";
import { DEFAULT_ANSWERS, type SetupAnswers } from "../features/plan/routine";
import {
  GOOD_HOURS,
  newOpenJob,
  type OpenJob,
  openJobProblem,
  openSetupOps,
  type OpenSetupChoices,
} from "../features/plan/setup";
import { DEFAULT_GOOD_HOURS } from "../features/plan/ledger";
import { switchToOpen } from "../features/plan/open";
import { PUSH_MODES, type PushMode, pushModeFrom } from "../features/settings/settings";
import { openDeps } from "./OpenDays";
import { IconPlus } from "./icons";
import { Button } from "./ui";

const CITIES = [
  { city: "addis", label: "Addis Ababa" },
  { city: "adama", label: "Adama" },
] as const;

type City = (typeof CITIES)[number]["city"];

/**
 * Setup on one screen (T-098, ADR 0013): your day, how long a good day is,
 * your jobs by name, where you pray and how hard Sirna pushes. Jobs have no
 * hours: days are open, and work comes from Up next. Start saves and runs the
 * switch to open days (once). Routine → Start over shows the same screen.
 */
export function Setup({ onDone }: { onDone: () => void }) {
  const [wake, setWake] = useState(DEFAULT_ANSWERS.wake);
  const [review, setReview] = useState(DEFAULT_ANSWERS.review);
  const [goodHours, setGoodHours] = useState<number>(DEFAULT_GOOD_HOURS);
  const [jobs, setJobs] = useState<OpenJob[]>([]);
  const [city, setCity] = useState<City>("addis");
  const [pushMode, setPushMode] = useState<PushMode>("strict");
  const [startWithWindows, setStartWithWindows] = useState(true);
  // Every area id ever used (deleted ones too), and the job areas saved now.
  const [takenIds, setTakenIds] = useState<string[]>([]);
  const [savedJobIds, setSavedJobIds] = useState<string[]>([]);
  const [activeAreas, setActiveAreas] = useState<string[]>([]);
  const [previous, setPrevious] = useState<Partial<SetupAnswers>>();
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  // After a remove, the button that had focus is gone: the first of these that exists gets it.
  const focusNext = useRef<string[]>(undefined);

  useEffect(() => {
    const selectors = focusNext.current;
    if (!selectors) return;
    focusNext.current = undefined;
    for (const selector of selectors) {
      const target = document.querySelector<HTMLElement>(selector);
      if (target) {
        target.focus();
        break;
      }
    }
  }, [jobs]);

  // Running setup again starts from what is saved now.
  useEffect(() => {
    // StrictMode runs this twice in dev; only the last run may set state.
    let cancelled = false;
    void Promise.all([
      query<{ key: string; value_json: string }>(
        "SELECT key, value_json FROM core_settings WHERE key IN ('day.wake', 'day.review', 'day.good_hours', 'prayer.city', 'push.mode', 'setup.answers')",
      ),
      query<{
        id: string;
        name: string;
        kind: string;
        active: number;
        report_daily: number;
        deleted_at: number | null;
      }>("SELECT id, name, kind, active, report_daily, deleted_at FROM area_items ORDER BY rowid"),
      invoke<boolean>("autostart_status").catch(() => true),
    ]).then(([settings, areaRows, autostart]) => {
      if (cancelled) return;
      const value = (key: string): unknown => {
        const row = settings.find((setting) => setting.key === key);
        try {
          return row ? (JSON.parse(row.value_json) as unknown) : undefined;
        } catch {
          return undefined;
        }
      };
      const text = (key: string) =>
        typeof value(key) === "string" ? (value(key) as string) : undefined;
      const live = areaRows.filter((area) => area.deleted_at === null);
      const jobRows = live.filter((area) => area.kind === "work" && area.active === 1);
      setTakenIds(areaRows.map((area) => area.id));
      setSavedJobIds(live.filter((area) => area.kind === "work").map((area) => area.id));
      setActiveAreas(live.filter((area) => area.active === 1).map((area) => area.id));
      setJobs(
        jobRows.map((area) => ({
          areaId: area.id,
          name: area.name,
          reportDaily: area.report_daily === 1,
        })),
      );
      setWake(text("day.wake") ?? DEFAULT_ANSWERS.wake);
      setReview(text("day.review") ?? DEFAULT_ANSWERS.review);
      const hours = value("day.good_hours");
      if (typeof hours === "number" && (GOOD_HOURS as readonly number[]).includes(hours))
        setGoodHours(hours);
      if (text("prayer.city")?.toLowerCase() === "adama") setCity("adama");
      setPushMode(pushModeFrom(value("push.mode")));
      const answers = value("setup.answers");
      if (answers && typeof answers === "object") setPrevious(answers as Partial<SetupAnswers>);
      setStartWithWindows(autostart);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const updateJob = (index: number, change: Partial<OpenJob>) =>
    setJobs((current) => current.map((job, i) => (i === index ? { ...job, ...change } : job)));

  const addJob = () =>
    setJobs((current) => [
      ...current,
      newOpenJob(
        [...takenIds, ...current.map((job) => job.areaId)],
        current.map((job) => job.name),
      ),
    ]);

  // A saved job only switches off: its history, pay and tasks stay.
  const removeJob = (index: number) => {
    const after = jobs[index + 1];
    const before = jobs[index - 1];
    focusNext.current = [
      ...[after, before].flatMap((job) => (job ? [`[data-job-name="${job.areaId}"]`] : [])),
      "[data-add-job]",
    ];
    setJobs((current) => current.filter((_, i) => i !== index));
  };

  async function save() {
    const problem = openJobProblem(jobs);
    if (problem) {
      setError(problem);
      return;
    }
    setSaving(true);
    setError(undefined);
    try {
      const choices: OpenSetupChoices = {
        wake,
        review,
        goodHours,
        jobs,
        city,
        pushMode,
        previous,
        activeAreas,
      };
      const existing = await query<{ id: string }>(
        "SELECT id FROM routine_blocks WHERE deleted_at IS NULL",
      );
      // Today's generated blocks follow the old routine; drop them so Today replans.
      const nowMs = systemClock.now();
      const generated = await query<{ id: string }>(
        "SELECT id FROM day_blocks WHERE logical_date = ? AND deleted_at IS NULL AND source IN ('template', 'generator') AND user_edited_at IS NULL AND start_at > ? AND NOT EXISTS (SELECT 1 FROM focus_sessions f WHERE f.block_id = day_blocks.id)",
        [logicalDate(nowMs), nowMs],
      );
      await transact(
        "user",
        [
          ...openSetupOps(
            choices,
            existing.map((row) => row.id),
            savedJobIds,
            takenIds,
            () => ulid(),
          ),
          ...generated.map((row) => ({
            op: "delete" as const,
            table: "day_blocks" as const,
            id: row.id,
          })),
        ],
        "setup",
      );
      // Days are open from today (a no-op when they were already).
      await switchToOpen(openDeps, systemClock.now());
      await invoke("autostart_set", { enabled: startWithWindows });
      onDone();
    } catch (problem) {
      setError(String(problem));
      setSaving(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!saving) void save();
  }

  return (
    <main className="setup su-page">
      <form className="canvas su-canvas" aria-labelledby="su-title" onSubmit={submit}>
        <header className="su-head">
          <h1 id="su-title" className="page-title">
            Set up <span className="soft">your days</span>
          </h1>
          <p className="meta">
            One screen. Days are open: no job hours, work runs from Up next. You can change all of
            this later.
          </p>
        </header>

        <section aria-labelledby="day" className="su-section">
          <h2 id="day">Your day</h2>
          <div className="su-times">
            <label className="su-time">
              <span>Wake</span>
              <input type="time" value={wake} onChange={(e) => setWake(e.target.value)} />
            </label>
            <label className="su-time">
              <span>Night review</span>
              <input type="time" value={review} onChange={(e) => setReview(e.target.value)} />
            </label>
          </div>
          <fieldset className="su-choice">
            <legend>A good day is this many hours of focus</legend>
            {GOOD_HOURS.map((hours) => (
              <label key={hours} className={goodHours === hours ? "su-tile on" : "su-tile"}>
                <input
                  type="radio"
                  name="good-hours"
                  checked={goodHours === hours}
                  onChange={() => setGoodHours(hours)}
                />
                <span className="su-tile-big">{hours} h</span>
              </label>
            ))}
          </fieldset>
        </section>

        <section aria-labelledby="jobs" className="su-section">
          <h2 id="jobs">Your jobs</h2>
          <p className="meta">
            Names only. Pay per focused hour comes from the time you put into each job&apos;s tasks.
          </p>
          <div className="su-jobs">
            {jobs.map((job, index) => (
              <div className="card job su-job" key={job.areaId}>
                <div className="su-job-head">
                  <label className="su-job-name">
                    <input
                      aria-label="Job name"
                      data-job-name={job.areaId}
                      value={job.name}
                      onChange={(e) => updateJob(index, { name: e.target.value })}
                    />
                  </label>
                  <button
                    type="button"
                    className="link-btn su-remove"
                    aria-label={`Remove ${job.name || "this job"}`}
                    onClick={() => removeJob(index)}
                  >
                    Remove
                  </button>
                </div>
                <label className="su-field">
                  <input
                    type="checkbox"
                    checked={job.reportDaily}
                    onChange={(e) => updateJob(index, { reportDaily: e.target.checked })}
                  />
                  <span>Report daily: every workday moves it forward</span>
                </label>
              </div>
            ))}
          </div>
          <Button className="su-add" data-add-job onClick={addJob}>
            <IconPlus size={16} /> Add a job
          </Button>
        </section>

        <section aria-labelledby="more" className="su-section">
          <h2 id="more">Prayer and pushes</h2>
          <fieldset className="su-choice">
            <legend>Prayer times for</legend>
            {CITIES.map((option) => (
              <label key={option.city} className={city === option.city ? "su-tile on" : "su-tile"}>
                <input
                  type="radio"
                  name="city"
                  checked={city === option.city}
                  onChange={() => setCity(option.city)}
                />
                <span>{option.label}</span>
              </label>
            ))}
          </fieldset>
          <fieldset className="su-choice">
            <legend>Pushes</legend>
            {PUSH_MODES.map((option) => (
              <label
                key={option.mode}
                className={pushMode === option.mode ? "su-tile on" : "su-tile"}
              >
                <input
                  type="radio"
                  name="push"
                  checked={pushMode === option.mode}
                  onChange={() => setPushMode(option.mode)}
                />
                <span>{option.label}</span>
              </label>
            ))}
          </fieldset>
          <label className={startWithWindows ? "su-tile su-wide on" : "su-tile su-wide"}>
            <input
              type="checkbox"
              checked={startWithWindows}
              onChange={(e) => setStartWithWindows(e.target.checked)}
            />
            Start Sirna with Windows (it waits in the tray)
          </label>
        </section>

        {error && (
          <p role="alert" className="error">
            Couldn&apos;t save: {error}
          </p>
        )}

        <footer className="su-foot">
          <span className="spacer" />
          <Button primary type="submit" disabled={saving}>
            {saving ? "Saving…" : "Start"}
          </Button>
        </footer>
      </form>
    </main>
  );
}
