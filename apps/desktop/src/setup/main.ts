// The focus set-up sheet (plan §3.6a). Plain TypeScript, like the capture box,
// so it opens fast. Everything is pre-filled from the area's kit: a normal
// start is one key (Enter). Ticks never block the start. Opened with no
// block, it proposes a run of Up next tasks (T-087): Enter starts it, Up/Down
// and Space change the ticks, + Add takes the next task, "Just 10 min" starts
// small. A block, an area, Just focus or Other… stay one pick away in "For".
// A pending check-out (T-088) shows on top: [All done] [Some…] [None]. Opened
// from the toast's Some…, the sheet is only the check-out: tick what got
// finished, fix the big task's time left, Enter saves.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

import "@fontsource-variable/bricolage-grotesque";
import {
  type CheckoutInfo,
  checkoutAnswer,
  type CheckoutRow,
  checkoutRows,
  type CheckoutSheet,
  LEFT_CHIPS,
  leftFor,
  leftRowId,
  leftText,
  pendingLine,
  previousLeft,
} from "../features/focus/checkout";
import { endsLine, type RunInfo, STARTER_MIN } from "../features/focus/runPlan";
import { systemClock } from "../kernel/clock";
import { applyTheme, cachedTheme } from "../theme/theme";
import "../theme/tokens.css";
import "./setup.css";
import {
  actionsLine,
  addable,
  addRowById,
  choices,
  confirmText,
  defaultChoice,
  enterStarts,
  type Kit,
  liveRows,
  moveRow,
  OTHER,
  rowMeta,
  RUN,
  runArea,
  runName,
  type RunRow,
  runRows,
  type SetupInfo,
  shiftRow,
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
const runAdd = document.querySelector<HTMLSelectElement>("#setup-run-add");
const starter = document.querySelector<HTMLButtonElement>("#setup-run-starter");
const keys = document.querySelector<HTMLElement>("#setup-keys");
const startButton = document.querySelector<HTMLButtonElement>(".setup-start");
const checkoutBox = document.querySelector<HTMLElement>("#setup-checkout");
const checkoutLine = document.querySelector<HTMLElement>("#setup-checkout-line");
const checkoutAsk = document.querySelector<HTMLElement>("#setup-checkout-ask");
const checkoutList = document.querySelector<HTMLUListElement>("#setup-checkout-rows");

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
/** The check-out shown on top (the pending one), or the one the sheet is for. */
let checkout: CheckoutInfo | undefined;
/** The sheet shows only the check-out (Some…). */
let checkoutMode = false;
/** Opened from the toast or Today for the check-out: it closes after saving. */
let openedForCheckout = false;
let outRows: CheckoutRow[] = [];

const loadInfo = (target?: Target) => invoke<SetupInfo>("setup_info", { target: target ?? null });

const KEYS = "Enter to start · Esc to cancel";
const RUN_KEYS = "Enter to start · ↑↓ and Space to tick · Esc to cancel";
const CHECKOUT_KEYS = "Enter to save · ↑↓ and Space to tick · Esc to close";

/** The check-out card on top, or the whole sheet in check-out mode. */
function showCheckout(focusIndex?: number) {
  if (!checkoutBox) return;
  checkoutBox.hidden = checkout === undefined;
  form?.classList.toggle("checkout-only", checkoutMode && checkout !== undefined);
  if (!checkout) return;
  if (checkoutLine)
    checkoutLine.textContent = checkoutMode
      ? `${pendingLine(checkout)}. Tick what got finished.`
      : `${pendingLine(checkout)}. What got finished?`;
  if (checkoutAsk) checkoutAsk.hidden = checkoutMode;
  if (checkoutList) checkoutList.hidden = !checkoutMode;
  if (!checkoutMode) return;
  if (title) title.textContent = "What got finished?";
  if (minutes) minutes.textContent = "";
  if (keys) keys.textContent = CHECKOUT_KEYS;
  if (startButton) startButton.textContent = "Save";
  renderCheckout(focusIndex);
}

/** One row per open task: its tick, the big task's time left and chips, a next step. */
function renderCheckout(focusIndex?: number) {
  if (!checkoutList) return;
  const leftId = leftRowId(outRows);
  checkoutList.replaceChildren(
    ...outRows.map((row, index) => {
      const item = document.createElement("li");
      item.className = row.done ? "done" : "";
      const label = document.createElement("label");
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = row.done;
      box.dataset.index = String(index);
      box.addEventListener("change", () => {
        outRows = outRows.map((r, i) => (i === index ? { ...r, done: box.checked } : r));
        renderCheckout(index);
      });
      const name = Object.assign(document.createElement("span"), {
        className: "setup-run-title",
        textContent: row.task.title,
      });
      const meta = Object.assign(document.createElement("span"), {
        className: "setup-run-meta",
        textContent: `${row.task.effort_min} min this run`,
      });
      label.append(box, name, meta);
      item.append(label);
      if (row.task.id === leftId) item.append(leftLine(row, index));
      if (!row.done) {
        const step = Object.assign(document.createElement("input"), {
          className: "setup-field setup-step",
          type: "text",
          spellcheck: false,
          placeholder: "Next step (optional)",
          value: row.nextStep,
        });
        step.setAttribute("aria-label", `Next step for ${row.task.title}`);
        step.addEventListener("input", () => {
          outRows = outRows.map((r, i) => (i === index ? { ...r, nextStep: step.value } : r));
        });
        item.append(step);
      }
      return item;
    }),
  );
  if (focusIndex !== undefined)
    checkoutList.querySelector<HTMLInputElement>(`input[data-index="${focusIndex}"]`)?.focus();
}

/** "~1 h 40 min left" and the chips −half · auto · same · +50%. */
function leftLine(row: CheckoutRow, index: number): HTMLElement {
  const line = document.createElement("div");
  line.className = "setup-left";
  const previous = previousLeft(row.task);
  const value = Object.assign(document.createElement("span"), {
    className: "setup-left-value",
    textContent: leftText(leftFor(row.chip, previous, row.task.effort_min)),
  });
  line.append(value);
  for (const { chip, label } of LEFT_CHIPS) {
    const button = Object.assign(document.createElement("button"), {
      type: "button",
      className: "setup-chip",
      textContent: label,
    });
    button.setAttribute("aria-pressed", String(row.chip === chip));
    button.addEventListener("click", () => {
      outRows = outRows.map((r, i) => (i === index ? { ...r, chip } : r));
      renderCheckout();
      checkoutList
        ?.querySelectorAll<HTMLButtonElement>(".setup-chip")
        [LEFT_CHIPS.findIndex((c) => c.chip === chip)]?.focus();
    });
    line.append(button);
  }
  return line;
}

/** Saves an answer; the sheet closes (opened for it) or shows the run again. */
async function answerCheckout(answer: "all" | "none" | "some") {
  if (busy || !checkout) return;
  busy = true;
  try {
    const sent = answer === "some" ? checkoutAnswer(outRows) : { answer, tasks: null };
    await invoke("checkout_answer", {
      sessionId: checkout.session_id,
      answer: sent.answer,
      tasks: sent.tasks,
    });
    if (openedForCheckout) {
      await close();
      return;
    }
    if (checkoutMode) {
      // Back to the run sheet as it opens.
      location.reload();
      return;
    }
    checkout = undefined;
    showCheckout();
  } catch (error) {
    if (message) message.textContent = `Couldn't save the check-out: ${String(error)}`;
  } finally {
    busy = false;
  }
}

/** Some…: the sheet becomes the check-out. */
function someCheckout() {
  if (!checkout) return;
  checkoutMode = true;
  outRows = checkoutRows(checkout);
  showCheckout(0);
}

/** The run's rows, ticks, name and end. Keeps keyboard focus on the same row. */
function renderRun(focusIndex?: number) {
  if (!run) return;
  if (title) title.textContent = runName(rows);
  if (minutes) minutes.textContent = `${run.minutes} min`;
  if (runEnds) runEnds.textContent = endsLine(run);
  if (runAdd) {
    // "Add a task…": any Up next task not on the sheet (#248), not only the next one.
    const left = addable(rows, run);
    const head = Object.assign(document.createElement("option"), {
      value: "",
      textContent: left.length > 0 ? "+ Add a task…" : "Nothing left to add",
    });
    runAdd.replaceChildren(
      head,
      ...left.map((task) =>
        Object.assign(document.createElement("option"), {
          value: task.id,
          textContent: task.title,
        }),
      ),
    );
    runAdd.value = "";
    runAdd.disabled = left.length === 0;
  }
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
      item.append(
        label,
        orderButton("↑", `Move ${row.task.title} up`, index, -1, index === 0),
        orderButton("↓", `Move ${row.task.title} down`, index, 1, index === rows.length - 1),
        cantNowButton(row.task.id, row.task.title),
      );
      return item;
    }),
  );
  if (focusIndex !== undefined) focusRow(focusIndex);
}

/** ↑ or ↓ on a row (#248): the first ticked row starts first. */
function orderButton(
  text: string,
  label: string,
  index: number,
  by: -1 | 1,
  disabled: boolean,
): HTMLButtonElement {
  const button = Object.assign(document.createElement("button"), {
    type: "button",
    className: "setup-run-cant",
    textContent: text,
    disabled,
  });
  button.setAttribute("aria-label", label);
  button.addEventListener("click", () => {
    rows = shiftRow(rows, index, by);
    renderRun(index + by);
  });
  return button;
}

/**
 * Can't now (T-100) on a proposed task: its menu opens in the main window.
 * The row stays until an exit is applied there (see refreshRun): Cancel or
 * Escape leaves the run as it was.
 */
function cantNowButton(taskId: string, taskTitle: string): HTMLButtonElement {
  const button = Object.assign(document.createElement("button"), {
    type: "button",
    className: "setup-run-cant",
    textContent: "Can't now",
  });
  button.setAttribute("aria-label", `Can't do ${taskTitle} now`);
  button.addEventListener("click", () => {
    void invoke("open_cant_now", { taskId }).catch((error: unknown) => {
      if (message) message.textContent = `Couldn't open Can't now: ${String(error)}`;
    });
  });
  return button;
}

/**
 * Tasks changed elsewhere (a Can't now applied in the main window): Up next
 * is read again, and a row whose task left it goes. The ticks stay.
 */
async function refreshRun(): Promise<void> {
  if (!run || checkoutMode) return;
  try {
    const proposal = await invoke<RunInfo>("run_info");
    if (!run) return;
    run = { ...run, tasks: proposal.tasks };
    const next = liveRows(rows, run);
    if (next.length === rows.length) return;
    rows = next;
    if (chosen !== RUN) return;
    renderRun();
    await showRunKit();
  } catch {
    // Up next unreadable: the rows stay as they are.
  }
}

void listen<string[]>("data-changed", (event) => {
  const tables = Array.isArray(event.payload) ? event.payload : [];
  if (tables.some((table) => table === "task_items" || table === "task_daily_top"))
    void refreshRun();
});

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
  if (checkoutMode) return answerCheckout("some");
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

// The check-out rows: Up/Down move between the ticks.
checkoutList?.addEventListener("keydown", (event) => {
  const target = event.target as HTMLElement;
  if (target.dataset.index === undefined) return;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    const next = moveRow(Number(target.dataset.index), event.key, outRows.length);
    checkoutList.querySelector<HTMLInputElement>(`input[data-index="${next}"]`)?.focus();
  } else if (enterStarts(event)) {
    event.preventDefault();
    void answerCheckout("some");
  }
});

document
  .querySelector("#setup-checkout-all")
  ?.addEventListener("click", () => void answerCheckout("all"));
document
  .querySelector("#setup-checkout-none")
  ?.addEventListener("click", () => void answerCheckout("none"));
document.querySelector("#setup-checkout-some")?.addEventListener("click", someCheckout);

runAdd?.addEventListener("change", () => {
  if (!run || !runAdd.value) return;
  rows = addRowById(rows, run, runAdd.value);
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

/** The pending check-out (on top), or the one the sheet was opened for (alone). */
async function loadCheckout(): Promise<void> {
  try {
    const sheet = await invoke<CheckoutSheet>("checkout_info");
    if (!sheet.info?.pending) return;
    checkout = sheet.info;
    if (sheet.mode) {
      openedForCheckout = true;
      someCheckout();
    } else {
      showCheckout();
    }
  } catch {
    // No check-out: the sheet works as before.
  }
}

void loadInfo()
  .then(async (info) => {
    render(info);
    await loadCheckout();
    if (openedForCheckout) return;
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
      if (checkoutMode)
        checkoutList?.querySelector<HTMLInputElement>('input[data-index="0"]')?.focus();
      else if (chosen === RUN && rows.length > 0) focusRow(0);
      else intent?.focus();
    });
  });
