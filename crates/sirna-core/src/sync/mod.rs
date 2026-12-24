//! Keeping two devices the same (docs/superpowers/specs/2026-12-16-phone-and-sync-design.md).
//!
//! Off until a phone is connected. When on, every shared write also puts its
//! changed fields in an outbox, stamped (`record`). They travel as units, one
//! per save (`unit`), and the other device merges them in (`apply`). A new
//! device starts from a copy of everything shared (`copy`).

pub mod apply;
pub mod clock;
pub mod copy;
pub mod record;
pub mod unit;

use rusqlite::Connection;

use crate::tx::TABLES;

pub use clock::Stamp;
pub use record::{Change, Kind, WHOLE_ROW};

/// Why sync could not go on. What is wrong with one unit is not an error: the
/// unit is held.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SyncError {
    Off,
    Sql(String),
    Json(String),
    /// A first copy from a newer Sirna: update this device first.
    NewerVersion,
    /// A first copy would replace changes of this device that it doesn't have.
    OwnChanges,
    /// A first copy that can't be used, and why.
    BadCopy(String),
}

impl std::fmt::Display for SyncError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Off => write!(f, "sync is off"),
            Self::Sql(message) => write!(f, "database error: {message}"),
            Self::Json(message) => write!(f, "unreadable sync data: {message}"),
            Self::NewerVersion => write!(f, "the copy is from a newer Sirna"),
            Self::OwnChanges => write!(f, "this device has changes of its own"),
            Self::BadCopy(why) => write!(f, "the copy can't be used: {why}"),
        }
    }
}

impl std::error::Error for SyncError {}

impl From<rusqlite::Error> for SyncError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Sql(error.to_string())
    }
}

impl From<serde_json::Error> for SyncError {
    fn from(error: serde_json::Error) -> Self {
        Self::Json(error.to_string())
    }
}

/// Calendar events come from the PC's own feed, and kits open Windows programs.
const LOCAL_TABLES: &[&str] = &["cal_occurrences", "focus_kits"];

/// Settings belong to one device unless listed here.
const SHARED_SETTINGS: &[&str] = &[
    "money.rates",
    "capture.clock_style",
    "ai.strict",
    "body.plan",
];

/// Turns sync on, with this device's id. A device that already has one keeps
/// it: its units and stamps are known under that id. `before_sync` is the last
/// activity from before, which was never put in the outbox.
pub fn enable(conn: &Connection, device: &str) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO sync_state (key, value) VALUES
           ('device', ?1), ('before_sync', (SELECT COALESCE(MAX(id), 0) FROM core_activity))
         ON CONFLICT (key) DO NOTHING",
        [device],
    )?;
    Ok(())
}

pub fn is_on(conn: &Connection) -> bool {
    check_on(conn).unwrap_or(false)
}

/// As `is_on`, but a failed read is an error: a write must not go through
/// unrecorded because of one.
fn check_on(conn: &Connection) -> rusqlite::Result<bool> {
    conn.prepare_cached("SELECT EXISTS (SELECT 1 FROM sync_state WHERE key = 'device')")?
        .query_row([], |row| row.get(0))
}

/// Whether this row belongs on both devices.
pub fn is_shared(table: &str, id: &str) -> bool {
    if table == "core_settings" {
        return SHARED_SETTINGS.contains(&id);
    }
    !LOCAL_TABLES.contains(&table) && TABLES.iter().any(|spec| spec.name == table)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{db, migrate};

    fn conn() -> Connection {
        let mut conn = Connection::open_in_memory().expect("open");
        db::configure(&conn).expect("pragmas");
        migrate::run(&mut conn, migrate::MIGRATIONS, 0).expect("migrate");
        conn
    }

    #[test]
    fn is_off_until_enabled() {
        let conn = conn();
        assert!(!is_on(&conn));
        enable(&conn, "pc").expect("enable");
        assert!(is_on(&conn));
    }

    /// Its unit numbers and stamps are known under the first name.
    #[test]
    fn a_device_keeps_its_first_name() {
        let conn = conn();
        enable(&conn, "pc").expect("enable");
        enable(&conn, "other").expect("again");
        let stamp = clock::next(&conn, 1).expect("next");
        assert!(stamp.as_str().ends_with("-pc"));
    }

    #[test]
    fn a_device_needs_a_name() {
        let conn = conn();
        assert!(enable(&conn, "").is_err());
        assert!(!is_on(&conn));
    }

    #[test]
    fn shares_the_write_path_tables_but_the_pcs_own_and_only_named_settings() {
        for table in ["task_items", "money_txns", "body_foods", "day_reviews"] {
            assert!(is_shared(table, "x"), "{table}");
        }
        for table in ["cal_occurrences", "focus_kits", "focus_sessions", "nope"] {
            assert!(!is_shared(table, "x"), "{table}");
        }
        for key in [
            "money.rates",
            "capture.clock_style",
            "ai.strict",
            "body.plan",
        ] {
            assert!(is_shared("core_settings", key), "{key}");
        }
        for key in ["ui.theme", "widget.enabled", "ai.daily_cap"] {
            assert!(!is_shared("core_settings", key), "{key}");
        }
    }
}
