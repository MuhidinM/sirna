//! Turns each logged write into a change in the outbox, in the same
//! transaction as the write itself.

use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::clock::{self, Stamp};
use crate::tx::TableSpec;

/// The column name a whole row's one stamp is kept under.
pub const WHOLE_ROW: &str = "*";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    /// Only the columns that changed, or all of a new row; each has its own stamp.
    Fields,
    /// The whole row, nulls included, under one stamp.
    Row,
    /// The whole row is gone.
    Removed,
}

/// One row's part of a save, as it travels.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Change {
    pub table: String,
    pub id: String,
    pub stamp: Stamp,
    pub kind: Kind,
    /// Without the id, which is above, and `updated_at`, which is per device.
    pub values: Map<String, Value>,
}

/// Records the writes of one save as one unit. A save made of several calls
/// shares one (`tx::apply_ops_in`, `tx::undo_context_in`), within one transaction.
pub struct Recorder {
    on: bool,
    /// Taken at the first change worth sending: a save that only touched this
    /// device's own things must not leave a gap in the numbers.
    unit: Option<i64>,
    /// The columns set by the upsert being recorded, if it is one. It means
    /// "this row, with these values", so it sends them even when they were so.
    pub(crate) upsert: Option<Vec<String>>,
}

impl Recorder {
    /// The only cost to a save while sync is off is this one look. What the
    /// other device sent (actor `sync:…`) is not recorded, or it would go back.
    pub fn start(conn: &Connection, actor: &str) -> rusqlite::Result<Self> {
        Ok(Self {
            on: !actor.starts_with("sync:") && super::check_on(conn)?,
            unit: None,
            upsert: None,
        })
    }

    /// Puts the difference between two snapshots of a row in the outbox.
    pub(crate) fn record(
        &mut self,
        conn: &Connection,
        spec: &TableSpec,
        id: &str,
        before: Option<&Value>,
        after: Option<&Value>,
        now_ms: i64,
    ) -> rusqlite::Result<()> {
        if !self.on || !super::is_shared(spec.name, id) {
            return Ok(());
        }
        let mut changed = difference(spec, before, after);
        // The other device may have changed or deleted the row before this, unseen
        // here. Unsaid, that would win over the later entry, even one that set
        // what the row already held.
        if let Some(names) = self.upsert.as_ref().filter(|_| spec.soft_delete) {
            let (_, values) = changed.get_or_insert_with(|| (Kind::Fields, Map::new()));
            values.entry("deleted_at").or_insert(Value::Null);
            for name in names {
                // As the row holds it: a trigger may have had its say.
                if let Some(value) = after.and_then(|row| row.get(name)) {
                    values.insert(name.clone(), value.clone());
                }
            }
        }
        let Some((kind, values)) = changed else {
            return Ok(());
        };
        let unit = match self.unit {
            Some(unit) => unit,
            None => *self.unit.insert(next_unit(conn)?),
        };
        let change = Change {
            table: spec.name.to_string(),
            id: id.to_string(),
            stamp: clock::next(conn, now_ms)?,
            kind,
            values,
        };
        let json = serde_json::to_string(&change)
            .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))?;
        conn.prepare_cached("INSERT INTO sync_outbox (unit, change) VALUES (?1, ?2)")?
            .execute(rusqlite::params![unit, json])?;

        if kind == Kind::Fields {
            for column in change.values.keys() {
                save_stamp(conn, spec.name, id, column, &change.stamp)?;
            }
        } else {
            save_stamp(conn, spec.name, id, WHOLE_ROW, &change.stamp)?;
        }
        Ok(())
    }
}

/// Notes when a field, or a whole row, last changed.
pub(super) fn save_stamp(
    conn: &Connection,
    table: &str,
    id: &str,
    column: &str,
    stamp: &Stamp,
) -> rusqlite::Result<()> {
    conn.prepare_cached(
        "INSERT INTO sync_stamps (table_name, row_id, column_name, stamp)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT (table_name, row_id, column_name) DO UPDATE SET stamp = excluded.stamp",
    )?
    .execute([table, id, column, stamp.as_str()])?;
    Ok(())
}

/// What to send for a row that went from `before` to `after`, if anything.
/// Tables without a `deleted_at` really lose rows, so they travel whole.
/// A new row sends its empty columns too: the other device may have had one with
/// the same id (a day, a food on a day) before this one was made.
fn difference(
    spec: &TableSpec,
    before: Option<&Value>,
    after: Option<&Value>,
) -> Option<(Kind, Map<String, Value>)> {
    let before = before.and_then(Value::as_object);
    let Some(after) = after.and_then(Value::as_object) else {
        return before.map(|_| (Kind::Removed, Map::new()));
    };
    let old = |name: &str| before.and_then(|row| row.get(name)).unwrap_or(&Value::Null);
    let sent = || {
        after
            .iter()
            .filter(|(name, _)| *name != spec.id_column && *name != "updated_at")
    };
    let changed: Map<String, Value> = sent()
        .filter(|(name, value)| before.is_none() || old(name) != *value)
        .map(|(name, value)| (name.clone(), value.clone()))
        .collect();
    if changed.is_empty() {
        return None;
    }
    if spec.soft_delete {
        return Some((Kind::Fields, changed));
    }
    let row = sent()
        .map(|(name, value)| (name.clone(), value.clone()))
        .collect();
    Some((Kind::Row, row))
}

/// The next unit number, from 1.
fn next_unit(conn: &Connection) -> rusqlite::Result<i64> {
    conn.prepare_cached(
        "INSERT INTO sync_state (key, value) VALUES ('unit', '1')
         ON CONFLICT (key) DO UPDATE SET value = CAST(value AS INTEGER) + 1
         RETURNING CAST(value AS INTEGER)",
    )?
    .query_row([], |row| row.get(0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::{clock, enable};
    use crate::tx::{self, Op};
    use crate::{db, migrate};
    use serde_json::json;

    fn off() -> Connection {
        let mut conn = Connection::open_in_memory().expect("open");
        db::configure(&conn).expect("pragmas");
        migrate::run(&mut conn, migrate::MIGRATIONS, 0).expect("migrate");
        conn
    }

    fn on() -> Connection {
        let conn = off();
        enable(&conn, "pc").expect("enable");
        conn
    }

    fn map(value: Value) -> Map<String, Value> {
        match value {
            Value::Object(map) => map,
            _ => panic!("expected an object"),
        }
    }

    fn insert(table: &str, id: &str, values: Value) -> Op {
        Op::Insert {
            table: table.into(),
            id: id.into(),
            values: map(values),
        }
    }

    fn update(table: &str, id: &str, values: Value) -> Op {
        Op::Update {
            table: table.into(),
            id: id.into(),
            values: map(values),
        }
    }

    fn delete(table: &str, id: &str) -> Op {
        Op::Delete {
            table: table.into(),
            id: id.into(),
        }
    }

    fn write(conn: &Connection, context: &str, ops: &[Op], at: i64) {
        tx::apply_ops(conn, "user", Some(context), ops, at).expect("write");
    }

    fn outbox(conn: &Connection) -> Vec<(i64, Change)> {
        let mut statement = conn
            .prepare("SELECT unit, change FROM sync_outbox ORDER BY seq")
            .expect("prepare");
        statement
            .query_map([], |row| Ok((row.get(0)?, row.get::<_, String>(1)?)))
            .expect("query")
            .map(|row| {
                let (unit, change) = row.expect("row");
                (unit, serde_json::from_str(&change).expect("change"))
            })
            .collect()
    }

    /// Only what was recorded after the outbox was last emptied.
    fn clear(conn: &Connection) {
        conn.execute("DELETE FROM sync_outbox", []).expect("clear");
    }

    fn stamps(conn: &Connection) -> i64 {
        conn.query_row("SELECT count(*) FROM sync_stamps", [], |row| row.get(0))
            .expect("count")
    }

    fn stamp_of(conn: &Connection, table: &str, id: &str, column: &str) -> String {
        conn.query_row(
            "SELECT stamp FROM sync_stamps
             WHERE table_name = ?1 AND row_id = ?2 AND column_name = ?3",
            [table, id, column],
            |row| row.get(0),
        )
        .expect("stamp")
    }

    #[test]
    fn records_nothing_while_sync_is_off() {
        let conn = off();
        write(
            &conn,
            "a",
            &[insert("task_items", "t1", json!({ "title": "A" }))],
            100,
        );
        write(
            &conn,
            "b",
            &[update("task_items", "t1", json!({ "title": "B" }))],
            200,
        );
        tx::undo_context(&conn, "user", "b", 300).expect("undo");
        assert_eq!(outbox(&conn), []);
        assert_eq!(stamps(&conn), 0);
        let state: i64 = conn
            .query_row("SELECT count(*) FROM sync_state", [], |row| row.get(0))
            .expect("count");
        assert_eq!(state, 0);
    }

    #[test]
    fn records_only_the_changed_columns() {
        let conn = on();
        write(
            &conn,
            "a",
            &[insert(
                "task_items",
                "t1",
                json!({ "title": "A", "notes": "n" }),
            )],
            100,
        );
        clear(&conn);
        write(
            &conn,
            "b",
            &[update(
                "task_items",
                "t1",
                json!({ "title": "B", "notes": "n" }),
            )],
            200,
        );
        let changes = outbox(&conn);
        assert_eq!(changes.len(), 1);
        let change = &changes[0].1;
        assert_eq!(
            (change.table.as_str(), change.id.as_str()),
            ("task_items", "t1")
        );
        assert_eq!(change.kind, Kind::Fields);
        assert_eq!(
            change.values,
            map(json!({ "title": "B", "user_edited_at": 200 }))
        );
        assert_eq!(
            stamp_of(&conn, "task_items", "t1", "title"),
            change.stamp.as_str()
        );
        assert!(stamp_of(&conn, "task_items", "t1", "notes").as_str() < change.stamp.as_str());
    }

    #[test]
    fn a_column_set_to_null_is_sent_as_null() {
        let conn = on();
        write(
            &conn,
            "a",
            &[insert(
                "task_items",
                "t1",
                json!({ "title": "A", "notes": "n" }),
            )],
            100,
        );
        clear(&conn);
        write(
            &conn,
            "b",
            &[update("task_items", "t1", json!({ "notes": null }))],
            200,
        );
        assert_eq!(outbox(&conn)[0].1.values["notes"], Value::Null);
    }

    #[test]
    fn an_insert_records_every_column_empty_ones_too() {
        let conn = on();
        write(
            &conn,
            "a",
            &[insert(
                "body_foods",
                "shiro",
                json!({ "name": "Shiro", "unit": "1 bowl", "protein": 12.5, "position": 9 }),
            )],
            100,
        );
        let changes = outbox(&conn);
        assert_eq!(changes.len(), 1);
        assert_eq!(changes[0].1.kind, Kind::Fields);
        // Defaults the database filled in are there too; the id is the change's own.
        assert_eq!(
            changes[0].1.values,
            map(json!({
                "name": "Shiro", "unit": "1 bowl", "protein": 12.5, "position": 9,
                "kcal": null, "carbs": null, "fat": null, "fiber": null, "iron": null,
                "calcium": null, "note": null, "gold": 0, "ai": 0, "starter": 0,
                "swim": 0, "created_at": 100, "deleted_at": null
            }))
        );
    }

    /// serde_json's quick number parser can be off by the last bit, which would
    /// leave the two devices with different values.
    #[test]
    fn a_long_decimal_arrives_exactly() {
        let conn = on();
        let protein = 90.42225290942383;
        write(
            &conn,
            "a",
            &[insert(
                "body_foods",
                "shiro",
                json!({ "name": "Shiro", "unit": "1 bowl", "protein": protein, "position": 9 }),
            )],
            100,
        );
        assert_eq!(outbox(&conn)[0].1.values["protein"], json!(protein));
    }

    #[test]
    fn a_whole_row_table_records_the_row_and_its_removal() {
        let conn = on();
        write(
            &conn,
            "a",
            &[insert(
                "core_settings",
                "money.rates",
                json!({ "value_json": "{}" }),
            )],
            100,
        );
        write(&conn, "b", &[delete("core_settings", "money.rates")], 200);
        let changes = outbox(&conn);
        assert_eq!(changes.len(), 2);
        assert_eq!(changes[0].1.kind, Kind::Row);
        assert_eq!(changes[0].1.values, map(json!({ "value_json": "{}" })));
        assert_eq!(changes[1].1.kind, Kind::Removed);
        assert_eq!(changes[1].1.values, Map::new());
        // One stamp for the row, and it outlives the row.
        assert_eq!(stamps(&conn), 1);
        assert_eq!(
            stamp_of(&conn, "core_settings", "money.rates", WHOLE_ROW),
            changes[1].1.stamp.as_str()
        );
    }

    #[test]
    fn a_whole_row_change_carries_the_columns_that_stayed_too() {
        let conn = on();
        write(
            &conn,
            "a",
            &[insert(
                "day_reviews",
                "2026-11-12",
                json!({ "status": "done", "energy": 2 }),
            )],
            100,
        );
        clear(&conn);
        write(
            &conn,
            "b",
            &[update("day_reviews", "2026-11-12", json!({ "energy": 3 }))],
            200,
        );
        let change = &outbox(&conn)[0].1;
        assert_eq!(change.kind, Kind::Row);
        assert_eq!(change.values["status"], "done");
        assert_eq!(change.values["energy"], 3);
        assert_eq!(change.values["mind"], Value::Null);
        assert_eq!(change.values["created_at"], 100);
        assert!(!change.values.contains_key("updated_at"));
    }

    /// A unit number without a change would look like a lost unit to the other
    /// device, so these must not use one up either.
    #[test]
    fn keeps_this_devices_own_things() {
        let conn = on();
        write(
            &conn,
            "own",
            &[
                insert("core_settings", "ui.theme", json!({ "value_json": "1" })),
                insert(
                    "cal_occurrences",
                    "e|1",
                    json!({
                        "ical_uid": "e", "summary": "S", "start_at": 1, "end_at": 2,
                        "local_date": "2026-11-12", "all_day": 0
                    }),
                ),
                update(
                    "focus_kits",
                    "coding",
                    json!({ "open_json": "[]", "minimize_json": "[]", "checklist_json": "[]" }),
                ),
            ],
            100,
        );
        assert_eq!(outbox(&conn), []);
        assert_eq!(stamps(&conn), 0);
        write(
            &conn,
            "shared",
            &[insert("task_items", "t1", json!({ "title": "A" }))],
            200,
        );
        assert_eq!(outbox(&conn)[0].0, 1);
    }

    #[test]
    fn a_write_that_changes_nothing_uses_no_unit() {
        let conn = on();
        let set = Op::Upsert {
            table: "core_settings".into(),
            id: "ai.strict".into(),
            values: map(json!({ "value_json": "true" })),
        };
        write(&conn, "a", std::slice::from_ref(&set), 100);
        write(&conn, "b", &[set], 200);
        write(
            &conn,
            "c",
            &[insert("task_items", "t1", json!({ "title": "A" }))],
            300,
        );
        let units: Vec<i64> = outbox(&conn).iter().map(|(unit, _)| *unit).collect();
        assert_eq!(units, [1, 2]);
    }

    /// Even one that changes nothing here, but not the edits after it.
    #[test]
    fn an_upsert_sends_all_it_sets_and_that_the_row_is_not_deleted() {
        let conn = on();
        let weigh = |grams: i64| Op::Upsert {
            table: "body_weights".into(),
            id: "2026-11-12".into(),
            values: map(json!({ "weight_g": grams })),
        };
        write(&conn, "a", &[weigh(70000)], 100);
        clear(&conn);
        write(&conn, "b", &[weigh(70000)], 200);
        let changes = outbox(&conn);
        assert_eq!(changes.len(), 1);
        assert_eq!(changes[0].1.kind, Kind::Fields);
        assert_eq!(
            changes[0].1.values,
            map(json!({ "weight_g": 70000, "deleted_at": null }))
        );
        clear(&conn);
        let edit = update("body_weights", "2026-11-12", json!({ "weight_g": 72000 }));
        write(&conn, "c", &[weigh(71000), edit], 300);
        let changes = outbox(&conn);
        assert_eq!(
            changes[0].1.values,
            map(json!({ "weight_g": 71000, "deleted_at": null }))
        );
        assert_eq!(changes[1].1.values, map(json!({ "weight_g": 72000 })));
    }

    #[test]
    fn undo_is_recorded_like_any_change_and_one_save_is_one_unit() {
        let conn = on();
        write(
            &conn,
            "capture:1",
            &[
                insert("task_items", "t1", json!({ "title": "A" })),
                insert("task_items", "t2", json!({ "title": "B" })),
            ],
            100,
        );
        write(
            &conn,
            "edit:1",
            &[update("task_items", "t1", json!({ "title": "C" }))],
            200,
        );
        tx::undo_context(&conn, "user", "edit:1", 300).expect("undo");
        tx::undo_context(&conn, "user", "capture:1", 400).expect("undo");
        let changes = outbox(&conn);
        let units: Vec<i64> = changes.iter().map(|(unit, _)| *unit).collect();
        assert_eq!(units, [1, 1, 2, 3, 4, 4]);
        assert_eq!(
            changes[3].1.values,
            map(json!({ "title": "A", "user_edited_at": null }))
        );
        for (_, change) in &changes[4..] {
            assert_eq!(change.values, map(json!({ "deleted_at": 400 })));
        }
        assert!(
            changes
                .windows(2)
                .all(|pair| pair[0].1.stamp < pair[1].1.stamp)
        );
    }

    #[test]
    fn undoing_a_whole_row_change_is_recorded() {
        let conn = on();
        let set = |value: &str| Op::Upsert {
            table: "core_settings".into(),
            id: "ai.strict".into(),
            values: map(json!({ "value_json": value })),
        };
        write(&conn, "a", &[set("false")], 100);
        write(&conn, "b", &[set("true")], 200);
        clear(&conn);
        tx::undo_context(&conn, "user", "b", 300).expect("undo");
        tx::undo_context(&conn, "user", "a", 400).expect("undo");
        let changes = outbox(&conn);
        assert_eq!(changes[0].1.values, map(json!({ "value_json": "false" })));
        assert_eq!(changes[1].1.kind, Kind::Removed);
    }

    #[test]
    fn rolls_back_with_the_write() {
        let mut conn = on();
        write(
            &conn,
            "a",
            &[insert("task_items", "t1", json!({ "title": "A" }))],
            100,
        );
        let before = outbox(&conn);
        let txn = conn.transaction().expect("transaction");
        let ops = [
            insert("task_items", "t2", json!({ "title": "B" })),
            update("task_items", "missing", json!({ "title": "C" })),
        ];
        assert!(tx::apply_ops(&txn, "user", None, &ops, 200).is_err());
        assert_eq!(outbox(&txn).len(), 2);
        txn.rollback().expect("rollback");
        assert_eq!(outbox(&conn), before);
        write(
            &conn,
            "b",
            &[insert("task_items", "t3", json!({ "title": "D" }))],
            300,
        );
        assert_eq!(outbox(&conn)[1].0, 2, "a rollback leaves no gap");
    }

    /// Ticking an evergreen task is put back to to do by a trigger (0036), so
    /// the tick must not be sent as done.
    #[test]
    fn records_the_row_as_the_triggers_left_it() {
        let conn = on();
        write(
            &conn,
            "a",
            &[insert(
                "task_items",
                "t1",
                json!({ "title": "A", "evergreen": 1 }),
            )],
            100,
        );
        clear(&conn);
        write(
            &conn,
            "b",
            &[update(
                "task_items",
                "t1",
                json!({ "status": "done", "completed_at": 200 }),
            )],
            200,
        );
        assert_eq!(
            outbox(&conn)[0].1.values,
            map(json!({ "completed_at": 200, "user_edited_at": 200 }))
        );
    }

    /// What came from the other device must not be sent back to it.
    #[test]
    fn changes_made_by_sync_are_not_recorded() {
        let conn = on();
        let op = insert("task_items", "t1", json!({ "title": "A" }));
        tx::apply_ops(&conn, "sync:phone", Some("s"), &[op], 100).expect("write");
        tx::undo_context(&conn, "sync:phone", "s", 200).expect("undo");
        assert_eq!(outbox(&conn), []);
        assert_eq!(stamps(&conn), 0);
        // The change log still has them, and the clock was not moved.
        let logged: i64 = conn
            .query_row("SELECT count(*) FROM core_activity", [], |row| row.get(0))
            .expect("count");
        assert_eq!(logged, 2);
        assert_eq!(
            clock::next(&conn, 100).expect("next").as_str(),
            "0000000000100-0000-pc"
        );
    }

    #[test]
    fn a_change_reads_back_as_it_was_written() {
        let change = Change {
            table: "task_items".into(),
            id: "t1".into(),
            stamp: clock::Stamp::try_from("0000000001000-0000-pc".to_string()).expect("ok"),
            kind: Kind::Fields,
            values: map(json!({ "title": "A" })),
        };
        let text = serde_json::to_string(&change).expect("write");
        assert_eq!(
            text,
            r#"{"table":"task_items","id":"t1","stamp":"0000000001000-0000-pc","kind":"fields","values":{"title":"A"}}"#
        );
        assert_eq!(serde_json::from_str::<Change>(&text).expect("read"), change);
        assert!(serde_json::from_str::<Change>(&text.replace("0000-pc", "x")).is_err());
    }
}
