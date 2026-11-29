//! Day marks and the day log (T-094, R-DAY-01; plan v3 "Call off the day,
//! then come back").
//!
//! * `day_marks`: how a day goes (normal, light, off, crunch) and whether it
//!   was called off. The tray writes it here through `tx::apply_ops`, so every
//!   change is logged and undoable like the webview's own writes.
//! * `day_log`: what the PC saw of a day (first unlock, first run, minutes
//!   unlocked), written by the session thread only. A day with no row had no
//!   unlock at all and becomes off (reason blank) at the next first unlock.
//!
//! The mode rule and the queries are shared with TypeScript (`?raw`), so the
//! tray and Today always agree (features/plan/daymark.ts).

use rusqlite::{Connection, params};
use serde::Serialize;
use serde_json::{Map, Value};
use tauri::{AppHandle, Emitter, Manager};

use crate::db::Db;
use crate::tx::{self, Op};
use crate::{clock, focus, notify, tasks};

pub const DAY_STATUS_SQL: &str = include_str!("../../src/features/plan/queries/day_status.sql");
pub const BLANK_DAYS_SQL: &str = include_str!("../../src/features/plan/queries/blank_days.sql");
pub const DUE_SOON_SQL: &str = include_str!("../../src/features/plan/queries/due_soon.sql");

const DAY_MS: i64 = 24 * 60 * 60 * 1000;

/// The reason chips on Call off the day: (reason stored, menu text).
pub const CALL_OFF_REASONS: [(&str, &str); 4] = [
    ("emergency", "Emergency"),
    ("sick", "Sick"),
    ("family", "Family"),
    ("user", "Other"),
];

/// A reason a call-off may carry; "other" (or nothing) is a plain `user`.
pub fn call_off_reason(text: Option<&str>) -> Result<&'static str, String> {
    match text.map(str::trim).unwrap_or("") {
        "" | "user" | "other" => Ok("user"),
        "emergency" => Ok("emergency"),
        "sick" => Ok("sick"),
        "family" => Ok("family"),
        other => Err(format!("Unknown reason: {other}")),
    }
}

/// Pure: the change set a call-off or resume is logged under. A capture's
/// own (`capture:{id}`, so undoing the capture undoes it); otherwise one per
/// action, so undoing one call-off never reverts an earlier one, a resume or
/// another tray change.
pub fn day_context(action: &str, now_ms: i64, raw_id: Option<i64>) -> String {
    raw_id.map_or_else(
        || format!("day:{action}:{now_ms}"),
        |id| format!("capture:{id}"),
    )
}

/// One day as day_status.sql resolves it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DayStatus {
    pub mode: String,
    pub source: String,
    pub reason: Option<String>,
    pub stopped_at: Option<i64>,
    pub resumed_at: Option<i64>,
    /// Called off and not resumed.
    pub stopped: bool,
}

pub fn status(conn: &Connection, date: &str) -> rusqlite::Result<DayStatus> {
    conn.query_row(DAY_STATUS_SQL, [date], |row| {
        Ok(DayStatus {
            mode: row.get("mode")?,
            source: row.get("source")?,
            reason: row.get("reason")?,
            stopped_at: row.get("stopped_at")?,
            resumed_at: row.get("resumed_at")?,
            stopped: row.get::<_, i64>("stopped")? == 1,
        })
    })
}

/// Today is called off (the tray shows Resume day).
pub fn stopped_today(conn: &Connection, now_ms: i64) -> bool {
    let (today, _) = tasks::logical_day(now_ms);
    status(conn, &today).is_ok_and(|day| day.stopped)
}

/// The logical date after `date`'s day, given the start of `date`'s day.
fn next_day(day_start: i64) -> String {
    tasks::logical_day(day_start + DAY_MS + 60 * 60 * 1000).0
}

fn mark(date: &str, values: Map<String, Value>) -> Op {
    Op::Upsert {
        table: "day_marks".into(),
        id: date.into(),
        values,
    }
}

/// Pure: what calling off `today` writes. The day goes off with its reason
/// and the time it stopped (a resume before is forgotten). Sick also makes
/// tomorrow light, unless tomorrow already has a mark of its own.
pub fn call_off_ops(
    today: &str,
    tomorrow: &str,
    reason: &str,
    now_ms: i64,
    tomorrow_marked: bool,
) -> Vec<Op> {
    let mut values = Map::new();
    values.insert("mode".into(), "off".into());
    values.insert("reason".into(), reason.into());
    values.insert("stopped_at".into(), now_ms.into());
    values.insert("resumed_at".into(), Value::Null);
    let mut ops = vec![mark(today, values)];
    if reason == "sick" && !tomorrow_marked {
        let mut light = Map::new();
        light.insert("mode".into(), "light".into());
        light.insert("reason".into(), "sick".into());
        ops.push(mark(tomorrow, light));
    }
    ops
}

/// Pure: "Make today Light?" answered Yes (the push ladder, #204): half the
/// finish line, nothing else about the day changes.
pub fn light_ops(today: &str) -> Vec<Op> {
    let mut values = Map::new();
    values.insert("mode".into(), "light".into());
    values.insert("reason".into(), "user".into());
    vec![mark(today, values)]
}

/// Pure: Resume day. The day is normal again; stopped_at stays, so the
/// finish line is cut to the time left (daymark.ts targetRuns).
pub fn resume_ops(today: &str, now_ms: i64) -> Vec<Op> {
    let mut values = Map::new();
    values.insert("mode".into(), "normal".into());
    values.insert("resumed_at".into(), now_ms.into());
    vec![mark(today, values)]
}

/// A deadline Call off the day lists.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DueSoon {
    pub id: String,
    pub title: String,
    pub due_date: String,
}

pub fn due_soon(conn: &Connection, today: &str) -> rusqlite::Result<Vec<DueSoon>> {
    let mut statement = conn.prepare(DUE_SOON_SQL)?;
    let rows = statement.query_map([today], |row| {
        Ok(DueSoon {
            id: row.get("id")?,
            title: row.get("title")?,
            due_date: row.get("due_date")?,
        })
    })?;
    rows.collect()
}

/// What calling off said back (Today shows it as a line, the tray as a toast).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CallOff {
    pub deadlines: Vec<DueSoon>,
    pub tomorrow_light: bool,
}

/// Writes the call-off in one transaction, logged under `context` (a capture
/// that asked for it is marked parsed, so Ctrl+Z and the tray's Undo find it).
pub fn call_off(
    conn: &mut Connection,
    reason: &str,
    context: &str,
    now_ms: i64,
    raw_id: Option<i64>,
) -> Result<CallOff, String> {
    let (today, day_start) = tasks::logical_day(now_ms);
    let tomorrow = next_day(day_start);
    let txn = conn.transaction().map_err(|error| error.to_string())?;
    let tomorrow_marked: bool = txn
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM day_marks WHERE logical_date = ?1 AND deleted_at IS NULL)",
            [&tomorrow],
            |row| row.get(0),
        )
        .map_err(|error| error.to_string())?;
    let ops = call_off_ops(&today, &tomorrow, reason, now_ms, tomorrow_marked);
    let tomorrow_light = ops.len() > 1;
    tx::apply_ops(&txn, "user", Some(context), &ops, now_ms).map_err(|error| error.to_string())?;
    if let Some(raw_id) = raw_id {
        crate::db::mark_parsed(&txn, raw_id, Some("day"), now_ms)
            .map_err(|error| error.to_string())?;
    }
    let deadlines = due_soon(&txn, &today).map_err(|error| error.to_string())?;
    txn.commit().map_err(|error| error.to_string())?;
    Ok(CallOff {
        deadlines,
        tomorrow_light,
    })
}

/// Resume day: only while today is called off.
pub fn resume(
    conn: &mut Connection,
    context: &str,
    now_ms: i64,
    raw_id: Option<i64>,
) -> Result<(), String> {
    let (today, _) = tasks::logical_day(now_ms);
    if !status(conn, &today)
        .map_err(|error| error.to_string())?
        .stopped
    {
        return Err("Today isn't called off".into());
    }
    let txn = conn.transaction().map_err(|error| error.to_string())?;
    tx::apply_ops(
        &txn,
        "user",
        Some(context),
        &resume_ops(&today, now_ms),
        now_ms,
    )
    .map_err(|error| error.to_string())?;
    if let Some(raw_id) = raw_id {
        crate::db::mark_parsed(&txn, raw_id, Some("day"), now_ms)
            .map_err(|error| error.to_string())?;
    }
    txn.commit().map_err(|error| error.to_string())
}

/// What an unlock or tick logged.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Unlock {
    /// The first unlock of this logical day: what the tray shows may differ
    /// from yesterday's (a call-off that has ended), so it is rebuilt.
    pub first: bool,
    /// The days before it marked off (reason blank).
    pub blank: Vec<String>,
}

/// The first unlock (or logon) of a logical day: logs it, and marks the days
/// before it the PC never saw as off (reason blank). Nothing the second time
/// on the same day.
pub fn record_unlock(conn: &mut Connection, now_ms: i64) -> Result<Unlock, String> {
    let (today, _) = tasks::logical_day(now_ms);
    let txn = conn.transaction().map_err(|error| error.to_string())?;
    let first = txn
        .execute(
            "INSERT OR IGNORE INTO day_log (logical_date, first_unlock_at) VALUES (?1, ?2)",
            params![today, now_ms],
        )
        .map_err(|error| error.to_string())?
        == 1;
    let mut blank = Vec::new();
    if first {
        let mut statement = txn
            .prepare(BLANK_DAYS_SQL)
            .map_err(|error| error.to_string())?;
        blank = statement
            .query_map([&today], |row| row.get::<_, String>(0))
            .and_then(Iterator::collect::<rusqlite::Result<Vec<String>>>)
            .map_err(|error| error.to_string())?;
        drop(statement);
        let ops: Vec<Op> = blank
            .iter()
            .map(|date| {
                let mut values = Map::new();
                values.insert("mode".into(), "off".into());
                values.insert("reason".into(), "blank".into());
                mark(date, values)
            })
            .collect();
        if !ops.is_empty() {
            tx::apply_ops(&txn, "system", Some("day:blank"), &ops, now_ms)
                .map_err(|error| error.to_string())?;
        }
    }
    txn.commit().map_err(|error| error.to_string())?;
    Ok(Unlock { first, blank })
}

/// The minute tick while unlocked: one more minute at the PC, and the first
/// run of the day once there is one. Logs the unlock first if it wasn't.
pub fn record_tick(conn: &mut Connection, now_ms: i64) -> Result<Unlock, String> {
    let unlock = record_unlock(conn, now_ms)?;
    let (today, day_start) = tasks::logical_day(now_ms);
    conn.execute(
        "UPDATE day_log SET input_min = input_min + 1,
           first_run_at = COALESCE(first_run_at, (
             SELECT MIN(started_at) FROM focus_sessions
             WHERE kind = 'focus' AND started_at >= ?2 AND started_at <= ?3))
         WHERE logical_date = ?1",
        params![today, day_start, now_ms],
    )
    .map_err(|error| error.to_string())?;
    Ok(unlock)
}

/// The day log of one date: (first unlock, first run, minutes unlocked).
#[cfg(test)]
pub fn log_of(conn: &Connection, date: &str) -> Option<(i64, Option<i64>, i64)> {
    use rusqlite::OptionalExtension;
    conn.query_row(
        "SELECT first_unlock_at, first_run_at, input_min FROM day_log WHERE logical_date = ?1",
        [date],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )
    .optional()
    .ok()
    .flatten()
}

/// "Tue", or "today" / "tomorrow", for the toast.
fn day_word(date: &str, today: &str, tomorrow: &str) -> String {
    if date == today {
        return "today".into();
    }
    if date == tomorrow {
        return "tomorrow".into();
    }
    crate::prayer::parse_date(date).map_or_else(|| date.to_string(), |d| d.format("%a").to_string())
}

/// Pure: the toast's text after calling off.
pub fn call_off_text(result: &CallOff, today: &str, tomorrow: &str) -> String {
    let due = if result.deadlines.is_empty() {
        "Nothing due in the next 2 days.".to_string()
    } else {
        let parts: Vec<String> = result
            .deadlines
            .iter()
            .map(|due| {
                format!(
                    "{} ({})",
                    due.title,
                    day_word(&due.due_date, today, tomorrow)
                )
            })
            .collect();
        format!("Due soon: {}.", parts.join(", "))
    };
    if result.tomorrow_light {
        format!("Tomorrow is light. {due}")
    } else {
        due
    }
}

/// Call off the day from anywhere (tray, Today, widget, capture): the run
/// ends through focus.rs's stop path (no check-out toast; it stays pending),
/// then the mark is written. Everything
/// that reads the day is told.
pub fn call_off_app(app: &AppHandle, reason: &str, raw_id: Option<i64>) -> Result<CallOff, String> {
    let running = app
        .state::<focus::FocusState>()
        .machine
        .lock()
        .current
        .is_some();
    if running {
        focus::dispatch_quiet(app, focus::Event::Stop);
    }
    let result = {
        let db = app.state::<Db>();
        let mut conn = db.write.lock();
        let now = clock::now_ms();
        let context = day_context("call-off", now, raw_id);
        call_off(&mut conn, reason, &context, now, raw_id)?
    };
    changed(app, raw_id.is_some());
    Ok(result)
}

/// Makes today light, logged under its own change set (undoable).
pub fn make_light(conn: &mut Connection, now_ms: i64) -> Result<(), String> {
    let (today, _) = tasks::logical_day(now_ms);
    let txn = conn.transaction().map_err(|error| error.to_string())?;
    tx::apply_ops(
        &txn,
        "user",
        Some(&day_context("light", now_ms, None)),
        &light_ops(&today),
        now_ms,
    )
    .map_err(|error| error.to_string())?;
    txn.commit().map_err(|error| error.to_string())
}

/// Makes today light from a toast; everything that reads the day is told.
pub fn make_light_app(app: &AppHandle) -> Result<(), String> {
    {
        let db = app.state::<Db>();
        let mut conn = db.write.lock();
        make_light(&mut conn, clock::now_ms())?;
    }
    changed(app, false);
    Ok(())
}

/// Resume day from anywhere. When it fails (the call-off already ended, say
/// at 03:00), the tray is rebuilt anyway, so a stale Resume day goes away.
pub fn resume_app(app: &AppHandle, raw_id: Option<i64>) -> Result<(), String> {
    let result = {
        let db = app.state::<Db>();
        let mut conn = db.write.lock();
        let now = clock::now_ms();
        resume(&mut conn, &day_context("resume", now, raw_id), now, raw_id)
    };
    match result {
        Ok(()) => changed(app, raw_id.is_some()),
        Err(_) => crate::tray::rebuild(app),
    }
    result
}

fn changed(app: &AppHandle, capture: bool) {
    let mut tables = vec!["day_marks"];
    if capture {
        tables.push("core_raw_items");
    }
    // lib.rs rebuilds the tray on every data-changed.
    if let Err(error) = app.emit("data-changed", tables) {
        log::warn!("could not emit data-changed: {error}");
    }
}

/// The tray's Call off the day: one tap, then a toast with what is due.
pub fn call_off_from_tray(app: &AppHandle, reason: &str) {
    match call_off_app(app, reason, None) {
        Ok(result) => {
            let (today, day_start) = tasks::logical_day(clock::now_ms());
            let text = call_off_text(&result, &today, &next_day(day_start));
            if let Err(error) = notify::show(
                app,
                notify::Kind::Normal,
                "Day called off",
                &text,
                &[],
                |_| {},
            ) {
                log::warn!("could not show the call-off toast: {error}");
            }
        }
        Err(error) => log::warn!("could not call off the day: {error}"),
    }
}

/// The session thread's unlock and tick: log the day, mark blank days. A
/// new day's first unlock rebuilds the tray (a call-off from yesterday ends).
pub fn on_session(app: &AppHandle, tick: bool) {
    let now = clock::now_ms();
    let unlock = {
        let db = app.state::<Db>();
        let mut conn = db.write.lock();
        if tick {
            record_tick(&mut conn, now)
        } else {
            record_unlock(&mut conn, now)
        }
    };
    match unlock {
        Ok(unlock) if !unlock.blank.is_empty() => {
            log::info!("day: {} blank day(s) marked off", unlock.blank.len());
            changed(app, false);
        }
        Ok(unlock) if unlock.first => crate::tray::rebuild(app),
        Ok(_) => {}
        Err(error) => log::warn!("could not log the day: {error}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 2026-11-11 12:00 in Addis Ababa.
    const NOON: i64 = 1_794_387_600_000;
    const HOUR: i64 = 60 * 60 * 1000;

    fn conn() -> Connection {
        let mut conn = Connection::open_in_memory().unwrap();
        crate::db::configure(&conn).unwrap();
        crate::migrate::run(&mut conn, crate::migrate::MIGRATIONS, 0).unwrap();
        conn
    }

    fn insert_task(conn: &Connection, id: &str, title: &str, due: Option<&str>) {
        conn.execute(
            "INSERT INTO task_items (id, title, status, due_date, created_at, updated_at)
             VALUES (?1, ?2, 'todo', ?3, 0, 0)",
            params![id, title, due],
        )
        .unwrap();
    }

    #[test]
    fn make_light_halves_the_day_and_keeps_a_call_off() {
        let mut conn = conn();
        make_light(&mut conn, NOON).unwrap();
        let day = status(&conn, "2026-11-11").unwrap();
        assert_eq!(
            (day.mode.as_str(), day.reason.as_deref(), day.stopped),
            ("light", Some("user"), false)
        );
        let logged: i64 = conn
            .query_row(
                "SELECT count(*) FROM core_activity WHERE context LIKE 'day:light:%'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(logged, 1, "undoable like any tray change");
    }

    #[test]
    fn the_shared_sql_resolves_mark_then_away_then_rest_then_normal() {
        let conn = conn();
        assert_eq!(tasks::logical_day(NOON).0, "2026-11-11");
        let day = status(&conn, "2026-11-11").unwrap();
        assert_eq!(
            (day.mode.as_str(), day.source.as_str()),
            ("normal", "default")
        );
        // Wednesday 11 Nov is the rest day in setup's answers (3 = Wednesday).
        conn.execute(
            "INSERT INTO core_settings (key, value_json, updated_at) VALUES ('setup.answers', '{\"restDay\":3}', 0)",
            [],
        )
        .unwrap();
        let day = status(&conn, "2026-11-11").unwrap();
        assert_eq!((day.mode.as_str(), day.source.as_str()), ("off", "rest"));
        assert_eq!(status(&conn, "2026-11-12").unwrap().mode, "normal");
        conn.execute(
            "INSERT INTO core_settings (key, value_json, updated_at) VALUES ('away.until', '\"2026-11-13\"', 0)",
            [],
        )
        .unwrap();
        let day = status(&conn, "2026-11-12").unwrap();
        assert_eq!((day.mode.as_str(), day.source.as_str()), ("off", "away"));
        assert_eq!(status(&conn, "2026-11-13").unwrap().mode, "normal");
        conn.execute(
            "INSERT INTO day_marks (logical_date, mode, created_at, updated_at) VALUES ('2026-11-12', 'light', 0, 0)",
            [],
        )
        .unwrap();
        let day = status(&conn, "2026-11-12").unwrap();
        assert_eq!((day.mode.as_str(), day.source.as_str()), ("light", "mark"));
        // A removed mark no longer counts.
        conn.execute(
            "UPDATE day_marks SET deleted_at = 1 WHERE logical_date = '2026-11-12'",
            [],
        )
        .unwrap();
        assert_eq!(status(&conn, "2026-11-12").unwrap().source, "away");
        // Malformed settings read as nothing, never as an error.
        conn.execute(
            "UPDATE core_settings SET value_json = 'junk' WHERE key = 'away.until'",
            [],
        )
        .unwrap();
        assert_eq!(status(&conn, "2026-11-12").unwrap().mode, "normal");
    }

    #[test]
    fn a_routine_with_a_long_rest_block_makes_the_rest_day() {
        let conn = conn();
        conn.execute(
            "INSERT INTO routine_blocks (id, weekday, start_min, duration_min, kind, title, created_at, updated_at)
             VALUES ('r1', 3, 480, 600, 'rest', 'Rest', 0, 0), ('r2', 4, 480, 60, 'rest', 'Nap', 0, 0)",
            [],
        )
        .unwrap();
        assert_eq!(status(&conn, "2026-11-11").unwrap().source, "rest");
        // Thursday has blocks, but only a short rest: a normal day.
        assert_eq!(status(&conn, "2026-11-12").unwrap().mode, "normal");
    }

    #[test]
    fn call_off_marks_the_day_lists_deadlines_and_sick_makes_tomorrow_light() {
        let mut conn = conn();
        insert_task(&conn, "a", "Send report", Some("2026-11-12"));
        insert_task(&conn, "b", "Invoice", Some("2026-11-13"));
        insert_task(&conn, "c", "Later", Some("2026-11-14"));
        insert_task(&conn, "d", "Overdue", Some("2026-11-10"));
        let context = day_context("call-off", NOON, None);
        assert_eq!(context, format!("day:call-off:{NOON}"));
        assert_eq!(day_context("resume", NOON, Some(7)), "capture:7");
        // An earlier call-off and resume, in change sets of their own.
        let earlier = NOON - 2 * HOUR;
        call_off(
            &mut conn,
            "user",
            &day_context("call-off", earlier, None),
            earlier,
            None,
        )
        .unwrap();
        resume(
            &mut conn,
            &day_context("resume", earlier + 1, None),
            earlier + 1,
            None,
        )
        .unwrap();
        let result = call_off(&mut conn, "sick", &context, NOON, None).unwrap();
        let titles: Vec<&str> = result.deadlines.iter().map(|d| d.title.as_str()).collect();
        assert_eq!(titles, ["Send report", "Invoice"]);
        assert!(result.tomorrow_light);
        let today = status(&conn, "2026-11-11").unwrap();
        assert_eq!(today.mode, "off");
        assert_eq!(today.reason.as_deref(), Some("sick"));
        assert_eq!(today.stopped_at, Some(NOON));
        assert!(today.stopped);
        assert!(stopped_today(&conn, NOON));
        let tomorrow = status(&conn, "2026-11-12").unwrap();
        assert_eq!(
            (tomorrow.mode.as_str(), tomorrow.reason.as_deref()),
            ("light", Some("sick"))
        );
        assert_eq!(
            call_off_text(&result, "2026-11-11", "2026-11-12"),
            "Tomorrow is light. Due soon: Send report (tomorrow), Invoice (Fri)."
        );
        // Logged, so this call-off can be undone as one change set.
        let logged: i64 = conn
            .query_row(
                "SELECT count(*) FROM core_activity WHERE entity_type = 'day_marks' AND context = ?1",
                [&context],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(logged, 2);
        let txn = conn.transaction().unwrap();
        tx::undo_context(&txn, "user", &context, NOON + 1).unwrap();
        txn.commit().unwrap();
        // Back to the earlier resume, not past it: today is normal, resumed.
        let today = status(&conn, "2026-11-11").unwrap();
        assert!(!today.stopped);
        assert_eq!(today.mode, "normal");
        assert_eq!(today.resumed_at, Some(earlier + 1));
        assert_eq!(status(&conn, "2026-11-12").unwrap().mode, "normal");
    }

    #[test]
    fn sick_keeps_a_mark_tomorrow_already_has() {
        let mut conn = conn();
        conn.execute(
            "INSERT INTO day_marks (logical_date, mode, created_at, updated_at) VALUES ('2026-11-12', 'off', 0, 0)",
            [],
        )
        .unwrap();
        let result = call_off(&mut conn, "sick", "tray", NOON, None).unwrap();
        assert!(!result.tomorrow_light);
        assert_eq!(status(&conn, "2026-11-12").unwrap().mode, "off");
        assert_eq!(
            call_off_text(&result, "2026-11-11", "2026-11-12"),
            "Nothing due in the next 2 days."
        );
    }

    #[test]
    fn resume_brings_the_day_back_and_keeps_when_it_stopped() {
        let mut conn = conn();
        assert!(resume(&mut conn, "tray", NOON, None).is_err());
        call_off(&mut conn, "emergency", "tray", NOON, None).unwrap();
        resume(&mut conn, "tray", NOON + 2 * HOUR, None).unwrap();
        let day = status(&conn, "2026-11-11").unwrap();
        assert_eq!(day.mode, "normal");
        assert!(!day.stopped);
        assert_eq!(day.stopped_at, Some(NOON));
        assert_eq!(day.resumed_at, Some(NOON + 2 * HOUR));
        assert!(!stopped_today(&conn, NOON + 2 * HOUR));
        // Called off again: stopped again, the old resume forgotten.
        call_off(&mut conn, "user", "tray", NOON + 3 * HOUR, None).unwrap();
        assert!(status(&conn, "2026-11-11").unwrap().stopped);
    }

    #[test]
    fn reasons_are_a_closed_list() {
        assert_eq!(call_off_reason(None), Ok("user"));
        assert_eq!(call_off_reason(Some("other")), Ok("user"));
        assert_eq!(call_off_reason(Some("sick")), Ok("sick"));
        assert!(call_off_reason(Some("blank")).is_err());
    }

    #[test]
    fn the_day_log_records_the_first_unlock_minutes_and_first_run() {
        let mut conn = conn();
        let first = record_unlock(&mut conn, NOON).unwrap();
        assert_eq!(
            first,
            Unlock {
                first: true,
                blank: vec![]
            }
        );
        assert!(!record_unlock(&mut conn, NOON + HOUR).unwrap().first);
        assert_eq!(log_of(&conn, "2026-11-11"), Some((NOON, None, 0)));
        record_tick(&mut conn, NOON + HOUR).unwrap();
        conn.execute(
            "INSERT INTO focus_sessions (id, kind, started_at, planned_min)
             VALUES ('s1', 'focus', ?1, 25)",
            [NOON + 2 * HOUR],
        )
        .unwrap();
        record_tick(&mut conn, NOON + 2 * HOUR + 60_000).unwrap();
        assert_eq!(
            log_of(&conn, "2026-11-11"),
            Some((NOON, Some(NOON + 2 * HOUR), 2))
        );
        // 02:30 the next calendar day is still the 11th; 03:00 starts the 12th.
        let late = NOON + 14 * HOUR + 30 * 60_000;
        record_tick(&mut conn, late).unwrap();
        assert_eq!(log_of(&conn, "2026-11-11").map(|log| log.2), Some(3));
        assert_eq!(log_of(&conn, "2026-11-12"), None);
        record_tick(&mut conn, NOON + 15 * HOUR).unwrap();
        assert_eq!(
            log_of(&conn, "2026-11-12"),
            Some((NOON + 15 * HOUR, None, 1))
        );
    }

    #[test]
    fn a_day_with_no_unlock_becomes_off_blank_at_the_next_first_unlock() {
        let mut conn = conn();
        // The first day ever: nothing before it is blank.
        assert!(record_unlock(&mut conn, NOON).unwrap().blank.is_empty());
        // The 12th and 13th pass without an unlock; the 14th is unlocked.
        let blank = record_unlock(&mut conn, NOON + 3 * 24 * HOUR)
            .unwrap()
            .blank;
        assert_eq!(blank, ["2026-11-12", "2026-11-13"]);
        let day = status(&conn, "2026-11-12").unwrap();
        assert_eq!(
            (day.mode.as_str(), day.reason.as_deref()),
            ("off", Some("blank"))
        );
        // Once a day: the next unlock marks nothing.
        assert!(
            record_unlock(&mut conn, NOON + 3 * 24 * HOUR + HOUR)
                .unwrap()
                .blank
                .is_empty()
        );
        // A blank mark you removed doesn't come back.
        conn.execute(
            "UPDATE day_marks SET deleted_at = 1 WHERE logical_date = '2026-11-13'",
            [],
        )
        .unwrap();
        conn.execute("DELETE FROM day_log WHERE logical_date = '2026-11-14'", [])
            .unwrap();
        assert!(
            record_unlock(&mut conn, NOON + 3 * 24 * HOUR)
                .unwrap()
                .blank
                .is_empty()
        );
    }

    #[test]
    fn the_shared_sql_matches_the_typescript_tests_fixture() {
        // daymark.test.ts runs the same files against the same rows.
        let conn = conn();
        conn.execute_batch(
            "INSERT INTO day_log (logical_date, first_unlock_at) VALUES ('2026-11-01', 0), ('2026-11-03', 0);
             INSERT INTO day_marks (logical_date, mode, created_at, updated_at) VALUES ('2026-11-04', 'light', 0, 0);
             INSERT INTO day_marks (logical_date, mode, reason, created_at, updated_at, deleted_at)
               VALUES ('2026-11-02', 'off', 'blank', 0, 0, 1);
             INSERT INTO day_marks (logical_date, mode, created_at, updated_at)
               VALUES ('2026-11-05', 'light', 1793923200000, 1793923200000);",
        )
        .unwrap();
        let mut statement = conn.prepare(BLANK_DAYS_SQL).unwrap();
        let blank: Vec<String> = statement
            .query_map(["2026-11-06"], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        // A mark set before the day is no answer (the 4th); a removed blank
        // mark (the 2nd) and one written once the day was over (the 5th) are.
        assert_eq!(blank, ["2026-11-04"]);
    }
}
