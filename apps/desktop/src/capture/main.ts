// The capture box runs without React so it opens fast and stays small (plan §4.3).
//
// Keys: Enter saves · Shift+Enter asks the AI to read it · Tab changes what it
// is saved as · Up arrow (empty box) brings back the last capture to fix ·
// Ctrl+Z (empty box) undoes it · Escape closes.
//
// Smart capture (ADR-0014): when the rules are unsure, Enter saves the line
// as an inbox note first, then one AI call proposes rows. Enter accepts the
// rows that are on, Up/Down + Space turn one off, Tab changes its area, and
// Escape keeps the note. Accepting replaces the note, so undo and fix work.
import { invoke } from "@tauri-apps/api/core";

import { systemClock } from "../kernel/clock";
import { commitCapture, query, replaceCapture, undoCapture } from "../kernel/db";
import { ulid } from "../kernel/ulid";
import { find, FIND_SQL, type Found, type FoundRow } from "../features/notes/cheat";
import { readings } from "./alternatives";
import { type Alias, aliasAreas, ALIASES_SQL } from "./aliases";
import { PAST_EFFORT_SQL, type PastTask } from "../features/tasks/estimate";
import {
  actionable,
  type BlockRow,
  CAPTURE_MADE_SQL,
  fixReading,
  LAST_CAPTURE_SQL,
  type LastCapture,
  madeKind,
  type MadeRow,
  UNDO_BLOCKED_SQL,
  undoBlocked,
} from "./fix";
import { loadWeek, type Query } from "../features/projects/capacity";
import { placeIdea, type Placement, REPLACED_PROJECTS_SQL } from "../features/projects/idea";
import { goalFinder, loadSavingsContext, type SavingsContext } from "../features/savings/savings";
import { logicalDate } from "../kernel/dates";
import { type CallOffResult, callOffLine, DUE_ON_SQL } from "../features/plan/daymark";
import {
  affordState,
  balanceNote,
  dayEcho,
  echo as echoLine,
  ideaInput,
  SAME_PROJECT_SQL,
  sameProject,
  type SavingGoal,
  takeOutProblem,
  toOps,
} from "./ops";
import { balances, type LoanEvent, loanPeople, LOANS_SQL } from "../features/money/loans";
import { RATES_SQL, readRates } from "../features/money/currency";
import { type AccountRow, ACCOUNTS_SQL, balanceOf } from "../features/money/accounts";
import { affordAnswer } from "../features/money/affordLoad";
import { CATEGORIES_SQL, LEARNED_SQL } from "../features/money/money";
import { type ParseOptions, type Parsed, parseCapture, PARSER_ID } from "./parse";
import { TODAY_PARSER, TODAY_PARSER_ID, todayTask } from "./today";
import {
  FINISH_BY_PARSER_ID,
  finishByChip,
  finishByOp,
  type FinishByRead,
  readFinishBy,
  todoItems,
} from "./finishby";
import { finishByLines } from "../features/plan/finishBy";
import { type PackInput } from "../features/plan/ledger";
import { loadPackInput } from "../features/plan/ledgerRun";
import { type ClockStyle } from "./when";
import {
  accepted,
  COMMAND_PARSER_ID,
  commandFacts,
  needsAi,
  OPEN_ITEMS_SQL,
  type OpenItem,
  restore,
  rowKey,
  rowsFor,
  type RowsState,
  rowText,
  type SmartContext,
} from "./smart";
import { gemini } from "../features/ai/providers";
import { isStrict, STRICT_SQL } from "../features/ai/strict";
import { type LlmProvider, plain, runTask, type TaskResult } from "../features/ai/task";
import { COMMAND, type CommandItem } from "../features/ai/touchpoints";

import { applyTheme, cachedTheme } from "../theme/theme";

import "@fontsource-variable/bricolage-grotesque";
import "../theme/tokens.css";
import "./capture.css";

// In a plain browser during development, stand in for Tauri before this page
// calls it (src/dev/tauriPreview.ts). Removed from production builds.
if (import.meta.env.DEV && !("__TAURI_INTERNALS__" in window))
  await import("../dev/tauriPreview").then((preview) => preview.install());

applyTheme(cachedTheme());

const ECHO_MS = 1500;
const ANSWER_MS = 6000;
/** How long the box waits for the AI before keeping the line as a note. */
const AI_MS = 4000;
const KEPT = "Kept for tonight's review";

function element<T extends Element>(selector: string): T {
  const found = document.querySelector<T>(selector);
  if (!found) throw new Error(`Capture markup is missing ${selector}`);
  return found;
}

const form = element<HTMLFormElement>("#capture");
const input = element<HTMLInputElement>("#capture-input");
const output = element<HTMLOutputElement>("#capture-echo");
const rowList = element<HTMLUListElement>("#capture-rows");

let clockStyle: ClockStyle = "western";
/** Savings goal names, so `saved 500 laptop` reads as saving only when a goal fits. */
let goalNames: string[] = [];
/** Categories, corrections and jobs, so money lines land right (T-056). */
let moneyContext: Pick<
  ParseOptions,
  "categories" | "learned" | "jobs" | "accounts" | "loanPeople" | "areas" | "rates"
> = {};
/** Each account's balance (null until typed), so `1200 @wise` past Wise's dollars is flagged. */
let accountBalances: Record<string, number | null> = {};
/** Today's blocks, so `gym done` and `skipped gym` record one (plan §3.5). */
let todayBlocks: NonNullable<ParseOptions["blocks"]> = [];
const TODAY_BLOCKS_SQL = `SELECT id, title FROM day_blocks
  WHERE logical_date = ? AND deleted_at IS NULL AND kind != 'rest' ORDER BY start_at`;
/** The other readings of the current text, and which one Tab has picked. */
let options: Parsed[] = [];
let picked = 0;
/**
 * Set while fixing the last capture with Up arrow: saving replaces it. A line
 * from Add for today (`today`, the day it was for) stays a task for that day (reg2-5).
 */
let editing: { id: number; body: string; today?: string } | undefined;
/**
 * Goals and what savings accounts hold, so the chip shows the take-out the
 * save will make, not a transfer it won't (F26-new). Empty until read.
 */
let savingsContext: SavingsContext = { goals: [], unclaimed: {}, ripe: () => null, unset: [] };
/** What the capture being fixed made: the box keeps to that reading. */
let fixKind: Parsed["kind"] | undefined;
/** True while a save, fix or undo is in flight. */
let busy = false;
/** Strict mode keeps capture rules-only; assumed on until the setting is read. */
let strict = true;
/** Open tasks and projects, so `move the report to fri` can name one. */
let openItems: OpenItem[] = [];
/** Shift+Enter: read this line with the AI even if the rules are sure. */
let forceAi = false;
/** The AI's rows for a line already saved as a note, while they show. */
let review: { rawId: number; text: string; state: RowsState; context: SmartContext } | undefined;
let aiProvider: LlmProvider | undefined;
/** Your words for areas (T-091): trusted ones read by the rules, the top ones told to the AI. */
let aliases: Alias[] = [];
/** Done tasks and their real minutes, for a new task's time guess (T-091). */
let past: PastTask[] = [];
/** `payroll report by wed` naming an open task (T-096): its finish-by, while the line reads so. */
let finishRead: FinishByRead | null = null;
/** True while the rows show a finish-by's preview (not the AI's rows). */
let finishRows = false;
/** The week as the packer sees it, read once per opening of the bar, when a finish-by needs it. */
let pack: Promise<PackInput | undefined> | undefined;
let packed: PackInput | undefined;
const packInput = () =>
  (pack ??= loadPackInput(query, systemClock.now())
    .then((loaded) => (packed = loaded))
    .catch(() => undefined));

const close = () => invoke("close_window");

const ready = () => {
  void invoke("capture_ready").then(() => input.focus());
};

ready();

// The input has focus whenever the bar opens or comes back, so Ctrl+Z and Up
// arrow work at once (time-first §2). The bar is hidden and shown, not rebuilt.
const focusInput = () => {
  if (!input.disabled) input.focus();
  loadContext();
};
window.addEventListener("focus", focusInput);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") focusInput();
});

/**
 * What the parser needs from your data: clock style, goals, categories,
 * accounts, loans, areas and rates. Read again each time the bar opens, so a
 * goal or account added since is known (the bar is hidden, not rebuilt).
 */
function loadContext() {
  // The week may have changed since the bar last opened.
  pack = undefined;
  packed = undefined;
  // "at 3" follows a one-time setting (plan §3.5); western until it is set.
  void query<{ value_json: string }>("SELECT value_json FROM core_settings WHERE key = ?", [
    "capture.clock_style",
  ])
    .then(([row]) => {
      if (row && JSON.parse(row.value_json) === "ethiopian") clockStyle = "ethiopian";
    })
    .catch(() => undefined);

  void query<{ value_json: string | null }>(STRICT_SQL)
    .then((rows) => {
      strict = isStrict(rows);
    })
    .catch(() => undefined);

  void query<
    Pick<OpenItem, "id" | "title" | "kind"> & { due_at: number | null; remind_at: number | null }
  >(OPEN_ITEMS_SQL)
    .then((rows) => {
      openItems = rows.map(({ id, title, kind, due_at, remind_at }) => ({
        id,
        title,
        kind,
        dueAt: due_at,
        remindAt: remind_at,
      }));
    })
    .catch(() => undefined);

  void query<Alias & Record<string, string | number>>(ALIASES_SQL)
    .then((rows) => {
      aliases = rows;
    })
    .catch(() => undefined);

  void query<PastTask & Record<string, string | number | null>>(PAST_EFFORT_SQL)
    .then((rows) => {
      past = rows;
    })
    .catch(() => undefined);

  void query<{ id: string; title: string }>(TODAY_BLOCKS_SQL, [logicalDate(systemClock.now())])
    .then((rows) => {
      todayBlocks = rows;
    })
    .catch(() => undefined);

  void query<{ title: string }>(
    "SELECT title FROM savings_goals WHERE deleted_at IS NULL AND status = 'active'",
  )
    .then((rows) => {
      goalNames = rows.map((row) => row.title.toLowerCase());
    })
    .catch(() => undefined);

  void Promise.allSettled([
    query<{ id: string; name: string; kind: "expense" | "income" }>(CATEGORIES_SQL),
    query<{ id: string; category_id: string }>(LEARNED_SQL),
    query<{ id: string; name: string }>(
      "SELECT id, name FROM area_items WHERE kind = 'work' AND active = 1 AND deleted_at IS NULL",
    ),
    query<AccountRow & Record<string, string | number | null>>(ACCOUNTS_SQL),
    query<LoanEvent & Record<string, string | number | null>>(LOANS_SQL),
    // Areas and jobs, so `for job a` and `#joba` name one (time-first §1 rule 3).
    query<{ id: string; name: string }>(
      "SELECT id, name FROM area_items WHERE active = 1 AND deleted_at IS NULL",
    ),
    // Rates, so transfers and savings across currencies are worked out here.
    query<{ value_json: string }>(RATES_SQL),
  ]).then((results) => {
    // One failed read leaves that part empty; it never drops the accounts
    // (r2-5: a line once saved with no accounts and moved no balance).
    const [categories, learned, jobs, accounts, loans, areas, rates] = results.map((result) =>
      result.status === "fulfilled" ? result.value : [],
    ) as [
      { id: string; name: string; kind: "expense" | "income" }[],
      { id: string; category_id: string }[],
      { id: string; name: string }[],
      AccountRow[],
      (LoanEvent & Record<string, string | number | null>)[],
      { id: string; name: string }[],
      { value_json: string }[],
    ];
    accountBalances = Object.fromEntries(accounts.map((row) => [row.id, balanceOf(row)]));
    void loadSavingsContext(query as Query, readRates(rates[0]?.value_json))
      .then((context) => {
        savingsContext = context;
      })
      .catch(() => undefined);
    moneyContext = {
      areas,
      categories,
      learned: Object.fromEntries(learned.map((row) => [row.id, row.category_id])),
      jobs,
      accounts,
      // One name per person, even with loans in two currencies.
      loanPeople: loanPeople(balances(loans)),
      rates: readRates(rates[0]?.value_json),
    };
  });
}

loadContext();

/** The line read as the capture bar reads it, or as Add for today did when fixing one of those. */
function readLine(text: string, nowMs: number): Parsed {
  if (editing?.today) {
    const task = todayTask(text, editing.today, nowMs, {
      ...(moneyContext.areas ? { areas: moneyContext.areas } : {}),
      clockStyle,
    });
    if (task) return task;
  }
  return parseCapture(text, {
    nowMs,
    clockStyle,
    goals: goalNames,
    blocks: todayBlocks,
    ...moneyContext,
    areas: areasWithWords(),
  });
}

/** Your areas, then the phrases you taught for them: `the client` reads as Job B (T-091). */
function areasWithWords(): NonNullable<ParseOptions["areas"]> {
  const areas = moneyContext.areas ?? [];
  return [...areas, ...aliasAreas(aliases, areas)];
}

function refresh() {
  const text = input.value.trim();
  const nowMs = systemClock.now();
  options = text ? readings(readLine(text, nowMs), text, nowMs) : [];
  // While fixing, keep to the kind the capture made as you change the text.
  picked = editing ? fixReading(options, fixKind) : 0;
  const kind = options[0]?.kind;
  const maybe =
    !!text &&
    !editing &&
    /\bby\b/i.test(text) &&
    !/^\s*(?:\?|\w+\s*:)/.test(text) &&
    (kind === "task" || kind === "inbox");
  // Matched against every task to do (the packer's), read once the line has a "by".
  if (maybe && !packed) {
    void packInput().then(() => {
      if (packed && input.value === text) refresh();
    });
  }
  finishRead = maybe && packed ? readFinishBy(text, todoItems(packed), nowMs, clockStyle) : null;
  showChip();
}

/** The finish-by's preview under the bar: its days, what moves, what breaks (T-096). */
function showFinishBy(read: FinishByRead) {
  const nowMs = systemClock.now();
  if (!packed) {
    const text = input.value;
    void packInput().then(() => {
      if (packed && input.value === text && finishRead === read) showChip();
    });
  }
  const { label, preview } = finishByChip(read, nowMs, packed);
  output.textContent = `${label}  ·  Enter: do it`;
  if (!preview) {
    hideFinishBy();
    return;
  }
  const lines = finishByLines(preview, logicalDate(nowMs));
  rowList.replaceChildren(
    ...lines.map((line) => {
      const item = document.createElement("li");
      item.textContent = line;
      return item;
    }),
  );
  rowList.hidden = false;
  finishRows = true;
  void invoke("capture_rows", { rows: lines.length }).catch(() => undefined);
}

/** Takes the finish-by preview away when the line no longer reads as one. */
function hideFinishBy() {
  if (!finishRows) return;
  finishRows = false;
  rowList.hidden = true;
  rowList.replaceChildren();
  void invoke("capture_rows", { rows: 0 }).catch(() => undefined);
}

/** Cheat lines, notes and open tasks, loaded once per capture box, for `? query` (plan §3.5). */
let searchable: Promise<FoundRow[]> | undefined;

function showSearch(text: string) {
  searchable ??= query<FoundRow & Record<string, string | null>>(FIND_SQL).catch(() => []);
  void searchable.then((rows) => {
    // Typed on meanwhile: a newer refresh owns the chip.
    if (input.value.trim().slice(1).trim() !== text) return;
    const hits: Found[] = find(rows, text);
    const first = hits[0];
    output.textContent = first
      ? `${first.body} · ${first.label}${hits.length > 1 ? ` (+${hits.length - 1})` : ""}  ·  Enter: open Notes`
      : "Nothing matches  ·  Enter: open Notes";
  });
}

function showChip() {
  delete output.dataset.state;
  if (finishRead && picked === 0) {
    showFinishBy(finishRead);
    return;
  }
  hideFinishBy();
  const current = options[picked];
  if (!current) {
    output.textContent = editing ? "Fixing your last capture" : "";
    return;
  }
  // While fixing, Enter replaces the capture, so the chip keeps saying "Fix ·".
  if (current.kind === "search" && current.query !== "" && !editing) {
    showSearch(current.query);
    return;
  }
  const hint = options.length > 1 ? "  ·  Tab: change" : "";
  const note = balanceNote(current, accountBalances, moneyContext.rates ?? {});
  // A saving names its goal and, for a take-out, what really moves (F26-new).
  const goal =
    current.kind === "saving"
      ? goalFinder(savingsContext)(current.goal, current.amount)
      : undefined;
  // A take-out the save would refuse says so now, in the same words (#174).
  const refused = current.kind === "saving" && goal ? takeOutProblem(current, goal) : null;
  if (refused) {
    output.textContent = `${editing ? "Fix · " : ""}${refused}${hint}`;
    return;
  }
  const line = echoLine(current, systemClock.now(), undefined, goal, {
    hasGoals: savingsContext.goals.some((row) => row.status === "active"),
    ...(moneyContext.areas ? { areas: moneyContext.areas } : {}),
  });
  output.textContent = `${editing ? "Fix · " : ""}${line}${note}${hint}`;
}

function finish(message: string, ms = ECHO_MS) {
  output.textContent = message;
  setTimeout(() => void close(), ms);
}

input.addEventListener("input", refresh);

form.addEventListener("submit", (event) => {
  event.preventDefault();
  const rawText = input.value;
  if (rawText.trim() === "") {
    void close();
    return;
  }
  const nowMs = systemClock.now();
  const parsed = options[picked] ?? readLine(rawText, nowMs);
  // "idea:" or "#jobhunt" alone: nothing to save, so say what's missing and keep the box open.
  if (parsed.kind === "inbox" && parsed.body === "" && parsed.why) {
    output.textContent = parsed.why;
    return;
  }
  // Unsure, or Shift+Enter: saved as a note now, read by the AI next. Never while
  // fixing, and never over a reading picked with Tab: that choice is the user's.
  const smart =
    !editing &&
    !strict &&
    (forceAi || (picked === 0 && needsAi(parsed, rawText, { plain: nowMs < plain.until })));
  // `payroll report by wed`: the open task's finish-by, kept with the capture
  // so Ctrl+Z puts it back; the main window then packs the week again.
  const finishing = !editing && picked === 0 ? finishRead : null;
  if (finishing && !forceAi) {
    input.disabled = true;
    busy = true;
    const { label } = finishByChip(finishing, nowMs, packed);
    void commitCapture(rawText, [finishByOp(finishing)], FINISH_BY_PARSER_ID)
      .then(() => finish(`${label} · Ctrl+Z undoes`))
      .catch((error: unknown) => {
        busy = false;
        input.disabled = false;
        output.textContent = typeof error === "string" ? error : "Couldn't save. Try again.";
        input.focus();
      });
    return;
  }
  forceAi = false;
  if (smart) {
    readSmart(rawText, parsed, nowMs);
    return;
  }
  const base = editing?.today ? TODAY_PARSER_ID : PARSER_ID;
  const parser = picked === 0 ? base : `${base}+tab`;
  input.disabled = true;
  busy = true;
  // An idea is placed in the week before it is saved, so the project and its
  // dates go in the capture's one transaction (plan §3.8).
  const fixing = editing;
  const placed: Promise<Placement | undefined> =
    parsed.kind === "idea"
      ? Promise.all([
          loadWeek(query as Query, logicalDate(nowMs)),
          query<{ id: string }>("SELECT id FROM area_items WHERE deleted_at IS NULL"),
          // A fix replaces the old capture: its project mustn't count against the new one.
          fixing
            ? query<{ entity_id: string }>(REPLACED_PROJECTS_SQL, [`capture:${fixing.id}`])
            : Promise.resolve([]),
        ])
          .then(async ([week, areas, replaced]) => {
            const gone = new Set(replaced.map((row) => row.entity_id));
            const placement = placeIdea(ideaInput(parsed), {
              week: week.week,
              projects: week.projects.filter((project) => !gone.has(project.id)),
              today: logicalDate(nowMs),
              areaIds: areas.map((area) => area.id),
            });
            // The same idea twice makes no second project (F91). A failed read saves it anyway.
            const rows = await query<{ id: string; status: string }>(SAME_PROJECT_SQL, [
              placement.values.title ?? "",
            ]).catch(() => []);
            const same = rows.find((row) => !gone.has(row.id));
            return same ? sameProject(placement, same) : placement;
          })
          .catch(() => placeIdea(ideaInput(parsed), null))
      : Promise.resolve(undefined);
  let idea: Placement | undefined;
  // A saving goes to the goal it names, or the only one (plan §3.13).
  let savingGoal: SavingGoal | null | undefined;
  /** With goals but none named, the echo says so rather than "no goal yet" (F76). */
  let hasGoals = false;
  // A transfer into or out of a savings account is saving too (time-first §4).
  const savesSomething = (item: Parsed) =>
    item.kind === "saving" || (item.kind === "transfer" && item.saving !== undefined);
  const hasSaving =
    savesSomething(parsed) || (parsed.kind === "money" && parsed.items.some(savesSomething));
  // What the goals and savings accounts hold, so a take-out keeps the goal
  // card's limits (F8) and a saving knows what an account holds unclaimed.
  const empty: SavingsContext = { goals: [], unclaimed: {}, ripe: () => null, unset: [] };
  const goalRows: Promise<SavingsContext> = hasSaving
    ? loadSavingsContext(query as Query, moneyContext.rates ?? {}).catch(() => empty)
    : Promise.resolve(empty);
  const goalFor: Promise<SavingGoal | null | undefined> =
    parsed.kind === "saving"
      ? goalRows.then((context) => goalFinder(context)(parsed.goal, parsed.amount))
      : Promise.resolve(undefined);
  // A fix undoes the old capture and saves the new one in one transaction.
  const saved = Promise.all([placed, goalFor, goalRows]).then(([placement, goal, context]) => {
    idea = placement;
    savingGoal = goal;
    hasGoals = context.goals.some((row) => row.status === "active");
    let ops: ReturnType<typeof toOps>;
    try {
      ops = toOps(parsed, {
        nowMs,
        newId: () => ulid(),
        goalOf: goalFinder(context),
        past,
        ...(moneyContext.areas ? { areas: moneyContext.areas } : {}),
        unclaimed: context.unclaimed,
        unset: context.unset,
        ...(context.transferGoal ? { transferGoal: context.transferGoal } : {}),
        ...(context.waiting ? { waiting: context.waiting } : {}),
        ...(placement ? { idea: placement } : {}),
        ...(goal !== undefined ? { savingGoal: goal } : {}),
      });
    } catch (refusal) {
      // A refused take-out or saving (F8): the line is still kept as typed
      // (store first, parse second) with nothing made from it, and the box
      // stays open on it so Enter after a correction fixes that capture.
      // A fix that is refused leaves the capture it was fixing alone.
      if (typeof refusal !== "string" || fixing) throw refusal;
      return commitCapture(rawText, [], parser, refusal).then((rawId) => {
        editing = { id: rawId, body: rawText };
        fixKind = undefined;
        throw refusal;
      });
    }
    return fixing
      ? replaceCapture(fixing.id, rawText, ops, parser)
      : commitCapture(rawText, ops, parser);
  });
  const fixed = editing ? "Fixed · " : "";
  saved
    .then((rawId) => {
      // `afford 4500 shoes` (T-074): the answer from your real numbers.
      if (parsed.kind === "afford") {
        void affordAnswer(query, nowMs, parsed.amount, parsed.what, parsed.currency)
          // A sentence to read, not an echo: it stays a little longer, in the
          // verdict's colour (Fine green, Tight yellow, Not now pink).
          .then((answer) => {
            const state = affordState(answer);
            if (state) output.dataset.state = state;
            finish(answer, ANSWER_MS);
          })
          .catch(() => finish("Couldn't work it out. Open Money → Can I afford it?"));
        return;
      }
      // `? query`: the search is stored like any capture, then Notes opens on it.
      if (parsed.kind === "search" && !editing) {
        void invoke("open_notes", { query: parsed.query }).finally(() => void close());
        return;
      }
      // `away till mon` (plan §3.11): Rust stores the return day, logged under
      // this capture, so undoing or fixing the capture undoes away too.
      // `back`: away ends now, logged under this capture too (F41).
      if (parsed.kind === "back") {
        void invoke("clear_away", { rawId })
          .then(() => finish(fixed + echoLine(parsed, nowMs)))
          .catch(() => finish("Couldn't end away. Use I'm back on Today."));
        return;
      }
      // `call off today`, `sick` (T-094): Rust ends the run and marks the day,
      // logged under this capture so undoing or fixing it puts the day back.
      if (parsed.kind === "day" && parsed.callOff) {
        void invoke<CallOffResult>("day_call_off", { reason: parsed.reason ?? "user", rawId })
          .then((result) => finish(fixed + callOffLine(result, nowMs), ANSWER_MS))
          .catch(() => finish("Couldn't call off the day. Use the tray or Today."));
        return;
      }
      // `off tue`: the mark is saved; a day off warns about what is due on it.
      if (parsed.kind === "day" && parsed.mode === "off") {
        void query<{ title: string }>(DUE_ON_SQL, [parsed.date])
          .catch(() => [])
          .then((rows) =>
            finish(
              fixed +
                dayEcho(
                  parsed,
                  nowMs,
                  rows.map((row) => row.title),
                ),
              rows.length ? ANSWER_MS : ECHO_MS,
            ),
          );
        return;
      }
      if (parsed.kind === "away") {
        void invoke<string>("set_away", { until: parsed.until ?? null, rawId })
          .then((date) => finish(fixed + echoLine({ kind: "away", until: date }, nowMs)))
          .catch(() => finish("Couldn't set away. Try again."));
        return;
      }
      finish(
        fixed +
          echoLine(parsed, nowMs, idea, savingGoal, {
            hasGoals,
            ...(moneyContext.areas ? { areas: moneyContext.areas } : {}),
          }),
      );
    })
    .catch((error: unknown) => {
      busy = false;
      input.disabled = false;
      output.textContent = typeof error === "string" ? error : "Couldn't save. Try again.";
      input.focus();
    });
});

/** The rows as they stand, the cursor's marked. */
function showRows() {
  if (!review) return;
  const { state, context } = review;
  rowList.replaceChildren(
    ...state.rows.map((row, index) => {
      const item = document.createElement("li");
      item.textContent = rowText(row, context);
      item.dataset.on = String(row.on);
      if (index === state.cursor) item.setAttribute("aria-current", "true");
      return item;
    }),
  );
  rowList.hidden = false;
}

function withTimeout<T>(pending: Promise<TaskResult<T>>): Promise<TaskResult<T>> {
  return Promise.race([
    pending,
    new Promise<TaskResult<T>>((resolve) =>
      setTimeout(() => resolve({ ok: false, code: "timeout" }), AI_MS),
    ),
  ]);
}

/**
 * Store first: the line is saved as an inbox note, so nothing is lost if the
 * AI is slow, offline or out of budget. Then one COMMAND call; its rows show
 * under the bar until Enter or Escape.
 */
function readSmart(rawText: string, parsed: Parsed, nowMs: number) {
  input.disabled = true;
  busy = true;
  const body = rawText.trim().replace(/\s+/g, " ");
  const note: Parsed = parsed.kind === "inbox" && parsed.body ? parsed : { kind: "inbox", body };
  const context: SmartContext = {
    nowMs,
    newId: () => ulid(),
    areas: moneyContext.areas ?? [],
    open: openItems,
    parse: { clockStyle, goals: goalNames, blocks: todayBlocks, ...moneyContext },
    past,
    aliases,
  };
  void commitCapture(rawText, toOps(note, { nowMs, newId: () => ulid() }), PARSER_ID).then(
    async (rawId) => {
      // Saved: from here on a failure keeps the note, never asks to save again.
      try {
        output.textContent = "Reading…";
        const facts = commandFacts(rawText, nowMs, context.areas, openItems, aliases);
        aiProvider ??= gemini();
        const result = await withTimeout(runTask(COMMAND, facts, aiProvider));
        const items: CommandItem[] = result.ok
          ? result.value.items.map((item) => restore(item, facts.amounts))
          : [];
        // A finish-by row says what it moves (T-096).
        if (items.some((item) => item.intent === "finish_by")) {
          const week = await packInput();
          if (week) context.pack = week;
        }
        const rows = rowsFor(items, context);
        if (!rows.length) {
          finish(KEPT);
          return;
        }
        review = { rawId, text: rawText, state: { rows, cursor: 0 }, context };
        showRows();
        output.textContent = "Enter: save all";
        void invoke("capture_rows", { rows: rows.length }).catch(() => undefined);
      } catch {
        review = undefined;
        rowList.hidden = true;
        finish(KEPT);
      }
    },
    // Only a failed save keeps the line in the box to try again.
    () => {
      busy = false;
      input.disabled = false;
      output.textContent = "Couldn't save. Try again.";
      input.focus();
    },
  );
}

/** Enter on the rows: the note is replaced by what the rows that are on make. */
function acceptRows() {
  if (!review) return;
  const { rawId, text, state, context } = review;
  review = undefined;
  const { ops, effects, count } = accepted(state.rows, context);
  if (!count) {
    finish(KEPT);
    return;
  }
  output.textContent = "Saving…";
  void replaceCapture(rawId, text, ops, COMMAND_PARSER_ID)
    .then(async (newId) => {
      // Away, or a day off today (a call-off), logged under this capture so undo puts it back.
      for (const effect of effects)
        try {
          if (effect.kind === "away")
            await invoke("set_away", { until: effect.until, rawId: newId });
          if (effect.kind === "calloff")
            await invoke("day_call_off", { reason: "user", rawId: newId });
        } catch {
          finish(
            effect.kind === "calloff"
              ? `Saved ${count}, but couldn't call off the day. Use the tray or Today.`
              : `Saved ${count}, but couldn't set away. Set it on Today.`,
            ANSWER_MS,
          );
          return;
        }
      const search = effects.find((effect) => effect.kind === "search");
      if (search) {
        void invoke("open_notes", { query: search.query }).finally(() => void close());
        return;
      }
      finish(`Saved ${count} · Ctrl+Z undoes`);
    })
    .catch((error: unknown) => {
      // The note is still there: say so and close.
      finish(typeof error === "string" ? `${error} · ${KEPT}` : KEPT, ANSWER_MS);
    });
}

document.addEventListener("keydown", (event) => {
  if (review) {
    event.preventDefault();
    if (event.repeat) return;
    const action = rowKey(
      review.state,
      event.key,
      event.shiftKey,
      (moneyContext.areas ?? []).map((area) => area.id),
    );
    if (action.kind === "accept") acceptRows();
    else if (action.kind === "keep") {
      review = undefined;
      finish(KEPT);
    } else if (action.kind === "state") {
      review.state = action.state;
      showRows();
    }
    return;
  }
  if (event.key === "Enter") forceAi = event.shiftKey;
  if (event.key === "Escape") {
    void close();
    return;
  }
  if (event.key === "Tab") {
    event.preventDefault();
    if (options.length > 1) {
      picked = (picked + (event.shiftKey ? options.length - 1 : 1)) % options.length;
      showChip();
    }
    return;
  }
  if (input.value !== "") return;
  // One action at a time: a held key or a second press doesn't run it again.
  if (event.repeat || busy) {
    if (event.key === "ArrowUp" || (event.key.toLowerCase() === "z" && event.ctrlKey))
      event.preventDefault();
    return;
  }
  if (event.key === "ArrowUp") {
    event.preventDefault();
    busy = true;
    void query<LastCapture>(LAST_CAPTURE_SQL).then(([newest]) => {
      busy = false;
      // Typed something while we were looking it up: keep what was typed.
      if (input.value !== "") return;
      const last = actionable(newest);
      if (!last) {
        output.textContent = newest ? "Nothing to fix" : "Nothing to fix yet";
        return;
      }
      // Start on what the capture made (an idea stays an idea), and leave a
      // record you have changed since alone (r2-7, F2).
      void Promise.all([
        query<MadeRow>(CAPTURE_MADE_SQL, [`capture:${last.id}`]).catch(() => [] as MadeRow[]),
        query<BlockRow>(UNDO_BLOCKED_SQL, [`capture:${last.id}`]).catch(() => [] as BlockRow[]),
      ]).then(([made, rows]) => {
        if (input.value !== "") return;
        const blocked = undoBlocked(rows, "fix");
        if (blocked) {
          output.textContent = blocked;
          return;
        }
        // A line from Add for today stays a task for its day (reg2-5).
        editing =
          last.parser_id === TODAY_PARSER
            ? {
                id: last.id,
                body: last.body,
                today: logicalDate(last.received_at ?? systemClock.now()),
              }
            : { id: last.id, body: last.body };
        fixKind = madeKind(made);
        input.value = last.body;
        refresh();
        input.setSelectionRange(input.value.length, input.value.length);
      });
    });
    return;
  }
  if (event.key.toLowerCase() === "z" && event.ctrlKey) {
    event.preventDefault();
    busy = true;
    input.disabled = true;
    const release = () => {
      busy = false;
      input.disabled = false;
      input.focus();
    };
    void query<LastCapture>(LAST_CAPTURE_SQL)
      .then(async ([newest]) => {
        const last = actionable(newest);
        // A newer line that made nothing (afford, search) stops here (F38).
        if (!last) {
          output.textContent = "Nothing to undo";
          release();
          return;
        }
        // Undoing would throw away a later change (F2, F65): say so instead.
        // capture_undo refuses the same way, should this read be stale.
        const blocked = undoBlocked(
          await query<BlockRow>(UNDO_BLOCKED_SQL, [`capture:${last.id}`]),
          "undo",
        );
        if (blocked) {
          output.textContent = blocked;
          release();
          return;
        }
        // Stays busy after a successful undo, until the box closes.
        await undoCapture(last.id);
        finish(`Undone: ${last.body}`);
      })
      .catch((error: unknown) => {
        output.textContent = typeof error === "string" ? error : "Couldn't undo. Try again.";
        release();
      });
  }
});
