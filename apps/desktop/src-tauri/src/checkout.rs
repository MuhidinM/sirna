//! The end-of-run check-out (T-088, R-RUN-05): what got finished in a run.
//!
//! When a run's focus part ends with every lane ticked done, nothing is
//! asked. Otherwise the run is pending: a toast asks [All done] [Some…]
//! [None], Today shows a card and the next run sheet shows it on top. Only
//! the newest pending check-out stays pending; an older one becomes
//! 'unknown'. Every answer is one undo context, `checkout:<session>`.
//!
//! The time-left maths ("auto", the chips) is TypeScript
//! (src/features/focus/checkout.ts); this file stores what the sheet sends.

use parking_lot::Mutex;
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use serde_json::{Map, Value};
use tauri::{AppHandle, Manager};

use crate::db::Db;
use crate::notify::{self, Button};
use crate::tx::{self, Op, TxError};
use crate::{clock, focus, run_plan, tasks};

const MINUTE_MS: i64 = 60_000;
/// A run counts toward the day's runs from this many focus minutes.
pub const RUN_COUNTS_FROM_MIN: i64 = 10;
/// `day.good_hours` when it is not set: 4 h, so 8 runs.
pub const DEFAULT_GOOD_HOURS: f64 = 4.0;

/// The session the sheet was opened to check out ("Some…" on the toast).
#[derive(Default)]
pub struct PendingCheckout(pub Mutex<Option<String>>);

/// The undo context of one check-out: the run and when it was answered, so
/// a run answered again after an undo never replays the first answer.
pub fn context(session_id: &str, checked_out_at: i64) -> String {
    format!("checkout:{session_id}:{checked_out_at}")
}

fn sql_error(error: rusqlite::Error) -> TxError {
    TxError::Sql(error.to_string())
}

/// A run's tasks still open (not done, not deleted), in lane order.
pub fn open_tasks(conn: &Connection, session_id: &str) -> rusqlite::Result<Vec<(String, String)>> {
    conn.prepare(
        "SELECT r.task_id, t.title FROM focus_run_tasks AS r
         JOIN task_items AS t ON t.id = r.task_id
         WHERE r.session_id = ?1 AND t.deleted_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM v_run_done AS d
                           WHERE d.session_id = r.session_id AND d.task_id = r.task_id)
         ORDER BY r.position",
    )?
    .query_map([session_id], |row| Ok((row.get(0)?, row.get(1)?)))?
    .collect()
}

/// Ended runs not checked out yet that still have an open task, newest first.
fn pending_all(conn: &Connection) -> rusqlite::Result<Vec<String>> {
    conn.prepare(
        "SELECT s.id FROM focus_sessions AS s
         WHERE s.kind = 'focus' AND s.ended_at IS NOT NULL AND s.checked_out_at IS NULL
           AND EXISTS (SELECT 1 FROM focus_run_tasks AS r JOIN task_items AS t ON t.id = r.task_id
                       WHERE r.session_id = s.id AND t.deleted_at IS NULL
                         AND NOT EXISTS (SELECT 1 FROM v_run_done AS d
                                         WHERE d.session_id = r.session_id AND d.task_id = r.task_id))
         ORDER BY s.ended_at DESC, s.id DESC",
    )?
    .query_map([], |row| row.get(0))?
    .collect()
}

/// The pending check-out, if any (only the newest is ever pending).
pub fn pending(conn: &Connection) -> rusqlite::Result<Option<String>> {
    Ok(pending_all(conn)?.into_iter().next())
}

/// Every pending check-out but `keep` becomes 'unknown': its open tasks
/// are recorded as unknown, nothing about them changes.
fn expire_except(conn: &Connection, keep: Option<&str>, at: i64) -> rusqlite::Result<()> {
    for id in pending_all(conn)? {
        if Some(id.as_str()) == keep {
            continue;
        }
        conn.execute(
            "UPDATE focus_run_tasks SET result = 'unknown'
             WHERE session_id = ?1 AND result IS NULL
               AND task_id NOT IN (SELECT task_id FROM v_run_done WHERE session_id = ?1)",
            [&id],
        )?;
        conn.execute(
            "UPDATE focus_sessions SET checked_out_at = ?2, checkout = 'unknown' WHERE id = ?1",
            params![id, at],
        )?;
    }
    Ok(())
}

/// When a run's focus part closes (focus::apply_db): every task done means
/// nothing to ask; otherwise it is the pending check-out and older pending
/// ones become 'unknown'. Not a run (a break, a session with no task): no-op.
pub fn on_close(conn: &Connection, session_id: &str, at: i64) -> rusqlite::Result<()> {
    let is_run: bool = conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM focus_sessions AS s
                        JOIN focus_run_tasks AS r ON r.session_id = s.id
                        WHERE s.id = ?1 AND s.kind = 'focus' AND s.checked_out_at IS NULL)",
        [session_id],
        |row| row.get(0),
    )?;
    if !is_run {
        return Ok(());
    }
    if open_tasks(conn, session_id)?.is_empty() {
        conn.execute(
            "UPDATE focus_sessions SET checked_out_at = ?2, checkout = 'live' WHERE id = ?1",
            params![session_id, at],
        )?;
        return Ok(());
    }
    expire_except(conn, Some(session_id), at)
}

/// "+5 min" or "Keep going": the run's open tasks go on in the next run, so
/// its check-out is not asked (that run's is).
pub fn continued(conn: &Connection, session_id: &str, at: i64) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE focus_run_tasks SET result = 'open'
         WHERE session_id = ?1 AND result IS NULL
           AND task_id NOT IN (SELECT task_id FROM v_run_done WHERE session_id = ?1)",
        [session_id],
    )?;
    conn.execute(
        "UPDATE focus_sessions SET checked_out_at = ?2, checkout = 'continued'
         WHERE id = ?1 AND kind = 'focus' AND checked_out_at IS NULL",
        params![session_id, at],
    )?;
    Ok(())
}

/// One open task's answer from the check-out sheet.
#[derive(serde::Deserialize, Debug, Clone, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct TaskAnswer {
    pub task_id: String,
    pub done: bool,
    /// Time left (the "auto" or a chip), for the one big task.
    pub left_min: Option<i64>,
    /// "Next step", saved to the task's first step.
    pub next_step: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Answer {
    /// Every open task is done.
    All,
    /// Nothing moved: the open tasks are recorded as 'same'.
    None,
    /// Each open task as ticked; a task left out stays open.
    Some(Vec<TaskAnswer>),
}

impl Answer {
    fn kind(&self) -> &'static str {
        match self {
            Answer::All => "all",
            Answer::None => "none",
            Answer::Some(_) => "some",
        }
    }
}

/// Saves a check-out: task changes through the logged tx path under
/// `checkout:<session>` (one undo), results on the run's rows. Err when the
/// run is gone, still going or already checked out.
pub fn answer(
    conn: &Connection,
    session_id: &str,
    answer: &Answer,
    now: i64,
) -> Result<(), TxError> {
    let checked: Option<Option<i64>> = conn
        .query_row(
            "SELECT checked_out_at FROM focus_sessions
             WHERE id = ?1 AND kind = 'focus' AND ended_at IS NOT NULL",
            [session_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(sql_error)?;
    match checked {
        None => return Err(TxError::Sql("That run is gone or still going.".into())),
        Some(Some(_)) => return Err(TxError::Sql("That run is already checked out.".into())),
        Some(None) => {}
    }
    let open = open_tasks(conn, session_id).map_err(sql_error)?;
    let mut ops = Vec::new();
    let mut results: Vec<(String, &'static str, Option<String>)> = Vec::new();
    for (task_id, _) in &open {
        let told = match answer {
            Answer::All => Some(TaskAnswer {
                task_id: task_id.clone(),
                done: true,
                ..TaskAnswer::default()
            }),
            Answer::None => None,
            Answer::Some(list) => list.iter().find(|a| &a.task_id == task_id).cloned(),
        };
        let mut values = Map::new();
        let result = match (&told, answer) {
            (Some(told), _) if told.done => {
                values.insert("status".into(), Value::from("done"));
                values.insert("completed_at".into(), Value::from(now));
                "done"
            }
            (_, Answer::None) => "same",
            _ => "open",
        };
        let mut next_step = None;
        if let Some(told) = told.filter(|told| !told.done) {
            if let Some(left) = told.left_min {
                values.insert("left_min".into(), Value::from(left.max(0)));
                values.insert("left_at".into(), Value::from(now));
            }
            if let Some(step) = told
                .next_step
                .as_deref()
                .map(str::trim)
                .filter(|step| !step.is_empty())
            {
                values.insert("first_step".into(), Value::from(step));
                next_step = Some(step.to_string());
            }
        }
        if !values.is_empty() {
            ops.push(Op::Update {
                table: "task_items".into(),
                id: task_id.clone(),
                values,
            });
        }
        results.push((task_id.clone(), result, next_step));
    }
    let txn = conn.unchecked_transaction().map_err(sql_error)?;
    if !ops.is_empty() {
        tx::apply_ops(&txn, "user", Some(&context(session_id, now)), &ops, now)?;
    }
    for (task_id, result, next_step) in &results {
        txn.execute(
            "UPDATE focus_run_tasks SET result = ?3, next_step = ?4 WHERE session_id = ?1 AND task_id = ?2",
            params![session_id, task_id, result, next_step],
        )
        .map_err(sql_error)?;
    }
    txn.execute(
        "UPDATE focus_sessions SET checked_out_at = ?2, checkout = ?3 WHERE id = ?1",
        params![session_id, now, answer.kind()],
    )
    .map_err(sql_error)?;
    txn.commit().map_err(sql_error)
}

/// Takes a check-out back: the tasks, time left and next steps it changed
/// (kept where edited since), and the run is pending again when it is the
/// newest unanswered one. Err when it was not answered by you.
pub fn undo(conn: &Connection, session_id: &str, now: i64) -> Result<(), TxError> {
    let answered: Option<(Option<String>, Option<i64>)> = conn
        .query_row(
            "SELECT checkout, checked_out_at FROM focus_sessions WHERE id = ?1",
            [session_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(sql_error)?;
    let at = match answered {
        Some((Some(kind), Some(at))) if matches!(kind.as_str(), "all" | "some" | "none") => at,
        _ => return Err(TxError::Sql("That run has no check-out to undo.".into())),
    };
    let txn = conn.unchecked_transaction().map_err(sql_error)?;
    tx::undo_context(&txn, "user", &context(session_id, at), now)?;
    txn.execute(
        "UPDATE focus_run_tasks SET result = NULL, next_step = NULL
         WHERE session_id = ?1 AND (result IN ('open', 'same')
           OR (result = 'done' AND task_id NOT IN (SELECT task_id FROM v_run_done WHERE session_id = ?1)))",
        [session_id],
    )
    .map_err(sql_error)?;
    txn.execute(
        "UPDATE focus_sessions SET checked_out_at = NULL, checkout = NULL WHERE id = ?1",
        [session_id],
    )
    .map_err(sql_error)?;
    let newest = pending(&txn).map_err(sql_error)?;
    expire_except(&txn, newest.as_deref(), now).map_err(sql_error)?;
    txn.commit().map_err(sql_error)
}

/// Runs today (logical day): focus sessions with run tasks that are not
/// "+5 min", ended, with at least RUN_COUNTS_FROM_MIN focus minutes.
pub fn runs_today(conn: &Connection, now: i64) -> rusqlite::Result<i64> {
    let (_, day_start) = tasks::logical_day(now);
    conn.query_row(
        &format!(
            "SELECT count(*) FROM focus_sessions AS s WHERE {COUNTED_RUN} AND s.started_at >= ?1"
        ),
        params![day_start, RUN_COUNTS_FROM_MIN * MINUTE_MS],
        |row| row.get(0),
    )
}

/// A session `s` that counts as a run (?2: RUN_COUNTS_FROM_MIN in ms).
const COUNTED_RUN: &str = "s.kind = 'focus' AND s.run_of IS NULL AND s.ended_at IS NOT NULL
    AND s.ended_at - s.started_at - s.paused_ms >= ?2
    AND EXISTS (SELECT 1 FROM focus_run_tasks AS r WHERE r.session_id = s.id)";

/// The number of an ended run among today's (its toast's "Run N"), or None
/// when it does not count (too short, or "+5 min").
pub fn run_number(conn: &Connection, session_id: &str, now: i64) -> rusqlite::Result<Option<i64>> {
    let counts: bool = conn
        .query_row(
            &format!("SELECT {COUNTED_RUN} FROM focus_sessions AS s WHERE s.id = ?1"),
            params![session_id, RUN_COUNTS_FROM_MIN * MINUTE_MS],
            |row| row.get(0),
        )
        .optional()?
        .unwrap_or(false);
    if !counts {
        return Ok(None);
    }
    runs_today(conn, now).map(Some)
}

/// Runs a good day holds: `day.good_hours` × 2 (30-minute runs), 8 by default.
pub fn run_target(conn: &Connection) -> i64 {
    let hours = conn
        .query_row(
            "SELECT value_json FROM core_settings WHERE key = 'day.good_hours'",
            [],
            |row| row.get::<_, String>(0),
        )
        .ok()
        .and_then(|json| json.trim().trim_matches('"').parse::<f64>().ok())
        .filter(|hours| hours.is_finite() && *hours > 0.0)
        .unwrap_or(DEFAULT_GOOD_HOURS);
    ((hours * 2.0).round() as i64).max(1)
}

/// A task as the check-out sheet shows it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct InfoTask {
    pub id: String,
    pub title: String,
    pub area: Option<String>,
    pub estimate_min: Option<i64>,
    /// Its share of this run, whole minutes.
    pub effort_min: i64,
    /// Time left before this run: the last time-left (or the estimate) less
    /// effort since, never below 0. None with neither.
    pub previous_left_min: Option<i64>,
    pub first_step: Option<String>,
}

/// What the check-out sheet and Today's card show for a run.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Info {
    pub session_id: String,
    pub ended_at: i64,
    /// Focus minutes of the run.
    pub minutes: i64,
    /// Whether it is still waiting for an answer.
    pub pending: bool,
    /// Its open tasks, in lane order.
    pub tasks: Vec<InfoTask>,
}

/// A run's check-out as the sheet needs it; None when it is not an ended run.
pub fn info(conn: &Connection, session_id: &str) -> rusqlite::Result<Option<Info>> {
    let run: Option<(i64, i64, i64, Option<i64>)> = conn
        .query_row(
            "SELECT started_at, ended_at, paused_ms, checked_out_at FROM focus_sessions
             WHERE id = ?1 AND kind = 'focus' AND ended_at IS NOT NULL",
            [session_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;
    let Some((started, ended, paused_ms, checked)) = run else {
        return Ok(None);
    };
    let mut statement = conn.prepare(
        "SELECT t.id, t.title, a.name, t.estimate_min, COALESCE(r.effort_min, 0), t.first_step,
                COALESCE(t.left_min, t.estimate_min),
                (SELECT COALESCE(SUM(v.minutes), 0) FROM v_focus_share AS v
                 WHERE v.task_id = t.id AND v.session_id != r.session_id AND v.started_at < ?2
                   AND (t.left_at IS NULL OR v.started_at >= t.left_at))
         FROM focus_run_tasks AS r
         JOIN task_items AS t ON t.id = r.task_id
         LEFT JOIN area_items AS a ON a.id = t.area_id
         WHERE r.session_id = ?1 AND t.deleted_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM v_run_done AS d
                           WHERE d.session_id = r.session_id AND d.task_id = r.task_id)
         ORDER BY r.position",
    )?;
    let tasks = statement
        .query_map(params![session_id, started], |row| {
            let effort: f64 = row.get(4)?;
            let base: Option<i64> = row.get(6)?;
            let before: f64 = row.get(7)?;
            Ok(InfoTask {
                id: row.get(0)?,
                title: row.get(1)?,
                area: row.get(2)?,
                estimate_min: row.get(3)?,
                effort_min: effort.round() as i64,
                previous_left_min: base.map(|base| (base - before.round() as i64).max(0)),
                first_step: row.get(5)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(Some(Info {
        session_id: session_id.to_string(),
        ended_at: ended,
        minutes: (ended - started - paused_ms).max(0) / MINUTE_MS,
        pending: checked.is_none() && !tasks.is_empty(),
        tasks,
    }))
}

// ---------------------------------------------------------------------------
// Toasts: the check-out when a run ends, and the next run when a break is over.
// ---------------------------------------------------------------------------

/// The break a run's end starts (focus::Effect::BreakStarted).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rest {
    pub minutes: i64,
    pub long: bool,
    pub can_extend: bool,
}

/// A toast's words and buttons, worked out apart from showing it.
#[derive(Debug, Clone, PartialEq)]
pub struct ToastText {
    pub title: String,
    pub body: String,
    pub buttons: Vec<Button>,
}

/// The tag every check-out toast shares: a newer one replaces an older one.
pub const CHECKOUT_TAG: &str = "checkout";
/// The tag of the break-over toast.
pub const NEXT_RUN_TAG: &str = "next-run";

/// "Login bug, Invoice export +2": at most three titles.
pub fn titles_line(titles: &[String]) -> String {
    let shown: Vec<&str> = titles.iter().take(3).map(String::as_str).collect();
    let more = titles.len().saturating_sub(shown.len());
    if more > 0 {
        format!("{} +{more}", shown.join(", "))
    } else {
        shown.join(", ")
    }
}

fn rest_line(rest: Option<Rest>) -> Option<String> {
    rest.map(|rest| {
        if rest.long {
            format!(
                "Long break · {} min: walk around, rest your eyes.",
                rest.minutes
            )
        } else {
            format!("Break · {} min: stand up, drink water.", rest.minutes)
        }
    })
}

fn extend_button(rest: Option<Rest>) -> Option<Button> {
    rest.filter(|rest| rest.can_extend).map(|_| Button {
        label: "+5 min, once",
        action: "extend",
    })
}

/// The toast when a run's focus part ends (T-088). Every task done: no
/// question, just "Run N done · k of target". A starter with open tasks
/// asks "Keep going +20?" first; otherwise "What got finished?". `run_no`
/// is None for a run too short to count (under RUN_COUNTS_FROM_MIN).
pub fn run_end_toast(
    run_no: Option<i64>,
    target: i64,
    open: &[String],
    starter: bool,
    rest: Option<Rest>,
) -> ToastText {
    let rest_text = rest_line(rest);
    if open.is_empty() {
        return ToastText {
            title: match run_no {
                Some(n) => format!("Run {n} done · {n} of {target}"),
                None => "Run done".into(),
            },
            body: rest_text.unwrap_or_else(|| "Every task in it is done.".into()),
            buttons: extend_button(rest).into_iter().collect(),
        };
    }
    let answers = [
        Button {
            label: "All done",
            action: "checkout:all",
        },
        Button {
            label: "Some…",
            action: "checkout:some",
        },
        Button {
            label: "None",
            action: "checkout:none",
        },
    ];
    let tasks = titles_line(open);
    if starter {
        let mut buttons = vec![Button {
            label: "Yes ⏎",
            action: "keep",
        }];
        buttons.extend(answers);
        return ToastText {
            title: format!("Keep going +{}?", focus::KEEP_GOING_MIN),
            body: format!("10 min in · {tasks}"),
            buttons,
        };
    }
    let mut buttons = answers.to_vec();
    buttons.extend(extend_button(rest));
    let run = match run_no {
        Some(n) => format!("Run {n} of {target} · {tasks}"),
        None => tasks,
    };
    let body = match rest_text {
        Some(rest) => format!("{run}. {rest}"),
        None => run,
    };
    ToastText {
        title: "What got finished?".into(),
        body,
        buttons,
    }
}

/// The break toast after a focus session with no run tasks (a block, an
/// area, "Just focus"): no check-out, the break and "+5 min, once".
pub fn break_toast(rest: Rest) -> ToastText {
    let (title, body) = if rest.long {
        (
            format!("Long break · {} min", rest.minutes),
            "Four sessions done. Walk around, drink water, rest your eyes.",
        )
    } else {
        (
            format!("Break · {} min", rest.minutes),
            "Stand up, drink water, look away from the screen.",
        )
    };
    ToastText {
        title,
        body: body.into(),
        buttons: extend_button(Some(rest)).into_iter().collect(),
    }
}

/// The break-over toast: "Run N+1: <next tasks>" [Start ⏎] [10 min] [Later].
/// The tasks are worked out again when a button is clicked.
pub fn break_over_toast(next_no: i64, titles: &[String]) -> ToastText {
    let buttons = vec![
        Button {
            label: "Start ⏎",
            action: "start",
        },
        Button {
            label: "10 min",
            action: "starter",
        },
        Button {
            label: "Later",
            action: "later",
        },
    ];
    if titles.is_empty() {
        return ToastText {
            title: "Break over".into(),
            body: format!("Start run {next_no}?"),
            buttons,
        };
    }
    ToastText {
        title: format!("Run {next_no}: {}", titles_line(titles)),
        body: "Break over.".into(),
        buttons,
    }
}

fn changed(app: &AppHandle) {
    use tauri::Emitter;
    let _ = app.emit(
        "data-changed",
        ["task_items", "focus_sessions", "focus_run_tasks"],
    );
    let _ = app.emit("focus-changed", ());
}

/// Shows the check-out toast for a run that just ended (off the UI thread).
pub fn show_run_end(app: &AppHandle, session_id: &str, starter: bool, rest: Option<Rest>) {
    let now = clock::now_ms();
    let read = {
        let db = app.state::<Db>();
        let conn = db.write.lock();
        (|| -> rusqlite::Result<(Option<i64>, i64, Vec<String>, bool)> {
            let open = open_tasks(&conn, session_id)?;
            let asked = pending(&conn)?.as_deref() == Some(session_id);
            Ok((
                run_number(&conn, session_id, now)?,
                run_target(&conn),
                open.into_iter().map(|(_, title)| title).collect(),
                asked,
            ))
        })()
    };
    let (run_no, target, open, asked) = match read {
        Ok(read) => read,
        Err(error) => {
            log::warn!("could not read the run for its check-out: {error}");
            return;
        }
    };
    // Open tasks but not pending (continued already): nothing to ask.
    let open = if asked { open } else { Vec::new() };
    let text = run_end_toast(run_no, target, &open, starter, rest);
    let handle = app.clone();
    let id = session_id.to_string();
    let ask = !open.is_empty();
    let result = notify::show_styled(
        app,
        notify::Kind::Normal,
        notify::Style {
            tag: Some(CHECKOUT_TAG),
            long: false,
        },
        &text.title,
        &text.body,
        &text.buttons,
        move |action| match action.as_deref() {
            Some("checkout:all") => answer_now(&handle, &id, &Answer::All),
            Some("checkout:none") => answer_now(&handle, &id, &Answer::None),
            Some("checkout:some") => {
                crate::windows::spawn_open_checkout(handle.clone(), Some(id.clone()));
            }
            None if ask => {
                crate::windows::spawn_open_checkout(handle.clone(), Some(id.clone()));
            }
            None => {}
            Some("keep") => keep_going(&handle, &id),
            Some("extend") => {
                let id = focus::new_id(clock::now_ms());
                focus::dispatch(&handle, focus::Event::Extend { id });
            }
            Some(_) => {}
        },
    );
    if let Err(error) = result {
        log::warn!("could not show the check-out toast: {error}");
    }
}

/// Shows the plain break toast (off the UI thread).
pub fn show_break(app: &AppHandle, rest: Rest) {
    let text = break_toast(rest);
    let handle = app.clone();
    let result = notify::show(
        app,
        notify::Kind::Normal,
        &text.title,
        &text.body,
        &text.buttons,
        move |action| {
            if action.as_deref() == Some("extend") {
                let id = focus::new_id(clock::now_ms());
                focus::dispatch(&handle, focus::Event::Extend { id });
            }
        },
    );
    if let Err(error) = result {
        log::warn!("could not show the break toast: {error}");
    }
}

/// [All done] or [None] on the toast. An older toast clicked after a newer
/// check-out replaced it does nothing.
fn answer_now(app: &AppHandle, session_id: &str, how: &Answer) {
    let result = {
        let db = app.state::<Db>();
        let conn = db.write.lock();
        answer(&conn, session_id, how, clock::now_ms())
    };
    match result {
        Ok(()) => changed(app),
        Err(error) => log::info!("check-out not saved: {error}"),
    }
}

/// "Keep going +20?" → Yes: the starter's open tasks go on as a 20-minute
/// run (it ends the break), and the starter's check-out is not asked.
pub fn keep_going(app: &AppHandle, session_id: &str) {
    let ids: Vec<String> = {
        let db = app.state::<Db>();
        let conn = db.write.lock();
        open_tasks(&conn, session_id)
            .map(|tasks| tasks.into_iter().map(|(id, _)| id).collect())
            .unwrap_or_default()
    };
    if ids.is_empty() {
        return;
    }
    match focus::start_run(app, &ids, Some(focus::KEEP_GOING_MIN), true) {
        Ok(effects) if effects.iter().any(|e| matches!(e, focus::Effect::Save(_))) => {
            let db = app.state::<Db>();
            if let Err(error) = continued(&db.write.lock(), session_id, clock::now_ms()) {
                log::warn!("could not record the run going on: {error}");
            }
            changed(app);
        }
        Ok(_) => log::info!("keep going: a run is already on"),
        Err(error) => log::warn!("could not keep going: {error}"),
    }
}

/// Shows the break-over toast (off the UI thread).
pub fn show_break_over(app: &AppHandle) {
    let now = clock::now_ms();
    let read = {
        let db = app.state::<Db>();
        let conn = db.write.lock();
        runs_today(&conn, now).and_then(|runs| {
            run_plan::next_run(&conn, now, focus::RUN_MIN).map(|(tasks, _)| (runs, tasks))
        })
    };
    let (runs, tasks) = match read {
        Ok(read) => read,
        Err(error) => {
            log::warn!("could not work out the next run: {error}");
            (0, Vec::new())
        }
    };
    let titles: Vec<String> = tasks.into_iter().map(|(_, title)| title).collect();
    let text = break_over_toast(runs + 1, &titles);
    let handle = app.clone();
    let result = notify::show_styled(
        app,
        notify::Kind::Normal,
        notify::Style {
            tag: Some(NEXT_RUN_TAG),
            long: false,
        },
        &text.title,
        &text.body,
        &text.buttons,
        move |action| match action.as_deref() {
            Some("start") => start_next(&handle, None),
            Some("starter") => start_next(&handle, Some(focus::STARTER_MIN)),
            _ => {}
        },
    );
    if let Err(error) = result {
        log::warn!("could not show the break-over toast: {error}");
    }
}

/// [Start ⏎] / [10 min] on the break-over toast: the tasks are worked out
/// now (run_plan::next_run). With none, the next round counts for what the
/// last session was for, as before runs.
pub fn start_next(app: &AppHandle, minutes: Option<i64>) {
    let now = clock::now_ms();
    let ids: Vec<String> = {
        let db = app.state::<Db>();
        let conn = db.write.lock();
        run_plan::next_run(&conn, now, minutes.unwrap_or(focus::RUN_MIN))
            .map(|(tasks, _)| tasks.into_iter().map(|(id, _)| id).collect())
            .unwrap_or_default()
    };
    if ids.is_empty() {
        let (block, area) = {
            let db = app.state::<Db>();
            let conn = db.write.lock();
            focus::last_target(&conn)
        };
        focus::start_for(app, block.as_deref(), area.as_deref(), false);
        return;
    }
    if let Err(error) = focus::start_run(app, &ids, minutes, false) {
        log::warn!("could not start the next run: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{db, migrate};

    const T0: i64 = 1_794_387_600_000; // 2026-11-11 12:00 Addis
    const MIN: i64 = MINUTE_MS;

    fn conn() -> Connection {
        let mut conn = Connection::open_in_memory().expect("open");
        db::configure(&conn).expect("pragmas");
        migrate::run(&mut conn, migrate::MIGRATIONS, 0).expect("migrate");
        conn.execute_batch(
            "INSERT INTO task_items (id, title, estimate_min, created_at, updated_at) VALUES
               ('a', 'Login bug', 20, 0, 0),
               ('b', 'Invoice export', 120, 0, 0),
               ('c', 'Kifiya application', NULL, 0, 0);",
        )
        .expect("tasks");
        conn
    }

    /// An ended run of `tasks` from `start`, 30 min, with no lane spans
    /// (the time is shared across its tasks), closed like apply_db does.
    fn run(conn: &Connection, id: &str, start: i64, tasks: &[&str]) {
        conn.execute(
            "INSERT INTO focus_sessions (id, kind, started_at, planned_min, ended_at, outcome)
             VALUES (?1, 'focus', ?2, 30, ?3, 'completed')",
            params![id, start, start + 30 * MIN],
        )
        .expect("session");
        for (n, task) in tasks.iter().enumerate() {
            conn.execute(
                "INSERT INTO focus_run_tasks (session_id, task_id, position) VALUES (?1, ?2, ?3)",
                params![id, task, n as i64 + 1],
            )
            .expect("lane");
        }
        crate::focus::finish_run(conn, id).expect("finish");
        on_close(conn, id, start + 30 * MIN).expect("close");
    }

    fn checkout_of(conn: &Connection, id: &str) -> (Option<i64>, Option<String>) {
        conn.query_row(
            "SELECT checked_out_at, checkout FROM focus_sessions WHERE id = ?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("session")
    }

    fn results(conn: &Connection, id: &str) -> Vec<(String, Option<String>)> {
        conn.prepare(
            "SELECT task_id, result FROM focus_run_tasks WHERE session_id = ?1 ORDER BY position",
        )
        .expect("prepare")
        .query_map([id], |row| Ok((row.get(0)?, row.get(1)?)))
        .expect("query")
        .collect::<Result<_, _>>()
        .expect("rows")
    }

    fn status(conn: &Connection, id: &str) -> String {
        conn.query_row("SELECT status FROM task_items WHERE id = ?1", [id], |row| {
            row.get(0)
        })
        .expect("task")
    }

    #[test]
    fn a_run_with_every_task_done_asks_nothing() {
        let conn = conn();
        conn.execute(
            "UPDATE task_items SET status = 'done' WHERE id IN ('a', 'b')",
            [],
        )
        .expect("done");
        run(&conn, "r1", T0, &["a", "b"]);
        assert_eq!(
            checkout_of(&conn, "r1"),
            (Some(T0 + 30 * MIN), Some("live".into()))
        );
        assert_eq!(pending(&conn).expect("pending"), None);
    }

    #[test]
    fn all_done_marks_the_open_tasks_done_in_one_undo() {
        let conn = conn();
        run(&conn, "r1", T0, &["a", "b"]);
        assert_eq!(pending(&conn).expect("pending").as_deref(), Some("r1"));
        answer(&conn, "r1", &Answer::All, T0 + 31 * MIN).expect("answer");
        assert_eq!(
            (status(&conn, "a"), status(&conn, "b")),
            ("done".into(), "done".into())
        );
        assert_eq!(
            results(&conn, "r1"),
            [
                ("a".into(), Some("done".into())),
                ("b".into(), Some("done".into()))
            ]
        );
        assert_eq!(checkout_of(&conn, "r1").1.as_deref(), Some("all"));
        assert_eq!(pending(&conn).expect("pending"), None);
        // Answered once only.
        assert!(answer(&conn, "r1", &Answer::None, T0 + 32 * MIN).is_err());
        // One undo puts both tasks back and the check-out is pending again.
        undo(&conn, "r1", T0 + 33 * MIN).expect("undo");
        assert_eq!(
            (status(&conn, "a"), status(&conn, "b")),
            ("todo".into(), "todo".into())
        );
        assert_eq!(
            results(&conn, "r1"),
            [("a".into(), None), ("b".into(), None)]
        );
        assert_eq!(pending(&conn).expect("pending").as_deref(), Some("r1"));
        assert!(
            undo(&conn, "r1", T0 + 34 * MIN).is_err(),
            "nothing left to undo"
        );
    }

    #[test]
    fn a_second_answer_undoes_only_itself() {
        let conn = conn();
        run(&conn, "r1", T0, &["a"]);
        answer(&conn, "r1", &Answer::All, T0 + 31 * MIN).expect("all");
        undo(&conn, "r1", T0 + 32 * MIN).expect("undo all");
        answer(&conn, "r1", &Answer::None, T0 + 33 * MIN).expect("none");
        // Ticked done on Tasks after the second answer.
        conn.execute(
            "UPDATE task_items SET status = 'done', completed_at = ?1 WHERE id = 'a'",
            [T0 + 34 * MIN],
        )
        .expect("tick");
        undo(&conn, "r1", T0 + 35 * MIN).expect("undo none");
        // The first answer's "a → done" is not replayed: a stays done.
        assert_eq!(status(&conn, "a"), "done");
    }

    #[test]
    fn none_records_no_progress_and_changes_no_task() {
        let conn = conn();
        run(&conn, "r1", T0, &["a", "b"]);
        answer(&conn, "r1", &Answer::None, T0 + 31 * MIN).expect("answer");
        assert_eq!(
            (status(&conn, "a"), status(&conn, "b")),
            ("todo".into(), "todo".into())
        );
        assert_eq!(
            results(&conn, "r1"),
            [
                ("a".into(), Some("same".into())),
                ("b".into(), Some("same".into()))
            ]
        );
        assert_eq!(checkout_of(&conn, "r1").1.as_deref(), Some("none"));
        undo(&conn, "r1", T0 + 32 * MIN).expect("undo");
        assert_eq!(
            results(&conn, "r1"),
            [("a".into(), None), ("b".into(), None)]
        );
    }

    #[test]
    fn some_ticks_sets_time_left_and_the_next_step_and_undoes_them() {
        let conn = conn();
        run(&conn, "r1", T0, &["a", "b", "c"]);
        let sheet = info(&conn, "r1").expect("info").expect("run");
        assert!(sheet.pending);
        assert_eq!(sheet.minutes, 30);
        let b = sheet.tasks.iter().find(|t| t.id == "b").expect("b");
        // Shared evenly across three tasks: 10 min each; nothing before.
        assert_eq!((b.effort_min, b.previous_left_min), (10, Some(120)));
        let some = Answer::Some(vec![
            TaskAnswer {
                task_id: "a".into(),
                done: true,
                ..TaskAnswer::default()
            },
            TaskAnswer {
                task_id: "b".into(),
                done: false,
                left_min: Some(110),
                next_step: Some("  attach CV ".into()),
            },
        ]);
        let at = T0 + 31 * MIN;
        answer(&conn, "r1", &some, at).expect("answer");
        let row: (String, Option<i64>, Option<i64>, Option<String>) = conn
            .query_row(
                "SELECT status, left_min, left_at, first_step FROM task_items WHERE id = 'b'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .expect("b");
        assert_eq!(
            row,
            ("todo".into(), Some(110), Some(at), Some("attach CV".into()))
        );
        assert_eq!(status(&conn, "a"), "done");
        assert_eq!(
            results(&conn, "r1"),
            [
                ("a".into(), Some("done".into())),
                ("b".into(), Some("open".into())),
                ("c".into(), Some("open".into()))
            ]
        );
        let step: Option<String> = conn
            .query_row(
                "SELECT next_step FROM focus_run_tasks WHERE session_id = 'r1' AND task_id = 'b'",
                [],
                |r| r.get(0),
            )
            .expect("step");
        assert_eq!(step.as_deref(), Some("attach CV"));
        // A later run sees the new time left, less nothing yet (left_at is after this run).
        run(&conn, "r2", T0 + 60 * MIN, &["b"]);
        let later = info(&conn, "r2").expect("info").expect("run");
        assert_eq!(later.tasks[0].previous_left_min, Some(110));
        // Undo puts the task, its time left and its first step back.
        answer(&conn, "r2", &Answer::None, T0 + 91 * MIN).expect("r2");
        undo(&conn, "r1", T0 + 92 * MIN).expect("undo");
        let row: (String, Option<i64>, Option<i64>, Option<String>) = conn
            .query_row(
                "SELECT status, left_min, left_at, first_step FROM task_items WHERE id = 'b'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .expect("b");
        assert_eq!(row, ("todo".into(), None, None, None));
        assert_eq!(status(&conn, "a"), "todo");
        // r1 is the newest unanswered run again (r2 was answered).
        assert_eq!(pending(&conn).expect("pending").as_deref(), Some("r1"));
    }

    #[test]
    fn a_newer_pending_check_out_turns_the_older_one_unknown() {
        let conn = conn();
        run(&conn, "r1", T0, &["a"]);
        run(&conn, "r2", T0 + 40 * MIN, &["b"]);
        assert_eq!(pending(&conn).expect("pending").as_deref(), Some("r2"));
        assert_eq!(checkout_of(&conn, "r1").1.as_deref(), Some("unknown"));
        assert_eq!(results(&conn, "r1"), [("a".into(), Some("unknown".into()))]);
        assert_eq!(status(&conn, "a"), "todo");
        assert!(answer(&conn, "r1", &Answer::All, T0 + 80 * MIN).is_err());
        // Old data: an unknown check-out has nothing to undo.
        assert!(undo(&conn, "r1", T0 + 80 * MIN).is_err());
    }

    #[test]
    fn continuing_a_run_skips_its_check_out() {
        let conn = conn();
        run(&conn, "r1", T0, &["a", "b"]);
        continued(&conn, "r1", T0 + 31 * MIN).expect("continued");
        assert_eq!(pending(&conn).expect("pending"), None);
        assert_eq!(checkout_of(&conn, "r1").1.as_deref(), Some("continued"));
        assert_eq!(
            results(&conn, "r1"),
            [
                ("a".into(), Some("open".into())),
                ("b".into(), Some("open".into()))
            ]
        );
    }

    #[test]
    fn a_task_finished_elsewhere_ends_the_pending_check_out() {
        let conn = conn();
        run(&conn, "r1", T0, &["a"]);
        conn.execute("UPDATE task_items SET status = 'done' WHERE id = 'a'", [])
            .expect("done");
        assert_eq!(pending(&conn).expect("pending"), None);
    }

    #[test]
    fn runs_today_and_the_target() {
        let conn = conn();
        assert_eq!(run_target(&conn), 8);
        conn.execute(
            "INSERT INTO core_settings (key, value_json, updated_at) VALUES ('day.good_hours', '5', 0)",
            [],
        )
        .expect("setting");
        assert_eq!(run_target(&conn), 10);
        run(&conn, "r1", T0, &["a"]);
        run(&conn, "r2", T0 + 40 * MIN, &["b"]);
        conn.execute_batch(&format!(
            "INSERT INTO focus_sessions (id, kind, started_at, planned_min, ended_at, run_of) VALUES
               ('plus5', 'focus', {a}, 5, {b}, 'r2'),
               ('short', 'focus', {a}, 30, {c}, NULL),
               ('brk', 'break', {a}, 5, {b}, 'r2'),
               ('old', 'focus', {y}, 30, {y30}, NULL),
               ('plain', 'focus', {a}, 30, {d}, NULL);
             INSERT INTO focus_run_tasks (session_id, task_id, position) VALUES ('short', 'a', 1);",
            a = T0 + 80 * MIN,
            b = T0 + 85 * MIN,
            c = T0 + 83 * MIN,
            d = T0 + 110 * MIN,
            y = T0 - 24 * 60 * MIN,
            y30 = T0 - 24 * 60 * MIN + 30 * MIN,
        ))
        .expect("others");
        // 'plain' has no run tasks: not a run.
        assert_eq!(runs_today(&conn, T0 + 120 * MIN).expect("runs"), 2);
        assert_eq!(
            run_number(&conn, "r2", T0 + 120 * MIN).expect("no"),
            Some(2)
        );
        assert_eq!(
            run_number(&conn, "short", T0 + 120 * MIN).expect("no"),
            None
        );
    }

    fn actions(text: &ToastText) -> Vec<&str> {
        text.buttons.iter().map(|b| b.action).collect()
    }

    #[test]
    fn the_run_end_toast_asks_only_when_something_is_open() {
        let rest = Some(Rest {
            minutes: 5,
            long: false,
            can_extend: true,
        });
        let done = run_end_toast(Some(3), 8, &[], false, rest);
        assert_eq!(done.title, "Run 3 done · 3 of 8");
        assert_eq!(actions(&done), ["extend"]);
        assert!(
            run_end_toast(Some(3), 8, &[], false, None)
                .buttons
                .is_empty()
        );
        let open = vec!["Login bug".to_string(), "Invoice export".to_string()];
        let ask = run_end_toast(Some(3), 8, &open, false, rest);
        assert_eq!(ask.title, "What got finished?");
        assert_eq!(
            ask.body,
            "Run 3 of 8 · Login bug, Invoice export. Break · 5 min: stand up, drink water."
        );
        assert_eq!(
            actions(&ask),
            ["checkout:all", "checkout:some", "checkout:none", "extend"]
        );
        // A starter asks to keep going first.
        let starter = run_end_toast(Some(1), 8, &open, true, rest);
        assert_eq!(starter.title, "Keep going +20?");
        assert_eq!(
            actions(&starter),
            ["keep", "checkout:all", "checkout:some", "checkout:none"]
        );
        assert_eq!(starter.buttons[0].label, "Yes ⏎");
        // No break, no +5.
        assert_eq!(
            actions(&run_end_toast(Some(2), 8, &open, false, None)).len(),
            3
        );
        // Too short to count: no run number.
        assert_eq!(run_end_toast(None, 8, &[], false, None).title, "Run done");
        assert_eq!(
            run_end_toast(None, 8, &open, false, None).body,
            "Login bug, Invoice export"
        );
    }

    #[test]
    fn the_plain_break_toast_offers_five_more_once() {
        let text = break_toast(Rest {
            minutes: 5,
            long: false,
            can_extend: true,
        });
        assert_eq!(text.title, "Break · 5 min");
        assert_eq!(actions(&text), ["extend"]);
        let long = break_toast(Rest {
            minutes: 15,
            long: true,
            can_extend: false,
        });
        assert_eq!(long.title, "Long break · 15 min");
        assert!(long.buttons.is_empty());
    }

    #[test]
    fn the_break_over_toast_names_the_next_run() {
        let titles: Vec<String> = ["A", "B", "C", "D", "E"].map(String::from).to_vec();
        let text = break_over_toast(4, &titles);
        assert_eq!(text.title, "Run 4: A, B, C +2");
        assert_eq!(actions(&text), ["start", "starter", "later"]);
        assert_eq!(break_over_toast(1, &[]).title, "Break over");
    }
}
