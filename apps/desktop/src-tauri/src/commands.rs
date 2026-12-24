//! Commands the webview may call (plan §4.5). Which window may call which is
//! set in `capabilities/*.json` (the capture box gets capture and read only).

use serde_json::{Map, Value};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

use crate::clock;
use crate::db::{self, Db};
use crate::hotkey::CapturePressedAt;
use crate::secrets;
use crate::tx::{self, Op};
use sirna_core::sync::record::Recorder;

/// Tells open windows (and later the tray) which tables changed.
fn emit_changed(app: &AppHandle, tables: Vec<String>) {
    if let Err(error) = app.emit("data-changed", tables) {
        log::warn!("could not emit data-changed: {error}");
    }
}

fn tables_of(ops: &[Op]) -> Vec<String> {
    let mut tables: Vec<String> = ops
        .iter()
        .map(|op| match op {
            Op::Insert { table, .. }
            | Op::Update { table, .. }
            | Op::Delete { table, .. }
            | Op::Upsert { table, .. } => table.clone(),
        })
        .collect();
    tables.sort();
    tables.dedup();
    tables
}

/// A capture may only add tasks, notes and money, tick or skip a block
/// (`gym done`, plan §3.5: its status and nothing else), move a task's day
/// (smart capture, ADR-0014), set the prayer city (`I'm in Adama`, T-092),
/// mark a day off or light (`off tue`, T-094) and learn or forget a phrase
/// for an area (T-091). Anything else (other deletes, other settings) goes
/// through db_tx, which the capture window can't call.
pub fn capture_ops_allowed(ops: &[Op]) -> bool {
    ops.iter().all(|op| match op {
        Op::Insert { table, .. } => matches!(
            table.as_str(),
            "task_items"
                | "note_items"
                | "money_txns"
                | "money_loans"
                | "project_items"
                | "savings_entries"
        ),
        // `off tue`, `light fri` (T-094): a day's mode and reason, nothing else.
        Op::Upsert { table, id, values } if table == "day_marks" => {
            is_iso_date(id)
                && !values.is_empty()
                && values.iter().all(|(key, value)| match key.as_str() {
                    "mode" => matches!(value.as_str(), Some("normal" | "light" | "off" | "crunch")),
                    "reason" => {
                        value.is_null()
                            || matches!(
                                value.as_str(),
                                Some("user" | "sick" | "emergency" | "family" | "holiday")
                            )
                    }
                    _ => false,
                })
        }
        // Your words for an area (T-091), learned with the capture that taught them.
        Op::Upsert { table, values, .. } if table == "capture_aliases" => {
            alias_values_allowed(values)
        }
        Op::Delete { table, .. } => table == "capture_aliases",
        // `I'm in Adama` (T-092): only the prayer city, only a known one.
        Op::Upsert { table, id, values } => {
            table == "core_settings"
                && id == "prayer.city"
                && values.len() == 1
                && matches!(
                    values.get("value_json").and_then(Value::as_str),
                    Some("\"addis\"" | "\"adama\"")
                )
        }
        Op::Update { table, values, .. } if table == "day_blocks" => {
            !values.is_empty()
                && values.iter().all(|(key, value)| {
                    key == "status" && matches!(value.as_str(), Some("done" | "skipped"))
                })
        }
        // Smart capture (ADR-0014): `move` and `finish by` change a task's day, nothing
        // else. A timed task's due and reminder instants move with it. `payroll by wed`
        // sets the finish-by the week packer makes room for (T-096).
        Op::Update { table, values, .. } if table == "task_items" => {
            !values.is_empty()
                && values.iter().all(|(key, value)| match key.as_str() {
                    "due_date" | "planned_date" | "finish_by" => {
                        value.is_null() || value.as_str().is_some_and(is_iso_date)
                    }
                    "due_at" | "remind_at" => value.is_null() || value.is_i64(),
                    _ => false,
                })
        }
        _ => false,
    })
}

fn is_iso_date(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() == 10
        && bytes.iter().enumerate().all(|(index, byte)| match index {
            4 | 7 => *byte == b'-',
            _ => byte.is_ascii_digit(),
        })
}

/// What a capture's undo or fix can change, for `data-changed`.
pub const CAPTURE_TABLES: [&str; 7] = [
    "core_raw_items",
    "core_settings",
    "task_items",
    "note_items",
    "money_txns",
    "day_blocks",
    "capture_aliases",
];

/// A learned phrase as the capture box writes it: an area, a hit count, who taught it.
fn alias_values_allowed(values: &Map<String, Value>) -> bool {
    values.len() == 4
        && values.get("kind").and_then(Value::as_str) == Some("area")
        && values
            .get("target_id")
            .and_then(Value::as_str)
            .is_some_and(|id| !id.is_empty())
        && values
            .get("hits")
            .and_then(Value::as_i64)
            .is_some_and(|hits| hits >= 0)
        && matches!(
            values.get("origin").and_then(Value::as_str),
            Some("user" | "ai")
        )
}

/// Stores the raw line and its records inside an open transaction.
fn store_capture(
    txn: &rusqlite::Transaction<'_>,
    raw_text: &str,
    ops: &[Op],
    parser: Option<&str>,
    now: i64,
) -> Result<i64, String> {
    let mut recorder = Recorder::start(txn, "user").map_err(|error| error.to_string())?;
    store_capture_in(txn, &mut recorder, raw_text, ops, parser, now)
}

/// `store_capture` as one part of a bigger save.
fn store_capture_in(
    txn: &rusqlite::Transaction<'_>,
    recorder: &mut Recorder,
    raw_text: &str,
    ops: &[Op],
    parser: Option<&str>,
    now: i64,
) -> Result<i64, String> {
    let raw_id = db::insert_capture(txn, raw_text, now).map_err(|error| error.to_string())?;
    if !ops.is_empty() {
        let context = format!("capture:{raw_id}");
        tx::apply_ops_in(txn, recorder, "user", Some(&context), ops, now)
            .map_err(|error| error.to_string())?;
        db::mark_parsed(txn, raw_id, parser, now).map_err(|error| error.to_string())?;
    }
    Ok(raw_id)
}

fn check_capture(raw_text: &str, ops: &[Op]) -> Result<(), String> {
    if raw_text.trim().is_empty() {
        return Err("Nothing to save".into());
    }
    if !capture_ops_allowed(ops) {
        return Err("A capture can only add tasks, notes, money, ideas or savings".into());
    }
    Ok(())
}

/// Saves a capture exactly as typed, plus the records the parser made from
/// it, in one transaction (plan §5.1 rule 1). The records are logged under
/// `capture:<raw id>` so the whole capture can be undone.
#[tauri::command]
pub fn capture_commit(
    raw_text: String,
    ops: Option<Vec<Op>>,
    parser: Option<String>,
    refused: Option<String>,
    app: AppHandle,
    db: State<'_, Db>,
) -> Result<i64, String> {
    let ops = ops.unwrap_or_default();
    check_capture(&raw_text, &ops)?;
    let now = clock::now_ms();
    let raw_id = {
        let mut conn = db.write.lock();
        let txn = conn.transaction().map_err(|error| error.to_string())?;
        let raw_id = store_capture(&txn, &raw_text, &ops, parser.as_deref(), now)?;
        // Refused (a take-out bigger than the goal holds): kept, marked failed.
        if let (true, Some(why)) = (ops.is_empty(), refused.as_deref()) {
            db::mark_refused(&txn, raw_id, why).map_err(|error| error.to_string())?;
        }
        txn.commit().map_err(|error| error.to_string())?;
        raw_id
    };
    let mut tables = tables_of(&ops);
    tables.push("core_raw_items".into());
    emit_changed(&app, tables);
    Ok(raw_id)
}

/// Fixing a capture (Up arrow): undo the old one and save the new one in one
/// transaction, so a failed save never leaves the old capture undone.
#[tauri::command]
pub fn capture_replace(
    raw_id: i64,
    raw_text: String,
    ops: Option<Vec<Op>>,
    parser: Option<String>,
    app: AppHandle,
    db: State<'_, Db>,
) -> Result<i64, String> {
    let ops = ops.unwrap_or_default();
    check_capture(&raw_text, &ops)?;
    let now = clock::now_ms();
    let new_id = {
        let mut conn = db.write.lock();
        let txn = conn.transaction().map_err(|error| error.to_string())?;
        let new_id = replace_in(&txn, raw_id, &raw_text, &ops, parser.as_deref(), now)?;
        txn.commit().map_err(|error| error.to_string())?;
        new_id
    };
    emit_changed(&app, CAPTURE_TABLES.map(String::from).to_vec());
    Ok(new_id)
}

/// The fix itself, inside an open transaction: undo the old capture, save the
/// new one, and carry the old task's project, parent and steps over to the
/// new task (time-first §2: "read chapter 5" → "read chapter 6" keeps its
/// project). The links are read before the undo, since undoing an earlier fix
/// takes back the links it carried. They are logged under the new capture
/// with only the carried columns as "before", so undoing it puts back the
/// links and not `user_edited_at`; undo already skips columns edited since.
/// One recorder throughout, so the other device gets the whole fix or none of it.
fn replace_in(
    txn: &rusqlite::Transaction<'_>,
    raw_id: i64,
    raw_text: &str,
    ops: &[Op],
    parser: Option<&str>,
    now: i64,
) -> Result<i64, String> {
    let old_context = format!("capture:{raw_id}");
    if let Some(blocked) = undo_blocked(txn, raw_id, "fix")? {
        return Err(blocked);
    }
    let links = match captured_task(txn, &old_context)? {
        Some(old) => Some(task_links(txn, &old)?),
        None => None,
    };
    let mut recorder = Recorder::start(txn, "user").map_err(|error| error.to_string())?;
    tx::undo_context_in(txn, &mut recorder, "user", &old_context, now)
        .map_err(|error| error.to_string())?;
    db::mark_ignored(txn, raw_id).map_err(|error| error.to_string())?;
    let new_id = store_capture_in(txn, &mut recorder, raw_text, ops, parser, now)?;
    let carried = links.map_or_else(Vec::new, |links| carry_task_links(&links, ops));
    if !carried.is_empty() {
        let context = format!("capture:{new_id}");
        let logged_before: i64 = txn
            .query_row(
                "SELECT COALESCE(MAX(id), 0) FROM core_activity",
                [],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())?;
        tx::apply_ops_in(txn, &mut recorder, "user", Some(&context), &carried, now)
            .map_err(|error| error.to_string())?;
        keep_only_carried_columns(txn, &context, logged_before, &carried)?;
    }
    Ok(new_id)
}

/// Trims the "before" of each carried update to the columns it set, so undo
/// puts back only the carried columns, not `user_edited_at`.
fn keep_only_carried_columns(
    conn: &rusqlite::Connection,
    context: &str,
    after_id: i64,
    carried: &[Op],
) -> Result<(), String> {
    let rows: Vec<(i64, String, Option<String>)> = {
        let mut statement = conn
            .prepare(
                "SELECT id, entity_id, before_json FROM core_activity
                 WHERE context = ?1 AND id > ?2 AND action = 'update' AND entity_type = 'task_items'",
            )
            .map_err(|error| error.to_string())?;
        statement
            .query_map(rusqlite::params![context, after_id], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })
            .and_then(Iterator::collect)
            .map_err(|error| error.to_string())?
    };
    for (row_id, entity_id, before) in rows {
        let Some(Op::Update { values, .. }) = carried
            .iter()
            .find(|op| matches!(op, Op::Update { id, .. } if *id == entity_id))
        else {
            continue;
        };
        let Some(Value::Object(before)) = before.and_then(|text| serde_json::from_str(&text).ok())
        else {
            continue;
        };
        let trimmed: Map<String, Value> = values
            .keys()
            .map(|name| {
                (
                    name.clone(),
                    before.get(name).cloned().unwrap_or(Value::Null),
                )
            })
            .collect();
        conn.execute(
            "UPDATE core_activity SET before_json = ?1 WHERE id = ?2",
            rusqlite::params![Value::Object(trimmed).to_string(), row_id],
        )
        .map_err(|error| error.to_string())?;
    }
    Ok(())
}

/// The one task a capture made, when it made exactly one.
fn captured_task(conn: &rusqlite::Connection, context: &str) -> Result<Option<String>, String> {
    let mut statement = conn
        .prepare(
            "SELECT entity_id FROM core_activity
             WHERE context = ?1 AND entity_type = 'task_items' AND action = 'insert'",
        )
        .map_err(|error| error.to_string())?;
    let ids: Vec<String> = statement
        .query_map([context], |row| row.get(0))
        .and_then(Iterator::collect)
        .map_err(|error| error.to_string())?;
    Ok(if ids.len() == 1 {
        ids.into_iter().next()
    } else {
        None
    })
}

/// A task's project, parent, step number and steps, as they are now.
struct TaskLinks {
    project: Option<String>,
    parent: Option<String>,
    step: Option<i64>,
    steps: Vec<String>,
}

fn task_links(conn: &rusqlite::Connection, id: &str) -> Result<TaskLinks, String> {
    let (project, parent, step) = conn
        .query_row(
            "SELECT project_id, parent_id, step_no FROM task_items WHERE id = ?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .map_err(|error| error.to_string())?;
    let mut statement = conn
        .prepare("SELECT id FROM task_items WHERE parent_id = ?1 AND deleted_at IS NULL")
        .map_err(|error| error.to_string())?;
    let steps = statement
        .query_map([id], |row| row.get(0))
        .and_then(Iterator::collect)
        .map_err(|error| error.to_string())?;
    Ok(TaskLinks {
        project,
        parent,
        step,
        steps,
    })
}

/// Updates that give the new task the old one's project, parent and step
/// number (unless the fix set them) and move the old task's steps under it.
fn carry_task_links(links: &TaskLinks, ops: &[Op]) -> Vec<Op> {
    let inserted: Vec<(&String, &Map<String, Value>)> = ops
        .iter()
        .filter_map(|op| match op {
            Op::Insert { table, id, values } if table == "task_items" => Some((id, values)),
            _ => None,
        })
        .collect();
    let [(new_id, new_values)] = inserted.as_slice() else {
        return Vec::new();
    };
    let unset = |name: &str| new_values.get(name).is_none_or(Value::is_null);
    let mut carried = Map::new();
    if let Some(project) = links.project.clone().filter(|_| unset("project_id")) {
        carried.insert("project_id".into(), Value::from(project));
    }
    if let Some(parent) = links.parent.clone().filter(|_| unset("parent_id")) {
        carried.insert("parent_id".into(), Value::from(parent));
    }
    if let Some(step) = links.step.filter(|_| unset("step_no")) {
        carried.insert("step_no".into(), Value::from(step));
    }
    let mut out = Vec::new();
    if !carried.is_empty() {
        out.push(Op::Update {
            table: "task_items".into(),
            id: (*new_id).clone(),
            values: carried,
        });
    }
    for step_id in &links.steps {
        let mut values = Map::new();
        values.insert("parent_id".into(), Value::from((*new_id).clone()));
        out.push(Op::Update {
            table: "task_items".into(),
            id: step_id.clone(),
            values,
        });
    }
    out
}

/// Shared with the capture bar (src/capture/fix.ts).
const UNDO_BLOCKED_SQL: &str = include_str!("../../src/capture/queries/undo_blocked.sql");

/// Why undoing or fixing a capture would throw something away, or None
/// (F2, F65): a record you have changed since (ticked, edited, deleted), or an
/// account it moved that you have checked since. The same words as
/// `undoBlocked` in src/capture/fix.ts, which the capture bar checks first.
pub(crate) fn undo_blocked(
    conn: &rusqlite::Connection,
    raw_id: i64,
    verb: &str,
) -> Result<Option<String>, String> {
    let mut statement = conn
        .prepare(UNDO_BLOCKED_SQL)
        .map_err(|error| error.to_string())?;
    let rows: Vec<(String, bool, bool, bool, Option<String>)> = statement
        .query_map([format!("capture:{raw_id}")], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
            ))
        })
        .and_then(Iterator::collect)
        .map_err(|error| error.to_string())?;
    let inserted: Vec<_> = rows.iter().filter(|row| row.1).collect();
    if !inserted.is_empty() && inserted.iter().all(|row| row.2) {
        return Ok(Some(format!("Nothing to {verb}: you've deleted it since.")));
    }
    if let Some((table, ..)) = rows.iter().find(|row| row.3) {
        let text = match table.as_str() {
            "project_items" => "You've changed this project since. Edit it on Projects.",
            "task_items" => "You've changed this task since. Edit it on Plan > Tasks.",
            "money_txns" => "You've changed this entry since. Edit it on Money.",
            "money_loans" => "This loan has changed since. Edit it on Money > Lent and owed.",
            "note_items" => "You've changed this note since. Edit it on Notes.",
            "note_items:cheat" => "You've changed this line since. Edit it on Plan > Cheat sheets.",
            "day_blocks" => "You've changed this block since. Edit it on Today.",
            "day_marks" => "This day has changed since. Change it on Today.",
            "savings_entries" => "You've changed this saving since. Edit it on Money.",
            "core_settings" => "Away has changed since. Set it on Today.",
            "core_settings:prayer.city" => {
                "The prayer city has changed since. Set it from the tray or in Settings."
            }
            _ => "You've changed this since.",
        };
        return Ok(Some(text.to_string()));
    }
    if let Some(account) = rows.iter().find_map(|row| row.4.as_ref()) {
        let action = if verb == "undo" { "Undo" } else { "Fix" };
        return Ok(Some(format!(
            "You checked {account} since. {action} it on Money > Ledger, then check {account} again."
        )));
    }
    Ok(None)
}

/// Undoes a capture inside an open transaction and marks it ignored, unless
/// that would throw away a later change (the capture bar and the tray).
pub(crate) fn undo_capture_in(
    txn: &rusqlite::Transaction<'_>,
    raw_id: i64,
    now: i64,
) -> Result<usize, String> {
    if let Some(blocked) = undo_blocked(txn, raw_id, "undo")? {
        return Err(blocked);
    }
    let undone = tx::undo_context(txn, "user", &format!("capture:{raw_id}"), now)
        .map_err(|error| error.to_string())?;
    db::mark_ignored(txn, raw_id).map_err(|error| error.to_string())?;
    Ok(undone.changes)
}

/// Undoes everything a capture created or changed, and marks it ignored.
#[tauri::command]
pub fn capture_undo(raw_id: i64, app: AppHandle, db: State<'_, Db>) -> Result<usize, String> {
    let now = clock::now_ms();
    let undone = {
        let mut conn = db.write.lock();
        let txn = conn.transaction().map_err(|error| error.to_string())?;
        let undone = undo_capture_in(&txn, raw_id, now)?;
        txn.commit().map_err(|error| error.to_string())?;
        undone
    };
    emit_changed(&app, CAPTURE_TABLES.map(String::from).to_vec());
    Ok(undone)
}

/// True when the first statement word, after any comments, is SELECT or WITH.
/// The connection is query_only anyway; this keeps the intent clear.
fn is_read_query(sql: &str) -> bool {
    let mut rest = sql;
    loop {
        rest = rest.trim_start();
        if let Some(after) = rest.strip_prefix("--") {
            rest = after.split_once('\n').map_or("", |(_, tail)| tail);
        } else if let Some(after) = rest.strip_prefix("/*") {
            rest = after.split_once("*/").map_or("", |(_, tail)| tail);
        } else {
            break;
        }
    }
    let first_word = rest
        .split(|c: char| c.is_whitespace() || c == '(')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    first_word == "select" || first_word == "with"
}

#[cfg(test)]
mod tests {
    use super::{capture_ops_allowed, is_read_query};
    use crate::tx::{self, Op};
    use serde_json::{Map, Value};

    /// Every `AiTaskId` the webview can send is one the gate accepts, and no more:
    /// a missing one is refused as unknown-task at run time.
    #[test]
    fn ai_tasks_match_the_webview_task_ids() {
        let source = include_str!("../../src/features/ai/task.ts");
        let start = source
            .find("export type AiTaskId =")
            .expect("AiTaskId in task.ts");
        let union = &source[start..];
        let union = &union[..union.find(';').expect("AiTaskId ends with ;")];
        let mut webview: Vec<&str> = union.split('"').skip(1).step_by(2).collect();
        let mut gate: Vec<&str> = super::AI_TASKS.to_vec();
        webview.sort_unstable();
        gate.sort_unstable();
        assert!(!webview.is_empty());
        assert_eq!(gate, webview);
    }

    #[test]
    fn cant_now_opens_only_for_a_task_id() {
        use super::cant_now_screen;
        assert_eq!(
            cant_now_screen("01JABCDEF").as_deref(),
            Some("cantnow:01JABCDEF")
        );
        assert_eq!(cant_now_screen("a-b_c").as_deref(), Some("cantnow:a-b_c"));
        assert_eq!(cant_now_screen(""), None);
        assert_eq!(
            cant_now_screen("bar-task:learn").as_deref(),
            Some("cantnow:bar-task:learn")
        );
        assert_eq!(cant_now_screen("a b"), None);
        assert_eq!(cant_now_screen(&"a".repeat(65)), None);
    }

    #[test]
    fn captures_may_only_insert_tasks_notes_money_and_ideas() {
        let insert = |table: &str| Op::Insert {
            table: table.into(),
            id: "x".into(),
            values: Map::new(),
        };
        assert!(capture_ops_allowed(&[
            insert("task_items"),
            insert("money_txns"),
            insert("note_items"),
            insert("project_items"),
            insert("savings_entries")
        ]));
        assert!(!capture_ops_allowed(&[insert("area_items")]));
        assert!(!capture_ops_allowed(&[insert("core_settings")]));
        assert!(!capture_ops_allowed(&[Op::Delete {
            table: "task_items".into(),
            id: "x".into()
        }]));
        assert!(!capture_ops_allowed(&[Op::Update {
            table: "task_items".into(),
            id: "x".into(),
            values: Map::new()
        }]));
        // `gym done`: a block's status, and nothing else about it.
        let block = |key: &str, value: &str| {
            let mut values = Map::new();
            values.insert(key.into(), value.into());
            Op::Update {
                table: "day_blocks".into(),
                id: "b".into(),
                values,
            }
        };
        assert!(capture_ops_allowed(&[block("status", "done")]));
        assert!(capture_ops_allowed(&[block("status", "skipped")]));
        assert!(!capture_ops_allowed(&[block("status", "planned")]));
        assert!(!capture_ops_allowed(&[block("title", "x")]));
        // `payroll by wed` (T-096): a task's finish-by, a date or nothing.
        let task = |key: &str, value: Value| {
            let mut values = Map::new();
            values.insert(key.into(), value);
            Op::Update {
                table: "task_items".into(),
                id: "t".into(),
                values,
            }
        };
        assert!(capture_ops_allowed(&[task(
            "finish_by",
            "2026-12-02".into()
        )]));
        assert!(capture_ops_allowed(&[task("finish_by", Value::Null)]));
        assert!(!capture_ops_allowed(&[task("finish_by", "wed".into())]));
        assert!(!capture_ops_allowed(&[task("planned_by", "user".into())]));
    }

    #[test]
    fn captures_may_learn_and_forget_a_phrase_for_an_area() {
        let alias = |kind: &str, hits: i64, origin: &str| {
            let mut values = Map::new();
            values.insert("kind".into(), kind.into());
            values.insert("target_id".into(), "jobb".into());
            values.insert("hits".into(), hits.into());
            values.insert("origin".into(), origin.into());
            Op::Upsert {
                table: "capture_aliases".into(),
                id: "the client".into(),
                values,
            }
        };
        assert!(capture_ops_allowed(&[alias("area", 1, "user")]));
        assert!(capture_ops_allowed(&[alias("area", 2, "ai")]));
        assert!(!capture_ops_allowed(&[alias("place", 1, "user")]));
        assert!(!capture_ops_allowed(&[alias("area", -1, "user")]));
        assert!(!capture_ops_allowed(&[alias("area", 1, "admin")]));
        assert!(capture_ops_allowed(&[Op::Delete {
            table: "capture_aliases".into(),
            id: "the client".into()
        }]));
    }

    fn city(id: &str, json: &str) -> Op {
        let mut values = Map::new();
        values.insert("value_json".into(), json.into());
        Op::Upsert {
            table: "core_settings".into(),
            id: id.into(),
            values,
        }
    }

    #[test]
    fn a_capture_may_set_only_the_prayer_city() {
        assert!(capture_ops_allowed(&[city("prayer.city", "\"adama\"")]));
        assert!(capture_ops_allowed(&[city("prayer.city", "\"addis\"")]));
        assert!(!capture_ops_allowed(&[city("prayer.city", "\"custom\"")]));
        assert!(!capture_ops_allowed(&[city("prayer.lat", "9")]));
        assert!(!capture_ops_allowed(&[city("ui.theme", "\"dark\"")]));
    }

    #[test]
    fn undoing_a_city_capture_puts_the_old_city_back() {
        let mut conn = capture_db();
        let txn = conn.transaction().unwrap();
        let read = |txn: &rusqlite::Transaction<'_>| {
            crate::db::setting_string(txn, "prayer.city").unwrap_or_default()
        };
        let first = super::store_capture(
            &txn,
            "in adama",
            &[city("prayer.city", "\"adama\"")],
            None,
            1,
        )
        .unwrap();
        let second = super::store_capture(
            &txn,
            "in addis",
            &[city("prayer.city", "\"addis\"")],
            None,
            2,
        )
        .unwrap();
        assert_eq!(read(&txn), "addis");
        super::undo_capture_in(&txn, second, 3).unwrap();
        assert_eq!(read(&txn), "adama");
        super::undo_capture_in(&txn, first, 4).unwrap();
        assert_eq!(read(&txn), "");
    }

    #[test]
    fn a_city_changed_since_blocks_undo_with_its_own_words() {
        let mut conn = capture_db();
        let txn = conn.transaction().unwrap();
        let raw = super::store_capture(
            &txn,
            "in adama",
            &[city("prayer.city", "\"adama\"")],
            None,
            1,
        )
        .unwrap();
        // The tray's Location menu writes outside any capture.
        crate::tx::apply_ops(
            &txn,
            "user",
            Some("tray"),
            &[city("prayer.city", "\"addis\"")],
            2,
        )
        .unwrap();
        assert_eq!(
            super::undo_blocked(&txn, raw, "undo").unwrap().as_deref(),
            Some("The prayer city has changed since. Set it from the tray or in Settings.")
        );
    }

    #[test]
    fn smart_capture_may_move_a_task() {
        let update = |table: &str, key: &str, value: Value| {
            let mut values = Map::new();
            values.insert(key.into(), value);
            Op::Update {
                table: table.into(),
                id: "t".into(),
                values,
            }
        };
        assert!(capture_ops_allowed(&[update(
            "task_items",
            "due_date",
            "2026-12-01".into()
        )]));
        assert!(capture_ops_allowed(&[update(
            "task_items",
            "planned_date",
            Value::Null
        )]));
        assert!(!capture_ops_allowed(&[update(
            "task_items",
            "due_date",
            "fri".into()
        )]));
        assert!(capture_ops_allowed(&[update(
            "task_items",
            "due_at",
            1_764_900_000_000_i64.into()
        )]));
        assert!(capture_ops_allowed(&[update(
            "task_items",
            "remind_at",
            Value::Null
        )]));
        assert!(!capture_ops_allowed(&[update(
            "task_items",
            "due_at",
            "10:00".into()
        )]));
        assert!(!capture_ops_allowed(&[update(
            "task_items",
            "title",
            "x".into()
        )]));
        assert!(!capture_ops_allowed(&[update(
            "task_items",
            "status",
            "done".into()
        )]));
    }

    #[test]
    fn a_capture_may_mark_a_day_and_nothing_more() {
        let mark = |id: &str, pairs: &[(&str, Value)]| {
            let mut values = Map::new();
            for (key, value) in pairs {
                values.insert((*key).into(), value.clone());
            }
            Op::Upsert {
                table: "day_marks".into(),
                id: id.into(),
                values,
            }
        };
        assert!(capture_ops_allowed(&[mark(
            "2026-12-01",
            &[("mode", "off".into()), ("reason", "user".into())]
        )]));
        assert!(capture_ops_allowed(&[mark(
            "2026-12-04",
            &[("mode", "light".into()), ("reason", Value::Null)]
        )]));
        // Calling off goes through day_call_off, never a capture's own ops.
        assert!(!capture_ops_allowed(&[mark(
            "2026-12-01",
            &[("mode", "off".into()), ("stopped_at", 1.into())]
        )]));
        assert!(!capture_ops_allowed(&[mark(
            "2026-12-01",
            &[("mode", "away".into())]
        )]));
        assert!(!capture_ops_allowed(&[mark(
            "2026-12-01",
            &[("reason", "blank".into())]
        )]));
        assert!(!capture_ops_allowed(&[mark(
            "tue",
            &[("mode", "off".into())]
        )]));
        assert!(!capture_ops_allowed(&[mark("2026-12-01", &[])]));
    }

    #[test]
    fn reads_are_allowed_after_comments() {
        assert!(is_read_query("SELECT 1"));
        assert!(is_read_query("  with x as (select 1) select * from x"));
        assert!(is_read_query("-- note\n-- more\nSELECT 1"));
        assert!(is_read_query("/* block */ select 1"));
    }

    #[test]
    fn writes_are_refused() {
        assert!(!is_read_query("DELETE FROM task_items"));
        assert!(!is_read_query("-- SELECT\nUPDATE x SET y = 1"));
        assert!(!is_read_query("-- only a comment"));
    }

    #[test]
    fn fixing_a_task_capture_keeps_its_project_parent_and_steps() {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::configure(&conn).unwrap();
        crate::migrate::run(&mut conn, crate::migrate::MIGRATIONS, 0).unwrap();
        let task = |id: &str, title: &str| {
            let mut values = Map::new();
            values.insert("title".into(), title.into());
            vec![Op::Insert {
                table: "task_items".into(),
                id: id.into(),
                values,
            }]
        };
        let txn = conn.transaction().unwrap();
        let raw = super::store_capture(
            &txn,
            "read chapter 5",
            &task("t5", "read chapter 5"),
            None,
            1,
        )
        .unwrap();
        // Later, on the Projects page: the task joins a project as step 2 of
        // another task, and gets a step of its own.
        txn.execute_batch(
            "UPDATE task_items SET project_id = 'p1', parent_id = 'big', step_no = 2 WHERE id = 't5';
             INSERT INTO task_items (id, title, parent_id, step_no, created_at, updated_at)
               VALUES ('s1', 'take notes', 't5', 1, 0, 0);",
        )
        .unwrap();
        let fixed = super::replace_in(
            &txn,
            raw,
            "read chapter 6",
            &task("t6", "read chapter 6"),
            None,
            2,
        )
        .unwrap();
        let row: (String, Option<String>, Option<String>, Option<i64>) = txn
            .query_row(
                "SELECT title, project_id, parent_id, step_no FROM task_items WHERE id = 't6'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(
            row,
            (
                "read chapter 6".into(),
                Some("p1".into()),
                Some("big".into()),
                Some(2)
            )
        );
        let step_parent: String = txn
            .query_row(
                "SELECT parent_id FROM task_items WHERE id = 's1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(step_parent, "t6");
        // Undoing the fix puts the step back under the old task.
        crate::tx::undo_context(&txn, "user", &format!("capture:{fixed}"), 3).unwrap();
        let step_parent: String = txn
            .query_row(
                "SELECT parent_id FROM task_items WHERE id = 's1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(step_parent, "t5");
    }

    fn capture_db() -> rusqlite::Connection {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::configure(&conn).unwrap();
        crate::migrate::run(&mut conn, crate::migrate::MIGRATIONS, 0).unwrap();
        conn
    }

    fn task_op(id: &str, title: &str) -> Vec<Op> {
        let mut values = Map::new();
        values.insert("title".into(), title.into());
        vec![Op::Insert {
            table: "task_items".into(),
            id: id.into(),
            values,
        }]
    }

    #[test]
    fn undo_and_fix_refuse_a_task_changed_since() {
        let mut conn = capture_db();
        let txn = conn.transaction().unwrap();
        let raw = super::store_capture(&txn, "buy stamps", &task_op("t1", "buy stamps"), None, 1)
            .unwrap();
        assert_eq!(super::undo_blocked(&txn, raw, "undo").unwrap(), None);
        let mut values = Map::new();
        values.insert("status".into(), "done".into());
        let tick = Op::Update {
            table: "task_items".into(),
            id: "t1".into(),
            values,
        };
        tx::apply_ops(&txn, "user", Some("tray"), &[tick], 2).unwrap();
        let error = super::undo_capture_in(&txn, raw, 3).unwrap_err();
        assert_eq!(
            error,
            "You've changed this task since. Edit it on Plan > Tasks."
        );
        assert!(
            super::replace_in(&txn, raw, "buy stamps 5pm", &task_op("t2", "x"), None, 3).is_err()
        );
        let live: Vec<(String, String)> = txn
            .prepare("SELECT id, status FROM task_items WHERE deleted_at IS NULL")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(live, vec![("t1".to_string(), "done".to_string())]);
    }

    #[test]
    fn a_phrase_counted_again_later_does_not_block_undo() {
        let mut conn = capture_db();
        let txn = conn.transaction().unwrap();
        let learned = |task: &str, hits: i64| {
            let mut values = Map::new();
            values.insert("kind".into(), "area".into());
            values.insert("target_id".into(), "jobb".into());
            values.insert("hits".into(), hits.into());
            values.insert("origin".into(), "ai".into());
            let mut ops = task_op(task, "send the report to the client");
            ops.push(Op::Upsert {
                table: "capture_aliases".into(),
                id: "the client".into(),
                values,
            });
            ops
        };
        let first = super::store_capture(&txn, "a", &learned("t1", 1), None, 1).unwrap();
        super::store_capture(&txn, "b", &learned("t2", 2), None, 2).unwrap();
        assert_eq!(super::undo_blocked(&txn, first, "undo").unwrap(), None);
        // With its task deleted since, the capture still says so.
        let delete = Op::Delete {
            table: "task_items".into(),
            id: "t1".into(),
        };
        tx::apply_ops(&txn, "user", Some("tray"), &[delete], 3).unwrap();
        assert_eq!(
            super::undo_blocked(&txn, first, "undo").unwrap().as_deref(),
            Some("Nothing to undo: you've deleted it since.")
        );
    }

    #[test]
    fn undo_refuses_an_entry_deleted_or_checked_since() {
        let mut conn = capture_db();
        let txn = conn.transaction().unwrap();
        let spend = |id: &str, account: &str, amount: i64, origin: Option<&str>| {
            let mut values = Map::new();
            values.insert("account".into(), account.into());
            values.insert("occurred_at".into(), 1.into());
            values.insert("local_date".into(), "2026-11-24".into());
            values.insert("amount_minor".into(), amount.into());
            values.insert("description".into(), id.into());
            values.insert("origin".into(), origin.map_or(Value::Null, Value::from));
            Op::Insert {
                table: "money_txns".into(),
                id: id.into(),
                values,
            }
        };
        let taxi = super::store_capture(
            &txn,
            "taxi 60",
            &[spend("m1", "cash", -6000, None)],
            None,
            1,
        )
        .unwrap();
        let delete = Op::Delete {
            table: "money_txns".into(),
            id: "m1".into(),
        };
        tx::apply_ops(&txn, "user", None, &[delete], 2).unwrap();
        assert_eq!(
            super::undo_blocked(&txn, taxi, "undo").unwrap().as_deref(),
            Some("Nothing to undo: you've deleted it since.")
        );
        let moved = super::store_capture(
            &txn,
            "moved 120 cash to telebirr",
            &[
                spend("o", "cash", -12000, None),
                spend("i", "telebirr", 12000, None),
            ],
            None,
            3,
        )
        .unwrap();
        tx::apply_ops(
            &txn,
            "user",
            None,
            &[spend("r", "cash", 635_000, Some("reconcile"))],
            4,
        )
        .unwrap();
        assert_eq!(
            super::undo_capture_in(&txn, moved, 5).unwrap_err(),
            "You checked Cash since. Undo it on Money > Ledger, then check Cash again."
        );
    }

    #[test]
    fn fixing_a_fixed_capture_still_keeps_its_project_parent_and_steps() {
        let mut conn = capture_db();
        let txn = conn.transaction().unwrap();
        let raw =
            super::store_capture(&txn, "read ch 5", &task_op("t5", "read ch 5"), None, 1).unwrap();
        // Put into a project and under a parent the way Plan > Tasks does it:
        // a logged update. Links alone don't count as changing the task.
        let mut links = Map::new();
        links.insert("project_id".into(), "p1".into());
        links.insert("parent_id".into(), "big".into());
        links.insert("step_no".into(), 2.into());
        crate::tx::apply_ops(
            &txn,
            "user",
            None,
            &[Op::Update {
                table: "task_items".into(),
                id: "t5".into(),
                values: links,
            }],
            1,
        )
        .unwrap();
        txn.execute_batch(
            "INSERT INTO task_items (id, title, parent_id, step_no, created_at, updated_at)
               VALUES ('s1', 'take notes', 't5', 1, 0, 0);",
        )
        .unwrap();
        let once = super::replace_in(&txn, raw, "read ch 6", &task_op("t6", "read ch 6"), None, 2)
            .unwrap();
        super::replace_in(
            &txn,
            once,
            "read ch 7",
            &task_op("t7", "read ch 7"),
            None,
            3,
        )
        .unwrap();
        let row: (Option<String>, Option<String>, Option<i64>) = txn
            .query_row(
                "SELECT project_id, parent_id, step_no FROM task_items WHERE id = 't7'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(row, (Some("p1".into()), Some("big".into()), Some(2)));
        let step_parent: String = txn
            .query_row(
                "SELECT parent_id FROM task_items WHERE id = 's1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(step_parent, "t7");
    }

    /// Split up, the other device could take the old entry away and never get
    /// the new one.
    #[test]
    fn a_fix_reaches_the_other_device_as_one_unit() {
        let mut conn = capture_db();
        sirna_core::sync::enable(&conn, "pc").unwrap();
        let txn = conn.transaction().unwrap();
        let raw =
            super::store_capture(&txn, "read ch 5", &task_op("t5", "read ch 5"), None, 1).unwrap();
        // A project, so the fix also carries a link over.
        let mut link = Map::new();
        link.insert("project_id".into(), "p1".into());
        let link = Op::Update {
            table: "task_items".into(),
            id: "t5".into(),
            values: link,
        };
        tx::apply_ops(&txn, "user", None, &[link], 2).unwrap();
        super::replace_in(&txn, raw, "read ch 6", &task_op("t6", "read ch 6"), None, 3).unwrap();
        let units: Vec<(i64, String)> = txn
            .prepare("SELECT unit, json_extract(change, '$.id') FROM sync_outbox ORDER BY seq")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        // Saved, linked, then the fix: old one out, new one in, link carried.
        let expected = [(1, "t5"), (2, "t5"), (3, "t5"), (3, "t6"), (3, "t6")];
        assert_eq!(units, expected.map(|(unit, id)| (unit, id.to_string())));
    }

    #[test]
    fn undoing_a_fix_keeps_later_edits_to_its_steps() {
        let mut conn = capture_db();
        let txn = conn.transaction().unwrap();
        let raw =
            super::store_capture(&txn, "read ch 5", &task_op("t5", "read ch 5"), None, 1).unwrap();
        txn.execute_batch(
            "INSERT INTO task_items (id, title, parent_id, step_no, created_at, updated_at)
               VALUES ('s1', 'take notes', 't5', 1, 0, 0);",
        )
        .unwrap();
        let fixed = super::replace_in(&txn, raw, "read ch 6", &task_op("t6", "read ch 6"), None, 2)
            .unwrap();
        let mut values = Map::new();
        values.insert("title".into(), "take good notes".into());
        values.insert("status".into(), "done".into());
        crate::tx::apply_ops(
            &txn,
            "user",
            None,
            &[Op::Update {
                table: "task_items".into(),
                id: "s1".into(),
                values,
            }],
            3,
        )
        .unwrap();
        crate::tx::undo_context(&txn, "user", &format!("capture:{fixed}"), 4).unwrap();
        let row: (String, String, String) = txn
            .query_row(
                "SELECT title, status, parent_id FROM task_items WHERE id = 's1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(row, ("take good notes".into(), "done".into(), "t5".into()));
    }

    #[test]
    fn the_sheet_shows_the_areas_cheat_lines_in_card_order() {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::configure(&conn).unwrap();
        crate::migrate::run(&mut conn, crate::migrate::MIGRATIONS, 0).unwrap();
        conn.execute_batch(
            "INSERT INTO note_items (id, kind, status, body, area_id, sort_order, created_at, updated_at, deleted_at) VALUES
               ('a', 'cheat', 'kept', 'pinned later', 'coding', NULL, 30, 0, NULL),
               ('b', 'cheat', 'kept', 'first by hand', 'coding', 0, 20, 0, NULL),
               ('c', 'cheat', 'kept', 'pinned first', 'coding', NULL, 10, 0, NULL),
               ('d', 'cheat', 'kept', 'deleted', 'coding', NULL, 5, 0, 1),
               ('e', 'cheat', 'kept', 'other area', 'quran', NULL, 1, 0, NULL),
               ('f', 'note', 'kept', 'not a cheat', 'coding', NULL, 1, 0, NULL);",
        )
        .unwrap();
        assert_eq!(
            super::cheat_lines(&conn, Some("coding")),
            vec!["first by hand", "pinned first", "pinned later"]
        );
        assert!(super::cheat_lines(&conn, None).is_empty());
    }

    #[test]
    fn the_sheet_target_picks_the_block_area_or_nothing() {
        use super::SetupTarget;
        let opened = || Some("b1".to_string());
        // No choice made: the block the sheet was opened for.
        assert_eq!(
            SetupTarget::resolve(None, opened()),
            (Some("b1".into()), None)
        );
        // "Just focus": nothing, even when opened for a block.
        assert_eq!(
            SetupTarget::resolve(Some(&SetupTarget::default()), opened()),
            (None, None)
        );
        let area = SetupTarget {
            area_id: Some("coding".into()),
            ..SetupTarget::default()
        };
        assert_eq!(
            SetupTarget::resolve(Some(&area), opened()),
            (None, Some("coding".into()))
        );
        let other = SetupTarget {
            other: Some("  ".into()),
            ..SetupTarget::default()
        };
        assert_eq!(other.other_name(), None);
        let parsed: SetupTarget =
            serde_json::from_str(r#"{"blockId":"b2","other":" Read "}"#).unwrap();
        assert_eq!(parsed.block_id.as_deref(), Some("b2"));
        assert_eq!(parsed.other_name().as_deref(), Some("Read"));
    }
}

/// Opens the capture box; the + on the main window's rail.
#[tauri::command]
pub fn open_capture(app: AppHandle) {
    crate::windows::spawn_open_capture(app);
}

/// Opens (or brings up) the main window; the widget's Open button.
#[tauri::command]
pub fn open_main(app: AppHandle) {
    crate::windows::spawn_open_main(app);
}

/// Paints the calling window's title bar in the theme's colours (theme switch).
#[tauri::command]
pub fn title_bar(window: tauri::WebviewWindow, theme: String) {
    crate::windows::paint_title_bar(&window, &theme);
}

/// The important notice the pop-up shows (popup.rs), or null.
#[tauri::command]
pub fn popup_get() -> Option<crate::popup::View> {
    crate::popup::current()
}

/// A pop-up button (`action`), or its close button (no action).
#[tauri::command]
pub fn popup_act(app: AppHandle, action: Option<String>) {
    crate::popup::act(&app, action);
}

/// Opens or closes the desktop widget to match its setting (Settings switch).
#[tauri::command]
pub fn widget_apply(app: AppHandle) {
    crate::widget::apply(&app);
}

/// Reads through a connection that cannot write.
#[tauri::command]
pub fn db_query(
    sql: String,
    params: Option<Vec<Value>>,
    db: State<'_, Db>,
) -> Result<Vec<Map<String, Value>>, String> {
    if !is_read_query(&sql) {
        return Err("db_query only runs SELECT queries".into());
    }
    let conn = db.read.lock();
    db::query_json(&conn, &sql, &params.unwrap_or_default()).map_err(|error| error.to_string())
}

/// The webview's only way to write: allowlisted ops with an actor (plan §4.5).
#[tauri::command]
pub fn db_tx(
    actor: String,
    context: Option<String>,
    ops: Vec<Op>,
    app: AppHandle,
    db: State<'_, Db>,
) -> Result<Vec<String>, String> {
    let now = clock::now_ms();
    let ids = {
        let mut conn = db.write.lock();
        let txn = conn.transaction().map_err(|error| error.to_string())?;
        let ids = tx::apply_ops(&txn, &actor, context.as_deref(), &ops, now)
            .map_err(|error| error.to_string())?;
        txn.commit().map_err(|error| error.to_string())?;
        ids
    };
    emit_changed(&app, tables_of(&ops));
    Ok(ids)
}

/// The only secret names the webview may touch (plan §4.5).
const SECRET_NAMES: [&str; 2] = ["gemini_api_key", "ical_url"];

fn known_secret(name: &str) -> Result<(), String> {
    if SECRET_NAMES.contains(&name) {
        Ok(())
    } else {
        Err(format!("Unknown secret: {name}"))
    }
}

/// Stores a secret in Credential Manager; an empty value removes it.
/// There is deliberately no command that returns a secret's value.
#[tauri::command]
pub fn secret_set(name: String, value: String) -> Result<(), String> {
    known_secret(&name)?;
    let result = if value.is_empty() {
        secrets::delete(&name)
    } else {
        secrets::set(&name, &value)
    };
    result.map_err(|error| error.to_string())
}

#[tauri::command]
pub fn secret_status(name: String) -> Result<bool, String> {
    known_secret(&name)?;
    secrets::exists(&name).map_err(|error| error.to_string())
}

/// The capture page calls this once it has loaded. Focusing from here moves
/// keyboard focus into the web content: focusing the window at creation only
/// activates the frame, so typed keys went nowhere. Logs the time from the
/// hotkey press, which T-010 records as "hotkey to ready to type".
#[tauri::command]
pub fn capture_ready(
    window: WebviewWindow,
    pressed_at: State<'_, CapturePressedAt>,
) -> Result<(), String> {
    window.set_focus().map_err(|error| error.to_string())?;
    if let Some(pressed) = pressed_at.0.lock().take() {
        log::info!("capture ready in {} ms", pressed.elapsed().as_millis());
    }
    Ok(())
}

/// What the morning brief warns about: muted toasts, no autostart (R-NOT-03).
#[tauri::command]
pub fn brief_checks(app: AppHandle) -> crate::session::Checks {
    crate::session::checks(&app)
}

/// The brief calls this once its numbers are on screen; logs the time from
/// the unlock that opened it (T-025: under 1 s).
#[tauri::command]
pub fn brief_ready(requested_at: State<'_, crate::session::BriefRequestedAt>) {
    if let Some(requested) = requested_at.0.lock().take() {
        log::info!("brief ready in {} ms", requested.elapsed().as_millis());
    }
}

/// The screen the main window should open on (the night review), once.
#[tauri::command]
pub fn take_screen(pending: State<'_, crate::review::PendingScreen>) -> Option<String> {
    pending.0.lock().take()
}

/// Opens the focus set-up sheet for a block (Today's Start focus).
#[tauri::command]
pub fn focus_setup_open(block_id: Option<String>, app: AppHandle) {
    crate::windows::spawn_open_setup(app, block_id);
}

/// What the set-up sheet shows: the block, the session length and the kit.
#[derive(serde::Serialize)]
pub struct SetupInfo {
    pub title: String,
    pub minutes: i64,
    pub kit: crate::kit::Kit,
    /// Do not disturb is switched on automatically (T-029).
    pub dnd: bool,
    /// The area's cheat sheet, shown next to the timer (plan §3.15).
    pub notes: Vec<String>,
    /// The block the sheet was opened for, if any (the default "for what").
    pub block_id: Option<String>,
    /// What else the session can be for (spec §1 rule 7).
    pub blocks: Vec<crate::focus::DayBlock>,
    pub areas: Vec<crate::focus::AreaChoice>,
}

/// What the sheet's session is for: a block, an area with no block, or
/// "Other…" (a typed name that becomes a block now). All empty: a plain
/// session. No target at all: the block the sheet was opened for.
#[derive(serde::Deserialize, Default, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct SetupTarget {
    pub block_id: Option<String>,
    pub area_id: Option<String>,
    pub other: Option<String>,
}

impl SetupTarget {
    /// The block and area a session is for (before "Other…" adds its block).
    fn resolve(
        target: Option<&SetupTarget>,
        opened_for: Option<String>,
    ) -> (Option<String>, Option<String>) {
        match target {
            None => (opened_for, None),
            Some(target) => (target.block_id.clone(), target.area_id.clone()),
        }
    }

    /// The typed "Other…" name, trimmed; None when it is not an Other target.
    fn other_name(&self) -> Option<String> {
        self.other
            .as_deref()
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_string)
    }
}

/// Most cheat lines a sheet shows; the card itself stays short on purpose.
const SHEET_NOTES: usize = 12;

/// An area's cheat lines in card order (same order as the Notes page).
pub fn cheat_lines(conn: &rusqlite::Connection, area_id: Option<&str>) -> Vec<String> {
    let Some(area_id) = area_id else {
        return Vec::new();
    };
    let lines = conn
        .prepare(
            "SELECT body FROM note_items
             WHERE kind = 'cheat' AND status = 'kept' AND deleted_at IS NULL AND area_id = ?1
             ORDER BY sort_order IS NULL, sort_order, created_at, id
             LIMIT ?2",
        )
        .and_then(|mut statement| {
            statement
                .query_map(rusqlite::params![area_id, SHEET_NOTES as i64], |row| {
                    row.get(0)
                })?
                .collect::<rusqlite::Result<Vec<String>>>()
        });
    lines.unwrap_or_else(|error| {
        log::warn!("could not read the cheat sheet: {error}");
        Vec::new()
    })
}

/// Async: it probes the Do not disturb COM server, which must never block
/// the main thread.
#[tauri::command(async)]
pub fn setup_info(
    target: Option<SetupTarget>,
    db: State<'_, Db>,
    pending: State<'_, crate::kit::PendingSetup>,
) -> Result<SetupInfo, String> {
    let opened_for = pending.0.lock().clone().flatten();
    let (block, area) = SetupTarget::resolve(target.as_ref(), opened_for.clone());
    let (context, kit, notes, blocks, areas) = {
        let conn = db.write.lock();
        let mut context =
            crate::focus::context_for_target(&conn, block.as_deref(), area.as_deref())
                .map_err(|error| error.to_string())?;
        if let Some(name) = target.as_ref().and_then(SetupTarget::other_name) {
            context.title = name;
        }
        let kit = crate::kit::load(&conn, context.area_id.as_deref());
        let notes = cheat_lines(&conn, context.area_id.as_deref());
        let blocks = crate::focus::today_blocks(&conn, clock::now_ms())
            .map_err(|error| error.to_string())?;
        let areas = crate::focus::area_choices(&conn).map_err(|error| error.to_string())?;
        (context, kit, notes, blocks, areas)
    };
    Ok(SetupInfo {
        kit,
        title: context.title,
        minutes: context.focus_min,
        dnd: crate::dnd::available(),
        notes,
        block_id: opened_for,
        blocks,
        areas,
    })
}

/// A run from the sheet (T-087): its ticked tasks and its minutes.
#[derive(serde::Deserialize, Default, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct SheetRun {
    pub task_ids: Vec<String>,
    pub minutes: Option<i64>,
}

/// A task the run sheet offers.
#[derive(serde::Serialize, Debug, PartialEq)]
pub struct RunTask {
    pub id: String,
    pub title: String,
    pub area_id: Option<String>,
    pub area: Option<String>,
    pub estimate_min: Option<i64>,
    pub estimate_source: Option<String>,
    pub estimate_basis: Option<String>,
}

/// What the run sheet proposes (T-087): Up next in order (the sheet ticks
/// the ones that fill the run, src/features/focus/runPlan.ts), the default
/// run's length and the anchor that cuts it short.
#[derive(serde::Serialize, Debug, PartialEq)]
pub struct RunInfo {
    pub minutes: i64,
    pub ends_at: i64,
    pub anchor: Option<crate::run_plan::Anchor>,
    pub tasks: Vec<RunTask>,
}

pub fn run_info_at(conn: &rusqlite::Connection, now: i64) -> rusqlite::Result<RunInfo> {
    use rusqlite::OptionalExtension;
    let cap = crate::run_plan::capped(conn, now, crate::focus::RUN_MIN)?;
    let mut names = conn.prepare("SELECT name FROM area_items WHERE id = ?1")?;
    let mut tasks = Vec::new();
    for task in crate::tasks::up_next(conn, now, crate::run_plan::OFFER_ROWS)? {
        let area = match &task.area_id {
            Some(id) => names.query_row([id], |row| row.get(0)).optional()?,
            None => None,
        };
        tasks.push(RunTask {
            id: task.id,
            title: task.title,
            area_id: task.area_id,
            area,
            estimate_min: task.estimate_min,
            estimate_source: task.estimate_source,
            estimate_basis: task.estimate_basis,
        });
    }
    Ok(RunInfo {
        minutes: cap.minutes,
        ends_at: cap.ends_at,
        anchor: cap.anchor,
        tasks,
    })
}

/// The run sheet's proposal.
#[tauri::command]
pub fn run_info(db: State<'_, Db>) -> Result<RunInfo, String> {
    run_info_at(&db.write.lock(), clock::now_ms()).map_err(|error| error.to_string())
}

/// What the sheet shows of a check-out (T-088).
#[derive(serde::Serialize, Debug, PartialEq)]
pub struct CheckoutSheet {
    /// The sheet was opened for this check-out ("Some…"): it shows only it.
    pub mode: bool,
    /// The check-out to show: the one asked for, else the pending one.
    pub info: Option<crate::checkout::Info>,
}

pub fn checkout_sheet_at(
    conn: &rusqlite::Connection,
    asked: Option<&str>,
) -> rusqlite::Result<CheckoutSheet> {
    let id = match asked {
        Some(id) => Some(id.to_string()),
        None => crate::checkout::pending(conn)?,
    };
    let info = match id {
        Some(id) => crate::checkout::info(conn, &id)?,
        None => None,
    };
    Ok(CheckoutSheet {
        mode: asked.is_some(),
        info,
    })
}

/// The check-out the sheet shows: on top of a run sheet, or alone.
#[tauri::command]
pub fn checkout_info(
    db: State<'_, Db>,
    asked: State<'_, crate::checkout::PendingCheckout>,
) -> Result<CheckoutSheet, String> {
    let asked = asked.0.lock().clone();
    checkout_sheet_at(&db.write.lock(), asked.as_deref()).map_err(|error| error.to_string())
}

const CHECKOUT_TABLES: [&str; 3] = ["task_items", "focus_sessions", "focus_run_tasks"];

/// Answers a check-out: "all", "none" or "some" with each open task's
/// tick, time left and next step. One undo (`checkout:<session>`).
#[tauri::command]
pub fn checkout_answer(
    session_id: String,
    answer: String,
    tasks: Option<Vec<crate::checkout::TaskAnswer>>,
    app: AppHandle,
) -> Result<(), String> {
    use crate::checkout::Answer;
    let how = match answer.as_str() {
        "all" => Answer::All,
        "none" => Answer::None,
        "some" => Answer::Some(tasks.unwrap_or_default()),
        other => return Err(format!("Unknown check-out answer: {other}")),
    };
    {
        let db = app.state::<Db>();
        let conn = db.write.lock();
        crate::checkout::answer(&conn, &session_id, &how, clock::now_ms())
            .map_err(|error| error.to_string())?;
    }
    app.state::<crate::checkout::PendingCheckout>()
        .0
        .lock()
        .take();
    emit_changed(&app, CHECKOUT_TABLES.map(String::from).to_vec());
    let _ = app.emit("focus-changed", ());
    Ok(())
}

/// Takes a check-out back (tasks, time left, next steps); it is pending
/// again when it is the newest unanswered one.
#[tauri::command]
pub fn checkout_undo(session_id: String, app: AppHandle) -> Result<(), String> {
    {
        let db = app.state::<Db>();
        let conn = db.write.lock();
        crate::checkout::undo(&conn, &session_id, clock::now_ms())
            .map_err(|error| error.to_string())?;
    }
    emit_changed(&app, CHECKOUT_TABLES.map(String::from).to_vec());
    Ok(())
}

/// "Some…" on Today's card: the sheet in check-out mode.
#[tauri::command]
pub fn checkout_open(session_id: Option<String>, app: AppHandle) {
    crate::windows::spawn_open_checkout(app, session_id);
}

/// Enter on the sheet: starts the session (or the run of ticked tasks), then
/// (off the UI thread) records the intent and applies the kit. Same answers
/// as focus_start.
#[tauri::command]
pub fn setup_start(
    intent: Option<String>,
    force: Option<bool>,
    target: Option<SetupTarget>,
    run: Option<SheetRun>,
    app: AppHandle,
    window: WebviewWindow,
) -> Result<String, String> {
    if let Some(run) = run {
        let effects =
            crate::focus::start_run(&app, &run.task_ids, run.minutes, force.unwrap_or(false))?;
        let result = start_result(&effects);
        if result == "started" {
            // A kit only when every task shares one area: a multi-area run
            // opens no apps and minimises nothing.
            let ids = run.task_ids.clone();
            after_sheet_start(&app, &window, intent, move |conn| {
                crate::focus::run_kit_area(conn, &ids)
            });
        }
        return Ok(result);
    }
    let other = target.as_ref().and_then(|target| target.other.as_ref());
    let name = target.as_ref().and_then(SetupTarget::other_name);
    if other.is_some() && name.is_none() {
        return Err("Type what this session is for.".into());
    }
    // "Other…": the block goes in first, so the session can point at it.
    let added = match name {
        Some(name) => {
            let db = app.state::<Db>();
            let conn = db.write.lock();
            let minutes = crate::focus::context_for(&conn, None)
                .map(|context| context.focus_min)
                .unwrap_or(25);
            let id = crate::focus::add_other_block(&conn, &name, minutes, clock::now_ms())
                .map_err(|error| error.to_string())?;
            Some(id)
        }
        None => None,
    };
    let (block, area) = if let Some(id) = &added {
        (Some(id.clone()), None)
    } else {
        let opened_for = app
            .state::<crate::kit::PendingSetup>()
            .0
            .lock()
            .clone()
            .flatten();
        SetupTarget::resolve(target.as_ref(), opened_for)
    };
    let effects = crate::focus::start_for(
        &app,
        block.as_deref(),
        area.as_deref(),
        force.unwrap_or(false),
    );
    let result = start_result(&effects);
    if result != "started" {
        if let Some(id) = &added {
            let db = app.state::<Db>();
            crate::focus::remove_other_block(&db.write.lock(), id, clock::now_ms());
        }
        return Ok(result);
    }
    if added.is_some() {
        emit_changed(&app, vec!["day_blocks".into()]);
    }
    after_sheet_start(&app, &window, intent, move |conn| {
        crate::focus::context_for_target(conn, block.as_deref(), area.as_deref())
            .map(|context| context.area_id)
    });
    Ok(result)
}

/// A start from the sheet went through: the sheet closes, then (off the UI
/// thread) the intent is recorded and the kit of the area `area_of` names is
/// applied.
fn after_sheet_start(
    app: &AppHandle,
    window: &WebviewWindow,
    intent: Option<String>,
    area_of: impl FnOnce(&rusqlite::Connection) -> rusqlite::Result<Option<String>> + Send + 'static,
) {
    app.state::<crate::kit::PendingSetup>().0.lock().take();
    let _ = window.close();
    let intent = intent
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty());
    let app = app.clone();
    std::thread::spawn(move || {
        if let Some(intent) = intent {
            crate::focus::set_intent(&app, &intent);
        }
        let kit = {
            let db = app.state::<Db>();
            let conn = db.write.lock();
            area_of(&conn)
                .map(|area| crate::kit::load(&conn, area.as_deref()))
                .unwrap_or_default()
        };
        let minimized = crate::kit::apply(&kit);
        log::info!(
            "focus kit: opened {}, minimized {minimized} window(s)",
            kit.open.len()
        );
    });
}

/// Undoes one Notes save (plan §3.15: an overwrite can be undone). Only
/// `notes:` contexts, so the webview can't undo other people's work. Returns
/// the changes undone and the fields kept because they were edited since.
#[tauri::command]
pub fn notes_undo(
    context: String,
    app: AppHandle,
    db: State<'_, Db>,
) -> Result<tx::Undone, String> {
    if !context.starts_with("notes:") || context.len() > 64 {
        return Err("only a Notes edit can be undone here".into());
    }
    let undone = {
        let mut conn = db.write.lock();
        let txn = conn.transaction().map_err(|error| error.to_string())?;
        let undone = tx::undo_context(&txn, "user", &context, clock::now_ms())
            .map_err(|error| error.to_string())?;
        txn.commit().map_err(|error| error.to_string())?;
        undone
    };
    emit_changed(&app, vec!["note_items".into()]);
    Ok(undone)
}

/// `? query` + Enter in the capture box: the main window opens on Notes.
#[tauri::command]
pub fn open_notes(query: String, app: AppHandle) {
    let query: String = query.chars().take(200).collect();
    crate::review::open_screen(&app, &format!("notes:{query}"));
}

/// The screen a task's Can't now opens on (T-100): "cantnow:<id>", for a
/// task id of 1 to 64 letters, digits, `-`, `_` or `:` (the standing tasks,
/// `find-leads:jobhunt`, `bar-task:learn`); None for anything else.
pub fn cant_now_screen(task_id: &str) -> Option<String> {
    let valid = !task_id.is_empty()
        && task_id.len() <= 64
        && task_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == ':');
    valid.then(|| format!("cantnow:{task_id}"))
}

/// Can't now on a widget lane or a run sheet row (T-100): the main window
/// opens on Today with that task's Can't now menu.
#[tauri::command]
pub fn open_cant_now(task_id: String, app: AppHandle) -> Result<(), String> {
    let screen = cant_now_screen(&task_id).ok_or("not a task id")?;
    crate::review::open_screen(&app, &screen);
    Ok(())
}

/// `away till mon` (plan §3.11): pauses the brief, the review and block
/// toasts until that logical date. Returns the date stored.
#[tauri::command]
pub fn set_away(
    until: Option<String>,
    raw_id: Option<i64>,
    app: AppHandle,
    db: State<'_, Db>,
) -> Result<String, String> {
    let now = clock::now_ms();
    let (today, day_start) = crate::tasks::logical_day(now);
    let tomorrow = crate::tasks::logical_day(day_start + 25 * 60 * 60 * 1000).0;
    let date = crate::away::return_date(until.as_deref(), &today, &tomorrow);
    // Logged under the capture that asked for it: undoing or fixing that
    // capture (capture_undo, capture_replace, tray Undo) undoes away too.
    let context = raw_id.map_or_else(|| "away".to_string(), |id| format!("capture:{id}"));
    write_away(&app, &db, &date, &context, now, raw_id)?;
    Ok(date)
}

/// "I'm back" on Today, or `back` in the capture bar (`raw_id`): logged
/// under that capture, so undoing or fixing it puts away back (F41).
#[tauri::command]
pub fn clear_away(raw_id: Option<i64>, app: AppHandle, db: State<'_, Db>) -> Result<(), String> {
    let context = raw_id.map_or_else(|| "away".to_string(), |id| format!("capture:{id}"));
    // An empty date is never later than today, so it means "not away".
    write_away(&app, &db, "", &context, clock::now_ms(), raw_id)
}

/// Stores the return day. The capture line that asked for it, if any, is
/// marked parsed: it made a record, so Ctrl+Z, Up and the tray find it (F38).
fn write_away(
    app: &AppHandle,
    db: &Db,
    date: &str,
    context: &str,
    now: i64,
    raw_id: Option<i64>,
) -> Result<(), String> {
    {
        let mut conn = db.write.lock();
        let txn = conn.transaction().map_err(|error| error.to_string())?;
        let mut values = Map::new();
        values.insert(
            "value_json".into(),
            Value::from(Value::from(date).to_string()),
        );
        let op = Op::Upsert {
            table: "core_settings".into(),
            id: crate::away::AWAY_KEY.into(),
            values,
        };
        tx::apply_ops(&txn, "user", Some(context), &[op], now)
            .map_err(|error| error.to_string())?;
        if let Some(raw_id) = raw_id {
            db::mark_parsed(&txn, raw_id, Some("away"), now).map_err(|error| error.to_string())?;
        }
        txn.commit().map_err(|error| error.to_string())?;
    }
    emit_changed(app, vec!["core_settings".into(), "core_raw_items".into()]);
    crate::tray::rebuild(app);
    Ok(())
}

/// The task names the AI gate accepts (plan §7.3); each is logged by name.
/// Must list every `AiTaskId` in features/ai/task.ts (a test checks).
const AI_TASKS: [&str; 13] = [
    "timing",
    "estimate",
    "brief",
    "week",
    "review",
    "capture",
    "split",
    "money",
    "insight",
    "command",
    "star",
    "report",
    "nutrition",
];

/// Sends one model request through the gate (ai.rs). The webview builds the
/// body; the key stays in Rust. Errors are stable codes ("no-key",
/// "budget:15", "rate-limited:34", …) so every caller can fall back to its
/// template text.
#[tauri::command(async)]
pub fn ai_send(
    task: String,
    prompt_version: Option<String>,
    body: Value,
    db: State<'_, Db>,
) -> Result<crate::ai::Reply, String> {
    if !AI_TASKS.contains(&task.as_str()) {
        return Err(format!("unknown-task:{task}"));
    }
    let model = db::setting_string(&db.write.lock(), crate::ai::MODEL_KEY).unwrap_or_default();
    let request = crate::ai::Request {
        task: &task,
        model: &model,
        prompt_version: prompt_version.as_deref(),
        body: &body,
    };
    crate::ai::send_now(&db, &request).map_err(|refusal| refusal.code())
}

/// Fetches the calendar feed (plan Appendix A). The secret address stays in
/// Rust; the page gets the feed text, or a code to show in words.
#[tauri::command(async)]
pub fn calendar_fetch() -> Result<String, String> {
    match crate::calendar::fetch() {
        crate::calendar::Fetched::Feed(text) => Ok(text),
        crate::calendar::Fetched::Code(code) => {
            log::info!("calendar fetch: {code}");
            Err(code.to_string())
        }
    }
}

/// The models the saved key can use, for picking one in Settings.
#[tauri::command(async)]
pub fn ai_models(db: State<'_, Db>) -> Result<Vec<crate::ai::Model>, String> {
    crate::ai::list_models(&db).map_err(|refusal| refusal.code())
}

#[derive(serde::Serialize)]
pub struct AiUsage {
    pub has_key: bool,
    pub model: Option<String>,
    pub used: i64,
    pub cap: i64,
    pub quota_day: String,
}

/// Requests used today (by the Pacific date the free tier counts by).
#[tauri::command]
pub fn ai_usage(db: State<'_, Db>) -> AiUsage {
    let conn = db.write.lock();
    let quota_day = crate::ai::pacific_date(clock::now_ms());
    AiUsage {
        has_key: secrets::exists(crate::ai::KEY_NAME).unwrap_or(false),
        model: db::setting_string(&conn, crate::ai::MODEL_KEY).filter(|m| !m.is_empty()),
        used: crate::ai::used_on(&conn, &quota_day),
        cap: crate::ai::daily_cap(&conn),
        quota_day,
    }
}

/// The capture key in use, for Settings.
#[tauri::command]
pub fn hotkey_current(app: AppHandle) -> Option<String> {
    crate::hotkey::current(&app)
}

/// Switches to a new capture key (empty: back to the defaults) and saves it
/// once it is in use. A key another app owns is refused and the old one stays.
#[tauri::command]
pub fn hotkey_set(key: String, app: AppHandle, db: State<'_, Db>) -> Result<String, String> {
    let key = key.trim().to_string();
    let choice = if key.is_empty() {
        None
    } else {
        let shortcut = crate::hotkey::parse_key(&key).ok_or_else(|| {
            format!("\"{key}\" isn't a key combination with Ctrl, Alt or Win. Try Ctrl+Alt+K.")
        })?;
        Some((shortcut, key.clone()))
    };
    let in_use = crate::hotkey::switch(&app, choice)?;
    {
        let mut conn = db.write.lock();
        let txn = conn.transaction().map_err(|error| error.to_string())?;
        let mut values = Map::new();
        values.insert(
            "value_json".into(),
            Value::from(Value::from(key.as_str()).to_string()),
        );
        let op = Op::Upsert {
            table: "core_settings".into(),
            id: "capture.hotkey".into(),
            values,
        };
        tx::apply_ops(&txn, "user", Some("settings"), &[op], clock::now_ms())
            .map_err(|error| error.to_string())?;
        txn.commit().map_err(|error| error.to_string())?;
    }
    emit_changed(&app, vec!["core_settings".into()]);
    crate::tray::refresh_tooltip(&app);
    Ok(in_use)
}

/// Grows the capture box to show `rows` smart-capture rows (0 shrinks it
/// back to the bar). The height is worked out here, capped at six rows.
#[tauri::command]
pub fn capture_rows(rows: u32, window: WebviewWindow) -> Result<(), String> {
    window
        .set_size(tauri::LogicalSize::new(
            crate::windows::CAPTURE_WIDTH,
            crate::windows::capture_height(rows),
        ))
        .map_err(|error| error.to_string())
}

/// Closes the calling window (the capture box).
#[tauri::command]
pub fn close_window(window: WebviewWindow) -> Result<(), String> {
    window.close().map_err(|error| error.to_string())
}

/// Starts Sirna with Windows (tray only), or stops it (plan §3.1 step 5).
#[tauri::command]
pub fn autostart_set(enabled: bool, app: AppHandle) -> Result<bool, String> {
    use tauri_plugin_autostart::ManagerExt;
    let launcher = app.autolaunch();
    let result = if enabled {
        launcher.enable()
    } else {
        launcher.disable()
    };
    result.map_err(|error| error.to_string())?;
    launcher.is_enabled().map_err(|error| error.to_string())
}

#[tauri::command]
pub fn autostart_status(app: AppHandle) -> Result<bool, String> {
    use tauri_plugin_autostart::ManagerExt;
    app.autolaunch()
        .is_enabled()
        .map_err(|error| error.to_string())
}

/// Starts a focus session for a block (or a plain one). Returns "started",
/// "confirm" (it would cut a long break short; call again with force) or
/// "already" (a session is running) or "confirm-stop" (past the hard stop).
#[tauri::command]
pub fn focus_start(block_id: Option<String>, force: Option<bool>, app: AppHandle) -> String {
    let effects = crate::focus::start_with_block(&app, block_id, force.unwrap_or(false));
    start_result(&effects)
}

fn start_result(effects: &[crate::focus::Effect]) -> String {
    if effects.contains(&crate::focus::Effect::PastHardStop) {
        "confirm-stop".into()
    } else if effects.contains(&crate::focus::Effect::NeedConfirm) {
        "confirm".into()
    } else if effects.contains(&crate::focus::Effect::AlreadyFocusing) {
        "already".into()
    } else {
        "started".into()
    }
}

/// pause, resume, stop or distracted.
#[tauri::command]
pub fn focus_control(action: String, app: AppHandle) -> Result<(), String> {
    use crate::focus::Event;
    let event = match action.as_str() {
        "pause" => Event::Pause,
        "resume" => Event::Resume,
        "stop" => Event::Stop,
        "distracted" => Event::Distracted,
        other => return Err(format!("Unknown focus action: {other}")),
    };
    crate::focus::dispatch(&app, event);
    Ok(())
}

/// Starts a run of tasks (T-084): `minutes` long (30 when not given), the
/// first task's lane running at once. Same answers as focus_start.
#[tauri::command]
pub fn run_start(
    task_ids: Vec<String>,
    minutes: Option<i64>,
    force: Option<bool>,
    app: AppHandle,
) -> Result<String, String> {
    let effects = crate::focus::start_run(&app, &task_ids, minutes, force.unwrap_or(false))?;
    Ok(start_result(&effects))
}

/// The widget's and Today's quick start: Up next's proposal, capped before
/// the next set time, as the tray's Start run.
#[tauri::command]
pub fn run_start_next(app: AppHandle) {
    crate::tray::start_run(&app);
}

/// ▶ on an Up next task in the widget: a run of that one task.
#[tauri::command]
pub fn run_start_task(task_id: String, app: AppHandle) {
    crate::tray::start_one(&app, &task_id);
}

/// ▶ on a lane: it runs (alongside any others) until paused or done.
#[tauri::command]
pub fn lane_start(task_id: String, app: AppHandle) {
    crate::focus::dispatch(&app, crate::focus::Event::LaneStart { task_id });
}

/// ⏸ on a lane.
#[tauri::command]
pub fn lane_pause(task_id: String, app: AppHandle) {
    crate::focus::dispatch(&app, crate::focus::Event::LanePause { task_id });
}

/// ✓ on a lane: its span ends and the task is marked done (logged, undoable).
#[tauri::command]
pub fn lane_done(task_id: String, app: AppHandle) {
    crate::focus::dispatch(&app, crate::focus::Event::LaneDone { task_id });
}

/// + Add: the task joins the running run as a lane, not started.
#[tauri::command]
pub fn lane_add(task_id: String, app: AppHandle) -> Result<(), String> {
    crate::focus::add_lane(&app, &task_id)
}

/// Untick: the task leaves the run and its time is shared among the rest
/// (a task done in the run stays).
#[tauri::command]
pub fn lane_remove(task_id: String, app: AppHandle) {
    crate::focus::dispatch(&app, crate::focus::Event::LaneRemove { task_id });
}

#[tauri::command]
pub fn focus_status(
    focus: State<'_, crate::focus::FocusState>,
    db: State<'_, Db>,
) -> crate::focus::Status {
    // The machine first, then the database: the order dispatch locks them in.
    let mut machine = focus.machine.lock();
    if let Err(error) = crate::focus::refresh_done(&db.write.lock(), &mut machine) {
        log::warn!("could not read which lanes are done: {error}");
    }
    crate::focus::status(&machine, clock::now_ms())
}

/// One day's prayer times (T-092), in local minutes from midnight.
/// `date` is YYYY-MM-DD; without one, today (Addis Ababa).
#[tauri::command]
pub fn prayer_times(
    date: Option<String>,
    db: State<'_, Db>,
) -> Result<crate::prayer::Times, String> {
    let day = match date.as_deref() {
        Some(text) => crate::prayer::parse_date(text).ok_or("Use a date like 2026-11-28")?,
        None => crate::prayer::local_date(clock::now_ms()),
    };
    let config = crate::prayer::config(&db.read.lock());
    Ok(crate::prayer::times(day, &config))
}

/// Replaces the week ledger with the packer's result (T-095). Derived rows:
/// one transaction, no core_activity, no undo. Returns how many were written.
#[tauri::command]
pub fn ledger_replace(
    slots: Vec<crate::ledger::Slot>,
    app: AppHandle,
    db: State<'_, Db>,
) -> Result<usize, String> {
    let written = {
        let mut conn = db.write.lock();
        crate::ledger::replace(&mut conn, &slots, clock::now_ms())
            .map_err(|error| error.to_string())?
    };
    emit_changed(&app, vec!["ledger_slots".into()]);
    Ok(written)
}

/// Replaces the task calibration with the nightly result (T-103). Derived
/// rows: one transaction, no core_activity, no undo. Returns how many were written.
#[tauri::command]
pub fn calib_replace(
    rows: Vec<crate::ledger::CalibRow>,
    app: AppHandle,
    db: State<'_, Db>,
) -> Result<usize, String> {
    let written = {
        let mut conn = db.write.lock();
        crate::ledger::replace_calib(&mut conn, &rows, clock::now_ms())
            .map_err(|error| error.to_string())?
    };
    emit_changed(&app, vec!["plan_calib".into()]);
    Ok(written)
}

/// Call off the day (T-094) from Today, the widget or the capture box
/// (`call off today`, `sick`: `raw_id` logs it under that capture, so undoing
/// or fixing the capture undoes it). Ends the run, marks today off with the
/// reason (Sick also makes tomorrow light) and lists what is due in 2 days.
#[tauri::command]
pub fn day_call_off(
    reason: Option<String>,
    raw_id: Option<i64>,
    app: AppHandle,
) -> Result<crate::daymark::CallOff, String> {
    let reason = crate::daymark::call_off_reason(reason.as_deref())?;
    crate::daymark::call_off_app(&app, reason, raw_id)
}

/// Resume day (T-094): today is normal again, with the finish line cut to
/// the time left before the night review.
#[tauri::command]
pub fn day_resume(raw_id: Option<i64>, app: AppHandle) -> Result<(), String> {
    crate::daymark::resume_app(&app, raw_id)
}
