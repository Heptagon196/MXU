//! Atlas Academy 5-region map & quest data updater + hierarchical quest catalog
//! (`<app_data_dir>/atlas-map-data/`).
//!
//! - Syncs all 5 FGO regions (`JP`, `CN`, `NA`, `TW`, `KR`) via `/info` (~200 B) +
//!   gzipped `/export/{REGION}/nice_war.json` (~6.5 MB total first-time, ~1.3 MB incremental),
//!   honoring `ChaldeaSettings.atlas_api` CN mirror fallback.
//! - Compacts each war to navigation-essential fields and writes `wars-<region>.json` + `meta.json`
//!   atomically for zero-restart consumption by both the Kotlin OCR navigator and the frontend
//!   hierarchical quest picker (`JP` base + active region official localization + Chaldea fallback).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock, RwLock};
use std::time::UNIX_EPOCH;

use chrono::Utc;
use flate2::read::GzDecoder;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tauri::AppHandle;

use crate::atlas_cache::{normalize_atlas_region, resolve_atlas_hosts};
use crate::chaldea_data::{build_http_client, chaldea_root_dir_readonly, load_settings};

pub const ATLAS_MAP_DATA_PROGRESS_EVENT: &str = "atlas-map-data-progress";
pub const ALL_ATLAS_REGIONS: &[(&str, &str)] = &[
    ("JP", "jp"),
    ("CN", "cn"),
    ("NA", "na"),
    ("TW", "tw"),
    ("KR", "kr"),
];

const META_FILENAME: &str = "meta.json";
const MAX_DOWNLOAD_BYTES: usize = 64 * 1024 * 1024; // 64 MiB cap per region
const DEFAULT_ESTIMATED_WIRE_BYTES_PER_REGION: u64 = 1_350_000; // ~1.35 MB gzipped nice_war.json

static META_LOCK: Mutex<()> = Mutex::new(());
static TMP_SEQ: AtomicU64 = AtomicU64::new(1);
static CATALOG_CACHE: OnceLock<RwLock<HashMap<String, CachedCatalogEntry>>> = OnceLock::new();

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AtlasMapRegionMeta {
    hash: String,
    #[serde(default)]
    timestamp: i64,
    #[serde(default)]
    war_count: usize,
    #[serde(default)]
    quest_count: usize,
    #[serde(default)]
    bytes: usize,
    #[serde(default)]
    updated_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AtlasMapMetaFile {
    #[serde(default)]
    regions: BTreeMap<String, AtlasMapRegionMeta>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AtlasMapProgressEvent {
    pub region: String,
    pub phase: String,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub percent: Option<u8>,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AtlasMapCheckResult {
    pub ok: bool,
    pub region: String,
    pub has_update: bool,
    pub has_local_data: bool,
    pub current_hash: Option<String>,
    pub available_hash: Option<String>,
    pub remote_timestamp: Option<i64>,
    pub estimated_bytes: Option<u64>,
    pub war_count: usize,
    pub quest_count: usize,
    pub synced_regions: usize,
    pub total_regions: usize,
    pub pending_regions: Vec<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AtlasMapUpdateResult {
    pub ok: bool,
    pub updated: bool,
    pub region: String,
    pub hash: Option<String>,
    pub war_count: usize,
    pub quest_count: usize,
    pub bytes_written: usize,
    pub synced_regions: usize,
    pub total_regions: usize,
    pub updated_regions: Vec<String>,
    pub message: String,
}

// ============================================================================
// Hierarchical Quest Catalog DTOs (Frontend Quest Picker)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AtlasWarListItem {
    pub id: i64,
    pub parent_war_id: i64,
    pub category: String, // "main" | "chaldea_gate" | "grand_duel" | "event"
    pub sub_group: String, // "part1" | "part1_5" | "part2" | "ordeal_call" | "main_interlude" | ""
    pub name: String,
    pub long_name: String,
    pub jp_name: String,
    pub event_id: i64,
    pub spot_count: usize,
    pub quest_count: usize,
    pub free_quest_count: usize,
    pub available_in_region: bool,
    pub list_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AtlasQuestItem {
    pub id: i64,
    pub name: String,
    pub jp_name: String,
    #[serde(rename = "type")]
    pub quest_type: String,
    pub after_clear: String,
    pub consume: i64,
    pub consumes_storm_pod: bool,
    pub recommend_lv: String,
    pub phases: Vec<i64>,
    pub available_in_region: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AtlasSpotDetail {
    pub id: i64,
    pub map_id: i64,
    pub name: String,
    pub jp_name: String,
    pub blank_earth: bool,
    pub quests: Vec<AtlasQuestItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AtlasQuestWarsResponse {
    pub source: String, // "atlas" | "chaldea" | "empty"
    pub region: String,
    pub data_version: i64,
    pub wars: Vec<AtlasWarListItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AtlasQuestWarDetailResponse {
    pub source: String,
    pub region: String,
    pub war: Option<AtlasWarListItem>,
    pub spots: Vec<AtlasSpotDetail>,
    pub child_wars: Vec<AtlasWarListItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AtlasQuestSearchHit {
    pub category: String,
    pub sub_group: String,
    pub war_id: i64,
    pub war_name: String,
    pub spot_id: i64,
    pub spot_name: String,
    pub quest: AtlasQuestItem,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AtlasQuestSearchResponse {
    pub source: String,
    pub region: String,
    pub total: usize,
    pub results: Vec<AtlasQuestSearchHit>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AtlasQuestLookupEntry {
    pub id: i64,
    pub name: String,
    pub jp_name: String,
    pub war_id: i64,
    pub war_name: String,
    pub spot_id: i64,
    pub spot_name: String,
    pub phases: Vec<i64>,
    pub consume: i64,
    pub consumes_storm_pod: bool,
    pub recommend_lv: String,
    pub available_in_region: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AtlasQuestLookupResponse {
    pub source: String,
    pub region: String,
    pub data_version: i64,
    pub entries: Vec<AtlasQuestLookupEntry>,
}

pub(crate) fn atlas_map_root_dir() -> Result<PathBuf, String> {
    let data_dir = crate::commands::utils::get_app_data_dir()?;
    let root = data_dir.join("atlas-map-data");
    fs::create_dir_all(&root).map_err(|e| format!("Failed to create atlas-map-data dir: {e}"))?;
    Ok(root)
}

pub(crate) fn atlas_map_root_dir_readonly() -> Result<PathBuf, String> {
    let data_dir = crate::commands::utils::get_app_data_dir()?;
    Ok(data_dir.join("atlas-map-data"))
}

fn region_wars_path(root: &Path, region_lower: &str) -> PathBuf {
    root.join(format!("wars-{region_lower}.json"))
}

fn meta_path(root: &Path) -> PathBuf {
    root.join(META_FILENAME)
}

fn load_meta(root: &Path) -> AtlasMapMetaFile {
    let path = meta_path(root);
    let Ok(bytes) = fs::read(&path) else {
        return AtlasMapMetaFile::default();
    };
    serde_json::from_slice(&bytes).unwrap_or_default()
}

fn atomic_write_bytes(path: &Path, data: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create dir {}: {e}", parent.display()))?;
    }
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("tmp.{}.{seq}", std::process::id()));
    let mut file =
        fs::File::create(&tmp).map_err(|e| format!("Failed to create temp file {}: {e}", tmp.display()))?;
    file.write_all(data)
        .map_err(|e| format!("Failed to write temp file {}: {e}", tmp.display()))?;
    let _ = file.sync_all();
    drop(file);
    #[cfg(windows)]
    if path.exists() {
        let _ = fs::remove_file(path);
    }
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("Failed to rename {} -> {}: {e}", tmp.display(), path.display())
    })
}

fn save_region_meta(root: &Path, region_upper: &str, entry: AtlasMapRegionMeta) -> Result<(), String> {
    let _guard = META_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut meta = load_meta(root);
    meta.regions.insert(region_upper.to_string(), entry);
    let encoded =
        serde_json::to_vec_pretty(&meta).map_err(|e| format!("Failed to encode atlas meta: {e}"))?;
    atomic_write_bytes(&meta_path(root), &encoded)
}

fn invalidate_catalog_cache() {
    if let Some(cache) = CATALOG_CACHE.get() {
        if let Ok(mut guard) = cache.write() {
            guard.clear();
        }
    }
}

fn emit_progress(app: Option<&AppHandle>, event: AtlasMapProgressEvent) {
    if let Some(handle) = app {
        let _ = crate::commands::utils::emit_to_webview_if_ready(
            handle,
            ATLAS_MAP_DATA_PROGRESS_EVENT,
            event,
        );
    }
}

fn resolve_target_regions(region: Option<&str>) -> (Vec<(&'static str, &'static str)>, String) {
    match region.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        None | Some("") | Some("all") => (ALL_ATLAS_REGIONS.to_vec(), "ALL".to_string()),
        Some(other) => {
            let pair = normalize_atlas_region(Some(other));
            (vec![pair], pair.0.to_string())
        }
    }
}

#[derive(Debug, Deserialize)]
struct AtlasInfoRegionEntry {
    hash: String,
    #[serde(default)]
    timestamp: i64,
}

async fn fetch_all_region_info(
    client: &reqwest::Client,
    hosts: &[&str],
) -> Result<(BTreeMap<String, AtlasInfoRegionEntry>, String), String> {
    let mut last_err = String::from("No Atlas Academy host configured");
    for host in hosts {
        let base = host.trim_end_matches('/');
        let url = format!("{base}/info");
        match client
            .get(&url)
            .header(reqwest::header::ACCEPT, "application/json")
            .send()
            .await
        {
            Ok(resp) if resp.status().is_success() => {
                match resp.json::<BTreeMap<String, AtlasInfoRegionEntry>>().await {
                    Ok(map) if !map.is_empty() => {
                        return Ok((map, base.to_string()));
                    }
                    Ok(_) => {
                        last_err = format!("Empty /info payload from {url}");
                    }
                    Err(e) => {
                        last_err = format!("Invalid /info JSON from {url}: {e}");
                    }
                }
            }
            Ok(resp) => {
                last_err = format!("GET {url} returned HTTP {}", resp.status().as_u16());
            }
            Err(e) => {
                last_err = format!("GET {url} failed: {e}");
            }
        }
    }
    Err(last_err)
}

fn copy_if_present(dst: &mut Map<String, Value>, src: &Map<String, Value>, key: &str) {
    if let Some(v) = src.get(key) {
        if !v.is_null() {
            dst.insert(key.to_string(), v.clone());
        }
    }
}

/// Projects Atlas `nice_war.json` down to navigation-essential fields only, shrinking disk & parse
/// overhead by ~5x while preserving official names, `parentWarId`, `eventId`, `blankEarth`
/// coordinates, per-region `consumeItem`, `recommendLv`, `phases`, and open/close timestamps.
pub(crate) fn compact_atlas_wars(raw: &Value) -> Result<(Vec<u8>, usize, usize), String> {
    let wars = raw
        .as_array()
        .ok_or_else(|| "Atlas nice_war.json root must be a JSON array".to_string())?;

    let mut out_wars = Vec::with_capacity(wars.len());
    let mut total_quests = 0usize;

    for war_val in wars {
        let Some(war_obj) = war_val.as_object() else {
            continue;
        };
        if war_obj.get("id").and_then(Value::as_i64).is_none() {
            continue;
        }
        let mut slim_war = Map::new();
        for key in [
            "id",
            "name",
            "longName",
            "parentWarId",
            "parentBlankEarthSpotId",
            "eventId",
            "flags",
        ] {
            copy_if_present(&mut slim_war, war_obj, key);
        }

        let mut slim_spots = Vec::new();
        if let Some(spots) = war_obj.get("spots").and_then(Value::as_array) {
            for spot_val in spots {
                let Some(spot_obj) = spot_val.as_object() else {
                    continue;
                };
                let mut slim_spot = Map::new();
                for key in ["id", "mapId", "name", "x", "y", "blankEarth"] {
                    copy_if_present(&mut slim_spot, spot_obj, key);
                }

                let mut slim_quests = Vec::new();
                if let Some(quests) = spot_obj.get("quests").and_then(Value::as_array) {
                    for q_val in quests {
                        let Some(q_obj) = q_val.as_object() else {
                            continue;
                        };
                        if q_obj.get("id").and_then(Value::as_i64).is_none() {
                            continue;
                        }
                        let mut slim_q = Map::new();
                        for key in [
                            "id",
                            "name",
                            "type",
                            "afterClear",
                            "consume",
                            "recommendLv",
                            "phases",
                            "openedAt",
                            "closedAt",
                        ] {
                            copy_if_present(&mut slim_q, q_obj, key);
                        }
                        if let Some(ci) = q_obj.get("consumeItem").and_then(Value::as_array) {
                            if !ci.is_empty() {
                                slim_q.insert("consumeItem".to_string(), Value::Array(ci.clone()));
                            }
                        }
                        slim_quests.push(Value::Object(slim_q));
                        total_quests += 1;
                    }
                }
                slim_spot.insert("quests".to_string(), Value::Array(slim_quests));
                slim_spots.push(Value::Object(slim_spot));
            }
        }
        slim_war.insert("spots".to_string(), Value::Array(slim_spots));
        out_wars.push(Value::Object(slim_war));
    }

    let war_count = out_wars.len();
    let encoded = serde_json::to_vec(&Value::Array(out_wars))
        .map_err(|e| format!("Failed to serialize compact Atlas wars: {e}"))?;
    Ok((encoded, war_count, total_quests))
}

async fn download_nice_war_json(
    client: &reqwest::Client,
    hosts: &[&str],
    region_upper: &str,
    app: Option<&AppHandle>,
    base_pct: f64,
    span_pct: f64,
) -> Result<Value, String> {
    let mut last_err = String::from("No Atlas Academy host configured");
    for host in hosts {
        let base = host.trim_end_matches('/');
        let url = format!("{base}/export/{region_upper}/nice_war.json");
        let resp = match client
            .get(&url)
            .header(reqwest::header::ACCEPT_ENCODING, "gzip")
            .header(reqwest::header::ACCEPT, "application/json")
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => {
                last_err = format!("GET {url} failed: {e}");
                continue;
            }
        };

        if !resp.status().is_success() {
            last_err = format!("GET {url} returned HTTP {}", resp.status().as_u16());
            continue;
        }

        let is_gzip = resp
            .headers()
            .get(reqwest::header::CONTENT_ENCODING)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_ascii_lowercase().contains("gzip"))
            .unwrap_or(false);
        let content_len = resp.content_length().unwrap_or(0);
        let est_total = if content_len > 0 {
            content_len
        } else {
            DEFAULT_ESTIMATED_WIRE_BYTES_PER_REGION
        };

        let mut raw_wire = Vec::with_capacity(est_total.min(8 * 1024 * 1024) as usize);
        let mut resp = resp;
        let mut last_emitted_pct: u8 = base_pct.round().clamp(0.0, 99.0) as u8;
        let mut stream_err: Option<String> = None;

        emit_progress(
            app,
            AtlasMapProgressEvent {
                region: region_upper.to_string(),
                phase: "downloading".to_string(),
                downloaded_bytes: 0,
                total_bytes: est_total,
                percent: Some(last_emitted_pct),
                detail: format!("Atlas {region_upper}"),
            },
        );

        loop {
            match resp.chunk().await {
                Ok(Some(chunk)) => {
                    if raw_wire.len() + chunk.len() > MAX_DOWNLOAD_BYTES {
                        stream_err = Some(format!(
                            "Atlas nice_war.json exceeded {MAX_DOWNLOAD_BYTES} byte limit"
                        ));
                        break;
                    }
                    raw_wire.extend_from_slice(&chunk);
                    let dl = raw_wire.len() as u64;
                    let frac = (dl as f64 / est_total.max(1) as f64).clamp(0.0, 1.0);
                    let pct = (base_pct + frac * span_pct * 0.85)
                        .round()
                        .clamp(base_pct, 99.0) as u8;
                    if pct >= last_emitted_pct.saturating_add(3) {
                        last_emitted_pct = pct;
                        emit_progress(
                            app,
                            AtlasMapProgressEvent {
                                region: region_upper.to_string(),
                                phase: "downloading".to_string(),
                                downloaded_bytes: dl,
                                total_bytes: est_total,
                                percent: Some(pct),
                                detail: format!("Atlas {region_upper}"),
                            },
                        );
                    }
                }
                Ok(None) => break,
                Err(e) => {
                    stream_err = Some(format!("Stream error reading {url}: {e}"));
                    break;
                }
            }
        }

        if let Some(err) = stream_err {
            last_err = err;
            continue;
        }

        let decoded_bytes =
            if is_gzip || (raw_wire.len() >= 2 && raw_wire[0] == 0x1f && raw_wire[1] == 0x8b) {
                let mut decoder = GzDecoder::new(&raw_wire[..]);
                let mut out = Vec::new();
                if let Err(e) = decoder.read_to_end(&mut out) {
                    last_err = format!("Failed to gunzip {url}: {e}");
                    continue;
                }
                out
            } else {
                raw_wire
            };

        match serde_json::from_slice::<Value>(&decoded_bytes) {
            Ok(v) => return Ok(v),
            Err(e) => {
                last_err = format!("Invalid JSON in {url}: {e}");
                continue;
            }
        }
    }

    Err(last_err)
}

fn format_region_version_summary(
    targets: &[(&str, &str)],
    meta: &AtlasMapMetaFile,
    root: &Path,
) -> (usize, Option<String>, usize, usize) {
    let mut synced = 0usize;
    let mut jp_hash: Option<String> = None;
    let mut first_hash: Option<String> = None;
    let mut best_wars = 0usize;
    let mut best_quests = 0usize;

    for (upper, lower) in targets {
        if region_wars_path(root, lower).is_file() {
            if let Some(entry) = meta.regions.get(*upper) {
                synced += 1;
                if *upper == "JP" {
                    jp_hash = Some(entry.hash.clone());
                }
                if first_hash.is_none() {
                    first_hash = Some(entry.hash.clone());
                }
                if entry.war_count > best_wars {
                    best_wars = entry.war_count;
                    best_quests = entry.quest_count;
                }
            }
        }
    }

    let version = if targets.len() == 1 {
        first_hash
    } else if synced > 0 {
        let base = jp_hash.or(first_hash).unwrap_or_default();
        if base.is_empty() {
            Some(format!("{synced}/{}", targets.len()))
        } else {
            Some(format!("{synced}/{} · {base}", targets.len()))
        }
    } else {
        None
    };

    (synced, version, best_wars, best_quests)
}

pub(crate) async fn check_atlas_map_update_in_dir(
    root: &Path,
    region: Option<&str>,
    hosts_override: Option<&[&str]>,
) -> AtlasMapCheckResult {
    let (targets, region_label) = resolve_target_regions(region);
    let total_regions = targets.len();
    let meta = load_meta(root);
    let (synced_regions, current_hash, war_count, quest_count) =
        format_region_version_summary(&targets, &meta, root);
    let has_local_data = synced_regions == total_regions && total_regions > 0;

    let client = match build_http_client() {
        Ok(c) => c,
        Err(msg) => {
            return AtlasMapCheckResult {
                ok: false,
                region: region_label,
                has_update: false,
                has_local_data,
                current_hash,
                available_hash: None,
                remote_timestamp: None,
                estimated_bytes: None,
                war_count,
                quest_count,
                synced_regions,
                total_regions,
                pending_regions: Vec::new(),
                message: msg,
            };
        }
    };

    let settings = load_settings();
    let default_hosts = resolve_atlas_hosts(settings.atlas_api);
    let hosts: &[&str] = hosts_override.unwrap_or(&default_hosts);

    match fetch_all_region_info(&client, hosts).await {
        Ok((info_map, _host)) => {
            let mut pending_regions = Vec::new();
            let mut max_ts: i64 = 0;
            let mut remote_jp_hash: Option<String> = None;
            let mut first_remote_hash: Option<String> = None;

            for (upper, lower) in &targets {
                let Some(remote) = info_map.get(*upper) else {
                    continue;
                };
                let r_hash = remote.hash.trim();
                if r_hash.is_empty() {
                    continue;
                }
                if *upper == "JP" {
                    remote_jp_hash = Some(r_hash.to_string());
                }
                if first_remote_hash.is_none() {
                    first_remote_hash = Some(r_hash.to_string());
                }
                if remote.timestamp > max_ts {
                    max_ts = remote.timestamp;
                }
                let local_exists = region_wars_path(root, lower).is_file();
                let local_hash = meta.regions.get(*upper).map(|e| e.hash.as_str());
                if !local_exists || local_hash != Some(r_hash) {
                    pending_regions.push((*upper).to_string());
                }
            }

            let has_update = !pending_regions.is_empty();
            let available_hash = if total_regions == 1 {
                first_remote_hash
            } else {
                let base = remote_jp_hash.or(first_remote_hash).unwrap_or_default();
                if base.is_empty() {
                    Some(format!("{total_regions}/{total_regions}"))
                } else {
                    Some(format!("{total_regions}/{total_regions} · {base}"))
                }
            };
            let estimated_bytes = if has_update {
                Some(pending_regions.len() as u64 * DEFAULT_ESTIMATED_WIRE_BYTES_PER_REGION)
            } else {
                None
            };
            let message = if has_update {
                format!(
                    "Atlas map data update available ({} region(s): {})",
                    pending_regions.len(),
                    pending_regions.join(", ")
                )
            } else {
                format!("Atlas map data is up to date ({synced_regions}/{total_regions} regions)")
            };

            AtlasMapCheckResult {
                ok: true,
                region: region_label,
                has_update,
                has_local_data,
                current_hash,
                available_hash,
                remote_timestamp: if max_ts > 0 { Some(max_ts) } else { None },
                estimated_bytes,
                war_count,
                quest_count,
                synced_regions,
                total_regions,
                pending_regions,
                message,
            }
        }
        Err(err) => AtlasMapCheckResult {
            ok: false,
            region: region_label,
            has_update: false,
            has_local_data,
            current_hash,
            available_hash: None,
            remote_timestamp: None,
            estimated_bytes: None,
            war_count,
            quest_count,
            synced_regions,
            total_regions,
            pending_regions: Vec::new(),
            message: err,
        },
    }
}

pub(crate) async fn update_atlas_map_in_dir(
    root: &Path,
    region: Option<&str>,
    app: Option<&AppHandle>,
    hosts_override: Option<&[&str]>,
) -> AtlasMapUpdateResult {
    let (targets, region_label) = resolve_target_regions(region);
    let total_regions = targets.len();
    let client = match build_http_client() {
        Ok(c) => c,
        Err(msg) => {
            return AtlasMapUpdateResult {
                ok: false,
                updated: false,
                region: region_label,
                hash: None,
                war_count: 0,
                quest_count: 0,
                bytes_written: 0,
                synced_regions: 0,
                total_regions,
                updated_regions: Vec::new(),
                message: msg,
            };
        }
    };

    let settings = load_settings();
    let default_hosts = resolve_atlas_hosts(settings.atlas_api);
    let hosts: &[&str] = hosts_override.unwrap_or(&default_hosts);

    let (info_map, preferred_host) = match fetch_all_region_info(&client, hosts).await {
        Ok(v) => v,
        Err(err) => {
            return AtlasMapUpdateResult {
                ok: false,
                updated: false,
                region: region_label,
                hash: None,
                war_count: 0,
                quest_count: 0,
                bytes_written: 0,
                synced_regions: 0,
                total_regions,
                updated_regions: Vec::new(),
                message: err,
            };
        }
    };

    let mut ordered_hosts: Vec<String> = vec![preferred_host];
    for h in hosts {
        let trimmed = h.trim_end_matches('/').to_string();
        if !ordered_hosts.iter().any(|x| x == &trimmed) {
            ordered_hosts.push(trimmed);
        }
    }
    let ordered_refs: Vec<&str> = ordered_hosts.iter().map(String::as_str).collect();

    let meta = load_meta(root);
    let mut to_download: Vec<(&'static str, &'static str, String, i64)> = Vec::new();
    for (upper, lower) in &targets {
        let Some(remote) = info_map.get(*upper) else {
            continue;
        };
        let r_hash = remote.hash.trim();
        if r_hash.is_empty() {
            continue;
        }
        let local_exists = region_wars_path(root, lower).is_file();
        let local_hash = meta.regions.get(*upper).map(|e| e.hash.as_str());
        if !local_exists || local_hash != Some(r_hash) {
            to_download.push((*upper, *lower, r_hash.to_string(), remote.timestamp));
        }
    }

    if to_download.is_empty() {
        let (synced_regions, hash, war_count, quest_count) =
            format_region_version_summary(&targets, &meta, root);
        return AtlasMapUpdateResult {
            ok: true,
            updated: false,
            region: region_label,
            hash,
            war_count,
            quest_count,
            bytes_written: 0,
            synced_regions,
            total_regions,
            updated_regions: Vec::new(),
            message: format!("Atlas map data is already up to date ({synced_regions}/{total_regions})"),
        };
    }

    let mut updated_regions = Vec::new();
    let mut total_bytes_written = 0usize;
    let total_steps = to_download.len().max(1) as f64;
    let mut last_err: Option<String> = None;

    for (idx, (upper, lower, remote_hash, remote_ts)) in to_download.into_iter().enumerate() {
        let base_pct = (idx as f64 / total_steps) * 95.0;
        let span_pct = 95.0 / total_steps;

        let raw_json = match download_nice_war_json(
            &client,
            &ordered_refs,
            upper,
            app,
            base_pct,
            span_pct,
        )
        .await
        {
            Ok(v) => v,
            Err(err) => {
                last_err = Some(err);
                continue;
            }
        };

        let (compact_bytes, war_count, quest_count) = match compact_atlas_wars(&raw_json) {
            Ok(v) => v,
            Err(err) => {
                last_err = Some(err);
                continue;
            }
        };

        let wars_path = region_wars_path(root, lower);
        if let Err(err) = atomic_write_bytes(&wars_path, &compact_bytes) {
            last_err = Some(err);
            continue;
        }

        let bytes_written = compact_bytes.len();
        total_bytes_written += bytes_written;
        let meta_entry = AtlasMapRegionMeta {
            hash: remote_hash,
            timestamp: remote_ts,
            war_count,
            quest_count,
            bytes: bytes_written,
            updated_at: Utc::now().to_rfc3339(),
        };
        if let Err(err) = save_region_meta(root, upper, meta_entry) {
            last_err = Some(err);
            continue;
        }

        updated_regions.push(upper.to_string());
    }

    invalidate_catalog_cache();

    let final_meta = load_meta(root);
    let (synced_regions, hash, war_count, quest_count) =
        format_region_version_summary(&targets, &final_meta, root);

    if updated_regions.is_empty() {
        return AtlasMapUpdateResult {
            ok: false,
            updated: false,
            region: region_label,
            hash,
            war_count,
            quest_count,
            bytes_written: 0,
            synced_regions,
            total_regions,
            updated_regions,
            message: last_err.unwrap_or_else(|| "Failed to download Atlas map data".to_string()),
        };
    }

    emit_progress(
        app,
        AtlasMapProgressEvent {
            region: region_label.clone(),
            phase: "done".to_string(),
            downloaded_bytes: total_bytes_written as u64,
            total_bytes: total_bytes_written as u64,
            percent: Some(100),
            detail: format!("Atlas {synced_regions}/{total_regions}"),
        },
    );

    AtlasMapUpdateResult {
        ok: true,
        updated: true,
        region: region_label,
        hash,
        war_count,
        quest_count,
        bytes_written: total_bytes_written,
        synced_regions,
        total_regions,
        updated_regions: updated_regions.clone(),
        message: format!(
            "Updated Atlas map data ({synced_regions}/{total_regions} regions: {})",
            updated_regions.join(", ")
        ),
    }
}

// ============================================================================
// Hierarchical Quest Catalog (JP base + active region localization + Chaldea fallback)
// ============================================================================

#[derive(Debug, Clone)]
struct ParsedWar {
    id: i64,
    parent_war_id: i64,
    name: String,
    long_name: String,
    event_id: i64,
    flags: Vec<String>,
    spots: Vec<ParsedSpot>,
}

#[derive(Debug, Clone)]
struct ParsedSpot {
    id: i64,
    map_id: i64,
    name: String,
    blank_earth: bool,
    quests: Vec<ParsedQuest>,
}

#[derive(Debug, Clone)]
struct ParsedQuest {
    id: i64,
    name: String,
    quest_type: String,
    after_clear: String,
    consume: i64,
    consumes_storm_pod: bool,
    recommend_lv: String,
    phases: Vec<i64>,
}

#[derive(Debug, Clone)]
struct BuiltQuestCatalog {
    source: String,
    region: String,
    data_version: i64,
    wars: Vec<AtlasWarListItem>,
    war_by_id: HashMap<i64, usize>,
    spots_by_war: HashMap<i64, Vec<AtlasSpotDetail>>,
    child_wars_by_parent: HashMap<i64, Vec<i64>>,
    quest_lookup: HashMap<i64, AtlasQuestLookupEntry>,
    search_entries: Vec<AtlasQuestSearchHit>,
}

#[derive(Debug, Clone)]
struct CachedCatalogEntry {
    signature: String,
    catalog: BuiltQuestCatalog,
}

fn file_mtime_ms(path: &Path) -> u64 {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn parse_wars_json_array(arr: &[Value]) -> Vec<ParsedWar> {
    let mut out = Vec::with_capacity(arr.len());
    for w_val in arr {
        let Some(w) = w_val.as_object() else {
            continue;
        };
        let Some(id) = w.get("id").and_then(Value::as_i64) else {
            continue;
        };
        let name = w
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string();
        let long_name = w
            .get("longName")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string();
        let parent_war_id = w.get("parentWarId").and_then(Value::as_i64).unwrap_or(0);
        let event_id = w.get("eventId").and_then(Value::as_i64).unwrap_or(0);
        let flags = w
            .get("flags")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(String::from)
                    .collect()
            })
            .unwrap_or_default();

        let mut spots = Vec::new();
        if let Some(spot_arr) = w.get("spots").and_then(Value::as_array) {
            for s_val in spot_arr {
                let Some(s) = s_val.as_object() else {
                    continue;
                };
                let spot_id = s.get("id").and_then(Value::as_i64).unwrap_or(0);
                let map_id = s.get("mapId").and_then(Value::as_i64).unwrap_or(0);
                let spot_name = s
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .trim()
                    .to_string();
                let blank_earth = s
                    .get("blankEarth")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);

                let mut quests = Vec::new();
                if let Some(q_arr) = s.get("quests").and_then(Value::as_array) {
                    for q_val in q_arr {
                        let Some(q) = q_val.as_object() else {
                            continue;
                        };
                        let Some(q_id) = q.get("id").and_then(Value::as_i64) else {
                            continue;
                        };
                        let q_name = q
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .trim()
                            .to_string();
                        let quest_type = q
                            .get("type")
                            .and_then(Value::as_str)
                            .unwrap_or("main")
                            .to_string();
                        let after_clear = q
                            .get("afterClear")
                            .and_then(Value::as_str)
                            .unwrap_or("close")
                            .to_string();
                        let consume = q.get("consume").and_then(Value::as_i64).unwrap_or(0);
                        let consumes_storm_pod = q
                            .get("consumeItem")
                            .and_then(Value::as_array)
                            .map(|items| {
                                items.iter().any(|el| {
                                    el.get("itemId").and_then(Value::as_i64) == Some(49)
                                        && el.get("amount").and_then(Value::as_i64).unwrap_or(1) > 0
                                })
                            })
                            .unwrap_or(false);
                        let recommend_lv = match q.get("recommendLv") {
                            Some(Value::String(s)) => s.trim().to_string(),
                            Some(Value::Number(n)) => n.to_string(),
                            _ => String::new(),
                        };
                        let phases = q
                            .get("phases")
                            .and_then(Value::as_array)
                            .map(|arr| {
                                arr.iter()
                                    .filter_map(Value::as_i64)
                                    .filter(|p| *p > 0)
                                    .collect()
                            })
                            .unwrap_or_default();

                        quests.push(ParsedQuest {
                            id: q_id,
                            name: q_name,
                            quest_type,
                            after_clear,
                            consume,
                            consumes_storm_pod,
                            recommend_lv,
                            phases,
                        });
                    }
                }
                spots.push(ParsedSpot {
                    id: spot_id,
                    map_id,
                    name: spot_name,
                    blank_earth,
                    quests,
                });
            }
        }

        out.push(ParsedWar {
            id,
            parent_war_id,
            name,
            long_name,
            event_id,
            flags,
            spots,
        });
    }
    out
}

fn load_atlas_wars_file(path: &Path) -> Option<Vec<ParsedWar>> {
    let bytes = fs::read(path).ok()?;
    let val: Value = serde_json::from_slice(&bytes).ok()?;
    let arr = val.as_array()?;
    Some(parse_wars_json_array(arr))
}

fn load_chaldea_wars_and_mappings(
    chaldea_root: &Path,
) -> (Vec<ParsedWar>, HashMap<String, HashMap<String, HashMap<String, String>>>) {
    let raw_dir = if chaldea_root.join("raw").is_dir() {
        chaldea_root.join("raw")
    } else if chaldea_root.join("game").is_dir() {
        chaldea_root.join("game")
    } else {
        chaldea_root.to_path_buf()
    };

    let mut mappings: HashMap<String, HashMap<String, HashMap<String, String>>> = HashMap::new();
    let mut wars = Vec::new();
    let Ok(entries) = fs::read_dir(&raw_dir) else {
        return (wars, mappings);
    };

    let mut war_paths = Vec::new();
    let mut map_paths = Vec::new();
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        let name = p.file_name().and_then(|n| n.to_str()).unwrap_or_default();
        if name.starts_with("wars.") && name.ends_with(".json") {
            war_paths.push(p);
        } else if (name.starts_with("mappingData.") && name.ends_with(".json"))
            || name == "mappingPatch.json"
        {
            map_paths.push(p);
        }
    }
    war_paths.sort();
    map_paths.sort();

    for mp in map_paths {
        let Ok(bytes) = fs::read(&mp) else { continue };
        let Ok(Value::Object(top)) = serde_json::from_slice(&bytes) else {
            continue;
        };
        for (cat, cat_val) in top {
            let Some(cat_obj) = cat_val.as_object() else {
                continue;
            };
            let cat_map = mappings.entry(cat).or_default();
            for (jp_key, lang_val) in cat_obj {
                let Some(lang_obj) = lang_val.as_object() else {
                    continue;
                };
                let l_map = cat_map.entry(jp_key.clone()).or_default();
                for (lang, text_val) in lang_obj {
                    if let Some(t) = text_val.as_str() {
                        if !t.is_empty() {
                            l_map.insert(lang.clone(), t.to_string());
                        }
                    }
                }
            }
        }
    }

    for wp in war_paths {
        let Ok(bytes) = fs::read(&wp) else { continue };
        let Ok(Value::Array(arr)) = serde_json::from_slice(&bytes) else {
            continue;
        };
        wars.extend(parse_wars_json_array(&arr));
    }

    (wars, mappings)
}

fn translate_chaldea(
    mappings: &HashMap<String, HashMap<String, HashMap<String, String>>>,
    category: &str,
    jp: &str,
    region_upper: &str,
) -> Option<String> {
    if region_upper == "JP" || jp.is_empty() {
        return None;
    }
    let cat = mappings.get(category)?;
    let lang_map = cat.get(jp).or_else(|| cat.get(jp.trim()))?;
    lang_map
        .get(region_upper)
        .filter(|s| !s.trim().is_empty())
        .cloned()
}

fn classify_war(w: &ParsedWar) -> (&'static str, &'static str) {
    let combined = format!("{}\n{}", w.name, w.long_name);
    if w.id == 8395
        || w.parent_war_id == 8395
        || combined.contains("冠位戴冠戦")
        || combined.contains("冠位戴冠战")
        || combined.contains("冠位戴冠戰")
        || combined.contains("冠位名代戦")
        || combined.contains("Grand Duel")
    {
        return ("grand_duel", "");
    }
    if (100..=108).contains(&w.id) {
        return ("main", "part1");
    }
    if (201..=204).contains(&w.id) {
        return ("main", "part1_5");
    }
    if (300..=312).contains(&w.id) {
        return ("main", "part2");
    }
    if (400..=599).contains(&w.id) {
        return ("main", "ordeal_call");
    }
    if w.id == 1004 {
        return ("main", "main_interlude");
    }
    if matches!(w.id, 1000 | 1001 | 1002 | 1003 | 1006 | 1007) {
        return ("chaldea_gate", "");
    }
    if w.id < 1000 && w.flags.iter().any(|f| f == "mainScenario") {
        return ("main", "ordeal_call");
    }
    ("event", "")
}

fn clean_display_war_name(name: &str, long_name: &str, war_id: i64) -> String {
    let long_clean = long_name.replace('\n', " ").trim().to_string();
    let short_clean = name.replace('\n', " ").trim().to_string();
    if !long_clean.is_empty() && long_clean != "-" {
        return long_clean;
    }
    if !short_clean.is_empty() && short_clean != "-" {
        return short_clean;
    }
    format!("War #{war_id}")
}

fn build_quest_catalog_in_dirs(
    atlas_root: &Path,
    chaldea_root: Option<&Path>,
    region: Option<&str>,
) -> BuiltQuestCatalog {
    let (region_upper, region_lower) = normalize_atlas_region(region);
    let jp_path = region_wars_path(atlas_root, "jp");
    let reg_path = region_wars_path(atlas_root, region_lower);
    let meta = load_meta(atlas_root);

    let (base_wars, source, data_version, chaldea_mappings) = if let Some(jp_wars) =
        load_atlas_wars_file(&jp_path)
    {
        let ver = meta
            .regions
            .get(region_upper)
            .or_else(|| meta.regions.get("JP"))
            .map(|m| m.timestamp)
            .unwrap_or(1);
        // Optional lightweight Chaldea mappingData fallback ONLY for JP-ahead entries missing from region Atlas
        let mappings = if region_upper != "JP" {
            chaldea_root
                .map(|cr| load_chaldea_wars_and_mappings(cr).1)
                .unwrap_or_default()
        } else {
            HashMap::new()
        };
        (jp_wars, "atlas".to_string(), ver, mappings)
    } else if let Some(reg_wars) = load_atlas_wars_file(&reg_path) {
        let ver = meta
            .regions
            .get(region_upper)
            .map(|m| m.timestamp)
            .unwrap_or(1);
        (reg_wars, "atlas".to_string(), ver, HashMap::new())
    } else if let Some(cr) = chaldea_root {
        let (cwars, cmaps) = load_chaldea_wars_and_mappings(cr);
        let src = if cwars.is_empty() {
            "empty".to_string()
        } else {
            "chaldea".to_string()
        };
        (cwars, src, 1, cmaps)
    } else {
        (Vec::new(), "empty".to_string(), 0, HashMap::new())
    };

    // Build active-region overlay maps from Atlas `wars-<region>.json`
    let region_wars_opt = if region_upper == "JP" {
        None
    } else {
        load_atlas_wars_file(&reg_path)
    };
    let mut reg_war_by_id: HashMap<i64, ParsedWar> = HashMap::new();
    let mut reg_spot_by_id: HashMap<i64, ParsedSpot> = HashMap::new();
    let mut reg_quest_by_id: HashMap<i64, ParsedQuest> = HashMap::new();
    let mut reg_extra_wars: Vec<ParsedWar> = Vec::new();
    let base_war_ids: HashSet<i64> = base_wars.iter().map(|w| w.id).collect();

    if let Some(rwars) = region_wars_opt {
        for rw in rwars {
            if !base_war_ids.contains(&rw.id) {
                reg_extra_wars.push(rw.clone());
            }
            for sp in &rw.spots {
                for q in &sp.quests {
                    reg_quest_by_id.insert(q.id, q.clone());
                }
                reg_spot_by_id.insert(sp.id, sp.clone());
            }
            reg_war_by_id.insert(rw.id, rw);
        }
    }

    let has_region_overlay = region_upper != "JP" && !reg_war_by_id.is_empty();

    let mut all_source_wars = base_wars;
    all_source_wars.extend(reg_extra_wars);

    let mut wars_out = Vec::new();
    let mut spots_by_war: HashMap<i64, Vec<AtlasSpotDetail>> = HashMap::new();
    let mut child_wars_by_parent: HashMap<i64, Vec<i64>> = HashMap::new();
    let mut quest_lookup: HashMap<i64, AtlasQuestLookupEntry> = HashMap::new();
    let mut search_entries: Vec<AtlasQuestSearchHit> = Vec::new();

    for w in &all_source_wars {
        let reg_w = reg_war_by_id.get(&w.id);
        let available_in_region = if region_upper == "JP" || !has_region_overlay {
            true
        } else {
            reg_w.is_some()
        };

        let jp_display = clean_display_war_name(&w.name, &w.long_name, w.id);
        let localized_name = if let Some(rw) = reg_w {
            clean_display_war_name(&rw.name, &rw.long_name, w.id)
        } else if let Some(t_long) =
            translate_chaldea(&chaldea_mappings, "war_names", &w.long_name, region_upper)
        {
            clean_display_war_name("", &t_long, w.id)
        } else if let Some(t_short) =
            translate_chaldea(&chaldea_mappings, "war_names", &w.name, region_upper)
        {
            clean_display_war_name(&t_short, "", w.id)
        } else {
            jp_display.clone()
        };
        let localized_long = reg_w
            .map(|rw| rw.long_name.clone())
            .filter(|s| !s.is_empty())
            .or_else(|| {
                translate_chaldea(&chaldea_mappings, "war_names", &w.long_name, region_upper)
            })
            .unwrap_or_else(|| w.long_name.clone());

        let (category, sub_group) = classify_war(w);
        let is_grand_duel = category == "grand_duel";

        let mut built_spots = Vec::new();
        let mut total_quests = 0usize;
        let mut free_quests = 0usize;
        let mut seen_quest_ids = HashSet::new();

        for sp in &w.spots {
            let reg_sp = reg_spot_by_id.get(&sp.id);
            let spot_jp = sp.name.clone();
            let spot_name = if let Some(rsp) = reg_sp {
                if !rsp.name.is_empty() && rsp.name != "-" {
                    rsp.name.clone()
                } else {
                    spot_jp.clone()
                }
            } else if let Some(ts) =
                translate_chaldea(&chaldea_mappings, "spot_names", &sp.name, region_upper)
            {
                ts
            } else {
                spot_jp.clone()
            };

            let mut built_quests = Vec::new();
            for q in &sp.quests {
                if !seen_quest_ids.insert(q.id) {
                    continue;
                }
                let reg_q = reg_quest_by_id.get(&q.id);
                let q_available = if region_upper == "JP" || !has_region_overlay {
                    true
                } else {
                    reg_q.is_some()
                };
                let q_name = if let Some(rq) = reg_q {
                    if !rq.name.is_empty() {
                        rq.name.clone()
                    } else {
                        q.name.clone()
                    }
                } else if let Some(tq) =
                    translate_chaldea(&chaldea_mappings, "quest_names", &q.name, region_upper)
                {
                    tq
                } else {
                    q.name.clone()
                };

                let consume = reg_q.map(|rq| rq.consume).unwrap_or(q.consume);
                let consumes_storm_pod = reg_q
                    .map(|rq| rq.consumes_storm_pod)
                    .unwrap_or(q.consumes_storm_pod);
                let recommend_lv = reg_q
                    .map(|rq| rq.recommend_lv.clone())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| q.recommend_lv.clone());
                let phases = reg_q
                    .map(|rq| rq.phases.clone())
                    .filter(|p| !p.is_empty())
                    .unwrap_or_else(|| q.phases.clone());

                if q.quest_type == "free" {
                    free_quests += 1;
                }
                total_quests += 1;

                let q_item = AtlasQuestItem {
                    id: q.id,
                    name: if q_name.is_empty() {
                        format!("Quest #{}", q.id)
                    } else {
                        q_name
                    },
                    jp_name: q.name.clone(),
                    quest_type: q.quest_type.clone(),
                    after_clear: q.after_clear.clone(),
                    consume,
                    consumes_storm_pod,
                    recommend_lv: recommend_lv.clone(),
                    phases: phases.clone(),
                    available_in_region: q_available,
                };

                quest_lookup.insert(
                    q.id,
                    AtlasQuestLookupEntry {
                        id: q.id,
                        name: q_item.name.clone(),
                        jp_name: q_item.jp_name.clone(),
                        war_id: w.id,
                        war_name: localized_name.clone(),
                        spot_id: sp.id,
                        spot_name: spot_name.clone(),
                        phases,
                        consume,
                        consumes_storm_pod,
                        recommend_lv,
                        available_in_region: q_available,
                    },
                );

                search_entries.push(AtlasQuestSearchHit {
                    category: category.to_string(),
                    sub_group: sub_group.to_string(),
                    war_id: w.id,
                    war_name: localized_name.clone(),
                    spot_id: sp.id,
                    spot_name: spot_name.clone(),
                    quest: q_item.clone(),
                });

                built_quests.push(q_item);
            }

            if !built_quests.is_empty() {
                built_spots.push(AtlasSpotDetail {
                    id: sp.id,
                    map_id: sp.map_id,
                    name: spot_name,
                    jp_name: spot_jp,
                    blank_earth: reg_sp.map(|r| r.blank_earth).unwrap_or(sp.blank_earth),
                    quests: built_quests,
                });
            }
        }

        // Also include region-only extra quests belonging to this war (if any).
        if let Some(rw) = reg_w {
            for rsp in &rw.spots {
                let mut extra_qs = Vec::new();
                for rq in &rsp.quests {
                    if !seen_quest_ids.insert(rq.id) {
                        continue;
                    }
                    if rq.quest_type == "free" {
                        free_quests += 1;
                    }
                    total_quests += 1;
                    let q_item = AtlasQuestItem {
                        id: rq.id,
                        name: if rq.name.is_empty() {
                            format!("Quest #{}", rq.id)
                        } else {
                            rq.name.clone()
                        },
                        jp_name: rq.name.clone(),
                        quest_type: rq.quest_type.clone(),
                        after_clear: rq.after_clear.clone(),
                        consume: rq.consume,
                        consumes_storm_pod: rq.consumes_storm_pod,
                        recommend_lv: rq.recommend_lv.clone(),
                        phases: rq.phases.clone(),
                        available_in_region: true,
                    };
                    quest_lookup.insert(
                        rq.id,
                        AtlasQuestLookupEntry {
                            id: rq.id,
                            name: q_item.name.clone(),
                            jp_name: q_item.jp_name.clone(),
                            war_id: w.id,
                            war_name: localized_name.clone(),
                            spot_id: rsp.id,
                            spot_name: rsp.name.clone(),
                            phases: rq.phases.clone(),
                            consume: rq.consume,
                            consumes_storm_pod: rq.consumes_storm_pod,
                            recommend_lv: rq.recommend_lv.clone(),
                            available_in_region: true,
                        },
                    );
                    search_entries.push(AtlasQuestSearchHit {
                        category: category.to_string(),
                        sub_group: sub_group.to_string(),
                        war_id: w.id,
                        war_name: localized_name.clone(),
                        spot_id: rsp.id,
                        spot_name: rsp.name.clone(),
                        quest: q_item.clone(),
                    });
                    extra_qs.push(q_item);
                }
                if !extra_qs.is_empty() {
                    if let Some(existing) = built_spots.iter_mut().find(|s| s.id == rsp.id) {
                        existing.quests.extend(extra_qs);
                    } else {
                        built_spots.push(AtlasSpotDetail {
                            id: rsp.id,
                            map_id: rsp.map_id,
                            name: rsp.name.clone(),
                            jp_name: rsp.name.clone(),
                            blank_earth: rsp.blank_earth,
                            quests: extra_qs,
                        });
                    }
                }
            }
        }

        if w.parent_war_id > 0 {
            child_wars_by_parent
                .entry(w.parent_war_id)
                .or_default()
                .push(w.id);
        }

        let named_spots = built_spots
            .iter()
            .filter(|s| !s.name.is_empty() && s.name != "-")
            .count();
        let list_only = w.id == 1002 || is_grand_duel || named_spots == 0;

        spots_by_war.insert(w.id, built_spots);
        wars_out.push(AtlasWarListItem {
            id: w.id,
            parent_war_id: w.parent_war_id,
            category: category.to_string(),
            sub_group: sub_group.to_string(),
            name: localized_name,
            long_name: localized_long,
            jp_name: jp_display,
            event_id: w.event_id,
            spot_count: spots_by_war.get(&w.id).map(Vec::len).unwrap_or(0),
            quest_count: total_quests,
            free_quest_count: free_quests,
            available_in_region,
            list_only,
        });
    }

    // Drop empty container wars that have neither quests nor child wars.
    wars_out.retain(|w| {
        w.quest_count > 0 || child_wars_by_parent.get(&w.id).map(|c| !c.is_empty()).unwrap_or(false)
    });

    // Deterministic player-friendly ordering:
    // - main & chaldea_gate & grand_duel: ascending by ID (chronological story / class order)
    // - event: descending by ID (newest events first!)
    wars_out.sort_by(|a, b| {
        let cat_rank = |c: &str| match c {
            "main" => 0,
            "chaldea_gate" => 1,
            "grand_duel" => 2,
            _ => 3,
        };
        let ra = cat_rank(&a.category);
        let rb = cat_rank(&b.category);
        if ra != rb {
            return ra.cmp(&rb);
        }
        if a.category == "event" {
            b.id.cmp(&a.id)
        } else {
            a.id.cmp(&b.id)
        }
    });

    let mut war_by_id = HashMap::with_capacity(wars_out.len());
    for (idx, w) in wars_out.iter().enumerate() {
        war_by_id.insert(w.id, idx);
    }

    BuiltQuestCatalog {
        source,
        region: region_lower.to_string(),
        data_version,
        wars: wars_out,
        war_by_id,
        spots_by_war,
        child_wars_by_parent,
        quest_lookup,
        search_entries,
    }
}

fn get_or_build_catalog(
    atlas_root: &Path,
    chaldea_root: Option<&Path>,
    region: Option<&str>,
) -> BuiltQuestCatalog {
    let (_, region_lower) = normalize_atlas_region(region);
    let jp_mtime = file_mtime_ms(&region_wars_path(atlas_root, "jp"));
    let reg_mtime = file_mtime_ms(&region_wars_path(atlas_root, region_lower));
    let chaldea_mtime = chaldea_root
        .map(|cr| file_mtime_ms(&cr.join("raw").join("wars.1.json")))
        .unwrap_or(0);
    let cache_key = format!("{}::{}", atlas_root.display(), region_lower);
    let sig = format!("{jp_mtime}:{reg_mtime}:{chaldea_mtime}");

    let cache = CATALOG_CACHE.get_or_init(|| RwLock::new(HashMap::new()));
    if let Ok(guard) = cache.read() {
        if let Some(entry) = guard.get(&cache_key) {
            if entry.signature == sig {
                return entry.catalog.clone();
            }
        }
    }

    let built = build_quest_catalog_in_dirs(atlas_root, chaldea_root, region);
    if let Ok(mut guard) = cache.write() {
        guard.insert(
            cache_key,
            CachedCatalogEntry {
                signature: sig,
                catalog: built.clone(),
            },
        );
    }
    built
}

// ============================================================================
// Tauri Commands
// ============================================================================

#[tauri::command]
pub async fn fgaa_atlas_map_check_update(
    region: Option<String>,
) -> Result<AtlasMapCheckResult, String> {
    let root = tauri::async_runtime::spawn_blocking(atlas_map_root_dir)
        .await
        .map_err(|e| e.to_string())??;
    Ok(check_atlas_map_update_in_dir(&root, region.as_deref(), None).await)
}

#[tauri::command]
pub async fn fgaa_atlas_map_update(
    app: AppHandle,
    region: Option<String>,
) -> Result<AtlasMapUpdateResult, String> {
    let root = tauri::async_runtime::spawn_blocking(atlas_map_root_dir)
        .await
        .map_err(|e| e.to_string())??;
    Ok(update_atlas_map_in_dir(&root, region.as_deref(), Some(&app), None).await)
}

#[tauri::command]
pub async fn fgaa_atlas_quest_list_wars(
    region: Option<String>,
) -> Result<AtlasQuestWarsResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let atlas_root = atlas_map_root_dir_readonly()?;
        let chaldea_root = chaldea_root_dir_readonly().ok();
        let catalog = get_or_build_catalog(&atlas_root, chaldea_root.as_deref(), region.as_deref());
        Ok(AtlasQuestWarsResponse {
            source: catalog.source,
            region: catalog.region,
            data_version: catalog.data_version,
            wars: catalog.wars,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_atlas_quest_war_detail(
    war_id: i64,
    region: Option<String>,
) -> Result<AtlasQuestWarDetailResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let atlas_root = atlas_map_root_dir_readonly()?;
        let chaldea_root = chaldea_root_dir_readonly().ok();
        let catalog = get_or_build_catalog(&atlas_root, chaldea_root.as_deref(), region.as_deref());
        let war = catalog
            .war_by_id
            .get(&war_id)
            .and_then(|&idx| catalog.wars.get(idx))
            .cloned();
        let spots = catalog
            .spots_by_war
            .get(&war_id)
            .cloned()
            .unwrap_or_default();
        let child_wars = catalog
            .child_wars_by_parent
            .get(&war_id)
            .map(|ids| {
                ids.iter()
                    .filter_map(|cid| {
                        catalog
                            .war_by_id
                            .get(cid)
                            .and_then(|&idx| catalog.wars.get(idx))
                            .cloned()
                    })
                    .collect()
            })
            .unwrap_or_default();
        Ok(AtlasQuestWarDetailResponse {
            source: catalog.source,
            region: catalog.region,
            war,
            spots,
            child_wars,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_atlas_quest_search(
    query: String,
    region: Option<String>,
    category: Option<String>,
    free_only: Option<bool>,
    region_only: Option<bool>,
    limit: Option<usize>,
) -> Result<AtlasQuestSearchResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let atlas_root = atlas_map_root_dir_readonly()?;
        let chaldea_root = chaldea_root_dir_readonly().ok();
        let catalog = get_or_build_catalog(&atlas_root, chaldea_root.as_deref(), region.as_deref());
        let trimmed = query.trim().to_lowercase();
        let tokens: Vec<&str> = trimmed.split_whitespace().filter(|t| !t.is_empty()).collect();
        let cat_filter = category
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "all");
        let free_only = free_only.unwrap_or(false);
        let region_only = region_only.unwrap_or(false);
        let max_results = limit.unwrap_or(80).clamp(1, 200);

        let mut matched = Vec::new();
        let mut total = 0usize;
        for hit in &catalog.search_entries {
            if let Some(cf) = cat_filter {
                if hit.category != cf {
                    continue;
                }
            }
            if free_only && hit.quest.quest_type != "free" {
                continue;
            }
            if region_only && !hit.quest.available_in_region {
                continue;
            }
            if !tokens.is_empty() {
                let haystack = format!(
                    "{} {} {} {} {} {} {}",
                    hit.quest.id,
                    hit.quest.name,
                    hit.quest.jp_name,
                    hit.spot_name,
                    hit.war_name,
                    hit.war_id,
                    hit.quest.recommend_lv
                )
                .to_lowercase();
                if !tokens.iter().all(|tok| haystack.contains(tok)) {
                    continue;
                }
            }
            total += 1;
            if matched.len() < max_results {
                matched.push(hit.clone());
            }
        }

        Ok(AtlasQuestSearchResponse {
            source: catalog.source,
            region: catalog.region,
            total,
            results: matched,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_atlas_quest_lookup(
    ids: Vec<i64>,
    region: Option<String>,
) -> Result<AtlasQuestLookupResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let atlas_root = atlas_map_root_dir_readonly()?;
        let chaldea_root = chaldea_root_dir_readonly().ok();
        let catalog = get_or_build_catalog(&atlas_root, chaldea_root.as_deref(), region.as_deref());
        let mut entries = Vec::new();
        for id in ids {
            if let Some(item) = catalog.quest_lookup.get(&id) {
                entries.push(item.clone());
            }
        }
        Ok(AtlasQuestLookupResponse {
            source: catalog.source,
            region: catalog.region,
            data_version: catalog.data_version,
            entries,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::extract::Path as AxumPath;
    use axum::http::{header, StatusCode};
    use axum::response::IntoResponse;
    use axum::{routing::get, Router};
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use serde_json::json;
    use std::sync::Arc;
    use tokio::sync::Mutex as AsyncMutex;

    fn sample_jp_wars() -> Value {
        json!([
            {
                "id": 100,
                "name": "特異点F",
                "longName": "特異点F\n炎上汚染都市 冬木",
                "parentWarId": 0,
                "flags": ["mainScenario"],
                "spots": [{
                    "id": 10001, "mapId": 100, "name": "未確認座標X-A", "x": 678.0, "y": 400.0, "blankEarth": false,
                    "quests": [{
                        "id": 93000001, "name": "屋敷跡", "type": "free", "afterClear": "repeatLast",
                        "consume": 3, "recommendLv": "2", "phases": [1, 2, 3]
                    }]
                }]
            },
            {
                "id": 8396,
                "name": "冠位戴冠戦\nセイバー",
                "longName": "冠位戴冠戦\nセイバー",
                "parentWarId": 8395,
                "spots": [{
                    "id": 1050001, "mapId": 0, "name": "",
                    "quests": [{
                        "id": 94145402, "name": "冠位研鑽戦〔セイバー〕 Ⅱ", "type": "event",
                        "consume": 40, "consumeItem": [{"itemId": 49, "amount": 1}], "recommendLv": "100+", "phases": [1]
                    }]
                }]
            },
            {
                "id": 9999,
                "name": "JP先行イベント",
                "longName": "JP先行イベント",
                "eventId": 80999,
                "spots": [{
                    "id": 999901, "mapId": 9999, "name": "会場",
                    "quests": [{ "id": 94999901, "name": "先行フリー", "type": "free", "consume": 40, "phases": [1] }]
                }]
            }
        ])
    }

    fn sample_cn_wars() -> Value {
        json!([
            {
                "id": 100,
                "name": "特异点F",
                "longName": "特异点F\n燃烧污染都市 冬木",
                "parentWarId": 0,
                "flags": ["mainScenario"],
                "spots": [{
                    "id": 10001, "mapId": 100, "name": "未确认坐标Ｘ－Ａ", "x": 678.0, "y": 400.0, "blankEarth": false,
                    "quests": [{
                        "id": 93000001, "name": "宅邸残迹", "type": "free", "afterClear": "repeatLast",
                        "consume": 3, "recommendLv": "2", "phases": [1, 2, 3]
                    }]
                }]
            },
            {
                "id": 8396,
                "name": "冠位戴冠战\n剑士",
                "longName": "冠位戴冠战\n剑士",
                "parentWarId": 8395,
                "spots": [{
                    "id": 839601, "mapId": 8396, "name": "迦勒底之门",
                    "quests": [{
                        "id": 94145402, "name": "冠位钻研战〔剑士〕 Ⅱ", "type": "event",
                        "consume": 40, "consumeItem": [], "recommendLv": "100+", "phases": [1]
                    }]
                }]
            }
        ])
    }

    fn gzip_json(v: &Value) -> Vec<u8> {
        let bytes = serde_json::to_vec(v).unwrap();
        let mut gz = GzEncoder::new(Vec::new(), Compression::default());
        gz.write_all(&bytes).unwrap();
        gz.finish().unwrap()
    }

    #[tokio::test]
    async fn syncs_all_5_regions_incrementally_and_builds_jp_base_localized_hierarchy() {
        let hashes = Arc::new(AsyncMutex::new(BTreeMap::from([
            ("JP".to_string(), "jp1111".to_string()),
            ("CN".to_string(), "cn1111".to_string()),
            ("NA".to_string(), "na1111".to_string()),
            ("TW".to_string(), "tw1111".to_string()),
            ("KR".to_string(), "kr1111".to_string()),
        ])));
        let hashes_info = hashes.clone();
        let jp_gz = gzip_json(&sample_jp_wars());
        let cn_gz = gzip_json(&sample_cn_wars());

        let app = Router::new()
            .route(
                "/info",
                get(move || {
                    let h = hashes_info.clone();
                    async move {
                        let cur = h.lock().await;
                        let mut obj = Map::new();
                        for (k, v) in cur.iter() {
                            obj.insert(k.clone(), json!({ "hash": v, "timestamp": 1798500000 }));
                        }
                        (
                            StatusCode::OK,
                            [(header::CONTENT_TYPE, "application/json")],
                            Value::Object(obj).to_string(),
                        )
                    }
                }),
            )
            .route(
                "/export/:region/nice_war.json",
                get(move |AxumPath(reg): AxumPath<String>| {
                    let jp = jp_gz.clone();
                    let cn = cn_gz.clone();
                    async move {
                        let body = if reg == "CN" { cn } else { jp };
                        (
                            StatusCode::OK,
                            [
                                (header::CONTENT_TYPE, "application/json"),
                                (header::CONTENT_ENCODING, "gzip"),
                            ],
                            body,
                        )
                            .into_response()
                    }
                }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let base = format!("http://{addr}");
        let hosts = [base.as_str()];
        let dir = tempfile::tempdir().unwrap();

        // 1. Fresh check across ALL 5 regions -> 5 pending regions.
        let check1 = check_atlas_map_update_in_dir(dir.path(), None, Some(&hosts)).await;
        assert!(check1.ok);
        assert!(check1.has_update);
        assert_eq!(check1.total_regions, 5);
        assert_eq!(check1.pending_regions.len(), 5);

        // 2. Download all 5 regions -> all 5 files written.
        let upd1 = update_atlas_map_in_dir(dir.path(), None, None, Some(&hosts)).await;
        assert!(upd1.ok);
        assert!(upd1.updated);
        assert_eq!(upd1.synced_regions, 5);
        assert_eq!(upd1.updated_regions.len(), 5);

        // 3. Re-check -> up to date; bump CN hash only -> only 1 region pending & updated!
        let check2 = check_atlas_map_update_in_dir(dir.path(), None, Some(&hosts)).await;
        assert!(!check2.has_update);
        hashes.lock().await.insert("CN".to_string(), "cn2222".to_string());
        let check3 = check_atlas_map_update_in_dir(dir.path(), None, Some(&hosts)).await;
        assert!(check3.has_update);
        assert_eq!(check3.pending_regions, vec!["CN"]);
        let upd2 = update_atlas_map_in_dir(dir.path(), None, None, Some(&hosts)).await;
        assert_eq!(upd2.updated_regions, vec!["CN"]);

        // 4. Build JP-base + CN-localized hierarchy catalog:
        let cat = build_quest_catalog_in_dirs(dir.path(), None, Some("cn"));
        assert_eq!(cat.source, "atlas");
        assert_eq!(cat.wars.len(), 3);
        let w100 = &cat.wars[*cat.war_by_id.get(&100).unwrap()];
        assert_eq!(w100.category, "main");
        assert_eq!(w100.sub_group, "part1");
        assert!(w100.name.contains("燃烧污染都市"));
        assert!(w100.available_in_region);

        let w8396 = &cat.wars[*cat.war_by_id.get(&8396).unwrap()];
        assert_eq!(w8396.category, "grand_duel");
        assert!(w8396.list_only);
        let q_grand = cat.quest_lookup.get(&94145402).unwrap();
        assert_eq!(q_grand.name, "冠位钻研战〔剑士〕 Ⅱ");
        assert!(!q_grand.consumes_storm_pod); // CN overlay has empty consumeItem!

        // JP-ahead event still present from JP base with availableInRegion = false!
        let w9999 = &cat.wars[*cat.war_by_id.get(&9999).unwrap()];
        assert_eq!(w9999.category, "event");
        assert!(!w9999.available_in_region);
        assert_eq!(w9999.name, "JP先行イベント");
    }
}
