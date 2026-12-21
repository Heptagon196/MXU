//! Pinned Whisper model specifications, independent Hugging Face download source validation,
//! resumable HTTP 206 downloading, offline import, storage budgeting, trial-load verification,
//! atomic publication, and model lifecycle management.

use crate::pinned_downloader::{
    atomic_publish_file, available_disk_space_bytes, build_public_http_client,
    download_pinned_file, sha256_file, PinnedDownloadOptions,
};
use crate::voice_asr::engine::{recommended_free_ram_bytes, VoiceEngineWorker};
use crate::voice_asr::store::{
    downloads_dir, load_device_state, models_dir, save_device_state, InstalledModelMeta,
};
use crate::voice_asr::{
    VoiceDownloadProgressEvent, VoiceDownloadProvider, VoiceDownloadSourceConfig, VoiceModelId,
    VoiceModelStatus, VoiceSelectModelResult, VOICE_DOWNLOAD_PROGRESS_EVENT,
};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};

pub const HF_OFFICIAL_BASE: &str = "https://huggingface.co";
pub const HF_MIRROR_BASE: &str = "https://hf-mirror.com";

/// Working space headroom required alongside weight staging/publication (32 MiB).
const STORAGE_HEADROOM_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Clone, Copy, Debug)]
pub struct PinnedWhisperModelSpec {
    pub id: VoiceModelId,
    pub display_name: &'static str,
    pub actual_model_name: &'static str,
    pub filename: &'static str,
    pub repo: &'static str,
    pub revision: &'static str,
    pub expected_bytes: u64,
    pub sha256: &'static str,
    pub recommended_free_storage_bytes: u64,
    pub recommended_free_memory_bytes: u64,
}

pub const PINNED_SMALL_MODEL: PinnedWhisperModelSpec = PinnedWhisperModelSpec {
    id: VoiceModelId::Small,
    display_name: "Small · 均衡",
    actual_model_name: "Whisper Small 多语言 Q5_1",
    filename: "ggml-small-q5_1.bin",
    repo: "ggerganov/whisper.cpp",
    revision: "5359861c739e955e79d9a303bcbc70fb988958b1",
    expected_bytes: 190_085_487,
    sha256: "ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb",
    recommended_free_storage_bytes: 450 * 1024 * 1024, // 450 MiB
    recommended_free_memory_bytes: 1_536 * 1024 * 1024, // ~1.5 GiB
};

pub const PINNED_KOTOBA_MODEL: PinnedWhisperModelSpec = PinnedWhisperModelSpec {
    id: VoiceModelId::Kotoba,
    display_name: "Kotoba · 日语优先",
    actual_model_name: "Kotoba Whisper v2.0 Q5_0",
    filename: "ggml-kotoba-whisper-v2.0-q5_0.bin",
    repo: "kotoba-tech/kotoba-whisper-v2.0-ggml",
    revision: "e3a0cf6a62b95911703cfb97d819292e058f12c3",
    expected_bytes: 537_819_875,
    sha256: "4a3b92192b5d3578ff854a5876213e2e27af0c2d357492c2d14271e82c303658",
    recommended_free_storage_bytes: 1_288_490_189, // ~1.2 GiB
    recommended_free_memory_bytes: 3_072 * 1024 * 1024, // ~3.0 GiB
};

pub fn model_spec(model_id: VoiceModelId) -> &'static PinnedWhisperModelSpec {
    match model_id {
        VoiceModelId::Small => &PINNED_SMALL_MODEL,
        VoiceModelId::Kotoba => &PINNED_KOTOBA_MODEL,
    }
}

pub fn final_model_path(data_root: &Path, model_id: VoiceModelId) -> PathBuf {
    let spec = model_spec(model_id);
    models_dir(data_root).join(spec.filename)
}

pub fn part_model_path(data_root: &Path, model_id: VoiceModelId) -> PathBuf {
    let spec = model_spec(model_id);
    downloads_dir(data_root).join(format!("{}.part", spec.filename))
}

pub fn meta_model_path(data_root: &Path, model_id: VoiceModelId) -> PathBuf {
    let spec = model_spec(model_id);
    downloads_dir(data_root).join(format!("{}.meta.json", spec.filename))
}

/// Validate and normalize an independent Hugging Face download source configuration.
/// Rejects non-HTTPS, credentials in URL, queries, fragments, or missing host.
pub fn validate_download_source_config(
    input: &VoiceDownloadSourceConfig,
) -> Result<VoiceDownloadSourceConfig, String> {
    match input.provider {
        VoiceDownloadProvider::Huggingface => Ok(VoiceDownloadSourceConfig {
            provider: VoiceDownloadProvider::Huggingface,
            custom_base_url: input.custom_base_url.clone(),
            allow_auto_fallback: input.allow_auto_fallback,
        }),
        VoiceDownloadProvider::HfMirror => Ok(VoiceDownloadSourceConfig {
            provider: VoiceDownloadProvider::HfMirror,
            custom_base_url: input.custom_base_url.clone(),
            allow_auto_fallback: input.allow_auto_fallback,
        }),
        VoiceDownloadProvider::Custom => {
            let raw = input
                .custom_base_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "自定义下载源必须填写有效的 HTTPS 根地址".to_string())?;
            let normalized = normalize_custom_https_base(raw)?;
            Ok(VoiceDownloadSourceConfig {
                provider: VoiceDownloadProvider::Custom,
                custom_base_url: Some(normalized),
                allow_auto_fallback: false,
            })
        }
    }
}

pub fn normalize_custom_https_base(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let parsed = url::Url::parse(trimmed).map_err(|e| format!("自定义下载源 URL 格式非法: {e}"))?;
    if parsed.scheme() != "https" {
        return Err("自定义下载源仅允许 HTTPS 协议".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("公开模型下载源不允许包含账号或密码凭据".to_string());
    }
    if parsed.host_str().is_none() {
        return Err("自定义下载源缺少有效主机名".to_string());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("自定义下载源根地址不应包含查询参数或锚点".to_string());
    }
    Ok(trimmed.to_string())
}

/// Build the exact pinned download URL `https://{host}/{repo}/resolve/{revision}/{filename}`.
/// Only replaces the site root while preserving the repository path, revision, and filename.
pub fn build_model_download_url(
    spec: &PinnedWhisperModelSpec,
    source: &VoiceDownloadSourceConfig,
) -> Result<String, String> {
    let validated = validate_download_source_config(source)?;
    let base = match validated.provider {
        VoiceDownloadProvider::Huggingface => HF_OFFICIAL_BASE.to_string(),
        VoiceDownloadProvider::HfMirror => HF_MIRROR_BASE.to_string(),
        VoiceDownloadProvider::Custom => validated
            .custom_base_url
            .ok_or_else(|| "缺少自定义 HTTPS 根地址".to_string())?,
    };
    Ok(format!(
        "{}/{}/resolve/{}/{}",
        base.trim_end_matches('/'),
        spec.repo,
        spec.revision,
        spec.filename
    ))
}

/// Compute missing storage bytes if `available_bytes` cannot fit `required_bytes`.
pub fn compute_missing_storage_bytes(
    expected_bytes: u64,
    existing_partial_bytes: u64,
    available_bytes: Option<u64>,
) -> Option<u64> {
    let avail = available_bytes?;
    let remaining_download = expected_bytes.saturating_sub(existing_partial_bytes);
    // Need room for remaining download + headroom (atomic publish renames on same filesystem).
    let required = remaining_download.saturating_add(STORAGE_HEADROOM_BYTES);
    if avail < required {
        Some(required - avail)
    } else {
        None
    }
}

#[derive(Clone, Debug, Default)]
struct ActiveDownloadSlot {
    in_flight: bool,
    paused: bool,
    phase: String,
    downloaded_bytes: u64,
    last_error: Option<String>,
    missing_storage_bytes: Option<u64>,
    cancel_flag: Arc<AtomicBool>,
    pause_flag: Arc<AtomicBool>,
    delete_partial_on_cancel: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct ModelDownloadTracker {
    slots: Mutex<HashMap<VoiceModelId, ActiveDownloadSlot>>,
}

impl ModelDownloadTracker {
    pub fn new() -> Self {
        Self::default()
    }

    fn begin(
        &self,
        model_id: VoiceModelId,
        initial_bytes: u64,
    ) -> Result<(Arc<AtomicBool>, Arc<AtomicBool>, Arc<AtomicBool>), String> {
        let mut map = self.slots.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(slot) = map.get(&model_id) {
            if slot.in_flight {
                return Err(format!("模型 {} 正在下载中", model_spec(model_id).display_name));
            }
        }
        let cancel_flag = Arc::new(AtomicBool::new(false));
        let pause_flag = Arc::new(AtomicBool::new(false));
        let delete_partial_on_cancel = Arc::new(AtomicBool::new(false));
        map.insert(
            model_id,
            ActiveDownloadSlot {
                in_flight: true,
                paused: false,
                phase: "preparing".to_string(),
                downloaded_bytes: initial_bytes,
                last_error: None,
                missing_storage_bytes: None,
                cancel_flag: cancel_flag.clone(),
                pause_flag: pause_flag.clone(),
                delete_partial_on_cancel: delete_partial_on_cancel.clone(),
            },
        );
        Ok((cancel_flag, pause_flag, delete_partial_on_cancel))
    }

    fn update_phase(&self, model_id: VoiceModelId, phase: &str, downloaded_bytes: u64) {
        let mut map = self.slots.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(slot) = map.get_mut(&model_id) {
            slot.phase = phase.to_string();
            slot.downloaded_bytes = downloaded_bytes;
        }
    }

    fn finish_ok(&self, model_id: VoiceModelId) {
        let mut map = self.slots.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(slot) = map.get_mut(&model_id) {
            slot.in_flight = false;
            slot.paused = false;
            slot.phase = "completed".to_string();
            slot.last_error = None;
            slot.missing_storage_bytes = None;
        }
    }

    fn finish_paused(&self, model_id: VoiceModelId, partial_bytes: u64) {
        let mut map = self.slots.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(slot) = map.get_mut(&model_id) {
            slot.in_flight = false;
            slot.paused = true;
            slot.phase = "paused".to_string();
            slot.downloaded_bytes = partial_bytes;
            slot.last_error = None;
        }
    }

    fn finish_error(
        &self,
        model_id: VoiceModelId,
        error: String,
        missing_storage_bytes: Option<u64>,
    ) {
        let mut map = self.slots.lock().unwrap_or_else(|e| e.into_inner());
        let slot = map.entry(model_id).or_default();
        slot.in_flight = false;
        slot.paused = false;
        slot.phase = "error".to_string();
        slot.last_error = Some(error);
        slot.missing_storage_bytes = missing_storage_bytes;
    }

    pub fn request_pause(&self, model_id: VoiceModelId) {
        let mut map = self.slots.lock().unwrap_or_else(|e| e.into_inner());
        let slot = map.entry(model_id).or_default();
        slot.pause_flag.store(true, Ordering::SeqCst);
        slot.cancel_flag.store(true, Ordering::SeqCst);
        slot.paused = true;
        if !slot.in_flight {
            slot.phase = "paused".to_string();
        }
    }

    /// Request cancellation of an active or paused download.
    /// Returns `true` if a download task is currently in-flight (so it will release its file handle
    /// and perform `.part`/`.meta.json` deletion cleanly upon exiting `download_pinned_file`).
    pub fn request_cancel(&self, model_id: VoiceModelId, delete_partial: bool) -> bool {
        let mut map = self.slots.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(slot) = map.get_mut(&model_id) {
            slot.pause_flag.store(false, Ordering::SeqCst);
            slot.delete_partial_on_cancel
                .store(delete_partial, Ordering::SeqCst);
            slot.cancel_flag.store(true, Ordering::SeqCst);
            slot.paused = false;
            if slot.in_flight {
                return true;
            }
            slot.phase = "cancelled".to_string();
            slot.last_error = None;
            slot.missing_storage_bytes = None;
        }
        false
    }

    pub fn clear(&self, model_id: VoiceModelId) {
        let mut map = self.slots.lock().unwrap_or_else(|e| e.into_inner());
        map.remove(&model_id);
    }

    fn snapshot(&self, model_id: VoiceModelId) -> Option<ActiveDownloadSlot> {
        self.slots
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&model_id)
            .cloned()
    }
}

pub fn build_model_status(
    data_root: &Path,
    model_id: VoiceModelId,
    active_model_id: Option<VoiceModelId>,
    loaded_model_id: Option<VoiceModelId>,
    installed_meta: Option<&InstalledModelMeta>,
    tracker: &ModelDownloadTracker,
) -> VoiceModelStatus {
    let spec = model_spec(model_id);
    let final_path = final_model_path(data_root, model_id);
    let part_path = part_model_path(data_root, model_id);

    let local_bytes = fs::metadata(&final_path).map(|m| m.len()).unwrap_or(0);
    let installed = final_path.is_file() && local_bytes == spec.expected_bytes;
    let partial_bytes = fs::metadata(&part_path).map(|m| m.len()).unwrap_or(0);
    let dl = tracker.snapshot(model_id);

    let state = if let Some(ref s) = dl {
        if s.in_flight {
            if matches!(s.phase.as_str(), "verifying" | "trial_loading" | "publishing") {
                "verifying".to_string()
            } else {
                "downloading".to_string()
            }
        } else if installed {
            "ready".to_string()
        } else if s.paused && partial_bytes > 0 {
            "paused".to_string()
        } else if s.last_error.is_some() {
            "error".to_string()
        } else if partial_bytes > 0 {
            "paused".to_string()
        } else {
            "not_downloaded".to_string()
        }
    } else if installed {
        "ready".to_string()
    } else if partial_bytes > 0 {
        "paused".to_string()
    } else {
        "not_downloaded".to_string()
    };

    VoiceModelStatus {
        id: spec.id,
        display_name: spec.display_name.to_string(),
        actual_model_name: spec.actual_model_name.to_string(),
        filename: spec.filename.to_string(),
        repo: spec.repo.to_string(),
        revision: spec.revision.to_string(),
        expected_bytes: spec.expected_bytes,
        sha256: spec.sha256.to_string(),
        recommended_free_storage_bytes: spec.recommended_free_storage_bytes,
        recommended_free_memory_bytes: recommended_free_ram_bytes(spec.id),
        state,
        installed,
        active: installed && active_model_id == Some(model_id),
        loaded: installed && loaded_model_id == Some(model_id),
        local_bytes,
        partial_bytes,
        source_label: installed_meta.map(|m| m.source_label.clone()),
        local_path: if installed {
            Some(final_path.to_string_lossy().to_string())
        } else {
            None
        },
        installed_at: installed_meta.map(|m| m.installed_at.clone()),
        last_error: dl.as_ref().and_then(|s| s.last_error.clone()),
        missing_storage_bytes: dl.as_ref().and_then(|s| s.missing_storage_bytes),
    }
}

fn emit_download_event(app: Option<&AppHandle>, evt: &VoiceDownloadProgressEvent) {
    if let Some(handle) = app {
        let _ = handle.emit(VOICE_DOWNLOAD_PROGRESS_EVENT, evt);
    }
}

/// Download, SHA-256 verify, trial-load, and atomically publish a pinned Whisper model.
/// Keeps any previously installed copy untouched until verification + trial-load both succeed.
#[allow(clippy::too_many_arguments)]
pub async fn download_model_with_url(
    data_root: &Path,
    worker: &VoiceEngineWorker,
    tracker: &ModelDownloadTracker,
    model_id: VoiceModelId,
    activate_after_download: bool,
    source_config: &VoiceDownloadSourceConfig,
    override_direct_url: Option<&str>,
    available_storage_override: Option<Option<u64>>,
    app: Option<&AppHandle>,
) -> Result<VoiceModelStatus, String> {
    let spec = model_spec(model_id);
    let validated_source = validate_download_source_config(source_config)?;
    let pinned_url = match override_direct_url {
        Some(u) => u.to_string(),
        None => build_model_download_url(spec, &validated_source)?,
    };

    let part_path = part_model_path(data_root, model_id);
    let meta_path = meta_model_path(data_root, model_id);
    let final_path = final_model_path(data_root, model_id);

    let existing_partial = fs::metadata(&part_path).map(|m| m.len()).unwrap_or(0);
    let avail_space = match available_storage_override {
        Some(opt) => opt,
        None => available_disk_space_bytes(&models_dir(data_root)),
    };

    if let Some(missing) =
        compute_missing_storage_bytes(spec.expected_bytes, existing_partial, avail_space)
    {
        let missing_mib = (missing as f64 / 1_048_576.0).ceil() as u64;
        let err_msg = format!(
            "存储空间不足，下载 {} 还缺少约 {} MiB（{} 字节）可用空间",
            spec.display_name, missing_mib, missing
        );
        tracker.finish_error(model_id, err_msg.clone(), Some(missing));
        emit_download_event(
            app,
            &VoiceDownloadProgressEvent {
                model_id,
                phase: "error".to_string(),
                downloaded_bytes: existing_partial,
                total_bytes: spec.expected_bytes,
                speed_bytes_per_sec: 0,
                source_url: pinned_url,
                provider: validated_source.provider,
                resumed: existing_partial > 0,
                error: Some(err_msg.clone()),
                missing_storage_bytes: Some(missing),
            },
        );
        return Err(err_msg);
    }

    let (cancel_flag, pause_flag, delete_partial_on_cancel) =
        tracker.begin(model_id, existing_partial)?;

    emit_download_event(
        app,
        &VoiceDownloadProgressEvent {
            model_id,
            phase: "preparing".to_string(),
            downloaded_bytes: existing_partial,
            total_bytes: spec.expected_bytes,
            speed_bytes_per_sec: 0,
            source_url: pinned_url.clone(),
            provider: validated_source.provider,
            resumed: existing_partial > 0,
            error: None,
            missing_storage_bytes: None,
        },
    );

    let client = match build_public_http_client(None) {
        Ok(c) => c,
        Err(e) => {
            tracker.finish_error(model_id, e.clone(), None);
            return Err(e);
        }
    };

    let options = PinnedDownloadOptions::default();
    let dl_res = download_pinned_file(
        &client,
        &pinned_url,
        spec.expected_bytes,
        spec.sha256,
        &part_path,
        &meta_path,
        &cancel_flag,
        &options,
        |prog| {
            tracker.update_phase(model_id, "downloading", prog.downloaded_bytes);
            emit_download_event(
                app,
                &VoiceDownloadProgressEvent {
                    model_id,
                    phase: "downloading".to_string(),
                    downloaded_bytes: prog.downloaded_bytes,
                    total_bytes: prog.total_bytes,
                    speed_bytes_per_sec: prog.speed_bytes_per_sec,
                    source_url: pinned_url.clone(),
                    provider: validated_source.provider,
                    resumed: prog.resumed,
                    error: None,
                    missing_storage_bytes: None,
                },
            );
        },
    )
    .await;

    if let Err(err) = dl_res {
        if err == "CANCELLED" {
            let cur_partial = fs::metadata(&part_path).map(|m| m.len()).unwrap_or(0);
            if pause_flag.load(Ordering::SeqCst) {
                tracker.finish_paused(model_id, cur_partial);
                emit_download_event(
                    app,
                    &VoiceDownloadProgressEvent {
                        model_id,
                        phase: "paused".to_string(),
                        downloaded_bytes: cur_partial,
                        total_bytes: spec.expected_bytes,
                        speed_bytes_per_sec: 0,
                        source_url: pinned_url,
                        provider: validated_source.provider,
                        resumed: cur_partial > 0,
                        error: None,
                        missing_storage_bytes: None,
                    },
                );
                let state = load_device_state(data_root);
                return Ok(build_model_status(
                    data_root,
                    model_id,
                    state.active_model_id,
                    worker.loaded_model_id(),
                    state.installed_models.get(model_id.as_str()),
                    tracker,
                ));
            } else {
                if delete_partial_on_cancel.load(Ordering::SeqCst) {
                    let _ = fs::remove_file(&part_path);
                    let _ = fs::remove_file(&meta_path);
                }
                let remaining_partial = fs::metadata(&part_path).map(|m| m.len()).unwrap_or(0);
                tracker.clear(model_id);
                emit_download_event(
                    app,
                    &VoiceDownloadProgressEvent {
                        model_id,
                        phase: "cancelled".to_string(),
                        downloaded_bytes: remaining_partial,
                        total_bytes: spec.expected_bytes,
                        speed_bytes_per_sec: 0,
                        source_url: pinned_url,
                        provider: validated_source.provider,
                        resumed: false,
                        error: None,
                        missing_storage_bytes: None,
                    },
                );
                return Err("下载已取消".to_string());
            }
        }
        tracker.finish_error(model_id, err.clone(), None);
        emit_download_event(
            app,
            &VoiceDownloadProgressEvent {
                model_id,
                phase: "error".to_string(),
                downloaded_bytes: fs::metadata(&part_path).map(|m| m.len()).unwrap_or(0),
                total_bytes: spec.expected_bytes,
                speed_bytes_per_sec: 0,
                source_url: pinned_url,
                provider: validated_source.provider,
                resumed: false,
                error: Some(err.clone()),
                missing_storage_bytes: None,
            },
        );
        return Err(err);
    }

    // Trial-load staged file BEFORE atomic publish (preserves any previous good version on failure).
    tracker.update_phase(model_id, "trial_loading", spec.expected_bytes);
    emit_download_event(
        app,
        &VoiceDownloadProgressEvent {
            model_id,
            phase: "trial_loading".to_string(),
            downloaded_bytes: spec.expected_bytes,
            total_bytes: spec.expected_bytes,
            speed_bytes_per_sec: 0,
            source_url: pinned_url.clone(),
            provider: validated_source.provider,
            resumed: false,
            error: None,
            missing_storage_bytes: None,
        },
    );

    if let Err(load_err) = worker.trial_load(model_id, part_path.clone(), false) {
        let _ = fs::remove_file(&part_path);
        let _ = fs::remove_file(&meta_path);
        let msg = format!("模型试加载失败，已拒绝发布并保留原有状态: {load_err}");
        tracker.finish_error(model_id, msg.clone(), None);
        emit_download_event(
            app,
            &VoiceDownloadProgressEvent {
                model_id,
                phase: "error".to_string(),
                downloaded_bytes: 0,
                total_bytes: spec.expected_bytes,
                speed_bytes_per_sec: 0,
                source_url: pinned_url,
                provider: validated_source.provider,
                resumed: false,
                error: Some(msg.clone()),
                missing_storage_bytes: None,
            },
        );
        return Err(msg);
    }

    // Atomic publish
    tracker.update_phase(model_id, "publishing", spec.expected_bytes);
    if worker.loaded_model_id() == Some(model_id) {
        worker.unload();
    }
    if let Err(pub_err) = atomic_publish_file(&part_path, &final_path) {
        tracker.finish_error(model_id, pub_err.clone(), None);
        return Err(pub_err);
    }
    let _ = fs::remove_file(&meta_path);

    let mut device_state = load_device_state(data_root);
    device_state.installed_models.insert(
        model_id.as_str().to_string(),
        InstalledModelMeta {
            model_id,
            revision: spec.revision.to_string(),
            sha256: spec.sha256.to_string(),
            size_bytes: spec.expected_bytes,
            source_label: validated_source.provider.display_label().to_string(),
            installed_at: chrono::Utc::now().to_rfc3339(),
        },
    );
    save_device_state(data_root, &device_state)?;
    tracker.finish_ok(model_id);

    if activate_after_download {
        let sel = select_model(data_root, worker, Some(model_id))?;
        if !sel.ok {
            return Err(sel
                .error
                .unwrap_or_else(|| "下载完成但激活模型试加载失败，已恢复原选择".to_string()));
        }
    }

    emit_download_event(
        app,
        &VoiceDownloadProgressEvent {
            model_id,
            phase: "completed".to_string(),
            downloaded_bytes: spec.expected_bytes,
            total_bytes: spec.expected_bytes,
            speed_bytes_per_sec: 0,
            source_url: pinned_url,
            provider: validated_source.provider,
            resumed: false,
            error: None,
            missing_storage_bytes: None,
        },
    );

    let refreshed = load_device_state(data_root);
    Ok(build_model_status(
        data_root,
        model_id,
        refreshed.active_model_id,
        worker.loaded_model_id(),
        refreshed.installed_models.get(model_id.as_str()),
        tracker,
    ))
}

/// Offline import of a local Whisper model file with strict size + SHA-256 + trial-load + atomic publish.
pub fn import_offline_model(
    data_root: &Path,
    worker: &VoiceEngineWorker,
    tracker: &ModelDownloadTracker,
    model_id: VoiceModelId,
    source_path: &Path,
    activate_after_import: bool,
    available_storage_override: Option<Option<u64>>,
) -> Result<VoiceModelStatus, String> {
    let spec = model_spec(model_id);
    if !source_path.is_file() {
        return Err(format!("找不到离线模型文件: {}", source_path.display()));
    }

    let meta = fs::metadata(source_path).map_err(|e| format!("读取模型文件属性失败: {e}"))?;
    if meta.len() != spec.expected_bytes {
        return Err(format!(
            "离线模型文件大小不匹配（{}）：期望 {} 字节，实际 {} 字节",
            spec.filename,
            spec.expected_bytes,
            meta.len()
        ));
    }

    let avail_space = match available_storage_override {
        Some(opt) => opt,
        None => available_disk_space_bytes(&models_dir(data_root)),
    };
    if let Some(missing) = compute_missing_storage_bytes(spec.expected_bytes, 0, avail_space) {
        let missing_mib = (missing as f64 / 1_048_576.0).ceil() as u64;
        let msg = format!(
            "存储空间不足，导入 {} 还缺少约 {} MiB（{} 字节）可用空间",
            spec.display_name, missing_mib, missing
        );
        tracker.finish_error(model_id, msg.clone(), Some(missing));
        return Err(msg);
    }

    let actual_sha = sha256_file(source_path)?;
    if !actual_sha.eq_ignore_ascii_case(spec.sha256) {
        return Err(format!(
            "离线模型 SHA-256 校验失败：期望 {}，实际 {}",
            spec.sha256, actual_sha
        ));
    }

    // Stage into downloads dir before trial-load & atomic publish
    let dl_dir = downloads_dir(data_root);
    fs::create_dir_all(&dl_dir).map_err(|e| format!("创建模型暂存目录失败: {e}"))?;
    let staging_path = dl_dir.join(format!("{}.import.tmp", spec.filename));
    fs::copy(source_path, &staging_path).map_err(|e| format!("复制模型到暂存目录失败: {e}"))?;

    if let Err(load_err) = worker.trial_load(model_id, staging_path.clone(), false) {
        let _ = fs::remove_file(&staging_path);
        return Err(format!("离线模型试加载失败，已拒绝发布: {load_err}"));
    }

    let final_path = final_model_path(data_root, model_id);
    if worker.loaded_model_id() == Some(model_id) {
        worker.unload();
    }
    if let Err(err) = atomic_publish_file(&staging_path, &final_path) {
        let _ = fs::remove_file(&staging_path);
        return Err(err);
    }

    let _ = fs::remove_file(part_model_path(data_root, model_id));
    let _ = fs::remove_file(meta_model_path(data_root, model_id));

    let mut device_state = load_device_state(data_root);
    device_state.installed_models.insert(
        model_id.as_str().to_string(),
        InstalledModelMeta {
            model_id,
            revision: spec.revision.to_string(),
            sha256: spec.sha256.to_string(),
            size_bytes: spec.expected_bytes,
            source_label: "离线导入".to_string(),
            installed_at: chrono::Utc::now().to_rfc3339(),
        },
    );
    save_device_state(data_root, &device_state)?;
    tracker.finish_ok(model_id);

    if activate_after_import {
        let sel = select_model(data_root, worker, Some(model_id))?;
        if !sel.ok {
            return Err(sel
                .error
                .unwrap_or_else(|| "离线导入完成但试加载激活失败，已恢复原选择".to_string()));
        }
    }

    let refreshed = load_device_state(data_root);
    Ok(build_model_status(
        data_root,
        model_id,
        refreshed.active_model_id,
        worker.loaded_model_id(),
        refreshed.installed_models.get(model_id.as_str()),
        tracker,
    ))
}

/// Select the active model (or `None` to disable).
/// Waits behind any in-flight voice line on the worker thread, trial-loads the target model first,
/// saves the new selection ONLY on success, and automatically preserves/reverts to the previous
/// selection on trial-load failure.
pub fn select_model(
    data_root: &Path,
    worker: &VoiceEngineWorker,
    target_model_id: Option<VoiceModelId>,
) -> Result<VoiceSelectModelResult, String> {
    let mut device_state = load_device_state(data_root);
    let previous = device_state.active_model_id;

    let Some(model_id) = target_model_id else {
        worker.unload();
        device_state.active_model_id = None;
        save_device_state(data_root, &device_state)?;
        return Ok(VoiceSelectModelResult {
            ok: true,
            active_model_id: None,
            previous_model_id: previous,
            load_time_ms: None,
            error: None,
        });
    };

    let spec = model_spec(model_id);
    let path = final_model_path(data_root, model_id);
    if !path.is_file() {
        return Ok(VoiceSelectModelResult {
            ok: false,
            active_model_id: previous,
            previous_model_id: previous,
            load_time_ms: None,
            error: Some(format!("模型 {} 尚未下载到本地", spec.display_name)),
        });
    }

    match worker.trial_load(model_id, path, true) {
        Ok(load_ms) => {
            device_state.active_model_id = Some(model_id);
            save_device_state(data_root, &device_state)?;
            Ok(VoiceSelectModelResult {
                ok: true,
                active_model_id: Some(model_id),
                previous_model_id: previous,
                load_time_ms: Some(load_ms),
                error: None,
            })
        }
        Err(err) => {
            // Do NOT change device_state.active_model_id; keep/revert to `previous`.
            Ok(VoiceSelectModelResult {
                ok: false,
                active_model_id: previous,
                previous_model_id: previous,
                load_time_ms: None,
                error: Some(format!("切换模型试加载失败，已恢复原选择: {err}")),
            })
        }
    }
}

/// Delete a downloaded model (and any partial files).
/// Strictly preserves all saved transcripts & manual revisions. If deleting the active model,
/// returns to disabled state (`active_model_id = None`).
pub fn delete_model(
    data_root: &Path,
    worker: &VoiceEngineWorker,
    tracker: &ModelDownloadTracker,
    model_id: VoiceModelId,
) -> Result<(), String> {
    tracker.request_cancel(model_id, true);
    if worker.loaded_model_id() == Some(model_id) {
        worker.unload();
    }

    let final_path = final_model_path(data_root, model_id);
    if final_path.exists() {
        fs::remove_file(&final_path).map_err(|e| format!("删除模型权重文件失败: {e}"))?;
    }
    let part_path = part_model_path(data_root, model_id);
    if part_path.exists() {
        let _ = fs::remove_file(&part_path);
    }
    let meta_path = meta_model_path(data_root, model_id);
    if meta_path.exists() {
        let _ = fs::remove_file(&meta_path);
    }

    let mut device_state = load_device_state(data_root);
    device_state.installed_models.remove(model_id.as_str());
    if device_state.active_model_id == Some(model_id) {
        device_state.active_model_id = None;
    }
    save_device_state(data_root, &device_state)?;
    tracker.clear(model_id);
    Ok(())
}
