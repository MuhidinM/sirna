//! Two devices make random edits, go offline and sync in any order (#260).
//!
//! Being equal is not enough: both could have lost the same entry. So a model
//! that knows nothing of outboxes or stamps follows along. It notes every edit
//! with its time and says what must be left: the latest edit of each field, or
//! of the whole row in the tables that really lose rows.

use std::collections::BTreeMap;
use std::path::PathBuf;

use rusqlite::Connection;
use serde_json::{Map, Value, json};
use sirna_core::sync::apply::{HeldReason, Outcome, apply, retry_held};
use sirna_core::sync::copy::{self, FirstCopy};
use sirna_core::sync::unit::{self, Unit};
use sirna_core::sync::{enable, is_shared};
use sirna_core::tx::{Op, TABLES, apply_ops, undo_context};
use sirna_core::{db, migrate};

const SEEDS: u64 = 200;
const STEPS: usize = 150;
const START: i64 = 1_800_000_000_000;
const MINUTE: i64 = 60_000;
/// How far a device's clock may be off, either way.
const DRIFT: i64 = 120 * MINUTE;

/// Rows are really removed here, so the later version of the row wins whole.
const WHOLE: &[&str] = &["core_settings", "task_daily_top", "day_reviews"];
/// The column a whole row is noted under.
const ROW: &str = "*";
const DAYS: &[&str] = &["2026-11-11", "2026-11-12", "2026-11-13"];

/// splitmix64: the same numbers for the same seed, everywhere.
struct Random(u64);

impl Random {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    /// From 0 up to, not including, `end`.
    fn below(&mut self, end: usize) -> usize {
        usize::try_from(self.next() % end as u64).expect("small")
    }

    fn range(&mut self, from: i64, to: i64) -> i64 {
        from + i64::try_from(self.next() % (to - from + 1).unsigned_abs()).expect("small")
    }

    fn chance(&mut self, percent: usize) -> bool {
        self.below(100) < percent
    }

    fn pick<T: Clone>(&mut self, from: &[T]) -> T {
        from[self.below(from.len())].clone()
    }
}

type Row = Map<String, Value>;
/// Table, row and column.
type Key = (&'static str, String, String);
/// When an edit was made, then by which device. One count goes up for every
/// change: 65536 to a millisecond, always past what the device has seen.
type Time = (i64, usize);

#[derive(Clone)]
struct Edit {
    key: Key,
    time: Time,
    value: Value,
}

/// The latest edit of everything, whatever order they came in.
#[derive(Clone, Default)]
struct Latest(BTreeMap<Key, (Time, Value)>);

impl Latest {
    fn take(&mut self, edit: &Edit) {
        let older = self.0.get(&edit.key).is_some_and(|(t, _)| *t > edit.time);
        if !older {
            self.0
                .insert(edit.key.clone(), (edit.time, edit.value.clone()));
        }
    }

    fn row(&self, table: &'static str, id: &str) -> Option<Row> {
        let mut row = Row::new();
        for ((_, _, column), (_, value)) in self
            .0
            .range((table, id.to_string(), String::new())..)
            .take_while(|(key, _)| key.0 == table && key.1 == id)
        {
            if column == ROW {
                return value.as_object().cloned();
            }
            row.insert(column.clone(), value.clone());
        }
        (!row.is_empty()).then_some(row)
    }

    /// The rows there are, soft-deleted ones too.
    fn ids(&self, table: &'static str) -> Vec<String> {
        let mut ids: Vec<String> = self
            .0
            .range((table, String::new(), String::new())..)
            .take_while(|(key, _)| key.0 == table)
            .filter(|(key, (_, value))| key.2 != ROW || !value.is_null())
            .map(|(key, _)| key.1.clone())
            .collect();
        ids.dedup();
        ids
    }
}

/// What the tables look like, read from the database's own description.
struct Shape {
    /// Every column but the id and `updated_at`, with its default.
    defaults: BTreeMap<&'static str, Row>,
    /// Columns that hold decimals: 12 comes back from them as 12.0.
    decimals: Vec<(&'static str, String)>,
}

impl Shape {
    fn read(conn: &Connection) -> Self {
        let (mut defaults, mut decimals) = (BTreeMap::new(), Vec::new());
        for spec in TABLES {
            let mut row = Row::new();
            let sql = format!("PRAGMA table_info({})", spec.name);
            for column in db::query_json(conn, &sql, &[]).expect("columns") {
                let name = column["name"].as_str().expect("name").to_string();
                if name == spec.id_column || name == "updated_at" {
                    continue;
                }
                if column["type"] == "REAL" {
                    decimals.push((spec.name, name.clone()));
                }
                let default = column["dflt_value"].as_str().unwrap_or("NULL");
                let sql = format!("SELECT {default} AS it");
                let value = db::query_json(conn, &sql, &[]).expect("default")[0]["it"].clone();
                row.insert(name, value);
            }
            defaults.insert(spec.name, row);
        }
        Self { defaults, decimals }
    }

    fn set(&self, table: &'static str, row: &mut Row, name: &str, value: &Value) {
        let decimal = self
            .decimals
            .iter()
            .any(|(of, column)| *of == table && column == name);
        let value = match value.as_f64() {
            Some(number) if decimal => json!(number),
            _ => value.clone(),
        };
        row.insert(name.to_string(), value);
    }
}

/// One change as the device's own log has it, for undo.
struct Logged {
    table: &'static str,
    id: String,
    inserted: bool,
    before: Option<Row>,
    after: Option<Row>,
}

/// What one device should hold.
struct Replica {
    latest: Latest,
    /// Its last time given or seen.
    last: i64,
    /// Its saves, as the other device should get them.
    units: Vec<Vec<Edit>>,
    /// How many of the other's units it has had.
    seen: usize,
    /// Those of them it could not take in yet.
    held: Vec<usize>,
    /// Its saves that can still be undone.
    undoable: Vec<(String, Vec<Logged>)>,
}

/// One save being made.
struct Save {
    device: usize,
    now: i64,
    /// Before sync is on, edits have no time: any later one wins.
    timed: bool,
    edits: Vec<Edit>,
    log: Vec<Logged>,
}

impl Replica {
    /// Notes what a write changed. `claims` is what an upsert set: that counts,
    /// and so does its say that the row is there, even when nothing changes.
    fn write(
        &mut self,
        save: &mut Save,
        (table, id): (&'static str, &str),
        after: Option<Row>,
        claims: Option<&Row>,
        inserted: bool,
    ) {
        let before = self.latest.row(table, id);
        let changed: Vec<(String, Value)> = if WHOLE.contains(&table) {
            let row = after.clone().map_or(Value::Null, Value::Object);
            let changed = (before != after).then(|| (ROW.to_string(), row));
            changed.into_iter().collect()
        } else {
            let row = after.clone().expect("soft-deleted rows stay");
            let old = before.as_ref();
            row.into_iter()
                .filter(|(name, value)| {
                    old.is_none_or(|old| old[name] != *value)
                        || claims.is_some_and(|set| name == "deleted_at" || set.contains_key(name))
                })
                .collect()
        };
        if !changed.is_empty() {
            let time = if save.timed {
                self.last = (self.last + 1).max(save.now << 16);
                (self.last, save.device)
            } else {
                (0, 0)
            };
            for (column, value) in changed {
                let edit = Edit {
                    key: (table, id.to_string(), column),
                    time,
                    value,
                };
                self.latest.take(&edit);
                save.edits.push(edit);
            }
        }
        save.log.push(Logged {
            table,
            id: id.to_string(),
            inserted,
            before,
            after,
        });
    }

    fn save_op(&mut self, shape: &Shape, save: &mut Save, op: &Op) {
        let (table, id, values) = match op {
            Op::Insert { table, id, values }
            | Op::Update { table, id, values }
            | Op::Upsert { table, id, values } => (table, id, Some(values)),
            Op::Delete { table, id } => (table, id, None),
        };
        let table = TABLES
            .iter()
            .find(|spec| spec.name == table)
            .expect("table")
            .name;
        let before = self.latest.row(table, id);
        let Some(values) = values else {
            let after = if WHOLE.contains(&table) {
                None
            } else {
                let mut row = before.expect("a row to delete");
                row.insert("deleted_at".into(), json!(save.now));
                Some(row)
            };
            return self.write(save, (table, id), after, None, false);
        };
        let made = before.is_none();
        let upsert = matches!(op, Op::Upsert { .. });
        let mut row = before.unwrap_or_else(|| shape.defaults[table].clone());
        for (name, value) in values {
            shape.set(table, &mut row, name, value);
        }
        if made {
            if row.contains_key("created_at") {
                row.insert("created_at".into(), json!(save.now));
            }
        } else {
            if upsert && row.contains_key("deleted_at") {
                row.insert("deleted_at".into(), Value::Null);
            }
            if row.contains_key("user_edited_at") {
                row.insert("user_edited_at".into(), json!(save.now));
            }
            if values.contains_key("status") {
                keep_evergreen(table, &mut row);
            }
        }
        let claims = (upsert && !made).then_some(values);
        self.write(save, (table, id), Some(row), claims, made);
    }

    /// Takes back one save: a new row is deleted, and a changed field goes back
    /// unless it was changed again since.
    fn undo(&mut self, save: &mut Save, log: &[Logged]) {
        for Logged {
            table,
            id,
            inserted,
            before,
            after,
        } in log.iter().rev()
        {
            let Some(mut row) = self.latest.row(table, id) else {
                continue;
            };
            if *inserted {
                let left = (!WHOLE.contains(table)).then(|| {
                    row.insert("deleted_at".into(), json!(save.now));
                    row
                });
                self.write(save, (table, id), left, None, false);
                continue;
            }
            let Some(before) = before else { continue };
            let mut status = false;
            for (name, old) in before.iter().filter(|(name, _)| *name != "created_at") {
                let puts_back = after
                    .as_ref()
                    .is_none_or(|after| after[name] != *old && row[name] == after[name]);
                if puts_back {
                    row.insert(name.clone(), old.clone());
                    status |= name == "status";
                }
            }
            if status {
                keep_evergreen(table, &mut row);
            }
            self.write(save, (table, id), Some(row), None, false);
        }
    }

    fn merge(&mut self, edits: &[Edit]) {
        for edit in edits {
            self.latest.take(edit);
        }
    }
}

/// An evergreen task that is ticked stays to do (0036).
fn keep_evergreen(table: &str, row: &mut Row) {
    if table == "task_items" && row["evergreen"] == 1 && row["status"] == "done" {
        row.insert("status".into(), json!("todo"));
    }
}

struct Device {
    conn: Connection,
    model: Replica,
    /// The rows last written here, by either device: the likeliest to be next.
    recent: Vec<(&'static str, String)>,
    /// What it sent, as text: `mail[n]` is unit n + 1.
    mail: Vec<String>,
    drift: i64,
    online: bool,
    /// Still on an older Sirna than the other device.
    behind: bool,
}

struct World {
    seed: u64,
    step: usize,
    random: Random,
    time: i64,
    shape: Shape,
    devices: [Device; 2],
    /// Every edit there was, on both devices.
    all: Latest,
    made: usize,
    counts: Counts,
}

/// How often each thing that matters came up, so a run can't pass by never
/// getting there.
#[derive(Default, Debug)]
struct Counts {
    applied: usize,
    twice: usize,
    early: usize,
    held: usize,
    freed: usize,
    undone: usize,
    overtaken: usize,
}

/// One new database that every device starts as a copy of: running all the
/// migrations each time would take most of the test.
struct NewDatabase(PathBuf);

impl NewDatabase {
    fn make() -> Self {
        let name = format!("sirna-two-devices-{}", std::process::id());
        let dir = std::env::temp_dir().join(name);
        std::fs::create_dir_all(&dir).expect("folder");
        let new = Self(dir);
        let mut conn = Connection::open_in_memory().expect("open");
        db::configure(&conn).expect("pragmas");
        migrate::run(&mut conn, migrate::MIGRATIONS, 0).expect("migrate");
        let path = new.0.join("new.db");
        conn.execute("VACUUM INTO ?1", [path.to_string_lossy()])
            .expect("write");
        new
    }

    fn path(&self, seed: u64, device: &str) -> PathBuf {
        self.0.join(format!("{seed}-{device}.db"))
    }

    fn open(&self, seed: u64, device: &str) -> Connection {
        let path = self.path(seed, device);
        std::fs::copy(self.0.join("new.db"), &path).expect("copy");
        let conn = Connection::open(path).expect("open");
        db::configure(&conn).expect("pragmas");
        // It need not survive a power cut, and waiting for the disk is slow.
        conn.pragma_update(None, "synchronous", "OFF")
            .expect("pragma");
        conn
    }
}

impl Drop for NewDatabase {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A device's rows of one table by id, without what is its own.
fn rows(conn: &Connection, table: &str) -> BTreeMap<String, Row> {
    let spec = TABLES.iter().find(|spec| spec.name == table).expect("spec");
    db::query_json(conn, &format!("SELECT * FROM {table}"), &[])
        .expect("rows")
        .into_iter()
        .filter_map(|mut row| {
            let id = row.remove(spec.id_column)?.as_str()?.to_string();
            row.remove("updated_at");
            is_shared(table, &id).then_some((id, row))
        })
        .collect()
}

fn shared_tables() -> impl Iterator<Item = &'static str> {
    TABLES
        .iter()
        .map(|spec| spec.name)
        .filter(|name| *name == "core_settings" || is_shared(name, "x"))
}

fn count(conn: &Connection, sql: &str) -> i64 {
    conn.query_row(sql, [], |row| row.get(0)).expect("count")
}

fn object(value: Value) -> Row {
    match value {
        Value::Object(map) => map,
        _ => panic!("expected an object"),
    }
}

fn update(table: &str, id: &str, values: Row) -> Op {
    let (table, id) = (table.into(), id.into());
    Op::Update { table, id, values }
}

fn insert(table: &str, id: &str, values: Value) -> Op {
    let (table, id, values) = (table.into(), id.into(), object(values));
    Op::Insert { table, id, values }
}

fn upsert(table: &str, id: &str, values: Value) -> Op {
    let (table, id, values) = (table.into(), id.into(), object(values));
    Op::Upsert { table, id, values }
}

fn delete(table: &str, id: &str) -> Op {
    let (table, id) = (table.into(), id.into());
    Op::Delete { table, id }
}

impl World {
    /// A has been used for a while, some of it before sync was on. B starts
    /// from A's copy.
    fn new(seed: u64, new: &NewDatabase) -> Self {
        let (a, b) = (new.open(seed, "a"), new.open(seed, "b"));
        let shape = Shape::read(&a);
        // What the migrations made is there from the start, with no time.
        let mut start = Latest::default();
        for table in shared_tables() {
            for (id, row) in rows(&a, table) {
                let whole = WHOLE.contains(&table);
                let fields = if whole {
                    vec![(ROW.to_string(), Value::Object(row))]
                } else {
                    row.into_iter().collect()
                };
                for (column, value) in fields {
                    start.0.insert((table, id.clone(), column), ((0, 0), value));
                }
            }
        }
        let device = |conn| Device {
            conn,
            model: Replica {
                latest: start.clone(),
                last: 0,
                units: Vec::new(),
                seen: 0,
                held: Vec::new(),
                undoable: Vec::new(),
            },
            recent: Vec::new(),
            mail: Vec::new(),
            drift: 0,
            online: true,
            behind: false,
        };
        let mut world = Self {
            seed,
            step: 0,
            random: Random(seed),
            time: START,
            shape,
            devices: [device(a), device(b)],
            all: start.clone(),
            made: 0,
            counts: Counts::default(),
        };
        for device in 0..2 {
            world.devices[device].drift = world.random.range(-DRIFT, DRIFT);
        }
        for _ in 0..5 {
            world.edit(0, false);
        }
        enable(&world.devices[0].conn, "a").expect("enable");
        enable(&world.devices[1].conn, "b").expect("enable");
        for _ in 0..world.random.below(6) {
            world.edit(0, true);
        }
        world.first_copy();
        world
    }

    fn first_copy(&mut self) {
        let copy = copy::export(&self.devices[0].conn).expect("export");
        let text = serde_json::to_string(&copy).expect("write");
        let copy: FirstCopy = serde_json::from_str(&text).expect("read");
        let now = self.now(1);
        let [a, b] = &mut self.devices;
        copy::load(&b.conn, &copy, now).expect("load");
        assert_eq!(copy.seen_seq, a.model.units.len() as u64);
        b.model.latest = a.model.latest.clone();
        b.model.last = a.model.last;
        b.model.seen = a.model.units.len();
    }

    fn at(&self) -> String {
        format!("seed {}, step {}", self.seed, self.step)
    }

    /// The time on this device's clock.
    fn now(&self, device: usize) -> i64 {
        self.time + self.devices[device].drift
    }

    fn step(&mut self, step: usize) {
        self.step = step;
        // Now and then two things happen in the same millisecond.
        if self.random.chance(90) {
            self.time += self.random.range(1, 20 * MINUTE);
        }
        let device = self.random.below(2);
        match self.random.below(100) {
            0..50 => self.edit(device, true),
            50..58 => self.undo(device),
            58..64 => {
                let drift = self.devices[device].drift + self.random.range(-DRIFT, DRIFT);
                self.devices[device].drift = drift.clamp(-DRIFT, DRIFT);
            }
            64..72 => self.devices[device].online ^= true,
            72..84 => self.send(device),
            84..97 => {
                let most = 1 + self.random.below(5);
                self.fetch(device, most);
                self.answer(device);
            }
            97..99 => self.set_behind(device, !self.devices[device].behind),
            _ => self.retry(device),
        }
    }

    // --- Edits ---------------------------------------------------------------

    fn edit(&mut self, device: usize, timed: bool) {
        let mut save = self.start(device, timed);
        let mut ops = Vec::new();
        for _ in 0..if self.random.chance(20) { 2 } else { 1 } {
            for op in self.choose(device) {
                self.devices[device]
                    .model
                    .save_op(&self.shape, &mut save, &op);
                ops.push(op);
            }
        }
        self.made += 1;
        let context = format!("save:{}", self.made);
        let now = save.now;
        self.in_transaction(device, |conn| {
            apply_ops(conn, "user", Some(&context), &ops, now).expect("write");
        });
        let log = self.finish(device, save);
        self.devices[device].model.undoable.push((context, log));
    }

    fn undo(&mut self, device: usize) {
        let count = self.devices[device].model.undoable.len();
        if count == 0 {
            return;
        }
        // Mostly something recent, as people do.
        let recent = self.random.chance(70);
        let back = self.random.below(if recent { count.min(4) } else { count });
        let mut save = self.start(device, true);
        let model = &mut self.devices[device].model;
        let (context, log) = model.undoable.remove(count - 1 - back);
        model.undo(&mut save, &log);
        let now = save.now;
        self.in_transaction(device, |conn| {
            undo_context(conn, "user", &context, now).expect("undo");
        });
        self.finish(device, save);
        self.counts.undone += 1;
    }

    fn start(&self, device: usize, timed: bool) -> Save {
        Save {
            device,
            now: self.now(device),
            timed,
            edits: Vec::new(),
            log: Vec::new(),
        }
    }

    fn in_transaction(&self, device: usize, work: impl FnOnce(&Connection)) {
        let conn = &self.devices[device].conn;
        let txn = conn.unchecked_transaction().expect("begin");
        work(&txn);
        txn.commit().expect("commit");
    }

    /// Checks the rows just written and lets the edits count.
    fn finish(&mut self, device: usize, save: Save) -> Vec<Logged> {
        for logged in &save.log {
            self.check_row(device, logged.table, &logged.id);
            let row = (logged.table, logged.id.clone());
            self.devices[device].recent.push(row);
        }
        for edit in &save.edits {
            self.all.take(edit);
        }
        if save.timed && !save.edits.is_empty() {
            self.devices[device].model.units.push(save.edits);
        }
        save.log
    }

    fn check_row(&self, device: usize, table: &'static str, id: &str) {
        let spec = TABLES.iter().find(|spec| spec.name == table).expect("spec");
        let sql = format!("SELECT * FROM {table} WHERE {} = ?1", spec.id_column);
        let found = db::query_json(&self.devices[device].conn, &sql, &[json!(id)])
            .expect("read")
            .pop()
            .map(|mut row| {
                row.remove(spec.id_column);
                row.remove("updated_at");
                row
            });
        let expected = self.devices[device].model.latest.row(table, id);
        assert_eq!(
            found,
            expected,
            "{}: device {device}, {table} {id} (found, expected)",
            self.at()
        );
    }

    fn some_row(&mut self, device: usize, table: &'static str) -> Option<String> {
        if self.random.chance(60) {
            let recent = self.devices[device].recent.iter().rev();
            let ids: Vec<String> = recent
                .filter(|row| row.0 == table)
                .take(3)
                .map(|row| row.1.clone())
                .collect();
            if !ids.is_empty() {
                return Some(self.random.pick(&ids));
            }
        }
        let ids = self.devices[device].model.latest.ids(table);
        (!ids.is_empty()).then(|| self.random.pick(&ids))
    }

    fn new_id(&mut self, device: usize) -> String {
        self.made += 1;
        format!("{}{}", ["a", "b"][device], self.made)
    }

    fn some_fields(&mut self, table: &str) -> Row {
        let mut values = Row::new();
        for _ in 0..1 + self.random.below(3) {
            let (name, value) = match table {
                "task_items" => self.task_field(),
                "money_txns" => self.money_field(),
                _ => self.food_field(),
            };
            values.insert(name.into(), value);
        }
        values
    }

    fn word(&mut self) -> Value {
        json!(format!("word {}", self.random.below(40)))
    }

    fn task_field(&mut self) -> (&'static str, Value) {
        let small = json!(self.random.range(5, 90));
        match self.random.below(7) {
            0 | 1 => ("title", self.word()),
            2 => ("notes", self.random.pick(&[json!("a note"), Value::Null])),
            3 => ("estimate_min", self.random.pick(&[small, Value::Null])),
            4 | 5 => {
                let status = self.random.pick(&["todo", "done", "waiting", "someday"]);
                ("status", json!(status))
            }
            _ => ("evergreen", json!(self.random.below(2))),
        }
    }

    fn money_field(&mut self) -> (&'static str, Value) {
        match self.random.below(4) {
            0 | 1 => ("amount_minor", json!(self.random.range(-90_000, 90_000))),
            2 => ("description", self.word()),
            _ => {
                let ids = [json!("cat_food"), json!("cat_transport"), Value::Null];
                ("category_id", self.random.pick(&ids))
            }
        }
    }

    /// An amount as typed, sometimes whole, or as worked out, with every digit.
    fn amount(&mut self) -> Value {
        match self.random.below(3) {
            0 => json!(self.random.range(0, 40)),
            1 => json!(self.random.range(0, 400) as f64 / 10.0),
            _ => json!(self.random.range(1, 1 << 40) as f64 / 3e9),
        }
    }

    fn food_field(&mut self) -> (&'static str, Value) {
        let amount = self.amount();
        match self.random.below(6) {
            0 => ("name", self.word()),
            1 | 2 => ("protein", amount),
            3 => ("kcal", self.random.pick(&[amount, Value::Null])),
            4 => ("iron", self.random.pick(&[amount, Value::Null])),
            _ => ("position", json!(self.random.below(12))),
        }
    }

    /// What one thing done in the app writes.
    fn choose(&mut self, device: usize) -> Vec<Op> {
        let table = self
            .random
            .pick(&["task_items", "money_txns", "body_foods"]);
        match self.random.below(100) {
            0..16 => vec![self.make(device, table)],
            16..22 => self.transfer(device),
            22..42 => match self.some_row(device, table) {
                Some(id) => vec![update(table, &id, self.some_fields(table))],
                None => Vec::new(),
            },
            42..50 => {
                let id = self.some_row(device, table);
                id.map(|id| delete(table, &id)).into_iter().collect()
            }
            // Putting one back writes it as it should be.
            50..55 => match self.some_row(device, table) {
                Some(id) => {
                    let values = self.some_fields(table);
                    vec![upsert(table, &id, Value::Object(values))]
                }
                None => Vec::new(),
            },
            55..85 => vec![self.day_row(device)],
            _ => self.whole_row(device).into_iter().collect(),
        }
    }

    fn make(&mut self, device: usize, table: &'static str) -> Op {
        let id = self.new_id(device);
        let mut values = match table {
            "task_items" => json!({ "title": "new" }),
            "money_txns" => self.entry("cash", None),
            _ => json!({ "name": "new", "unit": "1 bowl", "protein": 1.5, "position": 9 }),
        };
        let fields = self.some_fields(table);
        values.as_object_mut().expect("object").extend(fields);
        insert(table, &id, values)
    }

    fn entry(&mut self, account: &str, transfer: Option<&str>) -> Value {
        json!({
            "account": account, "occurred_at": self.time, "local_date": DAYS[0],
            "amount_minor": self.random.range(1, 90_000), "description": "new",
            "transfer_id": transfer
        })
    }

    /// Both halves in one save, or both of an earlier one gone.
    fn transfer(&mut self, device: usize) -> Vec<Op> {
        let earlier: Vec<String> = self.devices[device]
            .model
            .latest
            .ids("money_txns")
            .iter()
            .filter_map(|id| id.strip_suffix(":out").map(String::from))
            .collect();
        if !earlier.is_empty() && self.random.chance(30) {
            let id = self.random.pick(&earlier);
            return ["out", "in"]
                .map(|half| delete("money_txns", &format!("{id}:{half}")))
                .into();
        }
        let id = self.new_id(device);
        let amount = self.random.range(1, 90_000);
        let mut ops = Vec::new();
        for (half, account, sign) in [("out", "cash", -1), ("in", "bank", 1)] {
            let mut values = self.entry(account, Some(&id));
            values["amount_minor"] = json!(sign * amount);
            ops.push(insert("money_txns", &format!("{id}:{half}"), values));
        }
        ops
    }

    /// Rows named after a day: both devices make them without knowing of the
    /// other's, and set them again with the same upsert.
    fn day_row(&mut self, device: usize) -> Op {
        let day = self.random.pick(DAYS);
        let (table, id, values) = match self.random.below(4) {
            0 => {
                let food = self.random.pick(&["egg", "milk", "soy"]);
                (
                    "body_food",
                    format!("{day}:{food}"),
                    json!({ "logical_date": day, "food_id": food, "servings": self.random.below(5) }),
                )
            }
            1 => (
                "body_weights",
                day.to_string(),
                json!({ "weight_g": self.random.range(600, 800) * 100 }),
            ),
            2 => {
                let set = 1 + self.random.below(3);
                let mut values = json!({
                    "logical_date": day, "exercise_id": "squat", "set_no": set
                });
                match self.random.below(3) {
                    0 => values["done"] = json!(self.random.below(2)),
                    1 => values["weight_g"] = json!(self.random.range(0, 40) * 2500),
                    _ => values["reps"] = json!(self.random.range(1, 12)),
                }
                ("body_sets", format!("{day}:squat:{set}"), values)
            }
            _ => {
                let values = match self.random.below(3) {
                    0 => json!({ "mode": "light", "reason": null }),
                    1 => json!({
                        "mode": "off", "reason": "sick", "stopped_at": self.time,
                        "resumed_at": null
                    }),
                    _ => json!({ "mode": "normal", "resumed_at": self.time }),
                };
                ("day_marks", day.to_string(), values)
            }
        };
        let there = self.devices[device].model.latest.row(table, &id).is_some();
        if there && self.random.chance(20) {
            return delete(table, &id);
        }
        upsert(table, &id, values)
    }

    fn whole_row(&mut self, device: usize) -> Option<Op> {
        let day = self.random.pick(DAYS);
        let (table, id, values) = match self.random.below(3) {
            0 => {
                let rate = self.random.range(100, 200);
                let value = json!({ "USD": rate }).to_string();
                let values = json!({ "value_json": value });
                ("core_settings", "money.rates".to_string(), values)
            }
            1 => {
                let place = 1 + self.random.below(3);
                let task = self.some_row(device, "task_items")?;
                let values = json!({
                    "logical_date": day, "position": place, "task_id": task, "chosen_by": "user"
                });
                ("task_daily_top", format!("{day}:{place}"), values)
            }
            _ => {
                let values = match self.random.below(3) {
                    0 => json!({ "status": "done" }),
                    1 => json!({ "energy": self.random.range(1, 3) }),
                    _ => json!({ "mind": self.word(), "status": "skipped" }),
                };
                ("day_reviews", day.to_string(), values)
            }
        };
        let there = self.devices[device].model.latest.row(table, &id).is_some();
        if there && self.random.chance(35) {
            return Some(delete(table, &id));
        }
        Some(upsert(table, &id, values))
    }

    // --- Sync ----------------------------------------------------------------

    /// Puts what waits in the mail. Sometimes the answer gets lost, and the
    /// same units are sent again later.
    fn send(&mut self, device: usize) {
        if !self.devices[device].online {
            return;
        }
        let most = 1 + self.random.below(12);
        let answered = self.random.chance(75);
        self.send_some(device, most, answered);
    }

    fn send_some(&mut self, device: usize, most: usize, answered: bool) {
        let at = self.at();
        let Device { conn, mail, .. } = &mut self.devices[device];
        let units = unit::take(conn, most).expect("take");
        for unit in &units {
            let place = usize::try_from(unit.seq).expect("small") - 1;
            match mail.get(place) {
                Some(text) => {
                    let sent: Unit = serde_json::from_str(text).expect("read");
                    assert_eq!(sent.changes, unit.changes, "{at}: sent again, but changed");
                }
                None => {
                    assert_eq!(place, mail.len(), "{at}: a gap in the numbers of {device}");
                    mail.push(serde_json::to_string(unit).expect("write"));
                }
            }
        }
        if let Some(last) = units.last().filter(|_| answered) {
            unit::sent(conn, last.seq).expect("sent");
        }
    }

    fn fetch(&mut self, device: usize, most: usize) {
        if !self.devices[device].online {
            return;
        }
        let there = self.devices[1 - device].mail.len();
        // One it has had already, and one too early: neither may do anything.
        let seen = self.devices[device].model.seen;
        if seen > 0 && self.random.chance(30) {
            let old = self.random.below(seen.min(there).max(1));
            if old < there {
                assert_eq!(self.deliver(device, old), Outcome::AlreadySeen);
                self.counts.twice += 1;
            }
        }
        if there > seen + 1 && self.random.chance(30) {
            let early = seen + 1 + self.random.below(there - seen - 1);
            let expected = seen as u64 + 1;
            assert_eq!(self.deliver(device, early), Outcome::Gap { expected });
            self.counts.early += 1;
        }
        for next in seen..there.min(seen.saturating_add(most)) {
            self.receive(device, next);
        }
    }

    /// Changes what just came in, soon enough that a wrong clock would matter.
    fn answer(&mut self, device: usize) {
        if self.random.chance(50) {
            self.edit(device, true);
        }
    }

    fn deliver(&self, device: usize, unit: usize) -> Outcome {
        let unit: Unit = serde_json::from_str(&self.devices[1 - device].mail[unit]).expect("read");
        apply(&self.devices[device].conn, &unit, self.now(device)).expect("apply")
    }

    /// The next unit from the other device.
    fn receive(&mut self, device: usize, next: usize) {
        let edits = self.devices[1 - device].model.units[next].clone();
        let outcome = self.deliver(device, next);
        let at = self.at();
        let model = &mut self.devices[device].model;
        model.seen += 1;
        // Held or not, what is done from now on is later.
        for edit in &edits {
            model.last = model.last.max(edit.time.0);
        }
        match outcome {
            Outcome::Applied => {
                self.counts.overtaken += edits
                    .iter()
                    .filter(|edit| {
                        let now = model.latest.0.get(&edit.key);
                        now.is_some_and(|(time, _)| *time > edit.time)
                    })
                    .count();
                model.merge(&edits);
                self.counts.applied += 1;
                self.check_unit(device, &edits);
                let rows = edits.iter().map(|edit| (edit.key.0, edit.key.1.clone()));
                self.devices[device].recent.extend(rows);
                self.devices[device].recent.dedup();
            }
            Outcome::Held { reason } => {
                // Only an older Sirna, or a unit that builds on one held for that.
                let waits = reason == HeldReason::NewerVersion || !model.held.is_empty();
                assert!(waits, "{at}: held on {device}: {reason:?}");
                model.held.push(next);
                self.counts.held += 1;
            }
            other => panic!("{at}: unit {} on {device}: {other:?}", next + 1),
        }
    }

    fn check_unit(&self, device: usize, edits: &[Edit]) {
        let mut rows: Vec<_> = edits.iter().map(|edit| (edit.key.0, &edit.key.1)).collect();
        rows.dedup();
        for (table, id) in rows {
            self.check_row(device, table, id);
        }
    }

    /// Stands in for a device that gets its update later than the other: it
    /// says it is one migration back, so newer units have to wait.
    fn set_behind(&mut self, device: usize, behind: bool) {
        let device = &mut self.devices[device];
        if device.behind == behind {
            return;
        }
        let version = unit::schema(&device.conn).expect("version");
        let version = if behind { version - 1 } else { version + 1 };
        device
            .conn
            .pragma_update(None, "user_version", version)
            .expect("version");
        device.behind = behind;
    }

    /// Once updated, everything held can go in.
    fn retry(&mut self, device: usize) {
        if self.devices[device].behind {
            return;
        }
        let now = self.now(device);
        let freed = retry_held(&self.devices[device].conn, now).expect("retry");
        let held = std::mem::take(&mut self.devices[device].model.held);
        assert_eq!(freed, held.len(), "{}: still held on {device}", self.at());
        self.counts.freed += freed;
        let mut edits = Vec::new();
        for unit in held {
            edits.extend_from_slice(&self.devices[1 - device].model.units[unit]);
        }
        self.devices[device].model.merge(&edits);
        self.check_unit(device, &edits);
    }

    // --- The end -------------------------------------------------------------

    fn settle(&mut self) {
        self.step = STEPS;
        for device in 0..2 {
            self.devices[device].online = true;
            self.set_behind(device, false);
        }
        for device in [0, 1] {
            self.send_some(device, usize::MAX, true);
        }
        for device in [1, 0] {
            self.fetch(device, usize::MAX);
            self.retry(device);
        }
    }

    fn check(&self) {
        let at = self.at();
        let [a, b] = &self.devices;
        for table in shared_tables() {
            let mut expected: BTreeMap<String, Row> = BTreeMap::new();
            for id in self.all.ids(table) {
                let row = self.all.row(table, &id).expect("a row");
                expected.insert(id, row);
            }
            let (on_a, on_b) = (rows(&a.conn, table), rows(&b.conn, table));
            for id in on_a.keys().chain(on_b.keys()).chain(expected.keys()) {
                let (a, b, expected) = (on_a.get(id), on_b.get(id), expected.get(id));
                assert_eq!(a, b, "{at}: A and B differ in {table} {id}");
                assert_eq!(a, expected, "{at}: both are wrong in {table} {id}");
            }
        }
        let stamps = |conn| {
            let sql = "SELECT * FROM sync_stamps ORDER BY table_name, row_id, column_name";
            db::query_json(conn, sql, &[]).expect("stamps")
        };
        assert!(stamps(&a.conn) == stamps(&b.conn), "{at}: stamps differ");
        for (name, device) in [("A", a), ("B", b)] {
            for table in ["sync_held", "sync_outbox"] {
                let left = count(&device.conn, &format!("SELECT count(*) FROM {table}"));
                assert_eq!(left, 0, "{at}: {table} on {name}");
            }
            let broken = "SELECT count(*) FROM pragma_foreign_key_check";
            assert_eq!(count(&device.conn, broken), 0, "{at}: keys on {name}");
            // Nothing extra was sent, such as what came from the other device.
            assert_eq!(device.mail.len(), device.model.units.len(), "{at}: {name}");
        }
    }
}

fn run(seed: u64, new: &NewDatabase) -> Counts {
    let mut world = World::new(seed, new);
    for step in 0..STEPS {
        world.step(step);
    }
    world.settle();
    world.check();
    let counts = std::mem::take(&mut world.counts);
    drop(world);
    for device in ["a", "b"] {
        std::fs::remove_file(new.path(seed, device)).expect("remove");
    }
    counts
}

#[test]
fn two_devices_agree_whatever_happens() {
    let mut total = Counts::default();
    let new = &NewDatabase::make();
    let workers = std::thread::available_parallelism().map_or(1, |n| n.get() as u64);
    std::thread::scope(|scope| {
        let runs: Vec<_> = (0..workers)
            .map(|worker| {
                scope.spawn(move || {
                    let seeds = (1..=SEEDS).filter(|seed| seed % workers == worker);
                    seeds.map(|seed| run(seed, new)).collect::<Vec<_>>()
                })
            })
            .collect();
        for counts in runs.into_iter().flat_map(|run| run.join().expect("a seed")) {
            total.applied += counts.applied;
            total.twice += counts.twice;
            total.early += counts.early;
            total.held += counts.held;
            total.freed += counts.freed;
            total.undone += counts.undone;
            total.overtaken += counts.overtaken;
        }
    });
    println!("{total:?}");
    let Counts {
        applied,
        twice,
        early,
        held,
        freed,
        undone,
        overtaken,
    } = total;
    for times in [applied, twice, early, held, freed, undone, overtaken] {
        assert!(times > 100, "{total:?}");
    }
}
