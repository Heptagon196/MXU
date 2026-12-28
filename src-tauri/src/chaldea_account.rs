//! Chaldea Account Sync Backend:
//! - Encrypted JWT storage (`<data_dir>/chaldea-sync/auth.enc`, outside WebDAV sync scope)
//!   reusing `webdav/crypto.rs` (AES-256-GCM + PBKDF2-HMAC-SHA256 + HKDF-SHA256).
//! - Login / Logout / Status / List & Pull Cloud Backups / Import Local `chaldea-userdata-*.json`.
//! - 100% shared `UserData` v4 -> FGAA `AccountSnapshot` parser & mapper (`source: 'chaldea_import'`).
//! - Strict `version === 4` Baseline-passthrough Patch preserving 100% of unknown & proprietary
//!   Chaldea keys (`sq_plan`, `saintQuartzPlan`, `glpk`, `freeLPParams`, `events`, `settings`, etc.).
//! - Cloud Push re-fetches latest cloud backup before patching and appends a new `backupId`
//!   with `os: "FGAA Sync (<platform>)"` (never deletes old backups).

use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use chrono::{DateTime, Utc};
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use zeroize::Zeroize;

use crate::atlas_cache::atomic_write_bytes;
use crate::chaldea_data::{self, build_http_client, ensure_index, load_settings};
use crate::commands::log_secrets;
use crate::webdav::crypto::{decrypt_json_envelope, encrypt_json_envelope, EncryptedEnvelope};
use crate::webdav::secrets::make_secret_hint;

pub const CHALDEA_API_CN: &str = "https://api-cn.chaldea.center";
pub const CHALDEA_API_GLOBAL: &str = "https://api.chaldea.center";
pub const CHALDEA_CLIENT_VER: &str = "2.12.0";
pub const CHALDEA_CLIENT_BUILD: &str = "1200";
pub const SUPPORTED_USERDATA_VERSION: i64 = 4;

const AUTH_ENVELOPE_AAD: &str = "fgaa-chaldea-account-auth-v1";
const DEVICE_KEY_DOMAIN: &str = "fgaa-chaldea-device-key-v1:";

// ============================================================================
// Public DTOs (camelCase Tauri contract matching upstream/mxu/src/fgaa/laplace/types.ts)
// ============================================================================

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChaldeaAccountStatus {
    pub logged_in: bool,
    pub expired: bool,
    pub session_expired: bool,
    pub user_id: Option<i64>,
    pub username: Option<String>,
    pub email: Option<String>,
    pub role: Option<i64>,
    pub server: String,
    pub token_hint: Option<String>,
    pub api_mirror_cn: bool,
    pub has_baseline: bool,
    pub last_backup_id: Option<i64>,
    pub last_synced_at: Option<String>,
    pub baseline_profile_ids: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChaldeaLogoutResult {
    pub logged_out: bool,
    pub remote_notified: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChaldeaBackupSummary {
    pub id: i64,
    pub user_id: i64,
    pub app_ver: Option<String>,
    pub os: Option<String>,
    pub created_at: String,
    pub created_at_ts: i64,
    #[serde(default)]
    pub size_bytes: Option<usize>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChaldeaUserSlotSummary {
    pub user_key: String,
    pub index: usize,
    pub id: String,
    pub name: String,
    pub server: String,
    pub region: String,
    pub servant_count: usize,
    pub ce_count: usize,
    pub item_count: usize,
    pub board_node_count: usize,
    pub class_board_count: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChaldeaImportCounts {
    pub items: usize,
    pub servants: usize,
    pub craft_essences: usize,
    pub mystic_codes: usize,
    pub class_boards: usize,
    pub grand_boards: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChaldeaPullBackupResult {
    pub backup_id: Option<i64>,
    pub source: String,
    pub schema_version: i64,
    pub baseline_path: Option<String>,
    pub users: Vec<ChaldeaUserSlotSummary>,
    pub selected_user_key: String,
    pub selected_user_index: usize,
    pub profile_id: String,
    pub region: String,
    pub mapped_snapshot: Value,
    pub snapshot: Value,
    pub partial_patch: Value,
    pub proprietary_keys_preserved: Vec<String>,
    pub summary: ChaldeaImportCounts,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChaldeaPatchDiffEntry {
    /// "material" | "servant" | "ce" | "mystic_code" | "class_board" | "grand_board"
    pub category: String,
    pub key: String,
    pub label: String,
    pub before: Value,
    pub after: Value,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChaldeaPatchPreviewResult {
    pub supported: bool,
    pub baseline_version: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unsupported_reason: Option<String>,
    pub user_key: String,
    pub user_name: String,
    pub material_updates: usize,
    pub servant_updates: usize,
    pub ce_updates: usize,
    pub mystic_code_updates: usize,
    pub board_node_updates: usize,
    pub preserved_proprietary_keys: Vec<String>,
    pub entries: Vec<ChaldeaPatchDiffEntry>,
    pub warnings: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChaldeaPushBackupResult {
    pub backup_id: i64,
    pub os_label: String,
    pub os: String,
    pub created_at: String,
    pub base_backup_id: Option<i64>,
    pub changes_count: usize,
    pub preserved_key_count: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChaldeaExportLocalResult {
    pub filename: String,
    pub output_path: String,
    pub json_content: String,
    pub changes_count: usize,
    pub preserved_key_count: usize,
}

// ============================================================================
// Internal Auth Record & Sync Directory Helpers
// ============================================================================

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredChaldeaAuth {
    pub access_token: String,
    pub user_id: i64,
    pub username: String,
    pub email: Option<String>,
    pub role: i64,
    pub created_at: Option<i64>,
    pub saved_at: String,
    #[serde(default)]
    pub server: Option<String>,
    #[serde(default)]
    pub last_backup_id: Option<i64>,
    #[serde(default)]
    pub last_synced_at: Option<String>,
}

pub(crate) fn chaldea_sync_dir() -> Result<PathBuf, String> {
    let data_dir = crate::commands::utils::get_app_data_dir()?;
    let sync_dir = data_dir.join("chaldea-sync");
    fs::create_dir_all(&sync_dir)
        .map_err(|e| format!("Failed to create chaldea-sync dir: {e}"))?;
    Ok(sync_dir)
}

pub(crate) fn chaldea_api_hosts() -> Vec<&'static str> {
    let settings = load_settings();
    resolve_chaldea_api_hosts(settings.api)
}

pub(crate) fn resolve_chaldea_api_hosts(use_cn: bool) -> Vec<&'static str> {
    if use_cn {
        vec![CHALDEA_API_CN, CHALDEA_API_GLOBAL]
    } else {
        vec![CHALDEA_API_GLOBAL]
    }
}

fn hosts_for_server_override(server: Option<&str>) -> Vec<&'static str> {
    match server.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("cn") => vec![CHALDEA_API_CN, CHALDEA_API_GLOBAL],
        Some("global") => vec![CHALDEA_API_GLOBAL],
        _ => chaldea_api_hosts(),
    }
}

pub(crate) fn platform_label() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        "Windows"
    }
    #[cfg(target_os = "android")]
    {
        "Android"
    }
    #[cfg(target_os = "macos")]
    {
        "macOS"
    }
    #[cfg(target_os = "linux")]
    {
        "Linux"
    }
    #[cfg(not(any(
        target_os = "windows",
        target_os = "android",
        target_os = "macos",
        target_os = "linux"
    )))]
    {
        std::env::consts::OS
    }
}

pub(crate) fn fgaa_sync_os_tag() -> String {
    format!("FGAA Sync ({})", platform_label())
}

pub(crate) fn apply_chaldea_headers(
    req: reqwest::RequestBuilder,
    bearer_token: Option<&str>,
) -> reqwest::RequestBuilder {
    let lang = match crate::app_lang::current_app_lang() {
        crate::app_lang::AppLang::ZhCn | crate::app_lang::AppLang::ZhTw => "zh",
        crate::app_lang::AppLang::JaJp => "ja",
        crate::app_lang::AppLang::KoKr => "ko",
        crate::app_lang::AppLang::EnUs => "en",
    };
    let mut b = req
        .header("x-chaldea-ver", CHALDEA_CLIENT_VER)
        .header("x-chaldea-build", CHALDEA_CLIENT_BUILD)
        .header("x-chaldea-client", "app")
        .header("x-chaldea-platform", std::env::consts::OS)
        .header("x-chaldea-lang", lang);
    if let Some(tok) = bearer_token.map(str::trim).filter(|s| !s.is_empty()) {
        b = b.header(reqwest::header::AUTHORIZATION, format!("Bearer {tok}"));
    }
    b
}

fn sanitize_profile_id(profile_id: &str) -> Result<String, String> {
    let trimmed = profile_id.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return Err("INVALID_PROFILE_ID: profileId must be 1..=128 characters".into());
    }
    if trimmed.contains("..") || trimmed.contains('/') || trimmed.contains('\\') {
        return Err("INVALID_PROFILE_ID: path traversal is not allowed".into());
    }
    let clean: String = trimmed
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' {
                c
            } else {
                '_'
            }
        })
        .collect();
    Ok(clean)
}

fn baseline_path_in_dir(sync_dir: &Path, profile_id: &str) -> Result<PathBuf, String> {
    let clean = sanitize_profile_id(profile_id)?;
    Ok(sync_dir.join(format!("baseline-{clean}.json")))
}

fn auth_enc_path_in_dir(sync_dir: &Path) -> PathBuf {
    sync_dir.join("auth.enc")
}

fn device_key_path_in_dir(sync_dir: &Path) -> PathBuf {
    sync_dir.join(".device.key")
}

fn get_or_create_device_passphrase(sync_dir: &Path) -> Result<String, String> {
    let key_path = device_key_path_in_dir(sync_dir);
    let mut key_hex = if key_path.exists() {
        fs::read_to_string(&key_path)
            .map_err(|e| format!("Failed to read Chaldea auth device key: {e}"))?
            .trim()
            .to_string()
    } else {
        let rng = SystemRandom::new();
        let mut raw = [0u8; 32];
        rng.fill(&mut raw)
            .map_err(|_| "Failed to generate device key".to_string())?;
        let hex: String = raw.iter().map(|b| format!("{b:02x}")).collect();
        raw.zeroize();
        atomic_write_bytes(&key_path, hex.as_bytes())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&key_path, fs::Permissions::from_mode(0o600));
        }
        hex
    };
    if key_hex.is_empty() {
        return Err("Corrupted empty Chaldea auth device key".into());
    }
    let passphrase = format!("{DEVICE_KEY_DOMAIN}{key_hex}");
    key_hex.zeroize();
    Ok(passphrase)
}

pub(crate) fn save_auth_in_dir(sync_dir: &Path, record: &StoredChaldeaAuth) -> Result<(), String> {
    fs::create_dir_all(sync_dir).map_err(|e| format!("Failed to create sync dir: {e}"))?;
    log_secrets::register(&[record.access_token.clone()]);
    let mut passphrase = get_or_create_device_passphrase(sync_dir)?;
    let val = serde_json::to_value(record).map_err(|e| format!("Serialize auth failed: {e}"))?;
    let env = encrypt_json_envelope(&val, &passphrase, AUTH_ENVELOPE_AAD)?;
    passphrase.zeroize();
    let encoded = serde_json::to_vec_pretty(&env)
        .map_err(|e| format!("Serialize auth envelope failed: {e}"))?;
    let auth_path = auth_enc_path_in_dir(sync_dir);
    atomic_write_bytes(&auth_path, &encoded)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&auth_path, fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

pub(crate) fn load_auth_in_dir(sync_dir: &Path) -> Result<Option<StoredChaldeaAuth>, String> {
    let auth_path = auth_enc_path_in_dir(sync_dir);
    if !auth_path.exists() {
        return Ok(None);
    }
    let raw = fs::read(&auth_path).map_err(|e| format!("Read auth.enc failed: {e}"))?;
    let env: EncryptedEnvelope = serde_json::from_slice(&raw)
        .map_err(|e| format!("CHALDEA_AUTH_CORRUPTED: Malformed auth.enc: {e}"))?;
    let mut passphrase = get_or_create_device_passphrase(sync_dir)?;
    let decrypted = decrypt_json_envelope(&env, &passphrase, AUTH_ENVELOPE_AAD);
    passphrase.zeroize();
    let val = decrypted.map_err(|e| format!("CHALDEA_AUTH_DECRYPT_FAILED: {e}"))?;
    let record: StoredChaldeaAuth = serde_json::from_value(val)
        .map_err(|e| format!("CHALDEA_AUTH_CORRUPTED: Invalid auth record: {e}"))?;
    if !record.access_token.trim().is_empty() {
        log_secrets::register(&[record.access_token.clone()]);
    }
    Ok(Some(record))
}

pub(crate) fn delete_auth_in_dir(sync_dir: &Path) -> Result<(), String> {
    let auth_path = auth_enc_path_in_dir(sync_dir);
    if auth_path.exists() {
        fs::remove_file(&auth_path).map_err(|e| format!("Failed to delete auth.enc: {e}"))?;
    }
    Ok(())
}

pub(crate) fn load_stored_auth() -> Result<Option<StoredChaldeaAuth>, String> {
    let sync_dir = chaldea_sync_dir()?;
    load_auth_in_dir(&sync_dir)
}

fn list_baseline_profile_ids(sync_dir: &Path) -> Vec<String> {
    let mut out = Vec::new();
    if let Ok(entries) = fs::read_dir(sync_dir) {
        for entry in entries.flatten() {
            if let Some(name) = entry.file_name().to_str() {
                if let Some(rest) = name
                    .strip_prefix("baseline-")
                    .and_then(|s| s.strip_suffix(".json"))
                {
                    if !rest.is_empty() {
                        out.push(rest.to_string());
                    }
                }
            }
        }
    }
    out.sort();
    out
}

fn format_api_error(status: reqwest::StatusCode, body_text: &str, is_login: bool) -> String {
    let mut error_code: Option<String> = None;
    let mut message: Option<String> = None;
    if let Ok(val) = serde_json::from_str::<Value>(body_text) {
        if let Some(detail) = val.get("detail") {
            if let Some(obj) = detail.as_object() {
                error_code = obj
                    .get("error_code")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                message = obj
                    .get("message_zh")
                    .or_else(|| obj.get("message"))
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
            } else if let Some(s) = detail.as_str() {
                message = Some(s.to_string());
            }
        }
    }
    let detail_msg = message.unwrap_or_else(|| {
        if body_text.trim().is_empty() {
            format!("HTTP {}", status.as_u16())
        } else {
            body_text.chars().take(240).collect()
        }
    });
    if status == reqwest::StatusCode::UNAUTHORIZED {
        if is_login || error_code.as_deref() == Some("invalid_credentials") {
            return format!("CHALDEA_INVALID_CREDENTIALS: {detail_msg}");
        }
        return format!("CHALDEA_AUTH_EXPIRED: 401 {detail_msg}");
    }
    format!("CHALDEA_API_ERROR ({}): {detail_msg}", status.as_u16())
}

// ============================================================================
// Backup Gzip+Base64 Codec (matches upstream UserBackupData.encode / decode)
// ============================================================================

pub(crate) fn decode_backup_content(content: &str) -> Result<Value, String> {
    let cleaned: String = content.chars().filter(|c| !c.is_whitespace()).collect();
    let gz_bytes = B64
        .decode(&cleaned)
        .map_err(|e| format!("Failed to base64-decode backup content: {e}"))?;
    let mut decoder = GzDecoder::new(&gz_bytes[..]);
    let mut json_bytes = Vec::new();
    decoder
        .read_to_end(&mut json_bytes)
        .map_err(|e| format!("Failed to gunzip backup content: {e}"))?;
    serde_json::from_slice::<Value>(&json_bytes)
        .map_err(|e| format!("Failed to parse UserData JSON from backup: {e}"))
}

pub(crate) fn encode_backup_content(userdata: &Value) -> Result<String, String> {
    let json_bytes =
        serde_json::to_vec(userdata).map_err(|e| format!("Failed to serialize UserData: {e}"))?;
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder
        .write_all(&json_bytes)
        .map_err(|e| format!("Failed to gzip UserData: {e}"))?;
    let gz = encoder
        .finish()
        .map_err(|e| format!("Failed to finalize gzip UserData: {e}"))?;
    Ok(B64.encode(&gz))
}

// ============================================================================
// Level / Grail / Fou Conversion Helpers
// ============================================================================

fn natural_max_level_by_rarity(rarity: i64, ascension: i64) -> i64 {
    let asc = ascension.clamp(0, 4);
    match rarity {
        5 => [50, 60, 70, 80, 90][asc as usize],
        4 => [40, 50, 60, 70, 80][asc as usize],
        3 => [30, 40, 50, 60, 70][asc as usize],
        2 | 0 => [25, 35, 45, 55, 65][asc as usize],
        1 => [20, 30, 40, 50, 60][asc as usize],
        _ => [50, 60, 70, 80, 90][asc as usize],
    }
}

fn grail_level_table(rarity: i64) -> &'static [i64] {
    match rarity {
        5 => &[
            90, 92, 94, 96, 98, 100, 102, 104, 106, 108, 110, 112, 114, 116, 118, 120,
        ],
        4 => &[
            80, 85, 90, 92, 94, 96, 98, 100, 102, 104, 106, 108, 110, 112, 114, 116, 118, 120,
        ],
        3 => &[
            70, 75, 80, 85, 90, 92, 94, 96, 98, 100, 102, 104, 106, 108, 110, 112, 114, 116, 118,
            120,
        ],
        2 | 0 => &[
            65, 70, 75, 80, 85, 90, 92, 94, 96, 98, 100, 102, 104, 106, 108, 110, 112, 114, 116,
            118, 120,
        ],
        1 => &[
            60, 70, 75, 80, 85, 90, 92, 94, 96, 98, 100, 102, 104, 106, 108, 110, 112, 114, 116,
            118, 120,
        ],
        _ => &[
            90, 92, 94, 96, 98, 100, 102, 104, 106, 108, 110, 112, 114, 116, 118, 120,
        ],
    }
}

fn level_from_ascension_and_grail(rarity: i64, ascension: i64, grail: i64) -> i64 {
    if grail > 0 && ascension >= 4 {
        let table = grail_level_table(rarity);
        let idx = (grail as usize).min(table.len() - 1);
        table[idx]
    } else {
        natural_max_level_by_rarity(rarity, ascension)
    }
}

fn grail_from_level(rarity: i64, level: i64) -> i64 {
    let table = grail_level_table(rarity);
    if level <= table[0] {
        return 0;
    }
    for (idx, &lv) in table.iter().enumerate() {
        if level <= lv {
            return idx as i64;
        }
    }
    (table.len() - 1) as i64
}

fn decode_fou(fou3: i64, fou4: i64, fou5: i64) -> i64 {
    if fou5 > 0 {
        2000 + fou5 * 100
    } else if fou4 > 0 {
        1000 + fou4 * 20
    } else {
        fou3 * 50
    }
}

fn encode_fou(total: i64) -> (i64, i64, i64) {
    let clamped = total.clamp(0, 3000);
    if clamped > 2000 {
        (20, 50, ((clamped - 2000) / 100).clamp(0, 10))
    } else if clamped > 1000 {
        (20, ((clamped - 1000) / 20).clamp(0, 50), 0)
    } else {
        ((clamped / 50).clamp(0, 20), 0, 0)
    }
}

fn resolve_user_index(
    users_arr: &[Value],
    default_idx: usize,
    user_key: Option<&str>,
    chaldea_user_index: Option<usize>,
) -> usize {
    if let Some(idx) = chaldea_user_index {
        return idx.min(users_arr.len().saturating_sub(1));
    }
    if let Some(key) = user_key.map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(idx) = key.parse::<usize>() {
            if idx < users_arr.len() {
                return idx;
            }
        }
        if let Some(pos) = users_arr.iter().position(|u| {
            u.get("id").and_then(|v| v.as_str()) == Some(key)
                || u.get("name").and_then(|v| v.as_str()) == Some(key)
        }) {
            return pos;
        }
    }
    default_idx.min(users_arr.len().saturating_sub(1))
}

fn user_key_for_slot(user: &Value, idx: usize) -> String {
    user.get("id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .unwrap_or_else(|| idx.to_string())
}

// ============================================================================
// Shared Lookup Context (Wiki Index optional so tests work without local wiki)
// ============================================================================

struct CatalogHints {
    svt_by_collection_no: HashMap<i64, (i64, String, i64)>,
    svt_by_id: HashMap<i64, (i64, String, i64)>,
    ce_by_collection_no: HashMap<i64, (i64, String)>,
    ce_by_id: HashMap<i64, (i64, String)>,
    item_names: HashMap<i64, String>,
    mc_names: HashMap<i64, String>,
    grand_board_ids: BTreeSet<i64>,
}

impl CatalogHints {
    fn from_loaded_index() -> Self {
        let mut hints = Self {
            svt_by_collection_no: HashMap::new(),
            svt_by_id: HashMap::new(),
            ce_by_collection_no: HashMap::new(),
            ce_by_id: HashMap::new(),
            item_names: HashMap::new(),
            mc_names: HashMap::new(),
            grand_board_ids: BTreeSet::new(),
        };
        if let Ok(idx) = ensure_index() {
            for s in &idx.servants {
                let name = if !s.name_cn.is_empty() {
                    s.name_cn.clone()
                } else {
                    s.name_jp.clone()
                };
                hints
                    .svt_by_collection_no
                    .insert(s.collection_no, (s.id, name.clone(), s.rarity));
                hints
                    .svt_by_id
                    .insert(s.id, (s.collection_no, name, s.rarity));
            }
            for c in &idx.craft_essences {
                let name = if !c.name_cn.is_empty() {
                    c.name_cn.clone()
                } else {
                    c.name_jp.clone()
                };
                hints
                    .ce_by_collection_no
                    .insert(c.collection_no, (c.id, name.clone()));
                hints.ce_by_id.insert(c.id, (c.collection_no, name));
            }
            for item in &idx.items {
                let name = if !item.name_cn.is_empty() {
                    item.name_cn.clone()
                } else {
                    item.name_jp.clone()
                };
                hints.item_names.insert(item.id, name);
            }
            for mc in &idx.mystic_codes {
                let name = if !mc.name_cn.is_empty() {
                    mc.name_cn.clone()
                } else {
                    mc.name_jp.clone()
                };
                hints.mc_names.insert(mc.id, name);
            }
        }
        if let Some(lookup) = chaldea_data::try_cached_raw_lookup_any() {
            for gg in &lookup.grand_graphs {
                if let Some(id) = gg.get("id").and_then(|v| v.as_i64()) {
                    hints.grand_board_ids.insert(id);
                }
            }
        } else if let Ok(root) = chaldea_data::chaldea_root_dir_readonly() {
            let gg_path = root.join("raw").join("grandGraphs.json");
            if let Ok(Value::Array(arr)) = chaldea_data::read_json_file(&gg_path) {
                for gg in &arr {
                    if let Some(id) = gg.get("id").and_then(|v| v.as_i64()) {
                        hints.grand_board_ids.insert(id);
                    }
                }
            }
        }
        hints
    }
}

// ============================================================================
// 100% Shared UserData v4 -> FGAA AccountSnapshot Parser/Mapper
// ============================================================================

pub(crate) fn parse_userdata_to_fgaa_snapshot(
    raw_userdata: &Value,
    profile_id: &str,
    region_override: Option<&str>,
    user_key: Option<&str>,
    chaldea_user_index: Option<usize>,
    source_tag: &str,
    backup_id: Option<i64>,
    baseline_saved_path: Option<String>,
) -> Result<ChaldeaPullBackupResult, String> {
    let schema_version = raw_userdata
        .get("version")
        .and_then(|v| v.as_i64())
        .ok_or_else(|| "INVALID_USERDATA: Missing numeric 'version' field".to_string())?;
    let users_arr = raw_userdata
        .get("users")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "INVALID_USERDATA: Missing 'users' array".to_string())?;
    if users_arr.is_empty() {
        return Err("INVALID_USERDATA: 'users' array is empty".into());
    }

    let default_user_idx = raw_userdata
        .get("curUserKey")
        .and_then(|v| v.as_u64())
        .map(|v| v as usize)
        .unwrap_or(0)
        .min(users_arr.len() - 1);
    let selected_idx = resolve_user_index(users_arr, default_user_idx, user_key, chaldea_user_index);

    let mut user_summaries = Vec::with_capacity(users_arr.len());
    for (idx, u) in users_arr.iter().enumerate() {
        let ukey = user_key_for_slot(u, idx);
        let uid = u
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let name = u
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("Gudako")
            .to_string();
        let u_region = u
            .get("region")
            .and_then(|v| v.as_str())
            .unwrap_or("jp")
            .to_ascii_uppercase();
        let svt_count = u
            .get("servants")
            .and_then(|v| v.as_object())
            .map(|m| {
                m.values()
                    .filter(|s| {
                        s.pointer("/cur/favorite")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false)
                    })
                    .count()
            })
            .unwrap_or(0);
        let ce_count = u
            .get("craftEssences")
            .and_then(|v| v.as_object())
            .map(|m| {
                m.values()
                    .filter(|c| c.get("status").and_then(|v| v.as_i64()) == Some(2))
                    .count()
            })
            .unwrap_or(0);
        let item_count = u
            .get("items")
            .and_then(|v| v.as_object())
            .map(|m| m.len())
            .unwrap_or(0);
        let (board_count, board_node_count) = u
            .get("classBoards")
            .and_then(|v| v.as_object())
            .map(|m| {
                let nodes: usize = m
                    .values()
                    .map(|b| {
                        b.get("enhancedSquares")
                            .and_then(|a| a.as_array())
                            .map(|a| a.len())
                            .unwrap_or(0)
                    })
                    .sum();
                (m.len(), nodes)
            })
            .unwrap_or((0, 0));
        user_summaries.push(ChaldeaUserSlotSummary {
            user_key: ukey,
            index: idx,
            id: uid,
            name,
            server: u_region.clone(),
            region: u_region,
            servant_count: svt_count,
            ce_count,
            item_count,
            board_node_count,
            class_board_count: board_count,
        });
    }

    let user = &users_arr[selected_idx];
    let selected_user_key = user_key_for_slot(user, selected_idx);
    let resolved_region = region_override
        .map(|s| s.trim().to_ascii_uppercase())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            user.get("region")
                .and_then(|v| v.as_str())
                .unwrap_or("JP")
                .to_ascii_uppercase()
        });

    let hints = CatalogHints::from_loaded_index();
    let now_iso = Utc::now().to_rfc3339();
    let scan_batch_id = format!(
        "chaldea_import_{}",
        backup_id
            .map(|id| id.to_string())
            .unwrap_or_else(|| Utc::now().timestamp().to_string())
    );
    let obs_meta = json!({
        "source": "chaldea_import",
        "scanBatchId": scan_batch_id,
        "observedAt": now_iso,
        "confidence": 1.0,
    });

    // 1. Items
    let mut inv_map = Map::new();
    let mut inv_list = Vec::new();
    let mut mapped_inv = Vec::new();
    if let Some(items_obj) = user.get("items").and_then(|v| v.as_object()) {
        for (item_key, qty_val) in items_obj {
            let Some(qty) = qty_val.as_i64() else {
                continue;
            };
            let item_id_num = item_key.parse::<i64>().unwrap_or(0);
            let name = hints
                .item_names
                .get(&item_id_num)
                .cloned()
                .unwrap_or_else(|| format!("Item #{item_key}"));
            let category = if item_id_num == 1 {
                "qp"
            } else if item_id_num == 6999 {
                "lore"
            } else {
                "material"
            };
            let coverage = if qty == 0 {
                "confirmed_zero"
            } else {
                "confirmed"
            };
            let rec = json!({
                "itemId": item_key,
                "name": name,
                "category": category,
                "quantity": qty,
                "coverage": coverage,
                "meta": obs_meta,
            });
            mapped_inv.push(json!({
                "itemId": item_key,
                "name": name,
                "quantity": qty,
            }));
            inv_map.insert(item_key.clone(), rec.clone());
            inv_list.push(rec);
        }
    }

    // 2. Servants
    let dup_map: HashMap<i64, i64> = user
        .get("dupServantMapping")
        .and_then(|v| v.as_object())
        .map(|m| {
            m.iter()
                .filter_map(|(k, v)| Some((k.parse::<i64>().ok()?, v.as_i64()?)))
                .collect()
        })
        .unwrap_or_default();

    let mut svt_map = Map::new();
    let mut svt_list = Vec::new();
    let mut mapped_svts = Vec::new();
    if let Some(svts_obj) = user.get("servants").and_then(|v| v.as_object()) {
        for (entry_key, svt_status) in svts_obj {
            let Some(cur) = svt_status.get("cur") else {
                continue;
            };
            let owned = cur
                .get("favorite")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if !owned {
                continue;
            }
            let raw_no = entry_key.parse::<i64>().unwrap_or(0);
            let orig_collection_no = dup_map.get(&raw_no).copied().unwrap_or(raw_no);
            let (servant_id, name, rarity) = hints
                .svt_by_collection_no
                .get(&orig_collection_no)
                .cloned()
                .unwrap_or_else(|| (orig_collection_no, format!("Servant #{orig_collection_no}"), 5));

            let ascension = cur.get("ascension").and_then(|v| v.as_i64()).unwrap_or(0);
            let grail = cur.get("grail").and_then(|v| v.as_i64()).unwrap_or(0);
            let level = level_from_ascension_and_grail(rarity, ascension, grail);
            let np_lv = cur.get("npLv").and_then(|v| v.as_i64()).unwrap_or(1);

            let skills_arr: Vec<i64> = cur
                .get("skills")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().map(|x| x.as_i64().unwrap_or(1)).collect())
                .unwrap_or_else(|| vec![1, 1, 1]);
            let skills = [
                *skills_arr.first().unwrap_or(&1),
                *skills_arr.get(1).unwrap_or(&1),
                *skills_arr.get(2).unwrap_or(&1),
            ];

            let appends_arr: Vec<i64> = cur
                .get("appendSkills")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().map(|x| x.as_i64().unwrap_or(0)).collect())
                .unwrap_or_else(|| vec![0, 0, 0, 0, 0]);
            let append_skills = [
                *appends_arr.first().unwrap_or(&0),
                *appends_arr.get(1).unwrap_or(&0),
                *appends_arr.get(2).unwrap_or(&0),
                *appends_arr.get(3).unwrap_or(&0),
                *appends_arr.get(4).unwrap_or(&0),
            ];

            let fou_atk = decode_fou(
                cur.get("fouAtk3").and_then(|v| v.as_i64()).unwrap_or(20),
                cur.get("fouAtk").and_then(|v| v.as_i64()).unwrap_or(0),
                cur.get("fouAtk5").and_then(|v| v.as_i64()).unwrap_or(0),
            );
            let fou_hp = decode_fou(
                cur.get("fouHp3").and_then(|v| v.as_i64()).unwrap_or(20),
                cur.get("fouHp").and_then(|v| v.as_i64()).unwrap_or(0),
                cur.get("fouHp5").and_then(|v| v.as_i64()).unwrap_or(0),
            );
            let bond = svt_status.get("bond").and_then(|v| v.as_i64()).unwrap_or(0);
            let is_grand = svt_status
                .get("grandSvt")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);

            let instance_id = format!("chaldea_{selected_idx}_{entry_key}");
            let rec = json!({
                "instanceId": instance_id,
                "chaldeaKey": entry_key,
                "collectionNo": orig_collection_no,
                "servantId": servant_id,
                "name": name,
                "level": level,
                "ascension": ascension,
                "npLevel": np_lv,
                "skills": skills,
                "appendSkills": append_skills,
                "fouAtk": fou_atk,
                "fouHp": fou_hp,
                "bond": bond,
                "bondLv": bond,
                "isGrand": is_grand,
                "meta": obs_meta,
            });
            mapped_svts.push(json!({
                "instanceId": instance_id,
                "servantId": servant_id,
                "name": name,
                "level": level,
                "ascension": ascension,
                "npLevel": np_lv,
                "skills": skills,
                "appendSkills": append_skills,
                "fouAtk": fou_atk,
                "fouHp": fou_hp,
                "bondLv": bond,
            }));
            svt_map.insert(instance_id, rec.clone());
            svt_list.push(rec);
        }
    }

    // 3. Craft Essences
    let mut ce_map = Map::new();
    let mut ce_list = Vec::new();
    let mut mapped_ces = Vec::new();
    if let Some(ces_obj) = user.get("craftEssences").and_then(|v| v.as_object()) {
        for (ce_key, ce_status) in ces_obj {
            let status = ce_status.get("status").and_then(|v| v.as_i64()).unwrap_or(0);
            if status != 2 {
                continue;
            }
            let coll_no = ce_key.parse::<i64>().unwrap_or(0);
            let (ce_id, name) = hints
                .ce_by_collection_no
                .get(&coll_no)
                .cloned()
                .unwrap_or_else(|| (coll_no, format!("CE #{coll_no}")));
            let lv = ce_status.get("lv").and_then(|v| v.as_i64()).unwrap_or(1);
            let limit_count = ce_status
                .get("limitCount")
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            let mlb = limit_count >= 4;
            let count = (limit_count + 1).max(1);
            let instance_id = format!("chaldea_ce_{selected_idx}_{ce_key}");
            let rec = json!({
                "instanceId": instance_id,
                "chaldeaKey": ce_key,
                "collectionNo": coll_no,
                "ceId": ce_id,
                "name": name,
                "level": lv,
                "mlb": mlb,
                "count": count,
                "meta": obs_meta,
            });
            mapped_ces.push(json!({
                "instanceId": instance_id,
                "ceId": ce_id,
                "name": name,
                "level": lv,
                "mlb": mlb,
                "count": count,
            }));
            ce_map.insert(instance_id, rec.clone());
            ce_list.push(rec);
        }
    }

    // 4. Mystic Codes
    let mut mc_map = Map::new();
    let mut mc_list = Vec::new();
    let mut mapped_mcs = Vec::new();
    if let Some(mcs_obj) = user.get("mysticCodes").and_then(|v| v.as_object()) {
        for (mc_key, lv_val) in mcs_obj {
            let Ok(mc_id) = mc_key.parse::<i64>() else {
                continue;
            };
            let Some(lv) = lv_val.as_i64() else {
                continue;
            };
            let name = hints
                .mc_names
                .get(&mc_id)
                .cloned()
                .unwrap_or_else(|| format!("MC #{mc_id}"));
            let rec = json!({
                "mcId": mc_id,
                "name": name,
                "level": lv,
                "meta": obs_meta,
            });
            mapped_mcs.push(json!({
                "mcId": mc_id,
                "name": name,
                "level": lv,
            }));
            mc_map.insert(mc_key.clone(), rec.clone());
            mc_list.push(rec);
        }
    }

    // 5. Class Boards & Grand Class Boards
    let mut cb_map = Map::new();
    let mut cb_list = Vec::new();
    let mut mapped_cb = Map::new();
    let mut gb_map = Map::new();
    let mut gb_list = Vec::new();
    let mut mapped_gb = Map::new();
    if let Some(boards_obj) = user.get("classBoards").and_then(|v| v.as_object()) {
        for (board_key, board_val) in boards_obj {
            let board_id = board_key.parse::<i64>().unwrap_or(0);
            let is_grand = hints.grand_board_ids.contains(&board_id) || board_id >= 1000;
            let unlocked: BTreeSet<i64> = board_val
                .get("unlockedSquares")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|x| x.as_i64()).collect())
                .unwrap_or_default();
            let enhanced: BTreeSet<i64> = board_val
                .get("enhancedSquares")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|x| x.as_i64()).collect())
                .unwrap_or_default();

            let mut all_nodes: BTreeSet<i64> = BTreeSet::new();
            all_nodes.extend(&unlocked);
            all_nodes.extend(&enhanced);

            let enhanced_ids: Vec<String> = enhanced.iter().map(|id| id.to_string()).collect();
            let nodes: Vec<Value> = all_nodes
                .into_iter()
                .map(|sq_id| {
                    let status = if enhanced.contains(&sq_id) {
                        "enhanced"
                    } else {
                        "unlocked"
                    };
                    json!({
                        "nodeId": sq_id.to_string(),
                        "effectType": "np_damage",
                        "bonusPercent": 0,
                        "status": status,
                    })
                })
                .collect();

            let board_kind = if is_grand { "grand" } else { "class" };
            let rec = json!({
                "boardKind": board_kind,
                "boardKey": board_key,
                "nodes": nodes,
                "coverage": "confirmed",
                "meta": obs_meta,
            });
            if is_grand {
                gb_map.insert(board_key.clone(), rec.clone());
                gb_list.push(rec);
                mapped_gb.insert(board_key.clone(), json!(enhanced_ids));
            } else {
                cb_map.insert(board_key.clone(), rec.clone());
                cb_list.push(rec);
                mapped_cb.insert(board_key.clone(), json!(enhanced_ids));
            }
        }
    }

    let summary = ChaldeaImportCounts {
        items: inv_list.len(),
        servants: svt_list.len(),
        craft_essences: ce_list.len(),
        mystic_codes: mc_list.len(),
        class_boards: cb_list.len(),
        grand_boards: gb_list.len(),
    };

    let domain_state = |count: usize| -> Value {
        if count > 0 {
            json!({"state": "confirmed", "lastScannedAt": now_iso})
        } else {
            json!({"state": "unscanned"})
        }
    };

    let snapshot = json!({
        "profileId": profile_id,
        "region": resolved_region,
        "version": 1,
        "updatedAt": now_iso,
        "inventory": inv_map,
        "servants": svt_map,
        "craftEssences": ce_map,
        "mysticCodes": mc_map,
        "classBoards": cb_map,
        "grandClassBoards": gb_map,
        "questUnlocks": {},
        "coverageByDomain": {
            "inventory": domain_state(summary.items),
            "servants_skill_list": domain_state(summary.servants),
            "servants_detail": domain_state(summary.servants),
            "class_boards": domain_state(summary.class_boards),
            "grand_boards": domain_state(summary.grand_boards),
            "craft_essences": domain_state(summary.craft_essences),
            "mystic_codes": domain_state(summary.mystic_codes),
        },
        "reviewQueue": [],
    });

    let mapped_snapshot = json!({
        "inventory": mapped_inv,
        "servants": mapped_svts,
        "craftEssences": mapped_ces,
        "mysticCodes": mapped_mcs,
        "classBoards": mapped_cb,
        "grandClassBoards": mapped_gb,
    });

    let partial_patch = json!({
        "scanBatchId": scan_batch_id,
        "observedAt": now_iso,
        "source": "chaldea_import",
        "inventory": inv_list,
        "servants": svt_list,
        "craftEssences": ce_list,
        "mysticCodes": mc_list,
        "classBoards": cb_list,
        "grandClassBoards": gb_list,
    });

    let proprietary_keys_preserved = collect_preserved_keys(raw_userdata, selected_idx);

    Ok(ChaldeaPullBackupResult {
        backup_id,
        source: source_tag.to_string(),
        schema_version,
        baseline_path: baseline_saved_path,
        users: user_summaries,
        selected_user_key,
        selected_user_index: selected_idx,
        profile_id: profile_id.to_string(),
        region: resolved_region,
        mapped_snapshot,
        snapshot,
        partial_patch,
        proprietary_keys_preserved,
        summary,
    })
}

// ============================================================================
// Baseline-Passthrough Patch Engine (STRICT version === 4)
// ============================================================================

fn minimal_blank_v4_userdata(region: &str) -> Value {
    json!({
        "version": SUPPORTED_USERDATA_VERSION,
        "appVer": CHALDEA_CLIENT_VER,
        "curUserKey": 0,
        "users": [{
            "id": uuid::Uuid::new_v4().to_string(),
            "name": "FGAA",
            "isGirl": true,
            "region": region.to_ascii_lowercase(),
            "dupServantMapping": {},
            "servants": {},
            "classBoards": {},
            "plans": [],
            "sameEventPlan": true,
            "curSvtPlanNo": 0,
            "items": {},
            "itemsLeft": {},
            "eventItemCalc": {},
            "craftEssences": {},
            "cmdCodes": {},
            "mysticCodes": {},
            "summons": [],
            "myRoomMusic": [],
            "freeLPParams": {},
            "luckyBagSvtScores": {},
            "saintQuartzPlan": {},
            "battleSim": {},
            "formationBondOption": {}
        }],
        "itemAbundantValue": [0, 0, 0],
        "svtAscensionIcon": 1,
        "preferAprilFoolIcon": false,
        "customSvtIcon": {}
    })
}

fn is_confirmed_coverage(record: &Value) -> bool {
    match record.get("coverage").and_then(|v| v.as_str()) {
        Some("confirmed") | Some("confirmed_zero") => true,
        Some(_) => false,
        None => true,
    }
}

fn collect_preserved_keys(baseline: &Value, user_index: usize) -> Vec<String> {
    let mut keys = BTreeSet::new();
    const MANAGED_TOP: &[&str] = &["version", "users", "curUserKey"];
    const MANAGED_USER: &[&str] = &[
        "items",
        "servants",
        "craftEssences",
        "mysticCodes",
        "classBoards",
    ];
    if let Some(top) = baseline.as_object() {
        for k in top.keys() {
            if !MANAGED_TOP.contains(&k.as_str()) {
                keys.insert(k.clone());
            }
        }
    }
    if let Some(u) = baseline
        .get("users")
        .and_then(|v| v.as_array())
        .and_then(|a| a.get(user_index))
        .and_then(|v| v.as_object())
    {
        for k in u.keys() {
            if !MANAGED_USER.contains(&k.as_str()) {
                keys.insert(format!("user.{k}"));
            }
        }
    }
    keys.into_iter().collect()
}

fn resolve_chaldea_svt_key_and_rarity(
    svt_rec: &Value,
    existing_servants: &Map<String, Value>,
    hints: &CatalogHints,
) -> (String, i64) {
    if let Some(ck) = svt_rec
        .get("chaldeaKey")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
    {
        let svt_id = svt_rec.get("servantId").and_then(|v| v.as_i64()).unwrap_or(0);
        let rarity = hints.svt_by_id.get(&svt_id).map(|x| x.2).unwrap_or(5);
        return (ck.to_string(), rarity);
    }
    if let Some(inst) = svt_rec.get("instanceId").and_then(|v| v.as_str()) {
        if let Some(rest) = inst.strip_prefix("chaldea_") {
            if let Some((_, key_part)) = rest.split_once('_') {
                if !key_part.is_empty() {
                    let svt_id = svt_rec.get("servantId").and_then(|v| v.as_i64()).unwrap_or(0);
                    let rarity = hints.svt_by_id.get(&svt_id).map(|x| x.2).unwrap_or(5);
                    return (key_part.to_string(), rarity);
                }
            }
        }
    }
    let svt_id = svt_rec.get("servantId").and_then(|v| v.as_i64()).unwrap_or(0);
    if let Some(cno) = svt_rec
        .get("collectionNo")
        .and_then(|v| v.as_i64())
        .filter(|&v| v > 0)
    {
        let rarity = hints
            .svt_by_collection_no
            .get(&cno)
            .map(|x| x.2)
            .unwrap_or(5);
        return (cno.to_string(), rarity);
    }
    if let Some((cno, _, rarity)) = hints.svt_by_id.get(&svt_id) {
        return (cno.to_string(), *rarity);
    }
    let id_str = svt_id.to_string();
    if existing_servants.contains_key(&id_str) {
        return (id_str, 5);
    }
    (id_str, 5)
}

fn resolve_chaldea_ce_key(ce_rec: &Value, hints: &CatalogHints) -> String {
    if let Some(ck) = ce_rec
        .get("chaldeaKey")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
    {
        return ck.to_string();
    }
    if let Some(inst) = ce_rec.get("instanceId").and_then(|v| v.as_str()) {
        if let Some(rest) = inst.strip_prefix("chaldea_ce_") {
            if let Some((_, key_part)) = rest.split_once('_') {
                if !key_part.is_empty() {
                    return key_part.to_string();
                }
            }
        }
    }
    if let Some(cno) = ce_rec
        .get("collectionNo")
        .and_then(|v| v.as_i64())
        .filter(|&v| v > 0)
    {
        return cno.to_string();
    }
    let ce_id = ce_rec.get("ceId").and_then(|v| v.as_i64()).unwrap_or(0);
    if let Some((cno, _)) = hints.ce_by_id.get(&ce_id) {
        return cno.to_string();
    }
    ce_id.to_string()
}

/// Core pure Baseline-passthrough Patch function.
///
/// Guarantees:
/// 1. Refuses any baseline whose `version` is not strictly `4` (`UNSUPPORTED_USERDATA_VERSION`).
/// 2. Mutates ONLY confirmed FGAA fields on a clone of `baseline`.
/// 3. Preserves 100% of unknown/proprietary keys (`sq_plan`, `saintQuartzPlan`, `glpk`,
///    `freeLPParams`, `plans`, `events`, `settings`, `customSvtIcon`, etc.) untouched!
pub(crate) fn apply_baseline_passthrough_patch(
    baseline: &Value,
    account_snapshot: &Value,
    user_key: Option<&str>,
    chaldea_user_index: Option<usize>,
) -> Result<(Value, ChaldeaPatchPreviewResult), String> {
    let version = baseline.get("version").and_then(|v| v.as_i64());
    if version != Some(SUPPORTED_USERDATA_VERSION) {
        return Err(format!(
            "UNSUPPORTED_USERDATA_VERSION: Refusing writeback because baseline UserData version is {:?} (only version {} is supported)",
            version, SUPPORTED_USERDATA_VERSION
        ));
    }

    let mut patched = baseline.clone();
    let users_arr_ref = patched
        .get("users")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "INVALID_USERDATA: Baseline 'users' array is missing".to_string())?;
    if users_arr_ref.is_empty() {
        return Err("INVALID_USERDATA: Baseline 'users' array is empty".into());
    }

    let default_idx = patched
        .get("curUserKey")
        .and_then(|v| v.as_u64())
        .map(|v| v as usize)
        .unwrap_or(0)
        .min(users_arr_ref.len() - 1);
    let user_index = resolve_user_index(users_arr_ref, default_idx, user_key, chaldea_user_index);
    let resolved_user_key = user_key_for_slot(&users_arr_ref[user_index], user_index);

    let preserved_keys = collect_preserved_keys(baseline, user_index);
    let hints = CatalogHints::from_loaded_index();
    let mut entries: Vec<ChaldeaPatchDiffEntry> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();

    let mut material_updates = 0usize;
    let mut servant_updates = 0usize;
    let mut ce_updates = 0usize;
    let mut mystic_code_updates = 0usize;
    let mut board_node_updates = 0usize;

    let user_obj = patched
        .get_mut("users")
        .and_then(|v| v.as_array_mut())
        .and_then(|a| a.get_mut(user_index))
        .and_then(|v| v.as_object_mut())
        .ok_or_else(|| "INVALID_USERDATA: Selected user slot is not a JSON object".to_string())?;

    let user_name = user_obj
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("Gudako")
        .to_string();

    // 1. Patch confirmed inventory items
    if let Some(inv_obj) = account_snapshot.get("inventory").and_then(|v| v.as_object()) {
        let items_entry = user_obj
            .entry("items".to_string())
            .or_insert_with(|| Value::Object(Map::new()));
        if let Some(target_items) = items_entry.as_object_mut() {
            for (item_key, rec) in inv_obj {
                if !is_confirmed_coverage(rec) {
                    continue;
                }
                let Some(new_qty) = rec.get("quantity").and_then(|v| v.as_i64()) else {
                    continue;
                };
                if new_qty < 0 {
                    continue;
                }
                let prev_qty = target_items.get(item_key).and_then(|v| v.as_i64());
                if prev_qty != Some(new_qty) {
                    target_items.insert(item_key.clone(), json!(new_qty));
                    material_updates += 1;
                    let label = rec
                        .get("name")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| format!("Item #{item_key}"));
                    entries.push(ChaldeaPatchDiffEntry {
                        category: "material".into(),
                        key: item_key.clone(),
                        label,
                        before: prev_qty.map(|v| json!(v)).unwrap_or(Value::Null),
                        after: json!(new_qty),
                    });
                }
            }
        }
    }

    // 2. Patch confirmed servants
    let svt_records: Vec<&Value> = match account_snapshot.get("servants") {
        Some(Value::Object(m)) => m.values().collect(),
        Some(Value::Array(a)) => a.iter().collect(),
        _ => Vec::new(),
    };
    if !svt_records.is_empty() {
        let svts_entry = user_obj
            .entry("servants".to_string())
            .or_insert_with(|| Value::Object(Map::new()));
        if let Some(target_svts) = svts_entry.as_object_mut() {
            for rec in svt_records {
                if !is_confirmed_coverage(rec) {
                    continue;
                }
                let (ckey, rarity) = resolve_chaldea_svt_key_and_rarity(rec, target_svts, &hints);
                if ckey.is_empty() || ckey == "0" {
                    continue;
                }
                let svt_label = rec
                    .get("name")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| format!("Servant #{ckey}"));

                let svt_status = target_svts.entry(ckey.clone()).or_insert_with(|| {
                    json!({
                        "cur": {
                            "favorite": true,
                            "ascension": 0,
                            "skills": [1, 1, 1],
                            "appendSkills": [0, 0, 0, 0, 0],
                            "costumes": {},
                            "grail": 0,
                            "fouHp5": 0,
                            "fouAtk5": 0,
                            "fouHp": 0,
                            "fouAtk": 0,
                            "fouHp3": 20,
                            "fouAtk3": 20,
                            "bondLimit": 10,
                            "npLv": 1
                        },
                        "priority": 1,
                        "bond": 0,
                        "bondValue": 0,
                        "equipCmdCodes": [null, null, null, null, null],
                        "grandSvt": false
                    })
                });

                let mut svt_changed = false;
                if let Some(status_obj) = svt_status.as_object_mut() {
                    if let Some(new_bond) = rec
                        .get("bond")
                        .or_else(|| rec.get("bondLv"))
                        .and_then(|v| v.as_i64())
                    {
                        let clamped = new_bond.clamp(0, 15);
                        let prev = status_obj.get("bond").and_then(|v| v.as_i64());
                        if prev != Some(clamped) {
                            status_obj.insert("bond".into(), json!(clamped));
                            svt_changed = true;
                            entries.push(ChaldeaPatchDiffEntry {
                                category: "servant".into(),
                                key: format!("{ckey}.bond"),
                                label: format!("{svt_label} Bond"),
                                before: prev.map(|v| json!(v)).unwrap_or(Value::Null),
                                after: json!(clamped),
                            });
                        }
                    }
                    if let Some(new_grand) = rec.get("isGrand").and_then(|v| v.as_bool()) {
                        let prev = status_obj.get("grandSvt").and_then(|v| v.as_bool());
                        if prev != Some(new_grand) {
                            status_obj.insert("grandSvt".into(), json!(new_grand));
                            svt_changed = true;
                            entries.push(ChaldeaPatchDiffEntry {
                                category: "servant".into(),
                                key: format!("{ckey}.grandSvt"),
                                label: format!("{svt_label} Grand"),
                                before: json!(prev.unwrap_or(false)),
                                after: json!(new_grand),
                            });
                        }
                    }

                    let cur_val = status_obj
                        .entry("cur".to_string())
                        .or_insert_with(|| Value::Object(Map::new()));
                    if let Some(cur_obj) = cur_val.as_object_mut() {
                        if cur_obj.get("favorite").and_then(|v| v.as_bool()) != Some(true) {
                            cur_obj.insert("favorite".into(), json!(true));
                            svt_changed = true;
                        }
                        if let Some(new_asc) = rec.get("ascension").and_then(|v| v.as_i64()) {
                            let clamped = new_asc.clamp(0, 4);
                            let prev = cur_obj.get("ascension").and_then(|v| v.as_i64());
                            if prev != Some(clamped) {
                                cur_obj.insert("ascension".into(), json!(clamped));
                                svt_changed = true;
                                entries.push(ChaldeaPatchDiffEntry {
                                    category: "servant".into(),
                                    key: format!("{ckey}.ascension"),
                                    label: format!("{svt_label} Ascension"),
                                    before: prev.map(|v| json!(v)).unwrap_or(Value::Null),
                                    after: json!(clamped),
                                });
                            }
                        }
                        if let Some(new_lv) = rec.get("level").and_then(|v| v.as_i64()) {
                            let new_grail = grail_from_level(rarity, new_lv);
                            let prev_grail = cur_obj.get("grail").and_then(|v| v.as_i64());
                            if prev_grail != Some(new_grail) {
                                cur_obj.insert("grail".into(), json!(new_grail));
                                if new_grail > 0 {
                                    cur_obj.insert("ascension".into(), json!(4));
                                }
                                svt_changed = true;
                                entries.push(ChaldeaPatchDiffEntry {
                                    category: "servant".into(),
                                    key: format!("{ckey}.grail"),
                                    label: format!("{svt_label} Grail (Lv.{new_lv})"),
                                    before: json!(prev_grail.unwrap_or(0)),
                                    after: json!(new_grail),
                                });
                            }
                        }
                        if let Some(new_np) = rec.get("npLevel").and_then(|v| v.as_i64()) {
                            let clamped = new_np.clamp(1, 5);
                            let prev = cur_obj.get("npLv").and_then(|v| v.as_i64());
                            if prev != Some(clamped) {
                                cur_obj.insert("npLv".into(), json!(clamped));
                                svt_changed = true;
                                entries.push(ChaldeaPatchDiffEntry {
                                    category: "servant".into(),
                                    key: format!("{ckey}.npLv"),
                                    label: format!("{svt_label} NP"),
                                    before: prev.map(|v| json!(v)).unwrap_or(Value::Null),
                                    after: json!(clamped),
                                });
                            }
                        }
                        if let Some(skills_arr) = rec.get("skills").and_then(|v| v.as_array()) {
                            let mut existing_skills: Vec<i64> = cur_obj
                                .get("skills")
                                .and_then(|v| v.as_array())
                                .map(|a| a.iter().map(|x| x.as_i64().unwrap_or(1)).collect())
                                .unwrap_or_else(|| vec![1, 1, 1]);
                            while existing_skills.len() < 3 {
                                existing_skills.push(1);
                            }
                            let before_val = json!(existing_skills);
                            let mut changed_sk = false;
                            for (i, val) in skills_arr.iter().take(3).enumerate() {
                                if let Some(sk_lv) = val.as_i64() {
                                    let clamped = sk_lv.clamp(1, 10);
                                    if existing_skills[i] != clamped {
                                        existing_skills[i] = clamped;
                                        changed_sk = true;
                                    }
                                }
                            }
                            if changed_sk {
                                let after_val = json!(existing_skills);
                                cur_obj.insert("skills".into(), after_val.clone());
                                svt_changed = true;
                                entries.push(ChaldeaPatchDiffEntry {
                                    category: "servant".into(),
                                    key: format!("{ckey}.skills"),
                                    label: format!("{svt_label} Skills"),
                                    before: before_val,
                                    after: after_val,
                                });
                            }
                        }
                        if let Some(app_arr) = rec.get("appendSkills").and_then(|v| v.as_array()) {
                            let mut existing_app: Vec<i64> = cur_obj
                                .get("appendSkills")
                                .and_then(|v| v.as_array())
                                .map(|a| a.iter().map(|x| x.as_i64().unwrap_or(0)).collect())
                                .unwrap_or_else(|| vec![0, 0, 0, 0, 0]);
                            while existing_app.len() < 5 {
                                existing_app.push(0);
                            }
                            let before_val = json!(existing_app);
                            let mut changed_app = false;
                            for (i, val) in app_arr.iter().take(5).enumerate() {
                                if let Some(ap_lv) = val.as_i64() {
                                    let clamped = ap_lv.clamp(0, 10);
                                    if existing_app[i] != clamped {
                                        existing_app[i] = clamped;
                                        changed_app = true;
                                    }
                                }
                            }
                            if changed_app {
                                let after_val = json!(existing_app);
                                cur_obj.insert("appendSkills".into(), after_val.clone());
                                svt_changed = true;
                                entries.push(ChaldeaPatchDiffEntry {
                                    category: "servant".into(),
                                    key: format!("{ckey}.appendSkills"),
                                    label: format!("{svt_label} Append Skills"),
                                    before: before_val,
                                    after: after_val,
                                });
                            }
                        }
                        if let Some(new_fou_atk) = rec.get("fouAtk").and_then(|v| v.as_i64()) {
                            let prev_total = decode_fou(
                                cur_obj.get("fouAtk3").and_then(|v| v.as_i64()).unwrap_or(0),
                                cur_obj.get("fouAtk").and_then(|v| v.as_i64()).unwrap_or(0),
                                cur_obj.get("fouAtk5").and_then(|v| v.as_i64()).unwrap_or(0),
                            );
                            let (f3, f4, f5) = encode_fou(new_fou_atk);
                            let next_total = decode_fou(f3, f4, f5);
                            if prev_total != next_total {
                                cur_obj.insert("fouAtk3".into(), json!(f3));
                                cur_obj.insert("fouAtk".into(), json!(f4));
                                cur_obj.insert("fouAtk5".into(), json!(f5));
                                svt_changed = true;
                                entries.push(ChaldeaPatchDiffEntry {
                                    category: "servant".into(),
                                    key: format!("{ckey}.fouAtk"),
                                    label: format!("{svt_label} ATK Fou"),
                                    before: json!(prev_total),
                                    after: json!(next_total),
                                });
                            }
                        }
                        if let Some(new_fou_hp) = rec.get("fouHp").and_then(|v| v.as_i64()) {
                            let prev_total = decode_fou(
                                cur_obj.get("fouHp3").and_then(|v| v.as_i64()).unwrap_or(0),
                                cur_obj.get("fouHp").and_then(|v| v.as_i64()).unwrap_or(0),
                                cur_obj.get("fouHp5").and_then(|v| v.as_i64()).unwrap_or(0),
                            );
                            let (f3, f4, f5) = encode_fou(new_fou_hp);
                            let next_total = decode_fou(f3, f4, f5);
                            if prev_total != next_total {
                                cur_obj.insert("fouHp3".into(), json!(f3));
                                cur_obj.insert("fouHp".into(), json!(f4));
                                cur_obj.insert("fouHp5".into(), json!(f5));
                                svt_changed = true;
                                entries.push(ChaldeaPatchDiffEntry {
                                    category: "servant".into(),
                                    key: format!("{ckey}.fouHp"),
                                    label: format!("{svt_label} HP Fou"),
                                    before: json!(prev_total),
                                    after: json!(next_total),
                                });
                            }
                        }
                    }
                }
                if svt_changed {
                    servant_updates += 1;
                }
            }
        }
    }

    // 3. Patch confirmed Craft Essences
    let ce_records: Vec<&Value> = match account_snapshot.get("craftEssences") {
        Some(Value::Object(m)) => m.values().collect(),
        Some(Value::Array(a)) => a.iter().collect(),
        _ => Vec::new(),
    };
    if !ce_records.is_empty() {
        let ces_entry = user_obj
            .entry("craftEssences".to_string())
            .or_insert_with(|| Value::Object(Map::new()));
        if let Some(target_ces) = ces_entry.as_object_mut() {
            for rec in ce_records {
                if !is_confirmed_coverage(rec) {
                    continue;
                }
                let ce_key = resolve_chaldea_ce_key(rec, &hints);
                if ce_key.is_empty() || ce_key == "0" {
                    continue;
                }
                let ce_label = rec
                    .get("name")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| format!("CE #{ce_key}"));
                let ce_status = target_ces.entry(ce_key.clone()).or_insert_with(|| {
                    json!({
                        "status": 2,
                        "lv": 1,
                        "limitCount": 0
                    })
                });
                let mut ce_changed = false;
                if let Some(ce_obj) = ce_status.as_object_mut() {
                    if ce_obj.get("status").and_then(|v| v.as_i64()) != Some(2) {
                        ce_obj.insert("status".into(), json!(2));
                        ce_changed = true;
                    }
                    if let Some(new_lv) = rec.get("level").and_then(|v| v.as_i64()) {
                        let clamped = new_lv.clamp(1, 100);
                        let prev = ce_obj.get("lv").and_then(|v| v.as_i64());
                        if prev != Some(clamped) {
                            ce_obj.insert("lv".into(), json!(clamped));
                            ce_changed = true;
                            entries.push(ChaldeaPatchDiffEntry {
                                category: "ce".into(),
                                key: format!("{ce_key}.lv"),
                                label: format!("{ce_label} Lv"),
                                before: prev.map(|v| json!(v)).unwrap_or(Value::Null),
                                after: json!(clamped),
                            });
                        }
                    }
                    if let Some(mlb) = rec.get("mlb").and_then(|v| v.as_bool()) {
                        let prev = ce_obj.get("limitCount").and_then(|v| v.as_i64()).unwrap_or(0);
                        let target_lc = if mlb { 4 } else { prev.min(3) };
                        if prev != target_lc {
                            ce_obj.insert("limitCount".into(), json!(target_lc));
                            ce_changed = true;
                            entries.push(ChaldeaPatchDiffEntry {
                                category: "ce".into(),
                                key: format!("{ce_key}.limitCount"),
                                label: format!("{ce_label} Limit Break"),
                                before: json!(prev),
                                after: json!(target_lc),
                            });
                        }
                    }
                }
                if ce_changed {
                    ce_updates += 1;
                }
            }
        }
    }

    // 4. Patch confirmed Mystic Codes
    let mc_records: Vec<&Value> = match account_snapshot.get("mysticCodes") {
        Some(Value::Object(m)) => m.values().collect(),
        Some(Value::Array(a)) => a.iter().collect(),
        _ => Vec::new(),
    };
    if !mc_records.is_empty() {
        let mcs_entry = user_obj
            .entry("mysticCodes".to_string())
            .or_insert_with(|| Value::Object(Map::new()));
        if let Some(target_mcs) = mcs_entry.as_object_mut() {
            for rec in mc_records {
                let Some(mc_id) = rec.get("mcId").and_then(|v| v.as_i64()).filter(|&v| v > 0)
                else {
                    continue;
                };
                let Some(new_lv) = rec.get("level").and_then(|v| v.as_i64()) else {
                    continue;
                };
                let clamped = new_lv.clamp(1, 10);
                let key = mc_id.to_string();
                let prev = target_mcs.get(&key).and_then(|v| v.as_i64());
                if prev != Some(clamped) {
                    target_mcs.insert(key.clone(), json!(clamped));
                    mystic_code_updates += 1;
                    let mc_label = rec
                        .get("name")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| format!("MC #{mc_id}"));
                    entries.push(ChaldeaPatchDiffEntry {
                        category: "mystic_code".into(),
                        key,
                        label: mc_label,
                        before: prev.map(|v| json!(v)).unwrap_or(Value::Null),
                        after: json!(clamped),
                    });
                }
            }
        }
    }

    // 5. Patch confirmed Class Boards & Grand Class Boards
    let mut all_board_recs: Vec<(&str, &Value)> = Vec::new();
    for (category, field) in [
        ("class_board", "classBoards"),
        ("grand_board", "grandClassBoards"),
    ] {
        match account_snapshot.get(field) {
            Some(Value::Object(m)) => {
                for v in m.values() {
                    all_board_recs.push((category, v));
                }
            }
            Some(Value::Array(a)) => {
                for v in a {
                    all_board_recs.push((category, v));
                }
            }
            _ => {}
        }
    }
    if !all_board_recs.is_empty() {
        let boards_entry = user_obj
            .entry("classBoards".to_string())
            .or_insert_with(|| Value::Object(Map::new()));
        if let Some(target_boards) = boards_entry.as_object_mut() {
            for (category, rec) in all_board_recs {
                if !is_confirmed_coverage(rec) {
                    continue;
                }
                let Some(board_key) = rec
                    .get("boardKey")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.trim().is_empty())
                else {
                    continue;
                };
                let Some(nodes) = rec.get("nodes").and_then(|v| v.as_array()) else {
                    continue;
                };

                let board_val = target_boards.entry(board_key.to_string()).or_insert_with(|| {
                    json!({
                        "unlockedSquares": [],
                        "enhancedSquares": []
                    })
                });
                let Some(board_obj) = board_val.as_object_mut() else {
                    continue;
                };

                let mut unlocked: BTreeSet<i64> = board_obj
                    .get("unlockedSquares")
                    .and_then(|v| v.as_array())
                    .map(|a| a.iter().filter_map(|x| x.as_i64()).collect())
                    .unwrap_or_default();
                let mut enhanced: BTreeSet<i64> = board_obj
                    .get("enhancedSquares")
                    .and_then(|v| v.as_array())
                    .map(|a| a.iter().filter_map(|x| x.as_i64()).collect())
                    .unwrap_or_default();

                let prev_unlocked = unlocked.clone();
                let prev_enhanced = enhanced.clone();

                for node in nodes {
                    let status = node.get("status").and_then(|v| v.as_str()).unwrap_or("unknown");
                    if status == "unknown" {
                        continue;
                    }
                    let node_id_num = node.get("nodeId").and_then(|v| {
                        v.as_i64()
                            .or_else(|| v.as_str().and_then(|s| s.trim().parse::<i64>().ok()))
                    });
                    let Some(sq_id) = node_id_num else {
                        continue;
                    };
                    match status {
                        "enhanced" => {
                            enhanced.insert(sq_id);
                        }
                        "unlocked" => {
                            unlocked.insert(sq_id);
                        }
                        "locked" => {
                            unlocked.remove(&sq_id);
                            enhanced.remove(&sq_id);
                        }
                        _ => {}
                    }
                }

                if unlocked != prev_unlocked {
                    let delta = unlocked.symmetric_difference(&prev_unlocked).count();
                    board_node_updates += delta;
                    board_obj.insert(
                        "unlockedSquares".into(),
                        json!(unlocked.iter().copied().collect::<Vec<_>>()),
                    );
                    entries.push(ChaldeaPatchDiffEntry {
                        category: category.into(),
                        key: format!("{board_key}.unlockedSquares"),
                        label: format!("Board #{board_key} Unlocked"),
                        before: json!(prev_unlocked.len()),
                        after: json!(unlocked.len()),
                    });
                }
                if enhanced != prev_enhanced {
                    let delta = enhanced.symmetric_difference(&prev_enhanced).count();
                    board_node_updates += delta;
                    board_obj.insert(
                        "enhancedSquares".into(),
                        json!(enhanced.iter().copied().collect::<Vec<_>>()),
                    );
                    entries.push(ChaldeaPatchDiffEntry {
                        category: category.into(),
                        key: format!("{board_key}.enhancedSquares"),
                        label: format!("Board #{board_key} Enhanced"),
                        before: json!(prev_enhanced.len()),
                        after: json!(enhanced.len()),
                    });
                }
            }
        }
    }

    if entries.is_empty() {
        warnings.push("No confirmed FGAA changes differed from the baseline.".to_string());
    }

    let preview = ChaldeaPatchPreviewResult {
        supported: true,
        baseline_version: SUPPORTED_USERDATA_VERSION,
        unsupported_reason: None,
        user_key: resolved_user_key,
        user_name,
        material_updates,
        servant_updates,
        ce_updates,
        mystic_code_updates,
        board_node_updates,
        preserved_proprietary_keys: preserved_keys,
        entries,
        warnings,
    };

    Ok((patched, preview))
}

// ============================================================================
// HTTP Helpers for Chaldea Server v2
// ============================================================================

async fn api_request_json_with_hosts(
    hosts: &[&str],
    method: reqwest::Method,
    path: &str,
    bearer_token: Option<&str>,
    body: Option<&Value>,
    is_login: bool,
) -> Result<Value, String> {
    let client = build_http_client()?;
    let mut last_err = String::from("No Chaldea API host available");
    for host in hosts {
        let url = format!("{}{}", host.trim_end_matches('/'), path);
        let mut req = apply_chaldea_headers(client.request(method.clone(), &url), bearer_token);
        if let Some(b) = body {
            req = req.json(b);
        }
        match req.send().await {
            Ok(resp) => {
                let status = resp.status();
                let text = resp.text().await.unwrap_or_default();
                if status.is_success() {
                    if text.trim().is_empty() {
                        return Ok(Value::Null);
                    }
                    return serde_json::from_str::<Value>(&text)
                        .map_err(|e| format!("Invalid JSON from Chaldea API: {e}"));
                }
                let formatted = format_api_error(status, &text, is_login);
                if status.is_client_error() {
                    return Err(formatted);
                }
                last_err = formatted;
            }
            Err(e) => {
                last_err = format!("CHALDEA_NETWORK_ERROR: {e}");
            }
        }
    }
    Err(last_err)
}

async fn api_request_json(
    method: reqwest::Method,
    path: &str,
    bearer_token: Option<&str>,
    body: Option<&Value>,
    is_login: bool,
) -> Result<Value, String> {
    let hosts = chaldea_api_hosts();
    api_request_json_with_hosts(&hosts, method, path, bearer_token, body, is_login).await
}

fn parse_backup_summary(v: &Value) -> Option<ChaldeaBackupSummary> {
    let ts = v.get("created_at").and_then(|x| x.as_i64()).unwrap_or(0);
    let created_at = DateTime::<Utc>::from_timestamp(ts, 0)
        .map(|dt| dt.to_rfc3339())
        .unwrap_or_else(|| ts.to_string());
    Some(ChaldeaBackupSummary {
        id: v.get("id")?.as_i64()?,
        user_id: v.get("user_id").and_then(|x| x.as_i64()).unwrap_or(0),
        app_ver: v
            .get("app_ver")
            .and_then(|x| x.as_str())
            .map(|s| s.to_string()),
        os: v.get("os").and_then(|x| x.as_str()).map(|s| s.to_string()),
        created_at,
        created_at_ts: ts,
        size_bytes: v.get("content").and_then(|x| x.as_str()).map(|s| s.len()),
    })
}

fn load_baseline_for_profile(
    sync_dir: &Path,
    profile_id: &str,
    baseline_json: Option<&str>,
    allow_blank_baseline: bool,
    region_hint: &str,
) -> Result<(Value, Option<String>), String> {
    if let Some(raw) = baseline_json.map(str::trim).filter(|s| !s.is_empty()) {
        let parsed: Value = serde_json::from_str(raw)
            .map_err(|e| format!("INVALID_BASELINE_JSON: Failed to parse provided baseline: {e}"))?;
        return Ok((parsed, None));
    }
    let path = baseline_path_in_dir(sync_dir, profile_id)?;
    if path.exists() {
        let raw = fs::read_to_string(&path)
            .map_err(|e| format!("Failed to read local baseline {}: {e}", path.display()))?;
        let parsed: Value = serde_json::from_str(&raw)
            .map_err(|e| format!("CORRUPTED_BASELINE: Invalid JSON in {}: {e}", path.display()))?;
        return Ok((parsed, None));
    }
    if allow_blank_baseline {
        return Ok((
            minimal_blank_v4_userdata(region_hint),
            Some("No prior Chaldea baseline found; generated minimal blank v4 UserData structure.".into()),
        ));
    }
    Err(format!(
        "BASELINE_MISSING: No Chaldea UserData baseline found for profile '{profile_id}'. Pull a cloud backup or import a local chaldea-userdata-*.json file first."
    ))
}

fn parse_flexible_backup_id(val: Option<&Value>) -> Option<i64> {
    let v = val?;
    v.as_i64()
        .or_else(|| v.as_str().and_then(|s| s.trim().parse::<i64>().ok()))
        .filter(|&id| id > 0)
}

// ============================================================================
// Tauri Commands (9 commands)
// ============================================================================

#[tauri::command(rename_all = "camelCase")]
pub async fn chaldea_account_status(
    verify_remote: Option<bool>,
) -> Result<ChaldeaAccountStatus, String> {
    let sync_dir = chaldea_sync_dir()?;
    let settings = load_settings();
    let baselines = list_baseline_profile_ids(&sync_dir);
    let default_server = if settings.api { "cn" } else { "global" }.to_string();

    let Some(mut auth) = load_auth_in_dir(&sync_dir)? else {
        return Ok(ChaldeaAccountStatus {
            logged_in: false,
            expired: false,
            session_expired: false,
            user_id: None,
            username: None,
            email: None,
            role: None,
            server: default_server,
            token_hint: None,
            api_mirror_cn: settings.api,
            has_baseline: !baselines.is_empty(),
            last_backup_id: None,
            last_synced_at: None,
            baseline_profile_ids: baselines,
        });
    };

    let mut session_expired = false;
    if verify_remote.unwrap_or(false) {
        let hosts = hosts_for_server_override(auth.server.as_deref());
        match api_request_json_with_hosts(
            &hosts,
            reqwest::Method::GET,
            "/api/v1/users/me",
            Some(&auth.access_token),
            None,
            false,
        )
        .await
        {
            Ok(me) => {
                if let Some(id) = me.get("id").and_then(|v| v.as_i64()) {
                    auth.user_id = id;
                }
                if let Some(name) = me.get("name").and_then(|v| v.as_str()) {
                    auth.username = name.to_string();
                }
                if let Some(email) = me.get("email").and_then(|v| v.as_str()) {
                    auth.email = Some(email.to_string());
                }
                if let Some(role) = me.get("role").and_then(|v| v.as_i64()) {
                    auth.role = role;
                }
                let _ = save_auth_in_dir(&sync_dir, &auth);
            }
            Err(e) if e.starts_with("CHALDEA_AUTH_EXPIRED:") => {
                session_expired = true;
            }
            Err(_) => {}
        }
    }

    let server = auth.server.clone().unwrap_or(default_server);
    Ok(ChaldeaAccountStatus {
        logged_in: !session_expired && !auth.access_token.trim().is_empty(),
        expired: session_expired,
        session_expired,
        user_id: Some(auth.user_id),
        username: Some(auth.username),
        email: auth.email,
        role: Some(auth.role),
        server,
        token_hint: make_secret_hint(&auth.access_token),
        api_mirror_cn: settings.api,
        has_baseline: !baselines.is_empty(),
        last_backup_id: auth.last_backup_id,
        last_synced_at: auth.last_synced_at,
        baseline_profile_ids: baselines,
    })
}

#[tauri::command(rename_all = "camelCase")]
pub async fn chaldea_account_login(
    username: String,
    password: String,
    server: Option<String>,
) -> Result<ChaldeaAccountStatus, String> {
    let mut password_owned = password;
    let uname = username.trim().to_string();
    if uname.is_empty() || password_owned.is_empty() {
        password_owned.zeroize();
        return Err("CHALDEA_INVALID_CREDENTIALS: Username and password are required".into());
    }
    log_secrets::register(&[password_owned.clone()]);

    let payload = json!({
        "username": uname,
        "password": password_owned,
    });
    password_owned.zeroize();

    let hosts = hosts_for_server_override(server.as_deref());
    let resp = api_request_json_with_hosts(
        &hosts,
        reqwest::Method::POST,
        "/api/v1/auth/login",
        None,
        Some(&payload),
        true,
    )
    .await?;

    let access_token = resp
        .get("access_token")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "CHALDEA_LOGIN_FAILED: Server response missing access_token".to_string())?
        .to_string();
    log_secrets::register(&[access_token.clone()]);

    let user_info = resp.get("user_info").unwrap_or(&Value::Null);
    let user_id = user_info.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
    let resolved_name = user_info
        .get("name")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .unwrap_or(uname);
    let email = user_info
        .get("email")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let role = user_info.get("role").and_then(|v| v.as_i64()).unwrap_or(1);
    let created_at = user_info.get("created_at").and_then(|v| v.as_i64());

    let settings = load_settings();
    let resolved_server = server
        .as_deref()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| matches!(s.as_str(), "cn" | "global"))
        .unwrap_or_else(|| if settings.api { "cn" } else { "global" }.to_string());

    let sync_dir = chaldea_sync_dir()?;
    let record = StoredChaldeaAuth {
        access_token: access_token.clone(),
        user_id,
        username: resolved_name.clone(),
        email: email.clone(),
        role,
        created_at,
        saved_at: Utc::now().to_rfc3339(),
        server: Some(resolved_server.clone()),
        last_backup_id: None,
        last_synced_at: None,
    };
    save_auth_in_dir(&sync_dir, &record)?;

    let baselines = list_baseline_profile_ids(&sync_dir);
    Ok(ChaldeaAccountStatus {
        logged_in: true,
        expired: false,
        session_expired: false,
        user_id: Some(user_id),
        username: Some(resolved_name),
        email,
        role: Some(role),
        server: resolved_server,
        token_hint: make_secret_hint(&access_token),
        api_mirror_cn: settings.api,
        has_baseline: !baselines.is_empty(),
        last_backup_id: None,
        last_synced_at: None,
        baseline_profile_ids: baselines,
    })
}

#[tauri::command(rename_all = "camelCase")]
pub async fn chaldea_account_logout(
    all_devices: Option<bool>,
) -> Result<ChaldeaLogoutResult, String> {
    let sync_dir = chaldea_sync_dir()?;
    let mut remote_notified = false;
    if let Ok(Some(auth)) = load_auth_in_dir(&sync_dir) {
        let path = format!(
            "/api/v1/auth/logout?all_devices={}",
            all_devices.unwrap_or(false)
        );
        let hosts = hosts_for_server_override(auth.server.as_deref());
        if api_request_json_with_hosts(
            &hosts,
            reqwest::Method::POST,
            &path,
            Some(&auth.access_token),
            None,
            false,
        )
        .await
        .is_ok()
        {
            remote_notified = true;
        }
    }
    delete_auth_in_dir(&sync_dir)?;
    Ok(ChaldeaLogoutResult {
        logged_out: true,
        remote_notified,
    })
}

#[tauri::command(rename_all = "camelCase")]
pub async fn chaldea_account_list_backups() -> Result<Vec<ChaldeaBackupSummary>, String> {
    let auth = load_stored_auth()?
        .ok_or_else(|| "CHALDEA_AUTH_REQUIRED: Please sign in to Chaldea first".to_string())?;
    let hosts = hosts_for_server_override(auth.server.as_deref());
    let resp = api_request_json_with_hosts(
        &hosts,
        reqwest::Method::GET,
        "/api/v1/users/me/backups",
        Some(&auth.access_token),
        None,
        false,
    )
    .await?;
    let arr = resp
        .as_array()
        .ok_or_else(|| "CHALDEA_API_ERROR: Expected array from /users/me/backups".to_string())?;
    let mut out: Vec<ChaldeaBackupSummary> =
        arr.iter().filter_map(parse_backup_summary).collect();
    out.sort_by(|a, b| {
        b.created_at_ts
            .cmp(&a.created_at_ts)
            .then_with(|| b.id.cmp(&a.id))
    });
    Ok(out)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn chaldea_account_pull_backup(
    backup_id: Option<Value>,
    profile_id: String,
    region: Option<String>,
    user_key: Option<String>,
    chaldea_user_index: Option<usize>,
) -> Result<ChaldeaPullBackupResult, String> {
    let sync_dir = chaldea_sync_dir()?;
    let mut auth = load_auth_in_dir(&sync_dir)?
        .ok_or_else(|| "CHALDEA_AUTH_REQUIRED: Please sign in to Chaldea first".to_string())?;

    let target_backup_id = match parse_flexible_backup_id(backup_id.as_ref()) {
        Some(id) => id,
        None => {
            let list = chaldea_account_list_backups().await?;
            list.first().map(|b| b.id).ok_or_else(|| {
                "CHALDEA_NO_BACKUPS: No cloud backups found on this account".to_string()
            })?
        }
    };

    let hosts = hosts_for_server_override(auth.server.as_deref());
    let path = format!("/api/v1/users/me/backups/{target_backup_id}");
    let resp = api_request_json_with_hosts(
        &hosts,
        reqwest::Method::GET,
        &path,
        Some(&auth.access_token),
        None,
        false,
    )
    .await?;
    let content = resp
        .get("content")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "CHALDEA_API_ERROR: Backup response missing 'content'".to_string())?;
    let raw_userdata = decode_backup_content(content)?;

    let baseline_path = baseline_path_in_dir(&sync_dir, &profile_id)?;
    let baseline_bytes = serde_json::to_vec_pretty(&raw_userdata)
        .map_err(|e| format!("Failed to serialize baseline JSON: {e}"))?;
    atomic_write_bytes(&baseline_path, &baseline_bytes)?;

    auth.last_backup_id = Some(target_backup_id);
    auth.last_synced_at = Some(Utc::now().to_rfc3339());
    let _ = save_auth_in_dir(&sync_dir, &auth);

    parse_userdata_to_fgaa_snapshot(
        &raw_userdata,
        &profile_id,
        region.as_deref(),
        user_key.as_deref(),
        chaldea_user_index,
        "cloud_backup",
        Some(target_backup_id),
        Some(baseline_path.to_string_lossy().to_string()),
    )
}

#[tauri::command(rename_all = "camelCase")]
pub async fn chaldea_account_import_local_userdata(
    json_text: Option<String>,
    raw_json: Option<String>,
    file_path: Option<String>,
    filename: Option<String>,
    profile_id: String,
    region: Option<String>,
    user_key: Option<String>,
    chaldea_user_index: Option<usize>,
) -> Result<ChaldeaPullBackupResult, String> {
    let _ = filename;
    let text = if let Some(raw) = json_text
        .or(raw_json)
        .filter(|s| !s.trim().is_empty())
    {
        raw
    } else if let Some(fp) = file_path.filter(|s| !s.trim().is_empty()) {
        fs::read_to_string(&fp)
            .map_err(|e| format!("Failed to read local Chaldea userdata file '{fp}': {e}"))?
    } else {
        return Err("INVALID_INPUT: Provide jsonText, rawJson, or filePath".into());
    };

    let raw_userdata: Value = serde_json::from_str(&text)
        .map_err(|e| format!("INVALID_USERDATA: Failed to parse local JSON: {e}"))?;

    let sync_dir = chaldea_sync_dir()?;
    let baseline_path = baseline_path_in_dir(&sync_dir, &profile_id)?;
    let baseline_bytes = serde_json::to_vec_pretty(&raw_userdata)
        .map_err(|e| format!("Failed to serialize baseline JSON: {e}"))?;
    atomic_write_bytes(&baseline_path, &baseline_bytes)?;

    parse_userdata_to_fgaa_snapshot(
        &raw_userdata,
        &profile_id,
        region.as_deref(),
        user_key.as_deref(),
        chaldea_user_index,
        "local_json",
        None,
        Some(baseline_path.to_string_lossy().to_string()),
    )
}

#[tauri::command(rename_all = "camelCase")]
pub async fn chaldea_account_preview_patch(
    profile_id: String,
    region: Option<String>,
    user_key: Option<String>,
    chaldea_user_index: Option<usize>,
    snapshot: Option<Value>,
    account_snapshot: Option<Value>,
    baseline_json: Option<String>,
    create_empty_baseline: Option<bool>,
    allow_blank_baseline: Option<bool>,
) -> Result<ChaldeaPatchPreviewResult, String> {
    let snap = snapshot
        .or(account_snapshot)
        .ok_or_else(|| "INVALID_INPUT: snapshot is required".to_string())?;
    let sync_dir = chaldea_sync_dir()?;
    let region_hint = region
        .as_deref()
        .or_else(|| snap.get("region").and_then(|v| v.as_str()))
        .unwrap_or("jp");
    let allow_blank = create_empty_baseline
        .or(allow_blank_baseline)
        .unwrap_or(false);
    let (baseline, warn_opt) = load_baseline_for_profile(
        &sync_dir,
        &profile_id,
        baseline_json.as_deref(),
        allow_blank,
        region_hint,
    )?;

    // For preview, if baseline schema version != 4, return explicit `supported: false` so UI displays
    // the version block cleanly while still strictly refusing writeback in push/export!
    let version = baseline.get("version").and_then(|v| v.as_i64()).unwrap_or(0);
    if version != SUPPORTED_USERDATA_VERSION {
        return Ok(ChaldeaPatchPreviewResult {
            supported: false,
            baseline_version: version,
            unsupported_reason: Some(format!(
                "UNSUPPORTED_USERDATA_VERSION: Refusing writeback because baseline UserData version is {version} (only version {SUPPORTED_USERDATA_VERSION} is supported)"
            )),
            user_key: user_key.unwrap_or_else(|| "0".into()),
            user_name: String::new(),
            material_updates: 0,
            servant_updates: 0,
            ce_updates: 0,
            mystic_code_updates: 0,
            board_node_updates: 0,
            preserved_proprietary_keys: collect_preserved_keys(&baseline, 0),
            entries: vec![],
            warnings: vec![],
        });
    }

    let (_, mut preview) = apply_baseline_passthrough_patch(
        &baseline,
        &snap,
        user_key.as_deref(),
        chaldea_user_index,
    )?;
    if let Some(w) = warn_opt {
        preview.warnings.insert(0, w);
    }
    Ok(preview)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn chaldea_account_push_backup(
    profile_id: String,
    region: Option<String>,
    user_key: Option<String>,
    chaldea_user_index: Option<usize>,
    snapshot: Option<Value>,
    account_snapshot: Option<Value>,
    confirmed: Option<bool>,
    confirm_diff: Option<bool>,
) -> Result<ChaldeaPushBackupResult, String> {
    if confirmed == Some(false) || confirm_diff == Some(false) {
        return Err(
            "PUSH_CONFIRMATION_REQUIRED: User must confirm Diff preview before pushing backup"
                .into(),
        );
    }
    let snap = snapshot
        .or(account_snapshot)
        .ok_or_else(|| "INVALID_INPUT: snapshot is required".to_string())?;

    let sync_dir = chaldea_sync_dir()?;
    let mut auth = load_auth_in_dir(&sync_dir)?
        .ok_or_else(|| "CHALDEA_AUTH_REQUIRED: Please sign in to Chaldea first".to_string())?;
    let hosts = hosts_for_server_override(auth.server.as_deref());

    // CRITICAL: Always re-fetch latest cloud baseline before patching (never blind overwrite!)
    let backups = chaldea_account_list_backups().await?;
    let (baseline, base_backup_id) = if let Some(latest) = backups.first() {
        let path = format!("/api/v1/users/me/backups/{}", latest.id);
        let resp = api_request_json_with_hosts(
            &hosts,
            reqwest::Method::GET,
            &path,
            Some(&auth.access_token),
            None,
            false,
        )
        .await?;
        let content = resp
            .get("content")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "CHALDEA_API_ERROR: Latest cloud backup missing 'content'".to_string())?;
        let decoded = decode_backup_content(content)?;
        (decoded, Some(latest.id))
    } else {
        let region_hint = region
            .as_deref()
            .or_else(|| snap.get("region").and_then(|v| v.as_str()))
            .unwrap_or("jp");
        let (local_base, _) =
            load_baseline_for_profile(&sync_dir, &profile_id, None, false, region_hint)?;
        (local_base, None)
    };

    let (patched, preview) = apply_baseline_passthrough_patch(
        &baseline,
        &snap,
        user_key.as_deref(),
        chaldea_user_index,
    )?;
    let encoded_content = encode_backup_content(&patched)?;
    let os_tag = fgaa_sync_os_tag();

    let upload_body = json!({
        "content": encoded_content,
        "app_ver": CHALDEA_CLIENT_VER,
        "os": os_tag,
    });
    let resp = api_request_json_with_hosts(
        &hosts,
        reqwest::Method::POST,
        "/api/v1/users/me/backups",
        Some(&auth.access_token),
        Some(&upload_body),
        false,
    )
    .await?;

    let new_backup_id = resp
        .get("id")
        .and_then(|v| v.as_i64())
        .ok_or_else(|| "CHALDEA_API_ERROR: Backup upload response missing 'id'".to_string())?;

    let baseline_path = baseline_path_in_dir(&sync_dir, &profile_id)?;
    let baseline_bytes = serde_json::to_vec_pretty(&patched)
        .map_err(|e| format!("Failed to serialize updated baseline: {e}"))?;
    atomic_write_bytes(&baseline_path, &baseline_bytes)?;

    let now_iso = Utc::now().to_rfc3339();
    auth.last_backup_id = Some(new_backup_id);
    auth.last_synced_at = Some(now_iso.clone());
    let _ = save_auth_in_dir(&sync_dir, &auth);

    let _ = api_request_json; // keep helper used cleanly
    Ok(ChaldeaPushBackupResult {
        backup_id: new_backup_id,
        os_label: os_tag.clone(),
        os: os_tag,
        created_at: now_iso,
        base_backup_id,
        changes_count: preview.entries.len(),
        preserved_key_count: preview.preserved_proprietary_keys.len(),
    })
}

#[tauri::command(rename_all = "camelCase")]
pub async fn chaldea_account_export_local_userdata(
    profile_id: String,
    region: Option<String>,
    user_key: Option<String>,
    chaldea_user_index: Option<usize>,
    snapshot: Option<Value>,
    account_snapshot: Option<Value>,
    baseline_json: Option<String>,
    output_path: Option<String>,
    create_empty_baseline: Option<bool>,
    allow_blank_baseline: Option<bool>,
) -> Result<ChaldeaExportLocalResult, String> {
    let snap = snapshot
        .or(account_snapshot)
        .ok_or_else(|| "INVALID_INPUT: snapshot is required".to_string())?;
    let sync_dir = chaldea_sync_dir()?;
    let region_hint = region
        .as_deref()
        .or_else(|| snap.get("region").and_then(|v| v.as_str()))
        .unwrap_or("jp");
    let allow_blank = create_empty_baseline
        .or(allow_blank_baseline)
        .unwrap_or(false);
    let (baseline, _) = load_baseline_for_profile(
        &sync_dir,
        &profile_id,
        baseline_json.as_deref(),
        allow_blank,
        region_hint,
    )?;

    let (patched, preview) = apply_baseline_passthrough_patch(
        &baseline,
        &snap,
        user_key.as_deref(),
        chaldea_user_index,
    )?;
    let json_content = serde_json::to_string_pretty(&patched)
        .map_err(|e| format!("Failed to serialize exported UserData: {e}"))?;

    let ts = Utc::now().format("%Y%m%d-%H%M%S");
    let default_filename = format!("chaldea-userdata-fgaa-{ts}.json");
    let target_path = match output_path
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    {
        Some(p) => PathBuf::from(p),
        None => {
            let exports_dir = sync_dir.join("exports");
            fs::create_dir_all(&exports_dir)
                .map_err(|e| format!("Failed to create exports dir: {e}"))?;
            exports_dir.join(&default_filename)
        }
    };
    let filename = target_path
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.to_string())
        .unwrap_or(default_filename);
    atomic_write_bytes(&target_path, json_content.as_bytes())?;

    Ok(ChaldeaExportLocalResult {
        filename,
        output_path: target_path.to_string_lossy().to_string(),
        json_content,
        changes_count: preview.entries.len(),
        preserved_key_count: preview.preserved_proprietary_keys.len(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn sample_v4_baseline() -> Value {
        json!({
            "version": 4,
            "appVer": "2.12.0",
            "curUserKey": 0,
            "itemAbundantValue": [100, 200, 300],
            "svtAscensionIcon": 3,
            "preferAprilFoolIcon": true,
            "customSvtIcon": {"2": "custom_artoria.png"},
            "unknownTopLevelProprietary": {"nested": [1, "keep_me", true]},
            "users": [{
                "id": "user-uuid-1",
                "name": "MasterA",
                "isGirl": true,
                "region": "jp",
                "dupServantMapping": {},
                "items": {
                    "6501": 100,
                    "6502": 50
                },
                "servants": {
                    "2": {
                        "cur": {
                            "favorite": true,
                            "ascension": 4,
                            "skills": [9, 9, 9],
                            "appendSkills": [0, 1, 0, 0, 0],
                            "costumes": {"1001001": 1},
                            "grail": 0,
                            "fouHp5": 0,
                            "fouAtk5": 0,
                            "fouHp": 0,
                            "fouAtk": 0,
                            "fouHp3": 20,
                            "fouAtk3": 20,
                            "bondLimit": 12,
                            "npLv": 1
                        },
                        "priority": 5,
                        "bond": 10,
                        "bondValue": 1090000,
                        "equipCmdCodes": [8001, null, null, null, null],
                        "grandSvt": false,
                        "customSvtExtra": "untouched_value"
                    }
                },
                "craftEssences": {
                    "34": {"status": 2, "lv": 20, "limitCount": 2}
                },
                "mysticCodes": {
                    "100": 8
                },
                "classBoards": {
                    "100": {"unlockedSquares": [101], "enhancedSquares": [101]}
                },
                "sq_plan": {"targetBanner": "Arcueid", "quartz": 900, "tickets": 42},
                "saintQuartzPlan": {"curQuartz": 900, "items": [{"name": "Anniv"}]},
                "glpk": {"solver": "simplex", "weights": {"6501": 1.5}},
                "freeLPParams": {"blacklist": [93000001], "extraCols": ["bond"]},
                "events": {"80400": {"shop": true, "lotteries": {"1": 120}}},
                "settings": {"autoLogin": true, "theme": "dark"},
                "plans": [{"title": "Summer Plan", "servants": {"2": {"grail": 5}}}]
            }]
        })
    }

    #[test]
    fn jwt_encryption_roundtrip_and_logout_cleanup() {
        let tmp = TempDir::new().unwrap();
        let sync_dir = tmp.path();
        let jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiI0MiJ9.signature_secret_token_999";

        let record = StoredChaldeaAuth {
            access_token: jwt.to_string(),
            user_id: 42,
            username: "fgaa_tester".into(),
            email: Some("tester@example.com".into()),
            role: 1,
            created_at: Some(1700000000),
            saved_at: "2026-12-21T00:00:00Z".into(),
            server: Some("cn".into()),
            last_backup_id: None,
            last_synced_at: None,
        };
        save_auth_in_dir(sync_dir, &record).expect("save encrypted auth");

        let raw_on_disk = fs::read_to_string(auth_enc_path_in_dir(sync_dir)).unwrap();
        assert!(!raw_on_disk.contains(jwt), "JWT must never be stored in plaintext");
        assert!(raw_on_disk.contains("aes-256-gcm"));

        let redacted = log_secrets::redact(&format!("Bearer {jwt}"));
        assert!(!redacted.contains(jwt), "JWT must be registered for log redaction");

        let loaded = load_auth_in_dir(sync_dir)
            .expect("decrypt auth")
            .expect("record exists");
        assert_eq!(loaded.access_token, jwt);
        assert_eq!(loaded.user_id, 42);
        assert_eq!(loaded.username, "fgaa_tester");

        delete_auth_in_dir(sync_dir).expect("delete auth");
        assert!(load_auth_in_dir(sync_dir).unwrap().is_none());
    }

    #[test]
    fn userdata_v4_baseline_passthrough_preserves_100_percent_proprietary_keys() {
        let _chaldea_guard = chaldea_data::test_global_lock_blocking();
        let baseline = sample_v4_baseline();

        let snapshot = json!({
            "profileId": "main",
            "region": "JP",
            "inventory": {
                "6501": {"itemId": "6501", "name": "Proof", "quantity": 250, "coverage": "confirmed"},
                "6502": {"itemId": "6502", "name": "Bone", "quantity": 1, "coverage": "unscanned"}
            },
            "servants": {
                "chaldea_0_2": {
                    "instanceId": "chaldea_0_2",
                    "chaldeaKey": "2",
                    "servantId": 100100,
                    "name": "Artoria",
                    "level": 100,
                    "ascension": 4,
                    "npLevel": 3,
                    "skills": [10, 10, 10],
                    "appendSkills": [null, 10, null, null, null],
                    "fouAtk": 2000,
                    "fouHp": 2000,
                    "bond": 11,
                    "isGrand": true
                }
            },
            "craftEssences": {
                "chaldea_ce_0_34": {
                    "instanceId": "chaldea_ce_0_34",
                    "chaldeaKey": "34",
                    "ceId": 940034,
                    "name": "Black Grail",
                    "level": 100,
                    "mlb": true
                }
            },
            "mysticCodes": {
                "100": {"mcId": 100, "name": "Chaldea", "level": 10}
            },
            "classBoards": {
                "100": {
                    "boardKind": "class",
                    "boardKey": "100",
                    "coverage": "confirmed",
                    "nodes": [
                        {"nodeId": "101", "status": "enhanced"},
                        {"nodeId": "102", "status": "enhanced"},
                        {"nodeId": "103", "status": "unknown"}
                    ]
                }
            }
        });

        let (patched, preview) =
            apply_baseline_passthrough_patch(&baseline, &snapshot, Some("user-uuid-1"), None)
                .expect("patch v4");

        assert!(preview.supported);
        assert_eq!(preview.baseline_version, 4);
        assert_eq!(preview.user_key, "user-uuid-1");
        assert_eq!(patched["users"][0]["items"]["6501"], 250);
        assert_eq!(patched["users"][0]["items"]["6502"], 50);

        let svt = &patched["users"][0]["servants"]["2"];
        assert_eq!(svt["cur"]["npLv"], 3);
        assert_eq!(svt["cur"]["grail"], 5);
        assert_eq!(svt["cur"]["skills"], json!([10, 10, 10]));
        assert_eq!(svt["cur"]["appendSkills"], json!([0, 10, 0, 0, 0]));
        assert_eq!(svt["cur"]["fouAtk"], 50);
        assert_eq!(svt["cur"]["fouHp"], 50);
        assert_eq!(svt["bond"], 11);
        assert_eq!(svt["grandSvt"], true);
        assert_eq!(
            svt["cur"]["costumes"],
            baseline["users"][0]["servants"]["2"]["cur"]["costumes"]
        );
        assert_eq!(svt["cur"]["bondLimit"], 12);
        assert_eq!(svt["priority"], 5);
        assert_eq!(svt["bondValue"], 1090000);
        assert_eq!(svt["equipCmdCodes"], json!([8001, null, null, null, null]));
        assert_eq!(svt["customSvtExtra"], "untouched_value");

        assert_eq!(patched["users"][0]["craftEssences"]["34"]["lv"], 100);
        assert_eq!(patched["users"][0]["craftEssences"]["34"]["limitCount"], 4);
        assert_eq!(patched["users"][0]["mysticCodes"]["100"], 10);
        assert_eq!(
            patched["users"][0]["classBoards"]["100"]["enhancedSquares"],
            json!([101, 102])
        );

        // 100% of proprietary & unknown keys preserved verbatim!
        assert_eq!(patched["itemAbundantValue"], baseline["itemAbundantValue"]);
        assert_eq!(patched["svtAscensionIcon"], baseline["svtAscensionIcon"]);
        assert_eq!(patched["preferAprilFoolIcon"], baseline["preferAprilFoolIcon"]);
        assert_eq!(patched["customSvtIcon"], baseline["customSvtIcon"]);
        assert_eq!(
            patched["unknownTopLevelProprietary"],
            baseline["unknownTopLevelProprietary"]
        );
        assert_eq!(patched["users"][0]["sq_plan"], baseline["users"][0]["sq_plan"]);
        assert_eq!(
            patched["users"][0]["saintQuartzPlan"],
            baseline["users"][0]["saintQuartzPlan"]
        );
        assert_eq!(patched["users"][0]["glpk"], baseline["users"][0]["glpk"]);
        assert_eq!(
            patched["users"][0]["freeLPParams"],
            baseline["users"][0]["freeLPParams"]
        );
        assert_eq!(patched["users"][0]["events"], baseline["users"][0]["events"]);
        assert_eq!(patched["users"][0]["settings"], baseline["users"][0]["settings"]);
        assert_eq!(patched["users"][0]["plans"], baseline["users"][0]["plans"]);

        assert!(preview.entries.len() >= 10);
        assert!(preview
            .preserved_proprietary_keys
            .contains(&"user.sq_plan".to_string()));
        assert!(preview
            .preserved_proprietary_keys
            .contains(&"user.glpk".to_string()));
    }

    #[test]
    fn refuses_writeback_on_unknown_userdata_schema_version() {
        let mut v5 = sample_v4_baseline();
        v5["version"] = json!(5);
        let err = apply_baseline_passthrough_patch(&v5, &json!({}), None, Some(0))
            .expect_err("version 5 must be rejected");
        assert!(
            err.contains("UNSUPPORTED_USERDATA_VERSION"),
            "unexpected error: {err}"
        );

        let mut v3 = sample_v4_baseline();
        v3["version"] = json!(3);
        let err3 = apply_baseline_passthrough_patch(&v3, &json!({}), None, Some(0))
            .expect_err("version 3 must be rejected");
        assert!(err3.contains("UNSUPPORTED_USERDATA_VERSION"));
    }

    #[test]
    fn shared_parser_maps_userdata_v4_and_backup_gzip_roundtrips() {
        let _chaldea_guard = chaldea_data::test_global_lock_blocking();
        let baseline = sample_v4_baseline();
        let encoded = encode_backup_content(&baseline).expect("encode backup");
        let decoded = decode_backup_content(&encoded).expect("decode backup");
        assert_eq!(decoded, baseline);

        let pulled = parse_userdata_to_fgaa_snapshot(
            &decoded,
            "profile_jp",
            None,
            None,
            Some(0),
            "cloud_backup",
            Some(123),
            None,
        )
        .expect("parse userdata");
        assert_eq!(pulled.schema_version, 4);
        assert_eq!(pulled.region, "JP");
        assert_eq!(pulled.selected_user_key, "user-uuid-1");
        assert_eq!(pulled.summary.items, 2);
        assert_eq!(pulled.summary.servants, 1);
        assert_eq!(pulled.summary.craft_essences, 1);
        assert_eq!(pulled.summary.mystic_codes, 1);
        assert_eq!(pulled.summary.class_boards, 1);
        assert_eq!(
            pulled.snapshot["inventory"]["6501"]["meta"]["source"],
            "chaldea_import"
        );
        assert!(pulled
            .proprietary_keys_preserved
            .contains(&"user.sq_plan".to_string()));
    }

    #[test]
    fn catalog_hints_reads_grand_graphs_without_triggering_raw_lookup_build() {
        let _chaldea_guard = chaldea_data::test_global_lock_blocking();
        chaldea_data::reset_test_globals_for_cross_module_tests();

        let tmp = TempDir::new().unwrap();
        let _root_guard = chaldea_data::TestChaldeaRootGuard::set(tmp.path().to_path_buf());
        let raw_dir = tmp.path().join("raw");
        fs::create_dir_all(&raw_dir).unwrap();
        fs::write(
            raw_dir.join("grandGraphs.json"),
            serde_json::to_vec(&json!([
                {"id": 1001, "name": "Grand Saber"},
                {"id": 1002, "name": "Grand Archer"}
            ]))
            .unwrap(),
        )
        .unwrap();

        // Cold path: RawLookupCache is NOT loaded -> reads raw/grandGraphs.json directly without building RawLookupCache.
        let hints = CatalogHints::from_loaded_index();
        assert!(hints.grand_board_ids.contains(&1001));
        assert!(hints.grand_board_ids.contains(&1002));
        let metrics = chaldea_data::get_raw_lookup_metrics();
        assert_eq!(metrics.build_count, 0);
        assert!(!metrics.loaded);

        // Warm path: when RawLookupCache IS already loaded, uses cached lookup without touching disk or rebuilding.
        chaldea_data::install_test_raw_lookup_grand_graphs(
            1766363000,
            vec![json!({"id": 2001, "name": "Cached Grand"})],
        );
        fs::remove_file(raw_dir.join("grandGraphs.json")).unwrap();
        let warm_hints = CatalogHints::from_loaded_index();
        assert!(warm_hints.grand_board_ids.contains(&2001));
        assert!(!warm_hints.grand_board_ids.contains(&1001));
        assert_eq!(chaldea_data::get_raw_lookup_metrics().build_count, 0);

        chaldea_data::reset_test_globals_for_cross_module_tests();
    }
}
