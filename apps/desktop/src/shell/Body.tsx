/**
 * Body (#240): the gym, swim and diet plan. The side holds today at a glance
 * and the rest timer; the canvas has the workout for any day of the week,
 * the day's protein and the weigh-ins. The plan is fixed (program.ts);
 * everything you log is undoable through db_tx.
 */
import { type CSSProperties, useEffect, useRef, useState } from "react";
import "../theme/pages/body.css";

import { systemClock } from "../kernel/clock";
import { logicalDate } from "../kernel/dates";
import { type Op, query, transact } from "../kernel/db";
import { shiftDate } from "../features/plan/carry";
import {
  addCounts,
  amountText,
  bodySummary,
  nutrientTotals,
  CHECKS_SQL,
  checkOp,
  clearDayOps,
  exercisesFor,
  foodDayOps,
  foodOp,
  FOOD_SQL,
  goalShare,
  kgText,
  LAST_SETS_SQL,
  lastTimeText,
  paceAdvice,
  parseKg,
  planFor,
  proteinStatus,
  proteinTotal,
  readyToMoveUp,
  ROUTINE_BLOCK_SQL,
  sessionDone,
  sessionPhases,
  type SetRow,
  setOp,
  setsByExercise,
  SETS_SQL,
  type Weighing,
  deleteWeightOp,
  weightOp,
  WEIGHTS_SQL,
} from "../features/body/body";
import {
  type CheckItem,
  type Exercise,
  type Food as FoodItem,
  NUTRIENTS,
  type NutrientKey,
  type PlanDay,
} from "../features/body/program";
import { foodListOps } from "../features/body/foods";
import { type BodyPlan } from "../features/body/plan";
import { useBodyPlan } from "./useBodyPlan";
import { BodySettings } from "./BodySettings";
import { ask } from "../features/ai/ask";
import { aiUnavailable } from "../features/ai/codes";
import { foodFromReply, NUTRITION } from "../features/body/nutrition";
import { ulid } from "../kernel/ulid";
import { PanelHead } from "./kit";
import { Segmented } from "./Nav";
import { Button } from "./ui";
import { useLiveQuery } from "./useLiveQuery";

export type BodyTab = "workout" | "food" | "weight" | "plan";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The logical date, checked each minute so the page rolls over at 03:00. */
function useToday(): string {
  const [today, setToday] = useState(() => logicalDate(systemClock.now()));
  useEffect(() => {
    const id = window.setInterval(() => setToday(logicalDate(systemClock.now())), 60_000);
    return () => window.clearInterval(id);
  }, []);
  return today;
}

/** The plan day of the week `date` falls in, Monday first. */
const weekDates = (date: string, plan: BodyPlan) => {
  const monday = shiftDate(date, 1 - planFor(date, plan).weekday);
  return plan.week.map((_, i) => shiftDate(monday, i));
};

// --- Rest timer -----------------------------------------------------------------------------

interface Timer {
  duration: number;
  left: number;
  running: boolean;
  start: (seconds?: number) => void;
  toggle: () => void;
  reset: () => void;
  setDuration: (seconds: number) => void;
}

function useRestTimer(): Timer {
  const [duration, setDurationState] = useState(90);
  const [left, setLeft] = useState(90);
  const [endAt, setEndAt] = useState<number | null>(null);
  const audio = useRef<AudioContext | null>(null);

  const wake = () => {
    try {
      audio.current ??= new AudioContext();
      if (audio.current.state === "suspended") void audio.current.resume();
    } catch {
      // No sound: the ring still shows 0:00.
    }
  };
  const beep = () => {
    const context = audio.current;
    if (!context) return;
    for (const offset of [0, 0.28, 0.56]) {
      const tone = context.createOscillator();
      const gain = context.createGain();
      tone.frequency.value = 880;
      tone.connect(gain);
      gain.connect(context.destination);
      const at = context.currentTime + offset;
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(0.35, at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.22);
      tone.start(at);
      tone.stop(at + 0.24);
    }
  };

  useEffect(() => {
    if (endAt === null) return;
    const id = window.setInterval(() => {
      const rest = Math.max(0, Math.ceil((endAt - systemClock.now()) / 1000));
      setLeft(rest);
      if (rest === 0) {
        setEndAt(null);
        beep();
      }
    }, 250);
    return () => window.clearInterval(id);
  }, [endAt]);

  return {
    duration,
    left,
    running: endAt !== null,
    start: (seconds) => {
      wake();
      const length = seconds ?? duration;
      setDurationState(length);
      setLeft(length);
      setEndAt(systemClock.now() + length * 1000);
    },
    toggle: () => {
      wake();
      if (endAt !== null) {
        setEndAt(null);
        return;
      }
      const from = left === 0 ? duration : left;
      setLeft(from);
      setEndAt(systemClock.now() + from * 1000);
    },
    reset: () => {
      setEndAt(null);
      setLeft(duration);
    },
    setDuration: (seconds) => {
      setEndAt(null);
      setDurationState(seconds);
      setLeft(seconds);
    },
  };
}

const clock = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

function TimerPanel({ timer }: { timer: Timer }) {
  const share = timer.duration > 0 ? timer.left / timer.duration : 0;
  return (
    <section className="card body-timer" aria-labelledby="body-timer">
      <PanelHead
        id="body-timer"
        title="Rest timer"
        sub="120 s for big lifts, 90 s for arms and raises"
      />
      <div className="body-ring" style={{ "--share": share } as CSSProperties}>
        <span className={timer.left === 0 ? "body-ring-time is-done" : "body-ring-time"}>
          {clock(timer.left)}
        </span>
        <span className="meta">
          {timer.left === 0 ? "Next set" : timer.running ? "Resting" : "Ready"}
        </span>
      </div>
      <div className="body-timer-presets" role="group" aria-label="Rest length">
        {[60, 90, 120].map((seconds) => (
          <Button
            key={seconds}
            aria-pressed={timer.duration === seconds}
            onClick={() => timer.setDuration(seconds)}
          >
            {seconds}s
          </Button>
        ))}
      </div>
      <div className="body-timer-go">
        <Button primary onClick={timer.toggle}>
          {timer.running
            ? "Pause"
            : timer.left > 0 && timer.left < timer.duration
              ? "Resume"
              : "Start"}
        </Button>
        <Button onClick={timer.reset}>Reset</Button>
      </div>
    </section>
  );
}

// --- The page -----------------------------------------------------------------------------

export function Body({ tab: opening = "workout" }: { tab?: BodyTab } = {}) {
  const today = useToday();
  const [tab, setTab] = useState<BodyTab>(opening);
  // The day picked in the week strip; none means today (it follows the 03:00 roll).
  const [picked, setPicked] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const timer = useRestTimer();
  const plan = useBodyPlan();

  const write = (ops: Op[]) =>
    transact("user", ops, "body").then(
      () => setError(null),
      (failure: unknown) => setError(`Couldn't save: ${message(failure)}`),
    );

  const day = planFor(today, plan);
  return (
    <main className="page body-page">
      <div className="layout-split">
        <aside className="side" aria-label="Body today">
          <section className="card body-today" aria-labelledby="body-today">
            <PanelHead id="body-today" title="Today" sub={day.sub} />
            <BodyGlance today={today} onOpen={setTab} />
          </section>
          <TimerPanel timer={timer} />
        </aside>
        <div className="main">
          <section className="canvas body-canvas" aria-labelledby="body-title">
            <header className="canvas-head">
              <h1 id="body-title" className="page-title">
                Body,{" "}
                <span className="soft">
                  {day.full} · {day.label}
                </span>
              </h1>
              <span className="spacer" />
              <Segmented
                label="Body"
                value={tab}
                onChange={setTab}
                options={[
                  { value: "workout", label: "Workout" },
                  { value: "food", label: "Food" },
                  { value: "weight", label: "Weight" },
                  { value: "plan", label: "Plan" },
                ]}
              />
            </header>
            {error && (
              <p className="error" role="alert">
                {error}
              </p>
            )}
            {tab === "workout" && (
              <Workout
                today={today}
                date={picked ?? today}
                onPick={setPicked}
                write={write}
                timer={timer}
              />
            )}
            {tab === "food" && <Food today={today} write={write} />}
            {tab === "weight" && <Weight today={today} write={write} />}
            {tab === "plan" && <BodySettings />}
          </section>
        </div>
      </div>
    </main>
  );
}

/** The day at a glance: the session, protein and weight. On Today and the Body page. */
export function BodyGlance({ today, onOpen }: { today: string; onOpen: (tab: BodyTab) => void }) {
  const sets = useLiveQuery<SetRow>(SETS_SQL, [today]);
  const checks = useLiveQuery<{ item: string }>(CHECKS_SQL, [today]);
  const food = useLiveQuery<{ food_id: string; servings: number }>(FOOD_SQL, [today]);
  const weights = useLiveQuery<Weighing & Record<string, string | number>>(WEIGHTS_SQL);
  const plan = useBodyPlan();
  const summary = bodySummary({
    plan,
    today,
    checked: new Set(checks.rows.map((row) => row.item)),
    sets: sets.rows,
    counts: Object.fromEntries(food.rows.map((row) => [row.food_id, row.servings])),
    weights: weights.rows,
  });
  const max = 140;
  return (
    <ul className="body-glance">
      <li className={summary.workoutDone ? "is-done" : undefined}>
        <button type="button" onClick={() => onOpen("workout")}>
          <span className="meta">{summary.type === "gym" ? "Gym" : "Today"}</span>
          <strong>{summary.label}</strong>
          <span>{summary.workoutDone ? `✓ ${summary.workout}` : summary.workout}</span>
        </button>
      </li>
      <li className={summary.protein >= plan.proteinLow ? "is-done" : undefined}>
        <button type="button" onClick={() => onOpen("food")}>
          <span className="meta">Protein</span>
          <strong>
            {summary.protein} <small>g</small>
          </strong>
          <span className="body-glance-meter" aria-hidden="true">
            <span style={{ width: `${Math.min(100, (summary.protein / max) * 100)}%` }} />
          </span>
          <span>
            of {plan.proteinLow}–{plan.proteinHigh} g
          </span>
        </button>
      </li>
      <li className={summary.weighInDue ? "is-due" : undefined}>
        <button type="button" onClick={() => onOpen("weight")}>
          <span className="meta">Weight</span>
          <strong>{summary.weight ?? "—"}</strong>
          <span>
            {summary.weighInDue
              ? "Weigh in this morning"
              : summary.weight
                ? "Last weigh-in"
                : "No weigh-in yet"}
          </span>
        </button>
      </li>
    </ul>
  );
}

// --- Workout --------------------------------------------------------------------------------

type Write = (ops: Op[]) => Promise<void>;

function Workout({
  today,
  date,
  onPick,
  write,
  timer,
}: {
  today: string;
  date: string;
  onPick: (date: string) => void;
  write: Write;
  timer: Timer;
}) {
  const plan = useBodyPlan();
  const day = planFor(date, plan);
  return (
    <div className="body-workout">
      <div className="body-days" role="tablist" aria-label="Day of the week">
        {weekDates(today, plan).map((when) => {
          const shown = planFor(when, plan);
          return (
            <button
              key={when}
              type="button"
              role="tab"
              aria-selected={when === date}
              className={`body-day body-day-${shown.type}`}
              onClick={() => onPick(when)}
            >
              <strong>{shown.short}</strong>
              <span>{shown.label}</span>
              {when === today && <span className="body-day-dot" aria-label="Today" />}
            </button>
          );
        })}
      </div>
      <h2 className="body-day-title">
        {day.full}: {day.label}
        {day.sub && <span className="meta"> · {day.sub}</span>}
      </h2>
      {day.banner && <p className="body-banner">{day.banner}</p>}
      {day.type === "gym" && (
        <GymDay key={date} day={day} date={date} write={write} timer={timer} />
      )}
      {day.type === "swim" && <SwimDay date={date} write={write} />}
      {day.type === "rest" && <RestDay day={day} plan={plan} />}
    </div>
  );
}

function Checklist({
  items,
  prefix,
  checked,
  date,
  write,
}: {
  items: readonly CheckItem[];
  prefix: string;
  checked: ReadonlySet<string>;
  date: string;
  write: Write;
}) {
  return (
    <ul className="body-checks">
      {items.map((item) =>
        item.group ? (
          <li key={item.id} className="body-check-group">
            {item.text}
          </li>
        ) : (
          <li key={item.id} className={item.indent ? "is-indent" : undefined}>
            <label>
              <input
                type="checkbox"
                checked={checked.has(`${prefix}:${item.id}`)}
                onChange={(event) =>
                  void write([checkOp(date, `${prefix}:${item.id}`, event.target.checked)])
                }
              />
              <span>
                {item.text}
                {item.detail && <span className="meta"> · {item.detail}</span>}
              </span>
            </label>
          </li>
        ),
      )}
    </ul>
  );
}

const PHASE_TITLES = {
  pre: "Pre-gym fuel",
  warm: "Warm-up",
  main: "Main workout",
  cool: "Cool-down",
} as const;

function GymDay({
  day,
  date,
  write,
  timer,
}: {
  day: PlanDay;
  date: string;
  write: Write;
  timer: Timer;
}) {
  const sets = useLiveQuery<SetRow>(SETS_SQL, [date]);
  const last = useLiveQuery<SetRow>(LAST_SETS_SQL, [date]);
  const checks = useLiveQuery<{ item: string }>(CHECKS_SQL, [date]);
  const checked = new Set(checks.rows.map((row) => row.item));
  const byExercise = setsByExercise(sets.rows);
  const before = setsByExercise(last.rows);
  const plan = useBodyPlan();
  const phases = sessionPhases(day, checked, byExercise, plan);
  const done = sessionDone(phases);
  const exercises = exercisesFor(day, plan);
  const cool = day.stretch ? plan.coolDown[day.stretch] : [];
  const firstOpen = phases.findIndex((phase) => phase.done < phase.total);
  const [open, setOpen] = useState<number>(firstOpen === -1 ? 2 : firstOpen);

  // A finished session ticks today's gym routine, so the streak counts it.
  const ticked = useRef(false);
  useEffect(() => {
    if (!done || ticked.current) return;
    ticked.current = true;
    void query<{ id: string }>(ROUTINE_BLOCK_SQL, [date, "gym"])
      .then(([block]) =>
        block
          ? transact(
              "user",
              [{ op: "update", table: "day_blocks", id: block.id, values: { status: "done" } }],
              "body",
            )
          : undefined,
      )
      .catch(() => undefined);
  }, [done, date]);

  const clear = () => {
    if (!window.confirm("Clear this day's ticks and logged sets?")) return;
    void write(clearDayOps(date, checked, sets.rows));
  };

  const body = (index: number) => {
    if (index === 0)
      return (
        <Checklist items={plan.preGym} prefix="pre" checked={checked} date={date} write={write} />
      );
    if (index === 1)
      return (
        <>
          <Checklist
            items={plan.warmUp}
            prefix="warm"
            checked={checked}
            date={date}
            write={write}
          />
          <p className="meta">Exercise 1 today: {exercises[0]?.name}</p>
        </>
      );
    if (index === 2)
      return exercises.map((exercise, i) => (
        <ExerciseCard
          key={exercise.id}
          exercise={exercise}
          n={i + 1}
          date={date}
          sets={byExercise.get(exercise.id) ?? []}
          previous={before.get(exercise.id) ?? []}
          write={write}
          timer={timer}
        />
      ));
    return (
      <>
        <p className="meta">Hold each stretch 25–30 s. Easy tension, no bouncing.</p>
        <Checklist items={cool} prefix="cool" checked={checked} date={date} write={write} />
      </>
    );
  };

  return (
    <div className="body-phases">
      {phases.map((phase, index) => (
        <section
          key={phase.key}
          className={phase.done >= phase.total ? "body-phase is-done" : "body-phase"}
        >
          <button
            type="button"
            className="body-phase-head"
            aria-expanded={open === index}
            onClick={() => setOpen((now) => (now === index ? -1 : index))}
          >
            <span className="body-phase-n">{index}</span>
            <span className="grow">{PHASE_TITLES[phase.key]}</span>
            <span className="meta">
              {phase.done}/{phase.total}
            </span>
          </button>
          {open === index && <div className="body-phase-body">{body(index)}</div>}
        </section>
      ))}
      {done && (
        <p className="body-complete" role="status">
          Session complete. Eat a protein-rich breakfast within the hour.
        </p>
      )}
      <Button onClick={clear}>Clear this day</Button>
    </div>
  );
}

function ExerciseCard({
  exercise,
  n,
  date,
  sets,
  previous,
  write,
  timer,
}: {
  exercise: Exercise;
  n: number;
  date: string;
  sets: readonly (SetRow | undefined)[];
  previous: readonly (SetRow | undefined)[];
  write: Write;
  timer: Timer;
}) {
  const [cues, setCues] = useState(false);
  const lastTime = lastTimeText(exercise, previous);
  const moveUp = readyToMoveUp(exercise, previous);
  const showKg = !exercise.timed && !exercise.bodyweight;
  const done = sets.slice(0, exercise.sets).filter((row) => row?.done === 1).length;
  const save = (setNo: number, patch: Parameters<typeof setOp>[3]) =>
    void write([setOp(date, exercise.id, setNo, patch)]);
  const restButtons = [90, 120];
  return (
    <article className={done === exercise.sets ? "body-exercise is-done" : "body-exercise"}>
      <header className="body-exercise-head">
        <span className="body-exercise-n">{n}</span>
        <div className="grow">
          <h3>{exercise.name}</h3>
          <span className="meta">
            {exercise.star && "★ "}
            {exercise.target}
          </span>
        </div>
        <span className="chip">
          {exercise.sets}×{exercise.reps}
        </span>
      </header>
      {lastTime && <p className="meta">Last time: {lastTime}</p>}
      {moveUp && (
        <p className="body-move-up">
          ↑ You hit {exercise.top} on every set: move up to the next weight today.
        </p>
      )}
      <table className="body-sets">
        <thead>
          <tr>
            <th scope="col">Done</th>
            <th scope="col">Set</th>
            <th scope="col">{showKg ? "kg" : ""}</th>
            <th scope="col">{exercise.timed ? "seconds" : "reps"}</th>
          </tr>
        </thead>
        <tbody>
          {Array.from({ length: exercise.sets }, (_, i) => {
            const row = sets[i];
            const before = previous[i];
            return (
              <tr key={i}>
                <td>
                  <input
                    type="checkbox"
                    aria-label={`${exercise.name} set ${i + 1} done`}
                    checked={row?.done === 1}
                    onChange={(event) => {
                      save(i + 1, { done: event.target.checked });
                      if (event.target.checked) timer.start(exercise.rest);
                    }}
                  />
                </td>
                <td>{i + 1}</td>
                <td>
                  {showKg ? (
                    <input
                      key={`w${row?.weight_g ?? ""}`}
                      className="body-num"
                      inputMode="decimal"
                      aria-label={`Set ${i + 1} weight in kg`}
                      placeholder={before?.weight_g != null ? kgText(before.weight_g) : "–"}
                      defaultValue={row?.weight_g != null ? kgText(row.weight_g) : ""}
                      onBlur={(event) => {
                        const grams = parseKg(event.target.value);
                        if (grams !== (row?.weight_g ?? null)) save(i + 1, { weight_g: grams });
                      }}
                    />
                  ) : (
                    <span className="meta">{exercise.bodyweight ? "body" : ""}</span>
                  )}
                </td>
                <td>
                  <input
                    key={`r${row?.reps ?? ""}`}
                    className="body-num"
                    inputMode="numeric"
                    aria-label={`Set ${i + 1} ${exercise.timed ? "seconds" : "reps"}`}
                    placeholder={before?.reps != null ? String(before.reps) : "–"}
                    defaultValue={row?.reps != null ? String(row.reps) : ""}
                    onBlur={(event) => {
                      const text = event.target.value.trim();
                      const reps = text === "" ? null : Math.max(0, Math.round(Number(text)));
                      if (reps !== null && !Number.isFinite(reps)) return;
                      if (reps !== (row?.reps ?? null)) save(i + 1, { reps });
                    }}
                  />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="body-exercise-foot">
        {restButtons.map((seconds) => (
          <Button
            key={seconds}
            primary={seconds === exercise.rest || (exercise.rest < 90 && seconds === 90)}
            onClick={() => timer.start(seconds)}
          >
            Rest {seconds}s
          </Button>
        ))}
        <span className="spacer" />
        <button
          type="button"
          className="link-btn"
          aria-expanded={cues}
          onClick={() => setCues((on) => !on)}
        >
          Technique & safety cues
        </button>
      </div>
      {cues && (
        <dl className="body-cues">
          <dt>Setup</dt>
          <dd>{exercise.setup}</dd>
          <dt>Movement</dt>
          <dd>{exercise.move}</dd>
          <dt className="body-mistake">Key mistake to avoid</dt>
          <dd>{exercise.mistake}</dd>
        </dl>
      )}
    </article>
  );
}

function SwimDay({ date, write }: { date: string; write: Write }) {
  const plan = useBodyPlan();
  const checks = useLiveQuery<{ item: string }>(CHECKS_SQL, [date]);
  const checked = new Set(checks.rows.map((row) => row.item));
  const refuelled = checked.has("swim:refuel");
  // The refuel eaten ticks today's swim routine, if there is one.
  useEffect(() => {
    if (!refuelled) return;
    void query<{ id: string }>(ROUTINE_BLOCK_SQL, [date, "swim"])
      .then(([block]) =>
        block
          ? transact(
              "user",
              [{ op: "update", table: "day_blocks", id: block.id, values: { status: "done" } }],
              "body",
            )
          : undefined,
      )
      .catch(() => undefined);
  }, [refuelled, date]);
  return (
    <div className="body-phases">
      <p className="body-note">
        No gym today. Swimming already works your shoulders hard, so skipping weights protects the
        joints for Thursday's push day and keeps the calories you need to gain.
      </p>
      <section className="body-phase is-open">
        <h3 className="body-phase-title">Pre-swim checklist</h3>
        <Checklist
          items={plan.swimPrep}
          prefix="swim"
          checked={checked}
          date={date}
          write={write}
        />
      </section>
      <section className="body-phase is-open">
        <h3 className="body-phase-title">How long?</h3>
        <p>
          <strong>45–60 min</strong> of nonstop laps, or <strong>2–3 h</strong> casual with breaks.
        </p>
      </section>
      <section className="body-phase body-refuel">
        <h3 className="body-phase-title">Post-swim refuel</h3>
        <p>
          You burned roughly 800–1,200+ calories. Replace them today or this week's gain disappears:
          extra bread and peanut butter, a glass of milk, a banana, or another serving of dinich or
          misir wot.
        </p>
        <Checklist
          items={[{ id: "refuel", text: "Extra refuel eaten" }]}
          prefix="swim"
          checked={checked}
          date={date}
          write={write}
        />
      </section>
    </div>
  );
}

function RestDay({ day, plan }: { day: PlanDay; plan: BodyPlan }) {
  const after = plan.week[day.weekday % 7];
  const next = after ? `${after.full}: ${after.label.toLowerCase()}.` : "";
  return (
    <div className="body-phases">
      <p className="body-note">Recovery day: the muscle you trained gets built today.</p>
      <ul className="body-rest">
        <li>
          <strong>Sleep 7–9 hours.</strong> With a 5:00 alarm, lights out by 21:00–22:00.
        </li>
        <li>
          <strong>Hit your protein goal.</strong> Rest days still need {plan.proteinLow}–
          {plan.proteinHigh} g.
        </li>
        <li>
          <strong>Light walking or stretching.</strong> An easy walk and a few cool-down stretches.
        </li>
      </ul>
      <p className="meta">Next: {next}</p>
    </div>
  );
}

// --- Food -------------------------------------------------------------------------------------

function Food({ today, write }: { today: string; write: Write }) {
  const food = useLiveQuery<{ food_id: string; servings: number }>(FOOD_SQL, [today]);
  const counts: Record<string, number> = Object.fromEntries(
    food.rows.map((row) => [row.food_id, row.servings]),
  );
  const plan = useBodyPlan();
  const total = proteinTotal(counts, plan);
  const status = proteinStatus(total, plan);
  const swimDay = planFor(today, plan).type === "swim";
  const max = Math.max(140, Math.round(plan.proteinHigh * 1.15));
  const nutrients = nutrientTotals(counts, plan);
  return (
    <div className="body-protein">
      <div className="body-protein-head">
        <div>
          <span className="meta">Protein today</span>
          <p className="body-big">
            {total}
            <small> g</small>
          </p>
        </div>
        <span className={`body-tone-${status.tone}`}>{status.text}</span>
      </div>
      <div
        className="body-meter"
        role="progressbar"
        aria-label="Protein today"
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={total}
      >
        <span
          className="body-meter-zone"
          style={{
            left: `${(plan.proteinLow / max) * 100}%`,
            width: `${((plan.proteinHigh - plan.proteinLow) / max) * 100}%`,
          }}
        />
        <span
          className={total >= plan.proteinLow ? "body-meter-fill is-ok" : "body-meter-fill"}
          style={{ width: `${Math.min(100, (total / max) * 100)}%` }}
        />
      </div>
      <ul className="body-nutrients" aria-label="Nutrients today">
        {nutrients.map((n) => {
          const share = n.target > 0 ? n.total / n.target : 0;
          return (
            <li key={n.key} className={share >= 1 ? "is-done" : undefined}>
              <span className="meta">{n.label}</span>
              <strong>
                {amountText(n.total)}
                <small>
                  {" "}
                  / {amountText(n.target)} {n.unit}
                </small>
              </strong>
              <span className="body-glance-meter" aria-hidden="true">
                <span style={{ width: `${Math.min(100, share * 100)}%` }} />
              </span>
              {n.unknown > 0 && (
                <span className="meta">
                  {n.unknown} {n.unknown === 1 ? "serving" : "servings"} without a value
                </span>
              )}
            </li>
          );
        })}
      </ul>
      <div className="body-row">
        <Button primary onClick={() => void write(foodDayOps(today, plan.starter, plan))}>
          Load the starter day
        </Button>
        {swimDay && (
          <Button
            onClick={() => void write(foodDayOps(today, addCounts(counts, plan.swimRefuel), plan))}
          >
            Add the swim refuel
          </Button>
        )}
        <Button onClick={() => void write(foodDayOps(today, {}, plan))}>Clear</Button>
        <span className="meta">Starter day is {proteinTotal(plan.starter, plan)} g protein.</span>
      </div>
      <FoodLookup today={today} plan={plan} write={write} />
      <ul className="body-foods">
        {plan.foods.map((item) => {
          const n = counts[item.id] ?? 0;
          return (
            <li key={item.id} className={item.gold ? "is-gold" : undefined}>
              <div className="grow">
                {item.gold && <span className="body-gold">★ Budget goldmine</span>}
                <strong>{item.name}</strong>
                <span className="meta">
                  {item.unit} = {item.protein} g protein
                  {item.kcal !== undefined ? ` · ${amountText(item.kcal)} kcal` : ""}
                  {item.note ? ` · ${item.note}` : ""}
                  {item.ai ? " · AI estimate" : ""}
                </span>
              </div>
              <Button
                aria-label={`Remove ${item.name}`}
                disabled={n === 0}
                onClick={() => void write([foodOp(today, item.id, n - 1)])}
              >
                −
              </Button>
              <span className="body-count">{n}</span>
              <Button
                aria-label={`Add ${item.name}`}
                onClick={() => void write([foodOp(today, item.id, n + 1)])}
              >
                +
              </Button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * Type a food, the AI fills in one serving's values (#246). You see them
 * first and can correct any number; only then is the food added to your
 * list, and logged once when you say so.
 */
function FoodLookup({ today, plan, write }: { today: string; plan: BodyPlan; write: Write }) {
  const [text, setText] = useState("");
  const [asking, setAsking] = useState(false);
  const [found, setFound] = useState<FoodItem | null>(null);
  const [note, setNote] = useState("");
  const lookUp = () => {
    const name = text.trim();
    if (!name) return;
    const known = plan.foods.find((item) => item.name.toLowerCase() === name.toLowerCase());
    if (known) {
      setNote(`${known.name} is already on your list.`);
      return;
    }
    setAsking(true);
    setNote("");
    void ask(NUTRITION, { food: name }).then((result) => {
      setAsking(false);
      if (result.ok && result.value.known) setFound(foodFromReply(result.value, ulid()));
      else if (result.ok)
        setNote(`"${name}" doesn't read as a food. Try another name, or add it in Plan.`);
      else setNote(aiUnavailable(result.code));
    });
  };
  const add = (eat: boolean) => {
    if (!found) return;
    const next = { ...plan, foods: [...plan.foods, found] };
    void write([...foodListOps(plan, next), ...(eat ? [foodOp(today, found.id, 1)] : [])]).then(
      () => {
        setNote(eat ? `Added ${found.name} and logged 1.` : `Added ${found.name} to your list.`);
        setFound(null);
        setText("");
      },
    );
  };
  const set = (key: "protein" | NutrientKey, value: string) => {
    const amount = Number(value);
    if (!found || !Number.isFinite(amount) || amount < 0) return;
    setFound({ ...found, [key]: amount });
  };
  return (
    <section className="body-lookup" aria-labelledby="body-lookup">
      <h3 id="body-lookup">Add a food</h3>
      <form
        className="body-row"
        onSubmit={(event) => {
          event.preventDefault();
          lookUp();
        }}
      >
        <input
          className="grow"
          aria-label="Food"
          placeholder="avocado, banana, injera firfir…"
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setFound(null);
          }}
        />
        <Button primary type="submit" disabled={asking || !text.trim()}>
          {asking ? "Looking up…" : "Look up"}
        </Button>
      </form>
      {found && (
        <div className="body-found">
          <div className="body-row">
            <label className="field grow">
              <span>Food</span>
              <input
                value={found.name}
                onChange={(event) => setFound({ ...found, name: event.target.value })}
              />
            </label>
            <label className="field grow">
              <span>One serving</span>
              <input
                value={found.unit}
                onChange={(event) => setFound({ ...found, unit: event.target.value })}
              />
            </label>
          </div>
          <div className="body-row">
            <label className="field body-set-num">
              <span>Protein (g)</span>
              <input
                inputMode="decimal"
                defaultValue={found.protein}
                onBlur={(event) => set("protein", event.target.value)}
              />
            </label>
            {NUTRIENTS.map(({ key, label, unit }) => (
              <label key={key} className="field body-set-num">
                <span>
                  {label} ({unit})
                </span>
                <input
                  inputMode="decimal"
                  defaultValue={found[key] ?? ""}
                  onBlur={(event) => set(key, event.target.value)}
                />
              </label>
            ))}
          </div>
          <p className="meta">
            An AI estimate for a typical serving. Correct anything that looks off.
          </p>
          <div className="body-row">
            <Button primary onClick={() => add(true)}>
              Add and log 1
            </Button>
            <Button onClick={() => add(false)}>Add to my list</Button>
            <Button onClick={() => setFound(null)}>Cancel</Button>
          </div>
        </div>
      )}
      {note && (
        <p className="meta" role="status">
          {note}
        </p>
      )}
    </section>
  );
}

// --- Weight -----------------------------------------------------------------------------------

function WeightChart({ list, plan }: { list: readonly Weighing[]; plan: BodyPlan }) {
  if (list.length < 2) return null;
  const W = 520;
  const H = 160;
  const kgs = list.map((row) => row.weight_g / 1000);
  const low = Math.floor(Math.min(plan.weightStartG / 1000, ...kgs) - 0.5);
  const high = Math.ceil(Math.max(plan.weightGoalG / 1000, ...kgs) + 0.5);
  const x = (i: number) => 32 + (i * (W - 40)) / Math.max(1, list.length - 1);
  const y = (kg: number) => 12 + ((high - kg) * (H - 24)) / (high - low);
  const goal = plan.weightGoalG / 1000;
  return (
    <svg className="body-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Weight over time">
      {[low, goal, high].map((kg) => (
        <g key={kg}>
          <line
            x1={32}
            x2={W - 4}
            y1={y(kg)}
            y2={y(kg)}
            className={kg === goal ? "is-goal" : undefined}
          />
          <text x={0} y={y(kg) + 4}>
            {kg}
          </text>
        </g>
      ))}
      <polyline points={list.map((row, i) => `${x(i)},${y(row.weight_g / 1000)}`).join(" ")} />
      {list.map((row, i) => (
        <circle key={row.logical_date} cx={x(i)} cy={y(row.weight_g / 1000)} r={3.5} />
      ))}
    </svg>
  );
}

function Weight({ today, write }: { today: string; write: Write }) {
  const weights = useLiveQuery<Weighing & Record<string, string | number>>(WEIGHTS_SQL);
  const plan = useBodyPlan();
  const list = weights.rows;
  const [date, setDate] = useState(today);
  const [kg, setKg] = useState("");
  const [error, setError] = useState<string | null>(null);
  const current = list.at(-1)?.weight_g ?? plan.weightStartG;
  const start = list[0]?.weight_g ?? plan.weightStartG;
  const gained = current - start;
  const advice = paceAdvice(list);
  const weeks = Math.max(0, list.length - 1);
  const photoDue = weeks % plan.photoEveryWeeks === 0;
  const nextPhoto = Math.ceil((weeks + 1) / plan.photoEveryWeeks) * plan.photoEveryWeeks;
  const add = () => {
    const grams = parseKg(kg);
    if (grams === null || grams < 30_000 || grams > 150_000) {
      setError("Enter your weight in kg, for example 60.4.");
      return;
    }
    if (list.some((row) => row.logical_date === date)) {
      setError("There's already a weigh-in that day. Delete it first to replace it.");
      return;
    }
    setError(null);
    void write([weightOp(date, grams)]).then(() => setKg(""));
  };
  return (
    <div className="body-weight">
      <div className="body-protein-head">
        <div>
          <span className="meta">Current</span>
          <p className="body-big">
            {kgText(current)}
            <small> kg</small>
          </p>
        </div>
        <div className="body-weight-side">
          <strong className={gained > 0 ? "body-tone-ok" : undefined}>
            {gained > 0 ? "+" : gained < 0 ? "−" : ""}
            {kgText(Math.abs(gained))} kg
          </strong>
          <span className="meta">
            {kgText(Math.max(0, plan.weightGoalG - current))} kg to {kgText(plan.weightGoalG)}
          </span>
        </div>
      </div>
      <div
        className="body-meter"
        role="progressbar"
        aria-label="Way to the goal weight"
        aria-valuemin={plan.weightStartG / 1000}
        aria-valuemax={plan.weightGoalG / 1000}
        aria-valuenow={current / 1000}
      >
        <span
          className="body-meter-fill"
          style={{ width: `${goalShare(current, plan.weightStartG, plan.weightGoalG) * 100}%` }}
        />
      </div>
      <p className="meta">
        {kgText(plan.weightStartG)} kg start · {kgText(plan.weightGoalG)} kg goal (stretch{" "}
        {kgText(plan.weightStretchG)})
      </p>
      <WeightChart list={list} plan={plan} />
      <div className={`body-advice body-advice-${advice.tone}`} role="status">
        <strong>{advice.title}</strong>
        <p>{advice.body}</p>
      </div>
      <form
        className="body-weigh-in"
        onSubmit={(event) => {
          event.preventDefault();
          add();
        }}
      >
        <h3>Sunday weigh-in</h3>
        <p className="meta">Morning, fasted, after the bathroom. Same scale every week.</p>
        <label>
          Date
          <input
            type="date"
            value={date}
            max={today}
            onChange={(event) => setDate(event.target.value)}
          />
        </label>
        <label>
          Weight (kg)
          <input
            inputMode="decimal"
            placeholder={kgText(current)}
            value={kg}
            onChange={(event) => setKg(event.target.value)}
          />
        </label>
        <Button primary type="submit">
          Save weigh-in
        </Button>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
      </form>
      <p className="body-note">
        <strong>
          {photoDue
            ? weeks === 0
              ? "Take your starting photos."
              : `Week ${weeks}: photo day.`
            : "Progress photos."}
        </strong>{" "}
        Front and back, same spot, same light, every {plan.photoEveryWeeks} weeks.
        {!photoDue &&
          ` Next: week ${nextPhoto} (in ${nextPhoto - weeks} ${nextPhoto - weeks === 1 ? "week" : "weeks"}).`}
      </p>
      {list.length > 0 && (
        <table className="body-history">
          <caption>History</caption>
          <tbody>
            {[...list].reverse().map((row, back) => {
              const i = list.length - 1 - back;
              const previous = list[i - 1];
              const diff = previous ? row.weight_g - previous.weight_g : null;
              return (
                <tr key={row.logical_date}>
                  <td className="meta">Week {i}</td>
                  <td>{row.logical_date}</td>
                  <td>{kgText(row.weight_g)} kg</td>
                  <td
                    className={
                      diff === null
                        ? "meta"
                        : diff > 0
                          ? "body-tone-ok"
                          : diff < 0
                            ? "body-tone-warn"
                            : "meta"
                    }
                  >
                    {diff === null
                      ? "start"
                      : `${diff > 0 ? "+" : diff < 0 ? "−" : ""}${kgText(Math.abs(diff))}`}
                  </td>
                  <td>
                    <button
                      type="button"
                      className="link-btn"
                      aria-label={`Delete the weigh-in on ${row.logical_date}`}
                      onClick={() => void write([deleteWeightOp(row.logical_date)])}
                    >
                      Delete
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}
