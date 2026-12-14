//! Tray icon with the menu: Show from clipboard, Open settings file, a data status line
//! (disabled), Check for data updates, Use bundled data, the app update item, Quit.
//!
//! The app update item has one id. Its text says what a click does: "Check for app updates",
//! or "Install update X.Y.Z (restarts app)" after a check found a new version.

use std::path::PathBuf;
use std::sync::Mutex;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager, Runtime};

use crate::panel::{self, Trigger};
use crate::{appupdate, dataupdate};

const TRAY_ID: &str = "main";
const MENU_SHOW: &str = "show-from-clipboard";
const MENU_SETTINGS: &str = "open-settings";
const MENU_DATA_STATUS: &str = "data-status";
const MENU_CHECK_DATA: &str = "check-data";
const MENU_BUNDLED_DATA: &str = "use-bundled-data";
const MENU_APP_UPDATE: &str = "app-update";
/// Not menu ids: actions for the `POE2CH_DEBUG_TRAY` test hook only.
pub const DEBUG_CHECK_APP: &str = "check-app";
pub const DEBUG_INSTALL_APP: &str = "install-app";
const MENU_QUIT: &str = "quit";
/// Windows shows at most 127 UTF-16 units of a tray tooltip (szTip is 128 with the NUL).
pub const MAX_TOOLTIP: usize = 127;

/// The menu items whose text changes, and the texts the tooltip is made from.
struct TrayState<R: Runtime> {
    data_item: MenuItem<R>,
    app_item: MenuItem<R>,
    texts: Mutex<TipTexts>,
}

struct TipTexts {
    hotkey: Option<String>,
    data_line: String,
    /// "App update X.Y.Z available", or None.
    app_line: Option<String>,
}

pub fn tooltip(hotkey: Option<&str>) -> String {
    match hotkey {
        Some(hk) => format!("PoE2 Craft Helper ({hk})"),
        None => "PoE2 Craft Helper (no hotkey)".to_string(),
    }
}

/// Tooltip with the data status as a second line.
pub fn tooltip_with_data(hotkey: Option<&str>, data_line: &str) -> String {
    format!("{}\n{data_line}", tooltip(hotkey))
}

/// The full tooltip: hotkey, data line, and the app update line if there is one.
/// Cut to `MAX_TOOLTIP` UTF-16 units, so Windows shows it and does not fail to set it.
pub fn full_tooltip(hotkey: Option<&str>, data_line: &str, app_line: Option<&str>) -> String {
    let mut tip = tooltip_with_data(hotkey, data_line);
    if let Some(line) = app_line {
        tip.push('\n');
        tip.push_str(line);
    }
    clamp_tooltip(&tip)
}

/// Cuts `text` to at most `MAX_TOOLTIP` UTF-16 units (never in the middle of a character).
pub fn clamp_tooltip(text: &str) -> String {
    let mut units = 0;
    let mut out = String::new();
    for c in text.chars() {
        units += c.len_utf16();
        if units > MAX_TOOLTIP {
            break;
        }
        out.push(c);
    }
    out
}

pub fn create<R: Runtime>(
    app: &AppHandle<R>,
    hotkey: Option<&str>,
    settings_file: PathBuf,
    data_line: String,
) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, MENU_SHOW, "Show from clipboard", true, None::<&str>)?;
    let settings = MenuItem::with_id(app, MENU_SETTINGS, "Open settings file", true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let data_item = MenuItem::with_id(app, MENU_DATA_STATUS, &data_line, false, None::<&str>)?;
    let check = MenuItem::with_id(
        app,
        MENU_CHECK_DATA,
        "Check for data updates",
        true,
        None::<&str>,
    )?;
    let bundled = MenuItem::with_id(
        app,
        MENU_BUNDLED_DATA,
        "Use bundled data",
        true,
        None::<&str>,
    )?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let app_item = MenuItem::with_id(
        app,
        MENU_APP_UPDATE,
        appupdate::item_text(&appupdate::ItemText::Check),
        true,
        None::<&str>,
    )?;
    let sep3 = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, MENU_QUIT, "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &show, &settings, &sep1, &data_item, &check, &bundled, &sep2, &app_item, &sep3, &quit,
        ],
    )?;

    app.manage(TrayState {
        data_item,
        app_item,
        texts: Mutex::new(TipTexts {
            hotkey: hotkey.map(str::to_string),
            data_line: data_line.clone(),
            app_line: None,
        }),
    });

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip(full_tooltip(hotkey, &data_line, None))
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(move |app, event| handle_menu(app, event.id().as_ref(), &settings_file));
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

/// Runs one tray menu action. Also used by the `POE2CH_DEBUG_TRAY` test hook.
pub fn handle_menu<R: Runtime>(app: &AppHandle<R>, id: &str, settings_file: &PathBuf) {
    log::info!("tray menu: {id}");
    match id {
        MENU_SHOW => panel::trigger(app, Trigger::ClipboardOnly),
        MENU_SETTINGS => open_settings(settings_file),
        MENU_CHECK_DATA => dataupdate::run_check(app, true),
        MENU_BUNDLED_DATA => dataupdate::use_bundled(app),
        MENU_APP_UPDATE => appupdate::on_item_click(app),
        DEBUG_CHECK_APP => appupdate::run_check(app, true),
        DEBUG_INSTALL_APP => appupdate::install(app),
        MENU_QUIT => app.exit(0),
        other => log::debug!("unknown tray menu item {other}"),
    }
}

/// Parses the `POE2CH_DEBUG_TRAY` value: `id@seconds` items split by commas, for example
/// `check-data@5,use-bundled-data@15,check-app@20,install-app@60`. Only the data and app
/// update actions are allowed (no Quit, no Notepad).
pub fn parse_debug_actions(value: &str) -> Vec<(String, u64)> {
    const ALLOWED: [&str; 4] = [
        MENU_CHECK_DATA,
        MENU_BUNDLED_DATA,
        DEBUG_CHECK_APP,
        DEBUG_INSTALL_APP,
    ];
    value
        .split(',')
        .filter_map(|item| {
            let (id, secs) = item.trim().split_once('@')?;
            let id = id.trim();
            if !ALLOWED.contains(&id) {
                return None;
            }
            Some((id.to_string(), secs.trim().parse().ok()?))
        })
        .collect()
}

/// Sets the data status menu line and the tooltip. Safe to call from any thread.
pub fn set_data_line<R: Runtime>(app: &AppHandle<R>, line: &str) {
    log::info!("tray data line: {line}");
    let Some(state) = app.try_state::<TrayState<R>>() else {
        return;
    };
    if let Err(e) = state.data_item.set_text(line) {
        log::warn!("could not set the tray data line: {e}");
    }
    let tip = match state.texts.lock() {
        Ok(mut t) => {
            t.data_line = line.to_string();
            full_tooltip(t.hotkey.as_deref(), &t.data_line, t.app_line.as_deref())
        }
        Err(_) => return,
    };
    set_tooltip(app, tip);
}

/// Sets the text of the app update item and whether it can be clicked.
/// Safe to call from any thread.
pub fn set_app_item<R: Runtime>(app: &AppHandle<R>, text: &str, enabled: bool) {
    log::info!("tray app update item: {text}");
    let Some(state) = app.try_state::<TrayState<R>>() else {
        return;
    };
    if let Err(e) = state.app_item.set_text(text) {
        log::warn!("could not set the tray app update item: {e}");
    }
    if let Err(e) = state.app_item.set_enabled(enabled) {
        log::warn!("could not enable or disable the tray app update item: {e}");
    }
}

/// Sets or removes the app update line of the tooltip. Safe to call from any thread.
pub fn set_app_line<R: Runtime>(app: &AppHandle<R>, line: Option<&str>) {
    let Some(state) = app.try_state::<TrayState<R>>() else {
        return;
    };
    let tip = match state.texts.lock() {
        Ok(mut t) => {
            if t.app_line.as_deref() == line {
                return;
            }
            t.app_line = line.map(str::to_string);
            log::info!("tray tooltip app line: {}", line.unwrap_or("(none)"));
            full_tooltip(t.hotkey.as_deref(), &t.data_line, t.app_line.as_deref())
        }
        Err(_) => return,
    };
    set_tooltip(app, tip);
}

fn set_tooltip<R: Runtime>(app: &AppHandle<R>, tip: String) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        if let Err(e) = tray.set_tooltip(Some(tip)) {
            log::warn!("could not set the tray tooltip: {e}");
        }
    }
}

/// Opens settings.json in Notepad (always present on Windows, and the file is tiny).
fn open_settings(path: &PathBuf) {
    let res = std::process::Command::new("notepad.exe").arg(path).spawn();
    if let Err(e) = res {
        log::error!("could not open {}: {e}", path.display());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tooltip_shows_hotkey() {
        assert_eq!(tooltip(Some("Alt+D")), "PoE2 Craft Helper (Alt+D)");
        assert_eq!(
            tooltip(Some("Ctrl+Shift+F")),
            "PoE2 Craft Helper (Ctrl+Shift+F)"
        );
        assert_eq!(tooltip(None), "PoE2 Craft Helper (no hotkey)");
    }

    #[test]
    fn debug_actions_allow_only_data_items() {
        assert_eq!(
            parse_debug_actions(
                "check-data@5, use-bundled-data@15,quit@1,show-from-clipboard@2,bad,\
                 check-app@20,install-app@60,app-update@3,open-settings@4"
            ),
            vec![
                ("check-data".to_string(), 5),
                ("use-bundled-data".to_string(), 15),
                ("check-app".to_string(), 20),
                ("install-app".to_string(), 60),
            ]
        );
        assert_eq!(
            parse_debug_actions("use-bundled-data@15,check-data@x"),
            vec![("use-bundled-data".to_string(), 15)]
        );
        assert!(parse_debug_actions("").is_empty());
    }

    #[test]
    fn tooltip_shows_data_line() {
        assert_eq!(
            tooltip_with_data(Some("Alt+D"), "Data: 2026-12-13 (bundled)"),
            "PoE2 Craft Helper (Alt+D)\nData: 2026-12-13 (bundled)"
        );
    }

    fn utf16_len(s: &str) -> usize {
        s.encode_utf16().count()
    }

    #[test]
    fn tooltip_adds_app_line() {
        assert_eq!(
            full_tooltip(
                Some("Alt+D"),
                "Data: 2026-12-13 (bundled)",
                Some(&appupdate::tooltip_line("0.4.1"))
            ),
            "PoE2 Craft Helper (Alt+D)\nData: 2026-12-13 (bundled)\nApp update 0.4.1 available"
        );
        assert_eq!(
            full_tooltip(Some("Alt+D"), "Data: 2026-12-13 (bundled)", None),
            "PoE2 Craft Helper (Alt+D)\nData: 2026-12-13 (bundled)"
        );
    }

    #[test]
    fn tooltip_fits_windows_limit() {
        // The longest texts the app can show today.
        let hotkey = "Ctrl+Shift+Alt+Super+NumpadMultiply";
        let data_lines = [
            dataupdate::status_line(&dataupdate::Line::NeedsNewerApp),
            dataupdate::status_line(&dataupdate::Line::Failed),
            "Could not delete downloaded data \u{2014} see log".to_string(),
            "A data check is running \u{2014} try again soon".to_string(),
            dataupdate::status_line(&dataupdate::Line::Checking),
        ];
        let app_line = appupdate::tooltip_line("10.20.30");
        for data_line in &data_lines {
            let tip = full_tooltip(Some(hotkey), data_line, Some(&app_line));
            assert!(utf16_len(&tip) <= MAX_TOOLTIP, "{} {tip}", utf16_len(&tip));
            // Usual hotkey: nothing is cut.
            let tip = full_tooltip(Some("Alt+D"), data_line, Some(&app_line));
            assert!(tip.ends_with(&app_line), "{tip}");
            assert!(utf16_len(&tip) <= MAX_TOOLTIP, "{tip}");
        }
        // A very long text is cut, never in the middle of a character.
        let long = "\u{2014}".repeat(200);
        let tip = full_tooltip(None, &long, Some(&app_line));
        assert_eq!(utf16_len(&tip), MAX_TOOLTIP);
        let emoji = "\u{1F600}".repeat(100);
        assert!(utf16_len(&clamp_tooltip(&emoji)) <= MAX_TOOLTIP);
        assert_eq!(clamp_tooltip("short"), "short");
    }
}
