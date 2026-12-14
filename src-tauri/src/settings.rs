//! User settings stored as `settings.json` in the app config directory.
//!
//! File format: `{ "hotkey": "Alt+D", "autoUpdateData": true, "checkAppUpdates": true }`.
//! An optional `"dataManifestUrl"` changes where data updates come from (for tests).
//! If the file is missing, we create it with the defaults. If a value is not valid,
//! we use the default and log it. Missing keys use the defaults.
//!
//! We never write `dataManifestUrl` when it has the default value. Then a later app
//! version can change the default, and old settings files do not keep the old address.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut};

use crate::dataupdate;

pub const DEFAULT_HOTKEY: &str = "Alt+D";
pub const SETTINGS_FILE: &str = "settings.json";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Settings {
    #[serde(default = "default_hotkey")]
    pub hotkey: String,
    /// Check for newer mod data once a day at start, and use it.
    #[serde(rename = "autoUpdateData", default = "default_true")]
    pub auto_update_data: bool,
    /// Check for a new app version once a day. The app never installs it without a click.
    #[serde(rename = "checkAppUpdates", default = "default_true")]
    pub check_app_updates: bool,
    /// Where the data manifest is (https, or http to 127.0.0.1/localhost for tests).
    #[serde(
        rename = "dataManifestUrl",
        default = "default_manifest_url",
        skip_serializing_if = "is_default_manifest_url"
    )]
    pub data_manifest_url: String,
}

fn default_hotkey() -> String {
    DEFAULT_HOTKEY.to_string()
}

fn default_true() -> bool {
    true
}

fn default_manifest_url() -> String {
    dataupdate::DEFAULT_MANIFEST_URL.to_string()
}

fn is_default_manifest_url(url: &str) -> bool {
    url == dataupdate::DEFAULT_MANIFEST_URL
}

/// Keys that we add to an old settings file when they are missing (with their defaults).
/// `dataManifestUrl` is not here on purpose: see the module comment.
const WRITTEN_KEYS: [&str; 3] = ["hotkey", "autoUpdateData", "checkAppUpdates"];

impl Default for Settings {
    fn default() -> Self {
        Settings {
            hotkey: default_hotkey(),
            auto_update_data: true,
            check_app_updates: true,
            data_manifest_url: default_manifest_url(),
        }
    }
}

/// Result of reading settings: the values to use plus warnings to log.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Loaded {
    pub settings: Settings,
    pub warnings: Vec<String>,
}

/// Checks a hotkey string. Err says why it cannot be used.
///
/// Rejected besides strings that do not parse:
/// - Escape: the app uses it to close the panel.
/// - Ctrl+C with any other modifiers: the app sends Ctrl+C to the game, and a global hotkey
///   would swallow it (and Ctrl+C would stop working in every program).
/// - A key with no modifier or only Shift: it would block normal typing and game keys.
pub fn check_hotkey(hotkey: &str) -> Result<(), String> {
    let hotkey = hotkey.trim();
    if hotkey.is_empty() {
        return Err("it is empty".into());
    }
    let sc: Shortcut = hotkey
        .parse()
        .map_err(|e| format!("it is not a valid shortcut ({e})"))?;
    if sc.key == Code::Escape {
        return Err("Escape closes the panel".into());
    }
    if sc.key == Code::KeyC && sc.mods.contains(Modifiers::CONTROL) {
        return Err("the app sends Ctrl+C to the game".into());
    }
    let mods = sc.mods.difference(Modifiers::SHIFT);
    if mods.is_empty() {
        return Err("it needs Ctrl, Alt or Win".into());
    }
    Ok(())
}

/// Returns true if `hotkey` can be used as the main hotkey.
#[cfg(test)]
pub fn is_valid_hotkey(hotkey: &str) -> bool {
    check_hotkey(hotkey).is_ok()
}

/// Parses the settings file text. Never fails: bad JSON or a bad hotkey
/// falls back to the default value and adds a warning.
pub fn parse_settings(json: &str) -> Loaded {
    let mut warnings = Vec::new();
    let mut settings = match serde_json::from_str::<Settings>(json) {
        Ok(s) => s,
        Err(e) => {
            warnings.push(format!("settings.json is not valid ({e}); using defaults"));
            Settings::default()
        }
    };
    settings.hotkey = settings.hotkey.trim().to_string();
    if let Err(why) = check_hotkey(&settings.hotkey) {
        warnings.push(format!(
            "hotkey {:?} cannot be used: {why}; using {DEFAULT_HOTKEY}",
            settings.hotkey
        ));
        settings.hotkey = default_hotkey();
    }
    settings.data_manifest_url = settings.data_manifest_url.trim().to_string();
    if let Err(why) = dataupdate::check_url(&settings.data_manifest_url) {
        warnings.push(format!(
            "dataManifestUrl cannot be used: {why}; using {}",
            dataupdate::DEFAULT_MANIFEST_URL
        ));
        settings.data_manifest_url = default_manifest_url();
    }
    Loaded { settings, warnings }
}

pub fn settings_path(config_dir: &Path) -> PathBuf {
    config_dir.join(SETTINGS_FILE)
}

/// Reads `settings.json` from `config_dir`. Creates the file with defaults if it is missing.
pub fn load_or_create(config_dir: &Path) -> Loaded {
    let path = settings_path(config_dir);
    match std::fs::read_to_string(&path) {
        Ok(text) => {
            let mut loaded = parse_settings(&text);
            if loaded.warnings.is_empty() {
                if let Some(new_text) = add_missing_keys(&text, &loaded.settings) {
                    // Add the new keys so the user can see them in "Open settings file".
                    if let Err(e) = std::fs::write(&path, new_text) {
                        loaded
                            .warnings
                            .push(format!("could not update {}: {e}", path.display()));
                    }
                }
            }
            loaded
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let settings = Settings::default();
            let mut warnings = Vec::new();
            if let Err(e) = write_settings(&path, &settings) {
                warnings.push(format!("could not create {}: {e}", path.display()));
            }
            Loaded { settings, warnings }
        }
        Err(e) => Loaded {
            settings: Settings::default(),
            warnings: vec![format!(
                "could not read {}: {e}; using defaults",
                path.display()
            )],
        },
    }
}

/// If the settings text is a JSON object without one of `WRITTEN_KEYS`, returns the new
/// text with those keys added (values from `settings`). Keys we do not know are kept.
/// None if nothing is missing (then we do not touch the file).
fn add_missing_keys(text: &str, settings: &Settings) -> Option<String> {
    let serde_json::Value::Object(mut map) = serde_json::from_str(text).ok()? else {
        return None;
    };
    let serde_json::Value::Object(values) = serde_json::to_value(settings).ok()? else {
        return None;
    };
    let mut changed = false;
    for key in WRITTEN_KEYS {
        if !map.contains_key(key) {
            if let Some(v) = values.get(key) {
                map.insert(key.to_string(), v.clone());
                changed = true;
            }
        }
    }
    if !changed {
        return None;
    }
    serde_json::to_string_pretty(&serde_json::Value::Object(map))
        .ok()
        .map(|t| t + "\n")
}

pub fn write_settings(path: &Path, settings: &Settings) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let text = serde_json::to_string_pretty(settings).map_err(std::io::Error::other)?;
    std::fs::write(path, text + "\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_hotkey_is_valid() {
        assert!(is_valid_hotkey(DEFAULT_HOTKEY));
    }

    #[test]
    fn parses_custom_hotkey() {
        let l = parse_settings(r#"{ "hotkey": "Ctrl+Shift+F" }"#);
        assert_eq!(l.settings.hotkey, "Ctrl+Shift+F");
        assert!(l.warnings.is_empty());
    }

    #[test]
    fn trims_hotkey() {
        let l = parse_settings(r#"{ "hotkey": "  Alt+Q " }"#);
        assert_eq!(l.settings.hotkey, "Alt+Q");
        assert!(l.warnings.is_empty());
    }

    #[test]
    fn missing_field_uses_default() {
        let l = parse_settings("{}");
        assert_eq!(l.settings.hotkey, DEFAULT_HOTKEY);
        assert!(l.warnings.is_empty());
    }

    #[test]
    fn invalid_hotkey_falls_back() {
        for bad in [
            r#"{ "hotkey": "Alt+NotAKey" }"#,
            r#"{ "hotkey": "" }"#,
            r#"{ "hotkey": "Ctrl+" }"#,
        ] {
            let l = parse_settings(bad);
            assert_eq!(l.settings.hotkey, DEFAULT_HOTKEY, "input {bad}");
            assert_eq!(l.warnings.len(), 1, "input {bad}");
        }
    }

    #[test]
    fn clashing_hotkeys_fall_back() {
        for bad in [
            "Escape",
            "Esc",
            "Shift+Escape",
            "Alt+Escape",
            "Ctrl+C",
            "Control+C",
            "Ctrl+Alt+C",
            "CommandOrControl+Shift+C",
            "D",
            "Shift+D",
            "F5",
        ] {
            let l = parse_settings(&format!(r#"{{ "hotkey": "{bad}" }}"#));
            assert_eq!(l.settings.hotkey, DEFAULT_HOTKEY, "input {bad}");
            assert_eq!(l.warnings.len(), 1, "input {bad}");
        }
    }

    #[test]
    fn modified_keys_are_fine() {
        for good in ["Alt+C", "Ctrl+Shift+D", "Ctrl+F5", "Super+D", "Alt+Shift+D"] {
            assert!(is_valid_hotkey(good), "{good}");
        }
    }

    #[test]
    fn data_update_defaults() {
        let l = parse_settings(r#"{ "hotkey": "Alt+D" }"#);
        assert!(l.settings.auto_update_data);
        assert!(l.settings.check_app_updates);
        assert_eq!(
            l.settings.data_manifest_url,
            dataupdate::DEFAULT_MANIFEST_URL
        );
        assert!(l.warnings.is_empty());
    }

    #[test]
    fn data_update_custom_values() {
        let l = parse_settings(
            r#"{ "autoUpdateData": false, "dataManifestUrl": " http://127.0.0.1:8123/manifest.json " }"#,
        );
        assert!(!l.settings.auto_update_data);
        assert_eq!(
            l.settings.data_manifest_url,
            "http://127.0.0.1:8123/manifest.json"
        );
        assert!(l.warnings.is_empty());
    }

    #[test]
    fn app_update_check_can_be_turned_off() {
        let l = parse_settings(r#"{ "checkAppUpdates": false }"#);
        assert!(!l.settings.check_app_updates);
        assert!(l.settings.auto_update_data);
        assert!(l.warnings.is_empty());
        // A file from 0.3.0 gets the new key added, and an existing false is kept.
        let old = r#"{ "hotkey": "Alt+D", "autoUpdateData": false }"#;
        let new_text = add_missing_keys(old, &parse_settings(old).settings).unwrap();
        let v: serde_json::Value = serde_json::from_str(&new_text).unwrap();
        assert_eq!(v["checkAppUpdates"], true);
        assert_eq!(v["autoUpdateData"], false);
        let off = r#"{ "hotkey": "Alt+D", "autoUpdateData": true, "checkAppUpdates": false }"#;
        assert_eq!(add_missing_keys(off, &parse_settings(off).settings), None);
    }

    #[test]
    fn plain_http_manifest_url_falls_back() {
        let l = parse_settings(r#"{ "dataManifestUrl": "http://example.com/manifest.json" }"#);
        assert_eq!(
            l.settings.data_manifest_url,
            dataupdate::DEFAULT_MANIFEST_URL
        );
        assert_eq!(l.warnings.len(), 1);
    }

    #[test]
    fn written_keys_use_camel_case() {
        let v = serde_json::to_value(Settings::default()).unwrap();
        assert_eq!(v["autoUpdateData"], true);
        assert_eq!(v["checkAppUpdates"], true);
        // The default address is not written, so a new app version can change it.
        assert!(v.get("dataManifestUrl").is_none(), "{v}");
        let custom = Settings {
            data_manifest_url: "http://127.0.0.1:8765/manifest.json".into(),
            ..Settings::default()
        };
        let v = serde_json::to_value(custom).unwrap();
        assert_eq!(v["dataManifestUrl"], "http://127.0.0.1:8765/manifest.json");
    }

    #[test]
    fn adding_keys_keeps_unknown_keys_and_the_custom_url() {
        let text =
            r#"{ "hotkey": "Alt+Q", "myNote": 5, "dataManifestUrl": "http://localhost:1/m.json" }"#;
        let l = parse_settings(text);
        let new_text = add_missing_keys(text, &l.settings).unwrap();
        let v: serde_json::Value = serde_json::from_str(&new_text).unwrap();
        assert_eq!(v["hotkey"], "Alt+Q");
        assert_eq!(v["myNote"], 5);
        assert_eq!(v["autoUpdateData"], true);
        assert_eq!(v["checkAppUpdates"], true);
        assert_eq!(v["dataManifestUrl"], "http://localhost:1/m.json");
        // Nothing missing: the file is not touched.
        assert_eq!(add_missing_keys(&new_text, &l.settings), None);
        // Not an object: not touched.
        assert_eq!(add_missing_keys("[]", &l.settings), None);
    }

    #[test]
    fn adds_new_keys_to_old_file() {
        let dir = std::env::temp_dir().join(format!("poe2ch-test-keys-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(settings_path(&dir), r#"{ "hotkey": "Alt+Q" }"#).unwrap();
        let l = load_or_create(&dir);
        assert_eq!(l.settings.hotkey, "Alt+Q");
        let text = std::fs::read_to_string(settings_path(&dir)).unwrap();
        assert!(
            text.contains("autoUpdateData")
                && text.contains("checkAppUpdates")
                && text.contains("Alt+Q"),
            "{text}"
        );
        assert!(!text.contains("dataManifestUrl"), "{text}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn bad_json_falls_back() {
        let l = parse_settings("{ hotkey: Alt+D");
        assert_eq!(l.settings, Settings::default());
        assert_eq!(l.warnings.len(), 1);
    }

    #[test]
    fn wrong_type_falls_back() {
        let l = parse_settings(r#"{ "hotkey": 5 }"#);
        assert_eq!(l.settings, Settings::default());
        assert_eq!(l.warnings.len(), 1);
    }

    #[test]
    fn creates_file_when_missing() {
        let dir = std::env::temp_dir().join(format!("poe2ch-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let l = load_or_create(&dir);
        assert_eq!(l.settings, Settings::default());
        assert!(l.warnings.is_empty());
        let text = std::fs::read_to_string(settings_path(&dir)).unwrap();
        assert_eq!(parse_settings(&text).settings, Settings::default());
        assert!(!text.contains("dataManifestUrl"), "{text}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
