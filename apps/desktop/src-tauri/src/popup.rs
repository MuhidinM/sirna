//! Sirna's own pop-up for important notices that Windows would hide (plan
//! "Sirna's notifications during Do not disturb"): Alarms only, or priority
//! only when Sirna's important notifications aren't allowed.
//!
//! * A small always-on-top window in the bottom-right corner, with no taskbar
//!   button, that doesn't take focus. Its buttons run the same handler as the
//!   toast's.
//! * Built only when needed and destroyed when the last notice is answered,
//!   so no webview exists while idle.
//! * One notice at a time; the rest wait their turn.
//! * It never covers a full-screen app or presentation: the notice waits,
//!   checked again each minute, for at most 30 minutes, then is dropped
//!   (logged).

use std::collections::VecDeque;

use parking_lot::Mutex;
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, WebviewUrl, WebviewWindowBuilder};

use crate::notify::{self, Delivery, Kind, OnAction};

pub const POPUP_LABEL: &str = "popup";
/// The page's size (src/popup/popup.css says the same).
const WIDTH: f64 = 360.0;
const HEIGHT: f64 = 168.0;
/// Space between the pop-up and the screen edge (above the taskbar).
const MARGIN: f64 = 16.0;
/// The longest a notice waits behind a full-screen app.
pub const HOLD_MAX_MS: i64 = 30 * 60_000;

/// An important notice waiting for, or shown in, the pop-up.
pub struct Notice {
    pub title: String,
    pub body: String,
    /// (label, action) pairs, as on the toast.
    pub buttons: Vec<(String, String)>,
    pub on_action: OnAction,
    /// When it was raised (epoch ms), for the 30-minute limit.
    pub since: i64,
}

/// What the minute check does with a waiting notice.
#[derive(Debug, PartialEq, Eq)]
pub enum Step {
    /// Still behind full screen: wait.
    Keep,
    /// Waited too long: drop it.
    Drop,
    /// Windows would show it now (Do not disturb ended, or allowed).
    Toast,
    /// Show the pop-up.
    Show,
}

/// Pure decision for a waiting notice, `age_ms` after it was raised.
pub fn step(age_ms: i64, delivery: Delivery) -> Step {
    if age_ms > HOLD_MAX_MS {
        return Step::Drop;
    }
    match delivery {
        Delivery::Toast => Step::Toast,
        Delivery::Popup => Step::Show,
        Delivery::Hold => Step::Keep,
    }
}

struct State {
    waiting: VecDeque<Notice>,
    /// The notice the open pop-up shows.
    current: Option<Notice>,
}

static STATE: Mutex<State> = Mutex::new(State {
    waiting: VecDeque::new(),
    current: None,
});

/// Takes a notice Windows would hide: shows it now, or holds it.
pub fn queue(app: &AppHandle, notice: Notice) {
    STATE.lock().waiting.push_back(notice);
    pump(app);
}

/// Shows the next waiting notice if nothing is on screen and no full-screen
/// app is in front.
fn pump(app: &AppHandle) {
    let open = {
        let mut state = STATE.lock();
        if state.current.is_some() || state.waiting.is_empty() || crate::session::fullscreen() {
            false
        } else {
            state.current = state.waiting.pop_front();
            true
        }
    };
    if open {
        spawn_open(app.clone());
    }
}

/// The minute check: drop notices held too long, toast the ones Windows now
/// shows, and show the pop-up once full screen has ended. Cheap when nothing
/// waits (no Windows calls).
pub fn tick(app: &AppHandle, now_ms: i64) {
    if STATE.lock().waiting.is_empty() {
        return;
    }
    let delivery = notify::deliver(
        crate::dnd::applied_level(),
        crate::session::important_allowed(app),
        crate::session::fullscreen(),
    );
    let mut toasts = Vec::new();
    {
        let mut state = STATE.lock();
        let mut keep = VecDeque::new();
        for notice in state.waiting.drain(..) {
            match step(now_ms - notice.since, delivery) {
                Step::Drop => log::warn!(
                    "pop-up dropped after 30 min behind full screen: {}",
                    notice.title
                ),
                Step::Toast => toasts.push(notice),
                Step::Show | Step::Keep => keep.push_back(notice),
            }
        }
        state.waiting = keep;
    }
    for notice in toasts {
        let Notice {
            title,
            body,
            buttons,
            on_action,
            ..
        } = notice;
        if let Err(error) = notify::toast(app, Kind::Important, &title, &body, &buttons, on_action)
        {
            log::error!("could not show a held important toast: {error}");
        }
    }
    pump(app);
}

/// What the page shows.
#[derive(serde::Serialize, Debug, PartialEq)]
pub struct View {
    pub title: String,
    pub body: String,
    pub buttons: Vec<ButtonView>,
}

#[derive(serde::Serialize, Debug, PartialEq)]
pub struct ButtonView {
    pub label: String,
    pub action: String,
}

/// The notice on screen, for the page (None once it was answered).
pub fn current() -> Option<View> {
    STATE.lock().current.as_ref().map(|notice| View {
        title: notice.title.clone(),
        body: notice.body.clone(),
        buttons: notice
            .buttons
            .iter()
            .map(|(label, action)| ButtonView {
                label: label.clone(),
                action: action.clone(),
            })
            .collect(),
    })
}

/// A button was pressed (`Some(action)`) or the pop-up was closed (`None`,
/// like dismissing a toast: nothing runs). Shows the next notice in the same
/// window, or closes it.
pub fn act(app: &AppHandle, action: Option<String>) {
    let (answered, more) = {
        let mut state = STATE.lock();
        let answered = state.current.take();
        if !crate::session::fullscreen() {
            state.current = state.waiting.pop_front();
        }
        (answered, state.current.is_some())
    };
    if let (Some(notice), Some(action)) = (answered, action) {
        log::info!("pop-up action: {action}");
        let on_action = notice.on_action.clone();
        // Off the command's thread: handlers lock the database and open windows.
        std::thread::spawn(move || on_action(Some(action)));
    }
    let Some(window) = app.get_webview_window(POPUP_LABEL) else {
        return;
    };
    let result = if more {
        window.emit("popup-changed", ())
    } else {
        window.destroy()
    };
    if let Err(error) = result {
        log::warn!("pop-up: {error}");
    }
}

/// Building a window from a sync context deadlocks on Windows (windows.rs).
fn spawn_open(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        if let Err(error) = open(&app) {
            log::error!("could not open the pop-up: {error}");
            // Don't lose the notice: it waits for the next minute check.
            let mut state = STATE.lock();
            if let Some(notice) = state.current.take() {
                state.waiting.push_front(notice);
            }
        }
    });
}

fn open(app: &AppHandle) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window(POPUP_LABEL) {
        return window.emit("popup-changed", ());
    }
    let window = WebviewWindowBuilder::new(app, POPUP_LABEL, WebviewUrl::App("popup.html".into()))
        .title("Sirna")
        .inner_size(WIDTH, HEIGHT)
        .resizable(false)
        .decorations(false)
        // Only the rounded panel shows, like the widget.
        .transparent(true)
        .shadow(false)
        .minimizable(false)
        .maximizable(false)
        .skip_taskbar(true)
        .always_on_top(true)
        // Shown without taking focus from what you are typing in.
        .focused(false)
        .visible(false)
        .background_color(tauri::window::Color(0, 0, 0, 0))
        .build()?;
    if let Some(monitor) = window.primary_monitor()? {
        let scale = monitor.scale_factor();
        let area = monitor.work_area();
        let right = area.position.x + i32::try_from(area.size.width).unwrap_or(i32::MAX);
        let bottom = area.position.y + i32::try_from(area.size.height).unwrap_or(i32::MAX);
        let x = right - ((WIDTH + MARGIN) * scale) as i32;
        let y = bottom - ((HEIGHT + MARGIN) * scale) as i32;
        window.set_position(PhysicalPosition::new(x, y))?;
    }
    let handle = app.clone();
    window.on_window_event(move |event| {
        // Closed any other way (Alt+F4): count it as dismissed, show the next.
        if let tauri::WindowEvent::Destroyed = event {
            STATE.lock().current = None;
            pump(&handle);
        }
    });
    window.show()
}

#[cfg(test)]
mod tests {
    use super::*;

    const MINUTE: i64 = 60_000;

    #[test]
    fn waits_behind_full_screen() {
        assert_eq!(step(5 * MINUTE, Delivery::Hold), Step::Keep);
    }

    #[test]
    fn shows_once_full_screen_ends() {
        assert_eq!(step(5 * MINUTE, Delivery::Popup), Step::Show);
    }

    #[test]
    fn toasts_when_windows_would_show_it_now() {
        assert_eq!(step(5 * MINUTE, Delivery::Toast), Step::Toast);
    }

    #[test]
    fn never_holds_more_than_30_minutes() {
        assert_eq!(step(30 * MINUTE, Delivery::Hold), Step::Keep);
        assert_eq!(step(30 * MINUTE + 1, Delivery::Hold), Step::Drop);
        assert_eq!(step(31 * MINUTE, Delivery::Popup), Step::Drop);
    }

    #[test]
    fn queues_one_at_a_time_and_answers_run_the_handler() {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicUsize, Ordering};
        let runs = Arc::new(AtomicUsize::new(0));
        let counter = runs.clone();
        let notice = Notice {
            title: "Asr · 15:34".into(),
            body: "Time for salah.".into(),
            buttons: vec![("Done".into(), "done".into())],
            on_action: Arc::new(move |action| {
                assert_eq!(action.as_deref(), Some("done"));
                counter.fetch_add(1, Ordering::SeqCst);
            }),
            since: 0,
        };
        STATE.lock().current = Some(notice);
        let view = current().expect("shown");
        assert_eq!(view.title, "Asr · 15:34");
        assert_eq!(
            view.buttons,
            vec![ButtonView {
                label: "Done".into(),
                action: "done".into()
            }]
        );
        let taken = STATE.lock().current.take().expect("still there");
        (taken.on_action)(Some("done".into()));
        assert_eq!(runs.load(Ordering::SeqCst), 1);
        assert!(current().is_none());
    }
}
