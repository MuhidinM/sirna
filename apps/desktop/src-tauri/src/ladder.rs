//! Strict push, part 2: the ladder that sends (T-102, #204; plan v3 "Strict
//! pushes", ADR 0015).
//!
//! `push::decide` says whether to push and how firmly. The ladder turns that
//! into toasts, each level at most once per occurrence (one climb, from the
//! last run, pause or Later), and remembers what it sent in `push.last` so a
//! restart never repeats one:
//! - Nudge1 (+5): "Next: <task> · 10 min?" [Start ⏎] [10 min] [Later ▾];
//! - Nudge2 (+20): "Just 10 min on <task>?" with the first step, and [I was working];
//! - Sticky (+35) and every Repeat: the same, kept on screen; the tray turns amber;
//! - Sheet (+50): the run sheet, shown without taking focus.
//!
//! Every push is an important toast tagged `push`, so each replaces the one
//! before. Coming back after 5 min or more away while the ladder would push
//! shows "Back? Next: …" once. The third Later or Quiet in a day asks "Make
//! today Light?". Reaching the finish line says so once and turns the tray green.
//!
//! `step`, `hold`, `look`, the texts and `backdate` are pure or take a
//! connection, so they are tested without Windows.

use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tauri::{AppHandle, Emitter, Manager};

use crate::db::Db;
use crate::notify::{self, Button, Kind, Style};
use crate::push::{self, Level, Mode, PushDecision, PushInput};
use crate::tray::{self, Look};
use crate::{clock, daymark, focus, run_plan, tasks, tx, windows};

const MINUTE_MS: i64 = 60_000;

/// `push.last`: what the ladder sent today (`State`, as JSON).
pub const LAST_KEY: &str = "push.last";
/// Every push toast carries this tag, so a newer one replaces the older.
pub const TAG: &str = "push";
/// [10 min]: the starter run (features/focus/runPlan.ts STARTER_MIN).
pub const STARTER_MIN: i64 = 10;
/// Later ▾ → In 30 min.
pub const LATER_MIN: i64 = 30;
/// The tray's Quiet 1 h.
pub const QUIET_MIN: i64 = 60;
/// Later ▾ → After lunch: 13:30 local.
pub const AFTER_LUNCH_MIN: i64 = 13 * 60 + 30;
/// The logical day starts at 03:00 local.
const DAY_START_LOCAL_MIN: i64 = 3 * 60;
/// The Later or Quiet that asks "Make today Light?".
pub const ASK_LIGHT_AT: u32 = 3;
/// [I was working] records at most this much (a forgotten climb is not a day
/// of work).
pub const WORKED_MAX_MIN: i64 = 3 * 60;

/// What the ladder remembers about today.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct State {
    /// The logical date it is about; another date starts afresh.
    pub date: String,
    /// The occurrence: where the current climb started (`push::occurrence`).
    pub anchor: i64,
    /// The highest level sent in this occurrence (`rank`), 0 for none.
    pub sent: u32,
    /// A Later or Quiet: the ladder starts again from here once it ends.
    pub restart_ms: Option<i64>,
    /// Laters and Quiets today.
    pub laters: u32,
    pub light_asked: bool,
    pub finish_shown: bool,
    /// Away (idle or locked) at the last tick.
    pub idle: bool,
}

impl State {
    fn on(&self, date: &str) -> State {
        if self.date == date {
            self.clone()
        } else {
            State {
                date: date.to_string(),
                ..State::default()
            }
        }
    }
}

/// How firm a level is: each is sent once, in this order.
pub fn rank(level: Level) -> u32 {
    match level {
        Level::Nudge1 => 1,
        Level::Nudge2 => 2,
        Level::Sticky => 3,
        Level::Sheet => 4,
        Level::Repeat(n) => 4u32.saturating_add(n),
    }
}

/// What a tick sends. `anchor` is the occurrence, so [I was working] knows
/// where the unrecorded work began.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Send {
    Push { level: Level, anchor: i64 },
    Back { anchor: i64 },
    Finish { done_min: i64, target_min: i64 },
}

/// The input as the ladder sees it: a Later or Quiet restarts the climb from
/// its end, as if a run had ended then. During a pause the climb counts from
/// the pause, so a hold that ends after the pause began moves the pause too.
pub fn restarted(input: &PushInput, restart_ms: Option<i64>) -> PushInput {
    let mut input = input.clone();
    if let Some(at) = restart_ms {
        input.last_activity_ms = Some(input.last_activity_ms.map_or(at, |last| last.max(at)));
        if input.paused_at_ms.is_some_and(|paused| paused < at) {
            input.paused_at_ms = Some(at);
            input.paused_min = Some((input.now_ms - at).max(0) / MINUTE_MS);
        }
    }
    input
}

fn finished(input: &PushInput) -> bool {
    input.target_min > 0 && input.done_min >= input.target_min
}

/// The finish line waits while you pray, talk, present or are away: it is
/// news, not a push, so it never breaks through a quiet moment.
fn finish_waits(input: &PushInput) -> bool {
    input.locked
        || input.idle_min >= push::IDLE_MIN
        || input.in_prayer
        || input.in_call
        || input.in_interview
        || input.fullscreen
        || input.mic_in_use
        || input.dnd_level == Some(push::DND_ALARMS_ONLY)
}

/// Pure: one minute of the ladder. The finish line is said once a day, once
/// nothing quiet is going on; a return from 5 min or more away shows Back once (counting as the level due
/// then); otherwise a level is sent when it is firmer than any sent in this
/// occurrence.
pub fn step(state: &State, input: &PushInput, date: &str) -> (State, Vec<Send>) {
    let mut next = state.on(date);
    let mut sends = Vec::new();
    if input.mode == Mode::Off {
        next.idle = false;
        return (next, sends);
    }
    if finished(input) && !next.finish_shown && !finish_waits(input) {
        next.finish_shown = true;
        sends.push(Send::Finish {
            done_min: input.done_min,
            target_min: input.target_min,
        });
    }
    let input = restarted(input, next.restart_ms);
    let anchor = push::occurrence(&input);
    if anchor != next.anchor {
        next.anchor = anchor;
        next.sent = 0;
    }
    let away = input.locked || input.idle_min >= push::IDLE_MIN;
    let back = next.idle && !away;
    next.idle = away;
    if let PushDecision::Push(level) = push::decide(&input) {
        if back {
            sends.push(Send::Back { anchor });
            next.sent = next.sent.max(rank(level));
        } else if rank(level) > next.sent {
            sends.push(Send::Push { level, anchor });
            next.sent = rank(level);
        }
    }
    (next, sends)
}

/// Pure: a Later or Quiet until `until`. The ladder starts again from then
/// (the latest hold wins, as the stored setting does); the third in a day
/// asks "Make today Light?" once, when `can_ask` (a normal day, not called off).
pub fn hold(state: &State, until: i64, date: &str, can_ask: bool) -> (State, bool) {
    let mut next = state.on(date);
    next.restart_ms = Some(until);
    next.laters = next.laters.saturating_add(1);
    let ask = next.laters >= ASK_LIGHT_AT && !next.light_asked && can_ask;
    if ask {
        next.light_asked = true;
    }
    (next, ask)
}

/// Pure: the tray's look. Green once the finish line is reached (a new day
/// has a new line); amber while the ladder is at sticky or firmer.
pub fn look(input: &PushInput, state: &State) -> Look {
    if finished(input) {
        return Look::Green;
    }
    match push::decide(&restarted(input, state.restart_ms)) {
        PushDecision::Push(level) if rank(level) >= rank(Level::Sticky) => Look::Amber,
        _ => Look::Normal,
    }
}

/// The Later chips.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Later {
    In30,
    AfterLunch,
    RestOfDay,
}

impl Later {
    pub fn parse(action: &str) -> Option<Later> {
        match action {
            "later:30" => Some(Later::In30),
            "later:lunch" => Some(Later::AfterLunch),
            "later:off" => Some(Later::RestOfDay),
            _ => None,
        }
    }
}

/// Today's 13:30, while it is still ahead.
pub fn after_lunch_ms(now_ms: i64) -> Option<i64> {
    let (_, day_start) = tasks::logical_day(now_ms);
    let at = day_start + (AFTER_LUNCH_MIN - DAY_START_LOCAL_MIN) * MINUTE_MS;
    (at > now_ms).then_some(at)
}

/// When a Later chip's promise ends; None for Rest of today off (a call-off)
/// or After lunch once lunch has passed.
pub fn later_until(choice: Later, now_ms: i64) -> Option<i64> {
    match choice {
        Later::In30 => Some(now_ms + LATER_MIN * MINUTE_MS),
        Later::AfterLunch => after_lunch_ms(now_ms),
        Later::RestOfDay => None,
    }
}

/// The task a push names and its first step.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NextUp {
    pub task: Option<String>,
    pub first_step: Option<String>,
    /// The other tasks in the proposed run.
    pub more: usize,
    pub minutes: i64,
}

fn task_name(next: &NextUp) -> &str {
    next.task.as_deref().unwrap_or("a run")
}

fn run_line(next: &NextUp) -> String {
    match (&next.task, next.more) {
        (None, _) => "Nothing is up next: Start opens the run sheet.".into(),
        (Some(_), 0) => format!("Start runs it for {} min.", next.minutes),
        (Some(_), more) => format!("Start runs it and {more} more for {} min.", next.minutes),
    }
}

fn step_line(next: &NextUp) -> String {
    next.first_step
        .as_ref()
        .map_or_else(|| run_line(next), |step| format!("First step: {step}"))
}

/// Pure: the title and body of a push. Never mentions lost time.
pub fn push_text(level: Level, next: &NextUp) -> (String, String) {
    let task = task_name(next);
    match level {
        Level::Nudge1 => (format!("Next: {task} · 10 min?"), run_line(next)),
        _ => (format!("Just 10 min on {task}?"), step_line(next)),
    }
}

/// Pure: back after time away.
pub fn back_text(next: &NextUp) -> (String, String) {
    (
        format!("Back? Next: {} · 10 min", task_name(next)),
        step_line(next),
    )
}

/// Pure: "<k> of <target>. Day done.", in runs as Today counts them.
pub fn finish_text(done_min: i64, target_min: i64) -> String {
    let runs = |minutes: i64| minutes.max(0) / focus::RUN_MIN;
    let target = (target_min + focus::RUN_MIN - 1) / focus::RUN_MIN;
    format!("{} of {target}. Day done.", runs(done_min).max(target))
}

const START: Button = Button {
    label: "Start ⏎",
    action: "start",
};
const STARTER: Button = Button {
    label: "10 min",
    action: "starter",
};
const LATER: Button = Button {
    label: "Later ▾",
    action: "later",
};
const WORKED: Button = Button {
    label: "I was working",
    action: "worked",
};

/// The buttons of a push or Back toast.
pub fn buttons(send: &Send) -> Vec<Button> {
    match send {
        Send::Push {
            level: Level::Nudge1,
            ..
        } => vec![START, STARTER, LATER],
        Send::Push { .. } => vec![START, STARTER, WORKED, LATER],
        Send::Back { .. } => vec![START, WORKED, LATER],
        Send::Finish { .. } => vec![],
    }
}

/// Later ▾'s chips; After lunch only while lunch is ahead.
pub fn later_buttons(now_ms: i64) -> Vec<Button> {
    let mut chips = vec![Button {
        label: "In 30 min",
        action: "later:30",
    }];
    if after_lunch_ms(now_ms).is_some() {
        chips.push(Button {
            label: "After lunch",
            action: "later:lunch",
        });
    }
    chips.push(Button {
        label: "Rest of today off",
        action: "later:off",
    });
    chips
}

// ---------------------------------------------------------------------------
// The database.
// ---------------------------------------------------------------------------

pub fn load(conn: &Connection) -> State {
    conn.query_row(
        "SELECT value_json FROM core_settings WHERE key = ?1",
        [LAST_KEY],
        |row| row.get::<_, String>(0),
    )
    .ok()
    .and_then(|json| serde_json::from_str(&json).ok())
    .unwrap_or_default()
}

fn setting_op(key: &str, value: &Value) -> tx::Op {
    let mut values = Map::new();
    values.insert("value_json".into(), Value::from(value.to_string()));
    tx::Op::Upsert {
        table: "core_settings".into(),
        id: key.into(),
        values,
    }
}

fn write(conn: &Connection, actor: &str, ops: &[tx::Op], now_ms: i64) -> Result<(), String> {
    let txn = conn
        .unchecked_transaction()
        .map_err(|error| error.to_string())?;
    tx::apply_ops(&txn, actor, Some("push"), ops, now_ms).map_err(|error| error.to_string())?;
    txn.commit().map_err(|error| error.to_string())
}

pub fn save(conn: &Connection, state: &State, now_ms: i64) -> Result<(), String> {
    let json = serde_json::to_value(state).map_err(|error| error.to_string())?;
    write(conn, "system", &[setting_op(LAST_KEY, &json)], now_ms)
}

/// Only a normal day that is not called off may become light: a day off or a
/// called-off day keeps its mark (and its reason).
pub fn can_make_light(conn: &Connection, date: &str) -> bool {
    daymark::status(conn, date).is_ok_and(|day| day.mode == "normal" && !day.stopped)
}

/// Writes a Later (`push.later_until`) or Quiet (`push.quiet_until`) and the
/// ladder's restart: the new hold's end, or the other hold's while it runs
/// longer (pushes stay silent until both have ended). True when it is time to
/// ask "Make today Light?".
pub fn hold_in(conn: &Connection, key: &str, until: i64, now_ms: i64) -> Result<bool, String> {
    let (date, _) = tasks::logical_day(now_ms);
    let facts = push::db_facts(conn, now_ms);
    let other = if key == push::LATER_KEY {
        facts.quiet_until
    } else {
        facts.later_until
    };
    let restart = other
        .filter(|&at| at > now_ms)
        .map_or(until, |at| at.max(until));
    let (next, ask) = hold(&load(conn), restart, &date, can_make_light(conn, &date));
    let json = serde_json::to_value(&next).map_err(|error| error.to_string())?;
    write(
        conn,
        "user",
        &[
            setting_op(key, &Value::from(until)),
            setting_op(LAST_KEY, &json),
        ],
        now_ms,
    )?;
    Ok(ask)
}

/// The first step of a task: its first open step (split tasks), else the
/// next step its last run noted.
pub fn first_step(conn: &Connection, task_id: &str) -> Option<String> {
    let step: Option<String> = conn
        .query_row(
            "SELECT title FROM task_items
             WHERE parent_id = ?1 AND deleted_at IS NULL AND status IN ('todo', 'waiting')
             ORDER BY step_no LIMIT 1",
            [task_id],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten();
    step.or_else(|| {
        conn.query_row(
            "SELECT r.next_step FROM focus_run_tasks AS r
             JOIN focus_sessions AS s ON s.id = r.session_id
             WHERE r.task_id = ?1 AND trim(COALESCE(r.next_step, '')) <> ''
             ORDER BY s.started_at DESC LIMIT 1",
            [task_id],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten()
    })
}

/// Up next's proposal for a default run, as a push names it.
pub fn next_up(conn: &Connection, now_ms: i64) -> (NextUp, Vec<String>) {
    match run_plan::proposal(conn, now_ms) {
        Ok(Some((picked, cap))) => {
            let ids: Vec<String> = picked.iter().map(|task| task.id.clone()).collect();
            let first = picked.first();
            (
                NextUp {
                    task: first.map(|task| task.title.clone()),
                    first_step: first.and_then(|task| first_step(conn, &task.id)),
                    more: picked.len().saturating_sub(1),
                    minutes: cap.minutes,
                },
                ids,
            )
        }
        Ok(None) => (NextUp::default(), Vec::new()),
        Err(error) => {
            log::warn!("push: could not read Up next: {error}");
            (NextUp::default(), Vec::new())
        }
    }
}

/// [I was working]: a completed, backdated run from `from` to `to`, with
/// `task_ids` as its lanes (unknown and repeated ones left out). Its minutes
/// count toward the finish line and, through v_focus_share, pay. False when
/// under a minute.
pub fn backdate(
    conn: &Connection,
    id: &str,
    from: i64,
    to: i64,
    task_ids: &[String],
) -> rusqlite::Result<bool> {
    let minutes = (to - from) / MINUTE_MS;
    if minutes < 1 {
        return Ok(false);
    }
    let mut lanes: Vec<focus::Lane> = Vec::new();
    for task_id in task_ids {
        if lanes.iter().any(|lane| &lane.task_id == task_id) {
            continue;
        }
        let position = i64::try_from(lanes.len()).unwrap_or(i64::MAX - 1) + 1;
        if let Some(lane) = focus::lane_for(conn, task_id, position)? {
            lanes.push(lane);
        }
    }
    let first = lanes.first();
    conn.execute(
        "INSERT INTO focus_sessions
           (id, area_id, task_id, kind, started_at, planned_min, paused_ms, ended_at, outcome, backdated)
         VALUES (?1, ?2, ?3, 'focus', ?4, ?5, 0, ?6, 'completed', 1)",
        params![
            id,
            first.and_then(|lane| lane.area_id.clone()),
            first.map(|lane| lane.task_id.clone()),
            from,
            minutes,
            to
        ],
    )?;
    for lane in &lanes {
        conn.execute(
            "INSERT INTO focus_run_tasks (session_id, task_id, area_id, position)
             VALUES (?1, ?2, ?3, ?4)",
            params![id, lane.task_id, lane.area_id, lane.position],
        )?;
    }
    focus::finish_run(conn, id)?;
    Ok(true)
}

/// Pure: where unrecorded work began, or None when the toast is stale. Its
/// `anchor` must be today's and still the ladder's current climb (an old toast
/// left in the action centre records nothing). Never before a run that ended
/// since, nor more than `WORKED_MAX_MIN` back.
pub fn worked_since(state: &State, anchor: i64, last_end: Option<i64>, now_ms: i64) -> Option<i64> {
    let (date, day_start) = tasks::logical_day(now_ms);
    if anchor < day_start || state.date != date || state.anchor != anchor {
        return None;
    }
    let from = last_end.map_or(anchor, |last| last.max(anchor));
    Some(from.max(now_ms - WORKED_MAX_MIN * MINUTE_MS))
}

/// Where unrecorded work began (`worked_since`), reading the ladder and the
/// last run that ended today.
fn worked_from(conn: &Connection, anchor: i64, now_ms: i64) -> Option<i64> {
    let (_, day_start) = tasks::logical_day(now_ms);
    let last: Option<i64> = conn
        .query_row(
            "SELECT MAX(ended_at) FROM focus_sessions WHERE started_at >= ?1",
            [day_start],
            |row| row.get(0),
        )
        .ok()
        .flatten();
    worked_since(&load(conn), anchor, last, now_ms)
}

// ---------------------------------------------------------------------------
// The app.
// ---------------------------------------------------------------------------

/// Once a minute (push::tick, with pushes on): step, save, colour the tray,
/// then send outside the database lock.
pub fn tick(app: &AppHandle, input: &PushInput) {
    let now = input.now_ms;
    let (date, _) = tasks::logical_day(now);
    let (state, sends) = {
        let db = app.state::<Db>();
        let conn = db.write.lock();
        let before = load(&conn);
        let (state, sends) = step(&before, input, &date);
        if state != before
            && let Err(error) = save(&conn, &state, now)
        {
            log::warn!("push: could not save the ladder: {error}");
        }
        (state, sends)
    };
    tray::set_look(app, look(input, &state));
    for send in sends {
        log::info!("push: {send:?}");
        perform(app, send, now);
    }
}

fn perform(app: &AppHandle, send: Send, now_ms: i64) {
    if let Send::Push {
        level: Level::Sheet,
        ..
    } = send
    {
        windows::spawn_open_setup_quiet(app.clone());
        return;
    }
    let (title, body, long, anchor) = match send {
        Send::Finish {
            done_min,
            target_min,
        } => (
            finish_text(done_min, target_min),
            "No more pushes today.".to_string(),
            false,
            None,
        ),
        Send::Push { level, anchor } => {
            let next = read_next(app, now_ms);
            let (title, body) = push_text(level, &next);
            (
                title,
                body,
                rank(level) >= rank(Level::Sticky),
                Some(anchor),
            )
        }
        Send::Back { anchor } => {
            let (title, body) = back_text(&read_next(app, now_ms));
            (title, body, false, Some(anchor))
        }
    };
    let handle = app.clone();
    // The finish line is news, not a push: a normal toast, never a pop-up.
    let kind = if anchor.is_some() {
        Kind::Important
    } else {
        Kind::Normal
    };
    let result = notify::show_styled(
        app,
        kind,
        Style {
            tag: Some(TAG),
            long,
        },
        &title,
        &body,
        &buttons(&send),
        move |action| {
            let Some(anchor) = anchor else {
                return;
            };
            let handle = handle.clone();
            // Off the toast's own thread: an action may show another toast.
            std::thread::spawn(move || act(&handle, action.as_deref(), anchor));
        },
    );
    if let Err(error) = result {
        log::error!("could not show a push: {error}");
    }
}

fn read_next(app: &AppHandle, now_ms: i64) -> NextUp {
    let db = app.state::<Db>();
    let conn = db.write.lock();
    next_up(&conn, now_ms).0
}

/// A push's button (or its body, None: the run sheet).
fn act(app: &AppHandle, action: Option<&str>, anchor: i64) {
    match action {
        Some("start") => tray::start_run(app),
        Some("starter") => starter(app),
        Some("later") => show_later(app),
        Some("worked") => worked(app, anchor),
        Some(other) => match Later::parse(other) {
            Some(choice) => later(app, choice),
            None => log::warn!("push: unknown action {other}"),
        },
        None => windows::spawn_open_setup(app.clone(), None),
    }
}

/// [10 min]: Up next's run as a 10-minute starter; nothing up next opens the sheet.
fn starter(app: &AppHandle) {
    let ids = {
        let db = app.state::<Db>();
        let conn = db.write.lock();
        next_up(&conn, clock::now_ms()).1
    };
    if ids.is_empty() {
        return windows::spawn_open_setup(app.clone(), None);
    }
    match focus::start_run(app, &ids, Some(STARTER_MIN), false) {
        Ok(effects)
            if effects.contains(&focus::Effect::PastHardStop)
                || effects.contains(&focus::Effect::NeedConfirm) =>
        {
            windows::spawn_open_setup(app.clone(), None);
        }
        Ok(_) => {}
        Err(error) => log::warn!("push: could not start the starter: {error}"),
    }
}

fn show_later(app: &AppHandle) {
    let handle = app.clone();
    let result = notify::show_styled(
        app,
        Kind::Important,
        Style {
            tag: Some(TAG),
            long: true,
        },
        "Later: when?",
        "Pushes wait until then.",
        &later_buttons(clock::now_ms()),
        move |action| {
            let handle = handle.clone();
            std::thread::spawn(move || {
                if let Some(choice) = action.as_deref().and_then(Later::parse) {
                    later(&handle, choice);
                }
            });
        },
    );
    if let Err(error) = result {
        log::error!("could not show the Later chips: {error}");
    }
}

fn later(app: &AppHandle, choice: Later) {
    let now = clock::now_ms();
    match later_until(choice, now) {
        Some(until) => hold_app(app, push::LATER_KEY, until),
        None if choice == Later::RestOfDay => daymark::call_off_from_tray(app, "user"),
        None => log::info!("push: lunch has passed; Later ignored"),
    }
}

/// The tray's Quiet 1 h. Off the menu's (main) thread: a toast shown from
/// there is refused, and the third hold asks by toast.
pub fn quiet(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        hold_app(
            &app,
            push::QUIET_KEY,
            clock::now_ms() + QUIET_MIN * MINUTE_MS,
        );
    });
}

fn hold_app(app: &AppHandle, key: &str, until: i64) {
    let ask = {
        let db = app.state::<Db>();
        let conn = db.write.lock();
        hold_in(&conn, key, until, clock::now_ms())
    };
    tray::set_look(app, Look::Normal);
    match ask {
        Ok(true) => ask_light(app),
        Ok(false) => {}
        Err(error) => log::warn!("push: could not hold the pushes: {error}"),
    }
}

/// The third Later or Quiet: "Make today Light?" [Yes] [No].
fn ask_light(app: &AppHandle) {
    let handle = app.clone();
    let result = notify::show_styled(
        app,
        Kind::Important,
        Style {
            tag: Some(TAG),
            long: true,
        },
        "Make today Light?",
        "Half the finish line. The plan stays as it is.",
        &[
            Button {
                label: "Yes",
                action: "yes",
            },
            Button {
                label: "No",
                action: "no",
            },
        ],
        move |action| {
            if action.as_deref() != Some("yes") {
                return;
            }
            let allowed = {
                let db = handle.state::<Db>();
                let conn = db.write.lock();
                let (date, _) = tasks::logical_day(clock::now_ms());
                can_make_light(&conn, &date)
            };
            if !allowed {
                log::info!("push: today is no longer a normal day; not made light");
            } else if let Err(error) = daymark::make_light_app(&handle) {
                log::warn!("push: could not make today light: {error}");
            }
        },
    );
    if let Err(error) = result {
        log::error!("could not ask about a light day: {error}");
    }
}

/// [I was working]: the time since the climb began becomes a completed,
/// backdated run of Up next's tasks; its end restarts the ladder.
fn worked(app: &AppHandle, anchor: i64) {
    if app
        .state::<focus::FocusState>()
        .machine
        .lock()
        .current
        .is_some()
    {
        log::info!("push: a session is on; I was working ignored");
        return;
    }
    let now = clock::now_ms();
    let result = {
        let db = app.state::<Db>();
        let conn = db.write.lock();
        let Some(from) = worked_from(&conn, anchor, now) else {
            log::info!("push: an old toast; I was working ignored");
            return;
        };
        let ids = next_up(&conn, now).1;
        conn.unchecked_transaction().and_then(|txn| {
            let made = backdate(&txn, &focus::new_id(now), from, now, &ids)?;
            txn.commit()?;
            Ok(made)
        })
    };
    match result {
        Ok(true) => {
            if let Err(error) = app.emit("data-changed", ["focus_sessions", "focus_run_tasks"]) {
                log::warn!("could not emit data-changed: {error}");
            }
        }
        Ok(false) => {}
        Err(error) => log::warn!("push: could not record the work: {error}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::push::{DayMode, Reason};
    use crate::{db, migrate};

    /// 2026-11-11 10:00 Addis (07:00 UTC).
    const TEN: i64 = 1_794_380_400_000;
    const DAY_START: i64 = TEN - 7 * 60 * MINUTE_MS;
    const DATE: &str = "2026-11-11";
    const MIN: i64 = MINUTE_MS;

    /// 10:00, the last run ended `since` minutes ago, nothing quiet.
    fn input(since: i64) -> PushInput {
        PushInput {
            now_ms: TEN,
            local_min: 10 * 60,
            day_start_ms: DAY_START,
            mode: Mode::Strict,
            run_running: false,
            break_running: false,
            paused_min: None,
            paused_at_ms: None,
            locked: false,
            idle_min: 0,
            fullscreen: false,
            mic_in_use: false,
            dnd_level: Some(0),
            in_prayer: false,
            in_call: false,
            in_interview: false,
            later_until: None,
            quiet_until: None,
            done_min: 0,
            target_min: 240,
            cap_reached: false,
            day_mode: DayMode::Normal,
            stopped: false,
            away: false,
            review_min: 21 * 60,
            wake_min: 6 * 60,
            first_unlock_ms: None,
            last_activity_ms: Some(TEN - since * MIN),
        }
    }

    /// The same last run, `later` minutes on.
    fn at(since_run_at_ten: i64, later: i64) -> PushInput {
        PushInput {
            now_ms: TEN + later * MIN,
            local_min: 10 * 60 + u32::try_from(later).unwrap(),
            ..input(since_run_at_ten)
        }
    }

    /// Runs the ladder minute by minute from `state`; every send, with its minute.
    fn run(
        mut state: State,
        minutes: std::ops::Range<i64>,
        change: impl Fn(i64, &mut PushInput),
    ) -> (State, Vec<(i64, Send)>) {
        let mut all = Vec::new();
        for minute in minutes {
            let mut now = at(0, minute);
            change(minute, &mut now);
            let (next, sends) = step(&state, &now, DATE);
            all.extend(sends.into_iter().map(|send| (minute, send)));
            state = next;
        }
        (state, all)
    }

    #[test]
    fn each_level_is_sent_once_per_occurrence() {
        let anchor = TEN;
        let (state, sent) = run(State::default(), 0..96, |_, _| {});
        assert_eq!(
            sent,
            [
                (
                    5,
                    Send::Push {
                        level: Level::Nudge1,
                        anchor
                    }
                ),
                (
                    20,
                    Send::Push {
                        level: Level::Nudge2,
                        anchor
                    }
                ),
                (
                    35,
                    Send::Push {
                        level: Level::Sticky,
                        anchor
                    }
                ),
                (
                    50,
                    Send::Push {
                        level: Level::Sheet,
                        anchor
                    }
                ),
                (
                    65,
                    Send::Push {
                        level: Level::Repeat(1),
                        anchor
                    }
                ),
                (
                    80,
                    Send::Push {
                        level: Level::Repeat(2),
                        anchor
                    }
                ),
                (
                    95,
                    Send::Push {
                        level: Level::Repeat(3),
                        anchor
                    }
                ),
            ]
        );
        assert_eq!(state.sent, 7);
        assert_eq!(state.date, DATE);
    }

    #[test]
    fn a_restart_reads_what_was_sent_and_does_not_repeat() {
        let (state, _) = run(State::default(), 0..21, |_, _| {});
        // Saved and loaded again (a restart): the same minute sends nothing.
        let json = serde_json::to_string(&state).unwrap();
        let loaded: State = serde_json::from_str(&json).unwrap();
        let (_, sends) = step(&loaded, &at(0, 21), DATE);
        assert!(sends.is_empty());
        // An old or broken value starts afresh.
        let broken: State = serde_json::from_str("{\"sent\": 2}").unwrap();
        assert_eq!(broken.date, "");
    }

    #[test]
    fn a_new_run_starts_a_new_occurrence() {
        let (state, _) = run(State::default(), 0..25, |_, _| {});
        assert_eq!(state.sent, 2);
        // A run ended at 10:30: the climb starts again from there.
        let after = PushInput {
            last_activity_ms: Some(TEN + 30 * MIN),
            ..at(0, 35)
        };
        let (state, sends) = step(&state, &after, DATE);
        assert_eq!(
            sends,
            [Send::Push {
                level: Level::Nudge1,
                anchor: TEN + 30 * MIN
            }]
        );
        assert_eq!(state.sent, 1);
    }

    #[test]
    fn silence_sends_nothing_and_a_new_day_starts_afresh() {
        let quiet = PushInput {
            run_running: true,
            ..at(0, 30)
        };
        assert_eq!(
            push::decide(&quiet),
            PushDecision::Silent(Reason::RunRunning)
        );
        assert!(step(&State::default(), &quiet, DATE).1.is_empty());
        let yesterday = State {
            date: "2026-11-10".into(),
            sent: 9,
            laters: 2,
            finish_shown: true,
            ..State::default()
        };
        let (state, sends) = step(&yesterday, &at(0, 5), DATE);
        assert_eq!(state.laters, 0);
        assert_eq!(sends.len(), 1);
    }

    #[test]
    fn gentle_mode_sends_one_nudge() {
        let (_, sent) = run(State::default(), 0..90, |_, i| i.mode = Mode::Gentle);
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].0, 5);
    }

    #[test]
    fn back_from_idle_shows_once_and_counts_as_the_level() {
        // Nudge1 at 10:05, then away from 10:08 to 10:30.
        let (state, sent) = run(State::default(), 0..40, |minute, i| {
            if (8..30).contains(&minute) {
                i.idle_min = (minute - 3).max(5);
            }
        });
        let anchor = TEN;
        assert_eq!(
            sent,
            [
                (
                    5,
                    Send::Push {
                        level: Level::Nudge1,
                        anchor
                    }
                ),
                // Idle hid Nudge2 (due at 20); Back stands in for it, once.
                (30, Send::Back { anchor }),
                (
                    35,
                    Send::Push {
                        level: Level::Sticky,
                        anchor
                    }
                ),
            ]
        );
        assert_eq!(state.sent, rank(Level::Sticky));
        assert!(!state.idle);
        let (_, later) = run(state, 40..51, |_, _| {});
        assert_eq!(
            later,
            [(
                50,
                Send::Push {
                    level: Level::Sheet,
                    anchor
                }
            )]
        );
    }

    #[test]
    fn back_needs_a_push_due_and_five_minutes_away() {
        // Four minutes idle is not away.
        let (_, sent) = run(State::default(), 0..10, |minute, i| {
            if minute < 7 {
                i.idle_min = 4;
            }
        });
        assert_eq!(
            sent,
            [(
                5,
                Send::Push {
                    level: Level::Nudge1,
                    anchor: TEN
                }
            )]
        );
        // Back during a call: silent, and no Back later for that return.
        let (_, sent) = run(State::default(), 0..12, |minute, i| {
            if minute < 8 {
                i.locked = true;
            }
            i.in_call = true;
        });
        assert!(sent.is_empty());
    }

    #[test]
    fn the_finish_line_is_said_once() {
        let done = |minute: i64, i: &mut PushInput| {
            i.done_min = if minute >= 3 { 240 } else { 200 };
        };
        let (state, sent) = run(State::default(), 0..30, done);
        assert_eq!(
            sent,
            [(
                3,
                Send::Finish {
                    done_min: 240,
                    target_min: 240
                }
            )]
        );
        assert!(state.finish_shown);
        assert_eq!(look(&at(0, 30), &state), Look::Normal);
        let mut finished = at(0, 30);
        finished.done_min = 240;
        assert_eq!(look(&finished, &state), Look::Green);
        // No finish line on a day off.
        let (_, sent) = run(State::default(), 0..5, |_, i| {
            i.target_min = 0;
            i.day_mode = DayMode::Off;
        });
        assert!(sent.is_empty());
    }

    #[test]
    fn the_tray_turns_amber_from_sticky() {
        let state = State::default();
        assert_eq!(look(&at(0, 34), &state), Look::Normal);
        assert_eq!(look(&at(0, 35), &state), Look::Amber);
        assert_eq!(look(&at(0, 90), &state), Look::Amber);
        // Under a Later it is normal again.
        let (held, _) = hold(&state, TEN + 120 * MIN, DATE, false);
        assert_eq!(look(&at(0, 90), &held), Look::Normal);
    }

    #[test]
    fn later_restarts_the_ladder_from_its_end() {
        let (state, _) = run(State::default(), 0..21, |_, _| {});
        let until = TEN + 51 * MIN;
        let (held, ask) = hold(&state, until, DATE, false);
        assert!(!ask);
        assert_eq!(held.laters, 1);
        let (_, sent) = run(held, 21..60, |_, i| i.later_until = Some(until));
        assert_eq!(
            sent,
            [(
                56,
                Send::Push {
                    level: Level::Nudge1,
                    anchor: until
                }
            )]
        );
    }

    #[test]
    fn the_third_later_or_quiet_asks_for_a_light_day_once() {
        let (one, ask1) = hold(&State::default(), TEN, DATE, true);
        let (two, ask2) = hold(&one, TEN + MIN, DATE, true);
        let (three, ask3) = hold(&two, TEN + 2 * MIN, DATE, true);
        let (four, ask4) = hold(&three, TEN + 3 * MIN, DATE, true);
        assert_eq!((ask1, ask2, ask3, ask4), (false, false, true, false));
        assert_eq!(four.laters, 4);
        // Not a normal day (light, off or called off): never asked.
        let (_, ask) = hold(&two, TEN, DATE, false);
        assert!(!ask);
        // A new day counts again.
        let (fresh, _) = hold(&four, TEN, "2026-11-12", true);
        assert_eq!(fresh.laters, 1);
    }

    #[test]
    fn later_chips_and_their_times() {
        assert_eq!(later_until(Later::In30, TEN), Some(TEN + 30 * MIN));
        // 13:30 is 3 h 30 after 10:00.
        assert_eq!(later_until(Later::AfterLunch, TEN), Some(TEN + 210 * MIN));
        assert_eq!(later_until(Later::AfterLunch, TEN + 210 * MIN), None);
        assert_eq!(later_until(Later::RestOfDay, TEN), None);
        let labels = |now| -> Vec<&str> { later_buttons(now).iter().map(|b| b.label).collect() };
        assert_eq!(
            labels(TEN),
            ["In 30 min", "After lunch", "Rest of today off"]
        );
        assert_eq!(
            labels(TEN + 4 * 60 * MIN),
            ["In 30 min", "Rest of today off"]
        );
        for button in later_buttons(TEN) {
            assert!(Later::parse(button.action).is_some(), "{}", button.action);
        }
    }

    #[test]
    fn texts_name_the_task_and_never_lost_time() {
        let next = NextUp {
            task: Some("Kifiya".into()),
            first_step: Some("attach CV".into()),
            more: 2,
            minutes: 30,
        };
        assert_eq!(
            push_text(Level::Nudge1, &next),
            (
                "Next: Kifiya · 10 min?".into(),
                "Start runs it and 2 more for 30 min.".into()
            )
        );
        assert_eq!(
            push_text(Level::Sticky, &next),
            (
                "Just 10 min on Kifiya?".into(),
                "First step: attach CV".into()
            )
        );
        assert_eq!(
            back_text(&next),
            (
                "Back? Next: Kifiya · 10 min".into(),
                "First step: attach CV".into()
            )
        );
        let none = NextUp::default();
        assert_eq!(push_text(Level::Nudge2, &none).0, "Just 10 min on a run?");
        assert_eq!(finish_text(240, 240), "8 of 8. Day done.");
        assert_eq!(finish_text(250, 120), "8 of 4. Day done.");
        assert_eq!(finish_text(100, 135), "5 of 5. Day done.");
    }

    #[test]
    fn buttons_follow_the_level() {
        let labels = |send: Send| -> Vec<&str> { buttons(&send).iter().map(|b| b.label).collect() };
        assert_eq!(
            labels(Send::Push {
                level: Level::Nudge1,
                anchor: 0
            }),
            ["Start ⏎", "10 min", "Later ▾"]
        );
        assert_eq!(
            labels(Send::Push {
                level: Level::Nudge2,
                anchor: 0
            }),
            ["Start ⏎", "10 min", "I was working", "Later ▾"]
        );
        assert_eq!(
            labels(Send::Back { anchor: 0 }),
            ["Start ⏎", "I was working", "Later ▾"]
        );
    }

    fn open_db() -> Connection {
        let mut conn = Connection::open_in_memory().unwrap();
        db::configure(&conn).unwrap();
        migrate::run(&mut conn, migrate::MIGRATIONS, 0).unwrap();
        conn
    }

    #[test]
    fn later_and_quiet_are_written_and_read_back() {
        let conn = open_db();
        assert_eq!(load(&conn), State::default());
        assert!(!hold_in(&conn, push::LATER_KEY, TEN + 30 * MIN, TEN).unwrap());
        assert!(!hold_in(&conn, push::QUIET_KEY, TEN + 60 * MIN, TEN).unwrap());
        let facts = push::db_facts(&conn, TEN);
        assert_eq!(facts.later_until, Some(TEN + 30 * MIN));
        assert_eq!(facts.quiet_until, Some(TEN + 60 * MIN));
        assert_eq!(load(&conn).restart_ms, Some(TEN + 60 * MIN));
        // The third asks; a light day already answered it.
        assert!(hold_in(&conn, push::LATER_KEY, TEN + 90 * MIN, TEN).unwrap());
        let mut conn = conn;
        daymark::make_light(&mut conn, TEN).unwrap();
        assert_eq!(push::db_facts(&conn, TEN).day_mode, DayMode::Light);
        assert_eq!(push::db_facts(&conn, TEN).target_min, 120);
    }

    #[test]
    fn a_light_day_already_is_not_asked() {
        let mut conn = open_db();
        daymark::make_light(&mut conn, TEN).unwrap();
        for _ in 0..3 {
            assert!(!hold_in(&conn, push::QUIET_KEY, TEN + 60 * MIN, TEN).unwrap());
        }
        assert_eq!(load(&conn).laters, 3);
    }

    fn add_tasks(conn: &Connection) {
        conn.execute_batch(
            "INSERT INTO area_items (id, name, kind, color, priority_rank, created_at, updated_at)
               VALUES ('job', 'Job A', 'work', 'work', 1, 0, 0);
             INSERT INTO task_items (id, title, status, area_id, estimate_min, created_at, updated_at) VALUES
               ('a', 'Login bug', 'todo', 'job', 10, 1, 0),
               ('b', 'Invoice export', 'todo', NULL, 15, 2, 0);",
        )
        .unwrap();
    }

    #[test]
    fn i_was_working_backdates_a_completed_run_with_lanes() {
        let conn = open_db();
        add_tasks(&conn);
        let ids: Vec<String> = vec!["a".into(), "b".into(), "a".into(), "gone".into()];
        let from = TEN - 40 * MIN;
        assert!(backdate(&conn, "fs-1", from, TEN, &ids).unwrap());
        let row: (String, Option<String>, Option<String>, i64, i64, i64, String, i64) = conn
            .query_row(
                "SELECT kind, task_id, area_id, started_at, ended_at, planned_min, outcome, backdated
                 FROM focus_sessions WHERE id = 'fs-1'",
                [],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                        r.get(7)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(
            row,
            (
                "focus".into(),
                Some("a".into()),
                Some("job".into()),
                from,
                TEN,
                40,
                "completed".into(),
                1
            )
        );
        let lanes: Vec<(String, Option<String>, i64, f64)> = conn
            .prepare(
                "SELECT task_id, area_id, position, effort_min FROM focus_run_tasks
                 WHERE session_id = 'fs-1' ORDER BY position",
            )
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(
            lanes,
            [
                ("a".into(), Some("job".into()), 1, 20.0),
                ("b".into(), None, 2, 20.0)
            ]
        );
        // It counts toward the finish line and resets the ladder.
        let facts = push::db_facts(&conn, TEN);
        assert_eq!(facts.done_min, 40);
        assert_eq!(facts.last_activity_ms, Some(TEN));
        assert_eq!(push::decide(&facts), PushDecision::Silent(Reason::TooSoon));
        // Under a minute is nothing.
        assert!(!backdate(&conn, "fs-2", TEN, TEN + 59_000, &ids).unwrap());
    }

    #[test]
    fn worked_time_starts_after_any_run_since_the_push() {
        let conn = open_db();
        // Nothing sent today: the toast is not the current climb.
        assert_eq!(worked_from(&conn, TEN - 60 * MIN, TEN), None);
        let state = State {
            date: DATE.into(),
            anchor: TEN - 60 * MIN,
            ..State::default()
        };
        save(&conn, &state, TEN).unwrap();
        assert_eq!(
            worked_from(&conn, TEN - 60 * MIN, TEN),
            Some(TEN - 60 * MIN)
        );
        conn.execute(
            "INSERT INTO focus_sessions (id, kind, started_at, planned_min, paused_ms, ended_at)
             VALUES ('r', 'focus', ?1, 10, 0, ?2)",
            [TEN - 30 * MIN, TEN - 20 * MIN],
        )
        .unwrap();
        assert_eq!(
            worked_from(&conn, TEN - 60 * MIN, TEN),
            Some(TEN - 20 * MIN)
        );
    }

    #[test]
    fn the_push_names_up_next_and_its_first_step() {
        let conn = open_db();
        assert_eq!(next_up(&conn, TEN), (NextUp::default(), Vec::new()));
        add_tasks(&conn);
        let (next, ids) = next_up(&conn, TEN);
        assert_eq!(ids, ["a", "b"]);
        assert_eq!(next.task.as_deref(), Some("Login bug"));
        assert_eq!(next.more, 1);
        assert_eq!(next.first_step, None);
        // The last run's next step.
        backdate(&conn, "fs-1", TEN - 40 * MIN, TEN - 30 * MIN, &ids).unwrap();
        conn.execute(
            "UPDATE focus_run_tasks SET next_step = 'repro on staging' WHERE task_id = 'a'",
            [],
        )
        .unwrap();
        assert_eq!(first_step(&conn, "a").as_deref(), Some("repro on staging"));
        // A split task's first open step wins.
        conn.execute_batch(
            "INSERT INTO task_items (id, title, status, parent_id, step_no, created_at, updated_at) VALUES
               ('s1', 'Read the log', 'done', 'a', 1, 0, 0),
               ('s2', 'Write a test', 'todo', 'a', 2, 0, 0);",
        )
        .unwrap();
        assert_eq!(first_step(&conn, "a").as_deref(), Some("Write a test"));
    }

    #[test]
    fn a_later_during_a_pause_restarts_the_climb() {
        // Paused at 10:00: the climb counts from the pause.
        let paused = |minute: i64, i: &mut PushInput| {
            i.paused_at_ms = Some(TEN);
            i.paused_min = Some(minute);
        };
        let (state, sent) = run(State::default(), 0..21, paused);
        assert_eq!(sent.len(), 2);
        assert_eq!(state.sent, rank(Level::Nudge2));
        // Later until 10:50: Nudge1 again at 10:55, not the sheet at 10:50.
        let until = TEN + 50 * MIN;
        let (held, _) = hold(&state, until, DATE, true);
        assert_eq!(look(&at(0, 50), &held), Look::Normal);
        let (_, sent) = run(held, 21..61, |minute, i| {
            paused(minute, i);
            i.later_until = Some(until);
        });
        assert_eq!(
            sent,
            [(
                55,
                Send::Push {
                    level: Level::Nudge1,
                    anchor: until
                }
            )]
        );
        // A hold that ended before the pause began changes nothing.
        let early = PushInput {
            paused_at_ms: Some(TEN),
            paused_min: Some(30),
            ..at(0, 30)
        };
        assert_eq!(restarted(&early, Some(TEN - MIN)).paused_min, Some(30));
    }

    #[test]
    fn the_finish_line_waits_for_a_quiet_moment_to_end() {
        let (_, sent) = run(State::default(), 0..15, |minute, i| {
            i.done_min = 240;
            i.in_prayer = minute < 10;
        });
        assert_eq!(
            sent,
            [(
                10,
                Send::Finish {
                    done_min: 240,
                    target_min: 240
                }
            )]
        );
        // Away, presenting or alarms only: it waits too.
        for quiet in [
            |i: &mut PushInput| i.locked = true,
            |i: &mut PushInput| i.idle_min = 6,
            |i: &mut PushInput| i.fullscreen = true,
            |i: &mut PushInput| i.mic_in_use = true,
            |i: &mut PushInput| i.in_call = true,
            |i: &mut PushInput| i.dnd_level = Some(push::DND_ALARMS_ONLY),
        ] {
            let mut input = at(0, 5);
            input.done_min = 240;
            quiet(&mut input);
            let (state, sends) = step(&State::default(), &input, DATE);
            assert!(sends.is_empty());
            assert!(!state.finish_shown);
        }
    }

    #[test]
    fn i_was_working_needs_the_current_climb_of_today() {
        let state = State {
            date: DATE.into(),
            anchor: TEN,
            ..State::default()
        };
        assert_eq!(worked_since(&state, TEN, None, TEN + 40 * MIN), Some(TEN));
        // Never before a run that ended since.
        assert_eq!(
            worked_since(&state, TEN, Some(TEN + 20 * MIN), TEN + 40 * MIN),
            Some(TEN + 20 * MIN)
        );
        // An older climb's toast records nothing.
        assert_eq!(
            worked_since(&state, TEN - 60 * MIN, None, TEN + 40 * MIN),
            None
        );
        // Yesterday's toast clicked the next morning at 08:00 records nothing.
        let next_morning = TEN + 22 * 60 * MIN;
        assert_eq!(worked_since(&state, TEN, None, next_morning), None);
        let today = State {
            date: "2026-11-12".into(),
            ..state.clone()
        };
        assert_eq!(worked_since(&today, TEN, None, next_morning), None);
        // A long climb is cut to the last three hours.
        let six = TEN + 6 * 60 * MIN;
        assert_eq!(
            worked_since(&state, TEN, None, six),
            Some(six - WORKED_MAX_MIN * MIN)
        );
    }

    #[test]
    fn the_latest_hold_wins_unless_the_other_runs_longer() {
        let conn = open_db();
        // After lunch, then In 30 min: the stored Later and the restart agree.
        hold_in(&conn, push::LATER_KEY, TEN + 210 * MIN, TEN).unwrap();
        hold_in(&conn, push::LATER_KEY, TEN + 60 * MIN, TEN + 30 * MIN).unwrap();
        assert_eq!(push::db_facts(&conn, TEN).later_until, Some(TEN + 60 * MIN));
        assert_eq!(load(&conn).restart_ms, Some(TEN + 60 * MIN));
        // A Quiet that ends sooner than the running Later restarts after both.
        hold_in(&conn, push::QUIET_KEY, TEN + 50 * MIN, TEN + 35 * MIN).unwrap();
        assert_eq!(load(&conn).restart_ms, Some(TEN + 60 * MIN));
    }

    #[test]
    fn a_day_off_or_called_off_is_never_asked_to_be_light() {
        let mut conn = open_db();
        daymark::call_off(&mut conn, "sick", "test", TEN, None).unwrap();
        for _ in 0..3 {
            assert!(!hold_in(&conn, push::QUIET_KEY, TEN + 60 * MIN, TEN).unwrap());
        }
        let day = daymark::status(&conn, DATE).unwrap();
        assert_eq!(
            (day.mode.as_str(), day.reason.as_deref()),
            ("off", Some("sick"))
        );

        let conn = open_db();
        conn.execute(
            "INSERT INTO day_marks (logical_date, mode, reason, created_at, updated_at)
             VALUES (?1, 'off', 'holiday', 0, 0)",
            [DATE],
        )
        .unwrap();
        assert!(!can_make_light(&conn, DATE));
        for _ in 0..3 {
            assert!(!hold_in(&conn, push::QUIET_KEY, TEN + 60 * MIN, TEN).unwrap());
        }
        assert!(!load(&conn).light_asked);
    }
}
