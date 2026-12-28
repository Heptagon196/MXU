//! Atomic local persistence for Phase 4 P4-1 Battle Stress Test reports.
//!
//! Stores reports under `<storage_root>/data/fgaa/stress-reports/<planId>/<inputFingerprint>.json`
//! reusing `fgaa_storage::{storage_root, atomic_write}` with strict path-segment sanitization.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::fgaa_storage;

const MAX_REPORT_BYTES: usize = 16 * 1024 * 1024;
const MAX_SEGMENT_LEN: usize = 128;

static STRESS_STORE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StressReportListItemDto {
    pub plan_id: String,
    pub fingerprint: String,
    pub created_at: String,
    pub profile: String,
    pub sim_pass_rate: f64,
    pub exec_safe_pass_rate: f64,
}

fn validate_segment<'a>(label: &str, value: &'a str) -> Result<&'a str, String> {
    if value.is_empty() || value.len() > MAX_SEGMENT_LEN {
        return Err(format!("STRESS_STORE_INVALID_{label}: invalid length"));
    }
    if value == "." || value == ".." || value.contains("..") {
        return Err(format!("STRESS_STORE_INVALID_{label}: path traversal rejected"));
    }
    if !value
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
    {
        return Err(format!(
            "STRESS_STORE_INVALID_{label}: unsupported characters"
        ));
    }
    Ok(value)
}

fn plan_dir_in(root: &Path, plan_id: &str) -> Result<PathBuf, String> {
    let safe_plan = validate_segment("PLAN_ID", plan_id)?;
    Ok(root
        .join("data")
        .join("fgaa")
        .join("stress-reports")
        .join(safe_plan))
}

fn report_path_in(root: &Path, plan_id: &str, fingerprint: &str) -> Result<PathBuf, String> {
    let safe_fp = validate_segment("FINGERPRINT", fingerprint)?;
    Ok(plan_dir_in(root, plan_id)?.join(format!("{safe_fp}.json")))
}

fn save_report_to(
    root: &Path,
    plan_id: &str,
    fingerprint: &str,
    payload: &str,
) -> Result<(), String> {
    if payload.len() > MAX_REPORT_BYTES {
        return Err("STRESS_STORE_TOO_LARGE: report exceeds 16 MiB".to_owned());
    }
    let parsed: Value = serde_json::from_str(payload)
        .map_err(|e| format!("STRESS_STORE_INVALID_JSON: {e}"))?;
    if !parsed.is_object() {
        return Err("STRESS_STORE_INVALID_JSON: root must be object".to_owned());
    }
    let target = report_path_in(root, plan_id, fingerprint)?;
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("STRESS_STORE_MKDIR_ERROR: {e}"))?;
    }
    fgaa_storage::atomic_write(&target, payload)
}

fn load_report_from(
    root: &Path,
    plan_id: &str,
    fingerprint: &str,
) -> Result<Option<String>, String> {
    let target = report_path_in(root, plan_id, fingerprint)?;
    match fs::metadata(&target) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("STRESS_STORE_STAT_ERROR: {e}")),
        Ok(meta) if meta.len() as usize > MAX_REPORT_BYTES => {
            return Err("STRESS_STORE_TOO_LARGE: report exceeds 16 MiB".to_owned());
        }
        Ok(_) => {}
    }
    let raw =
        fs::read_to_string(&target).map_err(|e| format!("STRESS_STORE_READ_ERROR: {e}"))?;
    Ok(Some(raw))
}

fn list_reports_in(root: &Path, plan_id: &str) -> Result<Vec<StressReportListItemDto>, String> {
    let dir = plan_dir_in(root, plan_id)?;
    if !dir.exists() {
        return Ok(Vec::new());
    }
    let entries = fs::read_dir(&dir).map_err(|e| format!("STRESS_STORE_READ_DIR_ERROR: {e}"))?;
    let mut items = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        let Ok(meta) = fs::metadata(&path) else {
            continue;
        };
        if meta.len() as usize > MAX_REPORT_BYTES {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let fp = val
            .get("fingerprint")
            .and_then(|f| f.get("fingerprint"))
            .and_then(|v| v.as_str())
            .or_else(|| path.file_stem().and_then(|s| s.to_str()))
            .unwrap_or_default()
            .to_owned();
        items.push(StressReportListItemDto {
            plan_id: val
                .get("planId")
                .and_then(|v| v.as_str())
                .unwrap_or(plan_id)
                .to_owned(),
            fingerprint: fp,
            created_at: val
                .get("createdAt")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_owned(),
            profile: val
                .get("profile")
                .and_then(|v| v.as_str())
                .unwrap_or("fast")
                .to_owned(),
            sim_pass_rate: val
                .get("simPassRate")
                .and_then(|v| v.as_f64())
                .unwrap_or(0.0),
            exec_safe_pass_rate: val
                .get("execSafePassRate")
                .and_then(|v| v.as_f64())
                .unwrap_or(0.0),
        });
    }
    items.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    Ok(items)
}

fn delete_report_from(root: &Path, plan_id: &str, fingerprint: &str) -> Result<bool, String> {
    let target = report_path_in(root, plan_id, fingerprint)?;
    if target.exists() {
        fs::remove_file(&target).map_err(|e| format!("STRESS_STORE_DELETE_ERROR: {e}"))?;
        return Ok(true);
    }
    Ok(false)
}

#[tauri::command]
pub async fn fgaa_stress_report_save(
    plan_id: String,
    input_fingerprint: String,
    payload: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = fgaa_storage::storage_root()?;
        let _guard = STRESS_STORE_LOCK.lock().map_err(|e| e.to_string())?;
        save_report_to(&root, &plan_id, &input_fingerprint, &payload)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_stress_report_load(
    plan_id: String,
    input_fingerprint: String,
) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = fgaa_storage::storage_root()?;
        let _guard = STRESS_STORE_LOCK.lock().map_err(|e| e.to_string())?;
        load_report_from(&root, &plan_id, &input_fingerprint)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_stress_report_list(
    plan_id: String,
) -> Result<Vec<StressReportListItemDto>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = fgaa_storage::storage_root()?;
        let _guard = STRESS_STORE_LOCK.lock().map_err(|e| e.to_string())?;
        list_reports_in(&root, &plan_id)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_stress_report_delete(
    plan_id: String,
    input_fingerprint: String,
) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = fgaa_storage::storage_root()?;
        let _guard = STRESS_STORE_LOCK.lock().map_err(|e| e.to_string())?;
        delete_report_from(&root, &plan_id, &input_fingerprint)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn save_load_list_delete_and_reject_traversal() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();

        let payload = r#"{"schemaVersion":1,"planId":"plan-medusa","createdAt":"2026-12-26T00:00:00Z","profile":"exhaustive","simPassRate":1.0,"execSafePassRate":1.0,"fingerprint":{"fingerprint":"abcdef0123456789"}}"#;
        save_report_to(root, "plan-medusa", "abcdef0123456789", payload).unwrap();

        let loaded = load_report_from(root, "plan-medusa", "abcdef0123456789").unwrap();
        assert_eq!(loaded.as_deref(), Some(payload));

        let listed = list_reports_in(root, "plan-medusa").unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].fingerprint, "abcdef0123456789");
        assert_eq!(listed[0].profile, "exhaustive");

        assert!(save_report_to(root, "../escape", "abc", payload).is_err());
        assert!(save_report_to(root, "plan-medusa", "a/b", payload).is_err());
        assert!(save_report_to(root, "plan-medusa", "a\\b", payload).is_err());
        assert!(save_report_to(root, "plan-medusa", "a\0b", payload).is_err());

        assert!(delete_report_from(root, "plan-medusa", "abcdef0123456789").unwrap());
        assert_eq!(
            load_report_from(root, "plan-medusa", "abcdef0123456789").unwrap(),
            None
        );
    }
}
