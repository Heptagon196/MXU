//! WebDAV synchronization backend for FGAA (Windows + Android).
//!
//! Layout on remote WebDAV server:
//! `<remoteDir>/FGAA/v1/<spaceId>/manifest.json`
//! `<remoteDir>/FGAA/v1/<spaceId>/objects/<objectId>/<revision>.json`
//! `<remoteDir>/FGAA/v1/<spaceId>/blobs/<blobId>`
//!
//! One-way versioned backup snapshots (when remote lacks reliable conditional writes):
//! `<remoteDir>/FGAA/v1/backups/<snapshotId>/snapshot.json`

pub mod client;
pub mod commands;
pub mod crypto;
pub mod protocol;
pub mod secrets;

#[cfg(test)]
mod tests;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

pub const WEBDAV_CONFIG_VERSION: u32 = 1;
pub const WEBDAV_SCHEMA_VERSION: u32 = 1;
pub const WEBDAV_SYNC_EVENT: &str = "fgaa-webdav-sync-status";

pub const MAX_OBJECT_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_BLOB_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_MANIFEST_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_RECOVERY_POINTS: usize = 20;

/// Validates a stable remote identifier (`spaceId`, `objectId`, `revision`, `blobId`, `snapshotId`).
/// Prevents path traversal, slashes, control characters, and raw PII filenames.
pub fn validate_stable_id(label: &str, id: &str) -> Result<String, String> {
    let trimmed = id.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return Err(format!("WEBDAV_INVALID_ID: {label} must be 1..=128 chars"));
    }
    if trimmed == "." || trimmed == ".." || trimmed.contains("..") {
        return Err(format!("WEBDAV_INVALID_ID: {label} contains invalid sequence"));
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
    {
        return Err(format!(
            "WEBDAV_INVALID_ID: {label} contains unsupported characters"
        ));
    }
    Ok(trimmed.to_string())
}

/// Normalizes a user-supplied remote directory path (e.g. `/fgaa-sync/` -> `fgaa-sync`).
pub fn normalize_remote_dir(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().replace('\\', "/");
    if trimmed.contains('\0') || trimmed.chars().any(|c| c.is_control()) {
        return Err("WEBDAV_INVALID_REMOTE_DIR: control characters are not allowed".into());
    }
    let mut parts = Vec::new();
    for seg in trimmed.split('/') {
        let s = seg.trim();
        if s.is_empty() || s == "." {
            continue;
        }
        if s == ".." {
            return Err("WEBDAV_INVALID_REMOTE_DIR: '..' path traversal is not allowed".into());
        }
        parts.push(s);
    }
    Ok(parts.join("/"))
}

pub fn default_device_platform() -> &'static str {
    #[cfg(target_os = "android")]
    {
        "android"
    }
    #[cfg(target_os = "windows")]
    {
        "windows"
    }
    #[cfg(not(any(target_os = "android", target_os = "windows")))]
    {
        std::env::consts::OS
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WebDavSyncScopeConfig {
    #[serde(default = "default_true")]
    pub battles: bool,
    #[serde(default = "default_true")]
    pub custom_support_images: bool,
    #[serde(default = "default_true")]
    pub global_settings: bool,
    #[serde(default)]
    pub account_profile: bool,
    #[serde(default)]
    pub ai_chats: bool,
    #[serde(default)]
    pub attachments: bool,
    #[serde(default)]
    pub screenshots: bool,
    #[serde(default)]
    pub personal_reports: bool,
    #[serde(default = "default_true")]
    pub schedules: bool,
    #[serde(default = "default_true")]
    pub long_term_plans: bool,
    #[serde(default = "default_true")]
    pub wiki_localization: bool,
}

fn default_true() -> bool {
    true
}

impl Default for WebDavSyncScopeConfig {
    fn default() -> Self {
        Self {
            battles: true,
            custom_support_images: true,
            global_settings: true,
            account_profile: false,
            ai_chats: false,
            attachments: false,
            screenshots: false,
            personal_reports: false,
            schedules: true,
            long_term_plans: true,
            wiki_localization: true,
        }
    }
}

/// A single linked `(profileId, region)` scope for multi-server WebDAV sync (e.g. CN + JP).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WebDavProfileScope {
    pub profile_id: String,
    pub region: String,
}

/// Normalize, deduplicate, and sanitize a list of profile scopes while preserving order.
pub fn normalize_linked_scopes(scopes: Vec<WebDavProfileScope>) -> Vec<WebDavProfileScope> {
    let mut out = Vec::new();
    for scope in scopes {
        let profile_id = scope.profile_id.trim().to_string();
        let region = scope.region.trim().to_ascii_uppercase();
        if profile_id.is_empty() || region.is_empty() {
            continue;
        }
        if !out.iter().any(|existing: &WebDavProfileScope| {
            existing.profile_id == profile_id && existing.region == region
        }) {
            out.push(WebDavProfileScope { profile_id, region });
        }
    }
    out
}

/// Persisted on disk at `<storage_root>/data/fgaa/webdav-sync.json`.
/// Never contains plaintext WebDAV password or client unlock passphrase.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WebDavPersistedConfig {
    #[serde(default = "default_config_version")]
    pub version: u32,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub paused: bool,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub remote_dir: String,
    #[serde(default)]
    pub space_id: Option<String>,
    #[serde(default = "generate_device_id")]
    pub device_id: String,
    #[serde(default)]
    pub device_name: String,
    #[serde(default)]
    pub linked_profile_id: Option<String>,
    #[serde(default)]
    pub linked_region: Option<String>,
    #[serde(default)]
    pub linked_scopes: Vec<WebDavProfileScope>,
    #[serde(default = "default_true")]
    pub wifi_only_attachments: bool,
    #[serde(default)]
    pub scopes: WebDavSyncScopeConfig,
    #[serde(default)]
    pub supports_conditional_write: Option<bool>,
    #[serde(default)]
    pub last_synced_at: Option<String>,
    #[serde(default)]
    pub last_remote_etag: Option<String>,
}

fn default_config_version() -> u32 {
    WEBDAV_CONFIG_VERSION
}

pub fn generate_device_id() -> String {
    format!("dev_{}", uuid::Uuid::new_v4().simple())
}

pub fn generate_space_id() -> String {
    format!("sp_{}", uuid::Uuid::new_v4().simple())
}

impl Default for WebDavPersistedConfig {
    fn default() -> Self {
        Self {
            version: WEBDAV_CONFIG_VERSION,
            enabled: false,
            paused: false,
            base_url: String::new(),
            username: String::new(),
            remote_dir: String::new(),
            space_id: None,
            device_id: generate_device_id(),
            device_name: String::new(),
            linked_profile_id: None,
            linked_region: None,
            linked_scopes: Vec::new(),
            wifi_only_attachments: true,
            scopes: WebDavSyncScopeConfig::default(),
            supports_conditional_write: None,
            last_synced_at: None,
            last_remote_etag: None,
        }
    }
}

/// Safe view returned to frontend (secrets are masked with `has*` / `*Hint`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WebDavConfigView {
    pub version: u32,
    pub enabled: bool,
    pub paused: bool,
    pub base_url: String,
    pub username: String,
    pub remote_dir: String,
    pub space_id: Option<String>,
    pub device_id: String,
    pub device_name: String,
    pub linked_profile_id: Option<String>,
    pub linked_region: Option<String>,
    #[serde(default)]
    pub linked_scopes: Vec<WebDavProfileScope>,
    pub wifi_only_attachments: bool,
    pub scopes: WebDavSyncScopeConfig,
    pub supports_conditional_write: Option<bool>,
    pub last_synced_at: Option<String>,
    pub last_remote_etag: Option<String>,
    pub has_password: bool,
    pub password_hint: Option<String>,
    pub has_passphrase: bool,
    pub passphrase_hint: Option<String>,
    pub credential_backend: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WebDavSyncScopePatch {
    #[serde(default)]
    pub battles: Option<bool>,
    #[serde(default)]
    pub custom_support_images: Option<bool>,
    #[serde(default)]
    pub global_settings: Option<bool>,
    #[serde(default)]
    pub account_profile: Option<bool>,
    #[serde(default)]
    pub ai_chats: Option<bool>,
    #[serde(default)]
    pub attachments: Option<bool>,
    #[serde(default)]
    pub screenshots: Option<bool>,
    #[serde(default)]
    pub personal_reports: Option<bool>,
    #[serde(default)]
    pub schedules: Option<bool>,
    #[serde(default)]
    pub long_term_plans: Option<bool>,
    #[serde(default)]
    pub wiki_localization: Option<bool>,
}

impl WebDavSyncScopeConfig {
    pub fn apply_patch(&mut self, patch: &WebDavSyncScopePatch) {
        if let Some(v) = patch.battles {
            self.battles = v;
        }
        if let Some(v) = patch.custom_support_images {
            self.custom_support_images = v;
        }
        if let Some(v) = patch.global_settings {
            self.global_settings = v;
        }
        if let Some(v) = patch.account_profile {
            self.account_profile = v;
        }
        if let Some(v) = patch.ai_chats {
            self.ai_chats = v;
        }
        if let Some(v) = patch.attachments {
            self.attachments = v;
        }
        if let Some(v) = patch.screenshots {
            self.screenshots = v;
        }
        if let Some(v) = patch.personal_reports {
            self.personal_reports = v;
        }
        if let Some(v) = patch.schedules {
            self.schedules = v;
        }
        if let Some(v) = patch.long_term_plans {
            self.long_term_plans = v;
        }
        if let Some(v) = patch.wiki_localization {
            self.wiki_localization = v;
        }
    }
}

fn deserialize_nullable_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavSaveConfigInput {
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub paused: Option<bool>,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub remote_dir: Option<String>,
    #[serde(default, deserialize_with = "deserialize_nullable_option")]
    pub space_id: Option<Option<String>>,
    #[serde(default)]
    pub device_name: Option<String>,
    #[serde(default, deserialize_with = "deserialize_nullable_option")]
    pub linked_profile_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_nullable_option")]
    pub linked_region: Option<Option<String>>,
    #[serde(default)]
    pub linked_scopes: Option<Vec<WebDavProfileScope>>,
    #[serde(default)]
    pub wifi_only_attachments: Option<bool>,
    #[serde(default)]
    pub scopes: Option<WebDavSyncScopePatch>,
    #[serde(default, deserialize_with = "deserialize_nullable_option")]
    pub supports_conditional_write: Option<Option<bool>>,
    #[serde(default, deserialize_with = "deserialize_nullable_option")]
    pub last_synced_at: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_nullable_option")]
    pub last_remote_etag: Option<Option<String>>,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub clear_password: bool,
    #[serde(default)]
    pub passphrase: Option<String>,
    #[serde(default)]
    pub clear_passphrase: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavTestConnectionInput {
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub remote_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WebDavSpaceSummary {
    pub space_id: String,
    pub manifest_present: bool,
    pub schema_version: Option<u32>,
    pub updated_at: Option<String>,
    pub devices_count: Option<usize>,
    pub commit_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WebDavConnectionTestResult {
    pub ok: bool,
    pub supports_conditional_write: bool,
    pub can_read: bool,
    pub can_write: bool,
    pub can_cleanup: bool,
    pub degraded_reason: Option<String>,
    pub spaces: Vec<WebDavSpaceSummary>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavInitOrJoinSpaceInput {
    pub mode: String, // "create" | "join"
    #[serde(default)]
    pub space_id: Option<String>,
    pub device_name: String,
    #[serde(default)]
    pub linked_profile_id: Option<String>,
    #[serde(default)]
    pub linked_region: Option<String>,
    #[serde(default)]
    pub linked_scopes: Option<Vec<WebDavProfileScope>>,
    #[serde(default)]
    pub passphrase: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WebDavDeviceRegistration {
    pub device_id: String,
    pub device_name: String,
    pub platform: String,
    #[serde(default)]
    pub linked_profile_id: Option<String>,
    #[serde(default)]
    pub linked_region: Option<String>,
    #[serde(default)]
    pub linked_scopes: Vec<WebDavProfileScope>,
    pub last_seen_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WebDavManifestObjectEntry {
    pub object_id: String,
    pub category: String,
    pub revision: String,
    #[serde(default)]
    pub base_revision: Option<String>,
    pub sha256: String,
    #[serde(default)]
    pub encrypted: bool,
    #[serde(default)]
    pub deleted: bool,
    pub updated_at: String,
    pub updated_by_device_id: String,
    #[serde(default)]
    pub size_bytes: u64,
    #[serde(default)]
    pub blob_refs: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WebDavManifestBlobEntry {
    pub blob_id: String,
    pub sha256: String,
    #[serde(default)]
    pub plaintext_sha256: Option<String>,
    pub size_bytes: u64,
    pub mime_type: String,
    #[serde(default)]
    pub encrypted: bool,
    #[serde(default)]
    pub required: bool,
    pub category: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WebDavManifest {
    pub schema_version: u32,
    pub space_id: String,
    pub commit_id: String,
    #[serde(default)]
    pub parent_commit_id: Option<String>,
    pub updated_at: String,
    pub updated_by_device_id: String,
    #[serde(default)]
    pub encryption_enabled: bool,
    #[serde(default)]
    pub devices: BTreeMap<String, WebDavDeviceRegistration>,
    #[serde(default)]
    pub objects: BTreeMap<String, WebDavManifestObjectEntry>,
    #[serde(default)]
    pub blobs: BTreeMap<String, WebDavManifestBlobEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WebDavInitOrJoinSpaceResult {
    pub space_id: String,
    pub device_id: String,
    pub device_name: String,
    pub created: bool,
    pub supports_conditional_write: bool,
    pub remote_manifest_exists: bool,
    pub remote_manifest: Option<WebDavManifest>,
    pub remote_etag: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WebDavRemoteManifestResult {
    pub exists: bool,
    pub compatible: bool,
    pub schema_version: Option<u32>,
    pub supported_schema_version: u32,
    pub etag: Option<String>,
    pub strong_etag: bool,
    pub manifest: Option<WebDavManifest>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavPutObjectInput {
    pub object_id: String,
    pub revision: String,
    pub category: String,
    #[serde(default)]
    pub encrypted: bool,
    #[serde(default)]
    pub deleted: bool,
    pub payload: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavPutBlobInput {
    pub blob_id: String,
    pub data_base64: String,
    pub mime_type: String,
    #[serde(default)]
    pub encrypted: bool,
    #[serde(default)]
    pub required: bool,
    pub category: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavPutAndCommitInput {
    #[serde(default)]
    pub space_id: Option<String>,
    #[serde(default)]
    pub expected_etag: Option<String>,
    pub manifest: WebDavManifest,
    #[serde(default)]
    pub objects: Vec<WebDavPutObjectInput>,
    #[serde(default)]
    pub blobs: Vec<WebDavPutBlobInput>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WebDavCommitResult {
    pub committed: bool,
    pub new_etag: Option<String>,
    pub conflict: bool,
    pub conflict_remote_manifest: Option<WebDavManifest>,
    pub conflict_remote_etag: Option<String>,
    pub uploaded_objects: Vec<String>,
    pub uploaded_blobs: Vec<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavPullStagingInput {
    #[serde(default)]
    pub space_id: Option<String>,
    #[serde(default)]
    pub object_ids: Option<Vec<String>>,
    #[serde(default)]
    pub blob_ids: Option<Vec<String>>,
    #[serde(default)]
    pub skip_attachments: bool,
    #[serde(default)]
    pub wifi_only_attachments: Option<bool>,
    #[serde(default)]
    pub is_metered_network: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WebDavStagedObject {
    pub object_id: String,
    pub revision: String,
    pub category: String,
    pub encrypted: bool,
    pub deleted: bool,
    pub sha256: String,
    pub payload: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WebDavStagedBlob {
    pub blob_id: String,
    pub mime_type: String,
    pub encrypted: bool,
    pub required: bool,
    pub category: String,
    pub sha256: String,
    pub size_bytes: u64,
    pub data_base64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WebDavPullStagingResult {
    pub ok: bool,
    pub etag: Option<String>,
    pub manifest: Option<WebDavManifest>,
    pub objects: Vec<WebDavStagedObject>,
    pub blobs: Vec<WebDavStagedBlob>,
    pub deferred_blobs: Vec<String>,
    pub missing_optional_blobs: Vec<String>,
    pub missing_required_blobs: Vec<String>,
    pub error_code: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WebDavRecoveryPointMeta {
    pub id: String,
    pub created_at: String,
    pub reason: String,
    pub space_id: Option<String>,
    pub device_id: String,
    pub summary: Option<String>,
    pub size_bytes: u64,
    pub item_count: usize,
    pub sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavCreateRecoveryPointInput {
    pub reason: String,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub item_count: usize,
    pub payload: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WebDavRestoreRecoveryPointResult {
    pub meta: WebDavRecoveryPointMeta,
    pub payload: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavUnbindInput {
    #[serde(default)]
    pub clear_remote: bool,
    #[serde(default)]
    pub confirm_space_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WebDavUnbindResult {
    pub unbound: bool,
    pub remote_cleared: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavUploadBackupSnapshotInput {
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default = "default_true")]
    pub encrypt: bool,
    pub payload: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WebDavBackupSnapshotResult {
    pub snapshot_id: String,
    pub remote_path: String,
    pub created_at: String,
    pub size_bytes: u64,
    pub sha256: String,
    pub encrypted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WebDavBackupSnapshotMeta {
    pub snapshot_id: String,
    pub remote_path: String,
    pub created_at: String,
    pub label: Option<String>,
    pub size_bytes: u64,
    pub encrypted: bool,
    pub schema_version: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WebDavDownloadedBackupSnapshot {
    pub snapshot_id: String,
    pub created_at: String,
    pub label: Option<String>,
    pub encrypted: bool,
    pub sha256: String,
    pub payload: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavSyncStatusEvent {
    pub phase: String,
    pub detail: Option<String>,
    pub space_id: Option<String>,
    pub timestamp: String,
}

/// Pure-text WebDAV sync payload for Wiki Localization subscriptions config & personal manual revisions.
/// Strictly EXCLUDES bulk cached servant/entity files under `wiki-localization/subscriptions/*/servants/*`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WikiLocalizationWebDavSyncPayload {
    pub schema_version: u32,
    pub exported_at: String,
    pub config: crate::ugc::localization::WikiLocalizationConfigDocument,
    #[serde(default)]
    pub manual_text_revisions: BTreeMap<String, BTreeMap<String, String>>,
    #[serde(default)]
    pub voice_manual_revisions: Vec<crate::voice_asr::VoiceTranscriptRecord>,
    #[serde(default)]
    pub included_paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WikiLocalizationWebDavImportSummary {
    pub subscriptions_merged: usize,
    pub manual_text_entities_merged: usize,
    pub manual_text_fields_merged: usize,
    pub voice_revisions_imported: usize,
}
