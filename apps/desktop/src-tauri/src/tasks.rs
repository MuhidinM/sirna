//! Task reads and writes the tray needs with no window open (plan §4.1).

use rusqlite::{Connection, OptionalExtension};
use serde_json::{Map, Value};

use crate::tx::{self, Op};

/// Shared with the Today screen, so the tray and the screen agree.
const TODAY_TOP_SQL: &str = include_str!("../../src/features/tasks/queries/today_top.sql");

/// Up next (T-086), shared with Today (features/tasks/upNext.ts).
const UP_NEXT_SQL: &str = include_str!("../../src/features/tasks/queries/up_next.sql");

/// Open loops (T-099), shared with the night review (features/review/loops.ts).
const OPEN_LOOPS_SQL: &str = include_str!("../../src/features/review/queries/open_loops.sql");

/// The newest capture not undone. A newer line that made nothing (`afford`,
/// `? search`) hides the Undo rather than letting it reach an older capture
/// (F38); the same rule as LAST_CAPTURE_SQL in src/capture/fix.ts.
const LAST_CAPTURE_SQL: &str = "SELECT id, body, parse_status FROM core_raw_items
     WHERE source = 'capture' AND parse_status != 'ignored'
     ORDER BY id DESC LIMIT 1";

const HOUR_MS: i64 = 60 * 60 * 1000;
const DAY_MS: i64 = 24 * HOUR_MS;
/// Africa/Addis_Ababa is UTC+3 all year; the logical day starts at 03:00 local.
const UTC_OFFSET_MS: i64 = 3 * HOUR_MS;
const DAY_START_MS: i64 = 3 * HOUR_MS;

/// The logical date (YYYY-MM-DD) and the UTC ms when that logical day began.
pub fn logical_day(now_ms: i64) -> (String, i64) {
    let shifted = now_ms + UTC_OFFSET_MS - DAY_START_MS;
    let day_index = shifted.div_euclid(DAY_MS);
    let start = day_index * DAY_MS - UTC_OFFSET_MS + DAY_START_MS;
    (civil_date(day_index), start)
}

/// Days since 1970-01-01 to a calendar date (Howard Hinnant's algorithm).
pub(crate) fn civil_date(days: i64) -> String {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}")
}

#[derive(Debug, PartialEq)]
pub struct TopTask {
    pub id: String,
    pub title: String,
    pub done: bool,
}

pub fn today_top(conn: &Connection, now_ms: i64) -> rusqlite::Result<Vec<TopTask>> {
    let (date, start) = logical_day(now_ms);
    let mut statement = conn.prepare(TODAY_TOP_SQL)?;
    let rows = statement.query_map(rusqlite::params![date, start], |row| {
        Ok(TopTask {
            id: row.get(0)?,
            title: row.get(1)?,
            done: row.get::<_, String>(2)? == "done",
        })
    })?;
    rows.collect()
}

/// A task Up next offers.
#[derive(Debug, PartialEq)]
pub struct NextTask {
    pub id: String,
    pub title: String,
    pub area_id: Option<String>,
    pub estimate_min: Option<i64>,
    /// Where the time guess came from (typed, history, ai, default), and its words.
    pub estimate_source: Option<String>,
    pub estimate_basis: Option<String>,
}

/// The first `limit` tasks in the Up next order, as Today shows them (the
/// tray's Start run and the run sheet propose from it, T-085/T-087).
pub fn up_next(conn: &Connection, now_ms: i64, limit: i64) -> rusqlite::Result<Vec<NextTask>> {
    let (date, start) = logical_day(now_ms);
    let mut statement = conn.prepare(UP_NEXT_SQL)?;
    let rows = statement.query_map(rusqlite::params![date, start, now_ms, limit], |row| {
        Ok(NextTask {
            id: row.get(0)?,
            title: row.get(1)?,
            area_id: row.get(2)?,
            estimate_min: row.get(5)?,
            estimate_source: row.get(6)?,
            estimate_basis: row.get(7)?,
        })
    })?;
    rows.collect()
}

/// How many open loops are hanging today (paused lanes, unfinished run
/// tasks, follow-ups due): the tray's "Open loops · N".
pub fn open_loops(conn: &Connection, now_ms: i64) -> rusqlite::Result<usize> {
    let (date, start) = logical_day(now_ms);
    let mut statement = conn.prepare(OPEN_LOOPS_SQL)?;
    let rows = statement.query_map(rusqlite::params![date, start, now_ms], |row| {
        row.get::<_, String>(0)
    })?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map(|ids| ids.len())
}

fn sql_error(error: rusqlite::Error) -> tx::TxError {
    tx::TxError::Sql(error.to_string())
}

/// The task's status, or None when it doesn't exist or was deleted.
fn live_status(conn: &Connection, id: &str) -> Result<Option<String>, tx::TxError> {
    match conn.query_row(
        "SELECT status FROM task_items WHERE id = ?1 AND deleted_at IS NULL",
        [id],
        |row| row.get(0),
    ) {
        Ok(status) => Ok(Some(status)),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(error) => Err(sql_error(error)),
    }
}

/// Writes the done state and its audit row in one transaction.
fn write_done(
    conn: &Connection,
    id: &str,
    done: bool,
    context: &str,
    now_ms: i64,
) -> Result<(), tx::TxError> {
    let mut values = Map::new();
    values.insert(
        "status".into(),
        Value::from(if done { "done" } else { "todo" }),
    );
    values.insert(
        "completed_at".into(),
        if done {
            Value::from(now_ms)
        } else {
            Value::Null
        },
    );
    let op = Op::Update {
        table: "task_items".into(),
        id: id.into(),
        values,
    };
    let txn = conn.unchecked_transaction().map_err(sql_error)?;
    tx::apply_ops(&txn, "user", Some(context), &[op], now_ms)?;
    txn.commit().map_err(sql_error)
}

/// Tray and Today tick box: done ↔ todo. Returns the new done state.
pub fn toggle_done(conn: &mut Connection, id: &str, now_ms: i64) -> Result<bool, tx::TxError> {
    let Some(status) = live_status(conn, id)? else {
        return Ok(false);
    };
    let done = status != "done";
    write_done(conn, id, done, "tray", now_ms)?;
    Ok(done)
}

/// A reminder's Done button: always ends up done, never reopens a task that
/// was finished elsewhere, and ignores deleted tasks.
pub fn mark_done(conn: &mut Connection, id: &str, now_ms: i64) -> Result<(), tx::TxError> {
    mark_done_in(conn, id, "reminder", now_ms)
}

/// Done, logged under `context` so it can be undone (a reminder's button, a
/// run's lane). A task already done or deleted is left as it is.
pub fn mark_done_in(
    conn: &Connection,
    id: &str,
    context: &str,
    now_ms: i64,
) -> Result<(), tx::TxError> {
    match live_status(conn, id)?.as_deref() {
        None | Some("done") => Ok(()),
        Some(_) => write_done(conn, id, true, context, now_ms),
    }
}

/// Days a follow-up moves when there is still no reply.
pub const FOLLOW_UP_AGAIN_DAYS: i64 = 3;

/// "Still waiting": moves a waiting item's follow-up to `days` after today.
/// The reminder key includes the date, so it fires again then. Returns the
/// new date, or None when the item is gone, no longer waiting, or its
/// follow-up is no longer `toast_date` (an old toast clicked after the date
/// was changed in the app must not overwrite it).
pub fn follow_up_later(
    conn: &mut Connection,
    id: &str,
    toast_date: &str,
    now_ms: i64,
    days: i64,
) -> Result<Option<String>, tx::TxError> {
    let current: Option<(String, Option<String>)> = conn
        .query_row(
            "SELECT status, follow_up_date FROM task_items WHERE id = ?1 AND deleted_at IS NULL",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(sql_error)?;
    match current {
        Some((status, Some(date))) if status == "waiting" && date == toast_date => {}
        _ => return Ok(None),
    }
    let (_, today_start) = logical_day(now_ms);
    let (date, _) = logical_day(today_start + days * DAY_MS + HOUR_MS);
    let mut values = Map::new();
    values.insert("follow_up_date".into(), Value::from(date.clone()));
    let op = Op::Update {
        table: "task_items".into(),
        id: id.into(),
        values,
    };
    let txn = conn.transaction().map_err(sql_error)?;
    tx::apply_ops(&txn, "user", Some("reminder"), &[op], now_ms)?;
    txn.commit().map_err(sql_error)?;
    Ok(Some(date))
}

pub fn last_capture(conn: &Connection) -> Option<(i64, String)> {
    conn.query_row(LAST_CAPTURE_SQL, [], |row| {
        Ok((row.get(0)?, row.get(1)?, row.get::<_, String>(2)?))
    })
    .ok()
    .filter(|(_, _, status)| status != "new" && status != "failed")
    .map(|(id, body, _)| (id, body))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{db, migrate};

    const NOON_11_NOV: i64 = 1_794_387_600_000; // 2026-11-11 12:00 in Addis Ababa

    /// Same fixture and order as src/features/tasks/upNext.test.ts.
    #[test]
    fn up_next_matches_todays_order() {
        let conn = conn();
        conn.execute_batch(include_str!(
            "../../src/features/tasks/fixtures/up_next.sql"
        ))
        .expect("fixture");
        let ids: Vec<String> = up_next(&conn, NOON_11_NOV, 50)
            .expect("up next")
            .into_iter()
            .map(|task| task.id)
            .collect();
        assert_eq!(
            ids,
            [
                "hand", "due-past", "due-tom", "pinned", "stale", "planned", "ja1", "jb1",
                "due-far", "c1", "n1", "ja2", "jb2", "old-run", "step1"
            ]
        );
        assert_eq!(up_next(&conn, NOON_11_NOV, 2).expect("two").len(), 2);
    }

    /// Same fixture and list as "open loops" in features/review/loops.test.ts (T-099).
    #[test]
    fn open_loops_match_the_night_review() {
        const NIGHT_11_NOV: i64 = 1_794_421_800_000; // 2026-11-11 21:30 in Addis Ababa
        let conn = conn();
        conn.execute_batch(include_str!(
            "../../src/features/review/fixtures/open_loops.sql"
        ))
        .expect("fixture");
        assert_eq!(open_loops(&conn, NIGHT_11_NOV).expect("loops"), 7);
        conn.execute_batch("UPDATE task_items SET status = 'done' WHERE id IN ('a', 'w1')")
            .expect("update");
        assert_eq!(open_loops(&conn, NIGHT_11_NOV).expect("loops"), 5);
    }

    /// Same fixture and order as "The Forward lead" in upNext.test.ts (T-097).
    #[test]
    fn forward_lead_matches_todays_order() {
        let conn = conn();
        conn.execute_batch(include_str!(
            "../../src/features/tasks/fixtures/forward_lead.sql"
        ))
        .expect("fixture");
        let ids: Vec<String> = up_next(&conn, NOON_11_NOV, 50)
            .expect("up next")
            .into_iter()
            .map(|task| task.id)
            .collect();
        assert_eq!(
            ids,
            [
                "f-follow",
                "interview",
                "f-kifiya",
                "f-learn",
                "n1",
                "f-prep",
                "f-safari",
                "f-later"
            ]
        );
        // The follow-up sent and the interview gone: 2 leads, so find more.
        conn.execute_batch(
            "UPDATE task_items SET status = 'done' WHERE id = 'f-follow';
             DELETE FROM task_items WHERE id = 'interview';",
        )
        .expect("update");
        assert_eq!(
            up_next(&conn, NOON_11_NOV, 1).expect("lead")[0].id,
            "f-find"
        );
    }

    /// Same fixture and counts as "Shots and bars" in forward.test.ts (T-097):
    /// the shared shots.sql reads the same in Rust.
    #[test]
    fn shots_match_the_forward_bars() {
        const SHOTS_SQL: &str = include_str!("../../src/features/forward/queries/shots.sql");
        const WEEK_START: i64 = 1_794_182_400_000; // Mon 9 Nov 2026 03:00 Addis
        let conn = conn();
        conn.execute_batch(include_str!(
            "../../src/features/forward/fixtures/shots.sql"
        ))
        .expect("fixture");
        let mut statement = conn.prepare(SHOTS_SQL).expect("prepare");
        let bars: Vec<(String, i64)> = statement
            .query_map([WEEK_START, WEEK_START + 7 * DAY_MS], |row| {
                Ok((row.get(0)?, row.get(5)?))
            })
            .expect("query")
            .collect::<Result<_, _>>()
            .expect("rows");
        assert_eq!(
            bars,
            [
                ("g-apply".to_string(), 3),
                ("g-reach".to_string(), 3),
                ("g-shots".to_string(), 5),
                ("g-learn".to_string(), 90),
                ("g-prep".to_string(), 45),
            ]
        );
    }

    fn conn() -> Connection {
        let mut conn = Connection::open_in_memory().expect("open");
        db::configure(&conn).expect("pragmas");
        migrate::run(&mut conn, migrate::MIGRATIONS, 0).expect("migrate");
        conn
    }

    fn add(conn: &Connection, id: &str, due: &str) {
        conn.execute(
            "INSERT INTO task_items (id, title, status, due_date, created_at, updated_at)
             VALUES (?1, ?1, 'todo', ?2, 0, 0)",
            [id, due],
        )
        .expect("insert");
    }

    #[test]
    fn logical_day_starts_at_three_local() {
        assert_eq!(logical_day(NOON_11_NOV).0, "2026-11-11");
        // 02:59 local on 12 Nov still belongs to 11 Nov.
        assert_eq!(
            logical_day(NOON_11_NOV + 14 * HOUR_MS + 59 * 60_000).0,
            "2026-11-11"
        );
        assert_eq!(logical_day(NOON_11_NOV + 15 * HOUR_MS).0, "2026-11-12");
        assert_eq!(logical_day(NOON_11_NOV).1, NOON_11_NOV - 9 * HOUR_MS);
    }

    #[test]
    fn civil_dates_cross_year_and_leap_days() {
        assert_eq!(civil_date(0), "1970-01-01");
        assert_eq!(civil_date(20_513), "2026-03-01");
        assert_eq!(civil_date(19_782), "2024-02-29");
    }

    #[test]
    fn tray_shows_todays_top_and_toggles_done() {
        let mut conn = conn();
        add(&conn, "a", "2026-11-11");
        add(&conn, "b", "2026-11-20");
        let top = today_top(&conn, NOON_11_NOV).expect("top");
        assert_eq!(
            top,
            vec![TopTask {
                id: "a".into(),
                title: "a".into(),
                done: false
            }]
        );

        assert!(toggle_done(&mut conn, "a", NOON_11_NOV).expect("toggle"));
        assert!(today_top(&conn, NOON_11_NOV).expect("top")[0].done);
        assert!(!toggle_done(&mut conn, "a", NOON_11_NOV).expect("toggle back"));
    }

    #[test]
    fn last_capture_skips_undone_ones() {
        let conn = conn();
        conn.execute_batch(
            "INSERT INTO core_raw_items (source, received_at, body, parse_status) VALUES
               ('capture', 1, 'lunch 120', 'parsed'),
               ('capture', 2, 'oops', 'ignored');",
        )
        .expect("seed");
        assert_eq!(last_capture(&conn), Some((1, "lunch 120".into())));
    }

    #[test]
    fn last_capture_stops_at_a_newer_line_that_made_nothing() {
        let conn = conn();
        conn.execute_batch(
            "INSERT INTO core_raw_items (source, received_at, body, parse_status) VALUES
               ('capture', 1, 'lunch 120', 'parsed'),
               ('capture', 2, 'afford 4500 shoes', 'new');",
        )
        .expect("seed");
        assert_eq!(last_capture(&conn), None);
    }

    #[test]
    fn still_waiting_moves_the_follow_up_three_days_on() {
        let mut conn = conn();
        conn.execute_batch(
            "INSERT INTO task_items (id, title, status, waiting_on, follow_up_date, created_at, updated_at) VALUES
               ('w', 'reply', 'waiting', 'recruiter', '2026-11-11', 0, 0),
               ('t', 'todo', 'todo', NULL, NULL, 0, 0);",
        )
        .expect("tasks");
        // 01:00 on 12 Nov is still the 11th's logical day: 3 days on is the 14th.
        let late = NOON_11_NOV + 13 * HOUR_MS;
        assert_eq!(
            follow_up_later(&mut conn, "w", "2026-11-11", late, FOLLOW_UP_AGAIN_DAYS)
                .expect("move"),
            Some("2026-11-14".into())
        );
        // The old toast clicked again: its date no longer matches, nothing moves.
        assert_eq!(
            follow_up_later(&mut conn, "w", "2026-11-11", late, FOLLOW_UP_AGAIN_DAYS)
                .expect("stale"),
            None
        );
        let date: String = conn
            .query_row(
                "SELECT follow_up_date FROM task_items WHERE id = 'w'",
                [],
                |r| r.get(0),
            )
            .expect("date");
        assert_eq!(date, "2026-11-14");
        // Only waiting items move; the change is in the audit log.
        assert_eq!(
            follow_up_later(&mut conn, "t", "2026-11-11", late, 3).expect("todo"),
            None
        );
        let logged: i64 = conn
            .query_row(
                "SELECT count(*) FROM core_activity WHERE entity_id = 'w' AND context = 'reminder'",
                [],
                |r| r.get(0),
            )
            .expect("log");
        assert_eq!(logged, 1);
    }

    #[test]
    fn mark_done_never_reopens_and_ignores_deleted_tasks() {
        let mut conn = conn();
        add(&conn, "a", "2026-11-11");
        mark_done(&mut conn, "a", NOON_11_NOV).expect("done");
        mark_done(&mut conn, "a", NOON_11_NOV + 1).expect("done again");
        let status: String = conn
            .query_row("SELECT status FROM task_items WHERE id = 'a'", [], |r| {
                r.get(0)
            })
            .expect("status");
        assert_eq!(status, "done");

        add(&conn, "gone", "2026-11-11");
        conn.execute("UPDATE task_items SET deleted_at = 1 WHERE id = 'gone'", [])
            .expect("delete");
        mark_done(&mut conn, "gone", NOON_11_NOV).expect("deleted is a no-op");
        let status: String = conn
            .query_row("SELECT status FROM task_items WHERE id = 'gone'", [], |r| {
                r.get(0)
            })
            .expect("status");
        assert_eq!(status, "todo");
    }
}
