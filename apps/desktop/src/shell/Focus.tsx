import "../theme/pages/settings.css";

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { type CSSProperties, useEffect, useState } from "react";

import { addNextLane, laneCommand, toggleLane } from "../features/focus/lanes";
import { type LaneStatus, pausedNote, wallText } from "../features/focus/runPlan";
import { systemClock } from "../kernel/clock";
import { CantNow } from "./CantNow";
import { Button } from "./ui";

export interface FocusStatus {
  kind: "focus" | "break" | "long_break" | null;
  title: string;
  remaining_ms: number;
  planned_min: number;
  paused: boolean;
  in_row: number;
  block_id: string | null;
  /** Distracted (+1) taps on this session. */
  distractions: number;
  /** The run's lanes (T-084), in order; empty for a session with no task. */
  lanes?: LaneStatus[];
}

/**
 * A loader that applies only the newest answer: an older request that comes
 * back late (the status read before a session started) can't hide a newer one.
 */
export function newestOnly<T>(read: () => Promise<T>, apply: (value: T) => void): () => void {
  let asked = 0;
  return () => {
    const ticket = ++asked;
    void read().then((value) => {
      if (ticket === asked) apply(value);
    });
  };
}

/** The timer's state from Rust, counted down locally once a second between updates. */
export function useFocus(): FocusStatus | undefined {
  const [status, setStatus] = useState<FocusStatus>();

  useEffect(() => {
    let base: FocusStatus | undefined;
    let shownAt = 0;
    const load = newestOnly(
      () => invoke<FocusStatus>("focus_status"),
      (next) => {
        base = next;
        shownAt = performance.now();
        setStatus(next);
      },
    );
    load();
    const stops = [listen("focus-changed", load), listen("focus-tick", load)];
    // A session started while the listeners were still being set up sent its
    // event to nobody (F64-new): read the status again once they are.
    void Promise.all(stops).then(load, () => undefined);
    const second = setInterval(() => {
      if (!base || base.kind === null || base.paused) return;
      const remaining = Math.max(0, base.remaining_ms - (performance.now() - shownAt));
      setStatus({ ...base, remaining_ms: remaining });
    }, 1000);
    return () => {
      clearInterval(second);
      for (const stop of stops) void stop.then((unlisten) => unlisten());
    };
  }, []);

  return status;
}

export function clock(ms: number): string {
  const total = Math.ceil(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/**
 * Starts focus through the set-up sheet (plan §3.6a): any time, for any block
 * or none (spec §1 rule 7). The sheet asks what the session is for, applies
 * the area's kit and asks again during a long break or past the hard stop.
 */
export async function startFocus(blockId: string | null): Promise<void> {
  await invoke("focus_setup_open", { blockId });
}

/** What "Distracted (+1)" does (spec §1 rule 7). */
export const DISTRACTED_TIP = "Count an interruption; it shows on the Dashboard";

/** The Distracted button's label: the tap count once there is one. */
export const distractedLabel = (count: number) =>
  count > 0 ? `Distracted · ${count}` : "Distracted (+1)";

const control = (action: "pause" | "resume" | "stop" | "distracted") =>
  void invoke("focus_control", { action });

const quietly = (sent: Promise<unknown>) => void sent.catch(() => undefined);

/**
 * A run's lanes on Today (T-085), with the widget's controls: ▶/⏸, ✓ done,
 * untick to take a task out, + Add for the next Up next task, and the
 * "AI done?" reminder on a lane paused 20 min.
 */
export function LaneList({ lanes }: { lanes: LaneStatus[] }) {
  const [empty, setEmpty] = useState(false);
  const [cantNow, setCantNow] = useState<string | null>(null);
  return (
    <div className="focus-lanes">
      <ul aria-label="Tasks in this run">
        {lanes.map((lane) => {
          const note = pausedNote(lane);
          const classes = ["focus-lane", lane.running ? "running" : "", lane.done ? "done" : ""]
            .filter(Boolean)
            .join(" ");
          return (
            <li key={lane.id} className={classes}>
              {lane.done ? (
                <span className="focus-lane-mark" aria-label="done">
                  ✓
                </span>
              ) : (
                <button
                  type="button"
                  className="focus-lane-toggle"
                  aria-label={`${lane.running ? "Pause" : "Start"} ${lane.title}`}
                  title={lane.running ? "Pause" : "Start"}
                  onClick={() => quietly(toggleLane(lane))}
                >
                  {lane.running ? "⏸" : "▶"}
                </button>
              )}
              <span className="focus-lane-title">
                {lane.title}
                {lane.area && <small>{lane.area}</small>}
              </span>
              <span className="focus-lane-wall">{wallText(lane)}</span>
              {!lane.done && (
                <>
                  <button
                    type="button"
                    aria-label={`Done: ${lane.title}`}
                    title="Done"
                    onClick={() => quietly(laneCommand("lane_done", lane.id))}
                  >
                    ✓
                  </button>
                  <button
                    type="button"
                    aria-label={`Take ${lane.title} out of the run`}
                    title="Take out of the run"
                    onClick={() => quietly(laneCommand("lane_remove", lane.id))}
                  >
                    ✕
                  </button>
                  <button
                    type="button"
                    aria-label={`Can't do ${lane.title} now`}
                    title="Can't now"
                    onClick={() => setCantNow(cantNow === lane.id ? null : lane.id)}
                  >
                    …
                  </button>
                </>
              )}
              {cantNow === lane.id && <CantNow taskId={lane.id} onClose={() => setCantNow(null)} />}
              {note && (
                <p className="focus-lane-note">
                  {note}
                  <button type="button" onClick={() => quietly(toggleLane(lane))}>
                    ▶ Resume
                  </button>
                </p>
              )}
            </li>
          );
        })}
      </ul>
      <Button
        className="btn-ghost focus-lane-add"
        onClick={() =>
          quietly(addNextLane(lanes, systemClock.now()).then((added) => setEmpty(!added)))
        }
      >
        {empty ? "Nothing up next" : "+ Add"}
      </Button>
    </div>
  );
}

export function FocusPanel({ status }: { status: FocusStatus }) {
  if (status.kind === null) return null;
  const onBreak = status.kind !== "focus";
  const label = status.kind === "long_break" ? "Long break" : onBreak ? "Break" : "Focus";
  const plannedMs = status.planned_min * 60_000;
  const done = plannedMs > 0 ? Math.min(1, Math.max(0, 1 - status.remaining_ms / plannedMs)) : 0;
  const classes = ["panel", "focus-card", onBreak ? "break" : "", status.paused ? "paused" : ""]
    .filter(Boolean)
    .join(" ");
  return (
    <section className={classes} aria-label={`${label} timer`}>
      <div className="focus-card-top">
        <span className="focus-card-kind">
          <span className="focus-card-pulse" aria-hidden="true" />
          {label}
        </span>
        {status.in_row > 0 && !onBreak && (
          <span className="focus-card-session">Session {status.in_row + 1}</span>
        )}
      </div>
      {status.title && status.title !== label && <p className="focus-card-title">{status.title}</p>}
      <p className="focus-card-clock" aria-live="off">
        {clock(status.remaining_ms)}
        {status.paused && <span className="focus-card-paused"> · paused</span>}
      </p>
      <div
        className="focus-card-track"
        role="progressbar"
        aria-label={`${label} time used`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(done * 100)}
        style={{ "--done": `${done * 100}%` } as CSSProperties}
      >
        <span />
      </div>
      {!onBreak && status.lanes && status.lanes.length > 0 && <LaneList lanes={status.lanes} />}
      {onBreak && (
        <p className="focus-card-note">Stand up, drink water, look away from the screen.</p>
      )}
      <div className="focus-card-actions">
        {!onBreak &&
          (status.paused ? (
            <Button className="focus-card-main" onClick={() => control("resume")}>
              Resume
            </Button>
          ) : (
            <Button className="focus-card-main" onClick={() => control("pause")}>
              Pause
            </Button>
          ))}
        {!onBreak && (
          <Button onClick={() => control("distracted")} title={DISTRACTED_TIP}>
            {distractedLabel(status.distractions)}
          </Button>
        )}
        <Button className="btn-ghost" onClick={() => control("stop")}>
          {onBreak ? "End break" : "Stop"}
        </Button>
      </div>
    </section>
  );
}
