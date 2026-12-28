//! Phase 4 P4-6c Quest Navigation Packs — Unified Storage Root, Cross-Platform Staging,
//! Immutable Catalog & Disk Leases, Kotlin Validation Bridge, and Authoring Host Services.
//!
//! Storage layout under `<app_data_dir>/data/fgaa/navigation/` (`<nav_root>`):
//! - `ota/`                         Official layered OTA (migrated safely from legacy `<app_data_dir>/navigation-ota/`)
//! - `packs/<packId>/<sha256>/`     Immutable content-addressed verified `.fgaanav` pack directories
//! - `catalog/rev-<n>.json`         Immutable `NavigationCatalogSnapshot` revisions
//! - `catalog/active-catalog.json`  Atomic pointer (`activeRev`, `previousRev`, `userPinnedSources`)
//! - `catalog/registry.json`        Installed pack registry (`enabled`, `origin`, `sourceTier`)
//! - `leases/<runId>.json`          Cross-process disk leases pinning active runs against updates/GC
//! - `projects/<projectId>/`        Local authoring projects (strictly local, never installed directly)
//! - `metrics/edge-latency.json`    Device-local latency & local-device-verified records

pub mod authoring;
pub mod catalog;
pub mod commands;
pub mod kotlin_bridge;
pub mod leases;
pub mod png_check;
pub mod staging;

use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::Manager;

pub const HOST_NAV_PACK_CAPABILITY_VERSION: u32 = 1;
pub const NAVIGATION_CATALOG_UPDATED_EVENT: &str = "navigation-catalog-updated";

static TMP_SEQ: AtomicU64 = AtomicU64::new(1);
static MIGRATION_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn migration_lock() -> &'static Mutex<()> {
    MIGRATION_LOCK.get_or_init(|| Mutex::new(()))
}

pub fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Authoritative navigation root: `<app_data_dir>/data/fgaa/navigation/`.
pub fn nav_root_from_app_data(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("data").join("fgaa").join("navigation")
}

/// Resolve authoritative navigation root for the running host.
pub fn nav_root_dir() -> Result<PathBuf, String> {
    let app_data = crate::fgaa_storage::storage_root()?;
    let root = nav_root_from_app_data(&app_data);
    let _ = ensure_legacy_ota_migrated(&app_data, &root);
    Ok(root)
}

/// Resolve authoritative OTA directory `<nav_root>/ota/` with safe one-time migration
/// from legacy `<app_data_dir>/navigation-ota/` (never mutating/deleting the legacy dir).
pub fn resolve_ota_dir_with_migration(app_data_dir: &Path) -> PathBuf {
    let nav_root = nav_root_from_app_data(app_data_dir);
    let _ = ensure_legacy_ota_migrated(app_data_dir, &nav_root);
    nav_root.join("ota")
}

pub fn ota_dir(nav_root: &Path) -> PathBuf {
    nav_root.join("ota")
}

pub fn packs_dir(nav_root: &Path) -> PathBuf {
    nav_root.join("packs")
}

pub fn catalog_dir(nav_root: &Path) -> PathBuf {
    nav_root.join("catalog")
}

pub fn leases_dir(nav_root: &Path) -> PathBuf {
    nav_root.join("leases")
}

pub fn projects_dir(nav_root: &Path) -> PathBuf {
    nav_root.join("projects")
}

pub fn metrics_dir(nav_root: &Path) -> PathBuf {
    nav_root.join("metrics")
}

pub fn staging_root_dir(nav_root: &Path) -> PathBuf {
    nav_root.join("staging")
}

/// Ensures legacy `<app_data_dir>/navigation-ota/` is safely copied into `<nav_root>/ota/`
/// if `<nav_root>/ota/state.json` does not yet exist. Never deletes or modifies the legacy dir.
pub fn ensure_legacy_ota_migrated(app_data_dir: &Path, nav_root: &Path) -> Result<bool, String> {
    let target_ota = ota_dir(nav_root);
    if target_ota.join("state.json").is_file() {
        return Ok(false);
    }
    let legacy_ota = app_data_dir.join("navigation-ota");
    if !legacy_ota.join("state.json").is_file() {
        return Ok(false);
    }

    let _guard = migration_lock().lock().unwrap_or_else(|e| e.into_inner());
    if target_ota.join("state.json").is_file() {
        return Ok(false);
    }

    fs::create_dir_all(nav_root).map_err(|e| format!("Failed creating navigation root: {e}"))?;
    let tmp_dir = nav_root.join(format!(".ota-migrate-{}", uuid::Uuid::new_v4()));
    let copy_result = (|| -> Result<(), String> {
        fs::create_dir_all(&tmp_dir)
            .map_err(|e| format!("Failed creating OTA migration staging dir: {e}"))?;
        let legacy_versions = legacy_ota.join("versions");
        if legacy_versions.is_dir() {
            copy_dir_recursive_verified(&legacy_versions, &tmp_dir.join("versions"))?;
        }
        let state_bytes = fs::read(legacy_ota.join("state.json"))
            .map_err(|e| format!("Failed reading legacy navigation-ota state.json: {e}"))?;
        let _: serde_json::Value = serde_json::from_slice(&state_bytes)
            .map_err(|e| format!("Legacy navigation-ota state.json is invalid JSON: {e}"))?;
        atomic_write_bytes(&tmp_dir.join("state.json"), &state_bytes)?;

        if !target_ota.exists() {
            fs::rename(&tmp_dir, &target_ota)
                .map_err(|e| format!("Failed finalizing OTA migration dir: {e}"))?;
        } else {
            // Merge versions first, then atomically place state.json last.
            let tmp_versions = tmp_dir.join("versions");
            if tmp_versions.is_dir() {
                copy_dir_recursive_verified(&tmp_versions, &target_ota.join("versions"))?;
            }
            atomic_write_bytes(&target_ota.join("state.json"), &state_bytes)?;
            let _ = fs::remove_dir_all(&tmp_dir);
        }
        Ok(())
    })();

    if copy_result.is_err() {
        let _ = fs::remove_dir_all(&tmp_dir);
    }
    copy_result?;
    Ok(true)
}

fn copy_dir_recursive_verified(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("Failed creating dir {}: {e}", dst.display()))?;
    for entry in fs::read_dir(src).map_err(|e| format!("Failed reading {}: {e}", src.display()))? {
        let entry = entry.map_err(|e| e.to_string())?;
        let file_type = entry.file_type().map_err(|e| e.to_string())?;
        if file_type.is_symlink() {
            continue;
        }
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());
        if file_type.is_dir() {
            copy_dir_recursive_verified(&src_path, &dst_path)?;
        } else if file_type.is_file() {
            let bytes = fs::read(&src_path)
                .map_err(|e| format!("Failed reading {}: {e}", src_path.display()))?;
            atomic_write_bytes(&dst_path, &bytes)?;
        }
    }
    Ok(())
}

/// Crash-safe atomic write with sync and Windows replace fallback.
pub fn atomic_write_bytes(path: &Path, data: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed creating directory {}: {e}", parent.display()))?;
    }
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file.tmp");
    let tmp = path.with_file_name(format!(".{name}.tmp.{pid}.{seq}"));
    {
        let mut f = fs::File::create(&tmp)
            .map_err(|e| format!("Failed creating temp file {}: {e}", tmp.display()))?;
        f.write_all(data)
            .map_err(|e| format!("Failed writing temp file {}: {e}", tmp.display()))?;
        f.sync_all()
            .map_err(|e| format!("Failed syncing temp file {}: {e}", tmp.display()))?;
    }
    if let Err(err) = fs::rename(&tmp, path) {
        if path.exists() {
            let _ = fs::remove_file(path);
            fs::rename(&tmp, path).map_err(|e2| {
                let _ = fs::remove_file(&tmp);
                format!(
                    "Failed atomic rename {} -> {}: {err} / {e2}",
                    tmp.display(),
                    path.display()
                )
            })?;
        } else {
            let _ = fs::remove_file(&tmp);
            return Err(format!(
                "Failed atomic rename {} -> {}: {err}",
                tmp.display(),
                path.display()
            ));
        }
    }
    Ok(())
}

pub fn atomic_write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(value)
        .map_err(|e| format!("Failed serializing JSON for {}: {e}", path.display()))?;
    atomic_write_bytes(path, &bytes)
}

/// Broadcast `navigation-catalog-updated` to both Tauri WebView and WebSocket clients.
pub fn emit_navigation_catalog_updated(
    app: Option<&tauri::AppHandle>,
    snapshot: &NavigationCatalogSnapshot,
) {
    let Some(app) = app else {
        return;
    };
    let target_app = crate::commands::utils::active_app_handle(app);
    if let Ok(val) = serde_json::to_value(snapshot) {
        if let Some(ws) = target_app.try_state::<Arc<crate::ws_broadcast::WsBroadcast>>() {
            ws.send(crate::ws_broadcast::WsEvent::NavigationCatalogUpdated(
                val.clone(),
            ));
        }
        if let Err(err) = crate::commands::utils::emit_to_webview_if_ready(
            &target_app,
            NAVIGATION_CATALOG_UPDATED_EVENT,
            val,
        ) {
            if crate::commands::utils::is_webview_emit_ready() {
                log::warn!("[navigation_packs] Failed emitting {NAVIGATION_CATALOG_UPDATED_EVENT}: {err}");
            } else {
                log::debug!(
                    "[navigation_packs] Suppressed {NAVIGATION_CATALOG_UPDATED_EVENT} emit while WebView detached: {err}"
                );
            }
        }
    }
}

pub fn is_valid_pack_id(pack_id: &str) -> bool {
    let bytes = pack_id.as_bytes();
    if bytes.len() < 2 || bytes.len() > 64 {
        return false;
    }
    if !(bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit()) {
        return false;
    }
    bytes.iter().all(|b| {
        b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-')
    })
}

pub fn is_valid_pack_version(version: &str) -> bool {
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

pub fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn is_valid_region_lower(region: &str) -> bool {
    matches!(region, "cn" | "jp" | "na" | "tw" | "kr")
}

pub fn is_valid_quest_key(quest_key: &str) -> bool {
    let parts: Vec<&str> = quest_key.split('/').collect();
    if parts.len() != 3 {
        return false;
    }
    matches!(parts[0], "CN" | "JP" | "NA" | "TW" | "KR")
        && !parts[1].is_empty()
        && parts[1].len() <= 16
        && parts[1].bytes().all(|b| b.is_ascii_digit())
        && !parts[2].is_empty()
        && parts[2].len() <= 8
        && parts[2].bytes().all(|b| b.is_ascii_digit())
}

// ============================================================================
// Core Schemas & Shared DTOs (§3.2, §4.7, §6.2, §6.3)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PackOriginRecord {
    /// "local_file" | "ugc_discussion" | "ugc_collection" | "official_ota"
    pub kind: String,
    pub r#ref: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subscription_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstalledPackRecord {
    pub pack_id: String,
    pub pack_version: String,
    pub sha256: String,
    /// Relative path under `<nav_root>`, e.g. `packs/<packId>/<sha256>`
    pub pack_dir: String,
    /// "official" | "community"
    #[serde(default = "default_community_tier")]
    pub source_tier: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub installed_at_epoch_ms: i64,
    pub origin: PackOriginRecord,
}

fn default_community_tier() -> String {
    "community".to_string()
}

fn default_true() -> bool {
    true
}

fn default_schema_version() -> u32 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackRegistryDocument {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    #[serde(default)]
    pub packs: Vec<InstalledPackRecord>,
}

impl Default for PackRegistryDocument {
    fn default() -> Self {
        Self {
            schema_version: 1,
            packs: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveCatalogPointer {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    pub active_rev: u64,
    #[serde(default)]
    pub previous_rev: Option<u64>,
    pub active_catalog_file: String,
    #[serde(default)]
    pub previous_catalog_file: Option<String>,
    #[serde(default)]
    pub user_pinned_sources: BTreeMap<String, String>,
    pub updated_at_epoch_ms: i64,
    #[serde(default)]
    pub last_error: Option<String>,
}

impl Default for ActiveCatalogPointer {
    fn default() -> Self {
        Self {
            schema_version: 1,
            active_rev: 0,
            previous_rev: None,
            active_catalog_file: "rev-0.json".to_string(),
            previous_catalog_file: None,
            user_pinned_sources: BTreeMap::new(),
            updated_at_epoch_ms: 0,
            last_error: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PinnedPackLeaseEntry {
    pub pack_id: String,
    pub sha256: String,
    pub pack_dir: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NavigationDiskLease {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    pub run_id: String,
    pub pid: u32,
    pub started_at_epoch_ms: i64,
    pub catalog_rev: u64,
    #[serde(default)]
    pub ota_version: Option<String>,
    #[serde(default)]
    pub pinned_packs: Vec<PinnedPackLeaseEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LeaseSummary {
    pub run_id: String,
    pub pid: u32,
    pub catalog_rev: u64,
    pub started_at_epoch_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogPackSummary {
    pub pack_id: String,
    pub pack_version: String,
    pub sha256: String,
    pub display_name: String,
    pub region: String,
    #[serde(default)]
    pub locale: Option<String>,
    pub scope_kind: String,
    pub source_tier: String,
    pub origin: PackOriginRecord,
    pub enabled: bool,
    pub compatible: bool,
    #[serde(default)]
    pub incompatibility_reason: Option<String>,
    pub installed_at_epoch_ms: i64,
    #[serde(default)]
    pub quest_keys: Vec<String>,
    pub pack_dir: String,
    #[serde(default)]
    pub webdav_synced: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogWinningSource {
    pub priority_tier: String,
    pub pack_id: String,
    pub pack_version: String,
    #[serde(default)]
    pub pack_sha256: Option<String>,
    #[serde(default)]
    pub pack_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogTargetEntry {
    pub quest_key: String,
    pub region: String,
    pub quest_id: i64,
    pub phase: i64,
    pub name: String,
    #[serde(default)]
    pub chapter_or_event_id: Option<String>,
    #[serde(default)]
    pub chapter_or_event_name: Option<String>,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub ap_cost: Option<i64>,
    #[serde(default)]
    pub half_ap_allowed: bool,
    pub runner_kind: String,
    pub status: String,
    pub auto_nav_supported: bool,
    #[serde(default)]
    pub verified_starts: Vec<String>,
    #[serde(default)]
    pub estimated_actions_by_start: BTreeMap<String, u32>,
    pub verification_tier: String,
    #[serde(default)]
    pub local_device_verified_at_epoch_ms: Option<i64>,
    pub winning_source: CatalogWinningSource,
    #[serde(default)]
    pub event_window: Option<serde_json::Value>,
    #[serde(default)]
    pub has_conflict: bool,
    #[serde(default)]
    pub alternative_pack_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogConflictItem {
    pub quest_key: String,
    pub winning_pack_id: String,
    pub candidate_pack_ids: Vec<String>,
    #[serde(default)]
    pub user_pinned_pack_id: Option<String>,
    #[serde(default)]
    pub requires_user_choice: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogCoverageSummary {
    pub total_entries: usize,
    pub ready_to_locate_count: usize,
    pub partial_start_only_count: usize,
    pub local_device_verified_count: usize,
    pub author_reported_device_count: usize,
    pub rules_replayed_count: usize,
    pub expired_count: usize,
    pub conflict_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NavigationCatalogSnapshot {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    pub catalog_rev: u64,
    pub generated_at_epoch_ms: i64,
    pub host_capability_version: u32,
    #[serde(default)]
    pub ota_version: Option<String>,
    #[serde(default)]
    pub previous_catalog_rev: Option<u64>,
    #[serde(default)]
    pub can_rollback: bool,
    #[serde(default)]
    pub active_leases: Vec<LeaseSummary>,
    #[serde(default)]
    pub packs: Vec<CatalogPackSummary>,
    #[serde(default)]
    pub entries: Vec<CatalogTargetEntry>,
    #[serde(default)]
    pub conflicts: Vec<CatalogConflictItem>,
    #[serde(default)]
    pub coverage_summary: CatalogCoverageSummary,
}

impl NavigationCatalogSnapshot {
    pub fn empty(ota_version: Option<String>) -> Self {
        Self {
            schema_version: 1,
            catalog_rev: 0,
            generated_at_epoch_ms: now_epoch_ms(),
            host_capability_version: HOST_NAV_PACK_CAPABILITY_VERSION,
            ota_version,
            previous_catalog_rev: None,
            can_rollback: false,
            active_leases: Vec::new(),
            packs: Vec::new(),
            entries: Vec::new(),
            conflicts: Vec::new(),
            coverage_summary: CatalogCoverageSummary::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NavValidationIssue {
    pub code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NavCaseSummary {
    pub total: usize,
    pub passed: usize,
    pub failed: usize,
    pub positive_passed: usize,
    pub negative_passed: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NavPackPreviewResult {
    pub valid: bool,
    pub compatible: bool,
    pub installable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pack_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pack_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    pub sha256: String,
    pub byte_length: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope_kind: Option<String>,
    #[serde(default)]
    pub quest_keys: Vec<String>,
    #[serde(default)]
    pub status_by_quest: BTreeMap<String, String>,
    #[serde(default)]
    pub verified_starts_by_quest: BTreeMap<String, Vec<String>>,
    pub verification_tier: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event_window: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub case_summary: Option<NavCaseSummary>,
    #[serde(default)]
    pub errors: Vec<NavValidationIssue>,
    #[serde(default)]
    pub warnings: Vec<String>,
    pub webdav_synced: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NavPackInstallResult {
    /// "installed" | "already_installed" | "rejected"
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pack_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pack_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub message: String,
    #[serde(default)]
    pub errors: Vec<NavValidationIssue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub catalog: Option<NavigationCatalogSnapshot>,
}

/// Compact projection exposed by `agent_console` (§6.2.2) so external agents see the
/// exact same authoritative navigation catalog as the local UI and runtime.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentConsoleNavRouteProjection {
    pub quest_key: String,
    pub region: String,
    pub quest_id: i64,
    pub phase: i64,
    pub name: String,
    pub status: String,
    pub auto_nav_supported: bool,
    pub verified_starts: Vec<String>,
    pub verification_tier: String,
    pub winning_pack_id: String,
    pub expired: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentConsoleNavigationCatalogProjection {
    pub catalog_rev: u64,
    pub ota_version: Option<String>,
    pub generated_at_epoch_ms: i64,
    pub coverage_summary: CatalogCoverageSummary,
    pub routes: Vec<AgentConsoleNavRouteProjection>,
}

pub fn project_catalog_for_agent_console(
    snapshot: &NavigationCatalogSnapshot,
) -> AgentConsoleNavigationCatalogProjection {
    let routes = snapshot
        .entries
        .iter()
        .map(|entry| AgentConsoleNavRouteProjection {
            quest_key: entry.quest_key.clone(),
            region: entry.region.clone(),
            quest_id: entry.quest_id,
            phase: entry.phase,
            name: entry.name.clone(),
            status: entry.status.clone(),
            auto_nav_supported: entry.auto_nav_supported,
            verified_starts: entry.verified_starts.clone(),
            verification_tier: entry.verification_tier.clone(),
            winning_pack_id: entry.winning_source.pack_id.clone(),
            expired: entry.status == "expired",
        })
        .collect();
    AgentConsoleNavigationCatalogProjection {
        catalog_rev: snapshot.catalog_rev,
        ota_version: snapshot.ota_version.clone(),
        generated_at_epoch_ms: snapshot.generated_at_epoch_ms,
        coverage_summary: snapshot.coverage_summary.clone(),
        routes,
    }
}

#[cfg(test)]
mod migration_tests {
    use super::*;

    #[test]
    fn migrates_legacy_navigation_ota_safely_without_deleting_legacy_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let app_data = tmp.path();
        let legacy = app_data.join("navigation-ota");
        let legacy_ver = legacy.join("versions").join("2026.10.31-m2");
        fs::create_dir_all(&legacy_ver).unwrap();
        fs::write(legacy_ver.join("manifest.json"), br#"{"schemaVersion":1}"#).unwrap();
        fs::write(
            legacy.join("state.json"),
            br#"{"schemaVersion":1,"activeVersion":"2026.10.31-m2"}"#,
        )
        .unwrap();

        let nav_root = nav_root_from_app_data(app_data);
        assert!(ensure_legacy_ota_migrated(app_data, &nav_root).unwrap());
        assert!(ota_dir(&nav_root).join("state.json").is_file());
        assert!(ota_dir(&nav_root)
            .join("versions/2026.10.31-m2/manifest.json")
            .is_file());
        // Legacy directory remains completely intact
        assert!(legacy.join("state.json").is_file());
        // Idempotent second call returns false
        assert!(!ensure_legacy_ota_migrated(app_data, &nav_root).unwrap());
    }
}
