//! Strict push, part 1: when to stay silent (T-101, #203; plan v3 "Strict
//! pushes", ADR 0015).
//!
//! `decide` is pure: it takes everything that matters right now
//! (`PushInput`) and says either `Silent(reason)` or `Push(level)`. The level
//! comes from the minutes since the last run (or break) ended, or since the
//! day started: +5 a nudge, +20 a firmer one, +35 sticky, +50 the run sheet,
//! then every 15 min again. Firmer, not more frequent.
//!
//! `gather` fills `PushInput` from the live state (the focus timer, the
//! session, Do not disturb, the microphone, the database). The minute tick
//! (reminders.rs) calls `tick`, which logs the decision at debug level and
//! hands it to the ladder (ladder.rs, #204), which sends the pushes.

use rusqlite::{Connection, OptionalExtension};
use serde_json::Value;
use tauri::{AppHandle, Manager};

use crate::{dnd, focus, guard, prayer, review, run_plan, session, tasks};

const MINUTE_MS: i64 = 60_000;

/// `push.mode`: strict (default), gentle or off.
pub const MODE_KEY: &str = "push.mode";
/// `push.later_until`: epoch ms of a Later promise ("back in 30 min").
pub const LATER_KEY: &str = "push.later_until";
/// `push.quiet_until`: epoch ms when Quiet 1 h ends.
pub const QUIET_KEY: &str = "push.quiet_until";

/// No push this soon after waking: the day starts at wake + 15 min.
pub const WAKE_GRACE_MIN: i64 = 15;
/// No input for this long means you are away from the PC.
pub const IDLE_MIN: i64 = 5;
/// A call or timed task: quiet from 5 min before it to 10 min after it starts.
pub const CALL_BEFORE_MIN: i64 = 5;
pub const CALL_AFTER_MIN: i64 = 10;
/// An interview (T-104): quiet from an hour before it, where the call window
/// doesn't already cover it.
pub const INTERVIEW_BEFORE_MIN: i64 = 60;
/// The title every interview task starts with (features/career/interview.ts).
pub const INTERVIEW_PREFIX: &str = "Interview: ";
/// The ladder: minutes since the last run ended (or the day started).
pub const NUDGE1_MIN: i64 = 5;
pub const NUDGE2_MIN: i64 = 20;
pub const STICKY_MIN: i64 = 35;
pub const SHEET_MIN: i64 = 50;
pub const REPEAT_EVERY_MIN: i64 = 15;
/// A good day until `day.good_hours` is set (features/plan/ledger.ts).
pub const DEFAULT_GOOD_HOURS: f64 = 4.0;
/// Windows Do not disturb "Alarms only" (dnd::applied_level).
pub const DND_ALARMS_ONLY: u32 = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Strict,
    Gentle,
    Off,
}

impl Mode {
    /// Unknown or missing values are strict, the default.
    pub fn parse(text: Option<&str>) -> Mode {
        match text.map(str::trim) {
            Some("gentle") => Mode::Gentle,
            Some("off") => Mode::Off,
            _ => Mode::Strict,
        }
    }
}

/// How the day is meant to go (day_marks, #196; away is off).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DayMode {
    Normal,
    Light,
    Off,
}

/// Everything `decide` needs, read at one moment.
#[derive(Debug, Clone, PartialEq)]
pub struct PushInput {
    pub now_ms: i64,
    /// Local minutes after midnight (Addis Ababa).
    pub local_min: u32,
    /// When the logical day began (03:00 local), epoch ms.
    pub day_start_ms: i64,
    pub mode: Mode,
    /// A focus run is running (not paused).
    pub run_running: bool,
    /// A break is running (not paused).
    pub break_running: bool,
    /// Minutes the current session has been paused, when it is.
    pub paused_min: Option<i64>,
    /// When the current session was paused (epoch ms), when it is.
    pub paused_at_ms: Option<i64>,
    pub locked: bool,
    /// Minutes since the last keyboard or mouse input.
    pub idle_min: i64,
    pub fullscreen: bool,
    pub mic_in_use: bool,
    /// Do not disturb as Windows applied it (0 off, 1 priority, 2 alarms).
    pub dnd_level: Option<u32>,
    pub in_prayer: bool,
    pub in_call: bool,
    /// Within the hour before an interview, outside its call window (T-104).
    pub in_interview: bool,
    pub later_until: Option<i64>,
    pub quiet_until: Option<i64>,
    /// Completed run minutes today.
    pub done_min: i64,
    /// The finish line in minutes (good hours × 60; light half).
    pub target_min: i64,
    pub cap_reached: bool,
    pub day_mode: DayMode,
    /// Called off (day_marks stopped, not resumed) or past the hard stop.
    pub stopped: bool,
    pub away: bool,
    pub review_min: u32,
    pub wake_min: u32,
    /// The first unlock today (day_log, #196), if known.
    pub first_unlock_ms: Option<i64>,
    /// When the last run or break ended today, if one did.
    pub last_activity_ms: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reason {
    ModeOff,
    BeforeDayStart,
    AfterReview,
    Away,
    DayOff,
    Stopped,
    FinishLine,
    DailyCap,
    RunRunning,
    BreakRunning,
    Locked,
    Prayer,
    Call,
    Interview,
    Fullscreen,
    MicInUse,
    DoNotDisturb,
    Idle,
    Quiet,
    Later,
    /// Under 5 minutes since the last run or the day start.
    TooSoon,
    /// Gentle mode gives one nudge only.
    GentleDone,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Level {
    Nudge1,
    Nudge2,
    Sticky,
    Sheet,
    /// The n-th repeat after the sheet (1 at +65, 2 at +80, ...).
    Repeat(u32),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PushDecision {
    Silent(Reason),
    Push(Level),
}

/// The ladder level after `minutes` without a run; None under 5 minutes.
pub fn ladder(minutes: i64) -> Option<Level> {
    match minutes {
        m if m < NUDGE1_MIN => None,
        m if m < NUDGE2_MIN => Some(Level::Nudge1),
        m if m < STICKY_MIN => Some(Level::Nudge2),
        m if m < SHEET_MIN => Some(Level::Sticky),
        m if m < SHEET_MIN + REPEAT_EVERY_MIN => Some(Level::Sheet),
        m => Some(Level::Repeat(
            u32::try_from((m - SHEET_MIN) / REPEAT_EVERY_MIN).unwrap_or(u32::MAX),
        )),
    }
}

/// The finish line: good hours × 60, half on a light day, none on a day off.
pub fn target_min(good_hours: f64, day_mode: DayMode) -> i64 {
    let full = (good_hours.max(0.0) * 60.0).round() as i64;
    match day_mode {
        DayMode::Normal => full,
        DayMode::Light => full / 2,
        DayMode::Off => 0,
    }
}

/// When pushes may start today: wake + 15 min, or the first unlock if later.
pub fn day_begins_ms(input: &PushInput) -> i64 {
    let wake = i64::from(review::logical_minutes(input.wake_min)) + WAKE_GRACE_MIN;
    let from_wake = input.day_start_ms + wake * MINUTE_MS;
    input
        .first_unlock_ms
        .map_or(from_wake, |at| at.max(from_wake))
}

/// Whole minutes since the last run, a pause, or the day start.
pub fn minutes_since(input: &PushInput) -> i64 {
    if let Some(paused) = input.paused_min {
        return paused.max(0);
    }
    let from = input
        .last_activity_ms
        .map_or(day_begins_ms(input), |at| at.max(day_begins_ms(input)));
    (input.now_ms - from).max(0) / MINUTE_MS
}

/// Where the current climb of the ladder started: the pause, or the last run
/// (or break) end, never before the day begins. A new value is a new
/// occurrence, so every level may be sent once more.
pub fn occurrence(input: &PushInput) -> i64 {
    if let Some(at) = input.paused_at_ms {
        return at;
    }
    input
        .last_activity_ms
        .map_or(day_begins_ms(input), |at| at.max(day_begins_ms(input)))
}

/// Pure: stay silent (and why) or push (and how firmly). The first rule that
/// matches wins; the order only changes the reason, never the outcome.
pub fn decide(input: &PushInput) -> PushDecision {
    use Reason::*;
    let silent = PushDecision::Silent;
    if input.mode == Mode::Off {
        return silent(ModeOff);
    }
    if input.now_ms < day_begins_ms(input) {
        return silent(BeforeDayStart);
    }
    if review::logical_minutes(input.local_min) >= review::logical_minutes(input.review_min) {
        return silent(AfterReview);
    }
    if input.away {
        return silent(Away);
    }
    if input.day_mode == DayMode::Off {
        return silent(DayOff);
    }
    if input.stopped {
        return silent(Stopped);
    }
    if input.done_min >= input.target_min {
        return silent(FinishLine);
    }
    if input.cap_reached {
        return silent(DailyCap);
    }
    if input.run_running {
        return silent(RunRunning);
    }
    if input.break_running {
        return silent(BreakRunning);
    }
    if input.locked {
        return silent(Locked);
    }
    if input.in_prayer {
        return silent(Prayer);
    }
    if input.in_call {
        return silent(Call);
    }
    if input.in_interview {
        return silent(Interview);
    }
    if input.fullscreen {
        return silent(Fullscreen);
    }
    if input.mic_in_use {
        return silent(MicInUse);
    }
    if input.dnd_level == Some(DND_ALARMS_ONLY) {
        return silent(DoNotDisturb);
    }
    if input.idle_min >= IDLE_MIN {
        return silent(Idle);
    }
    if input.quiet_until.is_some_and(|until| input.now_ms < until) {
        return silent(Quiet);
    }
    if input.later_until.is_some_and(|until| input.now_ms < until) {
        return silent(Later);
    }
    match (ladder(minutes_since(input)), input.mode) {
        (None, _) => silent(TooSoon),
        (Some(Level::Nudge1), _) => PushDecision::Push(Level::Nudge1),
        (Some(_), Mode::Gentle) => silent(GentleDone),
        (Some(level), _) => PushDecision::Push(level),
    }
}

/// Whether `now` falls inside any of the (start, end) windows, end excluded.
pub fn inside(windows: &[(i64, i64)], now_ms: i64) -> bool {
    windows
        .iter()
        .any(|(start, end)| now_ms >= *start && now_ms < *end)
}

/// Quiet windows around set times (calls, timed tasks): 5 min before to 10
/// min after each start.
pub fn call_windows(anchors: &[run_plan::Anchor]) -> Vec<(i64, i64)> {
    anchors
        .iter()
        .map(|anchor| {
            (
                anchor.at - CALL_BEFORE_MIN * MINUTE_MS,
                anchor.at + CALL_AFTER_MIN * MINUTE_MS + 1,
            )
        })
        .collect()
}

/// Quiet windows before interviews: from an hour before each to its start
/// (the call window takes over 5 min before).
pub fn interview_windows(starts: &[i64]) -> Vec<(i64, i64)> {
    starts
        .iter()
        .map(|at| (at - INTERVIEW_BEFORE_MIN * MINUTE_MS, *at))
        .collect()
}

/// Interviews starting within the next hour (or just now): open tasks made
/// by interview mode, "Interview: <company>" with the company as lead.
pub fn interview_starts(conn: &Connection, now_ms: i64) -> Vec<i64> {
    let read = || -> rusqlite::Result<Vec<i64>> {
        let mut statement = conn.prepare(
            "SELECT due_at FROM task_items
             WHERE deleted_at IS NULL AND status = 'todo' AND lead IS NOT NULL
               AND substr(title, 1, length(?3)) = ?3
               AND due_at > ?1 AND due_at <= ?2",
        )?;
        let rows = statement.query_map(
            rusqlite::params![
                now_ms,
                now_ms + INTERVIEW_BEFORE_MIN * MINUTE_MS,
                INTERVIEW_PREFIX
            ],
            |row| row.get(0),
        )?;
        rows.collect()
    };
    read().unwrap_or_else(|error| {
        log::warn!("push: reading interviews failed: {error}");
        Vec::new()
    })
}

// ---------------------------------------------------------------------------
// Reading the live state.
// ---------------------------------------------------------------------------

/// A setting stored as a JSON number (or a numeric string).
fn number_setting(conn: &Connection, key: &str) -> Option<f64> {
    let json: String = conn
        .query_row(
            "SELECT value_json FROM core_settings WHERE key = ?1",
            [key],
            |row| row.get(0),
        )
        .ok()?;
    match serde_json::from_str::<Value>(&json).ok()? {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
}

fn table_exists(conn: &Connection, name: &str) -> bool {
    conn.query_row(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1",
        [name],
        |_| Ok(()),
    )
    .is_ok()
}

/// The day's mark and whether it was called off. Day marks come with #196;
/// until that table exists every day is normal. The table has no soft
/// delete (plan: logical_date, mode, reason, stopped_at, resumed_at). A
/// call-off after a resume sets stopped_at past resumed_at, so the later of
/// the two wins.
fn day_mark(conn: &Connection, date: &str) -> (DayMode, bool) {
    if !table_exists(conn, "day_marks") {
        return (DayMode::Normal, false);
    }
    let row: Option<(String, bool)> = match conn
        .query_row(
            "SELECT mode, stopped_at IS NOT NULL
                          AND (resumed_at IS NULL OR stopped_at > resumed_at)
             FROM day_marks WHERE logical_date = ?1",
            [date],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
    {
        Ok(row) => row,
        Err(error) => {
            log::warn!("push: reading day_marks failed: {error}");
            None
        }
    };
    match row {
        Some((mode, stopped)) => (
            match mode.as_str() {
                "off" => DayMode::Off,
                "light" => DayMode::Light,
                _ => DayMode::Normal,
            },
            stopped,
        ),
        None => (DayMode::Normal, false),
    }
}

/// The first unlock today, from day_log (#196) when that table exists.
fn first_unlock(conn: &Connection, date: &str) -> Option<i64> {
    if !table_exists(conn, "day_log") {
        return None;
    }
    conn.query_row(
        "SELECT first_unlock_at FROM day_log WHERE logical_date = ?1",
        [date],
        |row| row.get(0),
    )
    .optional()
    .ok()
    .flatten()
}

/// Minutes of focus run today in runs that have ended, whatever the outcome
/// (the finish line counts these). A run stopped at 48 of 50 minutes is
/// still 48 minutes of work, and guard's cap counts it the same way.
pub const DONE_TODAY_SQL: &str = "
  SELECT COALESCE(SUM(MAX(0, (ended_at - started_at - paused_ms) / 60000)), 0)
  FROM focus_sessions
  WHERE kind = 'focus' AND started_at >= ?1 AND ended_at IS NOT NULL";

/// The facts the database holds, for `now_ms`. The live machine facts
/// (focus, lock, idle, full screen, mic, Do not disturb) are left at their
/// quiet defaults; `gather` fills them.
pub fn db_facts(conn: &Connection, now_ms: i64) -> PushInput {
    let (date, day_start_ms) = tasks::logical_day(now_ms);
    let (day_mode, called_off) = day_mark(conn, &date);
    let good_hours = number_setting(conn, "day.good_hours").unwrap_or(DEFAULT_GOOD_HOURS);
    let config = prayer::config(conn);
    let quiet = prayer::quiet_windows(prayer::local_date(now_ms), &config);
    let around = (CALL_AFTER_MIN * MINUTE_MS, CALL_BEFORE_MIN * MINUTE_MS);
    let anchors = run_plan::timed_anchors(conn, now_ms - around.0 - 1, now_ms + around.1 + 1)
        .unwrap_or_default();
    let in_call = inside(&call_windows(&anchors), now_ms);
    let in_interview =
        !in_call && inside(&interview_windows(&interview_starts(conn, now_ms)), now_ms);
    PushInput {
        now_ms,
        local_min: session::local_minutes(now_ms),
        day_start_ms,
        mode: Mode::parse(crate::db::setting_string(conn, MODE_KEY).as_deref()),
        run_running: false,
        break_running: false,
        paused_min: None,
        paused_at_ms: None,
        locked: false,
        idle_min: 0,
        fullscreen: false,
        mic_in_use: false,
        dnd_level: None,
        in_prayer: inside(&quiet, now_ms),
        in_call,
        in_interview,
        later_until: number_setting(conn, LATER_KEY).map(|ms| ms as i64),
        quiet_until: number_setting(conn, QUIET_KEY).map(|ms| ms as i64),
        done_min: conn
            .query_row(DONE_TODAY_SQL, [day_start_ms], |row| row.get(0))
            .unwrap_or(0),
        target_min: target_min(good_hours, day_mode),
        cap_reached: guard::at_cap(guard::focused_today(conn, now_ms), guard::cap_min(conn)),
        day_mode,
        stopped: called_off || guard::stopped_now(conn, now_ms),
        away: crate::away::is_away(conn, &date),
        review_min: review::minutes_setting(conn, "day.review", review::DEFAULT_REVIEW_MIN),
        wake_min: review::minutes_setting(conn, "day.wake", session::DEFAULT_WAKE_MIN),
        first_unlock_ms: first_unlock(conn, &date),
        last_activity_ms: conn
            .query_row(
                "SELECT MAX(ended_at) FROM focus_sessions WHERE started_at >= ?1",
                [day_start_ms],
                |row| row.get(0),
            )
            .ok()
            .flatten(),
    }
}

/// Fills `PushInput` from the live state.
pub fn gather(app: &AppHandle, now_ms: i64) -> PushInput {
    let mut input = {
        let db = app.state::<crate::db::Db>();
        let conn = db.write.lock();
        db_facts(&conn, now_ms)
    };
    {
        let focus = app.state::<focus::FocusState>();
        let machine = focus.machine.lock();
        if let Some(current) = &machine.current {
            match current.paused_at {
                Some(at) => {
                    input.paused_min = Some((now_ms - at).max(0) / MINUTE_MS);
                    input.paused_at_ms = Some(at);
                }
                None if current.kind == focus::Kind::Focus => input.run_running = true,
                None => input.break_running = true,
            }
        }
    }
    input.locked = session::locked();
    input.idle_min = idle_min();
    input.fullscreen = session::fullscreen();
    input.mic_in_use = mic_in_use();
    input.dnd_level = dnd::applied_level();
    input
}

/// Once a minute (reminders.rs): decide, then the ladder sends (ladder.rs).
/// With pushes off nothing is gathered: no registry walk or idle read.
pub fn tick(app: &AppHandle, now_ms: i64) {
    let mode = {
        let db = app.state::<crate::db::Db>();
        let conn = db.write.lock();
        Mode::parse(crate::db::setting_string(&conn, MODE_KEY).as_deref())
    };
    if mode == Mode::Off {
        crate::tray::set_look(app, crate::tray::Look::Normal);
        return;
    }
    let input = gather(app, now_ms);
    log::debug!("push: {:?}", decide(&input));
    crate::ladder::tick(app, &input);
}

/// Minutes since the last keyboard or mouse input (0 when unknown).
pub fn idle_min() -> i64 {
    platform::idle_ms() / MINUTE_MS
}

/// Some app is using the microphone right now (a call, a recording).
pub fn mic_in_use() -> bool {
    platform::mic_in_use()
}

#[cfg(windows)]
mod platform {
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, KEY_READ, RRF_RT_REG_QWORD, RegCloseKey, RegEnumKeyExW,
        RegGetValueW, RegOpenKeyExW,
    };
    use windows_sys::Win32::System::SystemInformation::GetTickCount;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};

    pub fn idle_ms() -> i64 {
        let mut info = LASTINPUTINFO {
            cbSize: size_of::<LASTINPUTINFO>() as u32,
            dwTime: 0,
        };
        // SAFETY: `info` is a local with cbSize set, as the call requires.
        if unsafe { GetLastInputInfo(&mut info) } == 0 {
            return 0;
        }
        // SAFETY: no arguments. Both tick counts wrap at 49.7 days together.
        let now = unsafe { GetTickCount() };
        i64::from(now.wrapping_sub(info.dwTime))
    }

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// An open registry key, closed on drop.
    struct Key(HKEY);

    impl Key {
        fn open(parent: HKEY, path: &[u16]) -> Option<Key> {
            let mut key: HKEY = std::ptr::null_mut();
            // SAFETY: `path` is NUL-terminated; `key` receives the handle.
            let status = unsafe { RegOpenKeyExW(parent, path.as_ptr(), 0, KEY_READ, &mut key) };
            (status == ERROR_SUCCESS).then_some(Key(key))
        }

        /// The names of the direct subkeys, NUL-terminated.
        fn children(&self) -> Vec<Vec<u16>> {
            let mut names = Vec::new();
            for index in 0.. {
                let mut name = [0u16; 512];
                let mut len = name.len() as u32;
                // SAFETY: name and len describe a 512-wide-char buffer.
                let status = unsafe {
                    RegEnumKeyExW(
                        self.0,
                        index,
                        name.as_mut_ptr(),
                        &mut len,
                        std::ptr::null(),
                        std::ptr::null_mut(),
                        std::ptr::null_mut(),
                        std::ptr::null_mut(),
                    )
                };
                if status != ERROR_SUCCESS {
                    break;
                }
                let mut owned = name[..len as usize].to_vec();
                owned.push(0);
                names.push(owned);
            }
            names
        }

        /// A REG_QWORD value of a subkey.
        fn qword(&self, subkey: &[u16], value: &[u16]) -> Option<u64> {
            let mut data = 0u64;
            let mut size = 8u32;
            // SAFETY: data and size describe an 8-byte buffer.
            let status = unsafe {
                RegGetValueW(
                    self.0,
                    subkey.as_ptr(),
                    value.as_ptr(),
                    RRF_RT_REG_QWORD,
                    std::ptr::null_mut(),
                    (&mut data as *mut u64).cast(),
                    &mut size,
                )
            };
            (status == ERROR_SUCCESS).then_some(data)
        }

        /// A subkey whose LastUsedTimeStop is 0: the app holds the mic now.
        fn any_in_use(&self) -> bool {
            let stop = wide("LastUsedTimeStop");
            self.children()
                .iter()
                .any(|child| self.qword(child, &stop) == Some(0))
        }
    }

    impl Drop for Key {
        fn drop(&mut self) {
            // SAFETY: the handle came from RegOpenKeyExW and is closed once.
            unsafe { RegCloseKey(self.0) };
        }
    }

    /// Windows' privacy store, read only: Store apps are direct subkeys,
    /// desktop apps sit under NonPackaged. Missing keys read as not in use.
    pub fn mic_in_use() -> bool {
        let path = wide(
            r"Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone",
        );
        let Some(store) = Key::open(HKEY_CURRENT_USER, &path) else {
            return false;
        };
        if store.any_in_use() {
            return true;
        }
        Key::open(store.0, &wide("NonPackaged")).is_some_and(|desktop| desktop.any_in_use())
    }
}

#[cfg(not(windows))]
mod platform {
    pub fn idle_ms() -> i64 {
        0
    }
    pub fn mic_in_use() -> bool {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{db, migrate};
    use rusqlite::params;

    /// 2026-11-11 10:00 Addis (07:00 UTC).
    const TEN: i64 = 1_794_380_400_000;
    /// 2026-11-11 03:00 Addis, the logical day start.
    const DAY_START: i64 = TEN - 7 * 60 * MINUTE_MS;

    /// A moment that pushes: 10:00, nothing run since 09:00, all quiet rules off.
    fn base() -> PushInput {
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
            last_activity_ms: Some(TEN - 60 * MINUTE_MS),
        }
    }

    fn silent_with(change: impl FnOnce(&mut PushInput)) -> PushDecision {
        let mut input = base();
        change(&mut input);
        decide(&input)
    }

    fn at(minutes_since: i64) -> PushInput {
        PushInput {
            last_activity_ms: Some(TEN - minutes_since * MINUTE_MS),
            ..base()
        }
    }

    #[test]
    fn the_base_moment_pushes() {
        assert_eq!(decide(&base()), PushDecision::Push(Level::Sheet));
    }

    #[test]
    fn mode_off_is_silent() {
        assert_eq!(
            silent_with(|i| i.mode = Mode::Off),
            PushDecision::Silent(Reason::ModeOff)
        );
    }

    #[test]
    fn a_run_running_is_silent() {
        assert_eq!(
            silent_with(|i| i.run_running = true),
            PushDecision::Silent(Reason::RunRunning)
        );
    }

    #[test]
    fn a_break_running_is_silent() {
        assert_eq!(
            silent_with(|i| i.break_running = true),
            PushDecision::Silent(Reason::BreakRunning)
        );
    }

    #[test]
    fn locked_is_silent() {
        assert_eq!(
            silent_with(|i| i.locked = true),
            PushDecision::Silent(Reason::Locked)
        );
    }

    #[test]
    fn idle_input_from_five_minutes_is_silent() {
        assert_eq!(
            silent_with(|i| i.idle_min = 4),
            PushDecision::Push(Level::Sheet)
        );
        assert_eq!(
            silent_with(|i| i.idle_min = 5),
            PushDecision::Silent(Reason::Idle)
        );
    }

    #[test]
    fn full_screen_is_silent() {
        assert_eq!(
            silent_with(|i| i.fullscreen = true),
            PushDecision::Silent(Reason::Fullscreen)
        );
    }

    #[test]
    fn mic_in_use_is_silent() {
        assert_eq!(
            silent_with(|i| i.mic_in_use = true),
            PushDecision::Silent(Reason::MicInUse)
        );
    }

    #[test]
    fn alarms_only_is_silent_priority_only_is_not() {
        assert_eq!(
            silent_with(|i| i.dnd_level = Some(2)),
            PushDecision::Silent(Reason::DoNotDisturb)
        );
        // Pushes are important: they get through priority only.
        assert_eq!(
            silent_with(|i| i.dnd_level = Some(1)),
            PushDecision::Push(Level::Sheet)
        );
        assert_eq!(
            silent_with(|i| i.dnd_level = None),
            PushDecision::Push(Level::Sheet)
        );
    }

    #[test]
    fn prayer_is_silent() {
        assert_eq!(
            silent_with(|i| i.in_prayer = true),
            PushDecision::Silent(Reason::Prayer)
        );
    }

    #[test]
    fn a_call_is_silent() {
        assert_eq!(
            silent_with(|i| i.in_call = true),
            PushDecision::Silent(Reason::Call)
        );
    }

    #[test]
    fn the_hour_before_an_interview_is_silent() {
        assert_eq!(
            silent_with(|i| i.in_interview = true),
            PushDecision::Silent(Reason::Interview)
        );
        let windows = interview_windows(&[TEN]);
        assert!(!inside(&windows, TEN - 60 * MINUTE_MS - 1));
        assert!(inside(&windows, TEN - 60 * MINUTE_MS));
        assert!(inside(&windows, TEN - MINUTE_MS));
        assert!(!inside(&windows, TEN));
    }

    #[test]
    fn reads_an_interview_an_hour_ahead_outside_its_call_window() {
        let conn = open_db();
        conn.execute(
            "INSERT INTO task_items (id, title, status, due_at, lead, created_at, updated_at)
             VALUES ('i', 'Interview: Kifiya', 'todo', ?1, 'kifiya', 0, 0),
                    ('p', 'Interview prep', 'todo', ?1, NULL, 0, 0)",
            [TEN + 30 * MINUTE_MS],
        )
        .unwrap();
        let at = |minutes_before: i64| {
            db_facts(&conn, TEN + 30 * MINUTE_MS - minutes_before * MINUTE_MS)
        };
        assert!(!at(61).in_interview);
        let early = at(60);
        assert!(early.in_interview && !early.in_call);
        assert_eq!(decide(&early), PushDecision::Silent(Reason::Interview));
        assert!(at(30).in_interview);
        // From 5 min before, the call window covers it.
        let close = at(5);
        assert!(close.in_call && !close.in_interview);
        // A task without the interview mark is only a timed task.
        conn.execute("DELETE FROM task_items WHERE id = 'i'", [])
            .unwrap();
        assert!(!at(30).in_interview);
    }

    #[test]
    fn a_later_promise_is_silent_until_it_ends() {
        assert_eq!(
            silent_with(|i| i.later_until = Some(TEN + 1)),
            PushDecision::Silent(Reason::Later)
        );
        assert_eq!(
            silent_with(|i| i.later_until = Some(TEN)),
            PushDecision::Push(Level::Sheet)
        );
    }

    #[test]
    fn quiet_is_silent_until_it_ends() {
        assert_eq!(
            silent_with(|i| i.quiet_until = Some(TEN + 60 * MINUTE_MS)),
            PushDecision::Silent(Reason::Quiet)
        );
        assert_eq!(
            silent_with(|i| i.quiet_until = Some(TEN - 1)),
            PushDecision::Push(Level::Sheet)
        );
    }

    #[test]
    fn the_finish_line_is_silent() {
        assert_eq!(
            silent_with(|i| i.done_min = 239),
            PushDecision::Push(Level::Sheet)
        );
        assert_eq!(
            silent_with(|i| i.done_min = 240),
            PushDecision::Silent(Reason::FinishLine)
        );
    }

    #[test]
    fn the_daily_cap_is_silent() {
        assert_eq!(
            silent_with(|i| i.cap_reached = true),
            PushDecision::Silent(Reason::DailyCap)
        );
    }

    #[test]
    fn a_day_off_is_silent() {
        assert_eq!(
            silent_with(|i| i.day_mode = DayMode::Off),
            PushDecision::Silent(Reason::DayOff)
        );
    }

    #[test]
    fn a_stopped_day_is_silent() {
        assert_eq!(
            silent_with(|i| i.stopped = true),
            PushDecision::Silent(Reason::Stopped)
        );
    }

    #[test]
    fn away_is_silent() {
        assert_eq!(
            silent_with(|i| i.away = true),
            PushDecision::Silent(Reason::Away)
        );
    }

    #[test]
    fn after_review_time_is_silent() {
        let review = |i: &mut PushInput, local: u32| {
            i.local_min = local;
            i.now_ms = DAY_START + i64::from(local - 3 * 60) * MINUTE_MS;
            i.last_activity_ms = Some(i.now_ms - 60 * MINUTE_MS);
        };
        assert_eq!(
            silent_with(|i| review(i, 20 * 60 + 59)),
            PushDecision::Push(Level::Sheet)
        );
        assert_eq!(
            silent_with(|i| review(i, 21 * 60)),
            PushDecision::Silent(Reason::AfterReview)
        );
    }

    #[test]
    fn before_wake_plus_fifteen_is_silent() {
        let early = |i: &mut PushInput, local: u32| {
            i.local_min = local;
            i.now_ms = DAY_START + i64::from(local - 3 * 60) * MINUTE_MS;
            i.last_activity_ms = None;
        };
        assert_eq!(
            silent_with(|i| early(i, 6 * 60 + 14)),
            PushDecision::Silent(Reason::BeforeDayStart)
        );
        // At 06:15 the day has just begun: too soon for the first nudge.
        assert_eq!(
            silent_with(|i| early(i, 6 * 60 + 15)),
            PushDecision::Silent(Reason::TooSoon)
        );
        assert_eq!(
            silent_with(|i| early(i, 6 * 60 + 20)),
            PushDecision::Push(Level::Nudge1)
        );
    }

    #[test]
    fn a_later_first_unlock_starts_the_day() {
        let unlock = DAY_START + (7 * 60 + 40 - 3 * 60) * MINUTE_MS; // 07:40
        let input = |minutes_after: i64| PushInput {
            now_ms: unlock + minutes_after * MINUTE_MS,
            local_min: 7 * 60 + 40,
            first_unlock_ms: Some(unlock),
            last_activity_ms: None,
            ..base()
        };
        assert_eq!(
            decide(&input(-1)),
            PushDecision::Silent(Reason::BeforeDayStart)
        );
        assert_eq!(decide(&input(4)), PushDecision::Silent(Reason::TooSoon));
        assert_eq!(decide(&input(5)), PushDecision::Push(Level::Nudge1));
    }

    #[test]
    fn the_ladder_at_its_boundaries() {
        let cases = [
            (4, PushDecision::Silent(Reason::TooSoon)),
            (5, PushDecision::Push(Level::Nudge1)),
            (19, PushDecision::Push(Level::Nudge1)),
            (20, PushDecision::Push(Level::Nudge2)),
            (34, PushDecision::Push(Level::Nudge2)),
            (35, PushDecision::Push(Level::Sticky)),
            (49, PushDecision::Push(Level::Sticky)),
            (50, PushDecision::Push(Level::Sheet)),
            (64, PushDecision::Push(Level::Sheet)),
            (65, PushDecision::Push(Level::Repeat(1))),
            (79, PushDecision::Push(Level::Repeat(1))),
            (80, PushDecision::Push(Level::Repeat(2))),
        ];
        for (minutes, expected) in cases {
            assert_eq!(decide(&at(minutes)), expected, "{minutes} min");
        }
    }

    #[test]
    fn a_paused_session_counts_from_the_pause() {
        let paused = |min| PushInput {
            paused_min: Some(min),
            ..base()
        };
        assert_eq!(decide(&paused(4)), PushDecision::Silent(Reason::TooSoon));
        assert_eq!(decide(&paused(20)), PushDecision::Push(Level::Nudge2));
    }

    #[test]
    fn gentle_mode_nudges_once() {
        let gentle = |minutes| PushInput {
            mode: Mode::Gentle,
            ..at(minutes)
        };
        assert_eq!(decide(&gentle(4)), PushDecision::Silent(Reason::TooSoon));
        assert_eq!(decide(&gentle(5)), PushDecision::Push(Level::Nudge1));
        assert_eq!(
            decide(&gentle(20)),
            PushDecision::Silent(Reason::GentleDone)
        );
        assert_eq!(
            decide(&gentle(90)),
            PushDecision::Silent(Reason::GentleDone)
        );
    }

    #[test]
    fn modes_parse_with_strict_as_default() {
        assert_eq!(Mode::parse(None), Mode::Strict);
        assert_eq!(Mode::parse(Some("strict")), Mode::Strict);
        assert_eq!(Mode::parse(Some("gentle")), Mode::Gentle);
        assert_eq!(Mode::parse(Some("off")), Mode::Off);
        assert_eq!(Mode::parse(Some("junk")), Mode::Strict);
    }

    #[test]
    fn light_days_halve_the_finish_line() {
        assert_eq!(target_min(4.0, DayMode::Normal), 240);
        assert_eq!(target_min(4.0, DayMode::Light), 120);
        assert_eq!(target_min(5.5, DayMode::Normal), 330);
        assert_eq!(target_min(4.0, DayMode::Off), 0);
    }

    #[test]
    fn windows_include_start_exclude_end() {
        let windows = [(100, 200)];
        assert!(!inside(&windows, 99));
        assert!(inside(&windows, 100));
        assert!(inside(&windows, 199));
        assert!(!inside(&windows, 200));
    }

    #[test]
    fn call_windows_run_from_five_before_to_ten_after() {
        let anchor = run_plan::Anchor {
            label: "Standup".into(),
            at: TEN,
        };
        let windows = call_windows(&[anchor]);
        assert!(!inside(&windows, TEN - 5 * MINUTE_MS - 1));
        assert!(inside(&windows, TEN - 5 * MINUTE_MS));
        assert!(inside(&windows, TEN + 10 * MINUTE_MS));
        assert!(!inside(&windows, TEN + 10 * MINUTE_MS + 1));
    }

    fn open_db() -> Connection {
        let mut conn = Connection::open_in_memory().unwrap();
        db::configure(&conn).unwrap();
        migrate::run(&mut conn, migrate::MIGRATIONS, 0).unwrap();
        conn
    }

    fn set(conn: &Connection, key: &str, json: &str) {
        conn.execute(
            "INSERT INTO core_settings (key, value_json, updated_at) VALUES (?1, ?2, 0)
             ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json",
            params![key, json],
        )
        .unwrap();
    }

    #[test]
    fn reads_defaults_from_an_empty_database() {
        let conn = open_db();
        let input = db_facts(&conn, TEN);
        assert_eq!(input.mode, Mode::Strict);
        assert_eq!(input.day_start_ms, DAY_START);
        assert_eq!(input.local_min, 10 * 60);
        assert_eq!(input.target_min, 240);
        assert_eq!(input.day_mode, DayMode::Normal);
        assert_eq!(input.first_unlock_ms, None);
        assert_eq!(input.last_activity_ms, None);
        assert!(!input.in_call && !input.cap_reached && !input.stopped && !input.away);
        // Nothing run since 06:15: the sheet level, then repeats.
        assert_eq!(decide(&input), PushDecision::Push(Level::Repeat(11)));
    }

    #[test]
    fn reads_settings_runs_and_calls() {
        let conn = open_db();
        set(&conn, MODE_KEY, "\"gentle\"");
        set(&conn, LATER_KEY, &(TEN + 1).to_string());
        set(&conn, QUIET_KEY, "\"123\"");
        set(&conn, "day.good_hours", "5");
        conn.execute_batch(&format!(
            "INSERT INTO focus_sessions (id, kind, started_at, planned_min, paused_ms, ended_at, outcome) VALUES
               ('a', 'focus', {a}, 50, 0, {a_end}, 'completed'),
               ('b', 'focus', {b}, 25, 0, {b_end}, 'stopped'),
               ('c', 'break', {b_end}, 5, 0, {c_end}, 'completed');
             INSERT INTO cal_occurrences (id, ical_uid, summary, start_at, end_at, local_date, all_day, created_at, updated_at)
               VALUES ('s', 's', 'Standup', {call}, {call_end}, '2026-11-11', 0, 0, 0),
                      ('h', 'h', 'Holiday', {call}, {call_end}, '2026-11-11', 1, 0, 0);",
            a = TEN - 180 * MINUTE_MS,
            a_end = TEN - 130 * MINUTE_MS,
            b = TEN - 60 * MINUTE_MS,
            b_end = TEN - 40 * MINUTE_MS,
            c_end = TEN - 35 * MINUTE_MS,
            call = TEN + 4 * MINUTE_MS,
            call_end = TEN + 34 * MINUTE_MS,
        ))
        .unwrap();
        let input = db_facts(&conn, TEN);
        assert_eq!(input.mode, Mode::Gentle);
        assert_eq!(input.later_until, Some(TEN + 1));
        assert_eq!(input.quiet_until, Some(123));
        assert_eq!(input.target_min, 300);
        assert_eq!(
            input.done_min, 70,
            "completed and stopped runs count, breaks don't"
        );
        assert_eq!(input.last_activity_ms, Some(TEN - 35 * MINUTE_MS));
        assert!(input.in_call, "a call starting in 4 min");
        // The all-day event alone doesn't make a call window.
        conn.execute("DELETE FROM cal_occurrences WHERE id = 's'", [])
            .unwrap();
        assert!(!db_facts(&conn, TEN).in_call);
        // A timed task due 10 min ago still counts; 11 min ago doesn't.
        conn.execute(
            "INSERT INTO task_items (id, title, status, due_at, created_at, updated_at)
             VALUES ('t', 'Call the bank', 'todo', ?1, 0, 0)",
            [TEN - 10 * MINUTE_MS],
        )
        .unwrap();
        assert!(db_facts(&conn, TEN).in_call);
        assert!(!db_facts(&conn, TEN + MINUTE_MS + 1).in_call);
    }

    #[test]
    fn reads_the_prayer_window() {
        let conn = open_db();
        let config = prayer::config(&conn);
        let (start, end) = prayer::quiet_windows(prayer::local_date(TEN), &config)[1];
        assert!(db_facts(&conn, start).in_prayer);
        assert!(db_facts(&conn, end - 1).in_prayer);
        assert!(!db_facts(&conn, end).in_prayer);
        set(&conn, "prayer.enabled", "false");
        assert!(!db_facts(&conn, start).in_prayer);
    }

    #[test]
    fn reads_day_marks() {
        let conn = open_db();
        conn.execute(
            "INSERT INTO day_log (logical_date, first_unlock_at) VALUES ('2026-11-11', ?1)",
            [TEN - 30 * MINUTE_MS],
        )
        .unwrap();
        assert_eq!(
            db_facts(&conn, TEN).first_unlock_ms,
            Some(TEN - 30 * MINUTE_MS)
        );
        conn.execute(
            "INSERT INTO day_marks (logical_date, mode, reason, created_at, updated_at) VALUES ('2026-11-11', 'light', 'user', 0, 0)",
            [],
        )
        .unwrap();
        let light = db_facts(&conn, TEN);
        assert_eq!(
            (light.day_mode, light.target_min, light.stopped),
            (DayMode::Light, 120, false)
        );
        conn.execute("UPDATE day_marks SET stopped_at = 1", [])
            .unwrap();
        assert!(db_facts(&conn, TEN).stopped);
        conn.execute("UPDATE day_marks SET resumed_at = 2", [])
            .unwrap();
        assert!(!db_facts(&conn, TEN).stopped);
        // Called off again after the resume.
        conn.execute("UPDATE day_marks SET stopped_at = 3", [])
            .unwrap();
        assert!(db_facts(&conn, TEN).stopped);
        conn.execute("UPDATE day_marks SET resumed_at = 4", [])
            .unwrap();
        assert!(!db_facts(&conn, TEN).stopped);
        conn.execute("UPDATE day_marks SET mode = 'off'", [])
            .unwrap();
        assert_eq!(
            decide(&db_facts(&conn, TEN)),
            PushDecision::Silent(Reason::DayOff)
        );
    }

    #[test]
    fn reads_away_and_the_cap() {
        let conn = open_db();
        set(&conn, "focus.daily_cap_min", "30");
        conn.execute(
            "INSERT INTO focus_sessions (id, kind, started_at, planned_min, paused_ms, ended_at)
             VALUES ('a', 'focus', ?1, 30, 0, ?2)",
            [TEN - 40 * MINUTE_MS, TEN - 10 * MINUTE_MS],
        )
        .unwrap();
        assert!(db_facts(&conn, TEN).cap_reached);
        set(&conn, crate::away::AWAY_KEY, "\"2026-11-12\"");
        assert!(db_facts(&conn, TEN).away);
    }
}
