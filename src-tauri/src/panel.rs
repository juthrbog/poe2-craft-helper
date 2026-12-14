//! Gets item text, sends it to the web UI and shows or hides the panel.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Runtime};

use crate::hotkey::{EscapeControl, EscapeWanted};
use crate::{clipboard, game, window};

pub const ITEM_TEXT_EVENT: &str = "item-text";

/// Where the item text came from. Serialized as "hotkey", "clipboard" or "debug-file".
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Source {
    Hotkey,
    Clipboard,
    DebugFile,
}

/// Payload of the "item-text" event.
/// `text` is empty if no item text was found; the UI then shows a short help message.
/// `hotkey` is extra information for that message (the UI may ignore it).
#[derive(Debug, Clone, Serialize)]
pub struct ItemTextPayload {
    pub text: String,
    pub source: Source,
    pub hotkey: String,
}

/// Shared app state.
pub struct AppState {
    /// The hotkey that is registered now (for the tray tooltip and the UI message).
    pub hotkey: Mutex<String>,
    /// True while a copy is running, so a held-down hotkey does not start more copies.
    busy: AtomicBool,
    /// Owns the Escape shortcut while the panel is visible.
    escape: EscapeControl,
    /// Where the panel was last shown (physical x, y, w, h). `resize_panel` keeps x, y, w
    /// and never goes taller than h.
    panel_rect: Mutex<Option<(i32, i32, i32, i32)>>,
}

impl AppState {
    pub fn new(hotkey: String, escape: EscapeControl) -> Self {
        AppState {
            hotkey: Mutex::new(hotkey),
            busy: AtomicBool::new(false),
            escape,
            panel_rect: Mutex::new(None),
        }
    }

    pub fn hotkey(&self) -> String {
        self.hotkey.lock().map(|h| h.clone()).unwrap_or_default()
    }
}

/// What a trigger does to get the text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Trigger {
    /// Main hotkey: copy from the game if it is in front, else read the clipboard.
    Hotkey,
    /// Tray menu: read the clipboard only, never send keys.
    ClipboardOnly,
}

/// Runs a trigger on a worker thread (the copy waits up to 600 ms).
pub fn trigger<R: Runtime>(app: &AppHandle<R>, trigger: Trigger) {
    let state = app.state::<AppState>();
    if state.busy.swap(true, Ordering::SeqCst) {
        log::debug!("trigger ignored: a copy is still running");
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let (text, source) = match trigger {
            Trigger::Hotkey if game::foreground_is_game() => {
                (clipboard::copy_item_from_game(), Source::Hotkey)
            }
            _ => (clipboard::read_text(), Source::Clipboard),
        };
        // Sent even when it is not item text: the UI shows the error message then.
        let text = text.unwrap_or_default();
        log::info!(
            "text from {source:?}: {} chars, item text: {}",
            text.len(),
            clipboard::is_item_text(&text)
        );
        let rect = window::rect_near_cursor(&app);
        deliver(&app, text, source, rect);
        app.state::<AppState>().busy.store(false, Ordering::SeqCst);
    });
}

/// Emits the text to the panel and shows the panel at `rect` (physical x, y, w, h).
pub fn deliver<R: Runtime>(
    app: &AppHandle<R>,
    text: String,
    source: Source,
    rect: (i32, i32, i32, i32),
) {
    let payload = ItemTextPayload {
        text,
        source,
        hotkey: app.state::<AppState>().hotkey(),
    };
    if let Err(e) = app.emit_to(window::PANEL_LABEL, ITEM_TEXT_EVENT, payload) {
        log::error!("emit {ITEM_TEXT_EVENT} failed: {e}");
    }
    show(app, rect);
}

/// Shows the panel without focus and turns on the Escape shortcut.
///
/// The Escape request is queued before the window is shown, so a hide (which can only come
/// after the window is visible) is always handled after it.
pub fn show<R: Runtime>(app: &AppHandle<R>, rect: (i32, i32, i32, i32)) {
    let state = app.state::<AppState>();
    if let Ok(mut r) = state.panel_rect.lock() {
        *r = Some(rect);
    }
    state.escape.set(EscapeWanted::On);
    let handle = app.clone();
    let res = app.run_on_main_thread(move || {
        if let Some(win) = window::panel(&handle) {
            window::show_at(&win, rect);
        }
    });
    if let Err(e) = res {
        log::error!("show panel failed: {e}");
    }
}

/// Hides the panel and turns off the Escape shortcut so Esc works in the game again.
pub fn hide<R: Runtime>(app: &AppHandle<R>) {
    log::debug!("hide panel");
    let handle = app.clone();
    let res = app.run_on_main_thread(move || {
        if let Some(win) = window::panel(&handle) {
            window::hide(&win);
        }
    });
    if let Err(e) = res {
        log::error!("hide panel failed: {e}");
    }
    app.state::<AppState>().escape.set(EscapeWanted::Off);
}

/// Makes the panel window as tall as its content (`css_height` in CSS pixels), so the empty,
/// see-through part below a short panel does not take the game's mouse clicks.
/// Keeps the position and width from the last show and never goes taller than then.
pub fn resize<R: Runtime>(app: &AppHandle<R>, css_height: f64) {
    let Some(rect) = app
        .state::<AppState>()
        .panel_rect
        .lock()
        .ok()
        .and_then(|r| *r)
    else {
        return;
    };
    let handle = app.clone();
    let res = app.run_on_main_thread(move || {
        if let Some(win) = window::panel(&handle) {
            let scale = win.scale_factor().unwrap_or(1.0);
            let h = window::fit_height(css_height, scale, rect.3);
            window::set_rect(&win, (rect.0, rect.1, rect.2, h));
        }
    });
    if let Err(e) = res {
        log::error!("resize panel failed: {e}");
    }
}

/// Debug hook: reads the file named by POE2CH_DEBUG_ITEM_FILE and shows it at a fixed position.
pub fn deliver_debug_file<R: Runtime>(app: &AppHandle<R>, path: &str) {
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(e) => {
            log::error!("debug item file {path}: {e}");
            String::new()
        }
    };
    log::info!("debug item file {path}: {} chars", text.len());
    let rect = window::debug_rect(app);
    deliver(app, text, Source::DebugFile, rect);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn payload_matches_event_contract() {
        let p = ItemTextPayload {
            text: "Item Class: Belts".into(),
            source: Source::DebugFile,
            hotkey: "Alt+D".into(),
        };
        let v = serde_json::to_value(p).unwrap();
        assert_eq!(v["text"], "Item Class: Belts");
        assert_eq!(v["source"], "debug-file");
        assert_eq!(serde_json::to_value(Source::Hotkey).unwrap(), "hotkey");
        assert_eq!(
            serde_json::to_value(Source::Clipboard).unwrap(),
            "clipboard"
        );
    }
}
