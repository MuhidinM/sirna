/**
 * Body, Plan (#244, moved from Settings in #246): edit the Body plan. Changes stay in a draft until
 * Save, which writes the plan as one undoable setting and the foods that
 * changed as rows (#256). "Back to the V-Taper plan" removes the setting and
 * keeps the foods. Logged sets keep their exercise ids, so renaming
 * an exercise keeps its history; a new exercise gets a new id.
 */
import { useState } from "react";
import "../theme/pages/body.css";

import { type Op, query, transact } from "../kernel/db";
import { ulid } from "../kernel/ulid";
import { kgText, parseKg } from "../features/body/body";
import { foodListOps } from "../features/body/foods";
import { type BodyPlan, PLAN_SQL, planOp, resetPlanOps } from "../features/body/plan";
import {
  type CheckItem,
  type DayType,
  type Exercise,
  type Food,
  NUTRIENTS,
} from "../features/body/program";
import { ask } from "../features/ai/ask";
import { aiUnavailable } from "../features/ai/codes";
import { foodFromReply, NUTRITION } from "../features/body/nutrition";
import { Button } from "./ui";
import { useBodyPlan } from "./useBodyPlan";

const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** A whole number from a field; `fallback` for anything else. */
const wholeOf = (text: string, fallback: number, min = 0) => {
  const value = Math.round(Number(text));
  return text.trim() !== "" && Number.isFinite(value) && value >= min ? value : fallback;
};

/** A copy of a count map without one key. */
const without = (counts: Readonly<Record<string, number>>, id: string) =>
  Object.fromEntries(Object.entries(counts).filter(([key]) => key !== id));

/** Moves item `i` of a list up (-1) or down (+1). */
function moved<T>(list: readonly T[], i: number, by: -1 | 1): T[] {
  const out = [...list];
  const j = i + by;
  if (j < 0 || j >= out.length) return out;
  const [item] = out.splice(i, 1);
  if (item !== undefined) out.splice(j, 0, item);
  return out;
}

function Mover({
  label,
  i,
  count,
  onMove,
  onRemove,
}: {
  label: string;
  i: number;
  count: number;
  onMove: (by: -1 | 1) => void;
  onRemove: () => void;
}) {
  return (
    <span className="body-set-tools">
      <Button aria-label={`Move ${label} up`} disabled={i === 0} onClick={() => onMove(-1)}>
        ↑
      </Button>
      <Button
        aria-label={`Move ${label} down`}
        disabled={i === count - 1}
        onClick={() => onMove(1)}
      >
        ↓
      </Button>
      <Button aria-label={`Remove ${label}`} onClick={onRemove}>
        Remove
      </Button>
    </span>
  );
}

export function BodySettings() {
  const saved = useBodyPlan();
  // Your edits; none means the saved plan shows (and follows an undo).
  // `from` is the plan the edits began with: foods are saved as the difference
  // from it, so one added elsewhere meanwhile isn't removed.
  const [editing, setEditing] = useState<{ from: BodyPlan; plan: BodyPlan } | null>(null);
  const [note, setNote] = useState("");
  const draft = editing?.plan ?? saved;
  const dirty = editing !== null;

  const edit = (change: (plan: BodyPlan) => void) => {
    setEditing((now) => {
      const next = copy(now?.plan ?? saved);
      change(next);
      return { from: now?.from ?? saved, plan: next };
    });
    setNote("");
  };
  const write = (ops: Op[] | Promise<Op[]>, done: string) =>
    void Promise.resolve(ops)
      .then((list) => transact("user", list, "body"))
      .then(() => {
        setEditing(null);
        setNote(done);
      })
      .catch((error: unknown) =>
        setNote(`Couldn't save: ${error instanceof Error ? error.message : String(error)}`),
      );

  const gymDays = draft.week.filter((day) => day.type === "gym");
  const [dayOpen, setDayOpen] = useState<number>(gymDays[0]?.weekday ?? 3);
  const shownDay = gymDays.some((day) => day.weekday === dayOpen)
    ? dayOpen
    : (gymDays[0]?.weekday ?? null);

  return (
    <div className="body-settings">
      <p className="meta set-aside">
        The plan behind the Body page. Edit anything, then Save. Logged sets keep their history when
        you rename an exercise.
      </p>

      <details className="setting" open>
        <summary className="set-subhead">Goals</summary>
        <div className="row">
          <label className="field">
            <span>Protein from (g a day)</span>
            <input
              inputMode="numeric"
              value={draft.proteinLow}
              onChange={(e) =>
                edit((p) => (p.proteinLow = wholeOf(e.target.value, p.proteinLow, 1)))
              }
            />
          </label>
          <label className="field">
            <span>Protein to (g a day)</span>
            <input
              inputMode="numeric"
              value={draft.proteinHigh}
              onChange={(e) =>
                edit((p) => (p.proteinHigh = wholeOf(e.target.value, p.proteinHigh, 1)))
              }
            />
          </label>
        </div>
        <div className="row">
          {(
            [
              ["weightStartG", "Start weight (kg)"],
              ["weightGoalG", "Goal weight (kg)"],
              ["weightStretchG", "Stretch goal (kg)"],
            ] as const
          ).map(([key, label]) => (
            <label key={key} className="field">
              <span>{label}</span>
              <input
                key={draft[key]}
                inputMode="decimal"
                defaultValue={kgText(draft[key])}
                onBlur={(e) => {
                  const grams = parseKg(e.target.value);
                  if (grams !== null && grams >= 20_000 && grams <= 300_000 && grams !== draft[key])
                    edit((p) => (p[key] = grams));
                }}
              />
            </label>
          ))}
          <label className="field">
            <span>Progress photos every (weeks)</span>
            <input
              inputMode="numeric"
              value={draft.photoEveryWeeks}
              onChange={(e) =>
                edit((p) => (p.photoEveryWeeks = wholeOf(e.target.value, p.photoEveryWeeks, 1)))
              }
            />
          </label>
        </div>
        <div className="row">
          {NUTRIENTS.map(({ key, label, unit }) => (
            <NumberField
              key={key}
              label={`${label} a day (${unit})`}
              value={draft.targets[key]}
              min={0.1}
              onChange={(amount) => edit((p) => (p.targets[key] = amount))}
            />
          ))}
        </div>
        {draft.proteinHigh < draft.proteinLow && (
          <p className="error">The protein range ends below where it starts.</p>
        )}
      </details>

      <details className="setting">
        <summary className="set-subhead">The week</summary>
        <ul className="body-set-list">
          {draft.week.map((day, i) => (
            <li key={day.weekday} className="row">
              <strong className="body-set-day">{day.short}</strong>
              <label className="field">
                <span>Kind</span>
                <select
                  value={day.type}
                  onChange={(e) =>
                    edit((p) => {
                      const d = p.week[i];
                      if (!d) return;
                      d.type = e.target.value as DayType;
                      if (d.type === "gym") {
                        d.stretch ??= "upper";
                        p.workouts[d.weekday] ??= [];
                      }
                    })
                  }
                >
                  <option value="gym">Gym</option>
                  <option value="swim">Swim</option>
                  <option value="rest">Rest</option>
                </select>
              </label>
              <label className="field grow">
                <span>Name</span>
                <input
                  value={day.label}
                  onChange={(e) => edit((p) => p.week[i] && (p.week[i].label = e.target.value))}
                />
              </label>
              <label className="field grow">
                <span>Line under it</span>
                <input
                  value={day.sub ?? ""}
                  onChange={(e) => edit((p) => p.week[i] && (p.week[i].sub = e.target.value))}
                />
              </label>
              {day.type === "gym" && (
                <label className="field">
                  <span>Cool-down</span>
                  <select
                    value={day.stretch ?? "upper"}
                    onChange={(e) =>
                      edit(
                        (p) =>
                          p.week[i] && (p.week[i].stretch = e.target.value as "upper" | "legs"),
                      )
                    }
                  >
                    <option value="upper">Upper body</option>
                    <option value="legs">Legs</option>
                  </select>
                </label>
              )}
              <label className="field body-set-wide">
                <span>Banner (optional)</span>
                <input
                  value={day.banner ?? ""}
                  onChange={(e) => edit((p) => p.week[i] && (p.week[i].banner = e.target.value))}
                />
              </label>
            </li>
          ))}
        </ul>
      </details>

      <details className="setting">
        <summary className="set-subhead">Exercises</summary>
        {gymDays.length === 0 || shownDay === null ? (
          <p className="meta">No gym days in the week. Set a day's kind to Gym first.</p>
        ) : (
          <>
            <div className="row" role="group" aria-label="Gym day">
              {gymDays.map((day) => (
                <Button
                  key={day.weekday}
                  aria-pressed={day.weekday === shownDay}
                  onClick={() => setDayOpen(day.weekday)}
                >
                  {day.short} · {day.label}
                </Button>
              ))}
            </div>
            <ExerciseList
              list={draft.workouts[shownDay] ?? []}
              onChange={(list) => edit((p) => (p.workouts[shownDay] = list))}
            />
          </>
        )}
      </details>

      <details className="setting">
        <summary className="set-subhead">Checklists</summary>
        {(
          [
            ["preGym", "Pre-gym fuel"],
            ["warmUp", "Warm-up"],
            ["swimPrep", "Swim prep"],
          ] as const
        ).map(([key, title]) => (
          <ItemList
            key={key}
            title={title}
            items={draft[key]}
            onChange={(items) => edit((p) => (p[key] = items))}
          />
        ))}
        <ItemList
          title="Cool-down, upper body"
          items={draft.coolDown.upper}
          onChange={(items) => edit((p) => (p.coolDown.upper = items))}
        />
        <ItemList
          title="Cool-down, legs"
          items={draft.coolDown.legs}
          onChange={(items) => edit((p) => (p.coolDown.legs = items))}
        />
      </details>

      <details className="setting">
        <summary className="set-subhead">Diet</summary>
        <FoodList plan={draft} edit={edit} />
      </details>

      <div className="row">
        <Button
          primary
          disabled={!dirty}
          onClick={() =>
            write([planOp(draft), ...foodListOps(editing?.from ?? saved, draft)], "Saved")
          }
        >
          Save the plan
        </Button>
        <Button
          disabled={!dirty}
          onClick={() => {
            setEditing(null);
            setNote("");
          }}
        >
          Discard changes
        </Button>
        <Button
          onClick={() => {
            if (
              window.confirm(
                "Go back to the V-Taper training plan? Your foods, logged sets and weigh-ins stay.",
              )
            )
              write(query(PLAN_SQL).then(resetPlanOps), "Back to the V-Taper plan");
          }}
        >
          Back to the V-Taper plan
        </Button>
        {note && (
          <span className="meta" role="status">
            {note}
          </span>
        )}
      </div>
    </div>
  );
}

function ExerciseList({
  list,
  onChange,
}: {
  list: readonly Exercise[];
  onChange: (list: Exercise[]) => void;
}) {
  const set = (i: number, patch: Partial<Exercise>) =>
    onChange(list.map((exercise, j) => (j === i ? { ...exercise, ...patch } : exercise)));
  const flag = (i: number, key: "timed" | "bodyweight" | "star", on: boolean) => {
    // Off is stored as false; the plan reads only true as on.
    onChange(list.map((exercise, j) => (j === i ? { ...exercise, [key]: on } : exercise)));
  };
  return (
    <>
      <ol className="body-set-list">
        {list.map((exercise, i) => (
          <li key={exercise.id} className="body-set-item">
            <div className="row">
              <label className="field grow">
                <span>Exercise</span>
                <input value={exercise.name} onChange={(e) => set(i, { name: e.target.value })} />
              </label>
              <Mover
                label={exercise.name || "exercise"}
                i={i}
                count={list.length}
                onMove={(by) => onChange(moved(list, i, by))}
                onRemove={() => onChange(list.filter((_, j) => j !== i))}
              />
            </div>
            <div className="row">
              <label className="field body-set-num">
                <span>Sets</span>
                <input
                  inputMode="numeric"
                  value={exercise.sets}
                  onChange={(e) => set(i, { sets: wholeOf(e.target.value, exercise.sets, 1) })}
                />
              </label>
              <label className="field body-set-num">
                <span>Reps</span>
                <input value={exercise.reps} onChange={(e) => set(i, { reps: e.target.value })} />
              </label>
              <label className="field body-set-num">
                <span>Move up at</span>
                <input
                  inputMode="numeric"
                  placeholder="—"
                  value={exercise.top ?? ""}
                  onChange={(e) => {
                    const top = wholeOf(e.target.value, 0, 1);
                    const next = { ...exercise };
                    if (top > 0) next.top = top;
                    else delete next.top;
                    onChange(list.map((x, j) => (j === i ? next : x)));
                  }}
                />
              </label>
              <label className="field body-set-num">
                <span>Rest (s)</span>
                <input
                  inputMode="numeric"
                  value={exercise.rest}
                  onChange={(e) => set(i, { rest: wholeOf(e.target.value, exercise.rest) })}
                />
              </label>
              <label className="field grow">
                <span>Works</span>
                <input
                  value={exercise.target}
                  onChange={(e) => set(i, { target: e.target.value })}
                />
              </label>
            </div>
            <div className="row">
              {(
                [
                  ["timed", "Seconds, not reps"],
                  ["bodyweight", "No weight"],
                  ["star", "Key lift ★"],
                ] as const
              ).map(([key, label]) => (
                <label key={key} className="body-set-check">
                  <input
                    type="checkbox"
                    checked={exercise[key] === true}
                    onChange={(e) => flag(i, key, e.target.checked)}
                  />
                  {label}
                </label>
              ))}
            </div>
            <details>
              <summary className="meta">Technique cues</summary>
              {(
                [
                  ["setup", "Setup"],
                  ["move", "Movement"],
                  ["mistake", "Key mistake to avoid"],
                ] as const
              ).map(([key, label]) => (
                <label key={key} className="field">
                  <span>{label}</span>
                  <textarea
                    rows={2}
                    value={exercise[key]}
                    onChange={(e) => set(i, { [key]: e.target.value })}
                  />
                </label>
              ))}
            </details>
          </li>
        ))}
      </ol>
      <Button
        onClick={() =>
          onChange([
            ...list,
            {
              id: ulid(),
              name: "New exercise",
              sets: 3,
              reps: "10–12",
              top: 12,
              rest: 90,
              target: "",
              setup: "",
              move: "",
              mistake: "",
            },
          ])
        }
      >
        + Add exercise
      </Button>
    </>
  );
}

function ItemList({
  title,
  items,
  onChange,
}: {
  title: string;
  items: readonly CheckItem[];
  onChange: (items: CheckItem[]) => void;
}) {
  const set = (i: number, patch: Partial<CheckItem>) =>
    onChange(items.map((item, j) => (j === i ? { ...item, ...patch } : item)));
  return (
    <fieldset className="body-set-group">
      <legend>{title}</legend>
      <ul className="body-set-list">
        {items.map((item, i) => (
          <li key={item.id} className="row">
            <label className="field grow">
              <span className="visually-hidden">{title} item</span>
              <input value={item.text} onChange={(e) => set(i, { text: e.target.value })} />
            </label>
            <label className="field grow">
              <span className="visually-hidden">{title} detail</span>
              <input
                placeholder={item.group ? "(a heading)" : "Detail (optional)"}
                value={item.detail ?? ""}
                disabled={item.group}
                onChange={(e) => set(i, { detail: e.target.value })}
              />
            </label>
            <Mover
              label={item.text || "item"}
              i={i}
              count={items.length}
              onMove={(by) => onChange(moved(items, i, by))}
              onRemove={() => onChange(items.filter((_, j) => j !== i))}
            />
          </li>
        ))}
      </ul>
      <Button onClick={() => onChange([...items, { id: ulid(), text: "New item" }])}>+ Add</Button>
    </fieldset>
  );
}

/** A decimal field that saves on blur; empty or invalid keeps the old value. */
function NumberField({
  label,
  value,
  min = 0,
  onChange,
}: {
  label: string;
  value: number | undefined;
  min?: number;
  onChange: (value: number) => void;
}) {
  return (
    <label className="field body-set-num">
      <span>{label}</span>
      <input
        key={value ?? "none"}
        inputMode="decimal"
        placeholder="—"
        defaultValue={value ?? ""}
        onBlur={(e) => {
          const amount = Number(e.target.value.replace(",", "."));
          if (e.target.value.trim() && Number.isFinite(amount) && amount >= min && amount !== value)
            onChange(amount);
        }}
      />
    </label>
  );
}

/** Asks the AI for one serving of this food and fills every value (#246). */
function FillFromAi({ food, onFill }: { food: Food; onFill: (patch: Partial<Food>) => void }) {
  const [state, setState] = useState<"idle" | "asking" | string>("idle");
  return (
    <span className="body-set-tools">
      <Button
        disabled={state === "asking" || !food.name.trim()}
        onClick={() => {
          setState("asking");
          void ask(NUTRITION, { food: `${food.name} (${food.unit})` }).then((result) => {
            if (result.ok && result.value.known) {
              const filled = foodFromReply(result.value, food.id);
              onFill({
                protein: filled.protein,
                ai: true,
                ...Object.fromEntries(NUTRIENTS.map(({ key }) => [key, filled[key]])),
              });
              setState("idle");
            } else setState(result.ok ? "Not found as a food" : aiUnavailable(result.code));
          });
        }}
      >
        {state === "asking" ? "Asking…" : "Fill from AI"}
      </Button>
      {state !== "idle" && state !== "asking" && <span className="meta">{state}</span>}
    </span>
  );
}

function FoodList({
  plan,
  edit,
}: {
  plan: BodyPlan;
  edit: (change: (p: BodyPlan) => void) => void;
}) {
  const setFood = (i: number, patch: Partial<Food>) =>
    edit((p) => {
      const food = p.foods[i];
      if (food) p.foods[i] = { ...food, ...patch };
    });
  const setCount = (key: "starter" | "swimRefuel", id: string, text: string) =>
    edit((p) => {
      const n = wholeOf(text, 0);
      p[key] = n > 0 ? { ...p[key], [id]: n } : without(p[key], id);
    });
  return (
    <>
      <p className="meta">
        Values are per serving; a food marked AI estimate came from the lookup.
        &ldquo;Starter&rdquo; is what Load the starter day sets; &ldquo;Swim&rdquo; is what the swim
        refuel adds.
      </p>
      <ul className="body-set-list">
        {plan.foods.map((food, i) => (
          <li key={food.id} className="body-set-item">
            <div className="row">
              <label className="field grow">
                <span>Food</span>
                <input value={food.name} onChange={(e) => setFood(i, { name: e.target.value })} />
              </label>
              <label className="field grow">
                <span>Serving</span>
                <input value={food.unit} onChange={(e) => setFood(i, { unit: e.target.value })} />
              </label>
              <Mover
                label={food.name || "food"}
                i={i}
                count={plan.foods.length}
                onMove={(by) => edit((p) => (p.foods = moved(p.foods, i, by)))}
                onRemove={() =>
                  edit((p) => {
                    p.foods = p.foods.filter((_, j) => j !== i);
                    p.starter = without(p.starter, food.id);
                    p.swimRefuel = without(p.swimRefuel, food.id);
                  })
                }
              />
            </div>
            <div className="row">
              <NumberField
                label="Protein (g)"
                value={food.protein}
                onChange={(amount) => setFood(i, { protein: amount })}
              />
              {NUTRIENTS.map(({ key, label, unit }) => (
                <NumberField
                  key={key}
                  label={`${label} (${unit})`}
                  value={food[key]}
                  onChange={(amount) => setFood(i, { [key]: amount })}
                />
              ))}
              <FillFromAi food={food} onFill={(patch) => setFood(i, patch)} />
            </div>
            <div className="row">
              <label className="field grow">
                <span>Note</span>
                <input
                  value={food.note ?? ""}
                  onChange={(e) => setFood(i, { note: e.target.value })}
                />
              </label>
              <label className="field body-set-num">
                <span>Starter</span>
                <input
                  inputMode="numeric"
                  value={plan.starter[food.id] ?? 0}
                  onChange={(e) => setCount("starter", food.id, e.target.value)}
                />
              </label>
              <label className="field body-set-num">
                <span>Swim</span>
                <input
                  inputMode="numeric"
                  value={plan.swimRefuel[food.id] ?? 0}
                  onChange={(e) => setCount("swimRefuel", food.id, e.target.value)}
                />
              </label>
              <label className="body-set-check">
                <input
                  type="checkbox"
                  checked={food.gold === true}
                  onChange={(e) =>
                    edit((p) => {
                      const item = p.foods[i];
                      if (!item) return;
                      if (e.target.checked) item.gold = true;
                      else delete item.gold;
                    })
                  }
                />
                Budget pick ★
              </label>
            </div>
          </li>
        ))}
      </ul>
      <Button
        onClick={() =>
          edit((p) =>
            p.foods.push({ id: ulid(), name: "New food", unit: "1 serving", protein: 10 }),
          )
        }
      >
        + Add food
      </Button>
    </>
  );
}
