//! Phase 3 Wiki Localization & Voice Transcript Community UGC backend.
//!
//! Implements `docs/phase3-wiki-localization-ugc.md`:
//! - Unified single-servant localization pack (`fgaa.servantLocalizationPack`) schema,
//!   strict validation & security sanitization (`validate_and_sanitize_localization_pack`)
//! - Non-destructive layered merge engine (`WikiLocalizationResolver`) with field-level
//!   provenance, official-CN backoff, `sourceTextSha256` staleness detection, and voice JP alternatives
//! - Single-pack install/remove (`single-packs/`, never creates repo subscriptions)
//! - Multi-repo GitHub subscriptions (`subscriptions/<subId>/`) with explicit manifest
//!   (`fgaa-localization-repo.json`) + zero-config auto-scan fallback, ETag 304 + commit/tree/blobSha
//!   delta sync, bounded 4-way concurrent fetching, `missing_official_only` filtering,
//!   manual-edit conflict protection, exponential backoff, and instant clean rollback
//! - Pack builder (privacy/credential-stripped) and standard GitHub repo bundle exporter
//! - All 16 `fgaa_wiki_loc_*` Tauri IPC commands.

use crate::app_lang::{current_app_lang, tr, AppLang};
use crate::chaldea_data::{
    self, get_ai_translation_from_root, save_manual_translation_field_in_root,
    WikiAiTranslationRecord,
};
use crate::commands::app_config::AppConfigState;
use crate::fgaa_storage::{atomic_write, storage_root};
use crate::ugc::collections::ExportBundleResult;
use crate::ugc::github::{
    compute_subtree_fingerprint, get_active_token_for_requests, normalize_relative_subpath,
    read_global_mxu_proxy, sha256_hex, validate_repo_ref, GitHubClient, GitHubEndpoints,
    GitHubRepoRef, GitTreeBlob, RepoFetchLimits, MAX_LOCALIZATION_SINGLE_FILE_BYTES,
    MAX_LOCALIZATION_TOTAL_FETCH_BYTES,
};
use crate::voice_asr::store as voice_store;
use crate::voice_asr::VoiceModelId;
use base64::Engine as _;
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use futures_util::stream::{FuturesUnordered, StreamExt};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tokio::sync::Semaphore;
use zip::write::SimpleFileOptions;

static LOCALIZATION_LOCK: Mutex<()> = Mutex::new(());

pub const LOCALIZATION_CONFIG_VERSION: u32 = 1;
pub const MAX_SINGLE_FIELD_BYTES: usize = 32 * 1024;
pub const MAX_TEXT_FIELDS: usize = 2_000;
pub const MAX_VOICE_TRANSCRIPTS: usize = 500;
pub const LOCALIZATION_FETCH_CONCURRENCY: usize = 4;
pub const MAX_PREVIEW_SERVANTS: usize = 20;
const MIN_BACKOFF_MINUTES: i64 = 30;
const MAX_BACKOFF_MINUTES: i64 = 24 * 60;

const FORBIDDEN_EXTENSIONS: &[&str] = &[
    ".exe", ".dll", ".so", ".dylib", ".bat", ".cmd", ".ps1", ".sh", ".vbs", ".js", ".mjs", ".cjs",
    ".wasm", ".apk", ".dex", ".bin", ".gguf", ".mp3", ".wav", ".ogg", ".m4a", ".aac", ".flac",
    ".png", ".jpg", ".jpeg", ".webp", ".gif", ".ico", ".bmp",
];

fn canonical_key_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^(svt|form|np|skill|passive|extra|append|overwriteGroup|extraEvent|trait|lore|voice|ce|mc|cc|item):[A-Za-z0-9_.:-]{1,120}$")
            .unwrap()
    })
}

fn svt_filename_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)^svt_(\d+)(?:_\d+)?(?:\.fgaa-svt-loc)?\.json$").unwrap())
}

fn sensitive_path_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"(?i)([a-z]:\\(?:Users|Windows|Program Files|Documents|AppData)[^\s"'`<>|]*|/Users/[^\s"'`<>|]+|/home/[^\s"'`<>|]+|/storage/emulated/[^\s"'`<>|]+|/data/user/[^\s"'`<>|]+)"#,
        )
        .unwrap()
    })
}

fn sensitive_secret_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?i)(sk-[a-z0-9_-]{12,}|github_pat_[a-z0-9_]{12,}|ghp_[a-z0-9]{12,}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[A-Za-z0-9._-]{16,})",
        )
        .unwrap()
    })
}

// ============================================================================
// Core Enums & Data Models (Matching §3, §4, §5, §7 and frontend types.ts)
// ============================================================================

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(rename_all = "camelCase")]
pub enum LocalizationModule {
    BasicAndSkills,
    BondLore,
    VoiceTranscriptsJp,
    VoiceTranslationsZh,
}

impl LocalizationModule {
    pub const ALL: [LocalizationModule; 4] = [
        LocalizationModule::BasicAndSkills,
        LocalizationModule::BondLore,
        LocalizationModule::VoiceTranscriptsJp,
        LocalizationModule::VoiceTranslationsZh,
    ];

    pub fn short_label_cn(self) -> &'static str {
        match self {
            LocalizationModule::BasicAndSkills => tr("技", "技", "Skill", "技", "스킬"),
            LocalizationModule::BondLore => tr("绊", "絆", "Lore", "絆", "인연"),
            LocalizationModule::VoiceTranscriptsJp => tr("语JP", "語JP", "VoiceJP", "声JP", "음성JP"),
            LocalizationModule::VoiceTranslationsZh => tr("语CN", "語CN", "VoiceTL", "声訳", "음성번역"),
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(rename_all = "snake_case")]
pub enum LocalizationQuality {
    HumanProofread,
    AiWithProofread,
    AiGenerated,
    AsrRaw,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum LocalizationAutoUpdatePolicy {
    AutoApplySafe,
    NotifyOnly,
    ManualOnly,
}

impl Default for LocalizationAutoUpdatePolicy {
    fn default() -> Self {
        Self::AutoApplySafe
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum LocalizationSyncScope {
    AllServants,
    MissingOfficialOnly,
    SelectedServants,
}

impl Default for LocalizationSyncScope {
    fn default() -> Self {
        Self::AllServants
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DefaultTextPriority {
    CommunityFirst,
    LocalAiFirst,
}

impl Default for DefaultTextPriority {
    fn default() -> Self {
        Self::CommunityFirst
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DefaultVoiceJpPriority {
    CommunityProofreadFirst,
    LocalAsrFirst,
}

impl Default for DefaultVoiceJpPriority {
    fn default() -> Self {
        Self::CommunityProofreadFirst
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum VoiceTranscriptOrigin {
    HumanProofread,
    AsrKotoba,
    AsrSmall,
    AsrOther,
}

impl VoiceTranscriptOrigin {
    pub fn as_str(self) -> &'static str {
        match self {
            VoiceTranscriptOrigin::HumanProofread => "human_proofread",
            VoiceTranscriptOrigin::AsrKotoba => "asr_kotoba",
            VoiceTranscriptOrigin::AsrSmall => "asr_small",
            VoiceTranscriptOrigin::AsrOther => "asr_other",
        }
    }

    pub fn rank(self) -> u8 {
        match self {
            VoiceTranscriptOrigin::HumanProofread => 4,
            VoiceTranscriptOrigin::AsrKotoba => 3,
            VoiceTranscriptOrigin::AsrSmall => 2,
            VoiceTranscriptOrigin::AsrOther => 1,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalizedTextRichEntry {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_text_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quality: Option<LocalizationQuality>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum LocalizedTextValue {
    Plain(String),
    Rich(LocalizedTextRichEntry),
}

impl LocalizedTextValue {
    pub fn text(&self) -> &str {
        match self {
            LocalizedTextValue::Plain(s) => s.as_str(),
            LocalizedTextValue::Rich(r) => r.text.as_str(),
        }
    }

    pub fn source_text_sha256(&self) -> Option<&str> {
        match self {
            LocalizedTextValue::Plain(_) => None,
            LocalizedTextValue::Rich(r) => r.source_text_sha256.as_deref(),
        }
    }

    pub fn quality(&self) -> Option<LocalizationQuality> {
        match self {
            LocalizedTextValue::Plain(_) => None,
            LocalizedTextValue::Rich(r) => r.quality,
        }
    }

    pub fn model(&self) -> Option<&str> {
        match self {
            LocalizedTextValue::Plain(_) => None,
            LocalizedTextValue::Rich(r) => r.model.as_deref(),
        }
    }

    pub fn updated_at(&self) -> Option<&str> {
        match self {
            LocalizedTextValue::Plain(_) => None,
            LocalizedTextValue::Rich(r) => r.updated_at.as_deref(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CommunityVoiceTranscriptEntry {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voice_ids: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio_content_sha256: Option<String>,
    pub text_jp: String,
    pub origin: VoiceTranscriptOrigin,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unreliable: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RelatedEntityLocalizationPatch {
    pub kind: String,
    pub id: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name_jp: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name_cn: Option<String>,
    #[serde(default)]
    pub text_fields: BTreeMap<String, LocalizedTextValue>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ServantPackIdentity {
    pub svt_id: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collection_no: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name_jp: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name_cn: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ServantPackMeta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default = "default_target_locale")]
    pub target_locale: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_region: Option<String>,
    #[serde(default)]
    pub modules: Vec<LocalizationModule>,
    pub quality: LocalizationQuality,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub translator_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asr_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub contributors: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub license: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chaldea_data_version: Option<String>,
    pub updated_at: String,
}

fn default_target_locale() -> String {
    "zh-CN".into()
}

fn default_schema_version() -> u32 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ServantLocalizationPack {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    pub kind: String,
    pub servant: ServantPackIdentity,
    pub meta: ServantPackMeta,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_fields: Option<BTreeMap<String, LocalizedTextValue>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voice_transcripts: Option<BTreeMap<String, CommunityVoiceTranscriptEntry>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub related_entities: Option<Vec<RelatedEntityLocalizationPatch>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalizationRepoServantCounts {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skill_fields: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lore_fields: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voice_jp_lines: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voice_zh_lines: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalizationRepoServantIndexItem {
    pub svt_id: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collection_no: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name_jp: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name_cn: Option<String>,
    pub path: String,
    #[serde(default)]
    pub modules: Vec<LocalizationModule>,
    pub quality: LocalizationQuality,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub counts: Option<LocalizationRepoServantCounts>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalizationRepoEntityIndexItem {
    pub kind: String,
    pub id: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name_cn: Option<String>,
    pub path: String,
    pub quality: LocalizationQuality,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalizationRepoManifest {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    pub kind: String,
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_target_locale")]
    pub target_locale: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_region: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub maintainers: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub license: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tags: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_sync_recommended: Option<bool>,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub servants: Vec<LocalizationRepoServantIndexItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entities: Option<Vec<LocalizationRepoEntityIndexItem>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalizationRepoPreviewServant {
    pub svt_id: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collection_no: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name_jp: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name_cn: Option<String>,
    pub modules: Vec<LocalizationModule>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quality: Option<LocalizationQuality>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalizationRepoInspectSummary {
    pub discovery_mode: String,
    pub id: String,
    pub name: String,
    pub description: String,
    pub target_locale: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub maintainers: Option<Vec<String>>,
    pub servant_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entity_count: Option<usize>,
    pub module_coverage: Vec<LocalizationModule>,
    pub preview_servants: Vec<LocalizationRepoPreviewServant>,
    pub warnings: Vec<String>,
}

// ============================================================================
// Resolver DTOs (§2.2, §7.2)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FieldProvenance {
    pub source_kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
    pub source_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quality: Option<LocalizationQuality>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedTextField {
    pub text: String,
    pub provenance: FieldProvenance,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stale: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_text_sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedVoiceTranscriptAlternative {
    pub text_jp: String,
    pub origin: String,
    pub source_label: String,
    pub source_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedVoiceTranscript {
    pub text_jp: String,
    pub provenance: FieldProvenance,
    pub origin: VoiceTranscriptOrigin,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voice_ids: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio_content_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unreliable: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    #[serde(default)]
    pub alternatives: Vec<ResolvedVoiceTranscriptAlternative>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ServantLocalizationOverride {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned_pack_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefer_local_ai: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedServantActiveSource {
    pub id: String,
    pub kind: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quality: Option<LocalizationQuality>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin_url: Option<String>,
    pub modules: Vec<LocalizationModule>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedServantLocalization {
    pub svt_id: i64,
    pub text_fields: BTreeMap<String, ResolvedTextField>,
    pub voice_transcripts: BTreeMap<String, ResolvedVoiceTranscript>,
    pub active_sources: Vec<ResolvedServantActiveSource>,
    pub manual_fields: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub r#override: Option<ServantLocalizationOverride>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedEntityLocalization {
    pub kind: String,
    pub id: i64,
    pub text_fields: BTreeMap<String, ResolvedTextField>,
    pub active_sources: Vec<ResolvedServantActiveSource>,
    pub manual_fields: BTreeMap<String, String>,
}

// ============================================================================
// Persistent Config & Merged Index Models (§5.2)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GlobalAutoUpdateConfig {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_true")]
    pub check_on_startup: bool,
    #[serde(default = "default_true")]
    pub check_after_chaldea_sync: bool,
    #[serde(default = "default_min_interval_hours")]
    pub min_interval_hours: u32,
    #[serde(default = "default_true")]
    pub android_wifi_only: bool,
}

fn default_true() -> bool {
    true
}

fn default_min_interval_hours() -> u32 {
    6
}

impl Default for GlobalAutoUpdateConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            check_on_startup: true,
            check_after_chaldea_sync: true,
            min_interval_hours: 6,
            android_wifi_only: true,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DisplayPreferenceConfig {
    #[serde(default)]
    pub default_text_priority: DefaultTextPriority,
    #[serde(default)]
    pub default_voice_jp_priority: DefaultVoiceJpPriority,
    #[serde(default)]
    pub servant_overrides: BTreeMap<String, ServantLocalizationOverride>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TrackedLocalizationFileRecord {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub svt_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entity_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entity_id: Option<i64>,
    pub blob_sha: String,
    pub content_sha256: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalizationRepoTrackingState {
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
    pub last_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_retry_after: Option<String>,
    #[serde(default)]
    pub consecutive_errors: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manifest_blob_sha: Option<String>,
    #[serde(default)]
    pub tracked_files: BTreeMap<String, TrackedLocalizationFileRecord>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalizationRepoStats {
    #[serde(default)]
    pub servant_count: usize,
    #[serde(default)]
    pub entity_count: usize,
    #[serde(default)]
    pub last_batch_added: usize,
    #[serde(default)]
    pub last_batch_updated: usize,
    #[serde(default)]
    pub last_batch_removed: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalizationRepoSubscriptionRecord {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub priority: usize,
    pub repo_ref: GitHubRepoRef,
    #[serde(default)]
    pub discussion_url: Option<String>,
    #[serde(default = "default_target_locale")]
    pub target_locale: String,
    #[serde(default = "default_all_modules")]
    pub enabled_modules: Vec<LocalizationModule>,
    #[serde(default)]
    pub sync_scope: LocalizationSyncScope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_servant_ids: Option<Vec<i64>>,
    #[serde(default)]
    pub auto_update_policy: LocalizationAutoUpdatePolicy,
    #[serde(default)]
    pub tracking: LocalizationRepoTrackingState,
    #[serde(default)]
    pub stats: LocalizationRepoStats,
}

fn default_all_modules() -> Vec<LocalizationModule> {
    LocalizationModule::ALL.to_vec()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SingleServantPackRecord {
    pub pack_id: String,
    pub svt_id: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collection_no: Option<i64>,
    pub servant_name: String,
    pub title: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_all_modules")]
    pub enabled_modules: Vec<LocalizationModule>,
    pub quality: LocalizationQuality,
    #[serde(default)]
    pub author: Option<String>,
    pub source_kind: String, // "discussion" | "local_import"
    #[serde(default)]
    pub origin_url: Option<String>,
    pub content_sha256: String,
    pub installed_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WikiLocalizationConfigDocument {
    #[serde(default = "default_schema_version")]
    pub version: u32,
    #[serde(default)]
    pub global_auto_update: GlobalAutoUpdateConfig,
    #[serde(default)]
    pub display_preference: DisplayPreferenceConfig,
    #[serde(default)]
    pub subscriptions: Vec<LocalizationRepoSubscriptionRecord>,
    #[serde(default)]
    pub single_packs: Vec<SingleServantPackRecord>,
}

impl Default for WikiLocalizationConfigDocument {
    fn default() -> Self {
        Self {
            version: LOCALIZATION_CONFIG_VERSION,
            global_auto_update: GlobalAutoUpdateConfig::default(),
            display_preference: DisplayPreferenceConfig::default(),
            subscriptions: Vec::new(),
            single_packs: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WikiLocalizationMergedIndexEntry {
    pub modules: Vec<LocalizationModule>,
    pub source_labels: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name_cn: Option<String>,
    pub has_voice_jp: bool,
    pub has_zh: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WikiLocalizationMergedIndex {
    pub updated_at: String,
    pub servants: BTreeMap<String, WikiLocalizationMergedIndexEntry>,
}

// ============================================================================
// Sync / Import / Build / Export Input & Result DTOs
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoveResult {
    pub removed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SinglePackSourceMetaInput {
    pub source_kind: String, // "discussion" | "local_import"
    #[serde(default)]
    pub origin_url: Option<String>,
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscribeLocalizationRepoOptions {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub target_locale: Option<String>,
    #[serde(default)]
    pub enabled_modules: Option<Vec<LocalizationModule>>,
    #[serde(default)]
    pub sync_scope: Option<LocalizationSyncScope>,
    #[serde(default)]
    pub selected_servant_ids: Option<Vec<i64>>,
    #[serde(default)]
    pub auto_update_policy: Option<LocalizationAutoUpdatePolicy>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateLocalizationSubscriptionPatch {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub priority: Option<usize>,
    #[serde(default)]
    pub enabled_modules: Option<Vec<LocalizationModule>>,
    #[serde(default)]
    pub sync_scope: Option<LocalizationSyncScope>,
    #[serde(default)]
    pub selected_servant_ids: Option<Vec<i64>>,
    #[serde(default)]
    pub auto_update_policy: Option<LocalizationAutoUpdatePolicy>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalizationSyncConflictItem {
    pub svt_id: i64,
    pub field_key: String,
    /// "text" | "voice_jp"
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_label: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalizationRepoSyncResult {
    pub subscription: LocalizationRepoSubscriptionRecord,
    pub not_modified: bool,
    pub has_updates: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_approval: Option<bool>,
    pub commit_sha: Option<String>,
    pub added_servant_ids: Vec<i64>,
    pub updated_servant_ids: Vec<i64>,
    pub removed_servant_ids: Vec<i64>,
    pub fetched_files: usize,
    pub conflicts: Vec<LocalizationSyncConflictItem>,
    pub warnings: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalizationBatchSyncSummary {
    pub trigger: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skipped_reason: Option<String>,
    pub checked_count: usize,
    pub updated_repos: usize,
    pub pending_notification_repos: usize,
    pub total_added_servants: usize,
    pub total_updated_servants: usize,
    pub total_removed_servants: usize,
    pub total_conflicts: usize,
    pub results: Vec<LocalizationRepoSyncResult>,
    pub checked_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildServantPackMetaOverrides {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub target_locale: Option<String>,
    #[serde(default)]
    pub source_region: Option<String>,
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub license: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BuiltServantPackCounts {
    pub skill_fields: usize,
    pub lore_fields: usize,
    pub voice_jp_lines: usize,
    pub voice_zh_lines: usize,
    pub related_entity_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuiltServantLocalizationPack {
    pub pack: ServantLocalizationPack,
    pub byte_length: usize,
    pub counts: BuiltServantPackCounts,
    pub sanitized_warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportLocalizationRepoMetaInput {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub target_locale: Option<String>,
    #[serde(default)]
    pub default_region: Option<String>,
    #[serde(default)]
    pub maintainers: Option<Vec<String>>,
    #[serde(default)]
    pub license: Option<String>,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
    #[serde(default)]
    pub quality: Option<LocalizationQuality>,
}

// ============================================================================
// Disk Paths (<storage_root>/data/fgaa/wiki-localization/)
// ============================================================================

pub fn wiki_loc_root(data_root: &Path) -> PathBuf {
    data_root.join("data").join("fgaa").join("wiki-localization")
}

pub fn wiki_loc_config_path(data_root: &Path) -> PathBuf {
    wiki_loc_root(data_root).join("config.json")
}

pub fn wiki_loc_merged_index_path(data_root: &Path) -> PathBuf {
    wiki_loc_root(data_root).join("merged-index.json")
}

pub fn single_packs_dir(data_root: &Path) -> PathBuf {
    wiki_loc_root(data_root).join("single-packs")
}

pub fn single_pack_path(data_root: &Path, pack_id: &str) -> PathBuf {
    single_packs_dir(data_root).join(format!("{pack_id}.json"))
}

pub fn subscriptions_dir(data_root: &Path) -> PathBuf {
    wiki_loc_root(data_root).join("subscriptions")
}

pub fn subscription_dir(data_root: &Path, sub_id: &str) -> PathBuf {
    subscriptions_dir(data_root).join(sub_id)
}

pub fn subscription_servants_dir(data_root: &Path, sub_id: &str) -> PathBuf {
    subscription_dir(data_root, sub_id).join("servants")
}

pub fn subscription_servant_path(data_root: &Path, sub_id: &str, svt_id: i64) -> PathBuf {
    subscription_servants_dir(data_root, sub_id).join(format!("svt_{svt_id}.json"))
}

pub fn subscription_entities_dir(data_root: &Path, sub_id: &str) -> PathBuf {
    subscription_dir(data_root, sub_id).join("entities")
}

pub fn subscription_entity_path(data_root: &Path, sub_id: &str, kind: &str, id: i64) -> PathBuf {
    subscription_entities_dir(data_root, sub_id).join(format!("{kind}_{id}.json"))
}

fn validate_safe_id(label: &str, id: &str) -> Result<String, String> {
    let trimmed = id.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || trimmed.contains("..")
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err(format!("WIKI_LOC_INVALID_ID: Invalid {label} '{id}'"));
    }
    Ok(trimmed.to_string())
}

// ============================================================================
// Validation & Security Sanitization (§5.3)
// ============================================================================

pub fn is_valid_canonical_key(key: &str) -> bool {
    canonical_key_regex().is_match(key)
}

pub fn is_forbidden_repo_file_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    if lower.contains("..") || lower.contains('\\') || lower.contains('\0') {
        return true;
    }
    FORBIDDEN_EXTENSIONS.iter().any(|ext| lower.ends_with(ext))
}

pub fn classify_text_field_module(key: &str) -> Option<LocalizationModule> {
    if key.starts_with("lore:") {
        Some(LocalizationModule::BondLore)
    } else if key.starts_with("voice:") {
        Some(LocalizationModule::VoiceTranslationsZh)
    } else if key.starts_with("svt:")
        || key.starts_with("form:")
        || key.starts_with("np:")
        || key.starts_with("skill:")
        || key.starts_with("passive:")
        || key.starts_with("extra:")
        || key.starts_with("append:")
        || key.starts_with("overwriteGroup:")
        || key.starts_with("extraEvent:")
        || key.starts_with("trait:")
    {
        Some(LocalizationModule::BasicAndSkills)
    } else {
        None
    }
}

fn strip_disallowed_control_chars(input: &str) -> String {
    input
        .chars()
        .filter(|&c| !c.is_control() || matches!(c, '\n' | '\r' | '\t'))
        .collect()
}

fn contains_forbidden_binary_uri(input: &str) -> bool {
    let lower = input.to_ascii_lowercase();
    lower.contains("data:audio/") || lower.contains("data:image/")
}

fn validate_and_clean_text_value(field_name: &str, raw: &str) -> Result<String, String> {
    if contains_forbidden_binary_uri(raw) {
        return Err(format!(
            "WIKI_LOC_FORBIDDEN_PAYLOAD: Field '{field_name}' contains forbidden data:audio/ or data:image/ URI"
        ));
    }
    let cleaned = strip_disallowed_control_chars(raw);
    if cleaned.len() > MAX_SINGLE_FIELD_BYTES {
        return Err(format!(
            "WIKI_LOC_FIELD_TOO_LARGE: Field '{field_name}' exceeds 32 KiB limit ({} bytes)",
            cleaned.len()
        ));
    }
    Ok(cleaned)
}

fn validate_entity_kind(kind: &str) -> Result<&'static str, String> {
    match kind {
        "craftEssence" => Ok("craftEssence"),
        "commandCode" => Ok("commandCode"),
        "mysticCode" => Ok("mysticCode"),
        "item" => Ok("item"),
        other => Err(format!(
            "WIKI_LOC_INVALID_ENTITY_KIND: Unsupported entity kind '{other}'"
        )),
    }
}

fn validate_and_sanitize_text_map(
    raw_map: &BTreeMap<String, LocalizedTextValue>,
    allow_entity_only: bool,
) -> Result<(BTreeMap<String, LocalizedTextValue>, Vec<String>), String> {
    if raw_map.len() > MAX_TEXT_FIELDS {
        return Err(format!(
            "WIKI_LOC_TOO_MANY_FIELDS: textFields exceeds limit of {MAX_TEXT_FIELDS} entries"
        ));
    }
    let mut clean_map = BTreeMap::new();
    let warnings = Vec::new();
    for (k, val) in raw_map {
        if !is_valid_canonical_key(k) {
            return Err(format!(
                "WIKI_LOC_INVALID_KEY: Key '{k}' does not match canonical whitelist"
            ));
        }
        if allow_entity_only {
            let valid_prefix = k.starts_with("ce:")
                || k.starts_with("mc:")
                || k.starts_with("cc:")
                || k.starts_with("item:")
                || k.starts_with("skill:");
            if !valid_prefix {
                return Err(format!(
                    "WIKI_LOC_INVALID_KEY: Entity key '{k}' is not valid for related entity"
                ));
            }
        }
        let cleaned_val = match val {
            LocalizedTextValue::Plain(s) => {
                let c = validate_and_clean_text_value(k, s)?;
                LocalizedTextValue::Plain(c)
            }
            LocalizedTextValue::Rich(r) => {
                let c = validate_and_clean_text_value(k, &r.text)?;
                let sha = r
                    .source_text_sha256
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && s.len() <= 64 && s.chars().all(|ch| ch.is_ascii_hexdigit()))
                    .map(ToString::to_string);
                let model = r
                    .model
                    .as_deref()
                    .map(|m| validate_and_clean_text_value(&format!("{k}.model"), m))
                    .transpose()?;
                LocalizedTextValue::Rich(LocalizedTextRichEntry {
                    text: c,
                    source_text_sha256: sha,
                    quality: r.quality,
                    model,
                    updated_at: r.updated_at.clone(),
                })
            }
        };
        clean_map.insert(k.clone(), cleaned_val);
    }
    Ok((clean_map, warnings))
}

/// Unified strict security validator and sanitizer for single-servant packs (§5.3).
/// Rejects invalid schema, bad canonical keys, `data:audio/` / `data:image/`,
/// oversized fields (>32 KiB), excessive counts (>2,000 textFields / >500 voiceTranscripts),
/// and strips disallowed control characters.
pub fn validate_and_sanitize_localization_pack(
    pack: &ServantLocalizationPack,
) -> Result<(ServantLocalizationPack, Vec<String>), String> {
    if pack.schema_version != 1 {
        return Err(format!(
            "WIKI_LOC_UNSUPPORTED_VERSION: Unsupported schemaVersion {}",
            pack.schema_version
        ));
    }
    if pack.kind != "fgaa.servantLocalizationPack" {
        return Err(format!(
            "WIKI_LOC_INVALID_KIND: Expected kind 'fgaa.servantLocalizationPack', got '{}'",
            pack.kind
        ));
    }
    if pack.servant.svt_id <= 0 {
        return Err("WIKI_LOC_INVALID_SERVANT: servant.svtId must be > 0".into());
    }

    let mut warnings = Vec::new();
    let mut clean = pack.clone();

    // Clean servant metadata strings
    if let Some(ref s) = clean.servant.name_jp {
        clean.servant.name_jp = Some(validate_and_clean_text_value("servant.nameJp", s)?);
    }
    if let Some(ref s) = clean.servant.name_cn {
        clean.servant.name_cn = Some(validate_and_clean_text_value("servant.nameCn", s)?);
    }

    // Clean pack meta strings
    if let Some(ref s) = clean.meta.title {
        clean.meta.title = Some(validate_and_clean_text_value("meta.title", s)?);
    }
    if let Some(ref s) = clean.meta.description {
        clean.meta.description = Some(validate_and_clean_text_value("meta.description", s)?);
    }
    if let Some(ref s) = clean.meta.author {
        clean.meta.author = Some(validate_and_clean_text_value("meta.author", s)?);
    }
    if let Some(ref s) = clean.meta.translator_model {
        clean.meta.translator_model = Some(validate_and_clean_text_value("meta.translatorModel", s)?);
    }
    if let Some(ref s) = clean.meta.asr_model {
        clean.meta.asr_model = Some(validate_and_clean_text_value("meta.asrModel", s)?);
    }
    if let Some(ref s) = clean.meta.license {
        clean.meta.license = Some(validate_and_clean_text_value("meta.license", s)?);
    }
    if clean.meta.target_locale != "zh-CN" && clean.meta.target_locale != "zh-TW" {
        clean.meta.target_locale = "zh-CN".into();
    }

    let mut detected_modules: BTreeSet<LocalizationModule> = BTreeSet::new();

    // Validate textFields
    if let Some(ref tf) = clean.text_fields {
        let (clean_tf, w) = validate_and_sanitize_text_map(tf, false)?;
        warnings.extend(w);
        for key in clean_tf.keys() {
            if let Some(m) = classify_text_field_module(key) {
                detected_modules.insert(m);
            }
        }
        clean.text_fields = Some(clean_tf);
    }

    // Validate voiceTranscripts
    if let Some(ref vt) = clean.voice_transcripts {
        if vt.len() > MAX_VOICE_TRANSCRIPTS {
            return Err(format!(
                "WIKI_LOC_TOO_MANY_VOICES: voiceTranscripts exceeds limit of {MAX_VOICE_TRANSCRIPTS} entries"
            ));
        }
        let mut clean_vt = BTreeMap::new();
        for (voice_key, entry) in vt {
            let synthetic_key = format!("voice:{voice_key}:subtitle");
            if voice_key.trim().is_empty() || !is_valid_canonical_key(&synthetic_key) {
                return Err(format!(
                    "WIKI_LOC_INVALID_VOICE_KEY: Voice key '{voice_key}' contains disallowed characters"
                ));
            }
            let text_jp = validate_and_clean_text_value(&format!("voiceTranscripts.{voice_key}.textJp"), &entry.text_jp)?;
            let notes = entry
                .notes
                .as_deref()
                .map(|n| validate_and_clean_text_value(&format!("voiceTranscripts.{voice_key}.notes"), n))
                .transpose()?;
            let model_version = entry
                .model_version
                .as_deref()
                .map(|m| validate_and_clean_text_value(&format!("voiceTranscripts.{voice_key}.modelVersion"), m))
                .transpose()?;
            let audio_sha = entry
                .audio_content_sha256
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty() && s.len() <= 128 && s.chars().all(|c| c.is_ascii_hexdigit()))
                .map(ToString::to_string);
            clean_vt.insert(
                voice_key.clone(),
                CommunityVoiceTranscriptEntry {
                    voice_ids: entry.voice_ids.clone(),
                    audio_content_sha256: audio_sha,
                    text_jp,
                    origin: entry.origin,
                    model_version,
                    unreliable: entry.unreliable,
                    notes,
                    updated_at: entry.updated_at.clone(),
                },
            );
        }
        if !clean_vt.is_empty() {
            detected_modules.insert(LocalizationModule::VoiceTranscriptsJp);
        }
        clean.voice_transcripts = Some(clean_vt);
    }

    // Validate relatedEntities
    if let Some(ref rels) = clean.related_entities {
        let mut clean_rels = Vec::with_capacity(rels.len());
        for ent in rels {
            let valid_kind = validate_entity_kind(&ent.kind)?;
            if ent.id <= 0 {
                return Err("WIKI_LOC_INVALID_ENTITY: relatedEntity id must be > 0".into());
            }
            let (clean_fields, w) = validate_and_sanitize_text_map(&ent.text_fields, true)?;
            warnings.extend(w);
            let name_jp = ent
                .name_jp
                .as_deref()
                .map(|s| validate_and_clean_text_value("relatedEntity.nameJp", s))
                .transpose()?;
            let name_cn = ent
                .name_cn
                .as_deref()
                .map(|s| validate_and_clean_text_value("relatedEntity.nameCn", s))
                .transpose()?;
            clean_rels.push(RelatedEntityLocalizationPatch {
                kind: valid_kind.to_string(),
                id: ent.id,
                name_jp,
                name_cn,
                text_fields: clean_fields,
            });
        }
        clean.related_entities = Some(clean_rels);
    }

    if !detected_modules.is_empty() {
        clean.meta.modules = detected_modules.into_iter().collect();
    }

    Ok((clean, warnings))
}

pub fn validate_and_sanitize_entity_patch(
    patch: &RelatedEntityLocalizationPatch,
) -> Result<(RelatedEntityLocalizationPatch, Vec<String>), String> {
    let valid_kind = validate_entity_kind(&patch.kind)?;
    if patch.id <= 0 {
        return Err("WIKI_LOC_INVALID_ENTITY: entity id must be > 0".into());
    }
    let (clean_fields, warnings) = validate_and_sanitize_text_map(&patch.text_fields, true)?;
    let name_jp = patch
        .name_jp
        .as_deref()
        .map(|s| validate_and_clean_text_value("entity.nameJp", s))
        .transpose()?;
    let name_cn = patch
        .name_cn
        .as_deref()
        .map(|s| validate_and_clean_text_value("entity.nameCn", s))
        .transpose()?;
    Ok((
        RelatedEntityLocalizationPatch {
            kind: valid_kind.to_string(),
            id: patch.id,
            name_jp,
            name_cn,
            text_fields: clean_fields,
        },
        warnings,
    ))
}

fn scrub_sensitive_string(label: &str, input: &str, warnings: &mut Vec<String>) -> String {
    let mut out = input.to_string();
    if sensitive_path_regex().is_match(&out) {
        out = sensitive_path_regex()
            .replace_all(&out, "[REDACTED_PATH]")
            .into_owned();
        warnings.push(match current_app_lang() {
            AppLang::ZhCn => format!("{label}: 已自动剥离本机文件路径"),
            AppLang::ZhTw => format!("{label}: 已自動移除本機檔案路徑"),
            AppLang::EnUs => format!("{label}: Automatically stripped local file path"),
            AppLang::JaJp => format!("{label}: ローカルファイルパスを自動除去しました"),
            AppLang::KoKr => format!("{label}: 로컬 파일 경로를 자동으로 제거했습니다"),
        });
    }
    if sensitive_secret_regex().is_match(&out) {
        out = sensitive_secret_regex()
            .replace_all(&out, "[REDACTED_SECRET]")
            .into_owned();
        warnings.push(match current_app_lang() {
            AppLang::ZhCn => format!("{label}: 已自动剥离疑似 API Key / Token 凭据"),
            AppLang::ZhTw => format!("{label}: 已自動移除疑似 API Key / Token 憑證"),
            AppLang::EnUs => format!("{label}: Automatically stripped suspected API Key / Token credentials"),
            AppLang::JaJp => format!("{label}: API キーまたはトークンと思われる認証情報を自動除去しました"),
            AppLang::KoKr => format!("{label}: API Key / Token 자격 증명으로 의심되는 문자열을 자동으로 제거했습니다"),
        });
    }
    out
}

/// Strips local Windows/Android/Unix paths, API keys, tokens, and internal identifiers
/// before sharing a localization pack to Discussions or exporting a GitHub repo bundle (§5.3 #3).
pub fn sanitize_pack_for_release(
    pack: &ServantLocalizationPack,
) -> Result<(ServantLocalizationPack, Vec<String>), String> {
    let (mut clean, mut warnings) = validate_and_sanitize_localization_pack(pack)?;

    if let Some(ref t) = clean.meta.title {
        clean.meta.title = Some(scrub_sensitive_string("meta.title", t, &mut warnings));
    }
    if let Some(ref d) = clean.meta.description {
        clean.meta.description = Some(scrub_sensitive_string("meta.description", d, &mut warnings));
    }
    if let Some(ref a) = clean.meta.author {
        clean.meta.author = Some(scrub_sensitive_string("meta.author", a, &mut warnings));
    }
    if let Some(ref m) = clean.meta.translator_model {
        clean.meta.translator_model = Some(scrub_sensitive_string("meta.translatorModel", m, &mut warnings));
    }
    if let Some(ref m) = clean.meta.asr_model {
        clean.meta.asr_model = Some(scrub_sensitive_string("meta.asrModel", m, &mut warnings));
    }
    if let Some(ref mut tf) = clean.text_fields {
        for (k, v) in tf.iter_mut() {
            match v {
                LocalizedTextValue::Plain(s) => {
                    *s = scrub_sensitive_string(k, s, &mut warnings);
                }
                LocalizedTextValue::Rich(r) => {
                    r.text = scrub_sensitive_string(k, &r.text, &mut warnings);
                    if let Some(ref m) = r.model {
                        r.model = Some(scrub_sensitive_string(&format!("{k}.model"), m, &mut warnings));
                    }
                }
            }
        }
    }
    if let Some(ref mut vt) = clean.voice_transcripts {
        for (vk, entry) in vt.iter_mut() {
            entry.text_jp = scrub_sensitive_string(&format!("voice.{vk}.textJp"), &entry.text_jp, &mut warnings);
            if let Some(ref n) = entry.notes {
                entry.notes = Some(scrub_sensitive_string(&format!("voice.{vk}.notes"), n, &mut warnings));
            }
            if let Some(ref mv) = entry.model_version {
                entry.model_version = Some(scrub_sensitive_string(&format!("voice.{vk}.modelVersion"), mv, &mut warnings));
            }
        }
    }
    if let Some(ref mut rels) = clean.related_entities {
        for rel in rels.iter_mut() {
            for (k, v) in rel.text_fields.iter_mut() {
                match v {
                    LocalizedTextValue::Plain(s) => {
                        *s = scrub_sensitive_string(k, s, &mut warnings);
                    }
                    LocalizedTextValue::Rich(r) => {
                        r.text = scrub_sensitive_string(k, &r.text, &mut warnings);
                    }
                }
            }
        }
    }

    Ok((clean, warnings))
}

fn filter_pack_by_modules(
    pack: &ServantLocalizationPack,
    selected_modules: &[LocalizationModule],
) -> ServantLocalizationPack {
    let allowed: HashSet<LocalizationModule> = if selected_modules.is_empty() {
        LocalizationModule::ALL.into_iter().collect()
    } else {
        selected_modules.iter().copied().collect()
    };

    let mut out = pack.clone();
    if let Some(ref tf) = pack.text_fields {
        let filtered: BTreeMap<String, LocalizedTextValue> = tf
            .iter()
            .filter(|(k, _)| {
                classify_text_field_module(k).is_some_and(|m| allowed.contains(&m))
            })
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        out.text_fields = if filtered.is_empty() {
            None
        } else {
            Some(filtered)
        };
    }
    if !allowed.contains(&LocalizationModule::VoiceTranscriptsJp) {
        out.voice_transcripts = None;
    }
    if !allowed.contains(&LocalizationModule::BondLore) {
        out.related_entities = None;
    }

    let mut present_modules = BTreeSet::new();
    if let Some(ref tf) = out.text_fields {
        for k in tf.keys() {
            if let Some(m) = classify_text_field_module(k) {
                present_modules.insert(m);
            }
        }
    }
    if out
        .voice_transcripts
        .as_ref()
        .is_some_and(|vt| !vt.is_empty())
    {
        present_modules.insert(LocalizationModule::VoiceTranscriptsJp);
    }
    out.meta.modules = present_modules.into_iter().collect();
    out
}

// ============================================================================
// Config Persistence & Merged Index Maintenance
// ============================================================================

pub fn load_config_from_root(root: &Path) -> Result<WikiLocalizationConfigDocument, String> {
    let _guard = LOCALIZATION_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    load_config_unlocked(root)
}

fn load_config_unlocked(root: &Path) -> Result<WikiLocalizationConfigDocument, String> {
    let path = wiki_loc_config_path(root);
    if !path.exists() {
        return Ok(WikiLocalizationConfigDocument::default());
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("WIKI_LOC_CONFIG_READ: {e}"))?;
    let mut cfg: WikiLocalizationConfigDocument =
        serde_json::from_str(&raw).map_err(|e| format!("WIKI_LOC_CONFIG_CORRUPT: {e}"))?;
    if cfg.version != LOCALIZATION_CONFIG_VERSION {
        return Err(format!(
            "WIKI_LOC_CONFIG_VERSION: Unsupported config version {}",
            cfg.version
        ));
    }
    if cfg.global_auto_update.min_interval_hours == 0 {
        cfg.global_auto_update.min_interval_hours = 6;
    }
    // Keep subscription priority indices normalized
    for (idx, sub) in cfg.subscriptions.iter_mut().enumerate() {
        sub.priority = idx;
    }
    Ok(cfg)
}

fn save_config_unlocked(
    root: &Path,
    cfg: &mut WikiLocalizationConfigDocument,
) -> Result<(), String> {
    cfg.version = LOCALIZATION_CONFIG_VERSION;
    if cfg.global_auto_update.min_interval_hours == 0 {
        cfg.global_auto_update.min_interval_hours = 6;
    }
    for (idx, sub) in cfg.subscriptions.iter_mut().enumerate() {
        sub.priority = idx;
    }
    let path = wiki_loc_config_path(root);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("WIKI_LOC_CONFIG_WRITE: {e}"))?;
    }
    if path.exists() {
        if let Ok(prev) = fs::read_to_string(&path) {
            let _ = atomic_write(&path.with_extension("json.bak"), &prev);
        }
    }
    let serialized = serde_json::to_string_pretty(cfg)
        .map_err(|e| format!("WIKI_LOC_CONFIG_SERIALIZE: {e}"))?;
    atomic_write(&path, &serialized)
}

pub fn save_config_to_root(
    root: &Path,
    mut config: WikiLocalizationConfigDocument,
) -> Result<WikiLocalizationConfigDocument, String> {
    let _guard = LOCALIZATION_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    for sub in &mut config.subscriptions {
        sub.repo_ref = validate_repo_ref(&sub.repo_ref)?;
    }
    // Sort by explicit priority if caller reordered priorities, preserving relative order on ties
    let mut indexed: Vec<(usize, LocalizationRepoSubscriptionRecord)> =
        config.subscriptions.into_iter().enumerate().collect();
    indexed.sort_by_key(|(orig_idx, sub)| (sub.priority, *orig_idx));
    config.subscriptions = indexed
        .into_iter()
        .enumerate()
        .map(|(new_idx, (_, mut sub))| {
            sub.priority = new_idx;
            sub
        })
        .collect();
    save_config_unlocked(root, &mut config)?;
    let _ = rebuild_merged_index_unlocked(root, &config);
    Ok(config)
}

pub fn set_servant_override_in_root(
    root: &Path,
    svt_id: i64,
    override_val: Option<ServantLocalizationOverride>,
) -> Result<WikiLocalizationConfigDocument, String> {
    if svt_id <= 0 {
        return Err("WIKI_LOC_INVALID_SERVANT: svtId must be > 0".into());
    }
    let _guard = LOCALIZATION_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut cfg = load_config_unlocked(root)?;
    let key = svt_id.to_string();
    match override_val {
        Some(ov)
            if ov.enabled.is_some()
                || ov.pinned_pack_id.as_deref().is_some_and(|s| !s.is_empty())
                || ov.prefer_local_ai.is_some() =>
        {
            cfg.display_preference.servant_overrides.insert(key, ov);
        }
        _ => {
            cfg.display_preference.servant_overrides.remove(&key);
        }
    }
    save_config_unlocked(root, &mut cfg)?;
    let _ = rebuild_merged_index_unlocked(root, &cfg);
    Ok(cfg)
}

fn load_pack_file(path: &Path) -> Option<ServantLocalizationPack> {
    let raw = fs::read(path).ok()?;
    serde_json::from_slice::<ServantLocalizationPack>(&raw).ok()
}

fn load_entity_patch_file(path: &Path) -> Option<RelatedEntityLocalizationPatch> {
    let raw = fs::read(path).ok()?;
    serde_json::from_slice::<RelatedEntityLocalizationPatch>(&raw).ok()
}

/// Rebuilds `<storage_root>/data/fgaa/wiki-localization/merged-index.json` for fast list-page badges.
pub fn rebuild_merged_index_from_root(root: &Path) -> Result<WikiLocalizationMergedIndex, String> {
    let _guard = LOCALIZATION_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let cfg = load_config_unlocked(root)?;
    rebuild_merged_index_unlocked(root, &cfg)
}

fn rebuild_merged_index_unlocked(
    root: &Path,
    cfg: &WikiLocalizationConfigDocument,
) -> Result<WikiLocalizationMergedIndex, String> {
    let mut acc: BTreeMap<
        i64,
        (
            BTreeSet<LocalizationModule>,
            Vec<String>,
            Option<String>,
            bool,
            bool,
        ),
    > = BTreeMap::new();

    let mut add_source_pack = |svt_id: i64,
                               label: &str,
                               allowed_modules: &[LocalizationModule],
                               pack: &ServantLocalizationPack| {
        let allowed: HashSet<LocalizationModule> = allowed_modules.iter().copied().collect();
        let entry = acc.entry(svt_id).or_insert_with(|| {
            (BTreeSet::new(), Vec::new(), None, false, false)
        });
        let mut contributed = false;
        if let Some(ref tf) = pack.text_fields {
            for (k, v) in tf {
                if let Some(m) = classify_text_field_module(k) {
                    if allowed.contains(&m) {
                        entry.0.insert(m);
                        entry.4 = true; // has_zh
                        contributed = true;
                        if k == "svt:name" && entry.2.is_none() && !v.text().trim().is_empty() {
                            entry.2 = Some(v.text().trim().to_string());
                        }
                    }
                }
            }
        }
        if allowed.contains(&LocalizationModule::BasicAndSkills) && entry.2.is_none() {
            if let Some(ref cn) = pack.servant.name_cn {
                if !cn.trim().is_empty() {
                    entry.2 = Some(cn.trim().to_string());
                }
            }
        }
        if allowed.contains(&LocalizationModule::VoiceTranscriptsJp) {
            if let Some(ref vt) = pack.voice_transcripts {
                if !vt.is_empty() {
                    entry.0.insert(LocalizationModule::VoiceTranscriptsJp);
                    entry.3 = true; // has_voice_jp
                    contributed = true;
                }
            }
        }
        if contributed && !entry.1.iter().any(|l| l == label) {
            entry.1.push(label.to_string());
        }
    };

    // 1. Enabled single packs (higher priority for name_cn)
    for sp in cfg.single_packs.iter().filter(|p| p.enabled) {
        if let Some(pack) = load_pack_file(&single_pack_path(root, &sp.pack_id)) {
            add_source_pack(sp.svt_id, &sp.title, &sp.enabled_modules, &pack);
        }
    }

    // 2. Enabled subscriptions in priority order
    let mut subs: Vec<&LocalizationRepoSubscriptionRecord> =
        cfg.subscriptions.iter().filter(|s| s.enabled).collect();
    subs.sort_by_key(|s| s.priority);
    for sub in subs {
        let dir = subscription_servants_dir(root, &sub.id);
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        let mut paths: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("json"))
            .collect();
        paths.sort();
        for path in paths {
            if let Some(pack) = load_pack_file(&path) {
                add_source_pack(pack.servant.svt_id, &sub.name, &sub.enabled_modules, &pack);
            }
        }
    }

    let servants: BTreeMap<String, WikiLocalizationMergedIndexEntry> = acc
        .into_iter()
        .filter(|(svt_id, _)| {
            // Respect per-servant enabled == Some(false) override
            cfg.display_preference
                .servant_overrides
                .get(&svt_id.to_string())
                .and_then(|o| o.enabled)
                != Some(false)
        })
        .map(|(svt_id, (modules, source_labels, name_cn, has_voice_jp, has_zh))| {
            (
                svt_id.to_string(),
                WikiLocalizationMergedIndexEntry {
                    modules: modules.into_iter().collect(),
                    source_labels,
                    name_cn,
                    has_voice_jp,
                    has_zh,
                },
            )
        })
        .collect();

    let index = WikiLocalizationMergedIndex {
        updated_at: Utc::now().to_rfc3339(),
        servants,
    };
    let path = wiki_loc_merged_index_path(root);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("WIKI_LOC_INDEX_WRITE: {e}"))?;
    }
    let serialized = serde_json::to_string_pretty(&index)
        .map_err(|e| format!("WIKI_LOC_INDEX_SERIALIZE: {e}"))?;
    atomic_write(&path, &serialized)?;
    Ok(index)
}

pub fn get_merged_index_from_root(root: &Path) -> Result<WikiLocalizationMergedIndex, String> {
    let path = wiki_loc_merged_index_path(root);
    if path.exists() {
        if let Ok(raw) = fs::read_to_string(&path) {
            if let Ok(idx) = serde_json::from_str::<WikiLocalizationMergedIndex>(&raw) {
                return Ok(idx);
            }
        }
    }
    rebuild_merged_index_from_root(root)
}

// ============================================================================
// WikiLocalizationResolver: Non-Destructive Layered Merge Engine (§2.2)
// ============================================================================

#[derive(Debug, Default)]
pub struct ResolveServantContext {
    /// Fields confirmed to already have official CN/TW text -> skipped so official CN wins.
    pub official_cn_fields: HashSet<String>,
    /// Voice keys that already have official upstream JP subtitle -> skipped so upstream JP wins.
    pub upstream_voice_jp_keys: HashSet<String>,
    /// Current upstream JP text SHA-256 (16-char or full hex) per canonical key for stale detection.
    pub upstream_source_hashes: HashMap<String, String>,
}

struct CommunitySourcePack {
    source_id: String,
    source_kind: String, // "single_pack" | "subscription"
    label: String,
    quality: LocalizationQuality,
    author: Option<String>,
    origin_url: Option<String>,
    updated_at: Option<String>,
    enabled_modules: HashSet<LocalizationModule>,
    pack: ServantLocalizationPack,
}

#[derive(Clone)]
struct VoiceCandidate {
    text_jp: String,
    origin: VoiceTranscriptOrigin,
    provenance: FieldProvenance,
    voice_ids: Option<Vec<String>>,
    audio_content_sha256: Option<String>,
    unreliable: Option<bool>,
    notes: Option<String>,
    is_local_manual: bool,
    is_local_asr: bool,
    is_pinned: bool,
    source_order: usize,
}

pub fn resolve_servant_from_root(
    root: &Path,
    svt_id: i64,
) -> Result<ResolvedServantLocalization, String> {
    resolve_servant_from_root_with_context(root, svt_id, &ResolveServantContext::default())
}

pub fn resolve_servant_from_root_with_context(
    root: &Path,
    svt_id: i64,
    ctx: &ResolveServantContext,
) -> Result<ResolvedServantLocalization, String> {
    let cfg = load_config_from_root(root)?;
    let override_opt = cfg
        .display_preference
        .servant_overrides
        .get(&svt_id.to_string())
        .cloned();

    // Load local AI translation & manual fields (read-only)
    let ai_record = get_ai_translation_from_root(root, "servant", svt_id).ok().flatten();
    let manual_fields: BTreeMap<String, String> = ai_record
        .as_ref()
        .and_then(|r| r.manual_fields.as_ref())
        .map(|m| m.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
        .unwrap_or_default();

    // If user disabled overlay for this servant, return empty resolved overlays (official upstream only)
    if override_opt.as_ref().and_then(|o| o.enabled) == Some(false) {
        return Ok(ResolvedServantLocalization {
            svt_id,
            text_fields: BTreeMap::new(),
            voice_transcripts: BTreeMap::new(),
            active_sources: Vec::new(),
            manual_fields,
            r#override: override_opt,
        });
    }

    // Load local voice ASR transcripts (read-only)
    let local_voice = voice_store::load_servant_transcripts(root, svt_id);

    // Collect community sources in priority order: pinnedPack -> singlePacks -> enabled subscriptions
    let pinned_id = override_opt
        .as_ref()
        .and_then(|o| o.pinned_pack_id.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut community_sources: Vec<CommunitySourcePack> = Vec::new();
    for sp in cfg.single_packs.iter().filter(|p| p.enabled && p.svt_id == svt_id) {
        if let Some(pack) = load_pack_file(&single_pack_path(root, &sp.pack_id)) {
            community_sources.push(CommunitySourcePack {
                source_id: sp.pack_id.clone(),
                source_kind: "single_pack".into(),
                label: sp.title.clone(),
                quality: sp.quality,
                author: sp.author.clone().or_else(|| pack.meta.author.clone()),
                origin_url: sp.origin_url.clone(),
                updated_at: Some(pack.meta.updated_at.clone()),
                enabled_modules: sp.enabled_modules.iter().copied().collect(),
                pack,
            });
        }
    }

    let mut subs: Vec<&LocalizationRepoSubscriptionRecord> =
        cfg.subscriptions.iter().filter(|s| s.enabled).collect();
    subs.sort_by_key(|s| s.priority);
    for sub in subs {
        let p = subscription_servant_path(root, &sub.id, svt_id);
        if let Some(pack) = load_pack_file(&p) {
            community_sources.push(CommunitySourcePack {
                source_id: sub.id.clone(),
                source_kind: "subscription".into(),
                label: sub.name.clone(),
                quality: pack.meta.quality,
                author: pack.meta.author.clone(),
                origin_url: sub
                    .discussion_url
                    .clone()
                    .or_else(|| Some(sub.repo_ref.canonical_url.clone())),
                updated_at: Some(pack.meta.updated_at.clone()),
                enabled_modules: sub.enabled_modules.iter().copied().collect(),
                pack,
            });
        }
    }

    // Move pinned pack/subscription to index 0 if present
    if let Some(pid) = pinned_id {
        if let Some(pos) = community_sources.iter().position(|s| s.source_id == pid) {
            let pinned = community_sources.remove(pos);
            community_sources.insert(0, pinned);
        }
    }

    let prefer_local_ai = override_opt
        .as_ref()
        .and_then(|o| o.prefer_local_ai)
        .unwrap_or(cfg.display_preference.default_text_priority == DefaultTextPriority::LocalAiFirst);

    let mut text_fields: BTreeMap<String, ResolvedTextField> = BTreeMap::new();
    let mut active_source_modules: BTreeMap<String, BTreeSet<LocalizationModule>> = BTreeMap::new();
    let mut source_meta_lookup: HashMap<String, ResolvedServantActiveSource> = HashMap::new();

    let mut record_active_source =
        |id: &str,
         kind: &str,
         label: &str,
         quality: Option<LocalizationQuality>,
         origin_url: Option<String>,
         module: LocalizationModule| {
            active_source_modules
                .entry(id.to_string())
                .or_default()
                .insert(module);
            source_meta_lookup
                .entry(id.to_string())
                .or_insert_with(|| ResolvedServantActiveSource {
                    id: id.to_string(),
                    kind: kind.to_string(),
                    label: label.to_string(),
                    quality,
                    origin_url,
                    modules: Vec::new(),
                });
        };

    // Helper: check if sourceTextSha256 is stale against ctx.upstream_source_hashes
    let compute_stale = |key: &str, entry_sha: Option<&str>| -> Option<bool> {
        let esha = entry_sha?;
        let current = ctx.upstream_source_hashes.get(key)?;
        let matches = current.eq_ignore_ascii_case(esha)
            || (esha.len() >= 8
                && current.len() >= esha.len()
                && current[..esha.len()].eq_ignore_ascii_case(esha))
            || (current.len() >= 8
                && esha.len() >= current.len()
                && esha[..current.len()].eq_ignore_ascii_case(current));
        if matches {
            Some(false)
        } else {
            Some(true)
        }
    };

    // Helper to apply local AI layer
    let apply_local_ai = |text_fields: &mut BTreeMap<String, ResolvedTextField>,
                          ai_rec: &Option<WikiAiTranslationRecord>,
                          record_fn: &mut dyn FnMut(
                              &str,
                              &str,
                              &str,
                              Option<LocalizationQuality>,
                              Option<String>,
                              LocalizationModule,
                          )| {
        let Some(rec) = ai_rec.as_ref().filter(|r| r.enabled) else {
            return;
        };
        for (k, v) in &rec.fields {
            if ctx.official_cn_fields.contains(k) || text_fields.contains_key(k) {
                continue;
            }
            if v.trim().is_empty() {
                continue;
            }
            text_fields.insert(
                k.clone(),
                ResolvedTextField {
                    text: v.clone(),
                    provenance: FieldProvenance {
                        source_kind: "local_ai".into(),
                        source_id: Some("local_ai".into()),
                        source_label: tr(
                            "本机 AI 翻译",
                            "本機 AI 翻譯",
                            "Local AI Translation",
                            "ローカル AI 翻訳",
                            "로컬 AI 번역",
                        )
                        .into(),
                        quality: Some(LocalizationQuality::AiGenerated),
                        origin: None,
                        author: None,
                        model: if rec.model.trim().is_empty() {
                            None
                        } else {
                            Some(rec.model.clone())
                        },
                        origin_url: None,
                        updated_at: Some(rec.updated_at.clone()),
                    },
                    stale: None,
                    source_text_sha256: None,
                },
            );
            if let Some(m) = classify_text_field_module(k) {
                record_fn(
                    "local_ai",
                    "local_ai",
                    tr(
                        "本机 AI 翻译",
                        "本機 AI 翻譯",
                        "Local AI Translation",
                        "ローカル AI 翻訳",
                        "로컬 AI 번역",
                    ),
                    Some(LocalizationQuality::AiGenerated),
                    None,
                    m,
                );
            }
        }
    };

    // Helper to apply community sources in priority order
    let apply_community_text = |text_fields: &mut BTreeMap<String, ResolvedTextField>,
                                sources: &[CommunitySourcePack],
                                record_fn: &mut dyn FnMut(
                                    &str,
                                    &str,
                                    &str,
                                    Option<LocalizationQuality>,
                                    Option<String>,
                                    LocalizationModule,
                                )| {
        for src in sources {
            let Some(ref tf) = src.pack.text_fields else {
                continue;
            };
            for (k, val) in tf {
                if ctx.official_cn_fields.contains(k) || text_fields.contains_key(k) {
                    continue;
                }
                let Some(module) = classify_text_field_module(k) else {
                    continue;
                };
                if !src.enabled_modules.contains(&module) {
                    continue;
                }
                let txt = val.text();
                if txt.trim().is_empty() {
                    continue;
                }
                let entry_sha = val.source_text_sha256().map(ToString::to_string);
                let stale = compute_stale(k, entry_sha.as_deref());
                let quality = val.quality().unwrap_or(src.quality);
                let model = val
                    .model()
                    .map(ToString::to_string)
                    .or_else(|| src.pack.meta.translator_model.clone());
                let updated_at = val
                    .updated_at()
                    .map(ToString::to_string)
                    .or_else(|| src.updated_at.clone());
                text_fields.insert(
                    k.clone(),
                    ResolvedTextField {
                        text: txt.to_string(),
                        provenance: FieldProvenance {
                            source_kind: src.source_kind.clone(),
                            source_id: Some(src.source_id.clone()),
                            source_label: src.label.clone(),
                            quality: Some(quality),
                            origin: None,
                            author: src.author.clone(),
                            model,
                            origin_url: src.origin_url.clone(),
                            updated_at,
                        },
                        stale,
                        source_text_sha256: entry_sha,
                    },
                );
                record_fn(
                    &src.source_id,
                    &src.source_kind,
                    &src.label,
                    Some(src.quality),
                    src.origin_url.clone(),
                    module,
                );
            }
        }
    };

    // Layer 1 (highest non-official): local_manual
    for (k, v) in &manual_fields {
        if ctx.official_cn_fields.contains(k) || v.trim().is_empty() {
            continue;
        }
        text_fields.insert(
            k.clone(),
            ResolvedTextField {
                text: v.clone(),
                provenance: FieldProvenance {
                    source_kind: "local_manual".into(),
                    source_id: Some("local_manual".into()),
                    source_label: tr(
                        "本机手动修订",
                        "本機手動修訂",
                        "Local Manual Edit",
                        "ローカル手動修正",
                        "로컬 수동 편집",
                    )
                    .into(),
                    quality: Some(LocalizationQuality::HumanProofread),
                    origin: None,
                    author: None,
                    model: None,
                    origin_url: None,
                    updated_at: ai_record.as_ref().map(|r| r.updated_at.clone()),
                },
                stale: None,
                source_text_sha256: None,
            },
        );
        if let Some(m) = classify_text_field_module(k) {
            record_active_source(
                "local_manual",
                "local_manual",
                tr(
                    "本机手动修订",
                    "本機手動修訂",
                    "Local Manual Edit",
                    "ローカル手動修正",
                    "로컬 수동 편집",
                ),
                Some(LocalizationQuality::HumanProofread),
                None,
                m,
            );
        }
    }

    // Layers 2 & 3: local_ai vs community (singlePacks + subscriptions)
    if prefer_local_ai {
        apply_local_ai(&mut text_fields, &ai_record, &mut record_active_source);
        apply_community_text(
            &mut text_fields,
            &community_sources,
            &mut record_active_source,
        );
    } else {
        apply_community_text(
            &mut text_fields,
            &community_sources,
            &mut record_active_source,
        );
        apply_local_ai(&mut text_fields, &ai_record, &mut record_active_source);
    }

    // ------------------------------------------------------------------------
    // Voice JP Transcripts Resolution (§2.2 B)
    // ------------------------------------------------------------------------
    let mut voice_candidates: BTreeMap<String, Vec<VoiceCandidate>> = BTreeMap::new();

    // Local voice ASR & local manual revisions
    for (vkey, rec) in &local_voice.records {
        if ctx.upstream_voice_jp_keys.contains(vkey) {
            continue;
        }
        if let Some(ref manual) = rec.manual_revision {
            if !manual.text.trim().is_empty() {
                voice_candidates
                    .entry(vkey.clone())
                    .or_default()
                    .push(VoiceCandidate {
                        text_jp: manual.text.clone(),
                        origin: VoiceTranscriptOrigin::HumanProofread,
                        provenance: FieldProvenance {
                            source_kind: "local_manual".into(),
                            source_id: Some("local_manual".into()),
                            source_label: tr(
                                "本机手动校对",
                                "本機手動校對",
                                "Local Manual Proofread",
                                "ローカル手動校正",
                                "로컬 수동 교정",
                            )
                            .into(),
                            quality: Some(LocalizationQuality::HumanProofread),
                            origin: Some("human_proofread".into()),
                            author: None,
                            model: manual.base_model_id.map(|m| m.as_str().to_string()),
                            origin_url: None,
                            updated_at: Some(manual.updated_at.clone()),
                        },
                        voice_ids: if rec.voice_ids.is_empty() {
                            None
                        } else {
                            Some(rec.voice_ids.clone())
                        },
                        audio_content_sha256: if rec.audio_content_sha256.is_empty() {
                            None
                        } else {
                            Some(rec.audio_content_sha256.clone())
                        },
                        unreliable: Some(false),
                        notes: None,
                        is_local_manual: true,
                        is_local_asr: false,
                        is_pinned: false,
                        source_order: 0,
                    });
            }
        }
        // Preferred local ASR model first, then any other local ASR model
        let mut model_order: Vec<&str> = Vec::new();
        if let Some(pref) = rec.preferred_model_id {
            model_order.push(pref.as_str());
        }
        for mid in [VoiceModelId::Kotoba.as_str(), VoiceModelId::Small.as_str()] {
            if !model_order.contains(&mid) {
                model_order.push(mid);
            }
        }
        for (m_idx, mid_str) in model_order.into_iter().enumerate() {
            let Some(mres) = rec.results_by_model.get(mid_str) else {
                continue;
            };
            if mres.text.trim().is_empty() {
                continue;
            }
            let origin = match mres.model_id {
                VoiceModelId::Kotoba => VoiceTranscriptOrigin::AsrKotoba,
                VoiceModelId::Small => VoiceTranscriptOrigin::AsrSmall,
            };
            voice_candidates
                .entry(vkey.clone())
                .or_default()
                .push(VoiceCandidate {
                    text_jp: mres.text.clone(),
                    origin,
                    provenance: FieldProvenance {
                        source_kind: "local_asr".into(),
                        source_id: Some(format!("local_asr:{mid_str}")),
                        source_label: match current_app_lang() {
                            AppLang::ZhCn => format!("本机转写 ({mid_str})"),
                            AppLang::ZhTw => format!("本機轉寫 ({mid_str})"),
                            AppLang::EnUs => format!("Local ASR ({mid_str})"),
                            AppLang::JaJp => format!("ローカル文字起こし ({mid_str})"),
                            AppLang::KoKr => format!("로컬 전사 ({mid_str})"),
                        },
                        quality: Some(LocalizationQuality::AsrRaw),
                        origin: Some(origin.as_str().into()),
                        author: None,
                        model: Some(mres.model_version.clone()),
                        origin_url: None,
                        updated_at: Some(mres.created_at.clone()),
                    },
                    voice_ids: if rec.voice_ids.is_empty() {
                        None
                    } else {
                        Some(rec.voice_ids.clone())
                    },
                    audio_content_sha256: if mres.audio_content_sha256.is_empty() {
                        None
                    } else {
                        Some(mres.audio_content_sha256.clone())
                    },
                    unreliable: Some(mres.unreliable),
                    notes: None,
                    is_local_manual: false,
                    is_local_asr: true,
                    is_pinned: false,
                    source_order: m_idx,
                });
        }
    }

    // Community voice transcripts
    for (src_idx, src) in community_sources.iter().enumerate() {
        if !src
            .enabled_modules
            .contains(&LocalizationModule::VoiceTranscriptsJp)
        {
            continue;
        }
        let Some(ref vt) = src.pack.voice_transcripts else {
            continue;
        };
        let is_pinned = pinned_id.is_some_and(|pid| pid == src.source_id);
        for (vkey, entry) in vt {
            if ctx.upstream_voice_jp_keys.contains(vkey) || entry.text_jp.trim().is_empty() {
                continue;
            }
            let quality = match entry.origin {
                VoiceTranscriptOrigin::HumanProofread => LocalizationQuality::HumanProofread,
                _ => src.quality,
            };
            voice_candidates
                .entry(vkey.clone())
                .or_default()
                .push(VoiceCandidate {
                    text_jp: entry.text_jp.clone(),
                    origin: entry.origin,
                    provenance: FieldProvenance {
                        source_kind: src.source_kind.clone(),
                        source_id: Some(src.source_id.clone()),
                        source_label: src.label.clone(),
                        quality: Some(quality),
                        origin: Some(entry.origin.as_str().into()),
                        author: src.author.clone(),
                        model: entry
                            .model_version
                            .clone()
                            .or_else(|| src.pack.meta.asr_model.clone()),
                        origin_url: src.origin_url.clone(),
                        updated_at: entry.updated_at.clone().or_else(|| src.updated_at.clone()),
                    },
                    voice_ids: entry.voice_ids.clone(),
                    audio_content_sha256: entry.audio_content_sha256.clone(),
                    unreliable: entry.unreliable,
                    notes: entry.notes.clone(),
                    is_local_manual: false,
                    is_local_asr: false,
                    is_pinned,
                    source_order: src_idx,
                });
        }
    }

    let voice_pref = cfg.display_preference.default_voice_jp_priority;
    let voice_priority_key = |c: &VoiceCandidate| -> (u8, usize) {
        if c.is_local_manual {
            return (0, 0);
        }
        match voice_pref {
            DefaultVoiceJpPriority::LocalAsrFirst => {
                if c.is_local_asr {
                    (1, c.source_order)
                } else if c.is_pinned {
                    (2, 10usize.saturating_sub(c.origin.rank() as usize))
                } else {
                    (
                        3 + (4u8.saturating_sub(c.origin.rank())),
                        c.source_order,
                    )
                }
            }
            DefaultVoiceJpPriority::CommunityProofreadFirst => {
                if !c.is_local_asr && c.origin == VoiceTranscriptOrigin::HumanProofread {
                    if c.is_pinned {
                        (1, 0)
                    } else {
                        (2, c.source_order)
                    }
                } else if c.is_local_asr {
                    (3, c.source_order)
                } else if c.is_pinned {
                    (4, 10usize.saturating_sub(c.origin.rank() as usize))
                } else {
                    (
                        5 + (4u8.saturating_sub(c.origin.rank())),
                        c.source_order,
                    )
                }
            }
        }
    };

    let mut voice_transcripts = BTreeMap::new();
    for (vkey, mut cands) in voice_candidates {
        if cands.is_empty() {
            continue;
        }
        cands.sort_by_key(&voice_priority_key);
        let winner = cands.remove(0);
        let alternatives: Vec<ResolvedVoiceTranscriptAlternative> = cands
            .into_iter()
            .map(|alt| ResolvedVoiceTranscriptAlternative {
                text_jp: alt.text_jp,
                origin: alt.origin.as_str().to_string(),
                source_label: alt.provenance.source_label,
                source_id: alt.provenance.source_id.unwrap_or_default(),
                author: alt.provenance.author,
                updated_at: alt.provenance.updated_at,
            })
            .collect();

        if let Some(ref sid) = winner.provenance.source_id {
            record_active_source(
                sid,
                &winner.provenance.source_kind,
                &winner.provenance.source_label,
                winner.provenance.quality,
                winner.provenance.origin_url.clone(),
                LocalizationModule::VoiceTranscriptsJp,
            );
        }

        voice_transcripts.insert(
            vkey,
            ResolvedVoiceTranscript {
                text_jp: winner.text_jp,
                provenance: winner.provenance,
                origin: winner.origin,
                voice_ids: winner.voice_ids,
                audio_content_sha256: winner.audio_content_sha256,
                unreliable: winner.unreliable,
                notes: winner.notes,
                alternatives,
            },
        );
    }

    let mut active_sources: Vec<ResolvedServantActiveSource> = source_meta_lookup
        .into_iter()
        .map(|(id, mut summary)| {
            if let Some(mods) = active_source_modules.get(&id) {
                summary.modules = mods.iter().copied().collect();
            }
            summary
        })
        .collect();
    active_sources.sort_by(|a, b| a.id.cmp(&b.id));

    Ok(ResolvedServantLocalization {
        svt_id,
        text_fields,
        voice_transcripts,
        active_sources,
        manual_fields,
        r#override: override_opt,
    })
}

pub fn resolve_entity_from_root(
    root: &Path,
    kind: &str,
    id: i64,
) -> Result<ResolvedEntityLocalization, String> {
    let valid_kind = validate_entity_kind(kind)?;
    let cfg = load_config_from_root(root)?;
    let ai_record = get_ai_translation_from_root(root, valid_kind, id)
        .ok()
        .flatten();
    let manual_fields: BTreeMap<String, String> = ai_record
        .as_ref()
        .and_then(|r| r.manual_fields.as_ref())
        .map(|m| m.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
        .unwrap_or_default();

    let mut text_fields = BTreeMap::new();
    let mut active_sources_map: BTreeMap<String, ResolvedServantActiveSource> = BTreeMap::new();

    // 1. Local manual fields
    for (k, v) in &manual_fields {
        if v.trim().is_empty() {
            continue;
        }
        text_fields.insert(
            k.clone(),
            ResolvedTextField {
                text: v.clone(),
                provenance: FieldProvenance {
                    source_kind: "local_manual".into(),
                    source_id: Some("local_manual".into()),
                    source_label: tr(
                        "本机手动修订",
                        "本機手動修訂",
                        "Local Manual Edit",
                        "ローカル手動修正",
                        "로컬 수동 편집",
                    )
                    .into(),
                    quality: Some(LocalizationQuality::HumanProofread),
                    origin: None,
                    author: None,
                    model: None,
                    origin_url: None,
                    updated_at: ai_record.as_ref().map(|r| r.updated_at.clone()),
                },
                stale: None,
                source_text_sha256: None,
            },
        );
        active_sources_map
            .entry("local_manual".into())
            .or_insert_with(|| ResolvedServantActiveSource {
                id: "local_manual".into(),
                kind: "local_manual".into(),
                label: tr(
                    "本机手动修订",
                    "本機手動修訂",
                    "Local Manual Edit",
                    "ローカル手動修正",
                    "로컬 수동 편집",
                )
                .into(),
                quality: Some(LocalizationQuality::HumanProofread),
                origin_url: None,
                modules: vec![LocalizationModule::BondLore],
            });
    }

    let prefer_local_ai =
        cfg.display_preference.default_text_priority == DefaultTextPriority::LocalAiFirst;

    let apply_ai = |text_fields: &mut BTreeMap<String, ResolvedTextField>,
                    active_sources_map: &mut BTreeMap<String, ResolvedServantActiveSource>| {
        if let Some(ref rec) = ai_record.as_ref().filter(|r| r.enabled) {
            for (k, v) in &rec.fields {
                if text_fields.contains_key(k) || v.trim().is_empty() {
                    continue;
                }
                text_fields.insert(
                    k.clone(),
                    ResolvedTextField {
                        text: v.clone(),
                        provenance: FieldProvenance {
                            source_kind: "local_ai".into(),
                            source_id: Some("local_ai".into()),
                            source_label: tr(
                                "本机 AI 翻译",
                                "本機 AI 翻譯",
                                "Local AI Translation",
                                "ローカル AI 翻訳",
                                "로컬 AI 번역",
                            )
                            .into(),
                            quality: Some(LocalizationQuality::AiGenerated),
                            origin: None,
                            author: None,
                            model: Some(rec.model.clone()),
                            origin_url: None,
                            updated_at: Some(rec.updated_at.clone()),
                        },
                        stale: None,
                        source_text_sha256: None,
                    },
                );
                active_sources_map
                    .entry("local_ai".into())
                    .or_insert_with(|| ResolvedServantActiveSource {
                        id: "local_ai".into(),
                        kind: "local_ai".into(),
                        label: tr(
                            "本机 AI 翻译",
                            "本機 AI 翻譯",
                            "Local AI Translation",
                            "ローカル AI 翻訳",
                            "로컬 AI 번역",
                        )
                        .into(),
                        quality: Some(LocalizationQuality::AiGenerated),
                        origin_url: None,
                        modules: vec![LocalizationModule::BondLore],
                    });
            }
        }
    };

    let apply_community = |text_fields: &mut BTreeMap<String, ResolvedTextField>,
                           active_sources_map: &mut BTreeMap<String, ResolvedServantActiveSource>| {
        // Check single packs' relatedEntities
        for sp in cfg.single_packs.iter().filter(|p| p.enabled) {
            if let Some(pack) = load_pack_file(&single_pack_path(root, &sp.pack_id)) {
                if let Some(rels) = pack.related_entities {
                    for rel in rels {
                        if rel.kind == valid_kind && rel.id == id {
                            for (k, v) in rel.text_fields {
                                if text_fields.contains_key(&k) || v.text().trim().is_empty() {
                                    continue;
                                }
                                text_fields.insert(
                                    k,
                                    ResolvedTextField {
                                        text: v.text().to_string(),
                                        provenance: FieldProvenance {
                                            source_kind: "single_pack".into(),
                                            source_id: Some(sp.pack_id.clone()),
                                            source_label: sp.title.clone(),
                                            quality: Some(v.quality().unwrap_or(sp.quality)),
                                            origin: None,
                                            author: sp.author.clone(),
                                            model: v.model().map(ToString::to_string),
                                            origin_url: sp.origin_url.clone(),
                                            updated_at: Some(pack.meta.updated_at.clone()),
                                        },
                                        stale: None,
                                        source_text_sha256: v.source_text_sha256().map(ToString::to_string),
                                    },
                                );
                                active_sources_map
                                    .entry(sp.pack_id.clone())
                                    .or_insert_with(|| ResolvedServantActiveSource {
                                        id: sp.pack_id.clone(),
                                        kind: "single_pack".into(),
                                        label: sp.title.clone(),
                                        quality: Some(sp.quality),
                                        origin_url: sp.origin_url.clone(),
                                        modules: vec![LocalizationModule::BondLore],
                                    });
                            }
                        }
                    }
                }
            }
        }
        // Check subscriptions' standalone entities/ & servant relatedEntities
        let mut subs: Vec<&LocalizationRepoSubscriptionRecord> =
            cfg.subscriptions.iter().filter(|s| s.enabled).collect();
        subs.sort_by_key(|s| s.priority);
        for sub in subs {
            let ent_path = subscription_entity_path(root, &sub.id, valid_kind, id);
            if let Some(rel) = load_entity_patch_file(&ent_path) {
                for (k, v) in rel.text_fields {
                    if text_fields.contains_key(&k) || v.text().trim().is_empty() {
                        continue;
                    }
                    text_fields.insert(
                        k,
                        ResolvedTextField {
                            text: v.text().to_string(),
                            provenance: FieldProvenance {
                                source_kind: "subscription".into(),
                                source_id: Some(sub.id.clone()),
                                source_label: sub.name.clone(),
                                quality: v.quality(),
                                origin: None,
                                author: None,
                                model: v.model().map(ToString::to_string),
                                origin_url: sub
                                    .discussion_url
                                    .clone()
                                    .or_else(|| Some(sub.repo_ref.canonical_url.clone())),
                                updated_at: sub.tracking.last_synced_at.clone(),
                            },
                            stale: None,
                            source_text_sha256: v.source_text_sha256().map(ToString::to_string),
                        },
                    );
                    active_sources_map
                        .entry(sub.id.clone())
                        .or_insert_with(|| ResolvedServantActiveSource {
                            id: sub.id.clone(),
                            kind: "subscription".into(),
                            label: sub.name.clone(),
                            quality: None,
                            origin_url: sub
                                .discussion_url
                                .clone()
                                .or_else(|| Some(sub.repo_ref.canonical_url.clone())),
                            modules: vec![LocalizationModule::BondLore],
                        });
                }
            }
        }
    };

    if prefer_local_ai {
        apply_ai(&mut text_fields, &mut active_sources_map);
        apply_community(&mut text_fields, &mut active_sources_map);
    } else {
        apply_community(&mut text_fields, &mut active_sources_map);
        apply_ai(&mut text_fields, &mut active_sources_map);
    }

    Ok(ResolvedEntityLocalization {
        kind: valid_kind.to_string(),
        id,
        text_fields,
        active_sources: active_sources_map.into_values().collect(),
        manual_fields,
    })
}

pub fn save_manual_field_in_root(
    root: &Path,
    kind: &str,
    id: i64,
    field_key: &str,
    text: Option<&str>,
) -> Result<ResolvedServantLocalization, String> {
    if !is_valid_canonical_key(field_key) {
        return Err(format!(
            "WIKI_LOC_INVALID_KEY: Field key '{field_key}' is not a valid canonical key"
        ));
    }
    let clean_text = text
        .map(|t| validate_and_clean_text_value(field_key, t))
        .transpose()?;
    save_manual_translation_field_in_root(root, kind, id, field_key, clean_text.as_deref())?;
    if kind == "servant" {
        resolve_servant_from_root(root, id)
    } else {
        let ent = resolve_entity_from_root(root, kind, id)?;
        Ok(ResolvedServantLocalization {
            svt_id: ent.id,
            text_fields: ent.text_fields,
            voice_transcripts: BTreeMap::new(),
            active_sources: ent.active_sources,
            manual_fields: ent.manual_fields,
            r#override: None,
        })
    }
}

// ============================================================================
// Single-Servant Pack Install / Remove (Non-Repo: Zero Subscription Tracking!)
// ============================================================================

pub fn import_single_pack_to_root(
    root: &Path,
    pack: &ServantLocalizationPack,
    source_meta: &SinglePackSourceMetaInput,
    selected_modules: &[LocalizationModule],
) -> Result<SingleServantPackRecord, String> {
    let source_kind = match source_meta.source_kind.as_str() {
        "discussion" => "discussion",
        "local_import" => "local_import",
        other => {
            return Err(format!(
                "WIKI_LOC_INVALID_SOURCE_KIND: Single pack sourceKind must be 'discussion' or 'local_import', got '{other}'"
            ))
        }
    };

    let (validated, _warnings) = validate_and_sanitize_localization_pack(pack)?;
    let filtered = filter_pack_by_modules(&validated, selected_modules);
    let enabled_modules = if selected_modules.is_empty() {
        if filtered.meta.modules.is_empty() {
            LocalizationModule::ALL.to_vec()
        } else {
            filtered.meta.modules.clone()
        }
    } else {
        selected_modules.to_vec()
    };

    let serialized = serde_json::to_string_pretty(&filtered)
        .map_err(|e| format!("WIKI_LOC_PACK_SERIALIZE: {e}"))?;
    let content_sha256 = sha256_hex(serialized.as_bytes());
    let pack_id = format!("sp_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    let installed_at = Utc::now().to_rfc3339();

    let servant_name = filtered
        .servant
        .name_cn
        .clone()
        .or_else(|| {
            filtered
                .text_fields
                .as_ref()
                .and_then(|tf| tf.get("svt:name"))
                .map(|v| v.text().to_string())
        })
        .or_else(|| filtered.servant.name_jp.clone())
        .unwrap_or_else(|| format!("Servant #{}", filtered.servant.svt_id));

    let title = source_meta
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| filtered.meta.title.clone())
        .unwrap_or_else(|| match current_app_lang() {
            AppLang::ZhCn => format!("{servant_name} 社区汉化包"),
            AppLang::ZhTw => format!("{servant_name} 社群漢化包"),
            AppLang::EnUs => format!("{servant_name} Community Localization Pack"),
            AppLang::JaJp => format!("{servant_name} コミュニティローカライズパック"),
            AppLang::KoKr => format!("{servant_name} 커뮤니티 번역 팩"),
        });

    let author = source_meta
        .author
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| filtered.meta.author.clone());

    let origin_url = source_meta
        .origin_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    let record = SingleServantPackRecord {
        pack_id: pack_id.clone(),
        svt_id: filtered.servant.svt_id,
        collection_no: filtered.servant.collection_no,
        servant_name,
        title,
        enabled: true,
        enabled_modules,
        quality: filtered.meta.quality,
        author,
        source_kind: source_kind.to_string(),
        origin_url,
        content_sha256,
        installed_at,
    };

    let _guard = LOCALIZATION_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let dir = single_packs_dir(root);
    fs::create_dir_all(&dir).map_err(|e| format!("WIKI_LOC_PACK_WRITE: {e}"))?;
    atomic_write(&single_pack_path(root, &pack_id), &serialized)?;

    let mut cfg = load_config_unlocked(root)?;
    // Strictly NEVER touches `cfg.subscriptions`!
    cfg.single_packs.insert(0, record.clone());
    save_config_unlocked(root, &mut cfg)?;
    let _ = rebuild_merged_index_unlocked(root, &cfg);
    Ok(record)
}

pub fn remove_single_pack_from_root(root: &Path, pack_id: &str) -> Result<RemoveResult, String> {
    let safe_id = validate_safe_id("packId", pack_id)?;
    let _guard = LOCALIZATION_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut cfg = load_config_unlocked(root)?;
    let before = cfg.single_packs.len();
    cfg.single_packs.retain(|p| p.pack_id != safe_id);
    let removed = cfg.single_packs.len() != before;
    let file_path = single_pack_path(root, &safe_id);
    if file_path.exists() {
        let _ = fs::remove_file(&file_path);
    }
    // Clear any pinnedPackId referencing this removed pack
    for ov in cfg.display_preference.servant_overrides.values_mut() {
        if ov.pinned_pack_id.as_deref() == Some(safe_id.as_str()) {
            ov.pinned_pack_id = None;
        }
    }
    if removed {
        save_config_unlocked(root, &mut cfg)?;
        let _ = rebuild_merged_index_unlocked(root, &cfg);
    }
    Ok(RemoveResult { removed })
}

// ============================================================================
// GitHub Repo Discovery, Inspection, Subscription & Incremental Sync (§3.3, §4)
// ============================================================================

fn join_repo_path(subpath: &str, rel_path: &str) -> String {
    if subpath.is_empty() {
        rel_path.to_string()
    } else {
        format!("{subpath}/{rel_path}")
    }
}

fn default_repo_display_name(repo_ref: &GitHubRepoRef) -> String {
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

fn extract_svt_id_from_rel_path(rel_path: &str) -> Option<i64> {
    let fname = rel_path.rsplit('/').next()?;
    let caps = svt_filename_regex().captures(fname)?;
    caps.get(1)?.as_str().parse::<i64>().ok().filter(|&id| id > 0)
}

fn is_auto_scan_localization_file(rel_path: &str) -> bool {
    let depth = rel_path.matches('/').count();
    if depth > 2 {
        return false;
    }
    if is_forbidden_repo_file_path(rel_path) {
        return false;
    }
    let lower = rel_path.to_ascii_lowercase();
    if lower == "fgaa-localization-repo.json" {
        return false;
    }
    let fname = rel_path.rsplit('/').next().unwrap_or(rel_path);
    let fname_lower = fname.to_ascii_lowercase();
    svt_filename_regex().is_match(fname) || fname_lower.ends_with(".fgaa-svt-loc.json")
}

struct DiscoveredServantCandidate {
    rel_path: String,
    blob_sha: String,
    svt_id: Option<i64>,
    collection_no: Option<i64>,
    name_jp: Option<String>,
    name_cn: Option<String>,
    modules: Vec<LocalizationModule>,
    quality: Option<LocalizationQuality>,
    expected_sha256: Option<String>,
}

struct DiscoveredEntityCandidate {
    rel_path: String,
    blob_sha: String,
    kind: String,
    id: i64,
    expected_sha256: Option<String>,
}

struct DiscoveredLocalizationRepo {
    discovery_mode: String,
    id: String,
    name: String,
    description: String,
    target_locale: String,
    maintainers: Option<Vec<String>>,
    manifest_raw: Option<LocalizationRepoManifest>,
    manifest_blob_sha: Option<String>,
    servants: Vec<DiscoveredServantCandidate>,
    entities: Vec<DiscoveredEntityCandidate>,
    warnings: Vec<String>,
}

async fn discover_localization_repo_entries(
    client: &GitHubClient,
    repo_ref: &GitHubRepoRef,
    commit_sha: &str,
    blobs: &[GitTreeBlob],
    token: Option<&str>,
    cached_manifest: Option<(&str, &Path)>,
) -> Result<DiscoveredLocalizationRepo, String> {
    let blob_map: HashMap<&str, &GitTreeBlob> = blobs.iter().map(|b| (b.path.as_str(), b)).collect();
    let mut warnings = Vec::new();

    if let Some(manifest_blob) = blob_map.get("fgaa-localization-repo.json") {
        let mut loaded_from_cache = None;
        if let Some((prev_sha, cache_path)) = cached_manifest {
            if prev_sha == manifest_blob.sha && cache_path.exists() {
                if let Ok(raw) = fs::read(cache_path) {
                    if let Ok(m) = serde_json::from_slice::<LocalizationRepoManifest>(&raw) {
                        loaded_from_cache = Some(m);
                    }
                }
            }
        }
        let manifest: LocalizationRepoManifest = if let Some(cached) = loaded_from_cache {
            cached
        } else {
            let manifest_path = join_repo_path(&repo_ref.subpath, "fgaa-localization-repo.json");
            let manifest_bytes = client
                .fetch_raw_file_bytes_limited(
                    &repo_ref.owner,
                    &repo_ref.repo,
                    commit_sha,
                    &manifest_path,
                    token,
                    2 * 1024 * 1024, // allow up to 2 MiB for large repo manifest index
                    None,
                )
                .await?;
            serde_json::from_slice(&manifest_bytes)
                .map_err(|e| format!("WIKI_LOC_MANIFEST_INVALID: {e}"))?
        };
        if manifest.schema_version != 1 {
            return Err(format!(
                "WIKI_LOC_MANIFEST_VERSION: Unsupported schemaVersion {}",
                manifest.schema_version
            ));
        }
        if manifest.kind != "fgaa.localizationRepo" {
            return Err(format!(
                "WIKI_LOC_MANIFEST_KIND: Expected kind 'fgaa.localizationRepo', got '{}'",
                manifest.kind
            ));
        }

        let mut servants = Vec::new();
        let mut seen_paths = HashSet::new();
        for item in &manifest.servants {
            if is_forbidden_repo_file_path(&item.path) {
                let raw_path = &item.path;
                warnings.push(match current_app_lang() {
                    AppLang::ZhCn => format!("已拒绝不安全或禁止扩展名的清单路径: {raw_path}"),
                    AppLang::ZhTw => format!("已拒絕不安全或禁止副檔名的清單路徑: {raw_path}"),
                    AppLang::EnUs => format!("Rejected unsafe or forbidden-extension manifest path: {raw_path}"),
                    AppLang::JaJp => format!("安全でないまたは禁止拡張子のマニフェストパスを拒否しました: {raw_path}"),
                    AppLang::KoKr => format!("안전하지 않거나 금지된 확장자의 매니페스트 경로를 거부했습니다: {raw_path}"),
                });
                continue;
            }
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
                    AppLang::ZhCn => format!("清单引用的文件不存在或已被安全策略跳过: {safe_rel}"),
                    AppLang::ZhTw => format!("清單參照的檔案不存在或已被安全策略略過: {safe_rel}"),
                    AppLang::EnUs => format!("File referenced by manifest does not exist or was skipped by security policy: {safe_rel}"),
                    AppLang::JaJp => format!("マニフェストが参照するファイルが存在しないかセキュリティポリシーによりスキップされました: {safe_rel}"),
                    AppLang::KoKr => format!("매니페스트가 참조하는 파일이 없거나 보안 정책에 의해 건너뛰어졌습니다: {safe_rel}"),
                });
                continue;
            };
            if blob
                .size
                .is_some_and(|sz| sz as usize > MAX_LOCALIZATION_SINGLE_FILE_BYTES)
            {
                let sz = blob.size.unwrap_or(0);
                warnings.push(match current_app_lang() {
                    AppLang::ZhCn => format!("已跳过超过 512 KiB 上限的从者文件: {safe_rel} ({sz} bytes)"),
                    AppLang::ZhTw => format!("已略過超過 512 KiB 上限的從者檔案: {safe_rel} ({sz} bytes)"),
                    AppLang::EnUs => format!("Skipped servant file exceeding 512 KiB limit: {safe_rel} ({sz} bytes)"),
                    AppLang::JaJp => format!("512 KiB 上限を超えるサーヴァントファイルをスキップしました: {safe_rel} ({sz} bytes)"),
                    AppLang::KoKr => format!("512 KiB 한도를 초과하는 서번트 파일을 건너뛰었습니다: {safe_rel} ({sz} bytes)"),
                });
                continue;
            }
            servants.push(DiscoveredServantCandidate {
                rel_path: safe_rel,
                blob_sha: blob.sha.clone(),
                svt_id: Some(item.svt_id),
                collection_no: item.collection_no,
                name_jp: item.name_jp.clone(),
                name_cn: item.name_cn.clone(),
                modules: item.modules.clone(),
                quality: Some(item.quality),
                expected_sha256: item.sha256.clone(),
            });
        }

        let mut entities = Vec::new();
        if let Some(ref manifest_entities) = manifest.entities {
            for ent in manifest_entities {
                if validate_entity_kind(&ent.kind).is_err() || is_forbidden_repo_file_path(&ent.path)
                {
                    let raw_path = &ent.path;
                    warnings.push(match current_app_lang() {
                        AppLang::ZhCn => format!("已跳过不安全实体清单项: {raw_path}"),
                        AppLang::ZhTw => format!("已略過不安全實體清單項目: {raw_path}"),
                        AppLang::EnUs => format!("Skipped unsafe entity manifest item: {raw_path}"),
                        AppLang::JaJp => format!("安全でないエンティティマニフェスト項目をスキップしました: {raw_path}"),
                        AppLang::KoKr => format!("안전하지 않은 엔티티 매니페스트 항목을 건너뛰었습니다: {raw_path}"),
                    });
                    continue;
                }
                let Ok(safe_rel) = normalize_relative_subpath(&ent.path) else {
                    let raw_path = &ent.path;
                    warnings.push(match current_app_lang() {
                        AppLang::ZhCn => format!("已跳过不安全实体路径: {raw_path}"),
                        AppLang::ZhTw => format!("已略過不安全實體路徑: {raw_path}"),
                        AppLang::EnUs => format!("Skipped unsafe entity path: {raw_path}"),
                        AppLang::JaJp => format!("安全でないエンティティパスをスキップしました: {raw_path}"),
                        AppLang::KoKr => format!("안전하지 않은 엔티티 경로를 건너뛰었습니다: {raw_path}"),
                    });
                    continue;
                };
                if safe_rel.is_empty() || !seen_paths.insert(safe_rel.clone()) {
                    continue;
                }
                let Some(blob) = blob_map.get(safe_rel.as_str()) else {
                    warnings.push(match current_app_lang() {
                        AppLang::ZhCn => format!("实体文件不存在或已跳过: {safe_rel}"),
                        AppLang::ZhTw => format!("實體檔案不存在或已略過: {safe_rel}"),
                        AppLang::EnUs => format!("Entity file does not exist or was skipped: {safe_rel}"),
                        AppLang::JaJp => format!("エンティティファイルが存在しないかスキップされました: {safe_rel}"),
                        AppLang::KoKr => format!("엔티티 파일이 없거나 건너뛰어졌습니다: {safe_rel}"),
                    });
                    continue;
                };
                if blob
                    .size
                    .is_some_and(|sz| sz as usize > MAX_LOCALIZATION_SINGLE_FILE_BYTES)
                {
                    warnings.push(match current_app_lang() {
                        AppLang::ZhCn => format!("已跳过超过 512 KiB 上限的实体文件: {safe_rel}"),
                        AppLang::ZhTw => format!("已略過超過 512 KiB 上限的實體檔案: {safe_rel}"),
                        AppLang::EnUs => format!("Skipped entity file exceeding 512 KiB limit: {safe_rel}"),
                        AppLang::JaJp => format!("512 KiB 上限を超えるエンティティファイルをスキップしました: {safe_rel}"),
                        AppLang::KoKr => format!("512 KiB 한도를 초과하는 엔티티 파일을 건너뛰었습니다: {safe_rel}"),
                    });
                    continue;
                }
                entities.push(DiscoveredEntityCandidate {
                    rel_path: safe_rel,
                    blob_sha: blob.sha.clone(),
                    kind: ent.kind.clone(),
                    id: ent.id,
                    expected_sha256: ent.sha256.clone(),
                });
            }
        }

        let name = if manifest.name.trim().is_empty() {
            default_repo_display_name(repo_ref)
        } else {
            manifest.name.trim().to_string()
        };
        let id = if manifest.id.trim().is_empty() {
            format!("{}-{}", repo_ref.owner, repo_ref.repo)
        } else {
            manifest.id.clone()
        };
        let target_locale = if manifest.target_locale == "zh-TW" {
            "zh-TW".to_string()
        } else {
            "zh-CN".to_string()
        };

        Ok(DiscoveredLocalizationRepo {
            discovery_mode: "explicit_manifest".into(),
            id,
            name,
            description: manifest.description.clone(),
            target_locale,
            maintainers: manifest.maintainers.clone(),
            manifest_raw: Some(manifest),
            manifest_blob_sha: Some(manifest_blob.sha.clone()),
            servants,
            entities,
            warnings,
        })
    } else {
        // Strategy B: Zero-config auto-scan (max depth 2, preferring servants/)
        let mut servants = Vec::new();
        for blob in blobs {
            if !is_auto_scan_localization_file(&blob.path) {
                continue;
            }
            if blob
                .size
                .is_some_and(|sz| sz as usize > MAX_LOCALIZATION_SINGLE_FILE_BYTES)
            {
                let blob_path = &blob.path;
                let sz = blob.size.unwrap_or(0);
                warnings.push(match current_app_lang() {
                    AppLang::ZhCn => format!("已跳过超过 512 KiB 上限的文件: {blob_path} ({sz} bytes)"),
                    AppLang::ZhTw => format!("已略過超過 512 KiB 上限的檔案: {blob_path} ({sz} bytes)"),
                    AppLang::EnUs => format!("Skipped file exceeding 512 KiB limit: {blob_path} ({sz} bytes)"),
                    AppLang::JaJp => format!("512 KiB 上限を超えるファイルをスキップしました: {blob_path} ({sz} bytes)"),
                    AppLang::KoKr => format!("512 KiB 한도를 초과하는 파일을 건너뛰었습니다: {blob_path} ({sz} bytes)"),
                });
                continue;
            }
            servants.push(DiscoveredServantCandidate {
                rel_path: blob.path.clone(),
                blob_sha: blob.sha.clone(),
                svt_id: extract_svt_id_from_rel_path(&blob.path),
                collection_no: None,
                name_jp: None,
                name_cn: None,
                modules: LocalizationModule::ALL.to_vec(),
                quality: None,
                expected_sha256: None,
            });
        }
        // Prefer `servants/` files first in ordering
        servants.sort_by(|a, b| {
            let a_in_svt = a.rel_path.starts_with("servants/");
            let b_in_svt = b.rel_path.starts_with("servants/");
            b_in_svt.cmp(&a_in_svt).then_with(|| a.rel_path.cmp(&b.rel_path))
        });

        Ok(DiscoveredLocalizationRepo {
            discovery_mode: "auto_scan".into(),
            id: format!("{}-{}", repo_ref.owner, repo_ref.repo),
            name: default_repo_display_name(repo_ref),
            description: String::new(),
            target_locale: "zh-CN".into(),
            maintainers: Some(vec![repo_ref.owner.clone()]),
            manifest_raw: None,
            manifest_blob_sha: None,
            servants,
            entities: Vec::new(),
            warnings,
        })
    }
}

/// Used by `fgaa_ugc_inspect_github_repo` when `expectedKind == "wiki_localization_repo"`.
pub async fn inspect_localization_repo_in_blobs(
    client: &GitHubClient,
    repo_ref: &GitHubRepoRef,
    commit_sha: &str,
    blobs: &[GitTreeBlob],
    token: Option<&str>,
) -> Result<LocalizationRepoInspectSummary, String> {
    let discovered = discover_localization_repo_entries(
        client,
        repo_ref,
        commit_sha,
        blobs,
        token,
        None,
    )
    .await?;

    let mut module_cov = BTreeSet::new();
    let mut preview_servants = Vec::new();
    for item in &discovered.servants {
        for m in &item.modules {
            module_cov.insert(*m);
        }
        if preview_servants.len() < MAX_PREVIEW_SERVANTS {
            preview_servants.push(LocalizationRepoPreviewServant {
                svt_id: item.svt_id.unwrap_or(0),
                collection_no: item.collection_no,
                name_jp: item.name_jp.clone(),
                name_cn: item.name_cn.clone(),
                modules: item.modules.clone(),
                quality: item.quality,
            });
        }
    }

    Ok(LocalizationRepoInspectSummary {
        discovery_mode: discovered.discovery_mode,
        id: discovered.id,
        name: discovered.name,
        description: discovered.description,
        target_locale: discovered.target_locale,
        maintainers: discovered.maintainers,
        servant_count: discovered.servants.len(),
        entity_count: if discovered.entities.is_empty() {
            None
        } else {
            Some(discovered.entities.len())
        },
        module_coverage: module_cov.into_iter().collect(),
        preview_servants,
        warnings: discovered.warnings,
    })
}

fn should_include_servant_for_scope(
    svt_id: Option<i64>,
    scope: LocalizationSyncScope,
    selected_ids: Option<&[i64]>,
    missing_official_override: Option<&HashSet<i64>>,
) -> bool {
    match scope {
        LocalizationSyncScope::AllServants => true,
        LocalizationSyncScope::SelectedServants => match (svt_id, selected_ids) {
            (Some(id), Some(sel)) => sel.contains(&id),
            (None, _) => true, // unknown until fetched
            _ => false,
        },
        LocalizationSyncScope::MissingOfficialOnly => {
            let Some(id) = svt_id else {
                return true;
            };
            if let Some(set) = missing_official_override {
                return set.contains(&id);
            }
            // Query loaded Chaldea data; if Chaldea data is not loaded on disk, default to true
            // so brand-new devices still get localization packs.
            chaldea_data::servant_missing_official_cn_if_loaded(id).unwrap_or(true)
        }
    }
}

fn detect_pack_conflicts_with_local_manual(
    root: &Path,
    sub_label: &str,
    pack: &ServantLocalizationPack,
) -> Vec<LocalizationSyncConflictItem> {
    let mut conflicts = Vec::new();
    let svt_id = pack.servant.svt_id;

    // 1. Check local manual Chinese text edits in `ai-translations/servant_<svtId>.json`
    if let Ok(Some(ai_rec)) = get_ai_translation_from_root(root, "servant", svt_id) {
        if let Some(manual_map) = ai_rec.manual_fields {
            if let Some(ref tf) = pack.text_fields {
                for (field_key, local_manual_text) in manual_map {
                    if let Some(remote_val) = tf.get(&field_key) {
                        if remote_val.text().trim() != local_manual_text.trim() {
                            conflicts.push(LocalizationSyncConflictItem {
                                svt_id,
                                field_key,
                                kind: "text".into(),
                                local_text: Some(local_manual_text),
                                remote_text: Some(remote_val.text().to_string()),
                                source_label: Some(sub_label.to_string()),
                            });
                        }
                    }
                }
            }
        }
    }

    // 2. Check local manual voice JP revisions in `voice-asr/transcripts/svt_<svtId>.json`
    if let Some(ref remote_vt) = pack.voice_transcripts {
        let local_vt = voice_store::load_servant_transcripts(root, svt_id);
        for (voice_key, local_rec) in local_vt.records {
            if let Some(manual_rev) = local_rec.manual_revision {
                if let Some(remote_entry) = remote_vt.get(&voice_key) {
                    if remote_entry.text_jp.trim() != manual_rev.text.trim() {
                        conflicts.push(LocalizationSyncConflictItem {
                            svt_id,
                            field_key: voice_key,
                            kind: "voice_jp".into(),
                            local_text: Some(manual_rev.text),
                            remote_text: Some(remote_entry.text_jp.clone()),
                            source_label: Some(sub_label.to_string()),
                        });
                    }
                }
            }
        }
    }

    conflicts
}

pub async fn subscribe_repo_service(
    root: &Path,
    repo_ref: &GitHubRepoRef,
    discussion_url: Option<String>,
    options: Option<SubscribeLocalizationRepoOptions>,
    inherited_proxy: Option<String>,
    endpoints: GitHubEndpoints,
    missing_official_override: Option<&HashSet<i64>>,
) -> Result<LocalizationRepoSyncResult, String> {
    let valid_ref = validate_repo_ref(repo_ref)?;
    let opts = options.unwrap_or_default();

    let sub_id = {
        let _guard = LOCALIZATION_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut cfg = load_config_unlocked(root)?;
        // Deduplicate by canonical_url if already subscribed
        if let Some(existing) = cfg
            .subscriptions
            .iter()
            .find(|s| s.repo_ref.canonical_url.eq_ignore_ascii_case(&valid_ref.canonical_url))
        {
            existing.id.clone()
        } else {
            let new_id = format!("sub_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
            let priority = cfg.subscriptions.len();
            let sub = LocalizationRepoSubscriptionRecord {
                id: new_id.clone(),
                name: opts
                    .name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string)
                    .unwrap_or_else(|| default_repo_display_name(&valid_ref)),
                description: opts.description.unwrap_or_default(),
                enabled: true,
                priority,
                repo_ref: valid_ref,
                discussion_url: discussion_url
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string),
                target_locale: opts.target_locale.unwrap_or_else(default_target_locale),
                enabled_modules: opts
                    .enabled_modules
                    .filter(|v| !v.is_empty())
                    .unwrap_or_else(default_all_modules),
                sync_scope: opts.sync_scope.unwrap_or_default(),
                selected_servant_ids: opts.selected_servant_ids,
                auto_update_policy: opts.auto_update_policy.unwrap_or_default(),
                tracking: LocalizationRepoTrackingState::default(),
                stats: LocalizationRepoStats::default(),
            };
            cfg.subscriptions.push(sub);
            save_config_unlocked(root, &mut cfg)?;
            new_id
        }
    };

    sync_repo_service(
        root,
        &sub_id,
        true,
        Some("apply"),
        inherited_proxy,
        endpoints,
        missing_official_override,
    )
    .await
}

pub fn update_subscription_in_root(
    root: &Path,
    sub_id: &str,
    patch: UpdateLocalizationSubscriptionPatch,
) -> Result<LocalizationRepoSubscriptionRecord, String> {
    let safe_id = validate_safe_id("subId", sub_id)?;
    let _guard = LOCALIZATION_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut cfg = load_config_unlocked(root)?;
    let pos = cfg
        .subscriptions
        .iter()
        .position(|s| s.id == safe_id)
        .ok_or_else(|| format!("WIKI_LOC_SUB_NOT_FOUND: Subscription '{safe_id}' not found"))?;

    let mut target_priority = None;
    {
        let sub = &mut cfg.subscriptions[pos];
        if let Some(name) = patch.name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            sub.name = name.to_string();
        }
        if let Some(enabled) = patch.enabled {
            sub.enabled = enabled;
        }
        if let Some(p) = patch.priority {
            target_priority = Some(p);
        }
        if let Some(mods) = patch.enabled_modules {
            if !mods.is_empty() {
                sub.enabled_modules = mods;
            }
        }
        if let Some(scope) = patch.sync_scope {
            sub.sync_scope = scope;
        }
        if let Some(sel) = patch.selected_servant_ids {
            sub.selected_servant_ids = Some(sel);
        }
        if let Some(policy) = patch.auto_update_policy {
            sub.auto_update_policy = policy;
        }
    }

    if let Some(new_idx) = target_priority {
        let item = cfg.subscriptions.remove(pos);
        let bounded = new_idx.min(cfg.subscriptions.len());
        cfg.subscriptions.insert(bounded, item);
    }

    save_config_unlocked(root, &mut cfg)?;
    let _ = rebuild_merged_index_unlocked(root, &cfg);

    cfg.subscriptions
        .into_iter()
        .find(|s| s.id == safe_id)
        .ok_or_else(|| "WIKI_LOC_SUB_NOT_FOUND".to_string())
}

pub fn unsubscribe_repo_from_root(root: &Path, sub_id: &str) -> Result<RemoveResult, String> {
    let safe_id = validate_safe_id("subId", sub_id)?;
    let _guard = LOCALIZATION_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut cfg = load_config_unlocked(root)?;
    let before = cfg.subscriptions.len();
    cfg.subscriptions.retain(|s| s.id != safe_id);
    let removed = cfg.subscriptions.len() != before;

    // Delete isolated subscription directory completely (NEVER touches ai-translations/ or voice-asr/)
    let dir = subscription_dir(root, &safe_id);
    if dir.exists() {
        let _ = fs::remove_dir_all(&dir);
    }

    // Clear any pinnedPackId referencing this unsubscribed repo
    for ov in cfg.display_preference.servant_overrides.values_mut() {
        if ov.pinned_pack_id.as_deref() == Some(safe_id.as_str()) {
            ov.pinned_pack_id = None;
        }
    }

    if removed {
        save_config_unlocked(root, &mut cfg)?;
        let _ = rebuild_merged_index_unlocked(root, &cfg);
    }
    Ok(RemoveResult { removed })
}

fn record_sync_error_and_backoff(
    root: &Path,
    sub_id: &str,
    err_msg: &str,
) -> Result<LocalizationRepoSubscriptionRecord, String> {
    let _guard = LOCALIZATION_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut cfg = load_config_unlocked(root)?;
    let now = Utc::now();
    let sub = cfg
        .subscriptions
        .iter_mut()
        .find(|s| s.id == sub_id)
        .ok_or_else(|| format!("WIKI_LOC_SUB_NOT_FOUND: Subscription '{sub_id}' not found"))?;
    sub.tracking.last_checked_at = Some(now.to_rfc3339());
    sub.tracking.last_error = Some(err_msg.to_string());
    sub.tracking.consecutive_errors = sub.tracking.consecutive_errors.saturating_add(1);
    let shift = sub.tracking.consecutive_errors.saturating_sub(1).min(8);
    let backoff_mins = (MIN_BACKOFF_MINUTES.saturating_mul(1i64 << shift)).min(MAX_BACKOFF_MINUTES);
    sub.tracking.next_retry_after = Some((now + ChronoDuration::minutes(backoff_mins)).to_rfc3339());
    let cloned = sub.clone();
    save_config_unlocked(root, &mut cfg)?;
    Ok(cloned)
}

pub async fn sync_repo_service(
    root: &Path,
    sub_id: &str,
    force: bool,
    apply_mode: Option<&str>,
    inherited_proxy: Option<String>,
    endpoints: GitHubEndpoints,
    missing_official_override: Option<&HashSet<i64>>,
) -> Result<LocalizationRepoSyncResult, String> {
    let safe_id = validate_safe_id("subId", sub_id)?;
    let sub = {
        let cfg = load_config_from_root(root)?;
        cfg.subscriptions
            .into_iter()
            .find(|s| s.id == safe_id)
            .ok_or_else(|| format!("WIKI_LOC_SUB_NOT_FOUND: Subscription '{safe_id}' not found"))?
    };

    let client = GitHubClient::from_root(root, inherited_proxy, endpoints)?;
    let token = get_active_token_for_requests(root)?;
    let now = Utc::now();
    let now_iso = now.to_rfc3339();

    let (resolved_repo_ref, resolved_ref) = match client
        .resolve_repo_ref_with_branch_disambiguation(&sub.repo_ref, token.as_deref())
        .await
    {
        Ok(res) => res,
        Err(err) => {
            let updated_sub = record_sync_error_and_backoff(root, &safe_id, &err)?;
            return Ok(LocalizationRepoSyncResult {
                subscription: updated_sub,
                not_modified: false,
                has_updates: false,
                pending_approval: None,
                commit_sha: sub.tracking.last_commit_sha.clone(),
                added_servant_ids: vec![],
                updated_servant_ids: vec![],
                removed_servant_ids: vec![],
                fetched_files: 0,
                conflicts: vec![],
                warnings: vec![],
                error: Some(err),
            });
        }
    };

    let if_none_match = if force {
        None
    } else {
        sub.tracking.etag.as_deref()
    };

    let head = match client
        .fetch_commit_head(
            &resolved_repo_ref.owner,
            &resolved_repo_ref.repo,
            &resolved_ref,
            if_none_match,
            token.as_deref(),
        )
        .await
    {
        Ok(h) => h,
        Err(err) => {
            let updated_sub = record_sync_error_and_backoff(root, &safe_id, &err)?;
            return Ok(LocalizationRepoSyncResult {
                subscription: updated_sub,
                not_modified: false,
                has_updates: false,
                pending_approval: None,
                commit_sha: sub.tracking.last_commit_sha.clone(),
                added_servant_ids: vec![],
                updated_servant_ids: vec![],
                removed_servant_ids: vec![],
                fetched_files: 0,
                conflicts: vec![],
                warnings: vec![],
                error: Some(err),
            });
        }
    };

    // Fast path 1: HTTP 304 Not Modified or identical commit SHA -> 0 raw fetches!
    if head.not_modified
        || (!force
            && sub.tracking.last_synced_at.is_some()
            && head
                .commit_sha
                .as_deref()
                .is_some_and(|sha| sub.tracking.last_commit_sha.as_deref() == Some(sha)))
    {
        let updated_sub = {
            let _guard = LOCALIZATION_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            let mut cfg = load_config_unlocked(root)?;
            let s = cfg
                .subscriptions
                .iter_mut()
                .find(|s| s.id == safe_id)
                .ok_or_else(|| "WIKI_LOC_SUB_NOT_FOUND".to_string())?;
            s.tracking.last_checked_at = Some(now_iso);
            s.tracking.last_error = None;
            s.tracking.consecutive_errors = 0;
            s.tracking.next_retry_after = None;
            if let Some(etag) = head.etag {
                s.tracking.etag = Some(etag);
            }
            let c = s.clone();
            save_config_unlocked(root, &mut cfg)?;
            c
        };
        return Ok(LocalizationRepoSyncResult {
            subscription: updated_sub.clone(),
            not_modified: true,
            has_updates: false,
            pending_approval: None,
            commit_sha: updated_sub.tracking.last_commit_sha.clone(),
            added_servant_ids: vec![],
            updated_servant_ids: vec![],
            removed_servant_ids: vec![],
            fetched_files: 0,
            conflicts: vec![],
            warnings: vec![],
            error: None,
        });
    }

    let commit_sha = head
        .commit_sha
        .ok_or_else(|| "UGC_API_PARSE_ERROR: Missing commit sha".to_string())?;
    let tree_sha = head.tree_sha.unwrap_or_else(|| commit_sha.clone());

    let (blobs, mut warnings) = match client
        .fetch_subtree_blobs_with_limits(
            &resolved_repo_ref.owner,
            &resolved_repo_ref.repo,
            &tree_sha,
            &resolved_repo_ref.subpath,
            token.as_deref(),
            RepoFetchLimits::WIKI_LOCALIZATION,
        )
        .await
    {
        Ok(res) => res,
        Err(err) => {
            let updated_sub = record_sync_error_and_backoff(root, &safe_id, &err)?;
            return Ok(LocalizationRepoSyncResult {
                subscription: updated_sub,
                not_modified: false,
                has_updates: false,
                pending_approval: None,
                commit_sha: Some(commit_sha),
                added_servant_ids: vec![],
                updated_servant_ids: vec![],
                removed_servant_ids: vec![],
                fetched_files: 0,
                conflicts: vec![],
                warnings: vec![],
                error: Some(err),
            });
        }
    };

    let subtree_fingerprint = compute_subtree_fingerprint(&blobs);

    // Fast path 2: commit changed elsewhere in repo, target subpath unchanged -> 0 raw fetches!
    if !force
        && sub.tracking.last_synced_at.is_some()
        && sub.tracking.subtree_fingerprint.as_deref() == Some(subtree_fingerprint.as_str())
    {
        let updated_sub = {
            let _guard = LOCALIZATION_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            let mut cfg = load_config_unlocked(root)?;
            let s = cfg
                .subscriptions
                .iter_mut()
                .find(|s| s.id == safe_id)
                .ok_or_else(|| "WIKI_LOC_SUB_NOT_FOUND".to_string())?;
            s.tracking.last_commit_sha = Some(commit_sha.clone());
            s.tracking.last_tree_sha = Some(tree_sha);
            s.tracking.etag = head.etag.or_else(|| s.tracking.etag.clone());
            s.tracking.last_checked_at = Some(now_iso);
            s.tracking.last_error = None;
            s.tracking.consecutive_errors = 0;
            s.tracking.next_retry_after = None;
            let c = s.clone();
            save_config_unlocked(root, &mut cfg)?;
            c
        };
        return Ok(LocalizationRepoSyncResult {
            subscription: updated_sub,
            not_modified: false,
            has_updates: false,
            pending_approval: None,
            commit_sha: Some(commit_sha),
            added_servant_ids: vec![],
            updated_servant_ids: vec![],
            removed_servant_ids: vec![],
            fetched_files: 0,
            conflicts: vec![],
            warnings,
            error: None,
        });
    }

    // Discover manifest / auto-scan candidates (reusing manifest-cache.json when blobSha is unchanged!)
    let manifest_cache_path = subscription_dir(root, &safe_id).join("manifest-cache.json");
    let cached_manifest_hint = if !force {
        sub.tracking
            .manifest_blob_sha
            .as_deref()
            .map(|sha| (sha, manifest_cache_path.as_path()))
    } else {
        None
    };
    let discovered = match discover_localization_repo_entries(
        &client,
        &resolved_repo_ref,
        &commit_sha,
        &blobs,
        token.as_deref(),
        cached_manifest_hint,
    )
    .await
    {
        Ok(d) => d,
        Err(err) => {
            let updated_sub = record_sync_error_and_backoff(root, &safe_id, &err)?;
            return Ok(LocalizationRepoSyncResult {
                subscription: updated_sub,
                not_modified: false,
                has_updates: false,
                pending_approval: None,
                commit_sha: Some(commit_sha),
                added_servant_ids: vec![],
                updated_servant_ids: vec![],
                removed_servant_ids: vec![],
                fetched_files: 0,
                conflicts: vec![],
                warnings,
                error: Some(err),
            });
        }
    };
    warnings.extend(discovered.warnings);

    // Filter servants by syncScope and enabledModules
    let enabled_mod_set: HashSet<LocalizationModule> = sub.enabled_modules.iter().copied().collect();
    let filtered_servants: Vec<DiscoveredServantCandidate> = discovered
        .servants
        .into_iter()
        .filter(|cand| {
            if !should_include_servant_for_scope(
                cand.svt_id,
                sub.sync_scope,
                sub.selected_servant_ids.as_deref(),
                missing_official_override,
            ) {
                return false;
            }
            if !cand.modules.is_empty()
                && !cand.modules.iter().any(|m| enabled_mod_set.contains(m))
            {
                return false;
            }
            true
        })
        .collect();

    // Determine delta sets using blobSha
    let mut remote_paths_seen: HashSet<String> = HashSet::new();
    let mut to_fetch_servants: Vec<(DiscoveredServantCandidate, bool)> = Vec::new(); // (cand, is_new)
    for cand in filtered_servants {
        remote_paths_seen.insert(cand.rel_path.clone());
        let unchanged = sub.tracking.tracked_files.get(&cand.rel_path).is_some_and(|tf| {
            tf.blob_sha == cand.blob_sha
                && tf
                    .svt_id
                    .is_some_and(|id| subscription_servant_path(root, &safe_id, id).exists())
        });
        if !force && unchanged {
            continue;
        }
        let is_new = !sub.tracking.tracked_files.contains_key(&cand.rel_path);
        to_fetch_servants.push((cand, is_new));
    }

    let mut to_fetch_entities: Vec<DiscoveredEntityCandidate> = Vec::new();
    for ent in discovered.entities {
        remote_paths_seen.insert(ent.rel_path.clone());
        let unchanged = sub.tracking.tracked_files.get(&ent.rel_path).is_some_and(|tf| {
            tf.blob_sha == ent.blob_sha
                && subscription_entity_path(root, &safe_id, &ent.kind, ent.id).exists()
        });
        if !force && unchanged {
            continue;
        }
        to_fetch_entities.push(ent);
    }

    let mut removed_paths: Vec<(String, TrackedLocalizationFileRecord)> = Vec::new();
    for (rel_path, tracked) in &sub.tracking.tracked_files {
        if !remote_paths_seen.contains(rel_path) {
            removed_paths.push((rel_path.clone(), tracked.clone()));
        }
    }

    let has_updates = !to_fetch_servants.is_empty()
        || !to_fetch_entities.is_empty()
        || !removed_paths.is_empty();

    // Determine whether to apply or notify_only
    let notify_only = match apply_mode {
        Some("apply") | Some("auto_apply_safe") | Some("force_apply") => false,
        Some("notify_only") => true,
        _ => !force && sub.auto_update_policy == LocalizationAutoUpdatePolicy::NotifyOnly,
    };

    if notify_only && has_updates {
        let added_ids: Vec<i64> = to_fetch_servants
            .iter()
            .filter(|(_, is_new)| *is_new)
            .filter_map(|(c, _)| c.svt_id)
            .collect();
        let updated_ids: Vec<i64> = to_fetch_servants
            .iter()
            .filter(|(_, is_new)| !*is_new)
            .filter_map(|(c, _)| c.svt_id)
            .collect();
        let removed_ids: Vec<i64> = removed_paths
            .iter()
            .filter_map(|(_, tf)| tf.svt_id)
            .collect();
        let updated_sub = {
            let _guard = LOCALIZATION_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            let mut cfg = load_config_unlocked(root)?;
            let s = cfg
                .subscriptions
                .iter_mut()
                .find(|s| s.id == safe_id)
                .ok_or_else(|| "WIKI_LOC_SUB_NOT_FOUND".to_string())?;
            s.tracking.last_checked_at = Some(now_iso);
            s.tracking.last_error = None;
            s.tracking.consecutive_errors = 0;
            s.tracking.next_retry_after = None;
            let c = s.clone();
            save_config_unlocked(root, &mut cfg)?;
            c
        };
        return Ok(LocalizationRepoSyncResult {
            subscription: updated_sub,
            not_modified: false,
            has_updates: true,
            pending_approval: Some(true),
            commit_sha: Some(commit_sha),
            added_servant_ids: added_ids,
            updated_servant_ids: updated_ids,
            removed_servant_ids: removed_ids,
            fetched_files: 0,
            conflicts: vec![],
            warnings,
            error: None,
        });
    }

    // Bounded 4-way concurrent fetch of ONLY added/modified servant JSON files!
    let semaphore = Arc::new(Semaphore::new(LOCALIZATION_FETCH_CONCURRENCY));
    let total_bytes_counter = Arc::new(AtomicUsize::new(0));
    let mut fetched_files_count = 0usize;

    let mut fetch_futs = FuturesUnordered::new();
    for (cand, is_new) in to_fetch_servants {
        let sem = semaphore.clone();
        let client_c = client.clone();
        let owner = resolved_repo_ref.owner.clone();
        let repo = resolved_repo_ref.repo.clone();
        let subpath = resolved_repo_ref.subpath.clone();
        let csha = commit_sha.clone();
        let tok = token.clone();
        let counter = total_bytes_counter.clone();
        fetch_futs.push(async move {
            let _permit = sem.acquire_owned().await.unwrap();
            let full_path = join_repo_path(&subpath, &cand.rel_path);
            let cur_total = counter.load(Ordering::Relaxed);
            if cur_total >= MAX_LOCALIZATION_TOTAL_FETCH_BYTES {
                return (
                    cand,
                    is_new,
                    Err(match current_app_lang() {
                        AppLang::ZhCn => format!("UGC_FETCH_SIZE_LIMIT: 单次同步总拉取超过 {MAX_LOCALIZATION_TOTAL_FETCH_BYTES} bytes 上限"),
                        AppLang::ZhTw => format!("UGC_FETCH_SIZE_LIMIT: 單次同步總拉取超過 {MAX_LOCALIZATION_TOTAL_FETCH_BYTES} bytes 上限"),
                        AppLang::EnUs => format!("UGC_FETCH_SIZE_LIMIT: Total sync fetch size exceeds {MAX_LOCALIZATION_TOTAL_FETCH_BYTES} bytes limit"),
                        AppLang::JaJp => format!("UGC_FETCH_SIZE_LIMIT: 1 回の同期取得合計サイズが上限（{MAX_LOCALIZATION_TOTAL_FETCH_BYTES} bytes）を超えています"),
                        AppLang::KoKr => format!("UGC_FETCH_SIZE_LIMIT: 단일 동기화 총 가져오기 크기가 {MAX_LOCALIZATION_TOTAL_FETCH_BYTES} bytes 한도를 초과했습니다"),
                    }),
                );
            }
            let res = client_c
                .fetch_raw_file_bytes_limited(
                    &owner,
                    &repo,
                    &csha,
                    &full_path,
                    tok.as_deref(),
                    MAX_LOCALIZATION_SINGLE_FILE_BYTES,
                    Some((cur_total, MAX_LOCALIZATION_TOTAL_FETCH_BYTES)),
                )
                .await
                .and_then(|bytes| {
                    let prev = counter.fetch_add(bytes.len(), Ordering::SeqCst);
                    if prev + bytes.len() > MAX_LOCALIZATION_TOTAL_FETCH_BYTES {
                        Err(match current_app_lang() {
                            AppLang::ZhCn => format!("UGC_FETCH_SIZE_LIMIT: 单次同步总拉取超过 {MAX_LOCALIZATION_TOTAL_FETCH_BYTES} bytes 上限"),
                            AppLang::ZhTw => format!("UGC_FETCH_SIZE_LIMIT: 單次同步總拉取超過 {MAX_LOCALIZATION_TOTAL_FETCH_BYTES} bytes 上限"),
                            AppLang::EnUs => format!("UGC_FETCH_SIZE_LIMIT: Total sync fetch size exceeds {MAX_LOCALIZATION_TOTAL_FETCH_BYTES} bytes limit"),
                            AppLang::JaJp => format!("UGC_FETCH_SIZE_LIMIT: 1 回の同期取得合計サイズが上限（{MAX_LOCALIZATION_TOTAL_FETCH_BYTES} bytes）を超えています"),
                            AppLang::KoKr => format!("UGC_FETCH_SIZE_LIMIT: 단일 동기화 총 가져오기 크기가 {MAX_LOCALIZATION_TOTAL_FETCH_BYTES} bytes 한도를 초과했습니다"),
                        })
                    } else {
                        Ok(bytes)
                    }
                });
            (cand, is_new, res)
        });
    }

    let mut fetched_servants: Vec<(DiscoveredServantCandidate, bool, ServantLocalizationPack, String)> =
        Vec::new();
    while let Some((cand, is_new, res)) = fetch_futs.next().await {
        let bytes = match res {
            Ok(b) => {
                fetched_files_count += 1;
                b
            }
            Err(err) => {
                let rel_p = &cand.rel_path;
                warnings.push(match current_app_lang() {
                    AppLang::ZhCn => format!("下载 {rel_p} 失败，已跳过: {err}"),
                    AppLang::ZhTw => format!("下載 {rel_p} 失敗，已略過: {err}"),
                    AppLang::EnUs => format!("Failed to download {rel_p}, skipped: {err}"),
                    AppLang::JaJp => format!("{rel_p} のダウンロードに失敗したためスキップしました: {err}"),
                    AppLang::KoKr => format!("{rel_p} 다운로드 실패, 건너뜀: {err}"),
                });
                continue;
            }
        };
        if let Some(ref expected_sha) = cand.expected_sha256 {
            let actual = sha256_hex(&bytes);
            if !actual.eq_ignore_ascii_case(expected_sha) {
                let rel_p = &cand.rel_path;
                warnings.push(match current_app_lang() {
                    AppLang::ZhCn => format!("{rel_p} SHA-256 校验失败，已跳过 (expected {expected_sha}, got {actual})"),
                    AppLang::ZhTw => format!("{rel_p} SHA-256 校驗失敗，已略過 (expected {expected_sha}, got {actual})"),
                    AppLang::EnUs => format!("{rel_p} SHA-256 verification failed, skipped (expected {expected_sha}, got {actual})"),
                    AppLang::JaJp => format!("{rel_p} の SHA-256 検証に失敗したためスキップしました (expected {expected_sha}, got {actual})"),
                    AppLang::KoKr => format!("{rel_p} SHA-256 검증 실패, 건너뜀 (expected {expected_sha}, got {actual})"),
                });
                continue;
            }
        }
        let parsed: ServantLocalizationPack = match serde_json::from_slice(&bytes) {
            Ok(p) => p,
            Err(err) => {
                let rel_p = &cand.rel_path;
                warnings.push(match current_app_lang() {
                    AppLang::ZhCn => format!("{rel_p} JSON 解析失败，已跳过: {err}"),
                    AppLang::ZhTw => format!("{rel_p} JSON 解析失敗，已略過: {err}"),
                    AppLang::EnUs => format!("Failed to parse JSON in {rel_p}, skipped: {err}"),
                    AppLang::JaJp => format!("{rel_p} の JSON 解析に失敗したためスキップしました: {err}"),
                    AppLang::KoKr => format!("{rel_p} JSON 파싱 실패, 건너뜀: {err}"),
                });
                continue;
            }
        };
        let (validated, w) = match validate_and_sanitize_localization_pack(&parsed) {
            Ok(pair) => pair,
            Err(err) => {
                let rel_p = &cand.rel_path;
                warnings.push(match current_app_lang() {
                    AppLang::ZhCn => format!("{rel_p} 未通过安全校验，已跳过: {err}"),
                    AppLang::ZhTw => format!("{rel_p} 未通過安全驗證，已略過: {err}"),
                    AppLang::EnUs => format!("{rel_p} failed security validation, skipped: {err}"),
                    AppLang::JaJp => format!("{rel_p} はセキュリティ検証に失敗したためスキップしました: {err}"),
                    AppLang::KoKr => format!("{rel_p}이(가) 보안 검증을 통과하지 못해 건너뛰었습니다: {err}"),
                });
                continue;
            }
        };
        warnings.extend(w);

        // Post-fetch scope re-check for auto-scan files whose svtId was only known inside JSON
        if !should_include_servant_for_scope(
            Some(validated.servant.svt_id),
            sub.sync_scope,
            sub.selected_servant_ids.as_deref(),
            missing_official_override,
        ) {
            continue;
        }

        let content_sha = sha256_hex(&bytes);
        fetched_servants.push((cand, is_new, validated, content_sha));
    }

    // Fetch changed standalone entities (bounded 4-way)
    let mut entity_futs = FuturesUnordered::new();
    for ent in to_fetch_entities {
        let sem = semaphore.clone();
        let client_c = client.clone();
        let owner = resolved_repo_ref.owner.clone();
        let repo = resolved_repo_ref.repo.clone();
        let subpath = resolved_repo_ref.subpath.clone();
        let csha = commit_sha.clone();
        let tok = token.clone();
        let counter = total_bytes_counter.clone();
        entity_futs.push(async move {
            let _permit = sem.acquire_owned().await.unwrap();
            let full_path = join_repo_path(&subpath, &ent.rel_path);
            let cur_total = counter.load(Ordering::Relaxed);
            let res = client_c
                .fetch_raw_file_bytes_limited(
                    &owner,
                    &repo,
                    &csha,
                    &full_path,
                    tok.as_deref(),
                    MAX_LOCALIZATION_SINGLE_FILE_BYTES,
                    Some((cur_total, MAX_LOCALIZATION_TOTAL_FETCH_BYTES)),
                )
                .await
                .and_then(|bytes| {
                    let prev = counter.fetch_add(bytes.len(), Ordering::SeqCst);
                    if prev + bytes.len() > MAX_LOCALIZATION_TOTAL_FETCH_BYTES {
                        Err("UGC_FETCH_SIZE_LIMIT".into())
                    } else {
                        Ok(bytes)
                    }
                });
            (ent, res)
        });
    }

    let mut fetched_entities: Vec<(DiscoveredEntityCandidate, RelatedEntityLocalizationPatch, String)> =
        Vec::new();
    while let Some((ent, res)) = entity_futs.next().await {
        let bytes = match res {
            Ok(b) => {
                fetched_files_count += 1;
                b
            }
            Err(err) => {
                let rel_p = &ent.rel_path;
                warnings.push(match current_app_lang() {
                    AppLang::ZhCn => format!("下载实体 {rel_p} 失败，已跳过: {err}"),
                    AppLang::ZhTw => format!("下載實體 {rel_p} 失敗，已略過: {err}"),
                    AppLang::EnUs => format!("Failed to download entity {rel_p}, skipped: {err}"),
                    AppLang::JaJp => format!("エンティティ {rel_p} のダウンロードに失敗したためスキップしました: {err}"),
                    AppLang::KoKr => format!("엔티티 {rel_p} 다운로드 실패, 건너뜀: {err}"),
                });
                continue;
            }
        };
        if let Some(ref expected_sha) = ent.expected_sha256 {
            let actual = sha256_hex(&bytes);
            if !actual.eq_ignore_ascii_case(expected_sha) {
                let rel_p = &ent.rel_path;
                warnings.push(match current_app_lang() {
                    AppLang::ZhCn => format!("实体 {rel_p} SHA-256 不匹配，已跳过"),
                    AppLang::ZhTw => format!("實體 {rel_p} SHA-256 不符，已略過"),
                    AppLang::EnUs => format!("Entity {rel_p} SHA-256 mismatch, skipped"),
                    AppLang::JaJp => format!("エンティティ {rel_p} の SHA-256 が一致しないためスキップしました"),
                    AppLang::KoKr => format!("엔티티 {rel_p} SHA-256 불일치, 건너뜀"),
                });
                continue;
            }
        }
        let parsed: RelatedEntityLocalizationPatch = match serde_json::from_slice(&bytes) {
            Ok(p) => p,
            Err(err) => {
                let rel_p = &ent.rel_path;
                warnings.push(match current_app_lang() {
                    AppLang::ZhCn => format!("实体 {rel_p} 解析失败，已跳过: {err}"),
                    AppLang::ZhTw => format!("實體 {rel_p} 解析失敗，已略過: {err}"),
                    AppLang::EnUs => format!("Failed to parse entity {rel_p}, skipped: {err}"),
                    AppLang::JaJp => format!("エンティティ {rel_p} の解析に失敗したためスキップしました: {err}"),
                    AppLang::KoKr => format!("엔티티 {rel_p} 파싱 실패, 건너뜀: {err}"),
                });
                continue;
            }
        };
        let (validated, w) = match validate_and_sanitize_entity_patch(&parsed) {
            Ok(pair) => pair,
            Err(err) => {
                let rel_p = &ent.rel_path;
                warnings.push(match current_app_lang() {
                    AppLang::ZhCn => format!("实体 {rel_p} 安全校验失败，已跳过: {err}"),
                    AppLang::ZhTw => format!("實體 {rel_p} 安全驗證失敗，已略過: {err}"),
                    AppLang::EnUs => format!("Entity {rel_p} failed security validation, skipped: {err}"),
                    AppLang::JaJp => format!("エンティティ {rel_p} のセキュリティ検証に失敗したためスキップしました: {err}"),
                    AppLang::KoKr => format!("엔티티 {rel_p} 보안 검증 실패, 건너뜀: {err}"),
                });
                continue;
            }
        };
        warnings.extend(w);
        let content_sha = sha256_hex(&bytes);
        fetched_entities.push((ent, validated, content_sha));
    }

    // Write isolated subscription files atomically & detect conflicts with local manual edits
    let svt_dir = subscription_servants_dir(root, &safe_id);
    let ent_dir = subscription_entities_dir(root, &safe_id);
    fs::create_dir_all(&svt_dir).map_err(|e| format!("WIKI_LOC_SUB_IO: {e}"))?;
    if !fetched_entities.is_empty() {
        fs::create_dir_all(&ent_dir).map_err(|e| format!("WIKI_LOC_SUB_IO: {e}"))?;
    }

    if let Some(ref manifest) = discovered.manifest_raw {
        if let Ok(m_json) = serde_json::to_string_pretty(manifest) {
            let _ = atomic_write(
                &subscription_dir(root, &safe_id).join("manifest-cache.json"),
                &m_json,
            );
        }
    }

    let mut added_servant_ids = Vec::new();
    let mut updated_servant_ids = Vec::new();
    let mut removed_servant_ids = Vec::new();
    let mut conflicts = Vec::new();

    let updated_sub = {
        let _guard = LOCALIZATION_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut cfg = load_config_unlocked(root)?;
        let s = cfg
            .subscriptions
            .iter_mut()
            .find(|s| s.id == safe_id)
            .ok_or_else(|| "WIKI_LOC_SUB_NOT_FOUND".to_string())?;

        // Update repo display metadata if first sync used default name
        if s.tracking.last_synced_at.is_none() && !discovered.name.is_empty() {
            if s.name == default_repo_display_name(&s.repo_ref) {
                s.name = discovered.name.clone();
            }
            if s.description.is_empty() && !discovered.description.is_empty() {
                s.description = discovered.description.clone();
            }
        }
        let sub_label = s.name.clone();

        for (cand, is_new, pack, content_sha) in fetched_servants {
            let svt_id = pack.servant.svt_id;
            let pack_conflicts = detect_pack_conflicts_with_local_manual(root, &sub_label, &pack);
            conflicts.extend(pack_conflicts);

            let out_path = subscription_servant_path(root, &safe_id, svt_id);
            let serialized = serde_json::to_string_pretty(&pack)
                .map_err(|e| format!("WIKI_LOC_SERIALIZE: {e}"))?;
            atomic_write(&out_path, &serialized)?;

            s.tracking.tracked_files.insert(
                cand.rel_path,
                TrackedLocalizationFileRecord {
                    svt_id: Some(svt_id),
                    entity_kind: None,
                    entity_id: None,
                    blob_sha: cand.blob_sha,
                    content_sha256: content_sha,
                    updated_at: now_iso.clone(),
                },
            );
            if is_new {
                added_servant_ids.push(svt_id);
            } else {
                updated_servant_ids.push(svt_id);
            }
        }

        for (ent, patch, content_sha) in fetched_entities {
            let out_path = subscription_entity_path(root, &safe_id, &patch.kind, patch.id);
            let serialized = serde_json::to_string_pretty(&patch)
                .map_err(|e| format!("WIKI_LOC_SERIALIZE: {e}"))?;
            atomic_write(&out_path, &serialized)?;
            s.tracking.tracked_files.insert(
                ent.rel_path,
                TrackedLocalizationFileRecord {
                    svt_id: None,
                    entity_kind: Some(patch.kind),
                    entity_id: Some(patch.id),
                    blob_sha: ent.blob_sha,
                    content_sha256: content_sha,
                    updated_at: now_iso.clone(),
                },
            );
        }

        for (rel_path, tracked) in removed_paths {
            s.tracking.tracked_files.remove(&rel_path);
            if let Some(svt_id) = tracked.svt_id {
                let p = subscription_servant_path(root, &safe_id, svt_id);
                if p.exists() {
                    let _ = fs::remove_file(&p);
                }
                removed_servant_ids.push(svt_id);
            } else if let (Some(ek), Some(eid)) = (tracked.entity_kind, tracked.entity_id) {
                let p = subscription_entity_path(root, &safe_id, &ek, eid);
                if p.exists() {
                    let _ = fs::remove_file(&p);
                }
            }
        }

        added_servant_ids.sort_unstable();
        updated_servant_ids.sort_unstable();
        removed_servant_ids.sort_unstable();

        let servant_count = s
            .tracking
            .tracked_files
            .values()
            .filter(|t| t.svt_id.is_some())
            .count();
        let entity_count = s
            .tracking
            .tracked_files
            .values()
            .filter(|t| t.entity_kind.is_some())
            .count();

        s.repo_ref = resolved_repo_ref;
        s.tracking.last_commit_sha = Some(commit_sha.clone());
        s.tracking.last_tree_sha = Some(tree_sha);
        s.tracking.subtree_fingerprint = Some(subtree_fingerprint);
        s.tracking.etag = head.etag.or_else(|| s.tracking.etag.clone());
        s.tracking.last_checked_at = Some(now_iso.clone());
        s.tracking.last_synced_at = Some(now_iso);
        s.tracking.last_error = None;
        s.tracking.consecutive_errors = 0;
        s.tracking.next_retry_after = None;
        s.tracking.manifest_blob_sha = discovered.manifest_blob_sha;
        s.stats = LocalizationRepoStats {
            servant_count,
            entity_count,
            last_batch_added: added_servant_ids.len(),
            last_batch_updated: updated_servant_ids.len(),
            last_batch_removed: removed_servant_ids.len(),
        };

        let cloned = s.clone();
        save_config_unlocked(root, &mut cfg)?;
        let _ = rebuild_merged_index_unlocked(root, &cfg);
        cloned
    };

    Ok(LocalizationRepoSyncResult {
        subscription: updated_sub,
        not_modified: false,
        has_updates: !added_servant_ids.is_empty()
            || !updated_servant_ids.is_empty()
            || !removed_servant_ids.is_empty(),
        pending_approval: None,
        commit_sha: Some(commit_sha),
        added_servant_ids,
        updated_servant_ids,
        removed_servant_ids,
        fetched_files: fetched_files_count,
        conflicts,
        warnings,
        error: None,
    })
}

pub async fn sync_all_repos_service(
    root: &Path,
    trigger: &str,
    is_metered_or_cellular: Option<bool>,
    inherited_proxy: Option<String>,
    endpoints: GitHubEndpoints,
    missing_official_override: Option<&HashSet<i64>>,
) -> Result<LocalizationBatchSyncSummary, String> {
    let now = Utc::now();
    let checked_at = now.to_rfc3339();
    let cfg = load_config_from_root(root)?;

    let is_manual = trigger == "manual";
    if !is_manual {
        if !cfg.global_auto_update.enabled {
            return Ok(LocalizationBatchSyncSummary {
                trigger: trigger.to_string(),
                skipped_reason: Some("global_auto_update_disabled".into()),
                checked_count: 0,
                updated_repos: 0,
                pending_notification_repos: 0,
                total_added_servants: 0,
                total_updated_servants: 0,
                total_removed_servants: 0,
                total_conflicts: 0,
                results: vec![],
                checked_at,
            });
        }
        if trigger == "startup" && !cfg.global_auto_update.check_on_startup {
            return Ok(LocalizationBatchSyncSummary {
                trigger: trigger.to_string(),
                skipped_reason: Some("startup_check_disabled".into()),
                checked_count: 0,
                updated_repos: 0,
                pending_notification_repos: 0,
                total_added_servants: 0,
                total_updated_servants: 0,
                total_removed_servants: 0,
                total_conflicts: 0,
                results: vec![],
                checked_at,
            });
        }
        if trigger == "post_chaldea_sync" && !cfg.global_auto_update.check_after_chaldea_sync {
            return Ok(LocalizationBatchSyncSummary {
                trigger: trigger.to_string(),
                skipped_reason: Some("post_chaldea_sync_disabled".into()),
                checked_count: 0,
                updated_repos: 0,
                pending_notification_repos: 0,
                total_added_servants: 0,
                total_updated_servants: 0,
                total_removed_servants: 0,
                total_conflicts: 0,
                results: vec![],
                checked_at,
            });
        }
        if cfg.global_auto_update.android_wifi_only && is_metered_or_cellular == Some(true) {
            return Ok(LocalizationBatchSyncSummary {
                trigger: trigger.to_string(),
                skipped_reason: Some("android_wifi_only_metered".into()),
                checked_count: 0,
                updated_repos: 0,
                pending_notification_repos: 0,
                total_added_servants: 0,
                total_updated_servants: 0,
                total_removed_servants: 0,
                total_conflicts: 0,
                results: vec![],
                checked_at,
            });
        }
    }

    let min_interval = ChronoDuration::hours(cfg.global_auto_update.min_interval_hours.max(1) as i64);
    let mut results = Vec::new();
    let mut updated_repos = 0usize;
    let mut pending_notification_repos = 0usize;
    let mut total_added_servants = 0usize;
    let mut total_updated_servants = 0usize;
    let mut total_removed_servants = 0usize;
    let mut total_conflicts = 0usize;

    for sub in cfg.subscriptions {
        if !sub.enabled {
            continue;
        }
        if !is_manual {
            if sub.auto_update_policy == LocalizationAutoUpdatePolicy::ManualOnly {
                continue;
            }
            // Honor exponential backoff after error/403
            if let Some(ref retry_after_str) = sub.tracking.next_retry_after {
                if let Ok(retry_at) = DateTime::parse_from_rfc3339(retry_after_str) {
                    if retry_at.with_timezone(&Utc) > now {
                        continue;
                    }
                }
            }
            // Honor minIntervalHours for startup checks
            if trigger == "startup" {
                if let Some(ref last_checked_str) = sub.tracking.last_checked_at {
                    if let Ok(last_checked) = DateTime::parse_from_rfc3339(last_checked_str) {
                        if now.signed_duration_since(last_checked.with_timezone(&Utc)) < min_interval
                        {
                            continue;
                        }
                    }
                }
            }
        }

        let res = sync_repo_service(
            root,
            &sub.id,
            false,
            if is_manual { Some("apply") } else { None },
            inherited_proxy.clone(),
            endpoints.clone(),
            missing_official_override,
        )
        .await?;

        if res.pending_approval == Some(true) {
            pending_notification_repos += 1;
        } else if res.has_updates && res.error.is_none() {
            updated_repos += 1;
            total_added_servants += res.added_servant_ids.len();
            total_updated_servants += res.updated_servant_ids.len();
            total_removed_servants += res.removed_servant_ids.len();
        }
        total_conflicts += res.conflicts.len();
        results.push(res);
    }

    Ok(LocalizationBatchSyncSummary {
        trigger: trigger.to_string(),
        skipped_reason: None,
        checked_count: results.len(),
        updated_repos,
        pending_notification_repos,
        total_added_servants,
        total_updated_servants,
        total_removed_servants,
        total_conflicts,
        results,
        checked_at,
    })
}

// ============================================================================
// Pack Builder & GitHub Repo Bundle Exporter (§6, §7.2)
// ============================================================================

pub fn build_servant_pack_from_root(
    root: &Path,
    svt_id: i64,
    modules: &[LocalizationModule],
    include_bond_ce: bool,
    quality: LocalizationQuality,
    meta_overrides: Option<&BuildServantPackMetaOverrides>,
) -> Result<BuiltServantLocalizationPack, String> {
    if svt_id <= 0 {
        return Err("WIKI_LOC_INVALID_SERVANT: svtId must be > 0".into());
    }
    let selected_mods: HashSet<LocalizationModule> = if modules.is_empty() {
        LocalizationModule::ALL.into_iter().collect()
    } else {
        modules.iter().copied().collect()
    };

    let ai_record = get_ai_translation_from_root(root, "servant", svt_id)?;
    let local_voice = voice_store::load_servant_transcripts(root, svt_id);
    let now_iso = Utc::now().to_rfc3339();

    let chaldea_meta = chaldea_data::get_servant_basic_meta_if_loaded(svt_id);
    let (collection_no, name_jp, official_name_cn, bond_ce_id, chaldea_ver) = match chaldea_meta {
        Some((cno, njp, ncn, bce, ver)) => (
            Some(cno),
            if njp.is_empty() { None } else { Some(njp) },
            if ncn.is_empty() { None } else { Some(ncn) },
            bce,
            ver,
        ),
        None => (None, None, None, None, None),
    };

    let mut text_fields: BTreeMap<String, LocalizedTextValue> = BTreeMap::new();
    let mut translator_model: Option<String> = None;

    if let Some(ref rec) = ai_record {
        if !rec.model.trim().is_empty() && rec.model != "manual" {
            translator_model = Some(rec.model.clone());
        }
        // Merge AI fields first, then overwrite with higher-priority manualFields
        for (k, v) in &rec.fields {
            if !is_valid_canonical_key(k) || v.trim().is_empty() {
                continue;
            }
            if classify_text_field_module(k).is_some_and(|m| selected_mods.contains(&m)) {
                text_fields.insert(k.clone(), LocalizedTextValue::Plain(v.clone()));
            }
        }
        if let Some(ref manual) = rec.manual_fields {
            for (k, v) in manual {
                if !is_valid_canonical_key(k) || v.trim().is_empty() {
                    continue;
                }
                if classify_text_field_module(k).is_some_and(|m| selected_mods.contains(&m)) {
                    text_fields.insert(
                        k.clone(),
                        LocalizedTextValue::Rich(LocalizedTextRichEntry {
                            text: v.clone(),
                            source_text_sha256: None,
                            quality: Some(LocalizationQuality::HumanProofread),
                            model: None,
                            updated_at: Some(rec.updated_at.clone()),
                        }),
                    );
                }
            }
        }
    }

    let mut voice_transcripts: BTreeMap<String, CommunityVoiceTranscriptEntry> = BTreeMap::new();
    let mut asr_model_seen: Option<String> = None;
    if selected_mods.contains(&LocalizationModule::VoiceTranscriptsJp) {
        for (vkey, rec) in local_voice.records {
            if let Some(manual) = rec.manual_revision {
                if !manual.text.trim().is_empty() {
                    voice_transcripts.insert(
                        vkey,
                        CommunityVoiceTranscriptEntry {
                            voice_ids: if rec.voice_ids.is_empty() {
                                None
                            } else {
                                Some(rec.voice_ids)
                            },
                            audio_content_sha256: if rec.audio_content_sha256.is_empty() {
                                None
                            } else {
                                Some(rec.audio_content_sha256)
                            },
                            text_jp: manual.text,
                            origin: VoiceTranscriptOrigin::HumanProofread,
                            model_version: None,
                            unreliable: Some(false),
                            notes: None,
                            updated_at: Some(manual.updated_at),
                        },
                    );
                    continue;
                }
            }
            // Pick preferred or kotoba > small ASR transcript (strictly stripping local paths & benchmarks)
            let chosen = rec
                .preferred_model_id
                .and_then(|m| rec.results_by_model.get(m.as_str()))
                .or_else(|| rec.results_by_model.get(VoiceModelId::Kotoba.as_str()))
                .or_else(|| rec.results_by_model.get(VoiceModelId::Small.as_str()));
            if let Some(mres) = chosen {
                if !mres.text.trim().is_empty() {
                    let origin = match mres.model_id {
                        VoiceModelId::Kotoba => VoiceTranscriptOrigin::AsrKotoba,
                        VoiceModelId::Small => VoiceTranscriptOrigin::AsrSmall,
                    };
                    if asr_model_seen.is_none() {
                        asr_model_seen = Some(mres.model_id.as_str().to_string());
                    }
                    voice_transcripts.insert(
                        vkey,
                        CommunityVoiceTranscriptEntry {
                            voice_ids: if rec.voice_ids.is_empty() {
                                None
                            } else {
                                Some(rec.voice_ids)
                            },
                            audio_content_sha256: if mres.audio_content_sha256.is_empty() {
                                None
                            } else {
                                Some(mres.audio_content_sha256.clone())
                            },
                            text_jp: mres.text.clone(),
                            origin,
                            model_version: Some(mres.model_version.clone()),
                            unreliable: Some(mres.unreliable),
                            notes: None,
                            updated_at: Some(mres.created_at.clone()),
                        },
                    );
                }
            }
        }
    }

    let mut related_entities: Vec<RelatedEntityLocalizationPatch> = Vec::new();
    if include_bond_ce {
        if let Some(ce_id) = bond_ce_id {
            if let Ok(Some(ce_rec)) = get_ai_translation_from_root(root, "craftEssence", ce_id) {
                let mut ce_fields = BTreeMap::new();
                for (k, v) in ce_rec.fields {
                    if is_valid_canonical_key(&k) && !v.trim().is_empty() {
                        ce_fields.insert(k, LocalizedTextValue::Plain(v));
                    }
                }
                if let Some(manual) = ce_rec.manual_fields {
                    for (k, v) in manual {
                        if is_valid_canonical_key(&k) && !v.trim().is_empty() {
                            ce_fields.insert(k, LocalizedTextValue::Plain(v));
                        }
                    }
                }
                if !ce_fields.is_empty() {
                    let ce_name_cn = ce_fields.get("ce:name").map(|v| v.text().to_string());
                    related_entities.push(RelatedEntityLocalizationPatch {
                        kind: "craftEssence".into(),
                        id: ce_id,
                        name_jp: None,
                        name_cn: ce_name_cn,
                        text_fields: ce_fields,
                    });
                }
            }
        }
    }

    let name_cn = text_fields
        .get("svt:name")
        .map(|v| v.text().to_string())
        .or(official_name_cn);

    let ov = meta_overrides.cloned().unwrap_or_default();
    let raw_pack = ServantLocalizationPack {
        schema_version: 1,
        kind: "fgaa.servantLocalizationPack".into(),
        servant: ServantPackIdentity {
            svt_id,
            collection_no,
            name_jp,
            name_cn,
        },
        meta: ServantPackMeta {
            title: ov.title,
            description: ov.description,
            target_locale: ov.target_locale.unwrap_or_else(default_target_locale),
            source_region: ov.source_region.or_else(|| Some("jp".into())),
            modules: selected_mods.into_iter().collect(),
            quality,
            translator_model,
            asr_model: asr_model_seen,
            author: ov.author,
            contributors: None,
            license: ov.license,
            chaldea_data_version: chaldea_ver,
            updated_at: now_iso,
        },
        text_fields: if text_fields.is_empty() {
            None
        } else {
            Some(text_fields)
        },
        voice_transcripts: if voice_transcripts.is_empty() {
            None
        } else {
            Some(voice_transcripts)
        },
        related_entities: if related_entities.is_empty() {
            None
        } else {
            Some(related_entities)
        },
    };

    let (sanitized, sanitized_warnings) = sanitize_pack_for_release(&raw_pack)?;
    let serialized = serde_json::to_string(&sanitized)
        .map_err(|e| format!("WIKI_LOC_BUILD_SERIALIZE: {e}"))?;

    let mut skill_fields = 0usize;
    let mut lore_fields = 0usize;
    let mut voice_zh_lines = 0usize;
    if let Some(ref tf) = sanitized.text_fields {
        for k in tf.keys() {
            match classify_text_field_module(k) {
                Some(LocalizationModule::BasicAndSkills) => skill_fields += 1,
                Some(LocalizationModule::BondLore) => lore_fields += 1,
                Some(LocalizationModule::VoiceTranslationsZh) => voice_zh_lines += 1,
                _ => {}
            }
        }
    }
    let voice_jp_lines = sanitized
        .voice_transcripts
        .as_ref()
        .map_or(0, BTreeMap::len);
    let related_entity_count = sanitized.related_entities.as_ref().map_or(0, Vec::len);

    Ok(BuiltServantLocalizationPack {
        pack: sanitized,
        byte_length: serialized.len(),
        counts: BuiltServantPackCounts {
            skill_fields,
            lore_fields,
            voice_jp_lines,
            voice_zh_lines,
            related_entity_count,
        },
        sanitized_warnings,
    })
}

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

pub fn export_repo_bundle_from_root(
    root: &Path,
    svt_ids: &[i64],
    modules: &[LocalizationModule],
    include_bond_ce: bool,
    repo_meta: &ExportLocalizationRepoMetaInput,
    target_path: Option<&str>,
) -> Result<ExportBundleResult, String> {
    if svt_ids.is_empty() {
        return Err(tr(
            "WIKI_LOC_EXPORT_EMPTY: 请至少选择一名从者",
            "WIKI_LOC_EXPORT_EMPTY: 請至少選擇一名從者",
            "WIKI_LOC_EXPORT_EMPTY: Please select at least one Servant",
            "WIKI_LOC_EXPORT_EMPTY: サーヴァントを少なくとも 1 騎選択してください",
            "WIKI_LOC_EXPORT_EMPTY: 서번트를 최소 1명 이상 선택하세요",
        )
        .into());
    }
    let quality = repo_meta.quality.unwrap_or(LocalizationQuality::AiWithProofread);
    let target_locale = repo_meta
        .target_locale
        .clone()
        .unwrap_or_else(default_target_locale);
    let now_iso = Utc::now().to_rfc3339();

    let mut sanitized_warnings = Vec::new();
    let mut files: Vec<(String, String)> = Vec::new();
    let mut manifest_servants: Vec<LocalizationRepoServantIndexItem> = Vec::new();
    let mut seen_ids = HashSet::new();

    for &svt_id in svt_ids {
        if !seen_ids.insert(svt_id) {
            continue;
        }
        let built = build_servant_pack_from_root(
            root,
            svt_id,
            modules,
            include_bond_ce,
            quality,
            Some(&BuildServantPackMetaOverrides {
                title: None,
                description: None,
                target_locale: Some(target_locale.clone()),
                source_region: repo_meta.default_region.clone(),
                author: repo_meta
                    .maintainers
                    .as_ref()
                    .and_then(|m| m.first().cloned()),
                license: repo_meta.license.clone(),
            }),
        )?;
        sanitized_warnings.extend(built.sanitized_warnings);

        let rel_path = format!("servants/svt_{svt_id}.json");
        let pretty = serde_json::to_string_pretty(&built.pack)
            .map_err(|e| format!("WIKI_LOC_EXPORT_SERIALIZE: {e}"))?;
        let file_sha = sha256_hex(pretty.as_bytes());
        files.push((rel_path.clone(), pretty));

        manifest_servants.push(LocalizationRepoServantIndexItem {
            svt_id,
            collection_no: built.pack.servant.collection_no,
            name_jp: built.pack.servant.name_jp.clone(),
            name_cn: built.pack.servant.name_cn.clone(),
            path: rel_path,
            modules: built.pack.meta.modules.clone(),
            quality: built.pack.meta.quality,
            updated_at: now_iso.clone(),
            counts: Some(LocalizationRepoServantCounts {
                skill_fields: Some(built.counts.skill_fields),
                lore_fields: Some(built.counts.lore_fields),
                voice_jp_lines: Some(built.counts.voice_jp_lines),
                voice_zh_lines: Some(built.counts.voice_zh_lines),
            }),
            sha256: Some(file_sha),
        });
    }

    let repo_id = repo_meta
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| safe_slug(&repo_meta.name, "fgaa-wiki-loc-repo"));

    let manifest = LocalizationRepoManifest {
        schema_version: 1,
        kind: "fgaa.localizationRepo".into(),
        id: repo_id.clone(),
        name: repo_meta.name.trim().to_string(),
        description: repo_meta.description.clone().unwrap_or_default(),
        target_locale,
        default_region: repo_meta.default_region.clone(),
        maintainers: repo_meta.maintainers.clone(),
        license: repo_meta.license.clone(),
        tags: repo_meta.tags.clone(),
        auto_sync_recommended: Some(true),
        updated_at: now_iso,
        servants: manifest_servants.clone(),
        entities: None,
    };
    let manifest_json = serde_json::to_string_pretty(&manifest)
        .map_err(|e| format!("WIKI_LOC_EXPORT_SERIALIZE: {e}"))?;

    let mut readme = format!("# {}\n\n", manifest.name);
    if !manifest.description.is_empty() {
        readme.push_str(&manifest.description);
        readme.push_str("\n\n");
    }
    readme.push_str(tr(
        "## 收录从者一览\n\n",
        "## 收錄從者一覽\n\n",
        "## Included Servants\n\n",
        "## 収録サーヴァント一覧\n\n",
        "## 수록 서번트 목록\n\n",
    ));
    readme.push_str(tr(
        "| Svt ID | 从者 | 模块 | 文件 |\n| --- | --- | --- | --- |\n",
        "| Svt ID | 從者 | 模組 | 檔案 |\n| --- | --- | --- | --- |\n",
        "| Svt ID | Servant | Modules | File |\n| --- | --- | --- | --- |\n",
        "| Svt ID | サーヴァント | モジュール | ファイル |\n| --- | --- | --- | --- |\n",
        "| Svt ID | 서번트 | 모듈 | 파일 |\n| --- | --- | --- | --- |\n",
    ));
    for item in &manifest_servants {
        let name = item
            .name_cn
            .as_deref()
            .or(item.name_jp.as_deref())
            .unwrap_or("-");
        let mods = item
            .modules
            .iter()
            .map(|m| m.short_label_cn())
            .collect::<Vec<_>>()
            .join("/");
        readme.push_str(&format!(
            "| {} | {} | {} | `{}` |\n",
            item.svt_id, name, mods, item.path
        ));
    }
    readme.push_str(tr(
        "\n> 将本目录推送至任意公开 GitHub 仓库或子文件夹后，即可在 FGAA 图鉴页通过仓库链接订阅并自动增量更新。\n",
        "\n> 將本目錄推送至任意公開 GitHub 儲存庫或子資料夾後，即可在 FGAA 圖鑑頁透過儲存庫連結訂閱並自動增量更新。\n",
        "\n> Push this directory to any public GitHub repository or subfolder to subscribe in the FGAA Wiki page with automatic incremental updates.\n",
        "\n> このディレクトリを公開 GitHub リポジトリまたはサブフォルダにプッシュすると、FGAA 図鑑ページから URL で購読し自動差分更新できます。\n",
        "\n> 이 디렉터리를 공개 GitHub 저장소나 하위 폴더에 푸시하면 FGAA 도감 페이지에서 저장소 링크로 구독하고 자동 증분 업데이트를 받을 수 있습니다.\n",
    ));

    files.push(("fgaa-localization-repo.json".into(), manifest_json));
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
                    .map_err(|e| format!("WIKI_LOC_EXPORT_IO: {e}"))?;
                exports_dir.join(format!("{repo_id}.zip"))
            }
        };
        if let Some(parent) = zip_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("WIKI_LOC_EXPORT_IO: {e}"))?;
        }
        let mut buffer = std::io::Cursor::new(Vec::new());
        {
            let mut zip = zip::ZipWriter::new(&mut buffer);
            let options = SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            for (rel_path, content) in &files {
                zip.start_file(rel_path, options)
                    .map_err(|e| format!("WIKI_LOC_EXPORT_ZIP: {e}"))?;
                zip.write_all(content.as_bytes())
                    .map_err(|e| format!("WIKI_LOC_EXPORT_ZIP: {e}"))?;
            }
            zip.finish()
                .map_err(|e| format!("WIKI_LOC_EXPORT_ZIP: {e}"))?;
        }
        let zip_bytes = buffer.into_inner();
        fs::write(&zip_path, &zip_bytes).map_err(|e| format!("WIKI_LOC_EXPORT_IO: {e}"))?;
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
                "WIKI_LOC_EXPORT_INVALID_PATH: 目标导出目录必须为绝对路径",
                "WIKI_LOC_EXPORT_INVALID_PATH: 目標匯出目錄必須為絕對路徑",
                "WIKI_LOC_EXPORT_INVALID_PATH: Target export directory must be an absolute path",
                "WIKI_LOC_EXPORT_INVALID_PATH: エクスポート先ディレクトリは絶対パスである必要があります",
                "WIKI_LOC_EXPORT_INVALID_PATH: 대상 내보내기 디렉터리는 절대 경로여야 합니다",
            )
            .into());
        }
        fs::create_dir_all(&dir).map_err(|e| format!("WIKI_LOC_EXPORT_IO: {e}"))?;
        for (rel_path, content) in &files {
            let full = dir.join(rel_path);
            if let Some(parent) = full.parent() {
                fs::create_dir_all(parent).map_err(|e| format!("WIKI_LOC_EXPORT_IO: {e}"))?;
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
// 16 Tauri Commands (`fgaa_wiki_loc_*`, §7.2)
// ============================================================================

#[tauri::command(rename_all = "camelCase")]
pub async fn fgaa_wiki_loc_get_config() -> Result<WikiLocalizationConfigDocument, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = storage_root()?;
        load_config_from_root(&root)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command(rename_all = "camelCase")]
pub async fn fgaa_wiki_loc_save_config(
    config: WikiLocalizationConfigDocument,
) -> Result<WikiLocalizationConfigDocument, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = storage_root()?;
        save_config_to_root(&root, config)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command(rename_all = "camelCase")]
pub async fn fgaa_wiki_loc_get_merged_index() -> Result<WikiLocalizationMergedIndex, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = storage_root()?;
        get_merged_index_from_root(&root)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command(rename_all = "camelCase")]
pub async fn fgaa_wiki_loc_resolve_servant(
    svt_id: i64,
) -> Result<ResolvedServantLocalization, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = storage_root()?;
        resolve_servant_from_root(&root, svt_id)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command(rename_all = "camelCase")]
pub async fn fgaa_wiki_loc_resolve_entity(
    kind: String,
    id: i64,
) -> Result<ResolvedEntityLocalization, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = storage_root()?;
        resolve_entity_from_root(&root, &kind, id)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command(rename_all = "camelCase")]
pub async fn fgaa_wiki_loc_set_servant_override(
    svt_id: i64,
    r#override: Option<ServantLocalizationOverride>,
) -> Result<WikiLocalizationConfigDocument, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = storage_root()?;
        set_servant_override_in_root(&root, svt_id, r#override)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command(rename_all = "camelCase")]
pub async fn fgaa_wiki_loc_save_manual_field(
    kind: String,
    id: i64,
    field_key: String,
    text: Option<String>,
) -> Result<ResolvedServantLocalization, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = storage_root()?;
        save_manual_field_in_root(&root, &kind, id, &field_key, text.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command(rename_all = "camelCase")]
pub async fn fgaa_wiki_loc_import_single_pack(
    pack: ServantLocalizationPack,
    source_meta: SinglePackSourceMetaInput,
    selected_modules: Vec<LocalizationModule>,
) -> Result<SingleServantPackRecord, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = storage_root()?;
        import_single_pack_to_root(&root, &pack, &source_meta, &selected_modules)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command(rename_all = "camelCase")]
pub async fn fgaa_wiki_loc_remove_single_pack(pack_id: String) -> Result<RemoveResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = storage_root()?;
        remove_single_pack_from_root(&root, &pack_id)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command(rename_all = "camelCase")]
pub async fn fgaa_wiki_loc_subscribe_repo(
    app_config: tauri::State<'_, Arc<AppConfigState>>,
    repo_ref: GitHubRepoRef,
    discussion_url: Option<String>,
    options: Option<SubscribeLocalizationRepoOptions>,
) -> Result<LocalizationRepoSyncResult, String> {
    let inherited = read_global_mxu_proxy(Some(&app_config));
    let root = tauri::async_runtime::spawn_blocking(storage_root)
        .await
        .map_err(|e| e.to_string())??;
    subscribe_repo_service(
        &root,
        &repo_ref,
        discussion_url,
        options,
        inherited,
        GitHubEndpoints::default(),
        None,
    )
    .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn fgaa_wiki_loc_update_subscription(
    sub_id: String,
    patch: UpdateLocalizationSubscriptionPatch,
) -> Result<LocalizationRepoSubscriptionRecord, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = storage_root()?;
        update_subscription_in_root(&root, &sub_id, patch)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command(rename_all = "camelCase")]
pub async fn fgaa_wiki_loc_unsubscribe_repo(sub_id: String) -> Result<RemoveResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = storage_root()?;
        unsubscribe_repo_from_root(&root, &sub_id)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command(rename_all = "camelCase")]
pub async fn fgaa_wiki_loc_sync_repo(
    app_config: tauri::State<'_, Arc<AppConfigState>>,
    sub_id: String,
    force: Option<bool>,
    apply_mode: Option<String>,
) -> Result<LocalizationRepoSyncResult, String> {
    let inherited = read_global_mxu_proxy(Some(&app_config));
    let root = tauri::async_runtime::spawn_blocking(storage_root)
        .await
        .map_err(|e| e.to_string())??;
    sync_repo_service(
        &root,
        &sub_id,
        force.unwrap_or(false),
        apply_mode.as_deref(),
        inherited,
        GitHubEndpoints::default(),
        None,
    )
    .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn fgaa_wiki_loc_sync_all_repos(
    app_config: tauri::State<'_, Arc<AppConfigState>>,
    trigger: String,
    is_metered_or_cellular: Option<bool>,
) -> Result<LocalizationBatchSyncSummary, String> {
    let inherited = read_global_mxu_proxy(Some(&app_config));
    let root = tauri::async_runtime::spawn_blocking(storage_root)
        .await
        .map_err(|e| e.to_string())??;
    sync_all_repos_service(
        &root,
        &trigger,
        is_metered_or_cellular,
        inherited,
        GitHubEndpoints::default(),
        None,
    )
    .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn fgaa_wiki_loc_build_servant_pack(
    svt_id: i64,
    modules: Vec<LocalizationModule>,
    include_bond_ce: Option<bool>,
    quality: LocalizationQuality,
    meta_overrides: Option<BuildServantPackMetaOverrides>,
) -> Result<BuiltServantLocalizationPack, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = storage_root()?;
        build_servant_pack_from_root(
            &root,
            svt_id,
            &modules,
            include_bond_ce.unwrap_or(false),
            quality,
            meta_overrides.as_ref(),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command(rename_all = "camelCase")]
pub async fn fgaa_wiki_loc_export_repo_bundle(
    svt_ids: Vec<i64>,
    modules: Vec<LocalizationModule>,
    include_bond_ce: Option<bool>,
    repo_meta: ExportLocalizationRepoMetaInput,
    target_path: Option<String>,
) -> Result<ExportBundleResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = storage_root()?;
        export_repo_bundle_from_root(
            &root,
            &svt_ids,
            &modules,
            include_bond_ce.unwrap_or(false),
            &repo_meta,
            target_path.as_deref(),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}
