//! App updates with tauri-plugin-updater.
//!
//! The app checks `latest.json` of the newest GitHub release (the endpoint is in
//! tauri.conf.json, `plugins.updater`). It checks at start and then, from the hourly poll in
//! `lib.rs`, when 24 h have passed since the last successful check. The setting
//! `checkAppUpdates` turns the automatic check off. "Check for app updates" in the tray
//! always works.
//!
//! The app NEVER downloads or installs an update by itself. A check only stores what it found.
//! Then the tray item says "Install update X.Y.Z (restarts app)". When the user clicks it, the
//! app hides the panel, downloads the installer, checks its signature (the plugin does this
//! with the public key in tauri.conf.json), starts the installer and exits. The NSIS installer
//! runs in passive mode (a small progress window) and starts the new app version.
//!
//! The last successful check time is saved in `app-update.json` in the settings directory.
//! All network work runs on a background thread. Every step is logged.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::dataupdate::{self, BusyGuard};
use crate::{panel, tray};

const STATE_FILE: &str = "app-update.json";
/// Time limit for the request to latest.json.
const CHECK_TIMEOUT: Duration = Duration::from_secs(60);
/// Time limit for the installer download (about 5 MB; slow connections need more time).
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(15 * 60);

// ---------------------------------------------------------------------------
// Pure logic
// ---------------------------------------------------------------------------

/// What the app update item in the tray menu says.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ItemText {
    Check,
    Checking,
    /// The version of this app.
    UpToDate(String),
    CheckFailed,
    /// The new version. A click installs it.
    Install(String),
    Downloading(String),
    InstallFailed,
}

pub fn item_text(t: &ItemText) -> String {
    match t {
        ItemText::Check => "Check for app updates".to_string(),
        ItemText::Checking => "Checking for app updates\u{2026}".to_string(),
        ItemText::UpToDate(v) => format!("App is up to date ({v})"),
        ItemText::CheckFailed => "App update check failed \u{2014} see log".to_string(),
        ItemText::Install(v) => format!("Install update {v} (restarts app)"),
        ItemText::Downloading(v) => format!("Downloading update {v}\u{2026}"),
        ItemText::InstallFailed => "App update failed \u{2014} see log".to_string(),
    }
}

/// The tooltip line while an update is ready to install.
pub fn tooltip_line(version: &str) -> String {
    format!("App update {version} available")
}

/// The result of one check, without the update object.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CheckResult {
    Found(String),
    UpToDate,
    Failed,
}

/// The item text after a check. None: leave the item as it is.
///
/// `show_result` is true for a manual check (or when the user clicked during an automatic
/// check). `found_before` is the version a check found earlier, which can still be installed.
pub fn item_after_check(
    result: &CheckResult,
    show_result: bool,
    found_before: Option<&str>,
    app_version: &str,
) -> Option<ItemText> {
    match result {
        CheckResult::Found(v) => Some(ItemText::Install(v.clone())),
        CheckResult::UpToDate if show_result => Some(ItemText::UpToDate(app_version.to_string())),
        CheckResult::UpToDate => Some(ItemText::Check),
        // A failed check does not take away an update that was found before.
        CheckResult::Failed => match found_before {
            Some(v) => Some(ItemText::Install(v.to_string())),
            None if show_result => Some(ItemText::CheckFailed),
            None => None,
        },
    }
}

/// Saved in the settings directory so the automatic check runs at most once a day.
/// Only successful checks are saved: after a failed check the app tries again at the next poll.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CheckState {
    last_check: Option<String>,
    last_check_unix: Option<u64>,
}

fn read_state(path: &Path) -> CheckState {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

// ---------------------------------------------------------------------------
// App state and Tauri glue
// ---------------------------------------------------------------------------

pub struct AppUpdater {
    state_file: PathBuf,
    auto: bool,
    last_check_unix: Mutex<Option<u64>>,
    /// A check is running.
    busy: AtomicBool,
    /// Set when the user clicks "Check for app updates" while a check runs. The running
    /// check then shows its result in the tray menu.
    manual_pending: AtomicBool,
    /// The download and install has started.
    installing: AtomicBool,
    /// The update the last check found. Installed only when the user clicks the tray item.
    found: Mutex<Option<Update>>,
}

impl AppUpdater {
    pub fn new(config_dir: &Path, auto: bool) -> Self {
        let state_file = config_dir.join(STATE_FILE);
        let state = read_state(&state_file);
        log::info!(
            "app update: automatic check {}, last check {:?}",
            if auto {
                "on"
            } else {
                "off (checkAppUpdates = false)"
            },
            state.last_check
        );
        AppUpdater {
            state_file,
            auto,
            last_check_unix: Mutex::new(state.last_check_unix),
            busy: AtomicBool::new(false),
            manual_pending: AtomicBool::new(false),
            installing: AtomicBool::new(false),
            found: Mutex::new(None),
        }
    }

    fn found_version(&self) -> Option<String> {
        self.found
            .lock()
            .ok()
            .and_then(|f| f.as_ref().map(|u| u.version.clone()))
    }

    fn set_found(&self, update: Option<Update>) {
        if let Ok(mut f) = self.found.lock() {
            *f = update;
        }
    }

    fn record_check(&self) {
        let now = dataupdate::now_secs();
        let state = CheckState {
            last_check: Some(dataupdate::iso_utc(now)),
            last_check_unix: Some(now),
        };
        if let Ok(mut l) = self.last_check_unix.lock() {
            *l = Some(now);
        }
        let text = serde_json::to_string_pretty(&state).unwrap_or_default();
        if let Err(e) = dataupdate::write_atomic(&self.state_file, text.as_bytes()) {
            log::warn!(
                "app update: could not save {}: {e}",
                self.state_file.display()
            );
        }
    }
}

/// True if the automatic app update check is turned on (`checkAppUpdates`).
pub fn auto_enabled<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.state::<AppUpdater>().auto
}

/// Runs the first automatic check if it is turned on and due.
pub fn start_auto_check<R: Runtime>(app: &AppHandle<R>) {
    auto_check_if_due(app, true);
}

/// Runs the automatic check if it is turned on and the last successful check was over
/// 24 h ago. Called at start and from the hourly poll.
pub fn auto_check_if_due<R: Runtime>(app: &AppHandle<R>, log_skip: bool) {
    let upd = app.state::<AppUpdater>();
    if !upd.auto {
        return;
    }
    let last = upd.last_check_unix.lock().ok().and_then(|l| *l);
    if dataupdate::auto_check_due(last, dataupdate::now_secs()) {
        run_check(app, false);
    } else if log_skip {
        log::info!("app update: automatic check skipped; last check was less than 24 h ago");
    }
}

/// A click on the app update item: installs a found update, or else checks for one.
pub fn on_item_click<R: Runtime>(app: &AppHandle<R>) {
    let upd = app.state::<AppUpdater>();
    if upd.installing.load(Ordering::SeqCst) {
        log::info!("app update: the install is already running");
        return;
    }
    if upd.found_version().is_some() {
        install(app);
    } else {
        run_check(app, true);
    }
}

fn current_version<R: Runtime>(app: &AppHandle<R>) -> String {
    app.package_info().version.to_string()
}

/// Asks the endpoint for a newer version. Blocks; call it on a background thread.
fn check_now<R: Runtime>(app: &AppHandle<R>) -> Result<Option<Update>, String> {
    let hook_app = app.clone();
    let updater = app
        .updater_builder()
        .header("User-Agent", dataupdate::user_agent())
        .map_err(|e| format!("could not set the User-Agent header: {e}"))?
        .timeout(CHECK_TIMEOUT)
        // Runs just before the app exits for the installer. It replaces the plugin's default
        // hook, so it must clean up (tray icon and so on) itself.
        .on_before_exit(move || {
            log::info!("app update: installer started; the app exits now");
            log::logger().flush();
            hook_app.cleanup_before_exit();
        })
        .build()
        .map_err(|e| format!("could not set up the updater: {e}"))?;
    tauri::async_runtime::block_on(updater.check()).map_err(|e| e.to_string())
}

/// Runs a check on a background thread. `manual` checks show their result in the tray item.
/// A check never downloads or installs anything.
pub fn run_check<R: Runtime>(app: &AppHandle<R>, manual: bool) {
    let upd = app.state::<AppUpdater>();
    if upd.installing.load(Ordering::SeqCst) {
        log::info!("app update: check skipped; the install is running");
        return;
    }
    if upd.busy.swap(true, Ordering::SeqCst) {
        log::info!("app update: a check is already running");
        if manual {
            // The running check shows its result when it ends.
            upd.manual_pending.store(true, Ordering::SeqCst);
            tray::set_app_item(app, &item_text(&ItemText::Checking), true);
        }
        return;
    }
    log::info!(
        "app update: {} check started (this is {})",
        if manual { "manual" } else { "automatic" },
        current_version(app)
    );
    if manual {
        tray::set_app_item(app, &item_text(&ItemText::Checking), true);
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let upd = app.state::<AppUpdater>();
        let busy = BusyGuard(&upd.busy);
        let res = check_now(&app);
        let found_before = upd.found_version();
        let result = match res {
            Ok(Some(update)) => {
                upd.record_check();
                let v = update.version.clone();
                log::info!(
                    "app update: version {v} is available (download {}); \
                     it installs only when the user clicks the tray item",
                    update.download_url
                );
                upd.set_found(Some(update));
                CheckResult::Found(v)
            }
            Ok(None) => {
                upd.record_check();
                log::info!("app update: up to date");
                upd.set_found(None);
                CheckResult::UpToDate
            }
            Err(e) => {
                log::error!("app update: check failed: {e}");
                CheckResult::Failed
            }
        };
        let pending = upd.manual_pending.swap(false, Ordering::SeqCst);
        show_check_result(&app, &result, manual || pending, found_before.as_deref());
        drop(busy);
        // A click can come after the swap above and before busy is free. That click set the
        // item to "Checking…" and waits for this result, so show the result now. Without
        // this, the item can stay on "Checking…" until the next check.
        if upd.manual_pending.swap(false, Ordering::SeqCst) {
            show_check_result(&app, &result, true, found_before.as_deref());
        }
    });
}

/// Sets the tray item and the tooltip line after a check.
fn show_check_result<R: Runtime>(
    app: &AppHandle<R>,
    result: &CheckResult,
    show_result: bool,
    found_before: Option<&str>,
) {
    let upd = app.state::<AppUpdater>();
    // The user may have clicked "Install" while this check ran: do not change the item.
    if upd.installing.load(Ordering::SeqCst) {
        return;
    }
    if let Some(text) = item_after_check(result, show_result, found_before, &current_version(app)) {
        tray::set_app_item(app, &item_text(&text), true);
    }
    let line = upd.found_version().map(|v| tooltip_line(&v));
    tray::set_app_line(app, line.as_deref());
}

/// Downloads and installs the update the last check found. Only called when the user clicks
/// the tray item (or by the `POE2CH_DEBUG_TRAY` test hook). On success the app exits, the
/// installer runs, and the installer starts the new version.
pub fn install<R: Runtime>(app: &AppHandle<R>) {
    let upd = app.state::<AppUpdater>();
    if upd.installing.swap(true, Ordering::SeqCst) {
        log::info!("app update: the install is already running");
        return;
    }
    let found = upd.found.lock().ok().and_then(|f| f.clone());
    let Some(mut update) = found else {
        upd.installing.store(false, Ordering::SeqCst);
        log::info!("app update: nothing to install; check for app updates first");
        return;
    };
    let version = update.version.clone();
    // The check used a short time limit; the download needs more.
    update.timeout = Some(DOWNLOAD_TIMEOUT);
    log::info!(
        "app update: installing {version} from {}",
        update.download_url
    );
    panel::hide(app);
    tray::set_app_item(
        app,
        &item_text(&ItemText::Downloading(version.clone())),
        false,
    );
    let app = app.clone();
    std::thread::spawn(move || {
        let mut got: u64 = 0;
        let mut logged_mb: u64 = 0;
        let res = tauri::async_runtime::block_on(update.download_and_install(
            |chunk, total| {
                got += chunk as u64;
                let mb = got / (1024 * 1024);
                if mb > logged_mb {
                    logged_mb = mb;
                    log::debug!("app update: downloaded {got} of {total:?} bytes");
                }
            },
            || log::info!("app update: download finished; checking the signature"),
        ));
        // On Windows a successful install exits the app inside download_and_install.
        let upd = app.state::<AppUpdater>();
        match res {
            Ok(()) => {
                log::info!("app update: installer started for {version}");
            }
            Err(e) => {
                log::error!("app update: install of {version} failed: {e}");
                upd.installing.store(false, Ordering::SeqCst);
                // The update stays stored, so a click on the item tries again.
                tray::set_app_item(&app, &item_text(&ItemText::InstallFailed), true);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn item_texts() {
        assert_eq!(item_text(&ItemText::Check), "Check for app updates");
        assert_eq!(
            item_text(&ItemText::Checking),
            "Checking for app updates\u{2026}"
        );
        assert_eq!(
            item_text(&ItemText::UpToDate("0.4.0".into())),
            "App is up to date (0.4.0)"
        );
        assert_eq!(
            item_text(&ItemText::CheckFailed),
            "App update check failed \u{2014} see log"
        );
        assert_eq!(
            item_text(&ItemText::Install("0.4.1".into())),
            "Install update 0.4.1 (restarts app)"
        );
        assert_eq!(
            item_text(&ItemText::Downloading("0.4.1".into())),
            "Downloading update 0.4.1\u{2026}"
        );
        assert_eq!(
            item_text(&ItemText::InstallFailed),
            "App update failed \u{2014} see log"
        );
        assert_eq!(tooltip_line("0.4.1"), "App update 0.4.1 available");
    }

    #[test]
    fn item_after_a_check() {
        let found = CheckResult::Found("0.4.1".into());
        let install = Some(ItemText::Install("0.4.1".into()));
        // Found: always offer the install, manual or not.
        assert_eq!(item_after_check(&found, false, None, "0.4.0"), install);
        assert_eq!(
            item_after_check(&found, true, Some("0.4.0"), "0.4.0"),
            install
        );
        // A newer find replaces an older one.
        assert_eq!(
            item_after_check(
                &CheckResult::Found("0.5.0".into()),
                false,
                Some("0.4.1"),
                "0.4.0"
            ),
            Some(ItemText::Install("0.5.0".into()))
        );
        // Up to date: the manual check says so; the automatic one shows the plain item.
        assert_eq!(
            item_after_check(&CheckResult::UpToDate, true, None, "0.4.0"),
            Some(ItemText::UpToDate("0.4.0".into()))
        );
        assert_eq!(
            item_after_check(&CheckResult::UpToDate, false, Some("0.4.1"), "0.4.0"),
            Some(ItemText::Check)
        );
        // Failed: keep an update found earlier; else only a manual check says it failed.
        assert_eq!(
            item_after_check(&CheckResult::Failed, true, Some("0.4.1"), "0.4.0"),
            install
        );
        assert_eq!(
            item_after_check(&CheckResult::Failed, true, None, "0.4.0"),
            Some(ItemText::CheckFailed)
        );
        assert_eq!(
            item_after_check(&CheckResult::Failed, false, None, "0.4.0"),
            None
        );
    }

    #[test]
    fn state_file_round_trip() {
        let dir = std::env::temp_dir().join(format!("poe2ch-au-state-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join(STATE_FILE);
        // Missing or bad file: no last check, so the first automatic check runs.
        assert_eq!(read_state(&path), CheckState::default());
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(&path, "not json").unwrap();
        assert_eq!(read_state(&path), CheckState::default());

        let upd = AppUpdater::new(&dir, true);
        assert_eq!(*upd.last_check_unix.lock().unwrap(), None);
        upd.record_check();
        let saved = read_state(&path);
        let unix = saved.last_check_unix.unwrap();
        assert_eq!(saved.last_check, Some(dataupdate::iso_utc(unix)));
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("lastCheckUnix"), "{text}");
        // A new start reads it, and the next automatic check is not due yet.
        let upd = AppUpdater::new(&dir, false);
        assert!(!upd.auto);
        let last = *upd.last_check_unix.lock().unwrap();
        assert_eq!(last, Some(unix));
        assert!(!dataupdate::auto_check_due(last, unix + 60));
        assert!(dataupdate::auto_check_due(last, unix + 24 * 60 * 60));
        assert_eq!(upd.found_version(), None);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
