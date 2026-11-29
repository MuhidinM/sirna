// The focus set-up sheet (plan §3.6a). Plain TypeScript, like the capture box,
// so it opens fast. Everything is pre-filled from the area's kit: a normal
// start is one key (Enter). Ticks never block the start. Opened with no
// block, it proposes a run of Up next tasks (T-087): Enter starts it, Up/Down
// and Space change the ticks, + Add takes the next task, "Just 10 min" starts
// small. A block, an area, Just focus or Other… stay one pick away in "For".
import { invoke } from "@tauri-apps/api/core";

import "@fontsource-variable/bricolage-grotesque";
import { endsLine, type RunInfo, STARTER_MIN } from "../features/focus/runPlan";
import { systemClock } from "../kernel/clock";
import { applyTheme, cachedTheme } from "../theme/theme";
import "../theme/tokens.css";
import "./setup.css";
import {
  actionsLine,
  addRow,
  choices,
  confirmText,
  defaultChoice,
  enterStarts,
  type Kit,
  moveRow,
  OTHER,
  rowMeta,
  RUN,
  runArea,
  runName,
  type RunRow,
  runRows,
  type SetupInfo,
  startProblem,
  type Target,
  targetOf,
  tickedIds,
  visibleChecklist,
} from "./sheet";

// In a plain browser during development, stand in for Tauri before this page
// calls it (src/dev/tauriPreview.ts). Removed from production builds.
if (import.meta.env.DEV && !("__TAURI_INTERNALS__" in window))
  await import("../dev/tauriPreview").then((preview) => preview.install());

// The sheet follows the Night/Forest choice, like every other window.
applyTheme(cachedTheme());

const form = document.querySelector<HTMLFormElement>("#setup");
const title = document.querySelector<HTMLElement>("#setup-title");
const minutes = document.querySelector<HTMLElement>("#setup-minutes");
const intent = document.querySelector<HTMLInputElement>("#setup-intent");
const forWhat = document.querySelector<HTMLSelectElement>("#setup-for");
const other = document.querySelector<HTMLInputElement>("#setup-other");
const checklist = document.querySelector<HTMLUListElement>("#setup-checklist");
const actions = document.querySelector<HTMLElement>("#setup-actions");
const notes = document.querySelector<HTMLUListElement>("#setup-notes");
const message = document.querySelector<HTMLElement>("#setup-message");
const runBox = document.querySelector<HTMLElement>("#setup-run");
const runEnds = document.querySelector<HTMLElement>("#setup-run-ends");
const runList = document.querySelector<HTMLUListElement>("#setup-run-rows");
const runAdd = document.querySelector<HTMLButtonElement>("#setup-run-add");
const starter = document.querySelector<HTMLButtonElement>("#setup-run-starter");
const keys = document.querySelector<HTMLElement>("#setup-keys");

const close = () => invoke("close_window");
let force = false;
let busy = false;
/** The "For" choice; undefined until the list is filled (then Rust uses the block it opened for). */
let chosen: string | undefined;
/** The run proposal (opened with no block and Up next has tasks), and its rows. */
let run: RunInfo | undefined;
let rows: RunRow[] = [];
/** Whether Do not disturb is on hand; it follows any session, kit or not. */
let dndOn = false;

const loadInfo = (target?: Target) => invoke<SetupInfo>("setup_info", { target: target ?? null });

const KEYS = "Enter to start · Esc to cancel";
const RUN_KEYS = "Enter to start · ↑↓ and Space to tick · Esc to cancel";

/** The run's rows, ticks, name and end. Keeps keyboard focus on the same row. */
function renderRun(focusIndex?: number) {
  if (!run) return;
  if (title) title.textContent = runName(rows);
  if (minutes) minutes.textContent = `${run.minutes} min`;
  if (runEnds) runEnds.textContent = endsLine(run);
  if (runAdd) runAdd.disabled = rows.length >= run.tasks.length;
  runList?.replaceChildren(
    ...rows.map((row, index) => {
      const item = document.createElement("li");
      item.className = row.ticked ? "" : "off";
      const label = document.createElement("label");
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = row.ticked;
      box.dataset.index = String(index);
      box.addEventListener("change", () => {
        rows = rows.map((r, i) => (i === index ? { ...r, ticked: box.checked } : r));
        if (message) message.textContent = "";
        renderRun(index);
        void showRunKit();
      });
      const name = Object.assign(document.createElement("span"), {
        className: "setup-run-title",
        textContent: row.task.title,
      });
      const meta = Object.assign(document.createElement("span"), {
        className: "setup-run-meta",
        textContent: rowMeta(row.task),
      });
      label.append(box, name, meta);
      item.append(label);
      return item;
    }),
  );
  if (focusIndex !== undefined) focusRow(focusIndex);
}

function focusRow(index: number) {
  runList?.querySelector<HTMLInputElement>(`input[data-index="${index}"]`)?.focus();
}

/** Run mode shows the rows; the other choices hide them. */
function showRun(on: boolean) {
  if (runBox) runBox.hidden = !on;
  if (keys) keys.textContent = on ? RUN_KEYS : KEYS;
  if (on) renderRun();
}

/**
 * The kit a run will apply, as setup_start applies it: the kit of the one
 * area every ticked task shares, or none (no checklist, notes or actions).
 */
async function showRunKit() {
  const area = runArea(rows);
  if (!area) {
    renderKit({ open: [], minimize: [], checklist: [] }, [], dndOn);
    return;
  }
  try {
    const info = await loadInfo({ areaId: area });
    if (chosen !== RUN || runArea(rows) !== area) return; // the ticks or the choice moved on
    renderKit(info.kit, info.notes, info.dnd);
  } catch (error) {
    if (message) message.textContent = `Couldn't load the kit: ${String(error)}`;
  }
}

/** Fills the "For" list once and picks the default: the block asked for, the block now, or Just focus. */
function fillChoices(info: SetupInfo): string {
  const now = systemClock.now();
  const value = defaultChoice(info, now, run !== undefined);
  if (!forWhat) return value;
  const groups = new Map<string, HTMLOptGroupElement>();
  forWhat.replaceChildren();
  for (const choice of choices(info, now, run !== undefined)) {
    const option = new Option(choice.label, choice.value);
    if (choice.group) {
      let group = groups.get(choice.group);
      if (!group) {
        group = document.createElement("optgroup");
        group.label = choice.group;
        groups.set(choice.group, group);
        forWhat.append(group);
      }
      group.append(option);
    } else {
      forWhat.append(option);
    }
  }
  forWhat.value = value;
  return value;
}

/** A new "For" choice: the title, minutes, kit and notes follow it. */
async function choose(value: string) {
  chosen = value;
  force = false;
  if (message) message.textContent = "";
  const isOther = value === OTHER;
  if (other) other.hidden = !isOther;
  showRun(value === RUN);
  if (value === RUN) return showRunKit();
  try {
    const info = await loadInfo(targetOf(value, other?.value));
    if (chosen !== value) return; // a newer choice won
    render(info);
    if (isOther && title) title.textContent = other?.value.trim() || "Other";
  } catch (error) {
    if (message) message.textContent = `Couldn't load the kit: ${String(error)}`;
  }
  if (isOther) other?.focus();
}

function render(info: SetupInfo) {
  if (title) title.textContent = info.title;
  if (minutes) minutes.textContent = `${info.minutes} min`;
  dndOn = info.dnd;
  renderKit(info.kit, info.notes, info.dnd);
}

/** The kit's checklist, cheat notes and actions line. */
function renderKit(kit: Kit, lines: readonly string[], dnd: boolean) {
  if (checklist) {
    checklist.replaceChildren(
      ...visibleChecklist(kit, dnd).map((text, index) => {
        const item = document.createElement("li");
        const label = document.createElement("label");
        const box = document.createElement("input");
        box.type = "checkbox";
        box.id = `tick-${index}`;
        label.append(box, ` ${text}`);
        item.append(label);
        return item;
      }),
    );
  }
  if (notes) {
    // Plain text on purpose: the sheet stays small (the Notes page renders Markdown).
    notes.replaceChildren(
      ...lines.map((line) => {
        const item = document.createElement("li");
        item.textContent = line;
        return item;
      }),
    );
  }
  if (actions) actions.textContent = actionsLine(kit, dnd);
}

/** Starts the ticked tasks as a run: `minutes` long, or the proposal's length. */
async function startRun(length?: number) {
  if (busy || !run) return;
  const taskIds = tickedIds(rows);
  if (taskIds.length === 0) {
    if (message) message.textContent = "Tick at least one task, or + Add one.";
    return;
  }
  busy = true;
  try {
    const result = await invoke<string>("setup_start", {
      intent: intent?.value ?? "",
      force,
      target: null,
      run: { taskIds, minutes: length ?? run.minutes },
    });
    answer(result);
  } catch (error) {
    if (message) message.textContent = `Couldn't start: ${String(error)}`;
  } finally {
    busy = false;
  }
}

/** The second tap past the hard stop or in a long break, or "already". */
function answer(result: string) {
  const ask = confirmText(result);
  if (ask) {
    // The second Enter is the deliberate second tap.
    force = true;
    if (message) message.textContent = ask;
  } else if (result === "already") {
    if (message) message.textContent = "A session is already running.";
  }
}

async function start() {
  if (chosen === RUN) return startRun();
  if (busy) return;
  const problem = chosen ? startProblem(chosen, other?.value ?? "") : undefined;
  if (problem) {
    if (message) message.textContent = problem;
    other?.focus();
    return;
  }
  busy = true;
  try {
    const result = await invoke<string>("setup_start", {
      intent: intent?.value ?? "",
      force,
      target: chosen ? targetOf(chosen, other?.value) : null,
    });
    answer(result);
  } catch (error) {
    if (message) message.textContent = `Couldn't start: ${String(error)}`;
  } finally {
    busy = false;
  }
}

forWhat?.addEventListener("change", () => void choose(forWhat.value));

// Enter on the closed For list starts too (a select never submits the form).
forWhat?.addEventListener("keydown", (event) => {
  if (!enterStarts(event)) return;
  event.preventDefault();
  void start();
});

other?.addEventListener("input", () => {
  if (title) title.textContent = other.value.trim() || "Other";
  if (message) message.textContent = "";
});

form?.addEventListener("submit", (event) => {
  event.preventDefault();
  void start();
});

// The rows: Up/Down move, Space ticks (a checkbox's own key), Enter starts.
runList?.addEventListener("keydown", (event) => {
  const index = Number((event.target as HTMLElement).dataset.index ?? -1);
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    focusRow(moveRow(index, event.key, rows.length));
  } else if (enterStarts(event)) {
    event.preventDefault();
    void startRun();
  }
});

runAdd?.addEventListener("click", () => {
  if (!run) return;
  rows = addRow(rows, run);
  renderRun(rows.length - 1);
  void showRunKit();
});

starter?.addEventListener(
  "click",
  () => void startRun(Math.min(STARTER_MIN, run?.minutes ?? STARTER_MIN)),
);

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") void close();
  // A held Enter must not become the second tap past the hard stop or a long
  // break: auto-repeats never submit.
  if (event.key === "Enter" && event.repeat) event.preventDefault();
});

/** The run proposal, when the sheet was opened with no block and Up next has tasks. */
async function loadRun(info: SetupInfo): Promise<void> {
  if (info.block_id) return;
  try {
    const proposal = await invoke<RunInfo>("run_info");
    if (proposal.tasks.length === 0) return;
    run = proposal;
    rows = runRows(proposal);
  } catch {
    // No proposal: the sheet works as before.
  }
}

void loadInfo()
  .then(async (info) => {
    render(info);
    await loadRun(info);
    const value = fillChoices(info);
    // Opened with no block: a run, else the block now. Asked for a block: it.
    if (value !== (info.block_id ? `block:${info.block_id}` : undefined)) await choose(value);
    else chosen = value;
  })
  .catch((error: unknown) => {
    if (message) message.textContent = `Couldn't load the kit: ${String(error)}`;
  })
  .finally(() => {
    // Moves keyboard focus into the page (see capture_ready in commands.rs):
    // the first row of a run, else the intent.
    void invoke("capture_ready").then(() => {
      if (chosen === RUN && rows.length > 0) focusRow(0);
      else intent?.focus();
    });
  });
