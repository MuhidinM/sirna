/**
 * Plan next week (R-DAY-07): open at the top of This week on Sunday, and any
 * day from "Plan next week". Four steps, each skippable: dump everything
 * (the capture bar's path, line by line), your week (the packed next 7 days,
 * drag to re-date, Finish by…), bars and outcomes, and the first task of the
 * next day. Alt+1 … Alt+4 jump to a step.
 */
import { useEffect, useState } from "react";

import { systemClock } from "../kernel/clock";
import { showDate } from "../kernel/dates";
import { commitCapture, query, replaceCapture, undoCapture } from "../kernel/db";
import { ulid } from "../kernel/ulid";
import { provider } from "../features/ai/ask";
import { isStrict, STRICT_SQL } from "../features/ai/strict";
import { runTask, type TaskResult } from "../features/ai/task";
import { COMMAND, type CommandItem } from "../features/ai/touchpoints";
import { type Alias, aliasAreas, ALIASES_SQL } from "../capture/aliases";
import { parseCapture, PARSER_ID } from "../capture/parse";
import {
  COMMAND_PARSER_ID,
  commandFacts,
  OPEN_ITEMS_SQL,
  type OpenItem,
  proposal,
  restore,
  type Row,
  rowsFor,
  type SmartContext,
} from "../capture/smart";
import { type ClockStyle } from "../capture/when";
import { shiftDate } from "../features/plan/carry";
import { type FinishByUndo } from "../features/plan/finishBy";
import { loadPackInput } from "../features/plan/ledgerRun";
import { formatMinutes } from "../features/plan/now";
import { DAY_TOP_SQL, firstOnOps, type TopPin } from "../features/review/loops";
import { PAST_EFFORT_SQL, type PastTask } from "../features/tasks/estimate";
import { type DumpRead, dumpLines, dumpRows, readDumpLine, smartOps } from "../features/week/dump";
import { moveOps } from "../features/week/model";
import { ForwardBars, ForwardSettings } from "./Forward";
import { LooseEnds, WeekOutcomes } from "./WeekAhead";
import { changeAndPack, repack, undoChange, type WeekData, WeekLedger } from "./WeekLedger";
import { Button } from "./ui";
import { useLiveQuery } from "./useLiveQuery";

const STEPS = ["Dump everything", "Your week", "Bars and outcomes", "Starts with"] as const;

/** How long one line waits for the AI before it stays a note. */
const AI_MS = 8000;

function withTimeout<T>(pending: Promise<TaskResult<T>>): Promise<TaskResult<T>> {
  return Promise.race([
    pending,
    new Promise<TaskResult<T>>((resolve) =>
      setTimeout(() => resolve({ ok: false, code: "timeout" }), AI_MS),
    ),
  ]);
}

/** One line of the dump as it shows for review. */
interface Line {
  read: DumpRead;
  /** Rules and kept lines: saved on accept unless turned off. */
  on: boolean;
  /** A smart line: its note's capture, and the AI's rows once read. */
  rawId?: number;
  rows?: Row[];
  state: "ready" | "reading" | "note";
}

interface Loaded {
  context: SmartContext;
  strict: boolean;
  clockStyle: ClockStyle;
  areas: { id: string; name: string }[];
}

async function loadContext(nowMs: number): Promise<Loaded> {
  const [areas, aliases, past, open, strict, clock] = await Promise.all([
    query<{ id: string; name: string }>(
      "SELECT id, name FROM area_items WHERE active = 1 AND deleted_at IS NULL",
    ),
    query<Alias & Record<string, string | number>>(ALIASES_SQL).catch(() => []),
    query<PastTask & Record<string, string | number | null>>(PAST_EFFORT_SQL).catch(() => []),
    query<{
      id: string;
      title: string;
      kind: "task" | "project";
      due_at: number | null;
      remind_at: number | null;
    }>(OPEN_ITEMS_SQL).catch(() => []),
    query<{ value_json: string | null }>(STRICT_SQL).catch(() => []),
    query<{ value_json: string }>(
      "SELECT value_json FROM core_settings WHERE key = 'capture.clock_style'",
    ).catch(() => []),
  ]);
  let clockStyle: ClockStyle = "western";
  try {
    if (clock[0] && JSON.parse(clock[0].value_json) === "ethiopian") clockStyle = "ethiopian";
  } catch {
    // western
  }
  const openItems: OpenItem[] = open.map(({ id, title, kind, due_at, remind_at }) => ({
    id,
    title,
    kind,
    dueAt: due_at,
    remindAt: remind_at,
  }));
  return {
    areas,
    strict: isStrict(strict),
    clockStyle,
    context: {
      nowMs,
      newId: () => ulid(),
      areas,
      open: openItems,
      parse: { clockStyle, areas: [...areas, ...aliasAreas(aliases, areas)] },
      past,
      aliases,
    },
  };
}

/** Step 1: every line through the capture bar's path; accept the rows. */
function DumpStep({ today, onDone }: { today: string; onDone: () => void }) {
  const [text, setText] = useState("");
  const [lines, setLines] = useState<Line[] | null>(null);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<{ count: number; ids: number[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fail = (failure: unknown) =>
    setError(typeof failure === "string" ? failure : `Couldn't save: ${String(failure)}`);

  const read = async () => {
    const all = dumpLines(text);
    if (!all.length || busy) return;
    setBusy(true);
    setError(null);
    setSaved(null);
    try {
      const nowMs = systemClock.now();
      const ctx = await loadContext(nowMs);
      setLoaded(ctx);
      const reads = all.map((line) =>
        readDumpLine(line, parseCapture(line, { nowMs, ...ctx.context.parse }), {
          nowMs,
          newId: ctx.context.newId,
          areas: ctx.areas,
          ...(ctx.context.past ? { past: ctx.context.past } : {}),
          mode: { strict: ctx.strict },
        }),
      );
      const next: Line[] = reads.map((each) => ({
        read: each,
        on: true,
        state: each.kind === "smart" ? "reading" : "ready",
      }));
      setLines(next);
      // Store first: a line the rules are unsure of is saved as a note now.
      await Promise.all(
        next.map(async (line, index) => {
          if (line.read.kind !== "smart") return;
          const rawId = await commitCapture(line.read.line, line.read.note, PARSER_ID);
          const update = (patch: Partial<Line>) =>
            setLines((now) =>
              now ? now.map((each, at) => (at === index ? { ...each, ...patch } : each)) : now,
            );
          update({ rawId });
          try {
            const facts = commandFacts(
              line.read.line,
              nowMs,
              ctx.areas,
              ctx.context.open,
              ctx.context.aliases ?? [],
            );
            const result = await withTimeout(runTask(COMMAND, facts, provider()));
            const items: CommandItem[] = result.ok
              ? result.value.items.map((item) => restore(item, facts.amounts))
              : [];
            const context = { ...ctx.context };
            if (items.some((item) => item.intent === "finish_by"))
              context.pack = await loadPackInput(query, nowMs);
            const rows = dumpRows(rowsFor(items, context), context);
            update(rows.length ? { rows, state: "ready" } : { state: "note" });
          } catch {
            update({ state: "note" });
          }
        }),
      );
    } catch (failure) {
      fail(failure);
    } finally {
      setBusy(false);
    }
  };

  const accept = async () => {
    if (!lines || !loaded || busy) return;
    setBusy(true);
    setError(null);
    const ids: number[] = [];
    let count = 0;
    try {
      for (const line of lines) {
        const { read: each } = line;
        if (each.kind === "smart") {
          if (line.rawId === undefined) continue;
          const { ops, count: made } = line.rows
            ? smartOps(line.rows, loaded.context)
            : { ops: [], count: 0 };
          if (made) {
            ids.push(await replaceCapture(line.rawId, each.line, ops, COMMAND_PARSER_ID));
            count += made;
          } else ids.push(line.rawId); // kept as a note: Undo takes it back too
          continue;
        }
        if (!line.on) continue;
        ids.push(await commitCapture(each.line, each.ops, PARSER_ID));
        count += 1;
      }
      await repack().catch(() => undefined);
      setSaved({ count, ids });
      setLines(null);
      setText("");
    } catch (failure) {
      fail(failure);
    } finally {
      setBusy(false);
    }
  };

  const undo = async () => {
    if (!saved || busy) return;
    setBusy(true);
    try {
      for (const id of [...saved.ids].reverse()) await undoCapture(id);
      await repack().catch(() => undefined);
      setSaved(null);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : `Couldn't undo: ${String(failure)}`);
    } finally {
      setBusy(false);
    }
  };

  /**
   * Back to the text: the notes this read saved for the AI's lines come out
   * again, so reading the text again doesn't leave a second copy behind.
   */
  const back = async () => {
    if (!lines || busy) return;
    setBusy(true);
    setError(null);
    try {
      for (const line of [...lines].reverse())
        if (line.rawId !== undefined) await undoCapture(line.rawId);
      setLines(null);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : `Couldn't go back: ${String(failure)}`);
    } finally {
      setBusy(false);
    }
  };

  const toggle = (index: number, row?: number) =>
    setLines((now) =>
      now
        ? now.map((line, at) => {
            if (at !== index) return line;
            if (row === undefined || !line.rows) return { ...line, on: !line.on };
            return {
              ...line,
              rows: line.rows.map((each, r) => (r === row ? { ...each, on: !each.on } : each)),
            };
          })
        : now,
    );

  const label = (row: Row) =>
    loaded ? (proposal(row.item, loaded.context)?.label ?? row.item.title) : row.item.title;

  return (
    <div className="pw-dump">
      {lines ? (
        // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Ctrl+Enter saves, Escape goes back to the text
        <div
          className="pw-dump-rows"
          role="group"
          aria-label="What each line makes"
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
              event.preventDefault();
              void accept();
            } else if (event.key === "Escape") {
              event.preventDefault();
              void back();
            }
          }}
        >
          <ul className="pw-dump-list">
            {lines.map((line, index) => (
              <li key={index} className={`pw-dump-line ${line.state}`}>
                <span className="pw-dump-said">{line.read.line}</span>
                {line.read.kind === "smart" ? (
                  line.state === "reading" ? (
                    <span className="meta">Reading…</span>
                  ) : line.state === "note" || !line.rows ? (
                    <span className="meta">Kept as a note for tonight&apos;s review</span>
                  ) : (
                    <ul className="pw-dump-made">
                      {line.rows.map((row, r) => (
                        <li key={r}>
                          <label>
                            <input
                              type="checkbox"
                              checked={row.on}
                              onChange={() => toggle(index, r)}
                            />{" "}
                            {label(row)}
                          </label>
                        </li>
                      ))}
                    </ul>
                  )
                ) : (
                  <label className="pw-dump-made">
                    <input type="checkbox" checked={line.on} onChange={() => toggle(index)} />{" "}
                    {line.read.label}
                  </label>
                )}
              </li>
            ))}
          </ul>
          <div className="pw-actions">
            <Button
              primary
              disabled={busy || lines.some((line) => line.state === "reading")}
              onClick={() => void accept()}
            >
              {busy ? "Saving…" : "Save these ⌃⏎"}
            </Button>
            <Button disabled={busy} onClick={() => void back()}>
              Back to the text
            </Button>
          </div>
          <p className="meta">
            Lines read by the AI are already kept as notes; saving swaps a note for its rows, and
            going back to the text takes them out.
          </p>
        </div>
      ) : (
        <form
          className="pw-dump-form"
          onSubmit={(event) => {
            event.preventDefault();
            void read();
          }}
        >
          <label className="pw-dump-label" htmlFor="week-dump">
            One thing per line, as you&apos;d type it in the capture bar: &ldquo;payroll report for
            job a by wed&rdquo;, &ldquo;apply to kifiya&rdquo;, &ldquo;off fri&rdquo;.
          </label>
          <textarea
            id="week-dump"
            className="pw-dump-text"
            rows={6}
            value={text}
            placeholder={"call the bank tue\ninvoice for job b ~1h\nrust course 2h"}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                void read();
              }
            }}
          />
          <div className="pw-actions">
            <Button primary type="submit" disabled={busy || dumpLines(text).length === 0}>
              {busy ? "Reading…" : `Read ${dumpLines(text).length || ""} ⌃⏎`.replace("  ", " ")}
            </Button>
            <Button onClick={onDone}>Nothing to add</Button>
          </div>
        </form>
      )}
      {saved && (
        <p className="meta" role="status">
          Saved {saved.count} {saved.count === 1 ? "thing" : "things"} and packed the week.{" "}
          <button type="button" className="link-btn" onClick={() => void undo()}>
            Undo
          </button>{" "}
          <button type="button" className="link-btn" onClick={onDone}>
            See your week →
          </button>
        </p>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <LooseEnds today={today} />
    </div>
  );
}

/** Step 4: the next day's first task, pinned (task_daily_top) as Up next's first. */
function StartsWith({ today, week }: { today: string; week: WeekData }) {
  const date = shiftDate(today, 1);
  const top = useLiveQuery<TopPin & Record<string, string | number>>(DAY_TOP_SQL, [date]);
  const [done, setDone] = useState<{ title: string; undo: FinishByUndo } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const that = week.days.find((day) => day.date === date);
  const later = week.days.filter((day) => day.date > date).flatMap((day) => day.chips);
  const pinned = top.rows.find((row) => row.position === 1)?.task_id;
  const pick = (taskId: string, title: string, from: string | null) => {
    const first = firstOnOps(date, top.rows, taskId);
    const placed = week.placed.get(taskId);
    // From a later day, the task comes to that day too, as your choice.
    const move = from !== date && placed ? moveOps(placed, date) : { ops: [], undo: [] };
    setError(null);
    changeAndPack([...move.ops, ...first.ops], [...first.undo, ...move.undo], `week:first:${date}`)
      .then((undo) => setDone({ title, undo }))
      .catch((failure: unknown) => setError(`Couldn't pin it: ${String(failure)}`));
  };
  const undo = () => {
    if (!done) return;
    const was = done.undo;
    setDone(null);
    undoChange(was).catch((failure: unknown) => setError(`Couldn't undo: ${String(failure)}`));
  };
  const choice = (chip: { taskId: string; title: string; minutes: number }, from: string) => (
    <li key={chip.taskId}>
      <button
        type="button"
        className="pw-first-pick"
        aria-pressed={pinned === chip.taskId}
        onClick={() => pick(chip.taskId, chip.title, from)}
      >
        <b>{chip.title}</b> <span className="meta">{formatMinutes(chip.minutes)}</span>
      </button>
    </li>
  );
  return (
    <div className="pw-step">
      <h3>{showDate(date, today, { weekday: true })} starts with</h3>
      <p className="meta">
        The first task the day offers in Up next. Pick one, or leave it to the packer.
      </p>
      {done && (
        <p className="meta" role="status">
          {done.title} comes first {showDate(date, today, { weekday: true })}.{" "}
          <button type="button" className="link-btn" onClick={undo}>
            Undo
          </button>
        </p>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {that && that.chips.length > 0 ? (
        <ul className="pw-first">{that.chips.map((chip) => choice(chip, date))}</ul>
      ) : (
        <p className="meta">Nothing is packed on that day yet.</p>
      )}
      {later.length > 0 && (
        <details className="pw-first-more">
          <summary>Or bring one forward</summary>
          <ul className="pw-first">
            {later.slice(0, 8).map((chip) => {
              const from = week.days.find((day) => day.chips.includes(chip))?.date ?? null;
              return choice(chip, from ?? "");
            })}
          </ul>
        </details>
      )}
    </div>
  );
}

export function PlanWeek({
  today,
  week,
  nowMs,
  onOpenDay,
  onClose,
}: {
  today: string;
  week: WeekData;
  nowMs: number;
  onOpenDay?: ((date: string) => void) | undefined;
  onClose: () => void;
}) {
  const [step, setStep] = useState(0);
  const go = (next: number) => setStep(Math.max(0, Math.min(STEPS.length - 1, next)));
  // Alt+1 … Alt+4 from anywhere on the page while the flow is open.
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey) return;
      const n = Number(event.key);
      if (n >= 1 && n <= STEPS.length) {
        event.preventDefault();
        setStep(n - 1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return (
    <section className="pw-section pw-plan" aria-labelledby="plan-week">
      <div className="pw-section-head">
        <div>
          <h2 id="plan-week">Plan next week</h2>
          <p className="meta">Four short steps; skip any. Alt+1 … Alt+4 jump to one.</p>
        </div>
        <Button className="btn-ghost" onClick={onClose}>
          Close
        </Button>
      </div>
      <ol className="pw-stepper">
        {STEPS.map((name, index) => (
          <li key={name}>
            <button
              type="button"
              className="pw-stepper-btn"
              aria-current={index === step ? "step" : undefined}
              onClick={() => go(index)}
            >
              <span className="pw-step-no" aria-hidden="true">
                {index + 1}
              </span>
              {index === 3 ? `${showDate(shiftDate(today, 1), today, { weekday: true })}` : name}
            </button>
          </li>
        ))}
      </ol>
      <div className="pw-plan-body">
        {step === 0 && <DumpStep today={today} onDone={() => go(1)} />}
        {step === 1 && (
          <WeekLedger today={today} week={week} onOpenDay={onOpenDay} editable title="Your week" />
        )}
        {step === 2 && (
          <div className="pw-ahead-cols">
            <div className="pw-step">
              <h3>Forward bars</h3>
              <ForwardBars nowMs={nowMs} />
              <ForwardSettings />
            </div>
            <WeekOutcomes today={today} />
          </div>
        )}
        {step === 3 && <StartsWith today={today} week={week} />}
      </div>
      <div className="pw-actions pw-plan-nav">
        {step > 0 && <Button onClick={() => go(step - 1)}>← Back</Button>}
        {step < STEPS.length - 1 ? (
          <Button primary onClick={() => go(step + 1)}>
            Next: {STEPS[step + 1]} →
          </Button>
        ) : (
          <Button primary onClick={onClose}>
            Done
          </Button>
        )}
      </div>
    </section>
  );
}
