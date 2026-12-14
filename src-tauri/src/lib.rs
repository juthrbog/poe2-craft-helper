//! PoE2 Craft Helper overlay: native side.
//!
//! Event contract (Rust -> JS): "item-text" to the "panel" window with
//! `{ text, source: "hotkey" | "clipboard" | "debug-file", hotkey }`.
//! Commands (JS -> Rust): "hide_panel", "ui_ready" (the page has set up its
//! "item-text" listener; used to send the debug item file at the right time), and
//! "resize_panel" `{ height }` (CSS pixels of the rendered panel; the window shrinks to fit so
//! the see-through part does not take the game's mouse clicks).
//!
//! Mod data updates (see `dataupdate`): "get_data_status" returns
//! `{ source: "bundled" | "downloaded", meta, lastCheck, updateAvailable }`;
//! "get_downloaded_bundle" returns the downloaded bundle JSON text or null (then the page
//! uses its bundled files). After the data in use changes, the "data-updated" event
//! (payload: the same status object) goes to the panel so the page reloads its data.
//!
//! App updates (see `appupdate`) are driven from Rust and the tray only; the page has no
//! updater permission.

mod appupdate;
mod clipboard;
mod dataupdate;
mod game;
mod hotkey;
mod input;
mod logger;
mod panel;
mod settings;
mod tray;
#[cfg(windows)]
mod winclip;
mod window;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Manager};

use panel::AppState;

/// Env var for automated tests: path of an item text file to show after start.
pub const DEBUG_ITEM_FILE_ENV: &str = "POE2CH_DEBUG_ITEM_FILE";
/// Env var for automated tests: tray data actions to run after start, without clicking the
/// tray. Example: `check-data@5,use-bundled-data@15,check-app@20,install-app@60`
/// (action id @ seconds after start).
pub const DEBUG_TRAY_ENV: &str = "POE2CH_DEBUG_TRAY";
/// Fallback for the debug hook: if the page never calls "ui_ready",
/// send the debug item this long after the page finished loading.
const DEBUG_DELAY: Duration = Duration::from_millis(3000);

/// Debug hook state: the file to send and whether it was sent already.
struct DebugItem {
    path: Option<String>,
    sent: Arc<AtomicBool>,
}

impl DebugItem {
    /// Sends the debug file once (the first caller wins).
    fn send_once<R: tauri::Runtime>(&self, app: &AppHandle<R>) {
        let Some(path) = self.path.clone() else {
            return;
        };
        if self.sent.swap(true, Ordering::SeqCst) {
            return;
        }
        panel::deliver_debug_file(app, &path);
    }
}

#[tauri::command]
fn hide_panel(app: AppHandle) {
    log::debug!("hide_panel command");
    panel::hide(&app);
}

/// Called by the page after each render with the height the panel needs (CSS pixels).
#[tauri::command]
fn resize_panel(app: AppHandle, height: f64) {
    panel::resize(&app, height);
}

/// Called by the page when its "item-text" listener is ready.
#[tauri::command]
fn ui_ready(app: AppHandle) {
    log::debug!("ui_ready command");
    let app2 = app.clone();
    // Do not block the IPC thread; deliver() hops to the main thread itself.
    std::thread::spawn(move || app2.state::<DebugItem>().send_once(&app2));
}

/// Which data is in use, its meta, and the last update check.
/// Async so it runs off the main (UI) thread.
#[tauri::command]
async fn get_data_status(app: AppHandle) -> dataupdate::DataStatus {
    app.state::<dataupdate::DataUpdater>().status()
}

/// The downloaded data bundle (JSON text), or null when the bundled data is in use.
/// Async so reading the file does not block the main (UI) thread.
#[tauri::command]
async fn get_downloaded_bundle(app: AppHandle) -> Option<String> {
    let bundle = app.state::<dataupdate::DataUpdater>().downloaded_bundle();
    log::info!(
        "get_downloaded_bundle: {}",
        bundle
            .as_ref()
            .map(|b| format!("{} bytes", b.len()))
            .unwrap_or_else(|| "none (bundled data)".into())
    );
    bundle
}

/// While the app runs, looks every hour if an automatic check (data or app) is due. So an app
/// that stays open for days still gets updates, and a failed check is tried again.
fn start_poll<R: tauri::Runtime>(app: &AppHandle<R>) {
    if !dataupdate::auto_enabled(app) && !appupdate::auto_enabled(app) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(dataupdate::AUTO_CHECK_POLL);
        dataupdate::auto_check_if_due(&app, false);
        appupdate::auto_check_if_due(&app, false);
    });
}

pub fn run() {
    let debug_file = std::env::var(DEBUG_ITEM_FILE_ENV)
        .ok()
        .filter(|s| !s.is_empty());
    let debug_started = Arc::new(AtomicBool::new(false));

    tauri::Builder::default()
        // Must be the first plugin: a second launch exits here before it registers anything.
        .plugin(tauri_plugin_single_instance::init(|_app, _args, _cwd| {
            log::info!("second instance started; keeping this one");
        }))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        // Config in tauri.conf.json (plugins.updater). Used only from appupdate.rs.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(DebugItem {
            path: debug_file.clone(),
            sent: Arc::new(AtomicBool::new(false)),
        })
        .invoke_handler(tauri::generate_handler![
            hide_panel,
            ui_ready,
            resize_panel,
            get_data_status,
            get_downloaded_bundle
        ])
        .on_page_load(move |webview, payload| {
            if webview.label() != window::PANEL_LABEL || payload.event() != PageLoadEvent::Finished
            {
                return;
            }
            if debug_file.is_none() || debug_started.swap(true, Ordering::SeqCst) {
                return;
            }
            let app = webview.app_handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(DEBUG_DELAY);
                app.state::<DebugItem>().send_once(&app);
            });
        })
        .setup(|app| {
            let handle = app.handle().clone();
            let config_dir = app.path().app_config_dir().ok();
            logger::init(config_dir.as_deref());

            let config_dir =
                config_dir.unwrap_or_else(|| std::env::temp_dir().join("poe2-craft-helper"));
            let loaded = settings::load_or_create(&config_dir);
            for w in &loaded.warnings {
                log::warn!("{w}");
            }
            let settings_file = settings::settings_path(&config_dir);
            log::info!(
                "settings: {} ({:?})",
                settings_file.display(),
                loaded.settings
            );

            let data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| config_dir.clone())
                .join("data");
            app.manage(dataupdate::DataUpdater::new(
                data_dir,
                &config_dir,
                loaded.settings.data_manifest_url.clone(),
                loaded.settings.auto_update_data,
                dataupdate::bundled_meta(&handle),
            ));
            app.manage(appupdate::AppUpdater::new(
                &config_dir,
                loaded.settings.check_app_updates,
            ));

            app.manage(AppState::new(
                loaded.settings.hotkey.clone(),
                hotkey::EscapeControl::start(&handle),
            ));

            if let Some(win) = window::panel(&handle) {
                window::init_overlay(&win);
            } else {
                log::error!("panel window missing from tauri.conf.json");
            }

            let active = hotkey::register_main(&handle, &loaded.settings.hotkey);
            if let Some(hk) = &active {
                if let Ok(mut h) = app.state::<AppState>().hotkey.lock() {
                    *h = hk.clone();
                }
            }
            let data_line = app.state::<dataupdate::DataUpdater>().in_use_line();
            tray::create(&handle, active.as_deref(), settings_file.clone(), data_line)?;
            if let Ok(v) = std::env::var(DEBUG_TRAY_ENV) {
                for (id, secs) in tray::parse_debug_actions(&v) {
                    log::info!("debug: tray action {id} in {secs} s");
                    let app = handle.clone();
                    let file = settings_file.clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(Duration::from_secs(secs));
                        tray::handle_menu(&app, &id, &file);
                    });
                }
            }
            // The checks run on their own threads; they never block start-up or the hotkey.
            dataupdate::start_auto_check(&handle);
            appupdate::start_auto_check(&handle);
            start_poll(&handle);
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running PoE2 Craft Helper");
}
