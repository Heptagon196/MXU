//! Milestone 3 Navigation Pack Authoring Host Services (§6.3 & §8).
//!
//! Manages strictly local authoring projects under `<nav_root>/projects/<projectId>/`:
//! - Project CRUD & frame import (cross-platform PNG validated)
//! - Strictly read-only session frame capture (zero game input, explicit local authorization)
//! - Sanitized project frame inspection (safe for external MCP; blocks unstripped PII)
//! - Optional Atlas Academy public read-only lookup (MXU proxy + SSRF IP guard, offline-safe)
//! - Rust wrappers for Kotlin authoring RPCs (`seed`, `calibrate`, `replay`, `export`)
//! - Collaborator sanitized project export (strips PII, tokens, and local absolute paths)

use std::collections::HashMap;
use std::fs;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use url::Url;

use super::kotlin_bridge::{HostKotlinNavBackend, NavRpcBackend};
use super::png_check;
use super::staging::sha256_hex;
use super::{
    atomic_write_bytes, atomic_write_json, is_valid_pack_id, is_valid_pack_version,
    is_valid_quest_key, is_valid_region_lower, now_epoch_ms, projects_dir,
};

static AUTHORING_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
const MAX_ATLAS_RESPONSE_BYTES: usize = 4 * 1024 * 1024; // 4 MiB

fn authoring_lock() -> &'static Mutex<()> {
    AUTHORING_LOCK.get_or_init(|| Mutex::new(()))
}

pub fn is_valid_project_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn project_dir(nav_root: &Path, project_id: &str) -> Result<PathBuf, String> {
    if !is_valid_project_id(project_id) {
        return Err(format!("INVALID_PROJECT_ID: '{project_id}'"));
    }
    Ok(projects_dir(nav_root).join(project_id))
}

fn project_file(nav_root: &Path, project_id: &str) -> Result<PathBuf, String> {
    Ok(project_dir(nav_root, project_id)?.join("project.json"))
}

// ============================================================================
// Data Models
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthoringFrameRecord {
    pub frame_id: String,
    /// Relative path inside project directory, e.g. `frames/frame-01.png`
    pub rel_path: String,
    #[serde(default)]
    pub image_path: Option<String>,
    pub width: u32,
    pub height: u32,
    pub sha256: String,
    #[serde(default)]
    pub scene_hint: Option<String>,
    /// "local_import" | "session_capture"
    pub source: String,
    pub captured_at_epoch_ms: i64,
    #[serde(default)]
    pub sanitized: bool,
    #[serde(default)]
    pub privacy_issues: Vec<Value>,
    #[serde(default)]
    pub text_boxes: Vec<Value>,
    #[serde(default)]
    pub manual_annotations: Vec<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthoringProjectRecord {
    pub schema_version: u32,
    pub project_id: String,
    pub name: String,
    pub region: String,
    #[serde(default = "default_entry_mode")]
    pub entry_mode: String,
    #[serde(default)]
    pub quest_key: Option<String>,
    #[serde(default)]
    pub quest_keys: Vec<String>,
    pub created_at_epoch_ms: i64,
    pub updated_at_epoch_ms: i64,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub frames: Vec<AuthoringFrameRecord>,
    #[serde(default)]
    pub draft: Option<Value>,
    #[serde(default)]
    pub last_calibration: Option<Value>,
    #[serde(default)]
    pub last_calibrate: Option<Value>,
    #[serde(default)]
    pub last_replay: Option<Value>,
    #[serde(default)]
    pub verified_starts: Vec<String>,
    #[serde(default)]
    pub privacy_clean: bool,
    #[serde(default)]
    pub sanitized: bool,
}

fn default_entry_mode() -> String {
    "current_party".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthoringProjectSummary {
    pub project_id: String,
    pub name: String,
    pub region: String,
    pub entry_mode: String,
    pub quest_key: Option<String>,
    pub quest_keys: Vec<String>,
    pub frame_count: usize,
    pub verified_starts: Vec<String>,
    pub privacy_clean: bool,
    pub sanitized: bool,
    pub created_at: String,
    pub updated_at: String,
    pub updated_at_epoch_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthoringCaptureFrameResult {
    pub project_id: String,
    pub frame: AuthoringFrameRecord,
    pub read_only_verified: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SanitizedProjectFrameView {
    pub project_id: String,
    pub frame_id: String,
    pub width: u32,
    pub height: u32,
    pub scene_hint: Option<String>,
    pub sanitized: bool,
    pub page_candidates: Vec<Value>,
    pub text_boxes: Vec<Value>,
    pub detected_landmarks: Vec<Value>,
    pub detected_rows: Vec<Value>,
    pub evidence_ids: Vec<String>,
    pub manual_annotations: Vec<Value>,
    pub matched_evidence: Vec<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SanitizedProjectExportResult {
    pub ok: bool,
    pub project_id: String,
    pub output_path: String,
    pub sha256: String,
    pub included_frames: usize,
    pub omitted_unsanitized_frames: usize,
    pub stripped_frame_count: usize,
    pub redacted_fields_count: usize,
    pub stripped_issue_count: usize,
}

// ============================================================================
// Project Store CRUD
// ============================================================================

pub fn list_projects(nav_root: &Path) -> Result<Vec<AuthoringProjectSummary>, String> {
    let _guard = authoring_lock().lock().unwrap_or_else(|e| e.into_inner());
    let root = projects_dir(nav_root);
    let Ok(entries) = fs::read_dir(&root) else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let p = entry.path().join("project.json");
        if !p.is_file() {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&p) else {
            continue;
        };
        let Ok(rec) = serde_json::from_str::<AuthoringProjectRecord>(&raw) else {
            continue;
        };
        let quest_keys = if !rec.quest_keys.is_empty() {
            rec.quest_keys
        } else {
            rec.quest_key.iter().cloned().collect()
        };
        out.push(AuthoringProjectSummary {
            project_id: rec.project_id,
            name: rec.name,
            region: rec.region,
            entry_mode: rec.entry_mode,
            quest_key: rec.quest_key,
            quest_keys,
            frame_count: rec.frames.len(),
            verified_starts: rec.verified_starts,
            privacy_clean: rec.privacy_clean,
            sanitized: rec.privacy_clean,
            created_at: rec.created_at,
            updated_at: rec.updated_at,
            updated_at_epoch_ms: rec.updated_at_epoch_ms,
        });
    }
    out.sort_by(|a, b| b.updated_at_epoch_ms.cmp(&a.updated_at_epoch_ms));
    Ok(out)
}

pub fn create_project(
    nav_root: &Path,
    name: &str,
    region: &str,
    quest_key: Option<&str>,
) -> Result<AuthoringProjectRecord, String> {
    let region_lower = region.trim().to_ascii_lowercase();
    if !is_valid_region_lower(&region_lower) {
        return Err(format!("INVALID_REGION: '{region}'"));
    }
    let clean_name = name.trim();
    if clean_name.is_empty() || clean_name.len() > 160 {
        return Err("INVALID_PROJECT_NAME: Name must be 1..=160 chars".into());
    }
    let clean_qk = quest_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| {
            if is_valid_quest_key(s) {
                Ok(s.to_string())
            } else {
                Err(format!("INVALID_QUEST_KEY: '{s}'"))
            }
        })
        .transpose()?;

    let _guard = authoring_lock().lock().unwrap_or_else(|e| e.into_inner());
    let project_id = format!("proj-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    let dir = project_dir(nav_root, &project_id)?;
    fs::create_dir_all(dir.join("frames"))
        .map_err(|e| format!("Failed creating project frames dir: {e}"))?;
    fs::create_dir_all(dir.join("exports"))
        .map_err(|e| format!("Failed creating project exports dir: {e}"))?;

    let now = now_epoch_ms();
    let now_iso = chrono::Utc::now().to_rfc3339();
    let quest_keys: Vec<String> = clean_qk.iter().cloned().collect();
    let entry_mode = if clean_qk.is_some() {
        "current_party".to_string()
    } else {
        "chapter_batch".to_string()
    };
    let rec = AuthoringProjectRecord {
        schema_version: 1,
        project_id: project_id.clone(),
        name: clean_name.to_string(),
        region: region_lower,
        entry_mode,
        quest_key: clean_qk,
        quest_keys,
        created_at_epoch_ms: now,
        updated_at_epoch_ms: now,
        created_at: now_iso.clone(),
        updated_at: now_iso,
        frames: Vec::new(),
        draft: None,
        last_calibration: None,
        last_calibrate: None,
        last_replay: None,
        verified_starts: Vec::new(),
        privacy_clean: true,
        sanitized: true,
    };
    atomic_write_json(&dir.join("project.json"), &rec)?;
    Ok(rec)
}

pub fn get_project(nav_root: &Path, project_id: &str) -> Result<AuthoringProjectRecord, String> {
    let _guard = authoring_lock().lock().unwrap_or_else(|e| e.into_inner());
    load_project_unlocked(nav_root, project_id)
}

pub fn delete_project(nav_root: &Path, project_id: &str) -> Result<bool, String> {
    let _guard = authoring_lock().lock().unwrap_or_else(|e| e.into_inner());
    let dir = project_dir(nav_root, project_id)?;
    if !dir.exists() {
        return Ok(false);
    }
    fs::remove_dir_all(&dir).map_err(|e| format!("Failed deleting authoring project: {e}"))?;
    Ok(true)
}

fn load_project_unlocked(
    nav_root: &Path,
    project_id: &str,
) -> Result<AuthoringProjectRecord, String> {
    let path = project_file(nav_root, project_id)?;
    let raw = fs::read_to_string(&path)
        .map_err(|e| format!("PROJECT_NOT_FOUND: Cannot read project '{project_id}': {e}"))?;
    serde_json::from_str(&raw)
        .map_err(|e| format!("PROJECT_CORRUPT: Invalid project JSON for '{project_id}': {e}"))
}

fn save_project_unlocked(
    nav_root: &Path,
    rec: &mut AuthoringProjectRecord,
) -> Result<(), String> {
    rec.updated_at_epoch_ms = now_epoch_ms();
    rec.updated_at = chrono::Utc::now().to_rfc3339();
    rec.sanitized = rec.privacy_clean;
    if rec.last_calibrate.is_none() && rec.last_calibration.is_some() {
        rec.last_calibrate = rec.last_calibration.clone();
    }
    let path = project_file(nav_root, &rec.project_id)?;
    atomic_write_json(&path, rec)
}

// ============================================================================
// Frame Import & Read-Only Session Capture
// ============================================================================

/// Imports local PNG screenshots into `projects/<projectId>/frames/` after cross-platform PNG validation.
pub fn import_local_frames(
    nav_root: &Path,
    project_id: &str,
    file_paths: &[PathBuf],
    scene_hints: Option<&HashMap<String, String>>,
) -> Result<AuthoringProjectRecord, String> {
    if file_paths.is_empty() {
        return Err("NO_FRAMES_PROVIDED: At least one PNG frame path is required".into());
    }
    if file_paths.len() > 64 {
        return Err("TOO_MANY_FRAMES: Maximum 64 frames per import batch".into());
    }

    let mut validated_inputs = Vec::with_capacity(file_paths.len());
    for path in file_paths {
        let bytes = fs::read(path)
            .map_err(|e| format!("FRAME_READ_FAILED: Cannot read {}: {e}", path.display()))?;
        let info = png_check::validate_frame_png(&bytes)
            .map_err(|e| format!("INVALID_FRAME_PNG ({}): {}", e.code, e.message))?;
        let sha = sha256_hex(&bytes);
        let hint = scene_hints
            .and_then(|m| {
                m.get(&path.to_string_lossy().to_string()).or_else(|| {
                    path.file_name()
                        .and_then(|n| n.to_str())
                        .and_then(|n| m.get(n))
                })
            })
            .cloned();
        validated_inputs.push((bytes, info, sha, hint));
    }

    let _guard = authoring_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut rec = load_project_unlocked(nav_root, project_id)?;
    let pdir = project_dir(nav_root, project_id)?;
    let frames_dir = pdir.join("frames");
    fs::create_dir_all(&frames_dir)
        .map_err(|e| format!("Failed creating frames dir: {e}"))?;

    for (bytes, info, sha, hint) in validated_inputs {
        let frame_id = format!("frame-{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
        let rel_path = format!("frames/{frame_id}.png");
        atomic_write_bytes(&pdir.join(&rel_path), &bytes)?;
        rec.frames.push(AuthoringFrameRecord {
            frame_id,
            rel_path: rel_path.clone(),
            image_path: Some(rel_path),
            width: info.width,
            height: info.height,
            sha256: sha,
            scene_hint: hint,
            source: "local_import".into(),
            captured_at_epoch_ms: now_epoch_ms(),
            sanitized: false,
            privacy_issues: Vec::new(),
            text_boxes: Vec::new(),
            manual_annotations: Vec::new(),
        });
    }
    rec.privacy_clean = false;
    save_project_unlocked(nav_root, &mut rec)?;
    Ok(rec)
}

/// Strictly read-only session frame capture from a connected MAA controller into a local authoring project.
/// Performs ZERO game input (never calls click/swipe/touch). Requires explicit `authorized = true`.
pub fn capture_readonly_session_frame(
    nav_root: &Path,
    maa_state: &Arc<crate::commands::MaaState>,
    project_id: &str,
    instance_id: &str,
    scene_hint: Option<String>,
    authorized: bool,
) -> Result<AuthoringCaptureFrameResult, String> {
    if !authorized {
        return Err(
            "AUTHORIZATION_REQUIRED: Read-only session capture requires explicit local authorization"
                .into(),
        );
    }

    // Read cached image PNG bytes directly (no Base64 round-trip); if empty, trigger one read-only screencap (ZERO input!).
    let png_bytes =
        match crate::commands::maa_core::get_cached_image_png_bytes_impl(maa_state, instance_id) {
            Ok(bytes) => bytes,
            Err(_) => {
                let _ = crate::commands::maa_core::post_screencap_impl(maa_state, instance_id)?;
                std::thread::sleep(Duration::from_millis(120));
                crate::commands::maa_core::get_cached_image_png_bytes_impl(maa_state, instance_id)?
            }
        };

    let frame = save_captured_frame_bytes(nav_root, project_id, &png_bytes, scene_hint)?;
    Ok(AuthoringCaptureFrameResult {
        project_id: project_id.to_string(),
        frame,
        read_only_verified: true,
    })
}

/// Testable helper that validates and stores raw PNG frame bytes as a read-only session capture.
pub fn save_captured_frame_bytes(
    nav_root: &Path,
    project_id: &str,
    png_bytes: &[u8],
    scene_hint: Option<String>,
) -> Result<AuthoringFrameRecord, String> {
    let info = png_check::validate_frame_png(png_bytes)
        .map_err(|e| format!("INVALID_CAPTURE_PNG ({}): {}", e.code, e.message))?;
    let sha = sha256_hex(png_bytes);

    let _guard = authoring_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut rec = load_project_unlocked(nav_root, project_id)?;
    let pdir = project_dir(nav_root, project_id)?;
    let frame_id = format!("cap-{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
    let rel_path = format!("frames/{frame_id}.png");
    atomic_write_bytes(&pdir.join(&rel_path), png_bytes)?;

    let frame = AuthoringFrameRecord {
        frame_id,
        rel_path: rel_path.clone(),
        image_path: Some(rel_path),
        width: info.width,
        height: info.height,
        sha256: sha,
        scene_hint,
        source: "session_capture".into(),
        captured_at_epoch_ms: now_epoch_ms(),
        sanitized: false,
        privacy_issues: Vec::new(),
        text_boxes: Vec::new(),
        manual_annotations: Vec::new(),
    };
    rec.frames.push(frame.clone());
    rec.privacy_clean = false;
    save_project_unlocked(nav_root, &mut rec)?;
    Ok(frame)
}

/// Inspects a single frame from a local authoring project for `nav.inspectProjectFrame` (§8.2).
/// Strictly blocks frames that are not marked sanitized or still have unresolved PII issues,
/// never returns raw full-screen bytes, and never leaks local file paths.
pub fn inspect_sanitized_project_frame(
    nav_root: &Path,
    project_id: &str,
    frame_id: &str,
) -> Result<SanitizedProjectFrameView, String> {
    let _guard = authoring_lock().lock().unwrap_or_else(|e| e.into_inner());
    let rec = load_project_unlocked(nav_root, project_id)?;
    let frame = rec
        .frames
        .iter()
        .find(|f| f.frame_id == frame_id)
        .ok_or_else(|| format!("FRAME_NOT_FOUND: Frame '{frame_id}' not found in '{project_id}'"))?;

    if !frame.sanitized || !frame.privacy_issues.is_empty() {
        return Err(format!(
            "PRIVACY_UNSANITIZED_FRAME: Frame '{frame_id}' is not sanitized or contains {} privacy issue(s); calibrate & strip PII before inspection",
            frame.privacy_issues.len()
        ));
    }

    let matched_evidence: Vec<Value> = rec
        .last_calibration
        .as_ref()
        .and_then(|c| c.get("matchedEvidence"))
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter(|item| item.get("frameId").and_then(|v| v.as_str()) == Some(frame_id))
                .cloned()
                .collect()
        })
        .unwrap_or_default();

    let evidence_ids: Vec<String> = matched_evidence
        .iter()
        .filter_map(|item| {
            item.get("evidenceId")
                .or_else(|| item.get("nodeId"))
                .and_then(|v| v.as_str())
                .map(String::from)
        })
        .collect();
    let page_candidates = frame
        .scene_hint
        .as_ref()
        .map(|s| vec![json!({ "sceneKind": s, "confidence": 0.95 })])
        .unwrap_or_default();

    Ok(SanitizedProjectFrameView {
        project_id: rec.project_id,
        frame_id: frame.frame_id.clone(),
        width: frame.width,
        height: frame.height,
        scene_hint: frame.scene_hint.clone(),
        sanitized: true,
        page_candidates,
        text_boxes: frame.text_boxes.clone(),
        detected_landmarks: Vec::new(),
        detected_rows: Vec::new(),
        evidence_ids,
        manual_annotations: frame.manual_annotations.clone(),
        matched_evidence,
    })
}

// ============================================================================
// Optional Atlas Academy Public Read-Only Candidate Query (Proxy + SSRF Guard)
// ============================================================================

const ALLOWED_ATLAS_HOSTS: &[&str] = &["api.atlasacademy.io", "api.atlasacademy.cn"];

pub fn validate_atlas_query_url(
    raw_url: &str,
    allow_loopback_for_test: bool,
) -> Result<Url, String> {
    let parsed = Url::parse(raw_url.trim())
        .map_err(|e| format!("ATLAS_INVALID_URL: Invalid URL ({e})"))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("ATLAS_INVALID_URL: Embedded credentials forbidden".into());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "ATLAS_INVALID_URL: Missing host".to_string())?
        .to_ascii_lowercase();

    if allow_loopback_for_test
        && parsed.scheme() == "http"
        && (host == "127.0.0.1" || host == "localhost")
    {
        return Ok(parsed);
    }

    if parsed.scheme() != "https" {
        return Err("ATLAS_HTTPS_REQUIRED: Atlas Academy queries must use https://".into());
    }
    if let Ok(ip) = host.trim_matches(['[', ']']).parse::<IpAddr>() {
        if crate::fgaa_web_tools::is_disallowed_ip(ip) {
            return Err(format!("ATLAS_SSRF_BLOCKED: Disallowed IP '{ip}'"));
        }
    }
    if !ALLOWED_ATLAS_HOSTS
        .iter()
        .any(|allowed| allowed.eq_ignore_ascii_case(&host))
    {
        return Err(format!(
            "ATLAS_HOST_NOT_ALLOWED: Host '{host}' is not in Atlas Academy allowlist"
        ));
    }
    Ok(parsed)
}

/// Optional read-only Atlas Academy query for authoring candidate seeding.
/// Respects MXU global proxy, enforces HTTPS + host allowlist + SSRF IP checks,
/// and degrades gracefully to empty candidates when offline.
pub async fn fetch_optional_atlas_seed_candidates(
    region: &str,
    war_id: Option<i64>,
    quest_key: Option<&str>,
    proxy_url: Option<&str>,
    base_url_override: Option<&str>,
    allow_loopback_for_test: bool,
) -> Vec<Value> {
    let region_upper = match region.trim().to_ascii_lowercase().as_str() {
        "cn" => "CN",
        "jp" => "JP",
        "na" => "NA",
        "tw" => "TW",
        "kr" => "KR",
        _ => return Vec::new(),
    };
    let region_lower = region_upper.to_ascii_lowercase();

    let base = base_url_override
        .map(|s| s.trim_end_matches('/'))
        .unwrap_or("https://api.atlasacademy.io");

    let target_url = if let Some(wid) = war_id.filter(|&w| w > 0) {
        format!("{base}/nice/{region_upper}/war/{wid}")
    } else if let Some(qk) = quest_key.filter(|s| is_valid_quest_key(s)) {
        let parts: Vec<&str> = qk.split('/').collect();
        format!("{base}/nice/{region_upper}/quest/{}/{}", parts[1], parts[2])
    } else {
        return Vec::new();
    };

    let Ok(valid_url) = validate_atlas_query_url(&target_url, allow_loopback_for_test) else {
        return Vec::new();
    };

    // DNS-level SSRF check before connecting (skipped when using an explicit proxy or loopback test).
    if !allow_loopback_for_test && proxy_url.is_none() {
        if let Some(host) = valid_url.host_str() {
            let port = valid_url.port_or_known_default().unwrap_or(443);
            if let Ok(addrs) = tokio::net::lookup_host((host, port)).await {
                for addr in addrs {
                    if crate::fgaa_web_tools::is_disallowed_ip(addr.ip()) {
                        log::warn!(
                            "[navigation_packs] Atlas DNS resolved to disallowed IP {}, aborting",
                            addr.ip()
                        );
                        return Vec::new();
                    }
                }
            }
        }
    }

    let mut builder = reqwest::Client::builder()
        .user_agent("FGAA-NavAuthoring/1.0")
        .connect_timeout(Duration::from_secs(6))
        .timeout(Duration::from_secs(12))
        .redirect(reqwest::redirect::Policy::none());
    if let Some(proxy) = proxy_url.map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(p) = reqwest::Proxy::all(proxy) {
            builder = builder.proxy(p);
        }
    }
    let Ok(client) = builder.build() else {
        return Vec::new();
    };
    let Ok(mut resp) = client.get(valid_url).send().await else {
        return Vec::new();
    };
    if !resp.status().is_success() {
        return Vec::new();
    }

    let mut body = Vec::new();
    while let Ok(Some(chunk)) = resp.chunk().await {
        if body.len() + chunk.len() > MAX_ATLAS_RESPONSE_BYTES {
            return Vec::new();
        }
        body.extend_from_slice(&chunk);
    }
    let Ok(val) = serde_json::from_slice::<Value>(&body) else {
        return Vec::new();
    };

    extract_atlas_candidates(&val, &region_lower, region_upper)
}

fn extract_atlas_candidates(val: &Value, region_lower: &str, region_upper: &str) -> Vec<Value> {
    let mut out = Vec::new();
    // Case 1: War response `{ id, name, spots: [{ id, name, x, y, quests: [...] }] }`
    if let Some(spots) = val.get("spots").and_then(|v| v.as_array()) {
        let war_id = val.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
        let chapter_name = val
            .get("longName")
            .or_else(|| val.get("name"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        for spot in spots {
            let spot_id_num = spot.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
            let spot_name = spot
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let map_id = spot.get("mapId").and_then(|v| v.as_i64());
            let pos = match (
                spot.get("x").and_then(|v| v.as_f64()),
                spot.get("y").and_then(|v| v.as_f64()),
            ) {
                (Some(x), Some(y)) => json!({ "x": x, "y": y }),
                _ => Value::Null,
            };
            if let Some(quests) = spot.get("quests").and_then(|v| v.as_array()) {
                for q in quests {
                    let qid = q.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
                    if qid <= 0 {
                        continue;
                    }
                    let q_type = q.get("type").and_then(|v| v.as_str()).unwrap_or("free");
                    let after_clear = q
                        .get("afterClear")
                        .and_then(|v| v.as_str())
                        .unwrap_or("repeatLast");
                    let phase = q
                        .get("phases")
                        .and_then(|v| v.as_array())
                        .and_then(|a| a.last())
                        .and_then(|v| v.as_i64())
                        .unwrap_or(1);
                    let title = q
                        .get("name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let ap = q.get("consume").and_then(|v| v.as_i64()).unwrap_or(0);
                    out.push(json!({
                        "questKey": format!("{region_upper}/{qid}/{phase}"),
                        "region": region_lower,
                        "questId": qid,
                        "phase": phase,
                        "warId": war_id,
                        "chapterName": chapter_name,
                        "spotId": format!("spot-{spot_id_num}"),
                        "sourceSpotId": spot_id_num,
                        "sourceMapId": map_id,
                        "spotName": spot_name,
                        "spotPosition": pos,
                        "questTitle": title,
                        "baseAp": ap,
                        "kind": q_type,
                        "repeatPolicy": after_clear,
                        "alreadyCoveredInCatalog": false,
                        "conflicts": [],
                        "notes": ["atlas_academy_supplement"]
                    }));
                }
            }
        }
        return out;
    }

    // Case 2: Single questPhase response `{ id, phase, name, consume, warId, spotId, spotName, ... }`
    if let Some(qid) = val.get("id").and_then(|v| v.as_i64()).filter(|&n| n > 0) {
        let phase = val.get("phase").and_then(|v| v.as_i64()).unwrap_or(1);
        let war_id = val.get("warId").and_then(|v| v.as_i64()).unwrap_or(0);
        let spot_id_num = val.get("spotId").and_then(|v| v.as_i64()).unwrap_or(0);
        let title = val
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let spot_name = val
            .get("spotName")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let ap = val.get("consume").and_then(|v| v.as_i64()).unwrap_or(0);
        let q_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("free");
        let after_clear = val
            .get("afterClear")
            .and_then(|v| v.as_str())
            .unwrap_or("repeatLast");
        out.push(json!({
            "questKey": format!("{region_upper}/{qid}/{phase}"),
            "region": region_lower,
            "questId": qid,
            "phase": phase,
            "warId": war_id,
            "chapterName": val.get("warLongName").and_then(|v| v.as_str()).unwrap_or(""),
            "spotId": format!("spot-{spot_id_num}"),
            "sourceSpotId": spot_id_num,
            "spotName": spot_name,
            "questTitle": title,
            "baseAp": ap,
            "kind": q_type,
            "repeatPolicy": after_clear,
            "alreadyCoveredInCatalog": false,
            "conflicts": [],
            "notes": ["atlas_academy_supplement"]
        }));
    }
    out
}

// ============================================================================
// Kotlin Authoring RPC Wrappers (`seed`, `calibrate`, `replay`, `export`)
// ============================================================================

pub fn run_authoring_seed(
    backend: &dyn NavRpcBackend,
    region: &str,
    chaldea_data_dir: Option<&Path>,
    war_id: Option<i64>,
    event_id: Option<&str>,
    quest_key: Option<&str>,
    external_candidates: Vec<Value>,
) -> Result<Value, String> {
    let region_lower = region.trim().to_ascii_lowercase();
    if !is_valid_region_lower(&region_lower) {
        return Err(format!("INVALID_REGION: '{region}'"));
    }
    let mut payload = json!({
        "region": region_lower,
    });
    if let Some(dir) = chaldea_data_dir {
        payload["chaldeaDataDir"] = json!(dir.to_string_lossy());
    }
    if let Some(w) = war_id {
        payload["warId"] = json!(w);
    }
    if let Some(ev) = event_id.filter(|s| !s.trim().is_empty()) {
        payload["eventId"] = json!(ev.trim());
    }
    if let Some(qk) = quest_key.filter(|s| !s.trim().is_empty()) {
        if !is_valid_quest_key(qk) {
            return Err(format!("INVALID_QUEST_KEY: '{qk}'"));
        }
        payload["questKey"] = json!(qk);
    }
    if !external_candidates.is_empty() {
        payload["externalCandidates"] = json!(external_candidates);
    }
    HostKotlinNavBackend::invoke_authoring_seed(backend, payload)
}

pub fn run_authoring_calibrate(
    nav_root: &Path,
    backend: &dyn NavRpcBackend,
    project_id: &str,
    target: Value,
    frames_override: Option<Vec<Value>>,
    fit_map_geometry: bool,
) -> Result<Value, String> {
    let pdir = project_dir(nav_root, project_id)?;
    let (region, existing_draft, frames_payload) = {
        let _guard = authoring_lock().lock().unwrap_or_else(|e| e.into_inner());
        let rec = load_project_unlocked(nav_root, project_id)?;
        let frames = match &frames_override {
            Some(custom) => custom.clone(),
            None => rec
                .frames
                .iter()
                .map(|f| {
                    json!({
                        "frameId": f.frame_id,
                        "imagePath": f.rel_path,
                        "width": f.width,
                        "height": f.height,
                        "sceneHint": f.scene_hint,
                        "textBoxes": f.text_boxes,
                        "manualAnnotations": f.manual_annotations,
                    })
                })
                .collect(),
        };
        (rec.region, rec.draft, frames)
    };

    let mut payload = json!({
        "projectDir": pdir.to_string_lossy(),
        "region": region,
        "target": target,
        "frames": frames_payload,
        "fitMapGeometry": fit_map_geometry,
    });
    if let Some(draft) = existing_draft {
        payload["existingDraft"] = draft;
    }

    let result = HostKotlinNavBackend::invoke_authoring_calibrate(backend, payload)?;

    let overrides_by_frame: HashMap<String, &Value> = frames_override
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .filter_map(|item| {
            item.get("frameId")
                .and_then(|v| v.as_str())
                .map(|fid| (fid.to_string(), item))
        })
        .collect();

    // Persist draft, manual annotation/OCR overrides, privacy findings & verified starts back to project.json
    let _guard = authoring_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut rec = load_project_unlocked(nav_root, project_id)?;
    if let Some(draft) = result.get("draft").cloned() {
        rec.draft = Some(draft);
    }
    if let Some(starts) = result.get("verifiedStarts").and_then(|v| v.as_array()) {
        rec.verified_starts = starts
            .iter()
            .filter_map(|v| v.as_str().map(String::from))
            .collect();
    }
    let issues_by_frame = group_privacy_issues_by_frame(result.get("privacyIssues"));
    for frame in &mut rec.frames {
        if let Some(ov) = overrides_by_frame.get(&frame.frame_id) {
            if let Some(anns) = ov.get("manualAnnotations").and_then(|v| v.as_array()) {
                frame.manual_annotations = anns.clone();
            }
            if let Some(tbs) = ov.get("textBoxes").and_then(|v| v.as_array()) {
                if !tbs.is_empty() {
                    frame.text_boxes = tbs.clone();
                }
            }
            if let Some(hint) = ov
                .get("sceneHint")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                frame.scene_hint = Some(hint.to_string());
            }
        }
        let issues = issues_by_frame
            .get(&frame.frame_id)
            .cloned()
            .unwrap_or_default();
        frame.sanitized = issues.is_empty();
        frame.privacy_issues = issues;
    }
    rec.privacy_clean = rec.frames.iter().all(|f| f.sanitized);
    rec.sanitized = rec.privacy_clean;
    rec.last_calibration = Some(result.clone());
    rec.last_calibrate = Some(result.clone());
    save_project_unlocked(nav_root, &mut rec)?;
    Ok(result)
}

fn group_privacy_issues_by_frame(val: Option<&Value>) -> HashMap<String, Vec<Value>> {
    let mut map: HashMap<String, Vec<Value>> = HashMap::new();
    let Some(arr) = val.and_then(|v| v.as_array()) else {
        return map;
    };
    for issue in arr {
        if let Some(fid) = issue.get("frameId").and_then(|v| v.as_str()) {
            map.entry(fid.to_string()).or_default().push(issue.clone());
        }
    }
    map
}

pub fn run_authoring_replay(
    nav_root: &Path,
    backend: &dyn NavRpcBackend,
    project_id: &str,
    quest_key: &str,
    holdout_cases: Option<Vec<Value>>,
) -> Result<Value, String> {
    if !is_valid_quest_key(quest_key) {
        return Err(format!("INVALID_QUEST_KEY: '{quest_key}'"));
    }
    let draft = {
        let _guard = authoring_lock().lock().unwrap_or_else(|e| e.into_inner());
        let rec = load_project_unlocked(nav_root, project_id)?;
        rec.draft
            .ok_or_else(|| "DRAFT_NOT_READY: Run calibration before offline replay".to_string())?
    };

    let cases = holdout_cases.unwrap_or_else(|| {
        draft
            .pointer("/cases/cases")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default()
    });
    let payload = json!({
        "draft": draft,
        "questKey": quest_key,
        "holdoutCases": cases,
        "nowEpochMs": now_epoch_ms(),
    });
    let result = HostKotlinNavBackend::invoke_authoring_replay(backend, payload)?;

    let _guard = authoring_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut rec = load_project_unlocked(nav_root, project_id)?;
    if let Some(starts) = result.get("verifiedStarts").and_then(|v| v.as_array()) {
        rec.verified_starts = starts
            .iter()
            .filter_map(|v| v.as_str().map(String::from))
            .collect();
    }
    rec.last_replay = Some(result.clone());
    save_project_unlocked(nav_root, &mut rec)?;
    Ok(result)
}

#[allow(clippy::too_many_arguments)]
pub fn run_authoring_export(
    nav_root: &Path,
    backend: &dyn NavRpcBackend,
    project_id: &str,
    selected_quest_keys: Vec<String>,
    pack_id: &str,
    pack_version: &str,
    display_name: &str,
    author: Option<String>,
    allow_partial_starts: bool,
    strip_privacy_regions: bool,
) -> Result<Value, String> {
    if !is_valid_pack_id(pack_id) {
        return Err(format!("INVALID_PACK_ID: '{pack_id}'"));
    }
    if !is_valid_pack_version(pack_version) {
        return Err(format!("INVALID_PACK_VERSION: '{pack_version}'"));
    }
    if selected_quest_keys.is_empty()
        || !selected_quest_keys.iter().all(|qk| is_valid_quest_key(qk))
    {
        return Err("INVALID_QUEST_KEYS: Provide one or more valid REGION/questId/phase keys".into());
    }
    let pdir = project_dir(nav_root, project_id)?;
    let draft = {
        let _guard = authoring_lock().lock().unwrap_or_else(|e| e.into_inner());
        let rec = load_project_unlocked(nav_root, project_id)?;
        rec.draft
            .ok_or_else(|| "DRAFT_NOT_READY: Run calibration before export".to_string())?
    };

    let exports_dir = pdir.join("exports");
    fs::create_dir_all(&exports_dir)
        .map_err(|e| format!("Failed creating project exports dir: {e}"))?;
    let output_zip = exports_dir.join(format!("{pack_id}-{pack_version}.fgaanav"));

    let mut payload = json!({
        "projectDir": pdir.to_string_lossy(),
        "draft": draft,
        "selectedQuestKeys": selected_quest_keys,
        "outputZipPath": output_zip.to_string_lossy(),
        "allowPartialStarts": allow_partial_starts,
        "stripPrivacyRegions": strip_privacy_regions,
        "packId": pack_id,
        "packVersion": pack_version,
        "displayName": display_name.trim(),
    });
    if let Some(a) = author.filter(|s| !s.trim().is_empty()) {
        payload["author"] = json!(a.trim());
    }
    HostKotlinNavBackend::invoke_authoring_export(backend, payload)
}

// ============================================================================
// Sanitized Collaborator Project Export (Strips/Blocks PII & Local Paths)
// ============================================================================

fn pii_secret_regexes() -> &'static [Regex] {
    static PATTERNS: OnceLock<Vec<Regex>> = OnceLock::new();
    PATTERNS
        .get_or_init(|| {
            vec![
                Regex::new(r"\bgithub_pat_[A-Za-z0-9_]{16,}\b").unwrap(),
                Regex::new(r"\bghp_[A-Za-z0-9]{20,}\b").unwrap(),
                Regex::new(r"\bsk-[A-Za-z0-9_-]{20,}\b").unwrap(),
                Regex::new(r"(?i)\bBearer\s+[A-Za-z0-9._-]{16,}\b").unwrap(),
                Regex::new(r"(?i)(?:friend\s*code|uid|玩家\s*id|用户\s*id)\s*[:：]?\s*\d{3}[,\s-]?\d{3}[,\s-]?\d{3}").unwrap(),
            ]
        })
        .as_slice()
}

fn local_path_regexes() -> &'static [Regex] {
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

fn sanitize_json_value(val: &Value, redacted_count: &mut usize) -> Value {
    match val {
        Value::String(s) => {
            let mut out = s.clone();
            for rx in pii_secret_regexes() {
                if rx.is_match(&out) {
                    *redacted_count += 1;
                    out = rx.replace_all(&out, "[REDACTED_PII]").into_owned();
                }
            }
            for rx in local_path_regexes() {
                if rx.is_match(&out) {
                    *redacted_count += 1;
                    out = rx.replace_all(&out, "[REDACTED_PATH]").into_owned();
                }
            }
            Value::String(out)
        }
        Value::Array(arr) => Value::Array(
            arr.iter()
                .map(|v| sanitize_json_value(v, redacted_count))
                .collect(),
        ),
        Value::Object(map) => {
            let mut out = serde_json::Map::new();
            for (k, v) in map {
                let lower = k.to_ascii_lowercase();
                if matches!(
                    lower.as_str(),
                    "friendname"
                        | "friend_name"
                        | "friendcode"
                        | "friend_code"
                        | "uid"
                        | "userid"
                        | "user_id"
                        | "accountid"
                        | "account_id"
                        | "token"
                        | "apikey"
                        | "api_key"
                        | "support_friend_names_list"
                ) {
                    *redacted_count += 1;
                    continue;
                }
                out.insert(k.clone(), sanitize_json_value(v, redacted_count));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

/// Exports a collaborator-safe sanitized project JSON bundle (strips all PII keys, tokens,
/// local absolute paths, and omits any frame that has not passed privacy sanitization).
pub fn export_sanitized_project(
    nav_root: &Path,
    project_id: &str,
    output_path: Option<&Path>,
) -> Result<SanitizedProjectExportResult, String> {
    let _guard = authoring_lock().lock().unwrap_or_else(|e| e.into_inner());
    let rec = load_project_unlocked(nav_root, project_id)?;
    let pdir = project_dir(nav_root, project_id)?;

    let mut redacted_count = 0usize;
    let mut included_frames = Vec::new();
    let mut omitted_unsanitized_frames = 0usize;

    for frame in &rec.frames {
        if !frame.sanitized || !frame.privacy_issues.is_empty() {
            omitted_unsanitized_frames += 1;
            continue;
        }
        included_frames.push(json!({
            "frameId": frame.frame_id,
            "width": frame.width,
            "height": frame.height,
            "sha256": frame.sha256,
            "sceneHint": frame.scene_hint,
            "sanitized": true,
            "textBoxes": sanitize_json_value(&Value::Array(frame.text_boxes.clone()), &mut redacted_count),
            "manualAnnotations": sanitize_json_value(&Value::Array(frame.manual_annotations.clone()), &mut redacted_count),
        }));
    }

    let sanitized_draft = rec
        .draft
        .as_ref()
        .map(|d| sanitize_json_value(d, &mut redacted_count));
    let sanitized_replay = rec
        .last_replay
        .as_ref()
        .map(|r| sanitize_json_value(r, &mut redacted_count));

    let bundle = json!({
        "schemaVersion": 1,
        "kind": "fgaa.sanitizedNavAuthoringProject",
        "projectId": rec.project_id,
        "name": sanitize_json_value(&Value::String(rec.name.clone()), &mut redacted_count),
        "region": rec.region,
        "questKey": rec.quest_key,
        "exportedAtEpochMs": now_epoch_ms(),
        "verifiedStarts": rec.verified_starts,
        "frames": included_frames,
        "omittedUnsanitizedFrames": omitted_unsanitized_frames,
        "draft": sanitized_draft,
        "lastReplay": sanitized_replay,
        "notice": "Strictly sanitized authoring project — cannot be installed directly; export a verified .fgaanav pack to install."
    });

    let target_file = match output_path {
        Some(p) => {
            if !p.is_absolute() {
                return Err("INVALID_OUTPUT_PATH: outputPath must be an absolute path".into());
            }
            p.to_path_buf()
        }
        None => pdir
            .join("exports")
            .join(format!("{}-sanitized-project.json", rec.project_id)),
    };

    let bytes = serde_json::to_vec_pretty(&bundle)
        .map_err(|e| format!("Failed serializing sanitized project: {e}"))?;
    let sha = sha256_hex(&bytes);
    atomic_write_bytes(&target_file, &bytes)?;

    Ok(SanitizedProjectExportResult {
        ok: true,
        project_id: rec.project_id,
        output_path: target_file.to_string_lossy().to_string(),
        sha256: sha,
        included_frames: included_frames.len(),
        omitted_unsanitized_frames,
        stripped_frame_count: omitted_unsanitized_frames,
        redacted_fields_count: redacted_count,
        stripped_issue_count: redacted_count,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::navigation_packs::catalog::test_backend::MockKotlinNavBackend;
    use axum::{routing::get, Router};

    #[test]
    fn project_store_frame_import_pii_gate_calibrate_replay_export_and_sanitized_export() {
        let tmp = tempfile::tempdir().unwrap();
        let nav_root = tmp.path().join("navigation");
        let backend = MockKotlinNavBackend;

        // 1. Create project
        let proj = create_project(&nav_root, "冬木 X-B 制作", "cn", Some("CN/93000002/3")).unwrap();
        assert_eq!(list_projects(&nav_root).unwrap().len(), 1);

        // 2. Import a valid PNG frame & verify unsanitized frame is blocked from inspection
        let frame_path = tmp.path().join("list.png");
        fs::write(
            &frame_path,
            png_check::encode_solid_rgba_png(64, 48, [12, 34, 56, 255]),
        )
        .unwrap();
        let updated = import_local_frames(&nav_root, &proj.project_id, &[frame_path], None).unwrap();
        assert_eq!(updated.frames.len(), 1);
        let fid = updated.frames[0].frame_id.clone();
        assert!(
            inspect_sanitized_project_frame(&nav_root, &proj.project_id, &fid)
                .unwrap_err()
                .contains("PRIVACY_UNSANITIZED_FRAME")
        );

        // 3. Reject corrupt PNG import
        let bad_png = tmp.path().join("bad.png");
        fs::write(&bad_png, b"not a png").unwrap();
        assert!(import_local_frames(&nav_root, &proj.project_id, &[bad_png], None).is_err());

        // 4. Calibrate with frames_override persists manualAnnotations, textBoxes, and sceneHint to project.json
        let manual_ann = json!({
            "kind": "row_title",
            "label": "爆炸中心地",
            "box": [620, 210, 220, 42]
        });
        let ocr_box = json!({
            "text": "AP 4",
            "box": [1120, 215, 80, 32],
            "confidence": 0.98
        });
        let cal = run_authoring_calibrate(
            &nav_root,
            &backend,
            &proj.project_id,
            json!({ "questKey": "CN/93000002/3" }),
            Some(vec![json!({
                "frameId": fid,
                "sceneHint": "quest_list",
                "textBoxes": [ocr_box.clone()],
                "manualAnnotations": [manual_ann.clone()],
            })]),
            false,
        )
        .unwrap();
        assert_eq!(cal["verifiedStarts"][0], "quest_list");

        // Reload from disk and inspect sanitized view: manualAnnotations + textBoxes + sceneHint must persist!
        let reloaded = get_project(&nav_root, &proj.project_id).unwrap();
        assert_eq!(reloaded.frames[0].scene_hint.as_deref(), Some("quest_list"));
        assert_eq!(reloaded.frames[0].manual_annotations, vec![manual_ann.clone()]);
        assert_eq!(reloaded.frames[0].text_boxes, vec![ocr_box.clone()]);

        let view = inspect_sanitized_project_frame(&nav_root, &proj.project_id, &fid).unwrap();
        assert!(view.sanitized);
        assert_eq!(view.scene_hint.as_deref(), Some("quest_list"));
        assert_eq!(view.manual_annotations, vec![manual_ann.clone()]);
        assert_eq!(view.text_boxes, vec![ocr_box.clone()]);

        // Second calibrate passing updated manualAnnotations with empty textBoxes must preserve existing textBoxes
        let updated_ann = json!({
            "kind": "spot_label",
            "label": "未确认坐标X-B",
            "box": [410, 180, 180, 36]
        });
        run_authoring_calibrate(
            &nav_root,
            &backend,
            &proj.project_id,
            json!({ "questKey": "CN/93000002/3" }),
            Some(vec![json!({
                "frameId": fid,
                "textBoxes": [],
                "manualAnnotations": [manual_ann.clone(), updated_ann.clone()],
            })]),
            false,
        )
        .unwrap();
        let reloaded2 = get_project(&nav_root, &proj.project_id).unwrap();
        assert_eq!(reloaded2.frames[0].manual_annotations.len(), 2);
        assert_eq!(reloaded2.frames[0].text_boxes, vec![ocr_box]);

        // 5. Replay & Export `.fgaanav`
        let rep = run_authoring_replay(&nav_root, &backend, &proj.project_id, "CN/93000002/3", None).unwrap();
        assert_eq!(rep["passed"], true);
        let exp = run_authoring_export(
            &nav_root,
            &backend,
            &proj.project_id,
            vec!["CN/93000002/3".into()],
            "cn-fuyuki-xb",
            "1.0.0",
            "冬木 X-B",
            Some("author".into()),
            true,
            true,
        )
        .unwrap();
        assert_eq!(exp["ok"], true);
        assert!(Path::new(exp["outputZipPath"].as_str().unwrap()).is_file());

        // 6. Inject PII + local path into project draft, verify sanitized project export strips them!
        {
            let mut rec = get_project(&nav_root, &proj.project_id).unwrap();
            rec.draft = Some(json!({
                "notes": "Saved from C:\\Users\\Alice\\Desktop\\secret.png with UID: 123,456,789",
                "friendName": "PrivateMaster",
                "token": "ghp_123456789012345678901234567890"
            }));
            // Also add one unsanitized session frame to ensure it is omitted
            rec.frames.push(AuthoringFrameRecord {
                frame_id: "raw-pii-frame".into(),
                rel_path: "frames/raw.png".into(),
                image_path: Some("frames/raw.png".into()),
                width: 64,
                height: 48,
                sha256: "0".repeat(64),
                scene_hint: None,
                source: "session_capture".into(),
                captured_at_epoch_ms: now_epoch_ms(),
                sanitized: false,
                privacy_issues: vec![json!({"code":"uid_visible"})],
                text_boxes: vec![],
                manual_annotations: vec![],
            });
            save_project_unlocked(&nav_root, &mut rec).unwrap();
        }
        let san = export_sanitized_project(&nav_root, &proj.project_id, None).unwrap();
        assert_eq!(san.included_frames, 1);
        assert_eq!(san.omitted_unsanitized_frames, 1);
        assert!(san.redacted_fields_count >= 4);
        let exported_text = fs::read_to_string(&san.output_path).unwrap();
        assert!(!exported_text.contains("PrivateMaster"));
        assert!(!exported_text.contains("Alice"));
        assert!(!exported_text.contains("ghp_123456"));
        assert!(!exported_text.contains("123,456,789"));
    }

    #[tokio::test]
    async fn atlas_ssrf_guard_and_mock_http_seed_fallback() {
        assert!(validate_atlas_query_url("https://api.atlasacademy.io/nice/CN/war/100", false).is_ok());
        assert!(validate_atlas_query_url("https://api.atlasacademy.cn/nice/CN/war/100", false).is_ok());
        assert!(validate_atlas_query_url("http://127.0.0.1:8080/nice/CN/war/100", false).is_err());
        assert!(validate_atlas_query_url("https://evil.example.com/nice/CN/war/100", false).is_err());

        // Mock Atlas HTTP server
        let app = Router::new().route(
            "/nice/CN/war/100",
            get(|| async {
                axum::Json(json!({
                    "id": 100,
                    "longName": "特异点F 冬木",
                    "spots": [{
                        "id": 10002,
                        "name": "未确认坐标X-B",
                        "mapId": 100,
                        "x": 120,
                        "y": -80,
                        "quests": [{
                            "id": 93000002,
                            "name": "爆炸中心地",
                            "consume": 4,
                            "type": "free",
                            "afterClear": "repeatLast",
                            "phases": [1, 2, 3]
                        }]
                    }]
                }))
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let base = format!("http://127.0.0.1:{}", addr.port());

        let cands = fetch_optional_atlas_seed_candidates(
            "cn",
            Some(100),
            None,
            None,
            Some(&base),
            true,
        )
        .await;
        assert_eq!(cands.len(), 1);
        assert_eq!(cands[0]["questKey"], "CN/93000002/3");
        assert_eq!(cands[0]["baseAp"], 4);

        // Offline / unreachable gracefully degrades to empty vec
        let offline = fetch_optional_atlas_seed_candidates(
            "cn",
            Some(100),
            None,
            None,
            Some("http://127.0.0.1:1"),
            true,
        )
        .await;
        assert!(offline.is_empty());
    }
}
