//! What a run proposes (T-087, R-RUN-04): the Up next tasks that fill it, and
//! the set-time anchor (a call, a timed task, a prayer) that cuts it short.
//! The fill is the same rule as src/features/focus/runPlan.ts; both are
//! checked against src/features/focus/fixtures/run_fill.json.

use rusqlite::Connection;
use serde::Serialize;

use crate::{focus, prayer, tasks};

const MINUTE_MS: i64 = 60_000;
/// Most tasks a run proposes.
pub const MAX_ROWS: usize = 5;
/// What a task with no estimate counts for.
pub const NO_ESTIMATE_MIN: i64 = 30;
/// A run stops this long before an anchor, to get ready for it.
pub const ANCHOR_LEAD_MIN: i64 = 5;
/// Up next rows the sheet gets: the proposal and what + Add takes next.
pub const OFFER_ROWS: i64 = 20;

/// The tasks a run of `minutes` proposes, from Up next in order: each counts
/// its estimate (no estimate: 30 min) until the run is full, at most five. A
/// first task that fills the run on its own goes alone.
pub fn propose(rows: &[(String, Option<i64>)], minutes: i64) -> Vec<String> {
    let mut filled = 0;
    let mut picked = Vec::new();
    for (id, estimate) in rows {
        if picked.len() >= MAX_ROWS || filled >= minutes {
            break;
        }
        filled += estimate.filter(|min| *min > 0).unwrap_or(NO_ESTIMATE_MIN);
        picked.push(id.clone());
    }
    picked
}

/// Something at a set time a run must not cross.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Anchor {
    /// "Standup", "Dhuhr", a timed task's title.
    pub label: String,
    /// When it starts (epoch ms).
    pub at: i64,
}

/// A run's length once anchors are taken into account.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Cap {
    pub minutes: i64,
    pub ends_at: i64,
    /// The anchor that cut it short, if one did.
    pub anchor: Option<Anchor>,
}

/// Caps a run of `minutes` starting `now` so it ends ANCHOR_LEAD_MIN before
/// the first anchor that would fall inside it (or at the anchor itself when
/// the lead leaves under 5 min). At least 1 minute.
pub fn cap(now: i64, minutes: i64, anchors: &[Anchor]) -> Cap {
    let minutes = minutes.max(1);
    let end = now + minutes * MINUTE_MS;
    let lead = ANCHOR_LEAD_MIN * MINUTE_MS;
    let first = anchors
        .iter()
        .filter(|anchor| anchor.at > now && anchor.at - lead < end)
        .min_by_key(|anchor| anchor.at);
    let Some(anchor) = first else {
        return Cap {
            minutes,
            ends_at: end,
            anchor: None,
        };
    };
    let stop = if anchor.at - lead - now >= 5 * MINUTE_MS {
        anchor.at - lead
    } else {
        anchor.at
    };
    let capped = ((stop - now) / MINUTE_MS).clamp(1, minutes);
    Cap {
        minutes: capped,
        ends_at: now + capped * MINUTE_MS,
        anchor: Some(anchor.clone()),
    }
}

/// Anchors from `now` to `until`: timed calendar events, timed open tasks and
/// each prayer's toast (the plan: "a run that would cross that moment stops
/// at it"; the quiet window after it is for pushes, prayer::quiet_windows).
pub fn anchors(conn: &Connection, now: i64, until: i64) -> rusqlite::Result<Vec<Anchor>> {
    let mut found = timed_anchors(conn, now, until)?;
    let config = prayer::config(conn);
    if config.enabled {
        let today = prayer::local_date(now);
        for date in [Some(today), today.succ_opt()].into_iter().flatten() {
            for anchor in prayer::anchors(date, &config) {
                if anchor.notify_at > now && anchor.notify_at < until {
                    found.push(Anchor {
                        label: anchor.name.to_string(),
                        at: anchor.notify_at,
                    });
                }
            }
        }
    }
    found.sort_by_key(|anchor| anchor.at);
    Ok(found)
}

/// The set times strictly between `now` and `until`, without prayers: timed
/// calendar events (all-day ones excluded) and timed open tasks. Pushes keep
/// quiet around these (push.rs `call_windows`).
pub fn timed_anchors(conn: &Connection, now: i64, until: i64) -> rusqlite::Result<Vec<Anchor>> {
    let mut found = Vec::new();
    let mut events = conn.prepare(
        "SELECT summary, start_at FROM cal_occurrences
         WHERE deleted_at IS NULL AND all_day = 0 AND start_at > ?1 AND start_at < ?2",
    )?;
    for row in events.query_map([now, until], |row| {
        Ok(Anchor {
            label: row.get(0)?,
            at: row.get(1)?,
        })
    })? {
        found.push(row?);
    }
    let mut timed = conn.prepare(
        "SELECT title, due_at FROM task_items
         WHERE deleted_at IS NULL AND status = 'todo' AND due_at > ?1 AND due_at < ?2",
    )?;
    for row in timed.query_map([now, until], |row| {
        Ok(Anchor {
            label: row.get(0)?,
            at: row.get(1)?,
        })
    })? {
        found.push(row?);
    }
    found.sort_by_key(|anchor| anchor.at);
    Ok(found)
}

/// A run of `minutes` from `now`, capped before the next anchor.
pub fn capped(conn: &Connection, now: i64, minutes: i64) -> rusqlite::Result<Cap> {
    let until = now + (minutes.max(1) + ANCHOR_LEAD_MIN) * MINUTE_MS;
    Ok(cap(now, minutes, &anchors(conn, now, until)?))
}

/// The run the tray starts with one click: Up next's proposal for a default
/// run, capped before the next anchor. None when nothing is up next.
pub fn proposal(
    conn: &Connection,
    now: i64,
) -> rusqlite::Result<Option<(Vec<tasks::NextTask>, Cap)>> {
    let cap = capped(conn, now, focus::RUN_MIN)?;
    let offered = tasks::up_next(conn, now, OFFER_ROWS)?;
    let rows: Vec<(String, Option<i64>)> = offered
        .iter()
        .map(|task| (task.id.clone(), task.estimate_min))
        .collect();
    let ids = propose(&rows, cap.minutes);
    let picked: Vec<tasks::NextTask> = offered
        .into_iter()
        .filter(|task| ids.contains(&task.id))
        .collect();
    Ok((!picked.is_empty()).then_some((picked, cap)))
}

/// The next run after a break (T-088): the last run's open tasks first,
/// then Up next, filled for a run of `minutes` capped before the next
/// anchor. Worked out when the toast's button is clicked, so a task ticked
/// done during the break is not proposed again. Empty: nothing to do.
pub fn next_run(
    conn: &Connection,
    now: i64,
    minutes: i64,
) -> rusqlite::Result<(Vec<(String, String)>, Cap)> {
    let cap = capped(conn, now, minutes)?;
    let mut rows: Vec<(String, String, Option<i64>)> = conn
        .prepare(
            "SELECT t.id, t.title, t.estimate_min FROM focus_run_tasks AS r
             JOIN task_items AS t ON t.id = r.task_id
             WHERE r.session_id = (
                 SELECT s.id FROM focus_sessions AS s
                 WHERE s.kind = 'focus' AND s.ended_at IS NOT NULL
                   AND EXISTS (SELECT 1 FROM focus_run_tasks AS k WHERE k.session_id = s.id)
                 ORDER BY s.ended_at DESC, s.id DESC LIMIT 1)
               AND t.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM v_run_done AS d WHERE d.session_id = r.session_id AND d.task_id = r.task_id)
             ORDER BY r.position",
        )?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
        .collect::<rusqlite::Result<_>>()?;
    for task in tasks::up_next(conn, now, OFFER_ROWS)? {
        if !rows.iter().any(|(id, _, _)| *id == task.id) {
            rows.push((task.id, task.title, task.estimate_min));
        }
    }
    let fill: Vec<(String, Option<i64>)> = rows
        .iter()
        .map(|(id, _, estimate)| (id.clone(), *estimate))
        .collect();
    let ids = propose(&fill, cap.minutes);
    let picked = rows
        .into_iter()
        .filter(|(id, _, _)| ids.contains(id))
        .map(|(id, title, _)| (id, title))
        .collect();
    Ok((picked, cap))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{db, migrate};

    const MIN: i64 = MINUTE_MS;
    /// 2026-11-11 10:00 in Addis Ababa: no prayer until Dhuhr.
    const TEN: i64 = 1_794_387_600_000 - 2 * 60 * MIN;

    fn conn() -> Connection {
        let mut conn = Connection::open_in_memory().expect("open");
        db::configure(&conn).expect("pragmas");
        migrate::run(&mut conn, migrate::MIGRATIONS, 0).expect("migrate");
        conn
    }

    #[test]
    fn the_fill_matches_the_shared_cases() {
        let cases: serde_json::Value = serde_json::from_str(include_str!(
            "../../src/features/focus/fixtures/run_fill.json"
        ))
        .expect("fixture");
        for case in cases["cases"].as_array().expect("cases") {
            let rows: Vec<(String, Option<i64>)> = case["rows"]
                .as_array()
                .expect("rows")
                .iter()
                .map(|row| {
                    (
                        row["id"].as_str().expect("id").to_string(),
                        row["estimate_min"].as_i64(),
                    )
                })
                .collect();
            let want: Vec<String> = case["want"]
                .as_array()
                .expect("want")
                .iter()
                .map(|id| id.as_str().expect("id").to_string())
                .collect();
            let minutes = case["minutes"].as_i64().expect("minutes");
            assert_eq!(propose(&rows, minutes), want, "{}", case["name"]);
        }
    }

    fn anchor(label: &str, at: i64) -> Anchor {
        Anchor {
            label: label.into(),
            at,
        }
    }

    #[test]
    fn a_run_ends_before_the_first_anchor_inside_it() {
        // Nothing ahead: the full run.
        assert_eq!(cap(TEN, 30, &[]).minutes, 30);
        assert_eq!(cap(TEN, 30, &[]).ends_at, TEN + 30 * MIN);
        // A call at 10:30 cuts a 30-min run to 25: "Ends 10:25 · Call at 10:30".
        let call = anchor("Call", TEN + 30 * MIN);
        let capped = cap(TEN, 30, std::slice::from_ref(&call));
        assert_eq!(capped.minutes, 25);
        assert_eq!(capped.ends_at, TEN + 25 * MIN);
        assert_eq!(capped.anchor, Some(call));
        // An anchor whose lead starts after the run leaves it alone.
        assert_eq!(
            cap(TEN, 30, &[anchor("Later", TEN + 36 * MIN)]).anchor,
            None
        );
        assert_eq!(cap(TEN, 30, &[anchor("Edge", TEN + 35 * MIN)]).minutes, 30);
        // The earliest wins; one already past is ignored.
        let both = [
            anchor("Past", TEN - MIN),
            anchor("Second", TEN + 25 * MIN),
            anchor("First", TEN + 20 * MIN),
        ];
        let capped = cap(TEN, 30, &both);
        assert_eq!(capped.minutes, 15);
        assert_eq!(capped.anchor.map(|a| a.label).as_deref(), Some("First"));
        // Too close for the lead: the run stops at the anchor itself.
        assert_eq!(cap(TEN, 30, &[anchor("Soon", TEN + 7 * MIN)]).minutes, 7);
        assert_eq!(cap(TEN, 30, &[anchor("Now", TEN + 20_000)]).minutes, 1);
        // Seconds into a minute: never past the stop.
        let capped = cap(TEN + 20_000, 30, &[anchor("Call", TEN + 30 * MIN)]);
        assert_eq!(capped.minutes, 24);
        assert!(capped.ends_at <= TEN + 25 * MIN);
    }

    #[test]
    fn anchors_come_from_the_calendar_timed_tasks_and_prayers() {
        let conn = conn();
        conn.execute_batch(&format!(
            "INSERT INTO cal_occurrences (id, ical_uid, summary, start_at, end_at, local_date,
                                          all_day, created_at, updated_at, deleted_at) VALUES
               ('e1', 'u1', 'Standup', {call}, {call_end}, '2026-11-11', 0, 0, 0, NULL),
               ('e2', 'u2', 'Holiday', {call}, {call_end}, '2026-11-11', 1, 0, 0, NULL),
               ('e3', 'u3', 'Gone', {call}, {call_end}, '2026-11-11', 0, 0, 0, 1);
             INSERT INTO task_items (id, title, status, due_at, created_at, updated_at) VALUES
               ('t1', 'Pay rent', 'todo', {task}, 0, 0),
               ('t2', 'Done call', 'done', {task}, 0, 0);",
            call = TEN + 20 * MIN,
            call_end = TEN + 50 * MIN,
            task = TEN + 25 * MIN,
        ))
        .expect("rows");
        let found = anchors(&conn, TEN, TEN + 35 * MIN).expect("anchors");
        assert_eq!(
            found,
            [
                anchor("Standup", TEN + 20 * MIN),
                anchor("Pay rent", TEN + 25 * MIN)
            ]
        );
        let capped = capped(&conn, TEN, 30).expect("cap");
        assert_eq!(capped.minutes, 15);
        // Near noon, Dhuhr's quiet window is an anchor (its toast time).
        let noon = TEN + 2 * 60 * MIN;
        let dhuhr = prayer::quiet_windows(prayer::local_date(noon), &prayer::config(&conn))[1].0;
        let found = anchors(&conn, noon - 30 * MIN, noon + 60 * MIN).expect("anchors");
        assert_eq!(found, [anchor("Dhuhr", dhuhr)]);
        // Prayer times off: no prayer anchors.
        conn.execute(
            "INSERT INTO core_settings (key, value_json, updated_at)
             VALUES ('prayer.enabled', 'false', 0)",
            [],
        )
        .expect("setting");
        assert!(
            anchors(&conn, noon - 30 * MIN, noon + 60 * MIN)
                .expect("anchors")
                .is_empty()
        );
    }

    #[test]
    fn the_tray_proposes_up_next_for_a_default_run() {
        let conn = conn();
        assert_eq!(proposal(&conn, TEN).expect("empty"), None);
        conn.execute_batch(
            "INSERT INTO task_items (id, title, status, estimate_min, created_at, updated_at) VALUES
               ('a', 'Login bug', 'todo', 10, 1, 0),
               ('b', 'Invoice export', 'todo', 15, 2, 0),
               ('c', 'Kifiya application', 'todo', 20, 3, 0),
               ('d', 'Read docs', 'todo', NULL, 4, 0);",
        )
        .expect("tasks");
        let ids = |tasks: Vec<tasks::NextTask>| -> Vec<String> {
            tasks.into_iter().map(|task| task.id).collect()
        };
        let (picked, cap) = proposal(&conn, TEN).expect("proposal").expect("some");
        assert_eq!(ids(picked), ["a", "b", "c"]);
        assert_eq!(cap.minutes, focus::RUN_MIN);
        // A call at 10:20 cuts the run to 15 min: fewer tasks fill it.
        conn.execute(
            "INSERT INTO cal_occurrences (id, ical_uid, summary, start_at, end_at, local_date,
                                          all_day, created_at, updated_at)
             VALUES ('e1', 'u1', 'Call', ?1, ?1, '2026-11-11', 0, 0, 0)",
            [TEN + 20 * MIN],
        )
        .expect("call");
        let (picked, cap) = proposal(&conn, TEN).expect("proposal").expect("some");
        assert_eq!(ids(picked), ["a", "b"]);
        assert_eq!(cap.minutes, 15);
    }

    #[test]
    fn the_next_run_is_worked_out_when_its_button_is_clicked() {
        let conn = conn();
        conn.execute_batch(&format!(
            "INSERT INTO task_items (id, title, status, estimate_min, created_at, updated_at) VALUES
               ('a', 'Login bug', 'todo', 10, 1, 0),
               ('b', 'Invoice export', 'todo', 10, 2, 0),
               ('k', 'Kifiya application', 'todo', 15, 9, 0);
             INSERT INTO focus_sessions (id, kind, started_at, planned_min, ended_at) VALUES
               ('r1', 'focus', {start}, 30, {end});
             INSERT INTO focus_run_tasks (session_id, task_id, position) VALUES ('r1', 'k', 1);",
            start = TEN - 40 * MIN,
            end = TEN - 10 * MIN,
        ))
        .expect("rows");
        let ids = |conn: &Connection| -> Vec<String> {
            next_run(conn, TEN, focus::RUN_MIN)
                .expect("next")
                .0
                .into_iter()
                .map(|(id, _)| id)
                .collect()
        };
        // The last run's open task first, then Up next until the run is full.
        assert_eq!(ids(&conn), ["k", "a", "b"]);
        // Ticked done during the break: the click no longer proposes it.
        conn.execute("UPDATE task_items SET status = 'done' WHERE id = 'k'", [])
            .expect("done");
        assert_eq!(ids(&conn), ["a", "b"]);
        // The 10-minute starter takes what fills 10 minutes.
        let (starter, cap) = next_run(&conn, TEN, focus::STARTER_MIN).expect("next");
        assert_eq!(starter.len(), 1);
        assert_eq!(cap.minutes, focus::STARTER_MIN);
    }
}
