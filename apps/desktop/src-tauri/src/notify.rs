//! Windows toasts with buttons that Rust handles with no window open (plan §8).
//!
//! Built on tauri-winrt-notification rather than tauri-plugin-notification:
//! the plugin ignores schedules on desktop and only reports clicks while the
//! toast is on screen.

use std::sync::Arc;

use tauri::AppHandle;
use tauri_winrt_notification::{Scenario, Toast, ToastDismissalReason};

use crate::windows;

/// A toast button: its label and the action string Windows hands back.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Button {
    pub label: &'static str,
    pub action: &'static str,
}

/// The app id Windows uses to brand and route toasts. The installed build's
/// Start-menu shortcut carries the bundle identifier; a dev build has no
/// shortcut, so it borrows PowerShell's id (toasts then show "Windows PowerShell").
pub fn app_id(app: &AppHandle) -> String {
    if cfg!(debug_assertions) {
        Toast::POWERSHELL_APP_ID.to_string()
    } else {
        app.config().identifier.clone()
    }
}

/// How much a notice matters. Important ones are Windows *urgent* toasts,
/// which get through Do not disturb (priority only) once you allowed them,
/// and fall back to Sirna's own pop-up when Windows would still hide them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Normal,
    /// Prayers, timed task reminders and calls, bills, pushes.
    Important,
}

/// How an important notice reaches you right now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Delivery {
    /// Windows shows the urgent toast.
    Toast,
    /// Windows would hide it: Sirna's own pop-up instead.
    Popup,
    /// The pop-up waits: a full-screen app or presentation is in front.
    Hold,
}

/// Pure decision for an important notice. `level` is the Do not disturb
/// level Windows applied (0 off, 1 priority only, 2 alarms only; None when
/// unreadable); `allowed` is Sirna's "Allow important notifications" switch
/// (None when unreadable or never asked).
pub fn deliver(level: Option<u32>, allowed: Option<bool>, fullscreen: bool) -> Delivery {
    let hidden = match level {
        Some(2) => true,
        Some(1) => allowed != Some(true),
        // Off, or not readable: the toast is the best bet (it lands in the
        // notification centre either way).
        _ => false,
    };
    match (hidden, fullscreen) {
        (false, _) => Delivery::Toast,
        (true, true) => Delivery::Hold,
        (true, false) => Delivery::Popup,
    }
}

/// What a click runs: the clicked button's action, or None for the body.
pub type OnAction = Arc<dyn Fn(Option<String>) + Send + Sync>;

/// How a toast behaves on screen: a tag makes a newer toast with the same tag
/// replace the older one (the push ladder uses `push`); long keeps it up for
/// 25 s instead of 7 (an urgent one stays until you act either way).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Style {
    pub tag: Option<&'static str>,
    pub long: bool,
}

/// Shows a notice. `on_action` receives the clicked button's action, or None
/// when the body was clicked. An important one may become Sirna's pop-up
/// (popup.rs), whose buttons run the same `on_action`.
pub fn show<F>(
    app: &AppHandle,
    kind: Kind,
    title: &str,
    body: &str,
    buttons: &[Button],
    on_action: F,
) -> tauri_winrt_notification::Result<()>
where
    F: Fn(Option<String>) + Send + Sync + 'static,
{
    show_styled(app, kind, Style::default(), title, body, buttons, on_action)
}

/// `show` with a tag and a duration (see `Style`). A newer check-out or
/// push replaces the older one with its tag; Windows keeps one per tag.
pub fn show_styled<F>(
    app: &AppHandle,
    kind: Kind,
    style: Style,
    title: &str,
    body: &str,
    buttons: &[Button],
    on_action: F,
) -> tauri_winrt_notification::Result<()>
where
    F: Fn(Option<String>) + Send + Sync + 'static,
{
    let buttons: Vec<(String, String)> = buttons
        .iter()
        .map(|button| (button.label.to_string(), button.action.to_string()))
        .collect();
    let on_action: OnAction = Arc::new(on_action);
    if kind == Kind::Important {
        let delivery = deliver(
            crate::dnd::applied_level(),
            crate::session::important_allowed(app),
            crate::session::fullscreen(),
        );
        if delivery != Delivery::Toast {
            log::info!("important notice by pop-up ({delivery:?})");
            crate::popup::queue(
                app,
                crate::popup::Notice {
                    title: title.to_string(),
                    body: body.to_string(),
                    buttons,
                    on_action,
                    held_since: (delivery == Delivery::Hold).then(crate::clock::now_ms),
                },
            );
            return Ok(());
        }
    }
    toast_styled(app, kind, style, title, body, &buttons, on_action)
}

/// The Windows toast itself; important ones use the urgent scenario.
pub fn toast(
    app: &AppHandle,
    kind: Kind,
    title: &str,
    body: &str,
    buttons: &[(String, String)],
    on_action: OnAction,
) -> tauri_winrt_notification::Result<()> {
    toast_styled(app, kind, Style::default(), title, body, buttons, on_action)
}

fn toast_styled(
    app: &AppHandle,
    kind: Kind,
    style: Style,
    title: &str,
    body: &str,
    buttons: &[(String, String)],
    on_action: OnAction,
) -> tauri_winrt_notification::Result<()> {
    let mut toast = Toast::new(&app_id(app)).title(title).text1(body);
    if kind == Kind::Important {
        toast = toast.scenario(Scenario::Urgent);
    }
    if let Some(tag) = style.tag {
        toast = toast.tag(tag);
    }
    if style.long {
        toast = toast.duration(tauri_winrt_notification::Duration::Long);
    }
    for (label, action) in buttons {
        toast = toast.add_button(label, action);
    }
    toast
        .on_activated(move |action| {
            on_action(action);
            Ok(())
        })
        .on_dismissed(|reason| {
            log::info!("toast dismissed: {}", dismissal_label(reason));
            Ok(())
        })
        .show()
}

fn dismissal_label(reason: Option<ToastDismissalReason>) -> &'static str {
    match reason {
        Some(ToastDismissalReason::UserCanceled) => "user",
        Some(ToastDismissalReason::ApplicationHidden) => "app",
        Some(ToastDismissalReason::TimedOut) => "timed out",
        _ => "unknown",
    }
}

/// The M0 check toast (tray → Test notification): proves both buttons reach
/// Rust with no window open, in the installed build. T-017 replaces it with
/// real reminders.
///
/// Shown off the calling thread, like every other toast: called on the main
/// (window) thread, from the tray menu or a second launch, Windows refuses it
/// with 0x8000FFFF.
pub fn show_check(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || show_check_now(&app));
}

fn show_check_now(app: &AppHandle) {
    let handle = app.clone();
    let buttons = [
        Button {
            label: "Open Sirna",
            action: "open",
        },
        Button {
            label: "Got it",
            action: "ok",
        },
    ];
    let result = show(
        app,
        Kind::Normal,
        "Sirna is running",
        "Notifications work. Pick a button to test it.",
        &buttons,
        move |action| {
            log::info!("toast action: {}", action.as_deref().unwrap_or("body"));
            if action.as_deref() == Some("open") || action.is_none() {
                windows::spawn_open_main(handle.clone());
            }
        },
    );
    if let Err(error) = result {
        log::error!("could not show the check toast: {error}");
    }
}

/// The T-083 spike: an urgent toast with five buttons (does it pass Do not
/// disturb, and do its buttons reach Rust?), then two plain toasts with the
/// same tag (does the second replace the first?). Results go to the log.
pub fn show_important_check(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        let id = app_id(&app);
        let urgent = Toast::new(&id)
            .title("Sirna important check")
            .text1("Do you see this during Do not disturb? Pick any button.")
            .scenario(Scenario::Urgent)
            .tag("important-check")
            .add_button("One", "b1")
            .add_button("Two", "b2")
            .add_button("Three", "b3")
            .add_button("Four", "b4")
            .add_button("Five", "b5")
            .on_activated(|action| {
                log::info!(
                    "important check action: {}",
                    action.as_deref().unwrap_or("body")
                );
                Ok(())
            })
            .on_dismissed(|reason| {
                log::info!("important check dismissed: {}", dismissal_label(reason));
                Ok(())
            });
        match urgent.show() {
            Ok(()) => log::info!("important check shown"),
            Err(error) => log::error!("important check failed: {error}"),
        }
        for (n, text) in [
            (1, "First plain toast (should be replaced)"),
            (2, "Second plain toast: replaced the first"),
        ] {
            std::thread::sleep(std::time::Duration::from_secs(4));
            let plain = Toast::new(&id)
                .title("Sirna tag check")
                .text1(text)
                .tag("plain-check");
            match plain.show() {
                Ok(()) => log::info!("tag check {n} shown"),
                Err(error) => log::error!("tag check {n} failed: {error}"),
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn toast_when_do_not_disturb_is_off_or_unreadable() {
        assert_eq!(deliver(Some(0), None, false), Delivery::Toast);
        assert_eq!(deliver(Some(0), Some(false), true), Delivery::Toast);
        assert_eq!(deliver(None, None, false), Delivery::Toast);
        assert_eq!(deliver(None, Some(false), true), Delivery::Toast);
    }

    #[test]
    fn priority_only_lets_allowed_important_toasts_through() {
        assert_eq!(deliver(Some(1), Some(true), false), Delivery::Toast);
        assert_eq!(deliver(Some(1), Some(true), true), Delivery::Toast);
    }

    #[test]
    fn priority_only_without_the_allow_gets_the_pop_up() {
        assert_eq!(deliver(Some(1), Some(false), false), Delivery::Popup);
        assert_eq!(
            deliver(Some(1), None, false),
            Delivery::Popup,
            "unreadable allow flag"
        );
    }

    #[test]
    fn alarms_only_always_gets_the_pop_up() {
        assert_eq!(deliver(Some(2), Some(true), false), Delivery::Popup);
        assert_eq!(deliver(Some(2), None, false), Delivery::Popup);
    }

    #[test]
    fn the_pop_up_waits_for_full_screen_to_end() {
        assert_eq!(deliver(Some(2), Some(true), true), Delivery::Hold);
        assert_eq!(deliver(Some(1), Some(false), true), Delivery::Hold);
    }
}
