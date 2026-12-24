//! Sirna's Rust core: lives in the tray with no window open (plan §4.1).

mod ai;
mod away;
mod bills;
mod calendar;
mod checkout;
mod commands;
mod daymark;
mod dnd;
mod focus;
mod guard;
mod hotkey;
mod kit;
mod ladder;
mod ledger;
mod notify;
mod popup;
mod prayer;
mod push;
mod reminders;
mod review;
mod run_plan;
mod secrets;
mod session;
mod startup;
mod tasks;
mod tray;
mod widget;
mod windows;

// At the crate root, so `crate::tx::…` works in every module as before.
#[cfg(test)]
use sirna_core::migrate;
use sirna_core::{backup, clock, db, tx};
use tauri::{Listener, Manager, RunEvent};

/// The argument the autostart entry passes, meaning "start in the tray only".
pub const AUTOSTART_ARG: &str = "--autostart";

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        // Registered first so a second launch never initialises anything else.
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            match startup::second_launch_action(args) {
                startup::SecondLaunch::OpenMain => windows::spawn_open_main(app.clone()),
                startup::SecondLaunch::TestToast => notify::show_check(app),
                startup::SecondLaunch::TestImportant => notify::show_important_check(app),
            }
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![AUTOSTART_ARG]),
        ))
        .plugin(
            tauri_plugin_log::Builder::new()
                // Plan §9: size-based rotation, about 10 MB at most.
                .max_file_size(1_000_000)
                .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepSome(10))
                .timezone_strategy(tauri_plugin_log::TimezoneStrategy::UseLocal)
                .level(log::LevelFilter::Info)
                .build(),
        )
        .plugin(hotkey::plugin())
        .setup(|app| {
            // SIRNA_DATA_DIR points a test run at a throwaway folder, so checks
            // never touch your real data.
            let test_dir = std::env::var_os("SIRNA_DATA_DIR").map(std::path::PathBuf::from);
            let data_dir = match &test_dir {
                Some(dir) => dir.clone(),
                None => app.path().app_data_dir()?,
            };
            std::fs::create_dir_all(&data_dir)?;
            let backups = if test_dir.is_some() {
                data_dir.join("backups")
            } else {
                backup::default_dir(&data_dir)
            };
            app.manage(db::Db::open(
                &data_dir.join("sirna.db"),
                &backups,
                clock::now_ms(),
            )?);
            app.manage(backup::BackupDir(backups));
            if let Err(error) = secrets::init() {
                log::error!("could not open Windows Credential Manager: {error}");
            }
            app.manage(hotkey::ActiveHotkey::default());
            app.manage(hotkey::CapturePressedAt::default());
            let saved_key =
                db::setting_string(&app.state::<db::Db>().write.lock(), "capture.hotkey");
            let capture_key = hotkey::register(app.handle(), saved_key);
            // The timer's state first: the tray menu shows it.
            let focus_state = focus::restore_state(app.handle());
            app.manage(focus_state.clone());
            review::manage(app.handle());
            app.manage(kit::PendingSetup::default());
            app.manage(checkout::PendingCheckout::default());
            tray::create(app.handle(), capture_key.as_deref())?;
            // Any write (capture, Today screen, tray) refreshes the tray menu.
            let handle = app.handle().clone();
            app.listen_any("data-changed", move |_| tray::rebuild(&handle));
            reminders::start(app.handle().clone());
            focus::run(app.handle(), focus_state);
            // Undo a Do not disturb left on by a crash (or keep it for a restored session).
            let dnd_handle = app.handle().clone();
            std::thread::spawn(move || focus::sync_dnd(&dnd_handle));
            // The tray follows the timer: menu on each change, tooltip each minute.
            let on_change = app.handle().clone();
            app.listen_any("focus-changed", move |_| tray::rebuild(&on_change));
            let on_tick = app.handle().clone();
            app.listen_any("focus-tick", move |_| tray::refresh_tooltip(&on_tick));
            // The morning brief: opens at the first unlock after wake time.
            let logon = std::env::args().any(|arg| arg == AUTOSTART_ARG);
            session::start(app.handle().clone(), logon);
            // The desktop widget, if you turned it on.
            widget::apply(app.handle());
            if startup::should_open_main(std::env::args()) {
                windows::spawn_open_main(app.handle().clone());
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::autostart_set,
            commands::autostart_status,
            commands::brief_checks,
            commands::brief_ready,
            commands::capture_commit,
            commands::capture_undo,
            commands::clear_away,
            commands::db_query,
            commands::db_tx,
            commands::focus_control,
            commands::focus_setup_open,
            commands::focus_start,
            commands::focus_status,
            commands::notes_undo,
            commands::open_notes,
            commands::open_cant_now,
            commands::prayer_times,
            commands::capture_ready,
            commands::capture_replace,
            commands::close_window,
            commands::capture_rows,
            commands::secret_set,
            commands::ai_send,
            commands::calendar_fetch,
            commands::open_main,
            commands::open_capture,
            commands::popup_act,
            commands::popup_get,
            commands::widget_apply,
            commands::title_bar,
            commands::ai_models,
            commands::ai_usage,
            commands::hotkey_current,
            commands::hotkey_set,
            commands::lane_add,
            commands::lane_done,
            commands::lane_pause,
            commands::lane_remove,
            commands::lane_start,
            commands::run_info,
            commands::ledger_replace,
            commands::calib_replace,
            commands::day_call_off,
            commands::day_resume,
            commands::checkout_answer,
            commands::checkout_info,
            commands::checkout_open,
            commands::checkout_undo,
            commands::run_start,
            commands::run_start_next,
            commands::run_start_task,
            commands::secret_status,
            commands::set_away,
            commands::setup_info,
            commands::setup_start,
            commands::take_screen
        ])
        .build(tauri::generate_context!())
        .expect("error while building Sirna");

    app.run(|_app, event| {
        if let RunEvent::ExitRequested { code, api, .. } = event {
            // code is None when the last window closed: stay in the tray.
            // Tray Quit calls app.exit(0), which sets a code and is let through.
            if startup::keep_running_on_exit_request(code) {
                api.prevent_exit();
            }
        }
    });
}
