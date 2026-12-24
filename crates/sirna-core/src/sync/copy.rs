//! The first copy: all a new device needs to start as this one is now.
//!
//! - It is read as of one moment, together with the number of this device's last
//!   unit. A change is in the copy when its unit has that number or a lower one,
//!   and comes in a later unit otherwise. Units still waiting to be sent are in
//!   the copy too, and the new device skips them as already seen.
//! - The stamps go along, those of removed rows too, so both devices judge every
//!   later change alike. Rows from before sync was on have none on either side.
//! - Units held here go along as well. Applying one later is not recorded, so
//!   the new device would never hear of it. It holds the same units, and
//!   merging them there gives the same result.
//! - The new device's shared rows, most of them made by its migrations, are
//!   replaced and not merged: a row this device lost or changed must not stay as
//!   it was. What isn't shared stays, and so may point at a replaced row; keys
//!   are checked at the end.

use std::collections::BTreeMap;

use rusqlite::types::Value as SqlValue;
use rusqlite::{Connection, ErrorCode, OptionalExtension, params, params_from_iter};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::apply::{TriggersOff, savepoint, shared_column};
use super::{Stamp, SyncError, WHOLE_ROW, clock, is_shared, unit};
use crate::db;
use crate::tx::{self, TABLES, TableSpec};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FirstCopy {
    /// The sender's latest migration number.
    pub schema: u32,
    /// The sender's device id.
    pub from: String,
    /// The sender's last unit in the copy; 0 when it has made none.
    pub seen_seq: u64,
    /// The last unit the sender took in from each other device. Its changes
    /// are in the rows, or in `held`.
    pub seen: BTreeMap<String, i64>,
    /// Every shared table by name, empty ones too, without `updated_at`.
    pub rows: BTreeMap<String, Vec<Map<String, Value>>>,
    /// Table, row, column and stamp.
    pub stamps: Vec<(String, String, String, String)>,
    /// Device, number, unit and reason, as kept in `sync_held`.
    pub held: Vec<(String, i64, String, String)>,
    /// The sender's last stamp; empty when it has none.
    pub clock: String,
}

/// Reads the copy. Changes nothing.
pub fn export(conn: &Connection) -> Result<FirstCopy, SyncError> {
    // The reads in one savepoint all see the same moment.
    savepoint(conn, "sync_export", || {
        let from = state(conn, "device")?.ok_or(SyncError::Off)?;
        let mut rows = BTreeMap::new();
        for spec in shared_tables() {
            let sql = format!("SELECT * FROM {} ORDER BY {}", spec.name, spec.id_column);
            let mut found = db::query_json(conn, &sql, &[])?;
            found.retain(|row| row_id(spec, row).is_some_and(|id| is_shared(spec.name, id)));
            for row in &mut found {
                row.remove("updated_at");
            }
            rows.insert(spec.name.to_string(), found);
        }
        let stamps = conn
            .prepare("SELECT table_name, row_id, column_name, stamp FROM sync_stamps")?
            .query_map([], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
            })?
            .collect::<Result<_, _>>()?;
        let seen = conn
            .prepare("SELECT device, last_seq FROM sync_seen")?
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<Result<_, _>>()?;
        let held = conn
            .prepare("SELECT device, seq, unit_json, reason FROM sync_held ORDER BY device, seq")?
            .query_map([], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
            })?
            .collect::<Result<_, _>>()?;
        Ok(FirstCopy {
            schema: unit::schema(conn)?,
            from,
            seen_seq: last_unit(conn)?.unsigned_abs(),
            seen,
            rows,
            stamps,
            held,
            clock: state(conn, "clock")?.unwrap_or_default(),
        })
    })
}

/// Makes this device's shared rows those of the copy. An error means nothing
/// changed.
pub fn load(conn: &Connection, copy: &FirstCopy, now_ms: i64) -> Result<(), SyncError> {
    let Some(device) = state(conn, "device")? else {
        return Err(SyncError::Off);
    };
    if copy.from == device {
        return Err(bad("it was made by this device".into()));
    }
    // As with units, triggers have run where the rows were written.
    let _quiet = TriggersOff::start(conn)?;
    let done = savepoint(conn, "sync_load", || {
        if copy.schema > unit::schema(conn)? {
            return Err(SyncError::NewerVersion);
        }
        let arrived = copy.seen.get(&device).copied().unwrap_or(0);
        if has_own_changes(conn, arrived)? {
            return Err(SyncError::OwnChanges);
        }
        // Rows go before those that point at them.
        conn.pragma_update(None, "defer_foreign_keys", true)?;
        let mut tables = Vec::new();
        for (name, rows) in &copy.rows {
            let spec = shared_tables()
                .find(|spec| spec.name == name.as_str())
                .ok_or_else(|| bad(format!("not a shared table: {name}")))?;
            tables.push((spec, rows));
        }
        // An older Sirna may not have them all.
        if copy.schema == unit::schema(conn)?
            && let Some(spec) = shared_tables().find(|spec| !copy.rows.contains_key(spec.name))
        {
            return Err(bad(format!("no {}", spec.name)));
        }
        for (spec, _) in &tables {
            clear(conn, spec)?;
        }
        for (spec, rows) in &tables {
            for row in *rows {
                insert(conn, spec, row, now_ms)?;
            }
        }
        load_stamps(conn, copy)?;
        load_held(conn, copy)?;
        if !copy.clock.is_empty() {
            clock::observe(conn, &stamp(&copy.clock)?)?;
        }
        conn.execute(
            "INSERT INTO sync_seen (device, last_seq) VALUES (?1, ?2)
             ON CONFLICT (device) DO UPDATE SET last_seq = excluded.last_seq",
            params![copy.from, i64::try_from(copy.seen_seq).unwrap_or(i64::MAX)],
        )?;
        // Back on a backup, this device has forgotten its last units. The sender
        // would skip a new one with a number it has already seen.
        if last_unit(conn)? < arrived {
            conn.execute(
                "INSERT INTO sync_state (key, value) VALUES ('unit', ?1)
                 ON CONFLICT (key) DO UPDATE SET value = excluded.value",
                [arrived.to_string()],
            )?;
        }
        let broken: Option<(String, String)> = conn
            .prepare("PRAGMA foreign_key_check")?
            .query_row([], |row| Ok((row.get(0)?, row.get(2)?)))
            .optional()?;
        if let Some((table, parent)) = broken {
            return Err(bad(format!("{table} points at a missing row in {parent}")));
        }
        Ok(())
    });
    // Inside a caller's transaction it would stay on until that ends.
    conn.pragma_update(None, "defer_foreign_keys", false)?;
    done
}

/// Whether loading would lose something the copy doesn't have: a unit made here
/// that is still waiting, or that the sender had not taken in (up to `arrived`)
/// when it made the copy, or an entry from before sync was on, which was never
/// put in the outbox. Settings from then don't count: they are choices, not
/// entries, and the copy's replace them.
fn has_own_changes(conn: &Connection, arrived: i64) -> rusqlite::Result<bool> {
    let waiting: bool = conn.query_row("SELECT EXISTS (SELECT 1 FROM sync_outbox)", [], |row| {
        row.get(0)
    })?;
    if waiting || last_unit(conn)? > arrived {
        return Ok(true);
    }
    // A later edit sends only what it changed. Only a row made anew since then
    // was sent whole, and has one of these stamps.
    let mut statement = conn.prepare(
        "SELECT DISTINCT entity_type, entity_id FROM core_activity
         WHERE id <= (SELECT CAST(value AS INTEGER) FROM sync_state WHERE key = 'before_sync')
           AND entity_type <> 'core_settings' AND NOT EXISTS (
             SELECT 1 FROM sync_stamps WHERE table_name = entity_type AND row_id = entity_id
               AND column_name IN ('created_at', ?1))",
    )?;
    let mut rows = statement.query([WHOLE_ROW])?;
    while let Some(row) = rows.next()? {
        if is_shared(&row.get::<_, String>(0)?, &row.get::<_, String>(1)?) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// The number of this device's last unit; 0 when it has made none.
fn last_unit(conn: &Connection) -> rusqlite::Result<i64> {
    let last = conn
        .query_row(
            "SELECT CAST(value AS INTEGER) FROM sync_state WHERE key = 'unit'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    Ok(last.unwrap_or(0))
}

/// Removes the table's shared rows, all of them except in the settings.
fn clear(conn: &Connection, spec: &TableSpec) -> rusqlite::Result<()> {
    let sql = format!("SELECT {} FROM {}", spec.id_column, spec.name);
    let ids: Vec<String> = conn
        .prepare(&sql)?
        .query_map([], |row| row.get(0))?
        .collect::<Result<_, _>>()?;
    let sql = format!("DELETE FROM {} WHERE {} = ?1", spec.name, spec.id_column);
    let mut delete = conn.prepare(&sql)?;
    for id in ids.iter().filter(|id| is_shared(spec.name, id)) {
        delete.execute([id])?;
    }
    Ok(())
}

fn insert(
    conn: &Connection,
    spec: &TableSpec,
    row: &Map<String, Value>,
    now_ms: i64,
) -> Result<(), SyncError> {
    let id = row_id(spec, row)
        .filter(|id| is_shared(spec.name, id))
        .ok_or_else(|| bad(format!("a row of {} that is not shared", spec.name)))?;
    let mut names = vec![spec.id_column, "updated_at"];
    let mut values = vec![SqlValue::Text(id.to_string()), SqlValue::Integer(now_ms)];
    for (name, value) in row.iter().filter(|(name, _)| *name != spec.id_column) {
        let column = shared_column(spec, name)
            .ok_or_else(|| bad(format!("no column {}.{name}", spec.name)))?;
        names.push(column);
        values.push(tx::to_sql(column, value).map_err(|error| bad(error.to_string()))?);
    }
    let marks: Vec<String> = (1..=names.len()).map(|n| format!("?{n}")).collect();
    let sql = format!(
        "INSERT INTO {} ({}) VALUES ({})",
        spec.name,
        names.join(", "),
        marks.join(", ")
    );
    conn.prepare_cached(&sql)?
        .execute(params_from_iter(values))
        .map_err(not_stored)?;
    Ok(())
}

fn load_stamps(conn: &Connection, copy: &FirstCopy) -> Result<(), SyncError> {
    conn.execute("DELETE FROM sync_stamps", [])?;
    let mut insert = conn.prepare(
        "INSERT INTO sync_stamps (table_name, row_id, column_name, stamp) VALUES (?1, ?2, ?3, ?4)",
    )?;
    for (table, id, column, text) in &copy.stamps {
        let known = shared_tables().find(|spec| spec.name == table.as_str());
        if !known.is_some_and(|spec| column == WHOLE_ROW || shared_column(spec, column).is_some()) {
            return Err(bad(format!("a stamp on {table}.{column}")));
        }
        insert
            .execute([table, id, column, stamp(text)?.as_str()])
            .map_err(not_stored)?;
    }
    Ok(())
}

/// What was held here came from the sender, whose rows have it now, or it was
/// held there too.
fn load_held(conn: &Connection, copy: &FirstCopy) -> Result<(), SyncError> {
    conn.execute("DELETE FROM sync_held", [])?;
    let mut insert = conn.prepare(
        "INSERT INTO sync_held (device, seq, unit_json, reason) VALUES (?1, ?2, ?3, ?4)",
    )?;
    for (device, seq, unit, reason) in &copy.held {
        // Retrying reads every held unit, so one unreadable would block them all.
        serde_json::from_str::<unit::Unit>(unit)?;
        insert
            .execute(params![device, seq, unit, reason])
            .map_err(not_stored)?;
    }
    Ok(())
}

/// The tables with rows that belong on both devices, the settings among them.
fn shared_tables() -> impl Iterator<Item = &'static TableSpec> {
    TABLES
        .iter()
        .filter(|spec| !super::LOCAL_TABLES.contains(&spec.name))
}

fn row_id<'a>(spec: &TableSpec, row: &'a Map<String, Value>) -> Option<&'a str> {
    row.get(spec.id_column).and_then(Value::as_str)
}

fn state(conn: &Connection, key: &str) -> rusqlite::Result<Option<String>> {
    conn.query_row(
        "SELECT value FROM sync_state WHERE key = ?1",
        [key],
        |row| row.get(0),
    )
    .optional()
}

fn stamp(text: &str) -> Result<Stamp, SyncError> {
    Stamp::try_from(text.to_string()).map_err(bad)
}

/// A value that breaks a rule of its table is the copy's fault, anything else
/// the database's.
fn not_stored(error: rusqlite::Error) -> SyncError {
    match error.sqlite_error_code() {
        Some(ErrorCode::ConstraintViolation) => bad(error.to_string()),
        _ => error.into(),
    }
}

fn bad(why: String) -> SyncError {
    SyncError::BadCopy(why)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::apply::{Outcome, apply, retry_held};
    use crate::sync::unit::{self, Unit};
    use crate::sync::{clock, enable};
    use crate::tx::{Op, apply_ops};
    use crate::{db, migrate};
    use serde_json::{Value, json};

    fn off() -> Connection {
        let mut conn = Connection::open_in_memory().expect("open");
        db::configure(&conn).expect("pragmas");
        migrate::run(&mut conn, migrate::MIGRATIONS, 0).expect("migrate");
        conn
    }

    fn device(name: &str) -> Connection {
        let conn = off();
        enable(&conn, name).expect("enable");
        conn
    }

    fn write(conn: &Connection, ops: Value, at: i64) {
        let ops: Vec<Op> = serde_json::from_value(ops).expect("ops");
        apply_ops(conn, "user", None, &ops, at).expect("write");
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

    fn add_task(conn: &Connection, id: &str, at: i64) {
        write(
            conn,
            json!([insert("task_items", id, json!({ "title": id }))]),
            at,
        );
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

    /// The copy as it arrives: written as JSON and read back.
    fn travel(from: &Connection) -> FirstCopy {
        let text = serde_json::to_string(&export(from).expect("export")).expect("write");
        serde_json::from_str(&text).expect("read")
    }

    fn rows(conn: &Connection, sql: &str) -> Vec<Map<String, Value>> {
        db::query_json(conn, sql, &[]).expect("query")
    }

    /// Every row of every shared table, but `updated_at`, each device's own.
    fn shared(conn: &Connection) -> BTreeMap<&'static str, Vec<Map<String, Value>>> {
        TABLES
            .iter()
            .map(|spec| {
                let sql = format!("SELECT * FROM {0} ORDER BY {1}", spec.name, spec.id_column);
                let mut found = rows(conn, &sql);
                found.retain(|row| {
                    is_shared(spec.name, row[spec.id_column].as_str().expect("text id"))
                });
                for row in &mut found {
                    row.remove("updated_at");
                }
                (spec.name, found)
            })
            .collect()
    }

    fn assert_same(a: &Connection, b: &Connection) {
        let (ours, theirs) = (shared(a), shared(b));
        for (table, rows) in &ours {
            assert_eq!(rows, &theirs[table], "{table}");
        }
        let stamps = "SELECT * FROM sync_stamps ORDER BY 1, 2, 3";
        assert_eq!(rows(a, stamps), rows(b, stamps));
        assert_eq!(rows(b, "PRAGMA foreign_key_check"), []);
    }

    /// The whole database, sync's own tables too.
    fn everything(conn: &Connection) -> Vec<Vec<Map<String, Value>>> {
        rows(
            conn,
            "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
        )
        .iter()
        .map(|table| {
            let name = table["name"].as_str().expect("name");
            rows(conn, &format!("SELECT * FROM {name}"))
        })
        .collect()
    }

    #[test]
    fn a_new_device_ends_up_with_the_same_shared_rows() {
        let a = off();
        // Made before sync was on, so without stamps.
        write(
            &a,
            json!([
                insert(
                    "task_items",
                    "old",
                    json!({ "title": "Old", "area_id": "gym" })
                ),
                delete("money_categories", "cat_food"),
                update("area_items", "coding", json!({ "name": "Code" })),
                delete("area_items", "gym"),
                insert(
                    "core_settings",
                    "ai.strict",
                    json!({ "value_json": "true" })
                ),
            ]),
            50,
        );
        enable(&a, "a").expect("enable");
        write(
            &a,
            json!([
                insert(
                    "task_items",
                    "t1",
                    json!({ "title": "A", "area_id": "coding" })
                ),
                insert("task_items", "t2", json!({ "title": "Gone" })),
                insert(
                    "task_daily_top",
                    "top",
                    json!({ "logical_date": "2026-12-24", "position": 1, "task_id": "t1" })
                ),
                insert(
                    "body_foods",
                    "new",
                    json!({ "name": "New", "unit": "1", "protein": 0.1, "position": 99 })
                ),
            ]),
            100,
        );
        write(&a, json!([delete("task_items", "t2")]), 200);
        // Rows a new database is made with and this one really lost.
        a.execute("DELETE FROM body_foods WHERE id <> 'new'", [])
            .expect("lose");

        let b = device("b");
        b.execute_batch(
            "INSERT INTO core_settings (key, value_json, updated_at) VALUES
               ('ai.strict', 'false', 1), ('capture.clock_style', '\"x\"', 1),
               ('ui.theme', '\"forest\"', 1)
             ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json",
        )
        .expect("own settings");
        let kits = rows(&b, "SELECT * FROM focus_kits");
        assert!(!kits.is_empty());

        load(&b, &travel(&a), 300).expect("load");

        assert_same(&a, &b);
        let shared = shared(&b);
        assert_eq!(shared["body_foods"].len(), 1);
        assert_eq!(shared["body_foods"][0]["protein"], 0.1);
        let t2 = shared["task_items"].iter().find(|row| row["id"] == "t2");
        assert_eq!(t2.expect("kept")["deleted_at"], 200);
        let settings = rows(
            &b,
            "SELECT key, value_json FROM core_settings
             WHERE key IN ('ai.strict', 'capture.clock_style', 'ui.theme') ORDER BY key",
        );
        assert_eq!(
            Value::from_iter(settings.into_iter().map(Value::Object)),
            json!([
                { "key": "ai.strict", "value_json": "true" },
                { "key": "ui.theme", "value_json": "\"forest\"" },
            ])
        );
        // Its kits hang on areas that were replaced under them.
        assert_eq!(rows(&b, "SELECT * FROM focus_kits"), kits);
        write(
            &b,
            json!([update(
                "focus_kits",
                "coding",
                json!({ "checklist_json": "[]" })
            )]),
            400,
        );
        assert!(
            b.execute("DELETE FROM area_items WHERE id = 'coding'", [])
                .is_err(),
            "foreign keys are checked at once again"
        );
    }

    /// The copy may hold a unique value under another id than the new device's.
    #[test]
    fn a_unique_value_may_have_moved_to_another_row() {
        let (a, b) = (device("a"), device("b"));
        let name = rows(
            &b,
            "SELECT name FROM money_categories WHERE id = 'cat_food'",
        )[0]["name"]
            .as_str()
            .expect("name")
            .to_string();
        write(
            &a,
            json!([update(
                "money_categories",
                "cat_food",
                json!({ "name": "Other food" })
            )]),
            100,
        );
        write(
            &a,
            json!([insert(
                "money_categories",
                "aaa",
                json!({ "name": name, "kind": "expense" })
            )]),
            200,
        );
        load(&b, &travel(&a), 300).expect("load");
        assert_same(&a, &b);
    }

    #[test]
    fn leaves_out_what_isnt_shared() {
        let a = device("a");
        add_task(&a, "t1", 100);
        a.execute_batch(
            "INSERT INTO core_settings (key, value_json, updated_at) VALUES ('ui.theme', '1', 1);
             INSERT INTO core_raw_items (source, received_at, body) VALUES ('capture', 1, 'typed');
             INSERT INTO focus_sessions (id, kind, started_at, planned_min) VALUES ('f', 'focus', 1, 25);",
        )
        .expect("own things");
        let copy = export(&a).expect("export");
        let text = serde_json::to_string(&copy).expect("write");
        for own in [
            "core_activity",
            "cal_occurrences",
            "focus_sessions",
            "focus_kits",
            "core_raw_items",
            "core_ai_calls",
            "ui.theme",
            "typed",
            "updated_at",
        ] {
            assert!(!text.contains(own), "{own}");
        }
        for spec in TABLES {
            assert_eq!(
                copy.rows.contains_key(spec.name),
                spec.name == "core_settings" || is_shared(spec.name, "x"),
                "{}",
                spec.name
            );
        }
    }

    fn refuses(b: &Connection, copy: &FirstCopy, why: &SyncError) {
        let before = everything(b);
        assert_eq!(load(b, copy, 300).as_ref(), Err(why));
        assert_eq!(everything(b), before);
        // And it can still write as usual.
        assert!(b.is_autocommit());
    }

    #[test]
    fn refuses_a_device_that_already_has_its_own_unsent_changes() {
        let (a, b) = (device("a"), device("b"));
        add_task(&a, "t1", 100);
        add_task(&b, "mine", 100);
        refuses(&b, &travel(&a), &SyncError::OwnChanges);
    }

    /// Sent is not yet arrived: the copy may be from before that, and what it
    /// lacks would never be sent again.
    #[test]
    fn refuses_a_copy_from_before_its_own_changes_arrived() {
        let (a, b) = (device("a"), device("b"));
        add_task(&b, "mine", 100);
        let units = take(&b);
        let early = travel(&a);
        refuses(&b, &early, &SyncError::OwnChanges);
        deliver(&a, &units, 200);
        refuses(&b, &early, &SyncError::OwnChanges);
        load(&b, &travel(&a), 300).expect("load");
        assert_same(&a, &b);
        assert_eq!(rows(&b, "SELECT id FROM task_items").len(), 1);

        add_task(&b, "next", 400);
        deliver(&a, &take(&b), 500);
        assert_same(&a, &b);
    }

    /// They were never put in the outbox, so nothing else would tell.
    #[test]
    fn refuses_a_device_with_entries_from_before_sync_was_on() {
        let a = device("a");
        let b = off();
        add_task(&b, "mine", 100);
        enable(&b, "b").expect("enable");
        refuses(&b, &travel(&a), &SyncError::OwnChanges);

        // A setting is replaced anyway, and its own things stay.
        let c = off();
        write(
            &c,
            json!([
                insert(
                    "core_settings",
                    "ai.strict",
                    json!({ "value_json": "true" })
                ),
                update("focus_kits", "gym", json!({ "open_json": "[]" })),
            ]),
            100,
        );
        enable(&c, "c").expect("enable");
        load(&c, &travel(&a), 300).expect("load");
        assert_same(&a, &c);
    }

    /// Neither a unit from the other device nor an edit of its own, which
    /// sends only what it changed, puts the whole entry anywhere else.
    #[test]
    fn entries_from_before_sync_was_on_still_count_once_it_has_synced() {
        let a = device("a");
        let b = off();
        add_task(&b, "mine", 100);
        enable(&b, "b").expect("enable");
        add_task(&a, "t1", 100);
        deliver(&b, &take(&a), 200);
        refuses(&b, &travel(&a), &SyncError::OwnChanges);

        write(
            &b,
            json!([update("task_items", "mine", json!({ "title": "B" }))]),
            300,
        );
        assert!(matches!(
            apply(&a, &take(&b)[0], 400).expect("apply"),
            Outcome::Held { .. }
        ));
        refuses(&b, &travel(&a), &SyncError::OwnChanges);
    }

    /// Rows both have without a stamp are no entries of its own, whether it
    /// was made with them or got them in a copy.
    #[test]
    fn an_edit_that_arrived_does_not_stand_in_the_way() {
        let a = off();
        add_task(&a, "old", 50);
        enable(&a, "a").expect("enable");
        let b = device("b");
        write(
            &b,
            json!([update("area_items", "coding", json!({ "name": "Code" }))]),
            100,
        );
        deliver(&a, &take(&b), 200);
        load(&b, &travel(&a), 300).expect("load");
        write(
            &b,
            json!([update("task_items", "old", json!({ "title": "B" }))]),
            400,
        );
        deliver(&a, &take(&b), 500);
        // Turning it on again must not make these entries from before.
        enable(&b, "b").expect("enable again");
        load(&b, &travel(&a), 600).expect("again");
        assert_same(&a, &b);
    }

    #[test]
    fn refuses_a_copy_from_a_newer_version() {
        let (a, b) = (device("a"), device("b"));
        let mut copy = travel(&a);
        copy.schema += 1;
        refuses(&b, &copy, &SyncError::NewerVersion);
    }

    #[test]
    fn refuses_a_copy_it_cannot_use_whole() {
        let (a, b) = (device("a"), device("b"));
        write(
            &a,
            json!([insert(
                "task_items",
                "t1",
                json!({ "title": "A", "area_id": "coding" })
            )]),
            100,
        );
        let good = travel(&a);

        let mut lost_parent = good.clone();
        lost_parent
            .rows
            .get_mut("area_items")
            .expect("areas")
            .retain(|row| row["id"] != "coding");
        let mut not_shared = good.clone();
        not_shared.rows.insert("focus_kits".into(), Vec::new());
        let mut own_setting = good.clone();
        own_setting
            .rows
            .get_mut("core_settings")
            .expect("settings")
            .push(Map::from_iter([
                ("key".to_string(), json!("ui.theme")),
                ("value_json".to_string(), json!("1")),
            ]));
        let mut odd_column = good.clone();
        odd_column.rows.get_mut("task_items").expect("tasks")[0]
            .insert("title) --".into(), json!("x"));
        let mut odd_stamp = good.clone();
        odd_stamp.stamps[0].3 = "9".into();
        let mut odd_clock = good.clone();
        odd_clock.clock = "9".into();
        let mut no_tasks = good.clone();
        no_tasks.rows.remove("task_items");
        let mut twice = good.clone();
        let tasks = twice.rows.get_mut("task_items").expect("tasks");
        tasks.push(tasks[0].clone());
        let mut odd_value = good.clone();
        odd_value.rows.get_mut("task_items").expect("tasks")[0]
            .insert("status".into(), json!("nope"));
        let mut stamped_twice = good.clone();
        stamped_twice.stamps.push(good.stamps[0].clone());
        let mut its_own = good.clone();
        its_own.from = "b".into();
        for copy in [
            lost_parent,
            not_shared,
            own_setting,
            odd_column,
            odd_stamp,
            odd_clock,
            no_tasks,
            twice,
            odd_value,
            stamped_twice,
            its_own,
        ] {
            let before = everything(&b);
            let error = load(&b, &copy, 300).expect_err("refused");
            assert!(matches!(error, SyncError::BadCopy(_)), "{error:?}");
            assert_eq!(everything(&b), before);
        }

        // An older Sirna may not have the table yet.
        let mut older = good.clone();
        older.schema -= 1;
        older.rows.remove("body_foods");
        load(&b, &older, 300).expect("older");
        load(&b, &good, 300).expect("load");
    }

    #[test]
    fn carries_on_after_the_copy() {
        let (a, b) = (device("a"), device("b"));
        // Its clock is hours ahead of the new device's.
        let ahead = 3 * 3_600_000;
        add_task(&a, "t1", ahead);
        write(
            &a,
            json!([
                insert(
                    "core_settings",
                    "ai.strict",
                    json!({ "value_json": "true" })
                ),
                update("money_categories", "cat_food", json!({ "name": "Meals" })),
            ]),
            ahead,
        );
        write(&a, json!([delete("core_settings", "ai.strict")]), ahead);
        let copy = travel(&a);
        assert_eq!(copy.seen_seq, 3);
        // Made after the copy was, and sent before it is loaded.
        write(
            &a,
            json!([update("task_items", "t1", json!({ "title": "A" }))]),
            ahead + 1,
        );
        load(&b, &copy, 300).expect("load");
        assert_eq!(rows(&b, "SELECT * FROM sync_outbox"), []);
        assert_eq!(rows(&b, "SELECT * FROM core_activity"), []);

        let units = take(&a);
        assert_eq!(units.len(), 4);
        for unit in &units[..3] {
            assert_eq!(apply(&b, unit, 400).expect("apply"), Outcome::AlreadySeen);
        }
        deliver(&b, &units[3..], 400);
        assert_same(&a, &b);

        write(
            &b,
            json!([
                update("task_items", "t1", json!({ "title": "B" })),
                insert(
                    "core_settings",
                    "ai.strict",
                    json!({ "value_json": "false" })
                ),
            ]),
            500,
        );
        deliver(&a, &take(&b), 600);
        assert_same(&a, &b);
        let title = &rows(&a, "SELECT title FROM task_items WHERE id = 't1'")[0]["title"];
        assert_eq!(title, "B");
    }

    /// What is held here is neither in the rows nor sent again later.
    #[test]
    fn a_held_unit_goes_along() {
        let (a, b, old) = (device("a"), device("b"), device("old"));
        add_task(&old, "t1", 100);
        write(
            &old,
            json!([update("task_items", "t1", json!({ "title": "Held" }))]),
            200,
        );
        let units = take(&old);
        let mut early = units[1].clone();
        early.seq = 1;
        assert!(matches!(
            apply(&a, &early, 300).expect("apply"),
            Outcome::Held { .. }
        ));
        load(&b, &travel(&a), 400).expect("load");
        let mut made = units[0].clone();
        made.seq = 2;
        deliver(&a, &[made.clone()], 500);
        // The row reaches the new device through its own first unit.
        made.device = "a".into();
        made.seq = 1;
        deliver(&b, &[made], 500);
        assert_eq!(retry_held(&a, 600), Ok(1));
        assert_eq!(retry_held(&b, 600), Ok(1));
        assert_same(&a, &b);
    }

    #[test]
    fn a_device_can_be_given_a_fresh_copy() {
        let (a, b) = (device("a"), device("b"));
        add_task(&a, "t1", 100);
        load(&b, &travel(&a), 200).expect("first");
        add_task(&b, "mine", 300);
        deliver(&a, &take(&b), 350);
        // Behind what was seen before, as after restoring a backup.
        b.execute("UPDATE sync_seen SET last_seq = 9", [])
            .expect("ahead");
        load(&b, &travel(&a), 400).expect("again");
        assert_same(&a, &b);
        load(&b, &travel(&a), 500).expect("and again");
        add_task(&a, "t2", 600);
        deliver(&b, &take(&a)[1..], 700);
        assert_same(&a, &b);
    }

    /// A number used twice is skipped by the sender as already seen, and the
    /// next copy would then take the change away here too.
    #[test]
    fn a_device_back_on_a_backup_does_not_use_its_numbers_twice() {
        for in_backup in [0, 1] {
            let (a, b, restored) = (device("a"), device("b"), device("b"));
            for n in 1..=3 {
                add_task(&b, &format!("t{n}"), n * 100);
                if n <= in_backup {
                    add_task(&restored, &format!("t{n}"), n * 100);
                }
            }
            take(&restored);
            deliver(&a, &take(&b), 400);

            load(&restored, &travel(&a), 500).expect("load");
            add_task(&restored, "new", 600);
            deliver(&a, &take(&restored), 700);
            assert_same(&a, &restored);

            load(&restored, &travel(&a), 800).expect("again");
            assert_eq!(rows(&restored, "SELECT id FROM task_items").len(), 4);
        }
    }

    #[test]
    fn a_device_that_never_changed_anything_can_be_copied() {
        let (a, b) = (device("a"), device("b"));
        let copy = travel(&a);
        assert_eq!((copy.seen_seq, copy.clock.as_str()), (0, ""));
        load(&b, &copy, 100).expect("load");
        assert_same(&a, &b);
        add_task(&a, "t1", 200);
        deliver(&b, &take(&a), 300);
        assert_same(&a, &b);
    }

    #[test]
    fn runs_inside_a_transaction_too() {
        let (a, b) = (device("a"), device("b"));
        let good = travel(&a);
        let mut broken = good.clone();
        broken.rows.insert("area_items".into(), Vec::new());
        b.execute_batch("BEGIN").expect("begin");
        let before = everything(&b);
        assert!(matches!(load(&b, &broken, 1), Err(SyncError::BadCopy(_))));
        assert_eq!(everything(&b), before);
        for _ in 0..2 {
            // Keys are checked at once again, whether it went in or not.
            assert!(b.execute("DELETE FROM area_items", []).is_err());
            load(&b, &good, 1).expect("load");
        }
        b.execute_batch("COMMIT").expect("commit");
        assert_same(&a, &b);
    }

    #[test]
    fn needs_sync_to_be_on() {
        let (on, off) = (device("a"), off());
        assert_eq!(export(&off).err(), Some(SyncError::Off));
        assert_eq!(load(&off, &travel(&on), 1), Err(SyncError::Off));
    }

    #[test]
    fn the_new_devices_clock_never_goes_back() {
        let (a, b) = (device("a"), device("b"));
        add_task(&a, "t1", 100);
        let own = clock::next(&b, 5000).expect("own");
        load(&b, &travel(&a), 200).expect("load");
        assert!(clock::next(&b, 300).expect("next") > own);
    }

    /// Saves keep coming on another connection. Each makes one task and is one
    /// unit, so a copy with more or fewer tasks than units is of two moments.
    #[test]
    fn is_of_one_moment() {
        let dir = std::env::temp_dir().join(format!("sirna-copy-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("dir");
        let path = dir.join("sirna.db");
        let mut conn = Connection::open(&path).expect("open");
        db::configure(&conn).expect("pragmas");
        migrate::run(&mut conn, migrate::MIGRATIONS, 0).expect("migrate");
        enable(&conn, "a").expect("enable");
        let reader = Connection::open(&path).expect("reader");
        let done = std::sync::atomic::AtomicBool::new(false);
        let (copies, torn) = std::thread::scope(|scope| {
            scope.spawn(|| {
                let mut conn = conn;
                conn.pragma_update(None, "synchronous", "OFF")
                    .expect("fast");
                for n in 1..=1500 {
                    let txn = conn.transaction().expect("begin");
                    add_task(&txn, &format!("t{n}"), n);
                    txn.commit().expect("commit");
                }
                done.store(true, std::sync::atomic::Ordering::Release);
            });
            let (mut copies, mut torn) = (0, 0);
            loop {
                let last = done.load(std::sync::atomic::Ordering::Acquire);
                let copy = export(&reader).expect("export");
                copies += 1;
                if copy.rows["task_items"].len() as u64 != copy.seen_seq {
                    torn += 1;
                }
                if last {
                    break (copies, torn);
                }
            }
        });
        drop(reader);
        let _ = std::fs::remove_dir_all(&dir);
        assert!(copies > 1);
        assert_eq!(torn, 0, "of {copies} copies");
    }
}
