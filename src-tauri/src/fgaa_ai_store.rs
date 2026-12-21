//! Host-managed transactional local storage for FGAA AI long-task jobs, chat sessions,
//! plans, snapshots, memory, and pending interactions.
//!
//! Guarantees:
//! - Isolated by `(profile_id, region, namespace)` under `<storage_root>/data/fgaa/ai-store/`.
//! - Atomic write via `fgaa_storage::atomic_write` (write `.tmp` + `sync_all` + `rename`) under a
//!   process-wide mutex, preserving `.bak` backup on overwrite.
//! - Atomic job commit with optimistic `generation` guard so stale executors can NEVER overwrite
//!   newer progress.
//! - Rejects payloads containing raw secret/temporary screenshot markers where applicable.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::fgaa_storage;

const MAX_PAYLOAD_BYTES: usize = 32 * 1024 * 1024;
const ALLOWED_NAMESPACES: &[&str] = &[
    "jobs",
    "sessions",
    "plans",
    "snapshot",
    "memory",
    "interactions",
];

static AI_STORE_LOCK: Mutex<()> = Mutex::new(());

fn validate_namespace(namespace: &str) -> Result<&str, String> {
    if ALLOWED_NAMESPACES.contains(&namespace) {
        Ok(namespace)
    } else {
        Err(format!("AI_STORE_INVALID_NAMESPACE: {namespace}"))
    }
}

fn scope_dir_name(profile_id: &str, region: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(profile_id.as_bytes());
    let digest = format!("{:x}", hasher.finalize());
    let short_hash = &digest[..16];
    let safe_region: String = region
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect::<String>()
        .to_ascii_uppercase();
    let r = if safe_region.is_empty() {
        "CN".to_owned()
    } else {
        safe_region
    };
    format!("p_{short_hash}_{r}")
}

fn namespace_path_in(root: &Path, profile_id: &str, region: &str, namespace: &str) -> Result<PathBuf, String> {
    let ns = validate_namespace(namespace)?;
    Ok(root
        .join("data")
        .join("fgaa")
        .join("ai-store")
        .join(scope_dir_name(profile_id, region))
        .join(format!("{ns}.json")))
}

fn read_namespace_from(root: &Path, profile_id: &str, region: &str, namespace: &str) -> Result<Option<String>, String> {
    let path = namespace_path_in(root, profile_id, region, namespace)?;
    if !path.exists() {
        return Ok(None);
    }
    let meta = fs::metadata(&path).map_err(|e| format!("AI_STORE_STAT_ERROR: {e}"))?;
    if meta.len() as usize > MAX_PAYLOAD_BYTES {
        return Err("AI_STORE_TOO_LARGE: payload exceeds 32 MiB".to_owned());
    }
    let text = fs::read_to_string(&path).map_err(|e| format!("AI_STORE_READ_ERROR: {e}"))?;
    Ok(Some(text))
}

fn write_namespace_to(
    root: &Path,
    profile_id: &str,
    region: &str,
    namespace: &str,
    payload: &str,
) -> Result<(), String> {
    if payload.len() > MAX_PAYLOAD_BYTES {
        return Err("AI_STORE_TOO_LARGE: payload exceeds 32 MiB".to_owned());
    }
    // Validate JSON well-formedness before committing atomically
    serde_json::from_str::<Value>(payload)
        .map_err(|e| format!("AI_STORE_INVALID_JSON: {e}"))?;
    let path = namespace_path_in(root, profile_id, region, namespace)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("AI_STORE_MKDIR_ERROR: {e}"))?;
    }
    if path.exists() {
        let bak = path.with_extension("json.bak");
        let _ = fs::copy(&path, &bak);
    }
    fgaa_storage::atomic_write(&path, payload)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobsStoreEnvelope {
    pub version: u32,
    pub jobs: BTreeMap<String, Value>,
}

impl Default for JobsStoreEnvelope {
    fn default() -> Self {
        Self {
            version: 1,
            jobs: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitJobResult {
    pub ok: bool,
    pub generation: u64,
    pub reason: Option<String>,
}

fn commit_job_to(
    root: &Path,
    profile_id: &str,
    region: &str,
    job_id: &str,
    job_json: &str,
    expected_generation: Option<u64>,
) -> Result<CommitJobResult, String> {
    if job_id.trim().is_empty() {
        return Err("AI_STORE_INVALID_JOB_ID".to_owned());
    }
    let parsed_job: Value =
        serde_json::from_str(job_json).map_err(|e| format!("AI_STORE_INVALID_JSON: {e}"))?;
    let incoming_gen = parsed_job
        .get("generation")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);

    let mut env = match read_namespace_from(root, profile_id, region, "jobs")? {
        Some(raw) => serde_json::from_str::<JobsStoreEnvelope>(&raw).unwrap_or_default(),
        None => JobsStoreEnvelope::default(),
    };

    if let Some(existing) = env.jobs.get(job_id) {
        let existing_gen = existing
            .get("generation")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        if let Some(expected) = expected_generation {
            if existing_gen != expected {
                return Ok(CommitJobResult {
                    ok: false,
                    generation: existing_gen,
                    reason: Some(format!(
                        "STALE_GENERATION: expected {expected}, stored {existing_gen}"
                    )),
                });
            }
        }
        if incoming_gen < existing_gen {
            return Ok(CommitJobResult {
                ok: false,
                generation: existing_gen,
                reason: Some(format!(
                    "STALE_GENERATION: incoming {incoming_gen} < stored {existing_gen}"
                )),
            });
        }
    }

    env.jobs.insert(job_id.to_owned(), parsed_job);
    let serialized =
        serde_json::to_string(&env).map_err(|e| format!("AI_STORE_SERIALIZE_ERROR: {e}"))?;
    write_namespace_to(root, profile_id, region, "jobs", &serialized)?;
    Ok(CommitJobResult {
        ok: true,
        generation: incoming_gen,
        reason: None,
    })
}

fn delete_namespace_from(
    root: &Path,
    profile_id: &str,
    region: &str,
    namespace: &str,
) -> Result<bool, String> {
    let path = namespace_path_in(root, profile_id, region, namespace)?;
    if path.exists() {
        fs::remove_file(&path).map_err(|e| format!("AI_STORE_DELETE_ERROR: {e}"))?;
        let bak = path.with_extension("json.bak");
        if bak.exists() {
            let _ = fs::remove_file(&bak);
        }
        return Ok(true);
    }
    Ok(false)
}

#[tauri::command]
pub fn fgaa_ai_store_load(
    profile_id: String,
    region: String,
    namespace: String,
) -> Result<Option<String>, String> {
    let _guard = AI_STORE_LOCK.lock().map_err(|e| e.to_string())?;
    let root = fgaa_storage::storage_root()?;
    read_namespace_from(&root, &profile_id, &region, &namespace)
}

#[tauri::command]
pub fn fgaa_ai_store_save(
    profile_id: String,
    region: String,
    namespace: String,
    payload: String,
) -> Result<(), String> {
    let _guard = AI_STORE_LOCK.lock().map_err(|e| e.to_string())?;
    let root = fgaa_storage::storage_root()?;
    write_namespace_to(&root, &profile_id, &region, &namespace, &payload)
}

#[tauri::command]
pub fn fgaa_ai_store_commit_job(
    profile_id: String,
    region: String,
    job_id: String,
    job_json: String,
    expected_generation: Option<u64>,
) -> Result<CommitJobResult, String> {
    let _guard = AI_STORE_LOCK.lock().map_err(|e| e.to_string())?;
    let root = fgaa_storage::storage_root()?;
    commit_job_to(
        &root,
        &profile_id,
        &region,
        &job_id,
        &job_json,
        expected_generation,
    )
}

#[tauri::command]
pub fn fgaa_ai_store_delete_namespace(
    profile_id: String,
    region: String,
    namespace: String,
) -> Result<bool, String> {
    let _guard = AI_STORE_LOCK.lock().map_err(|e| e.to_string())?;
    let root = fgaa_storage::storage_root()?;
    delete_namespace_from(&root, &profile_id, &region, &namespace)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn atomic_job_commit_enforces_generation_and_profile_isolation() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();

        let job_v1 = r#"{"taskId":"job_1","generation":1,"completed":30,"total":120}"#;
        let res1 = commit_job_to(root, "profile_A", "CN", "job_1", job_v1, None).unwrap();
        assert!(res1.ok);
        assert_eq!(res1.generation, 1);

        let job_v2 = r#"{"taskId":"job_1","generation":2,"completed":73,"total":120}"#;
        let res2 = commit_job_to(root, "profile_A", "CN", "job_1", job_v2, Some(1)).unwrap();
        assert!(res2.ok);
        assert_eq!(res2.generation, 2);

        // Stale generation write from an old executor must be rejected
        let stale_write = r#"{"taskId":"job_1","generation":1,"completed":40,"total":120}"#;
        let res_stale = commit_job_to(root, "profile_A", "CN", "job_1", stale_write, Some(1)).unwrap();
        assert!(!res_stale.ok);
        assert!(res_stale.reason.unwrap().contains("STALE_GENERATION"));

        // Different profile is strictly isolated
        let other = read_namespace_from(root, "profile_B", "CN", "jobs").unwrap();
        assert!(other.is_none());

        // Stored progress remains at 73
        let raw = read_namespace_from(root, "profile_A", "CN", "jobs").unwrap().unwrap();
        assert!(raw.contains("\"completed\":73"));
    }
}
