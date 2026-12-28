//! Tauri IPC commands for Quest Navigation Packs & Local Authoring (§6.3).

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use serde_json::Value;

use crate::commands::app_config::AppConfigState;
use crate::commands::MaaState;
use crate::ugc::github::read_global_mxu_proxy;

use super::authoring::{
    self, AuthoringCaptureFrameResult, AuthoringProjectRecord, AuthoringProjectSummary,
    SanitizedProjectExportResult, SanitizedProjectFrameView,
};
use super::catalog;
use super::kotlin_bridge::HostKotlinNavBackend;
use super::{
    nav_root_dir, CatalogPackSummary, NavPackInstallResult, NavPackPreviewResult,
    NavigationCatalogSnapshot, PackOriginRecord,
};

// ============================================================================
// Milestone 1: Unified Catalog & `.fgaanav` Pack Management Commands
// ============================================================================

#[tauri::command]
pub async fn nav_catalog_get() -> Result<NavigationCatalogSnapshot, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let root = nav_root_dir()?;
        catalog::get_or_init_catalog(&root, &HostKotlinNavBackend)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn nav_pack_list() -> Result<Vec<CatalogPackSummary>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let root = nav_root_dir()?;
        catalog::list_installed_packs(&root, &HostKotlinNavBackend)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn nav_pack_preview_file(file_path: String) -> Result<NavPackPreviewResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = nav_root_dir()?;
        catalog::preview_pack_file(&root, &HostKotlinNavBackend, &PathBuf::from(file_path))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn nav_pack_install_file(
    app: tauri::AppHandle,
    file_path: String,
    enable_after_install: Option<bool>,
) -> Result<NavPackInstallResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = nav_root_dir()?;
        let path = PathBuf::from(&file_path);
        let file_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("local.fgaanav")
            .to_string();
        let origin = PackOriginRecord {
            kind: "local_file".into(),
            r#ref: file_name,
            url: None,
            subscription_id: None,
        };
        catalog::install_pack_file(
            &root,
            &HostKotlinNavBackend,
            &path,
            origin,
            "community",
            enable_after_install.unwrap_or(true),
            Some(&app),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn nav_pack_set_enabled(
    app: tauri::AppHandle,
    pack_id: String,
    sha256: String,
    enabled: bool,
) -> Result<NavigationCatalogSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = nav_root_dir()?;
        catalog::set_pack_enabled(
            &root,
            &HostKotlinNavBackend,
            &pack_id,
            &sha256,
            enabled,
            Some(&app),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn nav_pack_remove(
    app: tauri::AppHandle,
    pack_id: String,
    sha256: String,
) -> Result<NavigationCatalogSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = nav_root_dir()?;
        catalog::remove_pack(&root, &HostKotlinNavBackend, &pack_id, &sha256, Some(&app))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn nav_pack_select_source(
    app: tauri::AppHandle,
    quest_key: String,
    pack_id: Option<String>,
) -> Result<NavigationCatalogSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = nav_root_dir()?;
        catalog::select_source_for_quest(
            &root,
            &HostKotlinNavBackend,
            &quest_key,
            pack_id.as_deref(),
            Some(&app),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn nav_pack_rollback(app: tauri::AppHandle) -> Result<NavigationCatalogSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = nav_root_dir()?;
        catalog::rollback_catalog(&root, Some(&app))
    })
    .await
    .map_err(|e| e.to_string())?
}

// ============================================================================
// Milestone 3: Authoring Project & Calibration Commands
// ============================================================================

#[tauri::command]
pub async fn nav_authoring_list_projects() -> Result<Vec<AuthoringProjectSummary>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let root = nav_root_dir()?;
        authoring::list_projects(&root)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn nav_authoring_create_project(
    name: String,
    region: String,
    quest_key: Option<String>,
) -> Result<AuthoringProjectRecord, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = nav_root_dir()?;
        authoring::create_project(&root, &name, &region, quest_key.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn nav_authoring_get_project(
    project_id: String,
) -> Result<AuthoringProjectRecord, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = nav_root_dir()?;
        authoring::get_project(&root, &project_id)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn nav_authoring_delete_project(project_id: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = nav_root_dir()?;
        authoring::delete_project(&root, &project_id)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn nav_authoring_seed(
    app_config: tauri::State<'_, Arc<AppConfigState>>,
    region: String,
    war_id: Option<i64>,
    event_id: Option<String>,
    quest_key: Option<String>,
    allow_atlas_online: Option<bool>,
) -> Result<Value, String> {
    let proxy = read_global_mxu_proxy(Some(&app_config));
    let external_candidates = if allow_atlas_online.unwrap_or(false) {
        authoring::fetch_optional_atlas_seed_candidates(
            &region,
            war_id,
            quest_key.as_deref(),
            proxy.as_deref(),
            None,
            false,
        )
        .await
    } else {
        Vec::new()
    };

    tauri::async_runtime::spawn_blocking(move || {
        let chaldea_dir = crate::chaldea_data::chaldea_root_dir().ok();
        authoring::run_authoring_seed(
            &HostKotlinNavBackend,
            &region,
            chaldea_dir.as_deref(),
            war_id,
            event_id.as_deref(),
            quest_key.as_deref(),
            external_candidates,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn nav_authoring_import_frames(
    project_id: String,
    file_paths: Vec<String>,
    scene_hints: Option<Value>,
) -> Result<AuthoringProjectRecord, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = nav_root_dir()?;
        let hint_map: Option<HashMap<String, String>> = match scene_hints {
            Some(Value::Array(arr)) => {
                let mut m = HashMap::new();
                for (path, hint) in file_paths.iter().zip(arr.iter()) {
                    if let Some(s) = hint.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                        m.insert(path.clone(), s.to_string());
                    }
                }
                Some(m)
            }
            Some(Value::Object(obj)) => {
                let mut m = HashMap::new();
                for (k, v) in obj {
                    if let Some(s) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                        m.insert(k, s.to_string());
                    }
                }
                Some(m)
            }
            _ => None,
        };
        let paths: Vec<PathBuf> = file_paths.into_iter().map(PathBuf::from).collect();
        authoring::import_local_frames(&root, &project_id, &paths, hint_map.as_ref())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn nav_authoring_capture_session_frame(
    maa_state: tauri::State<'_, Arc<MaaState>>,
    project_id: String,
    instance_id: String,
    scene_hint: Option<String>,
    authorized: bool,
) -> Result<AuthoringCaptureFrameResult, String> {
    let state = Arc::clone(maa_state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        let root = nav_root_dir()?;
        authoring::capture_readonly_session_frame(
            &root,
            &state,
            &project_id,
            &instance_id,
            scene_hint,
            authorized,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn nav_authoring_inspect_project_frame(
    project_id: String,
    frame_id: String,
) -> Result<SanitizedProjectFrameView, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = nav_root_dir()?;
        authoring::inspect_sanitized_project_frame(&root, &project_id, &frame_id)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn nav_authoring_calibrate(
    project_id: String,
    target: Value,
    frames: Option<Vec<Value>>,
    fit_map_geometry: Option<bool>,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = nav_root_dir()?;
        authoring::run_authoring_calibrate(
            &root,
            &HostKotlinNavBackend,
            &project_id,
            target,
            frames,
            fit_map_geometry.unwrap_or(false),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn nav_authoring_replay(
    project_id: String,
    quest_key: String,
    holdout_cases: Option<Vec<Value>>,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = nav_root_dir()?;
        authoring::run_authoring_replay(
            &root,
            &HostKotlinNavBackend,
            &project_id,
            &quest_key,
            holdout_cases,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn nav_authoring_export(
    project_id: String,
    selected_quest_keys: Vec<String>,
    pack_id: String,
    pack_version: String,
    display_name: String,
    author: Option<String>,
    allow_partial_starts: Option<bool>,
    strip_privacy_regions: Option<bool>,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = nav_root_dir()?;
        authoring::run_authoring_export(
            &root,
            &HostKotlinNavBackend,
            &project_id,
            selected_quest_keys,
            &pack_id,
            &pack_version,
            &display_name,
            author,
            allow_partial_starts.unwrap_or(true),
            strip_privacy_regions.unwrap_or(true),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn nav_authoring_export_sanitized_project(
    project_id: String,
    output_path: Option<String>,
) -> Result<SanitizedProjectExportResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = nav_root_dir()?;
        let out_pb = output_path.map(PathBuf::from);
        authoring::export_sanitized_project(&root, &project_id, out_pb.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}
