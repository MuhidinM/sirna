//! What travels between devices: one save, all of it, with its number.

use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use super::{Change, SyncError};

/// One save, applied whole or not at all.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Unit {
    /// The sender's latest migration number.
    pub schema: u32,
    pub device: String,
    /// Counts from 1 with no gaps, per device.
    pub seq: u64,
    pub changes: Vec<Change>,
}

/// This database's latest migration number.
pub fn schema(conn: &Connection) -> rusqlite::Result<u32> {
    conn.pragma_query_value(None, "user_version", |row| row.get(0))
}

/// The units waiting to be sent, oldest first, up to about `max_changes`
/// changes. A unit is never split, so one over the limit goes alone. They keep
/// waiting until `sent`.
pub fn take(conn: &Connection, max_changes: usize) -> Result<Vec<Unit>, SyncError> {
    let device: Option<String> = conn
        .prepare_cached("SELECT value FROM sync_state WHERE key = 'device'")?
        .query_row([], |row| row.get(0))
        .optional()?;
    let Some(device) = device else {
        return Ok(Vec::new());
    };
    let schema = schema(conn)?;
    let mut statement = conn.prepare_cached("SELECT unit, change FROM sync_outbox ORDER BY seq")?;
    let mut rows = statement.query([])?;
    let mut units: Vec<Unit> = Vec::new();
    let mut taken = 0;
    while let Some(row) = rows.next()? {
        let seq = row.get::<_, i64>(0)?.unsigned_abs();
        let change: Change = serde_json::from_str(&row.get::<_, String>(1)?)?;
        taken += 1;
        match units.last_mut() {
            Some(unit) if unit.seq == seq => {
                unit.changes.push(change);
                if taken > max_changes && units.len() > 1 {
                    units.pop();
                    break;
                }
            }
            Some(_) if taken > max_changes => break,
            _ => units.push(Unit {
                schema,
                device: device.clone(),
                seq,
                changes: vec![change],
            }),
        }
    }
    Ok(units)
}

/// Takes the units up to this number off the outbox.
pub fn sent(conn: &Connection, up_to_seq: u64) -> Result<(), SyncError> {
    // A number past i64 is past every unit there is.
    let up_to = i64::try_from(up_to_seq).unwrap_or(i64::MAX);
    conn.execute("DELETE FROM sync_outbox WHERE unit <= ?1", [up_to])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::enable;
    use crate::tx::{self, Op};
    use crate::{db, migrate};
    use serde_json::json;

    fn conn() -> Connection {
        let mut conn = Connection::open_in_memory().expect("open");
        db::configure(&conn).expect("pragmas");
        migrate::run(&mut conn, migrate::MIGRATIONS, 0).expect("migrate");
        conn
    }

    /// One save that adds these tasks.
    fn add(conn: &Connection, ids: &[&str]) {
        let ops: Vec<Op> = ids
            .iter()
            .map(|id| {
                serde_json::from_value(json!({
                    "op": "insert", "table": "task_items", "id": id, "values": { "title": id }
                }))
                .expect("op")
            })
            .collect();
        tx::apply_ops(conn, "user", None, &ops, 100).expect("write");
    }

    /// Each unit's number and the rows in it.
    fn shape(units: &[Unit]) -> Vec<(u64, Vec<&str>)> {
        units
            .iter()
            .map(|unit| {
                let ids = unit.changes.iter().map(|change| change.id.as_str());
                (unit.seq, ids.collect())
            })
            .collect()
    }

    #[test]
    fn takes_waiting_units_in_order_and_never_splits_one() {
        let conn = conn();
        enable(&conn, "pc").expect("enable");
        add(&conn, &["a"]);
        add(&conn, &["b", "c"]);
        add(&conn, &["d"]);
        let all = take(&conn, 10).expect("take");
        assert_eq!(
            shape(&all),
            [(1, vec!["a"]), (2, vec!["b", "c"]), (3, vec!["d"])]
        );
        assert_eq!(all[0].device, "pc");
        assert_eq!(all[0].schema, schema(&conn).expect("schema"));
        assert_eq!(shape(&take(&conn, 3).expect("take")), shape(&all[..2]));
        assert_eq!(shape(&take(&conn, 2).expect("take")), shape(&all[..1]));
        // Taking leaves them waiting, so a failed send loses nothing.
        assert_eq!(take(&conn, 10).expect("take"), all);
    }

    /// Otherwise a save bigger than the limit would block sync for good.
    #[test]
    fn a_unit_over_the_limit_goes_alone() {
        let conn = conn();
        enable(&conn, "pc").expect("enable");
        add(&conn, &["a", "b", "c"]);
        add(&conn, &["d"]);
        assert_eq!(
            shape(&take(&conn, 1).expect("take")),
            [(1, vec!["a", "b", "c"])]
        );
    }

    #[test]
    fn sent_units_go_and_later_ones_stay() {
        let conn = conn();
        enable(&conn, "pc").expect("enable");
        add(&conn, &["a"]);
        add(&conn, &["b", "c"]);
        add(&conn, &["d"]);
        sent(&conn, 2).expect("sent");
        assert_eq!(shape(&take(&conn, 10).expect("take")), [(3, vec!["d"])]);
    }

    #[test]
    fn nothing_waits_while_sync_is_off() {
        let conn = conn();
        add(&conn, &["a"]);
        assert_eq!(take(&conn, 10).expect("take"), []);
    }

    #[test]
    fn a_unit_reads_back_as_it_was_written() {
        let conn = conn();
        enable(&conn, "pc").expect("enable");
        add(&conn, &["a"]);
        let unit = take(&conn, 1).expect("take").remove(0);
        let text = serde_json::to_string(&unit).expect("write");
        assert_eq!(serde_json::from_str::<Unit>(&text).expect("read"), unit);
    }
}
