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
//!   checked again each minute. Held behind full screen for more than 30
//!   minutes, it goes to Windows as a toast instead, so it still lands in the
//!   notification centre. Waiting behind an unanswered pop-up has no limit.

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
    /// Since when (epoch ms) a full-screen app has held it, for the 30-minute
    /// limit. None while nothing holds it but the pop-up queue.
    pub held_since: Option<i64>,
    /// As on the toast (`notify::Style`): a newer notice with the same tag
    /// replaces the older one, waiting or shown.
    pub tag: Option<&'static str>,
}

/// What the minute check does with a waiting notice.
#[derive(Debug, PartialEq, Eq)]
pub enum Step {
    /// Still behind full screen: wait.
    Keep,
    /// Held behind full screen too long: give it to Windows as a toast.
    GiveUp,
    /// Windows would show it now (Do not disturb ended, or allowed).
    Toast,
    /// Show the pop-up.
    Show,
}

/// Pure decision for a waiting notice. `held_ms` is how long full screen has
/// held it so far (counting this check).
pub fn step(held_ms: i64, delivery: Delivery) -> Step {
    match delivery {
        Delivery::Toast => Step::Toast,
        Delivery::Popup => Step::Show,
        Delivery::Hold if held_ms > HOLD_MAX_MS => Step::GiveUp,
        Delivery::Hold => Step::Keep,
    }
}

struct State {
    waiting: VecDeque<Notice>,
    /// The notice the open pop-up shows.
    current: Option<Notice>,
    /// The pop-up was told to close and its Destroyed event hasn't arrived:
    /// nothing new is shown until it has, or that event would wipe it.
    closing: bool,
}

impl State {
    const fn new() -> Self {
        Self {
            waiting: VecDeque::new(),
            current: None,
            closing: false,
        }
    }

    /// Adds a notice. One with a tag drops the waiting ones with the same tag
    /// and takes the place of a shown one with that tag; true when it did
    /// (the open pop-up must show it).
    fn add(&mut self, notice: Notice) -> bool {
        if let Some(tag) = notice.tag {
            self.waiting.retain(|waiting| waiting.tag != Some(tag));
            let shown = self
                .current
                .as_ref()
                .is_some_and(|current| current.tag == Some(tag));
            if shown && !self.closing {
                self.current = Some(notice);
                return true;
            }
        }
        self.waiting.push_back(notice);
        false
    }

    /// Moves the next waiting notice on screen when nothing is shown, the
    /// last pop-up has finished closing and no full-screen app is in front.
    /// True when a window must be opened for it.
    fn next(&mut self, fullscreen: bool) -> bool {
        if self.current.is_some() || self.closing || fullscreen {
            return false;
        }
        self.current = self.waiting.pop_front();
        self.current.is_some()
    }

    /// The shown notice was answered. Returns it, and whether another one is
    /// now shown in the same window. With nothing more and a window open, the
    /// window is about to close.
    fn answer(&mut self, fullscreen: bool, window_open: bool) -> (Option<Notice>, bool) {
        let answered = self.current.take();
        if !fullscreen {
            self.current = self.waiting.pop_front();
        }
        let more = self.current.is_some();
        if !more && window_open {
            self.closing = true;
        }
        (answered, more)
    }

    /// The pop-up window is gone. Closed by `answer`: it may open again.
    /// Closed any other way (Alt+F4): the shown notice counts as dismissed.
    fn closed(&mut self) {
        if self.closing {
            self.closing = false;
        } else {
            self.current = None;
        }
    }

    /// The minute check over the waiting notices. Starts or clears each one's
    /// full-screen clock and returns the ones for a Windows toast (those
    /// Windows shows now, and those full screen held too long), with how many
    /// of them were held too long.
    fn age_out(&mut self, delivery: Delivery, now_ms: i64) -> (Vec<Notice>, usize) {
        let mut toasts = Vec::new();
        let mut given_up = 0;
        let mut keep = VecDeque::new();
        for mut notice in self.waiting.drain(..) {
            notice.held_since = match delivery {
                Delivery::Hold => Some(notice.held_since.unwrap_or(now_ms)),
                Delivery::Toast | Delivery::Popup => None,
            };
            let held_ms = notice.held_since.map_or(0, |since| now_ms - since);
            match step(held_ms, delivery) {
                Step::GiveUp => {
                    given_up += 1;
                    toasts.push(notice);
                }
                Step::Toast => toasts.push(notice),
                Step::Show | Step::Keep => keep.push_back(notice),
            }
        }
        self.waiting = keep;
        (toasts, given_up)
    }
}

static STATE: Mutex<State> = Mutex::new(State::new());

/// Takes a notice Windows would hide: shows it now, or holds it.
pub fn queue(app: &AppHandle, notice: Notice) {
    let replaced = STATE.lock().add(notice);
    if replaced
        && let Some(window) = app.get_webview_window(POPUP_LABEL)
        && let Err(error) = window.emit("popup-changed", ())
    {
        log::warn!("pop-up: {error}");
    }
    pump(app);
}

/// Shows the next waiting notice if nothing is on screen and no full-screen
/// app is in front.
fn pump(app: &AppHandle) {
    let fullscreen = crate::session::fullscreen();
    if STATE.lock().next(fullscreen) {
        spawn_open(app.clone());
    }
}

/// The minute check: toast the notices Windows now shows or that full screen
/// held too long, and show the pop-up once full screen has ended. Cheap when
/// nothing waits (no Windows calls).
pub fn tick(app: &AppHandle, now_ms: i64) {
    if STATE.lock().waiting.is_empty() {
        return;
    }
    let delivery = notify::deliver(
        crate::dnd::applied_level(),
        crate::session::important_allowed(app),
        crate::session::fullscreen(),
    );
    let (toasts, given_up) = STATE.lock().age_out(delivery, now_ms);
    if given_up > 0 {
        log::warn!("pop-up gave up after 30 min behind full screen: {given_up} sent as toasts");
    }
    for notice in toasts {
        let Notice {
            title,
            body,
            buttons,
            on_action,
            tag,
            ..
        } = notice;
        let style = notify::Style { tag, long: false };
        if let Err(error) = notify::toast_styled(
            app,
            Kind::Important,
            style,
            &title,
            &body,
            &buttons,
            on_action,
        ) {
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
    let window = app.get_webview_window(POPUP_LABEL);
    let fullscreen = crate::session::fullscreen();
    let (answered, more) = STATE.lock().answer(fullscreen, window.is_some());
    if let (Some(notice), Some(action)) = (answered, action) {
        log::info!("pop-up action: {action}");
        let on_action = notice.on_action.clone();
        // Off the command's thread: handlers lock the database and open windows.
        std::thread::spawn(move || on_action(Some(action)));
    }
    let Some(window) = window else {
        return;
    };
    if more {
        if let Err(error) = window.emit("popup-changed", ()) {
            log::warn!("pop-up: {error}");
        }
    } else if let Err(error) = window.destroy() {
        log::warn!("pop-up: {error}");
        // No Destroyed event will come: don't block the queue.
        STATE.lock().closed();
        pump(app);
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
            STATE.lock().closed();
            pump(&handle);
        }
    });
    window.show()
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    const MINUTE: i64 = 60_000;

    fn notice(title: &str) -> Notice {
        Notice {
            title: title.into(),
            body: String::new(),
            buttons: vec![("Done".into(), "done".into())],
            on_action: Arc::new(|_| {}),
            held_since: None,
            tag: None,
        }
    }

    fn push(title: &str) -> Notice {
        Notice {
            tag: Some("push"),
            ..notice(title)
        }
    }

    #[test]
    fn a_tagged_notice_replaces_the_one_with_its_tag() {
        let mut state = State::new();
        assert!(!state.add(push("Nudge1")));
        state.next(false);
        state.add(notice("Asr"));
        state.add(push("Nudge2"));
        // The shown push is replaced in place; the untagged one still waits.
        assert_eq!(shown(&state), "Nudge2");
        assert_eq!(titles(&state.waiting), vec!["Asr"]);
        // Waiting pushes give way to the newest.
        let (_, more) = state.answer(false, true);
        assert!(more);
        assert_eq!(shown(&state), "Asr");
        state.add(push("Sticky"));
        state.add(push("Repeat"));
        assert_eq!(titles(&state.waiting), vec!["Repeat"]);
        // Untagged notices never replace each other.
        state.add(notice("Rent"));
        state.add(notice("Rent"));
        assert_eq!(titles(&state.waiting), vec!["Repeat", "Rent", "Rent"]);
    }

    fn titles(queue: &VecDeque<Notice>) -> Vec<&str> {
        queue.iter().map(|n| n.title.as_str()).collect()
    }

    fn shown(state: &State) -> &str {
        state.current.as_ref().map_or("", |n| n.title.as_str())
    }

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
    fn gives_up_only_after_30_minutes_behind_full_screen() {
        assert_eq!(step(30 * MINUTE, Delivery::Hold), Step::Keep);
        assert_eq!(step(30 * MINUTE + 1, Delivery::Hold), Step::GiveUp);
        // Not held by full screen: no limit.
        assert_eq!(step(31 * MINUTE, Delivery::Popup), Step::Show);
    }

    #[test]
    fn shows_one_at_a_time_in_order() {
        let mut state = State::new();
        state.waiting.push_back(notice("Asr"));
        assert!(state.next(false));
        state.waiting.push_back(notice("Rent"));
        assert!(!state.next(false), "one pop-up at a time");
        assert_eq!(shown(&state), "Asr");
        assert_eq!(titles(&state.waiting), vec!["Rent"]);
    }

    #[test]
    fn nothing_opens_behind_full_screen() {
        let mut state = State::new();
        state.waiting.push_back(notice("Asr"));
        assert!(!state.next(true));
        assert!(state.current.is_none());
    }

    #[test]
    fn answering_moves_on_to_the_next_in_the_same_window() {
        let mut state = State::new();
        state.waiting.push_back(notice("Asr"));
        state.waiting.push_back(notice("Rent"));
        state.next(false);
        let (answered, more) = state.answer(false, true);
        assert_eq!(answered.map(|n| n.title), Some("Asr".into()));
        assert!(more);
        assert_eq!(shown(&state), "Rent");
        assert!(!state.closing);
    }

    #[test]
    fn answering_behind_full_screen_closes_and_holds_the_rest() {
        let mut state = State::new();
        state.waiting.push_back(notice("Asr"));
        state.waiting.push_back(notice("Rent"));
        state.next(false);
        let (_, more) = state.answer(true, true);
        assert!(!more);
        assert!(state.closing);
        assert_eq!(titles(&state.waiting), vec!["Rent"]);
    }

    #[test]
    fn a_notice_raised_while_the_pop_up_closes_survives_the_close() {
        let mut state = State::new();
        state.waiting.push_back(notice("Asr"));
        state.next(false);
        state.answer(false, true);
        // A reminder fires before the old window's Destroyed event arrives.
        state.waiting.push_back(notice("Rent"));
        assert!(!state.next(false), "waits for the old window to go");
        state.closed();
        assert!(state.next(false));
        assert_eq!(shown(&state), "Rent");
    }

    #[test]
    fn closing_with_alt_f4_dismisses_the_shown_notice() {
        let mut state = State::new();
        state.waiting.push_back(notice("Asr"));
        state.next(false);
        state.closed();
        assert!(state.current.is_none());
        assert!(!state.closing);
    }

    #[test]
    fn waiting_behind_an_unanswered_pop_up_never_times_out() {
        let mut state = State::new();
        state.waiting.push_back(notice("Task"));
        state.next(false);
        state.waiting.push_back(notice("Bill"));
        let (toasts, given_up) = state.age_out(Delivery::Popup, 40 * MINUTE);
        assert!(toasts.is_empty());
        assert_eq!(given_up, 0);
        assert_eq!(titles(&state.waiting), vec!["Bill"]);
        assert!(state.waiting[0].held_since.is_none());
    }

    #[test]
    fn the_30_minutes_count_from_when_full_screen_held_it() {
        let mut state = State::new();
        state.waiting.push_back(notice("Bill"));
        // Waited an hour behind a pop-up, then full screen started.
        assert_eq!(state.age_out(Delivery::Hold, 60 * MINUTE).1, 0);
        assert_eq!(state.age_out(Delivery::Hold, 90 * MINUTE).1, 0);
        let (toasts, given_up) = state.age_out(Delivery::Hold, 91 * MINUTE);
        assert_eq!(given_up, 1);
        assert_eq!(
            titles(&toasts.into()),
            vec!["Bill"],
            "sent as a toast, not lost"
        );
        assert!(state.waiting.is_empty());
    }

    #[test]
    fn leaving_full_screen_resets_the_clock() {
        let mut state = State::new();
        state.waiting.push_back(notice("Bill"));
        state.age_out(Delivery::Hold, 0);
        state.age_out(Delivery::Popup, 20 * MINUTE);
        state.age_out(Delivery::Hold, 25 * MINUTE);
        assert_eq!(state.age_out(Delivery::Hold, 50 * MINUTE).1, 0);
        assert_eq!(state.waiting.len(), 1);
    }

    #[test]
    fn toasts_held_notices_once_windows_shows_them() {
        let mut state = State::new();
        state.waiting.push_back(notice("Asr"));
        let (toasts, given_up) = state.age_out(Delivery::Toast, MINUTE);
        assert_eq!(toasts.len(), 1);
        assert_eq!(given_up, 0);
        assert!(state.waiting.is_empty());
    }

    #[test]
    fn the_page_sees_the_shown_notice_and_answers_run_its_handler() {
        let runs = Arc::new(AtomicUsize::new(0));
        let counter = runs.clone();
        let mut asr = notice("Asr · 15:34");
        asr.on_action = Arc::new(move |action| {
            assert_eq!(action.as_deref(), Some("done"));
            counter.fetch_add(1, Ordering::SeqCst);
        });
        STATE.lock().current = Some(asr);
        let view = current().expect("shown");
        assert_eq!(view.title, "Asr · 15:34");
        assert_eq!(
            view.buttons,
            vec![ButtonView {
                label: "Done".into(),
                action: "done".into()
            }]
        );
        let (answered, more) = STATE.lock().answer(false, false);
        assert!(!more);
        (answered.expect("answered").on_action)(Some("done".into()));
        assert_eq!(runs.load(Ordering::SeqCst), 1);
        assert!(current().is_none());
    }
}
