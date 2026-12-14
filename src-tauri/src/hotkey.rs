//! Global shortcuts: the main hotkey (default Alt+D) and Escape while the panel is visible.

use std::sync::mpsc::{self, Sender};
use std::sync::Mutex;

use tauri::{AppHandle, Runtime};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

use crate::panel::{self, Trigger};
use crate::settings::DEFAULT_HOTKEY;

pub const ESCAPE: &str = "Escape";

/// Registers the main hotkey. If `wanted` cannot be registered (bad name or
/// taken by another program), tries the default. Returns the hotkey in use, if any.
pub fn register_main<R: Runtime>(app: &AppHandle<R>, wanted: &str) -> Option<String> {
    let mut candidates = vec![wanted.to_string()];
    if wanted != DEFAULT_HOTKEY {
        candidates.push(DEFAULT_HOTKEY.to_string());
    }
    for hk in candidates {
        let res = app
            .global_shortcut()
            .on_shortcut(hk.as_str(), |app, _shortcut, event| {
                if event.state == ShortcutState::Pressed {
                    panel::trigger(app, Trigger::Hotkey);
                }
            });
        match res {
            Ok(()) => {
                log::info!("hotkey registered: {hk}");
                return Some(hk);
            }
            Err(e) => log::error!("could not register hotkey {hk}: {e}"),
        }
    }
    None
}

/// What the Escape worker should do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EscapeWanted {
    On,
    Off,
}

/// Decides what to do for one request. `owned` is true while we hold the Escape shortcut.
/// Returns Some(true) to register, Some(false) to unregister, None to do nothing.
pub fn escape_action(owned: bool, wanted: EscapeWanted) -> Option<bool> {
    match (owned, wanted) {
        (false, EscapeWanted::On) => Some(true),
        (true, EscapeWanted::Off) => Some(false),
        _ => None,
    }
}

/// Sends On/Off requests to one worker thread that owns the Escape shortcut.
///
/// One thread handles the requests in order, so a quick show + hide can never leave
/// Escape registered while the panel is hidden. The worker keeps its own "owned" flag
/// and never unregisters a shortcut it did not register.
pub struct EscapeControl {
    tx: Mutex<Sender<EscapeWanted>>,
}

impl EscapeControl {
    pub fn start<R: Runtime>(app: &AppHandle<R>) -> Self {
        let (tx, rx) = mpsc::channel::<EscapeWanted>();
        let app = app.clone();
        std::thread::spawn(move || {
            let mut owned = false;
            while let Ok(mut wanted) = rx.recv() {
                // Only the newest request matters.
                while let Ok(next) = rx.try_recv() {
                    wanted = next;
                }
                match escape_action(owned, wanted) {
                    Some(true) => {
                        let res = app.global_shortcut().on_shortcut(ESCAPE, |app, _s, event| {
                            if event.state == ShortcutState::Pressed {
                                log::debug!("Escape pressed");
                                panel::hide(app);
                            }
                        });
                        match res {
                            Ok(()) => owned = true,
                            Err(e) => log::warn!("could not register Escape: {e}"),
                        }
                    }
                    Some(false) => {
                        if let Err(e) = app.global_shortcut().unregister(ESCAPE) {
                            log::warn!("could not unregister Escape: {e}");
                        }
                        owned = false;
                    }
                    None => {}
                }
            }
        });
        EscapeControl { tx: Mutex::new(tx) }
    }

    pub fn set(&self, wanted: EscapeWanted) {
        if let Ok(tx) = self.tx.lock() {
            let _ = tx.send(wanted);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escape_actions() {
        assert_eq!(escape_action(false, EscapeWanted::On), Some(true));
        assert_eq!(escape_action(true, EscapeWanted::On), None);
        assert_eq!(escape_action(true, EscapeWanted::Off), Some(false));
        // Not ours: never unregister (it could be someone else's shortcut).
        assert_eq!(escape_action(false, EscapeWanted::Off), None);
    }
}
