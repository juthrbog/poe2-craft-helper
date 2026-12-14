//! Tray icon with the menu: Show from clipboard, Open settings file, a data status line
//! (disabled), Check for data updates, Use bundled data, Quit.

use std::path::PathBuf;
use std::sync::Mutex;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager, Runtime};

use crate::dataupdate;
use crate::panel::{self, Trigger};

const TRAY_ID: &str = "main";
const MENU_SHOW: &str = "show-from-clipboard";
const MENU_SETTINGS: &str = "open-settings";
const MENU_DATA_STATUS: &str = "data-status";
const MENU_CHECK_DATA: &str = "check-data";
const MENU_BUNDLED_DATA: &str = "use-bundled-data";
const MENU_QUIT: &str = "quit";

/// The data status menu line, and the texts the tooltip is made from.
struct TrayState<R: Runtime> {
    data_item: MenuItem<R>,
    /// (hotkey, data line)
    texts: Mutex<(Option<String>, String)>,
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
    let quit = MenuItem::with_id(app, MENU_QUIT, "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &show, &settings, &sep1, &data_item, &check, &bundled, &sep2, &quit,
        ],
    )?;

    app.manage(TrayState {
        data_item,
        texts: Mutex::new((hotkey.map(str::to_string), data_line.clone())),
    });

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip(tooltip_with_data(hotkey, &data_line))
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
        MENU_QUIT => app.exit(0),
        other => log::debug!("unknown tray menu item {other}"),
    }
}

/// Parses the `POE2CH_DEBUG_TRAY` value: `id@seconds` items split by commas, for example
/// `check-data@5,use-bundled@15`. Only the data menu items are allowed (no Quit, no Notepad).
pub fn parse_debug_actions(value: &str) -> Vec<(String, u64)> {
    value
        .split(',')
        .filter_map(|item| {
            let (id, secs) = item.trim().split_once('@')?;
            let id = id.trim();
            if id != MENU_CHECK_DATA && id != MENU_BUNDLED_DATA {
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
            t.1 = line.to_string();
            tooltip_with_data(t.0.as_deref(), line)
        }
        Err(_) => return,
    };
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
                "check-data@5, use-bundled-data@15,quit@1,show-from-clipboard@2,bad"
            ),
            vec![
                ("check-data".to_string(), 5),
                ("use-bundled-data".to_string(), 15)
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
}
