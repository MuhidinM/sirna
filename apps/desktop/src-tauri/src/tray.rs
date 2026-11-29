//! The tray icon and its native menu: no webview needed (plan §4.1).
//!
//! The menu shows today's top 3 as check items and "Last: … · Undo", and is
//! rebuilt whenever data changes.

use tauri::menu::{CheckMenuItem, IsMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Error, Manager, Wry};

use crate::db::Db;
use crate::hotkey::ActiveHotkey;
use crate::{clock, focus, notify, review, tasks, windows};

const TRAY_ID: &str = "sirna";
const OPEN_ID: &str = "open";
const QUIT_ID: &str = "quit";
const TEST_TOAST_ID: &str = "test-toast";
const TASK_PREFIX: &str = "task:";
const UNDO_PREFIX: &str = "undo:";
const FOCUS_START_ID: &str = "focus-start";
const FOCUS_PAUSE_ID: &str = "focus-pause";
const FOCUS_RESUME_ID: &str = "focus-resume";
const FOCUS_STOP_ID: &str = "focus-stop";
const FOCUS_DISTRACTED_ID: &str = "focus-distracted";
const RUN_START_ID: &str = "run-start";
/// One Up next task (T-099): `upnext:<task id>` starts a run with it.
const UP_NEXT_PREFIX: &str = "upnext:";
/// Up next tasks the menu lists under Start run.
const TRAY_UP_NEXT: i64 = 3;
/// Open loops · N (T-099): opens the main window.
const LOOPS_ID: &str = "open-loops";
const LANE_START_PREFIX: &str = "lane-start:";
const LANE_PAUSE_PREFIX: &str = "lane-pause:";
const LANE_DONE_PREFIX: &str = "lane-done:";
/// Lanes the menu lists; more would make it long (the widget shows them all).
const TRAY_LANES: usize = 5;
const REVIEW_ID: &str = "review";
/// Call off the day (T-094): `call-off:<reason>` from the reason chips.
const CALL_OFF_PREFIX: &str = "call-off:";
const DAY_RESUME_ID: &str = "day-resume";
/// Quiet 1 h (T-102): no pushes for an hour.
const QUIET_ID: &str = "push-quiet";
const CITY_PREFIX: &str = "city:";
/// The Location submenu (T-092): where prayer times are calculated for.
pub const CITIES: [(&str, &str); 2] = [("addis", "Addis Ababa"), ("adama", "Adama")];
const MENU_TEXT_MAX: usize = 48;

/// The tooltip names the capture hotkey, so a fallback key is never a surprise.
pub fn tooltip(capture_key: Option<&str>) -> String {
    match capture_key {
        Some(key) => format!("Sirna · {key} to capture"),
        None => "Sirna · no capture hotkey (all taken)".to_string(),
    }
}

/// The tooltip while a session or break runs; None when the timer is idle.
pub fn focus_tooltip(status: &focus::Status) -> Option<String> {
    let kind = status.kind?;
    let minutes = (status.remaining_ms + 59_999) / 60_000;
    let label = match kind {
        focus::Kind::Focus if status.paused => "Paused",
        focus::Kind::Focus => "Focus",
        focus::Kind::Break => "Break",
        focus::Kind::LongBreak => "Long break",
    };
    let title = if status.title.is_empty() || status.title == label {
        String::new()
    } else {
        format!(" · {}", short(&status.title))
    };
    Some(format!("{label}{title} · {minutes} min left"))
}

/// A lane's line in the menu: ▶ while it runs, ⏸ paused, ✓ done; wall minutes.
pub fn lane_text(lane: &focus::LaneStatus) -> String {
    let mark = if lane.done {
        "✓"
    } else if lane.running {
        "▶"
    } else {
        "⏸"
    };
    format!("{mark} {} · {} min", short(&lane.title), lane.wall_min)
}

/// "Start run · Login bug +2 · 30 min": the run the tray would start now.
pub fn start_run_text(titles: &[String], minutes: i64) -> String {
    match titles {
        [] => "Start run".into(),
        [only] => format!("Start run · {} · {minutes} min", short(only)),
        [first, rest @ ..] => format!(
            "Start run · {} +{} · {minutes} min",
            short(first),
            rest.len()
        ),
    }
}

/// "Run · Login bug": an Up next task the tray starts a run with.
pub fn up_next_text(title: &str) -> String {
    format!("Run · {}", short(title))
}

/// Up next tasks for the "Run · <task>" items: those not in the run
/// proposal (`in_run`), at most `keep`, in Up next's order.
pub fn outside_run<T>(
    up_next: Vec<T>,
    in_run: &[String],
    id: impl Fn(&T) -> &str,
    keep: usize,
) -> Vec<T> {
    up_next
        .into_iter()
        .filter(|task| !in_run.iter().any(|run_id| run_id == id(task)))
        .take(keep)
        .collect()
}

/// "Open loops · 3", or None with none hanging.
pub fn loops_text(count: usize) -> Option<String> {
    (count > 0).then(|| format!("Open loops · {count}"))
}

/// The focus block happening now, to start a session on from the tray.
fn current_focus_block(conn: &rusqlite::Connection, now: i64) -> Option<String> {
    conn.query_row(
        "SELECT id FROM day_blocks WHERE deleted_at IS NULL AND kind = 'area'
           AND start_at <= ?1 AND end_at > ?1 ORDER BY start_at LIMIT 1",
        [now],
        |row| row.get(0),
    )
    .ok()
}

/// Menu text kept short; native menus don't wrap.
fn short(text: &str) -> String {
    let mut chars = text.chars();
    let head: String = chars.by_ref().take(MENU_TEXT_MAX).collect();
    if chars.next().is_some() {
        format!("{}…", head.trim_end())
    } else {
        head
    }
}

fn build_menu(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let status = {
        let focus_state = app.state::<focus::FocusState>();
        let machine = focus_state.machine.lock();
        focus::status(&machine, clock::now_ms())
    };
    let focus_line = focus_tooltip(&status);
    // The run proposal only shows with no session on: it is not worked out
    // (Up next, anchors, prayer times, under the write lock) during one.
    let idle = status.kind.is_none() || focus_line.is_none();

    let (top, last, offer_review, stopped, city, run, called_off, up_next, loops) = {
        let db = app.state::<Db>();
        let conn = db.write.lock();
        let now = clock::now_ms();
        let top = tasks::today_top(&conn, now).unwrap_or_default();
        // A capture you have changed since can't be undone here (F2): the
        // line stays, greyed, so the menu doesn't offer an Undo that refuses.
        let last = tasks::last_capture(&conn).map(|(raw_id, body)| {
            let blocked = matches!(
                crate::commands::undo_blocked(&conn, raw_id, "undo"),
                Ok(Some(_))
            );
            (raw_id, body, blocked)
        });
        let run = if idle {
            crate::run_plan::proposal(&conn, now).unwrap_or_else(|error| {
                log::warn!("could not read Up next for the tray: {error}");
                None
            })
        } else {
            None
        };
        let up_next = if idle {
            // Not the tasks "Start run" above already holds: the menu stays short.
            let in_run: Vec<String> = run
                .as_ref()
                .map(|(tasks, _)| tasks.iter().map(|task| task.id.clone()).collect())
                .unwrap_or_default();
            let rows =
                tasks::up_next(&conn, now, TRAY_UP_NEXT + in_run.len() as i64).unwrap_or_default();
            outside_run(
                rows,
                &in_run,
                |task| task.id.as_str(),
                TRAY_UP_NEXT as usize,
            )
        } else {
            Vec::new()
        };
        let loops = tasks::open_loops(&conn, now).unwrap_or(0);
        (
            top,
            last,
            review::offered(&conn, now),
            crate::guard::stopped_now(&conn, now),
            crate::prayer::config(&conn).city,
            run,
            crate::daymark::stopped_today(&conn, now),
            up_next,
            loops,
        )
    };

    let mut items: Vec<Box<dyn IsMenuItem<Wry>>> = Vec::new();
    // Focus first: it is what the tray is used for during the day.
    match (status.kind, focus_line) {
        (Some(kind), Some(line)) => {
            items.push(Box::new(MenuItem::with_id(
                app,
                "focus-line",
                line,
                false,
                None::<&str>,
            )?));
            if kind == focus::Kind::Focus {
                let (id, text) = if status.paused {
                    (FOCUS_RESUME_ID, "Resume")
                } else {
                    (FOCUS_PAUSE_ID, "Pause")
                };
                items.push(Box::new(MenuItem::with_id(
                    app,
                    id,
                    text,
                    true,
                    None::<&str>,
                )?));
                items.push(Box::new(MenuItem::with_id(
                    app,
                    FOCUS_DISTRACTED_ID,
                    // Counts an interruption; it shows on the Dashboard.
                    "Distracted (+1)",
                    true,
                    None::<&str>,
                )?));
                for lane in status.lanes.iter().take(TRAY_LANES) {
                    items.push(lane_item(app, lane)?);
                }
            }
            let stop = if kind == focus::Kind::Focus {
                "Stop"
            } else {
                "End break"
            };
            items.push(Box::new(MenuItem::with_id(
                app,
                FOCUS_STOP_ID,
                stop,
                true,
                None::<&str>,
            )?));
        }
        _ => {
            if stopped {
                items.push(Box::new(MenuItem::with_id(
                    app,
                    "stopped",
                    "Stopped for today",
                    false,
                    None::<&str>,
                )?));
            }
            if let Some((tasks, cap)) = &run {
                let titles: Vec<String> = tasks.iter().map(|task| task.title.clone()).collect();
                items.push(Box::new(MenuItem::with_id(
                    app,
                    RUN_START_ID,
                    start_run_text(&titles, cap.minutes),
                    true,
                    None::<&str>,
                )?));
            }
            for task in &up_next {
                items.push(Box::new(MenuItem::with_id(
                    app,
                    format!("{UP_NEXT_PREFIX}{}", task.id),
                    up_next_text(&task.title),
                    true,
                    None::<&str>,
                )?));
            }
            items.push(Box::new(MenuItem::with_id(
                app,
                FOCUS_START_ID,
                if stopped {
                    "Start anyway"
                } else {
                    "Start focus"
                },
                true,
                None::<&str>,
            )?));
        }
    }
    if let Some(text) = loops_text(loops) {
        items.push(Box::new(MenuItem::with_id(
            app,
            LOOPS_ID,
            text,
            true,
            None::<&str>,
        )?));
    }
    items.push(Box::new(MenuItem::with_id(
        app,
        QUIET_ID,
        "Quiet 1 h",
        true,
        None::<&str>,
    )?));
    items.push(day_item(app, called_off)?);
    if offer_review {
        items.push(Box::new(MenuItem::with_id(
            app,
            REVIEW_ID,
            "Night review",
            true,
            None::<&str>,
        )?));
    }
    items.push(Box::new(PredefinedMenuItem::separator(app)?));
    if top.is_empty() {
        items.push(Box::new(MenuItem::with_id(
            app,
            "empty",
            "Nothing due today",
            false,
            None::<&str>,
        )?));
    } else {
        for task in &top {
            items.push(Box::new(CheckMenuItem::with_id(
                app,
                format!("{TASK_PREFIX}{}", task.id),
                short(&task.title),
                true,
                task.done,
                None::<&str>,
            )?));
        }
    }
    items.push(Box::new(PredefinedMenuItem::separator(app)?));
    items.push(Box::new(MenuItem::with_id(
        app,
        OPEN_ID,
        "Open Sirna",
        true,
        None::<&str>,
    )?));
    if let Some((raw_id, body, blocked)) = last {
        let text = if blocked {
            format!("Last: {} · changed since", short(&body))
        } else {
            format!("Last: {} · Undo", short(&body))
        };
        items.push(Box::new(MenuItem::with_id(
            app,
            format!("{UNDO_PREFIX}{raw_id}"),
            text,
            !blocked,
            None::<&str>,
        )?));
    }
    let places = CITIES
        .iter()
        .map(|(id, name)| {
            CheckMenuItem::with_id(
                app,
                format!("{CITY_PREFIX}{id}"),
                *name,
                true,
                city == *id,
                None::<&str>,
            )
        })
        .collect::<tauri::Result<Vec<_>>>()?;
    let place_refs: Vec<&dyn IsMenuItem<Wry>> = places
        .iter()
        .map(|item| item as &dyn IsMenuItem<Wry>)
        .collect();
    items.push(Box::new(Submenu::with_items(
        app,
        "Location",
        true,
        &place_refs,
    )?));
    items.push(Box::new(MenuItem::with_id(
        app,
        TEST_TOAST_ID,
        "Test notification",
        true,
        None::<&str>,
    )?));
    items.push(Box::new(PredefinedMenuItem::separator(app)?));
    items.push(Box::new(MenuItem::with_id(
        app,
        QUIT_ID,
        "Quit",
        true,
        None::<&str>,
    )?));

    let refs: Vec<&dyn IsMenuItem<Wry>> = items.iter().map(|item| item.as_ref()).collect();
    Menu::with_items(app, &refs)
}

/// Call off the day with its reason chips, or Resume day while it is called off.
fn day_item(app: &AppHandle, called_off: bool) -> tauri::Result<Box<dyn IsMenuItem<Wry>>> {
    if called_off {
        return Ok(Box::new(MenuItem::with_id(
            app,
            DAY_RESUME_ID,
            "Day called off · Resume day",
            true,
            None::<&str>,
        )?));
    }
    let chips = crate::daymark::CALL_OFF_REASONS
        .iter()
        .map(|(reason, label)| {
            MenuItem::with_id(
                app,
                format!("{CALL_OFF_PREFIX}{reason}"),
                *label,
                true,
                None::<&str>,
            )
        })
        .collect::<tauri::Result<Vec<_>>>()?;
    let refs: Vec<&dyn IsMenuItem<Wry>> = chips
        .iter()
        .map(|item| item as &dyn IsMenuItem<Wry>)
        .collect();
    Ok(Box::new(Submenu::with_items(
        app,
        "Call off the day",
        true,
        &refs,
    )?))
}

/// One lane: done is a greyed line; otherwise a submenu with ▶ or ⏸ and ✓.
fn lane_item(app: &AppHandle, lane: &focus::LaneStatus) -> tauri::Result<Box<dyn IsMenuItem<Wry>>> {
    let text = lane_text(lane);
    if lane.done {
        return Ok(Box::new(MenuItem::with_id(
            app,
            format!("{LANE_DONE_PREFIX}{}", lane.id),
            text,
            false,
            None::<&str>,
        )?));
    }
    let toggle = if lane.running {
        MenuItem::with_id(
            app,
            format!("{LANE_PAUSE_PREFIX}{}", lane.id),
            "⏸ Pause",
            true,
            None::<&str>,
        )?
    } else {
        MenuItem::with_id(
            app,
            format!("{LANE_START_PREFIX}{}", lane.id),
            "▶ Start",
            true,
            None::<&str>,
        )?
    };
    let done = MenuItem::with_id(
        app,
        format!("{LANE_DONE_PREFIX}{}", lane.id),
        "✓ Done",
        true,
        None::<&str>,
    )?;
    Ok(Box::new(Submenu::with_items(
        app,
        text,
        true,
        &[&toggle, &done],
    )?))
}

/// The tray's Start run (and a push's Start): Up next's proposal, capped
/// before the next anchor. Past the hard stop or during a long break the
/// sheet opens to ask.
pub fn start_run(app: &AppHandle) {
    let proposal = {
        let db = app.state::<Db>();
        let conn = db.write.lock();
        crate::run_plan::proposal(&conn, clock::now_ms())
    };
    let (tasks, cap) = match proposal {
        Ok(Some(found)) => found,
        Ok(None) => return windows::spawn_open_setup(app.clone(), None),
        Err(error) => {
            log::warn!("could not read Up next: {error}");
            return;
        }
    };
    let ids: Vec<String> = tasks.into_iter().map(|task| task.id).collect();
    start_tasks(app, &ids, cap.minutes);
}

/// An Up next item: a run of that one task, capped before the next anchor.
fn start_one(app: &AppHandle, task_id: &str) {
    let cap = {
        let db = app.state::<Db>();
        let conn = db.write.lock();
        crate::run_plan::capped(&conn, clock::now_ms(), focus::RUN_MIN)
    };
    match cap {
        Ok(cap) => start_tasks(app, &[task_id.to_string()], cap.minutes),
        Err(error) => log::warn!("could not read the anchors: {error}"),
    }
}

/// Starts a run of these tasks; past the hard stop or during a long break
/// the sheet opens to ask.
fn start_tasks(app: &AppHandle, ids: &[String], minutes: i64) {
    match focus::start_run(app, ids, Some(minutes), false) {
        Ok(effects)
            if effects.contains(&focus::Effect::PastHardStop)
                || effects.contains(&focus::Effect::NeedConfirm) =>
        {
            windows::spawn_open_setup(app.clone(), None);
        }
        Ok(_) => {}
        Err(error) => log::warn!("could not start the run: {error}"),
    }
}

/// Puts the focus countdown in the tooltip, or the capture key when idle.
pub fn refresh_tooltip(app: &AppHandle) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return;
    };
    let status = {
        let focus_state = app.state::<focus::FocusState>();
        let machine = focus_state.machine.lock();
        focus::status(&machine, clock::now_ms())
    };
    let text = focus_tooltip(&status).unwrap_or_else(|| {
        let key = app
            .state::<ActiveHotkey>()
            .0
            .lock()
            .as_ref()
            .map(|(_, label)| label.clone());
        tooltip(key.as_deref())
    });
    if let Err(error) = tray.set_tooltip(Some(text)) {
        log::warn!("could not update the tray tooltip: {error}");
    }
}

/// How the tray icon looks: amber while the push ladder is sticky or firmer,
/// green once the day's finish line is reached (until the next day).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Look {
    Normal,
    Amber,
    Green,
}

const AMBER: [u8; 3] = [0xf2, 0xa1, 0x2c];
const GREEN: [u8; 3] = [0x3f, 0xb9, 0x50];
/// How much of the colour goes into each pixel.
const TINT_SHARE: u32 = 60;

/// Pure: the icon's RGBA pixels pulled towards `color` (alpha kept), so the
/// amber and green icons are made from the app icon with no extra asset.
pub fn tint(rgba: &[u8], color: [u8; 3]) -> Vec<u8> {
    let (pixels, _) = rgba.as_chunks::<4>();
    pixels
        .iter()
        .flat_map(|pixel| {
            let mix = |own: u8, to: u8| -> u8 {
                let value =
                    (u32::from(own) * (100 - TINT_SHARE) + u32::from(to) * TINT_SHARE) / 100;
                u8::try_from(value).unwrap_or(u8::MAX)
            };
            [
                mix(pixel[0], color[0]),
                mix(pixel[1], color[1]),
                mix(pixel[2], color[2]),
                pixel[3],
            ]
        })
        .collect()
}

static LOOK: std::sync::Mutex<Option<Look>> = std::sync::Mutex::new(None);

/// Sets the tray icon's look; a no-op when it already looks that way.
pub fn set_look(app: &AppHandle, look: Look) {
    {
        let mut current = LOOK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if *current == Some(look) || (current.is_none() && look == Look::Normal) {
            return;
        }
        *current = Some(look);
    }
    let (Some(tray), Some(icon)) = (app.tray_by_id(TRAY_ID), app.default_window_icon()) else {
        return;
    };
    let image = match look {
        Look::Normal => icon.clone().to_owned(),
        Look::Amber | Look::Green => tauri::image::Image::new_owned(
            tint(icon.rgba(), if look == Look::Amber { AMBER } else { GREEN }),
            icon.width(),
            icon.height(),
        ),
    };
    if let Err(error) = tray.set_icon(Some(image)) {
        log::warn!("could not change the tray icon: {error}");
    }
}

/// Rebuilds the menu from the database (after any data change).
pub fn rebuild(app: &AppHandle) {
    refresh_tooltip(app);
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return;
    };
    match build_menu(app) {
        Ok(menu) => {
            if let Err(error) = tray.set_menu(Some(menu)) {
                log::warn!("could not update the tray menu: {error}");
            }
        }
        Err(error) => log::warn!("could not build the tray menu: {error}"),
    }
}

fn undo_capture(app: &AppHandle, raw_id: i64) -> Result<usize, String> {
    let db = app.state::<Db>();
    let mut conn = db.write.lock();
    let txn = conn.transaction().map_err(|error| error.to_string())?;
    // Refuses, like Ctrl+Z, when you have changed the capture's records since.
    let undone = crate::commands::undo_capture_in(&txn, raw_id, clock::now_ms())?;
    txn.commit().map_err(|error| error.to_string())?;
    Ok(undone)
}

/// Writes prayer.city from the Location submenu (logged, so it shows in history).
fn set_city(app: &AppHandle, city: &str) -> Result<(), String> {
    if !CITIES.iter().any(|(id, _)| *id == city) {
        return Err(format!("unknown city {city}"));
    }
    let db = app.state::<Db>();
    let mut conn = db.write.lock();
    let txn = conn.transaction().map_err(|error| error.to_string())?;
    let mut values = serde_json::Map::new();
    values.insert(
        "value_json".into(),
        serde_json::Value::from(serde_json::Value::from(city).to_string()),
    );
    let op = crate::tx::Op::Upsert {
        table: "core_settings".into(),
        id: "prayer.city".into(),
        values,
    };
    crate::tx::apply_ops(&txn, "user", Some("tray"), &[op], clock::now_ms())
        .map_err(|error| error.to_string())?;
    txn.commit().map_err(|error| error.to_string())
}

fn on_menu(app: &AppHandle, id: &str) {
    if let Some(task_id) = id.strip_prefix(TASK_PREFIX) {
        let result = {
            let db = app.state::<Db>();
            let mut conn = db.write.lock();
            tasks::toggle_done(&mut conn, task_id, clock::now_ms())
        };
        if let Err(error) = result {
            log::warn!("could not tick the task: {error}");
        }
        changed(app, &["task_items"]);
        return;
    }
    if let Some(task_id) = id.strip_prefix(UP_NEXT_PREFIX) {
        start_one(app, task_id);
        return;
    }
    if let Some(task_id) = id.strip_prefix(LANE_START_PREFIX) {
        focus::dispatch(
            app,
            focus::Event::LaneStart {
                task_id: task_id.into(),
            },
        );
        return;
    }
    if let Some(task_id) = id.strip_prefix(LANE_PAUSE_PREFIX) {
        focus::dispatch(
            app,
            focus::Event::LanePause {
                task_id: task_id.into(),
            },
        );
        return;
    }
    if let Some(task_id) = id.strip_prefix(LANE_DONE_PREFIX) {
        focus::dispatch(
            app,
            focus::Event::LaneDone {
                task_id: task_id.into(),
            },
        );
        return;
    }
    if let Some(reason) = id.strip_prefix(CALL_OFF_PREFIX) {
        // The menu's own ids: always a known reason.
        if let Ok(reason) = crate::daymark::call_off_reason(Some(reason)) {
            crate::daymark::call_off_from_tray(app, reason);
        }
        return;
    }
    if let Some(city) = id.strip_prefix(CITY_PREFIX) {
        if let Err(error) = set_city(app, city) {
            log::warn!("could not set the location: {error}");
        }
        changed(app, &["core_settings"]);
        return;
    }
    if let Some(raw_id) = id
        .strip_prefix(UNDO_PREFIX)
        .and_then(|raw| raw.parse::<i64>().ok())
    {
        if let Err(error) = undo_capture(app, raw_id) {
            log::warn!("could not undo the capture: {error}");
        }
        changed(app, &crate::commands::CAPTURE_TABLES);
        return;
    }
    match id {
        FOCUS_START_ID => {
            let block = {
                let db = app.state::<Db>();
                let conn = db.write.lock();
                current_focus_block(&conn, clock::now_ms())
            };
            // The sheet asks again past the hard stop or during a long break.
            windows::spawn_open_setup(app.clone(), block);
        }
        RUN_START_ID => start_run(app),
        QUIET_ID => crate::ladder::quiet(app),
        FOCUS_PAUSE_ID => {
            focus::dispatch(app, focus::Event::Pause);
        }
        FOCUS_RESUME_ID => {
            focus::dispatch(app, focus::Event::Resume);
        }
        FOCUS_STOP_ID => {
            focus::dispatch(app, focus::Event::Stop);
        }
        FOCUS_DISTRACTED_ID => {
            focus::dispatch(app, focus::Event::Distracted);
        }
        OPEN_ID | LOOPS_ID => windows::spawn_open_main(app.clone()),
        REVIEW_ID => review::open(app),
        DAY_RESUME_ID => {
            if let Err(error) = crate::daymark::resume_app(app, None) {
                log::warn!("could not resume the day: {error}");
            }
        }
        TEST_TOAST_ID => notify::show_check(app),
        QUIT_ID => {
            // Fold the WAL into sirna.db first, so a quit leaves one file
            // (what the restore steps in docs/smoke.md expect).
            if let Err(error) = app
                .state::<Db>()
                .write
                .lock()
                .execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
            {
                log::warn!("could not checkpoint before quitting: {error}");
            }
            app.exit(0)
        }
        _ => {}
    }
}

/// Tells open windows what changed; the data-changed listener rebuilds the menu.
fn changed(app: &AppHandle, tables: &[&str]) {
    if let Err(error) = app.emit("data-changed", tables) {
        log::warn!("could not emit data-changed: {error}");
    }
}

/// The menu opens on right-click only. A menu on left-click starts its own
/// modal loop on the first click, which swallows the second click of a
/// double-click, so the window would never open (Windows convention: double
/// click opens, right-click shows the menu, a single left-click does nothing).
const MENU_ON_LEFT_CLICK: bool = false;

/// A left double-click on the tray icon opens the main window.
fn opens_main(event: &TrayIconEvent) -> bool {
    matches!(
        event,
        TrayIconEvent::DoubleClick {
            button: MouseButton::Left,
            ..
        }
    )
}

pub fn create(app: &AppHandle, capture_key: Option<&str>) -> tauri::Result<()> {
    let icon = app
        .default_window_icon()
        .cloned()
        .ok_or_else(|| Error::AssetNotFound("default window icon".into()))?;
    let menu = build_menu(app)?;

    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .tooltip(tooltip(capture_key))
        .menu(&menu)
        .show_menu_on_left_click(MENU_ON_LEFT_CLICK)
        .on_menu_event(|app, event| on_menu(app, event.id().as_ref()))
        .on_tray_icon_event(|tray, event| {
            if opens_main(&event) {
                windows::spawn_open_main(tray.app_handle().clone());
            }
        })
        .build(app)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        MENU_ON_LEFT_CLICK, focus_tooltip, lane_text, loops_text, opens_main, outside_run, short,
        start_run_text, tint, tooltip, up_next_text,
    };
    use crate::focus::{Kind, LaneStatus, Status};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
    use tauri::{PhysicalPosition, Rect};

    #[test]
    fn a_left_double_click_opens_the_main_window() {
        let double = |button| TrayIconEvent::DoubleClick {
            id: "sirna".into(),
            position: PhysicalPosition::new(0.0, 0.0),
            rect: Rect::default(),
            button,
        };
        assert!(opens_main(&double(MouseButton::Left)));
        assert!(!opens_main(&double(MouseButton::Right)));
        let single = TrayIconEvent::Click {
            id: "sirna".into(),
            position: PhysicalPosition::new(0.0, 0.0),
            rect: Rect::default(),
            button: MouseButton::Left,
            button_state: MouseButtonState::Up,
        };
        assert!(!opens_main(&single));
    }

    #[test]
    fn the_menu_waits_for_a_right_click_so_double_click_reaches_the_icon() {
        // A left-click menu eats the second click of the double-click.
        const { assert!(!MENU_ON_LEFT_CLICK) };
        let right_up = TrayIconEvent::Click {
            id: "sirna".into(),
            position: PhysicalPosition::new(0.0, 0.0),
            rect: Rect::default(),
            button: MouseButton::Right,
            button_state: MouseButtonState::Up,
        };
        assert!(!opens_main(&right_up));
    }

    fn status(kind: Option<Kind>, remaining_ms: i64, paused: bool) -> Status {
        Status {
            kind,
            title: "Coding skills".into(),
            remaining_ms,
            planned_min: 25,
            paused,
            in_row: 0,
            block_id: None,
            distractions: 0,
            lanes: Vec::new(),
        }
    }

    #[test]
    fn focus_tooltip_counts_down_in_whole_minutes() {
        assert_eq!(
            focus_tooltip(&status(Some(Kind::Focus), 18 * 60_000 + 1, false)).as_deref(),
            Some("Focus · Coding skills · 19 min left")
        );
        assert_eq!(
            focus_tooltip(&status(Some(Kind::Break), 60_000, false)).as_deref(),
            Some("Break · Coding skills · 1 min left")
        );
        assert_eq!(
            focus_tooltip(&status(Some(Kind::Focus), 600_000, true)).as_deref(),
            Some("Paused · Coding skills · 10 min left")
        );
        assert_eq!(focus_tooltip(&status(None, 0, false)), None);
    }

    #[test]
    fn lanes_show_their_state_and_wall_minutes() {
        let lane = |running, done| LaneStatus {
            id: "a".into(),
            title: "Login bug".into(),
            area_id: None,
            area: None,
            running,
            done,
            wall_min: 11,
            paused_min: None,
        };
        assert_eq!(lane_text(&lane(true, false)), "▶ Login bug · 11 min");
        assert_eq!(lane_text(&lane(false, false)), "⏸ Login bug · 11 min");
        assert_eq!(lane_text(&lane(false, true)), "✓ Login bug · 11 min");
    }

    #[test]
    fn start_run_names_the_proposed_tasks() {
        let titles = |list: &[&str]| -> Vec<String> { list.iter().map(|t| (*t).into()).collect() };
        assert_eq!(
            start_run_text(&titles(&["Login bug"]), 30),
            "Start run · Login bug · 30 min"
        );
        assert_eq!(
            start_run_text(&titles(&["Kifiya", "Login bug", "Invoice"]), 25),
            "Start run · Kifiya +2 · 25 min"
        );
    }

    #[test]
    fn up_next_and_open_loops_stay_short() {
        assert_eq!(up_next_text("Login bug"), "Run · Login bug");
        assert!(up_next_text(&"x".repeat(80)).ends_with('…'));
        assert_eq!(loops_text(3).as_deref(), Some("Open loops · 3"));
        assert_eq!(loops_text(0), None);
    }

    #[test]
    fn run_items_skip_the_tasks_start_run_already_holds() {
        let up_next = vec!["a", "b", "c", "d", "e"];
        let in_run = vec!["a".to_string(), "c".to_string()];
        assert_eq!(
            outside_run(up_next.clone(), &in_run, |id| id, 3),
            ["b", "d", "e"]
        );
        assert_eq!(outside_run(up_next, &[], |id| id, 3), ["a", "b", "c"]);
    }

    #[test]
    fn every_call_off_chip_is_a_reason_the_day_takes() {
        for (reason, _) in crate::daymark::CALL_OFF_REASONS {
            assert_eq!(crate::daymark::call_off_reason(Some(reason)), Ok(reason));
        }
        let labels: Vec<&str> = crate::daymark::CALL_OFF_REASONS
            .iter()
            .map(|(_, label)| *label)
            .collect();
        assert_eq!(labels, ["Emergency", "Sick", "Family", "Other"]);
    }

    #[test]
    fn the_tint_pulls_colour_in_and_keeps_alpha() {
        let pixels = [255, 255, 255, 255, 0, 0, 0, 0];
        let tinted = tint(&pixels, [0xf2, 0xa1, 0x2c]);
        assert_eq!(tinted.len(), pixels.len());
        // White moves towards amber; transparent stays transparent.
        assert_eq!(&tinted[..4], &[247, 198, 128, 255]);
        assert_eq!(tinted[7], 0);
        assert_eq!(&tinted[4..7], &[145, 96, 26]);
    }

    #[test]
    fn tooltip_names_the_capture_key() {
        assert_eq!(tooltip(Some("Ctrl+Alt+J")), "Sirna · Ctrl+Alt+J to capture");
    }

    #[test]
    fn tooltip_says_when_no_key_is_free() {
        assert!(tooltip(None).contains("no capture hotkey"));
    }

    #[test]
    fn long_menu_text_is_cut_with_an_ellipsis() {
        assert_eq!(short("short"), "short");
        let long = "a".repeat(60);
        assert_eq!(short(&long).chars().count(), 49);
        assert!(short(&long).ends_with('…'));
    }
}
