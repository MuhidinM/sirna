//! The focus timer (plan §3.6, §4.2): runs in Rust so it works with no window
//! open, and saves every change of state so sleep or a crash never loses a
//! session.
//!
//! `Machine` is pure: events in, effects out, time passed in. The runtime
//! below applies the effects (database rows, toasts) and wakes a thread at
//! the next deadline.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use parking_lot::{Condvar, Mutex};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::clock;
use crate::db::Db;

const MINUTE_MS: i64 = 60_000;
/// Sessions less than this apart count as "in a row".
pub const ROW_GAP_MS: i64 = 15 * MINUTE_MS;
/// Every 4th session in a row earns a long break.
pub const LONG_BREAK_EVERY: u32 = 4;
pub const LONG_BREAK_MIN: i64 = 20;
/// Starting focus earlier than this into a long break needs a second tap.
pub const LONG_BREAK_LOCK_MS: i64 = 10 * MINUTE_MS;
/// A session found this long past its end (the laptop slept) closes as interrupted.
pub const SLEEP_GRACE_MS: i64 = 30 * MINUTE_MS;
pub const EXTEND_MIN: i64 = 5;
/// A run's length when none is given (plan v3: 30 min, Enter to start).
pub const RUN_MIN: i64 = 30;
/// The starter: a short run when starting is the hard part. It ends with
/// "Keep going +20?" (src/features/focus/runPlan.ts STARTER_MIN).
pub const STARTER_MIN: i64 = 10;
/// What "Keep going" adds after a starter.
pub const KEEP_GOING_MIN: i64 = 20;
/// The timer ticks at least once a minute; a longer gap while a run is on
/// means the PC slept (T-089): the run closes at the last tick seen.
pub const SLEEP_JUMP_MS: i64 = 2 * MINUTE_MS;
/// A task done live teaches its time when at least this share of its effort
/// was spent while it was the only lane running.
pub const CLEAN_SHARE: f64 = 0.7;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Focus,
    Break,
    LongBreak,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Focus => "focus",
            Kind::Break => "break",
            Kind::LongBreak => "long_break",
        }
    }
}

/// A task in a run: a lane you start, pause and finish on its own (T-084).
#[derive(Debug, Clone, PartialEq)]
pub struct Lane {
    pub task_id: String,
    pub title: String,
    /// The task's area when it joined the run (a snapshot).
    pub area_id: Option<String>,
    pub area: Option<String>,
    pub position: i64,
    /// When its open span began; None while paused or not started.
    pub running_since: Option<i64>,
    pub done: bool,
    /// Lane time in spans already closed.
    pub closed_ms: i64,
    /// When its latest span ended in a pause (None while running, done or
    /// never started): the widget asks "AI done?" after a while (T-085).
    pub paused_since: Option<i64>,
    /// Stopped by the run's Pause, not by you (#252): Resume starts it again.
    pub held: bool,
}

impl Lane {
    /// Clock time the lane ran, shared or not.
    pub fn wall_ms(&self, now: i64) -> i64 {
        self.closed_ms + self.running_since.map_or(0, |since| (now - since).max(0))
    }

    fn stop_running(&mut self, at: i64) -> bool {
        match self.running_since.take() {
            Some(since) => {
                self.closed_ms += (at - since).max(0);
                true
            }
            None => false,
        }
    }
}

/// How a lane's span ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SpanEnd {
    Done,
    Pause,
}

impl SpanEnd {
    pub fn as_str(self) -> &'static str {
        match self {
            SpanEnd::Done => "done",
            SpanEnd::Pause => "pause",
        }
    }
}

/// A run's name when nothing else names it: its first task, "+N" for the rest.
pub fn run_title(lanes: &[Lane]) -> String {
    match lanes {
        [] => "Focus".into(),
        [only] => only.title.clone(),
        [first, rest @ ..] => format!("{} +{}", first.title, rest.len()),
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Session {
    pub id: String,
    pub kind: Kind,
    pub started_at: i64,
    pub planned_min: i64,
    pub paused_at: Option<i64>,
    pub paused_ms: i64,
    pub block_id: Option<String>,
    pub area_id: Option<String>,
    pub task_id: Option<String>,
    pub title: String,
    pub extended: bool,
    /// Break length to use after this focus session.
    pub break_min: i64,
    /// Distracted (+1) taps on this session; the card shows them.
    pub distractions: u32,
    /// The run's tasks, in order. Empty for a session with no task.
    pub lanes: Vec<Lane>,
    /// A break or "+5 min": the run it follows.
    pub run_of: Option<String>,
    /// A 10-minute starter: it ends with "Keep going +20?".
    pub starter: bool,
}

impl Session {
    pub fn ends_at(&self) -> i64 {
        self.started_at + self.planned_min * MINUTE_MS + self.paused_ms
    }

    pub fn remaining_ms(&self, now: i64) -> i64 {
        let reference = self.paused_at.unwrap_or(now);
        self.ends_at() - reference
    }

    /// Every lane stops at `at` (the focus part ended); the spans close in
    /// the database with the session (apply_db, Close).
    fn end_lanes(&mut self, at: i64) {
        for lane in &mut self.lanes {
            lane.stop_running(at);
        }
    }

    /// A run started from tasks keeps its first task on the row for queries
    /// written before runs. A block or an area session keeps its own area
    /// when a task joins. With no lanes left the row names no task, so the
    /// legacy count in v_focus_share never charges a task taken out of the
    /// run (a run of tasks drops their area too; a block or area keeps its own).
    /// The run's name follows its lanes while nothing else (a block, an
    /// intent) names it.
    fn follow_first_lane(&mut self, title_before: &str) {
        let follows = self.block_id.is_none() && self.task_id.is_some();
        match self.lanes.iter().min_by_key(|lane| lane.position) {
            Some(first) if follows => {
                self.task_id = Some(first.task_id.clone());
                self.area_id.clone_from(&first.area_id);
            }
            Some(_) => {}
            None => {
                if follows {
                    self.area_id = None;
                }
                self.task_id = None;
            }
        }
        if self.block_id.is_none() && self.title == title_before {
            self.title = run_title(&self.lanes);
        }
    }

    /// Lanes whose task was reopened since (an undo of the lane's done) are
    /// open again.
    fn reopen_lanes(&mut self, open: &[String]) {
        for lane in &mut self.lanes {
            if lane.done && open.contains(&lane.task_id) {
                lane.done = false;
            }
        }
    }

    /// The lanes as a break or "+5 min" carries them: nothing running.
    fn carried_lanes(&self, keep_time: bool) -> Vec<Lane> {
        self.lanes
            .iter()
            .map(|lane| Lane {
                running_since: None,
                closed_ms: if keep_time { lane.closed_ms } else { 0 },
                paused_since: None,
                held: false,
                ..lane.clone()
            })
            .collect()
    }
}

/// What a focus session is about, from its block and area.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Context {
    pub block_id: Option<String>,
    pub area_id: Option<String>,
    pub task_id: Option<String>,
    pub title: String,
    pub focus_min: i64,
    pub break_min: i64,
    /// The run's tasks (a block's task, or the tasks a run was started with).
    pub lanes: Vec<Lane>,
    /// A 10-minute starter run.
    pub starter: bool,
}

#[derive(Debug, PartialEq)]
pub enum Event {
    Start {
        context: Context,
        force: bool,
        id: String,
    },
    Tick,
    Pause,
    Resume,
    Stop,
    Distracted,
    /// "+5 min, once": cut a short break and focus 5 more minutes.
    Extend {
        id: String,
    },
    /// Lane controls (T-084): only while a run's focus part is going.
    LaneStart {
        task_id: String,
    },
    LanePause {
        task_id: String,
    },
    LaneDone {
        task_id: String,
    },
    LaneAdd {
        lane: Lane,
    },
    LaneRemove {
        task_id: String,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub enum Outcome {
    Completed,
    Stopped,
    Interrupted,
}

impl Outcome {
    pub fn as_str(&self) -> &'static str {
        match self {
            Outcome::Completed => "completed",
            Outcome::Stopped => "stopped",
            Outcome::Interrupted => "interrupted",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Effect {
    /// Insert or update this session's row.
    Save(Session),
    Close {
        id: String,
        at: i64,
        outcome: Outcome,
    },
    AddDistraction {
        id: String,
    },
    BreakStarted {
        minutes: i64,
        long: bool,
        can_extend: bool,
    },
    BreakOver,
    /// Starting now would cut a long break short; ask again with force.
    NeedConfirm,
    AlreadyFocusing,
    /// Past the hard stop: starting needs a second tap (T-027).
    PastHardStop,
    SpanOpen {
        session_id: String,
        task_id: String,
        at: i64,
    },
    SpanClose {
        session_id: String,
        task_id: String,
        at: i64,
        end: SpanEnd,
    },
    LaneRemoved {
        session_id: String,
        task_id: String,
    },
    /// The run was paused (#252): this time goes to no task.
    PauseStart {
        session_id: String,
        at: i64,
    },
    PauseEnd {
        session_id: String,
        at: i64,
    },
    /// Marks the task done through the logged, undoable path (tasks.rs).
    TaskDone {
        session_id: String,
        task_id: String,
        at: i64,
    },
    /// A run's focus part ended while you were there (it completed or you
    /// stopped it): the check-out toast (T-088). Not after a sleep.
    RunEnded {
        id: String,
        starter: bool,
    },
    /// "+5 min" carried the run's open tasks on: its check-out is not asked.
    Continued {
        run_id: String,
        at: i64,
    },
}

#[derive(Debug, Default)]
pub struct Machine {
    pub current: Option<Session>,
    /// Focus sessions completed in the current row.
    pub in_row: u32,
    pub last_focus_end: Option<i64>,
    /// The caller ticks at least once a minute (the timer thread): a gap of
    /// more than SLEEP_JUMP_MS between events while a run is on is a sleep.
    /// Off where time is driven in jumps (tests, the dev harness).
    pub minute_ticks: bool,
    /// When the machine last saw an event (with minute_ticks).
    pub last_tick: Option<i64>,
}

impl Machine {
    pub fn handle(&mut self, event: Event, now: i64) -> Vec<Effect> {
        let mut effects = self.slept(now);
        if self.minute_ticks {
            self.last_tick = Some(now);
        }
        effects.extend(self.handle_awake(event, now));
        effects
    }

    /// The PC slept through part of a run (T-089): it closes at the last
    /// tick seen, its lanes stop there, no break starts and the row is over.
    /// The check-out stays pending (no toast: you were away).
    fn slept(&mut self, now: i64) -> Vec<Effect> {
        let Some(last) = self.last_tick.filter(|_| self.minute_ticks) else {
            return vec![];
        };
        let running = self
            .current
            .as_ref()
            .is_some_and(|s| s.kind == Kind::Focus && s.paused_at.is_none());
        if now - last <= SLEEP_JUMP_MS || !running {
            return vec![];
        }
        let Some(mut session) = self.current.take() else {
            return vec![];
        };
        let at = last.min(session.ends_at()).max(session.started_at);
        session.end_lanes(at);
        self.in_row = 0;
        self.last_focus_end = Some(at);
        vec![Effect::Close {
            id: session.id,
            at,
            outcome: Outcome::Interrupted,
        }]
    }

    fn handle_awake(&mut self, event: Event, now: i64) -> Vec<Effect> {
        match event {
            Event::Start { context, force, id } => self.start(context, force, id, now),
            Event::Tick => self.tick(now),
            Event::Pause => self.pause(now),
            Event::Resume => self.resume(now),
            Event::Stop => self.stop(now),
            Event::Distracted => match &mut self.current {
                Some(session) if session.kind == Kind::Focus => {
                    session.distractions += 1;
                    vec![Effect::AddDistraction {
                        id: session.id.clone(),
                    }]
                }
                _ => vec![],
            },
            Event::Extend { id } => self.extend(id, now),
            Event::LaneStart { .. }
            | Event::LanePause { .. }
            | Event::LaneDone { .. }
            | Event::LaneAdd { .. }
            | Event::LaneRemove { .. } => self.lane(event, now),
        }
    }

    fn lane(&mut self, event: Event, now: i64) -> Vec<Effect> {
        let Some(session) = self.current.as_mut() else {
            return vec![];
        };
        if session.kind != Kind::Focus {
            return vec![];
        }
        let session_id = session.id.clone();
        let find = |lanes: &[Lane], task_id: &str| lanes.iter().position(|l| l.task_id == task_id);
        match event {
            Event::LaneStart { task_id } => {
                // ▶ while the run is paused resumes the run first (#252).
                if session.paused_at.is_some() {
                    let mut effects = self.resume(now);
                    effects.extend(self.lane(Event::LaneStart { task_id }, now));
                    return effects;
                }
                let Some(index) = find(&session.lanes, &task_id) else {
                    return vec![];
                };
                let lane = &mut session.lanes[index];
                if lane.done || lane.running_since.is_some() {
                    return vec![];
                }
                lane.running_since = Some(now);
                lane.paused_since = None;
                vec![Effect::SpanOpen {
                    session_id,
                    task_id,
                    at: now,
                }]
            }
            Event::LanePause { task_id } => {
                let Some(index) = find(&session.lanes, &task_id) else {
                    return vec![];
                };
                // ⏸ on a lane the run's Pause held: it stays paused on Resume.
                if session.lanes[index].held {
                    let lane = &mut session.lanes[index];
                    lane.held = false;
                    lane.paused_since = session.paused_at;
                    return vec![Effect::Save(session.clone())];
                }
                if !session.lanes[index].stop_running(now) {
                    return vec![];
                }
                session.lanes[index].paused_since = Some(now);
                vec![Effect::SpanClose {
                    session_id,
                    task_id,
                    at: now,
                    end: SpanEnd::Pause,
                }]
            }
            Event::LaneDone { task_id } => {
                let Some(index) = find(&session.lanes, &task_id) else {
                    return vec![];
                };
                let lane = &mut session.lanes[index];
                if lane.done {
                    return vec![];
                }
                let mut effects = Vec::new();
                if lane.stop_running(now) {
                    effects.push(Effect::SpanClose {
                        session_id: session_id.clone(),
                        task_id: task_id.clone(),
                        at: now,
                        end: SpanEnd::Done,
                    });
                }
                lane.done = true;
                lane.paused_since = None;
                lane.held = false;
                effects.push(Effect::TaskDone {
                    session_id,
                    task_id,
                    at: now,
                });
                effects
            }
            Event::LaneAdd { mut lane } => {
                if find(&session.lanes, &lane.task_id).is_some() {
                    return vec![];
                }
                let title_before = run_title(&session.lanes);
                lane.position = session.lanes.iter().map(|l| l.position).max().unwrap_or(0) + 1;
                lane.running_since = None;
                lane.closed_ms = 0;
                lane.paused_since = None;
                lane.held = false;
                session.lanes.push(lane);
                session.follow_first_lane(&title_before);
                vec![Effect::Save(session.clone())]
            }
            Event::LaneRemove { task_id } => {
                let Some(index) = find(&session.lanes, &task_id) else {
                    return vec![];
                };
                // A finished task stays: it was done in this run.
                if session.lanes[index].done {
                    return vec![];
                }
                let title_before = run_title(&session.lanes);
                session.lanes.remove(index);
                session.follow_first_lane(&title_before);
                vec![
                    Effect::LaneRemoved {
                        session_id,
                        task_id,
                    },
                    Effect::Save(session.clone()),
                ]
            }
            _ => vec![],
        }
    }

    fn start(&mut self, context: Context, force: bool, id: String, now: i64) -> Vec<Effect> {
        let mut effects = Vec::new();
        if let Some(current) = &self.current {
            match current.kind {
                Kind::Focus => return vec![Effect::AlreadyFocusing],
                Kind::LongBreak if !force && now - current.started_at < LONG_BREAK_LOCK_MS => {
                    return vec![Effect::NeedConfirm];
                }
                Kind::Break | Kind::LongBreak => {
                    effects.push(Effect::Close {
                        id: current.id.clone(),
                        at: now,
                        outcome: Outcome::Stopped,
                    });
                }
            }
        }
        if self.last_focus_end.is_none_or(|end| now - end > ROW_GAP_MS) {
            self.in_row = 0;
        }
        let mut session = Session {
            id,
            kind: Kind::Focus,
            started_at: now,
            planned_min: context.focus_min.max(1),
            paused_at: None,
            paused_ms: 0,
            block_id: context.block_id,
            area_id: context.area_id,
            task_id: context.task_id,
            title: context.title,
            extended: false,
            break_min: context.break_min.max(0),
            distractions: 0,
            lanes: context.lanes,
            run_of: None,
            starter: context.starter,
        };
        // The first open task's lane starts with the run.
        let opened = session
            .lanes
            .iter_mut()
            .find(|lane| !lane.done)
            .map(|lane| {
                lane.running_since = Some(now);
                lane.task_id.clone()
            });
        effects.push(Effect::Save(session.clone()));
        if let Some(task_id) = opened {
            effects.push(Effect::SpanOpen {
                session_id: session.id.clone(),
                task_id,
                at: now,
            });
        }
        self.current = Some(session);
        effects
    }

    fn tick(&mut self, now: i64) -> Vec<Effect> {
        let Some(mut session) = self.current.clone() else {
            return vec![];
        };
        if session.paused_at.is_some() || session.remaining_ms(now) > 0 {
            return vec![];
        }
        let ended = session.ends_at();
        session.end_lanes(ended);
        match session.kind {
            Kind::Focus => {
                if now - ended > SLEEP_GRACE_MS {
                    // The laptop slept through it: close it, no break, row over.
                    self.current = None;
                    self.in_row = 0;
                    return vec![Effect::Close {
                        id: session.id,
                        at: ended,
                        outcome: Outcome::Interrupted,
                    }];
                }
                self.in_row += 1;
                self.last_focus_end = Some(ended);
                let long = self.in_row.is_multiple_of(LONG_BREAK_EVERY);
                let minutes = if long {
                    LONG_BREAK_MIN
                } else {
                    session.break_min
                };
                let mut effects = vec![Effect::Close {
                    id: session.id.clone(),
                    at: ended,
                    outcome: Outcome::Completed,
                }];
                // Only a run has a check-out; a block, area or "Just focus"
                // session gets the plain break toast.
                if !session.lanes.is_empty() {
                    effects.push(Effect::RunEnded {
                        id: session.id.clone(),
                        starter: session.starter,
                    });
                }
                if minutes == 0 {
                    self.current = None;
                    effects.push(Effect::BreakOver);
                    return effects;
                }
                let rest = Session {
                    id: format!("{}-break", session.id),
                    kind: if long { Kind::LongBreak } else { Kind::Break },
                    started_at: ended,
                    planned_min: minutes,
                    paused_at: None,
                    paused_ms: 0,
                    block_id: session.block_id.clone(),
                    area_id: session.area_id.clone(),
                    task_id: session.task_id.clone(),
                    title: session.title.clone(),
                    extended: session.extended,
                    break_min: session.break_min,
                    distractions: 0,
                    lanes: session.carried_lanes(true),
                    run_of: session.run_of.clone().or_else(|| Some(session.id.clone())),
                    starter: false,
                };
                effects.push(Effect::Save(rest.clone()));
                effects.push(Effect::BreakStarted {
                    minutes,
                    long,
                    can_extend: !long && !session.extended,
                });
                self.current = Some(rest);
                effects
            }
            Kind::Break | Kind::LongBreak => {
                self.current = None;
                vec![
                    Effect::Close {
                        id: session.id,
                        at: ended,
                        outcome: Outcome::Completed,
                    },
                    Effect::BreakOver,
                ]
            }
        }
    }

    fn pause(&mut self, now: i64) -> Vec<Effect> {
        match &mut self.current {
            Some(session) if session.kind == Kind::Focus && session.paused_at.is_none() => {
                session.paused_at = Some(now);
                // The running lanes stop with the clock (#252): no lane counts
                // time while you are away. Resume starts the same ones again.
                let mut effects = vec![Effect::PauseStart {
                    session_id: session.id.clone(),
                    at: now,
                }];
                for lane in &mut session.lanes {
                    if lane.stop_running(now) {
                        lane.held = true;
                        effects.push(Effect::SpanClose {
                            session_id: session.id.clone(),
                            task_id: lane.task_id.clone(),
                            at: now,
                            end: SpanEnd::Pause,
                        });
                    }
                }
                effects.push(Effect::Save(session.clone()));
                effects
            }
            _ => vec![],
        }
    }

    fn resume(&mut self, now: i64) -> Vec<Effect> {
        match &mut self.current {
            Some(session) if session.paused_at.is_some() => {
                let paused_at = session.paused_at.take().unwrap_or(now);
                session.paused_ms += now - paused_at;
                let mut effects = vec![Effect::PauseEnd {
                    session_id: session.id.clone(),
                    at: now,
                }];
                for lane in &mut session.lanes {
                    if lane.held && !lane.done {
                        lane.held = false;
                        lane.running_since = Some(now);
                        lane.paused_since = None;
                        effects.push(Effect::SpanOpen {
                            session_id: session.id.clone(),
                            task_id: lane.task_id.clone(),
                            at: now,
                        });
                    }
                }
                effects.push(Effect::Save(session.clone()));
                effects
            }
            _ => vec![],
        }
    }

    fn stop(&mut self, now: i64) -> Vec<Effect> {
        match self.current.take() {
            Some(mut session) => {
                if session.kind == Kind::Focus {
                    self.last_focus_end = Some(now);
                }
                let mut effects = Vec::new();
                // An open pause is pause time, not focus: fold it in before closing.
                if let Some(paused_at) = session.paused_at.take() {
                    session.paused_ms += now - paused_at;
                    effects.push(Effect::Save(session.clone()));
                }
                session.end_lanes(now);
                let focus = session.kind == Kind::Focus;
                effects.push(Effect::Close {
                    id: session.id.clone(),
                    at: now,
                    outcome: Outcome::Stopped,
                });
                // A stopped run is checked out, but a stopped starter is not
                // asked to keep going: you just chose to stop.
                if focus && !session.lanes.is_empty() {
                    effects.push(Effect::RunEnded {
                        id: session.id,
                        starter: false,
                    });
                }
                effects
            }
            None => vec![],
        }
    }

    fn extend(&mut self, id: String, now: i64) -> Vec<Effect> {
        let Some(current) = self.current.clone() else {
            return vec![];
        };
        if current.kind != Kind::Break || current.extended {
            return vec![];
        }
        let focus = Session {
            id,
            kind: Kind::Focus,
            started_at: now,
            planned_min: EXTEND_MIN,
            paused_at: None,
            paused_ms: 0,
            block_id: current.block_id.clone(),
            area_id: current.area_id.clone(),
            task_id: current.task_id.clone(),
            title: current.title.clone(),
            extended: true,
            break_min: current.break_min,
            distractions: 0,
            lanes: current.carried_lanes(false),
            run_of: current.run_of.clone(),
            starter: false,
        };
        // The extra minutes don't count as another session in the row.
        self.in_row = self.in_row.saturating_sub(1);
        self.current = Some(focus.clone());
        let mut effects = vec![
            Effect::Close {
                id: current.id,
                at: now,
                outcome: Outcome::Stopped,
            },
            Effect::Save(focus),
        ];
        if let Some(run_id) = current.run_of {
            effects.push(Effect::Continued { run_id, at: now });
        }
        effects
    }
}

// ---------------------------------------------------------------------------
// Runtime: database, toasts, and the thread that wakes at the next deadline.
// ---------------------------------------------------------------------------

/// What the UI and tray show.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Status {
    pub kind: Option<Kind>,
    pub title: String,
    pub remaining_ms: i64,
    pub planned_min: i64,
    pub paused: bool,
    pub in_row: u32,
    pub block_id: Option<String>,
    pub distractions: u32,
    /// The run's lanes, in order (empty for a session with no task).
    pub lanes: Vec<LaneStatus>,
}

/// A lane as the widget, tray and sheet show it.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct LaneStatus {
    pub id: String,
    pub title: String,
    pub area_id: Option<String>,
    pub area: Option<String>,
    pub running: bool,
    pub done: bool,
    /// Clock minutes the lane ran so far, shared or not.
    pub wall_min: i64,
    /// Whole minutes since the lane was paused; None unless it is paused
    /// (not running, not done, started before).
    pub paused_min: Option<i64>,
}

fn lane_status(lanes: &[Lane], now: i64) -> Vec<LaneStatus> {
    lanes
        .iter()
        .map(|lane| LaneStatus {
            id: lane.task_id.clone(),
            title: lane.title.clone(),
            area_id: lane.area_id.clone(),
            area: lane.area.clone(),
            running: lane.running_since.is_some(),
            done: lane.done,
            wall_min: lane.wall_ms(now) / MINUTE_MS,
            paused_min: lane
                .paused_since
                .filter(|_| !lane.done && lane.running_since.is_none())
                .map(|since| (now - since).max(0) / MINUTE_MS),
        })
        .collect()
}

pub fn status(machine: &Machine, now: i64) -> Status {
    match &machine.current {
        Some(session) => Status {
            kind: Some(session.kind),
            title: session.title.clone(),
            remaining_ms: session.remaining_ms(now).max(0),
            planned_min: session.planned_min,
            paused: session.paused_at.is_some(),
            in_row: machine.in_row,
            block_id: session.block_id.clone(),
            distractions: session.distractions,
            lanes: lane_status(&session.lanes, now),
        },
        None => Status {
            kind: None,
            title: String::new(),
            remaining_ms: 0,
            planned_min: 0,
            paused: false,
            in_row: machine.in_row,
            block_id: None,
            distractions: 0,
            lanes: Vec::new(),
        },
    }
}

#[derive(Default)]
pub struct Focus {
    pub machine: Mutex<Machine>,
    wake: Condvar,
}

pub type FocusState = Arc<Focus>;

/// A new session id: time + a counter (sortable, unique within the process).
pub fn new_id(now: i64) -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    format!(
        "fs-{now:013}-{:04}",
        COUNTER.fetch_add(1, Ordering::Relaxed) % 10_000
    )
}

fn save(conn: &Connection, session: &Session) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO focus_sessions
           (id, block_id, area_id, task_id, kind, started_at, planned_min, paused_at, paused_ms, extended, run_of,
            starter)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
         ON CONFLICT (id) DO UPDATE SET planned_min = ?7, paused_at = ?8, paused_ms = ?9, extended = ?10,
           area_id = ?3, task_id = ?4",
        params![
            session.id,
            session.block_id,
            session.area_id,
            session.task_id,
            session.kind.as_str(),
            session.started_at,
            session.planned_min,
            session.paused_at,
            session.paused_ms,
            i64::from(session.extended),
            session.run_of,
            i64::from(session.starter),
        ],
    )?;
    // A break carries its run's lanes only in memory; the rows are the run's.
    if session.kind == Kind::Focus {
        for lane in &session.lanes {
            conn.execute(
                "INSERT OR IGNORE INTO focus_run_tasks (session_id, task_id, area_id, position)
                 VALUES (?1, ?2, ?3, ?4)",
                params![session.id, lane.task_id, lane.area_id, lane.position],
            )?;
        }
    }
    Ok(())
}

/// The undo context of a task ticked done in a run's lane.
pub fn lane_context(session_id: &str) -> String {
    format!("lane:{session_id}")
}

/// Pieces of time where exactly one lane ran, per task: the "on its own"
/// part of a clean timing. Spans are clamped to the run.
fn solo_ms(spans: &[(String, i64, i64)], from: i64, to: i64) -> HashMap<String, i64> {
    let clamped: Vec<(&str, i64, i64)> = spans
        .iter()
        .map(|(task, start, end)| (task.as_str(), (*start).max(from), (*end).min(to)))
        .filter(|(_, start, end)| end > start)
        .collect();
    let mut points: Vec<i64> = clamped
        .iter()
        .flat_map(|(_, start, end)| [*start, *end])
        .collect();
    points.sort_unstable();
    points.dedup();
    let mut out: HashMap<String, i64> = HashMap::new();
    for piece in points.windows(2) {
        let (a, b) = (piece[0], piece[1]);
        let mut running: Vec<&str> = clamped
            .iter()
            .filter(|(_, start, end)| *start <= a && *end >= b)
            .map(|(task, _, _)| *task)
            .collect();
        running.sort_unstable();
        running.dedup();
        if let [only] = running.as_slice() {
            *out.entry((*only).to_string()).or_default() += b - a;
        }
    }
    out
}

/// When a run closes: each task's effort (its share, v_focus_share), its
/// wall minutes, and whether it is a clean timing (done live, with at least
/// CLEAN_SHARE of its effort spent while it was the only lane running).
pub fn finish_run(conn: &Connection, session_id: &str) -> rusqlite::Result<()> {
    // A lane's done that was undone since is not a result.
    conn.execute(
        "UPDATE focus_run_tasks SET result = NULL
         WHERE session_id = ?1 AND result = 'done'
           AND task_id NOT IN (SELECT task_id FROM v_run_done WHERE session_id = ?1)",
        [session_id],
    )?;
    let tasks: Vec<(String, Option<String>)> = conn
        .prepare("SELECT task_id, result FROM focus_run_tasks WHERE session_id = ?1")?
        .query_map([session_id], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<Result<_, _>>()?;
    if tasks.is_empty() {
        return Ok(());
    }
    let (started, ended, paused_ms): (i64, Option<i64>, i64) = conn.query_row(
        "SELECT started_at, ended_at, paused_ms FROM focus_sessions WHERE id = ?1",
        [session_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    let Some(ended) = ended else {
        return Ok(());
    };
    let wall = ended - started;
    // Shares are scaled to focus time (pauses out), as the view does.
    let scale = if wall > 0 {
        (wall - paused_ms).max(0) as f64 / wall as f64
    } else {
        0.0
    };
    let spans: Vec<(String, i64, i64)> = conn
        .prepare(
            "SELECT task_id, start_at, end_at FROM focus_lane_spans
             WHERE session_id = ?1 AND end_at IS NOT NULL",
        )?
        .query_map([session_id], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })?
        .collect::<Result<_, _>>()?;
    let solo = solo_ms(&spans, started, ended);
    for (task_id, result) in tasks {
        let wall_ms: i64 = spans
            .iter()
            .filter(|(task, _, _)| *task == task_id)
            .map(|(_, start, end)| ((*end).min(ended) - (*start).max(started)).max(0))
            .sum();
        let effort: f64 = conn.query_row(
            "SELECT COALESCE(SUM(minutes), 0) FROM v_focus_share WHERE session_id = ?1 AND task_id = ?2",
            params![session_id, task_id],
            |row| row.get(0),
        )?;
        let solo_min = solo.get(&task_id).copied().unwrap_or(0) as f64 * scale / 60_000.0;
        let clean = result.as_deref() == Some("done")
            && effort > 0.0
            && solo_min + 1e-9 >= CLEAN_SHARE * effort;
        conn.execute(
            "UPDATE focus_run_tasks SET effort_min = ?3, wall_min = ?4, clean = ?5
             WHERE session_id = ?1 AND task_id = ?2",
            params![
                session_id,
                task_id,
                effort,
                (wall_ms + MINUTE_MS / 2) / MINUTE_MS,
                i64::from(clean)
            ],
        )?;
    }
    Ok(())
}

fn apply_db(conn: &Connection, effects: &[Effect]) -> rusqlite::Result<()> {
    for effect in effects {
        match effect {
            Effect::Save(session) => save(conn, session)?,
            Effect::Close { id, at, outcome } => {
                conn.execute(
                    "UPDATE focus_sessions SET ended_at = ?2, outcome = ?3, paused_at = NULL WHERE id = ?1",
                    params![id, at, outcome.as_str()],
                )?;
                // The focus part is over: every lane still running stops with it.
                conn.execute(
                    "UPDATE focus_lane_spans SET end_at = MAX(start_at, ?2), end_kind = 'run_end'
                     WHERE session_id = ?1 AND end_at IS NULL",
                    params![id, at],
                )?;
                // A run stopped while paused: its pause ends with it.
                conn.execute(
                    "UPDATE focus_pauses SET end_at = MAX(start_at, ?2)
                     WHERE session_id = ?1 AND end_at IS NULL",
                    params![id, at],
                )?;
                finish_run(conn, id)?;
                crate::checkout::on_close(conn, id, *at)?;
            }
            Effect::Continued { run_id, at } => {
                crate::checkout::continued(conn, run_id, *at)?;
            }
            Effect::PauseStart { session_id, at } => {
                conn.execute(
                    "INSERT OR IGNORE INTO focus_pauses (session_id, start_at) VALUES (?1, ?2)",
                    params![session_id, at],
                )?;
            }
            Effect::PauseEnd { session_id, at } => {
                conn.execute(
                    "UPDATE focus_pauses SET end_at = MAX(start_at, ?2)
                     WHERE session_id = ?1 AND end_at IS NULL",
                    params![session_id, at],
                )?;
            }
            Effect::SpanOpen {
                session_id,
                task_id,
                at,
            } => {
                conn.execute(
                    "INSERT INTO focus_lane_spans (session_id, task_id, start_at) VALUES (?1, ?2, ?3)",
                    params![session_id, task_id, at],
                )?;
            }
            Effect::SpanClose {
                session_id,
                task_id,
                at,
                end,
            } => {
                conn.execute(
                    "UPDATE focus_lane_spans SET end_at = MAX(start_at, ?3), end_kind = ?4
                     WHERE session_id = ?1 AND task_id = ?2 AND end_at IS NULL",
                    params![session_id, task_id, at, end.as_str()],
                )?;
            }
            Effect::LaneRemoved {
                session_id,
                task_id,
            } => {
                conn.execute(
                    "DELETE FROM focus_lane_spans WHERE session_id = ?1 AND task_id = ?2",
                    params![session_id, task_id],
                )?;
                conn.execute(
                    "DELETE FROM focus_run_tasks WHERE session_id = ?1 AND task_id = ?2",
                    params![session_id, task_id],
                )?;
            }
            Effect::TaskDone {
                session_id,
                task_id,
                at,
            } => {
                // The run records done only once the task really is done.
                match crate::tasks::mark_done_in(conn, task_id, &lane_context(session_id), *at) {
                    Ok(()) => {
                        conn.execute(
                            "UPDATE focus_run_tasks SET result = 'done' WHERE session_id = ?1 AND task_id = ?2",
                            params![session_id, task_id],
                        )?;
                    }
                    Err(error) => log::error!("could not mark the lane's task done: {error}"),
                }
            }
            Effect::AddDistraction { id } => {
                conn.execute(
                    "UPDATE focus_sessions SET distractions = distractions + 1 WHERE id = ?1",
                    [id],
                )?;
            }
            _ => {}
        }
    }
    Ok(())
}

/// The context for a session: the block's area, task and title, and the
/// area's session and break lengths (25/5 when there is no block).
pub fn context_for(conn: &Connection, block_id: Option<&str>) -> rusqlite::Result<Context> {
    let Some(block_id) = block_id else {
        return Ok(Context {
            title: "Focus".into(),
            focus_min: 25,
            break_min: 5,
            ..Context::default()
        });
    };
    let row = conn
        .query_row(
            "SELECT b.area_id, b.task_id, b.title, COALESCE(a.focus_min, 25), COALESCE(a.break_min, 5)
             FROM day_blocks AS b LEFT JOIN area_items AS a ON a.id = b.area_id
             WHERE b.id = ?1",
            [block_id],
            |row| {
                Ok(Context {
                    block_id: Some(block_id.to_string()),
                    area_id: row.get(0)?,
                    task_id: row.get(1)?,
                    title: row.get(2)?,
                    focus_min: row.get(3)?,
                    break_min: row.get(4)?,
                    lanes: Vec::new(),
                    starter: false,
                })
            },
        )
        .optional()?;
    let Some(mut context) = row else {
        return Ok(plain());
    };
    // A block's task is the run's only lane (none for a block with no task).
    // A task with no area counts for the block's area, as before runs.
    if let Some(task_id) = context.task_id.clone() {
        let block_area = match &context.area_id {
            Some(area) => conn
                .query_row("SELECT name FROM area_items WHERE id = ?1", [area], |row| {
                    row.get(0)
                })
                .optional()?,
            None => None,
        };
        context.lanes = lane_for(conn, &task_id, 1)?
            .map(|mut lane| {
                if lane.area_id.is_none() {
                    lane.area_id.clone_from(&context.area_id);
                    lane.area = block_area;
                }
                lane
            })
            .into_iter()
            .collect();
    }
    Ok(context)
}

/// A task as a lane: its title and area now, nothing run yet. None when the
/// task is gone.
pub fn lane_for(conn: &Connection, task_id: &str, position: i64) -> rusqlite::Result<Option<Lane>> {
    conn.query_row(
        "SELECT t.title, t.area_id, a.name, t.status = 'done'
         FROM task_items AS t LEFT JOIN area_items AS a ON a.id = t.area_id
         WHERE t.id = ?1 AND t.deleted_at IS NULL",
        [task_id],
        |row| {
            Ok(Lane {
                task_id: task_id.to_string(),
                title: row.get(0)?,
                area_id: row.get(1)?,
                area: row.get(2)?,
                position,
                running_since: None,
                done: row.get(3)?,
                closed_ms: 0,
                paused_since: None,
                held: false,
            })
        },
    )
    .optional()
}

/// A run of tasks (T-084): its lanes in the order given (unknown, deleted and
/// repeated ids left out), its first task's area and break, `minutes` long
/// (RUN_MIN when not given). No lanes: Ok(None).
pub fn context_for_run(
    conn: &Connection,
    task_ids: &[String],
    minutes: Option<i64>,
) -> rusqlite::Result<Option<Context>> {
    let mut lanes: Vec<Lane> = Vec::new();
    for task_id in task_ids {
        if lanes.iter().any(|lane| &lane.task_id == task_id) {
            continue;
        }
        let position = i64::try_from(lanes.len()).unwrap_or(i64::MAX - 1) + 1;
        if let Some(lane) = lane_for(conn, task_id, position)? {
            lanes.push(lane);
        }
    }
    let Some(first) = lanes.first() else {
        return Ok(None);
    };
    let break_min: i64 = match &first.area_id {
        Some(area) => conn
            .query_row(
                "SELECT break_min FROM area_items WHERE id = ?1",
                [area],
                |row| row.get(0),
            )
            .optional()?
            .unwrap_or(5),
        None => 5,
    };
    Ok(Some(Context {
        block_id: None,
        area_id: first.area_id.clone(),
        task_id: Some(first.task_id.clone()),
        title: run_title(&lanes),
        focus_min: minutes.unwrap_or(RUN_MIN).max(1),
        break_min,
        lanes,
        starter: false,
    }))
}

/// The area whose focus kit a run applies (plan: a kit only for single-area
/// runs): the one area every task shares; None when they span areas, any
/// has no area, or none is left.
pub fn run_kit_area(conn: &Connection, task_ids: &[String]) -> rusqlite::Result<Option<String>> {
    let mut shared: Option<String> = None;
    for task_id in task_ids {
        let Some(lane) = lane_for(conn, task_id, 0)? else {
            continue;
        };
        let Some(area) = lane.area_id else {
            return Ok(None);
        };
        match &shared {
            Some(seen) if seen != &area => return Ok(None),
            Some(_) => {}
            None => shared = Some(area),
        }
    }
    Ok(shared)
}

/// A session tied to nothing: 25 minutes, a 5-minute break.
fn plain() -> Context {
    Context {
        title: "Focus".into(),
        focus_min: 25,
        break_min: 5,
        ..Context::default()
    }
}

/// A session for an area with no block (spec §1 rule 7): its time counts
/// for the area, with the area's lengths.
pub fn context_for_area(conn: &Connection, area_id: &str) -> rusqlite::Result<Context> {
    let row = conn
        .query_row(
            "SELECT name, focus_min, break_min FROM area_items WHERE id = ?1 AND deleted_at IS NULL",
            [area_id],
            |row| {
                Ok(Context {
                    area_id: Some(area_id.to_string()),
                    title: row.get(0)?,
                    focus_min: row.get(1)?,
                    break_min: row.get(2)?,
                    ..Context::default()
                })
            },
        )
        .optional()?;
    Ok(row.unwrap_or_else(plain))
}

/// What a session is for: a block wins over an area; neither is a plain one.
pub fn context_for_target(
    conn: &Connection,
    block_id: Option<&str>,
    area_id: Option<&str>,
) -> rusqlite::Result<Context> {
    match (block_id, area_id) {
        (Some(_), _) | (None, None) => context_for(conn, block_id),
        (None, Some(area_id)) => context_for_area(conn, area_id),
    }
}

/// A block on today's board, as the set-up sheet offers it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DayBlock {
    pub id: String,
    pub title: String,
    pub start_at: i64,
    pub end_at: i64,
    pub kind: String,
    pub area_id: Option<String>,
}

/// Today's blocks (logical day), skipped and moved ones left out.
pub fn today_blocks(conn: &Connection, now: i64) -> rusqlite::Result<Vec<DayBlock>> {
    let (date, _) = crate::tasks::logical_day(now);
    let mut statement = conn.prepare(
        "SELECT id, title, start_at, end_at, kind, area_id FROM day_blocks
         WHERE logical_date = ?1 AND deleted_at IS NULL AND status NOT IN ('skipped', 'moved')
         ORDER BY start_at, end_at, title",
    )?;
    statement
        .query_map([date], |row| {
            Ok(DayBlock {
                id: row.get(0)?,
                title: row.get(1)?,
                start_at: row.get(2)?,
                end_at: row.get(3)?,
                kind: row.get(4)?,
                area_id: row.get(5)?,
            })
        })?
        .collect()
}

/// An area the sheet offers ("an area" in spec §1 rule 7).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AreaChoice {
    pub id: String,
    pub name: String,
}

/// Active areas in planning order.
pub fn area_choices(conn: &Connection) -> rusqlite::Result<Vec<AreaChoice>> {
    let mut statement = conn.prepare(
        "SELECT id, name FROM area_items WHERE active = 1 AND deleted_at IS NULL
         ORDER BY priority_rank, name",
    )?;
    statement
        .query_map([], |row| {
            Ok(AreaChoice {
                id: row.get(0)?,
                name: row.get(1)?,
            })
        })?
        .collect()
}

/// The undo context of a block added by "Other…".
pub fn other_context(block_id: &str) -> String {
    format!("focus:{block_id}")
}

/// "Other…" on the sheet: adds a neutral block at `now` for `minutes`, through
/// the allowlisted tx ops so it is logged and can be undone. Returns its id.
pub fn add_other_block(
    conn: &Connection,
    title: &str,
    minutes: i64,
    now: i64,
) -> Result<String, crate::tx::TxError> {
    let id = new_id(now).replacen("fs-", "fb-", 1);
    let (date, _) = crate::tasks::logical_day(now);
    let mut values = serde_json::Map::new();
    values.insert("logical_date".into(), date.into());
    values.insert("start_at".into(), now.into());
    values.insert("end_at".into(), (now + minutes.max(1) * MINUTE_MS).into());
    values.insert("kind".into(), "area".into());
    values.insert("area_id".into(), serde_json::Value::Null);
    values.insert("title".into(), title.trim().into());
    values.insert("source".into(), "user".into());
    let ops = [crate::tx::Op::Insert {
        table: "day_blocks".into(),
        id: id.clone(),
        values,
    }];
    let txn = conn
        .unchecked_transaction()
        .map_err(|error| crate::tx::TxError::Sql(error.to_string()))?;
    crate::tx::apply_ops(&txn, "user", Some(&other_context(&id)), &ops, now)?;
    txn.commit()
        .map_err(|error| crate::tx::TxError::Sql(error.to_string()))?;
    Ok(id)
}

/// Takes back a block "Other…" added when its session did not start.
pub fn remove_other_block(conn: &Connection, block_id: &str, now: i64) {
    let undo = || -> Result<(), crate::tx::TxError> {
        let txn = conn.unchecked_transaction()?;
        crate::tx::undo_context(&txn, "user", &other_context(block_id), now)?;
        txn.commit()?;
        Ok(())
    };
    if let Err(error) = undo() {
        log::warn!("could not take back the focus block: {error}");
    }
}

/// Loads the open session (if any) and the current row after a restart.
pub fn restore(conn: &Connection, now: i64) -> rusqlite::Result<Machine> {
    let open = conn
        .query_row(
            "SELECT s.id, s.kind, s.started_at, s.planned_min, s.paused_at, s.paused_ms, s.block_id,
                    s.area_id, s.task_id, s.extended,
                    COALESCE(f.intent_text, b.title), COALESCE(a.break_min, 5),
                    s.distractions, s.run_of, COALESCE(a.name, 'Focus'), s.starter
             FROM focus_sessions AS s
             LEFT JOIN day_blocks AS b ON b.id = s.block_id
             LEFT JOIN area_items AS a ON a.id = s.area_id
             -- A break carries its session's intent as its title (break id = session id + '-break').
             LEFT JOIN focus_sessions AS f ON f.id = replace(s.id, '-break', '') AND f.kind = 'focus'
             WHERE s.ended_at IS NULL ORDER BY s.started_at DESC LIMIT 1",
            [],
            |row| {
                let kind = match row.get::<_, String>(1)?.as_str() {
                    "break" => Kind::Break,
                    "long_break" => Kind::LongBreak,
                    _ => Kind::Focus,
                };
                let named: Option<String> = row.get(10)?;
                let area_name: String = row.get(14)?;
                Ok((
                    Session {
                        id: row.get(0)?,
                        kind,
                        started_at: row.get(2)?,
                        planned_min: row.get(3)?,
                        paused_at: row.get(4)?,
                        paused_ms: row.get(5)?,
                        block_id: row.get(6)?,
                        area_id: row.get(7)?,
                        task_id: row.get(8)?,
                        extended: row.get::<_, i64>(9)? == 1,
                        title: area_name,
                        break_min: row.get(11)?,
                        distractions: row.get(12)?,
                        lanes: Vec::new(),
                        run_of: row.get(13)?,
                        starter: row.get::<_, i64>(15)? == 1,
                    },
                    named,
                ))
            },
        )
        .optional()?;
    // The lanes: a run's own; a break's are those of the session it follows
    // (its id less '-break', as tick names it), with nothing running.
    let open = match open {
        Some((mut session, named)) => {
            session.lanes = match (session.kind, session.id.strip_suffix("-break")) {
                (Kind::Focus, _) => {
                    let mut lanes = load_lanes(conn, &session.id, true)?;
                    if let Some(paused_at) = session.paused_at {
                        for lane in &mut lanes {
                            if !lane.done && lane.paused_since == Some(paused_at) {
                                lane.held = true;
                                lane.paused_since = None;
                            }
                        }
                    }
                    lanes
                }
                (_, Some(before)) => load_lanes(conn, before, false)?,
                _ => Vec::new(),
            };
            match named {
                Some(title) => session.title = title,
                None if !session.lanes.is_empty() => session.title = run_title(&session.lanes),
                None => {}
            }
            Some(session)
        }
        None => None,
    };
    // The row: completed focus sessions, each starting within the gap of the previous end.
    let mut statement = conn.prepare(
        "SELECT started_at, ended_at FROM focus_sessions
         WHERE kind = 'focus' AND outcome = 'completed' AND ended_at > ?1 ORDER BY started_at DESC LIMIT 8",
    )?;
    let recent: Vec<(i64, i64)> = statement
        .query_map([now - 6 * 60 * MINUTE_MS], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })?
        .collect::<Result<_, _>>()?;
    let mut in_row = 0;
    let mut previous_start = now;
    for (started, ended) in &recent {
        if previous_start - ended > ROW_GAP_MS {
            break;
        }
        in_row += 1;
        previous_start = *started;
    }
    Ok(Machine {
        current: open,
        in_row,
        last_focus_end: recent.first().map(|(_, ended)| *ended),
        ..Machine::default()
    })
}

/// A run's lanes from the database, in order, with the time they ran. `live`:
/// with their open span too (a break shows its run's lanes, none running).
/// A lane is done while its task is (an undone done reopens it).
fn load_lanes(conn: &Connection, session_id: &str, live: bool) -> rusqlite::Result<Vec<Lane>> {
    let mut statement = conn.prepare(
        "SELECT r.task_id, t.title, r.area_id, a.name, r.position,
                EXISTS (SELECT 1 FROM v_run_done AS d
                        WHERE d.session_id = r.session_id AND d.task_id = r.task_id),
                (SELECT MIN(p.start_at) FROM focus_lane_spans AS p
                 WHERE p.session_id = r.session_id AND p.task_id = r.task_id AND p.end_at IS NULL),
                (SELECT COALESCE(SUM(p.end_at - p.start_at), 0) FROM focus_lane_spans AS p
                 WHERE p.session_id = r.session_id AND p.task_id = r.task_id AND p.end_at IS NOT NULL),
                (SELECT CASE WHEN p.end_kind = 'pause' THEN p.end_at END FROM focus_lane_spans AS p
                 WHERE p.session_id = r.session_id AND p.task_id = r.task_id
                 ORDER BY p.end_at IS NULL DESC, p.start_at DESC LIMIT 1)
         FROM focus_run_tasks AS r
         JOIN task_items AS t ON t.id = r.task_id
         LEFT JOIN area_items AS a ON a.id = r.area_id
         WHERE r.session_id = ?1
         ORDER BY r.position",
    )?;
    statement
        .query_map([session_id], |row| {
            Ok(Lane {
                task_id: row.get(0)?,
                title: row.get(1)?,
                area_id: row.get(2)?,
                area: row.get(3)?,
                position: row.get(4)?,
                done: row.get(5)?,
                running_since: if live { row.get(6)? } else { None },
                closed_ms: row.get(7)?,
                paused_since: if live { row.get(8)? } else { None },
                held: false,
            })
        })?
        .collect()
}

/// Reopens the lanes whose task is no longer done (its done was undone), so
/// the run lets them start again. Called before an event and a status read.
pub fn refresh_done(conn: &Connection, machine: &mut Machine) -> rusqlite::Result<()> {
    let Some(session) = machine.current.as_mut() else {
        return Ok(());
    };
    // The run the lanes belong to: a break's are its run's (as load_lanes reads them).
    let run = match (session.kind, session.id.strip_suffix("-break")) {
        (Kind::Focus, _) | (_, None) => session.id.clone(),
        (_, Some(before)) => before.to_string(),
    };
    let mut open = Vec::new();
    for lane in session.lanes.iter().filter(|lane| lane.done) {
        let done: Option<bool> = conn
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM v_run_done WHERE session_id = ?2 AND task_id = ?1)
                 FROM task_items WHERE id = ?1",
                params![lane.task_id, run],
                |row| row.get(0),
            )
            .optional()?;
        if done == Some(false) {
            open.push(lane.task_id.clone());
        }
    }
    session.reopen_lanes(&open);
    Ok(())
}

/// Tables a set of effects wrote, for "data-changed".
fn changed_tables(effects: &[Effect]) -> Vec<&'static str> {
    let mut tables = Vec::new();
    let mut add = |table: &'static str| {
        if !tables.contains(&table) {
            tables.push(table);
        }
    };
    for effect in effects {
        match effect {
            Effect::Save(_) | Effect::Close { .. } | Effect::AddDistraction { .. } => {
                add("focus_sessions");
                add("focus_run_tasks");
                add("focus_lane_spans");
            }
            Effect::SpanOpen { .. }
            | Effect::SpanClose { .. }
            | Effect::LaneRemoved { .. }
            | Effect::PauseStart { .. }
            | Effect::PauseEnd { .. } => {
                add("focus_run_tasks");
                add("focus_lane_spans");
            }
            Effect::TaskDone { .. } => {
                add("focus_run_tasks");
                add("task_items");
            }
            Effect::Continued { .. } => {
                add("focus_sessions");
                add("focus_run_tasks");
            }
            _ => {}
        }
    }
    tables
}

/// Runs an event through the machine, saves, shows toasts, and wakes the timer thread.
pub fn dispatch(app: &AppHandle, event: Event) -> Vec<Effect> {
    dispatch_with(app, event, true)
}

/// dispatch without the check-out toast: a call-off stops the run and shows
/// its own toast. The check-out stays pending for the sheet or Today.
pub fn dispatch_quiet(app: &AppHandle, event: Event) -> Vec<Effect> {
    dispatch_with(app, event, false)
}

fn dispatch_with(app: &AppHandle, event: Event, run_end_toast: bool) -> Vec<Effect> {
    let now = clock::now_ms();
    let focus = app.state::<FocusState>();
    let effects = {
        let mut machine = focus.machine.lock();
        let db = app.state::<Db>();
        let conn = db.write.lock();
        if let Err(error) = refresh_done(&conn, &mut machine) {
            log::warn!("could not read which lanes are done: {error}");
        }
        let effects = machine.handle(event, now);
        if let Err(error) = apply_db(&conn, &effects) {
            log::error!("could not save the focus session: {error}");
        }
        effects
    };
    focus.wake.notify_all();
    let changed_session = effects
        .iter()
        .any(|effect| matches!(effect, Effect::Save(_) | Effect::Close { .. }));
    // Toasts wait for Do not disturb to be restored (a break toast must not
    // land while it is on). Switching it can take a moment, so both run off
    // the calling thread (the tray menu and commands must stay responsive).
    let toasts: Vec<Effect> = effects
        .iter()
        .filter(|effect| {
            matches!(effect, Effect::BreakStarted { .. } | Effect::BreakOver)
                || (run_end_toast && matches!(effect, Effect::RunEnded { .. }))
        })
        .cloned()
        .collect();
    if changed_session || !toasts.is_empty() {
        let handle = app.clone();
        std::thread::spawn(move || {
            if changed_session {
                sync_dnd(&handle);
            }
            show_toasts(&handle, &toasts);
        });
    }
    let tables = changed_tables(&effects);
    let completed = effects.iter().any(|effect| {
        matches!(
            effect,
            Effect::Close {
                outcome: Outcome::Completed,
                ..
            }
        )
    });
    if completed {
        crate::guard::after_complete(app);
    }
    if !tables.is_empty() {
        let _ = app.emit("focus-changed", ());
        let _ = app.emit("data-changed", tables);
    }
    effects
}

/// The toasts of a dispatch: the check-out when a run ended (with its break
/// in the same toast), the plain break toast after a session with no run
/// tasks, and the next run when a break is over.
fn show_toasts(app: &AppHandle, effects: &[Effect]) {
    let rest = effects.iter().find_map(|effect| match effect {
        Effect::BreakStarted {
            minutes,
            long,
            can_extend,
        } => Some(crate::checkout::Rest {
            minutes: *minutes,
            long: *long,
            can_extend: *can_extend,
        }),
        _ => None,
    });
    let run_ended = effects
        .iter()
        .any(|effect| matches!(effect, Effect::RunEnded { .. }));
    if let (Some(rest), false) = (rest, run_ended) {
        crate::checkout::show_break(app, rest);
    }
    for effect in effects {
        match effect {
            Effect::RunEnded { id, starter } => {
                crate::checkout::show_run_end(app, id, *starter, rest);
            }
            Effect::BreakOver => crate::checkout::show_break_over(app),
            _ => {}
        }
    }
}

/// Do not disturb follows the timer: on during focus, restored otherwise.
pub fn sync_dnd(app: &AppHandle) {
    crate::dnd::sync(app, || {
        let focus = app.state::<FocusState>();
        let machine = focus.machine.lock();
        machine
            .current
            .as_ref()
            .is_some_and(|session| session.kind == Kind::Focus)
    });
}

/// "This session I will…": shown as the session's title and stored on its row.
pub fn set_intent(app: &AppHandle, intent: &str) {
    let focus = app.state::<FocusState>();
    let id = {
        let mut machine = focus.machine.lock();
        match machine.current.as_mut() {
            Some(session) if session.kind == Kind::Focus => {
                session.title = intent.to_string();
                Some(session.id.clone())
            }
            _ => None,
        }
    };
    let Some(id) = id else { return };
    let db = app.state::<Db>();
    if let Err(error) = db.write.lock().execute(
        "UPDATE focus_sessions SET intent_text = ?1 WHERE id = ?2",
        rusqlite::params![intent, id],
    ) {
        log::warn!("could not save the session intent: {error}");
    }
    let _ = app.emit("focus-changed", ());
}

/// What the last focus session was for (its block, else its area), so the
/// next round after a break counts for the same thing (spec §1 rule 7).
pub fn last_target(conn: &Connection) -> (Option<String>, Option<String>) {
    conn.query_row(
        "SELECT block_id, area_id FROM focus_sessions WHERE kind = 'focus'
         ORDER BY started_at DESC LIMIT 1",
        [],
        |row| {
            let block: Option<String> = row.get(0)?;
            let area: Option<String> = row.get(1)?;
            Ok(match block {
                Some(block) => (Some(block), None),
                None => (None, area),
            })
        },
    )
    .unwrap_or((None, None))
}

/// Starts a session for a block (or a plain 25-minute one).
pub fn start_with_block(app: &AppHandle, block_id: Option<String>, force: bool) -> Vec<Effect> {
    start_for(app, block_id.as_deref(), None, force)
}

/// Starts a session for a block, an area with no block, or nothing.
pub fn start_for(
    app: &AppHandle,
    block_id: Option<&str>,
    area_id: Option<&str>,
    force: bool,
) -> Vec<Effect> {
    let context = {
        let db = app.state::<Db>();
        let conn = db.write.lock();
        context_for_target(&conn, block_id, area_id)
    };
    match context {
        Ok(context) => start_context(app, context, force),
        Err(error) => {
            log::error!("could not read the block for focus: {error}");
            vec![]
        }
    }
}

/// Starts a session for a context: the hard stop, the machine, the cap.
fn start_context(app: &AppHandle, context: Context, force: bool) -> Vec<Effect> {
    let now = clock::now_ms();
    if !force && crate::guard::stopped_now(&app.state::<Db>().write.lock(), now) {
        return vec![Effect::PastHardStop];
    }
    let id = new_id(now);
    let effects = dispatch(
        app,
        Event::Start {
            context,
            force,
            id: id.clone(),
        },
    );
    if effects
        .iter()
        .any(|e| matches!(e, Effect::Save(s) if s.id == id))
    {
        crate::guard::after_start(app, &id);
    }
    effects
}

/// Starts a run of tasks (T-084); the first task's lane starts at once. The
/// run ends before the next set-time anchor inside it (T-087).
pub fn start_run(
    app: &AppHandle,
    task_ids: &[String],
    minutes: Option<i64>,
    force: bool,
) -> Result<Vec<Effect>, String> {
    let context = {
        let db = app.state::<Db>();
        let conn = db.write.lock();
        let capped = crate::run_plan::capped(&conn, clock::now_ms(), minutes.unwrap_or(RUN_MIN))
            .map_err(|error| error.to_string())?;
        context_for_run(&conn, task_ids, Some(capped.minutes)).map_err(|error| error.to_string())?
    };
    let mut context = context.ok_or_else(|| "Pick at least one task for the run.".to_string())?;
    // "Just 10 min" and the break-over toast's [10 min]: a starter.
    context.starter = minutes == Some(STARTER_MIN);
    Ok(start_context(app, context, force))
}

/// "+ Add" on a running run: the task joins as a lane, not started.
pub fn add_lane(app: &AppHandle, task_id: &str) -> Result<(), String> {
    let lane = {
        let db = app.state::<Db>();
        let conn = db.write.lock();
        lane_for(&conn, task_id, 0).map_err(|error| error.to_string())?
    };
    let lane = lane.ok_or_else(|| "That task is gone.".to_string())?;
    dispatch(app, Event::LaneAdd { lane });
    Ok(())
}

/// Restores the timer after a restart. Call `run` once the state is managed.
pub fn restore_state(app: &AppHandle) -> FocusState {
    let machine = {
        let db = app.state::<Db>();
        let conn = db.write.lock();
        let mut machine = restore(&conn, clock::now_ms()).unwrap_or_else(|error| {
            log::error!("could not restore the focus timer: {error}");
            Machine::default()
        });
        // The timer thread ticks every minute: a longer gap is a sleep.
        machine.minute_ticks = true;
        machine
    };

    Arc::new(Focus {
        machine: Mutex::new(machine),
        wake: Condvar::new(),
    })
}

/// Starts the thread that ticks at each deadline (and each minute, for the countdown).
pub fn run(app: &AppHandle, state: FocusState) {
    let thread_state = state;
    let handle = app.clone();
    let spawned = std::thread::Builder::new()
        .name("sirna-focus".into())
        .spawn(move || {
            loop {
                // Sleep until the session's end (or a minute, to refresh the countdown), or until poked.
                {
                    let mut machine = thread_state.machine.lock();
                    let wait_ms = match &machine.current {
                        Some(session) if session.paused_at.is_none() => {
                            session.remaining_ms(clock::now_ms()).clamp(200, MINUTE_MS)
                        }
                        _ => MINUTE_MS,
                    };
                    thread_state.wake.wait_for(
                        &mut machine,
                        Duration::from_millis(u64::try_from(wait_ms).unwrap_or(60_000)),
                    );
                }
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    dispatch(&handle, Event::Tick);
                    let _ = handle.emit("focus-tick", ());
                }));
                if result.is_err() {
                    log::error!("the focus tick panicked; it will run again");
                }
            }
        });
    if let Err(error) = spawned {
        log::error!("could not start the focus timer: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{db, migrate};

    const T0: i64 = 1_794_387_600_000; // 2026-11-11 12:00 Addis

    fn context() -> Context {
        Context {
            block_id: Some("b1".into()),
            area_id: Some("coding".into()),
            task_id: None,
            title: "Coding".into(),
            focus_min: 25,
            break_min: 5,
            lanes: Vec::new(),
            starter: false,
        }
    }

    fn start(machine: &mut Machine, now: i64, n: u32) -> Vec<Effect> {
        machine.handle(
            Event::Start {
                context: context(),
                force: false,
                id: format!("s{n}"),
            },
            now,
        )
    }

    fn minutes(n: i64) -> i64 {
        n * MINUTE_MS
    }

    #[test]
    fn a_session_ends_with_a_short_break() {
        let mut m = Machine::default();
        start(&mut m, T0, 1);
        assert!(m.handle(Event::Tick, T0 + minutes(24)).is_empty());
        let effects = m.handle(Event::Tick, T0 + minutes(25));
        assert!(effects.contains(&Effect::BreakStarted {
            minutes: 5,
            long: false,
            can_extend: true
        }));
        assert_eq!(m.current.as_ref().map(|s| s.kind), Some(Kind::Break));
        let effects = m.handle(Event::Tick, T0 + minutes(30));
        assert!(effects.contains(&Effect::BreakOver));
        assert!(m.current.is_none());
    }

    #[test]
    fn the_fourth_session_in_a_row_gets_a_long_break() {
        let mut m = Machine::default();
        let mut now = T0;
        for n in 1..=4 {
            start(&mut m, now, n);
            now += minutes(25);
            let effects = m.handle(Event::Tick, now);
            let long = n == 4;
            assert!(
                effects
                    .iter()
                    .any(|e| matches!(e, Effect::BreakStarted { long: l, .. } if *l == long)),
                "session {n}"
            );
            now += minutes(if long { 20 } else { 5 });
            m.handle(Event::Tick, now);
        }
    }

    #[test]
    fn a_gap_of_more_than_15_minutes_starts_a_new_row() {
        let mut m = Machine::default();
        let mut now = T0;
        for n in 1..=3 {
            start(&mut m, now, n);
            now += minutes(25);
            m.handle(Event::Tick, now);
            now += minutes(5);
            m.handle(Event::Tick, now);
        }
        now += minutes(60);
        start(&mut m, now, 4);
        now += minutes(25);
        let effects = m.handle(Event::Tick, now);
        assert!(effects.contains(&Effect::BreakStarted {
            minutes: 5,
            long: false,
            can_extend: true
        }));
    }

    #[test]
    fn starting_early_in_a_long_break_needs_a_second_tap() {
        let mut m = Machine {
            in_row: 3,
            last_focus_end: Some(T0),
            ..Machine::default()
        };
        start(&mut m, T0, 1);
        m.handle(Event::Tick, T0 + minutes(25));
        assert_eq!(m.current.as_ref().map(|s| s.kind), Some(Kind::LongBreak));
        assert_eq!(
            start(&mut m, T0 + minutes(30), 2),
            vec![Effect::NeedConfirm]
        );
        let forced = m.handle(
            Event::Start {
                context: context(),
                force: true,
                id: "s3".into(),
            },
            T0 + minutes(30),
        );
        assert!(
            forced
                .iter()
                .any(|e| matches!(e, Effect::Save(s) if s.kind == Kind::Focus))
        );
        // After 10 minutes of the long break, no confirm is needed.
        let mut m2 = Machine {
            in_row: 3,
            last_focus_end: Some(T0),
            ..Machine::default()
        };
        start(&mut m2, T0, 1);
        m2.handle(Event::Tick, T0 + minutes(25));
        assert!(
            start(&mut m2, T0 + minutes(36), 2)
                .iter()
                .any(|e| matches!(e, Effect::Save(_)))
        );
    }

    #[test]
    fn a_session_found_long_after_its_end_closes_as_interrupted() {
        let mut m = Machine::default();
        start(&mut m, T0, 1);
        let effects = m.handle(Event::Tick, T0 + minutes(25 + 31));
        assert_eq!(
            effects,
            vec![Effect::Close {
                id: "s1".into(),
                at: T0 + minutes(25),
                outcome: Outcome::Interrupted
            }]
        );
        assert!(m.current.is_none());
        assert_eq!(m.in_row, 0);
    }

    #[test]
    fn pausing_moves_the_end() {
        let mut m = Machine::default();
        start(&mut m, T0, 1);
        m.handle(Event::Pause, T0 + minutes(10));
        assert!(
            m.handle(Event::Tick, T0 + minutes(40)).is_empty(),
            "no tick while paused"
        );
        m.handle(Event::Resume, T0 + minutes(15));
        assert_eq!(
            m.current.as_ref().map(|s| s.ends_at()),
            Some(T0 + minutes(30))
        );
    }

    #[test]
    fn stop_and_distracted_and_double_start() {
        let mut m = Machine::default();
        start(&mut m, T0, 1);
        assert_eq!(start(&mut m, T0 + 1, 2), vec![Effect::AlreadyFocusing]);
        assert_eq!(
            m.handle(Event::Distracted, T0 + 2),
            vec![Effect::AddDistraction { id: "s1".into() }]
        );
        assert_eq!(
            m.handle(Event::Stop, T0 + 3),
            vec![Effect::Close {
                id: "s1".into(),
                at: T0 + 3,
                outcome: Outcome::Stopped
            }]
        );
        assert!(m.current.is_none());
    }

    #[test]
    fn stopping_while_paused_keeps_the_pause_out_of_focus_time() {
        let mut m = Machine::default();
        start(&mut m, T0, 1);
        m.handle(Event::Pause, T0 + minutes(5));
        let effects = m.handle(Event::Stop, T0 + minutes(50));
        assert!(
            effects.iter().any(|e| matches!(
                e,
                Effect::Save(s) if s.paused_ms == minutes(45) && s.paused_at.is_none()
            )),
            "{effects:?}"
        );
        assert_eq!(
            effects.last(),
            Some(&Effect::Close {
                id: "s1".into(),
                at: T0 + minutes(50),
                outcome: Outcome::Stopped
            })
        );
    }

    #[test]
    fn counts_distractions_on_the_session() {
        let mut m = Machine::default();
        start(&mut m, T0, 1);
        assert_eq!(status(&m, T0).distractions, 0);
        m.handle(Event::Distracted, T0 + 1);
        m.handle(Event::Distracted, T0 + 2);
        assert_eq!(status(&m, T0 + 3).distractions, 2);
        m.handle(Event::Stop, T0 + 4);
        assert_eq!(status(&m, T0 + 5).distractions, 0);
    }

    #[test]
    fn extend_once_from_a_short_break() {
        let mut m = Machine::default();
        start(&mut m, T0, 1);
        m.handle(Event::Tick, T0 + minutes(25));
        let effects = m.handle(Event::Extend { id: "x1".into() }, T0 + minutes(26));
        assert!(
            effects
                .iter()
                .any(|e| matches!(e, Effect::Save(s) if s.planned_min == EXTEND_MIN && s.extended))
        );
        // The extension ends in a break that can't be extended again.
        let effects = m.handle(Event::Tick, T0 + minutes(31));
        assert!(effects.contains(&Effect::BreakStarted {
            minutes: 5,
            long: false,
            can_extend: false
        }));
        assert!(
            m.handle(Event::Extend { id: "x2".into() }, T0 + minutes(32))
                .is_empty()
        );
    }

    fn conn() -> Connection {
        let mut conn = Connection::open_in_memory().expect("open");
        db::configure(&conn).expect("pragmas");
        migrate::run(&mut conn, migrate::MIGRATIONS, 0).expect("migrate");
        conn
    }

    #[test]
    fn sessions_are_saved_and_restored_after_a_restart() {
        let conn = conn();
        let mut m = Machine::default();
        let effects = m.handle(
            Event::Start {
                context: Context {
                    title: "Focus".into(),
                    focus_min: 25,
                    break_min: 5,
                    ..Context::default()
                },
                force: false,
                id: "s1".into(),
            },
            T0,
        );
        apply_db(&conn, &effects).expect("save");
        let restored = restore(&conn, T0 + minutes(10)).expect("restore");
        assert_eq!(
            restored.current.as_ref().map(|s| (s.id.as_str(), s.kind)),
            Some(("s1", Kind::Focus))
        );

        let mut restored = restored;
        let effects = restored.handle(Event::Tick, T0 + minutes(25));
        apply_db(&conn, &effects).expect("save");
        let outcome: String = conn
            .query_row(
                "SELECT outcome FROM focus_sessions WHERE id = 's1'",
                [],
                |r| r.get(0),
            )
            .expect("outcome");
        assert_eq!(outcome, "completed");
        assert_eq!(restore(&conn, T0 + minutes(26)).expect("row").in_row, 1);
    }

    fn start_plain(machine: &mut Machine, now: i64) -> Vec<Effect> {
        machine.handle(
            Event::Start {
                context: plain(),
                force: false,
                id: "s1".into(),
            },
            now,
        )
    }

    #[test]
    fn a_session_stopped_while_paused_counts_only_the_time_before_the_pause() {
        let conn = conn();
        let mut m = Machine::default();
        apply_db(&conn, &start_plain(&mut m, T0)).expect("start");
        apply_db(&conn, &m.handle(Event::Pause, T0 + minutes(5))).expect("pause");
        apply_db(&conn, &m.handle(Event::Stop, T0 + minutes(50))).expect("stop");
        let (focus, paused_at): (i64, Option<i64>) = conn
            .query_row(
                "SELECT (ended_at - started_at - paused_ms) / 60000, paused_at FROM focus_sessions WHERE id = 's1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .expect("row");
        assert_eq!((focus, paused_at), (5, None));
    }

    #[test]
    fn the_distraction_count_survives_a_restart() {
        let conn = conn();
        let mut m = Machine::default();
        apply_db(&conn, &start_plain(&mut m, T0)).expect("start");
        apply_db(&conn, &m.handle(Event::Distracted, T0 + 1)).expect("one");
        apply_db(&conn, &m.handle(Event::Distracted, T0 + 2)).expect("two");
        let restored = restore(&conn, T0 + minutes(1)).expect("restore");
        assert_eq!(status(&restored, T0 + minutes(1)).distractions, 2);
    }

    #[test]
    fn a_session_uses_its_areas_lengths() {
        let conn = conn();
        conn.execute_batch(
            "INSERT INTO day_blocks (id, logical_date, start_at, end_at, kind, area_id, title, created_at, updated_at)
             VALUES ('b1', '2026-11-11', 0, 1, 'area', 'coding', 'Coding skills', 0, 0);",
        )
        .expect("block");
        let context = context_for(&conn, Some("b1")).expect("context");
        assert_eq!(
            (context.focus_min, context.break_min, context.title.as_str()),
            (50, 10, "Coding skills")
        );
        assert_eq!(context_for(&conn, None).expect("plain").focus_min, 25);
    }

    /// Old data stays readable: a session's intent and its Yes/Partly/No
    /// answer from before the check-out (T-088 retired that toast).
    #[test]
    fn an_old_intent_answer_stays_readable() {
        let conn = conn();
        conn.execute(
            "INSERT INTO focus_sessions (id, kind, started_at, planned_min, ended_at, outcome, intent_text, intent_done)
             VALUES ('a', 'focus', ?1, 25, ?2, 'completed', 'write tests', 'partly')",
            params![T0 - minutes(25), T0],
        )
        .expect("session");
        let answer: String = conn
            .query_row(
                "SELECT intent_done FROM focus_sessions WHERE id = 'a'",
                [],
                |r| r.get(0),
            )
            .expect("answer");
        assert_eq!(answer, "partly");
    }

    #[test]
    fn the_intent_survives_a_restart_as_the_title() {
        let conn = conn();
        conn.execute(
            "INSERT INTO focus_sessions (id, kind, started_at, planned_min, intent_text)
             VALUES ('s1', 'focus', ?1, 25, 'outline the post')",
            [T0],
        )
        .expect("session");
        let restored = restore(&conn, T0 + minutes(5)).expect("restore");
        assert_eq!(
            restored.current.map(|s| s.title),
            Some("outline the post".into())
        );
    }

    #[test]
    fn an_area_session_takes_the_areas_name_and_lengths() {
        let conn = conn();
        let context = context_for_target(&conn, None, Some("coding")).expect("area");
        assert_eq!(context.block_id, None);
        assert_eq!(context.area_id.as_deref(), Some("coding"));
        assert_eq!(
            (context.title.as_str(), context.focus_min, context.break_min),
            ("Coding skills", 50, 10)
        );
        // An unknown area is a plain session.
        let unknown = context_for_target(&conn, None, Some("nope")).expect("plain");
        assert_eq!((unknown.area_id, unknown.focus_min), (None, 25));
        assert_eq!(
            context_for_target(&conn, None, None).expect("plain").title,
            "Focus"
        );
    }

    #[test]
    fn a_block_wins_over_an_area() {
        let conn = conn();
        conn.execute_batch(
            "INSERT INTO day_blocks (id, logical_date, start_at, end_at, kind, area_id, title, created_at, updated_at)
             VALUES ('b1', '2026-11-11', 0, 1, 'fixed', NULL, 'Lunch', 0, 0);",
        )
        .expect("block");
        let context = context_for_target(&conn, Some("b1"), Some("coding")).expect("block");
        assert_eq!(
            (
                context.block_id.as_deref(),
                context.area_id,
                context.title.as_str()
            ),
            (Some("b1"), None, "Lunch")
        );
    }

    #[test]
    fn the_next_round_after_a_break_counts_for_the_same_block_or_area() {
        let conn = conn();
        assert_eq!(last_target(&conn), (None, None));
        conn.execute(
            "INSERT INTO focus_sessions (id, area_id, kind, started_at, planned_min)
             VALUES ('s1', 'quran', 'focus', ?1, 20)",
            [T0],
        )
        .expect("area session");
        assert_eq!(last_target(&conn), (None, Some("quran".into())));
        conn.execute_batch(
            "INSERT INTO day_blocks (id, logical_date, start_at, end_at, kind, area_id, title, created_at, updated_at)
             VALUES ('b1', '2026-11-11', 0, 1, 'area', 'coding', 'Coding skills', 0, 0);",
        )
        .expect("block");
        conn.execute(
            "INSERT INTO focus_sessions (id, block_id, area_id, kind, started_at, planned_min)
             VALUES ('s2', 'b1', 'coding', 'focus', ?1, 50)",
            [T0 + minutes(30)],
        )
        .expect("block session");
        assert_eq!(last_target(&conn), (Some("b1".into()), None));
    }

    #[test]
    fn an_area_session_keeps_its_area_name_after_a_restart() {
        let conn = conn();
        conn.execute(
            "INSERT INTO focus_sessions (id, area_id, kind, started_at, planned_min)
             VALUES ('s1', 'quran', 'focus', ?1, 20)",
            [T0],
        )
        .expect("session");
        let restored = restore(&conn, T0 + minutes(5)).expect("restore");
        assert_eq!(restored.current.map(|s| s.title), Some("Quran".into()));
    }

    #[test]
    fn the_sheet_lists_todays_blocks_and_active_areas() {
        let conn = conn();
        conn.execute_batch(
            "INSERT INTO day_blocks (id, logical_date, start_at, end_at, kind, area_id, title, status, created_at, updated_at)
             VALUES ('late', '2026-11-11', 20, 30, 'area', 'coding', 'Coding skills', 'planned', 0, 0),
                    ('early', '2026-11-11', 10, 20, 'fixed', NULL, 'Lunch', 'planned', 0, 0),
                    ('skip', '2026-11-11', 5, 9, 'area', 'gym', 'Gym', 'skipped', 0, 0),
                    ('other-day', '2026-11-12', 10, 20, 'area', 'gym', 'Gym', 'planned', 0, 0);
             UPDATE area_items SET active = 0 WHERE id = 'jobb';",
        )
        .expect("blocks");
        let ids: Vec<String> = today_blocks(&conn, T0)
            .expect("blocks")
            .into_iter()
            .map(|block| block.id)
            .collect();
        assert_eq!(ids, ["early", "late"]);
        let areas = area_choices(&conn).expect("areas");
        assert_eq!(areas.first().map(|a| a.id.as_str()), Some("joba"));
        assert!(areas.iter().all(|a| a.id != "jobb"));
    }

    #[test]
    fn other_adds_an_undoable_block_now_for_the_session_length() {
        let conn = conn();
        let id = add_other_block(&conn, "  Read a book ", 25, T0).expect("add");
        let (date, start, end, kind, area, title, source): (
            String,
            i64,
            i64,
            String,
            Option<String>,
            String,
            String,
        ) = conn
            .query_row(
                "SELECT logical_date, start_at, end_at, kind, area_id, title, source
                 FROM day_blocks WHERE id = ?1 AND deleted_at IS NULL",
                [&id],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                    ))
                },
            )
            .expect("block");
        assert_eq!(
            (
                date.as_str(),
                start,
                end,
                kind.as_str(),
                area,
                title.as_str(),
                source.as_str()
            ),
            (
                "2026-11-11",
                T0,
                T0 + minutes(25),
                "area",
                None,
                "Read a book",
                "user"
            )
        );
        // The session ties to it.
        let context = context_for(&conn, Some(&id)).expect("context");
        assert_eq!(context.title, "Read a book");

        remove_other_block(&conn, &id, T0 + 1);
        let live: i64 = conn
            .query_row(
                "SELECT count(*) FROM day_blocks WHERE id = ?1 AND deleted_at IS NULL",
                [&id],
                |r| r.get(0),
            )
            .expect("count");
        assert_eq!(live, 0);
    }

    // --- Runs with lanes (T-084) ------------------------------------------------

    fn run_db() -> Connection {
        let conn = conn();
        conn.execute_batch(
            "INSERT INTO task_items (id, title, area_id, created_at, updated_at) VALUES
               ('a', 'Login bug', 'joba', 0, 0),
               ('b', 'Invoice export', 'jobb', 0, 0),
               ('c', 'Kifiya application', 'jobhunt', 0, 0);",
        )
        .expect("tasks");
        conn
    }

    /// Runs an event and saves its effects, like dispatch does.
    fn step(conn: &Connection, m: &mut Machine, event: Event, at: i64) -> Vec<Effect> {
        let effects = m.handle(event, at);
        apply_db(conn, &effects).expect("save");
        effects
    }

    fn start_run(conn: &Connection, m: &mut Machine, ids: &[&str], minutes: i64) {
        let ids: Vec<String> = ids.iter().map(|id| (*id).to_string()).collect();
        let context = context_for_run(conn, &ids, Some(minutes))
            .expect("context")
            .expect("lanes");
        step(
            conn,
            m,
            Event::Start {
                context,
                force: false,
                id: "r1".into(),
            },
            T0,
        );
    }

    fn lane(task_id: &str) -> Event {
        Event::LaneStart {
            task_id: task_id.into(),
        }
    }

    fn run_rows(conn: &Connection) -> Vec<(String, Option<String>, f64, i64, i64)> {
        conn.prepare(
            "SELECT task_id, result, effort_min, wall_min, clean FROM focus_run_tasks
             WHERE session_id = 'r1' ORDER BY position",
        )
        .expect("prepare")
        .query_map([], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
        })
        .expect("query")
        .collect::<Result<_, _>>()
        .expect("rows")
    }

    #[test]
    fn a_run_gets_a_kit_only_when_its_tasks_share_one_area() {
        let conn = run_db();
        conn.execute_batch(
            "INSERT INTO task_items (id, title, area_id, created_at, updated_at) VALUES
               ('a2', 'Code review', 'joba', 0, 0),
               ('n', 'No area', NULL, 0, 0);",
        )
        .expect("tasks");
        let ids = |ids: &[&str]| ids.iter().map(|id| (*id).to_string()).collect::<Vec<_>>();
        let area = |list: &[&str]| run_kit_area(&conn, &ids(list)).expect("area");
        assert_eq!(area(&["a"]), Some("joba".into()));
        assert_eq!(area(&["a", "a2", "gone"]), Some("joba".into()));
        assert_eq!(area(&["a", "b"]), None);
        assert_eq!(area(&["a", "n"]), None);
        assert_eq!(area(&["gone"]), None);
        assert_eq!(area(&[]), None);
    }

    #[test]
    fn a_run_starts_with_its_first_lane_running_and_names_itself() {
        let conn = run_db();
        let mut m = Machine::default();
        start_run(&conn, &mut m, &["a", "b", "a", "nope"], 30);
        let status = status(&m, T0 + minutes(5));
        assert_eq!(status.title, "Login bug +1");
        assert_eq!(status.planned_min, 30);
        let lanes: Vec<(&str, bool, i64)> = status
            .lanes
            .iter()
            .map(|l| (l.id.as_str(), l.running, l.wall_min))
            .collect();
        assert_eq!(lanes, [("a", true, 5), ("b", false, 0)]);
        assert_eq!(status.lanes[0].area.as_deref(), Some("Job A"));
        // The row keeps the first task for old queries; one span is open.
        let (task, area): (String, String) = conn
            .query_row(
                "SELECT task_id, area_id FROM focus_sessions WHERE id = 'r1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .expect("row");
        assert_eq!((task.as_str(), area.as_str()), ("a", "joba"));
        let open: i64 = conn
            .query_row(
                "SELECT count(*) FROM focus_lane_spans WHERE end_at IS NULL",
                [],
                |r| r.get(0),
            )
            .expect("spans");
        assert_eq!(open, 1);
        assert_eq!(
            context_for_run(&conn, &["nope".into()], None).expect("none"),
            None
        );
    }

    #[test]
    fn a_paused_lane_counts_its_paused_minutes_across_a_restart() {
        let conn = run_db();
        let mut m = Machine::default();
        start_run(&conn, &mut m, &["a", "b"], 60);
        step(
            &conn,
            &mut m,
            Event::LanePause {
                task_id: "a".into(),
            },
            T0 + minutes(4),
        );
        let paused = |m: &Machine, at: i64| -> Vec<Option<i64>> {
            status(m, at).lanes.iter().map(|l| l.paused_min).collect()
        };
        // b never started: nothing to remind about.
        assert_eq!(paused(&m, T0 + minutes(26)), [Some(22), None]);
        // The timer restarts: the pause is read back from its span.
        let restored = restore(&conn, T0 + minutes(26)).expect("restore");
        assert_eq!(paused(&restored, T0 + minutes(26)), [Some(22), None]);
        step(&conn, &mut m, lane("a"), T0 + minutes(27));
        assert_eq!(paused(&m, T0 + minutes(28)), [None, None]);
        let restored = restore(&conn, T0 + minutes(28)).expect("restore");
        assert_eq!(paused(&restored, T0 + minutes(28)), [None, None]);
    }

    #[test]
    fn lanes_start_pause_finish_join_and_leave() {
        let conn = run_db();
        let mut m = Machine::default();
        start_run(&conn, &mut m, &["a", "b"], 30);
        step(&conn, &mut m, lane("b"), T0 + minutes(5));
        // Starting a running lane again does nothing.
        assert!(m.handle(lane("b"), T0 + minutes(6)).is_empty());
        let done = step(
            &conn,
            &mut m,
            Event::LaneDone {
                task_id: "b".into(),
            },
            T0 + minutes(15),
        );
        assert!(done.contains(&Effect::SpanClose {
            session_id: "r1".into(),
            task_id: "b".into(),
            at: T0 + minutes(15),
            end: SpanEnd::Done
        }));
        // A done lane can't start again or leave the run.
        assert!(m.handle(lane("b"), T0 + minutes(16)).is_empty());
        assert!(
            m.handle(
                Event::LaneRemove {
                    task_id: "b".into()
                },
                T0 + minutes(16)
            )
            .is_empty()
        );
        step(
            &conn,
            &mut m,
            Event::LanePause {
                task_id: "a".into(),
            },
            T0 + minutes(20),
        );
        let added = lane_for(&conn, "c", 0).expect("c").expect("lane");
        step(
            &conn,
            &mut m,
            Event::LaneAdd {
                lane: added.clone(),
            },
            T0 + minutes(20),
        );
        assert!(
            m.handle(Event::LaneAdd { lane: added }, T0 + minutes(20))
                .is_empty(),
            "a task joins once"
        );
        step(&conn, &mut m, lane("c"), T0 + minutes(21));
        step(
            &conn,
            &mut m,
            Event::LaneRemove {
                task_id: "c".into(),
            },
            T0 + minutes(22),
        );
        let s = status(&m, T0 + minutes(22));
        let lanes: Vec<(&str, bool, bool, i64)> = s
            .lanes
            .iter()
            .map(|l| (l.id.as_str(), l.running, l.done, l.wall_min))
            .collect();
        assert_eq!(lanes, [("a", false, false, 20), ("b", false, true, 10)]);
        // c left without a trace; b is done through the logged path.
        let c_rows: i64 = conn
            .query_row(
                "SELECT (SELECT count(*) FROM focus_run_tasks WHERE task_id = 'c')
                      + (SELECT count(*) FROM focus_lane_spans WHERE task_id = 'c')",
                [],
                |r| r.get(0),
            )
            .expect("c");
        assert_eq!(c_rows, 0);
        let (status_b, context): (String, String) = conn
            .query_row(
                "SELECT t.status, a.context FROM task_items t
                 JOIN core_activity a ON a.entity_id = t.id AND a.entity_type = 'task_items'
                 WHERE t.id = 'b'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .expect("b");
        assert_eq!((status_b.as_str(), context.as_str()), ("done", "lane:r1"));
        crate::tx::undo_context(&conn, "user", "lane:r1", T0 + minutes(23)).expect("undo");
        let undone: String = conn
            .query_row("SELECT status FROM task_items WHERE id = 'b'", [], |r| {
                r.get(0)
            })
            .expect("status");
        assert_eq!(undone, "todo");
    }

    #[test]
    fn the_runs_end_closes_every_open_span_and_works_out_effort_and_clean() {
        let conn = run_db();
        let mut m = Machine::default();
        start_run(&conn, &mut m, &["a", "b", "c"], 30);
        // a alone 0-15; a and b 15-20; a done at 20; b alone 20-30; c never runs.
        step(&conn, &mut m, lane("b"), T0 + minutes(15));
        step(
            &conn,
            &mut m,
            Event::LaneDone {
                task_id: "a".into(),
            },
            T0 + minutes(20),
        );
        let effects = step(&conn, &mut m, Event::Tick, T0 + minutes(30));
        assert!(
            effects
                .iter()
                .any(|e| matches!(e, Effect::BreakStarted { .. }))
        );
        let kinds: Vec<(String, Option<String>)> = conn
            .prepare("SELECT task_id, end_kind FROM focus_lane_spans ORDER BY id")
            .expect("prepare")
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .expect("query")
            .collect::<Result<_, _>>()
            .expect("rows");
        assert_eq!(
            kinds,
            [
                ("a".into(), Some("done".into())),
                ("b".into(), Some("run_end".into()))
            ]
        );
        let rows = run_rows(&conn);
        let effort: f64 = rows.iter().map(|r| r.2).sum();
        assert!((effort - 30.0).abs() < 1e-6, "{rows:?}");
        let a = &rows[0];
        assert!((a.2 - 17.5).abs() < 1e-6);
        assert_eq!((a.1.as_deref(), a.3, a.4), (Some("done"), 20, 1));
        let b = &rows[1];
        assert!((b.2 - 12.5).abs() < 1e-6);
        assert_eq!(
            (b.1.as_deref(), b.3, b.4),
            (None, 15, 0),
            "not done: not clean"
        );
        let c = &rows[2];
        assert_eq!((c.2, c.3, c.4), (0.0, 0, 0));
        // The break shows the run's lanes, none running.
        let s = status(&m, T0 + minutes(31));
        assert_eq!(s.kind, Some(Kind::Break));
        assert!(s.lanes.iter().all(|l| !l.running));
    }

    #[test]
    fn a_task_done_while_sharing_most_of_its_time_is_not_clean() {
        let conn = run_db();
        let mut m = Machine::default();
        start_run(&conn, &mut m, &["a", "b"], 20);
        step(&conn, &mut m, lane("b"), T0);
        step(
            &conn,
            &mut m,
            Event::LaneDone {
                task_id: "b".into(),
            },
            T0 + minutes(10),
        );
        step(&conn, &mut m, Event::Stop, T0 + minutes(12));
        // b: 0-10 shared with a = 5 min effort, 0 alone.
        let rows = run_rows(&conn);
        assert!((rows[1].2 - 5.0).abs() < 1e-6);
        assert_eq!((rows[1].1.as_deref(), rows[1].4), (Some("done"), 0));
        // Stop closed a's span at the stop.
        let end: i64 = conn
            .query_row(
                "SELECT end_at FROM focus_lane_spans WHERE task_id = 'a'",
                [],
                |r| r.get(0),
            )
            .expect("end");
        assert_eq!(end, T0 + minutes(12));
    }

    #[test]
    fn a_run_slept_through_closes_its_spans_at_its_end() {
        let conn = run_db();
        let mut m = Machine::default();
        start_run(&conn, &mut m, &["a"], 25);
        step(&conn, &mut m, Event::Tick, T0 + minutes(25 + 31));
        let (end, kind): (i64, String) = conn
            .query_row(
                "SELECT end_at, end_kind FROM focus_lane_spans WHERE task_id = 'a'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .expect("span");
        assert_eq!((end, kind.as_str()), (T0 + minutes(25), "run_end"));
        assert_eq!(run_rows(&conn)[0].3, 25);
    }

    #[test]
    fn a_restart_keeps_the_lanes_their_time_and_what_is_done() {
        let conn = run_db();
        let mut m = Machine::default();
        start_run(&conn, &mut m, &["a", "b", "c"], 30);
        step(&conn, &mut m, lane("b"), T0 + minutes(2));
        step(
            &conn,
            &mut m,
            Event::LanePause {
                task_id: "a".into(),
            },
            T0 + minutes(4),
        );
        step(
            &conn,
            &mut m,
            Event::LaneDone {
                task_id: "c".into(),
            },
            T0 + minutes(5),
        );
        let restored = restore(&conn, T0 + minutes(10)).expect("restore");
        assert_eq!(
            status(&restored, T0 + minutes(10)),
            status(&m, T0 + minutes(10))
        );
        let session = restored.current.expect("session");
        assert_eq!(session.title, "Login bug +2");
        assert_eq!(session.lanes, m.current.expect("live").lanes);
        // And the lanes keep working after the restart.
        let mut restored = restore(&conn, T0 + minutes(10)).expect("again");
        step(&conn, &mut restored, Event::Tick, T0 + minutes(30));
        let effort: f64 = run_rows(&conn).iter().map(|r| r.2).sum();
        assert!((effort - 30.0).abs() < 1e-6);
        // A break restored after a restart shows the run's lanes, none running.
        let on_break = restore(&conn, T0 + minutes(31)).expect("break");
        let s = status(&on_break, T0 + minutes(31));
        assert_eq!(s.kind, Some(Kind::Break));
        assert_eq!(s.lanes.len(), 3);
        assert!(s.lanes.iter().all(|l| !l.running));
        assert!(s.lanes[2].done);
        // The break looks the same before and after the restart, times too.
        assert_eq!(s, status(&restored, T0 + minutes(31)));
        assert_eq!(s.lanes[1].wall_min, 28);
    }

    fn session_row(conn: &Connection, id: &str) -> (Option<String>, Option<String>) {
        conn.query_row(
            "SELECT task_id, area_id FROM focus_sessions WHERE id = ?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .expect("session")
    }

    fn share_of(conn: &Connection, task_id: &str) -> f64 {
        conn.query_row(
            "SELECT COALESCE(SUM(minutes), 0) FROM v_focus_share WHERE task_id = ?1",
            [task_id],
            |r| r.get(0),
        )
        .expect("share")
    }

    #[test]
    fn removing_the_last_lane_charges_no_task() {
        let conn = run_db();
        let mut m = Machine::default();
        start_run(&conn, &mut m, &["a"], 30);
        let remove = |task_id: &str| Event::LaneRemove {
            task_id: task_id.into(),
        };
        step(&conn, &mut m, remove("a"), T0 + minutes(5));
        step(&conn, &mut m, Event::Tick, T0 + minutes(30));
        assert_eq!(session_row(&conn, "r1"), (None, None));
        assert!(share_of(&conn, "a").abs() < 1e-9);
        // A block whose only lane leaves keeps its area, not its task.
        conn.execute_batch(
            "INSERT INTO day_blocks (id, logical_date, start_at, end_at, kind, area_id, task_id, title, created_at, updated_at)
             VALUES ('b1', '2026-11-11', 0, 1, 'area', 'joba', 'b', 'Invoice', 0, 0);",
        )
        .expect("block");
        let mut m = Machine::default();
        let context = context_for(&conn, Some("b1")).expect("block");
        let start = Event::Start {
            context,
            force: false,
            id: "r2".into(),
        };
        step(&conn, &mut m, start, T0 + minutes(60));
        step(&conn, &mut m, remove("b"), T0 + minutes(61));
        step(&conn, &mut m, Event::Stop, T0 + minutes(70));
        assert_eq!(session_row(&conn, "r2"), (None, Some("joba".into())));
        assert!(share_of(&conn, "b").abs() < 1e-9);
    }

    #[test]
    fn an_undone_lane_done_reopens_the_lane_and_is_not_clean() {
        let conn = run_db();
        let mut m = Machine::default();
        start_run(&conn, &mut m, &["a", "b"], 30);
        step(
            &conn,
            &mut m,
            Event::LanePause {
                task_id: "a".into(),
            },
            T0,
        );
        step(&conn, &mut m, lane("b"), T0);
        let done = Event::LaneDone {
            task_id: "b".into(),
        };
        step(&conn, &mut m, done, T0 + minutes(10));
        let result: Option<String> = conn
            .query_row(
                "SELECT result FROM focus_run_tasks WHERE task_id = 'b'",
                [],
                |r| r.get(0),
            )
            .expect("result");
        assert_eq!(result.as_deref(), Some("done"));
        crate::tx::undo_context(&conn, "user", "lane:r1", T0 + minutes(11)).expect("undo");
        refresh_done(&conn, &mut m).expect("refresh");
        let s = status(&m, T0 + minutes(11));
        assert!(!s.lanes[1].done, "b is open again");
        assert!(!step(&conn, &mut m, lane("b"), T0 + minutes(12)).is_empty());
        step(&conn, &mut m, Event::Tick, T0 + minutes(30));
        let b = &run_rows(&conn)[1];
        assert_eq!((b.1.as_deref(), b.4), (None, 0), "{b:?}");
        // After a restart the lane is open too.
        let restored = restore(&conn, T0 + minutes(31)).expect("restore");
        assert!(!status(&restored, T0 + minutes(31)).lanes[1].done);
    }

    #[test]
    fn a_ticked_evergreen_lane_stays_done_and_leaves_nothing_to_check_out() {
        let conn = run_db();
        // "Find 3 leads" goes straight back to to do when ticked (migration 0036).
        conn.execute("UPDATE task_items SET evergreen = 1 WHERE id = 'a'", [])
            .expect("evergreen");
        let mut m = Machine::default();
        start_run(&conn, &mut m, &["a"], 30);
        let done = Event::LaneDone {
            task_id: "a".into(),
        };
        step(&conn, &mut m, done, T0 + minutes(10));
        let status_of_a: String = conn
            .query_row("SELECT status FROM task_items WHERE id = 'a'", [], |r| {
                r.get(0)
            })
            .expect("a");
        assert_eq!(status_of_a, "todo");
        refresh_done(&conn, &mut m).expect("refresh");
        assert!(
            status(&m, T0 + minutes(11)).lanes[0].done,
            "the tick sticks"
        );
        // After a restart too.
        let restored = restore(&conn, T0 + minutes(11)).expect("restore");
        assert!(status(&restored, T0 + minutes(11)).lanes[0].done);
        step(&conn, &mut m, Event::Tick, T0 + minutes(30));
        assert_eq!(run_rows(&conn)[0].1.as_deref(), Some("done"));
        assert_eq!(crate::checkout::pending(&conn).expect("pending"), None);
        // On the break, the lane is still done.
        refresh_done(&conn, &mut m).expect("refresh");
        assert!(status(&m, T0 + minutes(31)).lanes[0].done);
        // The next run with it: open again until ticked in that run.
        let mut next = Machine::default();
        let context = context_for_run(&conn, &["a".to_string()], Some(30))
            .expect("context")
            .expect("lanes");
        let start = Event::Start {
            context,
            force: true,
            id: "r2".into(),
        };
        step(&conn, &mut next, start, T0 + minutes(60));
        assert!(!status(&next, T0 + minutes(60)).lanes[0].done);
    }

    #[test]
    fn a_task_joining_an_area_session_leaves_the_area_on_the_row() {
        let conn = run_db();
        let mut m = Machine::default();
        let context = context_for_target(&conn, None, Some("coding")).expect("area");
        let start = Event::Start {
            context,
            force: false,
            id: "r1".into(),
        };
        step(&conn, &mut m, start, T0);
        let added = lane_for(&conn, "a", 0).expect("a").expect("lane");
        step(
            &conn,
            &mut m,
            Event::LaneAdd { lane: added },
            T0 + minutes(20),
        );
        assert_eq!(session_row(&conn, "r1"), (None, Some("coding".into())));
        assert_eq!(m.current.expect("live").title, "Coding skills");
    }

    #[test]
    fn a_block_task_with_no_area_counts_for_the_blocks_area() {
        let conn = run_db();
        conn.execute_batch(
            "INSERT INTO task_items (id, title, area_id, created_at, updated_at) VALUES ('d', 'Notes', NULL, 0, 0);
             INSERT INTO day_blocks (id, logical_date, start_at, end_at, kind, area_id, task_id, title, created_at, updated_at)
             VALUES ('b1', '2026-11-11', 0, 1, 'area', 'joba', 'd', 'Notes', 0, 0);",
        )
        .expect("block");
        let context = context_for(&conn, Some("b1")).expect("block");
        assert_eq!(context.lanes[0].area_id.as_deref(), Some("joba"));
        assert_eq!(context.lanes[0].area.as_deref(), Some("Job A"));
        let mut m = Machine::default();
        let start = Event::Start {
            context,
            force: false,
            id: "r1".into(),
        };
        step(&conn, &mut m, start, T0);
        step(&conn, &mut m, Event::Stop, T0 + minutes(20));
        let joba: f64 = conn
            .query_row(
                "SELECT SUM(minutes) FROM v_focus_share WHERE area_id = 'joba'",
                [],
                |r| r.get(0),
            )
            .expect("share");
        assert!((joba - 20.0).abs() < 1e-6);
    }

    #[test]
    fn lanes_wait_while_on_a_break_and_plus_five_carries_them() {
        let conn = run_db();
        let mut m = Machine::default();
        start_run(&conn, &mut m, &["a", "b"], 25);
        step(&conn, &mut m, Event::Tick, T0 + minutes(25));
        assert!(m.handle(lane("b"), T0 + minutes(26)).is_empty());
        step(
            &conn,
            &mut m,
            Event::Extend { id: "x1".into() },
            T0 + minutes(26),
        );
        let session = m.current.clone().expect("extension");
        assert_eq!(session.run_of.as_deref(), Some("r1"));
        assert_eq!(session.lanes.len(), 2);
        step(&conn, &mut m, lane("b"), T0 + minutes(27));
        step(&conn, &mut m, Event::Tick, T0 + minutes(31));
        let effort: f64 = conn
            .query_row(
                "SELECT SUM(effort_min) FROM focus_run_tasks WHERE session_id = 'x1'",
                [],
                |r| r.get(0),
            )
            .expect("effort");
        assert!((effort - 5.0).abs() < 1e-6);
        // "+5 min" carried r1's tasks on: its check-out is not asked, x1's is.
        let checkout: Option<String> = conn
            .query_row(
                "SELECT checkout FROM focus_sessions WHERE id = 'r1'",
                [],
                |r| r.get(0),
            )
            .expect("r1");
        assert_eq!(checkout.as_deref(), Some("continued"));
        assert_eq!(
            crate::checkout::pending(&conn).expect("pending").as_deref(),
            Some("x1")
        );
    }

    #[test]
    fn a_block_session_is_a_run_of_its_task_and_an_area_session_has_none() {
        let conn = run_db();
        conn.execute_batch(
            "INSERT INTO day_blocks (id, logical_date, start_at, end_at, kind, area_id, task_id, title, created_at, updated_at)
             VALUES ('b1', '2026-11-11', 0, 1, 'area', 'joba', 'a', 'Login bug', 0, 0),
                    ('b2', '2026-11-11', 0, 1, 'area', 'coding', NULL, 'Coding skills', 0, 0);",
        )
        .expect("blocks");
        let block = context_for(&conn, Some("b1")).expect("block");
        assert_eq!(
            block
                .lanes
                .iter()
                .map(|l| l.task_id.as_str())
                .collect::<Vec<_>>(),
            ["a"]
        );
        assert!(
            context_for(&conn, Some("b2"))
                .expect("no task")
                .lanes
                .is_empty()
        );
        assert!(
            context_for_target(&conn, None, Some("coding"))
                .expect("area")
                .lanes
                .is_empty()
        );
        let mut m = Machine::default();
        step(
            &conn,
            &mut m,
            Event::Start {
                context: block,
                force: false,
                id: "r1".into(),
            },
            T0,
        );
        step(&conn, &mut m, Event::Stop, T0 + minutes(20));
        let rows = run_rows(&conn);
        assert_eq!(rows.len(), 1);
        assert!((rows[0].2 - 20.0).abs() < 1e-6);
        assert_eq!(m.current, None);
    }

    #[test]
    fn solo_time_counts_only_pieces_with_one_lane_running() {
        let spans = vec![
            ("a".to_string(), 0, 30),
            ("b".to_string(), 10, 20),
            ("c".to_string(), 25, 50),
        ];
        let solo = solo_ms(&spans, 0, 40);
        assert_eq!(solo.get("a"), Some(&15));
        assert_eq!(solo.get("b"), None);
        assert_eq!(solo.get("c"), Some(&10));
    }

    // --- Check-out and sleep (T-088, T-089) ------------------------------------

    fn checkout_of(conn: &Connection, id: &str) -> (Option<i64>, Option<String>) {
        conn.query_row(
            "SELECT checked_out_at, checkout FROM focus_sessions WHERE id = ?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .expect("session")
    }

    #[test]
    fn a_run_with_open_tasks_ends_pending_and_asks() {
        let conn = run_db();
        let mut m = Machine::default();
        start_run(&conn, &mut m, &["a", "b"], 25);
        step(&conn, &mut m, lane("b"), T0 + minutes(5));
        step(
            &conn,
            &mut m,
            Event::LaneDone {
                task_id: "b".into(),
            },
            T0 + minutes(10),
        );
        let effects = step(&conn, &mut m, Event::Tick, T0 + minutes(25));
        assert!(effects.contains(&Effect::RunEnded {
            id: "r1".into(),
            starter: false
        }));
        assert_eq!(checkout_of(&conn, "r1"), (None, None));
        assert_eq!(
            crate::checkout::pending(&conn).expect("pending").as_deref(),
            Some("r1")
        );
        assert_eq!(
            crate::checkout::open_tasks(&conn, "r1").expect("open"),
            [("a".to_string(), "Login bug".to_string())]
        );
    }

    #[test]
    fn a_run_with_every_lane_done_is_checked_out_live() {
        let conn = run_db();
        let mut m = Machine::default();
        start_run(&conn, &mut m, &["a"], 25);
        step(
            &conn,
            &mut m,
            Event::LaneDone {
                task_id: "a".into(),
            },
            T0 + minutes(20),
        );
        let effects = step(&conn, &mut m, Event::Tick, T0 + minutes(25));
        assert!(effects.iter().any(|e| matches!(e, Effect::RunEnded { .. })));
        assert_eq!(
            checkout_of(&conn, "r1"),
            (Some(T0 + minutes(25)), Some("live".into()))
        );
        assert_eq!(crate::checkout::pending(&conn).expect("pending"), None);
    }

    #[test]
    fn ticks_a_minute_apart_are_not_a_sleep() {
        let conn = run_db();
        let mut m = Machine {
            minute_ticks: true,
            ..Machine::default()
        };
        start_run(&conn, &mut m, &["a"], 25);
        let mut ended = Vec::new();
        for minute in 1..=25 {
            ended.extend(step(&conn, &mut m, Event::Tick, T0 + minutes(minute)));
        }
        assert!(ended.contains(&Effect::Close {
            id: "r1".into(),
            at: T0 + minutes(25),
            outcome: Outcome::Completed
        }));
        assert_eq!(m.current.as_ref().map(|s| s.kind), Some(Kind::Break));
    }

    #[test]
    fn a_sleep_closes_the_run_at_the_last_tick_and_leaves_it_pending() {
        let conn = run_db();
        let mut m = Machine {
            minute_ticks: true,
            ..Machine::default()
        };
        start_run(&conn, &mut m, &["a", "b"], 30);
        step(&conn, &mut m, lane("b"), T0 + minutes(1));
        step(&conn, &mut m, Event::Tick, T0 + minutes(2));
        step(&conn, &mut m, Event::Tick, T0 + minutes(3));
        // The lid closes; it opens 40 minutes later (past the run's end).
        let effects = step(&conn, &mut m, Event::Tick, T0 + minutes(43));
        assert_eq!(
            effects,
            [Effect::Close {
                id: "r1".into(),
                at: T0 + minutes(3),
                outcome: Outcome::Interrupted
            }]
        );
        assert!(m.current.is_none(), "no break starts");
        assert_eq!(m.in_row, 0);
        let late: i64 = conn
            .query_row(
                "SELECT count(*) FROM focus_lane_spans WHERE end_at IS NULL OR end_at > ?1",
                [T0 + minutes(3)],
                |r| r.get(0),
            )
            .expect("spans");
        assert_eq!(late, 0, "every span closed at the last tick");
        let ended: i64 = conn
            .query_row(
                "SELECT ended_at FROM focus_sessions WHERE id = 'r1'",
                [],
                |r| r.get(0),
            )
            .expect("ended");
        assert_eq!(ended, T0 + minutes(3));
        assert_eq!(
            crate::checkout::pending(&conn).expect("pending").as_deref(),
            Some("r1")
        );
        // A sleep mid-run is the same, and any event after the gap notices
        // it, not only a tick.
        let mut m = Machine {
            minute_ticks: true,
            ..Machine::default()
        };
        let ids = vec!["c".to_string()];
        let context = context_for_run(&conn, &ids, Some(30))
            .expect("ctx")
            .expect("lanes");
        step(
            &conn,
            &mut m,
            Event::Start {
                context,
                force: false,
                id: "r2".into(),
            },
            T0 + minutes(60),
        );
        let effects = step(&conn, &mut m, Event::Pause, T0 + minutes(70));
        assert_eq!(
            effects,
            [Effect::Close {
                id: "r2".into(),
                at: T0 + minutes(60),
                outcome: Outcome::Interrupted
            }]
        );
        // The newer pending check-out replaced r1's.
        assert_eq!(checkout_of(&conn, "r1").1.as_deref(), Some("unknown"));
        // A paused run is not closed by a gap.
        let mut m = Machine {
            minute_ticks: true,
            ..Machine::default()
        };
        start(&mut m, T0, 1);
        m.handle(Event::Pause, T0 + minutes(1));
        assert!(m.handle(Event::Tick, T0 + minutes(30)).is_empty());
        assert!(m.current.is_some());
    }

    #[test]
    fn a_session_with_no_run_tasks_gets_the_plain_break_not_a_check_out() {
        let mut m = Machine::default();
        start(&mut m, T0, 1);
        let effects = m.handle(Event::Tick, T0 + minutes(25));
        assert!(
            !effects.iter().any(|e| matches!(e, Effect::RunEnded { .. })),
            "{effects:?}"
        );
        assert!(
            effects
                .iter()
                .any(|e| matches!(e, Effect::BreakStarted { .. }))
        );
    }

    #[test]
    fn a_starter_stopped_early_is_not_asked_to_keep_going() {
        let conn = run_db();
        let mut m = Machine::default();
        let ids = vec!["a".to_string()];
        let mut context = context_for_run(&conn, &ids, Some(STARTER_MIN))
            .expect("ctx")
            .expect("lanes");
        context.starter = true;
        step(
            &conn,
            &mut m,
            Event::Start {
                context,
                force: false,
                id: "r1".into(),
            },
            T0,
        );
        let effects = step(&conn, &mut m, Event::Stop, T0 + minutes(3));
        assert!(effects.contains(&Effect::RunEnded {
            id: "r1".into(),
            starter: false
        }));
    }

    #[test]
    fn a_starter_is_saved_and_ends_asking_to_keep_going() {
        let conn = run_db();
        let mut m = Machine::default();
        let ids = vec!["a".to_string(), "b".to_string()];
        let mut context = context_for_run(&conn, &ids, Some(STARTER_MIN))
            .expect("ctx")
            .expect("lanes");
        context.starter = true;
        step(
            &conn,
            &mut m,
            Event::Start {
                context,
                force: false,
                id: "r1".into(),
            },
            T0,
        );
        let restored = restore(&conn, T0 + minutes(5)).expect("restore");
        assert!(restored.current.expect("open").starter);
        let effects = step(&conn, &mut m, Event::Tick, T0 + minutes(STARTER_MIN));
        assert!(effects.contains(&Effect::RunEnded {
            id: "r1".into(),
            starter: true
        }));
        // Yes: the open tasks go on as a 20-minute run (it ends the break),
        // and the starter is continued, not asked.
        let context = context_for_run(&conn, &ids, Some(KEEP_GOING_MIN))
            .expect("ctx")
            .expect("lanes");
        let effects = step(
            &conn,
            &mut m,
            Event::Start {
                context,
                force: true,
                id: "r2".into(),
            },
            T0 + minutes(11),
        );
        assert!(effects.iter().any(
            |e| matches!(e, Effect::Save(s) if s.planned_min == KEEP_GOING_MIN && !s.starter)
        ));
        crate::checkout::continued(&conn, "r1", T0 + minutes(11)).expect("continued");
        assert_eq!(crate::checkout::pending(&conn).expect("pending"), None);
        assert_eq!(checkout_of(&conn, "r1").1.as_deref(), Some("continued"));
    }

    /// Each task's share of run r1 from v_focus_share, in minutes.
    fn shares(conn: &Connection) -> Vec<(String, f64)> {
        conn.prepare(
            "SELECT task_id, ROUND(minutes, 2) FROM v_focus_share WHERE session_id = 'r1' ORDER BY task_id",
        )
        .expect("prepare")
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .expect("query")
        .collect::<Result<_, _>>()
        .expect("rows")
    }

    #[test]
    fn pausing_the_run_pauses_its_running_lanes_and_resume_restarts_them() {
        let conn = run_db();
        let mut m = Machine::default();
        // a starts with the run; b is started at 5; c never runs.
        start_run(&conn, &mut m, &["a", "b", "c"], 30);
        step(&conn, &mut m, lane("b"), T0 + minutes(5));
        step(&conn, &mut m, Event::Pause, T0 + minutes(10));
        let paused = status(&m, T0 + minutes(25));
        assert!(paused.lanes.iter().all(|l| !l.running), "{paused:?}");
        // Held by the run's pause: no "AI done?" reminder, and no time while away.
        assert!(
            paused.lanes.iter().all(|l| l.paused_min.is_none()),
            "{paused:?}"
        );
        assert_eq!(paused.lanes[0].wall_min, 10);
        step(&conn, &mut m, Event::Resume, T0 + minutes(30));
        let resumed = status(&m, T0 + minutes(31));
        let running: Vec<bool> = resumed.lanes.iter().map(|l| l.running).collect();
        assert_eq!(running, vec![true, true, false]);
        step(&conn, &mut m, Event::Stop, T0 + minutes(40));
        // Focus time 20 min: a alone 0-5 (5), with b 5-10 (2.5 each) and 30-40 (5 each).
        // The 20 paused minutes go to nobody, c gets nothing.
        assert_eq!(
            shares(&conn),
            vec![("a".into(), 12.5), ("b".into(), 7.5), ("c".into(), 0.0)]
        );
    }

    #[test]
    fn a_lane_you_paused_stays_paused_when_the_run_resumes() {
        let conn = run_db();
        let mut m = Machine::default();
        start_run(&conn, &mut m, &["a", "b"], 30);
        step(&conn, &mut m, lane("b"), T0 + minutes(1));
        // You pause a yourself; then the run pauses; then you pause b while it is held.
        step(
            &conn,
            &mut m,
            Event::LanePause {
                task_id: "a".into(),
            },
            T0 + minutes(5),
        );
        step(&conn, &mut m, Event::Pause, T0 + minutes(10));
        step(
            &conn,
            &mut m,
            Event::LanePause {
                task_id: "b".into(),
            },
            T0 + minutes(12),
        );
        step(&conn, &mut m, Event::Resume, T0 + minutes(15));
        let now = status(&m, T0 + minutes(16));
        assert!(now.lanes.iter().all(|l| !l.running), "{now:?}");
        // ▶ while the run is paused resumes the run too.
        step(&conn, &mut m, Event::Pause, T0 + minutes(20));
        step(&conn, &mut m, lane("a"), T0 + minutes(22));
        let back = status(&m, T0 + minutes(23));
        assert!(!back.paused);
        assert!(back.lanes[0].running && !back.lanes[1].running, "{back:?}");
    }

    #[test]
    fn a_paused_run_comes_back_after_a_restart_and_resumes_its_lanes() {
        let conn = run_db();
        let mut m = Machine::default();
        start_run(&conn, &mut m, &["a", "b"], 30);
        step(&conn, &mut m, Event::Pause, T0 + minutes(10));
        let mut restored = restore(&conn, T0 + minutes(12)).expect("restore");
        assert!(status(&restored, T0 + minutes(12)).paused);
        step(&conn, &mut restored, Event::Resume, T0 + minutes(20));
        let lanes = status(&restored, T0 + minutes(21)).lanes;
        assert!(lanes[0].running && !lanes[1].running, "{lanes:?}");
    }
}
