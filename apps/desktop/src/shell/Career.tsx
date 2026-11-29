/**
 * The career engine on screen (T-104, R-FWD-02): after an interview Today
 * asks how it went and for the questions they asked; three days before a
 * holiday it asks Off, Light or Work; Cheat sheets gets the drill (one due
 * card at a time) and the story bank with AI STAR drafts. The logic is in
 * features/career and features/plan/seasons.ts; this only draws and writes ops.
 */
import { useEffect, useRef, useState } from "react";

import { systemClock } from "../kernel/clock";
import { type Op, transact } from "../kernel/db";
import { ulid } from "../kernel/ulid";
import { ask } from "../features/ai/ask";
import { aiUnavailable } from "../features/ai/codes";
import { STRICT_SQL, strictOrNull } from "../features/ai/strict";
import { STAR, STAR_PARTS } from "../features/ai/touchpoints";
import {
  AFTER_SQL,
  type AfterRow,
  companyOf,
  OUTCOMES,
  outcomeOp,
  questionsOps,
} from "../features/career/interview";
import {
  ALL_CARDS_SQL,
  answerOp,
  type Answer,
  DUE_CARDS_SQL,
  DUE_COUNT_SQL,
  type DrillCard,
  drillKey,
  dueLabel,
  INTERVALS,
  newCardOp,
  nextBox,
} from "../features/career/drill";
import {
  applyDraft,
  formOf,
  saveOps,
  STAR_LABELS,
  starFacts,
  type StoryForm,
  type StoryRow,
  STORIES_SQL,
  undoDraft,
} from "../features/career/story";
import { shiftDate } from "../features/plan/carry";
import {
  answerOps,
  ASK_DAYS_AHEAD,
  askText,
  HOLIDAY_ASKED_KEY,
  type HolidayChoice,
  holidayAsk,
  MARKED_SQL,
  readAskedDates,
} from "../features/plan/seasons";
import { PanelHead } from "./kit";
import { Button } from "./ui";
import { useLiveQuery } from "./useLiveQuery";

const SETTING_SQL = "SELECT value_json FROM core_settings WHERE key = ?";

function useWrite() {
  const [busy, setBusy] = useState(false);
  const write = (ops: Op[], context: string, after?: () => void) => {
    if (busy || ops.length === 0) return;
    setBusy(true);
    void transact("user", ops, context)
      .then(() => after?.())
      .catch(() => undefined)
      .finally(() => setBusy(false));
  };
  return { busy, write };
}

/** On Today: "How did Kifiya go?" and the questions they asked, then holidays. */
export function CareerAsks({ today, nowMs }: { today: string; nowMs: number }) {
  return (
    <>
      <AfterInterview today={today} nowMs={nowMs} />
      <HolidayAsk today={today} />
    </>
  );
}

function AfterInterview({ today, nowMs }: { today: string; nowMs: number }) {
  const rows = useLiveQuery<AfterRow & Record<string, string | null>>(AFTER_SQL, [nowMs, today]);
  const [text, setText] = useState("");
  const { busy, write } = useWrite();
  const row = rows.rows[0];
  if (!row) return null;
  const company = companyOf(row.title);
  if (!row.interview_outcome)
    return (
      <p className="row meta notice" role="status">
        How did the {company} interview go?
        {OUTCOMES.map(({ outcome, label }) => (
          <Button
            key={outcome}
            disabled={busy}
            onClick={() =>
              write([outcomeOp(row.id, outcome, systemClock.now())], `interview:${row.id}`)
            }
          >
            {label}
          </Button>
        ))}
      </p>
    );
  const save = () =>
    write(
      questionsOps(row, text, today, systemClock.now(), () => ulid()),
      `interview:${row.id}`,
      () => setText(""),
    );
  return (
    <form
      className="notice career-questions"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      <label className="field">
        <span>Note the questions {company} asked: one a line, each becomes a drill card.</span>
        <textarea
          rows={3}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
              event.preventDefault();
              save();
            }
          }}
        />
      </label>
      <div className="row">
        <Button type="submit" primary disabled={busy || !text.trim()}>
          Save cards (Ctrl+Enter)
        </Button>
        <Button
          disabled={busy}
          onClick={() =>
            write(
              questionsOps(row, "", today, systemClock.now(), () => ulid()),
              "interview",
            )
          }
        >
          Skip
        </Button>
      </div>
    </form>
  );
}

function HolidayAsk({ today }: { today: string }) {
  const asked = useLiveQuery<{ value_json: string }>(SETTING_SQL, [HOLIDAY_ASKED_KEY]);
  const marked = useLiveQuery<{ logical_date: string }>(MARKED_SQL, [
    today,
    shiftDate(today, ASK_DAYS_AHEAD),
  ]);
  const { busy, write } = useWrite();
  if (asked.loading || marked.loading) return null;
  const askedDates = readAskedDates(asked.rows[0]?.value_json);
  const holiday = holidayAsk(
    today,
    askedDates,
    marked.rows.map((row) => row.logical_date),
  );
  if (!holiday) return null;
  const choose = (choice: HolidayChoice) =>
    write(answerOps(holiday, choice, askedDates), `holiday:${holiday.date}`);
  return (
    <p className="row meta notice" role="status">
      {askText(holiday)}:
      <Button disabled={busy} onClick={() => choose("off")}>
        Off
      </Button>
      <Button disabled={busy} onClick={() => choose("light")}>
        Light
      </Button>
      <Button disabled={busy} onClick={() => choose("work")}>
        Work
      </Button>
    </p>
  );
}

/** "3 cards due" next to the drill prep task. */
export function DrillDue({ today }: { today: string }) {
  const count = useLiveQuery<{ n: number }>(DUE_COUNT_SQL, [today]);
  const label = dueLabel(count.rows[0]?.n ?? 0);
  return label ? <span className="meta"> · {label}</span> : null;
}

// --- Cheat sheets: the drill -----------------------------------------------------------

/** Due cards one at a time: the question, Space shows the answer, 1 Again, 2 Good. */
export function Drill({ today }: { today: string }) {
  const due = useLiveQuery<DrillCard & Record<string, string | number | null>>(DUE_CARDS_SQL, [
    today,
  ]);
  const all = useLiveQuery<DrillCard & Record<string, string | number | null>>(ALL_CARDS_SQL);
  const [revealed, setRevealed] = useState(false);
  const [adding, setAdding] = useState<{ question: string; answer: string }>();
  const { busy, write } = useWrite();
  const card = due.rows[0];

  const answer = (choice: Answer) => {
    if (!card) return;
    write([answerOp(card, choice, today, systemClock.now())], `drill:${card.id}`, () =>
      setRevealed(false),
    );
  };

  useEffect(() => {
    if (!card || adding) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
      const active = document.activeElement;
      if (active && active !== document.body && !active.closest(".drill-card")) return;
      if (active instanceof HTMLButtonElement && event.key !== "1" && event.key !== "2") return;
      const action = drillKey(event.key, revealed);
      if (!action) return;
      event.preventDefault();
      if (action === "reveal") setRevealed(true);
      else answer(action);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  return (
    <section className="card pr-card drill" aria-label="Drill">
      <PanelHead
        title="Drill"
        sub={
          due.rows.length > 0
            ? `${dueLabel(due.rows.length)} · ${all.rows.length} in all`
            : `${all.rows.length} card${all.rows.length === 1 ? "" : "s"} · none due today`
        }
        action={
          !adding && (
            <Button onClick={() => setAdding({ question: "", answer: "" })}>Add card</Button>
          )
        }
      />
      {adding ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!adding.question.trim()) return;
            write([newCardOp(adding.question, adding.answer, today, ulid())], "drill", () =>
              setAdding(undefined),
            );
          }}
        >
          <label className="field">
            <span>Question</span>
            <input
              // eslint-disable-next-line jsx-a11y/no-autofocus -- opened on request
              autoFocus
              value={adding.question}
              onChange={(event) => setAdding({ ...adding, question: event.target.value })}
            />
          </label>
          <label className="field">
            <span>Answer (your points)</span>
            <textarea
              rows={3}
              value={adding.answer}
              onChange={(event) => setAdding({ ...adding, answer: event.target.value })}
            />
          </label>
          <div className="pr-card-foot">
            <Button className="btn-ghost" onClick={() => setAdding(undefined)}>
              Cancel
            </Button>
            <Button type="submit" className="rv-dark" disabled={busy || !adding.question.trim()}>
              Save
            </Button>
          </div>
        </form>
      ) : card ? (
        <div className="drill-card">
          <p className="drill-q">{card.title}</p>
          {revealed ? (
            <>
              <p className="drill-a">{card.body || "No answer written yet."}</p>
              <div className="row">
                <Button disabled={busy} onClick={() => answer("again")}>
                  1 · Again
                </Button>
                <Button primary disabled={busy} onClick={() => answer("good")}>
                  2 · Good
                </Button>
                <span className="meta">
                  Good: due in {INTERVALS[nextBox(card.box, "good") - 1]} days
                </span>
              </div>
            </>
          ) : (
            <Button primary onClick={() => setRevealed(true)}>
              Show answer (Space)
            </Button>
          )}
        </div>
      ) : (
        <p className="empty">
          {all.rows.length === 0
            ? "No cards yet. After an interview, the questions you note become cards."
            : "All done for today."}
        </p>
      )}
    </section>
  );
}

// --- Cheat sheets: the story bank ---------------------------------------------------------

/** Stories with Situation, Task, Action, Result; the AI can draft the four from your words. */
export function Stories() {
  const rows = useLiveQuery<StoryRow & Record<string, string | null>>(STORIES_SQL);
  const strictRows = useLiveQuery<{ value_json: string | null }>(STRICT_SQL);
  const strict = strictOrNull(strictRows);
  const [editing, setEditing] = useState<{ id: string | null; form: StoryForm }>();
  const [drafting, setDrafting] = useState<string>();
  const { busy, write } = useWrite();
  // Bumped each time the editor opens or closes: a draft that comes back after
  // Cancel, or after another story was opened, is dropped.
  const session = useRef(0);
  const open = (id: string | null, form: StoryForm) => {
    session.current += 1;
    setDrafting(undefined);
    setEditing({ id, form });
  };
  const close = () => {
    session.current += 1;
    setDrafting(undefined);
    setEditing(undefined);
  };

  const draft = () => {
    if (!editing || strict !== false) return;
    const facts = starFacts(editing.form);
    if (!facts) return;
    const mine = session.current;
    setDrafting("Drafting…");
    void ask(STAR, facts).then((result) => {
      if (session.current !== mine) return;
      if (result.ok) {
        // Onto the form as it is now: typing during the draft stays.
        setEditing((current) =>
          current ? { ...current, form: applyDraft(current.form, result.value) } : current,
        );
        setDrafting(undefined);
      } else setDrafting(aiUnavailable(result.code));
    });
  };

  const save = () => {
    if (!editing) return;
    const ops = saveOps(editing.form, editing.id, () => ulid());
    if (!ops) {
      close();
      return;
    }
    write(ops, `story:${editing.id ?? "new"}`, close);
  };

  return (
    <section className="card pr-card stories" aria-label="Stories">
      <PanelHead
        title="Stories"
        sub="For “tell me about a time…”: Situation, Task, Action, Result"
        action={
          !editing && <Button onClick={() => open(null, formOf(undefined))}>New story</Button>
        }
      />
      {editing ? (
        // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Escape cancels; keydown bubbles from its fields
        <form
          onKeyDown={(event) => {
            if (event.key === "Escape") close();
          }}
          onSubmit={(event) => {
            event.preventDefault();
            save();
          }}
        >
          <label className="field">
            <span>Name</span>
            <input
              // eslint-disable-next-line jsx-a11y/no-autofocus -- opened on request
              autoFocus
              value={editing.form.title}
              onChange={(event) =>
                setEditing({ ...editing, form: { ...editing.form, title: event.target.value } })
              }
            />
          </label>
          <label className="field">
            <span>What happened, in your own rough words</span>
            <textarea
              rows={3}
              value={editing.form.body}
              onChange={(event) =>
                setEditing({ ...editing, form: { ...editing.form, body: event.target.value } })
              }
            />
          </label>
          <div className="row">
            <Button
              disabled={strict !== false || !editing.form.body.trim() || drafting === "Drafting…"}
              onClick={draft}
            >
              Draft STAR with AI
            </Button>
            {editing.form.beforeDraft && (
              <Button onClick={() => setEditing({ ...editing, form: undoDraft(editing.form) })}>
                Undo draft
              </Button>
            )}
            {strict === true && (
              <span className="meta">Strict mode keeps your stories on this PC.</span>
            )}
            {drafting && <span className="meta">{drafting}</span>}
          </div>
          {STAR_PARTS.map((part) => (
            <label key={part} className="field">
              <span>{STAR_LABELS[part]}</span>
              <textarea
                rows={2}
                value={editing.form.star[part]}
                onChange={(event) =>
                  setEditing({
                    ...editing,
                    form: {
                      ...editing.form,
                      star: { ...editing.form.star, [part]: event.target.value },
                    },
                  })
                }
              />
            </label>
          ))}
          <div className="pr-card-foot">
            <Button className="btn-ghost" onClick={close}>
              Cancel
            </Button>
            <Button type="submit" className="rv-dark" disabled={busy}>
              Save
            </Button>
          </div>
        </form>
      ) : rows.rows.length === 0 ? (
        <p className="empty">No stories yet. Write one in rough words; the AI can shape it.</p>
      ) : (
        <ul className="cheat-lines pr-lines">
          {rows.rows.map((row) => (
            <li key={row.id} className="pr-hit">
              <span className="grow">{row.title ?? "Untitled story"}</span>
              <Button onClick={() => open(row.id, formOf(row))}>Edit</Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
