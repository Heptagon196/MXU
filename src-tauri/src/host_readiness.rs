//! Phased native host readiness state published to the frontend via query + event.
//! Distinguishes IPC availability, data paths, config load, and Maa component load,
//! tagged with a monotonic startup generation so late signals from prior lifecycles are ignored.

use serde::Serialize;
use std::sync::{OnceLock, RwLock};
use tauri::AppHandle;

pub const HOST_READINESS_EVENT: &str = "fgaa-host-readiness";

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostReadinessSnapshot {
    pub generation: u64,
    pub ipc_ready: bool,
    pub paths_ready: bool,
    pub config_ready: bool,
    /// One of: "not_loaded", "loading", "ready", "missing", "error"
    pub maa_state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub maa_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data_dir: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paths_error: Option<String>,
}

impl Default for HostReadinessSnapshot {
    fn default() -> Self {
        Self {
            generation: 0,
            ipc_ready: true,
            paths_ready: false,
            config_ready: false,
            maa_state: "not_loaded".to_string(),
            maa_error: None,
            data_dir: None,
            paths_error: None,
        }
    }
}

static STATE: OnceLock<RwLock<HostReadinessSnapshot>> = OnceLock::new();

fn store() -> &'static RwLock<HostReadinessSnapshot> {
    STATE.get_or_init(|| RwLock::new(HostReadinessSnapshot::default()))
}

fn emit_snapshot(app: Option<&AppHandle>, snapshot: &HostReadinessSnapshot) {
    if let Some(handle) = app {
        let _ = crate::commands::utils::emit_to_webview_if_ready(
            handle,
            HOST_READINESS_EVENT,
            snapshot.clone(),
        );
    }
}

/// Start a new host lifecycle generation (process start or Android Activity recreate).
/// Preserves `maa_state == "ready"` across Android Activity recreation when Maa stays loaded in-process.
pub fn begin_generation(generation: u64, preserve_loaded_maa: bool) -> HostReadinessSnapshot {
    let mut guard = store().write().unwrap_or_else(|e| e.into_inner());
    let keep_maa = preserve_loaded_maa && guard.maa_state == "ready";
    let keep_paths = preserve_loaded_maa && guard.paths_ready;
    let keep_config = preserve_loaded_maa && guard.config_ready;
    let prev_data_dir = if keep_paths {
        guard.data_dir.clone()
    } else {
        None
    };
    *guard = HostReadinessSnapshot {
        generation,
        ipc_ready: true,
        paths_ready: keep_paths,
        config_ready: keep_config,
        maa_state: if keep_maa {
            "ready".to_string()
        } else {
            "not_loaded".to_string()
        },
        maa_error: None,
        data_dir: prev_data_dir,
        paths_error: None,
    };
    guard.clone()
}

pub fn mark_paths_ready(app: Option<&AppHandle>, data_dir: Option<String>) {
    let snapshot = {
        let mut guard = store().write().unwrap_or_else(|e| e.into_inner());
        guard.paths_ready = true;
        guard.paths_error = None;
        if data_dir.is_some() {
            guard.data_dir = data_dir;
        }
        guard.clone()
    };
    emit_snapshot(app, &snapshot);
}

pub fn mark_paths_error(app: Option<&AppHandle>, error: String) {
    let snapshot = {
        let mut guard = store().write().unwrap_or_else(|e| e.into_inner());
        guard.paths_ready = false;
        guard.paths_error = Some(error);
        guard.clone()
    };
    emit_snapshot(app, &snapshot);
}

pub fn mark_config_ready(app: Option<&AppHandle>) {
    let snapshot = {
        let mut guard = store().write().unwrap_or_else(|e| e.into_inner());
        guard.config_ready = true;
        guard.clone()
    };
    emit_snapshot(app, &snapshot);
}

pub fn set_maa_state(app: Option<&AppHandle>, state: &str, error: Option<String>) {
    let snapshot = {
        let mut guard = store().write().unwrap_or_else(|e| e.into_inner());
        guard.maa_state = state.to_string();
        guard.maa_error = error;
        guard.clone()
    };
    emit_snapshot(app, &snapshot);
}

pub fn snapshot() -> HostReadinessSnapshot {
    store().read().unwrap_or_else(|e| e.into_inner()).clone()
}

#[tauri::command]
pub fn get_host_readiness() -> HostReadinessSnapshot {
    crate::startup_metrics::mark_once_per_generation("first_ipc_get_host_readiness", None);
    snapshot()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transitions_readiness_and_preserves_loaded_maa_on_recreate() {
        let s1 = begin_generation(1, false);
        assert_eq!(s1.generation, 1);
        assert!(s1.ipc_ready);
        assert!(!s1.paths_ready);
        assert_eq!(s1.maa_state, "not_loaded");

        mark_paths_ready(None, Some("/tmp/fgaa".into()));
        mark_config_ready(None);
        set_maa_state(None, "loading", None);
        set_maa_state(None, "ready", None);

        let s2 = snapshot();
        assert!(s2.paths_ready);
        assert!(s2.config_ready);
        assert_eq!(s2.maa_state, "ready");
        assert_eq!(s2.data_dir.as_deref(), Some("/tmp/fgaa"));

        let s3 = begin_generation(2, true);
        assert_eq!(s3.generation, 2);
        assert!(s3.paths_ready);
        assert!(s3.config_ready);
        assert_eq!(s3.maa_state, "ready");

        let s4 = begin_generation(3, false);
        assert_eq!(s4.generation, 3);
        assert!(!s4.paths_ready);
        assert_eq!(s4.maa_state, "not_loaded");
    }
}
