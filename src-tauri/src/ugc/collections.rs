//! Local battle collections persistence (`battle-collections.json` v1),
//! GitHub repository/subfolder collection discovery (explicit manifest + auto-scan),
//! incremental commit/tree/blob SHA update diffing, and repo bundle export.
//!
//! Strictly NEVER writes to or alters the `battle-library.json` v1 schema.

use crate::app_lang::{current_app_lang, tr, AppLang};
use crate::commands::app_config::AppConfigState;
use crate::fgaa_storage::{atomic_write, storage_root};
use crate::ugc::discussions::sanitize_verification_value;
use crate::ugc::github::{
    compute_subtree_fingerprint, get_active_token_for_requests, normalize_relative_subpath,
    parse_github_repo_url, read_global_mxu_proxy, sha256_hex, validate_repo_ref, GitHubClient,
    GitHubEndpoints, GitHubRepoRef, GitTreeBlob, RepoFetchLimits, MAX_SINGLE_FILE_BYTES,
};
use base64::Engine as _;
use chrono::Utc;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use zip::write::SimpleFileOptions;

static COLLECTIONS_LOCK: Mutex<()> = Mutex::new(());

// ============================================================================
// Data Models (§4.1, §4.3, §4.4, §6.3, §6.4)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SubscribedPartyItemState {
    pub remote_path: String,
    pub entry_id: String,
    pub remote_blob_sha: String,
    pub synced_content_sha256: String,
    #[serde(default)]
    pub detached_by_user: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PartyRepoSubscriptionState {
    pub repo_ref: GitHubRepoRef,
    #[serde(default)]
    pub discussion_url: Option<String>,
    #[serde(default)]
    pub last_commit_sha: Option<String>,
    #[serde(default)]
    pub last_tree_sha: Option<String>,
    #[serde(default)]
    pub subtree_fingerprint: Option<String>,
    #[serde(default)]
    pub etag: Option<String>,
    #[serde(default)]
    pub last_checked_at: Option<String>,
    #[serde(default)]
    pub last_synced_at: Option<String>,
    #[serde(default)]
    pub tracked_items: BTreeMap<String, SubscribedPartyItemState>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BattleCollectionRecord {
    pub id: String,
    /// `"local"` or `"github_repo_subscription"`
    pub kind: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub region: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub entry_ids: Vec<String>,
    #[serde(default)]
    pub origin_url: Option<String>,
    #[serde(default)]
    pub subscription: Option<PartyRepoSubscriptionState>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BattleCollectionsDocument {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default)]
    pub revision: String,
    #[serde(default)]
    pub collections: Vec<BattleCollectionRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedBattleCollections {
    version: u32,
    collections: Vec<BattleCollectionRecord>,
}

fn default_version() -> u32 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveCollectionsResult {
    pub revision: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoCollectionManifestItem {
    pub path: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verification: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoCollectionManifest {
    #[serde(default = "default_version")]
    pub schema_version: u32,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub region: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub items: Vec<RepoCollectionManifestItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionPreviewItem {
    pub path: String,
    pub title: String,
    pub notes: Option<String>,
    pub tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verification: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoCollectionInspectSummary {
    pub discovery_mode: String,
    pub id: Option<String>,
    pub name: String,
    pub description: String,
    pub author: Option<String>,
    pub region: Option<String>,
    pub tags: Vec<String>,
    pub item_count: usize,
    pub preview_items: Vec<CollectionPreviewItem>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchedCollectionPartyItem {
    pub remote_path: String,
    pub title: String,
    pub notes: Option<String>,
    pub tags: Vec<String>,
    pub remote_blob_sha: String,
    pub content_sha256: String,
    pub data: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verification: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchedGitHubCollection {
    pub repo_ref: GitHubRepoRef,
    pub resolved_ref: String,
    pub commit_sha: String,
    pub tree_sha: String,
    pub subtree_fingerprint: String,
    pub etag: Option<String>,
    pub discovery_mode: String,
    pub name: String,
    pub description: String,
    pub author: Option<String>,
    pub region: Option<String>,
    pub tags: Vec<String>,
    pub items: Vec<FetchedCollectionPartyItem>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionDiffItem {
    pub remote_path: String,
    pub entry_id: Option<String>,
    pub title: String,
    pub notes: Option<String>,
    pub tags: Vec<String>,
    pub remote_blob_sha: String,
    pub content_sha256: String,
    pub data: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionRemovedItem {
    pub remote_path: String,
    pub entry_id: String,
    pub locally_modified: bool,
    pub detached_by_user: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionUpdateCheckResult {
    pub collection_id: String,
    pub has_updates: bool,
    pub not_modified: bool,
    pub commit_sha: String,
    pub tree_sha: String,
    pub subtree_fingerprint: String,
    pub etag: Option<String>,
    pub checked_at: String,
    pub added: Vec<CollectionDiffItem>,
    pub updated_clean: Vec<CollectionDiffItem>,
    pub updated_conflict: Vec<CollectionDiffItem>,
    pub removed_remote: Vec<CollectionRemovedItem>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportCollectionEntryInput {
    pub id: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    pub data: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verification: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportBundleResult {
    pub output_path: String,
    pub mode: String,
    pub file_count: usize,
    pub sanitized_warnings: Vec<String>,
    pub zip_base64: Option<String>,
}

// ============================================================================
// FGA Validation, Canonical Hashing, and Share Sanitization
// ============================================================================

const FGA_STRING_FIELDS: &[&str] = &[
    "autoskill_name",
    "autoskill_cmd",
    "autoskill_notes",
    "card_priority",
    "auto_skill_rearrange_cards",
    "auto_skill_brave_chains",
    "shuffle_cards",
    "servant_priority",
    "spam_x",
    "autoskill_party",
    "battle_config_server",
    "raid_delay_seconds",
    "support_mode",
    "support_fallback",
    "autoskill_support_class",
    "support_bond_ce_effect",
];

const FGA_BOOLEAN_FIELDS: &[&str] = &[
    "use_servant_priority",
    "auto_choose_target",
    "add_raid_delay",
    "support_pref_ce_mlb",
    "support_friends_only",
    "also_check_all",
    "support_max_ascended",
    "support_skill_max_1",
    "support_skill_max_2",
    "support_skill_max_3",
    "support_grand_servant",
    "support_require_both_normal_and_reward_match",
];

const FGA_LIST_FIELDS: &[&str] = &[
    "battle_config_mat",
    "support_friend_names_list",
    "support_pref_servant_list",
    "support_pref_ce_list",
];

/// Mirrors `battleLibrary.ts::validateFga()` so remote/exported `.fga` payloads
/// can never corrupt `battle-library.json` v1.
pub fn validate_fga_value(value: &serde_json::Value) -> Result<(), String> {
    let Some(obj) = value.as_object() else {
        return Err(tr(
            "invalidFga: 必须为 JSON 对象",
            "invalidFga: 必須為 JSON 物件",
            "invalidFga: Must be a JSON object",
            "invalidFga: JSON オブジェクトである必要があります",
            "invalidFga: JSON 객체여야 합니다",
        )
        .into());
    };
    if let Some(fmt) = obj.get("format").and_then(|v| v.as_str()) {
        if fmt == "fgaa.battle-config" || fmt == "fgaa.skill-plan" {
            return Err(tr(
                "invalidFga: 非标准 FGA 配置格式",
                "invalidFga: 非標準 FGA 設定格式",
                "invalidFga: Non-standard FGA configuration format",
                "invalidFga: 非標準の FGA 設定形式です",
                "invalidFga: 비표준 FGA 설정 형식입니다",
            )
            .into());
        }
    }
    for (key, item) in obj {
        if FGA_STRING_FIELDS.contains(&key.as_str()) && !item.is_string() {
            return Err(format!("invalidField:{key}"));
        }
        if FGA_BOOLEAN_FIELDS.contains(&key.as_str()) && !item.is_boolean() {
            return Err(format!("invalidField:{key}"));
        }
        if key == "shuffle_cards_wave" && !item.is_i64() {
            return Err(format!("invalidField:{key}"));
        }
        if FGA_LIST_FIELDS.contains(&key.as_str()) {
            let valid_list = item
                .as_array()
                .is_some_and(|arr| arr.iter().all(|v| v.is_string()));
            if !valid_list {
                return Err(format!("invalidField:{key}"));
            }
        }
    }
    Ok(())
}

fn canonicalize_json(value: &serde_json::Value) -> serde_json::Value {
    match value {
        serde_json::Value::Object(map) => {
            let mut sorted: Vec<(&String, &serde_json::Value)> = map.iter().collect();
            sorted.sort_by(|a, b| a.0.cmp(b.0));
            let mut out = serde_json::Map::new();
            for (k, v) in sorted {
                out.insert(k.clone(), canonicalize_json(v));
            }
            serde_json::Value::Object(out)
        }
        serde_json::Value::Array(arr) => {
            serde_json::Value::Array(arr.iter().map(canonicalize_json).collect())
        }
        other => other.clone(),
    }
}

pub fn canonical_json_sha256(value: &serde_json::Value) -> String {
    let canonical = canonicalize_json(value);
    let bytes = serde_json::to_vec(&canonical).unwrap_or_default();
    sha256_hex(&bytes)
}

fn scan_local_paths_in_value(
    value: &serde_json::Value,
    field_path: &str,
    path_re: &Regex,
    warnings: &mut Vec<String>,
) {
    match value {
        serde_json::Value::String(s) => {
            if path_re.is_match(s) {
                warnings.push(match current_app_lang() {
                    AppLang::ZhCn => format!("字段 {field_path} 疑似包含本机绝对路径"),
                    AppLang::ZhTw => format!("欄位 {field_path} 疑似包含本機絕對路徑"),
                    AppLang::EnUs => format!("Field {field_path} appears to contain a local absolute path"),
                    AppLang::JaJp => format!("フィールド {field_path} にローカル絶対パスが含まれている可能性があります"),
                    AppLang::KoKr => format!("필드 {field_path}에 로컬 절대 경로가 포함된 것으로 보입니다"),
                });
            }
        }
        serde_json::Value::Array(arr) => {
            for (i, item) in arr.iter().enumerate() {
                scan_local_paths_in_value(item, &format!("{field_path}[{i}]"), path_re, warnings);
            }
        }
        serde_json::Value::Object(map) => {
            for (k, v) in map {
                let next = if field_path.is_empty() {
                    k.clone()
                } else {
                    format!("{field_path}.{k}")
                };
                scan_local_paths_in_value(v, &next, path_re, warnings);
            }
        }
        _ => {}
    }
}

pub fn sanitize_fga_for_share(
    value: &serde_json::Value,
    label: &str,
) -> Result<(serde_json::Value, Vec<String>), String> {
    validate_fga_value(value)?;
    let mut cloned = value.clone();
    let mut warnings = Vec::new();
    if let Some(obj) = cloned.as_object_mut() {
        if let Some(friends) = obj.get_mut("support_friend_names_list") {
            let had_friends = friends
                .as_array()
                .is_some_and(|arr| !arr.is_empty());
            if had_friends {
                *friends = serde_json::json!([]);
                warnings.push(match current_app_lang() {
                    AppLang::ZhCn => format!("{label}: 已自动清空 support_friend_names_list 好友隐私"),
                    AppLang::ZhTw => format!("{label}: 已自動清空 support_friend_names_list 好友隱私"),
                    AppLang::EnUs => format!("{label}: Automatically cleared support_friend_names_list for friend privacy"),
                    AppLang::JaJp => format!("{label}: フレンドのプライバシー保護のため support_friend_names_list を自動クリアしました"),
                    AppLang::KoKr => format!("{label}: 친구 개인정보 보호를 위해 support_friend_names_list를 자동으로 비웠습니다"),
                });
            }
        }
    }
    let path_re = Regex::new(
        r"(?i)([a-z]:\\Users\\|/Users/[^/\s]+/|/storage/emulated/|/home/[^/\s]+/)",
    )
    .unwrap();
    scan_local_paths_in_value(&cloned, label, &path_re, &mut warnings);
    Ok((cloned, warnings))
}

// ============================================================================
// Persistence (`<storage_root>/data/fgaa/battle-collections.json`)
// ============================================================================

fn collections_path(root: &Path) -> PathBuf {
    root.join("data").join("fgaa").join("battle-collections.json")
}

fn battle_library_path(root: &Path) -> PathBuf {
    root.join("data").join("fgaa").join("battle-library.json")
}

fn compute_doc_revision(persisted: &PersistedBattleCollections) -> String {
    let val = serde_json::to_value(persisted).unwrap_or(serde_json::Value::Null);
    canonical_json_sha256(&val)
}

fn validate_collections_document(collections: &[BattleCollectionRecord]) -> Result<(), String> {
    let mut ids = HashSet::new();
    for col in collections {
        if col.id.trim().is_empty() {
            return Err("UGC_INVALID_COLLECTION: Collection id must not be empty".into());
        }
        if !ids.insert(col.id.clone()) {
            return Err(format!("UGC_INVALID_COLLECTION: Duplicate collection id '{}'", col.id));
        }
        match col.kind.as_str() {
            "local" => {
                if col.subscription.is_some() {
                    return Err(
                        "UGC_INVALID_COLLECTION: Local collection must not carry GitHub subscription state"
                            .into(),
                    );
                }
            }
            "github_repo_subscription" => {
                let sub = col.subscription.as_ref().ok_or_else(|| {
                    "UGC_INVALID_COLLECTION: github_repo_subscription requires subscription metadata"
                        .to_string()
                })?;
                validate_repo_ref(&sub.repo_ref)?;
            }
            other => {
                return Err(format!(
                    "UGC_INVALID_COLLECTION: Unsupported collection kind '{other}'"
                ))
            }
        }
    }
    Ok(())
}

pub fn load_collections_from_root(root: &Path) -> Result<BattleCollectionsDocument, String> {
    let _guard = COLLECTIONS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let path = collections_path(root);
    if !path.exists() {
        let empty = PersistedBattleCollections {
            version: 1,
            collections: vec![],
        };
        let rev = compute_doc_revision(&empty);
        return Ok(BattleCollectionsDocument {
            version: 1,
            revision: rev,
            collections: vec![],
        });
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("UGC_COLLECTIONS_READ: {e}"))?;
    let persisted: PersistedBattleCollections =
        serde_json::from_str(&raw).map_err(|e| format!("UGC_COLLECTIONS_CORRUPT: {e}"))?;
    if persisted.version != 1 {
        return Err(format!(
            "UGC_COLLECTIONS_VERSION: Unsupported battle-collections.json version {}",
            persisted.version
        ));
    }
    let rev = compute_doc_revision(&persisted);
    Ok(BattleCollectionsDocument {
        version: 1,
        revision: rev,
        collections: persisted.collections,
    })
}

pub fn save_collections_to_root(
    root: &Path,
    expected_revision: Option<&str>,
    document: BattleCollectionsDocument,
) -> Result<SaveCollectionsResult, String> {
    if document.version != 1 {
        return Err(format!(
            "UGC_COLLECTIONS_VERSION: Unsupported version {}",
            document.version
        ));
    }
    validate_collections_document(&document.collections)?;

    let _guard = COLLECTIONS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let path = collections_path(root);
    let current_persisted = if path.exists() {
        let raw = fs::read_to_string(&path).map_err(|e| format!("UGC_COLLECTIONS_READ: {e}"))?;
        let parsed: PersistedBattleCollections =
            serde_json::from_str(&raw).map_err(|e| format!("UGC_COLLECTIONS_CORRUPT: {e}"))?;
        Some((raw, compute_doc_revision(&parsed)))
    } else {
        let empty = PersistedBattleCollections {
            version: 1,
            collections: vec![],
        };
        Some((String::new(), compute_doc_revision(&empty)))
    };

    if let Some(expected) = expected_revision.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some((_, ref current_rev)) = current_persisted {
            if current_rev != expected {
                return Err(
                    "UGC_COLLECTIONS_CONFLICT: battle-collections.json changed on disk; reload before saving"
                        .into(),
                );
            }
        }
    }

    let next = PersistedBattleCollections {
        version: 1,
        collections: document.collections,
    };
    let next_rev = compute_doc_revision(&next);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("UGC_COLLECTIONS_WRITE: {e}"))?;
    }
    if path.exists() {
        if let Some((prev_raw, _)) = current_persisted {
            if !prev_raw.is_empty() {
                let _ = atomic_write(&path.with_extension("json.bak"), &prev_raw);
            }
        }
    }
    let serialized = serde_json::to_string_pretty(&next)
        .map_err(|e| format!("UGC_COLLECTIONS_SERIALIZE: {e}"))?;
    atomic_write(&path, &serialized)?;
    Ok(SaveCollectionsResult { revision: next_rev })
}

/// Read-only helper to inspect `battle-library.json` entry hashes during collection update diffing.
fn read_local_battle_entry_hashes(root: &Path) -> HashMap<String, String> {
    let path = battle_library_path(root);
    let Ok(raw) = fs::read_to_string(&path) else {
        return HashMap::new();
    };
    let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return HashMap::new();
    };
    let mut map = HashMap::new();
    if let Some(entries) = val.get("entries").and_then(|v| v.as_array()) {
        for entry in entries {
            if let (Some(id), Some(data)) = (
                entry.get("id").and_then(|v| v.as_str()),
                entry.get("data"),
            ) {
                map.insert(id.to_string(), canonical_json_sha256(data));
            }
        }
    }
    map
}

// ============================================================================
// GitHub Repo Discovery & Incremental Sync (§4.3, §4.4)
// ============================================================================

fn join_repo_path(subpath: &str, rel_path: &str) -> String {
    if subpath.is_empty() {
        rel_path.to_string()
    } else {
        format!("{subpath}/{rel_path}")
    }
}

fn default_collection_name(repo_ref: &GitHubRepoRef) -> String {
    if repo_ref.subpath.is_empty() {
        format!("{}/{}", repo_ref.owner, repo_ref.repo)
    } else {
        repo_ref
            .subpath
            .rsplit('/')
            .next()
            .unwrap_or(&repo_ref.repo)
            .to_string()
    }
}

fn is_auto_scan_party_file(rel_path: &str) -> bool {
    let depth = rel_path.matches('/').count();
    if depth > 2 {
        return false;
    }
    let lower = rel_path.to_ascii_lowercase();
    (lower.ends_with(".fga") || lower.ends_with(".fgaa.json")) && lower != "fgaa-collection.json"
}

fn fallback_title_from_path(rel_path: &str, data: Option<&serde_json::Value>) -> String {
    if let Some(name) = data
        .and_then(|d| d.get("autoskill_name"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return name.to_string();
    }
    rel_path
        .rsplit('/')
        .next()
        .unwrap_or(rel_path)
        .trim_end_matches(".fgaa.json")
        .trim_end_matches(".fga")
        .to_string()
}

struct DiscoveredCollectionCandidate {
    rel_path: String,
    blob_sha: String,
    title_override: Option<String>,
    notes: Option<String>,
    tags: Vec<String>,
    verification: Option<serde_json::Value>,
}

struct DiscoveredRepoCollection {
    discovery_mode: String,
    id: Option<String>,
    name: String,
    description: String,
    author: Option<String>,
    region: Option<String>,
    tags: Vec<String>,
    candidates: Vec<DiscoveredCollectionCandidate>,
    warnings: Vec<String>,
}

async fn discover_collection_entries(
    client: &GitHubClient,
    repo_ref: &GitHubRepoRef,
    commit_sha: &str,
    blobs: &[GitTreeBlob],
    token: Option<&str>,
    total_bytes: &mut usize,
) -> Result<DiscoveredRepoCollection, String> {
    let blob_map: HashMap<&str, &GitTreeBlob> =
        blobs.iter().map(|b| (b.path.as_str(), b)).collect();
    let mut warnings = Vec::new();

    if blob_map.contains_key("fgaa-collection.json") {
        let full_manifest_path = join_repo_path(&repo_ref.subpath, "fgaa-collection.json");
        let manifest_bytes = client
            .fetch_raw_file(
                &repo_ref.owner,
                &repo_ref.repo,
                commit_sha,
                &full_manifest_path,
                token,
                total_bytes,
            )
            .await?;
        let manifest: RepoCollectionManifest = serde_json::from_slice(&manifest_bytes)
            .map_err(|e| format!("UGC_COLLECTION_MANIFEST_INVALID: {e}"))?;
        if manifest.schema_version != 1 {
            return Err(format!(
                "UGC_COLLECTION_MANIFEST_VERSION: Unsupported schemaVersion {}",
                manifest.schema_version
            ));
        }

        let mut candidates = Vec::new();
        let mut seen_paths = HashSet::new();
        for item in manifest.items {
            let safe_rel = match normalize_relative_subpath(&item.path) {
                Ok(p) if !p.is_empty() => p,
                _ => {
                    let raw_path = &item.path;
                    warnings.push(match current_app_lang() {
                        AppLang::ZhCn => format!("已跳过不安全清单路径: {raw_path}"),
                        AppLang::ZhTw => format!("已略過不安全清單路徑: {raw_path}"),
                        AppLang::EnUs => format!("Skipped unsafe manifest path: {raw_path}"),
                        AppLang::JaJp => format!("安全でないマニフェストパスをスキップしました: {raw_path}"),
                        AppLang::KoKr => format!("안전하지 않은 매니페스트 경로를 건너뛰었습니다: {raw_path}"),
                    });
                    continue;
                }
            };
            if !seen_paths.insert(safe_rel.clone()) {
                continue;
            }
            let Some(blob) = blob_map.get(safe_rel.as_str()) else {
                warnings.push(match current_app_lang() {
                    AppLang::ZhCn => format!("清单引用的文件不存在或已跳过: {safe_rel}"),
                    AppLang::ZhTw => format!("清單參照的檔案不存在或已略過: {safe_rel}"),
                    AppLang::EnUs => format!("File referenced by manifest does not exist or was skipped: {safe_rel}"),
                    AppLang::JaJp => format!("マニフェストが参照するファイルが存在しないかスキップされました: {safe_rel}"),
                    AppLang::KoKr => format!("매니페스트가 참조하는 파일이 없거나 건너뛰어졌습니다: {safe_rel}"),
                });
                continue;
            };
            candidates.push(DiscoveredCollectionCandidate {
                rel_path: safe_rel,
                blob_sha: blob.sha.clone(),
                title_override: item.title,
                notes: item.notes,
                tags: item.tags,
                verification: item.verification,
            });
        }

        Ok(DiscoveredRepoCollection {
            discovery_mode: "explicit_manifest".into(),
            id: manifest.id,
            name: manifest
                .name
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| default_collection_name(repo_ref)),
            description: manifest.description.unwrap_or_default(),
            author: manifest.author,
            region: manifest.region,
            tags: manifest.tags,
            candidates,
            warnings,
        })
    } else {
        let mut candidates = Vec::new();
        for blob in blobs {
            if is_auto_scan_party_file(&blob.path) {
                candidates.push(DiscoveredCollectionCandidate {
                    rel_path: blob.path.clone(),
                    blob_sha: blob.sha.clone(),
                    title_override: None,
                    notes: None,
                    tags: vec![],
                    verification: None,
                });
            }
        }
        Ok(DiscoveredRepoCollection {
            discovery_mode: "auto_scan".into(),
            id: None,
            name: default_collection_name(repo_ref),
            description: String::new(),
            author: Some(repo_ref.owner.clone()),
            region: None,
            tags: vec![],
            candidates,
            warnings,
        })
    }
}

pub async fn inspect_collection_in_repo(
    client: &GitHubClient,
    repo_ref: &GitHubRepoRef,
    commit_sha: &str,
    blobs: &[GitTreeBlob],
    token: Option<&str>,
) -> Result<RepoCollectionInspectSummary, String> {
    let mut total_bytes = 0usize;
    let discovered = discover_collection_entries(
        client,
        repo_ref,
        commit_sha,
        blobs,
        token,
        &mut total_bytes,
    )
    .await?;

    let preview_items: Vec<CollectionPreviewItem> = discovered
        .candidates
        .iter()
        .map(|cand| CollectionPreviewItem {
            path: cand.rel_path.clone(),
            title: cand
                .title_override
                .clone()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| fallback_title_from_path(&cand.rel_path, None)),
            notes: cand.notes.clone(),
            tags: cand.tags.clone(),
            verification: cand
                .verification
                .as_ref()
                .and_then(sanitize_verification_value),
        })
        .collect();

    Ok(RepoCollectionInspectSummary {
        discovery_mode: discovered.discovery_mode,
        id: discovered.id,
        name: discovered.name,
        description: discovered.description,
        author: discovered.author,
        region: discovered.region,
        tags: discovered.tags,
        item_count: preview_items.len(),
        preview_items,
        warnings: discovered.warnings,
    })
}

pub async fn fetch_github_collection_service(
    root: &Path,
    repo_ref: &GitHubRepoRef,
    inherited_proxy: Option<String>,
    endpoints: GitHubEndpoints,
) -> Result<FetchedGitHubCollection, String> {
    let client = GitHubClient::from_root(root, inherited_proxy, endpoints)?;
    let token = get_active_token_for_requests(root)?;
    let (resolved_repo_ref, resolved_ref) = client
        .resolve_repo_ref_with_branch_disambiguation(repo_ref, token.as_deref())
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
    let tree_sha = head.tree_sha.unwrap_or_else(|| commit_sha.clone());
    let (blobs, mut warnings) = client
        .fetch_subtree_blobs(
            &resolved_repo_ref.owner,
            &resolved_repo_ref.repo,
            &tree_sha,
            &resolved_repo_ref.subpath,
            token.as_deref(),
        )
        .await?;
    let subtree_fingerprint = compute_subtree_fingerprint(&blobs);

    let mut total_bytes = 0usize;
    let discovered = discover_collection_entries(
        &client,
        &resolved_repo_ref,
        &commit_sha,
        &blobs,
        token.as_deref(),
        &mut total_bytes,
    )
    .await?;
    warnings.extend(discovered.warnings);

    let mut items = Vec::new();
    for cand in discovered.candidates {
        let rel_path = cand.rel_path;
        let blob_sha = cand.blob_sha;
        let title_opt = cand.title_override;
        let notes = cand.notes;
        let tags = cand.tags;
        let verification = cand
            .verification
            .as_ref()
            .and_then(sanitize_verification_value);
        let full_path = join_repo_path(&resolved_repo_ref.subpath, &rel_path);
        let raw_bytes = match client
            .fetch_raw_file(
                &resolved_repo_ref.owner,
                &resolved_repo_ref.repo,
                &commit_sha,
                &full_path,
                token.as_deref(),
                &mut total_bytes,
            )
            .await
        {
            Ok(b) => b,
            Err(err) => {
                warnings.push(match current_app_lang() {
                    AppLang::ZhCn => format!("下载 {rel_path} 失败，已跳过: {err}"),
                    AppLang::ZhTw => format!("下載 {rel_path} 失敗，已略過: {err}"),
                    AppLang::EnUs => format!("Failed to download {rel_path}, skipped: {err}"),
                    AppLang::JaJp => format!("{rel_path} のダウンロードに失敗したためスキップしました: {err}"),
                    AppLang::KoKr => format!("{rel_path} 다운로드 실패, 건너뜀: {err}"),
                });
                continue;
            }
        };
        if raw_bytes.len() > MAX_SINGLE_FILE_BYTES {
            warnings.push(match current_app_lang() {
                AppLang::ZhCn => format!("{rel_path} 超过 2 MiB 上限，已跳过"),
                AppLang::ZhTw => format!("{rel_path} 超過 2 MiB 上限，已略過"),
                AppLang::EnUs => format!("{rel_path} exceeds 2 MiB limit, skipped"),
                AppLang::JaJp => format!("{rel_path} は 2 MiB 上限を超えているためスキップしました"),
                AppLang::KoKr => format!("{rel_path}이(가) 2 MiB 한도를 초과하여 건너뛰었습니다"),
            });
            continue;
        }
        let data: serde_json::Value = match serde_json::from_slice(&raw_bytes) {
            Ok(v) => v,
            Err(err) => {
                warnings.push(match current_app_lang() {
                    AppLang::ZhCn => format!("{rel_path} JSON 解析失败，已跳过: {err}"),
                    AppLang::ZhTw => format!("{rel_path} JSON 解析失敗，已略過: {err}"),
                    AppLang::EnUs => format!("Failed to parse JSON in {rel_path}, skipped: {err}"),
                    AppLang::JaJp => format!("{rel_path} の JSON 解析に失敗したためスキップしました: {err}"),
                    AppLang::KoKr => format!("{rel_path} JSON 파싱 실패, 건너뜀: {err}"),
                });
                continue;
            }
        };
        if let Err(err) = validate_fga_value(&data) {
            warnings.push(match current_app_lang() {
                AppLang::ZhCn => format!("{rel_path} 未通过 FGA 校验，已跳过: {err}"),
                AppLang::ZhTw => format!("{rel_path} 未通過 FGA 驗證，已略過: {err}"),
                AppLang::EnUs => format!("{rel_path} failed FGA validation, skipped: {err}"),
                AppLang::JaJp => format!("{rel_path} は FGA 検証に失敗したためスキップしました: {err}"),
                AppLang::KoKr => format!("{rel_path}이(가) FGA 검증을 통과하지 못해 건너뛰었습니다: {err}"),
            });
            continue;
        }
        let content_sha256 = canonical_json_sha256(&data);
        let title = title_opt
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| fallback_title_from_path(&rel_path, Some(&data)));
        items.push(FetchedCollectionPartyItem {
            remote_path: rel_path,
            title,
            notes,
            tags,
            remote_blob_sha: blob_sha,
            content_sha256,
            data,
            verification,
        });
    }

    Ok(FetchedGitHubCollection {
        repo_ref: resolved_repo_ref,
        resolved_ref,
        commit_sha,
        tree_sha,
        subtree_fingerprint,
        etag: head.etag,
        discovery_mode: discovered.discovery_mode,
        name: discovered.name,
        description: discovered.description,
        author: discovered.author,
        region: discovered.region,
        tags: discovered.tags,
        items,
        warnings,
    })
}

pub async fn check_github_collection_update_service(
    root: &Path,
    collection_id: &str,
    current_entries: Option<HashMap<String, serde_json::Value>>,
    inherited_proxy: Option<String>,
    endpoints: GitHubEndpoints,
) -> Result<CollectionUpdateCheckResult, String> {
    let doc = load_collections_from_root(root)?;
    let collection = doc
        .collections
        .iter()
        .find(|c| c.id == collection_id)
        .ok_or_else(|| format!("UGC_COLLECTION_NOT_FOUND: Collection '{collection_id}' not found"))?;

    if collection.kind != "github_repo_subscription" {
        return Err(tr(
            "UGC_NOT_A_REPO_SUBSCRIPTION: 仅 GitHub 仓库/子文件夹订阅合集支持检测更新（本地或 Discussions 归档合集不建立更新轮询）",
            "UGC_NOT_A_REPO_SUBSCRIPTION: 僅 GitHub 儲存庫/子資料夾訂閱合集支援檢查更新（本機或 Discussions 歸檔合集不建立更新輪詢）",
            "UGC_NOT_A_REPO_SUBSCRIPTION: Only GitHub repository/subfolder subscribed collections support update checks (local or Discussions archive collections do not poll for updates)",
            "UGC_NOT_A_REPO_SUBSCRIPTION: 更新チェックは GitHub リポジトリ／サブフォルダ購読コレクションのみ対応しています（ローカルまたは Discussions アーカイブは対象外です）",
            "UGC_NOT_A_REPO_SUBSCRIPTION: GitHub 저장소/하위 폴더 구독 컬렉션만 업데이트 확인을 지원합니다 (로컬 또는 Discussions 아카이브 컬렉션은 업데이트 확인을 지원하지 않습니다)",
        )
        .into());
    }
    let sub = collection.subscription.as_ref().ok_or_else(|| {
        tr(
            "UGC_NOT_A_REPO_SUBSCRIPTION: 缺少 GitHub 仓库订阅元数据",
            "UGC_NOT_A_REPO_SUBSCRIPTION: 缺少 GitHub 儲存庫訂閱中繼資料",
            "UGC_NOT_A_REPO_SUBSCRIPTION: Missing GitHub repository subscription metadata",
            "UGC_NOT_A_REPO_SUBSCRIPTION: GitHub リポジトリ購読メタデータが不足しています",
            "UGC_NOT_A_REPO_SUBSCRIPTION: GitHub 저장소 구독 메타데이터가 누락되었습니다",
        )
        .to_string()
    })?;

    let client = GitHubClient::from_root(root, inherited_proxy, endpoints)?;
    let token = get_active_token_for_requests(root)?;
    let (resolved_repo_ref, resolved_ref) = client
        .resolve_repo_ref_with_branch_disambiguation(&sub.repo_ref, token.as_deref())
        .await?;

    let checked_at = Utc::now().to_rfc3339();
    let head = client
        .fetch_commit_head(
            &resolved_repo_ref.owner,
            &resolved_repo_ref.repo,
            &resolved_ref,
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
        return Ok(CollectionUpdateCheckResult {
            collection_id: collection_id.into(),
            has_updates: false,
            not_modified: true,
            commit_sha: head
                .commit_sha
                .or_else(|| sub.last_commit_sha.clone())
                .unwrap_or_default(),
            tree_sha: head
                .tree_sha
                .or_else(|| sub.last_tree_sha.clone())
                .unwrap_or_default(),
            subtree_fingerprint: sub.subtree_fingerprint.clone().unwrap_or_default(),
            etag: head.etag.or_else(|| sub.etag.clone()),
            checked_at,
            added: vec![],
            updated_clean: vec![],
            updated_conflict: vec![],
            removed_remote: vec![],
            warnings: vec![],
        });
    }

    let commit_sha = head
        .commit_sha
        .ok_or_else(|| "UGC_API_PARSE_ERROR: Missing commit sha".to_string())?;
    let tree_sha = head.tree_sha.unwrap_or_else(|| commit_sha.clone());
    let (blobs, mut warnings) = client
        .fetch_subtree_blobs(
            &resolved_repo_ref.owner,
            &resolved_repo_ref.repo,
            &tree_sha,
            &resolved_repo_ref.subpath,
            token.as_deref(),
        )
        .await?;
    let subtree_fingerprint = compute_subtree_fingerprint(&blobs);

    if sub.subtree_fingerprint.as_deref() == Some(subtree_fingerprint.as_str()) {
        return Ok(CollectionUpdateCheckResult {
            collection_id: collection_id.into(),
            has_updates: false,
            not_modified: false,
            commit_sha,
            tree_sha,
            subtree_fingerprint,
            etag: head.etag,
            checked_at,
            added: vec![],
            updated_clean: vec![],
            updated_conflict: vec![],
            removed_remote: vec![],
            warnings,
        });
    }

    // Build local entry current SHA-256 map (explicit override > read-only battle-library.json)
    let local_hashes: HashMap<String, String> = match current_entries {
        Some(map) => map
            .into_iter()
            .map(|(id, data)| (id, canonical_json_sha256(&data)))
            .collect(),
        None => read_local_battle_entry_hashes(root),
    };

    let mut total_bytes = 0usize;
    let discovered = discover_collection_entries(
        &client,
        &resolved_repo_ref,
        &commit_sha,
        &blobs,
        token.as_deref(),
        &mut total_bytes,
    )
    .await?;
    warnings.extend(discovered.warnings);

    let mut remote_paths_seen = HashSet::new();
    let mut added = Vec::new();
    let mut updated_clean = Vec::new();
    let mut updated_conflict = Vec::new();

    for cand in discovered.candidates {
        let rel_path = cand.rel_path;
        let blob_sha = cand.blob_sha;
        let title_opt = cand.title_override;
        let notes = cand.notes;
        let tags = cand.tags;
        remote_paths_seen.insert(rel_path.clone());

        if let Some(tracked) = sub.tracked_items.get(&rel_path) {
            // Skip downloading unchanged blob SHA!
            if tracked.remote_blob_sha == blob_sha {
                continue;
            }
            if tracked.detached_by_user {
                continue;
            }
            let full_path = join_repo_path(&resolved_repo_ref.subpath, &rel_path);
            let raw_bytes = match client
                .fetch_raw_file(
                    &resolved_repo_ref.owner,
                    &resolved_repo_ref.repo,
                    &commit_sha,
                    &full_path,
                    token.as_deref(),
                    &mut total_bytes,
                )
                .await
            {
                Ok(b) => b,
                Err(err) => {
                    warnings.push(match current_app_lang() {
                        AppLang::ZhCn => format!("下载更新 {rel_path} 失败，已跳过: {err}"),
                        AppLang::ZhTw => format!("下載更新 {rel_path} 失敗，已略過: {err}"),
                        AppLang::EnUs => format!("Failed to download update {rel_path}, skipped: {err}"),
                        AppLang::JaJp => format!("更新 {rel_path} のダウンロードに失敗したためスキップしました: {err}"),
                        AppLang::KoKr => format!("업데이트 {rel_path} 다운로드 실패, 건너뜀: {err}"),
                    });
                    continue;
                }
            };
            let data: serde_json::Value = match serde_json::from_slice(&raw_bytes) {
                Ok(v) => v,
                Err(err) => {
                    warnings.push(match current_app_lang() {
                        AppLang::ZhCn => format!("解析更新 {rel_path} 失败，已跳过: {err}"),
                        AppLang::ZhTw => format!("解析更新 {rel_path} 失敗，已略過: {err}"),
                        AppLang::EnUs => format!("Failed to parse update {rel_path}, skipped: {err}"),
                        AppLang::JaJp => format!("更新 {rel_path} の解析に失敗したためスキップしました: {err}"),
                        AppLang::KoKr => format!("업데이트 {rel_path} 파싱 실패, 건너뜀: {err}"),
                    });
                    continue;
                }
            };
            if let Err(err) = validate_fga_value(&data) {
                warnings.push(match current_app_lang() {
                    AppLang::ZhCn => format!("校验更新 {rel_path} 失败，已跳过: {err}"),
                    AppLang::ZhTw => format!("驗證更新 {rel_path} 失敗，已略過: {err}"),
                    AppLang::EnUs => format!("Failed to validate update {rel_path}, skipped: {err}"),
                    AppLang::JaJp => format!("更新 {rel_path} の検証に失敗したためスキップしました: {err}"),
                    AppLang::KoKr => format!("업데이트 {rel_path} 검증 실패, 건너뜀: {err}"),
                });
                continue;
            }
            let content_sha256 = canonical_json_sha256(&data);
            let title = title_opt
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| fallback_title_from_path(&rel_path, Some(&data)));
            let diff_item = CollectionDiffItem {
                remote_path: rel_path,
                entry_id: Some(tracked.entry_id.clone()),
                title,
                notes,
                tags,
                remote_blob_sha: blob_sha,
                content_sha256,
                data,
            };

            let locally_modified = local_hashes
                .get(&tracked.entry_id)
                .is_some_and(|cur_sha| cur_sha != &tracked.synced_content_sha256);
            if locally_modified {
                updated_conflict.push(diff_item);
            } else {
                updated_clean.push(diff_item);
            }
        } else {
            let full_path = join_repo_path(&resolved_repo_ref.subpath, &rel_path);
            let raw_bytes = match client
                .fetch_raw_file(
                    &resolved_repo_ref.owner,
                    &resolved_repo_ref.repo,
                    &commit_sha,
                    &full_path,
                    token.as_deref(),
                    &mut total_bytes,
                )
                .await
            {
                Ok(b) => b,
                Err(err) => {
                    warnings.push(match current_app_lang() {
                        AppLang::ZhCn => format!("下载新增 {rel_path} 失败，已跳过: {err}"),
                        AppLang::ZhTw => format!("下載新增 {rel_path} 失敗，已略過: {err}"),
                        AppLang::EnUs => format!("Failed to download new item {rel_path}, skipped: {err}"),
                        AppLang::JaJp => format!("新規項目 {rel_path} のダウンロードに失敗したためスキップしました: {err}"),
                        AppLang::KoKr => format!("신규 항목 {rel_path} 다운로드 실패, 건너뜀: {err}"),
                    });
                    continue;
                }
            };
            let data: serde_json::Value = match serde_json::from_slice(&raw_bytes) {
                Ok(v) => v,
                Err(err) => {
                    warnings.push(match current_app_lang() {
                        AppLang::ZhCn => format!("解析新增 {rel_path} 失败，已跳过: {err}"),
                        AppLang::ZhTw => format!("解析新增 {rel_path} 失敗，已略過: {err}"),
                        AppLang::EnUs => format!("Failed to parse new item {rel_path}, skipped: {err}"),
                        AppLang::JaJp => format!("新規項目 {rel_path} の解析に失敗したためスキップしました: {err}"),
                        AppLang::KoKr => format!("신규 항목 {rel_path} 파싱 실패, 건너뜀: {err}"),
                    });
                    continue;
                }
            };
            if let Err(err) = validate_fga_value(&data) {
                warnings.push(match current_app_lang() {
                    AppLang::ZhCn => format!("校验新增 {rel_path} 失败，已跳过: {err}"),
                    AppLang::ZhTw => format!("驗證新增 {rel_path} 失敗，已略過: {err}"),
                    AppLang::EnUs => format!("Failed to validate new item {rel_path}, skipped: {err}"),
                    AppLang::JaJp => format!("新規項目 {rel_path} の検証に失敗したためスキップしました: {err}"),
                    AppLang::KoKr => format!("신규 항목 {rel_path} 검증 실패, 건너뜀: {err}"),
                });
                continue;
            }
            let content_sha256 = canonical_json_sha256(&data);
            let title = title_opt
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| fallback_title_from_path(&rel_path, Some(&data)));
            added.push(CollectionDiffItem {
                remote_path: rel_path,
                entry_id: None,
                title,
                notes,
                tags,
                remote_blob_sha: blob_sha,
                content_sha256,
                data,
            });
        }
    }

    let mut removed_remote = Vec::new();
    for (remote_path, tracked) in &sub.tracked_items {
        if !remote_paths_seen.contains(remote_path) {
            let locally_modified = local_hashes
                .get(&tracked.entry_id)
                .is_some_and(|cur_sha| cur_sha != &tracked.synced_content_sha256);
            removed_remote.push(CollectionRemovedItem {
                remote_path: remote_path.clone(),
                entry_id: tracked.entry_id.clone(),
                locally_modified,
                detached_by_user: tracked.detached_by_user,
            });
        }
    }

    let has_updates = !added.is_empty()
        || !updated_clean.is_empty()
        || !updated_conflict.is_empty()
        || !removed_remote.is_empty();

    Ok(CollectionUpdateCheckResult {
        collection_id: collection_id.into(),
        has_updates,
        not_modified: false,
        commit_sha,
        tree_sha,
        subtree_fingerprint,
        etag: head.etag,
        checked_at,
        added,
        updated_clean,
        updated_conflict,
        removed_remote,
        warnings,
    })
}

// ============================================================================
// Export Standard GitHub Repo Bundle (Directory on Desktop / ZIP on Android)
// ============================================================================

fn safe_slug(input: &str, fallback: &str) -> String {
    let mut s = String::new();
    for c in input.chars() {
        if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
            s.push(c.to_ascii_lowercase());
        } else if (c.is_whitespace() || c == '/' || c == '\\') && !s.ends_with('-') {
            s.push('-');
        }
    }
    let trimmed = s.trim_matches('-');
    if trimmed.is_empty() {
        fallback.to_string()
    } else {
        trimmed.chars().take(48).collect()
    }
}

pub fn export_collection_repo_bundle_to_root(
    root: &Path,
    collection_id: &str,
    entries: &[ExportCollectionEntryInput],
    target_path: Option<&str>,
) -> Result<ExportBundleResult, String> {
    let doc = load_collections_from_root(root)?;
    let collection = doc.collections.iter().find(|c| c.id == collection_id);
    let col_name = collection
        .map(|c| c.name.clone())
        .unwrap_or_else(|| collection_id.to_string());
    let col_desc = collection
        .map(|c| c.description.clone())
        .unwrap_or_default();
    let col_region = collection.and_then(|c| c.region.clone());
    let col_tags = collection.map(|c| c.tags.clone()).unwrap_or_default();

    let mut sanitized_warnings = Vec::new();
    let mut manifest_items = Vec::new();
    let mut files: Vec<(String, String)> = Vec::new();
    let mut used_names = HashSet::new();

    for (idx, entry) in entries.iter().enumerate() {
        let title = entry
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .or_else(|| {
                entry
                    .data
                    .get("autoskill_name")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string)
            })
            .unwrap_or_else(|| format!("party-{}", idx + 1));

        let (sanitized_data, warnings) = sanitize_fga_for_share(&entry.data, &title)?;
        sanitized_warnings.extend(warnings);

        let base_slug = safe_slug(&title, &format!("party-{}", idx + 1));
        let mut candidate = format!("entries/{base_slug}.fga");
        let mut suffix = 1usize;
        while !used_names.insert(candidate.clone()) {
            candidate = format!("entries/{base_slug}-{suffix}.fga");
            suffix += 1;
        }
        let pretty_fga = serde_json::to_string_pretty(&sanitized_data)
            .map_err(|e| format!("UGC_EXPORT_SERIALIZE: {e}"))?;
        files.push((candidate.clone(), pretty_fga));
        manifest_items.push(RepoCollectionManifestItem {
            path: candidate,
            title: Some(title),
            notes: entry.notes.clone(),
            tags: entry.tags.clone(),
            verification: entry
                .verification
                .as_ref()
                .and_then(sanitize_verification_value),
        });
    }

    let manifest = RepoCollectionManifest {
        schema_version: 1,
        kind: "fgaa.partyCollection".into(),
        id: Some(safe_slug(&col_name, collection_id)),
        name: Some(col_name.clone()),
        description: Some(col_desc.clone()),
        author: None,
        region: col_region.clone(),
        tags: col_tags.clone(),
        items: manifest_items.clone(),
    };
    let manifest_json = serde_json::to_string_pretty(&manifest)
        .map_err(|e| format!("UGC_EXPORT_SERIALIZE: {e}"))?;

    let mut readme = format!("# {col_name}\n\n");
    if !col_desc.is_empty() {
        readme.push_str(&col_desc);
        readme.push_str("\n\n");
    }
    readme.push_str(tr(
        "## 包含配队\n\n",
        "## 包含配隊\n\n",
        "## Included Parties\n\n",
        "## 収録編成\n\n",
        "## 포함된 파티\n\n",
    ));
    for item in &manifest_items {
        let t = item.title.as_deref().unwrap_or(&item.path);
        readme.push_str(&format!("- **{t}** (`{}`)", item.path));
        if let Some(ref notes) = item.notes {
            if !notes.trim().is_empty() {
                readme.push_str(&format!(" — {}", notes.trim()));
            }
        }
        readme.push('\n');
    }
    readme.push_str(tr(
        "\n> 将本目录推送到任意 GitHub 仓库或子文件夹后，即可在 FGAA 中通过仓库地址直接订阅并增量更新。\n",
        "\n> 將本目錄推送至任意 GitHub 儲存庫或子資料夾後，即可在 FGAA 中透過儲存庫網址直接訂閱並增量更新。\n",
        "\n> Push this directory to any GitHub repository or subfolder to subscribe directly in FGAA with incremental updates.\n",
        "\n> このディレクトリを任意の GitHub リポジトリまたはサブフォルダにプッシュすると、FGAA から URL で直接購読し差分更新できます。\n",
        "\n> 이 디렉터리를 GitHub 저장소나 하위 폴더에 푸시하면 FGAA에서 저장소 주소로 직접 구독하고 증분 업데이트를 받을 수 있습니다.\n",
    ));

    files.push(("fgaa-collection.json".into(), manifest_json));
    files.push(("README.md".into(), readme));

    let force_zip = cfg!(target_os = "android")
        || target_path.is_none()
        || target_path.is_some_and(|p| p.to_ascii_lowercase().ends_with(".zip"));

    if force_zip {
        let zip_path = match target_path.map(str::trim).filter(|s| !s.is_empty()) {
            Some(p) => PathBuf::from(p),
            None => {
                let exports_dir = root.join("data").join("fgaa").join("exports");
                fs::create_dir_all(&exports_dir)
                    .map_err(|e| format!("UGC_EXPORT_IO: {e}"))?;
                let slug = safe_slug(&col_name, "fgaa-collection");
                exports_dir.join(format!("{slug}.zip"))
            }
        };
        if let Some(parent) = zip_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("UGC_EXPORT_IO: {e}"))?;
        }

        let mut buffer = std::io::Cursor::new(Vec::new());
        {
            let mut zip = zip::ZipWriter::new(&mut buffer);
            let options = SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            for (rel_path, content) in &files {
                zip.start_file(rel_path, options)
                    .map_err(|e| format!("UGC_EXPORT_ZIP: {e}"))?;
                zip.write_all(content.as_bytes())
                    .map_err(|e| format!("UGC_EXPORT_ZIP: {e}"))?;
            }
            zip.finish().map_err(|e| format!("UGC_EXPORT_ZIP: {e}"))?;
        }
        let zip_bytes = buffer.into_inner();
        fs::write(&zip_path, &zip_bytes).map_err(|e| format!("UGC_EXPORT_IO: {e}"))?;
        let zip_base64 = base64::engine::general_purpose::STANDARD.encode(&zip_bytes);

        Ok(ExportBundleResult {
            output_path: zip_path.to_string_lossy().into_owned(),
            mode: "zip".into(),
            file_count: files.len(),
            sanitized_warnings,
            zip_base64: Some(zip_base64),
        })
    } else {
        let dir = PathBuf::from(target_path.unwrap());
        if !dir.is_absolute() {
            return Err(tr(
                "UGC_EXPORT_INVALID_PATH: 目标导出目录必须为绝对路径",
                "UGC_EXPORT_INVALID_PATH: 目標匯出目錄必須為絕對路徑",
                "UGC_EXPORT_INVALID_PATH: Target export directory must be an absolute path",
                "UGC_EXPORT_INVALID_PATH: エクスポート先ディレクトリは絶対パスである必要があります",
                "UGC_EXPORT_INVALID_PATH: 대상 내보내기 디렉터리는 절대 경로여야 합니다",
            )
            .into());
        }
        fs::create_dir_all(&dir).map_err(|e| format!("UGC_EXPORT_IO: {e}"))?;
        for (rel_path, content) in &files {
            let full = dir.join(rel_path);
            if let Some(parent) = full.parent() {
                fs::create_dir_all(parent).map_err(|e| format!("UGC_EXPORT_IO: {e}"))?;
            }
            atomic_write(&full, content)?;
        }
        Ok(ExportBundleResult {
            output_path: dir.to_string_lossy().into_owned(),
            mode: "directory".into(),
            file_count: files.len(),
            sanitized_warnings,
            zip_base64: None,
        })
    }
}

// ============================================================================
// Unified Repo Inspection DTO & Service (§6.3 `fgaa_ugc_inspect_github_repo`)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubRepoInspectResult {
    pub repo_ref: GitHubRepoRef,
    pub resolved_ref: String,
    pub commit_sha: String,
    pub tree_sha: String,
    pub subtree_fingerprint: String,
    pub detected_kind: String,
    pub collection_summary: Option<RepoCollectionInspectSummary>,
    pub skill_items: Vec<crate::ugc::skills::InspectedRepoSkillItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub localization_repo_summary: Option<crate::ugc::localization::LocalizationRepoInspectSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nav_collection_summary: Option<crate::ugc::navigation::NavCollectionIndex>,
    pub warnings: Vec<String>,
}

pub async fn inspect_github_repo_service(
    root: &Path,
    url: &str,
    expected_kind: &str,
    inherited_proxy: Option<String>,
    endpoints: GitHubEndpoints,
) -> Result<GitHubRepoInspectResult, String> {
    let parsed_ref = parse_github_repo_url(url)?;
    let client = GitHubClient::from_root(root, inherited_proxy, endpoints)?;
    let token = get_active_token_for_requests(root)?;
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
    let tree_sha = head.tree_sha.unwrap_or_else(|| commit_sha.clone());
    let fetch_limits = if expected_kind == "wiki_localization_repo" {
        RepoFetchLimits::WIKI_LOCALIZATION
    } else {
        RepoFetchLimits::STANDARD
    };
    let (blobs, mut warnings) = client
        .fetch_subtree_blobs_with_limits(
            &resolved_repo_ref.owner,
            &resolved_repo_ref.repo,
            &tree_sha,
            &resolved_repo_ref.subpath,
            token.as_deref(),
            fetch_limits,
        )
        .await?;
    let subtree_fingerprint = compute_subtree_fingerprint(&blobs);

    match expected_kind {
        "party_collection" => {
            let summary = inspect_collection_in_repo(
                &client,
                &resolved_repo_ref,
                &commit_sha,
                &blobs,
                token.as_deref(),
            )
            .await?;
            warnings.extend(summary.warnings.clone());
            Ok(GitHubRepoInspectResult {
                repo_ref: resolved_repo_ref,
                resolved_ref,
                commit_sha,
                tree_sha,
                subtree_fingerprint,
                detected_kind: "party_collection".into(),
                collection_summary: Some(summary),
                skill_items: vec![],
                localization_repo_summary: None,
                nav_collection_summary: None,
                warnings,
            })
        }
        "ai_skill" | "ai_skill_single" | "ai_skill_directory" => {
            let (detected_kind, skill_items, skill_warnings) =
                crate::ugc::skills::inspect_skills_in_repo(
                    root,
                    &client,
                    &resolved_repo_ref,
                    &commit_sha,
                    &blobs,
                    token.as_deref(),
                )
                .await?;
            warnings.extend(skill_warnings);
            Ok(GitHubRepoInspectResult {
                repo_ref: resolved_repo_ref,
                resolved_ref,
                commit_sha,
                tree_sha,
                subtree_fingerprint,
                detected_kind,
                collection_summary: None,
                skill_items,
                localization_repo_summary: None,
                nav_collection_summary: None,
                warnings,
            })
        }
        "wiki_localization_repo" => {
            let summary = crate::ugc::localization::inspect_localization_repo_in_blobs(
                &client,
                &resolved_repo_ref,
                &commit_sha,
                &blobs,
                token.as_deref(),
            )
            .await?;
            warnings.extend(summary.warnings.clone());
            Ok(GitHubRepoInspectResult {
                repo_ref: resolved_repo_ref,
                resolved_ref,
                commit_sha,
                tree_sha,
                subtree_fingerprint,
                detected_kind: "wiki_localization_repo".into(),
                collection_summary: None,
                skill_items: vec![],
                localization_repo_summary: Some(summary),
                nav_collection_summary: None,
                warnings,
            })
        }
        "navigation_pack_collection" => {
            let summary = crate::ugc::navigation::inspect_nav_collection_in_blobs(
                &client,
                &resolved_repo_ref,
                &commit_sha,
                &blobs,
                token.as_deref(),
            )
            .await?;
            Ok(GitHubRepoInspectResult {
                repo_ref: resolved_repo_ref,
                resolved_ref,
                commit_sha,
                tree_sha,
                subtree_fingerprint,
                detected_kind: "navigation_pack_collection".into(),
                collection_summary: None,
                skill_items: vec![],
                localization_repo_summary: None,
                nav_collection_summary: Some(summary),
                warnings,
            })
        }
        other => Err(format!("UGC_INVALID_KIND: Unsupported expectedKind '{other}'")),
    }
}

// ============================================================================
// Tauri Commands (§6.3 & §6.4 Collections)
// ============================================================================

#[tauri::command]
pub async fn fgaa_ugc_inspect_github_repo(
    app_config: tauri::State<'_, std::sync::Arc<AppConfigState>>,
    url: String,
    expected_kind: String,
) -> Result<GitHubRepoInspectResult, String> {
    let inherited = read_global_mxu_proxy(Some(&app_config));
    let root = tauri::async_runtime::spawn_blocking(storage_root)
        .await
        .map_err(|e| e.to_string())??;
    inspect_github_repo_service(&root, &url, &expected_kind, inherited, GitHubEndpoints::default())
        .await
}

#[tauri::command]
pub async fn fgaa_ugc_fetch_github_collection(
    app_config: tauri::State<'_, std::sync::Arc<AppConfigState>>,
    repo_ref: GitHubRepoRef,
) -> Result<FetchedGitHubCollection, String> {
    let inherited = read_global_mxu_proxy(Some(&app_config));
    let root = tauri::async_runtime::spawn_blocking(storage_root)
        .await
        .map_err(|e| e.to_string())??;
    fetch_github_collection_service(&root, &repo_ref, inherited, GitHubEndpoints::default()).await
}

#[tauri::command]
pub async fn fgaa_ugc_check_github_collection_update(
    app_config: tauri::State<'_, std::sync::Arc<AppConfigState>>,
    collection_id: String,
    current_entries: Option<HashMap<String, serde_json::Value>>,
) -> Result<CollectionUpdateCheckResult, String> {
    let inherited = read_global_mxu_proxy(Some(&app_config));
    let root = tauri::async_runtime::spawn_blocking(storage_root)
        .await
        .map_err(|e| e.to_string())??;
    check_github_collection_update_service(
        &root,
        &collection_id,
        current_entries,
        inherited,
        GitHubEndpoints::default(),
    )
    .await
}

#[tauri::command]
pub async fn fgaa_ugc_load_collections() -> Result<BattleCollectionsDocument, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = storage_root()?;
        load_collections_from_root(&root)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_ugc_save_collections(
    expected_revision: Option<String>,
    document: BattleCollectionsDocument,
) -> Result<SaveCollectionsResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = storage_root()?;
        save_collections_to_root(&root, expected_revision.as_deref(), document)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_ugc_export_collection_repo_bundle(
    collection_id: String,
    entries: Vec<ExportCollectionEntryInput>,
    target_path: Option<String>,
) -> Result<ExportBundleResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = storage_root()?;
        export_collection_repo_bundle_to_root(&root, &collection_id, &entries, target_path.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}
