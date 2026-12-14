//! Mod data updates from GitHub Releases.
//!
//! The app ships with bundled data (in the web assets). A newer data bundle can be
//! downloaded from the release tag "data": `manifest.json` says what is there, and
//! `poe2-data.json.gz` is one gzip JSON object `{ meta, pages, bases, mods }`.
//!
//! Downloaded data lives in `<app data dir>/data/`:
//! - `current.json`: the decompressed bundle (the web side reads it with `get_downloaded_bundle`)
//! - `current-manifest.json`: the manifest it came from (for information only)
//!
//! Files are written only after all checks pass (sha256, size, format version, app version),
//! and each file is written to a temp file first and then renamed over the old one.
//!
//! All network work runs on a background thread. Every step is logged.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, Runtime};

use crate::{tray, window};

pub const DEFAULT_MANIFEST_URL: &str =
    "https://github.com/juthrbog/poe2-craft-helper/releases/download/data/manifest.json";
/// Event sent to the panel after the data in use changed (update or "Use bundled data").
pub const DATA_UPDATED_EVENT: &str = "data-updated";
/// The only bundle format this app version can read.
pub const FORMAT_VERSION: u64 = 1;
/// Largest download we accept (the .gz file, and the manifest).
pub const MAX_DOWNLOAD: u64 = 50 * 1024 * 1024;
/// Largest decompressed bundle we accept (the real one is about 4 MB).
pub const MAX_UNPACKED: u64 = 100 * 1024 * 1024;
const MAX_MANIFEST: u64 = 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const TOTAL_TIMEOUT: Duration = Duration::from_secs(60);
/// The automatic check runs at most once in this time after a successful check.
pub const AUTO_CHECK_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);
/// While the app runs, it looks this often if the automatic check is due. After a failed
/// check (for example, no internet), this is also the time until the next try.
pub const AUTO_CHECK_POLL: Duration = Duration::from_secs(60 * 60);

const CURRENT_FILE: &str = "current.json";
const CURRENT_MANIFEST_FILE: &str = "current-manifest.json";
const STATE_FILE: &str = "data-update.json";

pub fn app_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

pub fn user_agent() -> String {
    format!("PoE2-Craft-Helper/{}", app_version())
}

// ---------------------------------------------------------------------------
// Pure logic
// ---------------------------------------------------------------------------

/// The manifest file next to the data bundle in the release.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub format_version: u64,
    pub data_date: String,
    #[serde(default)]
    pub poe2db_version: Option<String>,
    #[serde(default)]
    pub repoe_version: Option<String>,
    pub built_at: String,
    pub size: u64,
    pub sha256: String,
    pub file: String,
    pub min_app_version: String,
}

/// What we compare to decide if data is newer: `dataDate` then `builtAt`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DataKey {
    pub data_date: String,
    pub built_at: String,
}

impl DataKey {
    /// Reads `dataDate` and `builtAt` from a meta object. None if `dataDate` is missing.
    pub fn from_meta(meta: &Value) -> Option<DataKey> {
        let data_date = meta.get("dataDate")?.as_str()?.to_string();
        let built_at = meta
            .get("builtAt")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        Some(DataKey {
            data_date,
            built_at,
        })
    }

    pub fn from_manifest(m: &Manifest) -> DataKey {
        DataKey {
            data_date: m.data_date.clone(),
            built_at: m.built_at.clone(),
        }
    }
}

/// True if `candidate` is newer than `in_use`: a later `dataDate`, or the same date and a
/// later `builtAt`. Both are ISO strings, so text order is time order. No data in use
/// (or data with no date) means anything is newer.
pub fn is_newer(candidate: &DataKey, in_use: Option<&DataKey>) -> bool {
    match in_use {
        None => true,
        Some(cur) => {
            candidate.data_date > cur.data_date
                || (candidate.data_date == cur.data_date && candidate.built_at > cur.built_at)
        }
    }
}

/// Parses "1.2.3" (a "-beta" or "+build" tail is ignored) into numbers.
pub fn parse_version(v: &str) -> Option<Vec<u64>> {
    let core = v.trim().split(['-', '+']).next()?;
    if core.is_empty() {
        return None;
    }
    core.split('.').map(|p| p.parse::<u64>().ok()).collect()
}

/// Compares two versions; missing parts count as 0 ("0.2" == "0.2.0").
pub fn compare_versions(a: &[u64], b: &[u64]) -> std::cmp::Ordering {
    let n = a.len().max(b.len());
    for i in 0..n {
        let x = a.get(i).copied().unwrap_or(0);
        let y = b.get(i).copied().unwrap_or(0);
        match x.cmp(&y) {
            std::cmp::Ordering::Equal => continue,
            other => return other,
        }
    }
    std::cmp::Ordering::Equal
}

fn is_date(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 10
        && b[4] == b'-'
        && b[7] == b'-'
        && b.iter()
            .enumerate()
            .all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit())
}

/// True if the manifest asks for a newer app than `app_version` (both versions valid).
/// Then the user must install the app update before they can get this data.
pub fn needs_newer_app(m: &Manifest, app_version: &str) -> bool {
    match (
        parse_version(&m.min_app_version),
        parse_version(app_version),
    ) {
        (Some(min), Some(app)) => compare_versions(&min, &app) == std::cmp::Ordering::Greater,
        _ => false,
    }
}

/// Checks a manifest before we download anything. Err says why it cannot be used.
pub fn validate_manifest(m: &Manifest, app_version: &str) -> Result<(), String> {
    if m.format_version != FORMAT_VERSION {
        return Err(format!(
            "manifest formatVersion is {}, this app reads {FORMAT_VERSION}",
            m.format_version
        ));
    }
    let min = parse_version(&m.min_app_version).ok_or_else(|| {
        format!(
            "manifest minAppVersion {:?} is not valid",
            m.min_app_version
        )
    })?;
    let app = parse_version(app_version)
        .ok_or_else(|| format!("app version {app_version:?} is not valid"))?;
    if compare_versions(&min, &app) == std::cmp::Ordering::Greater {
        return Err(format!(
            "the data needs app version {} or later (this is {app_version})",
            m.min_app_version
        ));
    }
    if !is_date(&m.data_date) {
        return Err(format!("manifest dataDate {:?} is not valid", m.data_date));
    }
    if m.size == 0 || m.size > MAX_DOWNLOAD {
        return Err(format!(
            "manifest size {} is not between 1 and {MAX_DOWNLOAD} bytes",
            m.size
        ));
    }
    if m.sha256.len() != 64 || !m.sha256.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(format!("manifest sha256 {:?} is not valid", m.sha256));
    }
    let f = &m.file;
    if f.is_empty() || f.contains(['/', '\\', '?', '#', ':']) || f.starts_with('.') {
        return Err(format!("manifest file name {f:?} is not valid"));
    }
    Ok(())
}

/// Returns Err unless `url` is https, or http to this computer (127.0.0.1 or localhost; for tests).
pub fn check_url(url: &str) -> Result<(), String> {
    let lower = url.trim().to_ascii_lowercase();
    let (rest, https) = if let Some(r) = lower.strip_prefix("https://") {
        (r, true)
    } else if let Some(r) = lower.strip_prefix("http://") {
        (r, false)
    } else {
        return Err(format!("{url:?} is not an https URL"));
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return Err(format!("{url:?} has no valid host"));
    }
    if https {
        return Ok(());
    }
    let host = match authority.rsplit_once(':') {
        Some((h, port)) if port.bytes().all(|c| c.is_ascii_digit()) => h,
        _ => authority,
    };
    if host == "127.0.0.1" || host == "localhost" {
        Ok(())
    } else {
        Err(format!(
            "{url:?} uses http; only https is allowed (http only for 127.0.0.1 or localhost)"
        ))
    }
}

/// The bundle URL: the manifest URL with its last path part replaced by `file`.
pub fn sibling_url(manifest_url: &str, file: &str) -> String {
    let base = manifest_url
        .split(['?', '#'])
        .next()
        .unwrap_or(manifest_url);
    match base.rfind('/') {
        Some(i) => format!("{}{file}", &base[..=i]),
        None => file.to_string(),
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Checks the downloaded .gz against the manifest and unpacks it.
/// Returns the JSON bytes and the bundle's `meta` object.
pub fn verify_bundle(gz: &[u8], m: &Manifest) -> Result<(Vec<u8>, Value), String> {
    if gz.len() as u64 > MAX_DOWNLOAD {
        return Err(format!(
            "download is {} bytes; the limit is {MAX_DOWNLOAD}",
            gz.len()
        ));
    }
    if gz.len() as u64 != m.size {
        return Err(format!(
            "download is {} bytes; the manifest says {}",
            gz.len(),
            m.size
        ));
    }
    let sha = sha256_hex(gz);
    if !sha.eq_ignore_ascii_case(&m.sha256) {
        return Err(format!(
            "sha256 does not match (got {sha}, manifest says {})",
            m.sha256
        ));
    }
    let mut json = Vec::new();
    flate2::read::GzDecoder::new(gz)
        .take(MAX_UNPACKED + 1)
        .read_to_end(&mut json)
        .map_err(|e| format!("could not unpack the bundle: {e}"))?;
    if json.len() as u64 > MAX_UNPACKED {
        return Err(format!("unpacked bundle is over {MAX_UNPACKED} bytes"));
    }
    let meta = check_bundle_json(&json)?;
    Ok((json, meta))
}

/// Checks that bundle JSON has the expected shape. Returns its `meta`.
pub fn check_bundle_json(json: &[u8]) -> Result<Value, String> {
    #[derive(Deserialize)]
    struct Shape {
        meta: Value,
        pages: Value,
        bases: Value,
        mods: Value,
    }
    let shape: Shape =
        serde_json::from_slice(json).map_err(|e| format!("bundle is not valid JSON: {e}"))?;
    if !shape.meta.is_object() || !shape.mods.is_object() {
        return Err("bundle meta or mods is not an object".into());
    }
    // The same shape checks as parseBundle in app/data-loader.ts: if the panel cannot use
    // the bundle, the status must not say "downloaded".
    if !shape.pages.is_array() || !shape.bases.is_object() {
        return Err("bundle pages is not an array or bases is not an object".into());
    }
    let fv = shape.meta.get("formatVersion").and_then(Value::as_u64);
    if fv != Some(FORMAT_VERSION) {
        return Err(format!(
            "bundle meta.formatVersion is {fv:?}, this app reads {FORMAT_VERSION}"
        ));
    }
    if DataKey::from_meta(&shape.meta).is_none() {
        return Err("bundle meta.dataDate is missing".into());
    }
    Ok(shape.meta)
}

/// Writes `bytes` to a temp file next to `path`, then renames it over `path`.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let dir = path.parent().unwrap_or(Path::new("."));
    std::fs::create_dir_all(dir)?;
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".into());
    let tmp = dir.join(format!(".{name}.{}.tmp", std::process::id()));
    let res = (|| {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        std::fs::rename(&tmp, path)
    })();
    if res.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    res
}

/// Formats Unix seconds as "YYYY-MM-DDTHH:MM:SSZ" (UTC).
pub fn iso_utc(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    // Days to civil date (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        (rem / 60) % 60,
        rem % 60
    )
}

pub(crate) fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// True if the automatic check may run now.
pub fn auto_check_due(last_check_secs: Option<u64>, now: u64) -> bool {
    match last_check_secs {
        None => true,
        // A last check in the future (clock change) also allows a check.
        Some(last) => last > now || now - last >= AUTO_CHECK_INTERVAL.as_secs(),
    }
}

/// Where the data in use comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Bundled,
    Downloaded,
}

/// Text for the disabled status line in the tray menu.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Line {
    /// At start or after "Use bundled data".
    InUse(Option<String>, Source),
    Checking,
    UpToDate(Option<String>),
    Updated(String),
    Failed,
    /// The release has data for a newer app version only.
    NeedsNewerApp,
}

pub fn status_line(line: &Line) -> String {
    match line {
        Line::InUse(Some(d), Source::Bundled) => format!("Data: {d} (bundled)"),
        Line::InUse(Some(d), Source::Downloaded) => format!("Data: {d} (downloaded)"),
        Line::InUse(None, _) | Line::UpToDate(None) => "Data: date unknown".to_string(),
        Line::Checking => "Checking for data updates...".to_string(),
        Line::UpToDate(Some(d)) => format!("Data: {d} (up to date)"),
        Line::Updated(d) => format!("Data updated to {d}"),
        Line::Failed => "Update check failed \u{2014} see log".to_string(),
        Line::NeedsNewerApp => {
            "New data needs a newer app \u{2014} install the app update".to_string()
        }
    }
}

// ---------------------------------------------------------------------------
// Network and files (no Tauri)
// ---------------------------------------------------------------------------

/// TLS with the *ring* crypto provider. rustls marks it deprecated only because it has no
/// post-quantum key exchange; it is still safe for downloading this public data.
/// We use it because the default (aws-lc-rs) needs CMake and NASM to build on Windows.
#[allow(deprecated)]
fn crypto_provider() -> Arc<rustls::crypto::CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

fn agent_for(url: &str) -> ureq::Agent {
    let https = url.trim().to_ascii_lowercase().starts_with("https://");
    // Plain http is only for a test server on this computer. A redirect from it could go to
    // plain http on another host, so http follows no redirects.
    let redirects = if https { 5 } else { 0 };
    let tls = ureq::tls::TlsConfig::builder()
        .unversioned_rustls_crypto_provider(crypto_provider())
        .build();
    ureq::Agent::config_builder()
        .timeout_connect(Some(CONNECT_TIMEOUT))
        .timeout_global(Some(TOTAL_TIMEOUT))
        .user_agent(user_agent())
        // Started on https: never follow a redirect to plain http.
        .https_only(https)
        .max_redirects(redirects)
        .tls_config(tls)
        .build()
        .new_agent()
}

/// GETs `url` (after the URL check) and returns at most `limit` bytes.
pub fn http_get(url: &str, limit: u64) -> Result<Vec<u8>, String> {
    check_url(url)?;
    let mut resp = agent_for(url)
        .get(url)
        .call()
        .map_err(|e| format!("GET {url} failed: {e}"))?;
    // Errors (4xx, 5xx) are already Err above. A redirect that was not followed is an error too.
    if !resp.status().is_success() {
        return Err(format!("GET {url} failed: status {}", resp.status()));
    }
    resp.body_mut()
        .with_config()
        .limit(limit)
        .read_to_vec()
        .map_err(|e| format!("reading {url} failed: {e}"))
}

/// Result of one check.
#[derive(Debug, Clone, PartialEq)]
pub enum Outcome {
    /// The data in use is the same or newer than the release.
    UpToDate(Manifest),
    /// Newer data was downloaded and saved. `meta` is the new bundle's meta.
    Updated { manifest: Manifest, meta: Value },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckError {
    pub message: String,
    /// True if the release has newer data that we could not get.
    pub update_available: bool,
    /// True if the release data needs a newer app version (manifest minAppVersion).
    pub needs_newer_app: bool,
}

impl CheckError {
    fn new(message: String, update_available: bool) -> Self {
        CheckError {
            message,
            update_available,
            needs_newer_app: false,
        }
    }
}

/// Paths of the downloaded data.
#[derive(Debug, Clone)]
pub struct Store {
    pub dir: PathBuf,
}

impl Store {
    pub fn current(&self) -> PathBuf {
        self.dir.join(CURRENT_FILE)
    }

    pub fn current_manifest(&self) -> PathBuf {
        self.dir.join(CURRENT_MANIFEST_FILE)
    }

    /// Reads the meta of the downloaded bundle. None if there is none or it is not valid.
    pub fn downloaded_meta(&self) -> Option<Value> {
        let bytes = match std::fs::read(self.current()) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return None,
            Err(e) => {
                log::warn!("data: cannot read {}: {e}", self.current().display());
                return None;
            }
        };
        match check_bundle_json(&bytes) {
            Ok(meta) => Some(meta),
            Err(e) => {
                log::warn!("data: downloaded bundle is not usable: {e}");
                None
            }
        }
    }

    pub fn read_bundle(&self) -> Option<String> {
        std::fs::read_to_string(self.current()).ok()
    }

    /// Deletes the downloaded data.
    pub fn clear(&self) -> std::io::Result<()> {
        for p in [self.current(), self.current_manifest()] {
            match std::fs::remove_file(&p) {
                Ok(()) => log::info!("data: deleted {}", p.display()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }

    /// Saves a verified bundle and its manifest.
    pub fn save(&self, json: &[u8], manifest: &Manifest) -> std::io::Result<()> {
        write_atomic(&self.current(), json)?;
        let m = serde_json::to_vec_pretty(manifest).map_err(std::io::Error::other)?;
        write_atomic(&self.current_manifest(), &m)
    }
}

/// Fetches the manifest and, if the release has newer data than `in_use`,
/// downloads, verifies and saves it in `store`.
pub fn check_and_download(
    manifest_url: &str,
    store: &Store,
    in_use: Option<&DataKey>,
    app_version: &str,
) -> Result<Outcome, CheckError> {
    log::info!("data: fetching manifest {manifest_url}");
    let bytes = http_get(manifest_url, MAX_MANIFEST).map_err(|e| CheckError::new(e, false))?;
    let manifest: Manifest = serde_json::from_slice(&bytes)
        .map_err(|e| CheckError::new(format!("manifest is not valid: {e}"), false))?;
    log::info!(
        "data: manifest dataDate {} builtAt {} size {} minAppVersion {}",
        manifest.data_date,
        manifest.built_at,
        manifest.size,
        manifest.min_app_version
    );
    if needs_newer_app(&manifest, app_version) {
        log::warn!(
            "data: the release data needs app version {} or later (this is {app_version}); \
             install the app update to get it",
            manifest.min_app_version
        );
    }
    validate_manifest(&manifest, app_version).map_err(|e| CheckError {
        needs_newer_app: needs_newer_app(&manifest, app_version),
        ..CheckError::new(e, false)
    })?;

    let key = DataKey::from_manifest(&manifest);
    if !is_newer(&key, in_use) {
        log::info!(
            "data: up to date (in use: {:?})",
            in_use.map(|k| &k.data_date)
        );
        return Ok(Outcome::UpToDate(manifest));
    }
    log::info!(
        "data: newer data in the release ({} > {:?})",
        manifest.data_date,
        in_use.map(|k| &k.data_date)
    );

    let url = sibling_url(manifest_url, &manifest.file);
    log::info!("data: downloading {url}");
    // validate_manifest made sure that size is at most MAX_DOWNLOAD. Read no more than that.
    let gz = http_get(&url, manifest.size).map_err(|e| CheckError::new(e, true))?;
    log::info!("data: downloaded {} bytes", gz.len());
    let (json, meta) = verify_bundle(&gz, &manifest).map_err(|e| CheckError::new(e, true))?;
    log::info!("data: bundle verified ({} bytes unpacked)", json.len());
    store.save(&json, &manifest).map_err(|e| {
        CheckError::new(
            format!("could not save data in {}: {e}", store.dir.display()),
            true,
        )
    })?;
    log::info!("data: saved to {}", store.current().display());
    Ok(Outcome::Updated { manifest, meta })
}

// ---------------------------------------------------------------------------
// App state and Tauri glue
// ---------------------------------------------------------------------------

/// Payload of "get_data_status".
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DataStatus {
    pub source: Source,
    pub meta: Option<Value>,
    pub last_check: Option<String>,
    pub update_available: bool,
}

/// Saved in the settings directory so the automatic check runs at most once a day.
/// Only successful checks are saved: after a failed check the app tries again soon.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CheckState {
    last_check: Option<String>,
    last_check_unix: Option<u64>,
}

pub struct DataUpdater {
    store: Store,
    state_file: PathBuf,
    manifest_url: String,
    auto: bool,
    bundled_meta: Option<Value>,
    status: Mutex<DataStatus>,
    last_check_unix: Mutex<Option<u64>>,
    busy: AtomicBool,
    /// Set when the user clicks "Check for data updates" while a check runs. The running
    /// check then shows its result in the tray menu.
    manual_pending: AtomicBool,
}

/// Sets `busy` back to false when the check thread ends, also after a panic.
pub(crate) struct BusyGuard<'a>(pub(crate) &'a AtomicBool);

impl Drop for BusyGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

impl DataUpdater {
    /// Sets up the state. Uses the downloaded data only if it is newer than the bundled data.
    pub fn new(
        data_dir: PathBuf,
        config_dir: &Path,
        manifest_url: String,
        auto: bool,
        bundled_meta: Option<Value>,
    ) -> Self {
        let store = Store { dir: data_dir };
        let state_file = config_dir.join(STATE_FILE);
        let check: CheckState = std::fs::read_to_string(&state_file)
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default();

        let bundled_key = bundled_meta.as_ref().and_then(DataKey::from_meta);
        let mut source = Source::Bundled;
        let mut meta = bundled_meta.clone();
        if let Some(dl) = store.downloaded_meta() {
            let dl_key = DataKey::from_meta(&dl);
            if dl_key
                .as_ref()
                .is_some_and(|k| is_newer(k, bundled_key.as_ref()))
            {
                source = Source::Downloaded;
                meta = Some(dl);
            } else {
                log::info!("data: downloaded data is not newer than the bundled data; removing it");
                if let Err(e) = store.clear() {
                    log::warn!("data: could not remove old downloaded data: {e}");
                }
            }
        }
        log::info!(
            "data: in use {:?}, dataDate {:?}, store {}, manifest {manifest_url}, auto {auto}",
            source,
            meta.as_ref().and_then(|m| m.get("dataDate")),
            store.dir.display()
        );
        DataUpdater {
            store,
            state_file,
            manifest_url,
            auto,
            bundled_meta,
            status: Mutex::new(DataStatus {
                source,
                meta,
                last_check: check.last_check,
                update_available: false,
            }),
            last_check_unix: Mutex::new(check.last_check_unix),
            busy: AtomicBool::new(false),
            manual_pending: AtomicBool::new(false),
        }
    }

    pub fn status(&self) -> DataStatus {
        self.status
            .lock()
            .map(|s| s.clone())
            .unwrap_or_else(|e| e.into_inner().clone())
    }

    /// The downloaded bundle JSON, or None when the bundled data is in use.
    pub fn downloaded_bundle(&self) -> Option<String> {
        if self.status().source != Source::Downloaded {
            return None;
        }
        let b = self.store.read_bundle();
        if b.is_none() {
            log::warn!("data: downloaded bundle could not be read; the UI uses bundled data");
        }
        b
    }

    /// Status line for the tray menu at start.
    pub fn in_use_line(&self) -> String {
        let s = self.status();
        status_line(&Line::InUse(data_date(&s.meta), s.source))
    }

    fn record_check(&self) {
        let now = now_secs();
        let state = CheckState {
            last_check: Some(iso_utc(now)),
            last_check_unix: Some(now),
        };
        if let Ok(mut s) = self.status.lock() {
            s.last_check = state.last_check.clone();
        }
        if let Ok(mut l) = self.last_check_unix.lock() {
            *l = Some(now);
        }
        let text = serde_json::to_string_pretty(&state).unwrap_or_default();
        if let Err(e) = write_atomic(&self.state_file, text.as_bytes()) {
            log::warn!("data: could not save {}: {e}", self.state_file.display());
        }
    }
}

fn data_date(meta: &Option<Value>) -> Option<String> {
    meta.as_ref()
        .and_then(|m| m.get("dataDate"))
        .and_then(Value::as_str)
        .map(str::to_string)
}

/// Reads the meta of the bundled data from the app assets ("data/meta.json").
pub fn bundled_meta<R: Runtime>(app: &AppHandle<R>) -> Option<Value> {
    if let Some(asset) = app.asset_resolver().get("data/meta.json".to_string()) {
        match serde_json::from_slice::<Value>(asset.bytes()) {
            Ok(v) => return Some(v),
            Err(e) => log::warn!("data: bundled data/meta.json is not valid: {e}"),
        }
    }
    // Dev builds load the page from the dev server, so read the file from the source tree.
    #[cfg(debug_assertions)]
    {
        let p = Path::new(env!("CARGO_MANIFEST_DIR")).join("../app/public/data/meta.json");
        if let Some(v) = std::fs::read(&p)
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        {
            log::debug!("data: bundled meta read from {}", p.display());
            return Some(v);
        }
    }
    log::warn!("data: bundled data/meta.json not found");
    None
}

/// True if the automatic data check is turned on (`autoUpdateData`).
pub fn auto_enabled<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.state::<DataUpdater>().auto
}

/// Starts the silent automatic check if it is turned on. It runs now if the last successful
/// check was over 24 h ago. While the app runs, the hourly poll in `lib.rs` calls
/// `auto_check_if_due` again, so an app that stays open for days still gets new data, and a
/// failed check is tried again.
pub fn start_auto_check<R: Runtime>(app: &AppHandle<R>) {
    if !auto_enabled(app) {
        log::info!("data: automatic check is off (autoUpdateData = false)");
        return;
    }
    auto_check_if_due(app, true);
}

/// Runs the automatic check if it is turned on and due. Does nothing otherwise.
pub fn auto_check_if_due<R: Runtime>(app: &AppHandle<R>, log_skip: bool) {
    let upd = app.state::<DataUpdater>();
    if !upd.auto {
        return;
    }
    let last = upd.last_check_unix.lock().ok().and_then(|l| *l);
    if auto_check_due(last, now_secs()) {
        run_check(app, false);
    } else if log_skip {
        log::info!("data: automatic check skipped; last check was less than 24 h ago");
    }
}

/// Runs a check on a background thread. `manual` checks update the tray status line.
pub fn run_check<R: Runtime>(app: &AppHandle<R>, manual: bool) {
    let upd = app.state::<DataUpdater>();
    if upd.busy.swap(true, Ordering::SeqCst) {
        log::info!("data: a check is already running");
        if manual {
            // The running check shows its result when it ends.
            upd.manual_pending.store(true, Ordering::SeqCst);
            tray::set_data_line(app, &status_line(&Line::Checking));
        }
        return;
    }
    log::info!(
        "data: {} check started",
        if manual { "manual" } else { "automatic" }
    );
    if manual {
        tray::set_data_line(app, &status_line(&Line::Checking));
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let upd = app.state::<DataUpdater>();
        let busy = BusyGuard(&upd.busy);
        let in_use = upd.status().meta.as_ref().and_then(DataKey::from_meta);
        let res = check_and_download(
            &upd.manifest_url,
            &upd.store,
            in_use.as_ref(),
            app_version(),
        );
        if res.is_ok() {
            upd.record_check();
        }
        let line = match res {
            Ok(Outcome::UpToDate(_)) => {
                if let Ok(mut s) = upd.status.lock() {
                    s.update_available = false;
                }
                Line::UpToDate(in_use.map(|k| k.data_date))
            }
            Ok(Outcome::Updated { manifest, meta }) => {
                if let Ok(mut s) = upd.status.lock() {
                    s.source = Source::Downloaded;
                    s.meta = Some(meta);
                    s.update_available = false;
                }
                log::info!("data: now using downloaded data {}", manifest.data_date);
                emit_updated(&app);
                Line::Updated(manifest.data_date)
            }
            Err(e) => {
                log::error!("data: update check failed: {}", e.message);
                if let Ok(mut s) = upd.status.lock() {
                    s.update_available = e.update_available;
                }
                if e.needs_newer_app {
                    Line::NeedsNewerApp
                } else {
                    Line::Failed
                }
            }
        };
        // The automatic check only changes the line when the data changed, when the data
        // needs a newer app, or when the user clicked "Check for data updates" while it ran.
        let pending = upd.manual_pending.swap(false, Ordering::SeqCst);
        if manual || pending || matches!(line, Line::Updated(_) | Line::NeedsNewerApp) {
            tray::set_data_line(&app, &status_line(&line));
        }
        drop(busy);
        // A click can come after the swap above and before busy is free. That click set the
        // line to "Checking…" and waits for this result, so show the result now.
        if upd.manual_pending.swap(false, Ordering::SeqCst) {
            tray::set_data_line(&app, &status_line(&line));
        }
    });
}

/// Deletes the downloaded data and goes back to the bundled data.
pub fn use_bundled<R: Runtime>(app: &AppHandle<R>) {
    let upd = app.state::<DataUpdater>();
    if upd.busy.load(Ordering::SeqCst) {
        log::info!("data: \"Use bundled data\" ignored: a check is running");
        tray::set_data_line(app, "A data check is running \u{2014} try again soon");
        return;
    }
    log::info!("data: switching to bundled data");
    if let Err(e) = upd.store.clear() {
        log::error!("data: could not delete downloaded data: {e}");
        tray::set_data_line(app, "Could not delete downloaded data \u{2014} see log");
        return;
    }
    if let Ok(mut s) = upd.status.lock() {
        s.source = Source::Bundled;
        s.meta = upd.bundled_meta.clone();
    }
    emit_updated(app);
    tray::set_data_line(app, &upd.in_use_line());
}

fn emit_updated<R: Runtime>(app: &AppHandle<R>) {
    let status = app.state::<DataUpdater>().status();
    match app.emit_to(window::PANEL_LABEL, DATA_UPDATED_EVENT, status) {
        Ok(()) => log::info!("data: sent {DATA_UPDATED_EVENT}"),
        Err(e) => log::error!("data: emit {DATA_UPDATED_EVENT} failed: {e}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::net::TcpListener;

    fn key(d: &str, b: &str) -> DataKey {
        DataKey {
            data_date: d.into(),
            built_at: b.into(),
        }
    }

    fn manifest_for(gz: &[u8]) -> Manifest {
        Manifest {
            format_version: 1,
            data_date: "2026-12-20".into(),
            poe2db_version: Some("1.0.0".into()),
            repoe_version: None,
            built_at: "2026-12-20T10:00:00.000Z".into(),
            size: gz.len() as u64,
            sha256: sha256_hex(gz),
            file: "poe2-data.json.gz".into(),
            min_app_version: "0.2.0".into(),
        }
    }

    fn bundle_json(date: &str) -> Vec<u8> {
        serde_json::to_vec(&serde_json::json!({
            "meta": { "formatVersion": 1, "dataDate": date, "builtAt": format!("{date}T10:00:00.000Z") },
            "pages": [],
            "bases": {},
            "mods": { "Belts": {} }
        }))
        .unwrap()
    }

    fn gzip(bytes: &[u8]) -> Vec<u8> {
        let mut e = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        e.write_all(bytes).unwrap();
        e.finish().unwrap()
    }

    fn temp_dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("poe2ch-du-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn versions_compare() {
        let v = |s| parse_version(s).unwrap();
        use std::cmp::Ordering::*;
        assert_eq!(compare_versions(&v("0.2.0"), &v("0.2.0")), Equal);
        assert_eq!(compare_versions(&v("0.2"), &v("0.2.0")), Equal);
        assert_eq!(compare_versions(&v("0.10.0"), &v("0.9.9")), Greater);
        assert_eq!(compare_versions(&v("0.2.0"), &v("1.0.0")), Less);
        assert_eq!(compare_versions(&v("0.3.0-beta"), &v("0.2.9")), Greater);
        assert!(parse_version("").is_none());
        assert!(parse_version("a.b").is_none());
        assert!(parse_version("1..2").is_none());
    }

    #[test]
    fn newer_data_decision() {
        let cur = key("2026-12-13", "2026-12-13T10:00:00.000Z");
        assert!(is_newer(
            &key("2026-12-14", "2026-12-14T00:00:00.000Z"),
            Some(&cur)
        ));
        assert!(is_newer(
            &key("2026-12-13", "2026-12-13T11:00:00.000Z"),
            Some(&cur)
        ));
        assert!(!is_newer(&cur.clone(), Some(&cur)));
        assert!(!is_newer(
            &key("2026-12-12", "2026-12-20T00:00:00.000Z"),
            Some(&cur)
        ));
        assert!(!is_newer(
            &key("2026-12-13", "2026-12-13T09:00:00.000Z"),
            Some(&cur)
        ));
        assert!(is_newer(&cur, None));
    }

    #[test]
    fn data_key_from_meta() {
        let m = serde_json::json!({ "dataDate": "2026-12-13", "builtAt": "x" });
        assert_eq!(DataKey::from_meta(&m), Some(key("2026-12-13", "x")));
        assert_eq!(DataKey::from_meta(&serde_json::json!({})), None);
    }

    #[test]
    fn manifest_validation() {
        let gz = gzip(&bundle_json("2026-12-20"));
        let good = manifest_for(&gz);
        assert_eq!(validate_manifest(&good, "0.2.0"), Ok(()));
        assert_eq!(validate_manifest(&good, "0.3.1"), Ok(()));

        let mut m = good.clone();
        m.format_version = 2;
        assert!(validate_manifest(&m, "0.2.0")
            .unwrap_err()
            .contains("formatVersion"));

        let mut m = good.clone();
        m.min_app_version = "0.3.0".into();
        assert!(validate_manifest(&m, "0.2.0")
            .unwrap_err()
            .contains("0.3.0"));
        assert!(needs_newer_app(&m, "0.2.0"));
        assert!(!needs_newer_app(&m, "0.3.0"));
        assert!(!needs_newer_app(&m, "0.4.0"));
        assert!(!needs_newer_app(&good, "0.2.0"));

        let mut m = good.clone();
        m.min_app_version = "soon".into();
        assert!(validate_manifest(&m, "0.2.0").is_err());
        assert!(!needs_newer_app(&m, "0.2.0"));

        let mut m = good.clone();
        m.size = MAX_DOWNLOAD + 1;
        assert!(validate_manifest(&m, "0.2.0").unwrap_err().contains("size"));

        let mut m = good.clone();
        m.sha256 = "abc".into();
        assert!(validate_manifest(&m, "0.2.0")
            .unwrap_err()
            .contains("sha256"));

        for bad in ["../x.gz", "a/b.gz", "", ".hidden", "c:\\x"] {
            let mut m = good.clone();
            m.file = bad.into();
            assert!(validate_manifest(&m, "0.2.0").is_err(), "{bad}");
        }

        let mut m = good.clone();
        m.data_date = "13-12-2026".into();
        assert!(validate_manifest(&m, "0.2.0").is_err());
    }

    #[test]
    fn manifest_json_names() {
        let text = r#"{ "formatVersion": 1, "dataDate": "2026-12-13", "poe2dbVersion": "1.0.0",
            "repoeVersion": null, "builtAt": "2026-12-13T10:00:00.000Z", "size": 10,
            "sha256": "00", "file": "poe2-data.json.gz", "minAppVersion": "0.2.0" }"#;
        let m: Manifest = serde_json::from_str(text).unwrap();
        assert_eq!(m.poe2db_version.as_deref(), Some("1.0.0"));
        assert_eq!(m.min_app_version, "0.2.0");
    }

    #[test]
    fn bundle_verification() {
        let json = bundle_json("2026-12-20");
        let gz = gzip(&json);
        let m = manifest_for(&gz);
        let (out, meta) = verify_bundle(&gz, &m).unwrap();
        assert_eq!(out, json);
        assert_eq!(meta["dataDate"], "2026-12-20");

        // Bad sha.
        let mut bad = m.clone();
        bad.sha256 = "0".repeat(64);
        assert!(verify_bundle(&gz, &bad).unwrap_err().contains("sha256"));

        // Wrong size.
        let mut bad = m.clone();
        bad.size += 1;
        assert!(verify_bundle(&gz, &bad).unwrap_err().contains("bytes"));

        // Wrong formatVersion inside the bundle.
        let json2 = serde_json::to_vec(&serde_json::json!({
            "meta": { "formatVersion": 2, "dataDate": "2026-12-20" },
            "pages": [], "bases": {}, "mods": {}
        }))
        .unwrap();
        let gz2 = gzip(&json2);
        assert!(verify_bundle(&gz2, &manifest_for(&gz2))
            .unwrap_err()
            .contains("formatVersion"));

        // Not gzip.
        let raw = b"not gzip".to_vec();
        assert!(verify_bundle(&raw, &manifest_for(&raw)).is_err());

        // Not the bundle shape.
        let gz3 = gzip(b"{\"meta\":{}}");
        assert!(verify_bundle(&gz3, &manifest_for(&gz3)).is_err());
    }

    #[test]
    fn bundle_shape_matches_the_web_check() {
        let with = |pages: Value, bases: Value| {
            serde_json::to_vec(&serde_json::json!({
                "meta": { "formatVersion": 1, "dataDate": "2026-12-20" },
                "pages": pages, "bases": bases, "mods": {}
            }))
            .unwrap()
        };
        use serde_json::json;
        assert!(check_bundle_json(&with(json!([]), json!({}))).is_ok());
        assert!(check_bundle_json(&with(json!({}), json!({}))).is_err());
        assert!(check_bundle_json(&with(json!([]), json!([]))).is_err());
        assert!(check_bundle_json(&with(json!("x"), json!({}))).is_err());
        assert!(check_bundle_json(&with(json!([]), json!(1))).is_err());
    }

    #[test]
    fn busy_guard_resets_after_panic() {
        let busy = AtomicBool::new(true);
        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _g = BusyGuard(&busy);
            panic!("check failed hard");
        }));
        assert!(r.is_err());
        assert!(!busy.load(Ordering::SeqCst));
    }

    #[test]
    fn oversized_download_rejected() {
        let big = vec![0u8; (MAX_DOWNLOAD + 1) as usize];
        let mut m = manifest_for(b"x");
        m.size = big.len() as u64;
        assert!(verify_bundle(&big, &m).unwrap_err().contains("limit"));
    }

    #[test]
    fn url_policy() {
        assert!(check_url(DEFAULT_MANIFEST_URL).is_ok());
        assert!(check_url("HTTPS://example.com/x").is_ok());
        assert!(check_url("http://127.0.0.1:8123/manifest.json").is_ok());
        assert!(check_url("http://localhost/manifest.json").is_ok());
        assert!(check_url("http://localhost:9000").is_ok());
        for bad in [
            "http://example.com/manifest.json",
            "http://localhost.evil.com/x",
            "http://127.0.0.1.evil.com/x",
            "http://evil.com@127.0.0.1/x",
            "http://localhost@evil.com/x",
            "ftp://example.com/x",
            "file:///C:/x.json",
            "https:///x",
            "example.com/x",
            "",
        ] {
            assert!(check_url(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn sibling_url_replaces_last_part() {
        assert_eq!(
            sibling_url(DEFAULT_MANIFEST_URL, "poe2-data.json.gz"),
            "https://github.com/juthrbog/poe2-craft-helper/releases/download/data/poe2-data.json.gz"
        );
        assert_eq!(
            sibling_url("http://127.0.0.1:5/a/manifest.json?x=1", "b.gz"),
            "http://127.0.0.1:5/a/b.gz"
        );
    }

    #[test]
    fn atomic_write_replaces_file() {
        let dir = temp_dir("atomic");
        let p = dir.join("sub").join("f.json");
        write_atomic(&p, b"one").unwrap();
        assert_eq!(std::fs::read(&p).unwrap(), b"one");
        write_atomic(&p, b"two two").unwrap();
        assert_eq!(std::fs::read(&p).unwrap(), b"two two");
        // No temp files left behind.
        let names: Vec<_> = std::fs::read_dir(p.parent().unwrap())
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(names, vec![std::ffi::OsString::from("f.json")]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn iso_time_format() {
        assert_eq!(iso_utc(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso_utc(951_782_400), "2000-02-29T00:00:00Z");
        assert_eq!(iso_utc(1_797_292_799), "2026-12-14T23:59:59Z");
    }

    #[test]
    fn auto_check_once_a_day() {
        let day = AUTO_CHECK_INTERVAL.as_secs();
        assert!(auto_check_due(None, 1000));
        assert!(!auto_check_due(Some(1000), 1000 + day - 1));
        assert!(auto_check_due(Some(1000), 1000 + day));
        assert!(auto_check_due(Some(5000), 1000));
    }

    #[test]
    fn status_lines() {
        let d = Some("2026-12-13".to_string());
        assert_eq!(
            status_line(&Line::InUse(d.clone(), Source::Bundled)),
            "Data: 2026-12-13 (bundled)"
        );
        assert_eq!(
            status_line(&Line::UpToDate(d)),
            "Data: 2026-12-13 (up to date)"
        );
        assert_eq!(
            status_line(&Line::Updated("2026-12-20".into())),
            "Data updated to 2026-12-20"
        );
        assert_eq!(
            status_line(&Line::Failed),
            "Update check failed \u{2014} see log"
        );
        assert_eq!(
            status_line(&Line::NeedsNewerApp),
            "New data needs a newer app \u{2014} install the app update"
        );
    }

    #[test]
    fn status_json_names() {
        let s = DataStatus {
            source: Source::Downloaded,
            meta: None,
            last_check: Some("2026-12-14T00:00:00Z".into()),
            update_available: true,
        };
        let v = serde_json::to_value(s).unwrap();
        assert_eq!(v["source"], "downloaded");
        assert_eq!(v["lastCheck"], "2026-12-14T00:00:00Z");
        assert_eq!(v["updateAvailable"], true);
        assert!(v["meta"].is_null());
    }

    /// Serves fixed files over http on 127.0.0.1. Returns the base URL.
    fn serve(files: Vec<(&'static str, Vec<u8>)>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut s) = stream else { continue };
                let mut buf = Vec::new();
                let mut b = [0u8; 1024];
                while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    match s.read(&mut b) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => buf.extend_from_slice(&b[..n]),
                    }
                }
                let req = String::from_utf8_lossy(&buf);
                let path = req.split_whitespace().nth(1).unwrap_or("/").to_string();
                let found = files.iter().find(|(p, _)| *p == path);
                let (status, body) = match found {
                    Some((_, body)) => ("200 OK", body.clone()),
                    None => ("404 Not Found", b"missing".to_vec()),
                };
                let head = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = s.write_all(head.as_bytes());
                let _ = s.write_all(&body);
            }
        });
        format!("http://127.0.0.1:{}", addr.port())
    }

    #[test]
    fn downloads_newer_data_from_local_server() {
        let json = bundle_json("2026-12-20");
        let gz = gzip(&json);
        let m = manifest_for(&gz);
        let base = serve(vec![
            ("/data/manifest.json", serde_json::to_vec(&m).unwrap()),
            ("/data/poe2-data.json.gz", gz.clone()),
        ]);
        let url = format!("{base}/data/manifest.json");
        let store = Store {
            dir: temp_dir("download"),
        };

        // Older data in use: downloads and saves.
        let old = key("2026-12-13", "2026-12-13T10:00:00.000Z");
        let out = check_and_download(&url, &store, Some(&old), "0.2.0").unwrap();
        match out {
            Outcome::Updated { manifest, meta } => {
                assert_eq!(manifest, m);
                assert_eq!(meta["dataDate"], "2026-12-20");
            }
            other => panic!("expected Updated, got {other:?}"),
        }
        assert_eq!(std::fs::read(store.current()).unwrap(), json);
        assert_eq!(store.downloaded_meta().unwrap()["dataDate"], "2026-12-20");
        let saved: Manifest =
            serde_json::from_slice(&std::fs::read(store.current_manifest()).unwrap()).unwrap();
        assert_eq!(saved, m);

        // Same data in use: up to date.
        let now = DataKey::from_manifest(&m);
        let out = check_and_download(&url, &store, Some(&now), "0.2.0").unwrap();
        assert!(matches!(out, Outcome::UpToDate(_)));

        // Too-old app: rejected before the download, nothing marked available.
        let err = check_and_download(&url, &store, Some(&old), "0.1.0").unwrap_err();
        assert!(!err.update_available);
        assert!(err.needs_newer_app, "{err:?}");

        store.clear().unwrap();
        assert!(store.downloaded_meta().is_none());
        let _ = std::fs::remove_dir_all(&store.dir);
    }

    #[test]
    fn bad_sha_is_not_saved() {
        let gz = gzip(&bundle_json("2026-12-20"));
        let mut m = manifest_for(&gz);
        m.sha256 = "f".repeat(64);
        let base = serve(vec![
            ("/manifest.json", serde_json::to_vec(&m).unwrap()),
            ("/poe2-data.json.gz", gz),
        ]);
        let store = Store {
            dir: temp_dir("badsha"),
        };
        let err = check_and_download(&format!("{base}/manifest.json"), &store, None, "0.2.0")
            .unwrap_err();
        assert!(err.message.contains("sha256"), "{}", err.message);
        assert!(err.update_available);
        assert!(!store.current().exists());
        let _ = std::fs::remove_dir_all(&store.dir);
    }

    #[test]
    fn download_reads_no_more_than_the_manifest_size() {
        let gz = gzip(&bundle_json("2026-12-20"));
        let mut m = manifest_for(&gz);
        m.size -= 1;
        let base = serve(vec![
            ("/manifest.json", serde_json::to_vec(&m).unwrap()),
            ("/poe2-data.json.gz", gz),
        ]);
        let store = Store {
            dir: temp_dir("toolong"),
        };
        let err = check_and_download(&format!("{base}/manifest.json"), &store, None, "0.2.0")
            .unwrap_err();
        assert!(err.message.contains("reading"), "{}", err.message);
        assert!(!store.current().exists());
    }

    /// Answers every request with the same raw HTTP response.
    fn serve_raw(response: String) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut s) = stream else { continue };
                let mut b = [0u8; 4096];
                let _ = s.read(&mut b);
                let _ = s.write_all(response.as_bytes());
            }
        });
        format!("http://127.0.0.1:{}", addr.port())
    }

    #[test]
    fn http_test_server_redirects_are_not_followed() {
        let target = serve(vec![("/manifest.json", b"{}".to_vec())]);
        let base = serve_raw(format!(
            "HTTP/1.1 302 Found\r\nLocation: {target}/manifest.json\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        ));
        let err = http_get(&format!("{base}/manifest.json"), MAX_MANIFEST).unwrap_err();
        assert!(err.contains("302"), "{err}");
    }

    #[test]
    fn missing_manifest_is_an_error() {
        let base = serve(vec![]);
        let store = Store {
            dir: temp_dir("missing"),
        };
        let err = check_and_download(&format!("{base}/manifest.json"), &store, None, "0.2.0")
            .unwrap_err();
        assert!(err.message.contains("404"), "{}", err.message);
    }

    #[test]
    fn http_to_other_hosts_is_refused() {
        let err = http_get("http://example.com/manifest.json", 10).unwrap_err();
        assert!(err.contains("https"), "{err}");
    }

    /// Needs the internet: `cargo test -- --ignored https_works`.
    #[test]
    #[ignore]
    fn https_works() {
        let body = http_get("https://github.com/", MAX_MANIFEST * 10).unwrap();
        assert!(!body.is_empty());
    }

    /// Contract check with `npm run publish-data`: if `dist-data/` exists, the real manifest
    /// and bundle must pass every check. Skipped when the files are not built.
    #[test]
    fn real_dist_data_passes_checks() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../dist-data");
        let (Ok(mtext), Ok(gz)) = (
            std::fs::read(dir.join("manifest.json")),
            std::fs::read(dir.join("poe2-data.json.gz")),
        ) else {
            eprintln!("dist-data not built; skipped");
            return;
        };
        let m: Manifest = serde_json::from_slice(&mtext).unwrap();
        validate_manifest(&m, app_version()).unwrap();
        let (_, meta) = verify_bundle(&gz, &m).unwrap();
        assert_eq!(meta["dataDate"].as_str(), Some(m.data_date.as_str()));
        assert_eq!(DataKey::from_meta(&meta), Some(DataKey::from_manifest(&m)));
    }
}
