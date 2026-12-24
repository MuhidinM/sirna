//! The stamp on every synced change: device time that never goes back and is
//! always ahead of anything already seen, so a wrong clock can't reorder
//! changes.

use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

/// `{ms:013}-{count:04x}-{device}`, compared as text. The count orders stamps
/// made in the same millisecond, the device id those made on both devices.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct Stamp(String);

impl Stamp {
    fn new(ms: i64, count: u16, device: &str) -> Self {
        Self(format!("{ms:013}-{count:04x}-{device}"))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    fn time(&self) -> (i64, u16) {
        parse(&self.0).expect("a stamp is checked when made")
    }
}

impl TryFrom<String> for Stamp {
    type Error = String;

    /// Text of another shape would not sort by time, so it is refused.
    fn try_from(text: String) -> Result<Self, String> {
        match parse(&text) {
            Some(_) => Ok(Self(text)),
            None => Err(format!("not a sync stamp: {text}")),
        }
    }
}

impl From<Stamp> for String {
    fn from(stamp: Stamp) -> Self {
        stamp.0
    }
}

fn parse(text: &str) -> Option<(i64, u16)> {
    let mut parts = text.splitn(3, '-');
    let (ms, count, device) = (parts.next()?, parts.next()?, parts.next()?);
    let digits = ms.len() == 13 && ms.bytes().all(|byte| byte.is_ascii_digit());
    let hex = count.len() == 4
        && count
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'));
    if !digits || !hex || device.is_empty() {
        return None;
    }
    Some((ms.parse().ok()?, u16::from_str_radix(count, 16).ok()?))
}

/// The stamp for a change made now. Needs sync to be on.
pub fn next(conn: &Connection, now_ms: i64) -> rusqlite::Result<Stamp> {
    let device: String = conn
        .prepare_cached("SELECT value FROM sync_state WHERE key = 'device'")?
        .query_row([], |row| row.get(0))?;
    let now = now_ms.max(0);
    let (ms, count) = match last(conn)? {
        Some((ms, count)) if ms >= now => match count.checked_add(1) {
            Some(count) => (ms, count),
            None => (ms + 1, 0),
        },
        _ => (now, 0),
    };
    let stamp = Stamp::new(ms, count, &device);
    save(conn, &stamp)?;
    Ok(stamp)
}

/// Moves the clock up to a stamp from the other device, if that is ahead.
pub fn observe(conn: &Connection, stamp: &Stamp) -> rusqlite::Result<()> {
    if last(conn)?.is_none_or(|last| stamp.time() > last) {
        save(conn, stamp)?;
    }
    Ok(())
}

fn last(conn: &Connection) -> rusqlite::Result<Option<(i64, u16)>> {
    let text: Option<String> = conn
        .prepare_cached("SELECT value FROM sync_state WHERE key = 'clock'")?
        .query_row([], |row| row.get(0))
        .optional()?;
    Ok(text.as_deref().and_then(parse))
}

fn save(conn: &Connection, stamp: &Stamp) -> rusqlite::Result<()> {
    conn.prepare_cached(
        "INSERT INTO sync_state (key, value) VALUES ('clock', ?1)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    )?
    .execute([stamp.as_str()])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::enable;
    use crate::{db, migrate};

    fn conn() -> Connection {
        let mut conn = Connection::open_in_memory().expect("open");
        db::configure(&conn).expect("pragmas");
        migrate::run(&mut conn, migrate::MIGRATIONS, 0).expect("migrate");
        enable(&conn, "pc").expect("enable");
        conn
    }

    #[test]
    fn a_stamp_is_time_count_and_device() {
        let conn = conn();
        let stamp = next(&conn, 1_800_000_000_000).expect("next");
        assert_eq!(stamp.as_str(), "1800000000000-0000-pc");
    }

    #[test]
    fn never_goes_back() {
        let conn = conn();
        let first = next(&conn, 2000).expect("first");
        let second = next(&conn, 1000).expect("second");
        assert!(second > first, "{second:?} after {first:?}");
    }

    #[test]
    fn goes_ahead_of_what_it_has_seen() {
        let conn = conn();
        let now = 1_800_000_000_000;
        next(&conn, now).expect("own");
        let seen = Stamp::try_from(format!("{:013}-0007-phone", now + 3 * 3_600_000)).expect("ok");
        observe(&conn, &seen).expect("observe");
        let after = next(&conn, now + 1).expect("next");
        assert!(after > seen, "{after:?} after {seen:?}");
    }

    #[test]
    fn seeing_an_older_stamp_changes_nothing() {
        let conn = conn();
        let own = next(&conn, 5000).expect("own");
        let old = Stamp::try_from("0000000000100-0000-phone".to_string()).expect("ok");
        observe(&conn, &old).expect("observe");
        assert!(next(&conn, 100).expect("next") > own);
    }

    #[test]
    fn sorts_past_count_15() {
        let conn = conn();
        let made: Vec<Stamp> = (0..20).map(|_| next(&conn, 1000).expect("next")).collect();
        let mut sorted = made.clone();
        sorted.sort();
        sorted.dedup();
        assert_eq!(sorted, made);
    }

    #[test]
    fn a_full_count_moves_to_the_next_millisecond() {
        let conn = conn();
        let full = Stamp::try_from("0000000001000-ffff-phone".to_string()).expect("ok");
        observe(&conn, &full).expect("observe");
        let after = next(&conn, 1000).expect("next");
        assert_eq!(after.as_str(), "0000000001001-0000-pc");
        assert!(after > full);
    }

    /// Stamps are compared as text, so one of another shape would sort wrongly.
    #[test]
    fn refuses_a_stamp_of_another_shape() {
        for odd in [
            "",
            "1000-0000-pc",
            "0000000001000-000F-pc",
            "0000000001000-00000-pc",
            "+000000001000-0000-pc",
            "0000000001000-0000-",
            "0000000001000-0000",
        ] {
            assert!(Stamp::try_from(odd.to_string()).is_err(), "{odd}");
        }
        // A device id may hold dashes itself.
        assert!(Stamp::try_from("0000000001000-0000-a-b".to_string()).is_ok());
    }
}
