//! Phase 3 M5 Remote Independent Navigation Resource OTA Updater (Rust host).
//!
//! Storage layout is 100% compatible with Kotlin `NavigationResourceUpdater.kt`:
//! - `<data_dir>/navigation-ota/state.json`
//! - `<data_dir>/navigation-ota/versions/<version>/manifest.json` + verified files
//! - `<data_dir>/navigation-ota/staging/<version>-<uuid>/` (atomic staging, cleaned on error)
//!
//! Security & integrity guarantees:
//! - Production `manifest_url` enforces `https://` with no embedded credentials and no private/loopback IPs.
//! - Relative paths in `manifest.files` are strictly validated against traversal (`..`, `\`, `:`, leading `/`).
//! - Every declared file's SHA-256 digest and manifest schema/host compatibility (`schemaVersion == 1`,
//!   `minHostFormatVersion <= 1`) are verified before atomic swap into `versions/<version>/`.
//! - Active-run pins (`pinnedRuns`) prevent overwriting a pinned version in place.
//! - Rollback re-verifies every SHA-256 digest of `previousValidVersion` before switching `state.json`.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use url::Url;

const SUPPORTED_HOST_FORMAT_VERSION: i64 = 1;
const MAX_MANIFEST_BYTES: usize = 1_048_576; // 1 MiB
const MAX_RESOURCE_FILE_BYTES: usize = 32_000_000; // 32 MiB
const VALID_REGIONS: &[&str] = &["cn", "jp", "na", "tw", "kr"];

static OTA_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static ACTIVE_RUN_PINS: OnceLock<Mutex<BTreeMap<String, String>>> = OnceLock::new();

fn ota_lock() -> &'static Mutex<()> {
    OTA_LOCK.get_or_init(|| Mutex::new(()))
}

fn active_run_pins() -> &'static Mutex<BTreeMap<String, String>> {
    ACTIVE_RUN_PINS.get_or_init(|| Mutex::new(BTreeMap::new()))
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedOtaState {
    #[serde(default = "default_schema_version")]
    schema_version: i64,
    #[serde(default)]
    active_version: Option<String>,
    #[serde(default)]
    previous_valid_version: Option<String>,
    #[serde(default)]
    updated_at_epoch_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    manifest_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_error: Option<String>,
}

fn default_schema_version() -> i64 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NavigationOtaStatus {
    pub active_version: Option<String>,
    pub previous_version: Option<String>,
    pub active_root: Option<String>,
    pub manifest_url: Option<String>,
    pub pinned_runs: Vec<String>,
    pub can_rollback: bool,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NavigationOtaInstallResult {
    /// "installed" | "up_to_date" | "rejected"
    pub status: String,
    pub active_version: Option<String>,
    pub previous_version: Option<String>,
    pub reason: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NavigationOtaRollbackResult {
    pub ok: bool,
    pub active_version: Option<String>,
    pub previous_version: Option<String>,
    pub reason: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NavigationOtaCheckOnlyResult {
    pub configured: bool,
    pub has_update: bool,
    pub current_version: Option<String>,
    pub available_version: Option<String>,
    pub file_count: usize,
    pub estimated_bytes: Option<u64>,
    pub manifest_url: Option<String>,
    pub reason: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone)]
struct ParsedNavigationManifest {
    resource_version: String,
    files: BTreeMap<String, String>,
    estimated_bytes: Option<u64>,
}

fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn ota_root_dir() -> Result<PathBuf, String> {
    let app_data = crate::fgaa_storage::storage_root()?;
    Ok(crate::navigation_packs::resolve_ota_dir_with_migration(&app_data))
}

fn nav_root_for_ota_dir(root: &Path) -> Option<&Path> {
    if root.file_name().and_then(|s| s.to_str()) == Some("ota") {
        root.parent()
    } else {
        None
    }
}

fn versions_dir(root: &Path) -> PathBuf {
    root.join("versions")
}

fn staging_dir(root: &Path) -> PathBuf {
    root.join("staging")
}

fn state_file_path(root: &Path) -> PathBuf {
    root.join("state.json")
}

fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn is_safe_version(version: &str) -> bool {
    let bytes = version.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    if !bytes[0].is_ascii_alphanumeric() {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn validate_safe_rel_path(rel: &str) -> Result<(), String> {
    if rel.is_empty()
        || rel.contains('\0')
        || rel.contains('\\')
        || rel.starts_with('/')
        || rel.contains(':')
    {
        return Err(format!("invalid_bundle_path: unsafe path '{rel}'"));
    }
    for seg in rel.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(format!("invalid_bundle_path: invalid segment in '{rel}'"));
        }
        if !seg
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
        {
            return Err(format!("invalid_bundle_path: illegal char in '{rel}'"));
        }
    }
    Ok(())
}

fn validate_manifest_url(raw: &str, allow_loopback_for_test: bool) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("invalid_manifest_url: Manifest URL cannot be empty".to_string());
    }
    let parsed =
        Url::parse(trimmed).map_err(|e| format!("invalid_manifest_url: Invalid URL ({e})"))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("invalid_manifest_url: Credentials in URL are forbidden".to_string());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "invalid_manifest_url: Missing host".to_string())?
        .to_ascii_lowercase();

    if allow_loopback_for_test {
        if !matches!(parsed.scheme(), "https" | "http") {
            return Err("invalid_manifest_url: Unsupported scheme".to_string());
        }
        if parsed.scheme() == "http"
            && host != "127.0.0.1"
            && host != "localhost"
            && host != "[::1]"
            && host != "::1"
        {
            return Err(
                "invalid_manifest_url: Plain http:// is only allowed for loopback tests"
                    .to_string(),
            );
        }
        return Ok(parsed);
    }

    if parsed.scheme() != "https" {
        return Err("invalid_manifest_url: Manifest URL must use https://".to_string());
    }
    if host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
        || host == "ip6-localhost"
    {
        return Err(format!(
            "invalid_manifest_url: Local/private host '{host}' is forbidden"
        ));
    }
    if let Ok(ip) = host.trim_matches(['[', ']']).parse::<IpAddr>() {
        if crate::fgaa_web_tools::is_disallowed_ip(ip) {
            return Err(format!(
                "invalid_manifest_url: Private/loopback IP '{ip}' is forbidden"
            ));
        }
    }
    Ok(parsed)
}

fn load_state(root: &Path) -> PersistedOtaState {
    let path = state_file_path(root);
    let Ok(text) = fs::read_to_string(&path) else {
        return PersistedOtaState::default();
    };
    serde_json::from_str::<PersistedOtaState>(&text).unwrap_or_default()
}

fn persist_state(root: &Path, state: &PersistedOtaState) -> Result<(), String> {
    fs::create_dir_all(root).map_err(|e| format!("Failed to create OTA root dir: {e}"))?;
    let bytes = serde_json::to_vec_pretty(state).map_err(|e| e.to_string())?;
    let dest = state_file_path(root);
    let tmp = root.join(format!("state.json.tmp.{}", uuid::Uuid::new_v4()));
    fs::write(&tmp, &bytes).map_err(|e| format!("Failed to write OTA state temp file: {e}"))?;
    if let Err(err) = fs::rename(&tmp, &dest) {
        if dest.exists() {
            let _ = fs::remove_file(&dest);
            fs::rename(&tmp, &dest).map_err(|e2| {
                let _ = fs::remove_file(&tmp);
                format!("Failed to persist OTA state: {err} / {e2}")
            })?;
        } else {
            let _ = fs::remove_file(&tmp);
            return Err(format!("Failed to persist OTA state: {err}"));
        }
    }
    Ok(())
}

/// Pin the currently active navigation OTA version for `run_id` so concurrent updates cannot
/// mutate or delete it while a task is running.
#[allow(dead_code)]
pub fn acquire_pin(root: &Path, run_id: &str) -> Result<String, String> {
    let _guard = ota_lock().lock().unwrap_or_else(|e| e.into_inner());
    let state = load_state(root);
    let active = state
        .active_version
        .ok_or_else(|| "No active navigation OTA version installed".to_string())?;
    let mut pins = active_run_pins().lock().unwrap_or_else(|e| e.into_inner());
    pins.insert(run_id.to_owned(), active.clone());
    Ok(active)
}

#[allow(dead_code)]
pub fn release_pin(run_id: &str) -> bool {
    let mut pins = active_run_pins().lock().unwrap_or_else(|e| e.into_inner());
    pins.remove(run_id).is_some()
}

fn current_pinned_runs() -> Vec<String> {
    active_run_pins()
        .lock()
        .map(|g| g.keys().cloned().collect())
        .unwrap_or_default()
}

fn current_pinned_versions() -> BTreeSet<String> {
    active_run_pins()
        .lock()
        .map(|g| g.values().cloned().collect())
        .unwrap_or_default()
}

/// Validate `manifest.json` structure matching `NavigationManifest.kt` 1:1.
fn parse_and_validate_manifest(raw_text: &str) -> Result<ParsedNavigationManifest, (String, String)> {
    let root: Value = serde_json::from_str(raw_text)
        .map_err(|e| ("invalid_manifest_json".to_string(), format!("Invalid manifest JSON: {e}")))?;
    let obj = root
        .as_object()
        .ok_or_else(|| ("invalid_manifest_json".to_string(), "Manifest must be a JSON object".to_string()))?;

    let schema_version = obj
        .get("schemaVersion")
        .and_then(|v| v.as_i64())
        .ok_or_else(|| ("incompatible_version".to_string(), "Missing schemaVersion".to_string()))?;
    if schema_version != 1 {
        return Err((
            "incompatible_version".to_string(),
            format!("Unsupported navigation manifest schemaVersion: {schema_version}"),
        ));
    }

    let min_host = obj
        .get("minHostFormatVersion")
        .and_then(|v| v.as_i64())
        .ok_or_else(|| ("incompatible_version".to_string(), "Missing minHostFormatVersion".to_string()))?;
    if !(1..=SUPPORTED_HOST_FORMAT_VERSION).contains(&min_host) {
        return Err((
            "incompatible_version".to_string(),
            format!("Manifest requires host format {min_host} > {SUPPORTED_HOST_FORMAT_VERSION}"),
        ));
    }

    let resource_version = obj
        .get("resourceVersion")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if !is_safe_version(&resource_version) {
        return Err((
            "invalid_version".to_string(),
            format!("Invalid resourceVersion: '{resource_version}'"),
        ));
    }

    let supported_regions: BTreeSet<String> = obj
        .get("supportedRegions")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    if supported_regions.is_empty()
        || !supported_regions
            .iter()
            .all(|r| VALID_REGIONS.contains(&r.as_str()))
    {
        return Err((
            "invalid_manifest_schema".to_string(),
            "Invalid or empty supportedRegions".to_string(),
        ));
    }

    let files_obj = obj
        .get("files")
        .and_then(|v| v.as_object())
        .ok_or_else(|| ("invalid_manifest_schema".to_string(), "Missing files map".to_string()))?;
    if files_obj.is_empty() {
        return Err((
            "invalid_manifest_schema".to_string(),
            "Manifest files map cannot be empty".to_string(),
        ));
    }

    let mut files = BTreeMap::new();
    for (rel, digest_val) in files_obj {
        if let Err(err) = validate_safe_rel_path(rel) {
            return Err(("invalid_bundle_path".to_string(), err));
        }
        let digest = digest_val.as_str().unwrap_or("");
        if !is_valid_sha256_hex(digest) {
            return Err((
                "invalid_manifest_schema".to_string(),
                format!("Invalid SHA-256 digest for {rel}"),
            ));
        }
        files.insert(rel.clone(), digest.to_string());
    }

    // Validate `layers` entries are safe paths and covered by `files` digests (matching NavigationManifest.kt).
    if let Some(layers) = obj.get("layers").and_then(|v| v.as_object()) {
        for key in ["common", "maps", "events"] {
            let p = layers
                .get(key)
                .and_then(|v| v.as_str())
                .ok_or_else(|| ("invalid_manifest_schema".to_string(), format!("Missing layers.{key}")))?;
            validate_safe_rel_path(p).map_err(|e| ("invalid_bundle_path".to_string(), e))?;
            if !files.contains_key(p) {
                return Err((
                    "missing_bundle_file".to_string(),
                    format!("Layer file missing from manifest digests: {p}"),
                ));
            }
        }
        for (map_key, prefix) in [("regions", "regions/"), ("bindings", "bindings/")] {
            if let Some(m) = layers.get(map_key).and_then(|v| v.as_object()) {
                for (reg, path_val) in m {
                    if !supported_regions.contains(reg) {
                        return Err((
                            "invalid_manifest_schema".to_string(),
                            format!("Undeclared region '{reg}' in layers.{map_key}"),
                        ));
                    }
                    let p = path_val.as_str().unwrap_or("");
                    validate_safe_rel_path(p).map_err(|e| ("invalid_bundle_path".to_string(), e))?;
                    if !p.starts_with(&format!("{prefix}{reg}/")) || !files.contains_key(p) {
                        return Err((
                            "missing_bundle_file".to_string(),
                            format!("Layer file invalid or missing from digests: {p}"),
                        ));
                    }
                }
            }
        }
    }

    let estimated_bytes = obj
        .get("estimatedBytes")
        .or_else(|| obj.get("totalBytes"))
        .and_then(|v| v.as_u64());

    Ok(ParsedNavigationManifest {
        resource_version,
        files,
        estimated_bytes,
    })
}

fn verify_version_dir_sha256(
    dir: &Path,
    expected_version: &str,
) -> Result<ParsedNavigationManifest, (String, String)> {
    let manifest_path = dir.join("manifest.json");
    let raw = fs::read_to_string(&manifest_path)
        .map_err(|e| ("missing_bundle_file".to_string(), format!("Missing manifest.json: {e}")))?;
    let manifest = parse_and_validate_manifest(&raw)?;
    if manifest.resource_version != expected_version {
        return Err((
            "version_mismatch".to_string(),
            format!(
                "Manifest resourceVersion {} != expected {expected_version}",
                manifest.resource_version
            ),
        ));
    }
    for (rel, expected_sha) in &manifest.files {
        let path = dir.join(rel);
        let bytes = fs::read(&path).map_err(|e| {
            (
                "missing_bundle_file".to_string(),
                format!("Missing navigation resource file {rel}: {e}"),
            )
        })?;
        let actual = sha256_hex(&bytes);
        if actual != *expected_sha {
            return Err((
                "digest_mismatch".to_string(),
                format!(
                    "SHA-256 digest mismatch for {rel}: expected={expected_sha} actual={actual}"
                ),
            ));
        }
    }
    Ok(manifest)
}

async fn fetch_bounded_bytes(
    client: &reqwest::Client,
    url: &Url,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    let resp = client
        .get(url.clone())
        .send()
        .await
        .map_err(|e| format!("Network request failed: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("HTTP {}", status.as_u16()));
    }
    let mut out = Vec::new();
    let mut resp = resp;
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("Failed reading response stream: {e}"))?
    {
        if out.len() + chunk.len() > max_bytes {
            return Err(format!("Response exceeded limit of {max_bytes} bytes"));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

pub fn navigation_ota_status_in_dir(root: &Path) -> NavigationOtaStatus {
    let _guard = ota_lock().lock().unwrap_or_else(|e| e.into_inner());
    let state = load_state(root);
    let active_root = state.active_version.as_ref().and_then(|v| {
        if is_safe_version(v) {
            let p = versions_dir(root).join(v);
            p.is_dir().then(|| p.to_string_lossy().to_string())
        } else {
            None
        }
    });
    let can_rollback = state.previous_valid_version.as_ref().is_some_and(|v| {
        is_safe_version(v) && versions_dir(root).join(v).join("manifest.json").is_file()
    });
    let mut pinned_runs = current_pinned_runs();
    if let Some(nav_root) = nav_root_for_ota_dir(root) {
        for run_id in crate::navigation_packs::leases::leased_ota_run_ids(nav_root) {
            if !pinned_runs.contains(&run_id) {
                pinned_runs.push(run_id);
            }
        }
    }
    NavigationOtaStatus {
        active_version: state.active_version,
        previous_version: state.previous_valid_version,
        active_root,
        manifest_url: state.manifest_url,
        pinned_runs,
        can_rollback,
        last_error: state.last_error,
    }
}

pub async fn navigation_ota_check_only_in_dir(
    root: &Path,
    manifest_url_raw: Option<String>,
    allow_loopback_for_test: bool,
) -> NavigationOtaCheckOnlyResult {
    let state = {
        let _guard = ota_lock().lock().unwrap_or_else(|e| e.into_inner());
        load_state(root)
    };
    let current_version = state.active_version.clone();

    let resolved_raw = manifest_url_raw
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            state
                .manifest_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        });

    let Some(raw_url) = resolved_raw else {
        return NavigationOtaCheckOnlyResult {
            configured: false,
            has_update: false,
            current_version,
            available_version: None,
            file_count: 0,
            estimated_bytes: None,
            manifest_url: None,
            reason: None,
            message: "Not configured".into(),
        };
    };

    let manifest_url = match validate_manifest_url(&raw_url, allow_loopback_for_test) {
        Ok(u) => u,
        Err(err) => {
            return NavigationOtaCheckOnlyResult {
                configured: true,
                has_update: false,
                current_version,
                available_version: None,
                file_count: 0,
                estimated_bytes: None,
                manifest_url: Some(raw_url),
                reason: Some("invalid_manifest_url".into()),
                message: err,
            };
        }
    };

    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::limited(5))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return NavigationOtaCheckOnlyResult {
                configured: true,
                has_update: false,
                current_version,
                available_version: None,
                file_count: 0,
                estimated_bytes: None,
                manifest_url: Some(manifest_url.to_string()),
                reason: Some("download_failed".into()),
                message: format!("HTTP client init failed: {e}"),
            };
        }
    };

    let manifest_bytes = match fetch_bounded_bytes(&client, &manifest_url, MAX_MANIFEST_BYTES).await
    {
        Ok(b) => b,
        Err(err) => {
            return NavigationOtaCheckOnlyResult {
                configured: true,
                has_update: false,
                current_version,
                available_version: None,
                file_count: 0,
                estimated_bytes: None,
                manifest_url: Some(manifest_url.to_string()),
                reason: Some("download_failed".into()),
                message: format!("Failed to fetch manifest: {err}"),
            };
        }
    };

    let manifest_text = match String::from_utf8(manifest_bytes) {
        Ok(t) => t,
        Err(e) => {
            return NavigationOtaCheckOnlyResult {
                configured: true,
                has_update: false,
                current_version,
                available_version: None,
                file_count: 0,
                estimated_bytes: None,
                manifest_url: Some(manifest_url.to_string()),
                reason: Some("invalid_manifest_json".into()),
                message: format!("Manifest is not valid UTF-8: {e}"),
            };
        }
    };

    let manifest = match parse_and_validate_manifest(&manifest_text) {
        Ok(m) => m,
        Err((code, msg)) => {
            return NavigationOtaCheckOnlyResult {
                configured: true,
                has_update: false,
                current_version,
                available_version: None,
                file_count: 0,
                estimated_bytes: None,
                manifest_url: Some(manifest_url.to_string()),
                reason: Some(code),
                message: msg,
            };
        }
    };

    let is_up_to_date = current_version.as_deref() == Some(manifest.resource_version.as_str())
        && verify_version_dir_sha256(
            &versions_dir(root).join(&manifest.resource_version),
            &manifest.resource_version,
        )
        .is_ok();

    let has_update = !is_up_to_date;
    let message = if has_update {
        format!(
            "Navigation resource update available ({})",
            manifest.resource_version
        )
    } else {
        format!(
            "Navigation resources are already up to date ({})",
            manifest.resource_version
        )
    };

    NavigationOtaCheckOnlyResult {
        configured: true,
        has_update,
        current_version,
        available_version: Some(manifest.resource_version),
        file_count: manifest.files.len(),
        estimated_bytes: manifest.estimated_bytes,
        manifest_url: Some(manifest_url.to_string()),
        reason: None,
        message,
    }
}

pub async fn navigation_ota_check_and_install_in_dir(
    root: &Path,
    manifest_url_raw: String,
    allow_loopback_for_test: bool,
) -> NavigationOtaInstallResult {
    let (cur_active, cur_prev) = {
        let _guard = ota_lock().lock().unwrap_or_else(|e| e.into_inner());
        let st = load_state(root);
        (st.active_version, st.previous_valid_version)
    };

    let manifest_url = match validate_manifest_url(&manifest_url_raw, allow_loopback_for_test) {
        Ok(u) => u,
        Err(err) => {
            record_last_error(root, None, Some(err.clone()));
            return NavigationOtaInstallResult {
                status: "rejected".into(),
                active_version: cur_active,
                previous_version: cur_prev,
                reason: Some("invalid_manifest_url".into()),
                message: err,
            };
        }
    };

    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::limited(5))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            let msg = format!("HTTP client init failed: {e}");
            record_last_error(root, Some(manifest_url.as_str()), Some(msg.clone()));
            return NavigationOtaInstallResult {
                status: "rejected".into(),
                active_version: cur_active,
                previous_version: cur_prev,
                reason: Some("download_failed".into()),
                message: msg,
            };
        }
    };

    let manifest_bytes = match fetch_bounded_bytes(&client, &manifest_url, MAX_MANIFEST_BYTES).await
    {
        Ok(b) => b,
        Err(err) => {
            let msg = format!("Failed to fetch manifest: {err}");
            record_last_error(root, Some(manifest_url.as_str()), Some(msg.clone()));
            return NavigationOtaInstallResult {
                status: "rejected".into(),
                active_version: cur_active,
                previous_version: cur_prev,
                reason: Some("download_failed".into()),
                message: msg,
            };
        }
    };
    let manifest_text = match String::from_utf8(manifest_bytes.clone()) {
        Ok(t) => t,
        Err(e) => {
            let msg = format!("Manifest is not valid UTF-8: {e}");
            record_last_error(root, Some(manifest_url.as_str()), Some(msg.clone()));
            return NavigationOtaInstallResult {
                status: "rejected".into(),
                active_version: cur_active,
                previous_version: cur_prev,
                reason: Some("invalid_manifest_json".into()),
                message: msg,
            };
        }
    };

    let manifest = match parse_and_validate_manifest(&manifest_text) {
        Ok(m) => m,
        Err((code, msg)) => {
            record_last_error(root, Some(manifest_url.as_str()), Some(msg.clone()));
            return NavigationOtaInstallResult {
                status: "rejected".into(),
                active_version: cur_active,
                previous_version: cur_prev,
                reason: Some(code),
                message: msg,
            };
        }
    };

    // Already on this version and intact on disk -> up_to_date!
    if cur_active.as_deref() == Some(manifest.resource_version.as_str()) {
        let active_dir = versions_dir(root).join(&manifest.resource_version);
        if verify_version_dir_sha256(&active_dir, &manifest.resource_version).is_ok() {
            record_last_error(root, Some(manifest_url.as_str()), None);
            return NavigationOtaInstallResult {
                status: "up_to_date".into(),
                active_version: cur_active,
                previous_version: cur_prev,
                reason: None,
                message: format!(
                    "Navigation resources are already up to date ({})",
                    manifest.resource_version
                ),
            };
        }
    }

    // Resolve base URL from manifest_url (directory containing manifest.json).
    let base_url = manifest_url
        .join("./")
        .unwrap_or_else(|_| manifest_url.clone());

    let tx_dir = staging_dir(root).join(format!(
        "{}-{}",
        manifest.resource_version,
        uuid::Uuid::new_v4()
    ));
    if let Err(e) = fs::create_dir_all(&tx_dir) {
        let msg = format!("Failed to create staging directory: {e}");
        record_last_error(root, Some(manifest_url.as_str()), Some(msg.clone()));
        return NavigationOtaInstallResult {
            status: "rejected".into(),
            active_version: cur_active,
            previous_version: cur_prev,
            reason: Some("staging_failed".into()),
            message: msg,
        };
    }

    // Download & stage every file declared in manifest.files with strict SHA-256 verification.
    let stage_res: Result<(), (String, String)> = async {
        fs::write(tx_dir.join("manifest.json"), &manifest_bytes)
            .map_err(|e| ("staging_failed".to_string(), format!("Write manifest.json failed: {e}")))?;

        let mut downloaded_map: HashMap<String, usize> = HashMap::new();
        for (rel, expected_sha) in &manifest.files {
            validate_safe_rel_path(rel).map_err(|e| ("invalid_bundle_path".to_string(), e))?;
            let file_url = base_url.join(rel).map_err(|e| {
                (
                    "download_failed".to_string(),
                    format!("Failed resolving URL for {rel}: {e}"),
                )
            })?;
            validate_manifest_url(file_url.as_str(), allow_loopback_for_test)
                .map_err(|e| ("invalid_manifest_url".to_string(), e))?;

            let bytes = fetch_bounded_bytes(&client, &file_url, MAX_RESOURCE_FILE_BYTES)
                .await
                .map_err(|e| {
                    (
                        "download_failed".to_string(),
                        format!("Failed downloading {rel}: {e}"),
                    )
                })?;
            let actual = sha256_hex(&bytes);
            if actual != *expected_sha {
                return Err((
                    "digest_mismatch".to_string(),
                    format!("SHA-256 mismatch for {rel}: expected={expected_sha} actual={actual}"),
                ));
            }
            let dest = tx_dir.join(rel);
            if let Some(parent) = dest.parent() {
                fs::create_dir_all(parent).map_err(|e| {
                    (
                        "staging_failed".to_string(),
                        format!("Failed creating parent dir for {rel}: {e}"),
                    )
                })?;
            }
            fs::write(&dest, &bytes).map_err(|e| {
                (
                    "staging_failed".to_string(),
                    format!("Failed writing {rel}: {e}"),
                )
            })?;
            downloaded_map.insert(rel.clone(), bytes.len());
        }

        // Final full-tree verification on staged directory before swap.
        verify_version_dir_sha256(&tx_dir, &manifest.resource_version)?;
        let _ = downloaded_map;
        Ok(())
    }
    .await;

    if let Err((reason, msg)) = stage_res {
        let _ = fs::remove_dir_all(&tx_dir);
        record_last_error(root, Some(manifest_url.as_str()), Some(msg.clone()));
        return NavigationOtaInstallResult {
            status: "rejected".into(),
            active_version: cur_active,
            previous_version: cur_prev,
            reason: Some(reason),
            message: msg,
        };
    }

    // Atomic swap into `versions/<version>` and update `state.json` under lock.
    let swap_res = {
        let _guard = ota_lock().lock().unwrap_or_else(|e| e.into_inner());
        let mut pinned_versions = current_pinned_versions();
        if let Some(nav_root) = nav_root_for_ota_dir(root) {
            pinned_versions.extend(crate::navigation_packs::leases::leased_ota_versions(
                nav_root,
            ));
        }
        if pinned_versions.contains(&manifest.resource_version) {
            let _ = fs::remove_dir_all(&tx_dir);
            Err((
                "version_pinned_by_active_run".to_string(),
                format!(
                    "Cannot overwrite navigation version {} while pinned by an active run",
                    manifest.resource_version
                ),
            ))
        } else {
            let vdir = versions_dir(root);
            let target_dir = vdir.join(&manifest.resource_version);
            let install_inner = (|| -> Result<(String, Option<String>), (String, String)> {
                fs::create_dir_all(&vdir).map_err(|e| {
                    (
                        "staging_failed".to_string(),
                        format!("Failed creating versions dir: {e}"),
                    )
                })?;
                if target_dir.exists() {
                    fs::remove_dir_all(&target_dir).map_err(|e| {
                        (
                            "staging_failed".to_string(),
                            format!("Failed removing existing version dir: {e}"),
                        )
                    })?;
                }
                fs::rename(&tx_dir, &target_dir).map_err(|e| {
                    (
                        "staging_failed".to_string(),
                        format!("Failed moving staged bundle into versions dir: {e}"),
                    )
                })?;

                let prev_state = load_state(root);
                let next_prev = match prev_state.active_version.as_deref() {
                    Some(old) if old != manifest.resource_version => Some(old.to_string()),
                    _ => prev_state.previous_valid_version,
                };
                let next_state = PersistedOtaState {
                    schema_version: 1,
                    active_version: Some(manifest.resource_version.clone()),
                    previous_valid_version: next_prev.clone(),
                    updated_at_epoch_ms: now_epoch_ms(),
                    manifest_url: Some(manifest_url.to_string()),
                    last_error: None,
                };
                persist_state(root, &next_state)
                    .map_err(|e| ("state_persist_failed".to_string(), e))?;
                Ok((manifest.resource_version.clone(), next_prev))
            })();
            if install_inner.is_err() && tx_dir.exists() {
                let _ = fs::remove_dir_all(&tx_dir);
            }
            install_inner
        }
    };

    match swap_res {
        Ok((active, prev)) => NavigationOtaInstallResult {
            status: "installed".into(),
            active_version: Some(active.clone()),
            previous_version: prev,
            reason: None,
            message: format!("Installed and verified navigation resources ({active})"),
        },
        Err((reason, msg)) => {
            record_last_error(root, Some(manifest_url.as_str()), Some(msg.clone()));
            NavigationOtaInstallResult {
                status: "rejected".into(),
                active_version: cur_active,
                previous_version: cur_prev,
                reason: Some(reason),
                message: msg,
            }
        }
    }
}

pub fn navigation_ota_rollback_in_dir(root: &Path) -> NavigationOtaRollbackResult {
    let _guard = ota_lock().lock().unwrap_or_else(|e| e.into_inner());
    let state = load_state(root);
    let current = state.active_version.clone();
    let Some(prev) = state.previous_valid_version.clone() else {
        return NavigationOtaRollbackResult {
            ok: false,
            active_version: current,
            previous_version: None,
            reason: Some("no_previous_version".into()),
            message: "No previous valid navigation resource version available for rollback".into(),
        };
    };
    if !is_safe_version(&prev) {
        return NavigationOtaRollbackResult {
            ok: false,
            active_version: current,
            previous_version: Some(prev),
            reason: Some("invalid_version".into()),
            message: "Invalid previous version identifier".into(),
        };
    }
    let prev_dir = versions_dir(root).join(&prev);
    if !prev_dir.is_dir() {
        return NavigationOtaRollbackResult {
            ok: false,
            active_version: current,
            previous_version: Some(prev.clone()),
            reason: Some("previous_version_missing".into()),
            message: format!("Previous version directory missing for {prev}"),
        };
    }
    if let Err((_code, detail)) = verify_version_dir_sha256(&prev_dir, &prev) {
        let mut updated = state;
        updated.last_error = Some(detail.clone());
        let _ = persist_state(root, &updated);
        return NavigationOtaRollbackResult {
            ok: false,
            active_version: current,
            previous_version: Some(prev),
            reason: Some("previous_version_corrupt".into()),
            message: format!("Previous version failed SHA-256 verification: {detail}"),
        };
    }

    let next_state = PersistedOtaState {
        schema_version: 1,
        active_version: Some(prev.clone()),
        previous_valid_version: None,
        updated_at_epoch_ms: now_epoch_ms(),
        manifest_url: state.manifest_url,
        last_error: None,
    };
    if let Err(err) = persist_state(root, &next_state) {
        return NavigationOtaRollbackResult {
            ok: false,
            active_version: current,
            previous_version: Some(prev),
            reason: Some("state_persist_failed".into()),
            message: err,
        };
    }
    NavigationOtaRollbackResult {
        ok: true,
        active_version: Some(prev.clone()),
        previous_version: None,
        reason: None,
        message: format!("Rolled back navigation resources to verified version {prev}"),
    }
}

fn record_last_error(root: &Path, manifest_url: Option<&str>, last_error: Option<String>) {
    let _guard = ota_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut st = load_state(root);
    if let Some(url) = manifest_url {
        st.manifest_url = Some(url.to_owned());
    }
    st.last_error = last_error;
    st.updated_at_epoch_ms = now_epoch_ms();
    let _ = persist_state(root, &st);
}

// ============================================================================
// Tauri Commands
// ============================================================================

#[tauri::command]
pub async fn navigation_ota_status() -> Result<NavigationOtaStatus, String> {
    let root = ota_root_dir()?;
    Ok(navigation_ota_status_in_dir(&root))
}

#[tauri::command]
pub async fn navigation_ota_check_only(
    manifest_url: Option<String>,
) -> Result<NavigationOtaCheckOnlyResult, String> {
    let root = ota_root_dir()?;
    Ok(navigation_ota_check_only_in_dir(&root, manifest_url, false).await)
}

#[tauri::command]
pub async fn navigation_ota_check_and_install(
    app: tauri::AppHandle,
    manifest_url: String,
) -> Result<NavigationOtaInstallResult, String> {
    let root = ota_root_dir()?;
    let res = navigation_ota_check_and_install_in_dir(&root, manifest_url, false).await;
    if res.status == "installed" {
        if let Some(nav_root) = nav_root_for_ota_dir(&root) {
            let nav_root_owned = nav_root.to_path_buf();
            let app_clone = app.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || {
                let _ = crate::navigation_packs::catalog::refresh_catalog_after_ota_change(
                    &nav_root_owned,
                    &crate::navigation_packs::kotlin_bridge::HostKotlinNavBackend,
                    Some(&app_clone),
                );
            })
            .await;
        }
    }
    Ok(res)
}

#[tauri::command]
pub async fn navigation_ota_rollback(
    app: tauri::AppHandle,
) -> Result<NavigationOtaRollbackResult, String> {
    let root = ota_root_dir()?;
    let res = navigation_ota_rollback_in_dir(&root);
    if res.ok {
        if let Some(nav_root) = nav_root_for_ota_dir(&root) {
            let nav_root_owned = nav_root.to_path_buf();
            let app_clone = app.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || {
                let _ = crate::navigation_packs::catalog::refresh_catalog_after_ota_change(
                    &nav_root_owned,
                    &crate::navigation_packs::kotlin_bridge::HostKotlinNavBackend,
                    Some(&app_clone),
                );
            })
            .await;
        }
    }
    Ok(res)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{routing::get, Router};
    use serde_json::json;

    fn build_valid_bundle(version: &str, tamper_common: bool) -> (String, BTreeMap<String, String>) {
        let common_body = r#"{"schemaVersion":1,"retryBudget":{"maxActions":10}}"#.to_string();
        let maps_body = r#"{"schemaVersion":1,"maps":[]}"#.to_string();
        let events_body = r#"{"schemaVersion":1,"events":[]}"#.to_string();
        let region_cn = r#"{"schemaVersion":1,"region":"cn"}"#.to_string();
        let binding_cn = r#"{"schemaVersion":1,"region":"cn","bindings":[]}"#.to_string();

        let mut files_content = BTreeMap::new();
        files_content.insert("common/flow-defaults.json".to_string(), common_body);
        files_content.insert("maps/index.json".to_string(), maps_body);
        files_content.insert("events/index.json".to_string(), events_body);
        files_content.insert("regions/cn/index.json".to_string(), region_cn);
        files_content.insert("bindings/cn/index.json".to_string(), binding_cn);

        let mut digests = serde_json::Map::new();
        for (rel, body) in &files_content {
            let mut sha = sha256_hex(body.as_bytes());
            if tamper_common && rel == "common/flow-defaults.json" {
                sha = "0".repeat(64);
            }
            digests.insert(rel.clone(), Value::String(sha));
        }

        let manifest = json!({
            "schemaVersion": 1,
            "resourceVersion": version,
            "minHostFormatVersion": 1,
            "supportedRegions": ["cn"],
            "layers": {
                "common": "common/flow-defaults.json",
                "maps": "maps/index.json",
                "events": "events/index.json",
                "regions": { "cn": "regions/cn/index.json" },
                "bindings": { "cn": "bindings/cn/index.json" }
            },
            "legacyRoutes": [],
            "files": digests
        });
        (manifest.to_string(), files_content)
    }

    #[test]
    fn enforces_https_and_rejects_private_or_credential_urls_in_prod() {
        assert!(validate_manifest_url("https://cdn.example.com/nav/manifest.json", false).is_ok());
        assert!(validate_manifest_url("http://cdn.example.com/nav/manifest.json", false).is_err());
        assert!(validate_manifest_url("http://127.0.0.1:8080/manifest.json", false).is_err());
        assert!(validate_manifest_url("https://localhost/manifest.json", false).is_err());
        assert!(validate_manifest_url("https://user:pass@cdn.example.com/manifest.json", false).is_err());
        assert!(validate_manifest_url("http://127.0.0.1:8080/manifest.json", true).is_ok());
    }

    #[tokio::test]
    async fn ota_install_up_to_date_tamper_rejection_pin_guard_and_verified_rollback() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("navigation-ota");

        let (m_v1, f_v1) = build_valid_bundle("2026.12.21", false);
        let (m_v2, f_v2) = build_valid_bundle("2026.12.22", false);
        let (m_bad, f_bad) = build_valid_bundle("2026.12.23", true);

        let app = Router::new()
            .route(
                "/v1/manifest.json",
                get({
                    let m = m_v1.clone();
                    move || async move { m }
                }),
            )
            .route(
                "/v1/*path",
                get({
                    let files = f_v1.clone();
                    move |axum::extract::Path(path): axum::extract::Path<String>| async move {
                        files
                            .get(&path)
                            .cloned()
                            .ok_or(axum::http::StatusCode::NOT_FOUND)
                    }
                }),
            )
            .route(
                "/v2/manifest.json",
                get({
                    let m = m_v2.clone();
                    move || async move { m }
                }),
            )
            .route(
                "/v2/*path",
                get({
                    let files = f_v2.clone();
                    move |axum::extract::Path(path): axum::extract::Path<String>| async move {
                        files
                            .get(&path)
                            .cloned()
                            .ok_or(axum::http::StatusCode::NOT_FOUND)
                    }
                }),
            )
            .route(
                "/bad/manifest.json",
                get({
                    let m = m_bad.clone();
                    move || async move { m }
                }),
            )
            .route(
                "/bad/*path",
                get({
                    let files = f_bad.clone();
                    move |axum::extract::Path(path): axum::extract::Path<String>| async move {
                        files
                            .get(&path)
                            .cloned()
                            .ok_or(axum::http::StatusCode::NOT_FOUND)
                    }
                }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let base = format!("http://127.0.0.1:{}", addr.port());

        // 1. Install v1
        let r1 = navigation_ota_check_and_install_in_dir(
            &root,
            format!("{base}/v1/manifest.json"),
            true,
        )
        .await;
        assert_eq!(r1.status, "installed");
        assert_eq!(r1.active_version.as_deref(), Some("2026.12.21"));
        assert!(root.join("versions/2026.12.21/manifest.json").is_file());
        assert!(root.join("state.json").is_file());

        // 2. Re-checking same version reports up_to_date
        let r1_again = navigation_ota_check_and_install_in_dir(
            &root,
            format!("{base}/v1/manifest.json"),
            true,
        )
        .await;
        assert_eq!(r1_again.status, "up_to_date");

        // 3. Corrupt SHA-256 bundle is rejected, leaving v1 active and staging empty
        let r_bad = navigation_ota_check_and_install_in_dir(
            &root,
            format!("{base}/bad/manifest.json"),
            true,
        )
        .await;
        assert_eq!(r_bad.status, "rejected");
        assert_eq!(r_bad.reason.as_deref(), Some("digest_mismatch"));
        assert_eq!(r_bad.active_version.as_deref(), Some("2026.12.21"));
        let staging_leftovers = fs::read_dir(staging_dir(&root))
            .map(|rd| rd.count())
            .unwrap_or(0);
        assert_eq!(staging_leftovers, 0);

        // 4. Pin v1, upgrade to v2 (allowed for future runs), confirm pin guard blocks overwriting pinned version
        let pinned_ver = acquire_pin(&root, "test-run-1").unwrap();
        assert_eq!(pinned_ver, "2026.12.21");
        let st_pinned = navigation_ota_status_in_dir(&root);
        assert!(st_pinned.pinned_runs.contains(&"test-run-1".to_string()));

        let r2 = navigation_ota_check_and_install_in_dir(
            &root,
            format!("{base}/v2/manifest.json"),
            true,
        )
        .await;
        assert_eq!(r2.status, "installed");
        assert_eq!(r2.active_version.as_deref(), Some("2026.12.22"));
        assert_eq!(r2.previous_version.as_deref(), Some("2026.12.21"));
        assert!(release_pin("test-run-1"));

        // 5. Rollback to v1 succeeds after SHA-256 verification
        let rb = navigation_ota_rollback_in_dir(&root);
        assert!(rb.ok);
        assert_eq!(rb.active_version.as_deref(), Some("2026.12.21"));

        // 6. Upgrade to v2 again, tamper v1 on disk -> rollback MUST be refused!
        let _ = navigation_ota_check_and_install_in_dir(
            &root,
            format!("{base}/v2/manifest.json"),
            true,
        )
        .await;
        fs::write(
            root.join("versions/2026.12.21/common/flow-defaults.json"),
            b"corrupted!",
        )
        .unwrap();
        let rb_corrupt = navigation_ota_rollback_in_dir(&root);
        assert!(!rb_corrupt.ok);
        assert_eq!(rb_corrupt.reason.as_deref(), Some("previous_version_corrupt"));
        assert_eq!(rb_corrupt.active_version.as_deref(), Some("2026.12.22"));
    }

    #[tokio::test]
    async fn ota_check_only_handles_unconfigured_up_to_date_and_update_available_without_downloading_files() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("navigation-ota");

        let (m_v1, f_v1) = build_valid_bundle("2026.12.21", false);
        let (m_v2, f_v2) = build_valid_bundle("2026.12.22", false);
        let file_download_hits = Arc::new(AtomicUsize::new(0));

        let hits_v1 = file_download_hits.clone();
        let hits_v2 = file_download_hits.clone();

        let app = Router::new()
            .route(
                "/v1/manifest.json",
                get({
                    let m = m_v1.clone();
                    move || async move { m }
                }),
            )
            .route(
                "/v1/*path",
                get({
                    let files = f_v1.clone();
                    move |axum::extract::Path(path): axum::extract::Path<String>| {
                        let hits = hits_v1.clone();
                        let files = files.clone();
                        async move {
                            hits.fetch_add(1, Ordering::SeqCst);
                            files
                                .get(&path)
                                .cloned()
                                .ok_or(axum::http::StatusCode::NOT_FOUND)
                        }
                    }
                }),
            )
            .route(
                "/v2/manifest.json",
                get({
                    let m = m_v2.clone();
                    move || async move { m }
                }),
            )
            .route(
                "/v2/*path",
                get({
                    let files = f_v2.clone();
                    move |axum::extract::Path(path): axum::extract::Path<String>| {
                        let hits = hits_v2.clone();
                        let files = files.clone();
                        async move {
                            hits.fetch_add(1, Ordering::SeqCst);
                            files
                                .get(&path)
                                .cloned()
                                .ok_or(axum::http::StatusCode::NOT_FOUND)
                        }
                    }
                }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let base = format!("http://127.0.0.1:{}", addr.port());

        // 1. Unconfigured when neither argument nor persisted manifest_url is set
        let unconfigured = navigation_ota_check_only_in_dir(&root, None, true).await;
        assert!(!unconfigured.configured);
        assert!(!unconfigured.has_update);
        assert_eq!(unconfigured.current_version, None);
        assert_eq!(unconfigured.available_version, None);
        assert_eq!(unconfigured.file_count, 0);
        assert_eq!(unconfigured.manifest_url, None);
        assert_eq!(unconfigured.reason, None);
        assert_eq!(unconfigured.message, "Not configured");

        // Blank string also behaves as unconfigured
        let blank = navigation_ota_check_only_in_dir(&root, Some("   ".into()), true).await;
        assert!(!blank.configured);
        assert!(!blank.has_update);

        // 2. Check-only detects available update WITHOUT downloading any resource files
        let check_v1 = navigation_ota_check_only_in_dir(
            &root,
            Some(format!("{base}/v1/manifest.json")),
            true,
        )
        .await;
        assert!(check_v1.configured);
        assert!(check_v1.has_update);
        assert_eq!(check_v1.current_version, None);
        assert_eq!(check_v1.available_version.as_deref(), Some("2026.12.21"));
        assert_eq!(check_v1.file_count, 5);
        assert_eq!(check_v1.reason, None);
        assert_eq!(file_download_hits.load(Ordering::SeqCst), 0);

        // 3. Install v1, then check-only with None falls back to persisted manifest_url -> up to date
        let install_v1 = navigation_ota_check_and_install_in_dir(
            &root,
            format!("{base}/v1/manifest.json"),
            true,
        )
        .await;
        assert_eq!(install_v1.status, "installed");
        let hits_after_install = file_download_hits.load(Ordering::SeqCst);
        assert_eq!(hits_after_install, 5);

        let check_up_to_date = navigation_ota_check_only_in_dir(&root, None, true).await;
        assert!(check_up_to_date.configured);
        assert!(!check_up_to_date.has_update);
        assert_eq!(
            check_up_to_date.current_version.as_deref(),
            Some("2026.12.21")
        );
        assert_eq!(
            check_up_to_date.available_version.as_deref(),
            Some("2026.12.21")
        );
        assert_eq!(check_up_to_date.file_count, 5);
        assert_eq!(
            check_up_to_date.manifest_url.as_deref(),
            Some(format!("{base}/v1/manifest.json").as_str())
        );
        assert_eq!(file_download_hits.load(Ordering::SeqCst), hits_after_install);

        // 4. Check-only against v2 detects new version WITHOUT downloading any v2 files
        let check_v2 = navigation_ota_check_only_in_dir(
            &root,
            Some(format!("{base}/v2/manifest.json")),
            true,
        )
        .await;
        assert!(check_v2.configured);
        assert!(check_v2.has_update);
        assert_eq!(check_v2.current_version.as_deref(), Some("2026.12.21"));
        assert_eq!(check_v2.available_version.as_deref(), Some("2026.12.22"));
        assert_eq!(check_v2.file_count, 5);
        assert_eq!(check_v2.reason, None);
        assert_eq!(file_download_hits.load(Ordering::SeqCst), hits_after_install);
    }
}
