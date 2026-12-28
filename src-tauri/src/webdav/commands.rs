//! Tauri IPC command handlers for WebDAV synchronization.

use crate::fgaa_storage::storage_root;
use crate::webdav::protocol;
use crate::webdav::{
    WebDavBackupSnapshotMeta, WebDavBackupSnapshotResult, WebDavCommitResult, WebDavConfigView,
    WebDavConnectionTestResult, WebDavCreateRecoveryPointInput, WebDavDownloadedBackupSnapshot,
    WebDavInitOrJoinSpaceInput, WebDavInitOrJoinSpaceResult, WebDavPullStagingInput,
    WebDavPullStagingResult, WebDavPutAndCommitInput, WebDavRecoveryPointMeta,
    WebDavRemoteManifestResult, WebDavRestoreRecoveryPointResult, WebDavSaveConfigInput,
    WebDavSyncStatusEvent, WebDavTestConnectionInput, WebDavUnbindInput, WebDavUnbindResult,
    WebDavUploadBackupSnapshotInput, WEBDAV_SYNC_EVENT,
};

async fn resolve_root() -> Result<std::path::PathBuf, String> {
    tokio::task::spawn_blocking(storage_root)
        .await
        .map_err(|e| e.to_string())?
}

fn emit_status(app: &tauri::AppHandle, phase: &str, detail: Option<String>, space_id: Option<String>) {
    let evt = WebDavSyncStatusEvent {
        phase: phase.to_string(),
        detail,
        space_id,
        timestamp: chrono::Utc::now().to_rfc3339(),
    };
    let _ = crate::commands::utils::emit_to_webview_if_ready(app, WEBDAV_SYNC_EVENT, evt);
}

#[tauri::command]
pub async fn webdav_get_config() -> Result<WebDavConfigView, String> {
    tokio::task::spawn_blocking(|| {
        let root = storage_root()?;
        protocol::get_config_view(&root)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn webdav_save_config(input: WebDavSaveConfigInput) -> Result<WebDavConfigView, String> {
    tokio::task::spawn_blocking(move || {
        let root = storage_root()?;
        protocol::save_config_from_input(&root, input)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn webdav_test_connection(
    input: Option<WebDavTestConnectionInput>,
) -> Result<WebDavConnectionTestResult, String> {
    let root = resolve_root().await?;
    Ok(protocol::execute_test_connection(&root, input).await)
}

#[tauri::command]
pub async fn webdav_init_or_join_space(
    app: tauri::AppHandle,
    input: WebDavInitOrJoinSpaceInput,
) -> Result<WebDavInitOrJoinSpaceResult, String> {
    let root = resolve_root().await?;
    let res = protocol::execute_init_or_join_space(&root, input).await?;
    emit_status(
        &app,
        if res.created { "space_created" } else { "space_joined" },
        None,
        Some(res.space_id.clone()),
    );
    Ok(res)
}

#[tauri::command]
pub async fn webdav_fetch_remote_manifest(
    space_id: Option<String>,
) -> Result<WebDavRemoteManifestResult, String> {
    let root = resolve_root().await?;
    protocol::execute_fetch_remote_manifest(&root, space_id).await
}

#[tauri::command]
pub async fn webdav_put_objects_and_commit(
    app: tauri::AppHandle,
    input: WebDavPutAndCommitInput,
) -> Result<WebDavCommitResult, String> {
    let root = resolve_root().await?;
    let space_hint = input.space_id.clone();
    emit_status(&app, "uploading", None, space_hint.clone());
    let res = protocol::execute_put_objects_and_commit(&root, input).await?;
    emit_status(
        &app,
        if res.committed {
            "committed"
        } else if res.conflict {
            "conflict"
        } else {
            "error"
        },
        res.error.clone(),
        space_hint,
    );
    Ok(res)
}

#[tauri::command]
pub async fn webdav_pull_staging_bundle(
    app: tauri::AppHandle,
    input: WebDavPullStagingInput,
) -> Result<WebDavPullStagingResult, String> {
    let root = resolve_root().await?;
    let space_hint = input.space_id.clone();
    emit_status(&app, "pulling", None, space_hint.clone());
    let res = protocol::execute_pull_staging_bundle(&root, input).await?;
    emit_status(
        &app,
        if res.ok { "staged" } else { "error" },
        res.error.clone(),
        space_hint,
    );
    Ok(res)
}

#[tauri::command]
pub async fn webdav_list_recovery_points() -> Result<Vec<WebDavRecoveryPointMeta>, String> {
    tokio::task::spawn_blocking(|| {
        let root = storage_root()?;
        protocol::list_recovery_points(&root)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn webdav_create_recovery_point(
    input: WebDavCreateRecoveryPointInput,
) -> Result<WebDavRecoveryPointMeta, String> {
    tokio::task::spawn_blocking(move || {
        let root = storage_root()?;
        protocol::create_recovery_point(&root, input)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn webdav_restore_recovery_point(
    point_id: String,
) -> Result<WebDavRestoreRecoveryPointResult, String> {
    tokio::task::spawn_blocking(move || {
        let root = storage_root()?;
        protocol::restore_recovery_point(&root, &point_id)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn webdav_unbind(
    app: tauri::AppHandle,
    input: WebDavUnbindInput,
) -> Result<WebDavUnbindResult, String> {
    let root = resolve_root().await?;
    let res = protocol::execute_unbind(&root, input).await?;
    emit_status(&app, "unbound", None, None);
    Ok(res)
}

#[tauri::command]
pub async fn webdav_upload_backup_snapshot(
    app: tauri::AppHandle,
    input: WebDavUploadBackupSnapshotInput,
) -> Result<WebDavBackupSnapshotResult, String> {
    let root = resolve_root().await?;
    let res = protocol::execute_upload_backup_snapshot(&root, input).await?;
    emit_status(&app, "backup_uploaded", Some(res.snapshot_id.clone()), None);
    Ok(res)
}

#[tauri::command]
pub async fn webdav_list_backup_snapshots() -> Result<Vec<WebDavBackupSnapshotMeta>, String> {
    let root = resolve_root().await?;
    protocol::execute_list_backup_snapshots(&root).await
}

#[tauri::command]
pub async fn webdav_download_backup_snapshot(
    snapshot_id: String,
) -> Result<WebDavDownloadedBackupSnapshot, String> {
    let root = resolve_root().await?;
    protocol::execute_download_backup_snapshot(&root, &snapshot_id).await
}
