//! Applies another device's units.
//!
//! Why two devices end up the same, whichever order their units cross in:
//!
//! - Every shared field (or whole row, for tables that really lose rows) keeps
//!   the stamp of the change it holds. A change is written only over an older
//!   stamp or none, and its stamp is stored with it, so what is left is the
//!   change with the largest stamp. That doesn't depend on the order.
//! - No two changes share a stamp: the clock never repeats and the device id
//!   is part of it. A local change is stamped after everything seen here, so it
//!   always wins where it is made, as it will on the other device.
//! - A new row sends and stamps all its fields, empty ones and the deleted mark
//!   too. The other device may have made, changed or deleted a row with the same
//!   id before it, and none of that may win over the later row. An upsert
//!   sends all it sets and that the row is there, even what was so already, so
//!   no older edit or delete takes what it set.
//! - A whole row replaces the one here. A column it doesn't have, because the
//!   sender's table doesn't yet, goes to its default, as it will there.
//! - Values are stored exactly as sent. Triggers are off, because what one does
//!   depends on the row it finds, and the sender's has already run.
//! - A unit that can't go in changes nothing but `sync_held`, and going in late
//!   gives the same result as going in on time, by the first rule.
//!
//! So the devices differ only while a unit is held. The one kind of unit that
//! waiting alone doesn't free is a new row or an edit that claims a unique value
//! taken here (a category name, or a day block's day, start and title). It stays
//! held, and shown, with any that build on it, until the row here is changed.

use rusqlite::config::DbConfig;
use rusqlite::types::Value as SqlValue;
use rusqlite::{Connection, ErrorCode, OptionalExtension, params, params_from_iter};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::unit::{Unit, schema};
use super::{Change, Kind, Stamp, SyncError, WHOLE_ROW, clock, record};
use crate::sync::record::Recorder;
use crate::tx::{self, TableSpec, TxError};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    Applied,
    AlreadySeen,
    /// An earlier unit is missing: send from this one.
    Gap {
        expected: u64,
    },
    /// Kept in `sync_held` for `retry_held`, and counted as seen.
    Held {
        reason: HeldReason,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HeldReason {
    /// Made by a newer Sirna: goes in after an update.
    NewerVersion,
    /// It changes a row this device doesn't have yet.
    MissingRow,
    Rejected(String),
}

/// Why a unit stopped halfway: it is at fault, or the database is.
enum Stop {
    Held(HeldReason),
    Failed(SyncError),
}

impl From<rusqlite::Error> for Stop {
    fn from(error: rusqlite::Error) -> Self {
        match error.sqlite_error_code() {
            Some(ErrorCode::ConstraintViolation) => rejected(error.to_string()),
            _ => Self::Failed(error.into()),
        }
    }
}

impl From<TxError> for Stop {
    fn from(error: TxError) -> Self {
        match error {
            TxError::Sql(message) => Self::Failed(SyncError::Sql(message)),
            other => rejected(other.to_string()),
        }
    }
}

fn rejected(why: String) -> Stop {
    Stop::Held(HeldReason::Rejected(why))
}

/// Takes in the next unit from its device. An error means nothing happened
/// and the same unit can be tried again.
pub fn apply(conn: &Connection, unit: &Unit, now_ms: i64) -> Result<Outcome, SyncError> {
    if !super::check_on(conn)? {
        return Err(SyncError::Off);
    }
    savepoint(conn, "sync_apply", || {
        let last: Option<i64> = conn
            .prepare_cached("SELECT last_seq FROM sync_seen WHERE device = ?1")?
            .query_row([&unit.device], |row| row.get(0))
            .optional()?;
        let expected = last.unwrap_or(0) + 1;
        let seq = i64::try_from(unit.seq).unwrap_or(i64::MAX);
        if seq < expected {
            return Ok(Outcome::AlreadySeen);
        }
        if seq > expected {
            return Ok(Outcome::Gap {
                expected: expected.unsigned_abs(),
            });
        }
        // Held or not: what is done here from now on comes after it.
        for change in &unit.changes {
            clock::observe(conn, &change.stamp)?;
        }
        let outcome = match merge(conn, unit, now_ms)? {
            None => Outcome::Applied,
            Some(reason) => {
                conn.execute(
                    "INSERT INTO sync_held (device, seq, unit_json, reason) VALUES (?1, ?2, ?3, ?4)",
                    params![
                        unit.device,
                        seq,
                        serde_json::to_string(unit)?,
                        serde_json::to_string(&reason)?
                    ],
                )?;
                Outcome::Held { reason }
            }
        };
        conn.execute(
            "INSERT INTO sync_seen (device, last_seq) VALUES (?1, ?2)
             ON CONFLICT (device) DO UPDATE SET last_seq = excluded.last_seq",
            params![unit.device, seq],
        )?;
        Ok(outcome)
    })
}

/// Applies the held units that can go in now, oldest first, and returns how
/// many did. One can free another, so it goes on until none does.
pub fn retry_held(conn: &Connection, now_ms: i64) -> Result<usize, SyncError> {
    if !super::check_on(conn)? {
        return Err(SyncError::Off);
    }
    savepoint(conn, "sync_retry", || {
        let mut applied = 0;
        loop {
            let held: Vec<(String, i64, String)> = conn
                .prepare_cached(
                    "SELECT device, seq, unit_json FROM sync_held ORDER BY device, seq",
                )?
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
                .collect::<Result<_, _>>()?;
            let before = applied;
            for (device, seq, unit) in held {
                match merge(conn, &serde_json::from_str(&unit)?, now_ms)? {
                    None => {
                        conn.execute(
                            "DELETE FROM sync_held WHERE device = ?1 AND seq = ?2",
                            params![device, seq],
                        )?;
                        applied += 1;
                    }
                    Some(reason) => {
                        conn.execute(
                            "UPDATE sync_held SET reason = ?3 WHERE device = ?1 AND seq = ?2",
                            params![device, seq, serde_json::to_string(&reason)?],
                        )?;
                    }
                }
            }
            if applied == before {
                return Ok(applied);
            }
        }
    })
}

/// Merges the whole unit, or changes nothing and says why.
fn merge(conn: &Connection, unit: &Unit, now_ms: i64) -> Result<Option<HeldReason>, SyncError> {
    if unit.schema > schema(conn)? {
        return Ok(Some(HeldReason::NewerVersion));
    }
    let _quiet = TriggersOff::start(conn)?;
    let merged = savepoint(conn, "sync_unit", || {
        let actor = format!("sync:{}", unit.device);
        let mut writer = Writer {
            conn,
            recorder: Recorder::start(conn, &actor)?,
            context: format!("{actor}:{}", unit.seq),
            actor,
            now_ms,
        };
        unit.changes
            .iter()
            .try_for_each(|change| writer.merge(change))
    });
    match merged {
        Ok(()) => Ok(None),
        Err(Stop::Held(reason)) => Ok(Some(reason)),
        Err(Stop::Failed(error)) => Err(error),
    }
}

/// Writes one unit's changes, each logged like any other write.
struct Writer<'a> {
    conn: &'a Connection,
    recorder: Recorder,
    actor: String,
    context: String,
    now_ms: i64,
}

impl Writer<'_> {
    fn merge(&mut self, change: &Change) -> Result<(), Stop> {
        let id = change.id.as_str();
        if !super::is_shared(&change.table, id) {
            return Err(rejected(format!("not shared: {} {id}", change.table)));
        }
        let spec = tx::spec(&change.table)?;
        if (change.kind == Kind::Fields) != spec.soft_delete {
            return Err(rejected(format!("wrong kind of change for {}", spec.name)));
        }
        let before = tx::row_json(self.conn, spec, id)?;
        let before = before.as_ref();

        let mut newer: Vec<(&'static str, &Value)> = Vec::new();
        if spec.soft_delete {
            // Only a change that makes a row has this.
            if before.is_none() && !change.values.contains_key("created_at") {
                return Err(Stop::Held(HeldReason::MissingRow));
            }
            for (name, value) in &change.values {
                let column = known_column(spec, name)?;
                if self.is_newer(spec, id, column, &change.stamp)? {
                    record::save_stamp(self.conn, spec.name, id, column, &change.stamp)?;
                    newer.push((column, value));
                }
            }
        } else {
            if !self.is_newer(spec, id, WHOLE_ROW, &change.stamp)? {
                return Ok(());
            }
            record::save_stamp(self.conn, spec.name, id, WHOLE_ROW, &change.stamp)?;
            if change.kind == Kind::Removed {
                return self.remove(spec, id, before);
            }
            for (name, value) in &change.values {
                newer.push((known_column(spec, name)?, value));
            }
        }
        self.write(spec, id, before, &newer)
    }

    fn is_newer(
        &self,
        spec: &TableSpec,
        id: &str,
        column: &str,
        stamp: &Stamp,
    ) -> rusqlite::Result<bool> {
        let stored: Option<String> = self
            .conn
            .prepare_cached(
                "SELECT stamp FROM sync_stamps
                 WHERE table_name = ?1 AND row_id = ?2 AND column_name = ?3",
            )?
            .query_row([spec.name, id, column], |row| row.get(0))
            .optional()?;
        Ok(stored.is_none_or(|stored| stamp.as_str() > stored.as_str()))
    }

    /// Makes the row, or sets the values that differ in it. A whole row is
    /// always made anew, so the database fills in columns it doesn't have.
    fn write(
        &mut self,
        spec: &TableSpec,
        id: &str,
        before: Option<&Value>,
        values: &[(&'static str, &Value)],
    ) -> Result<(), Stop> {
        let old = before.filter(|_| spec.soft_delete);
        let mut names = Vec::new();
        let mut sql_values = Vec::new();
        for (name, value) in values {
            if old.is_none_or(|row| row[*name] != **value) {
                names.push(*name);
                sql_values.push(tx::to_sql(name, value)?);
            }
        }
        if old.is_some() && names.is_empty() {
            return Ok(());
        }
        if before.is_some() && old.is_none() {
            self.delete_row(spec, id)?;
        }
        names.push("updated_at");
        sql_values.push(SqlValue::Integer(self.now_ms));
        names.push(spec.id_column);
        sql_values.push(SqlValue::Text(id.to_string()));
        let marks: Vec<String> = (1..=names.len()).map(|n| format!("?{n}")).collect();
        let sql = if old.is_none() {
            format!(
                "INSERT INTO {} ({}) VALUES ({})",
                spec.name,
                names.join(", "),
                marks.join(", ")
            )
        } else {
            // The id is last, and stays what it is.
            format!(
                "UPDATE {} SET ({}) = ({}) WHERE {} = ?{}",
                spec.name,
                names.join(", "),
                marks.join(", "),
                spec.id_column,
                names.len()
            )
        };
        self.conn.execute(&sql, params_from_iter(sql_values))?;
        let deleted = before.is_some()
            && values
                .iter()
                .any(|(name, value)| *name == "deleted_at" && !value.is_null());
        let action = match before {
            None => "insert",
            Some(_) if deleted => "delete",
            Some(_) => "update",
        };
        self.log(spec, id, action, before)
    }

    fn remove(&mut self, spec: &TableSpec, id: &str, before: Option<&Value>) -> Result<(), Stop> {
        if before.is_none() {
            return Ok(());
        }
        self.delete_row(spec, id)?;
        self.log(spec, id, "delete", before)
    }

    fn delete_row(&self, spec: &TableSpec, id: &str) -> rusqlite::Result<()> {
        let sql = format!("DELETE FROM {} WHERE {} = ?1", spec.name, spec.id_column);
        self.conn.execute(&sql, [id])?;
        Ok(())
    }

    fn log(
        &mut self,
        spec: &TableSpec,
        id: &str,
        action: &str,
        before: Option<&Value>,
    ) -> Result<(), Stop> {
        let after = tx::row_json(self.conn, spec, id)?;
        tx::log_activity(
            self.conn,
            &mut self.recorder,
            self.now_ms,
            &self.actor,
            Some(&self.context),
            spec,
            id,
            action,
            before,
            after.as_ref(),
        )?;
        Ok(())
    }
}

fn known_column(spec: &TableSpec, name: &str) -> Result<&'static str, Stop> {
    shared_column(spec, name).ok_or_else(|| rejected(format!("no column {}.{name}", spec.name)))
}

/// The column as a constant, never the other device's text: it goes in the SQL.
pub(super) fn shared_column(spec: &TableSpec, name: &str) -> Option<&'static str> {
    let stamped = [
        ("created_at", spec.has_created_at),
        ("deleted_at", spec.soft_delete),
        ("user_edited_at", spec.has_user_edited_at),
    ];
    spec.columns
        .iter()
        .copied()
        .chain(
            stamped
                .into_iter()
                .filter(|(_, has)| *has)
                .map(|(name, _)| name),
        )
        .find(|column| *column == name)
}

/// Keeps triggers off while it lives.
pub(super) struct TriggersOff<'a> {
    conn: &'a Connection,
    before: bool,
}

impl<'a> TriggersOff<'a> {
    pub(super) fn start(conn: &'a Connection) -> rusqlite::Result<Self> {
        let before = conn.db_config(DbConfig::SQLITE_DBCONFIG_ENABLE_TRIGGER)?;
        conn.set_db_config(DbConfig::SQLITE_DBCONFIG_ENABLE_TRIGGER, false)?;
        Ok(Self { conn, before })
    }
}

impl Drop for TriggersOff<'_> {
    fn drop(&mut self) {
        // It only sets a flag on the open connection, so it can't really fail.
        let on = DbConfig::SQLITE_DBCONFIG_ENABLE_TRIGGER;
        if let Err(error) = self.conn.set_db_config(on, self.before) {
            log::error!("sync: could not turn triggers back on: {error}");
        }
    }
}

/// Runs `work` whole or not at all, inside a transaction or on its own.
pub(super) fn savepoint<T, E: From<rusqlite::Error>>(
    conn: &Connection,
    name: &str,
    work: impl FnOnce() -> Result<T, E>,
) -> Result<T, E> {
    conn.execute_batch(&format!("SAVEPOINT {name}"))?;
    let done = work().and_then(|value| {
        conn.execute_batch(&format!("RELEASE {name}"))?;
        Ok(value)
    });
    if done.is_err() {
        // After a full disk SQLite may have rolled everything back already, and
        // then this fails. The first error is the one worth reporting.
        let _ = conn.execute_batch(&format!("ROLLBACK TO {name}; RELEASE {name}"));
    }
    done
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::{Change, enable, unit};
    use crate::tx::{Op, TABLES, apply_ops, undo_context};
    use crate::{db, migrate};
    use serde_json::json;

    fn device(name: &str) -> Connection {
        let mut conn = Connection::open_in_memory().expect("open");
        db::configure(&conn).expect("pragmas");
        migrate::run(&mut conn, migrate::MIGRATIONS, 0).expect("migrate");
        enable(&conn, name).expect("enable");
        conn
    }

    fn pair() -> (Connection, Connection) {
        (device("a"), device("b"))
    }

    fn write(conn: &Connection, context: &str, ops: Value, at: i64) {
        let ops: Vec<Op> = serde_json::from_value(ops).expect("ops");
        apply_ops(conn, "user", Some(context), &ops, at).expect("write");
    }

    fn insert(table: &str, id: &str, values: Value) -> Value {
        json!({ "op": "insert", "table": table, "id": id, "values": values })
    }

    fn update(table: &str, id: &str, values: Value) -> Value {
        json!({ "op": "update", "table": table, "id": id, "values": values })
    }

    fn delete(table: &str, id: &str) -> Value {
        json!({ "op": "delete", "table": table, "id": id })
    }

    /// What is waiting, taken off the outbox.
    fn take(conn: &Connection) -> Vec<Unit> {
        let units = unit::take(conn, 1000).expect("take");
        if let Some(last) = units.last() {
            unit::sent(conn, last.seq).expect("sent");
        }
        units
    }

    fn deliver(to: &Connection, units: &[Unit], at: i64) {
        for unit in units {
            assert_eq!(apply(to, unit, at).expect("apply"), Outcome::Applied);
        }
    }

    /// Both send what they have, neither having seen the other's.
    fn exchange(a: &Connection, b: &Connection, at: i64) {
        let (from_a, from_b) = (take(a), take(b));
        deliver(b, &from_a, at);
        deliver(a, &from_b, at);
    }

    /// Two devices that both have task t1, titled "A".
    fn pair_with_task() -> (Connection, Connection) {
        let (a, b) = pair();
        write(
            &a,
            "make",
            json!([insert("task_items", "t1", json!({ "title": "A" }))]),
            100,
        );
        exchange(&a, &b, 100);
        (a, b)
    }

    fn row(conn: &Connection, table: &str, id: &str) -> Option<Value> {
        let mut row = tx::row_json(conn, tx::spec(table).expect("spec"), id).expect("read")?;
        // The one column that is each device's own.
        row.as_object_mut().expect("object").remove("updated_at");
        Some(row)
    }

    /// The row, which must be the same on both.
    fn same(a: &Connection, b: &Connection, table: &str, id: &str) -> Option<Value> {
        let ours = row(a, table, id);
        assert_eq!(ours, row(b, table, id));
        ours
    }

    fn task(a: &Connection, b: &Connection) -> Value {
        same(a, b, "task_items", "t1").expect("t1")
    }

    fn count(conn: &Connection, sql: &str) -> i64 {
        conn.query_row(sql, [], |row| row.get(0)).expect("count")
    }

    fn stamps(conn: &Connection) -> Vec<(String, String, String, String)> {
        conn.prepare("SELECT * FROM sync_stamps ORDER BY 1, 2, 3")
            .expect("prepare")
            .query_map([], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
            })
            .expect("query")
            .collect::<Result<_, _>>()
            .expect("rows")
    }

    #[test]
    fn different_fields_both_stay() {
        let (a, b) = pair_with_task();
        write(
            &a,
            "x",
            json!([update("task_items", "t1", json!({ "title": "B" }))]),
            200,
        );
        write(
            &b,
            "y",
            json!([update("task_items", "t1", json!({ "estimate_min": 30 }))]),
            300,
        );
        exchange(&a, &b, 400);
        let task = task(&a, &b);
        assert_eq!(task["title"], "B");
        assert_eq!(task["estimate_min"], 30);
        assert_eq!(stamps(&a), stamps(&b));
    }

    #[test]
    fn the_later_change_to_one_field_wins_on_both() {
        for (at_a, at_b, wins) in [(200, 300, "from b"), (300, 200, "from a")] {
            for a_first in [true, false] {
                let (a, b) = pair_with_task();
                let title =
                    |text: &str| json!([update("task_items", "t1", json!({ "title": text }))]);
                write(&a, "x", title("from a"), at_a);
                write(&b, "y", title("from b"), at_b);
                let (from_a, from_b) = (take(&a), take(&b));
                if a_first {
                    deliver(&b, &from_a, 400);
                    deliver(&a, &from_b, 400);
                } else {
                    deliver(&a, &from_b, 400);
                    deliver(&b, &from_a, 400);
                }
                assert_eq!(task(&a, &b)["title"], wins);
                // The older change must not leave its stamp on the newer value.
                assert_eq!(stamps(&a), stamps(&b));
            }
        }
    }

    /// Same time and same count: only the device id tells the stamps apart.
    /// Without it each would keep its own value for good.
    #[test]
    fn a_tie_in_time_goes_the_same_way_on_both() {
        let (a, b) = pair_with_task();
        let title = |text: &str| json!([update("task_items", "t1", json!({ "title": text }))]);
        write(&a, "x", title("from a"), 200);
        write(&b, "y", title("from b"), 200);
        let stamp = |conn: &Connection| {
            let all = stamps(conn).into_iter();
            all.map(|row| row.3).max().expect("a stamp")
        };
        assert_eq!(stamp(&a), "0000000000200-0000-a");
        assert_eq!(stamp(&b), "0000000000200-0000-b");
        exchange(&a, &b, 400);
        assert_eq!(task(&a, &b)["title"], "from b");
        assert_eq!(stamps(&a), stamps(&b));
    }

    /// Or the two would disagree on which later change is newer.
    #[test]
    fn the_same_value_set_later_still_moves_the_stamp() {
        let (a, b) = pair_with_task();
        let title = || json!([update("task_items", "t1", json!({ "title": "B" }))]);
        write(&a, "x", title(), 200);
        write(&b, "y", title(), 300);
        exchange(&a, &b, 400);
        assert_eq!(task(&a, &b)["title"], "B");
        assert_eq!(stamps(&a), stamps(&b));
    }

    fn entry(amount: i64, category: &str) -> Value {
        json!({
            "occurred_at": 1, "local_date": "2026-11-12", "amount_minor": amount,
            "description": "Move", "category_id": category, "transfer_id": "m"
        })
    }

    #[test]
    fn a_transfer_arrives_whole_or_not_at_all() {
        let (a, b) = pair();
        write(
            &a,
            "move",
            json!([
                insert("money_txns", "out", entry(-100, "cat_other")),
                insert("money_txns", "in", entry(100, "cat_other")),
            ]),
            100,
        );
        let mut units = take(&a);
        units[0].changes[1]
            .values
            .insert("category_id".into(), json!("nowhere"));
        let outcome = apply(&b, &units[0], 200).expect("apply");
        assert!(
            matches!(&outcome, Outcome::Held { reason: HeldReason::Rejected(why) } if why.contains("FOREIGN KEY")),
            "{outcome:?}"
        );
        assert_eq!(row(&b, "money_txns", "out"), None);
        assert_eq!(row(&b, "money_txns", "in"), None);
        assert_eq!(stamps(&b), []);
        assert_eq!(count(&b, "SELECT count(*) FROM core_activity"), 0);
        // It counts as seen, and is kept with its reason.
        assert_eq!(apply(&b, &units[0], 300), Ok(Outcome::AlreadySeen));
        assert_eq!(
            count(
                &b,
                "SELECT count(*) FROM sync_held WHERE reason LIKE '%FOREIGN KEY%'"
            ),
            1
        );
    }

    #[test]
    fn the_same_unit_twice() {
        let (a, b) = pair();
        write(
            &a,
            "x",
            json!([insert("task_items", "t1", json!({ "title": "A" }))]),
            100,
        );
        let units = take(&a);
        assert_eq!(apply(&b, &units[0], 200), Ok(Outcome::Applied));
        assert_eq!(apply(&b, &units[0], 300), Ok(Outcome::AlreadySeen));
        assert_eq!(count(&b, "SELECT count(*) FROM core_activity"), 1);
        assert_eq!(
            count(
                &b,
                "SELECT count(*) FROM core_activity
                 WHERE actor = 'sync:a' AND context = 'sync:a:1' AND action = 'insert' AND at = 200"
            ),
            1
        );
    }

    #[test]
    fn a_later_unit_first() {
        let (a, b) = pair();
        write(
            &a,
            "x",
            json!([insert("task_items", "t1", json!({ "title": "A" }))]),
            100,
        );
        write(
            &a,
            "y",
            json!([update("task_items", "t1", json!({ "title": "B" }))]),
            200,
        );
        let units = take(&a);
        assert_eq!(apply(&b, &units[1], 300), Ok(Outcome::Gap { expected: 1 }));
        assert_eq!(row(&b, "task_items", "t1"), None);
        for table in ["sync_seen", "sync_held", "sync_stamps", "core_activity"] {
            assert_eq!(count(&b, &format!("SELECT count(*) FROM {table}")), 0);
        }
        deliver(&b, &units, 300);
        assert_eq!(task(&a, &b)["title"], "B");
    }

    #[test]
    fn a_change_for_a_missing_row_is_held_then_applied() {
        let (a, b) = pair();
        write(
            &a,
            "x",
            json!([insert("task_items", "t1", json!({ "title": "A" }))]),
            100,
        );
        write(
            &a,
            "y",
            json!([update("task_items", "t1", json!({ "title": "B" }))]),
            200,
        );
        let mut units = take(&a);
        units[1].seq = 1;
        assert_eq!(
            apply(&b, &units[1], 300),
            Ok(Outcome::Held {
                reason: HeldReason::MissingRow
            })
        );
        assert_eq!(retry_held(&b, 300), Ok(0));
        units[0].seq = 2;
        assert_eq!(apply(&b, &units[0], 300), Ok(Outcome::Applied));
        assert_eq!(retry_held(&b, 300), Ok(1));
        assert_eq!(task(&a, &b)["title"], "B");
        assert_eq!(count(&b, "SELECT count(*) FROM sync_held"), 0);
    }

    /// Held units can need each other, so each success may free another.
    #[test]
    fn held_units_are_retried_in_order() {
        let (a, b) = pair();
        write(
            &a,
            "x",
            json!([insert("task_items", "t1", json!({ "title": "A" }))]),
            100,
        );
        for (at, title) in [(200, "B"), (300, "C")] {
            write(
                &a,
                title,
                json!([update("task_items", "t1", json!({ "title": title }))]),
                at,
            );
        }
        let units = take(&a);
        let newer = schema(&b).expect("schema") + 1;
        let first = Unit {
            schema: newer,
            ..units[0].clone()
        };
        for unit in [&first, &units[1], &units[2]] {
            assert!(matches!(apply(&b, unit, 400), Ok(Outcome::Held { .. })));
        }
        assert_eq!(retry_held(&b, 400), Ok(0));
        // As if this device had been updated.
        b.pragma_update(None, "user_version", newer)
            .expect("update");
        assert_eq!(retry_held(&b, 500), Ok(3));
        assert_eq!(task(&a, &b)["title"], "C");
    }

    #[test]
    fn a_unit_from_a_newer_version_is_held() {
        let (a, b) = pair();
        write(
            &a,
            "x",
            json!([insert("task_items", "t1", json!({ "title": "A" }))]),
            100,
        );
        let mut units = take(&a);
        units[0].schema += 1;
        assert_eq!(
            apply(&b, &units[0], 200),
            Ok(Outcome::Held {
                reason: HeldReason::NewerVersion
            })
        );
        assert_eq!(row(&b, "task_items", "t1"), None);
        assert_eq!(retry_held(&b, 200), Ok(0));
    }

    #[test]
    fn deleting_beats_an_older_edit_and_a_newer_edit_doesnt_bring_the_row_back() {
        for edited_at in [200, 400] {
            let (a, b) = pair_with_task();
            write(
                &a,
                "edit",
                json!([update("task_items", "t1", json!({ "title": "B" }))]),
                edited_at,
            );
            write(&b, "gone", json!([delete("task_items", "t1")]), 300);
            exchange(&a, &b, 500);
            let task = task(&a, &b);
            assert_eq!(task["deleted_at"], 300);
            assert_eq!(task["title"], "B");
            // Only a change to the deleted mark brings it back.
            undo_context(&b, "user", "gone", 600).expect("undo");
            exchange(&a, &b, 700);
            assert_eq!(self::task(&a, &b)["deleted_at"], Value::Null);
        }
    }

    #[test]
    fn a_whole_row_table_takes_the_later_version() {
        let set = |values: Value| json!([{ "op": "upsert", "table": "day_reviews", "id": "2026-11-12", "values": values }]);
        let gone = || json!([delete("day_reviews", "2026-11-12")]);
        for (at_a, at_b) in [(200, 300), (300, 200)] {
            let (a, b) = pair();
            write(&a, "x", set(json!({ "status": "done", "energy": 1 })), 100);
            exchange(&a, &b, 100);
            write(&a, "y", set(json!({ "energy": 3 })), at_a);
            write(&b, "z", gone(), at_b);
            exchange(&a, &b, 400);
            let left = same(&a, &b, "day_reviews", "2026-11-12");
            if at_a > at_b {
                // The row comes back whole, not just what was edited.
                let left = left.expect("kept");
                assert_eq!(
                    (&left["status"], &left["energy"]),
                    (&json!("done"), &json!(3))
                );
            } else {
                assert_eq!(left, None);
            }
            assert_eq!(stamps(&a), stamps(&b));
        }
        // Two versions of the row are not mixed.
        let (a, b) = pair();
        write(&a, "x", set(json!({ "status": "done", "energy": 1 })), 100);
        write(
            &b,
            "y",
            set(json!({ "status": "skipped", "mind": "m" })),
            200,
        );
        exchange(&a, &b, 300);
        let left = same(&a, &b, "day_reviews", "2026-11-12").expect("row");
        assert_eq!(
            (&left["energy"], &left["mind"]),
            (&Value::Null, &json!("m"))
        );
    }

    #[test]
    fn clocks_hours_apart() {
        const HOUR: i64 = 3_600_000;
        let (a, b) = pair_with_task();
        let title = |text: &str| json!([update("task_items", "t1", json!({ "title": text }))]);
        write(&a, "x", title("from a"), 3 * HOUR + 200);
        deliver(&b, &take(&a), 300);
        write(&b, "y", title("from b"), 400);
        deliver(&a, &take(&b), 3 * HOUR + 500);
        assert_eq!(task(&a, &b)["title"], "from b");
    }

    #[test]
    fn undo_after_the_other_device_edited() {
        let (a, b) = pair_with_task();
        write(
            &a,
            "capture:1",
            json!([update(
                "task_items",
                "t1",
                json!({ "title": "B", "estimate_min": 30 })
            )]),
            200,
        );
        exchange(&a, &b, 200);
        write(
            &b,
            "y",
            json!([update("task_items", "t1", json!({ "estimate_min": 45 }))]),
            300,
        );
        exchange(&a, &b, 300);
        undo_context(&a, "user", "capture:1", 400).expect("undo");
        exchange(&a, &b, 400);
        let task = task(&a, &b);
        assert_eq!(task["title"], "A");
        assert_eq!(task["estimate_min"], 45);
    }

    #[test]
    fn nothing_echoes() {
        let (_a, b) = pair_with_task();
        assert_eq!(take(&b), []);
    }

    /// Rows named after a day or a food can be made on both devices.
    #[test]
    fn the_same_row_made_on_both() {
        let (a, b) = pair();
        let mark = |values: Value| json!([insert("day_marks", "2026-11-12", values)]);
        write(
            &a,
            "x",
            mark(json!({ "mode": "off", "reason": "sick" })),
            100,
        );
        write(&b, "y", mark(json!({ "mode": "light" })), 200);
        exchange(&a, &b, 300);
        let mark = same(&a, &b, "day_marks", "2026-11-12").expect("mark");
        assert_eq!(mark["mode"], "light");
        // The later one has no reason, which is as much a value as any.
        assert_eq!(mark["reason"], Value::Null);
        assert_eq!(mark["created_at"], 200);
        assert_eq!(stamps(&a), stamps(&b));
    }

    /// A day called off again on B is called off, whatever A did with it before.
    #[test]
    fn an_empty_field_of_a_later_row_beats_an_older_value() {
        let day = "2026-11-12";
        let (a, b) = pair();
        let off = |reason: &str, at: i64| {
            json!([insert(
                "day_marks",
                day,
                json!({ "mode": "off", "reason": reason, "stopped_at": at, "resumed_at": null })
            )])
        };
        write(&a, "off", off("sick", 50), 50);
        let resume = json!({ "mode": "normal", "resumed_at": 100 });
        write(&a, "on", json!([update("day_marks", day, resume)]), 100);
        write(&b, "off", off("user", 200), 200);
        exchange(&a, &b, 300);
        let mark = same(&a, &b, "day_marks", day).expect("mark");
        assert_eq!(mark["mode"], "off");
        assert_eq!(mark["stopped_at"], 200);
        assert_eq!(mark["resumed_at"], Value::Null);
        assert_eq!(stamps(&a), stamps(&b));
    }

    /// What was deleted there must not show through the row made here.
    #[test]
    fn a_later_row_takes_nothing_from_an_older_deleted_one() {
        let day = "2026-11-12";
        let (a, b) = pair();
        let off = json!({ "mode": "off", "reason": "sick", "stopped_at": 100 });
        write(&a, "x", json!([insert("day_marks", day, off)]), 100);
        undo_context(&a, "user", "x", 150).expect("undo");
        let plain = json!({ "mode": "off" });
        write(&b, "y", json!([insert("day_marks", day, plain)]), 200);
        let made = row(&b, "day_marks", day);
        exchange(&a, &b, 300);
        assert_eq!(same(&a, &b, "day_marks", day), made);
        assert_eq!(stamps(&a), stamps(&b));
    }

    /// The other device's older delete was for the row it had, not for this one.
    #[test]
    fn a_row_made_later_is_not_deleted_by_an_older_delete() {
        for (table, id, first, second) in [
            (
                "body_food",
                "2026-11-12:egg",
                json!({ "logical_date": "2026-11-12", "food_id": "egg", "servings": 1 }),
                json!({ "logical_date": "2026-11-12", "food_id": "egg", "servings": 2 }),
            ),
            (
                "body_weights",
                "2026-11-12",
                json!({ "weight_g": 70000 }),
                json!({ "weight_g": 71000 }),
            ),
        ] {
            for (made_at, deleted_at) in [(9000, Value::Null), (120, json!(150))] {
                let (a, b) = pair();
                write(&a, "x", json!([insert(table, id, first.clone())]), 100);
                write(&a, "gone", json!([delete(table, id)]), 150);
                write(&b, "y", json!([insert(table, id, second.clone())]), made_at);
                exchange(&a, &b, 9100);
                let left = same(&a, &b, table, id).expect("row");
                assert_eq!(left["deleted_at"], deleted_at, "{table} made at {made_at}");
                assert_eq!(stamps(&a), stamps(&b));
            }
        }
    }

    /// Logging again on a day the other device has cleared, not knowing that.
    #[test]
    fn what_is_logged_later_is_not_lost_to_an_older_delete() {
        let day = "2026-11-12";
        let weigh = |grams: i64| json!([{ "op": "upsert", "table": "body_weights", "id": day, "values": { "weight_g": grams } }]);
        // The same weight again counts too: it is what was done last.
        for (logged_at, grams, deleted_at) in [
            (300, 71000, Value::Null),
            (300, 70000, Value::Null),
            (150, 71000, json!(200)),
            (150, 70000, json!(200)),
        ] {
            let (a, b) = pair();
            write(&a, "x", weigh(70000), 100);
            exchange(&a, &b, 100);
            write(&a, "gone", json!([delete("body_weights", day)]), 200);
            write(&b, "y", weigh(grams), logged_at);
            exchange(&a, &b, 400);
            let left = same(&a, &b, "body_weights", day).expect("row");
            assert_eq!(left["weight_g"], grams);
            assert_eq!(left["deleted_at"], deleted_at, "{grams} at {logged_at}");
            assert_eq!(stamps(&a), stamps(&b));
        }
    }

    /// Setting what the row already holds is still the latest word on it, so an
    /// older edit made elsewhere, unseen here, must not replace it.
    #[test]
    fn the_same_value_logged_later_beats_an_older_edit() {
        let day = "2026-11-12";
        let eggs = format!("{day}:egg");
        let weigh = |grams: i64| json!({ "op": "upsert", "table": "body_weights", "id": day, "values": { "weight_g": grams } });
        let eat = |servings: i64| {
            json!({ "op": "upsert", "table": "body_food", "id": eggs, "values": {
                "logical_date": day, "food_id": "egg", "servings": servings
            } })
        };
        for (gone, logged_at, grams, servings) in [
            (false, 300, 70000, 3),
            (true, 300, 70000, 3),
            (false, 150, 71000, 1),
        ] {
            let (a, b) = pair();
            write(&a, "x", json!([weigh(70000), eat(3)]), 100);
            exchange(&a, &b, 100);
            write(&a, "edit", json!([weigh(71000), eat(1)]), 200);
            if gone {
                let ops = json!([delete("body_weights", day), delete("body_food", &eggs)]);
                write(&a, "gone", ops, 210);
            }
            write(&b, "again", json!([weigh(70000), eat(3)]), logged_at);
            exchange(&a, &b, 400);
            let weight = same(&a, &b, "body_weights", day).expect("row");
            assert_eq!(weight["weight_g"], grams, "logged at {logged_at}");
            assert_eq!(weight["deleted_at"], Value::Null);
            let food = same(&a, &b, "body_food", &eggs).expect("row");
            assert_eq!(food["servings"], servings, "logged at {logged_at}");
            assert_eq!(food["deleted_at"], Value::Null);
            assert_eq!(stamps(&a), stamps(&b));
        }
    }

    /// An upsert speaks only for the columns it names.
    #[test]
    fn an_upsert_leaves_the_other_columns_to_older_edits() {
        let (a, b) = pair();
        let id = "2026-11-12:squat:1";
        let set = |field: &str, value: i64| {
            let mut values =
                json!({ "logical_date": "2026-11-12", "exercise_id": "squat", "set_no": 1 });
            values[field] = json!(value);
            json!([{ "op": "upsert", "table": "body_sets", "id": id, "values": values }])
        };
        write(&a, "x", set("reps", 5), 100);
        exchange(&a, &b, 100);
        write(&a, "y", set("weight_g", 60000), 200);
        write(&b, "z", set("reps", 5), 300);
        exchange(&a, &b, 400);
        let left = same(&a, &b, "body_sets", id).expect("row");
        assert_eq!(
            (&left["reps"], &left["weight_g"]),
            (&json!(5), &json!(60000))
        );
    }

    /// As from a device whose table doesn't have the newest columns yet.
    #[test]
    fn a_whole_row_without_a_column_sets_it_back_to_its_default() {
        let (a, b) = pair();
        let set = |values: Value| json!([insert("day_reviews", "2026-11-12", values)]);
        write(&a, "x", set(json!({ "mind": "old", "spent_none": 1 })), 100);
        write(&b, "y", set(json!({ "energy": 2 })), 200);
        let mut from_b = take(&b);
        for name in ["mind", "spent_none"] {
            from_b[0].changes[0].values.remove(name).expect("sent");
        }
        deliver(&b, &take(&a), 300);
        deliver(&a, &from_b, 300);
        let left = same(&a, &b, "day_reviews", "2026-11-12").expect("row");
        assert_eq!(left["energy"], 2);
        assert_eq!(
            (&left["mind"], &left["spent_none"]),
            (&Value::Null, &json!(0))
        );
    }

    /// An edit can claim a taken value just as a new row can.
    #[test]
    fn a_taken_unique_value_is_held_until_the_row_here_changes() {
        let (a, b) = pair();
        let category = |name: &str| json!({ "name": name, "kind": "expense" });
        write(
            &a,
            "x",
            json!([insert("money_categories", "c1", category("One"))]),
            100,
        );
        exchange(&a, &b, 100);
        write(
            &a,
            "y",
            json!([update("money_categories", "c1", json!({ "name": "Two" }))]),
            200,
        );
        write(
            &b,
            "z",
            json!([insert("money_categories", "c2", category("Two"))]),
            300,
        );
        for (to, unit) in [(&b, take(&a)), (&a, take(&b))] {
            let outcome = apply(to, &unit[0], 400).expect("apply");
            assert!(
                matches!(&outcome, Outcome::Held { reason: HeldReason::Rejected(why) } if why.contains("UNIQUE")),
                "{outcome:?}"
            );
            assert_eq!(retry_held(to, 400), Ok(0));
        }
        // Renaming it on B is enough for B. A still has the name in its way.
        let rename =
            |id: &str, name: &str| json!([update("money_categories", id, json!({ "name": name }))]);
        write(&b, "rename", rename("c2", "Three"), 500);
        assert_eq!(retry_held(&b, 500), Ok(1));
        assert_eq!(
            apply(&a, &take(&b)[0], 500),
            Ok(Outcome::Held {
                reason: HeldReason::MissingRow
            })
        );
        assert_eq!(retry_held(&a, 500), Ok(0));
        write(&a, "rename", rename("c1", "Four"), 600);
        assert_eq!(retry_held(&a, 600), Ok(2));
        exchange(&a, &b, 700);
        for (id, name) in [("c1", "Four"), ("c2", "Three")] {
            let row = same(&a, &b, "money_categories", id).expect("row");
            assert_eq!(row["name"], name);
        }
    }

    /// The trigger that keeps an evergreen task to do would fire on the device
    /// that had `evergreen` first and not on the other. It has already run where
    /// the change was made, so it stays quiet here; for your own ticks it runs.
    #[test]
    fn ticked_on_one_device_and_made_evergreen_on_the_other() {
        let (a, b) = pair_with_task();
        write(
            &a,
            "x",
            json!([update("task_items", "t1", json!({ "evergreen": 1 }))]),
            200,
        );
        write(
            &b,
            "y",
            json!([update("task_items", "t1", json!({ "status": "done" }))]),
            300,
        );
        exchange(&a, &b, 400);
        assert_eq!(task(&a, &b)["status"], "done");
        for status in ["waiting", "done"] {
            write(
                &a,
                status,
                json!([update("task_items", "t1", json!({ "status": status }))]),
                500,
            );
        }
        exchange(&a, &b, 600);
        assert_eq!(task(&a, &b)["status"], "todo");
    }

    /// A held change was still made before anything done here from now on.
    #[test]
    fn a_held_unit_moves_the_clock_too() {
        let (a, b) = pair_with_task();
        let title = |text: &str| json!([update("task_items", "t1", json!({ "title": text }))]);
        write(&a, "x", title("from a"), 9000);
        let mut units = take(&a);
        units[0].schema += 1;
        apply(&b, &units[0], 300).expect("apply");
        write(&b, "y", title("from b"), 400);
        assert!(take(&b)[0].changes[0].stamp > units[0].changes[0].stamp);
    }

    #[test]
    fn refuses_what_is_not_shared_or_not_known() {
        let (a, _) = pair_with_task();
        write(
            &a,
            "x",
            json!([update("task_items", "t1", json!({ "title": "B" }))]),
            200,
        );
        let good = take(&a).remove(0);
        let bad = |edit: &dyn Fn(&mut Change)| {
            let (_, b) = pair_with_task();
            let mut unit = good.clone();
            edit(&mut unit.changes[0]);
            let before = row(&b, "task_items", "t1");
            let outcome = apply(&b, &unit, 300).expect("apply");
            assert!(
                matches!(
                    outcome,
                    Outcome::Held {
                        reason: HeldReason::Rejected(_)
                    }
                ),
                "{outcome:?}"
            );
            assert_eq!(row(&b, "task_items", "t1"), before);
        };
        bad(&|change| change.table = "core_activity".into());
        bad(&|change| change.table = "focus_kits".into());
        bad(&|change| {
            change.table = "core_settings".into();
            change.id = "ui.theme".into();
        });
        bad(&|change| {
            change.values.insert("title = 'x' --".into(), json!(1));
        });
        bad(&|change| {
            change.values.insert("updated_at".into(), json!(1));
        });
        bad(&|change| {
            change.values.insert("notes".into(), json!(["n"]));
        });
        bad(&|change| {
            change.values.insert("status".into(), json!("odd"));
        });
        bad(&|change| change.kind = Kind::Removed);
    }

    /// Everything the recorder can send must be something apply will take.
    #[test]
    fn every_column_that_travels_can_be_applied() {
        let conn = device("a");
        for spec in TABLES.iter().filter(|spec| spec.name != "cal_occurrences") {
            let statement = conn
                .prepare(&format!("SELECT * FROM {}", spec.name))
                .expect("prepare");
            for name in statement.column_names() {
                if name != spec.id_column && name != "updated_at" {
                    assert!(shared_column(spec, name).is_some(), "{}.{name}", spec.name);
                }
            }
        }
    }

    /// A full disk is no reason to put a unit aside as faulty.
    #[test]
    fn a_failing_database_is_an_error_not_a_held_unit() {
        let (a, b) = pair_with_task();
        write(
            &a,
            "x",
            json!([update("task_items", "t1", json!({ "title": "B" }))]),
            200,
        );
        // Its clock is ahead already, so the first write is the row's.
        clock::next(&b, 9000).expect("next");
        let units = take(&a);
        b.pragma_update(None, "query_only", "ON").expect("pragma");
        assert!(matches!(apply(&b, &units[0], 300), Err(SyncError::Sql(_))));
        b.pragma_update(None, "query_only", "OFF").expect("pragma");
        assert_eq!(apply(&b, &units[0], 300), Ok(Outcome::Applied));
    }

    #[test]
    fn runs_inside_a_transaction_too() {
        let (a, mut b) = pair_with_task();
        write(
            &a,
            "x",
            json!([update("task_items", "t1", json!({ "title": "B" }))]),
            200,
        );
        let units = take(&a);
        let txn = b.transaction().expect("transaction");
        deliver(&txn, &units, 300);
        txn.rollback().expect("rollback");
        deliver(&b, &units, 300);
        assert_eq!(task(&a, &b)["title"], "B");
    }

    #[test]
    fn needs_sync_to_be_on() {
        let (a, b) = pair_with_task();
        b.execute("DELETE FROM sync_state", []).expect("off");
        write(&a, "x", json!([delete("task_items", "t1")]), 200);
        assert_eq!(apply(&b, &take(&a)[0], 300), Err(SyncError::Off));
        assert_eq!(retry_held(&b, 300), Err(SyncError::Off));
    }
}
