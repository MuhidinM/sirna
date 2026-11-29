import "../theme/pages/plan-review.css";

import { useEffect, useRef, useState } from "react";

import { systemClock } from "../kernel/clock";
import { logicalDate } from "../kernel/dates";
import { commitCapture, type Op, query, transact } from "../kernel/db";
import { formatAmount } from "../kernel/money";
import { ulid } from "../kernel/ulid";
import { toOps } from "../capture/ops";
import {
  approxAmount,
  conversionNotes,
  RATES_SQL,
  readRates,
  sumInEtb,
} from "../features/money/currency";
import { loadMoneyContext } from "../features/money/parseContext";
import { ensureDayPlan, replanAround, replanUndoOps } from "../features/plan/dayplan";
import { replaceLedger, runLedger } from "../features/plan/ledgerRun";
import { replaceCalib, runCalib } from "../features/plan/calib";
import { dayOff, type DayStatusRow, dayStatusSql, readDayStatus } from "../features/plan/daymark";
import { shiftDate } from "../features/plan/carry";
import {
  type BlockRow,
  blockProgress,
  doneToggle,
  skipToggle,
  TODAY_BLOCKS_SQL,
} from "../features/plan/now";
import {
  carryOps,
  CHIPS_SQL,
  chipOps,
  chipsSince,
  finishOps,
  INBOX_COUNT_SQL,
  INBOX_TWO_SQL,
  inboxBadge,
  isReviewBlock,
  nextDate,
  OPEN_DUE_SQL,
  readSpending,
  REVIEW_PARSER,
  REVIEW_SQL,
  reviewOps,
  sortInbox,
  type SortChoice,
  SORTED,
  SPENT_LIST_SQL,
} from "../features/review/review";
import {
  type CommandBlock,
  type CommandResult,
  COMMAND_TASKS_SQL,
  type CommandTask,
  planCommand,
  readLines,
} from "../features/review/commands";
import { logicalDayStart, todayParams, todayTopSql } from "../features/tasks/today";
import { ROLLED_SQL, type RollAnswer, rollAnswerOps } from "../features/tasks/cantNow";
import { SplitTask } from "./Today";
import { ask } from "../features/ai/ask";
import { aiUnavailable } from "../features/ai/codes";
import { acceptGuessOps } from "../features/ai/facts";
import { STRICT_SQL, strictOrNull } from "../features/ai/strict";
import { CAPTURE, type CaptureGuess, REVIEW } from "../features/ai/touchpoints";
import { IconCheck, IconClock } from "./icons";
import { EventCard, PanelHead, type Tone, toneOf } from "./kit";
import { Button } from "./ui";
import { useLiveQuery } from "./useLiveQuery";
import { useOpenSince } from "./useOpenSince";
import { isOpenOn } from "../features/plan/open";
import { DayCard, LoopsStep, MovedStep, ReportsStep, TomorrowStart } from "./ReviewOpen";

type Step = "today" | "loops" | "reports" | "moved" | "spending" | "energy" | "tomorrow";
type Row = Record<string, string | number | null>;

const time = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Africa/Addis_Ababa",
});

/** The block day's review, before the switch to open days. */
const STEPS: [Step, string][] = [
  ["today", "Today"],
  ["spending", "Spending"],
  ["energy", "Energy"],
  ["tomorrow", "Tomorrow"],
];

/** Open days (T-099): open loops, job reports and what moved come after the day. */
const OPEN_STEPS: [Step, string][] = [
  ["today", "Today"],
  ["loops", "Open loops"],
  ["reports", "Reports"],
  ["moved", "Moved"],
  ["spending", "Spending"],
  ["energy", "Energy"],
  ["tomorrow", "Tomorrow"],
];

/** The short form on a day off: money, energy, tomorrow's start. */
const SHORT_STEPS = new Set<Step>(["spending", "energy", "tomorrow"]);

const FOCUS_DONE_SQL = `
  SELECT count(*) AS n FROM focus_sessions
  WHERE kind = 'focus' AND outcome = 'completed' AND started_at >= ?1`;

function save(date: string, values: Row) {
  return transact("user", reviewOps(date, values), "review");
}

/**
 * Night review (plan §3.9): four steps, about 7 taps, nothing needs the
 * network. On open days (T-099) seven: the day, open loops, job reports,
 * what moved, spending, energy and tomorrow's start.
 */
export function Review({ onClose }: { onClose: () => void }) {
  // The review is for the logical day it started in, even past midnight.
  const [nowMs] = useState(() => systemClock.now());
  const [today, dayStart] = todayParams(nowMs);
  const tomorrow = nextDate(today);
  const [chosen, setStep] = useState<Step>("today");
  // Open days (ADR 0013, T-099) get the loops, reports and Moved steps.
  const open = isOpenOn(useOpenSince(), today);
  // The Moved step packs the week; then closing the review needn't pack it again.
  const packed = useRef(false);
  // A day off (T-094: called off, marked off, away; not the rest day) gets
  // the short form: money, energy, tomorrow's start. Its open tasks still
  // move on (ShortCarry), but that doesn't count as a roll.
  const dayRows = useLiveQuery<DayStatusRow>(dayStatusSql, [today]);
  const day = readDayStatus(today, dayRows.rows[0]);
  const short = !dayRows.loading && dayOff(day);
  const all = open ? OPEN_STEPS : STEPS;
  const steps = short ? all.filter(([n]) => SHORT_STEPS.has(n)) : all;
  // The short form starts at money: the day's steps are not among its steps.
  const step = short && !SHORT_STEPS.has(chosen) ? "spending" : chosen;
  const at = steps.findIndex(([n]) => n === step);
  const after = (from: Step): Step => {
    const index = steps.findIndex(([n]) => n === from);
    return steps[index + 1]?.[0] ?? from;
  };

  // Opening it starts tonight's row; reopening a finished review keeps its status.
  useEffect(() => {
    void query(REVIEW_SQL, [today]).then((rows) => {
      if (rows.length === 0) void save(today, { status: "open" });
    });
  }, [today]);

  const [reply, setReply] = useState<{ mind: string; energy: number | null } | null>(null);
  const [energy, setEnergy] = useState<number | null>(null);
  // Unknown counts as strict: nothing is sent until the setting has loaded.
  const strict = strictOrNull(useLiveQuery<{ value_json: string | null }>(STRICT_SQL)) ?? true;
  const finish = async (status: "done" | "skipped", values: Row = {}) => {
    // A finished review also ticks tonight's Night review block, in one write.
    const blocks = await query<BlockRow & Row>(TODAY_BLOCKS_SQL, [today]);
    await transact("user", finishOps(today, { ...values, status }, blocks), "review");
    // Sirna learns tonight's pace (T-103), then tonight's changes re-flow the
    // week ledger (T-095) with it, unless the Moved step just did (its Undo
    // would be packed away again).
    const repack = !packed.current;
    void runCalib(query, replaceCalib, systemClock.now())
      .catch((error: unknown) => console.error("could not learn your pace", error))
      .then(() => (repack ? runLedger(query, replaceLedger, systemClock.now()) : undefined))
      .catch((error: unknown) => console.error("could not pack the week", error));
    // Something on your mind gets a short reply before the review closes (§7.3).
    // Strict mode sends no free text.
    if (status === "done" && typeof values.mind === "string" && values.mind && !strict)
      setReply({ mind: values.mind, energy });
    else onClose();
  };
  if (reply)
    return (
      <ReplyStep mind={reply.mind} energy={reply.energy} dayStart={dayStart} onClose={onClose} />
    );

  return (
    <main className="page plan-review">
      <section className="canvas rv" aria-labelledby="review-title">
        <header className="canvas-head">
          <h1 id="review-title" className="page-title">
            Night <span className="soft">review</span>
          </h1>
          <ol className="rv-steps" aria-label="Steps">
            {steps.map(([n, label], index) => (
              <li key={n}>
                <button
                  type="button"
                  className={
                    n === step ? "rv-step current" : index < at ? "rv-step past" : "rv-step"
                  }
                  aria-current={n === step ? "step" : undefined}
                  onClick={() => setStep(n)}
                >
                  <span className="rv-step-n">{index + 1}</span> {label}
                </button>
              </li>
            ))}
          </ol>
          <span className="spacer" />
          <Button className="btn-ghost rv-skip" onClick={() => void finish("skipped")}>
            Skip tonight
          </Button>
        </header>

        {short && (
          <>
            <p className="meta rv-short" role="status">
              {day.stopped ? "Called off today" : "A day off"}: just money, energy and tomorrow.
            </p>
            <ShortCarry today={today} tomorrow={tomorrow} />
          </>
        )}
        {step === "today" && !dayRows.loading && (
          <TodayStep
            today={today}
            dayStart={dayStart}
            tomorrow={tomorrow}
            nowMs={nowMs}
            open={open}
            next={() => setStep(after("today"))}
          />
        )}
        {step === "loops" && (
          <LoopsStep tomorrow={tomorrow} nowMs={nowMs} next={() => setStep(after("loops"))} />
        )}
        {step === "reports" && (
          <ReportsStep
            today={today}
            dayStart={dayStart}
            tomorrow={tomorrow}
            next={() => setStep(after("reports"))}
          />
        )}
        {step === "moved" && (
          <MovedStep nowMs={nowMs} packed={packed} next={() => setStep(after("moved"))} />
        )}
        {step === "spending" && (
          <SpendingStep
            today={today}
            nowMs={nowMs}
            next={(none) => {
              if (none) void save(today, { spent_none: 1 });
              setStep(after("spending"));
            }}
          />
        )}
        {step === "energy" && (
          <section className="rv-step-body" aria-labelledby="energy">
            <h2 id="energy" className="rv-title">
              How was your energy?
            </h2>
            <div className="rv-energy">
              {ENERGY.map(([value, number, word, tone]) => (
                <Button
                  key={value}
                  className={`rv-energy-pick tone-${tone}`}
                  onClick={async () => {
                    // Saved first: the next step plans tomorrow with tonight's energy.
                    await save(today, { energy: value });
                    setEnergy(value);
                    setStep(after("energy"));
                  }}
                >
                  <span className="rv-energy-n">{number}</span> <span>{word}</span>
                </Button>
              ))}
            </div>
          </section>
        )}
        {step === "tomorrow" && (
          <TomorrowStep
            tomorrow={tomorrow}
            dayOff={short}
            open={open}
            done={(mind) => void finish("done", mind ? { mind } : {})}
          />
        )}
      </section>
    </main>
  );
}

/**
 * The short form's one task step (T-094): the day's open tasks move to
 * tomorrow in one tap. A day off is not a roll, so `carries` stays.
 */
function ShortCarry({ today, tomorrow }: { today: string; tomorrow: string }) {
  const open = useLiveQuery<{ id: string; carries: number; due_at: number | null }>(OPEN_DUE_SQL, [
    today,
  ]);
  if (open.rows.length === 0) return null;
  const count = open.rows.length;
  return (
    <p className="rv-short-carry">
      <Button
        onClick={() =>
          void transact("user", carryOps(open.rows, tomorrow, { countRolls: false }), "review")
        }
      >
        Move {count} open {count === 1 ? "task" : "tasks"} to tomorrow
      </Button>
    </p>
  );
}

const ENERGY: [number, string, string, Tone][] = [
  [1, "1", "drained", "pink"],
  [2, "2", "okay", "cream"],
  [3, "3", "good", "leaf"],
];

/** Where a block of today got to, as Today's board counts it. */
function blockState(block: BlockRow): string {
  const progress = blockProgress(block);
  if (progress.done) return "done";
  if (block.status === "skipped") return "skipped";
  if (progress.focusedMin > 0) return `${progress.focusedMin} of ${progress.lengthMin} min focused`;
  return "planned";
}

/** Writes a tick on a block; ticking again takes it back. */
function setBlockStatus(block: BlockRow, status: string) {
  void transact(
    "user",
    [{ op: "update", table: "day_blocks", id: block.id, values: { status } }],
    `review:block:${block.id}`,
  );
}

/**
 * A block of the day as a small event card. With `tick`, it can be marked
 * done or skipped (plan §3.9 step 1); done counts focus the way Today does.
 */
function BlockCard({ block, label, tick }: { block: BlockRow; label: string; tick?: boolean }) {
  const progress = blockProgress(block);
  const done = progress.done;
  const skipped = block.status === "skipped";
  return (
    <li>
      <EventCard
        tone={toneOf(block.color ?? "admin")}
        label={label}
        title={<span className={done || skipped ? "done" : undefined}>{block.title}</span>}
        faded={skipped}
      >
        {done && (
          <span className="rv-done-mark" aria-hidden="true">
            <IconCheck size={14} />
          </span>
        )}
        {tick && (
          <span className="rv-block-ticks">
            <Button
              className="rv-pill"
              aria-pressed={done}
              aria-label={`${block.title}: ${done ? "not done" : "done"}`}
              onClick={() => setBlockStatus(block, doneToggle(block))}
            >
              {done ? "Not done" : "Done"}
            </Button>
            {!done && (
              <Button
                className="rv-pill"
                aria-pressed={skipped}
                aria-label={`${block.title}: ${skipped ? "unskip" : "skip"}`}
                onClick={() => setBlockStatus(block, skipToggle(block))}
              >
                {skipped ? "Unskip" : "Skip"}
              </Button>
            )}
          </span>
        )}
      </EventCard>
    </li>
  );
}

function TodayStep({
  today,
  dayStart,
  tomorrow,
  nowMs,
  open,
  next,
}: {
  today: string;
  dayStart: number;
  tomorrow: string;
  nowMs: number;
  /** Open days: the day in one line and what got done; the packer moves what is left. */
  open: boolean;
  next: () => void;
}) {
  const blocks = useLiveQuery<BlockRow & Row>(TODAY_BLOCKS_SQL, [today]);
  const stillOpen = useLiveQuery<{
    id: string;
    title: string;
    carries: number;
    due_date: string;
    due_at: number | null;
  }>(OPEN_DUE_SQL, [today]);
  const inbox = useLiveQuery<{ id: string; body: string }>(INBOX_TWO_SQL);
  const inboxTotal = useLiveQuery<{ n: number }>(INBOX_COUNT_SQL).rows[0]?.n ?? 0;
  const [lastSort, setLastSort] = useState<{ body: string; choice: SortChoice; undo: Op[] }>();
  const sort = (note: { id: string; body: string }, choice: SortChoice) => {
    const sorted = sortInbox(note, choice, () => ulid());
    void transact("user", sorted.ops, `review:sort:${note.id}`).then(() =>
      setLastSort({ body: note.body, choice, undo: sorted.undo }),
    );
  };
  const undoSort = () => {
    if (!lastSort) return;
    void transact("user", lastSort.undo, "review:sort:undo").then(() => setLastSort(undefined));
  };
  const areas = useLiveQuery<{ id: string; name: string }>(
    "SELECT id, name FROM area_items WHERE deleted_at IS NULL AND active = 1",
  );
  const strict = strictOrNull(useLiveQuery<{ value_json: string | null }>(STRICT_SQL)) ?? true;
  // Guesses belong to the notes they were asked for; new loose ends can ask again.
  const shown = inbox.rows.map((note) => note.id).join(",");
  const [asked, setAsked] = useState<{
    for: string;
    guesses: Map<string, CaptureGuess> | "asking";
  } | null>(null);
  const guesses = asked && asked.for === shown ? asked.guesses : null;
  const [guessNote, setGuessNote] = useState("");
  const suggest = () => {
    const forNotes = shown;
    setAsked({ for: forNotes, guesses: "asking" });
    void ask(CAPTURE, {
      notes: inbox.rows.map((note) => ({ ref: note.id, body: note.body })),
      areas: areas.rows,
    }).then((result) => {
      if (result.ok) {
        setAsked({
          for: forNotes,
          guesses: new Map(result.value.items.map((item) => [item.ref, item])),
        });
        setGuessNote(result.value.items.length ? "" : "No suggestions.");
      } else {
        setAsked(null);
        setGuessNote(aiUnavailable(result.code));
      }
    });
  };
  const focus = useLiveQuery<{ n: number }>(FOCUS_DONE_SQL, [dayStart]);

  const visible = blocks.rows.filter((b) => b.kind !== "rest");
  const sessions = focus.rows[0]?.n ?? 0;

  return (
    <div className="rv-step-body">
      <div className="rv-grid">
        {open ? (
          <DayCard today={today} dayStart={dayStart} nowMs={nowMs} />
        ) : (
          <section className="card rv-card rv-wide" aria-labelledby="today-step">
            <PanelHead
              id="today-step"
              icon={<IconClock size={18} />}
              title="Today"
              sub={`${sessions} focus session${sessions === 1 ? "" : "s"} done.`}
            />
            {visible.length === 0 ? (
              <p className="empty">No blocks today. Blocks from your routine show here.</p>
            ) : (
              <ul className="rv-blocks">
                {visible.map((block) => (
                  <BlockCard
                    key={block.id}
                    block={block}
                    label={`${time.format(block.start_at)} · ${blockState(block)}`}
                    tick={block.kind !== "fixed" && !isReviewBlock(block)}
                  />
                ))}
              </ul>
            )}
          </section>
        )}

        {!open && stillOpen.rows.length > 0 && (
          <section className="card rv-card" aria-labelledby="still-open">
            <PanelHead
              id="still-open"
              title="Still open"
              sub="Tick what you did"
              action={<span className="badge">{stillOpen.rows.length}</span>}
            />
            <ul className="task-rows">
              {stillOpen.rows.map((task) => (
                <li key={task.id} className="task">
                  <label>
                    <input
                      type="checkbox"
                      checked={false}
                      onChange={() =>
                        void transact("user", [
                          {
                            op: "update",
                            table: "task_items",
                            id: task.id,
                            values: { status: "done", completed_at: systemClock.now() },
                          },
                        ])
                      }
                    />
                    <span>{task.title}</span>
                  </label>
                </li>
              ))}
            </ul>
          </section>
        )}

        {(inbox.rows.length > 0 || lastSort) && (
          <section className="card rv-card" aria-labelledby="loose-ends">
            <PanelHead
              id="loose-ends"
              title="Loose ends"
              sub="Make each one a task, a note, or drop it"
              action={
                inbox.rows.length > 0 ? (
                  <span className="badge">{inboxBadge(inbox.rows.length, inboxTotal)}</span>
                ) : undefined
              }
            />
            {lastSort && (
              <p className="meta rv-sorted" role="status">
                {SORTED[lastSort.choice]}: {lastSort.body}{" "}
                <button type="button" className="link-btn" onClick={undoSort}>
                  Undo
                </button>
              </p>
            )}
            {(!strict && guesses === null) || guesses === "asking" || guessNote ? (
              <p className="rv-ai">
                {!strict && guesses === null && (
                  <Button className="rv-pill rv-ai-btn" onClick={suggest}>
                    Suggest with AI
                  </Button>
                )}
                {guesses === "asking" && <span className="meta">Asking…</span>}
                {guessNote && <span className="meta">{guessNote}</span>}
              </p>
            ) : null}
            <ul className="rv-sort-rows">
              {inbox.rows.map((note) => (
                <li key={note.id}>
                  <span className="rv-sort-body">{note.body}</span>
                  <span className="rv-sort">
                    {guesses instanceof Map && guesses.get(note.id) && (
                      <GuessButton
                        note={note}
                        guess={guesses.get(note.id) as CaptureGuess}
                        areaIds={areas.rows.map((area) => area.id)}
                      />
                    )}
                    {(["task", "note", "drop"] as const).map((choice) => (
                      <Button
                        key={choice}
                        className={`rv-pick rv-pick-${choice}${choice === "drop" ? " btn-ghost btn-danger" : ""}`}
                        onClick={() => sort(note, choice)}
                      >
                        {choice === "task" ? "Task" : choice === "note" ? "Note" : "Drop"}
                      </Button>
                    ))}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>

      <div className="rv-foot">
        {!open && stillOpen.rows.length > 0 && (
          <Button
            onClick={() => {
              void transact("user", carryOps(stillOpen.rows, tomorrow), "review").then(next);
            }}
          >
            All the rest to tomorrow
          </Button>
        )}
        <Button primary onClick={next}>
          Next
        </Button>
      </div>
    </div>
  );
}

function SpendingStep({
  today,
  nowMs,
  next,
}: {
  today: string;
  nowMs: number;
  next: (none: boolean) => void;
}) {
  const spent = useLiveQuery<{
    id: string;
    description: string;
    amount_minor: number;
    currency: string;
  }>(SPENT_LIST_SQL, [today]);
  const chips = useLiveQuery<{
    description: string;
    amount_minor: number;
    category_id: string | null;
    account: string;
    currency: string;
  }>(CHIPS_SQL, [chipsSince(today)]);
  const rateRows = useLiveQuery<{ value_json: string }>(RATES_SQL);
  const [text, setText] = useState("");
  const [unread, setUnread] = useState<string[]>([]);
  const [why, setWhy] = useState<string[]>([]);

  const add = async () => {
    // The same accounts, rates and categories as the capture bar (F3).
    const context = await loadMoneyContext(query);
    const lines = readSpending(text, { nowMs, ...context });
    const left: string[] = [];
    const reasons: string[] = [];
    for (const line of lines) {
      if (!line.parsed) {
        left.push(line.text);
        if (line.why) reasons.push(line.why);
        continue;
      }
      // Store first, parse second: each line lands as a raw capture too.
      await commitCapture(
        line.text,
        toOps(line.parsed, { nowMs, newId: () => ulid() }),
        REVIEW_PARSER,
      );
    }
    setUnread(left);
    setWhy(reasons);
    setText(left.join(", "));
  };

  // Dollars count at the saved rate, not as birr; without a rate they are listed apart (F4).
  const rates = readRates(rateRows.rows[0]?.value_json);
  const { total, conversion } = sumInEtb(
    spent.rows.map((txn) => ({ minor: -txn.amount_minor, currency: txn.currency })),
    rates,
  );
  const notes = conversionNotes(conversion, rates);
  const leftOut = [...conversion.missing.entries()]
    .map(([code, minor]) => ` + ${formatAmount(minor, code)}`)
    .join("");

  return (
    <div className="rv-step-body">
      <div className="rv-grid">
        <section className="card rv-card" aria-labelledby="spending">
          <PanelHead
            id="spending"
            title="What did you spend today?"
            sub={
              spent.rows.length > 0
                ? `${approxAmount(total, notes)}${leftOut} so far`
                : "One line each, comma separated"
            }
          />
          {spent.rows.length > 0 && (
            <ul className="task-rows">
              {spent.rows.map((txn) => (
                <li key={txn.id} className="task">
                  <span>{txn.description}</span>
                  <span className="rv-amount">{formatAmount(-txn.amount_minor, txn.currency)}</span>
                </li>
              ))}
            </ul>
          )}
          <form
            className="rv-inline rv-add"
            onSubmit={(event) => {
              event.preventDefault();
              void add();
            }}
          >
            <input
              aria-label="Spending, comma separated"
              placeholder="lunch 120, taxi 40"
              value={text}
              onChange={(event) => setText(event.target.value)}
            />
            <Button type="submit" className="rv-dark">
              Add
            </Button>
          </form>
          {unread.length > 0 && (
            <p role="alert" className="error">
              Couldn&apos;t read: {unread.join(", ")}.{" "}
              {why.length > 0 ? why.join(" ") : "Write it as “what amount”."}
            </p>
          )}
        </section>

        {chips.rows.length > 0 && (
          <section className="card rv-card" aria-labelledby="spend-again">
            <PanelHead id="spend-again" title="Again today?" sub="Tap one to add it" />
            <div className="rv-chips">
              {chips.rows.map((chip) => (
                <Button
                  key={`${chip.description}:${chip.amount_minor}`}
                  className="rv-chip"
                  onClick={() =>
                    void transact("user", chipOps(chip, today, systemClock.now(), ulid()))
                  }
                >
                  {chip.description} {formatAmount(-chip.amount_minor, chip.currency)}
                </Button>
              ))}
            </div>
          </section>
        )}
      </div>
      <div className="rv-foot">
        {spent.rows.length === 0 ? (
          <Button primary onClick={() => next(true)}>
            Nothing
          </Button>
        ) : (
          <Button primary onClick={() => next(false)}>
            Next
          </Button>
        )}
      </div>
    </div>
  );
}

/** A command that ran, with the undo of the replan it caused (F15), if any. */
type Ran = CommandResult & { undoReplan?: Op[] };

/**
 * Plain commands in the free text (time-first §1 rule 9), each against the
 * plan as it is after the one before. Lines that aren't commands, or name
 * nothing on the plan, come back to go to the AI as they were.
 */
async function runCommands(
  text: string,
  today: string,
  tomorrow: string,
): Promise<{ done: Ran[]; rest: string[] }> {
  const { commands, rest } = readLines(text);
  const done: Ran[] = [];
  for (const { line, command } of commands) {
    const [todayBlocks, tomorrowBlocks, tasks] = await Promise.all([
      query<CommandBlock & Row>(TODAY_BLOCKS_SQL, [today]),
      query<CommandBlock & Row>(TODAY_BLOCKS_SQL, [tomorrow]),
      query<CommandTask & Row>(COMMAND_TASKS_SQL),
    ]);
    const result = planCommand(command, {
      today,
      tomorrow,
      blocks: { today: todayBlocks, tomorrow: tomorrowBlocks },
      tasks,
      newId: () => ulid(),
    });
    if (!result) {
      rest.push(line);
      continue;
    }
    if (result.ops.length > 0) await transact("user", result.ops, "review:command");
    // A block moved onto the planner's blocks: they make room around it (F15).
    const placed = result.ops.find(
      (op) => op.table === "day_blocks" && op.op !== "delete" && "start_at" in op.values,
    );
    if (command.kind === "move" && placed && placed.op !== "delete") {
      const undoReplan = await replanAround(
        query,
        (ops) => transact("system", ops, "day-plan"),
        logicalDate(placed.values.start_at as number),
        placed.id,
        () => ulid(),
        systemClock.now(),
      );
      done.push(undoReplan ? { ...result, undoReplan } : result);
      continue;
    }
    done.push(result);
  }
  return { done, rest };
}

function TomorrowStep({
  tomorrow,
  dayOff,
  open,
  done,
}: {
  tomorrow: string;
  dayOff: boolean;
  /** Open days: "Tomorrow starts with" in place of the Top 3. */
  open: boolean;
  done: (mind: string) => void;
}) {
  const start = logicalDayStart(tomorrow);
  const [ready, setReady] = useState(false);
  const [mind, setMind] = useState("");
  const [results, setResults] = useState<{ id: string; result: Ran; undone: boolean }[]>([]);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  // The text left after the last run: pressing again sends it on unchanged,
  // so a line that reads like a command but names nothing never traps you.
  const [leftover, setLeftover] = useState<string | null>(null);

  // "Looks good": commands first; whatever is left goes on as your note.
  const submit = () => {
    if (busy) return;
    const text = mind.trim();
    if (!text || text === leftover || readLines(text).commands.length === 0) {
      done(text);
      return;
    }
    setBusy(true);
    setFailed(null);
    const today = logicalDate(start - 60 * 60 * 1000);
    void runCommands(text, today, tomorrow)
      .then(({ done: ran, rest }) => {
        // Nothing on the plan matched: the text goes on as it was.
        if (ran.length === 0) {
          done(text);
          return;
        }
        setLeftover(rest.join("\n"));
        setResults((old) => [
          ...old,
          ...ran.map((result) => ({ id: ulid(), result, undone: false })),
        ]);
        setMind(rest.join("\n"));
      })
      .catch((error: unknown) =>
        setFailed(
          `Couldn't change the plan: ${error instanceof Error ? error.message : String(error)}`,
        ),
      )
      .finally(() => setBusy(false));
  };
  const undo = (id: string) => {
    const entry = results.find((r) => r.id === id);
    if (!entry || entry.undone) return;
    // The replan the command caused goes back as the system's, so its blocks
    // aren't counted as yours (F15); then the command's own undo.
    const undoReplan = entry.result.undoReplan;
    void (undoReplan ? replanUndoOps(query, undoReplan) : Promise.resolve([]))
      .then((ops) => (ops.length > 0 ? transact("system", ops, "day-plan") : undefined))
      .then(() => transact("user", entry.result.undo, "review:command:undo"))
      .then(() => setResults((old) => old.map((r) => (r.id === id ? { ...r, undone: true } : r))))
      .catch((error: unknown) =>
        setFailed(`Couldn't undo: ${error instanceof Error ? error.message : String(error)}`),
      );
  };

  // Tomorrow's plan from the routine, the same way Today makes it.
  useEffect(() => {
    void ensureDayPlan(
      query,
      (ops) => transact("system", ops, "day-plan"),
      start + 60 * 60 * 1000,
      () => ulid(),
    )
      .catch((error: unknown) => console.error("could not plan tomorrow", error))
      .finally(() => setReady(true));
  }, [start]);

  const blocks = useLiveQuery<BlockRow & Row>(TODAY_BLOCKS_SQL, [tomorrow]);
  const top = useLiveQuery<{ id: string; title: string }>(
    todayTopSql,
    todayParams(start + 60 * 60 * 1000),
  );

  const tomorrowBlocks = blocks.rows.filter((b) => b.kind !== "rest");

  return (
    <div className="rv-step-body">
      <div className="rv-grid">
        <section className="card rv-card rv-wide" aria-labelledby="tomorrow">
          <PanelHead id="tomorrow" icon={<IconClock size={18} />} title="Tomorrow" />
          {!ready ? (
            <p className="meta">Planning tomorrow…</p>
          ) : tomorrowBlocks.length === 0 ? (
            <p className="empty">
              {open
                ? "Nothing at a set time tomorrow."
                : "No blocks for tomorrow yet. Blocks from your routine show here."}
            </p>
          ) : (
            <ul className="rv-blocks">
              {tomorrowBlocks.map((block) => (
                <BlockCard
                  key={block.id}
                  block={block}
                  label={`${time.format(block.start_at)}–${time.format(block.end_at)}`}
                />
              ))}
            </ul>
          )}
        </section>
        {ready && open && <TomorrowStart tomorrow={tomorrow} />}
        {ready && !open && top.rows.length > 0 && (
          <section className="card rv-card" aria-labelledby="tomorrow-top">
            <PanelHead id="tomorrow-top" title="Top 3" />
            <ol className="rv-top">
              {top.rows.map((task) => (
                <li key={task.id}>{task.title}</li>
              ))}
            </ol>
          </section>
        )}
        <RollQuestion tomorrow={tomorrow} dayOff={dayOff} />
        <section className="card rv-card" aria-label="On your mind">
          <label className="field">
            <span>Anything on your mind? (optional)</span>
            <textarea value={mind} rows={3} onChange={(event) => setMind(event.target.value)} />
          </label>
          <p className="meta rv-command-hint">
            Plain commands change the plan first: “move gym to 6pm”, “move tomorrow&apos;s check
            email to 9am”, “skip quran tomorrow”.
          </p>
          {results.length > 0 && (
            <ul className="rv-commands" aria-label="What changed" role="status">
              {results.map(({ id, result, undone }) => (
                <li key={id}>
                  <span className={undone ? "done" : undefined}>{result.said}</span>
                  {result.undo.length > 0 &&
                    (undone ? (
                      <span className="meta"> Undone.</span>
                    ) : (
                      <button type="button" className="link-btn" onClick={() => undo(id)}>
                        Undo
                      </button>
                    ))}
                </li>
              ))}
            </ul>
          )}
          {failed && (
            <p role="alert" className="error">
              {failed}
            </p>
          )}
        </section>
      </div>
      <div className="rv-foot">
        <Button primary disabled={busy} onClick={submit}>
          Looks good
        </Button>
      </div>
    </div>
  );
}

type RolledRow = {
  id: string;
  title: string;
  status: string;
  carries: number;
  planned_date: string | null;
  area_id: string | null;
  estimate_min: number | null;
  due_date: string | null;
  project_id: string | null;
  deadline_stale: number;
};

/**
 * The 3-roll question (T-100): a task moved to tomorrow for the third time is
 * asked about once, tonight: [Smaller] (the AI split, undone from Tasks →
 * Dropped), [Someday] or [Drop], each with Undo. Never on a day off.
 */
function RollQuestion({ tomorrow, dayOff }: { tomorrow: string; dayOff: boolean }) {
  // Read once, so an answered task stays in the card with its Undo.
  const [rows, setRows] = useState<RolledRow[] | null>(null);
  const [splitting, setSplitting] = useState<string | null>(null);
  const [answered, setAnswered] = useState<Map<string, { said: string; undo: Op[] | null }>>(
    () => new Map(),
  );
  useEffect(() => {
    // Never on a day off.
    if (dayOff) return;
    let live = true;
    const today = shiftDate(tomorrow, -1);
    void query<RolledRow & Row>(ROLLED_SQL, [tomorrow, logicalDayStart(today)])
      .then((found) => {
        if (live) setRows(found);
      })
      .catch(() => {
        if (live) setRows([]);
      });
    return () => {
      live = false;
    };
  }, [tomorrow, dayOff]);
  if (dayOff || !rows || rows.length === 0) return null;
  const say = (id: string, said: string, undo: Op[] | null) =>
    setAnswered((old) => new Map(old).set(id, { said, undo }));
  const answer = (task: RolledRow, choice: RollAnswer) => {
    const { ops, undo } = rollAnswerOps(task, choice);
    void transact("user", ops, `review:rolls:${task.id}`).then(() =>
      say(task.id, choice === "someday" ? "Moved to Someday." : "Dropped.", undo),
    );
  };
  const undo = (id: string) => {
    const back = answered.get(id)?.undo;
    if (!back) return;
    void transact("user", back, `review:rolls:${id}:undo`).then(() =>
      setAnswered((old) => {
        const next = new Map(old);
        next.delete(id);
        return next;
      }),
    );
  };
  return (
    <section className="card rv-card" aria-labelledby="rolled">
      <PanelHead id="rolled" title="Moved three times" sub="Smaller, someday, or drop it?" />
      <ul className="task-rows">
        {rows.map((task) => {
          const said = answered.get(task.id);
          return (
            <li key={task.id} className="task">
              <span>{task.title}</span>
              {said ? (
                <span className="rv-actions">
                  <span className="meta">{said.said}</span>
                  {said.undo && (
                    <button type="button" className="link-btn" onClick={() => undo(task.id)}>
                      Undo
                    </button>
                  )}
                </span>
              ) : splitting === task.id ? (
                <SplitTask
                  task={task}
                  onClose={() => {
                    setSplitting(null);
                    void query<{ status: string }>("SELECT status FROM task_items WHERE id = ?", [
                      task.id,
                    ]).then(([row]) => {
                      if (row?.status === "dropped")
                        say(task.id, "Split into steps. Undo it from Tasks → Dropped.", null);
                    });
                  }}
                />
              ) : (
                <span className="rv-actions">
                  <Button
                    className="rv-pill"
                    disabled={!task.estimate_min}
                    title={
                      task.estimate_min ? undefined : "Give it an estimate first (Tasks → Edit)"
                    }
                    onClick={() => setSplitting(task.id)}
                  >
                    Smaller
                  </Button>
                  <Button className="rv-pill" onClick={() => answer(task, "someday")}>
                    Someday
                  </Button>
                  <Button
                    className="rv-pill btn-ghost btn-danger"
                    onClick={() => answer(task, "dropped")}
                  >
                    Drop
                  </Button>
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

const KIND_LABEL = { task: "Task", note: "Note", idea: "Idea" } as const;

/** One AI guess for a loose end: shown, used only when you press it. */
function GuessButton({
  note,
  guess,
  areaIds,
}: {
  note: { id: string; body: string };
  guess: CaptureGuess;
  areaIds: string[];
}) {
  const area = guess.area && areaIds.includes(guess.area) ? ` · #${guess.area}` : "";
  const when = guess.when_text ? ` · ${guess.when_text}` : "";
  return (
    <Button
      className="rv-guess"
      title={`AI, ${guess.confidence} confidence`}
      onClick={() =>
        void transact(
          "user",
          acceptGuessOps(note, guess, areaIds, systemClock.now(), () => ulid()),
          `review:ai:${note.id}`,
        )
      }
    >
      {KIND_LABEL[guess.kind]}: {guess.title}
      {area}
      {when}
    </Button>
  );
}

const DONE_TODAY_SQL =
  "SELECT count(*) AS n FROM task_items WHERE deleted_at IS NULL AND status = 'done' AND completed_at >= ?";

/** A short reply to what is on your mind; the review closes after it. */
function ReplyStep({
  mind,
  energy,
  dayStart,
  onClose,
}: {
  mind: string;
  energy: number | null;
  dayStart: number;
  onClose: () => void;
}) {
  const [text, setText] = useState<string | null>(null);
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    let live = true;
    // Plan §7.1: if the AI isn't back within 4 s, the plain text shows.
    const timer = setTimeout(() => setWaited(true), 4000);
    void query<{ n: number }>(DONE_TODAY_SQL, [dayStart])
      .then(([row]) => ask(REVIEW, { mind, energy, doneToday: row?.n ?? 0 }))
      .then((result) => {
        if (live && result.ok) setText(result.value.reply);
        else if (live) setWaited(true);
      });
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [mind, energy, dayStart]);
  return (
    <main className="page plan-review">
      <section className="canvas rv rv-reply" aria-labelledby="saved">
        <h1 id="saved" className="page-title">
          Saved for <span className="soft">tomorrow</span>
        </h1>
        <blockquote className="rv-mind">{mind}</blockquote>
        {text ? (
          <p className="ai-text">{text}</p>
        ) : waited ? (
          <p>Noted. Sleep well.</p>
        ) : (
          <p className="meta">…</p>
        )}
        <div className="rv-foot">
          <Button primary onClick={onClose}>
            Good night
          </Button>
        </div>
      </section>
    </main>
  );
}
