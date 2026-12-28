//! Phase 2 Avatar Vision v2 OTA Updater & Path Resolver (Rust host).
//!
//! Storage layout under `<app_data>/avatar-vision/`:
//! - `state.json`                        Active/previous version pointer & metadata
//! - `models/<sha256>.onnx`              Content-addressed ONNX model cache (reused across index-only updates)
//! - `versions/<modelVer>__<indexVer>/`  Immutable verified bundle directories:
//!     - `bundle_meta.json`              Verified model + index metadata snapshot
//!     - `<model.filename>`              Hard-linked (or copied) ONNX model
//!     - `index/index_manifest.json`     5-partition FP16 index manifest
//!     - `index/index_servant_square.fp16`
//!     - `index/index_ce_square.fp16`
//!     - `index/index_ce_strip.fp16`
//!     - `index/index_servant_status.fp16`
//!     - `index/index_servant_command.fp16`
//! - `staging/<ver>-<uuid>/`             Atomic download/extract/verify staging (cleaned on failure)
//!
//! Security & integrity guarantees:
//! - Production URLs strictly enforce `https://`, reject embedded credentials, and reject private/loopback/local hosts.
//! - Manifest checks `schemaVersion == 2` and `minAppFormatVersion <= 2`.
//! - Strict Zip Slip defense rejects path traversal (`..`, `\`, `:`, leading `/`, symlinks, unexpected subdirectories).
//! - Full size & SHA-256 verification of model `.onnx`, index ZIP, extracted `index_manifest.json`
//!   (`schema_version == 2`, `model_sha256 == manifest.model.sha256`), and all 5 `.fp16` partitions
//!   before atomic directory rename and atomic `state.json` replacement.
//! - Active-run pins (`pin_run` / `unpin_run`) protect active versions from in-place overwrite or GC.
//! - Rollback re-verifies full SHA-256 of `previousValidVersion` before switching `state.json`.

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::Read;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;
#[cfg(test)]
use sha2::{Digest, Sha256};
use url::Url;

use crate::automation_component::{
    self, build_route_plan, load_accelerator_config, normalize_custom_proxy_prefix,
    rewrite_upstream_url, GitHubAcceleratorConfig,
};
use crate::pinned_downloader::{
    build_public_http_client, download_pinned_file, sha256_file, PinnedDownloadOptions,
};

pub const DEFAULT_MANIFEST_URL: &str =
    "https://github.com/Heptagon196/FGAA-vision-data/releases/download/avatar-vision-v3/avatar-vision-manifest.json";
pub const PROGRESS_EVENT_NAME: &str = "avatar-vision-ota-progress";

const MIN_SUPPORTED_SCHEMA_VERSION: i64 = 2;
const SUPPORTED_SCHEMA_VERSION: i64 = 3;
const SUPPORTED_APP_FORMAT_VERSION: i64 = 3;

fn is_supported_schema_version(v: i64) -> bool {
    (MIN_SUPPORTED_SCHEMA_VERSION..=SUPPORTED_SCHEMA_VERSION).contains(&v)
}
const RETAIN_VERSIONS: usize = 2;

const MAX_MANIFEST_BYTES: usize = 1_048_576; // 1 MiB
const MAX_MODEL_BYTES: u64 = 64 * 1024 * 1024; // 64 MiB
const MAX_INDEX_ZIP_BYTES: u64 = 64 * 1024 * 1024; // 64 MiB
const MAX_EXTRACTED_INDEX_MANIFEST_BYTES: u64 = 32 * 1024 * 1024; // 32 MiB
const MAX_EXTRACTED_PARTITION_BYTES: u64 = 32 * 1024 * 1024; // 32 MiB
const MAX_EXTRACTED_VISION_CONFIG_BYTES: u64 = 256 * 1024; // 256 KiB

const DEFAULT_HF_MIRRORS: &[&str] = &["https://huggingface.co", "https://hf-mirror.com"];
const REQUIRED_PARTITIONS: &[&str] = &[
    "servant_square",
    "ce_square",
    "ce_strip",
    "servant_status",
    "servant_command",
];

static OTA_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static ACTIVE_RUN_PINS: OnceLock<Mutex<BTreeMap<String, String>>> = OnceLock::new();

fn ota_lock() -> &'static Mutex<()> {
    OTA_LOCK.get_or_init(|| Mutex::new(()))
}

fn active_run_pins() -> &'static Mutex<BTreeMap<String, String>> {
    ACTIVE_RUN_PINS.get_or_init(|| Mutex::new(BTreeMap::new()))
}

// ============================================================================
// Persisted State & IPC DTOs (exact camelCase contract shared with frontend)
// ============================================================================

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedAvatarOtaState {
    #[serde(default = "default_schema_version")]
    schema_version: i64,
    #[serde(default)]
    active_version: Option<String>,
    #[serde(default)]
    previous_valid_version: Option<String>,
    #[serde(default)]
    model_version: Option<String>,
    #[serde(default)]
    model_sha256: Option<String>,
    #[serde(default)]
    index_version: Option<String>,
    #[serde(default)]
    updated_at_epoch_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    manifest_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_error: Option<String>,
}

fn default_schema_version() -> i64 {
    SUPPORTED_SCHEMA_VERSION
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PartitionDigestSpec {
    file: String,
    size_bytes: u64,
    sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BundleMeta {
    schema_version: i64,
    bundle_version: String,
    model_version: String,
    model_filename: String,
    model_bytes: u64,
    model_sha256: String,
    index_version: String,
    index_zip_sha256: String,
    partitions: BTreeMap<String, PartitionDigestSpec>,
    installed_at_epoch_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AvatarVisionOtaProgress {
    pub phase: String,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub percent: Option<f64>,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AvatarVisionOtaStatus {
    pub active_version: Option<String>,
    pub previous_version: Option<String>,
    pub active_root: Option<String>,
    /// "ota" | "bundled" | "unavailable"
    pub source: String,
    pub model_version: Option<String>,
    pub model_sha256: Option<String>,
    pub index_version: Option<String>,
    pub manifest_url: String,
    pub pinned_runs: Vec<String>,
    pub can_rollback: bool,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AvatarVisionOtaCheckResult {
    pub configured: bool,
    pub has_update: bool,
    pub current_version: Option<String>,
    pub available_version: Option<String>,
    pub current_index_version: Option<String>,
    pub available_index_version: Option<String>,
    pub requires_model_download: bool,
    pub estimated_bytes: Option<u64>,
    pub manifest_url: String,
    pub reason: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AvatarVisionOtaInstallResult {
    /// "installed" | "up_to_date" | "rejected"
    pub status: String,
    pub active_version: Option<String>,
    pub previous_version: Option<String>,
    pub index_version: Option<String>,
    pub model_sha256: Option<String>,
    pub reason: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AvatarVisionOtaRollbackResult {
    pub ok: bool,
    pub active_version: Option<String>,
    pub previous_version: Option<String>,
    pub reason: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone)]
struct ParsedModelSpec {
    version: String,
    filename: String,
    bytes: u64,
    sha256: String,
    candidate_urls: Vec<String>,
}

#[derive(Debug, Clone)]
struct ParsedIndexSpec {
    version: String,
    asset_url: String,
    bytes: u64,
    sha256: String,
    partitions: BTreeMap<String, PartitionDigestSpec>,
}

#[derive(Debug, Clone)]
struct ParsedAvatarManifest {
    bundle_version: String,
    model: ParsedModelSpec,
    index: ParsedIndexSpec,
}

#[derive(Debug, Clone)]
struct BundledBundleInfo {
    dir: PathBuf,
    bundle_version: String,
    model_version: String,
    model_sha256: String,
    index_version: String,
}

// ============================================================================
// Helpers: Paths, Validation, Hashing & Atomic Persistence
// ============================================================================

fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn avatar_vision_root(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("avatar-vision")
}

fn ota_root_dir() -> Result<PathBuf, String> {
    Ok(avatar_vision_root(&crate::commands::utils::get_app_data_dir()?))
}

fn models_dir(root: &Path) -> PathBuf {
    root.join("models")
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

fn model_cache_path(root: &Path, sha256: &str) -> PathBuf {
    models_dir(root).join(format!("{}.onnx", sha256.to_ascii_lowercase()))
}

#[cfg(test)]
fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn is_safe_version(version: &str) -> bool {
    let bytes = version.as_bytes();
    if bytes.is_empty() || bytes.len() > 96 {
        return false;
    }
    if !bytes[0].is_ascii_alphanumeric() {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn is_safe_single_filename(name: &str) -> bool {
    if name.is_empty()
        || name.len() > 128
        || name == "."
        || name == ".."
        || name.contains(['/', '\\', ':', '\0'])
    {
        return false;
    }
    name.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_safe_hf_segment_path(rel: &str) -> bool {
    if rel.is_empty()
        || rel.contains(['\\', ':', '\0'])
        || rel.starts_with('/')
        || rel.ends_with('/')
    {
        return false;
    }
    rel.split('/').all(|seg| {
        !seg.is_empty()
            && seg != "."
            && seg != ".."
            && seg
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    })
}

pub(crate) fn validate_remote_url(raw: &str, allow_loopback_for_test: bool) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("invalid_url: URL cannot be empty".to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|e| format!("invalid_url: Invalid URL ({e})"))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("invalid_url: Credentials in URL are forbidden".to_string());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "invalid_url: Missing host".to_string())?
        .to_ascii_lowercase();

    if allow_loopback_for_test {
        if !matches!(parsed.scheme(), "https" | "http") {
            return Err("invalid_url: Unsupported scheme".to_string());
        }
        if parsed.scheme() == "http"
            && host != "127.0.0.1"
            && host != "localhost"
            && host != "[::1]"
            && host != "::1"
        {
            return Err("invalid_url: Plain http:// is only allowed for loopback tests".to_string());
        }
        return Ok(parsed);
    }

    if parsed.scheme() != "https" {
        return Err("invalid_url: Production URL must use https://".to_string());
    }
    if host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
        || host == "ip6-localhost"
    {
        return Err(format!(
            "invalid_url: Local/private host '{host}' is forbidden"
        ));
    }
    if let Ok(ip) = host.trim_matches(['[', ']']).parse::<IpAddr>() {
        if crate::fgaa_web_tools::is_disallowed_ip(ip) {
            return Err(format!(
                "invalid_url: Private/loopback IP '{ip}' is forbidden"
            ));
        }
    }
    Ok(parsed)
}

fn is_github_host(url: &Url) -> bool {
    matches!(
        url.host_str().map(|h| h.to_ascii_lowercase()).as_deref(),
        Some("github.com" | "raw.githubusercontent.com" | "objects.githubusercontent.com")
    )
}

fn load_state(root: &Path) -> PersistedAvatarOtaState {
    let path = state_file_path(root);
    let Ok(text) = fs::read_to_string(&path) else {
        return PersistedAvatarOtaState::default();
    };
    serde_json::from_str::<PersistedAvatarOtaState>(&text).unwrap_or_default()
}

fn persist_state(root: &Path, state: &PersistedAvatarOtaState) -> Result<(), String> {
    fs::create_dir_all(root).map_err(|e| format!("Failed to create avatar-vision root dir: {e}"))?;
    let bytes = serde_json::to_vec_pretty(state).map_err(|e| e.to_string())?;
    let dest = state_file_path(root);
    let tmp = root.join(format!("state.json.tmp.{}", uuid::Uuid::new_v4()));
    fs::write(&tmp, &bytes).map_err(|e| format!("Failed to write state temp file: {e}"))?;
    if let Err(err) = fs::rename(&tmp, &dest) {
        if dest.exists() {
            let _ = fs::remove_file(&dest);
            fs::rename(&tmp, &dest).map_err(|e2| {
                let _ = fs::remove_file(&tmp);
                format!("Failed to persist avatar-vision state: {err} / {e2}")
            })?;
        } else {
            let _ = fs::remove_file(&tmp);
            return Err(format!("Failed to persist avatar-vision state: {err}"));
        }
    }
    Ok(())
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

fn emit_progress(
    app: Option<&tauri::AppHandle>,
    phase: &str,
    downloaded_bytes: u64,
    total_bytes: u64,
    detail: impl Into<String>,
) {
    let Some(app) = app else {
        return;
    };
    let percent = if total_bytes > 0 {
        Some(((downloaded_bytes as f64 / total_bytes as f64) * 100.0).clamp(0.0, 100.0))
    } else {
        None
    };
    let payload = AvatarVisionOtaProgress {
        phase: phase.to_string(),
        downloaded_bytes,
        total_bytes,
        percent,
        detail: detail.into(),
    };
    let _ = crate::commands::utils::emit_to_webview_if_ready(app, PROGRESS_EVENT_NAME, payload);
}

// ============================================================================
// Active-Run Pinning
// ============================================================================

/// Pin the currently active avatar-vision OTA version for `run_id` so concurrent updates cannot
/// overwrite or garbage-collect it while a task is executing.
pub fn pin_run(root: &Path, run_id: &str) -> Option<String> {
    let _guard = ota_lock().lock().unwrap_or_else(|e| e.into_inner());
    let state = load_state(root);
    let active = state.active_version.filter(|v| is_safe_version(v))?;
    let mut pins = active_run_pins().lock().unwrap_or_else(|e| e.into_inner());
    pins.insert(run_id.to_owned(), active.clone());
    Some(active)
}

/// Release a previously acquired run pin.
pub fn unpin_run(run_id: &str) -> bool {
    let mut pins = active_run_pins().lock().unwrap_or_else(|e| e.into_inner());
    pins.remove(run_id).is_some()
}

/// RAII guard that pins the active avatar-vision OTA version for the lifetime of a run.
pub struct AvatarVisionPinGuard {
    run_id: Option<String>,
}

impl AvatarVisionPinGuard {
    pub fn acquire_default(run_id: impl Into<String>) -> Self {
        let run_id = run_id.into();
        let pinned = ota_root_dir()
            .ok()
            .and_then(|root| pin_run(&root, &run_id))
            .is_some();
        Self {
            run_id: pinned.then_some(run_id),
        }
    }
}

impl Drop for AvatarVisionPinGuard {
    fn drop(&mut self) {
        if let Some(id) = self.run_id.take() {
            unpin_run(&id);
        }
    }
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

// ============================================================================
// Manifest & Bundle Verification
// ============================================================================

fn parse_and_validate_manifest(
    raw_text: &str,
    allow_loopback_for_test: bool,
) -> Result<ParsedAvatarManifest, (String, String)> {
    let root: Value = serde_json::from_str(raw_text).map_err(|e| {
        (
            "invalid_manifest_json".to_string(),
            format!("Invalid avatar vision manifest JSON: {e}"),
        )
    })?;
    let obj = root.as_object().ok_or_else(|| {
        (
            "invalid_manifest_json".to_string(),
            "Manifest must be a JSON object".to_string(),
        )
    })?;

    let schema_version = obj
        .get("schemaVersion")
        .and_then(|v| v.as_i64())
        .ok_or_else(|| {
            (
                "unsupported_schema".to_string(),
                "Missing schemaVersion".to_string(),
            )
        })?;
    if !is_supported_schema_version(schema_version) {
        return Err((
            "unsupported_schema".to_string(),
            format!(
                "Unsupported avatar vision manifest schemaVersion: {schema_version} (expected {MIN_SUPPORTED_SCHEMA_VERSION}..={SUPPORTED_SCHEMA_VERSION})"
            ),
        ));
    }

    let min_app = obj
        .get("minAppFormatVersion")
        .and_then(|v| v.as_i64())
        .unwrap_or(SUPPORTED_APP_FORMAT_VERSION);
    if !(1..=SUPPORTED_APP_FORMAT_VERSION).contains(&min_app) {
        return Err((
            "unsupported_schema".to_string(),
            format!(
                "Manifest requires minAppFormatVersion {min_app} > supported {SUPPORTED_APP_FORMAT_VERSION}"
            ),
        ));
    }

    let model_obj = obj
        .get("model")
        .and_then(|v| v.as_object())
        .ok_or_else(|| {
            (
                "invalid_manifest_schema".to_string(),
                "Missing model section".to_string(),
            )
        })?;

    let model_version = model_obj
        .get("version")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if !is_safe_version(&model_version) {
        return Err((
            "invalid_manifest_schema".to_string(),
            format!("Invalid model.version: '{model_version}'"),
        ));
    }

    let model_filename = model_obj
        .get("filename")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if !is_safe_single_filename(&model_filename) || !model_filename.ends_with(".onnx") {
        return Err((
            "invalid_manifest_schema".to_string(),
            format!("Invalid model.filename: '{model_filename}'"),
        ));
    }

    let model_bytes = model_obj
        .get("bytes")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    if model_bytes == 0 || model_bytes > MAX_MODEL_BYTES {
        return Err((
            "invalid_manifest_schema".to_string(),
            format!("Invalid model.bytes: {model_bytes}"),
        ));
    }

    let model_sha256 = model_obj
        .get("sha256")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    if !is_valid_sha256_hex(&model_sha256) {
        return Err((
            "invalid_manifest_schema".to_string(),
            "Invalid model.sha256".to_string(),
        ));
    }

    // Build ordered candidate URLs for the model (.onnx)
    let mut candidate_urls: Vec<String> = Vec::new();
    if let Some(direct) = model_obj
        .get("downloadUrl")
        .or_else(|| model_obj.get("assetUrl"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        validate_remote_url(direct, allow_loopback_for_test)
            .map_err(|e| ("invalid_manifest_url".to_string(), e))?;
        candidate_urls.push(direct.to_string());
    }

    let hf_repo = model_obj
        .get("hfRepo")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let hf_rev = model_obj
        .get("hfRevision")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let hf_path = model_obj
        .get("hfPath")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if let (Some(repo), Some(rev), Some(path)) = (hf_repo, hf_rev, hf_path) {
        if !is_safe_hf_segment_path(repo)
            || !is_safe_version(rev)
            || !is_safe_hf_segment_path(path)
        {
            return Err((
                "invalid_manifest_schema".to_string(),
                "Unsafe hfRepo/hfRevision/hfPath in model manifest".to_string(),
            ));
        }

        let mut mirrors: Vec<String> = model_obj
            .get("mirrors")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(|s| s.trim().trim_end_matches('/').to_string()))
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();

        if mirrors.is_empty() {
            mirrors.extend(DEFAULT_HF_MIRRORS.iter().map(|s| (*s).to_string()));
        } else if !allow_loopback_for_test {
            // Ensure both official HF and hf-mirror fallback exist when using standard Hugging Face mirrors.
            let has_hf = mirrors.iter().any(|m| m.contains("huggingface.co"));
            let has_hf_mirror = mirrors.iter().any(|m| m.contains("hf-mirror.com"));
            if has_hf && !has_hf_mirror {
                mirrors.push("https://hf-mirror.com".to_string());
            } else if has_hf_mirror && !has_hf {
                mirrors.push("https://huggingface.co".to_string());
            }
        }

        for base in mirrors {
            let full = format!("{base}/{repo}/resolve/{rev}/{path}");
            validate_remote_url(&full, allow_loopback_for_test)
                .map_err(|e| ("invalid_manifest_url".to_string(), e))?;
            if !candidate_urls.contains(&full) {
                candidate_urls.push(full);
            }
        }
    }

    if candidate_urls.is_empty() {
        return Err((
            "invalid_manifest_schema".to_string(),
            "Model manifest provides no valid download URL or Hugging Face coordinates".to_string(),
        ));
    }

    let index_obj = obj
        .get("index")
        .and_then(|v| v.as_object())
        .ok_or_else(|| {
            (
                "invalid_manifest_schema".to_string(),
                "Missing index section".to_string(),
            )
        })?;

    let index_version = index_obj
        .get("version")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if !is_safe_version(&index_version) {
        return Err((
            "invalid_manifest_schema".to_string(),
            format!("Invalid index.version: '{index_version}'"),
        ));
    }

    let index_model_sha256 = index_obj
        .get("modelSha256")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    if !is_valid_sha256_hex(&index_model_sha256) {
        return Err((
            "invalid_manifest_schema".to_string(),
            "Invalid index.modelSha256".to_string(),
        ));
    }
    if index_model_sha256 != model_sha256 {
        return Err((
            "model_index_mismatch".to_string(),
            format!(
                "Manifest index.modelSha256 ({index_model_sha256}) != model.sha256 ({model_sha256})"
            ),
        ));
    }

    let asset_url = index_obj
        .get("assetUrl")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    validate_remote_url(&asset_url, allow_loopback_for_test)
        .map_err(|e| ("invalid_manifest_url".to_string(), e))?;

    let index_bytes = index_obj
        .get("bytes")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    if index_bytes == 0 || index_bytes > MAX_INDEX_ZIP_BYTES {
        return Err((
            "invalid_manifest_schema".to_string(),
            format!("Invalid index.bytes: {index_bytes}"),
        ));
    }

    let index_sha256 = index_obj
        .get("sha256")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    if !is_valid_sha256_hex(&index_sha256) {
        return Err((
            "invalid_manifest_schema".to_string(),
            "Invalid index.sha256".to_string(),
        ));
    }

    let mut partitions = BTreeMap::new();
    if let Some(parts_obj) = index_obj.get("partitions").and_then(|v| v.as_object()) {
        for &req_name in REQUIRED_PARTITIONS {
            let Some(p) = parts_obj.get(req_name).and_then(|v| v.as_object()) else {
                return Err((
                    "invalid_manifest_schema".to_string(),
                    format!("Manifest index.partitions missing required partition '{req_name}'"),
                ));
            };
            let file = p
                .get("file")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            let size_bytes = p
                .get("sizeBytes")
                .or_else(|| p.get("size_bytes"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let sha256 = p
                .get("sha256")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_ascii_lowercase())
                .unwrap_or_default();
            if !is_safe_single_filename(&file)
                || !file.ends_with(".fp16")
                || size_bytes == 0
                || size_bytes > MAX_EXTRACTED_PARTITION_BYTES
                || !is_valid_sha256_hex(&sha256)
            {
                return Err((
                    "invalid_manifest_schema".to_string(),
                    format!("Invalid partition spec for '{req_name}'"),
                ));
            }
            partitions.insert(
                req_name.to_string(),
                PartitionDigestSpec {
                    file,
                    size_bytes,
                    sha256,
                },
            );
        }
    }

    let bundle_version = format!("{model_version}__{index_version}");
    if !is_safe_version(&bundle_version) {
        return Err((
            "invalid_manifest_schema".to_string(),
            format!("Invalid derived bundle version '{bundle_version}'"),
        ));
    }

    Ok(ParsedAvatarManifest {
        bundle_version,
        model: ParsedModelSpec {
            version: model_version,
            filename: model_filename,
            bytes: model_bytes,
            sha256: model_sha256,
            candidate_urls,
        },
        index: ParsedIndexSpec {
            version: index_version,
            asset_url,
            bytes: index_bytes,
            sha256: index_sha256,
            partitions,
        },
    })
}

/// Validate extracted `index/index_manifest.json` + all 5 `.fp16` partition files (full SHA-256).
fn verify_extracted_index_dir(
    index_dir: &Path,
    expected_model_sha256: &str,
    expected_index_version: Option<&str>,
    expected_partitions: Option<&BTreeMap<String, PartitionDigestSpec>>,
) -> Result<(String, BTreeMap<String, PartitionDigestSpec>), (String, String)> {
    let manifest_path = index_dir.join("index_manifest.json");
    let raw = fs::read_to_string(&manifest_path).map_err(|e| {
        (
            "missing_index_manifest".to_string(),
            format!("Missing index/index_manifest.json: {e}"),
        )
    })?;
    let val: Value = serde_json::from_str(&raw).map_err(|e| {
        (
            "invalid_index_manifest".to_string(),
            format!("Invalid index_manifest.json: {e}"),
        )
    })?;
    let obj = val.as_object().ok_or_else(|| {
        (
            "invalid_index_manifest".to_string(),
            "index_manifest.json must be a JSON object".to_string(),
        )
    })?;

    let schema_ver = obj
        .get("schema_version")
        .or_else(|| obj.get("schemaVersion"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    if !is_supported_schema_version(schema_ver) {
        return Err((
            "unsupported_schema".to_string(),
            format!("Unsupported index_manifest schema_version: {schema_ver}"),
        ));
    }

    let idx_model_sha = obj
        .get("model_sha256")
        .or_else(|| obj.get("modelSha256"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    if idx_model_sha != expected_model_sha256.to_ascii_lowercase() {
        return Err((
            "model_index_mismatch".to_string(),
            format!(
                "index_manifest.model_sha256 ({idx_model_sha}) != expected model sha256 ({expected_model_sha256})"
            ),
        ));
    }

    let idx_version = obj
        .get("index_version")
        .or_else(|| obj.get("indexVersion"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if !is_safe_version(&idx_version) {
        return Err((
            "invalid_index_manifest".to_string(),
            format!("Invalid index_version in index_manifest.json: '{idx_version}'"),
        ));
    }
    if let Some(expected_ver) = expected_index_version {
        if idx_version != expected_ver {
            return Err((
                "version_mismatch".to_string(),
                format!("index_manifest index_version ({idx_version}) != expected ({expected_ver})"),
            ));
        }
    }

    let parts_obj = obj
        .get("partitions")
        .and_then(|v| v.as_object())
        .ok_or_else(|| {
            (
                "invalid_index_manifest".to_string(),
                "index_manifest.json missing partitions object".to_string(),
            )
        })?;

    let mut verified_parts = BTreeMap::new();
    for &req_name in REQUIRED_PARTITIONS {
        let Some(p) = parts_obj.get(req_name).and_then(|v| v.as_object()) else {
            return Err((
                "missing_partition".to_string(),
                format!("index_manifest.json missing required partition '{req_name}'"),
            ));
        };
        let file = p
            .get("file")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        if !is_safe_single_filename(&file) || !file.ends_with(".fp16") {
            return Err((
                "invalid_index_manifest".to_string(),
                format!("Invalid partition filename '{file}' for '{req_name}'"),
            ));
        }
        let size_bytes = p
            .get("size_bytes")
            .or_else(|| p.get("sizeBytes"))
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let expected_sha = p
            .get("sha256")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_ascii_lowercase())
            .unwrap_or_default();
        if size_bytes == 0
            || size_bytes > MAX_EXTRACTED_PARTITION_BYTES
            || !is_valid_sha256_hex(&expected_sha)
        {
            return Err((
                "invalid_index_manifest".to_string(),
                format!("Invalid size_bytes or sha256 for partition '{req_name}'"),
            ));
        }

        if let Some(manifest_parts) = expected_partitions {
            if let Some(exp) = manifest_parts.get(req_name) {
                if exp.file != file || exp.size_bytes != size_bytes || exp.sha256 != expected_sha {
                    return Err((
                        "digest_mismatch".to_string(),
                        format!(
                            "Partition '{req_name}' metadata in index_manifest.json disagrees with OTA manifest"
                        ),
                    ));
                }
            }
        }

        let fp = index_dir.join(&file);
        let meta = fs::metadata(&fp).map_err(|e| {
            (
                "missing_partition_file".to_string(),
                format!("Missing partition file '{file}': {e}"),
            )
        })?;
        if !meta.is_file() || meta.len() != size_bytes {
            return Err((
                "size_mismatch".to_string(),
                format!(
                    "Partition '{file}' size mismatch: expected {size_bytes}, actual {}",
                    meta.len()
                ),
            ));
        }
        let actual_sha = sha256_file(&fp).map_err(|e| ("io_error".to_string(), e))?;
        if actual_sha != expected_sha {
            return Err((
                "digest_mismatch".to_string(),
                format!(
                    "Partition '{file}' SHA-256 mismatch: expected={expected_sha} actual={actual_sha}"
                ),
            ));
        }

        verified_parts.insert(
            req_name.to_string(),
            PartitionDigestSpec {
                file,
                size_bytes,
                sha256: expected_sha,
            },
        );
    }

    Ok((idx_version, verified_parts))
}

fn load_bundle_meta(dir: &Path) -> Result<BundleMeta, (String, String)> {
    let raw = fs::read_to_string(dir.join("bundle_meta.json")).map_err(|e| {
        (
            "missing_bundle_meta".to_string(),
            format!("Missing bundle_meta.json: {e}"),
        )
    })?;
    serde_json::from_str::<BundleMeta>(&raw).map_err(|e| {
        (
            "invalid_bundle_meta".to_string(),
            format!("Invalid bundle_meta.json: {e}"),
        )
    })
}

/// Fast structural & size check (`<5ms`, zero file hashing) for path resolution and status display.
fn verify_version_dir_fast(dir: &Path, expected_version: &str) -> Result<BundleMeta, String> {
    let meta = load_bundle_meta(dir).map_err(|(_, m)| m)?;
    if !is_supported_schema_version(meta.schema_version) {
        return Err(format!("Unsupported schema_version {}", meta.schema_version));
    }
    if meta.bundle_version != expected_version {
        return Err(format!(
            "bundle_version {} != expected {expected_version}",
            meta.bundle_version
        ));
    }
    if !is_safe_single_filename(&meta.model_filename) || !is_valid_sha256_hex(&meta.model_sha256) {
        return Err("Invalid model metadata in bundle_meta.json".into());
    }
    let model_path = dir.join(&meta.model_filename);
    let model_stat = fs::metadata(&model_path).map_err(|e| format!("Missing model file: {e}"))?;
    if !model_stat.is_file() || model_stat.len() != meta.model_bytes {
        return Err("Model file missing or size mismatch".into());
    }
    let index_dir = dir.join("index");
    if !index_dir.join("index_manifest.json").is_file() {
        return Err("Missing index/index_manifest.json".into());
    }
    for &req_name in REQUIRED_PARTITIONS {
        let Some(p) = meta.partitions.get(req_name) else {
            return Err(format!("Missing partition '{req_name}' in bundle_meta.json"));
        };
        if !is_safe_single_filename(&p.file) {
            return Err(format!("Unsafe partition filename '{}'", p.file));
        }
        let stat = fs::metadata(index_dir.join(&p.file))
            .map_err(|e| format!("Missing partition file '{}': {e}", p.file))?;
        if !stat.is_file() || stat.len() != p.size_bytes {
            return Err(format!("Partition file '{}' size mismatch", p.file));
        }
    }
    Ok(meta)
}

/// Full SHA-256 verification of a version directory (model `.onnx` + `index_manifest.json` + all 5 `.fp16`).
fn verify_version_dir_full(
    dir: &Path,
    expected_version: &str,
) -> Result<BundleMeta, (String, String)> {
    let meta = load_bundle_meta(dir)?;
    if !is_supported_schema_version(meta.schema_version) {
        return Err((
            "unsupported_schema".to_string(),
            format!("Unsupported bundle schema_version: {}", meta.schema_version),
        ));
    }
    if meta.bundle_version != expected_version {
        return Err((
            "version_mismatch".to_string(),
            format!(
                "bundle_meta version {} != expected {expected_version}",
                meta.bundle_version
            ),
        ));
    }
    if !is_safe_single_filename(&meta.model_filename) || !is_valid_sha256_hex(&meta.model_sha256) {
        return Err((
            "invalid_bundle_meta".to_string(),
            "Invalid model filename or sha256 in bundle_meta.json".to_string(),
        ));
    }
    let model_path = dir.join(&meta.model_filename);
    let model_stat = fs::metadata(&model_path).map_err(|e| {
        (
            "missing_model_file".to_string(),
            format!("Missing model file {}: {e}", meta.model_filename),
        )
    })?;
    if !model_stat.is_file() || model_stat.len() != meta.model_bytes {
        return Err((
            "size_mismatch".to_string(),
            format!(
                "Model file size mismatch: expected {}, actual {}",
                meta.model_bytes,
                model_stat.len()
            ),
        ));
    }
    let actual_model_sha = sha256_file(&model_path).map_err(|e| ("io_error".to_string(), e))?;
    if actual_model_sha != meta.model_sha256 {
        return Err((
            "digest_mismatch".to_string(),
            format!(
                "Model SHA-256 mismatch: expected={} actual={actual_model_sha}",
                meta.model_sha256
            ),
        ));
    }

    verify_extracted_index_dir(
        &dir.join("index"),
        &meta.model_sha256,
        Some(&meta.index_version),
        Some(&meta.partitions),
    )?;
    Ok(meta)
}

/// Inspect a bundled baseline directory (`<resource_dir>/model/avatar` or direct path)
/// and verify structurally (optionally with full SHA-256).
fn inspect_bundled_avatar_dir(candidate_dir: &Path, full_hash: bool) -> Option<BundledBundleInfo> {
    let index_dir = candidate_dir.join("index");
    let manifest_path = index_dir.join("index_manifest.json");
    let raw = fs::read_to_string(&manifest_path).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    let obj = val.as_object()?;

    let schema_ver = obj
        .get("schema_version")
        .or_else(|| obj.get("schemaVersion"))
        .and_then(|v| v.as_i64())?;
    if !is_supported_schema_version(schema_ver) {
        return None;
    }

    let model_sha256 = obj
        .get("model_sha256")
        .or_else(|| obj.get("modelSha256"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase())?;
    if !is_valid_sha256_hex(&model_sha256) {
        return None;
    }

    let model_version = obj
        .get("model_version")
        .or_else(|| obj.get("modelVersion"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| is_safe_version(s))
        .unwrap_or("v2.0.0")
        .to_string();

    let index_version = obj
        .get("index_version")
        .or_else(|| obj.get("indexVersion"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| is_safe_version(s))?
        .to_string();

    // Locate the .onnx model file in candidate_dir. Prefer v2 pinned name first.
    let mut onnx_candidates: Vec<PathBuf> = fs::read_dir(candidate_dir)
        .ok()?
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.is_file()
                && p.extension()
                    .and_then(|s| s.to_str())
                    .is_some_and(|e| e.eq_ignore_ascii_case("onnx"))
        })
        .collect();
    onnx_candidates.sort_by(|a, b| {
        let a_v2 = a
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|n| n.contains("-v2.onnx"));
        let b_v2 = b
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|n| n.contains("-v2.onnx"));
        b_v2.cmp(&a_v2).then_with(|| a.cmp(b))
    });

    let _matched_model = onnx_candidates.into_iter().find(|p| {
        let Ok(stat) = fs::metadata(p) else {
            return false;
        };
        if stat.len() == 0 {
            return false;
        }
        if full_hash {
            sha256_file(p)
                .map(|h| h == model_sha256)
                .unwrap_or(false)
        } else {
            true
        }
    })?;

    if full_hash {
        verify_extracted_index_dir(&index_dir, &model_sha256, Some(&index_version), None).ok()?;
    } else {
        let parts = obj.get("partitions").and_then(|v| v.as_object())?;
        for &req_name in REQUIRED_PARTITIONS {
            let p = parts.get(req_name)?.as_object()?;
            let file = p.get("file")?.as_str()?;
            if !is_safe_single_filename(file) {
                return None;
            }
            let size_bytes = p
                .get("size_bytes")
                .or_else(|| p.get("sizeBytes"))
                .and_then(|v| v.as_u64())?;
            let stat = fs::metadata(index_dir.join(file)).ok()?;
            if !stat.is_file() || stat.len() != size_bytes {
                return None;
            }
        }
    }

    let bundle_version = format!("{model_version}__{index_version}");
    Some(BundledBundleInfo {
        dir: candidate_dir.to_path_buf(),
        bundle_version,
        model_version,
        model_sha256,
        index_version,
    })
}

fn candidate_bundled_avatar_dirs(bundled_resource_dir: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(base) = bundled_resource_dir {
        // Support passing either `<pkg>/resource` (canonical) OR `<pkg>/resource/model/avatar` directly.
        let nested = base.join("model").join("avatar");
        if nested.is_dir() {
            dirs.push(nested);
        }
        let resource_nested = base.join("resource").join("model").join("avatar");
        if resource_nested.is_dir() && !dirs.contains(&resource_nested) {
            dirs.push(resource_nested);
        }
        if base.join("index").join("index_manifest.json").is_file() && !dirs.contains(&base.to_path_buf()) {
            dirs.push(base.to_path_buf());
        }
    }
    dirs
}

/// Resolve the bundled baseline `resource/model/avatar` directory if present and structurally valid.
pub fn resolve_bundled_avatar_vision_dir(bundled_resource_dir: Option<&Path>) -> Option<PathBuf> {
    for candidate in candidate_bundled_avatar_dirs(bundled_resource_dir) {
        if inspect_bundled_avatar_dir(&candidate, false).is_some() {
            return Some(candidate);
        }
    }
    None
}

fn resolve_bundled_avatar_info(
    bundled_resource_dir: Option<&Path>,
    full_hash: bool,
) -> Option<BundledBundleInfo> {
    for candidate in candidate_bundled_avatar_dirs(bundled_resource_dir) {
        if let Some(info) = inspect_bundled_avatar_dir(&candidate, full_hash) {
            return Some(info);
        }
    }
    None
}

/// Resolve the effective avatar-vision directory:
/// 1. Active verified OTA version under `<app_data_dir>/avatar-vision/versions/<activeVersion>`
/// 2. Bundled baseline `<bundled_resource_dir>/model/avatar` fallback
/// 3. `None` if neither is available.
pub fn resolve_effective_avatar_vision_dir(
    app_data_dir: &Path,
    bundled_resource_dir: Option<&Path>,
) -> Option<PathBuf> {
    let root = avatar_vision_root(app_data_dir);
    let active_dir = {
        let _guard = ota_lock().lock().unwrap_or_else(|e| e.into_inner());
        let state = load_state(&root);
        state.active_version.and_then(|v| {
            if !is_safe_version(&v) {
                return None;
            }
            let dir = versions_dir(&root).join(&v);
            verify_version_dir_fast(&dir, &v).ok().map(|_| dir)
        })
    };
    if active_dir.is_some() {
        return active_dir;
    }
    resolve_bundled_avatar_vision_dir(bundled_resource_dir)
}

fn default_bundled_resource_dir() -> Option<PathBuf> {
    crate::commands::utils::get_exe_directory()
        .ok()
        .map(|d| d.join("resource"))
}

pub fn resolve_effective_avatar_vision_dir_default() -> Option<PathBuf> {
    let app_data_dir = crate::commands::utils::get_app_data_dir().ok()?;
    let bundled = default_bundled_resource_dir();
    resolve_effective_avatar_vision_dir(&app_data_dir, bundled.as_deref())
}

pub fn resolve_bundled_avatar_vision_dir_default() -> Option<PathBuf> {
    let bundled = default_bundled_resource_dir();
    resolve_bundled_avatar_vision_dir(bundled.as_deref())
}

// ============================================================================
// Route Planning & Network Fetching
// ============================================================================

fn build_github_candidate_urls(
    original_url: &str,
    accelerator: &GitHubAcceleratorConfig,
    allow_loopback_for_test: bool,
) -> Vec<String> {
    let Ok(parsed) = Url::parse(original_url) else {
        return vec![original_url.to_string()];
    };
    if allow_loopback_for_test || !is_github_host(&parsed) {
        return vec![original_url.to_string()];
    }

    let mut out = Vec::new();
    // Optional environment variable override (`FGAA_GITHUB_PROXY`), validated as HTTPS prefix.
    if let Ok(env_proxy) = std::env::var("FGAA_GITHUB_PROXY") {
        if let Ok(norm) = normalize_custom_proxy_prefix(&env_proxy) {
            out.push(rewrite_upstream_url(original_url, Some(&norm)));
        }
    }

    let routes = build_route_plan(accelerator)
        .unwrap_or_else(|_| vec![automation_component::DownloadRoute::direct(), automation_component::DownloadRoute::gh_proxy()]);
    for route in routes {
        let candidate = route.build_url(original_url);
        if !out.contains(&candidate) {
            out.push(candidate);
        }
    }
    if out.is_empty() {
        out.push(original_url.to_string());
    }
    out
}

async fn fetch_bounded_bytes_with_fallback(
    client: &reqwest::Client,
    urls: &[String],
    max_bytes: usize,
    allow_loopback_for_test: bool,
) -> Result<Vec<u8>, String> {
    let mut last_err = "No candidate URLs".to_string();
    for raw_url in urls {
        let parsed = match validate_remote_url(raw_url, allow_loopback_for_test) {
            Ok(u) => u,
            Err(e) => {
                last_err = e;
                continue;
            }
        };
        let resp = match client.get(parsed).send().await {
            Ok(r) => r,
            Err(e) => {
                last_err = format!("Network request failed ({raw_url}): {e}");
                continue;
            }
        };
        let status = resp.status();
        if !status.is_success() {
            last_err = format!("HTTP {} from {raw_url}", status.as_u16());
            continue;
        }
        let mut out = Vec::new();
        let mut resp = resp;
        let mut stream_err = None;
        while let Some(chunk_res) = resp.chunk().await.transpose() {
            match chunk_res {
                Ok(chunk) => {
                    if out.len() + chunk.len() > max_bytes {
                        stream_err = Some(format!(
                            "Response exceeded limit of {max_bytes} bytes from {raw_url}"
                        ));
                        break;
                    }
                    out.extend_from_slice(&chunk);
                }
                Err(e) => {
                    stream_err = Some(format!("Failed reading response stream ({raw_url}): {e}"));
                    break;
                }
            }
        }
        if let Some(err) = stream_err {
            last_err = err;
            continue;
        }
        return Ok(out);
    }
    Err(last_err)
}

async fn download_pinned_with_mirrors<F>(
    client: &reqwest::Client,
    candidate_urls: &[String],
    expected_bytes: u64,
    expected_sha256: &str,
    part_path: &Path,
    meta_path: &Path,
    allow_loopback_for_test: bool,
    mut on_progress: F,
) -> Result<(), (String, String)>
where
    F: FnMut(u64, u64),
{
    let cancel = AtomicBool::new(false);
    let options = PinnedDownloadOptions::default();
    let mut last_err = (
        "download_failed".to_string(),
        "No valid download URLs".to_string(),
    );

    for url in candidate_urls {
        if let Err(e) = validate_remote_url(url, allow_loopback_for_test) {
            last_err = ("invalid_manifest_url".to_string(), e);
            continue;
        }
        match download_pinned_file(
            client,
            url,
            expected_bytes,
            expected_sha256,
            part_path,
            meta_path,
            &cancel,
            &options,
            |p| on_progress(p.downloaded_bytes, p.total_bytes),
        )
        .await
        {
            Ok(_outcome) => return Ok(()),
            Err(err) => {
                let lower = err.to_ascii_lowercase();
                let code = if lower.contains("sha-256")
                    || lower.contains("sha256")
                    || lower.contains("哈希")
                    || lower.contains("杂凑")
                    || lower.contains("digest")
                {
                    "digest_mismatch"
                } else if lower.contains("长度") || lower.contains("length") || lower.contains("size")
                {
                    "size_mismatch"
                } else {
                    "download_failed"
                };
                last_err = (code.to_string(), format!("{err} ({url})"));
                // Remove partial when switching mirror if it failed integrity/size check
                if code != "download_failed" {
                    let _ = fs::remove_file(part_path);
                    let _ = fs::remove_file(meta_path);
                }
            }
        }
    }
    Err(last_err)
}

// ============================================================================
// Zip Extraction with Strict Zip Slip & Size Defense
// ============================================================================

fn validate_and_extract_index_zip(
    zip_path: &Path,
    dest_index_dir: &Path,
) -> Result<(), (String, String)> {
    fs::create_dir_all(dest_index_dir).map_err(|e| {
        (
            "staging_failed".to_string(),
            format!("Failed creating staged index dir: {e}"),
        )
    })?;

    let file = File::open(zip_path).map_err(|e| {
        (
            "invalid_archive".to_string(),
            format!("Failed opening downloaded index ZIP: {e}"),
        )
    })?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| {
        (
            "invalid_archive".to_string(),
            format!("Corrupt index ZIP archive: {e}"),
        )
    })?;

    if archive.len() == 0 || archive.len() > 64 {
        return Err((
            "invalid_archive".to_string(),
            format!("Unexpected index ZIP entry count: {}", archive.len()),
        ));
    }

    let canonical_dest = dest_index_dir
        .canonicalize()
        .unwrap_or_else(|_| dest_index_dir.to_path_buf());

    for idx in 0..archive.len() {
        let entry = archive.by_index(idx).map_err(|e| {
            (
                "invalid_archive".to_string(),
                format!("Failed reading ZIP entry #{idx}: {e}"),
            )
        })?;
        let raw_name = entry.name().to_string();

        // Reject null bytes, backslashes, drive letters, leading slashes, or symlinks.
        if raw_name.is_empty()
            || raw_name.contains('\0')
            || raw_name.contains('\\')
            || raw_name.contains(':')
            || raw_name.starts_with('/')
        {
            return Err((
                "unsafe_archive_path".to_string(),
                format!("Zip Slip rejected unsafe archive path: '{raw_name}'"),
            ));
        }
        if entry.enclosed_name().is_none() {
            return Err((
                "unsafe_archive_path".to_string(),
                format!("Zip Slip rejected non-enclosed archive path: '{raw_name}'"),
            ));
        }
        if let Some(mode) = entry.unix_mode() {
            if (mode & 0o170000) == 0o120000 {
                return Err((
                    "unsafe_archive_path".to_string(),
                    format!("Rejected symlink entry in ZIP: '{raw_name}'"),
                ));
            }
        }
        if entry.is_dir() {
            if raw_name == "index/" {
                continue;
            }
            return Err((
                "unsafe_archive_path".to_string(),
                format!("Unexpected directory entry in index ZIP: '{raw_name}'"),
            ));
        }

        // Only allow flat `<file>` or `index/<file>` with strict single-filename validation.
        let stripped = raw_name.strip_prefix("index/").unwrap_or(&raw_name);
        if !is_safe_single_filename(stripped) {
            return Err((
                "unsafe_archive_path".to_string(),
                format!("Zip Slip rejected unsafe member filename: '{raw_name}'"),
            ));
        }

        let max_allowed = if stripped == "index_manifest.json" {
            MAX_EXTRACTED_INDEX_MANIFEST_BYTES
        } else if stripped == "vision_config.json" {
            MAX_EXTRACTED_VISION_CONFIG_BYTES
        } else if stripped.ends_with(".fp16") {
            MAX_EXTRACTED_PARTITION_BYTES
        } else {
            return Err((
                "unsafe_archive_path".to_string(),
                format!("Unexpected file type in index ZIP: '{raw_name}'"),
            ));
        };

        let out_path = dest_index_dir.join(stripped);
        let mut limited = entry.take(max_allowed + 1);
        let mut buf = Vec::new();
        limited.read_to_end(&mut buf).map_err(|e| {
            (
                "invalid_archive".to_string(),
                format!("Failed reading ZIP entry '{raw_name}': {e}"),
            )
        })?;
        if (buf.len() as u64) > max_allowed {
            return Err((
                "archive_entry_too_large".to_string(),
                format!("ZIP entry '{raw_name}' exceeded max allowed size of {max_allowed} bytes"),
            ));
        }
        if stripped == "vision_config.json" {
            let parsed: Value = serde_json::from_slice(&buf).map_err(|e| {
                (
                    "invalid_archive".to_string(),
                    format!("Malformed vision_config.json in index ZIP: {e}"),
                )
            })?;
            if !parsed.is_object() {
                return Err((
                    "invalid_archive".to_string(),
                    "vision_config.json in index ZIP must be a JSON object".to_string(),
                ));
            }
        }

        fs::write(&out_path, &buf).map_err(|e| {
            (
                "staging_failed".to_string(),
                format!("Failed writing extracted file '{stripped}': {e}"),
            )
        })?;

        let canonical_out = out_path
            .canonicalize()
            .unwrap_or_else(|_| out_path.clone());
        if !canonical_out.starts_with(&canonical_dest) {
            return Err((
                "unsafe_archive_path".to_string(),
                format!("Extracted path escaped staging directory: '{raw_name}'"),
            ));
        }
    }

    Ok(())
}

// ============================================================================
// Model Cache Lookup / Reuse & Retention GC
// ============================================================================

fn verify_cached_file(path: &Path, expected_bytes: u64, expected_sha256: &str) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() || meta.len() != expected_bytes {
        return false;
    }
    sha256_file(path)
        .map(|h| h.eq_ignore_ascii_case(expected_sha256))
        .unwrap_or(false)
}

fn find_reusable_model_path(
    root: &Path,
    bundled_resource_dir: Option<&Path>,
    model: &ParsedModelSpec,
) -> Option<PathBuf> {
    let cached = model_cache_path(root, &model.sha256);
    if verify_cached_file(&cached, model.bytes, &model.sha256) {
        return Some(cached);
    }
    for candidate_dir in candidate_bundled_avatar_dirs(bundled_resource_dir) {
        let direct = candidate_dir.join(&model.filename);
        if verify_cached_file(&direct, model.bytes, &model.sha256) {
            return Some(direct);
        }
    }
    None
}

fn link_or_copy_file(src: &Path, dst: &Path) -> Result<(), String> {
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed creating parent dir {}: {e}", parent.display()))?;
    }
    if dst.exists() {
        let _ = fs::remove_file(dst);
    }
    if fs::hard_link(src, dst).is_ok() {
        return Ok(());
    }
    fs::copy(src, dst)
        .map(|_| ())
        .map_err(|e| format!("Failed copying {} to {}: {e}", src.display(), dst.display()))
}

/// Retain at most `RETAIN_VERSIONS` latest versions (always protecting active, previous, and
/// pinned versions), and remove unreferenced `.onnx` files in `models/`.
fn prune_old_versions_and_models(
    root: &Path,
    state: &PersistedAvatarOtaState,
    pinned_versions: &BTreeSet<String>,
) {
    let vdir = versions_dir(root);
    let Ok(rd) = fs::read_dir(&vdir) else {
        return;
    };

    let mut protected: BTreeSet<String> = pinned_versions.clone();
    if let Some(active) = &state.active_version {
        protected.insert(active.clone());
    }
    if let Some(prev) = &state.previous_valid_version {
        protected.insert(prev.clone());
    }

    let mut entries: Vec<(String, i64, PathBuf)> = Vec::new();
    for item in rd.flatten() {
        let path = item.path();
        if !path.is_dir() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|s| s.to_str()).map(str::to_string) else {
            continue;
        };
        let ts = load_bundle_meta(&path)
            .map(|m| m.installed_at_epoch_ms)
            .unwrap_or_else(|_| {
                item.metadata()
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0)
            });
        entries.push((name, ts, path));
    }

    // Sort newest first
    entries.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| b.0.cmp(&a.0)));

    let mut kept_names: BTreeSet<String> = protected.clone();
    for (name, _, _) in &entries {
        if kept_names.len() >= RETAIN_VERSIONS && !protected.contains(name) {
            continue;
        }
        kept_names.insert(name.clone());
    }

    for (name, _, path) in &entries {
        if !kept_names.contains(name) {
            let _ = fs::remove_dir_all(path);
        }
    }

    // Collect model sha256s still referenced by kept versions
    let mut referenced_models: BTreeSet<String> = BTreeSet::new();
    if let Some(sha) = &state.model_sha256 {
        referenced_models.insert(sha.to_ascii_lowercase());
    }
    for name in &kept_names {
        if let Ok(meta) = load_bundle_meta(&vdir.join(name)) {
            referenced_models.insert(meta.model_sha256.to_ascii_lowercase());
        }
    }

    if let Ok(mrd) = fs::read_dir(models_dir(root)) {
        for item in mrd.flatten() {
            let path = item.path();
            if !path.is_file() {
                continue;
            }
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            let ext_is_onnx = path
                .extension()
                .and_then(|s| s.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("onnx"));
            if ext_is_onnx && !referenced_models.contains(&stem.to_ascii_lowercase()) {
                let _ = fs::remove_file(&path);
            }
        }
    }
}

// ============================================================================
// Core Operations (Testable with Custom Dirs & Loopback HTTP)
// ============================================================================

fn resolve_manifest_url_str(
    requested: Option<&str>,
    persisted: Option<&str>,
) -> String {
    requested
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| persisted.map(str::trim).filter(|s| !s.is_empty()))
        .unwrap_or(DEFAULT_MANIFEST_URL)
        .to_string()
}

pub fn avatar_vision_ota_status_in_dir(
    root: &Path,
    bundled_resource_dir: Option<&Path>,
) -> AvatarVisionOtaStatus {
    let _guard = ota_lock().lock().unwrap_or_else(|e| e.into_inner());
    let state = load_state(root);
    let manifest_url = resolve_manifest_url_str(None, state.manifest_url.as_deref());
    let pinned_runs = current_pinned_runs();

    let active_ota = state.active_version.as_ref().and_then(|v| {
        if !is_safe_version(v) {
            return None;
        }
        let dir = versions_dir(root).join(v);
        verify_version_dir_fast(&dir, v).ok().map(|meta| (dir, meta))
    });

    let can_rollback = state.previous_valid_version.as_ref().is_some_and(|v| {
        is_safe_version(v) && verify_version_dir_fast(&versions_dir(root).join(v), v).is_ok()
    });

    if let Some((dir, meta)) = active_ota {
        return AvatarVisionOtaStatus {
            active_version: Some(meta.bundle_version),
            previous_version: state.previous_valid_version,
            active_root: Some(dir.to_string_lossy().to_string()),
            source: "ota".to_string(),
            model_version: Some(meta.model_version),
            model_sha256: Some(meta.model_sha256),
            index_version: Some(meta.index_version),
            manifest_url,
            pinned_runs,
            can_rollback,
            last_error: state.last_error,
        };
    }

    if let Some(bundled) = resolve_bundled_avatar_info(bundled_resource_dir, false) {
        return AvatarVisionOtaStatus {
            active_version: Some(bundled.bundle_version),
            previous_version: state.previous_valid_version,
            active_root: Some(bundled.dir.to_string_lossy().to_string()),
            source: "bundled".to_string(),
            model_version: Some(bundled.model_version),
            model_sha256: Some(bundled.model_sha256),
            index_version: Some(bundled.index_version),
            manifest_url,
            pinned_runs,
            can_rollback,
            last_error: state.last_error,
        };
    }

    AvatarVisionOtaStatus {
        active_version: state.active_version,
        previous_version: state.previous_valid_version,
        active_root: None,
        source: "unavailable".to_string(),
        model_version: state.model_version,
        model_sha256: state.model_sha256,
        index_version: state.index_version,
        manifest_url,
        pinned_runs,
        can_rollback,
        last_error: state.last_error,
    }
}

pub async fn avatar_vision_ota_check_only_in_dir(
    root: &Path,
    bundled_resource_dir: Option<&Path>,
    manifest_url_raw: Option<String>,
    accelerator: &GitHubAcceleratorConfig,
    allow_loopback_for_test: bool,
) -> AvatarVisionOtaCheckResult {
    let status = avatar_vision_ota_status_in_dir(root, bundled_resource_dir);
    let raw_url = resolve_manifest_url_str(
        manifest_url_raw.as_deref(),
        Some(status.manifest_url.as_str()),
    );

    if let Err(err) = validate_remote_url(&raw_url, allow_loopback_for_test) {
        return AvatarVisionOtaCheckResult {
            configured: true,
            has_update: false,
            current_version: status.active_version,
            available_version: None,
            current_index_version: status.index_version,
            available_index_version: None,
            requires_model_download: false,
            estimated_bytes: None,
            manifest_url: raw_url,
            reason: Some("invalid_manifest_url".into()),
            message: err,
        };
    }

    let client = match build_public_http_client(Some(25)) {
        Ok(c) => c,
        Err(err) => {
            return AvatarVisionOtaCheckResult {
                configured: true,
                has_update: false,
                current_version: status.active_version,
                available_version: None,
                current_index_version: status.index_version,
                available_index_version: None,
                requires_model_download: false,
                estimated_bytes: None,
                manifest_url: raw_url,
                reason: Some("download_failed".into()),
                message: err,
            };
        }
    };

    let candidate_urls = build_github_candidate_urls(&raw_url, accelerator, allow_loopback_for_test);
    let manifest_bytes = match fetch_bounded_bytes_with_fallback(
        &client,
        &candidate_urls,
        MAX_MANIFEST_BYTES,
        allow_loopback_for_test,
    )
    .await
    {
        Ok(b) => b,
        Err(err) => {
            return AvatarVisionOtaCheckResult {
                configured: true,
                has_update: false,
                current_version: status.active_version,
                available_version: None,
                current_index_version: status.index_version,
                available_index_version: None,
                requires_model_download: false,
                estimated_bytes: None,
                manifest_url: raw_url,
                reason: Some("download_failed".into()),
                message: format!("Failed to fetch avatar vision manifest: {err}"),
            };
        }
    };

    let manifest_text = match String::from_utf8(manifest_bytes) {
        Ok(t) => t,
        Err(e) => {
            return AvatarVisionOtaCheckResult {
                configured: true,
                has_update: false,
                current_version: status.active_version,
                available_version: None,
                current_index_version: status.index_version,
                available_index_version: None,
                requires_model_download: false,
                estimated_bytes: None,
                manifest_url: raw_url,
                reason: Some("invalid_manifest_json".into()),
                message: format!("Avatar vision manifest is not valid UTF-8: {e}"),
            };
        }
    };

    let manifest = match parse_and_validate_manifest(&manifest_text, allow_loopback_for_test) {
        Ok(m) => m,
        Err((code, msg)) => {
            return AvatarVisionOtaCheckResult {
                configured: true,
                has_update: false,
                current_version: status.active_version,
                available_version: None,
                current_index_version: status.index_version,
                available_index_version: None,
                requires_model_download: false,
                estimated_bytes: None,
                manifest_url: raw_url,
                reason: Some(code),
                message: msg,
            };
        }
    };

    let active_matches_ota = status.source == "ota"
        && status.active_version.as_deref() == Some(manifest.bundle_version.as_str())
        && status.model_sha256.as_deref() == Some(manifest.model.sha256.as_str())
        && verify_version_dir_fast(
            &versions_dir(root).join(&manifest.bundle_version),
            &manifest.bundle_version,
        )
        .is_ok();

    let active_matches_bundled = status.source == "bundled"
        && status.model_sha256.as_deref() == Some(manifest.model.sha256.as_str())
        && status.index_version.as_deref() == Some(manifest.index.version.as_str())
        && resolve_bundled_avatar_info(bundled_resource_dir, false).is_some();

    let is_up_to_date = active_matches_ota || active_matches_bundled;
    let has_update = !is_up_to_date;

    let requires_model_download = if has_update {
        find_reusable_model_path(root, bundled_resource_dir, &manifest.model).is_none()
    } else {
        false
    };

    let estimated_bytes = if has_update {
        let model_part = if requires_model_download {
            manifest.model.bytes
        } else {
            0
        };
        Some(model_part.saturating_add(manifest.index.bytes))
    } else {
        Some(0)
    };

    let message = if !has_update {
        format!(
            "Avatar vision resources are already up to date ({})",
            manifest.bundle_version
        )
    } else if requires_model_download {
        format!(
            "Avatar vision model + index update available ({})",
            manifest.bundle_version
        )
    } else {
        format!(
            "Avatar vision index-only update available ({})",
            manifest.index.version
        )
    };

    AvatarVisionOtaCheckResult {
        configured: true,
        has_update,
        current_version: status.active_version,
        available_version: Some(manifest.bundle_version),
        current_index_version: status.index_version,
        available_index_version: Some(manifest.index.version),
        requires_model_download,
        estimated_bytes,
        manifest_url: raw_url,
        reason: None,
        message,
    }
}

pub async fn avatar_vision_ota_check_and_install_in_dir(
    app: Option<&tauri::AppHandle>,
    root: &Path,
    bundled_resource_dir: Option<&Path>,
    manifest_url_raw: Option<String>,
    accelerator: &GitHubAcceleratorConfig,
    allow_loopback_for_test: bool,
) -> AvatarVisionOtaInstallResult {
    let status = avatar_vision_ota_status_in_dir(root, bundled_resource_dir);
    let raw_url = resolve_manifest_url_str(
        manifest_url_raw.as_deref(),
        Some(status.manifest_url.as_str()),
    );

    let reject = |reason: &str, message: String, save_url: bool| {
        record_last_error(
            root,
            save_url.then_some(raw_url.as_str()),
            Some(message.clone()),
        );
        AvatarVisionOtaInstallResult {
            status: "rejected".into(),
            active_version: status.active_version.clone(),
            previous_version: status.previous_version.clone(),
            index_version: status.index_version.clone(),
            model_sha256: status.model_sha256.clone(),
            reason: Some(reason.to_string()),
            message,
        }
    };

    if let Err(err) = validate_remote_url(&raw_url, allow_loopback_for_test) {
        return reject("invalid_manifest_url", err, false);
    }

    emit_progress(app, "manifest", 0, 0, "Fetching avatar vision manifest");

    let client = match build_public_http_client(None) {
        Ok(c) => c,
        Err(err) => return reject("download_failed", err, true),
    };

    let manifest_client = match build_public_http_client(Some(25)) {
        Ok(c) => c,
        Err(err) => return reject("download_failed", err, true),
    };

    let manifest_urls = build_github_candidate_urls(&raw_url, accelerator, allow_loopback_for_test);
    let manifest_bytes = match fetch_bounded_bytes_with_fallback(
        &manifest_client,
        &manifest_urls,
        MAX_MANIFEST_BYTES,
        allow_loopback_for_test,
    )
    .await
    {
        Ok(b) => b,
        Err(err) => {
            return reject(
                "download_failed",
                format!("Failed to fetch avatar vision manifest: {err}"),
                true,
            )
        }
    };

    let manifest_text = match String::from_utf8(manifest_bytes) {
        Ok(t) => t,
        Err(e) => {
            return reject(
                "invalid_manifest_json",
                format!("Avatar vision manifest is not valid UTF-8: {e}"),
                true,
            )
        }
    };

    let manifest = match parse_and_validate_manifest(&manifest_text, allow_loopback_for_test) {
        Ok(m) => m,
        Err((code, msg)) => return reject(&code, msg, true),
    };

    // Already on exact version (full SHA-256 verified on disk) -> up_to_date.
    let active_ota_dir = versions_dir(root).join(&manifest.bundle_version);
    if status.source == "ota"
        && status.active_version.as_deref() == Some(manifest.bundle_version.as_str())
        && verify_version_dir_full(&active_ota_dir, &manifest.bundle_version).is_ok()
    {
        record_last_error(root, Some(raw_url.as_str()), None);
        return AvatarVisionOtaInstallResult {
            status: "up_to_date".into(),
            active_version: Some(manifest.bundle_version.clone()),
            previous_version: status.previous_version,
            index_version: Some(manifest.index.version),
            model_sha256: Some(manifest.model.sha256),
            reason: None,
            message: format!(
                "Avatar vision resources are already up to date ({})",
                manifest.bundle_version
            ),
        };
    }

    if status.source == "bundled"
        && status.model_sha256.as_deref() == Some(manifest.model.sha256.as_str())
        && status.index_version.as_deref() == Some(manifest.index.version.as_str())
        && resolve_bundled_avatar_info(bundled_resource_dir, true).is_some()
    {
        record_last_error(root, Some(raw_url.as_str()), None);
        return AvatarVisionOtaInstallResult {
            status: "up_to_date".into(),
            active_version: status.active_version,
            previous_version: status.previous_version,
            index_version: Some(manifest.index.version),
            model_sha256: Some(manifest.model.sha256),
            reason: None,
            message: format!(
                "Bundled avatar vision resources are already up to date ({})",
                manifest.bundle_version
            ),
        };
    }

    let tx_dir = staging_dir(root).join(format!(
        "{}-{}",
        manifest.bundle_version,
        uuid::Uuid::new_v4()
    ));
    if let Err(e) = fs::create_dir_all(&tx_dir) {
        return reject(
            "staging_failed",
            format!("Failed to create staging directory: {e}"),
            true,
        );
    }

    let stage_res: Result<BundleMeta, (String, String)> = async {
        // 1. Obtain verified model into content-addressed `<root>/models/<sha256>.onnx`
        let cached_model = model_cache_path(root, &manifest.model.sha256);
        let reusable = find_reusable_model_path(root, bundled_resource_dir, &manifest.model);
        let requires_model_download = reusable.is_none();
        let total_download_bytes = manifest.index.bytes
            + if requires_model_download {
                manifest.model.bytes
            } else {
                0
            };

        if let Some(src_model) = reusable {
            if src_model != cached_model {
                fs::create_dir_all(models_dir(root)).map_err(|e| {
                    (
                        "staging_failed".to_string(),
                        format!("Failed creating models cache dir: {e}"),
                    )
                })?;
                let tmp_cache = models_dir(root).join(format!(
                    "{}.tmp.{}",
                    manifest.model.sha256,
                    uuid::Uuid::new_v4()
                ));
                fs::copy(&src_model, &tmp_cache).map_err(|e| {
                    (
                        "staging_failed".to_string(),
                        format!("Failed copying bundled model to cache: {e}"),
                    )
                })?;
                if !verify_cached_file(&tmp_cache, manifest.model.bytes, &manifest.model.sha256) {
                    let _ = fs::remove_file(&tmp_cache);
                    return Err((
                        "digest_mismatch".to_string(),
                        "Copied bundled model failed SHA-256 verification".to_string(),
                    ));
                }
                crate::pinned_downloader::atomic_publish_file(&tmp_cache, &cached_model)
                    .map_err(|e| ("staging_failed".to_string(), e))?;
            }
            emit_progress(
                app,
                "model_cached",
                0,
                total_download_bytes,
                format!("Reusing verified model {}", manifest.model.version),
            );
        } else {
            let model_part = tx_dir.join("model.onnx.part");
            let model_meta = tx_dir.join("model.onnx.part.meta.json");
            emit_progress(
                app,
                "downloading_model",
                0,
                total_download_bytes,
                format!("Downloading {}", manifest.model.filename),
            );
            download_pinned_with_mirrors(
                &client,
                &manifest.model.candidate_urls,
                manifest.model.bytes,
                &manifest.model.sha256,
                &model_part,
                &model_meta,
                allow_loopback_for_test,
                |dl, _tot| {
                    emit_progress(
                        app,
                        "downloading_model",
                        dl,
                        total_download_bytes,
                        format!("Downloading {}", manifest.model.filename),
                    );
                },
            )
            .await?;
            fs::create_dir_all(models_dir(root)).map_err(|e| {
                (
                    "staging_failed".to_string(),
                    format!("Failed creating models cache dir: {e}"),
                )
            })?;
            crate::pinned_downloader::atomic_publish_file(&model_part, &cached_model)
                .map_err(|e| ("staging_failed".to_string(), e))?;
            let _ = fs::remove_file(&model_meta);
        }

        // 2. Download verified index ZIP (with GitHub accelerator fallback)
        let model_offset = if requires_model_download {
            manifest.model.bytes
        } else {
            0
        };
        let index_zip_part = tx_dir.join("index.zip.part");
        let index_zip_meta = tx_dir.join("index.zip.part.meta.json");
        let index_urls = build_github_candidate_urls(
            &manifest.index.asset_url,
            accelerator,
            allow_loopback_for_test,
        );
        emit_progress(
            app,
            "downloading_index",
            model_offset,
            total_download_bytes,
            format!("Downloading index {}", manifest.index.version),
        );
        download_pinned_with_mirrors(
            &client,
            &index_urls,
            manifest.index.bytes,
            &manifest.index.sha256,
            &index_zip_part,
            &index_zip_meta,
            allow_loopback_for_test,
            |dl, _tot| {
                emit_progress(
                    app,
                    "downloading_index",
                    model_offset.saturating_add(dl),
                    total_download_bytes,
                    format!("Downloading index {}", manifest.index.version),
                );
            },
        )
        .await?;

        // 3. Extract ZIP with strict Zip Slip defense into `tx_dir/index/`
        emit_progress(
            app,
            "verifying",
            total_download_bytes,
            total_download_bytes,
            "Extracting and verifying 5-partition FP16 index",
        );
        let staged_index_dir = tx_dir.join("index");
        validate_and_extract_index_zip(&index_zip_part, &staged_index_dir)?;
        let _ = fs::remove_file(&index_zip_part);
        let _ = fs::remove_file(&index_zip_meta);

        // 4. Cross-verify extracted `index_manifest.json` + all 5 `.fp16` files
        let expected_parts = (!manifest.index.partitions.is_empty()).then_some(&manifest.index.partitions);
        let (_verified_ver, verified_parts) = verify_extracted_index_dir(
            &staged_index_dir,
            &manifest.model.sha256,
            Some(&manifest.index.version),
            expected_parts,
        )?;

        // 5. Link/copy verified model into `tx_dir/<model.filename>` & write `bundle_meta.json`
        let staged_model_path = tx_dir.join(&manifest.model.filename);
        link_or_copy_file(&cached_model, &staged_model_path)
            .map_err(|e| ("staging_failed".to_string(), e))?;

        let meta = BundleMeta {
            schema_version: SUPPORTED_SCHEMA_VERSION,
            bundle_version: manifest.bundle_version.clone(),
            model_version: manifest.model.version.clone(),
            model_filename: manifest.model.filename.clone(),
            model_bytes: manifest.model.bytes,
            model_sha256: manifest.model.sha256.clone(),
            index_version: manifest.index.version.clone(),
            index_zip_sha256: manifest.index.sha256.clone(),
            partitions: verified_parts,
            installed_at_epoch_ms: now_epoch_ms(),
        };
        let meta_bytes = serde_json::to_vec_pretty(&meta)
            .map_err(|e| ("staging_failed".to_string(), e.to_string()))?;
        fs::write(tx_dir.join("bundle_meta.json"), &meta_bytes).map_err(|e| {
            (
                "staging_failed".to_string(),
                format!("Failed writing bundle_meta.json: {e}"),
            )
        })?;

        // 6. Final full SHA-256 verification on staged bundle directory before swap
        verify_version_dir_full(&tx_dir, &manifest.bundle_version)?;
        Ok(meta)
    }
    .await;

    let verified_meta = match stage_res {
        Ok(m) => m,
        Err((code, msg)) => {
            let _ = fs::remove_dir_all(&tx_dir);
            return reject(&code, msg, true);
        }
    };

    // 7. Atomic swap into `versions/<bundle_version>` and atomic `state.json` update under lock
    let swap_res = {
        let _guard = ota_lock().lock().unwrap_or_else(|e| e.into_inner());
        let pinned_versions = current_pinned_versions();
        if pinned_versions.contains(&verified_meta.bundle_version) {
            let _ = fs::remove_dir_all(&tx_dir);
            Err((
                "version_pinned_by_active_run".to_string(),
                format!(
                    "Cannot overwrite avatar vision version {} while pinned by an active run",
                    verified_meta.bundle_version
                ),
            ))
        } else {
            let vdir = versions_dir(root);
            let target_dir = vdir.join(&verified_meta.bundle_version);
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
                            format!("Failed removing stale version dir: {e}"),
                        )
                    })?;
                }
                fs::rename(&tx_dir, &target_dir).map_err(|e| {
                    (
                        "staging_failed".to_string(),
                        format!("Failed moving staged avatar vision bundle: {e}"),
                    )
                })?;

                let prev_state = load_state(root);
                let next_prev = match prev_state.active_version.as_deref() {
                    Some(old) if old != verified_meta.bundle_version => Some(old.to_string()),
                    _ => prev_state.previous_valid_version,
                };
                let next_state = PersistedAvatarOtaState {
                    schema_version: SUPPORTED_SCHEMA_VERSION,
                    active_version: Some(verified_meta.bundle_version.clone()),
                    previous_valid_version: next_prev.clone(),
                    model_version: Some(verified_meta.model_version.clone()),
                    model_sha256: Some(verified_meta.model_sha256.clone()),
                    index_version: Some(verified_meta.index_version.clone()),
                    updated_at_epoch_ms: now_epoch_ms(),
                    manifest_url: Some(raw_url.clone()),
                    last_error: None,
                };
                persist_state(root, &next_state)
                    .map_err(|e| ("state_persist_failed".to_string(), e))?;

                prune_old_versions_and_models(root, &next_state, &pinned_versions);
                Ok((verified_meta.bundle_version.clone(), next_prev))
            })();
            if install_inner.is_err() && tx_dir.exists() {
                let _ = fs::remove_dir_all(&tx_dir);
            }
            install_inner
        }
    };

    match swap_res {
        Ok((active, prev)) => {
            crate::fgaa_android_runtime::sync_avatar_vision_directory();
            emit_progress(
                app,
                "completed",
                1,
                1,
                format!("Installed avatar vision bundle {active}"),
            );
            AvatarVisionOtaInstallResult {
                status: "installed".into(),
                active_version: Some(active.clone()),
                previous_version: prev,
                index_version: Some(verified_meta.index_version),
                model_sha256: Some(verified_meta.model_sha256),
                reason: None,
                message: format!("Installed and verified avatar vision resources ({active})"),
            }
        }
        Err((code, msg)) => reject(&code, msg, true),
    }
}

pub fn avatar_vision_ota_rollback_in_dir(root: &Path) -> AvatarVisionOtaRollbackResult {
    let _guard = ota_lock().lock().unwrap_or_else(|e| e.into_inner());
    let state = load_state(root);
    let current = state.active_version.clone();
    let Some(prev) = state.previous_valid_version.clone() else {
        return AvatarVisionOtaRollbackResult {
            ok: false,
            active_version: current,
            previous_version: None,
            reason: Some("no_previous_version".into()),
            message: "No previous valid avatar vision version available for rollback".into(),
        };
    };
    if !is_safe_version(&prev) {
        return AvatarVisionOtaRollbackResult {
            ok: false,
            active_version: current,
            previous_version: Some(prev),
            reason: Some("invalid_version".into()),
            message: "Invalid previous version identifier".into(),
        };
    }
    let prev_dir = versions_dir(root).join(&prev);
    if !prev_dir.is_dir() {
        return AvatarVisionOtaRollbackResult {
            ok: false,
            active_version: current,
            previous_version: Some(prev.clone()),
            reason: Some("previous_version_missing".into()),
            message: format!("Previous version directory missing for {prev}"),
        };
    }

    let verified_meta = match verify_version_dir_full(&prev_dir, &prev) {
        Ok(meta) => meta,
        Err((_code, detail)) => {
            let mut updated = state;
            updated.last_error = Some(detail.clone());
            updated.updated_at_epoch_ms = now_epoch_ms();
            let _ = persist_state(root, &updated);
            return AvatarVisionOtaRollbackResult {
                ok: false,
                active_version: current,
                previous_version: Some(prev),
                reason: Some("previous_version_corrupt".into()),
                message: format!("Previous version failed SHA-256 verification: {detail}"),
            };
        }
    };

    let next_state = PersistedAvatarOtaState {
        schema_version: SUPPORTED_SCHEMA_VERSION,
        active_version: Some(prev.clone()),
        previous_valid_version: None,
        model_version: Some(verified_meta.model_version),
        model_sha256: Some(verified_meta.model_sha256),
        index_version: Some(verified_meta.index_version),
        updated_at_epoch_ms: now_epoch_ms(),
        manifest_url: state.manifest_url,
        last_error: None,
    };
    if let Err(err) = persist_state(root, &next_state) {
        return AvatarVisionOtaRollbackResult {
            ok: false,
            active_version: current,
            previous_version: Some(prev),
            reason: Some("state_persist_failed".into()),
            message: err,
        };
    }

    crate::fgaa_android_runtime::sync_avatar_vision_directory();
    AvatarVisionOtaRollbackResult {
        ok: true,
        active_version: Some(prev.clone()),
        previous_version: None,
        reason: None,
        message: format!("Rolled back avatar vision resources to verified version {prev}"),
    }
}

// ============================================================================
// Tauri Commands
// ============================================================================

#[tauri::command]
pub async fn avatar_vision_ota_status() -> Result<AvatarVisionOtaStatus, String> {
    let root = ota_root_dir()?;
    let bundled = default_bundled_resource_dir();
    Ok(avatar_vision_ota_status_in_dir(&root, bundled.as_deref()))
}

#[tauri::command]
pub async fn avatar_vision_ota_check_only(
    manifest_url: Option<String>,
) -> Result<AvatarVisionOtaCheckResult, String> {
    let data_dir = crate::commands::utils::get_app_data_dir()?;
    let root = avatar_vision_root(&data_dir);
    let bundled = default_bundled_resource_dir();
    let accel = load_accelerator_config(&data_dir);
    Ok(
        avatar_vision_ota_check_only_in_dir(&root, bundled.as_deref(), manifest_url, &accel, false)
            .await,
    )
}

#[tauri::command]
pub async fn avatar_vision_ota_check_and_install(
    app: tauri::AppHandle,
    manifest_url: Option<String>,
) -> Result<AvatarVisionOtaInstallResult, String> {
    let data_dir = crate::commands::utils::get_app_data_dir()?;
    let root = avatar_vision_root(&data_dir);
    let bundled = default_bundled_resource_dir();
    let accel = load_accelerator_config(&data_dir);
    Ok(avatar_vision_ota_check_and_install_in_dir(
        Some(&app),
        &root,
        bundled.as_deref(),
        manifest_url,
        &accel,
        false,
    )
    .await)
}

#[tauri::command]
pub async fn avatar_vision_ota_rollback() -> Result<AvatarVisionOtaRollbackResult, String> {
    let root = ota_root_dir()?;
    Ok(avatar_vision_ota_rollback_in_dir(&root))
}

// ============================================================================
// Comprehensive Unit & Loopback HTTP Integration Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{routing::get, Router};
    use serde_json::json;
    use std::io::{Cursor, Write};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use zip::write::SimpleFileOptions;

    struct FixtureRelease {
        manifest_json: String,
        model_bytes: Vec<u8>,
        model_sha: String,
        zip_bytes: Vec<u8>,
    }

    fn build_fixture_release(
        base_url: &str,
        route_prefix: &str,
        model_version: &str,
        model_payload: &[u8],
        index_version: &str,
        schema_version: i64,
        min_app_format: i64,
        opts: FixtureTamperOpts,
    ) -> FixtureRelease {
        let model_sha = sha256_hex(model_payload);
        let model_filename = "fgaa-icon-embed-mnv3s-v2.onnx";

        let mut parts_idx_manifest = serde_json::Map::new();
        let mut parts_top_manifest = serde_json::Map::new();
        let mut zip_files: Vec<(String, Vec<u8>)> = Vec::new();

        for (i, &pname) in REQUIRED_PARTITIONS.iter().enumerate() {
            let fname = format!("index_{pname}.fp16");
            let mut data = format!("FP16-{index_version}-{pname}-{i}").into_bytes();
            let declared_sha = sha256_hex(&data);
            let declared_size = data.len() as u64;
            if opts.tamper_partition_bytes && i == 0 {
                data[0] ^= 0xFF;
            }
            parts_idx_manifest.insert(
                pname.to_string(),
                json!({
                    "file": fname,
                    "size_bytes": declared_size,
                    "sha256": declared_sha,
                    "num_vectors": 1,
                    "embedding_dim": 128,
                    "rows": []
                }),
            );
            parts_top_manifest.insert(
                pname.to_string(),
                json!({
                    "file": fname,
                    "sizeBytes": declared_size,
                    "sha256": declared_sha,
                    "numVectors": 1
                }),
            );
            zip_files.push((fname, data));
        }

        let idx_model_sha = if opts.mismatch_index_manifest_model_sha {
            "f".repeat(64)
        } else {
            model_sha.clone()
        };

        let index_manifest = json!({
            "schema_version": 2,
            "index_version": index_version,
            "model_version": model_version,
            "model_sha256": idx_model_sha,
            "total_vectors": 5,
            "partitions": parts_idx_manifest
        });
        zip_files.insert(
            0,
            (
                "index_manifest.json".to_string(),
                index_manifest.to_string().into_bytes(),
            ),
        );

        let mut cursor = Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut cursor);
            let zopts =
                SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
            if opts.inject_zip_slip {
                zw.start_file("../escaped_evil.txt", zopts).unwrap();
                zw.write_all(b"pwned").unwrap();
            }
            for (name, bytes) in &zip_files {
                zw.start_file(name, zopts).unwrap();
                zw.write_all(bytes).unwrap();
            }
            zw.finish().unwrap();
        }
        let zip_bytes = cursor.into_inner();
        let declared_zip_sha = if opts.tamper_zip_sha {
            "0".repeat(64)
        } else {
            sha256_hex(&zip_bytes)
        };
        let declared_model_sha = if opts.tamper_model_sha {
            "1".repeat(64)
        } else {
            model_sha.clone()
        };

        let manifest = json!({
            "schemaVersion": schema_version,
            "minAppFormatVersion": min_app_format,
            "model": {
                "modelId": "fgaa-icon-embed-mnv3s",
                "version": model_version,
                "filename": model_filename,
                "bytes": model_payload.len(),
                "sha256": declared_model_sha,
                "hfRepo": "heptagon196/fgaa-models",
                "hfRevision": "fbe21ef10d73a313cccdb69644e54f6aa0e85faa",
                "hfPath": format!("{route_prefix}/{model_filename}"),
                "mirrors": [base_url]
            },
            "index": {
                "version": index_version,
                "modelSha256": declared_model_sha,
                "assetName": format!("fgaa-icon-index-{index_version}.zip"),
                "assetUrl": format!("{base_url}/{route_prefix}/index.zip"),
                "bytes": zip_bytes.len(),
                "sha256": declared_zip_sha,
                "partitions": parts_top_manifest
            }
        });

        FixtureRelease {
            manifest_json: manifest.to_string(),
            model_bytes: model_payload.to_vec(),
            model_sha,
            zip_bytes,
        }
    }

    #[derive(Default, Clone, Copy)]
    struct FixtureTamperOpts {
        tamper_model_sha: bool,
        tamper_zip_sha: bool,
        tamper_partition_bytes: bool,
        mismatch_index_manifest_model_sha: bool,
        inject_zip_slip: bool,
    }

    fn write_bundled_fixture(
        resource_dir: &Path,
        model_version: &str,
        model_payload: &[u8],
        index_version: &str,
    ) -> PathBuf {
        let avatar_dir = resource_dir.join("model").join("avatar");
        let index_dir = avatar_dir.join("index");
        fs::create_dir_all(&index_dir).unwrap();
        let model_sha = sha256_hex(model_payload);
        fs::write(avatar_dir.join("fgaa-icon-embed-mnv3s-v2.onnx"), model_payload).unwrap();

        let mut parts = serde_json::Map::new();
        for (i, &pname) in REQUIRED_PARTITIONS.iter().enumerate() {
            let fname = format!("index_{pname}.fp16");
            let data = format!("BUNDLED-FP16-{index_version}-{pname}-{i}").into_bytes();
            let sha = sha256_hex(&data);
            fs::write(index_dir.join(&fname), &data).unwrap();
            parts.insert(
                pname.to_string(),
                json!({
                    "file": fname,
                    "size_bytes": data.len(),
                    "sha256": sha
                }),
            );
        }
        let manifest = json!({
            "schema_version": 2,
            "index_version": index_version,
            "model_version": model_version,
            "model_sha256": model_sha,
            "partitions": parts
        });
        fs::write(
            index_dir.join("index_manifest.json"),
            manifest.to_string(),
        )
        .unwrap();
        avatar_dir
    }

    #[test]
    fn enforces_https_and_rejects_private_or_credential_urls_in_prod() {
        assert!(validate_remote_url(DEFAULT_MANIFEST_URL, false).is_ok());
        assert!(validate_remote_url("http://github.com/a/b", false).is_err());
        assert!(validate_remote_url("http://127.0.0.1:8080/m.json", false).is_err());
        assert!(validate_remote_url("https://localhost/m.json", false).is_err());
        assert!(validate_remote_url("https://192.168.1.5/m.json", false).is_err());
        assert!(validate_remote_url("https://10.0.0.1/m.json", false).is_err());
        assert!(validate_remote_url("https://user:pass@github.com/m.json", false).is_err());
        assert!(validate_remote_url("http://127.0.0.1:8080/m.json", true).is_ok());
    }

    #[test]
    fn github_route_plan_supports_direct_and_gh_proxy_fallback() {
        let auto_cfg = GitHubAcceleratorConfig::default();
        let urls = build_github_candidate_urls(DEFAULT_MANIFEST_URL, &auto_cfg, false);
        assert!(urls.iter().any(|u| u == DEFAULT_MANIFEST_URL));
        assert!(urls
            .iter()
            .any(|u| u.starts_with("https://gh-proxy.com/https://github.com/")));
    }

    #[tokio::test]
    async fn full_lifecycle_fresh_install_incremental_index_swap_pins_rollback_and_bundled_fallback() {
        let tmp = tempfile::tempdir().unwrap();
        let app_data = tmp.path().join("appdata");
        let root = avatar_vision_root(&app_data);
        let bundled_res = tmp.path().join("pkg_resource");
        let accel = GitHubAcceleratorConfig::default();

        let model_v2_bytes = b"ONNX-MODEL-V2-PAYLOAD-BYTES-0001".to_vec();
        let model_v3_bytes = b"ONNX-MODEL-V3-NEW-PAYLOAD-BYTES-0002".to_vec();

        // Bind listener first so manifests contain the exact loopback base URL.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base = format!("http://127.0.0.1:{}", addr.port());

        let r1 = Arc::new(build_fixture_release(
            &base,
            "r1",
            "v2.0.0",
            &model_v2_bytes,
            "20261224.100",
            2,
            2,
            FixtureTamperOpts::default(),
        ));
        let r2_index_only = Arc::new(build_fixture_release(
            &base,
            "r2",
            "v2.0.0",
            &model_v2_bytes,
            "20261224.200",
            2,
            2,
            FixtureTamperOpts::default(),
        ));
        let r3_new_model = Arc::new(build_fixture_release(
            &base,
            "r3",
            "v2.1.0",
            &model_v3_bytes,
            "20261225.300",
            SUPPORTED_SCHEMA_VERSION,
            SUPPORTED_APP_FORMAT_VERSION,
            FixtureTamperOpts::default(),
        ));
        let r_bad_schema = Arc::new(build_fixture_release(
            &base,
            "bad-schema",
            "v4.0.0",
            &model_v3_bytes,
            "20261226.400",
            SUPPORTED_SCHEMA_VERSION + 1,
            SUPPORTED_APP_FORMAT_VERSION,
            FixtureTamperOpts::default(),
        ));
        let r_bad_min_app = Arc::new(build_fixture_release(
            &base,
            "bad-minapp",
            "v2.9.0",
            &model_v3_bytes,
            "20261226.401",
            2,
            99,
            FixtureTamperOpts::default(),
        ));
        let r_tamper_zip = Arc::new(build_fixture_release(
            &base,
            "tamper-zip",
            "v2.0.0",
            &model_v2_bytes,
            "20261226.500",
            2,
            2,
            FixtureTamperOpts {
                tamper_zip_sha: true,
                ..Default::default()
            },
        ));
        let r_tamper_part = Arc::new(build_fixture_release(
            &base,
            "tamper-part",
            "v2.0.0",
            &model_v2_bytes,
            "20261226.501",
            2,
            2,
            FixtureTamperOpts {
                tamper_partition_bytes: true,
                ..Default::default()
            },
        ));
        let r_mismatch_idx = Arc::new(build_fixture_release(
            &base,
            "mismatch-idx",
            "v2.0.0",
            &model_v2_bytes,
            "20261226.502",
            2,
            2,
            FixtureTamperOpts {
                mismatch_index_manifest_model_sha: true,
                ..Default::default()
            },
        ));
        let r_zip_slip = Arc::new(build_fixture_release(
            &base,
            "zip-slip",
            "v2.0.0",
            &model_v2_bytes,
            "20261226.503",
            2,
            2,
            FixtureTamperOpts {
                inject_zip_slip: true,
                ..Default::default()
            },
        ));

        let r1_model_hits = Arc::new(AtomicUsize::new(0));
        let r2_model_hits = Arc::new(AtomicUsize::new(0));
        let r3_model_hits = Arc::new(AtomicUsize::new(0));

        let app = Router::new()
            .route(
                "/r1/manifest.json",
                get({
                    let f = r1.clone();
                    move || async move { f.manifest_json.clone() }
                }),
            )
            .route(
                "/heptagon196/fgaa-models/resolve/fbe21ef10d73a313cccdb69644e54f6aa0e85faa/r1/fgaa-icon-embed-mnv3s-v2.onnx",
                get({
                    let f = r1.clone();
                    let hits = r1_model_hits.clone();
                    move || async move {
                        hits.fetch_add(1, Ordering::SeqCst);
                        f.model_bytes.clone()
                    }
                }),
            )
            .route(
                "/r1/index.zip",
                get({
                    let f = r1.clone();
                    move || async move { f.zip_bytes.clone() }
                }),
            )
            .route(
                "/r2/manifest.json",
                get({
                    let f = r2_index_only.clone();
                    move || async move { f.manifest_json.clone() }
                }),
            )
            .route(
                "/heptagon196/fgaa-models/resolve/fbe21ef10d73a313cccdb69644e54f6aa0e85faa/r2/fgaa-icon-embed-mnv3s-v2.onnx",
                get({
                    let f = r2_index_only.clone();
                    let hits = r2_model_hits.clone();
                    move || async move {
                        hits.fetch_add(1, Ordering::SeqCst);
                        f.model_bytes.clone()
                    }
                }),
            )
            .route(
                "/r2/index.zip",
                get({
                    let f = r2_index_only.clone();
                    move || async move { f.zip_bytes.clone() }
                }),
            )
            .route(
                "/r3/manifest.json",
                get({
                    let f = r3_new_model.clone();
                    move || async move { f.manifest_json.clone() }
                }),
            )
            .route(
                "/heptagon196/fgaa-models/resolve/fbe21ef10d73a313cccdb69644e54f6aa0e85faa/r3/fgaa-icon-embed-mnv3s-v2.onnx",
                get({
                    let f = r3_new_model.clone();
                    let hits = r3_model_hits.clone();
                    move || async move {
                        hits.fetch_add(1, Ordering::SeqCst);
                        f.model_bytes.clone()
                    }
                }),
            )
            .route(
                "/r3/index.zip",
                get({
                    let f = r3_new_model.clone();
                    move || async move { f.zip_bytes.clone() }
                }),
            )
            .route(
                "/bad-schema/manifest.json",
                get({
                    let f = r_bad_schema.clone();
                    move || async move { f.manifest_json.clone() }
                }),
            )
            .route(
                "/bad-minapp/manifest.json",
                get({
                    let f = r_bad_min_app.clone();
                    move || async move { f.manifest_json.clone() }
                }),
            )
            .route(
                "/tamper-zip/manifest.json",
                get({
                    let f = r_tamper_zip.clone();
                    move || async move { f.manifest_json.clone() }
                }),
            )
            .route(
                "/tamper-zip/index.zip",
                get({
                    let f = r_tamper_zip.clone();
                    move || async move { f.zip_bytes.clone() }
                }),
            )
            .route(
                "/tamper-part/manifest.json",
                get({
                    let f = r_tamper_part.clone();
                    move || async move { f.manifest_json.clone() }
                }),
            )
            .route(
                "/tamper-part/index.zip",
                get({
                    let f = r_tamper_part.clone();
                    move || async move { f.zip_bytes.clone() }
                }),
            )
            .route(
                "/mismatch-idx/manifest.json",
                get({
                    let f = r_mismatch_idx.clone();
                    move || async move { f.manifest_json.clone() }
                }),
            )
            .route(
                "/mismatch-idx/index.zip",
                get({
                    let f = r_mismatch_idx.clone();
                    move || async move { f.zip_bytes.clone() }
                }),
            )
            .route(
                "/zip-slip/manifest.json",
                get({
                    let f = r_zip_slip.clone();
                    move || async move { f.manifest_json.clone() }
                }),
            )
            .route(
                "/zip-slip/index.zip",
                get({
                    let f = r_zip_slip.clone();
                    move || async move { f.zip_bytes.clone() }
                }),
            );

        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        // 0. Before any OTA or bundled dir -> unavailable
        let st0 = avatar_vision_ota_status_in_dir(&root, None);
        assert_eq!(st0.source, "unavailable");
        assert!(resolve_effective_avatar_vision_dir(&app_data, None).is_none());

        // 0b. Bundled fallback works when bundled dir exists and no OTA installed
        let bundled_avatar =
            write_bundled_fixture(&bundled_res, "v2.0.0", &model_v2_bytes, "20261220.001");
        let st_bundled = avatar_vision_ota_status_in_dir(&root, Some(&bundled_res));
        assert_eq!(st_bundled.source, "bundled");
        assert_eq!(st_bundled.index_version.as_deref(), Some("20261220.001"));
        assert_eq!(
            resolve_effective_avatar_vision_dir(&app_data, Some(&bundled_res)),
            Some(bundled_avatar.clone())
        );

        // 0c. Check-only against r1 when bundled already has same model_sha256 -> requires_model_download == false!
        let chk_with_bundled = avatar_vision_ota_check_only_in_dir(
            &root,
            Some(&bundled_res),
            Some(format!("{base}/r1/manifest.json")),
            &accel,
            true,
        )
        .await;
        assert!(chk_with_bundled.has_update);
        assert!(!chk_with_bundled.requires_model_download);
        assert_eq!(
            chk_with_bundled.estimated_bytes,
            Some(r1.zip_bytes.len() as u64)
        );

        // 1. Fresh install WITHOUT bundled dir -> downloads BOTH model + index
        let chk_fresh = avatar_vision_ota_check_only_in_dir(
            &root,
            None,
            Some(format!("{base}/r1/manifest.json")),
            &accel,
            true,
        )
        .await;
        assert!(chk_fresh.has_update);
        assert!(chk_fresh.requires_model_download);
        assert_eq!(
            chk_fresh.estimated_bytes,
            Some((r1.model_bytes.len() + r1.zip_bytes.len()) as u64)
        );

        let ins1 = avatar_vision_ota_check_and_install_in_dir(
            None,
            &root,
            None,
            Some(format!("{base}/r1/manifest.json")),
            &accel,
            true,
        )
        .await;
        assert_eq!(ins1.status, "installed");
        assert_eq!(ins1.active_version.as_deref(), Some("v2.0.0__20261224.100"));
        assert_eq!(r1_model_hits.load(Ordering::SeqCst), 1);
        assert!(model_cache_path(&root, &r1.model_sha).is_file());
        // OTA takes priority over bundled now!
        assert_eq!(
            resolve_effective_avatar_vision_dir(&app_data, Some(&bundled_res)),
            Some(versions_dir(&root).join("v2.0.0__20261224.100"))
        );

        // Re-installing same version reports up_to_date
        let ins1_again = avatar_vision_ota_check_and_install_in_dir(
            None,
            &root,
            None,
            Some(format!("{base}/r1/manifest.json")),
            &accel,
            true,
        )
        .await;
        assert_eq!(ins1_again.status, "up_to_date");

        // 2. Index-only incremental update (r2 shares model_v2_bytes) -> 0 model downloads!
        let chk_r2 = avatar_vision_ota_check_only_in_dir(
            &root,
            None,
            Some(format!("{base}/r2/manifest.json")),
            &accel,
            true,
        )
        .await;
        assert!(chk_r2.has_update);
        assert!(!chk_r2.requires_model_download);
        assert_eq!(chk_r2.estimated_bytes, Some(r2_index_only.zip_bytes.len() as u64));

        let ins2 = avatar_vision_ota_check_and_install_in_dir(
            None,
            &root,
            None,
            Some(format!("{base}/r2/manifest.json")),
            &accel,
            true,
        )
        .await;
        assert_eq!(ins2.status, "installed");
        assert_eq!(ins2.active_version.as_deref(), Some("v2.0.0__20261224.200"));
        assert_eq!(ins2.previous_version.as_deref(), Some("v2.0.0__20261224.100"));
        assert_eq!(
            r2_model_hits.load(Ordering::SeqCst),
            0,
            "Index-only update must reuse cached model without downloading it again!"
        );

        // 3. Rejections: unsupported schema, unsupported minAppFormatVersion, tampered ZIP, tampered partition, model_sha256 mismatch, Zip Slip
        for (route, expected_reason) in [
            ("bad-schema", "unsupported_schema"),
            ("bad-minapp", "unsupported_schema"),
            ("tamper-zip", "digest_mismatch"),
            ("tamper-part", "digest_mismatch"),
            ("mismatch-idx", "model_index_mismatch"),
            ("zip-slip", "unsafe_archive_path"),
        ] {
            let res = avatar_vision_ota_check_and_install_in_dir(
                None,
                &root,
                None,
                Some(format!("{base}/{route}/manifest.json")),
                &accel,
                true,
            )
            .await;
            assert_eq!(res.status, "rejected", "route={route}");
            assert_eq!(
                res.reason.as_deref(),
                Some(expected_reason),
                "route={route}, msg={}",
                res.message
            );
            assert_eq!(
                res.active_version.as_deref(),
                Some("v2.0.0__20261224.200"),
                "active version must stay unchanged after rejection on {route}"
            );
            assert!(!staging_dir(&root).join("escaped_evil.txt").exists());
            let leftovers = fs::read_dir(staging_dir(&root))
                .map(|rd| rd.count())
                .unwrap_or(0);
            assert_eq!(leftovers, 0, "staging must be cleaned after {route}");
        }

        // 4. Pin r2, upgrade to r3 (new model + index atomic swap), verify retention keeps latest 2 (r3 + r2) and prunes r1!
        let pinned = pin_run(&root, "active-battle-run").unwrap();
        assert_eq!(pinned, "v2.0.0__20261224.200");
        assert!(avatar_vision_ota_status_in_dir(&root, None)
            .pinned_runs
            .contains(&"active-battle-run".to_string()));

        // Overwriting the pinned version in place (by tampering active? No: r2 is already up_to_date; test pin block by rolling back or re-installing pinned after modifying a file)
        // First upgrade to r3 (allowed because r3 goes to a new directory while r2 stays intact for the active run!)
        let ins3 = avatar_vision_ota_check_and_install_in_dir(
            None,
            &root,
            None,
            Some(format!("{base}/r3/manifest.json")),
            &accel,
            true,
        )
        .await;
        assert_eq!(ins3.status, "installed");
        assert_eq!(ins3.active_version.as_deref(), Some("v2.1.0__20261225.300"));
        assert_eq!(ins3.previous_version.as_deref(), Some("v2.0.0__20261224.200"));
        assert_eq!(r3_model_hits.load(Ordering::SeqCst), 1);

        // Latest 2 versions (r3 and r2) kept; oldest (r1) pruned!
        assert!(versions_dir(&root).join("v2.1.0__20261225.300").is_dir());
        assert!(versions_dir(&root).join("v2.0.0__20261224.200").is_dir());
        assert!(!versions_dir(&root).join("v2.0.0__20261224.100").exists());

        // Attempting to reinstall the still-pinned version r2 in place MUST be rejected!
        let blocked = avatar_vision_ota_check_and_install_in_dir(
            None,
            &root,
            None,
            Some(format!("{base}/r2/manifest.json")),
            &accel,
            true,
        )
        .await;
        assert_eq!(blocked.status, "rejected");
        assert_eq!(
            blocked.reason.as_deref(),
            Some("version_pinned_by_active_run")
        );
        assert!(unpin_run("active-battle-run"));

        // 5. Rollback to r2 succeeds after full SHA-256 verification
        let rb = avatar_vision_ota_rollback_in_dir(&root);
        assert!(rb.ok);
        assert_eq!(rb.active_version.as_deref(), Some("v2.0.0__20261224.200"));
        assert_eq!(rb.previous_version, None);

        // 6. Upgrade to r3 again, tamper a `.fp16` in previous version r2 -> rollback MUST be refused!
        let ins3_again = avatar_vision_ota_check_and_install_in_dir(
            None,
            &root,
            None,
            Some(format!("{base}/r3/manifest.json")),
            &accel,
            true,
        )
        .await;
        assert_eq!(ins3_again.status, "installed");
        fs::write(
            versions_dir(&root)
                .join("v2.0.0__20261224.200")
                .join("index/index_servant_square.fp16"),
            b"tampered-fp16-data",
        )
        .unwrap();
        let rb_corrupt = avatar_vision_ota_rollback_in_dir(&root);
        assert!(!rb_corrupt.ok);
        assert_eq!(rb_corrupt.reason.as_deref(), Some("previous_version_corrupt"));
        assert_eq!(
            rb_corrupt.active_version.as_deref(),
            Some("v2.1.0__20261225.300")
        );
    }

    #[tokio::test]
    async fn reuses_bundled_model_rejects_tampered_model_and_falls_back_to_bundled_on_ota_corruption()
    {
        let tmp = tempfile::tempdir().unwrap();
        let app_data = tmp.path().join("appdata");
        let root = avatar_vision_root(&app_data);
        let bundled_res = tmp.path().join("pkg_resource");
        let accel = GitHubAcceleratorConfig::default();

        let model_v2_bytes = b"BUNDLED-ONNX-MODEL-V2-BYTES-9999".to_vec();
        let model_bad_bytes = b"TAMPERED-ONNX-MODEL-PAYLOAD-8888".to_vec();
        let bundled_avatar =
            write_bundled_fixture(&bundled_res, "v2.0.0", &model_v2_bytes, "20261220.001");

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base = format!("http://127.0.0.1:{}", addr.port());

        let r_from_bundled = Arc::new(build_fixture_release(
            &base,
            "bundled-reuse",
            "v2.0.0",
            &model_v2_bytes,
            "20261224.301",
            2,
            2,
            FixtureTamperOpts::default(),
        ));
        let r_tamper_model = Arc::new(build_fixture_release(
            &base,
            "tamper-model",
            "v2.2.0",
            &model_bad_bytes,
            "20261224.302",
            2,
            2,
            FixtureTamperOpts {
                tamper_model_sha: true,
                ..Default::default()
            },
        ));

        let reuse_model_hits = Arc::new(AtomicUsize::new(0));
        let app = Router::new()
            .route(
                "/bundled-reuse/manifest.json",
                get({
                    let f = r_from_bundled.clone();
                    move || async move { f.manifest_json.clone() }
                }),
            )
            .route(
                "/heptagon196/fgaa-models/resolve/fbe21ef10d73a313cccdb69644e54f6aa0e85faa/bundled-reuse/fgaa-icon-embed-mnv3s-v2.onnx",
                get({
                    let f = r_from_bundled.clone();
                    let hits = reuse_model_hits.clone();
                    move || async move {
                        hits.fetch_add(1, Ordering::SeqCst);
                        f.model_bytes.clone()
                    }
                }),
            )
            .route(
                "/bundled-reuse/index.zip",
                get({
                    let f = r_from_bundled.clone();
                    move || async move { f.zip_bytes.clone() }
                }),
            )
            .route(
                "/tamper-model/manifest.json",
                get({
                    let f = r_tamper_model.clone();
                    move || async move { f.manifest_json.clone() }
                }),
            )
            .route(
                "/heptagon196/fgaa-models/resolve/fbe21ef10d73a313cccdb69644e54f6aa0e85faa/tamper-model/fgaa-icon-embed-mnv3s-v2.onnx",
                get({
                    let f = r_tamper_model.clone();
                    move || async move { f.model_bytes.clone() }
                }),
            )
            .route(
                "/tamper-model/index.zip",
                get({
                    let f = r_tamper_model.clone();
                    move || async move { f.zip_bytes.clone() }
                }),
            );

        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        // 1. Installing new index with same model_sha256 as bundled dir MUST reuse bundled model (0 HTTP model downloads)
        let ins = avatar_vision_ota_check_and_install_in_dir(
            None,
            &root,
            Some(&bundled_res),
            Some(format!("{base}/bundled-reuse/manifest.json")),
            &accel,
            true,
        )
        .await;
        assert_eq!(ins.status, "installed");
        assert_eq!(reuse_model_hits.load(Ordering::SeqCst), 0);

        // 2. Tampered model download MUST be rejected with digest_mismatch and leave active OTA untouched
        let bad = avatar_vision_ota_check_and_install_in_dir(
            None,
            &root,
            Some(&bundled_res),
            Some(format!("{base}/tamper-model/manifest.json")),
            &accel,
            true,
        )
        .await;
        assert_eq!(bad.status, "rejected");
        assert_eq!(bad.reason.as_deref(), Some("digest_mismatch"));
        assert_eq!(bad.active_version.as_deref(), Some("v2.0.0__20261224.301"));

        // 3. If active OTA directory is deleted/missing, resolver gracefully falls back to bundled dir
        fs::remove_dir_all(versions_dir(&root).join("v2.0.0__20261224.301")).unwrap();
        assert_eq!(
            resolve_effective_avatar_vision_dir(&app_data, Some(&bundled_res)),
            Some(bundled_avatar)
        );
        let st_fallback = avatar_vision_ota_status_in_dir(&root, Some(&bundled_res));
        assert_eq!(st_fallback.source, "bundled");
    }

    #[test]
    fn extract_index_zip_allows_valid_optional_vision_config_and_rejects_malformed() {
        let tmp = tempfile::tempdir().unwrap();

        // 1. Valid optional vision_config.json inside index ZIP extracts cleanly
        let ok_zip = tmp.path().join("ok.zip");
        {
            let f = File::create(&ok_zip).unwrap();
            let mut zw = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default();
            zw.start_file("index_manifest.json", opts).unwrap();
            std::io::Write::write_all(&mut zw, b"{}").unwrap();
            zw.start_file("vision_config.json", opts).unwrap();
            std::io::Write::write_all(
                &mut zw,
                br#"{"schemaVersion":1,"thresholds":{"servantCommandMiniFan":{"minScore":0.48,"minMargin":0.10}}}"#,
            )
            .unwrap();
            zw.finish().unwrap();
        }
        let ok_dest = tmp.path().join("ok_dest");
        assert!(validate_and_extract_index_zip(&ok_zip, &ok_dest).is_ok());
        assert!(ok_dest.join("vision_config.json").is_file());

        // 2. Malformed vision_config.json is rejected cleanly
        let bad_zip = tmp.path().join("bad.zip");
        {
            let f = File::create(&bad_zip).unwrap();
            let mut zw = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default();
            zw.start_file("vision_config.json", opts).unwrap();
            std::io::Write::write_all(&mut zw, b"{not valid json").unwrap();
            zw.finish().unwrap();
        }
        let bad_dest = tmp.path().join("bad_dest");
        let err = validate_and_extract_index_zip(&bad_zip, &bad_dest).unwrap_err();
        assert_eq!(err.0, "invalid_archive");

        // 3. Unexpected non-allowlisted file type is still rejected
        let evil_zip = tmp.path().join("evil.zip");
        {
            let f = File::create(&evil_zip).unwrap();
            let mut zw = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default();
            zw.start_file("evil.dll", opts).unwrap();
            std::io::Write::write_all(&mut zw, b"MZ").unwrap();
            zw.finish().unwrap();
        }
        let evil_dest = tmp.path().join("evil_dest");
        let err2 = validate_and_extract_index_zip(&evil_zip, &evil_dest).unwrap_err();
        assert_eq!(err2.0, "unsafe_archive_path");
    }
}
