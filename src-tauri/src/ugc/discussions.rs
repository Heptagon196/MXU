//! GitHub Discussions five-tier storage protocol (`inline`, `compressedInline`,
//! `compressedComments`, `attachment`, `githubRepo`) with dual-track GraphQL
//! (token) and public HTML (`scraper`, guest) support.

use crate::app_lang::{current_app_lang, tr, AppLang};
use crate::commands::app_config::AppConfigState;
use crate::fgaa_storage::storage_root;
use crate::ugc::github::{
    find_source, get_active_token_for_requests, get_token_status_from_root, is_valid_github_owner,
    is_valid_github_repo, read_global_mxu_proxy, sha256_hex, validate_attachment_url,
    validate_repo_ref, GitHubClient, GitHubEndpoints, GitHubRepoRef, MAX_TOTAL_FETCH_BYTES,
};
use base64::Engine as _;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use regex::Regex;
use scraper::{Html, Selector};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::OnceLock;
use url::Url;

pub const INLINE_LIMIT: usize = 50_000;
pub const COMMENT_PART_LIMIT: usize = 50_000;
pub const MAX_COMMENT_PARTS: usize = 30;
pub const MAX_INLINE_DISCUSSION_NAV_PACK_BYTES: usize = 153_600; // 150 KiB (§7.2)
const BASE64_WRAP_COLS: usize = 76;

pub const MARKER_PARTY: &str = "<!-- fgaa-ugc-party -->";
pub const MARKER_COLLECTION: &str = "<!-- fgaa-ugc-collection -->";
pub const MARKER_SKILL: &str = "<!-- fgaa-ugc-skill -->";
pub const MARKER_SERVANT_LOCALIZATION: &str = "<!-- fgaa-ugc-servant-loc -->";
pub const MARKER_LOCALIZATION_REPO: &str = "<!-- fgaa-ugc-localization-repo -->";
pub const MARKER_NAVIGATION_PACK: &str = "<!-- fgaa-ugc-navigation-pack -->";

const META_BEGIN: &str = "FGAA-META-BEGIN";
const META_END: &str = "FGAA-META-END";
const MANIFEST_BEGIN: &str = "FGAA-MANIFEST-BEGIN";
const MANIFEST_END: &str = "FGAA-MANIFEST-END";
const JSON_BEGIN: &str = "FGAA-JSON-BEGIN";
const JSON_END: &str = "FGAA-JSON-END";
const GZIP_BEGIN: &str = "FGAA-GZIP-BEGIN";
const GZIP_END: &str = "FGAA-GZIP-END";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UgcCommentPartManifest {
    pub index: usize,
    pub comment_id: String,
    pub byte_length: usize,
    pub sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "mode", rename_all = "camelCase")]
pub enum UgcStorageManifest {
    Inline {
        revision: u32,
        sha256: String,
        #[serde(rename = "byteLength")]
        byte_length: usize,
    },
    CompressedInline {
        revision: u32,
        sha256: String,
        compression: String,
        encoding: String,
        #[serde(rename = "byteLength")]
        byte_length: usize,
        #[serde(rename = "compressedByteLength")]
        compressed_byte_length: usize,
    },
    CompressedComments {
        revision: u32,
        sha256: String,
        compression: String,
        encoding: String,
        #[serde(rename = "byteLength")]
        byte_length: usize,
        #[serde(rename = "compressedByteLength")]
        compressed_byte_length: usize,
        parts: Vec<UgcCommentPartManifest>,
    },
    Attachment {
        revision: u32,
        sha256: String,
        #[serde(rename = "fileName")]
        file_name: String,
        compression: String,
        url: String,
    },
    GithubRepo {
        revision: u32,
        #[serde(rename = "repoRef")]
        repo_ref: GitHubRepoRef,
        #[serde(rename = "expectedKind")]
        expected_kind: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FgaaManifestEnvelope {
    storage: UgcStorageManifest,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UgcDiscussionSummary {
    pub id: String,
    pub number: u64,
    pub title: String,
    pub url: String,
    pub author_login: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub category_name: Option<String>,
    pub is_mine: bool,
    pub comment_count: u64,
    pub item_type: String,
    pub region: Option<String>,
    pub tags: Vec<String>,
    pub is_repo_reference: bool,
    pub meta: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UgcDiscussionListResult {
    pub mode: String,
    pub source_id: String,
    pub kind: String,
    pub items: Vec<UgcDiscussionSummary>,
    pub has_next_page: bool,
    pub next_cursor: Option<String>,
    pub next_page: Option<u32>,
    pub total_count: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UgcLoadedDiscussion {
    pub mode: String,
    pub kind: String,
    pub id: String,
    pub number: u64,
    pub title: String,
    pub url: String,
    pub author_login: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub introduction: String,
    pub marker: String,
    pub meta: serde_json::Value,
    pub manifest: UgcStorageManifest,
    pub payload: Option<serde_json::Value>,
    pub repo_ref: Option<GitHubRepoRef>,
    pub expected_repo_kind: Option<String>,
    /// True ONLY for `githubRepo` reference posts; direct data posts are never subscribable.
    pub is_subscribable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UgcPublishPayload {
    pub marker: String,
    pub meta: serde_json::Value,
    #[serde(default)]
    pub data: Option<serde_json::Value>,
    #[serde(default)]
    pub repo_ref: Option<GitHubRepoRef>,
    #[serde(default)]
    pub expected_repo_kind: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UgcPublishResult {
    pub discussion_id: String,
    pub number: u64,
    pub url: String,
    pub storage_mode: String,
    pub comment_parts_created: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UgcManualSubmission {
    pub title: String,
    pub body: String,
    pub storage_mode: String,
    pub comment_parts: Vec<String>,
    pub attachment_file_name: Option<String>,
    pub attachment_base64: Option<String>,
    pub attachment_sha256: Option<String>,
    pub instructions: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UgcDeleteResult {
    pub deleted: bool,
    pub message: String,
}

// ============================================================================
// Phase 4 P4-6a: Reproducible UGC Verification Meta & Strict Sanitizer
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UgcAssumedRequirements {
    #[serde(default)]
    pub class_board_min: BTreeMap<String, u32>,
    #[serde(default)]
    pub grand_board_min: u32,
    #[serde(default)]
    pub uses_crit_luck: bool,
    #[serde(default)]
    pub requires_order_change: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UgcSimulationProof {
    pub profile: String,
    pub sample_count: u32,
    pub pass_rate: f64,
    pub exec_safe_pass_rate: f64,
    pub assumed_requirements: UgcAssumedRequirements,
    pub plan_fingerprint: String,
    pub proof_digest: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UgcVerificationWaiver {
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UgcTelemetrySummaryMeta {
    pub runs_completed: u64,
    #[serde(rename = "actual3TRate")]
    pub actual_3t_rate: f64,
    pub median_duration_sec: f64,
    pub avg_support_refreshes: f64,
    pub device_class: String,
    pub server: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UgcVerificationMeta {
    pub schema_version: u32,
    pub chaldea_data_version: String,
    pub capability_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub simulation_proof: Option<UgcSimulationProof>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waiver: Option<UgcVerificationWaiver>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub telemetry_summary: Option<UgcTelemetrySummaryMeta>,
}

fn verification_local_path_regexes() -> &'static [Regex] {
    static PATTERNS: OnceLock<Vec<Regex>> = OnceLock::new();
    PATTERNS
        .get_or_init(|| {
            vec![
                Regex::new(r#"(?i)[A-Za-z]:\\(?:Users|Documents and Settings|Program Files|Windows|Desktop|Downloads)[^\s"'`<>|]*"#).unwrap(),
                Regex::new(r#"(?i)[A-Za-z]:/(?:Users|Desktop|Downloads)[^\s"'`<>|]*"#).unwrap(),
                Regex::new(r#"/Users/[^\s"'`<>|]+"#).unwrap(),
                Regex::new(r#"/home/[^\s"'`<>|]+"#).unwrap(),
                Regex::new(r#"/storage/emulated/\d+/[^\s"'`<>|]+"#).unwrap(),
                Regex::new(r#"/data/(?:data|user/\d+)/[^\s"'`<>|]+"#).unwrap(),
                Regex::new(r#"(?i)file:///[^\s"'`<>|]+"#).unwrap(),
            ]
        })
        .as_slice()
}

fn verification_secret_regexes() -> &'static [Regex] {
    static PATTERNS: OnceLock<Vec<Regex>> = OnceLock::new();
    PATTERNS
        .get_or_init(|| {
            vec![
                Regex::new(r"\bgithub_pat_[A-Za-z0-9_]{16,}\b").unwrap(),
                Regex::new(r"\bghp_[A-Za-z0-9]{20,}\b").unwrap(),
                Regex::new(r"\bsk-[A-Za-z0-9_-]{20,}\b").unwrap(),
                Regex::new(r"(?i)\bBearer\s+[A-Za-z0-9._-]{16,}\b").unwrap(),
            ]
        })
        .as_slice()
}

fn sanitize_bounded_text(raw: &str, max_chars: usize) -> String {
    let mut text = raw.to_string();
    for rx in verification_secret_regexes() {
        text = rx.replace_all(&text, "[REDACTED]").into_owned();
    }
    for rx in verification_local_path_regexes() {
        text = rx.replace_all(&text, "[REDACTED_PATH]").into_owned();
    }
    text.trim().chars().take(max_chars).collect()
}

fn clamp_unit_rate(v: f64) -> Option<f64> {
    if !v.is_finite() {
        return None;
    }
    Some(v.clamp(0.0, 1.0))
}

/// Strictly whitelists the 6 aggregate telemetry fields (`runsCompleted`, `actual3TRate`,
/// `medianDurationSec`, `avgSupportRefreshes`, `deviceClass`, `server`) and drops all
/// PII/identifying keys (`runId`, `profileId`, `friendName`, `uid`, timestamps, local paths).
pub fn sanitize_telemetry_summary_value(raw: &serde_json::Value) -> Option<UgcTelemetrySummaryMeta> {
    let obj = raw.as_object()?;

    let runs_completed_f64 = obj.get("runsCompleted").and_then(|v| v.as_f64())?;
    if !runs_completed_f64.is_finite() || runs_completed_f64 <= 0.0 {
        return None;
    }
    let runs_completed = (runs_completed_f64.round() as u64).clamp(1, 10_000_000);

    let actual_3t_rate = obj
        .get("actual3TRate")
        .and_then(|v| v.as_f64())
        .and_then(clamp_unit_rate)?;

    let median_duration_sec = obj
        .get("medianDurationSec")
        .and_then(|v| v.as_f64())
        .filter(|v| v.is_finite() && *v >= 0.0)?
        .min(86_400.0);

    let avg_support_refreshes = obj
        .get("avgSupportRefreshes")
        .and_then(|v| v.as_f64())
        .filter(|v| v.is_finite() && *v >= 0.0)?
        .min(1_000.0);

    let device_class = obj.get("deviceClass").and_then(|v| v.as_str())?.trim();
    if !matches!(
        device_class,
        "windows_emu" | "android_local" | "android_vdisplay"
    ) {
        return None;
    }

    let server_raw = obj
        .get("server")
        .and_then(|v| v.as_str())?
        .trim()
        .to_ascii_uppercase();
    let server = match server_raw.as_str() {
        "EN" | "US" => "NA",
        "CN" => "CN",
        "JP" => "JP",
        "NA" => "NA",
        "TW" => "TW",
        "KR" => "KR",
        _ => return None,
    };

    Some(UgcTelemetrySummaryMeta {
        runs_completed,
        actual_3t_rate: (actual_3t_rate * 10_000.0).round() / 10_000.0,
        median_duration_sec: (median_duration_sec * 10.0).round() / 10.0,
        avg_support_refreshes: (avg_support_refreshes * 100.0).round() / 100.0,
        device_class: device_class.to_string(),
        server: server.to_string(),
    })
}

fn sanitize_assumed_requirements(raw: &serde_json::Value) -> UgcAssumedRequirements {
    let Some(obj) = raw.as_object() else {
        return UgcAssumedRequirements {
            class_board_min: BTreeMap::new(),
            grand_board_min: 0,
            uses_crit_luck: false,
            requires_order_change: false,
        };
    };

    let mut class_board_min = BTreeMap::new();
    if let Some(cb_map) = obj.get("classBoardMin").and_then(|v| v.as_object()) {
        for (k, v) in cb_map.iter().take(32) {
            let key_clean: String = k
                .trim()
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
                .take(32)
                .collect();
            if key_clean.is_empty() {
                continue;
            }
            if let Some(num) = v.as_u64() {
                class_board_min.insert(key_clean, num.min(9999) as u32);
            } else if let Some(num_f) = v.as_f64().filter(|f| f.is_finite() && *f >= 0.0) {
                class_board_min.insert(key_clean, (num_f.round() as u64).min(9999) as u32);
            }
        }
    }

    let grand_board_min = obj
        .get("grandBoardMin")
        .and_then(|v| {
            v.as_u64().or_else(|| {
                v.as_f64()
                    .filter(|f| f.is_finite() && *f >= 0.0)
                    .map(|f| f.round() as u64)
            })
        })
        .unwrap_or(0)
        .min(9999) as u32;

    let uses_crit_luck = obj
        .get("usesCritLuck")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let requires_order_change = obj
        .get("requiresOrderChange")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    UgcAssumedRequirements {
        class_board_min,
        grand_board_min,
        uses_crit_luck,
        requires_order_change,
    }
}

fn sanitize_simulation_proof(raw: &serde_json::Value) -> Option<UgcSimulationProof> {
    let obj = raw.as_object()?;

    let profile_raw = obj
        .get("profile")
        .and_then(|v| v.as_str())
        .unwrap_or("standard_0.9");
    let profile = sanitize_bounded_text(profile_raw, 32);
    let profile = if profile.is_empty() {
        "standard_0.9".to_string()
    } else {
        profile
    };

    let sample_count = obj
        .get("sampleCount")
        .and_then(|v| {
            v.as_u64().or_else(|| {
                v.as_f64()
                    .filter(|f| f.is_finite() && *f > 0.0)
                    .map(|f| f.round() as u64)
            })
        })
        .filter(|n| *n >= 1)?
        .min(100_000) as u32;

    let pass_rate = obj
        .get("passRate")
        .and_then(|v| v.as_f64())
        .and_then(clamp_unit_rate)?;

    let exec_safe_pass_rate = obj
        .get("execSafePassRate")
        .and_then(|v| v.as_f64())
        .and_then(clamp_unit_rate)?;

    let assumed_requirements = obj
        .get("assumedRequirements")
        .map(sanitize_assumed_requirements)
        .unwrap_or_else(|| sanitize_assumed_requirements(&serde_json::Value::Null));

    let plan_fingerprint = sanitize_bounded_text(
        obj.get("planFingerprint").and_then(|v| v.as_str())?,
        128,
    );
    let proof_digest = sanitize_bounded_text(
        obj.get("proofDigest").and_then(|v| v.as_str())?,
        128,
    );
    if plan_fingerprint.is_empty() || proof_digest.is_empty() {
        return None;
    }

    Some(UgcSimulationProof {
        profile,
        sample_count,
        pass_rate,
        exec_safe_pass_rate,
        assumed_requirements,
        plan_fingerprint,
        proof_digest,
    })
}

fn sanitize_verification_waiver(raw: &serde_json::Value) -> Option<UgcVerificationWaiver> {
    let obj = raw.as_object()?;
    let reason = obj.get("reason").and_then(|v| v.as_str())?.trim();
    if reason != "unsupported_mechanic" {
        return None;
    }
    let note = obj
        .get("note")
        .and_then(|v| v.as_str())
        .map(|s| sanitize_bounded_text(s, 240))
        .filter(|s| !s.is_empty());

    Some(UgcVerificationWaiver {
        reason: reason.to_string(),
        note,
    })
}

/// Strictly whitelists and sanitizes a `verification` JSON value into a typed `UgcVerificationMeta`.
/// Returns `None` when the input is null, unsupported version, or contains no valid proof/waiver/telemetry.
pub fn sanitize_verification_meta(raw: &serde_json::Value) -> Option<UgcVerificationMeta> {
    let obj = raw.as_object()?;

    let schema_version = obj.get("schemaVersion").and_then(|v| v.as_u64())?;
    if schema_version != 1 {
        return None;
    }

    let chaldea_data_version = obj
        .get("chaldeaDataVersion")
        .and_then(|v| v.as_str())
        .map(|s| sanitize_bounded_text(s, 64))
        .unwrap_or_default();

    let capability_version_raw = obj
        .get("capabilityVersion")
        .and_then(|v| v.as_str())
        .map(|s| sanitize_bounded_text(s, 64))
        .unwrap_or_default();
    let capability_version = if capability_version_raw.is_empty() {
        "fgaa-cond-v1".to_string()
    } else {
        capability_version_raw
    };

    let simulation_proof = obj
        .get("simulationProof")
        .and_then(sanitize_simulation_proof);
    let waiver = obj.get("waiver").and_then(sanitize_verification_waiver);
    let telemetry_summary = obj
        .get("telemetrySummary")
        .and_then(sanitize_telemetry_summary_value);

    if simulation_proof.is_none() && waiver.is_none() && telemetry_summary.is_none() {
        return None;
    }

    Some(UgcVerificationMeta {
        schema_version: 1,
        chaldea_data_version,
        capability_version,
        simulation_proof,
        waiver,
        telemetry_summary,
    })
}

/// Sanitizes an optional `verification` JSON value, returning `None` if absent or invalid.
pub fn sanitize_verification_value(raw: &serde_json::Value) -> Option<serde_json::Value> {
    let cleaned = sanitize_verification_meta(raw)?;
    serde_json::to_value(cleaned).ok()
}

/// Sanitizes optional `verification` (and top-level `telemetrySummary` / `previewItems[].verification`)
/// inside an `FGAA-META` JSON object while preserving full backward compatibility when absent.
pub fn sanitize_verification_in_meta(meta: &mut serde_json::Value) {
    let Some(obj) = meta.as_object_mut() else {
        return;
    };

    if let Some(raw_ver) = obj.get("verification").cloned() {
        if raw_ver.is_null() {
            obj.remove("verification");
        } else if let Some(clean_val) = sanitize_verification_value(&raw_ver) {
            obj.insert("verification".to_string(), clean_val);
        } else {
            obj.remove("verification");
        }
    }

    if let Some(raw_tel) = obj.get("telemetrySummary").cloned() {
        if raw_tel.is_null() {
            obj.remove("telemetrySummary");
        } else if let Some(clean_tel) = sanitize_telemetry_summary_value(&raw_tel) {
            if let Ok(clean_val) = serde_json::to_value(clean_tel) {
                obj.insert("telemetrySummary".to_string(), clean_val);
            }
        } else {
            obj.remove("telemetrySummary");
        }
    }

    if let Some(preview_items) = obj.get_mut("previewItems").and_then(|v| v.as_array_mut()) {
        for item in preview_items {
            sanitize_verification_in_meta(item);
        }
    }
}

// ============================================================================
// Encoding, Compression, Framing, and Integrity Verification
// ============================================================================

fn marker_comment_for(marker: &str) -> Result<&'static str, String> {
    match marker {
        "party" => Ok(MARKER_PARTY),
        "collection" => Ok(MARKER_COLLECTION),
        "skill" => Ok(MARKER_SKILL),
        "servant_localization" => Ok(MARKER_SERVANT_LOCALIZATION),
        "localization_repo" => Ok(MARKER_LOCALIZATION_REPO),
        "navigation_pack" => Ok(MARKER_NAVIGATION_PACK),
        other => Err(format!("UGC_INVALID_MARKER: Unsupported marker '{other}'")),
    }
}

fn detect_marker(body: &str) -> Option<&'static str> {
    if body.contains(MARKER_NAVIGATION_PACK) {
        Some("navigation_pack")
    } else if body.contains(MARKER_LOCALIZATION_REPO) {
        Some("localization_repo")
    } else if body.contains(MARKER_SERVANT_LOCALIZATION) {
        Some("servant_localization")
    } else if body.contains(MARKER_COLLECTION) {
        Some("collection")
    } else if body.contains(MARKER_SKILL) {
        Some("skill")
    } else if body.contains(MARKER_PARTY) {
        Some("party")
    } else {
        None
    }
}

fn wrap_base64(input: &str, width: usize) -> String {
    let mut out = String::with_capacity(input.len() + input.len() / width + 2);
    for (idx, chunk) in input.as_bytes().chunks(width).enumerate() {
        if idx > 0 {
            out.push('\n');
        }
        out.push_str(std::str::from_utf8(chunk).unwrap_or(""));
    }
    out
}

pub fn gzip_bytes(raw: &[u8]) -> Result<Vec<u8>, String> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder
        .write_all(raw)
        .map_err(|e| format!("UGC_GZIP_ENCODE_ERROR: {e}"))?;
    encoder
        .finish()
        .map_err(|e| format!("UGC_GZIP_ENCODE_ERROR: {e}"))
}

pub fn gunzip_bytes_limited(compressed: &[u8], max_bytes: usize) -> Result<Vec<u8>, String> {
    let decoder = GzDecoder::new(compressed);
    let mut limited = decoder.take((max_bytes + 1) as u64);
    let mut out = Vec::new();
    limited
        .read_to_end(&mut out)
        .map_err(|e| match current_app_lang() {
            AppLang::ZhCn => format!("UGC_GZIP_DECODE_ERROR: 压缩数据损坏或无法解压: {e}"),
            AppLang::ZhTw => format!("UGC_GZIP_DECODE_ERROR: 壓縮資料損毀或無法解壓縮: {e}"),
            AppLang::EnUs => format!("UGC_GZIP_DECODE_ERROR: Compressed data is corrupted or cannot be decompressed: {e}"),
            AppLang::JaJp => format!("UGC_GZIP_DECODE_ERROR: 圧縮データが破損しているか解凍できません: {e}"),
            AppLang::KoKr => format!("UGC_GZIP_DECODE_ERROR: 압축 데이터가 손상되었거나 압축 해제할 수 없습니다: {e}"),
        })?;
    if out.len() > max_bytes {
        return Err(match current_app_lang() {
            AppLang::ZhCn => format!("UGC_PAYLOAD_TOO_LARGE: 解压后载荷超过上限 ({max_bytes} bytes)"),
            AppLang::ZhTw => format!("UGC_PAYLOAD_TOO_LARGE: 解壓後酬載超過上限 ({max_bytes} bytes)"),
            AppLang::EnUs => format!("UGC_PAYLOAD_TOO_LARGE: Decompressed payload exceeds limit ({max_bytes} bytes)"),
            AppLang::JaJp => format!("UGC_PAYLOAD_TOO_LARGE: 解凍後のペイロードが上限 ({max_bytes} bytes) を超えています"),
            AppLang::KoKr => format!("UGC_PAYLOAD_TOO_LARGE: 압축 해제된 페이로드가 한도({max_bytes} bytes)를 초과했습니다"),
        });
    }
    Ok(out)
}

fn unzip_first_json_limited(zip_bytes: &[u8], max_bytes: usize) -> Result<Vec<u8>, String> {
    let cursor = std::io::Cursor::new(zip_bytes);
    let mut archive =
        zip::ZipArchive::new(cursor).map_err(|e| format!("UGC_ZIP_DECODE_ERROR: {e}"))?;
    let total_entries = archive.len();
    for i in 0..total_entries {
        let file = archive
            .by_index(i)
            .map_err(|e| format!("UGC_ZIP_DECODE_ERROR: {e}"))?;
        if file.is_dir() {
            continue;
        }
        let name = file.name().to_ascii_lowercase();
        if name.ends_with(".json") || name.ends_with(".fga") || total_entries == 1 {
            let mut limited = file.take((max_bytes + 1) as u64);
            let mut out = Vec::new();
            limited
                .read_to_end(&mut out)
                .map_err(|e| format!("UGC_ZIP_DECODE_ERROR: {e}"))?;
            if out.len() > max_bytes {
                return Err(tr(
                    "UGC_PAYLOAD_TOO_LARGE: ZIP 解压内容超过 10 MiB 上限",
                    "UGC_PAYLOAD_TOO_LARGE: ZIP 解壓內容超過 10 MiB 上限",
                    "UGC_PAYLOAD_TOO_LARGE: Decompressed ZIP content exceeds 10 MiB limit",
                    "UGC_PAYLOAD_TOO_LARGE: ZIP の展開内容が 10 MiB 上限を超えています",
                    "UGC_PAYLOAD_TOO_LARGE: ZIP 압축 해제 내용이 10 MiB 한도를 초과했습니다",
                )
                .into());
            }
            return Ok(out);
        }
    }
    Err(tr(
        "UGC_ZIP_EMPTY: ZIP 附件中未找到有效 JSON 文件",
        "UGC_ZIP_EMPTY: ZIP 附件中找不到有效 JSON 檔案",
        "UGC_ZIP_EMPTY: No valid JSON file found in ZIP attachment",
        "UGC_ZIP_EMPTY: ZIP 添付ファイル内に有効な JSON ファイルが見つかりません",
        "UGC_ZIP_EMPTY: ZIP 첨부 파일에서 유효한 JSON 파일을 찾을 수 없습니다",
    )
    .into())
}

pub fn extract_block(text: &str, begin: &str, end: &str) -> Option<String> {
    let start_idx = text.find(begin)? + begin.len();
    let rest = &text[start_idx..];
    let end_idx = rest.find(end)?;
    Some(rest[..end_idx].trim().to_string())
}

fn format_body_template(
    introduction: &str,
    marker_comment: &str,
    meta_json: &str,
    manifest: &UgcStorageManifest,
    payload_section: Option<(&str, &str, &str)>,
) -> Result<String, String> {
    let envelope = FgaaManifestEnvelope {
        storage: manifest.clone(),
    };
    let manifest_json = serde_json::to_string_pretty(&envelope)
        .map_err(|e| format!("UGC_SERIALIZE_ERROR: {e}"))?;

    let mut body = String::new();
    let intro = introduction.trim();
    if !intro.is_empty() {
        body.push_str(intro);
        body.push_str("\n\n");
    }
    body.push_str(marker_comment);
    body.push_str("\n\n<details>\n<summary>");
    body.push_str(tr(
        "FGAA 社区数据（由客户端自动解析）",
        "FGAA 社群資料（由用戶端自動解析）",
        "FGAA Community Data (auto-parsed by client)",
        "FGAA コミュニティデータ（クライアントにより自動解析）",
        "FGAA 커뮤니티 데이터 (클라이언트 자동 파싱)",
    ));
    body.push_str("</summary>\n\n");
    body.push_str(META_BEGIN);
    body.push('\n');
    body.push_str(meta_json);
    body.push('\n');
    body.push_str(META_END);
    body.push_str("\n\n");
    body.push_str(MANIFEST_BEGIN);
    body.push('\n');
    body.push_str(&manifest_json);
    body.push('\n');
    body.push_str(MANIFEST_END);
    if let Some((begin_tag, content, end_tag)) = payload_section {
        body.push_str("\n\n");
        body.push_str(begin_tag);
        body.push('\n');
        body.push_str(content);
        body.push('\n');
        body.push_str(end_tag);
    }
    body.push_str("\n\n</details>\n");
    Ok(body)
}

pub fn format_comment_part(index: usize, chunk_wrapped: &str) -> String {
    format!(
        "<!-- fgaa-ugc-part:{index} -->\n\nFGAA-PART-{index}-BEGIN\n{chunk_wrapped}\nFGAA-PART-{index}-END\n"
    )
}

#[derive(Debug, Clone)]
pub enum EncodedSubmissionPlan {
    GithubRepo {
        body: String,
    },
    Inline {
        body: String,
    },
    CompressedInline {
        body: String,
    },
    CompressedComments {
        placeholder_body: String,
        meta_json: String,
        marker_comment: &'static str,
        raw_sha256: String,
        raw_byte_length: usize,
        compressed_byte_length: usize,
        parts_wrapped: Vec<(usize, String, String, usize)>, // (index, wrapped_b64, sha256, byte_len)
    },
    Attachment {
        body: String,
        file_name: String,
        attachment_gzip: Vec<u8>,
        raw_sha256: String,
    },
}

pub fn encode_submission_plan(
    title: &str,
    introduction: &str,
    payload: &UgcPublishPayload,
) -> Result<EncodedSubmissionPlan, String> {
    let marker_comment = marker_comment_for(&payload.marker)?;
    let mut sanitized_meta = payload.meta.clone();
    sanitize_verification_in_meta(&mut sanitized_meta);
    let meta_json = serde_json::to_string_pretty(&sanitized_meta)
        .map_err(|e| format!("UGC_SERIALIZE_ERROR: {e}"))?;

    if let Some(ref repo_ref) = payload.repo_ref {
        let valid_ref = validate_repo_ref(repo_ref)?;
        let expected_kind = payload
            .expected_repo_kind
            .as_deref()
            .unwrap_or(match payload.marker.as_str() {
                "skill" => "ai_skill_single",
                "localization_repo" => "wiki_localization_repo",
                "navigation_pack" => "navigation_pack_collection",
                _ => "party_collection",
            })
            .to_string();
        if !matches!(
            expected_kind.as_str(),
            "party_collection"
                | "ai_skill_single"
                | "ai_skill_directory"
                | "wiki_localization_repo"
                | "navigation_pack_collection"
        ) {
            return Err(format!(
                "UGC_INVALID_REPO_KIND: Unsupported expectedKind '{expected_kind}'"
            ));
        }
        let manifest = UgcStorageManifest::GithubRepo {
            revision: 1,
            repo_ref: valid_ref,
            expected_kind,
        };
        let body = format_body_template(introduction, marker_comment, &meta_json, &manifest, None)?;
        return Ok(EncodedSubmissionPlan::GithubRepo { body });
    }

    let data = payload
        .data
        .as_ref()
        .ok_or_else(|| {
            tr(
                "UGC_MISSING_PAYLOAD: 非仓库索引帖必须提供 data 载荷",
                "UGC_MISSING_PAYLOAD: 非儲存庫索引貼文必須提供 data 酬載",
                "UGC_MISSING_PAYLOAD: Non-repository index posts must provide a data payload",
                "UGC_MISSING_PAYLOAD: リポジトリインデックス以外の投稿には data ペイロードが必要です",
                "UGC_MISSING_PAYLOAD: 저장소 인덱스 외의 게시글에는 data 페이로드가 필요합니다",
            )
            .to_string()
        })?;
    let raw_json = serde_json::to_string(data).map_err(|e| format!("UGC_SERIALIZE_ERROR: {e}"))?;
    let raw_bytes = raw_json.as_bytes();
    if raw_bytes.len() > MAX_TOTAL_FETCH_BYTES {
        return Err(tr(
            "UGC_PAYLOAD_TOO_LARGE: 载荷超过 10 MiB 上限",
            "UGC_PAYLOAD_TOO_LARGE: 酬載超過 10 MiB 上限",
            "UGC_PAYLOAD_TOO_LARGE: Payload exceeds 10 MiB limit",
            "UGC_PAYLOAD_TOO_LARGE: ペイロードが 10 MiB 上限を超えています",
            "UGC_PAYLOAD_TOO_LARGE: 페이로드가 10 MiB 한도를 초과했습니다",
        )
        .into());
    }
    let raw_sha256 = sha256_hex(raw_bytes);

    // §7.2: navigation_pack Discussions data MUST conform to the `fgaa.navigationPackPayload` envelope
    // (<= 150 KiB raw .fgaanav) and always encode via CompressedInline / CompressedComments (never plain Inline).
    if payload.marker == "navigation_pack" {
        let decoded = crate::ugc::navigation::extract_verified_nav_pack_bytes_from_envelope(
            data,
            Some(&sanitized_meta),
        )?;
        if decoded.len() > MAX_INLINE_DISCUSSION_NAV_PACK_BYTES {
            return Err(format!(
                "UGC_NAV_PACK_TOO_LARGE_FOR_DISCUSSION: .fgaanav size {} exceeds 150 KiB ({} bytes)",
                decoded.len(),
                MAX_INLINE_DISCUSSION_NAV_PACK_BYTES
            ));
        }
    }

    // Tier 1: inline (skipped for binary navigation_pack envelopes per §7.2)
    if payload.marker != "navigation_pack" && raw_json.len() <= INLINE_LIMIT {
        let manifest = UgcStorageManifest::Inline {
            revision: 1,
            sha256: raw_sha256,
            byte_length: raw_bytes.len(),
        };
        let body = format_body_template(
            introduction,
            marker_comment,
            &meta_json,
            &manifest,
            Some((JSON_BEGIN, &raw_json, JSON_END)),
        )?;
        return Ok(EncodedSubmissionPlan::Inline { body });
    }

    // Tier 2+: gzip + base64
    let compressed = gzip_bytes(raw_bytes)?;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&compressed);
    let wrapped = wrap_base64(&b64, BASE64_WRAP_COLS);

    if wrapped.len() <= INLINE_LIMIT {
        let manifest = UgcStorageManifest::CompressedInline {
            revision: 1,
            sha256: raw_sha256,
            compression: "gzip".into(),
            encoding: "base64".into(),
            byte_length: raw_bytes.len(),
            compressed_byte_length: compressed.len(),
        };
        let body = format_body_template(
            introduction,
            marker_comment,
            &meta_json,
            &manifest,
            Some((GZIP_BEGIN, &wrapped, GZIP_END)),
        )?;
        return Ok(EncodedSubmissionPlan::CompressedInline { body });
    }

    // Tier 3: compressedComments (split raw base64 string into chunks <= COMMENT_PART_LIMIT after wrapping)
    // With 76-col wrapping, ~77/76 expansion, so keep raw base64 chunk <= 48_000 chars.
    let raw_chunk_size = 48_000usize;
    let total_parts = (b64.len() + raw_chunk_size - 1) / raw_chunk_size;
    if total_parts <= MAX_COMMENT_PARTS {
        let mut parts_wrapped = Vec::with_capacity(total_parts);
        let mut manual_parts = Vec::with_capacity(total_parts);
        for (idx, slice) in b64.as_bytes().chunks(raw_chunk_size).enumerate() {
            let chunk_str = std::str::from_utf8(slice).unwrap_or("");
            let chunk_sha = sha256_hex(chunk_str.as_bytes());
            let chunk_wrapped = wrap_base64(chunk_str, BASE64_WRAP_COLS);
            parts_wrapped.push((idx, chunk_wrapped, chunk_sha.clone(), chunk_str.len()));
            manual_parts.push(UgcCommentPartManifest {
                index: idx,
                comment_id: format!("manual-part-{idx}"),
                byte_length: chunk_str.len(),
                sha256: chunk_sha,
            });
        }
        let manifest = UgcStorageManifest::CompressedComments {
            revision: 1,
            sha256: raw_sha256.clone(),
            compression: "gzip".into(),
            encoding: "base64".into(),
            byte_length: raw_bytes.len(),
            compressed_byte_length: compressed.len(),
            parts: manual_parts,
        };
        let placeholder_body =
            format_body_template(introduction, marker_comment, &meta_json, &manifest, None)?;
        return Ok(EncodedSubmissionPlan::CompressedComments {
            placeholder_body,
            meta_json,
            marker_comment,
            raw_sha256,
            raw_byte_length: raw_bytes.len(),
            compressed_byte_length: compressed.len(),
            parts_wrapped,
        });
    }

    // Tier 4: attachment
    let slug: String = title
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect::<String>()
        .trim_matches('-')
        .chars()
        .take(48)
        .collect();
    let file_name = if slug.is_empty() {
        format!("fgaa-{}.json.gz", payload.marker)
    } else {
        format!("{slug}.json.gz")
    };
    let manifest = UgcStorageManifest::Attachment {
        revision: 1,
        sha256: raw_sha256.clone(),
        file_name: file_name.clone(),
        compression: "gzip".into(),
        url: "https://github.com/user-attachments/files/REPLACE_AFTER_UPLOAD".into(),
    };
    let body = format_body_template(introduction, marker_comment, &meta_json, &manifest, None)?;
    Ok(EncodedSubmissionPlan::Attachment {
        body,
        file_name,
        attachment_gzip: compressed,
        raw_sha256,
    })
}

pub fn build_manual_submission_plan(
    title: &str,
    introduction: &str,
    payload: &UgcPublishPayload,
) -> Result<UgcManualSubmission, String> {
    let plan = encode_submission_plan(title, introduction, payload)?;
    let lang = crate::app_lang::current_app_lang();
    match plan {
        EncodedSubmissionPlan::GithubRepo { body } => Ok(UgcManualSubmission {
            title: title.to_string(),
            body,
            storage_mode: "githubRepo".into(),
            comment_parts: vec![],
            attachment_file_name: None,
            attachment_base64: None,
            attachment_sha256: None,
            instructions: lang
                .pick(
                    "在 GitHub Discussions 新建帖子，粘贴上方标题和正文即可发布仓库订阅索引帖。",
                    "在 GitHub Discussions 建立新貼文，貼上上方標題與內文即可發佈儲存庫訂閱索引貼文。",
                    "Create a new GitHub Discussion and paste the title and body above to publish the repository index post.",
                    "GitHub Discussions で新規投稿を作成し、上のタイトルと本文を貼り付けてリポジトリ購読インデックスを公開してください。",
                    "GitHub Discussions에서 새 게시글을 만들고 위 제목과 본문을 붙여넣어 저장소 구독 인덱스 게시글을 게시하세요.",
                )
                .into(),
        }),
        EncodedSubmissionPlan::Inline { body } => Ok(UgcManualSubmission {
            title: title.to_string(),
            body,
            storage_mode: "inline".into(),
            comment_parts: vec![],
            attachment_file_name: None,
            attachment_base64: None,
            attachment_sha256: None,
            instructions: lang
                .pick(
                    "在 GitHub Discussions 新建帖子，直接复制粘贴标题和正文即可发布。",
                    "在 GitHub Discussions 建立新貼文，直接複製貼上標題與內文即可發佈。",
                    "Create a new GitHub Discussion and copy-paste the title and body to publish.",
                    "GitHub Discussions で新規投稿を作成し、タイトルと本文をそのまま貼り付けて公開してください。",
                    "GitHub Discussions에서 새 게시글을 만들고 제목과 본문을 복사해 붙여넣어 게시하세요.",
                )
                .into(),
        }),
        EncodedSubmissionPlan::CompressedInline { body } => Ok(UgcManualSubmission {
            title: title.to_string(),
            body,
            storage_mode: "compressedInline".into(),
            comment_parts: vec![],
            attachment_file_name: None,
            attachment_base64: None,
            attachment_sha256: None,
            instructions: lang
                .pick(
                    "正文已自动 gzip 压缩打包，在 GitHub Discussions 新建帖子并完整粘贴即可。",
                    "內文已自動 gzip 壓縮打包，在 GitHub Discussions 建立新貼文並完整貼上即可。",
                    "The body is automatically gzip-compressed; create a new GitHub Discussion and paste the full text.",
                    "本文は自動的に gzip 圧縮されています。GitHub Discussions で新規投稿を作成し、全文を貼り付けてください。",
                    "본문이 자동으로 gzip 압축되었습니다. GitHub Discussions에서 새 게시글을 만들고 전체 내용을 붙여넣으세요.",
                )
                .into(),
        }),
        EncodedSubmissionPlan::CompressedComments {
            placeholder_body,
            parts_wrapped,
            ..
        } => {
            let comment_parts: Vec<String> = parts_wrapped
                .iter()
                .map(|(idx, wrapped, _, _)| format_comment_part(*idx, wrapped))
                .collect();
            Ok(UgcManualSubmission {
                title: title.to_string(),
                body: placeholder_body,
                storage_mode: "compressedComments".into(),
                comment_parts,
                attachment_file_name: None,
                attachment_base64: None,
                attachment_sha256: None,
                instructions: lang
                    .pick(
                        "内容较大已自动分片：请先用正文创建 Discussion 主帖，然后按顺序逐条回复下方所有分片评论。",
                        "內容較大已自動分片：請先用內文建立 Discussion 主貼文，然後依序逐條回覆下方所有分片留言。",
                        "Payload was automatically split into chunks: create the main Discussion with the body first, then reply with each chunk comment in order.",
                        "データが大きいため自動分割されました。まず本文でディスカッションを作成し、続けて下の分割コメントを順番に返信してください。",
                        "데이터가 커서 자동 분할되었습니다. 먼저 본문으로 Discussion 메인 글을 작성한 뒤 아래 분할 댓글을 순서대로 등록하세요.",
                    )
                    .into(),
            })
        }
        EncodedSubmissionPlan::Attachment {
            body,
            file_name,
            attachment_gzip,
            raw_sha256,
        } => {
            let b64 = base64::engine::general_purpose::STANDARD.encode(&attachment_gzip);
            Ok(UgcManualSubmission {
                title: title.to_string(),
                body,
                storage_mode: "attachment".into(),
                comment_parts: vec![],
                attachment_file_name: Some(file_name),
                attachment_base64: Some(b64),
                attachment_sha256: Some(raw_sha256),
                instructions: lang
                    .pick(
                        "内容超出评论分片上限：请导出 .json.gz 附件并拖拽上传到 GitHub Discussion 编辑器，然后将生成的 https://github.com/user-attachments/... 链接填入正文 FGAA-MANIFEST 的 url 字段中。",
                        "內容超出留言分片上限：請匯出 .json.gz 附件並拖曳上傳至 GitHub Discussion 編輯器，再將產生的 https://github.com/user-attachments/... 連結填入內文 FGAA-MANIFEST 的 url 欄位。",
                        "Payload exceeds comment chunk limits: export the .json.gz attachment, drag-upload it into the GitHub Discussion editor, and paste the generated https://github.com/user-attachments/... URL into the FGAA-MANIFEST url field.",
                        "コメント分割の上限を超えました。.json.gz 添付ファイルを書き出して GitHub Discussion エディタにアップロードし、生成された https://github.com/user-attachments/... URL を本文 FGAA-MANIFEST の url 欄に記入してください。",
                        "댓글 분할 한도를 초과했습니다. .json.gz 첨부 파일을 내보내 GitHub Discussion 편집기에 업로드한 뒤 생성된 https://github.com/user-attachments/... URL을 본문 FGAA-MANIFEST의 url 필드에 입력하세요.",
                    )
                    .into(),
            })
        }
    }
}

fn extract_introduction(body: &str) -> String {
    let cutoff = [
        body.find(MARKER_PARTY),
        body.find(MARKER_COLLECTION),
        body.find(MARKER_SKILL),
        body.find(MARKER_SERVANT_LOCALIZATION),
        body.find(MARKER_LOCALIZATION_REPO),
        body.find(MARKER_NAVIGATION_PACK),
        body.find("<details>"),
        body.find(META_BEGIN),
    ]
    .into_iter()
    .flatten()
    .min();
    let raw = match cutoff {
        Some(idx) => &body[..idx],
        None => body,
    };
    raw.trim().to_string()
}

/// Parses `[配队][CN][90++/6加成] 剑美杜莎3T`, `[合集][CN][8队] ...`, `[Skill][无限池] ...`,
/// `[汉化][No.428][技/绊/语JP/语CN] ...`, `[汉化仓][简中][86骑] ...`
pub fn parse_title_hints(title: &str, fallback_kind: &str) -> (String, Option<String>, Vec<String>) {
    let bracket_re = Regex::new(r"\[([^\[\]]+)\]").unwrap();
    let brackets: Vec<String> = bracket_re
        .captures_iter(title)
        .filter_map(|c| c.get(1).map(|m| m.as_str().trim().to_string()))
        .filter(|s| !s.is_empty())
        .collect();

    let mut item_type = match fallback_kind {
        "skill" => "skill".to_string(),
        "localization" => "servant_localization".to_string(),
        "navigation" => "navigation_pack".to_string(),
        _ => "party".to_string(),
    };
    let mut region = None;
    let mut tags = Vec::new();

    for token in brackets {
        let lower = token.to_ascii_lowercase();
        if token == "合集" || lower == "collection" {
            item_type = "collection".into();
        } else if token == "配队" || lower == "party" {
            item_type = "party".into();
        } else if lower == "skill" || token == "技能" || token == "ai技能" {
            item_type = "skill".into();
        } else if token == "汉化仓" || lower == "localization_repo" {
            item_type = "localization_repo".into();
        } else if token == "汉化" || lower == "servant_localization" || lower == "localization" {
            item_type = "servant_localization".into();
        } else if token == "导航" || token == "导航适配" || lower == "nav" || lower == "navigation_pack" {
            item_type = "navigation_pack".into();
        } else if matches!(lower.as_str(), "cn" | "jp" | "tw" | "na" | "kr") {
            region = Some(lower);
        } else {
            for part in token.split('/').map(str::trim).filter(|s| !s.is_empty()) {
                tags.push(part.to_string());
            }
        }
    }
    (item_type, region, tags)
}

pub fn parse_discussion_url(
    raw_url: &str,
    allow_insecure_loopback: bool,
) -> Result<(String, String, u64), String> {
    let parsed = Url::parse(raw_url.trim()).map_err(|e| match current_app_lang() {
        AppLang::ZhCn => format!("UGC_INVALID_DISCUSSION_URL: 无效的链接格式: {e}"),
        AppLang::ZhTw => format!("UGC_INVALID_DISCUSSION_URL: 無效的連結格式: {e}"),
        AppLang::EnUs => format!("UGC_INVALID_DISCUSSION_URL: Invalid URL format: {e}"),
        AppLang::JaJp => format!("UGC_INVALID_DISCUSSION_URL: 無効な URL 形式です: {e}"),
        AppLang::KoKr => format!("UGC_INVALID_DISCUSSION_URL: 잘못된 링크 형식입니다: {e}"),
    })?;
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    let is_loopback = allow_insecure_loopback
        && parsed.scheme() == "http"
        && (host == "127.0.0.1" || host == "localhost");
    if !is_loopback {
        if parsed.scheme() != "https" || host != "github.com" {
            return Err(tr(
                "UGC_INVALID_DISCUSSION_URL: 仅支持 https://github.com/<owner>/<repo>/discussions/<number> 链接",
                "UGC_INVALID_DISCUSSION_URL: 僅支援 https://github.com/<owner>/<repo>/discussions/<number> 連結",
                "UGC_INVALID_DISCUSSION_URL: Only https://github.com/<owner>/<repo>/discussions/<number> URLs are supported",
                "UGC_INVALID_DISCUSSION_URL: https://github.com/<owner>/<repo>/discussions/<number> 形式のリンクのみ対応しています",
                "UGC_INVALID_DISCUSSION_URL: https://github.com/<owner>/<repo>/discussions/<number> 링크만 지원됩니다",
            )
            .into());
        }
    }
    let segments: Vec<&str> = parsed
        .path_segments()
        .map(|s| s.filter(|p| !p.is_empty()).collect())
        .unwrap_or_default();
    if segments.len() < 4 || segments[2] != "discussions" {
        return Err(tr(
            "UGC_INVALID_DISCUSSION_URL: 链接格式应为 https://github.com/<owner>/<repo>/discussions/<number>",
            "UGC_INVALID_DISCUSSION_URL: 連結格式應為 https://github.com/<owner>/<repo>/discussions/<number>",
            "UGC_INVALID_DISCUSSION_URL: URL format must be https://github.com/<owner>/<repo>/discussions/<number>",
            "UGC_INVALID_DISCUSSION_URL: URL は https://github.com/<owner>/<repo>/discussions/<number> 形式である必要があります",
            "UGC_INVALID_DISCUSSION_URL: 링크 형식은 https://github.com/<owner>/<repo>/discussions/<number> 이어야 합니다",
        )
        .into());
    }
    let owner = segments[0];
    let repo = segments[1];
    if !is_valid_github_owner(owner) || !is_valid_github_repo(repo) {
        return Err(tr(
            "UGC_INVALID_DISCUSSION_URL: 非法的仓库名",
            "UGC_INVALID_DISCUSSION_URL: 無效的儲存庫名稱",
            "UGC_INVALID_DISCUSSION_URL: Invalid repository name",
            "UGC_INVALID_DISCUSSION_URL: 無効なリポジトリ名です",
            "UGC_INVALID_DISCUSSION_URL: 잘못된 저장소 이름입니다",
        )
        .into());
    }
    let number: u64 = segments[3].parse().map_err(|_| {
        tr(
            "UGC_INVALID_DISCUSSION_URL: 帖子编号无效",
            "UGC_INVALID_DISCUSSION_URL: 貼文編號無效",
            "UGC_INVALID_DISCUSSION_URL: Invalid discussion number",
            "UGC_INVALID_DISCUSSION_URL: 投稿番号が無効です",
            "UGC_INVALID_DISCUSSION_URL: 게시글 번호가 유효하지 않습니다",
        )
        .to_string()
    })?;
    Ok((owner.to_string(), repo.to_string(), number))
}

/// Decodes body + optional comment bodies + optional attachment downloader into a verified `UgcLoadedDiscussion`.
pub async fn decode_discussion_payload(
    client: &GitHubClient,
    mode: &str,
    kind: &str,
    id: String,
    number: u64,
    title: String,
    url: String,
    author_login: Option<String>,
    created_at: String,
    updated_at: String,
    body: &str,
    comments_by_id: &HashMap<String, String>,
    ordered_comments: &[String],
) -> Result<UgcLoadedDiscussion, String> {
    let meta_str = extract_block(body, META_BEGIN, META_END).ok_or_else(|| {
        tr(
            "UGC_PROTOCOL_MISSING_META: 该帖子不包含 FGAA-META 协议头",
            "UGC_PROTOCOL_MISSING_META: 該貼文不包含 FGAA-META 協定標頭",
            "UGC_PROTOCOL_MISSING_META: Discussion does not contain an FGAA-META header",
            "UGC_PROTOCOL_MISSING_META: この投稿には FGAA-META ヘッダーが含まれていません",
            "UGC_PROTOCOL_MISSING_META: 이 게시글에 FGAA-META 프로토콜 헤더가 없습니다",
        )
        .to_string()
    })?;
    let manifest_str = extract_block(body, MANIFEST_BEGIN, MANIFEST_END).ok_or_else(|| {
        tr(
            "UGC_PROTOCOL_MISSING_MANIFEST: 该帖子不包含 FGAA-MANIFEST 协议头",
            "UGC_PROTOCOL_MISSING_MANIFEST: 該貼文不包含 FGAA-MANIFEST 協定標頭",
            "UGC_PROTOCOL_MISSING_MANIFEST: Discussion does not contain an FGAA-MANIFEST header",
            "UGC_PROTOCOL_MISSING_MANIFEST: この投稿には FGAA-MANIFEST ヘッダーが含まれていません",
            "UGC_PROTOCOL_MISSING_MANIFEST: 이 게시글에 FGAA-MANIFEST 프로토콜 헤더가 없습니다",
        )
        .to_string()
    })?;

    let meta: serde_json::Value = serde_json::from_str(&meta_str)
        .map_err(|e| format!("UGC_PROTOCOL_INVALID_META: {e}"))?;
    let manifest_envelope: FgaaManifestEnvelope = serde_json::from_str(&manifest_str)
        .or_else(|_| {
            // Also tolerate bare UgcStorageManifest without { "storage": ... } wrapper
            serde_json::from_str::<UgcStorageManifest>(&manifest_str)
                .map(|storage| FgaaManifestEnvelope { storage })
        })
        .map_err(|e| format!("UGC_PROTOCOL_INVALID_MANIFEST: {e}"))?;

    let marker = detect_marker(body)
        .unwrap_or_else(|| match meta.get("kind").and_then(|v| v.as_str()) {
            Some("fgaa.onlinePartyCollection") => "collection",
            Some("fgaa.onlineAiSkill") => "skill",
            Some("fgaa.onlineServantLocalization") => "servant_localization",
            Some("fgaa.onlineLocalizationRepo") => "localization_repo",
            Some("fgaa.navigationPack") => "navigation_pack",
            _ => "party",
        })
        .to_string();

    let introduction = extract_introduction(body);
    let manifest = manifest_envelope.storage;

    match &manifest {
        UgcStorageManifest::GithubRepo {
            repo_ref,
            expected_kind,
            ..
        } => {
            let clean_ref = validate_repo_ref(repo_ref)?;
            Ok(UgcLoadedDiscussion {
                mode: mode.into(),
                kind: kind.into(),
                id,
                number,
                title,
                url,
                author_login,
                created_at,
                updated_at,
                introduction,
                marker,
                meta,
                manifest: UgcStorageManifest::GithubRepo {
                    revision: 1,
                    repo_ref: clean_ref.clone(),
                    expected_kind: expected_kind.clone(),
                },
                payload: None,
                repo_ref: Some(clean_ref),
                expected_repo_kind: Some(expected_kind.clone()),
                is_subscribable: true,
            })
        }
        UgcStorageManifest::Inline { sha256, .. } => {
            let json_text = extract_block(body, JSON_BEGIN, JSON_END).ok_or_else(|| {
                tr(
                    "UGC_PROTOCOL_MISSING_JSON: 缺少 FGAA-JSON 数据块",
                    "UGC_PROTOCOL_MISSING_JSON: 缺少 FGAA-JSON 資料區塊",
                    "UGC_PROTOCOL_MISSING_JSON: Missing FGAA-JSON data block",
                    "UGC_PROTOCOL_MISSING_JSON: FGAA-JSON データブロックがありません",
                    "UGC_PROTOCOL_MISSING_JSON: FGAA-JSON 데이터 블록이 없습니다",
                )
                .to_string()
            })?;
            if json_text.len() > MAX_TOTAL_FETCH_BYTES {
                return Err(tr(
                    "UGC_PAYLOAD_TOO_LARGE: 内联载荷超过大小上限",
                    "UGC_PAYLOAD_TOO_LARGE: 內嵌酬載超過大小上限",
                    "UGC_PAYLOAD_TOO_LARGE: Inline payload exceeds size limit",
                    "UGC_PAYLOAD_TOO_LARGE: インラインペイロードがサイズ上限を超えています",
                    "UGC_PAYLOAD_TOO_LARGE: 인라인 페이로드가 크기 한도를 초과했습니다",
                )
                .into());
            }
            let actual_sha = sha256_hex(json_text.as_bytes());
            if !actual_sha.eq_ignore_ascii_case(sha256) {
                return Err(match current_app_lang() {
                    AppLang::ZhCn => format!("UGC_CHECKSUM_MISMATCH: 数据 SHA-256 校验失败（expected {sha256}, actual {actual_sha}）"),
                    AppLang::ZhTw => format!("UGC_CHECKSUM_MISMATCH: 資料 SHA-256 校驗失敗（expected {sha256}, actual {actual_sha}）"),
                    AppLang::EnUs => format!("UGC_CHECKSUM_MISMATCH: Data SHA-256 verification failed (expected {sha256}, actual {actual_sha})"),
                    AppLang::JaJp => format!("UGC_CHECKSUM_MISMATCH: データの SHA-256 検証に失敗しました（expected {sha256}, actual {actual_sha}）"),
                    AppLang::KoKr => format!("UGC_CHECKSUM_MISMATCH: 데이터 SHA-256 검증 실패 (expected {sha256}, actual {actual_sha})"),
                });
            }
            let payload: serde_json::Value = serde_json::from_str(&json_text)
                .map_err(|e| format!("UGC_INVALID_PAYLOAD_JSON: {e}"))?;
            Ok(UgcLoadedDiscussion {
                mode: mode.into(),
                kind: kind.into(),
                id,
                number,
                title,
                url,
                author_login,
                created_at,
                updated_at,
                introduction,
                marker,
                meta,
                manifest,
                payload: Some(payload),
                repo_ref: None,
                expected_repo_kind: None,
                is_subscribable: false,
            })
        }
        UgcStorageManifest::CompressedInline { sha256, .. } => {
            let b64_block = extract_block(body, GZIP_BEGIN, GZIP_END).ok_or_else(|| {
                tr(
                    "UGC_PROTOCOL_MISSING_GZIP: 缺少 FGAA-GZIP 数据块",
                    "UGC_PROTOCOL_MISSING_GZIP: 缺少 FGAA-GZIP 資料區塊",
                    "UGC_PROTOCOL_MISSING_GZIP: Missing FGAA-GZIP data block",
                    "UGC_PROTOCOL_MISSING_GZIP: FGAA-GZIP データブロックがありません",
                    "UGC_PROTOCOL_MISSING_GZIP: FGAA-GZIP 데이터 블록이 없습니다",
                )
                .to_string()
            })?;
            let compact: String = b64_block.chars().filter(|c| !c.is_whitespace()).collect();
            let compressed = base64::engine::general_purpose::STANDARD
                .decode(&compact)
                .map_err(|e| format!("UGC_BASE64_DECODE_ERROR: {e}"))?;
            let raw_bytes = gunzip_bytes_limited(&compressed, MAX_TOTAL_FETCH_BYTES)?;
            let actual_sha = sha256_hex(&raw_bytes);
            if !actual_sha.eq_ignore_ascii_case(sha256) {
                return Err(match current_app_lang() {
                    AppLang::ZhCn => format!("UGC_CHECKSUM_MISMATCH: 压缩载荷 SHA-256 校验失败（expected {sha256}, actual {actual_sha}）"),
                    AppLang::ZhTw => format!("UGC_CHECKSUM_MISMATCH: 壓縮酬載 SHA-256 校驗失敗（expected {sha256}, actual {actual_sha}）"),
                    AppLang::EnUs => format!("UGC_CHECKSUM_MISMATCH: Compressed payload SHA-256 verification failed (expected {sha256}, actual {actual_sha})"),
                    AppLang::JaJp => format!("UGC_CHECKSUM_MISMATCH: 圧縮ペイロードの SHA-256 検証に失敗しました（expected {sha256}, actual {actual_sha}）"),
                    AppLang::KoKr => format!("UGC_CHECKSUM_MISMATCH: 압축 페이로드 SHA-256 검증 실패 (expected {sha256}, actual {actual_sha})"),
                });
            }
            let payload: serde_json::Value = serde_json::from_slice(&raw_bytes)
                .map_err(|e| format!("UGC_INVALID_PAYLOAD_JSON: {e}"))?;
            if marker == "navigation_pack" {
                let decoded = crate::ugc::navigation::extract_verified_nav_pack_bytes_from_envelope(
                    &payload,
                    Some(&meta),
                )?;
                if decoded.len() > MAX_INLINE_DISCUSSION_NAV_PACK_BYTES {
                    return Err(format!(
                        "UGC_NAV_PACK_TOO_LARGE_FOR_DISCUSSION: Decoded .fgaanav exceeds 150 KiB ({} bytes)",
                        MAX_INLINE_DISCUSSION_NAV_PACK_BYTES
                    ));
                }
            }
            Ok(UgcLoadedDiscussion {
                mode: mode.into(),
                kind: kind.into(),
                id,
                number,
                title,
                url,
                author_login,
                created_at,
                updated_at,
                introduction,
                marker,
                meta,
                manifest,
                payload: Some(payload),
                repo_ref: None,
                expected_repo_kind: None,
                is_subscribable: false,
            })
        }
        UgcStorageManifest::CompressedComments { sha256, parts, .. } => {
            if parts.is_empty() || parts.len() > MAX_COMMENT_PARTS {
                let len = parts.len();
                return Err(match current_app_lang() {
                    AppLang::ZhCn => format!("UGC_INVALID_PARTS: 评论分片数量非法（{len}）"),
                    AppLang::ZhTw => format!("UGC_INVALID_PARTS: 留言分片數量無效（{len}）"),
                    AppLang::EnUs => format!("UGC_INVALID_PARTS: Invalid comment chunk count ({len})"),
                    AppLang::JaJp => format!("UGC_INVALID_PARTS: コメント分割数が無効です（{len}）"),
                    AppLang::KoKr => format!("UGC_INVALID_PARTS: 댓글 분할 수가 잘못되었습니다 ({len})"),
                });
            }
            let mut sorted_parts = parts.clone();
            sorted_parts.sort_by_key(|p| p.index);

            let mut combined_b64 = String::new();
            for part in &sorted_parts {
                let begin_tag = format!("FGAA-PART-{}-BEGIN", part.index);
                let end_tag = format!("FGAA-PART-{}-END", part.index);

                let comment_body = comments_by_id
                    .get(&part.comment_id)
                    .map(String::as_str)
                    .or_else(|| {
                        ordered_comments
                            .iter()
                            .find(|c| c.contains(&begin_tag) && c.contains(&end_tag))
                            .map(String::as_str)
                    })
                    .ok_or_else(|| {
                        let idx = part.index;
                        let cid = &part.comment_id;
                        match current_app_lang() {
                            AppLang::ZhCn => format!("UGC_MISSING_COMMENT_PART: 缺少评论分片 #{idx} (commentId={cid})"),
                            AppLang::ZhTw => format!("UGC_MISSING_COMMENT_PART: 缺少留言分片 #{idx} (commentId={cid})"),
                            AppLang::EnUs => format!("UGC_MISSING_COMMENT_PART: Missing comment chunk #{idx} (commentId={cid})"),
                            AppLang::JaJp => format!("UGC_MISSING_COMMENT_PART: コメント分割 #{idx} が見つかりません (commentId={cid})"),
                            AppLang::KoKr => format!("UGC_MISSING_COMMENT_PART: 댓글 분할 #{idx}이(가) 없습니다 (commentId={cid})"),
                        }
                    })?;

                let part_block = extract_block(comment_body, &begin_tag, &end_tag).ok_or_else(|| {
                    let idx = part.index;
                    match current_app_lang() {
                        AppLang::ZhCn => format!("UGC_CORRUPT_COMMENT_PART: 分片 #{idx} 缺少边界标记"),
                        AppLang::ZhTw => format!("UGC_CORRUPT_COMMENT_PART: 分片 #{idx} 缺少邊界標記"),
                        AppLang::EnUs => format!("UGC_CORRUPT_COMMENT_PART: Chunk #{idx} is missing boundary markers"),
                        AppLang::JaJp => format!("UGC_CORRUPT_COMMENT_PART: 分割 #{idx} に境界マーカーがありません"),
                        AppLang::KoKr => format!("UGC_CORRUPT_COMMENT_PART: 분할 #{idx}에 경계 마커가 없습니다"),
                    }
                })?;
                let compact: String = part_block.chars().filter(|c| !c.is_whitespace()).collect();
                let part_sha = sha256_hex(compact.as_bytes());
                if !part_sha.eq_ignore_ascii_case(&part.sha256) {
                    let idx = part.index;
                    let expected = &part.sha256;
                    return Err(match current_app_lang() {
                        AppLang::ZhCn => format!("UGC_CHECKSUM_MISMATCH: 分片 #{idx} SHA-256 不匹配（expected {expected}, actual {part_sha}）"),
                        AppLang::ZhTw => format!("UGC_CHECKSUM_MISMATCH: 分片 #{idx} SHA-256 不符（expected {expected}, actual {part_sha}）"),
                        AppLang::EnUs => format!("UGC_CHECKSUM_MISMATCH: Chunk #{idx} SHA-256 mismatch (expected {expected}, actual {part_sha})"),
                        AppLang::JaJp => format!("UGC_CHECKSUM_MISMATCH: 分割 #{idx} の SHA-256 が一致しません（expected {expected}, actual {part_sha}）"),
                        AppLang::KoKr => format!("UGC_CHECKSUM_MISMATCH: 분할 #{idx} SHA-256 불일치 (expected {expected}, actual {part_sha})"),
                    });
                }
                combined_b64.push_str(&compact);
            }

            let compressed = base64::engine::general_purpose::STANDARD
                .decode(&combined_b64)
                .map_err(|e| format!("UGC_BASE64_DECODE_ERROR: {e}"))?;
            let raw_bytes = gunzip_bytes_limited(&compressed, MAX_TOTAL_FETCH_BYTES)?;
            let actual_sha = sha256_hex(&raw_bytes);
            if !actual_sha.eq_ignore_ascii_case(sha256) {
                return Err(match current_app_lang() {
                    AppLang::ZhCn => format!("UGC_CHECKSUM_MISMATCH: 合并载荷 SHA-256 校验失败（expected {sha256}, actual {actual_sha}）"),
                    AppLang::ZhTw => format!("UGC_CHECKSUM_MISMATCH: 合併酬載 SHA-256 校驗失敗（expected {sha256}, actual {actual_sha}）"),
                    AppLang::EnUs => format!("UGC_CHECKSUM_MISMATCH: Merged payload SHA-256 verification failed (expected {sha256}, actual {actual_sha})"),
                    AppLang::JaJp => format!("UGC_CHECKSUM_MISMATCH: 結合ペイロードの SHA-256 検証に失敗しました（expected {sha256}, actual {actual_sha}）"),
                    AppLang::KoKr => format!("UGC_CHECKSUM_MISMATCH: 병합된 페이로드 SHA-256 검증 실패 (expected {sha256}, actual {actual_sha})"),
                });
            }
            let payload: serde_json::Value = serde_json::from_slice(&raw_bytes)
                .map_err(|e| format!("UGC_INVALID_PAYLOAD_JSON: {e}"))?;
            if marker == "navigation_pack" {
                let decoded = crate::ugc::navigation::extract_verified_nav_pack_bytes_from_envelope(
                    &payload,
                    Some(&meta),
                )?;
                if decoded.len() > MAX_INLINE_DISCUSSION_NAV_PACK_BYTES {
                    return Err(format!(
                        "UGC_NAV_PACK_TOO_LARGE_FOR_DISCUSSION: Decoded .fgaanav exceeds 150 KiB ({} bytes)",
                        MAX_INLINE_DISCUSSION_NAV_PACK_BYTES
                    ));
                }
            }
            Ok(UgcLoadedDiscussion {
                mode: mode.into(),
                kind: kind.into(),
                id,
                number,
                title,
                url,
                author_login,
                created_at,
                updated_at,
                introduction,
                marker,
                meta,
                manifest,
                payload: Some(payload),
                repo_ref: None,
                expected_repo_kind: None,
                is_subscribable: false,
            })
        }
        UgcStorageManifest::Attachment {
            sha256,
            compression,
            url: attachment_url,
            ..
        } => {
            validate_attachment_url(attachment_url, client.endpoints.allow_insecure_loopback)?;
            // §7.2: For `MARKER_NAVIGATION_PACK`, Attachment mode fetches raw `.fgaanav` ZIP bytes
            // directly verified against `manifest.sha256 == meta.packSha256` (NEVER `unzip_first_json_limited`).
            if marker == "navigation_pack" {
                let raw_fgaanav = client
                    .fetch_attachment_bytes_limited(
                        attachment_url,
                        crate::navigation_packs::staging::MAX_ARCHIVE_BYTES,
                    )
                    .await?;
                let actual_sha = sha256_hex(&raw_fgaanav);
                if !actual_sha.eq_ignore_ascii_case(sha256) {
                    return Err(format!(
                        "UGC_CHECKSUM_MISMATCH: Navigation pack attachment SHA-256 mismatch (expected {sha256}, actual {actual_sha})"
                    ));
                }
                if let Some(meta_sha) = meta
                    .get("packSha256")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                {
                    if !actual_sha.eq_ignore_ascii_case(meta_sha) {
                        return Err(format!(
                            "UGC_CHECKSUM_MISMATCH: Navigation pack attachment SHA-256 ({actual_sha}) != meta.packSha256 ({meta_sha})"
                        ));
                    }
                }
                let pack_b64 = base64::engine::general_purpose::STANDARD.encode(&raw_fgaanav);
                let payload = serde_json::json!({
                    "schemaVersion": 1,
                    "kind": "fgaa.navigationPackPayload",
                    "encoding": "base64",
                    "packSha256": actual_sha,
                    "byteLength": raw_fgaanav.len(),
                    "packBase64": pack_b64,
                });
                return Ok(UgcLoadedDiscussion {
                    mode: mode.into(),
                    kind: kind.into(),
                    id,
                    number,
                    title,
                    url,
                    author_login,
                    created_at,
                    updated_at,
                    introduction,
                    marker,
                    meta,
                    manifest,
                    payload: Some(payload),
                    repo_ref: None,
                    expected_repo_kind: None,
                    is_subscribable: false,
                });
            }
            let raw_downloaded = client.fetch_attachment_bytes(attachment_url).await?;
            let decoded_bytes = match compression.as_str() {
                "none" => raw_downloaded,
                "gzip" => gunzip_bytes_limited(&raw_downloaded, MAX_TOTAL_FETCH_BYTES)?,
                "zip" => unzip_first_json_limited(&raw_downloaded, MAX_TOTAL_FETCH_BYTES)?,
                other => {
                    return Err(match current_app_lang() {
                        AppLang::ZhCn => format!("UGC_UNSUPPORTED_COMPRESSION: 不支持的附件压缩格式 '{other}'"),
                        AppLang::ZhTw => format!("UGC_UNSUPPORTED_COMPRESSION: 不支援的附件壓縮格式 '{other}'"),
                        AppLang::EnUs => format!("UGC_UNSUPPORTED_COMPRESSION: Unsupported attachment compression format '{other}'"),
                        AppLang::JaJp => format!("UGC_UNSUPPORTED_COMPRESSION: 非対応の添付ファイル圧縮形式です '{other}'"),
                        AppLang::KoKr => format!("UGC_UNSUPPORTED_COMPRESSION: 지원하지 않는 첨부 파일 압축 형식 '{other}'"),
                    })
                }
            };
            let actual_sha = sha256_hex(&decoded_bytes);
            if !actual_sha.eq_ignore_ascii_case(sha256) {
                return Err(match current_app_lang() {
                    AppLang::ZhCn => format!("UGC_CHECKSUM_MISMATCH: 附件 SHA-256 校验失败（expected {sha256}, actual {actual_sha}）"),
                    AppLang::ZhTw => format!("UGC_CHECKSUM_MISMATCH: 附件 SHA-256 校驗失敗（expected {sha256}, actual {actual_sha}）"),
                    AppLang::EnUs => format!("UGC_CHECKSUM_MISMATCH: Attachment SHA-256 verification failed (expected {sha256}, actual {actual_sha})"),
                    AppLang::JaJp => format!("UGC_CHECKSUM_MISMATCH: 添付ファイルの SHA-256 検証に失敗しました（expected {sha256}, actual {actual_sha}）"),
                    AppLang::KoKr => format!("UGC_CHECKSUM_MISMATCH: 첨부 파일 SHA-256 검증 실패 (expected {sha256}, actual {actual_sha})"),
                });
            }
            let payload: serde_json::Value = serde_json::from_slice(&decoded_bytes)
                .map_err(|e| format!("UGC_INVALID_PAYLOAD_JSON: {e}"))?;
            Ok(UgcLoadedDiscussion {
                mode: mode.into(),
                kind: kind.into(),
                id,
                number,
                title,
                url,
                author_login,
                created_at,
                updated_at,
                introduction,
                marker,
                meta,
                manifest,
                payload: Some(payload),
                repo_ref: None,
                expected_repo_kind: None,
                is_subscribable: false,
            })
        }
    }
}

// ============================================================================
// Public HTML Scraping (Guest Mode via `scraper`)
// ============================================================================

pub fn parse_public_discussion_list_html(
    html: &str,
    owner: &str,
    repo: &str,
    web_base: &str,
    kind: &str,
    category_name: &str,
    current_page: u32,
) -> (Vec<UgcDiscussionSummary>, bool, Option<u32>) {
    let document = Html::parse_document(html);
    let link_re = Regex::new(r"/(?:(orgs)/([^/]+)|([^/]+)/([^/]+))/discussions/(\d+)(?:[?#].*)?$").unwrap();
    let link_selector = Selector::parse("a[href*='/discussions/']").unwrap();
    let next_selector = Selector::parse("a.next_page, a[rel='next']").unwrap();

    let mut items = Vec::new();
    let mut seen_numbers = std::collections::HashSet::new();

    for anchor in document.select(&link_selector) {
        let Some(href) = anchor.value().attr("href") else {
            continue;
        };
        if href.contains("/categories/") || href.contains("/new") {
            continue;
        }
        let Some(caps) = link_re.captures(href) else {
            continue;
        };
        let (is_org_discussion, cap_owner, cap_repo) = if caps.get(1).is_some() {
            (true, caps.get(2).map(|m| m.as_str()).unwrap_or(""), "")
        } else {
            (
                false,
                caps.get(3).map(|m| m.as_str()).unwrap_or(""),
                caps.get(4).map(|m| m.as_str()).unwrap_or(""),
            )
        };
        if is_org_discussion {
            if !cap_owner.eq_ignore_ascii_case(owner) {
                continue;
            }
        } else if !cap_owner.eq_ignore_ascii_case(owner) || !cap_repo.eq_ignore_ascii_case(repo) {
            continue;
        }
        let Ok(number) = caps[5].parse::<u64>() else {
            continue;
        };
        let title: String = anchor
            .text()
            .collect::<Vec<_>>()
            .join(" ")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        if title.is_empty() || !seen_numbers.insert(number) {
            continue;
        }

        // Try to locate sibling/ancestor author & timestamp hints if present in parent row
        let mut author_login = None;
        let mut created_at = String::new();
        if let Some(parent_elem) = anchor.parent().and_then(|p| p.parent()) {
            if let Some(row_el) = scraper::ElementRef::wrap(parent_elem) {
                if let Ok(author_sel) = Selector::parse("a[data-hovercard-type='user'], .author") {
                    if let Some(a) = row_el.select(&author_sel).next() {
                        let t = a.text().collect::<String>().trim().to_string();
                        if !t.is_empty() {
                            author_login = Some(t);
                        }
                    }
                }
                if let Ok(time_sel) = Selector::parse("relative-time[datetime], time[datetime]") {
                    if let Some(t) = row_el.select(&time_sel).next() {
                        if let Some(dt) = t.value().attr("datetime") {
                            created_at = dt.to_string();
                        }
                    }
                }
            }
        }

        let (item_type, region, tags) = parse_title_hints(&title, kind);
        let is_repo_reference = item_type == "localization_repo";
        let full_url = if is_org_discussion {
            format!(
                "{}/orgs/{}/discussions/{}",
                web_base.trim_end_matches('/'),
                owner,
                number
            )
        } else {
            format!(
                "{}/{}/{}/discussions/{}",
                web_base.trim_end_matches('/'),
                owner,
                repo,
                number
            )
        };
        items.push(UgcDiscussionSummary {
            id: format!("html:{owner}/{repo}#{number}"),
            number,
            title,
            url: full_url,
            author_login,
            created_at: created_at.clone(),
            updated_at: created_at,
            category_name: Some(category_name.to_string()),
            is_mine: false,
            comment_count: 0,
            item_type,
            region,
            tags,
            is_repo_reference,
            meta: None,
        });
    }

    let has_next_page = document.select(&next_selector).next().is_some();
    let next_page = if has_next_page {
        Some(current_page + 1)
    } else {
        None
    };
    (items, has_next_page, next_page)
}

pub struct ParsedPublicDiscussionPage {
    pub title: String,
    pub author_login: Option<String>,
    pub created_at: String,
    pub body: String,
    pub comments: Vec<String>,
}

pub fn parse_public_discussion_detail_html(html: &str) -> Result<ParsedPublicDiscussionPage, String> {
    let document = Html::parse_document(html);

    let title_sel =
        Selector::parse("h1 .js-issue-title, h1.gh-header-title, h1, title").unwrap();
    let title = document
        .select(&title_sel)
        .next()
        .map(|el| {
            el.text()
                .collect::<Vec<_>>()
                .join(" ")
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
        })
        .unwrap_or_default();

    let author_sel = Selector::parse("a.author, a[data-hovercard-type='user']").unwrap();
    let author_login = document
        .select(&author_sel)
        .next()
        .map(|el| el.text().collect::<String>().trim().to_string())
        .filter(|s| !s.is_empty());

    let time_sel = Selector::parse("relative-time[datetime], time[datetime]").unwrap();
    let created_at = document
        .select(&time_sel)
        .next()
        .and_then(|el| el.value().attr("datetime"))
        .unwrap_or("")
        .to_string();

    let md_sel = Selector::parse(".markdown-body, td.comment-body").unwrap();
    let mut blocks: Vec<String> = Vec::new();
    for el in document.select(&md_sel) {
        // Prefer inner text; preserve HTML comments when embedded in raw HTML of the element
        let raw_html = el.inner_html();
        let plain_text = el.text().collect::<Vec<_>>().join("");
        let mut combined = String::new();
        if raw_html.contains(MARKER_NAVIGATION_PACK) {
            combined.push_str(MARKER_NAVIGATION_PACK);
            combined.push('\n');
        } else if raw_html.contains(MARKER_LOCALIZATION_REPO) {
            combined.push_str(MARKER_LOCALIZATION_REPO);
            combined.push('\n');
        } else if raw_html.contains(MARKER_SERVANT_LOCALIZATION) {
            combined.push_str(MARKER_SERVANT_LOCALIZATION);
            combined.push('\n');
        } else if raw_html.contains(MARKER_COLLECTION) {
            combined.push_str(MARKER_COLLECTION);
            combined.push('\n');
        } else if raw_html.contains(MARKER_SKILL) {
            combined.push_str(MARKER_SKILL);
            combined.push('\n');
        } else if raw_html.contains(MARKER_PARTY) {
            combined.push_str(MARKER_PARTY);
            combined.push('\n');
        }
        combined.push_str(&plain_text);
        let trimmed = combined.trim().to_string();
        if !trimmed.is_empty() {
            blocks.push(trimmed);
        }
    }

    if blocks.is_empty() {
        return Err(tr(
            "UGC_HTML_PARSE_ERROR: 无法从公开 Discussion 页面解析正文内容",
            "UGC_HTML_PARSE_ERROR: 無法從公開 Discussion 頁面解析內文內容",
            "UGC_HTML_PARSE_ERROR: Unable to parse body content from public Discussion page",
            "UGC_HTML_PARSE_ERROR: 公開 Discussion ページから本文を解析できません",
            "UGC_HTML_PARSE_ERROR: 공개 Discussion 페이지에서 본문 내용을 파싱할 수 없습니다",
        )
        .into());
    }
    let body = blocks.remove(0);
    Ok(ParsedPublicDiscussionPage {
        title,
        author_login,
        created_at,
        body,
        comments: blocks,
    })
}

// ============================================================================
// Core Service Operations (Testable with Custom GitHubEndpoints)
// ============================================================================

fn parse_summary_meta_from_body(body: &str) -> (Option<serde_json::Value>, bool, Option<&'static str>) {
    let marker = detect_marker(body);
    let meta = extract_block(body, META_BEGIN, META_END)
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok());
    let is_repo_ref = extract_block(body, MANIFEST_BEGIN, MANIFEST_END)
        .and_then(|s| {
            serde_json::from_str::<FgaaManifestEnvelope>(&s)
                .map(|e| e.storage)
                .or_else(|_| serde_json::from_str::<UgcStorageManifest>(&s))
                .ok()
        })
        .is_some_and(|m| matches!(m, UgcStorageManifest::GithubRepo { .. }));
    (meta, is_repo_ref, marker)
}

pub async fn list_discussions_service(
    root: &Path,
    source_id: &str,
    kind: &str,
    query: Option<&str>,
    page: Option<u32>,
    cursor: Option<&str>,
    mine_only: bool,
    inherited_proxy: Option<String>,
    endpoints: GitHubEndpoints,
) -> Result<UgcDiscussionListResult, String> {
    let source = find_source(root, source_id)?;
    let category_name = match kind {
        "party" => source.party_category.as_str(),
        "skill" => source.skill_category.as_str(),
        "localization" => source.localization_category.as_str(),
        "navigation" => source.navigation_category.as_str(),
        other => return Err(format!("UGC_INVALID_KIND: Unknown kind '{other}'")),
    };
    let client = GitHubClient::from_root(root, inherited_proxy, endpoints)?;
    let token = get_active_token_for_requests(root)?;
    let search_q = query.unwrap_or("").trim();

    if let Some(tok) = token.as_deref() {
        let viewer_login = get_token_status_from_root(root)?
            .login
            .or_else(|| None);
        let viewer_login = if mine_only && viewer_login.is_none() {
            Some(client.verify_token_login(tok).await?)
        } else {
            viewer_login
        };

        let mut parts = vec![format!("repo:{}/{}", source.owner, source.repo)];
        if !category_name.is_empty() {
            if category_name.contains(' ') {
                parts.push(format!("category:\"{category_name}\""));
            } else {
                parts.push(format!("category:{category_name}"));
            }
        }
        if mine_only {
            if let Some(ref login) = viewer_login {
                parts.push(format!("author:{login}"));
            }
        }
        if !search_q.is_empty() {
            parts.push(search_q.to_string());
        }
        let full_query = parts.join(" ");

        let gql = r#"
            query($q: String!, $after: String) {
              search(query: $q, type: DISCUSSION, first: 20, after: $after) {
                discussionCount
                pageInfo { hasNextPage endCursor }
                nodes {
                  ... on Discussion {
                    id
                    number
                    title
                    url
                    body
                    createdAt
                    updatedAt
                    author { login }
                    category { name }
                    comments { totalCount }
                  }
                }
              }
            }
        "#;
        let data = client
            .graphql(
                tok,
                gql,
                serde_json::json!({ "q": full_query, "after": cursor }),
            )
            .await?;

        let total_count = data.pointer("/search/discussionCount").and_then(|v| v.as_u64());
        let has_next_page = data
            .pointer("/search/pageInfo/hasNextPage")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let next_cursor = data
            .pointer("/search/pageInfo/endCursor")
            .and_then(|v| v.as_str())
            .map(ToString::to_string);
        let nodes = data
            .pointer("/search/nodes")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();

        let mut items = Vec::new();
        for node in nodes {
            let Some(id) = node.get("id").and_then(|v| v.as_str()) else {
                continue;
            };
            let number = node.get("number").and_then(|v| v.as_u64()).unwrap_or(0);
            let title = node.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let url = node.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let body = node.get("body").and_then(|v| v.as_str()).unwrap_or("");
            let created_at = node.get("createdAt").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let updated_at = node.get("updatedAt").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let author_login = node
                .pointer("/author/login")
                .and_then(|v| v.as_str())
                .map(ToString::to_string);
            let cat = node
                .pointer("/category/name")
                .and_then(|v| v.as_str())
                .map(ToString::to_string);
            let comment_count = node
                .pointer("/comments/totalCount")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let is_mine = match (&viewer_login, &author_login) {
                (Some(v), Some(a)) => v.eq_ignore_ascii_case(a),
                _ => false,
            };

            let (meta, is_repo_reference, marker) = parse_summary_meta_from_body(body);
            let (mut item_type, mut region, mut tags) = parse_title_hints(&title, kind);
            if let Some(m) = marker {
                item_type = m.to_string();
            }
            if let Some(ref meta_val) = meta {
                if let Some(r) = meta_val.get("region").and_then(|v| v.as_str()) {
                    region = Some(r.to_string());
                }
                if let Some(t_arr) = meta_val.get("tags").and_then(|v| v.as_array()) {
                    let meta_tags: Vec<String> = t_arr
                        .iter()
                        .filter_map(|v| v.as_str().map(ToString::to_string))
                        .collect();
                    if !meta_tags.is_empty() {
                        tags = meta_tags;
                    }
                }
            }

            items.push(UgcDiscussionSummary {
                id: id.to_string(),
                number,
                title,
                url,
                author_login,
                created_at,
                updated_at,
                category_name: cat,
                is_mine,
                comment_count,
                item_type,
                region,
                tags,
                is_repo_reference,
                meta,
            });
        }

        Ok(UgcDiscussionListResult {
            mode: "graphql".into(),
            source_id: source_id.into(),
            kind: kind.into(),
            items,
            has_next_page,
            next_cursor,
            next_page: None,
            total_count,
        })
    } else {
        if mine_only {
            return Err(tr(
                "UGC_TOKEN_REQUIRED: 「我的投稿」筛选需要配置有效的 GitHub PAT",
                "UGC_TOKEN_REQUIRED: 「我的投稿」篩選需要設定有效的 GitHub PAT",
                "UGC_TOKEN_REQUIRED: Filtering by \"My Submissions\" requires a valid GitHub PAT",
                "UGC_TOKEN_REQUIRED: 「自分の投稿」フィルタには有効な GitHub PAT の設定が必要です",
                "UGC_TOKEN_REQUIRED: \"내 게시물\" 필터를 사용하려면 유효한 GitHub PAT를 설정해야 합니다",
            )
            .into());
        }
        let current_page = page.unwrap_or(1).max(1);
        let mut url = format!(
            "{}/{}/{}/discussions/categories/{}?page={}",
            client.endpoints.web_base.trim_end_matches('/'),
            source.owner,
            source.repo,
            urlencoding::encode(category_name),
            current_page
        );
        if !search_q.is_empty() {
            url.push_str("&discussions_q=");
            url.push_str(&urlencoding::encode(search_q));
        }
        let (status, html) = client.fetch_public_html(&url).await?;
        if status != 200 {
            return Err(match current_app_lang() {
                AppLang::ZhCn => format!("UGC_GITHUB_HTTP_{status}: 无法加载公开 Discussions 列表页面"),
                AppLang::ZhTw => format!("UGC_GITHUB_HTTP_{status}: 無法載入公開 Discussions 清單頁面"),
                AppLang::EnUs => format!("UGC_GITHUB_HTTP_{status}: Failed to load public Discussions list page"),
                AppLang::JaJp => format!("UGC_GITHUB_HTTP_{status}: 公開 Discussions 一覧ページを読み込めません"),
                AppLang::KoKr => format!("UGC_GITHUB_HTTP_{status}: 공개 Discussions 목록 페이지를 불러올 수 없습니다"),
            });
        }
        let (items, has_next_page, next_page) = parse_public_discussion_list_html(
            &html,
            &source.owner,
            &source.repo,
            &client.endpoints.web_base,
            kind,
            category_name,
            current_page,
        );
        Ok(UgcDiscussionListResult {
            mode: "public_html".into(),
            source_id: source_id.into(),
            kind: kind.into(),
            items,
            has_next_page,
            next_cursor: None,
            next_page,
            total_count: None,
        })
    }
}

async fn load_discussion_graphql_by_number_or_id(
    client: &GitHubClient,
    token: &str,
    owner: &str,
    repo: &str,
    kind: &str,
    discussion_id: Option<&str>,
    discussion_number: Option<u64>,
) -> Result<UgcLoadedDiscussion, String> {
    let disc = if let Some(num) = discussion_number {
        let gql = r#"
            query($owner: String!, $repo: String!, $number: Int!) {
              repository(owner: $owner, name: $repo) {
                discussion(number: $number) {
                  id number title url body createdAt updatedAt
                  author { login }
                  comments(first: 50) {
                    nodes { id body }
                  }
                }
              }
            }
        "#;
        let data = client
            .graphql(
                token,
                gql,
                serde_json::json!({ "owner": owner, "repo": repo, "number": num }),
            )
            .await?;
        data.pointer("/repository/discussion")
            .cloned()
            .filter(|v| !v.is_null())
            .ok_or_else(|| format!("UGC_GITHUB_NOT_FOUND (404): Discussion #{num} not found"))?
    } else if let Some(id) = discussion_id {
        let gql = r#"
            query($id: ID!) {
              node(id: $id) {
                ... on Discussion {
                  id number title url body createdAt updatedAt
                  author { login }
                  comments(first: 50) {
                    nodes { id body }
                  }
                }
              }
            }
        "#;
        let data = client
            .graphql(token, gql, serde_json::json!({ "id": id }))
            .await?;
        data.get("node")
            .cloned()
            .filter(|v| !v.is_null())
            .ok_or_else(|| format!("UGC_GITHUB_NOT_FOUND (404): Discussion '{id}' not found"))?
    } else {
        return Err("UGC_INVALID_ARGUMENT: Missing discussionId or discussionNumber".into());
    };

    let id = disc.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let number = disc.get("number").and_then(|v| v.as_u64()).unwrap_or(0);
    let title = disc.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let url = disc.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let body = disc.get("body").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let created_at = disc.get("createdAt").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let updated_at = disc.get("updatedAt").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let author_login = disc
        .pointer("/author/login")
        .and_then(|v| v.as_str())
        .map(ToString::to_string);

    let mut comments_by_id = HashMap::new();
    let mut ordered_comments = Vec::new();
    if let Some(nodes) = disc.pointer("/comments/nodes").and_then(|v| v.as_array()) {
        for n in nodes {
            if let (Some(cid), Some(cbody)) = (
                n.get("id").and_then(|v| v.as_str()),
                n.get("body").and_then(|v| v.as_str()),
            ) {
                comments_by_id.insert(cid.to_string(), cbody.to_string());
                ordered_comments.push(cbody.to_string());
            }
        }
    }

    // If compressedComments references comment IDs not yet fetched, batch fetch via nodes(ids)
    if let Some(manifest_str) = extract_block(&body, MANIFEST_BEGIN, MANIFEST_END) {
        if let Ok(env) = serde_json::from_str::<FgaaManifestEnvelope>(&manifest_str) {
            if let UgcStorageManifest::CompressedComments { parts, .. } = env.storage {
                let missing_ids: Vec<String> = parts
                    .iter()
                    .filter(|p| {
                        !p.comment_id.starts_with("manual-part-")
                            && !comments_by_id.contains_key(&p.comment_id)
                    })
                    .map(|p| p.comment_id.clone())
                    .collect();
                if !missing_ids.is_empty() {
                    let batch_gql = r#"
                        query($ids: [ID!]!) {
                          nodes(ids: $ids) {
                            ... on DiscussionComment { id body }
                          }
                        }
                    "#;
                    if let Ok(batch_data) = client
                        .graphql(token, batch_gql, serde_json::json!({ "ids": missing_ids }))
                        .await
                    {
                        if let Some(nodes) = batch_data.get("nodes").and_then(|v| v.as_array()) {
                            for n in nodes {
                                if let (Some(cid), Some(cbody)) = (
                                    n.get("id").and_then(|v| v.as_str()),
                                    n.get("body").and_then(|v| v.as_str()),
                                ) {
                                    comments_by_id.insert(cid.to_string(), cbody.to_string());
                                    ordered_comments.push(cbody.to_string());
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    decode_discussion_payload(
        client,
        "graphql",
        kind,
        id,
        number,
        title,
        url,
        author_login,
        created_at,
        updated_at,
        &body,
        &comments_by_id,
        &ordered_comments,
    )
    .await
}

async fn load_discussion_public_html(
    client: &GitHubClient,
    owner: &str,
    repo: &str,
    kind: &str,
    number: u64,
) -> Result<UgcLoadedDiscussion, String> {
    let url = format!(
        "{}/{}/{}/discussions/{}",
        client.endpoints.web_base.trim_end_matches('/'),
        owner,
        repo,
        number
    );
    let (status, html) = client.fetch_public_html(&url).await?;
    if status != 200 {
        return Err(match current_app_lang() {
            AppLang::ZhCn => format!("UGC_GITHUB_HTTP_{status}: 无法访问 Discussion #{number}"),
            AppLang::ZhTw => format!("UGC_GITHUB_HTTP_{status}: 無法存取 Discussion #{number}"),
            AppLang::EnUs => format!("UGC_GITHUB_HTTP_{status}: Unable to access Discussion #{number}"),
            AppLang::JaJp => format!("UGC_GITHUB_HTTP_{status}: Discussion #{number} にアクセスできません"),
            AppLang::KoKr => format!("UGC_GITHUB_HTTP_{status}: Discussion #{number}에 접근할 수 없습니다"),
        });
    }
    let parsed = parse_public_discussion_detail_html(&html)?;
    decode_discussion_payload(
        client,
        "public_html",
        kind,
        format!("html:{owner}/{repo}#{number}"),
        number,
        parsed.title,
        url,
        parsed.author_login,
        parsed.created_at.clone(),
        parsed.created_at,
        &parsed.body,
        &HashMap::new(),
        &parsed.comments,
    )
    .await
}

fn parse_number_from_discussion_id(discussion_id: &str) -> Option<u64> {
    if let Ok(n) = discussion_id.trim().parse::<u64>() {
        return Some(n);
    }
    if let Some((_, num_str)) = discussion_id.rsplit_once('#') {
        if let Ok(n) = num_str.parse::<u64>() {
            return Some(n);
        }
    }
    None
}

pub async fn load_discussion_service(
    root: &Path,
    source_id: &str,
    kind: &str,
    discussion_id: &str,
    discussion_number: Option<u64>,
    inherited_proxy: Option<String>,
    endpoints: GitHubEndpoints,
) -> Result<UgcLoadedDiscussion, String> {
    let source = find_source(root, source_id)?;
    let client = GitHubClient::from_root(root, inherited_proxy, endpoints)?;
    let token = get_active_token_for_requests(root)?;
    let resolved_number = discussion_number.or_else(|| parse_number_from_discussion_id(discussion_id));

    if let Some(tok) = token.as_deref() {
        let id_arg = if discussion_id.starts_with("html:") || discussion_id.chars().all(|c| c.is_ascii_digit()) {
            None
        } else {
            Some(discussion_id)
        };
        load_discussion_graphql_by_number_or_id(
            &client,
            tok,
            &source.owner,
            &source.repo,
            kind,
            id_arg,
            resolved_number,
        )
        .await
    } else {
        let num = resolved_number.ok_or_else(|| {
            tr(
                "UGC_DISCUSSION_NUMBER_REQUIRED: 游客模式需要帖子编号才能加载详情",
                "UGC_DISCUSSION_NUMBER_REQUIRED: 訪客模式需要貼文編號才能載入詳情",
                "UGC_DISCUSSION_NUMBER_REQUIRED: Guest mode requires a discussion number to load details",
                "UGC_DISCUSSION_NUMBER_REQUIRED: ゲストモードで詳細を読み込むには投稿番号が必要です",
                "UGC_DISCUSSION_NUMBER_REQUIRED: 게스트 모드에서 상세 정보를 불러오려면 게시글 번호가 필요합니다",
            )
            .to_string()
        })?;
        load_discussion_public_html(&client, &source.owner, &source.repo, kind, num).await
    }
}

pub async fn load_discussion_by_url_service(
    root: &Path,
    kind: &str,
    url: &str,
    inherited_proxy: Option<String>,
    endpoints: GitHubEndpoints,
) -> Result<UgcLoadedDiscussion, String> {
    let (owner, repo, number) = parse_discussion_url(url, endpoints.allow_insecure_loopback)?;
    let client = GitHubClient::from_root(root, inherited_proxy, endpoints)?;
    let token = get_active_token_for_requests(root)?;
    if let Some(tok) = token.as_deref() {
        load_discussion_graphql_by_number_or_id(&client, tok, &owner, &repo, kind, None, Some(number))
            .await
    } else {
        load_discussion_public_html(&client, &owner, &repo, kind, number).await
    }
}

pub async fn publish_discussion_service(
    root: &Path,
    source_id: &str,
    kind: &str,
    title: &str,
    introduction: &str,
    payload: &UgcPublishPayload,
    inherited_proxy: Option<String>,
    endpoints: GitHubEndpoints,
) -> Result<UgcPublishResult, String> {
    if title.trim().is_empty() {
        return Err(tr(
            "UGC_EMPTY_TITLE: 投稿标题不能为空",
            "UGC_EMPTY_TITLE: 投稿標題不能為空",
            "UGC_EMPTY_TITLE: Submission title cannot be empty",
            "UGC_EMPTY_TITLE: 投稿タイトルを空にすることはできません",
            "UGC_EMPTY_TITLE: 게시물 제목은 비워 둘 수 없습니다",
        )
        .into());
    }
    let token = get_active_token_for_requests(root)?.ok_or_else(|| {
        tr(
            "UGC_TOKEN_REQUIRED: 一键发布需要配置 GitHub PAT（无 Token 请使用手动投稿包）",
            "UGC_TOKEN_REQUIRED: 一鍵發佈需要設定 GitHub PAT（無 Token 請使用手動投稿包）",
            "UGC_TOKEN_REQUIRED: One-click publish requires a GitHub PAT (use the manual submission package if you have no token)",
            "UGC_TOKEN_REQUIRED: ワンクリック公開には GitHub PAT の設定が必要です（トークンがない場合は手動投稿パッケージを使用してください）",
            "UGC_TOKEN_REQUIRED: 원클릭 게시에는 GitHub PAT 설정이 필요합니다 (토큰이 없으면 수동 게시 패키지를 사용하세요)",
        )
        .to_string()
    })?;
    let source = find_source(root, source_id)?;
    let category_name = match kind {
        "party" => source.party_category.as_str(),
        "skill" => source.skill_category.as_str(),
        "localization" => source.localization_category.as_str(),
        "navigation" => source.navigation_category.as_str(),
        other => return Err(format!("UGC_INVALID_KIND: Unknown kind '{other}'")),
    };
    let client = GitHubClient::from_root(root, inherited_proxy, endpoints)?;

    let plan = encode_submission_plan(title, introduction, payload)?;
    if matches!(plan, EncodedSubmissionPlan::Attachment { .. }) {
        return Err(tr(
            "UGC_REQUIRES_MANUAL_ATTACHMENT: 载荷超出评论分片上限，请改用「手动投稿包」导出 .json.gz 附件上传",
            "UGC_REQUIRES_MANUAL_ATTACHMENT: 酬載超出留言分片上限，請改用「手動投稿包」匯出 .json.gz 附件上傳",
            "UGC_REQUIRES_MANUAL_ATTACHMENT: Payload exceeds comment chunk limit; please use \"Manual Submission Package\" to export and upload the .json.gz attachment",
            "UGC_REQUIRES_MANUAL_ATTACHMENT: ペイロードがコメント分割上限を超えています。「手動投稿パッケージ」で .json.gz 添付ファイルを書き出してアップロードしてください",
            "UGC_REQUIRES_MANUAL_ATTACHMENT: 페이로드가 댓글 분할 한도를 초과했습니다. \"수동 게시 패키지\"로 .json.gz 첨부 파일을 내보내 업로드하세요",
        )
        .into());
    }

    // Step 1: resolve repositoryId & categoryId
    let meta_gql = r#"
        query($owner: String!, $repo: String!) {
          repository(owner: $owner, name: $repo) {
            id
            discussionCategories(first: 50) {
              nodes { id name slug }
            }
          }
        }
    "#;
    let repo_data = client
        .graphql(
            &token,
            meta_gql,
            serde_json::json!({ "owner": source.owner, "repo": source.repo }),
        )
        .await?;
    let repo_id = repo_data
        .pointer("/repository/id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| {
            tr(
                "UGC_GITHUB_NOT_FOUND: 无法获取目标仓库 ID",
                "UGC_GITHUB_NOT_FOUND: 無法取得目標儲存庫 ID",
                "UGC_GITHUB_NOT_FOUND: Failed to resolve target repository ID",
                "UGC_GITHUB_NOT_FOUND: 対象リポジトリ ID を取得できません",
                "UGC_GITHUB_NOT_FOUND: 대상 저장소 ID를 가져올 수 없습니다",
            )
            .to_string()
        })?
        .to_string();
    let category_id = repo_data
        .pointer("/repository/discussionCategories/nodes")
        .and_then(|v| v.as_array())
        .and_then(|arr| {
            arr.iter().find(|n| {
                let name = n.get("name").and_then(|v| v.as_str()).unwrap_or("");
                let slug = n.get("slug").and_then(|v| v.as_str()).unwrap_or("");
                name.eq_ignore_ascii_case(category_name) || slug.eq_ignore_ascii_case(category_name)
            })
        })
        .and_then(|n| n.get("id").and_then(|v| v.as_str()))
        .ok_or_else(|| match current_app_lang() {
            AppLang::ZhCn => format!("UGC_CATEGORY_NOT_FOUND: 仓库中未找到 Discussions 分类「{category_name}」"),
            AppLang::ZhTw => format!("UGC_CATEGORY_NOT_FOUND: 儲存庫中找不到 Discussions 分類「{category_name}」"),
            AppLang::EnUs => format!("UGC_CATEGORY_NOT_FOUND: Discussions category \"{category_name}\" not found in repository"),
            AppLang::JaJp => format!("UGC_CATEGORY_NOT_FOUND: リポジトリに Discussions カテゴリ「{category_name}」が見つかりません"),
            AppLang::KoKr => format!("UGC_CATEGORY_NOT_FOUND: 저장소에서 Discussions 카테고리 \"{category_name}\"을(를) 찾을 수 없습니다"),
        })?
        .to_string();

    let create_gql = r#"
        mutation($repoId: ID!, $categoryId: ID!, $title: String!, $body: String!) {
          createDiscussion(input: { repositoryId: $repoId, categoryId: $categoryId, title: $title, body: $body }) {
            discussion { id number url }
          }
        }
    "#;

    match plan {
        EncodedSubmissionPlan::GithubRepo { body }
        | EncodedSubmissionPlan::Inline { body }
        | EncodedSubmissionPlan::CompressedInline { body } => {
            let storage_mode = if payload.repo_ref.is_some() {
                "githubRepo"
            } else if body.contains(GZIP_BEGIN) {
                "compressedInline"
            } else {
                "inline"
            };
            let res = client
                .graphql(
                    &token,
                    create_gql,
                    serde_json::json!({
                        "repoId": repo_id,
                        "categoryId": category_id,
                        "title": title.trim(),
                        "body": body,
                    }),
                )
                .await?;
            let disc = res
                .pointer("/createDiscussion/discussion")
                .ok_or_else(|| {
                    tr(
                        "UGC_PUBLISH_FAILED: createDiscussion 返回为空",
                        "UGC_PUBLISH_FAILED: createDiscussion 回傳為空",
                        "UGC_PUBLISH_FAILED: createDiscussion returned empty response",
                        "UGC_PUBLISH_FAILED: createDiscussion の応答が空です",
                        "UGC_PUBLISH_FAILED: createDiscussion 응답이 비어 있습니다",
                    )
                    .to_string()
                })?;
            Ok(UgcPublishResult {
                discussion_id: disc.get("id").and_then(|v| v.as_str()).unwrap_or("").into(),
                number: disc.get("number").and_then(|v| v.as_u64()).unwrap_or(0),
                url: disc.get("url").and_then(|v| v.as_str()).unwrap_or("").into(),
                storage_mode: storage_mode.into(),
                comment_parts_created: 0,
            })
        }
        EncodedSubmissionPlan::CompressedComments {
            placeholder_body,
            meta_json,
            marker_comment,
            raw_sha256,
            raw_byte_length,
            compressed_byte_length,
            parts_wrapped,
        } => {
            let res = client
                .graphql(
                    &token,
                    create_gql,
                    serde_json::json!({
                        "repoId": repo_id,
                        "categoryId": category_id,
                        "title": title.trim(),
                        "body": placeholder_body,
                    }),
                )
                .await?;
            let disc = res
                .pointer("/createDiscussion/discussion")
                .ok_or_else(|| {
                    tr(
                        "UGC_PUBLISH_FAILED: createDiscussion 返回为空",
                        "UGC_PUBLISH_FAILED: createDiscussion 回傳為空",
                        "UGC_PUBLISH_FAILED: createDiscussion returned empty response",
                        "UGC_PUBLISH_FAILED: createDiscussion の応答が空です",
                        "UGC_PUBLISH_FAILED: createDiscussion 응답이 비어 있습니다",
                    )
                    .to_string()
                })?;
            let disc_id = disc
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "UGC_PUBLISH_FAILED: Missing discussion id".to_string())?
                .to_string();
            let number = disc.get("number").and_then(|v| v.as_u64()).unwrap_or(0);
            let url = disc.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string();

            let comment_gql = r#"
                mutation($discussionId: ID!, $body: String!) {
                  addDiscussionComment(input: { discussionId: $discussionId, body: $body }) {
                    comment { id }
                  }
                }
            "#;
            let mut created_parts = Vec::with_capacity(parts_wrapped.len());
            for (idx, wrapped, chunk_sha, byte_len) in parts_wrapped {
                let comment_body = format_comment_part(idx, &wrapped);
                let cres = client
                    .graphql(
                        &token,
                        comment_gql,
                        serde_json::json!({ "discussionId": disc_id, "body": comment_body }),
                    )
                    .await?;
                let comment_id = cres
                    .pointer("/addDiscussionComment/comment/id")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| match current_app_lang() {
                        AppLang::ZhCn => format!("UGC_PUBLISH_FAILED: 分片评论 #{idx} 创建失败"),
                        AppLang::ZhTw => format!("UGC_PUBLISH_FAILED: 分片留言 #{idx} 建立失敗"),
                        AppLang::EnUs => format!("UGC_PUBLISH_FAILED: Failed to create chunk comment #{idx}"),
                        AppLang::JaJp => format!("UGC_PUBLISH_FAILED: 分割コメント #{idx} の作成に失敗しました"),
                        AppLang::KoKr => format!("UGC_PUBLISH_FAILED: 분할 댓글 #{idx} 생성에 실패했습니다"),
                    })?
                    .to_string();
                created_parts.push(UgcCommentPartManifest {
                    index: idx,
                    comment_id,
                    byte_length: byte_len,
                    sha256: chunk_sha,
                });
            }

            let final_manifest = UgcStorageManifest::CompressedComments {
                revision: 1,
                sha256: raw_sha256,
                compression: "gzip".into(),
                encoding: "base64".into(),
                byte_length: raw_byte_length,
                compressed_byte_length,
                parts: created_parts.clone(),
            };
            let final_body = format_body_template(
                introduction,
                marker_comment,
                &meta_json,
                &final_manifest,
                None,
            )?;

            let update_gql = r#"
                mutation($discussionId: ID!, $body: String!) {
                  updateDiscussion(input: { discussionId: $discussionId, body: $body }) {
                    discussion { id }
                  }
                }
            "#;
            client
                .graphql(
                    &token,
                    update_gql,
                    serde_json::json!({ "discussionId": disc_id, "body": final_body }),
                )
                .await?;

            Ok(UgcPublishResult {
                discussion_id: disc_id,
                number,
                url,
                storage_mode: "compressedComments".into(),
                comment_parts_created: created_parts.len(),
            })
        }
        EncodedSubmissionPlan::Attachment { .. } => unreachable!(),
    }
}

pub async fn delete_discussion_service(
    root: &Path,
    _source_id: &str,
    discussion_id: &str,
    inherited_proxy: Option<String>,
    endpoints: GitHubEndpoints,
) -> Result<UgcDeleteResult, String> {
    let token = get_active_token_for_requests(root)?.ok_or_else(|| {
        tr(
            "UGC_TOKEN_REQUIRED: 删除本人投稿需要有效的 GitHub PAT",
            "UGC_TOKEN_REQUIRED: 刪除本人投稿需要有效的 GitHub PAT",
            "UGC_TOKEN_REQUIRED: Deleting your own submission requires a valid GitHub PAT",
            "UGC_TOKEN_REQUIRED: 自分の投稿を削除するには有効な GitHub PAT が必要です",
            "UGC_TOKEN_REQUIRED: 본인 게시물을 삭제하려면 유효한 GitHub PAT가 필요합니다",
        )
        .to_string()
    })?;
    let client = GitHubClient::from_root(root, inherited_proxy, endpoints)?;

    let check_gql = r#"
        query($id: ID!) {
          viewer { login }
          node(id: $id) {
            ... on Discussion {
              id
              author { login }
            }
          }
        }
    "#;
    let check_data = client
        .graphql(&token, check_gql, serde_json::json!({ "id": discussion_id }))
        .await?;
    let viewer = check_data
        .pointer("/viewer/login")
        .and_then(|v| v.as_str())
        .ok_or_else(|| {
            tr(
                "UGC_GITHUB_AUTH_FAILED: 无法验证当前登录用户",
                "UGC_GITHUB_AUTH_FAILED: 無法驗證目前登入的使用者",
                "UGC_GITHUB_AUTH_FAILED: Failed to verify current logged-in user",
                "UGC_GITHUB_AUTH_FAILED: 現在のログインユーザーを確認できません",
                "UGC_GITHUB_AUTH_FAILED: 현재 로그인된 사용자를 확인할 수 없습니다",
            )
            .to_string()
        })?;
    let author = check_data
        .pointer("/node/author/login")
        .and_then(|v| v.as_str())
        .ok_or_else(|| {
            tr(
                "UGC_GITHUB_NOT_FOUND: 目标投稿不存在或无作者信息",
                "UGC_GITHUB_NOT_FOUND: 目標投稿不存在或無作者資訊",
                "UGC_GITHUB_NOT_FOUND: Target submission does not exist or has no author info",
                "UGC_GITHUB_NOT_FOUND: 対象の投稿が存在しないか作成者情報がありません",
                "UGC_GITHUB_NOT_FOUND: 대상 게시물이 존재하지 않거나 작성자 정보가 없습니다",
            )
            .to_string()
        })?;

    if !viewer.eq_ignore_ascii_case(author) {
        return Err(match current_app_lang() {
            AppLang::ZhCn => format!("UGC_FORBIDDEN_NOT_AUTHOR: 仅允许删除本人发布的投稿（当前账号 {viewer}，作者 {author}）"),
            AppLang::ZhTw => format!("UGC_FORBIDDEN_NOT_AUTHOR: 僅允許刪除本人發佈的投稿（目前帳號 {viewer}，作者 {author}）"),
            AppLang::EnUs => format!("UGC_FORBIDDEN_NOT_AUTHOR: Only your own submissions can be deleted (current account: {viewer}, author: {author})"),
            AppLang::JaJp => format!("UGC_FORBIDDEN_NOT_AUTHOR: 自分が公開した投稿のみ削除できます（現在のアカウント: {viewer}、作成者: {author}）"),
            AppLang::KoKr => format!("UGC_FORBIDDEN_NOT_AUTHOR: 본인이 게시한 글만 삭제할 수 있습니다 (현재 계정: {viewer}, 작성자: {author})"),
        });
    }

    let delete_gql = r#"
        mutation($id: ID!) {
          deleteDiscussion(input: { id: $id }) {
            discussion { id }
          }
        }
    "#;
    client
        .graphql(&token, delete_gql, serde_json::json!({ "id": discussion_id }))
        .await?;

    Ok(UgcDeleteResult {
        deleted: true,
        message: tr(
            "已删除本人投稿",
            "已刪除本人投稿",
            "Deleted your submission",
            "自分の投稿を削除しました",
            "본인 게시물을 삭제했습니다",
        )
        .into(),
    })
}

// ============================================================================
// Tauri Commands (§6.2)
// ============================================================================

#[tauri::command]
pub async fn fgaa_ugc_list_discussions(
    app_config: tauri::State<'_, std::sync::Arc<AppConfigState>>,
    source_id: String,
    kind: String,
    #[allow(unused_mut)]
    query: Option<String>,
    page: Option<u32>,
    cursor: Option<String>,
    mine_only: Option<bool>,
) -> Result<UgcDiscussionListResult, String> {
    let inherited = read_global_mxu_proxy(Some(&app_config));
    let root = tauri::async_runtime::spawn_blocking(storage_root)
        .await
        .map_err(|e| e.to_string())??;
    list_discussions_service(
        &root,
        &source_id,
        &kind,
        query.as_deref(),
        page,
        cursor.as_deref(),
        mine_only.unwrap_or(false),
        inherited,
        GitHubEndpoints::default(),
    )
    .await
}

#[tauri::command]
pub async fn fgaa_ugc_load_discussion(
    app_config: tauri::State<'_, std::sync::Arc<AppConfigState>>,
    source_id: String,
    kind: String,
    discussion_id: String,
    discussion_number: Option<u64>,
) -> Result<UgcLoadedDiscussion, String> {
    let inherited = read_global_mxu_proxy(Some(&app_config));
    let root = tauri::async_runtime::spawn_blocking(storage_root)
        .await
        .map_err(|e| e.to_string())??;
    load_discussion_service(
        &root,
        &source_id,
        &kind,
        &discussion_id,
        discussion_number,
        inherited,
        GitHubEndpoints::default(),
    )
    .await
}

#[tauri::command]
pub async fn fgaa_ugc_load_discussion_by_url(
    app_config: tauri::State<'_, std::sync::Arc<AppConfigState>>,
    kind: String,
    url: String,
) -> Result<UgcLoadedDiscussion, String> {
    let inherited = read_global_mxu_proxy(Some(&app_config));
    let root = tauri::async_runtime::spawn_blocking(storage_root)
        .await
        .map_err(|e| e.to_string())??;
    load_discussion_by_url_service(&root, &kind, &url, inherited, GitHubEndpoints::default()).await
}

#[tauri::command]
pub async fn fgaa_ugc_publish_discussion(
    app_config: tauri::State<'_, std::sync::Arc<AppConfigState>>,
    source_id: String,
    kind: String,
    title: String,
    introduction: String,
    payload: UgcPublishPayload,
) -> Result<UgcPublishResult, String> {
    let inherited = read_global_mxu_proxy(Some(&app_config));
    let root = tauri::async_runtime::spawn_blocking(storage_root)
        .await
        .map_err(|e| e.to_string())??;
    publish_discussion_service(
        &root,
        &source_id,
        &kind,
        &title,
        &introduction,
        &payload,
        inherited,
        GitHubEndpoints::default(),
    )
    .await
}

#[tauri::command]
pub async fn fgaa_ugc_build_manual_submission(
    kind: String,
    title: String,
    introduction: String,
    payload: UgcPublishPayload,
) -> Result<UgcManualSubmission, String> {
    let _ = kind;
    build_manual_submission_plan(&title, &introduction, &payload)
}

#[tauri::command]
pub async fn fgaa_ugc_delete_discussion(
    app_config: tauri::State<'_, std::sync::Arc<AppConfigState>>,
    source_id: String,
    discussion_id: String,
) -> Result<UgcDeleteResult, String> {
    let inherited = read_global_mxu_proxy(Some(&app_config));
    let root = tauri::async_runtime::spawn_blocking(storage_root)
        .await
        .map_err(|e| e.to_string())??;
    delete_discussion_service(
        &root,
        &source_id,
        &discussion_id,
        inherited,
        GitHubEndpoints::default(),
    )
    .await
}
