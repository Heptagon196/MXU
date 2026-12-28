//! Milestone 4 Community UGC Navigation Pack Distribution (§7 P1-10).
//!
//! Supports:
//! - Small single-quest `.fgaanav` (<= 150 KiB) publish/load via GitHub Discussions Base64
//!   `CompressedInline` / `CompressedComments` (`MARKER_NAVIGATION_PACK`)
//! - Larger `.fgaanav` via allowlisted GitHub Release/Attachment URLs with SHA-256 verification
//! - `GithubRepo` (`expectedKind: "navigation_pack_collection"`) `nav-collection-index.json`
//!   inspection, exact `questKey` search, on-demand single `.fgaanav` download, subscription,
//!   incremental ETag/commit/index update check, and unsubscribe
//! - ALL remote `.fgaanav` payloads route through the SINGLE unified `.fgaanav` staging +
//!   cross-platform PNG/ZIP check + Kotlin verification installer (`navigation_packs::catalog`).

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use base64::Engine as _;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::commands::app_config::AppConfigState;
use crate::fgaa_storage::storage_root;
use crate::navigation_packs::catalog::{self, load_registry};
use crate::navigation_packs::kotlin_bridge::{HostKotlinNavBackend, NavRpcBackend};
use crate::navigation_packs::staging::{
    sha256_hex as nav_sha256_hex, stage_nav_pack_bytes, MAX_ARCHIVE_BYTES,
};
use crate::navigation_packs::{
    atomic_write_json, catalog_dir, is_valid_pack_id, is_valid_pack_version, is_valid_quest_key,
    is_valid_region_lower, is_valid_sha256_hex, nav_root_dir, nav_root_from_app_data,
    NavPackInstallResult, PackOriginRecord,
};
use crate::ugc::discussions::{
    load_discussion_service, publish_discussion_service, UgcPublishPayload, UgcPublishResult,
    MAX_INLINE_DISCUSSION_NAV_PACK_BYTES,
};
use crate::ugc::github::{
    get_active_token_for_requests, normalize_relative_subpath, parse_github_repo_url,
    read_global_mxu_proxy, GitHubClient, GitHubEndpoints, GitHubRepoRef, GitTreeBlob,
};

static NAV_SUBS_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
const MAX_COLLECTION_INDEX_BYTES: usize = 2 * 1024 * 1024; // 2 MiB
const MAX_COLLECTION_PACKS: usize = 2000;

fn nav_subs_lock() -> &'static Mutex<()> {
    NAV_SUBS_LOCK.get_or_init(|| Mutex::new(()))
}

fn subscriptions_path(nav_root: &Path) -> PathBuf {
    catalog_dir(nav_root).join("ugc-nav-subscriptions.json")
}

// ============================================================================
// §7.3 `nav-collection-index.json` & Subscription Schemas
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NavCollectionPackEntry {
    pub pack_id: String,
    pub pack_version: String,
    pub display_name: String,
    pub path: String,
    pub sha256: String,
    pub byte_length: u64,
    pub region: String,
    #[serde(default)]
    pub locale: Option<String>,
    pub scope_kind: String,
    #[serde(default = "default_cap_ver")]
    pub min_host_capability_version: u32,
    #[serde(default)]
    pub quest_keys: Vec<String>,
    #[serde(default)]
    pub verified_starts_by_quest: BTreeMap<String, Vec<String>>,
    #[serde(default = "default_verification_tier")]
    pub verification_tier: String,
    #[serde(default)]
    pub event_window: Option<Value>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
}

fn default_cap_ver() -> u32 {
    1
}

fn default_verification_tier() -> String {
    "rules_replayed".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NavCollectionIndex {
    pub schema_version: u32,
    pub kind: String,
    pub collection_id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default = "default_cap_ver")]
    pub min_host_capability_version: u32,
    #[serde(default)]
    pub packs: Vec<NavCollectionPackEntry>,
    #[serde(default)]
    pub by_quest_key: BTreeMap<String, Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NavCollectionInspectResult {
    pub repo_ref: GitHubRepoRef,
    pub resolved_ref: String,
    pub commit_sha: String,
    #[serde(default)]
    pub etag: Option<String>,
    pub index: NavCollectionIndex,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NavCollectionSubscription {
    #[serde(default)]
    pub id: String,
    pub subscription_id: String,
    pub collection_id: String,
    pub name: String,
    #[serde(default)]
    pub repo_url: String,
    pub repo_ref: GitHubRepoRef,
    pub resolved_ref: String,
    #[serde(default)]
    pub commit_sha: Option<String>,
    #[serde(default)]
    pub last_commit_sha: Option<String>,
    #[serde(default)]
    pub etag: Option<String>,
    #[serde(default)]
    pub last_checked_at: Option<String>,
    pub subscribed_at: String,
    pub pack_count: usize,
    #[serde(default)]
    pub quest_keys: Vec<String>,
    #[serde(default)]
    pub installed_pack_ids: Vec<String>,
    #[serde(default)]
    pub cached_index: Option<NavCollectionIndex>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedNavSubscriptions {
    #[serde(default = "default_cap_ver")]
    schema_version: u32,
    #[serde(default)]
    subscriptions: Vec<NavCollectionSubscription>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NavCollectionPackUpdateItem {
    pub pack_id: String,
    pub pack_version: String,
    pub sha256: String,
    pub installed_sha256: Option<String>,
    pub quest_keys: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NavCollectionUpdateCheckResult {
    pub subscription_id: String,
    pub collection_id: String,
    pub name: String,
    pub has_updates: bool,
    pub not_modified: bool,
    pub commit_sha: String,
    pub checked_at: String,
    pub updated_installed_packs: Vec<NavCollectionPackUpdateItem>,
    pub new_available_packs: Vec<NavCollectionPackEntry>,
    pub updated_packs: Vec<NavCollectionPackEntry>,
    pub added_packs: Vec<NavCollectionPackEntry>,
    pub removed_pack_ids: Vec<String>,
}

// ============================================================================
// Index Parsing & Security Validation
// ============================================================================

pub fn parse_and_validate_nav_collection_index(raw: &[u8]) -> Result<NavCollectionIndex, String> {
    if raw.len() > MAX_COLLECTION_INDEX_BYTES {
        return Err(format!(
            "UGC_NAV_INDEX_TOO_LARGE: nav-collection-index.json exceeds {} bytes",
            MAX_COLLECTION_INDEX_BYTES
        ));
    }
    let mut index: NavCollectionIndex = serde_json::from_slice(raw)
        .map_err(|e| format!("UGC_NAV_INDEX_INVALID: Failed parsing nav-collection-index.json: {e}"))?;
    if index.schema_version != 1 {
        return Err(format!(
            "UGC_NAV_INDEX_VERSION: Unsupported schemaVersion {}",
            index.schema_version
        ));
    }
    if index.kind != "fgaa.navigationPackCollectionIndex" {
        return Err(format!(
            "UGC_NAV_INDEX_KIND: Expected kind 'fgaa.navigationPackCollectionIndex', got '{}'",
            index.kind
        ));
    }
    if index.collection_id.trim().is_empty() || index.collection_id.len() > 80 {
        return Err("UGC_NAV_INDEX_INVALID: Invalid collectionId".into());
    }
    if index.packs.len() > MAX_COLLECTION_PACKS {
        return Err(format!(
            "UGC_NAV_INDEX_TOO_MANY_PACKS: Collection exceeds {MAX_COLLECTION_PACKS} packs"
        ));
    }

    let mut rebuilt_by_quest: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut seen_pack_ids = std::collections::HashSet::new();

    for pack in &mut index.packs {
        if !is_valid_pack_id(&pack.pack_id) {
            return Err(format!(
                "UGC_NAV_INDEX_INVALID: Invalid packId '{}'",
                pack.pack_id
            ));
        }
        if !seen_pack_ids.insert(pack.pack_id.clone()) {
            return Err(format!(
                "UGC_NAV_INDEX_DUPLICATE: Duplicate packId '{}' in index",
                pack.pack_id
            ));
        }
        if !is_valid_pack_version(&pack.pack_version) {
            return Err(format!(
                "UGC_NAV_INDEX_INVALID: Invalid packVersion '{}'",
                pack.pack_version
            ));
        }
        let safe_path = normalize_relative_subpath(&pack.path)?;
        if safe_path.is_empty() || !safe_path.ends_with(".fgaanav") {
            return Err(format!(
                "UGC_NAV_INDEX_UNSAFE_PATH: Pack path '{}' must be a safe relative .fgaanav path",
                pack.path
            ));
        }
        pack.path = safe_path;

        if !is_valid_sha256_hex(&pack.sha256) {
            return Err(format!(
                "UGC_NAV_INDEX_INVALID: Invalid sha256 for pack '{}'",
                pack.pack_id
            ));
        }
        if pack.byte_length == 0 || pack.byte_length > MAX_ARCHIVE_BYTES as u64 {
            return Err(format!(
                "UGC_NAV_INDEX_TOO_LARGE: Pack '{}' byteLength {} exceeds 16 MiB cap",
                pack.pack_id, pack.byte_length
            ));
        }
        if !is_valid_region_lower(&pack.region) {
            return Err(format!(
                "UGC_NAV_INDEX_INVALID: Invalid region '{}' for pack '{}'",
                pack.region, pack.pack_id
            ));
        }
        for qk in &pack.quest_keys {
            if !is_valid_quest_key(qk) {
                return Err(format!(
                    "UGC_NAV_INDEX_INVALID: Invalid questKey '{qk}' in pack '{}'",
                    pack.pack_id
                ));
            }
            let list = rebuilt_by_quest.entry(qk.clone()).or_default();
            if !list.contains(&pack.pack_id) {
                list.push(pack.pack_id.clone());
            }
        }
    }

    if index.by_quest_key.is_empty() {
        index.by_quest_key = rebuilt_by_quest;
    } else {
        // Validate declared quest keys in `byQuestKey` reference existing packIds.
        for (qk, pids) in &index.by_quest_key {
            if !is_valid_quest_key(qk) {
                return Err(format!(
                    "UGC_NAV_INDEX_INVALID: Invalid questKey '{qk}' in byQuestKey"
                ));
            }
            for pid in pids {
                if !seen_pack_ids.contains(pid) {
                    return Err(format!(
                        "UGC_NAV_INDEX_BROKEN_REF: byQuestKey['{qk}'] references unknown packId '{pid}'"
                    ));
                }
            }
        }
    }

    Ok(index)
}

/// Inspects `nav-collection-index.json` inside an already-fetched GitHub subtree (called by `ugc/collections.rs`).
pub async fn inspect_nav_collection_in_blobs(
    client: &GitHubClient,
    repo_ref: &GitHubRepoRef,
    commit_sha: &str,
    blobs: &[GitTreeBlob],
    token: Option<&str>,
) -> Result<NavCollectionIndex, String> {
    let has_index = blobs
        .iter()
        .any(|b| b.path == "nav-collection-index.json");
    if !has_index {
        return Err(
            "UGC_NAV_INDEX_MISSING: Repository/subpath does not contain nav-collection-index.json"
                .into(),
        );
    }
    let full_path = join_repo_path(&repo_ref.subpath, "nav-collection-index.json");
    let raw = client
        .fetch_raw_file_bytes_limited(
            &repo_ref.owner,
            &repo_ref.repo,
            commit_sha,
            &full_path,
            token,
            MAX_COLLECTION_INDEX_BYTES,
            None,
        )
        .await?;
    parse_and_validate_nav_collection_index(&raw)
}

fn join_repo_path(subpath: &str, rel_path: &str) -> String {
    if subpath.is_empty() {
        rel_path.to_string()
    } else {
        format!("{subpath}/{rel_path}")
    }
}

// ============================================================================
// Discussions Navigation Pack Publish & Install (§7.1 & §7.2)
// ============================================================================

/// Publishes a local verified `.fgaanav` pack (<= 150 KiB) to a GitHub Discussions source
/// using `MARKER_NAVIGATION_PACK` and the locked `fgaa.navigationPackPayload` envelope.
#[allow(clippy::too_many_arguments)]
pub async fn publish_nav_pack_file_to_discussion_service(
    storage_root_path: &Path,
    nav_root: &Path,
    backend: &dyn NavRpcBackend,
    source_id: &str,
    title: &str,
    introduction: &str,
    file_path: &Path,
    tags: Vec<String>,
    inherited_proxy: Option<String>,
    endpoints: GitHubEndpoints,
) -> Result<UgcPublishResult, String> {
    let bytes = fs::read(file_path)
        .map_err(|e| format!("UGC_NAV_READ_ERROR: Cannot read .fgaanav file: {e}"))?;
    if bytes.len() > MAX_INLINE_DISCUSSION_NAV_PACK_BYTES {
        return Err(format!(
            "UGC_NAV_PACK_TOO_LARGE_FOR_DISCUSSION: Pack size {} exceeds 150 KiB ({} bytes) Discussion limit; publish via GitHub Release Attachment or GithubRepo nav-collection-index.json instead",
            bytes.len(),
            MAX_INLINE_DISCUSSION_NAV_PACK_BYTES
        ));
    }

    // Validate through the exact same local staging + Kotlin validator before publishing!
    let preview = catalog::preview_pack_bytes(nav_root, backend, &bytes)?;
    if !preview.valid || !preview.installable {
        let first_err = preview
            .errors
            .first()
            .map(|e| format!("{}: {}", e.code, e.message))
            .unwrap_or_else(|| "Pack is not valid/installable".into());
        return Err(format!(
            "UGC_NAV_PUBLISH_VALIDATION_FAILED: Refusing to publish invalid pack ({first_err})"
        ));
    }

    let staged = stage_nav_pack_bytes(&bytes, None)
        .map_err(|errs| format!("UGC_NAV_STAGE_FAILED: {}", errs[0].message))?;

    let meta = json!({
        "schemaVersion": 1,
        "kind": "fgaa.navigationPack",
        "packId": staged.pack_id,
        "packVersion": staged.pack_version,
        "packSha256": staged.sha256,
        "byteLength": staged.byte_length,
        "region": staged.region,
        "locale": staged.locale,
        "scopeKind": staged.scope_kind,
        "minHostCapabilityVersion": staged.min_host_capability_version,
        "questKeys": preview.quest_keys,
        "verifiedStartsByQuest": preview.verified_starts_by_quest,
        "verificationTier": preview.verification_tier,
        "eventWindow": staged.event_window,
        "tags": tags,
    });

    let pack_b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    let data_envelope = json!({
        "schemaVersion": 1,
        "kind": "fgaa.navigationPackPayload",
        "encoding": "base64",
        "packSha256": staged.sha256,
        "byteLength": bytes.len(),
        "packBase64": pack_b64,
    });

    let payload = UgcPublishPayload {
        marker: "navigation_pack".into(),
        meta,
        data: Some(data_envelope),
        repo_ref: None,
        expected_repo_kind: None,
    };

    publish_discussion_service(
        storage_root_path,
        source_id,
        "navigation",
        title,
        introduction,
        &payload,
        inherited_proxy,
        endpoints,
    )
    .await
}

/// Loads a `navigation_pack` Discussion (inline/compressed/comments OR allowlisted GitHub
/// Release/Attachment URL), verifies SHA-256 against `meta.packSha256`, and installs it
/// through the SINGLE unified `.fgaanav` staging + Kotlin verification installer.
#[allow(clippy::too_many_arguments)]
pub async fn install_nav_pack_from_discussion_service(
    storage_root_path: &Path,
    nav_root: &Path,
    backend: &dyn NavRpcBackend,
    source_id: &str,
    discussion_number: Option<u64>,
    discussion_id: Option<&str>,
    inherited_proxy: Option<String>,
    endpoints: GitHubEndpoints,
    app: Option<&tauri::AppHandle>,
) -> Result<NavPackInstallResult, String> {
    let disc_id = discussion_id.unwrap_or("");
    let loaded = load_discussion_service(
        storage_root_path,
        source_id,
        "navigation",
        disc_id,
        discussion_number,
        inherited_proxy,
        endpoints,
    )
    .await?;

    if loaded.marker != "navigation_pack" {
        return Err(format!(
            "UGC_NAV_WRONG_MARKER: Discussion #{} is marker '{}', expected 'navigation_pack'",
            loaded.number, loaded.marker
        ));
    }

    let payload = loaded.payload.as_ref().ok_or_else(|| {
        "UGC_NAV_MISSING_PAYLOAD: Discussion is a repository reference (subscribe/inspect via collection commands)".to_string()
    })?;
    let archive_bytes = extract_verified_nav_pack_bytes_from_envelope(payload, Some(&loaded.meta))?;

    let origin = PackOriginRecord {
        kind: "ugc_discussion".into(),
        r#ref: format!("{source_id}#{}", loaded.number),
        url: Some(loaded.url),
        subscription_id: None,
    };

    catalog::install_pack_bytes(
        nav_root,
        backend,
        &archive_bytes,
        origin,
        "community",
        true,
        app,
    )
}

/// Validates and decodes the locked §7.2 `fgaa.navigationPackPayload` JSON envelope.
pub fn extract_verified_nav_pack_bytes_from_envelope(
    payload: &Value,
    meta: Option<&Value>,
) -> Result<Vec<u8>, String> {
    let obj = payload
        .as_object()
        .ok_or_else(|| "UGC_NAV_INVALID_ENVELOPE: Payload must be a JSON object".to_string())?;
    if obj.get("schemaVersion").and_then(|v| v.as_u64()) != Some(1) {
        return Err("UGC_NAV_INVALID_ENVELOPE: Unsupported schemaVersion".into());
    }
    if obj.get("kind").and_then(|v| v.as_str()) != Some("fgaa.navigationPackPayload") {
        return Err("UGC_NAV_INVALID_ENVELOPE: Unexpected payload kind".into());
    }
    if obj.get("encoding").and_then(|v| v.as_str()) != Some("base64") {
        return Err("UGC_NAV_INVALID_ENVELOPE: Unsupported encoding".into());
    }
    let declared_sha = obj
        .get("packSha256")
        .and_then(|v| v.as_str())
        .filter(|s| is_valid_sha256_hex(s))
        .ok_or_else(|| "UGC_NAV_INVALID_ENVELOPE: Invalid or missing packSha256".to_string())?;
    let declared_len = obj
        .get("byteLength")
        .and_then(|v| v.as_u64())
        .ok_or_else(|| "UGC_NAV_INVALID_ENVELOPE: Missing byteLength".to_string())?;
    if declared_len == 0 || declared_len > MAX_ARCHIVE_BYTES as u64 {
        return Err(format!(
            "UGC_NAV_PAYLOAD_TOO_LARGE: byteLength {declared_len} exceeds 16 MiB cap"
        ));
    }
    let b64 = obj
        .get("packBase64")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "UGC_NAV_INVALID_ENVELOPE: Missing packBase64".to_string())?;
    let compact: String = b64.chars().filter(|c| !c.is_whitespace()).collect();
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(&compact)
        .map_err(|e| format!("UGC_NAV_BASE64_ERROR: {e}"))?;

    if decoded.len() as u64 != declared_len {
        return Err(format!(
            "UGC_NAV_LENGTH_MISMATCH: Decoded {} bytes != declared {declared_len}",
            decoded.len()
        ));
    }
    let actual_sha = nav_sha256_hex(&decoded);
    if !actual_sha.eq_ignore_ascii_case(declared_sha) {
        return Err(format!(
            "UGC_CHECKSUM_MISMATCH: Decoded .fgaanav SHA-256 mismatch (expected {declared_sha}, actual {actual_sha})"
        ));
    }
    if let Some(meta_sha) = meta
        .and_then(|m| m.get("packSha256"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
    {
        if !actual_sha.eq_ignore_ascii_case(meta_sha) {
            return Err(format!(
                "UGC_CHECKSUM_MISMATCH: Payload SHA-256 ({actual_sha}) != FGAA-META packSha256 ({meta_sha})"
            ));
        }
    }
    Ok(decoded)
}

// ============================================================================
// GitHubRepo `nav-collection-index.json` Inspect, On-Demand Fetch & Subscriptions
// ============================================================================

pub async fn inspect_nav_collection_repo_service(
    storage_root_path: &Path,
    repo_url: &str,
    inherited_proxy: Option<String>,
    endpoints: GitHubEndpoints,
) -> Result<NavCollectionInspectResult, String> {
    let parsed_ref = parse_github_repo_url(repo_url)?;
    let client = GitHubClient::from_root(storage_root_path, inherited_proxy, endpoints)?;
    let token = get_active_token_for_requests(storage_root_path)?;
    let (resolved_repo_ref, resolved_ref) = client
        .resolve_repo_ref_with_branch_disambiguation(&parsed_ref, token.as_deref())
        .await?;
    let head = client
        .fetch_commit_head(
            &resolved_repo_ref.owner,
            &resolved_repo_ref.repo,
            &resolved_ref,
            None,
            token.as_deref(),
        )
        .await?;
    let commit_sha = head
        .commit_sha
        .ok_or_else(|| "UGC_API_PARSE_ERROR: Missing commit sha".to_string())?;
    let full_index_path = join_repo_path(&resolved_repo_ref.subpath, "nav-collection-index.json");
    let raw = client
        .fetch_raw_file_bytes_limited(
            &resolved_repo_ref.owner,
            &resolved_repo_ref.repo,
            &commit_sha,
            &full_index_path,
            token.as_deref(),
            MAX_COLLECTION_INDEX_BYTES,
            None,
        )
        .await?;
    let index = parse_and_validate_nav_collection_index(&raw)?;
    Ok(NavCollectionInspectResult {
        repo_ref: resolved_repo_ref,
        resolved_ref,
        commit_sha,
        etag: head.etag,
        index,
    })
}

/// On-demand download & verified install of ONE single `.fgaanav` pack from a GitHub repo collection
/// (does NOT download any other packs in the repo!).
#[allow(clippy::too_many_arguments)]
pub async fn install_nav_pack_from_collection_service(
    storage_root_path: &Path,
    nav_root: &Path,
    backend: &dyn NavRpcBackend,
    repo_url: &str,
    pack_id: &str,
    subscription_id: Option<String>,
    inherited_proxy: Option<String>,
    endpoints: GitHubEndpoints,
    app: Option<&tauri::AppHandle>,
) -> Result<NavPackInstallResult, String> {
    if !is_valid_pack_id(pack_id) {
        return Err(format!("UGC_NAV_INVALID_PACK_ID: '{pack_id}'"));
    }
    let inspected = inspect_nav_collection_repo_service(
        storage_root_path,
        repo_url,
        inherited_proxy.clone(),
        endpoints.clone(),
    )
    .await?;

    let entry = inspected
        .index
        .packs
        .iter()
        .find(|p| p.pack_id == pack_id)
        .ok_or_else(|| {
            format!(
                "UGC_NAV_PACK_NOT_IN_INDEX: Pack '{pack_id}' not found in nav-collection-index.json"
            )
        })?;

    let client = GitHubClient::from_root(storage_root_path, inherited_proxy, endpoints)?;
    let token = get_active_token_for_requests(storage_root_path)?;
    let full_pack_path = join_repo_path(&inspected.repo_ref.subpath, &entry.path);
    let raw_pack = client
        .fetch_raw_file_bytes_limited(
            &inspected.repo_ref.owner,
            &inspected.repo_ref.repo,
            &inspected.commit_sha,
            &full_pack_path,
            token.as_deref(),
            MAX_ARCHIVE_BYTES,
            None,
        )
        .await?;

    let actual_sha = nav_sha256_hex(&raw_pack);
    if !actual_sha.eq_ignore_ascii_case(&entry.sha256) {
        return Err(format!(
            "UGC_CHECKSUM_MISMATCH: Downloaded '{}' SHA-256 mismatch (expected {}, actual {actual_sha})",
            entry.path, entry.sha256
        ));
    }

    let origin = PackOriginRecord {
        kind: "ugc_collection".into(),
        r#ref: format!("{}/{}", inspected.index.collection_id, entry.pack_id),
        url: Some(inspected.repo_ref.canonical_url),
        subscription_id,
    };

    catalog::install_pack_bytes(
        nav_root,
        backend,
        &raw_pack,
        origin,
        "community",
        true,
        app,
    )
}

fn load_subscriptions_unlocked(nav_root: &Path) -> PersistedNavSubscriptions {
    fs::read_to_string(subscriptions_path(nav_root))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_subscriptions_unlocked(
    nav_root: &Path,
    doc: &PersistedNavSubscriptions,
) -> Result<(), String> {
    atomic_write_json(&subscriptions_path(nav_root), doc)
}

pub fn list_nav_collection_subscriptions(nav_root: &Path) -> Vec<NavCollectionSubscription> {
    let installed_ids: std::collections::HashSet<String> = load_registry(nav_root)
        .packs
        .into_iter()
        .filter(|p| p.enabled)
        .map(|p| p.pack_id)
        .collect();
    let _guard = nav_subs_lock().lock().unwrap_or_else(|e| e.into_inner());
    load_subscriptions_unlocked(nav_root)
        .subscriptions
        .into_iter()
        .map(|mut s| {
            if s.id.is_empty() {
                s.id = s.subscription_id.clone();
            }
            if s.repo_url.is_empty() {
                s.repo_url = s.repo_ref.canonical_url.clone();
            }
            if s.commit_sha.is_none() {
                s.commit_sha = s.last_commit_sha.clone();
            }
            s.installed_pack_ids = s
                .cached_index
                .as_ref()
                .map(|idx| {
                    idx.packs
                        .iter()
                        .filter(|p| installed_ids.contains(&p.pack_id))
                        .map(|p| p.pack_id.clone())
                        .collect()
                })
                .unwrap_or_default();
            s
        })
        .collect()
}

pub fn unsubscribe_nav_collection(nav_root: &Path, subscription_id: &str) -> Result<bool, String> {
    let _guard = nav_subs_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut doc = load_subscriptions_unlocked(nav_root);
    let before = doc.subscriptions.len();
    doc.subscriptions
        .retain(|s| s.subscription_id != subscription_id);
    if doc.subscriptions.len() == before {
        return Ok(false);
    }
    save_subscriptions_unlocked(nav_root, &doc)?;
    Ok(true)
}

pub async fn subscribe_nav_collection_service(
    storage_root_path: &Path,
    nav_root: &Path,
    repo_url: &str,
    custom_name: Option<String>,
    inherited_proxy: Option<String>,
    endpoints: GitHubEndpoints,
) -> Result<NavCollectionSubscription, String> {
    let inspected =
        inspect_nav_collection_repo_service(storage_root_path, repo_url, inherited_proxy, endpoints)
            .await?;

    let now = Utc::now().to_rfc3339();
    let quest_keys: Vec<String> = inspected.index.by_quest_key.keys().cloned().collect();
    let sub_name = custom_name
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| inspected.index.name.clone());

    let _guard = nav_subs_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut doc = load_subscriptions_unlocked(nav_root);

    // Upsert by canonical URL if already subscribed
    if let Some(existing) = doc
        .subscriptions
        .iter_mut()
        .find(|s| s.repo_ref.canonical_url == inspected.repo_ref.canonical_url)
    {
        existing.id = existing.subscription_id.clone();
        existing.name = sub_name;
        existing.collection_id = inspected.index.collection_id.clone();
        existing.repo_url = inspected.repo_ref.canonical_url.clone();
        existing.resolved_ref = inspected.resolved_ref;
        existing.commit_sha = Some(inspected.commit_sha.clone());
        existing.last_commit_sha = Some(inspected.commit_sha);
        existing.etag = inspected.etag;
        existing.last_checked_at = Some(now);
        existing.pack_count = inspected.index.packs.len();
        existing.quest_keys = quest_keys;
        existing.cached_index = Some(inspected.index);
        let cloned = existing.clone();
        save_subscriptions_unlocked(nav_root, &doc)?;
        return Ok(cloned);
    }

    let sub_id = format!("navsub-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    let sub = NavCollectionSubscription {
        id: sub_id.clone(),
        subscription_id: sub_id,
        collection_id: inspected.index.collection_id.clone(),
        name: sub_name,
        repo_url: inspected.repo_ref.canonical_url.clone(),
        repo_ref: inspected.repo_ref,
        resolved_ref: inspected.resolved_ref,
        commit_sha: Some(inspected.commit_sha.clone()),
        last_commit_sha: Some(inspected.commit_sha),
        etag: inspected.etag,
        last_checked_at: Some(now.clone()),
        subscribed_at: now,
        pack_count: inspected.index.packs.len(),
        quest_keys,
        installed_pack_ids: Vec::new(),
        cached_index: Some(inspected.index),
    };
    doc.subscriptions.push(sub.clone());
    save_subscriptions_unlocked(nav_root, &doc)?;
    Ok(sub)
}

pub async fn check_nav_collection_updates_service(
    storage_root_path: &Path,
    nav_root: &Path,
    subscription_id: Option<&str>,
    inherited_proxy: Option<String>,
    endpoints: GitHubEndpoints,
) -> Result<Vec<NavCollectionUpdateCheckResult>, String> {
    let subs: Vec<NavCollectionSubscription> = {
        let _guard = nav_subs_lock().lock().unwrap_or_else(|e| e.into_inner());
        let doc = load_subscriptions_unlocked(nav_root);
        match subscription_id.map(str::trim).filter(|s| !s.is_empty()) {
            Some(target_id) => doc
                .subscriptions
                .into_iter()
                .filter(|s| s.subscription_id == target_id)
                .collect(),
            None => doc.subscriptions,
        }
    };

    let installed_by_pack_id: HashMap<String, String> = load_registry(nav_root)
        .packs
        .into_iter()
        .filter(|p| p.enabled)
        .map(|p| (p.pack_id, p.sha256))
        .collect();

    let client = GitHubClient::from_root(storage_root_path, inherited_proxy, endpoints)?;
    let token = get_active_token_for_requests(storage_root_path)?;
    let checked_at = Utc::now().to_rfc3339();
    let mut results = Vec::new();
    let mut updates_to_persist: Vec<(String, String, Option<String>, NavCollectionIndex)> =
        Vec::new();

    for sub in subs {
        let head = client
            .fetch_commit_head(
                &sub.repo_ref.owner,
                &sub.repo_ref.repo,
                &sub.resolved_ref,
                sub.etag.as_deref(),
                token.as_deref(),
            )
            .await?;

        if head.not_modified
            || head
                .commit_sha
                .as_deref()
                .is_some_and(|sha| sub.last_commit_sha.as_deref() == Some(sha))
        {
            results.push(NavCollectionUpdateCheckResult {
                subscription_id: sub.subscription_id,
                collection_id: sub.collection_id,
                name: sub.name,
                has_updates: false,
                not_modified: true,
                commit_sha: head
                    .commit_sha
                    .or(sub.last_commit_sha)
                    .unwrap_or_default(),
                checked_at: checked_at.clone(),
                updated_installed_packs: vec![],
                new_available_packs: vec![],
                updated_packs: vec![],
                added_packs: vec![],
                removed_pack_ids: vec![],
            });
            continue;
        }

        let commit_sha = head
            .commit_sha
            .ok_or_else(|| "UGC_API_PARSE_ERROR: Missing commit sha".to_string())?;
        let full_index_path = join_repo_path(&sub.repo_ref.subpath, "nav-collection-index.json");
        let raw = client
            .fetch_raw_file_bytes_limited(
                &sub.repo_ref.owner,
                &sub.repo_ref.repo,
                &commit_sha,
                &full_index_path,
                token.as_deref(),
                MAX_COLLECTION_INDEX_BYTES,
                None,
            )
            .await?;
        let new_index = parse_and_validate_nav_collection_index(&raw)?;

        let old_pack_ids: std::collections::HashSet<String> = sub
            .cached_index
            .as_ref()
            .map(|idx| idx.packs.iter().map(|p| p.pack_id.clone()).collect())
            .unwrap_or_default();
        let new_pack_ids: std::collections::HashSet<String> =
            new_index.packs.iter().map(|p| p.pack_id.clone()).collect();

        let mut updated_installed = Vec::new();
        let mut updated_pack_entries = Vec::new();
        let mut new_available = Vec::new();
        for p in &new_index.packs {
            if let Some(installed_sha) = installed_by_pack_id.get(&p.pack_id) {
                if !installed_sha.eq_ignore_ascii_case(&p.sha256) {
                    updated_installed.push(NavCollectionPackUpdateItem {
                        pack_id: p.pack_id.clone(),
                        pack_version: p.pack_version.clone(),
                        sha256: p.sha256.clone(),
                        installed_sha256: Some(installed_sha.clone()),
                        quest_keys: p.quest_keys.clone(),
                    });
                    updated_pack_entries.push(p.clone());
                }
            } else if !old_pack_ids.contains(&p.pack_id) {
                new_available.push(p.clone());
            }
        }
        let removed_pack_ids: Vec<String> = old_pack_ids
            .difference(&new_pack_ids)
            .cloned()
            .collect();

        let has_updates = !updated_installed.is_empty()
            || !new_available.is_empty()
            || !removed_pack_ids.is_empty();
        updates_to_persist.push((
            sub.subscription_id.clone(),
            commit_sha.clone(),
            head.etag.clone(),
            new_index,
        ));
        results.push(NavCollectionUpdateCheckResult {
            subscription_id: sub.subscription_id,
            collection_id: sub.collection_id,
            name: sub.name,
            has_updates,
            not_modified: false,
            commit_sha,
            checked_at: checked_at.clone(),
            updated_installed_packs: updated_installed,
            added_packs: new_available.clone(),
            new_available_packs: new_available,
            updated_packs: updated_pack_entries,
            removed_pack_ids,
        });
    }

    if !updates_to_persist.is_empty() {
        let _guard = nav_subs_lock().lock().unwrap_or_else(|e| e.into_inner());
        let mut doc = load_subscriptions_unlocked(nav_root);
        for (sid, sha, etag, idx) in updates_to_persist {
            if let Some(sub) = doc
                .subscriptions
                .iter_mut()
                .find(|s| s.subscription_id == sid)
            {
                sub.commit_sha = Some(sha.clone());
                sub.last_commit_sha = Some(sha);
                sub.etag = etag;
                sub.last_checked_at = Some(checked_at.clone());
                sub.pack_count = idx.packs.len();
                sub.quest_keys = idx.by_quest_key.keys().cloned().collect();
                sub.cached_index = Some(idx);
            }
        }
        save_subscriptions_unlocked(nav_root, &doc)?;
    }

    Ok(results)
}

// ============================================================================
// Tauri Commands (§6.3)
// ============================================================================

#[tauri::command]
pub async fn ugc_nav_pack_install_from_discussion(
    app: tauri::AppHandle,
    app_config: tauri::State<'_, Arc<AppConfigState>>,
    source_id: String,
    discussion_number: Option<u64>,
    discussion_id: Option<String>,
) -> Result<NavPackInstallResult, String> {
    let inherited = read_global_mxu_proxy(Some(&app_config));
    let (s_root, n_root) = tauri::async_runtime::spawn_blocking(|| {
        let s = storage_root()?;
        let n = nav_root_from_app_data(&s);
        Ok::<_, String>((s, n))
    })
    .await
    .map_err(|e| e.to_string())??;

    install_nav_pack_from_discussion_service(
        &s_root,
        &n_root,
        &HostKotlinNavBackend,
        &source_id,
        discussion_number,
        discussion_id.as_deref(),
        inherited,
        GitHubEndpoints::default(),
        Some(&app),
    )
    .await
}

#[tauri::command]
pub async fn ugc_nav_pack_publish_file(
    app_config: tauri::State<'_, Arc<AppConfigState>>,
    source_id: String,
    title: String,
    introduction: String,
    file_path: String,
    tags: Option<Vec<String>>,
) -> Result<UgcPublishResult, String> {
    let inherited = read_global_mxu_proxy(Some(&app_config));
    let (s_root, n_root) = tauri::async_runtime::spawn_blocking(|| {
        let s = storage_root()?;
        let n = nav_root_from_app_data(&s);
        Ok::<_, String>((s, n))
    })
    .await
    .map_err(|e| e.to_string())??;

    publish_nav_pack_file_to_discussion_service(
        &s_root,
        &n_root,
        &HostKotlinNavBackend,
        &source_id,
        &title,
        &introduction,
        &PathBuf::from(file_path),
        tags.unwrap_or_default(),
        inherited,
        GitHubEndpoints::default(),
    )
    .await
}

#[tauri::command]
pub async fn ugc_nav_collection_inspect(
    app_config: tauri::State<'_, Arc<AppConfigState>>,
    repo_url: String,
) -> Result<NavCollectionInspectResult, String> {
    let inherited = read_global_mxu_proxy(Some(&app_config));
    let s_root = tauri::async_runtime::spawn_blocking(storage_root)
        .await
        .map_err(|e| e.to_string())??;
    inspect_nav_collection_repo_service(&s_root, &repo_url, inherited, GitHubEndpoints::default())
        .await
}

#[tauri::command]
pub async fn ugc_nav_collection_install_pack(
    app: tauri::AppHandle,
    app_config: tauri::State<'_, Arc<AppConfigState>>,
    repo_url: String,
    pack_id: String,
) -> Result<NavPackInstallResult, String> {
    let inherited = read_global_mxu_proxy(Some(&app_config));
    let (s_root, n_root) = tauri::async_runtime::spawn_blocking(|| {
        let s = storage_root()?;
        let n = nav_root_from_app_data(&s);
        Ok::<_, String>((s, n))
    })
    .await
    .map_err(|e| e.to_string())??;

    install_nav_pack_from_collection_service(
        &s_root,
        &n_root,
        &HostKotlinNavBackend,
        &repo_url,
        &pack_id,
        None,
        inherited,
        GitHubEndpoints::default(),
        Some(&app),
    )
    .await
}

#[tauri::command]
pub async fn ugc_nav_collection_subscribe(
    app_config: tauri::State<'_, Arc<AppConfigState>>,
    repo_url: String,
    name: Option<String>,
) -> Result<NavCollectionSubscription, String> {
    let inherited = read_global_mxu_proxy(Some(&app_config));
    let (s_root, n_root) = tauri::async_runtime::spawn_blocking(|| {
        let s = storage_root()?;
        let n = nav_root_from_app_data(&s);
        Ok::<_, String>((s, n))
    })
    .await
    .map_err(|e| e.to_string())??;

    subscribe_nav_collection_service(
        &s_root,
        &n_root,
        &repo_url,
        name,
        inherited,
        GitHubEndpoints::default(),
    )
    .await
}

#[tauri::command]
pub async fn ugc_nav_collection_list() -> Result<Vec<NavCollectionSubscription>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let root = nav_root_dir()?;
        Ok(list_nav_collection_subscriptions(&root))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn ugc_nav_collection_check_updates(
    app_config: tauri::State<'_, Arc<AppConfigState>>,
    subscription_id: Option<String>,
) -> Result<Vec<NavCollectionUpdateCheckResult>, String> {
    let inherited = read_global_mxu_proxy(Some(&app_config));
    let (s_root, n_root) = tauri::async_runtime::spawn_blocking(|| {
        let s = storage_root()?;
        let n = nav_root_from_app_data(&s);
        Ok::<_, String>((s, n))
    })
    .await
    .map_err(|e| e.to_string())??;

    check_nav_collection_updates_service(
        &s_root,
        &n_root,
        subscription_id.as_deref(),
        inherited,
        GitHubEndpoints::default(),
    )
    .await
}

#[tauri::command]
pub async fn ugc_nav_collection_unsubscribe(subscription_id: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = nav_root_dir()?;
        unsubscribe_nav_collection(&root, &subscription_id)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::navigation_packs::catalog::test_backend::MockKotlinNavBackend;
    use crate::navigation_packs::staging::test_helpers::build_valid_fuyuki_xb_pack_bytes;
    use crate::ugc::github::{write_github_token, UgcSourceConfig};
    use axum::{
        extract::Path as AxumPath,
        http::StatusCode,
        routing::{get, post},
        Json, Router,
    };
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex as StdMutex;

    #[tokio::test]
    async fn ugc_nav_pack_discussion_publish_and_install_and_collection_on_demand_subscribe_update() {
        let tmp = tempfile::tempdir().unwrap();
        let s_root = tmp.path();
        let nav_root = nav_root_from_app_data(s_root);
        let backend = MockKotlinNavBackend;

        // Backward-compat UgcSourceConfig deserialization without navigationCategory
        let legacy_src = json!({
            "id": "legacy",
            "displayName": "Legacy",
            "url": "https://github.com/org/repo",
            "owner": "org",
            "repo": "repo",
            "partyCategory": "配队",
            "skillCategory": "AI 技能"
        });
        let parsed: UgcSourceConfig = serde_json::from_value(legacy_src).unwrap();
        assert_eq!(parsed.navigation_category, "导航适配");

        // Build two versions of CN Fuyuki X-B pack
        let pack_v1 = build_valid_fuyuki_xb_pack_bytes("cn-fuyuki-xb", "1.0.0");
        let sha_v1 = nav_sha256_hex(&pack_v1);
        let pack_v2 = build_valid_fuyuki_xb_pack_bytes("cn-fuyuki-xb", "1.1.0");
        let sha_v2 = nav_sha256_hex(&pack_v2);
        let other_pack = build_valid_fuyuki_xb_pack_bytes("cn-other-unused", "1.0.0");
        let sha_other = nav_sha256_hex(&other_pack);

        let pack_file_v1 = tmp.path().join("cn-fuyuki-xb-1.0.0.fgaanav");
        fs::write(&pack_file_v1, &pack_v1).unwrap();

        // Shared mock GitHub state
        let stored_discussion_body = Arc::new(StdMutex::new(String::new()));
        let current_commit = Arc::new(StdMutex::new("commit-v1".to_string()));
        let unused_pack_hits = Arc::new(AtomicUsize::new(0));

        let idx_v1 = json!({
            "schemaVersion": 1,
            "kind": "fgaa.navigationPackCollectionIndex",
            "collectionId": "community-cn-main-free",
            "name": "国服主线自由本导航合集",
            "updatedAt": "2026-12-26T12:00:00Z",
            "minHostCapabilityVersion": 1,
            "packs": [
                {
                    "packId": "cn-fuyuki-xb",
                    "packVersion": "1.0.0",
                    "displayName": "冬木 X-B",
                    "path": "packs/cn/cn-fuyuki-xb-1.0.0.fgaanav",
                    "sha256": sha_v1,
                    "byteLength": pack_v1.len(),
                    "region": "cn",
                    "scopeKind": "single_quest",
                    "minHostCapabilityVersion": 1,
                    "questKeys": ["CN/93000002/3"],
                    "verifiedStartsByQuest": { "CN/93000002/3": ["quest_list"] },
                    "verificationTier": "rules_replayed"
                },
                {
                    "packId": "cn-other-unused",
                    "packVersion": "1.0.0",
                    "displayName": "其他未请求包",
                    "path": "packs/cn/cn-other-unused-1.0.0.fgaanav",
                    "sha256": sha_other,
                    "byteLength": other_pack.len(),
                    "region": "cn",
                    "scopeKind": "single_quest",
                    "minHostCapabilityVersion": 1,
                    "questKeys": ["CN/93000009/1"],
                    "verifiedStartsByQuest": { "CN/93000009/1": ["quest_list"] },
                    "verificationTier": "rules_replayed"
                }
            ],
            "byQuestKey": {
                "CN/93000002/3": ["cn-fuyuki-xb"],
                "CN/93000009/1": ["cn-other-unused"]
            }
        })
        .to_string();

        let idx_v2 = json!({
            "schemaVersion": 1,
            "kind": "fgaa.navigationPackCollectionIndex",
            "collectionId": "community-cn-main-free",
            "name": "国服主线自由本导航合集",
            "updatedAt": "2026-12-27T12:00:00Z",
            "minHostCapabilityVersion": 1,
            "packs": [
                {
                    "packId": "cn-fuyuki-xb",
                    "packVersion": "1.1.0",
                    "displayName": "冬木 X-B v1.1",
                    "path": "packs/cn/cn-fuyuki-xb-1.1.0.fgaanav",
                    "sha256": sha_v2,
                    "byteLength": pack_v2.len(),
                    "region": "cn",
                    "scopeKind": "single_quest",
                    "minHostCapabilityVersion": 1,
                    "questKeys": ["CN/93000002/3"],
                    "verifiedStartsByQuest": { "CN/93000002/3": ["quest_list"] },
                    "verificationTier": "rules_replayed"
                }
            ],
            "byQuestKey": {
                "CN/93000002/3": ["cn-fuyuki-xb"]
            }
        })
        .to_string();

        let body_for_gql = stored_discussion_body.clone();
        let commit_for_api = current_commit.clone();
        let pack_v1_clone = pack_v1.clone();
        let pack_v2_clone = pack_v2.clone();
        let other_clone = other_pack.clone();
        let unused_hits_clone = unused_pack_hits.clone();

        let app = Router::new()
            .route(
                "/api/graphql",
                post(move |Json(req): Json<Value>| {
                    let body_store = body_for_gql.clone();
                    async move {
                        let q = req["query"].as_str().unwrap_or("");
                        if q.contains("discussionCategories") {
                            Json(json!({
                                "data": {
                                    "repository": {
                                        "id": "R_1",
                                        "discussionCategories": {
                                            "nodes": [
                                                { "id": "C_NAV", "name": "导航适配", "slug": "navigation" }
                                            ]
                                        }
                                    }
                                }
                            }))
                        } else if q.contains("createDiscussion") {
                            let body = req["variables"]["body"].as_str().unwrap_or("").to_string();
                            *body_store.lock().unwrap() = body;
                            Json(json!({
                                "data": {
                                    "createDiscussion": {
                                        "discussion": {
                                            "id": "D_101",
                                            "number": 101,
                                            "url": "https://github.com/Heptagon196/FGAA/discussions/101"
                                        }
                                    }
                                }
                            }))
                        } else if q.contains("discussion(number:") {
                            let body = body_store.lock().unwrap().clone();
                            Json(json!({
                                "data": {
                                    "repository": {
                                        "discussion": {
                                            "id": "D_101",
                                            "number": 101,
                                            "title": "[导航][CN] 冬木 X-B",
                                            "url": "https://github.com/Heptagon196/FGAA/discussions/101",
                                            "body": body,
                                            "createdAt": "2026-12-26T12:00:00Z",
                                            "updatedAt": "2026-12-26T12:00:00Z",
                                            "author": { "login": "tester" },
                                            "comments": { "nodes": [] }
                                        }
                                    }
                                }
                            }))
                        } else {
                            Json(json!({ "data": {} }))
                        }
                    }
                }),
            )
            .route(
                "/api/repos/:owner/:repo",
                get(|| async { Json(json!({ "default_branch": "main" })) }),
            )
            .route(
                "/api/repos/:owner/:repo/commits/:git_ref",
                get(move || {
                    let c = commit_for_api.clone();
                    async move {
                        let sha = c.lock().unwrap().clone();
                        Json(json!({ "sha": sha, "commit": { "tree": { "sha": sha } } }))
                    }
                }),
            )
            .route(
                "/raw/:owner/:repo/:sha/*path",
                get(
                    move |AxumPath((_o, _r, sha, path)): AxumPath<(String, String, String, String)>| {
                        let idx1 = idx_v1.clone();
                        let idx2 = idx_v2.clone();
                        let p1 = pack_v1_clone.clone();
                        let p2 = pack_v2_clone.clone();
                        let po = other_clone.clone();
                        let hits = unused_hits_clone.clone();
                        async move {
                            match (sha.as_str(), path.as_str()) {
                                ("commit-v1", "nav-collection-index.json") => Ok(idx1.into_bytes()),
                                ("commit-v2", "nav-collection-index.json") => Ok(idx2.into_bytes()),
                                (_, "packs/cn/cn-fuyuki-xb-1.0.0.fgaanav") => Ok(p1),
                                (_, "packs/cn/cn-fuyuki-xb-1.1.0.fgaanav") => Ok(p2),
                                (_, "packs/cn/cn-other-unused-1.0.0.fgaanav") => {
                                    hits.fetch_add(1, Ordering::SeqCst);
                                    Ok(po)
                                }
                                _ => Err(StatusCode::NOT_FOUND),
                            }
                        }
                    },
                ),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let base = format!("http://127.0.0.1:{}", addr.port());
        let endpoints = GitHubEndpoints {
            web_base: format!("{base}/web"),
            api_base: format!("{base}/api"),
            raw_base: format!("{base}/raw"),
            allow_insecure_loopback: true,
        };

        write_github_token(s_root, "ghp_mocktoken12345678901234567890").unwrap();

        // 1. Publish small .fgaanav via Discussions (`MARKER_NAVIGATION_PACK`)
        let pub_res = publish_nav_pack_file_to_discussion_service(
            s_root,
            &nav_root,
            &backend,
            "official",
            "[导航][CN] 冬木 X-B",
            "测试发布",
            &pack_file_v1,
            vec!["fuyuki".into()],
            None,
            endpoints.clone(),
        )
        .await
        .unwrap();
        assert_eq!(pub_res.number, 101);
        assert!(stored_discussion_body
            .lock()
            .unwrap()
            .contains(crate::ugc::discussions::MARKER_NAVIGATION_PACK));

        // 2. Install from that Discussion -> routes through unified installer!
        let inst_disc = install_nav_pack_from_discussion_service(
            s_root,
            &nav_root,
            &backend,
            "official",
            Some(101),
            None,
            None,
            endpoints.clone(),
            None,
        )
        .await
        .unwrap();
        assert_eq!(inst_disc.status, "installed");
        assert_eq!(inst_disc.pack_id.as_deref(), Some("cn-fuyuki-xb"));

        // 3. Inspect & subscribe to GithubRepo `nav-collection-index.json`
        let repo_url = "https://github.com/example-org/fgaa-nav-packs";
        let sub = subscribe_nav_collection_service(
            s_root,
            &nav_root,
            repo_url,
            None,
            None,
            endpoints.clone(),
        )
        .await
        .unwrap();
        assert_eq!(sub.pack_count, 2);
        assert_eq!(list_nav_collection_subscriptions(&nav_root).len(), 1);

        // 4. On-demand single-pack install MUST NOT download unrelated packs in repo
        let inst_col = install_nav_pack_from_collection_service(
            s_root,
            &nav_root,
            &backend,
            repo_url,
            "cn-fuyuki-xb",
            Some(sub.subscription_id.clone()),
            None,
            endpoints.clone(),
            None,
        )
        .await
        .unwrap();
        assert_eq!(inst_col.status, "already_installed");
        assert_eq!(unused_pack_hits.load(Ordering::SeqCst), 0);

        // 5. Advance remote repo to commit-v2 -> update check detects update for cn-fuyuki-xb and removal of cn-other-unused!
        *current_commit.lock().unwrap() = "commit-v2".to_string();
        let checks = check_nav_collection_updates_service(
            s_root,
            &nav_root,
            Some(&sub.subscription_id),
            None,
            endpoints.clone(),
        )
        .await
        .unwrap();
        assert_eq!(checks.len(), 1);
        assert!(checks[0].has_updates);
        assert_eq!(checks[0].updated_installed_packs.len(), 1);
        assert_eq!(checks[0].updated_installed_packs[0].pack_version, "1.1.0");
        assert_eq!(checks[0].removed_pack_ids, vec!["cn-other-unused".to_string()]);

        // 6. Install updated v1.1.0 & rollback back to v1.0.0
        let inst_v2 = install_nav_pack_from_collection_service(
            s_root,
            &nav_root,
            &backend,
            repo_url,
            "cn-fuyuki-xb",
            Some(sub.subscription_id.clone()),
            None,
            endpoints,
            None,
        )
        .await
        .unwrap();
        assert_eq!(inst_v2.status, "installed");
        assert_eq!(inst_v2.pack_version.as_deref(), Some("1.1.0"));
        assert!(unsubscribe_nav_collection(&nav_root, &sub.subscription_id).unwrap());
    }

    #[tokio::test]
    async fn ugc_nav_pack_attachment_mode_verifies_raw_fgaanav_sha256_and_blocks_tampering() {
        let tmp = tempfile::tempdir().unwrap();
        let s_root = tmp.path();
        let nav_root = nav_root_from_app_data(s_root);
        let backend = MockKotlinNavBackend;

        let pack_bytes = build_valid_fuyuki_xb_pack_bytes("cn-fuyuki-xb", "2.0.0");
        let pack_sha = nav_sha256_hex(&pack_bytes);
        let pack_bytes_clone = pack_bytes.clone();

        let app = Router::new()
            .route(
                "/attach/cn-fuyuki-xb-2.0.0.fgaanav",
                get(move || {
                    let b = pack_bytes_clone.clone();
                    async move { b }
                }),
            )
            .route(
                "/attach/tampered.fgaanav",
                get(|| async { b"not-the-expected-pack".to_vec() }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let base = format!("http://127.0.0.1:{}", addr.port());

        // Verify allowlist accepts GitHub Release downloads & user-attachments, rejects arbitrary hosts
        assert!(crate::ugc::github::validate_attachment_url(
            "https://github.com/Heptagon196/fgaa-nav/releases/download/v1.0/cn-fuyuki-xb.fgaanav",
            false
        )
        .is_ok());
        assert!(crate::ugc::github::validate_attachment_url(
            "https://objects.githubusercontent.com/github-production-release-asset/foo.fgaanav",
            false
        )
        .is_ok());
        assert!(crate::ugc::github::validate_attachment_url(
            "https://evil.example.com/cn-fuyuki-xb.fgaanav",
            false
        )
        .is_err());

        let endpoints = GitHubEndpoints {
            web_base: base.clone(),
            api_base: base.clone(),
            raw_base: base.clone(),
            allow_insecure_loopback: true,
        };
        let client = GitHubClient::new(None, endpoints).unwrap();

        let make_body = |attach_url: &str| {
            format!(
                "<!-- fgaa-ugc-navigation-pack -->\n\nFGAA-META-BEGIN\n{}\nFGAA-META-END\n\nFGAA-MANIFEST-BEGIN\n{}\nFGAA-MANIFEST-END\n",
                json!({
                    "schemaVersion": 1,
                    "kind": "fgaa.navigationPack",
                    "packId": "cn-fuyuki-xb",
                    "packVersion": "2.0.0",
                    "packSha256": pack_sha,
                    "byteLength": pack_bytes.len(),
                    "region": "cn",
                    "scopeKind": "single_quest",
                    "questKeys": ["CN/93000002/3"]
                }),
                json!({
                    "storage": {
                        "mode": "attachment",
                        "revision": 1,
                        "sha256": pack_sha,
                        "fileName": "cn-fuyuki-xb-2.0.0.fgaanav",
                        "compression": "zip",
                        "url": attach_url
                    }
                })
            )
        };

        // 1. Valid Attachment decodes raw .fgaanav directly (NOT unzip_first_json_limited) & installs!
        let loaded = crate::ugc::discussions::decode_discussion_payload(
            &client,
            "graphql",
            "navigation",
            "D_ATT_1".into(),
            201,
            "[导航][CN] X-B Release".into(),
            "https://github.com/org/repo/discussions/201".into(),
            Some("author".into()),
            "2026-12-26T12:00:00Z".into(),
            "2026-12-26T12:00:00Z".into(),
            &make_body(&format!("{base}/attach/cn-fuyuki-xb-2.0.0.fgaanav")),
            &HashMap::new(),
            &[],
        )
        .await
        .unwrap();
        assert_eq!(loaded.marker, "navigation_pack");
        let extracted = extract_verified_nav_pack_bytes_from_envelope(
            loaded.payload.as_ref().unwrap(),
            Some(&loaded.meta),
        )
        .unwrap();
        let inst = catalog::install_pack_bytes(
            &nav_root,
            &backend,
            &extracted,
            PackOriginRecord {
                kind: "ugc_discussion".into(),
                r#ref: "official#201".into(),
                url: Some(loaded.url),
                subscription_id: None,
            },
            "community",
            true,
            None,
        )
        .unwrap();
        assert_eq!(inst.status, "installed");
        assert_eq!(inst.pack_version.as_deref(), Some("2.0.0"));

        // 2. Tampered attachment SHA-256 is rejected before staging!
        let tampered = crate::ugc::discussions::decode_discussion_payload(
            &client,
            "graphql",
            "navigation",
            "D_ATT_2".into(),
            202,
            "[导航][CN] Tampered".into(),
            "https://github.com/org/repo/discussions/202".into(),
            Some("author".into()),
            "2026-12-26T12:00:00Z".into(),
            "2026-12-26T12:00:00Z".into(),
            &make_body(&format!("{base}/attach/tampered.fgaanav")),
            &HashMap::new(),
            &[],
        )
        .await;
        assert!(tampered.unwrap_err().contains("UGC_CHECKSUM_MISMATCH"));
    }
}
