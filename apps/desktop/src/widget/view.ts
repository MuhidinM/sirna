/**
 * The desktop mini widget (plan §3.16; R-WID-01): Now, the timer and the
 * top 3, with one pinned cheat sheet if you chose one. On open days (T-099)
 * Now is the next run, Up next stands in for the top 3, and the bars line
 * gets the finish-line dots. Pure: main.ts feeds
 * it rows and draws what it returns.
 */
import { type LaneStatus, pausedNote, wallText } from "../features/focus/runPlan";
import { dayOff, type DayStatus } from "../features/plan/daymark";
import { type BlockRow, firstStep, nowAndNext } from "../features/plan/now";
import { type BarRow, barsLine } from "../features/forward/forward";
import { nextRunText, runDots } from "../features/plan/openToday";

export interface WidgetFocus {
  kind: "focus" | "break" | "long_break" | null;
  title: string;
  remaining_ms: number;
  planned_min: number;
  paused: boolean;
  /** The run's lanes (T-085); empty for a session with no task. */
  lanes?: LaneStatus[];
}

/** A lane row: ▶/⏸ toggle, ✓ done, untick; "AI done?" once paused 20 min. */
export interface WidgetLane {
  id: string;
  title: string;
  area: string | null;
  running: boolean;
  done: boolean;
  wall: string;
  /** "Paused 22 min. AI done?", shown with ▶ Resume. */
  note: string | null;
}

export interface WidgetView {
  /** "Now · Job hunt: CV" or "Next 14:00 · Gym", or nothing planned. */
  now: string;
  timer: { label: string; clock: string; fraction: number; paused: boolean } | null;
  top: { title: string; done: boolean }[];
  /** While a run's focus part is on, its lanes stand in for the Top 3. */
  lanes: WidgetLane[] | null;
  note: { title: string; lines: string[] } | null;
  /** This week's Forward bars, "Applied 2/5 · Learn 1.5/4 h"; empty with none set (T-097). */
  bars: string;
  /** Open days (T-099): "3 of 8 runs ●●●○○○○○"; empty before the switch. */
  finish: string;
}

/**
 * Open days (T-099): the run the widget would start (Up next's proposal), Up
 * next's first tasks and today's runs against the finish line.
 */
export interface WidgetOpenDay {
  proposal: readonly { title: string }[];
  upNext: readonly { title: string }[];
  runs: number;
  target: number;
}

export const WIDGET_NOTE_KEY = "widget.note";
export const WIDGET_ENABLED_KEY = "widget.enabled";
export const WIDGET_SQL = `SELECT key, value_json FROM core_settings
  WHERE key IN ('${WIDGET_ENABLED_KEY}', '${WIDGET_NOTE_KEY}')`;
export const NOTE_LINES = 6;

/** The pinned cheat sheet, if it still exists. */
export const NOTE_SQL = `SELECT n.title, n.body FROM note_items AS n
  JOIN core_settings AS s ON s.key = '${WIDGET_NOTE_KEY}' AND s.value_json = json_quote(n.id)
  WHERE n.kind = 'cheat' AND n.deleted_at IS NULL`;

/** Cheat sheets to pick from in Settings. */
export const CHEATS_SQL = `SELECT id, title FROM note_items
  WHERE kind = 'cheat' AND deleted_at IS NULL AND status != 'archived' ORDER BY title`;

const clockFmt = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Africa/Addis_Ababa",
});

export function clock(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

export function widgetView(input: {
  blocks: BlockRow[];
  top: { title: string; status: string }[];
  focus: WidgetFocus | null;
  note: { title: string | null; body: string } | null;
  nowMs: number;
  bars?: readonly BarRow[];
  /** Set after the switch to open days. */
  open?: WidgetOpenDay | null;
}): WidgetView {
  const live = input.blocks.filter((block) => block.status !== "skipped");
  const { now, next } = nowAndNext(live, input.nowMs);
  const open = input.open ?? null;
  const focus = input.focus;
  let line = "Nothing planned right now";
  // Open days: the next run, not a block (set times are only anchors). While
  // a run or break is on, the proposal would be the run you are in: no "Next".
  if (open && focus && focus.kind !== null) line = focus.kind === "focus" ? "Run on" : "On a break";
  else if (open) line = nextRunText(open.proposal.map((task) => task.title));
  else if (now) line = `Now · ${firstStep(now)}`;
  else if (next) line = `Next ${clockFmt.format(next.start_at)} · ${firstStep(next)}`;

  const timer =
    focus && focus.kind !== null
      ? {
          label:
            focus.kind === "focus"
              ? focus.title || "Focus"
              : focus.kind === "long_break"
                ? "Long break"
                : "Break",
          clock: clock(focus.remaining_ms),
          fraction:
            focus.planned_min > 0
              ? Math.min(1, Math.max(0, focus.remaining_ms / (focus.planned_min * 60000)))
              : 0,
          paused: focus.paused,
        }
      : null;

  const note = input.note
    ? {
        title: input.note.title ?? "Cheat sheet",
        lines: input.note.body
          .split(/\r?\n/)
          .map((text) => text.trim())
          .filter(Boolean)
          .slice(0, NOTE_LINES),
      }
    : null;

  const lanes =
    focus?.kind === "focus" && focus.lanes && focus.lanes.length > 0
      ? focus.lanes.map((lane) => ({
          id: lane.id,
          title: lane.title,
          area: lane.area,
          running: lane.running,
          done: lane.done,
          wall: wallText(lane),
          note: pausedNote(lane),
        }))
      : null;

  return {
    now: line,
    timer,
    top: open
      ? open.upNext.slice(0, 3).map((task) => ({ title: task.title, done: false }))
      : input.top.slice(0, 3).map((task) => ({ title: task.title, done: task.status === "done" })),
    lanes,
    note,
    bars: barsLine(input.bars ?? []),
    finish: open
      ? (({ label, dots }) => (dots ? `${label} ${dots}` : label))(runDots(open.runs, open.target))
      : "",
  };
}

/**
 * The day button (T-094): Call off the day, or Resume day while it is called
 * off; none on a day off anyway (the rest day still has Call off).
 */
export function dayButton(
  day: Pick<DayStatus, "mode" | "source" | "stopped">,
): { label: string; action: "call-off" | "resume" } | null {
  if (day.stopped) return { label: "Resume day", action: "resume" };
  if (dayOff(day)) return null;
  return { label: "Call off the day", action: "call-off" };
}

/** The timer in words, for screen readers. */
export function timerSummary(view: WidgetView): string {
  if (!view.timer) return "";
  return `${view.timer.label}, ${view.timer.clock} left${view.timer.paused ? ", paused" : ""}`;
}
