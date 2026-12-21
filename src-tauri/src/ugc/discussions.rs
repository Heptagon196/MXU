//! GitHub Discussions five-tier storage protocol (`inline`, `compressedInline`,
//! `compressedComments`, `attachment`, `githubRepo`) with dual-track GraphQL
//! (token) and public HTML (`scraper`, guest) support.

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
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
use url::Url;

pub const INLINE_LIMIT: usize = 50_000;
pub const COMMENT_PART_LIMIT: usize = 50_000;
pub const MAX_COMMENT_PARTS: usize = 30;
const BASE64_WRAP_COLS: usize = 76;

pub const MARKER_PARTY: &str = "<!-- fgaa-ugc-party -->";
pub const MARKER_COLLECTION: &str = "<!-- fgaa-ugc-collection -->";
pub const MARKER_SKILL: &str = "<!-- fgaa-ugc-skill -->";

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
// Encoding, Compression, Framing, and Integrity Verification
// ============================================================================

fn marker_comment_for(marker: &str) -> Result<&'static str, String> {
    match marker {
        "party" => Ok(MARKER_PARTY),
        "collection" => Ok(MARKER_COLLECTION),
        "skill" => Ok(MARKER_SKILL),
        other => Err(format!("UGC_INVALID_MARKER: Unsupported marker '{other}'")),
    }
}

fn detect_marker(body: &str) -> Option<&'static str> {
    if body.contains(MARKER_COLLECTION) {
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
        .map_err(|e| format!("UGC_GZIP_DECODE_ERROR: 压缩数据损坏或无法解压: {e}"))?;
    if out.len() > max_bytes {
        return Err(format!(
            "UGC_PAYLOAD_TOO_LARGE: 解压后载荷超过上限 ({max_bytes} bytes)"
        ));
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
                return Err("UGC_PAYLOAD_TOO_LARGE: ZIP 解压内容超过 10 MiB 上限".into());
            }
            return Ok(out);
        }
    }
    Err("UGC_ZIP_EMPTY: ZIP 附件中未找到有效 JSON 文件".into())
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
    body.push_str("\n\n<details>\n<summary>FGAA 社区数据（由客户端自动解析）</summary>\n\n");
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
    let meta_json = serde_json::to_string_pretty(&payload.meta)
        .map_err(|e| format!("UGC_SERIALIZE_ERROR: {e}"))?;

    if let Some(ref repo_ref) = payload.repo_ref {
        let valid_ref = validate_repo_ref(repo_ref)?;
        let expected_kind = payload
            .expected_repo_kind
            .as_deref()
            .unwrap_or(match payload.marker.as_str() {
                "skill" => "ai_skill_single",
                _ => "party_collection",
            })
            .to_string();
        if !matches!(
            expected_kind.as_str(),
            "party_collection" | "ai_skill_single" | "ai_skill_directory"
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
        .ok_or_else(|| "UGC_MISSING_PAYLOAD: 非仓库索引帖必须提供 data 载荷".to_string())?;
    let raw_json = serde_json::to_string(data).map_err(|e| format!("UGC_SERIALIZE_ERROR: {e}"))?;
    let raw_bytes = raw_json.as_bytes();
    if raw_bytes.len() > MAX_TOTAL_FETCH_BYTES {
        return Err("UGC_PAYLOAD_TOO_LARGE: 载荷超过 10 MiB 上限".into());
    }
    let raw_sha256 = sha256_hex(raw_bytes);

    // Tier 1: inline
    if raw_json.len() <= INLINE_LIMIT {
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
    match plan {
        EncodedSubmissionPlan::GithubRepo { body } => Ok(UgcManualSubmission {
            title: title.to_string(),
            body,
            storage_mode: "githubRepo".into(),
            comment_parts: vec![],
            attachment_file_name: None,
            attachment_base64: None,
            attachment_sha256: None,
            instructions: "在 GitHub Discussions 新建帖子，粘贴上方标题和正文即可发布仓库订阅索引帖。".into(),
        }),
        EncodedSubmissionPlan::Inline { body } => Ok(UgcManualSubmission {
            title: title.to_string(),
            body,
            storage_mode: "inline".into(),
            comment_parts: vec![],
            attachment_file_name: None,
            attachment_base64: None,
            attachment_sha256: None,
            instructions: "在 GitHub Discussions 新建帖子，直接复制粘贴标题和正文即可发布。".into(),
        }),
        EncodedSubmissionPlan::CompressedInline { body } => Ok(UgcManualSubmission {
            title: title.to_string(),
            body,
            storage_mode: "compressedInline".into(),
            comment_parts: vec![],
            attachment_file_name: None,
            attachment_base64: None,
            attachment_sha256: None,
            instructions: "正文已自动 gzip 压缩打包，在 GitHub Discussions 新建帖子并完整粘贴即可。".into(),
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
                instructions: "内容较大已自动分片：请先用正文创建 Discussion 主帖，然后按顺序逐条回复下方所有分片评论。".into(),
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
                instructions: "内容超出评论分片上限：请导出 .json.gz 附件并拖拽上传到 GitHub Discussion 编辑器，然后将生成的 https://github.com/user-attachments/... 链接填入正文 FGAA-MANIFEST 的 url 字段中。".into(),
            })
        }
    }
}

fn extract_introduction(body: &str) -> String {
    let cutoff = [
        body.find(MARKER_PARTY),
        body.find(MARKER_COLLECTION),
        body.find(MARKER_SKILL),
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

/// Parses `[配队][CN][90++/6加成] 剑美杜莎3T`, `[合集][CN][8队] ...`, `[Skill][无限池] ...`
pub fn parse_title_hints(title: &str, fallback_kind: &str) -> (String, Option<String>, Vec<String>) {
    let bracket_re = Regex::new(r"\[([^\[\]]+)\]").unwrap();
    let brackets: Vec<String> = bracket_re
        .captures_iter(title)
        .filter_map(|c| c.get(1).map(|m| m.as_str().trim().to_string()))
        .filter(|s| !s.is_empty())
        .collect();

    let mut item_type = match fallback_kind {
        "skill" => "skill".to_string(),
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
    let parsed = Url::parse(raw_url.trim())
        .map_err(|e| format!("UGC_INVALID_DISCUSSION_URL: 无效的链接格式: {e}"))?;
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    let is_loopback = allow_insecure_loopback
        && parsed.scheme() == "http"
        && (host == "127.0.0.1" || host == "localhost");
    if !is_loopback {
        if parsed.scheme() != "https" || host != "github.com" {
            return Err(
                "UGC_INVALID_DISCUSSION_URL: 仅支持 https://github.com/<owner>/<repo>/discussions/<number> 链接"
                    .into(),
            );
        }
    }
    let segments: Vec<&str> = parsed
        .path_segments()
        .map(|s| s.filter(|p| !p.is_empty()).collect())
        .unwrap_or_default();
    if segments.len() < 4 || segments[2] != "discussions" {
        return Err(
            "UGC_INVALID_DISCUSSION_URL: 链接格式应为 https://github.com/<owner>/<repo>/discussions/<number>"
                .into(),
        );
    }
    let owner = segments[0];
    let repo = segments[1];
    if !is_valid_github_owner(owner) || !is_valid_github_repo(repo) {
        return Err("UGC_INVALID_DISCUSSION_URL: 非法的仓库名".into());
    }
    let number: u64 = segments[3]
        .parse()
        .map_err(|_| "UGC_INVALID_DISCUSSION_URL: 帖子编号无效".to_string())?;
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
    let meta_str = extract_block(body, META_BEGIN, META_END)
        .ok_or_else(|| "UGC_PROTOCOL_MISSING_META: 该帖子不包含 FGAA-META 协议头".to_string())?;
    let manifest_str = extract_block(body, MANIFEST_BEGIN, MANIFEST_END).ok_or_else(|| {
        "UGC_PROTOCOL_MISSING_MANIFEST: 该帖子不包含 FGAA-MANIFEST 协议头".to_string()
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
                "UGC_PROTOCOL_MISSING_JSON: 缺少 FGAA-JSON 数据块".to_string()
            })?;
            if json_text.len() > MAX_TOTAL_FETCH_BYTES {
                return Err("UGC_PAYLOAD_TOO_LARGE: 内联载荷超过大小上限".into());
            }
            let actual_sha = sha256_hex(json_text.as_bytes());
            if !actual_sha.eq_ignore_ascii_case(sha256) {
                return Err(format!(
                    "UGC_CHECKSUM_MISMATCH: 数据 SHA-256 校验失败（expected {sha256}, actual {actual_sha}）"
                ));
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
                "UGC_PROTOCOL_MISSING_GZIP: 缺少 FGAA-GZIP 数据块".to_string()
            })?;
            let compact: String = b64_block.chars().filter(|c| !c.is_whitespace()).collect();
            let compressed = base64::engine::general_purpose::STANDARD
                .decode(&compact)
                .map_err(|e| format!("UGC_BASE64_DECODE_ERROR: {e}"))?;
            let raw_bytes = gunzip_bytes_limited(&compressed, MAX_TOTAL_FETCH_BYTES)?;
            let actual_sha = sha256_hex(&raw_bytes);
            if !actual_sha.eq_ignore_ascii_case(sha256) {
                return Err(format!(
                    "UGC_CHECKSUM_MISMATCH: 压缩载荷 SHA-256 校验失败（expected {sha256}, actual {actual_sha}）"
                ));
            }
            let payload: serde_json::Value = serde_json::from_slice(&raw_bytes)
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
        UgcStorageManifest::CompressedComments { sha256, parts, .. } => {
            if parts.is_empty() || parts.len() > MAX_COMMENT_PARTS {
                return Err(format!(
                    "UGC_INVALID_PARTS: 评论分片数量非法（{}）",
                    parts.len()
                ));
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
                        format!(
                            "UGC_MISSING_COMMENT_PART: 缺少评论分片 #{} (commentId={})",
                            part.index, part.comment_id
                        )
                    })?;

                let part_block = extract_block(comment_body, &begin_tag, &end_tag)
                    .ok_or_else(|| format!("UGC_CORRUPT_COMMENT_PART: 分片 #{} 缺少边界标记", part.index))?;
                let compact: String = part_block.chars().filter(|c| !c.is_whitespace()).collect();
                let part_sha = sha256_hex(compact.as_bytes());
                if !part_sha.eq_ignore_ascii_case(&part.sha256) {
                    return Err(format!(
                        "UGC_CHECKSUM_MISMATCH: 分片 #{} SHA-256 不匹配（expected {}, actual {}）",
                        part.index, part.sha256, part_sha
                    ));
                }
                combined_b64.push_str(&compact);
            }

            let compressed = base64::engine::general_purpose::STANDARD
                .decode(&combined_b64)
                .map_err(|e| format!("UGC_BASE64_DECODE_ERROR: {e}"))?;
            let raw_bytes = gunzip_bytes_limited(&compressed, MAX_TOTAL_FETCH_BYTES)?;
            let actual_sha = sha256_hex(&raw_bytes);
            if !actual_sha.eq_ignore_ascii_case(sha256) {
                return Err(format!(
                    "UGC_CHECKSUM_MISMATCH: 合并载荷 SHA-256 校验失败（expected {sha256}, actual {actual_sha}）"
                ));
            }
            let payload: serde_json::Value = serde_json::from_slice(&raw_bytes)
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
        UgcStorageManifest::Attachment {
            sha256,
            compression,
            url: attachment_url,
            ..
        } => {
            validate_attachment_url(attachment_url, client.endpoints.allow_insecure_loopback)?;
            let raw_downloaded = client.fetch_attachment_bytes(attachment_url).await?;
            let decoded_bytes = match compression.as_str() {
                "none" => raw_downloaded,
                "gzip" => gunzip_bytes_limited(&raw_downloaded, MAX_TOTAL_FETCH_BYTES)?,
                "zip" => unzip_first_json_limited(&raw_downloaded, MAX_TOTAL_FETCH_BYTES)?,
                other => {
                    return Err(format!(
                        "UGC_UNSUPPORTED_COMPRESSION: 不支持的附件压缩格式 '{other}'"
                    ))
                }
            };
            let actual_sha = sha256_hex(&decoded_bytes);
            if !actual_sha.eq_ignore_ascii_case(sha256) {
                return Err(format!(
                    "UGC_CHECKSUM_MISMATCH: 附件 SHA-256 校验失败（expected {sha256}, actual {actual_sha}）"
                ));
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
    let link_re = Regex::new(r"/([^/]+)/([^/]+)/discussions/(\d+)(?:[?#].*)?$").unwrap();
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
        let cap_owner = caps.get(1).map(|m| m.as_str()).unwrap_or("");
        let cap_repo = caps.get(2).map(|m| m.as_str()).unwrap_or("");
        if !cap_owner.eq_ignore_ascii_case(owner) || !cap_repo.eq_ignore_ascii_case(repo) {
            continue;
        }
        let Ok(number) = caps[3].parse::<u64>() else {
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
        let full_url = format!(
            "{}/{}/{}/discussions/{}",
            web_base.trim_end_matches('/'),
            owner,
            repo,
            number
        );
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
            is_repo_reference: false,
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
        if raw_html.contains(MARKER_COLLECTION) {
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
        return Err("UGC_HTML_PARSE_ERROR: 无法从公开 Discussion 页面解析正文内容".into());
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
            return Err("UGC_TOKEN_REQUIRED: 「我的投稿」筛选需要配置有效的 GitHub PAT".into());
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
            return Err(format!(
                "UGC_GITHUB_HTTP_{status}: 无法加载公开 Discussions 列表页面"
            ));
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
        return Err(format!(
            "UGC_GITHUB_HTTP_{status}: 无法访问 Discussion #{number}"
        ));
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
            "UGC_DISCUSSION_NUMBER_REQUIRED: 游客模式需要帖子编号才能加载详情".to_string()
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
        return Err("UGC_EMPTY_TITLE: 投稿标题不能为空".into());
    }
    let token = get_active_token_for_requests(root)?.ok_or_else(|| {
        "UGC_TOKEN_REQUIRED: 一键发布需要配置 GitHub PAT（无 Token 请使用手动投稿包）".to_string()
    })?;
    let source = find_source(root, source_id)?;
    let category_name = match kind {
        "party" => source.party_category.as_str(),
        "skill" => source.skill_category.as_str(),
        other => return Err(format!("UGC_INVALID_KIND: Unknown kind '{other}'")),
    };
    let client = GitHubClient::from_root(root, inherited_proxy, endpoints)?;

    let plan = encode_submission_plan(title, introduction, payload)?;
    if matches!(plan, EncodedSubmissionPlan::Attachment { .. }) {
        return Err(
            "UGC_REQUIRES_MANUAL_ATTACHMENT: 载荷超出评论分片上限，请改用「手动投稿包」导出 .json.gz 附件上传"
                .into(),
        );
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
        .ok_or_else(|| "UGC_GITHUB_NOT_FOUND: 无法获取目标仓库 ID".to_string())?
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
        .ok_or_else(|| {
            format!("UGC_CATEGORY_NOT_FOUND: 仓库中未找到 Discussions 分类「{category_name}」")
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
                .ok_or_else(|| "UGC_PUBLISH_FAILED: createDiscussion 返回为空".to_string())?;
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
                .ok_or_else(|| "UGC_PUBLISH_FAILED: createDiscussion 返回为空".to_string())?;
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
                    .ok_or_else(|| format!("UGC_PUBLISH_FAILED: 分片评论 #{idx} 创建失败"))?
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
    let token = get_active_token_for_requests(root)?
        .ok_or_else(|| "UGC_TOKEN_REQUIRED: 删除本人投稿需要有效的 GitHub PAT".to_string())?;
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
        .ok_or_else(|| "UGC_GITHUB_AUTH_FAILED: 无法验证当前登录用户".to_string())?;
    let author = check_data
        .pointer("/node/author/login")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "UGC_GITHUB_NOT_FOUND: 目标投稿不存在或无作者信息".to_string())?;

    if !viewer.eq_ignore_ascii_case(author) {
        return Err(format!(
            "UGC_FORBIDDEN_NOT_AUTHOR: 仅允许删除本人发布的投稿（当前账号 {viewer}，作者 {author}）"
        ));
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
        message: "已删除本人投稿".into(),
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
