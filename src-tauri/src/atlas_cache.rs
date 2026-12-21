//! On-demand Atlas Academy API disk cache (`<data_dir>/chaldea-data/atlas-cache/`).
//!
//! Reuses `chaldea_data.rs` mirror settings (`ChaldeaSettings.atlas_api`), HTTP client
//! configuration, and data root directory. Provides atomic writes on cache miss and
//! explicit `resource_offline_missing:<kind>:<id>` errors when offline and uncached.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::Value;

use crate::chaldea_data::{
    self, build_http_client, chaldea_root_dir, fetch_bytes_gzip_pub, load_settings, ATLAS_API_CN,
    ATLAS_API_GLOBAL,
};

static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

pub const SUPPORTED_RESOURCE_KINDS: &[&str] = &[
    "svt",
    "ce",
    "skill",
    "td",
    "func",
    "ai",
    "commonRelease",
    "questPhase",
];

/// Normalizes a region code for Atlas API URLs (uppercase) and disk cache directories (lowercase).
pub(crate) fn normalize_atlas_region(region: Option<&str>) -> (&'static str, &'static str) {
    match region.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("cn") | Some("zh") | Some("zh-cn") => ("CN", "cn"),
        Some("na") | Some("en") | Some("en-us") => ("NA", "na"),
        Some("tw") | Some("zh-tw") => ("TW", "tw"),
        Some("kr") | Some("ko") | Some("ko-kr") => ("KR", "kr"),
        _ => ("JP", "jp"),
    }
}

/// Resolves ordered Atlas API mirror base URLs according to `ChaldeaSettings.atlas_api`.
pub(crate) fn resolve_atlas_hosts(use_cn_mirror: bool) -> Vec<&'static str> {
    if use_cn_mirror {
        vec![ATLAS_API_CN, ATLAS_API_GLOBAL]
    } else {
        vec![ATLAS_API_GLOBAL]
    }
}

fn sanitize_cache_segment(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("invalid_cache_key: empty identifier".to_string());
    }
    if trimmed.contains("..") || trimmed.contains('\\') {
        return Err(format!("invalid_cache_key: unsafe sequence in '{trimmed}'"));
    }
    let sanitized: String = trimmed
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else if c == ':' || c == '/' {
                '_'
            } else {
                '_'
            }
        })
        .collect();
    if sanitized.is_empty() || sanitized.len() > 128 {
        return Err(format!("invalid_cache_key: invalid length for '{trimmed}'"));
    }
    Ok(sanitized)
}

fn sanitize_enemy_hash(enemy_hash: Option<&str>) -> Option<String> {
    let raw = enemy_hash?.trim();
    if raw.is_empty() {
        return None;
    }
    let cleaned: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

pub(crate) fn atlas_cache_dir(root: &Path) -> PathBuf {
    root.join("atlas-cache")
}

pub(crate) fn quest_phase_cache_path(
    root: &Path,
    region_lower: &str,
    quest_id: i64,
    phase: i64,
    enemy_hash: Option<&str>,
) -> PathBuf {
    let hash_part = sanitize_enemy_hash(enemy_hash).unwrap_or_else(|| "default".to_string());
    atlas_cache_dir(root)
        .join(region_lower)
        .join("quest")
        .join(format!("{quest_id}_{phase}_{hash_part}.json"))
}

pub(crate) fn resource_cache_path(
    root: &Path,
    region_lower: &str,
    kind: &str,
    id_str: &str,
) -> Result<PathBuf, String> {
    let safe_id = sanitize_cache_segment(id_str)?;
    Ok(atlas_cache_dir(root)
        .join(region_lower)
        .join(kind)
        .join(format!("{safe_id}.json")))
}

pub(crate) fn atomic_write_bytes(path: &Path, data: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create cache dir {}: {e}", parent.display()))?;
    }
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("cache.json");
    let tmp_path = path.with_file_name(format!(".{file_name}.tmp.{pid}.{seq}"));
    {
        let mut f = fs::File::create(&tmp_path)
            .map_err(|e| format!("Failed to create temp file {}: {e}", tmp_path.display()))?;
        f.write_all(data)
            .map_err(|e| format!("Failed to write temp file {}: {e}", tmp_path.display()))?;
        f.sync_all()
            .map_err(|e| format!("Failed to sync temp file {}: {e}", tmp_path.display()))?;
    }
    if let Err(err) = fs::rename(&tmp_path, path) {
        // On Windows, rename over an existing target can fail if concurrently held; remove & retry.
        if path.exists() {
            let _ = fs::remove_file(path);
            fs::rename(&tmp_path, path).map_err(|e2| {
                let _ = fs::remove_file(&tmp_path);
                format!(
                    "Failed to atomically move {} -> {}: {err} / {e2}",
                    tmp_path.display(),
                    path.display()
                )
            })?;
        } else {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!(
                "Failed to atomically move {} -> {}: {err}",
                tmp_path.display(),
                path.display()
            ));
        }
    }
    Ok(())
}

fn read_cached_json(path: &Path) -> Option<Value> {
    if !path.exists() {
        return None;
    }
    let raw = fs::read(path).ok()?;
    serde_json::from_slice::<Value>(&raw).ok()
}

fn validate_atlas_payload(kind: &str, val: &Value) -> Result<(), String> {
    match kind {
        "commonRelease" => {
            if val.is_array() || val.is_object() {
                Ok(())
            } else {
                Err(format!("Invalid Atlas payload for {kind}: expected array or object"))
            }
        }
        _ => {
            if val.is_object() {
                Ok(())
            } else {
                Err(format!("Invalid Atlas payload for {kind}: expected JSON object"))
            }
        }
    }
}

async fn fetch_json_from_hosts(
    hosts: &[&str],
    relative_path: &str,
    kind: &str,
) -> Result<(Value, Vec<u8>), String> {
    if hosts.is_empty() {
        return Err("offline_mode_no_hosts".to_string());
    }
    let client = build_http_client()?;
    let mut last_err = String::from("no Atlas hosts available");
    for host in hosts {
        let base = host.trim_end_matches('/');
        let url = format!("{base}{relative_path}");
        match fetch_bytes_gzip_pub(&client, &url).await {
            Ok(bytes) => match serde_json::from_slice::<Value>(&bytes) {
                Ok(val) => {
                    if let Err(v_err) = validate_atlas_payload(kind, &val) {
                        last_err = format!("{url}: {v_err}");
                        continue;
                    }
                    return Ok((val, bytes));
                }
                Err(e) => {
                    last_err = format!("JSON parse failed for {url}: {e}");
                }
            },
            Err(e) => {
                last_err = e;
            }
        }
    }
    Err(last_err)
}

/// Core testable implementation of `chaldea_fetch_quest_phase`.
pub(crate) async fn fetch_quest_phase_with_root(
    root: &Path,
    region: Option<&str>,
    quest_id: i64,
    phase: i64,
    enemy_hash: Option<&str>,
    force_refresh: bool,
    hosts_override: Option<&[&str]>,
) -> Result<Value, String> {
    if quest_id <= 0 || phase <= 0 {
        return Err(format!(
            "Invalid quest phase reference: questId={quest_id}, phase={phase}"
        ));
    }
    let (region_upper, region_lower) = normalize_atlas_region(region);
    let clean_hash = sanitize_enemy_hash(enemy_hash);
    let cache_path =
        quest_phase_cache_path(root, region_lower, quest_id, phase, clean_hash.as_deref());

    if !force_refresh {
        if let Some(cached) = read_cached_json(&cache_path) {
            return Ok(cached);
        }
    }

    let settings = load_settings();
    let default_hosts = resolve_atlas_hosts(settings.atlas_api);
    let hosts: &[&str] = hosts_override.unwrap_or(&default_hosts);

    let mut rel_path = format!("/nice/{region_upper}/quest/{quest_id}/{phase}");
    if let Some(ref h) = clean_hash {
        rel_path.push_str(&format!("?hash={}", urlencoding::encode(h)));
    }

    match fetch_json_from_hosts(hosts, &rel_path, "questPhase").await {
        Ok((val, _raw_bytes)) => {
            let pretty = serde_json::to_vec(&val)
                .map_err(|e| format!("Failed to serialize questPhase: {e}"))?;
            atomic_write_bytes(&cache_path, &pretty)?;
            Ok(val)
        }
        Err(err) => {
            // If force_refresh failed offline, fall back to existing disk cache if present.
            if let Some(cached) = read_cached_json(&cache_path) {
                return Ok(cached);
            }
            let id_label = match clean_hash {
                Some(h) => format!("{quest_id}_{phase}_{h}"),
                None => format!("{quest_id}_{phase}"),
            };
            Err(format!("resource_offline_missing:questPhase:{id_label}: {err}"))
        }
    }
}

pub(crate) async fn fetch_quest_phase_impl(
    region: Option<&str>,
    quest_id: i64,
    phase: i64,
    enemy_hash: Option<&str>,
    force_refresh: bool,
) -> Result<Value, String> {
    let root = chaldea_root_dir()?;
    fetch_quest_phase_with_root(
        &root,
        region,
        quest_id,
        phase,
        enemy_hash,
        force_refresh,
        None,
    )
    .await
}

fn value_id_to_string(id: &Value) -> Result<String, String> {
    match id {
        Value::Number(n) => Ok(n.to_string()),
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                Err("Resource id cannot be empty".to_string())
            } else {
                Ok(t.to_string())
            }
        }
        _ => Err("Resource id must be a number or string".to_string()),
    }
}

fn parse_ai_id(id_str: &str, ai_type_override: Option<&str>) -> Result<(String, i64), String> {
    let trimmed = id_str.trim();
    if let Some((prefix, rest)) = trimmed.split_once(':').or_else(|| trimmed.split_once('/')) {
        let ai_t = match prefix.trim().to_ascii_lowercase().as_str() {
            "field" => "field".to_string(),
            "svt" | "servant" => "svt".to_string(),
            other => return Err(format!("Unsupported ai type '{other}'")),
        };
        let num = rest
            .trim()
            .parse::<i64>()
            .map_err(|_| format!("Invalid numeric ai id in '{trimmed}'"))?;
        return Ok((ai_t, num));
    }
    let num = trimmed
        .parse::<i64>()
        .map_err(|_| format!("Invalid numeric ai id '{trimmed}'"))?;
    let ai_t = match ai_type_override
        .map(|s| s.trim().to_ascii_lowercase())
        .as_deref()
    {
        Some("field") => "field".to_string(),
        _ => "svt".to_string(),
    };
    Ok((ai_t, num))
}

fn parse_quest_phase_id(
    id_str: &str,
    phase_override: Option<i64>,
    enemy_hash_override: Option<&str>,
) -> Result<(i64, i64, Option<String>), String> {
    if let Ok(qid) = id_str.trim().parse::<i64>() {
        let phase = phase_override.unwrap_or(1);
        return Ok((qid, phase, enemy_hash_override.map(|s| s.to_string())));
    }
    let normalized = id_str.trim().replace('/', "_").replace(':', "_");
    let parts: Vec<&str> = normalized.split('_').collect();
    if parts.len() >= 2 {
        let qid = parts[0]
            .parse::<i64>()
            .map_err(|_| format!("Invalid questPhase id '{id_str}'"))?;
        let ph = phase_override.unwrap_or_else(|| parts[1].parse::<i64>().unwrap_or(1));
        let hash = enemy_hash_override
            .map(|s| s.to_string())
            .or_else(|| parts.get(2).map(|s| (*s).to_string()).filter(|s| s != "default"));
        return Ok((qid, ph, hash));
    }
    Err(format!("Invalid questPhase id '{id_str}'"))
}

/// Core testable implementation of `chaldea_fetch_atlas_resource`.
pub(crate) async fn fetch_atlas_resource_with_root(
    root: &Path,
    region: Option<&str>,
    kind: &str,
    id: &Value,
    phase: Option<i64>,
    enemy_hash: Option<&str>,
    ai_type: Option<&str>,
    svt_id: Option<i64>,
    force_refresh: bool,
    hosts_override: Option<&[&str]>,
) -> Result<Value, String> {
    let kind_trimmed = kind.trim();
    if !SUPPORTED_RESOURCE_KINDS.contains(&kind_trimmed) {
        return Err(format!(
            "Unsupported Atlas resource kind '{kind_trimmed}' (supported: {})",
            SUPPORTED_RESOURCE_KINDS.join(", ")
        ));
    }

    let id_str = value_id_to_string(id)?;
    if kind_trimmed == "questPhase" {
        let (qid, ph, h) = parse_quest_phase_id(&id_str, phase, enemy_hash)?;
        return fetch_quest_phase_with_root(
            root,
            region,
            qid,
            ph,
            h.as_deref(),
            force_refresh,
            hosts_override,
        )
        .await;
    }

    let (region_upper, region_lower) = normalize_atlas_region(region);
    let cache_id_key = if kind_trimmed == "ai" {
        let (ai_t, num) = parse_ai_id(&id_str, ai_type)?;
        format!("{ai_t}_{num}")
    } else if kind_trimmed == "td" {
        if let Some(sid) = svt_id.filter(|&v| v > 0) {
            format!("{id_str}_svt{sid}")
        } else {
            id_str.clone()
        }
    } else {
        id_str.clone()
    };

    let cache_path = resource_cache_path(root, region_lower, kind_trimmed, &cache_id_key)?;
    if !force_refresh {
        if let Some(cached) = read_cached_json(&cache_path) {
            return Ok(cached);
        }
    }

    let rel_path = match kind_trimmed {
        "svt" => {
            let num = id_str
                .parse::<i64>()
                .map_err(|_| format!("Invalid svt id '{id_str}'"))?;
            format!("/nice/{region_upper}/servant/{num}?lore=true")
        }
        "ce" => {
            let num = id_str
                .parse::<i64>()
                .map_err(|_| format!("Invalid ce id '{id_str}'"))?;
            format!("/nice/{region_upper}/equip/{num}?lore=true")
        }
        "skill" => {
            let num = id_str
                .parse::<i64>()
                .map_err(|_| format!("Invalid skill id '{id_str}'"))?;
            format!("/nice/{region_upper}/skill/{num}")
        }
        "td" => {
            let num = id_str
                .parse::<i64>()
                .map_err(|_| format!("Invalid td id '{id_str}'"))?;
            match svt_id.filter(|&v| v > 0) {
                Some(sid) => format!("/nice/{region_upper}/NP/{num}?svtId={sid}"),
                None => format!("/nice/{region_upper}/NP/{num}"),
            }
        }
        "func" => {
            let num = id_str
                .parse::<i64>()
                .map_err(|_| format!("Invalid func id '{id_str}'"))?;
            format!("/nice/{region_upper}/function/{num}")
        }
        "ai" => {
            let (ai_t, num) = parse_ai_id(&id_str, ai_type)?;
            format!("/nice/{region_upper}/ai/{ai_t}/{num}")
        }
        "commonRelease" => {
            let num = id_str
                .parse::<i64>()
                .map_err(|_| format!("Invalid commonRelease id '{id_str}'"))?;
            format!("/nice/{region_upper}/common-release/{num}")
        }
        _ => unreachable!(),
    };

    let settings = chaldea_data::load_settings();
    let default_hosts = resolve_atlas_hosts(settings.atlas_api);
    let hosts: &[&str] = hosts_override.unwrap_or(&default_hosts);

    match fetch_json_from_hosts(hosts, &rel_path, kind_trimmed).await {
        Ok((val, _)) => {
            let bytes = serde_json::to_vec(&val)
                .map_err(|e| format!("Failed to serialize Atlas resource: {e}"))?;
            atomic_write_bytes(&cache_path, &bytes)?;
            Ok(val)
        }
        Err(err) => {
            if let Some(cached) = read_cached_json(&cache_path) {
                return Ok(cached);
            }
            Err(format!("resource_offline_missing:{kind_trimmed}:{id_str}: {err}"))
        }
    }
}

#[tauri::command(rename_all = "camelCase")]
pub async fn chaldea_fetch_quest_phase(
    region: Option<String>,
    quest_id: i64,
    phase: i64,
    enemy_hash: Option<String>,
    force_refresh: Option<bool>,
) -> Result<Value, String> {
    fetch_quest_phase_impl(
        region.as_deref(),
        quest_id,
        phase,
        enemy_hash.as_deref(),
        force_refresh.unwrap_or(false),
    )
    .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn chaldea_fetch_atlas_resource(
    region: Option<String>,
    kind: String,
    id: Value,
    phase: Option<i64>,
    enemy_hash: Option<String>,
    ai_type: Option<String>,
    svt_id: Option<i64>,
    force_refresh: Option<bool>,
) -> Result<Value, String> {
    let root = chaldea_root_dir()?;
    fetch_atlas_resource_with_root(
        &root,
        region.as_deref(),
        &kind,
        &id,
        phase,
        enemy_hash.as_deref(),
        ai_type.as_deref(),
        svt_id,
        force_refresh.unwrap_or(false),
        None,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::TempDir;

    #[test]
    fn resolves_atlas_mirrors_from_settings() {
        let cn_hosts = resolve_atlas_hosts(true);
        assert_eq!(cn_hosts, vec![ATLAS_API_CN, ATLAS_API_GLOBAL]);

        let global_hosts = resolve_atlas_hosts(false);
        assert_eq!(global_hosts, vec![ATLAS_API_GLOBAL]);
    }

    #[tokio::test]
    async fn offline_quest_phase_cache_hit_and_miss() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path();

        // 1. Offline + uncached -> must return resource_offline_missing:questPhase:...
        let miss = fetch_quest_phase_with_root(
            root,
            Some("JP"),
            93000001,
            3,
            Some("abc123"),
            false,
            Some(&[]),
        )
        .await;
        let err = miss.expect_err("offline uncached quest should fail");
        assert!(
            err.contains("resource_offline_missing:questPhase:93000001_3_abc123"),
            "unexpected error: {err}"
        );

        // 2. Populate disk cache via atomic write -> offline hit succeeds
        let cache_file = quest_phase_cache_path(root, "jp", 93000001, 3, Some("abc123"));
        let sample = json!({
            "id": 93000001,
            "phase": 3,
            "enemyHash": "abc123",
            "stages": [{"wave": 1, "enemies": []}]
        });
        atomic_write_bytes(&cache_file, &serde_json::to_vec(&sample).unwrap()).unwrap();

        let hit = fetch_quest_phase_with_root(
            root,
            Some("JP"),
            93000001,
            3,
            Some("abc123"),
            false,
            Some(&[]),
        )
        .await
        .expect("offline cached quest should succeed");
        assert_eq!(hit["id"], 93000001);
        assert_eq!(hit["phase"], 3);
        assert_eq!(hit["enemyHash"], "abc123");

        // Ensure no leftover .tmp files exist in quest cache dir
        let quest_dir = cache_file.parent().unwrap();
        for entry in fs::read_dir(quest_dir).unwrap().flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            assert!(!name.contains(".tmp."), "leftover tmp file: {name}");
        }
    }

    #[tokio::test]
    async fn offline_atlas_resource_reports_exact_missing_code_and_reads_cache() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path();

        // Uncached AI resource offline -> resource_offline_missing:ai:...
        let miss_ai = fetch_atlas_resource_with_root(
            root,
            Some("JP"),
            "ai",
            &json!("svt:500123"),
            None,
            None,
            None,
            None,
            false,
            Some(&[]),
        )
        .await;
        let err = miss_ai.expect_err("offline missing ai should fail");
        assert!(
            err.contains("resource_offline_missing:ai:svt:500123"),
            "unexpected error: {err}"
        );

        // Cache hit for commonRelease & ai
        let ai_path = resource_cache_path(root, "jp", "ai", "svt_500123").unwrap();
        atomic_write_bytes(&ai_path, br#"{"id":500123,"acts":[]}"#).unwrap();
        let cached_ai = fetch_atlas_resource_with_root(
            root,
            Some("JP"),
            "ai",
            &json!("svt:500123"),
            None,
            None,
            None,
            None,
            false,
            Some(&[]),
        )
        .await
        .expect("cached ai should hit offline");
        assert_eq!(cached_ai["id"], 500123);

        // Unsupported kind rejected
        let bad = fetch_atlas_resource_with_root(
            root,
            Some("JP"),
            "unknownKind",
            &json!(1),
            None,
            None,
            None,
            None,
            false,
            Some(&[]),
        )
        .await;
        assert!(bad.is_err());
    }
}
