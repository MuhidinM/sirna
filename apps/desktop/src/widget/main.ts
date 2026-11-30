// The desktop mini widget (plan §3.16). Plain TypeScript, like the capture
// box, to keep the one webview it costs small. It shows the next run, Up next
// and the timer, and Open brings up the main window. While a run is on, its
// lanes stand in for Up next with ▶/⏸, ✓, untick and + Add (T-085).
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

import "@fontsource-variable/bricolage-grotesque";
import "../theme/tokens.css";
import "./widget.css";
import { systemClock } from "../kernel/clock";
import { query } from "../kernel/db";
import { addNextLane, laneCommand, toggleLane } from "../features/focus/lanes";
import { todayParams } from "../features/tasks/today";
import { type BarRow, shotsParams, shotsSql } from "../features/forward/forward";
import { applyTheme, cachedTheme } from "../theme/theme";
import {
  type DayStatusRow,
  dayStatusSql,
  readDayStatus,
  targetRuns,
} from "../features/plan/daymark";
import { RUNS_TODAY_SQL, runsTodayParams } from "../features/plan/openToday";
import { OFFER_ROWS, proposeRun, RUN_MIN } from "../features/focus/runPlan";
import { type UpNextRow, upNextParams, upNextSql } from "../features/tasks/upNext";
import {
  dayButton,
  NOTE_SQL,
  timerSummary,
  type WidgetFocus,
  type WidgetLane,
  type WidgetOpenDay,
  widgetView,
} from "./view";

// In a plain browser during development, stand in for Tauri before this page
// calls it (src/dev/tauriPreview.ts). Removed from production builds.
if (import.meta.env.DEV && !("__TAURI_INTERNALS__" in window))
  await import("../dev/tauriPreview").then((preview) => preview.install());

applyTheme(cachedTheme());

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;
const now = $("widget-now");
const timer = $("widget-timer");
const ring = document.getElementById("widget-ring") as SVGCircleElement | null;
const clockText = $("widget-clock");
const label = $("widget-label");
const top = $<HTMLOListElement>("widget-top");
const lanesBox = $("widget-lanes");
const laneList = $<HTMLOListElement>("widget-lane-list");
const add = $<HTMLButtonElement>("widget-add");
const note = $("widget-note");
const noteTitle = $("widget-note-title");
const noteLines = $<HTMLUListElement>("widget-note-lines");
const dayBox = $<HTMLButtonElement>("widget-day");
const barsBox = $("widget-bars");
const finishBox = $("widget-finish");
const RING = 2 * Math.PI * 19;

let pinned: { title: string | null; body: string } | null = null;
let focus: WidgetFocus | null = null;
let focusAt = 0;
let bars: BarRow[] = [];
let openDay: WidgetOpenDay | null = null;

function draw(): void {
  const nowMs = systemClock.now();
  const counting = focus && focus.kind !== null && !focus.paused;
  const shown =
    focus && counting
      ? { ...focus, remaining_ms: Math.max(0, focus.remaining_ms - (performance.now() - focusAt)) }
      : focus;
  const view = widgetView({
    focus: shown,
    note: pinned,
    nowMs,
    bars,
    open: openDay,
  });
  if (now) {
    now.textContent = view.now;
    // Colour only: cream for the next run.
    now.dataset.state = view.now.startsWith("Next") ? "next" : "idle";
    // The next run is a button: one click starts it (the tray's Start run).
    const startable = now.dataset.state === "next";
    now.tabIndex = startable ? 0 : -1;
    now.setAttribute("role", startable ? "button" : "status");
    now.title = startable ? "Start this run" : "";
  }
  if (timer) {
    timer.hidden = view.timer === null;
    timer.classList.toggle("paused", view.timer?.paused === true);
    timer.setAttribute("aria-label", timerSummary(view));
  }
  if (view.timer) {
    if (clockText) clockText.textContent = view.timer.clock;
    if (label)
      label.textContent = view.timer.paused ? `${view.timer.label} · paused` : view.timer.label;
    if (ring) {
      ring.style.strokeDasharray = String(RING);
      ring.style.strokeDashoffset = String(RING * (1 - view.timer.fraction));
    }
  }
  drawLists(view);
  if (barsBox) {
    barsBox.hidden = view.bars === "";
    barsBox.textContent = view.bars;
  }
  if (finishBox) {
    finishBox.hidden = view.finish === "";
    finishBox.textContent = view.finish;
  }
}

/** Lists are rebuilt only when they change, so a screen reader keeps its place. */
let lastLists = "";
function drawLists(view: ReturnType<typeof widgetView>): void {
  const key = JSON.stringify([view.top, view.lanes, view.note]);
  if (key === lastLists) return;
  lastLists = key;
  if (lanesBox) lanesBox.hidden = view.lanes === null;
  if (top) top.hidden = view.lanes !== null;
  if (view.lanes) laneList?.replaceChildren(...view.lanes.map(laneRow));
  if (top) {
    top.replaceChildren(
      ...(view.top.length
        ? view.top.map((task) => {
            const item = document.createElement("li");
            item.append(Object.assign(document.createElement("span"), { textContent: task.title }));
            if (!task.done)
              item.append(button("▶", "run-task", task.id, `Start a run of ${task.title}`));
            if (task.done) {
              item.className = "done";
              const done = document.createElement("span");
              done.className = "visually-hidden";
              done.textContent = ", done";
              item.append(done);
            }
            return item;
          })
        : [
            Object.assign(document.createElement("li"), {
              className: "empty",
              textContent: openDay ? "Nothing up next." : "",
            }),
          ]),
    );
  }
  if (note) note.hidden = view.note === null;
  if (view.note) {
    if (noteTitle) noteTitle.textContent = view.note.title;
    noteLines?.replaceChildren(
      ...view.note.lines.map((line) =>
        Object.assign(document.createElement("li"), { textContent: line }),
      ),
    );
  }
}

const button = (text: string, action: string, id: string, label: string) => {
  const element = document.createElement("button");
  element.type = "button";
  element.textContent = text;
  element.dataset.action = action;
  element.dataset.id = id;
  element.title = label;
  element.setAttribute("aria-label", label);
  return element;
};

/** One lane: ▶/⏸, title and area, wall minutes, ✓, ✕ and … (Can't now); the reminder under it. */
function laneRow(lane: WidgetLane): HTMLLIElement {
  const item = document.createElement("li");
  item.className = ["widget-lane", lane.running ? "running" : "", lane.done ? "done" : ""]
    .filter(Boolean)
    .join(" ");
  const title = document.createElement("span");
  title.className = "widget-lane-title";
  title.textContent = lane.title;
  if (lane.area) {
    const area = document.createElement("small");
    area.textContent = lane.area;
    title.append(area);
  }
  const wall = Object.assign(document.createElement("span"), {
    className: "widget-lane-wall",
    textContent: lane.wall,
  });
  if (lane.done) {
    const mark = Object.assign(document.createElement("span"), { textContent: "✓" });
    mark.setAttribute("aria-label", "done");
    item.append(mark, title, wall);
    return item;
  }
  const toggle = lane.running
    ? button("⏸", "pause", lane.id, `Pause ${lane.title}`)
    : button("▶", "start", lane.id, `Start ${lane.title}`);
  toggle.className = "widget-lane-toggle";
  toggle.dataset.running = String(lane.running);
  item.append(
    toggle,
    title,
    wall,
    button("✓", "done", lane.id, `Done: ${lane.title}`),
    button("✕", "remove", lane.id, `Take ${lane.title} out of the run`),
    // Can't now (T-100): its menu opens in the main window.
    button("…", "cant-now", lane.id, `Can't do ${lane.title} now`),
  );
  if (lane.note) {
    const note = Object.assign(document.createElement("p"), {
      className: "widget-lane-note",
      textContent: lane.note,
    });
    note.append(button("▶ Resume", "start", lane.id, `Resume ${lane.title}`));
    item.append(note);
  }
  return item;
}

laneList?.addEventListener("click", (event) => {
  const target = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-action]");
  const id = target?.dataset.id;
  if (!target || !id) return;
  const action = target.dataset.action;
  const sent =
    action === "cant-now"
      ? invoke("open_cant_now", { taskId: id })
      : action === "start" || action === "pause"
        ? toggleLane({ id, running: action === "pause" })
        : laneCommand(action === "done" ? "lane_done" : "lane_remove", id);
  void sent.catch(() => undefined);
});

add?.addEventListener("click", () => {
  add.disabled = true;
  void addNextLane(focus?.lanes ?? [], systemClock.now())
    .then((added) => {
      add.textContent = added ? "+ Add" : "Nothing up next";
    })
    .catch(() => undefined)
    .finally(() => {
      add.disabled = false;
    });
});

async function loadData(): Promise<void> {
  const nowMs = systemClock.now();
  const [date, dayStart] = todayParams(nowMs);
  const [notes, day, forward, next, runs] = await Promise.all([
    query<{ title: string | null; body: string }>(NOTE_SQL),
    query<DayStatusRow>(dayStatusSql, [date]),
    query<BarRow>(shotsSql, shotsParams(nowMs)),
    query<UpNextRow>(upNextSql, upNextParams(nowMs, OFFER_ROWS)),
    query<{ n: number }>(RUNS_TODAY_SQL, runsTodayParams(dayStart)),
  ]);
  const status = readDayStatus(date, day[0]);
  drawDay(dayButton(status));
  pinned = notes[0] ?? null;
  bars = forward;
  // The next run, Up next and the finish line (T-099). Up next's proposal
  // here leaves out the anchor cut; the run sheet and tray apply it.
  const picked = new Set(proposeRun(next, RUN_MIN));
  openDay = {
    proposal: next.filter((task) => picked.has(task.id)),
    upNext: next,
    runs: runs[0]?.n ?? 0,
    target: targetRuns(status),
  };
  draw();
}

/** Call off the day (one tap, reason Other) or Resume day. */
function drawDay(shown: ReturnType<typeof dayButton>): void {
  if (!dayBox) return;
  dayBox.hidden = shown === null;
  if (!shown) return;
  dayBox.textContent = shown.label;
  dayBox.dataset.action = shown.action;
}

dayBox?.addEventListener("click", () => {
  dayBox.disabled = true;
  const command = dayBox.dataset.action === "resume" ? "day_resume" : "day_call_off";
  void invoke(command)
    .catch(() => undefined)
    .finally(() => {
      dayBox.disabled = false;
    });
});

async function loadFocus(): Promise<void> {
  focus = await invoke<WidgetFocus>("focus_status");
  focusAt = performance.now();
  draw();
}

const quietly = (work: () => Promise<void>) => () => void work().catch(() => undefined);

$("widget-open")?.addEventListener("click", () => void invoke("open_main"));
void listen("data-changed", quietly(loadData));
void listen("focus-changed", quietly(loadFocus));
void listen("focus-tick", quietly(loadFocus));
// The theme or accent changed in the main window.
window.addEventListener("storage", () => {
  applyTheme(cachedTheme());
});
quietly(loadData)();
quietly(loadFocus)();
// The clock each second; Now and the day (after 03:00) each minute.
setInterval(draw, 1000);
setInterval(quietly(loadData), 60_000);

// The next run line starts it; Enter or Space too when it has focus.
const startNext = () => {
  if (now?.dataset.state !== "next") return;
  void invoke("run_start_next").catch(() => undefined);
};
now?.addEventListener("click", startNext);
now?.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  event.preventDefault();
  startNext();
});

// ▶ on an Up next task: a run of that one task.
top?.addEventListener("click", (event) => {
  const target = (event.target as HTMLElement).closest<HTMLButtonElement>(
    "button[data-action='run-task']",
  );
  const id = target?.dataset.id;
  if (id) void invoke("run_start_task", { taskId: id }).catch(() => undefined);
});
