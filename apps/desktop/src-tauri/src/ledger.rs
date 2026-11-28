//! The week ledger (T-095): which day each open task is on. The packer runs
//! in TypeScript (`features/plan/ledger.ts`); this only stores its result.
//! `ledger_slots` is derived, so it is replaced whole in one transaction and
//! never written to `core_activity` or undo.

use rusqlite::{Connection, params};
use serde::Deserialize;

/// One task's minutes on one logical day.
#[derive(Debug, Deserialize)]
pub struct Slot {
    pub task_id: String,
    pub logical_date: String,
    pub minutes: i64,
    pub ink: bool,
}

/// True for a local YYYY-MM-DD date.
fn is_date(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() == 10
        && bytes.iter().enumerate().all(|(i, b)| match i {
            4 | 7 => *b == b'-',
            _ => b.is_ascii_digit(),
        })
}

/// Deletes every slot and writes `slots`, stamped `now`, in one transaction.
/// A bad row (no task, a malformed date, no minutes) fails the whole write,
/// so the ledger is never half replaced. Returns how many rows were written.
pub fn replace(conn: &mut Connection, slots: &[Slot], now: i64) -> rusqlite::Result<usize> {
    for slot in slots {
        if slot.task_id.is_empty() || !is_date(&slot.logical_date) || slot.minutes <= 0 {
            return Err(rusqlite::Error::InvalidParameterName(format!(
                "bad ledger slot: {} {} {}",
                slot.task_id, slot.logical_date, slot.minutes
            )));
        }
    }
    let txn = conn.transaction()?;
    txn.execute("DELETE FROM ledger_slots", [])?;
    {
        let mut insert = txn.prepare(
            "INSERT INTO ledger_slots (task_id, logical_date, minutes, ink, computed_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
        )?;
        for slot in slots {
            insert.execute(params![
                slot.task_id,
                slot.logical_date,
                slot.minutes,
                i64::from(slot.ink),
                now
            ])?;
        }
    }
    txn.commit()?;
    Ok(slots.len())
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

    fn slot(task: &str, date: &str, minutes: i64, ink: bool) -> Slot {
        Slot {
            task_id: task.into(),
            logical_date: date.into(),
            minutes,
            ink,
        }
    }

    fn rows(conn: &Connection) -> Vec<(String, String, i64, i64, i64)> {
        let mut statement = conn
            .prepare(
                "SELECT task_id, logical_date, minutes, ink, computed_at FROM ledger_slots
                 ORDER BY logical_date, task_id",
            )
            .expect("prepare");
        statement
            .query_map([], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            })
            .expect("query")
            .collect::<Result<_, _>>()
            .expect("rows")
    }

    #[test]
    fn replaces_every_slot_without_logging() {
        let mut conn = conn();
        replace(
            &mut conn,
            &[
                slot("a", "2026-11-28", 60, true),
                slot("b", "2026-12-01", 30, false),
            ],
            100,
        )
        .expect("first");
        let written =
            replace(&mut conn, &[slot("c", "2026-11-29", 45, true)], 200).expect("second");
        assert_eq!(written, 1);
        assert_eq!(
            rows(&conn),
            vec![("c".into(), "2026-11-29".into(), 45, 1, 200)]
        );
        let logged: i64 = conn
            .query_row("SELECT count(*) FROM core_activity", [], |row| row.get(0))
            .expect("count");
        assert_eq!(logged, 0, "derived rows are never in the undo log");
    }

    #[test]
    fn a_bad_row_leaves_the_old_ledger() {
        let mut conn = conn();
        replace(&mut conn, &[slot("a", "2026-11-28", 60, true)], 100).expect("first");
        assert!(
            replace(
                &mut conn,
                &[
                    slot("b", "2026-11-29", 30, false),
                    slot("c", "Tue", 30, false)
                ],
                200
            )
            .is_err()
        );
        assert!(replace(&mut conn, &[slot("b", "2026-11-29", 0, false)], 200).is_err());
        assert_eq!(
            rows(&conn),
            vec![("a".into(), "2026-11-28".into(), 60, 1, 100)]
        );
    }

    #[test]
    fn an_empty_list_clears_it() {
        let mut conn = conn();
        replace(&mut conn, &[slot("a", "2026-11-28", 60, true)], 100).expect("first");
        replace(&mut conn, &[], 200).expect("clear");
        assert!(rows(&conn).is_empty());
    }
}
