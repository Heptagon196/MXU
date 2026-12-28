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
use tauri::AppHandle;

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
    display_name: "Small · Balanced",
    actual_model_name: "Whisper Small Multilingual Q5_1",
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
    display_name: "Kotoba · Japanese First",
    actual_model_name: "Kotoba Whisper v2.0 Q5_0",
    filename: "ggml-kotoba-whisper-v2.0-q5_0.bin",
    repo: "kotoba-tech/kotoba-whisper-v2.0-ggml",
    revision: "e3a0cf6a62b95911703cfb97d819292e058f12c3",
    expected_bytes: 537_819_875,
    sha256: "4a3b92192b5d3578ff854a5876213e2e27af0c2d357492c2d14271e82c303658",
    recommended_free_storage_bytes: 1_288_490_189, // ~1.2 GiB
    recommended_free_memory_bytes: 3_072 * 1024 * 1024, // ~3.0 GiB
};

impl PinnedWhisperModelSpec {
    pub fn localized_display_name(&self) -> &'static str {
        use crate::app_lang::tr;
        match self.id {
            VoiceModelId::Small => tr(
                "Small · 均衡",
                "Small · 均衡",
                "Small · Balanced",
                "Small · バランス型",
                "Small · 균형형",
            ),
            VoiceModelId::Kotoba => tr(
                "Kotoba · 日语优先",
                "Kotoba · 日語優先",
                "Kotoba · Japanese First",
                "Kotoba · 日本語特化",
                "Kotoba · 일본어 우선",
            ),
        }
    }

    pub fn localized_actual_model_name(&self) -> &'static str {
        use crate::app_lang::tr;
        match self.id {
            VoiceModelId::Small => tr(
                "Whisper Small 多语言 Q5_1",
                "Whisper Small 多語言 Q5_1",
                "Whisper Small Multilingual Q5_1",
                "Whisper Small 多言語 Q5_1",
                "Whisper Small 다국어 Q5_1",
            ),
            VoiceModelId::Kotoba => self.actual_model_name,
        }
    }
}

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
                .ok_or_else(|| {
                    crate::app_lang::tr(
                        "自定义下载源必须填写有效的 HTTPS 根地址",
                        "自訂下載來源必須填寫有效的 HTTPS 根位址",
                        "Custom download source requires a valid HTTPS base URL",
                        "カスタムダウンロード元には有効な HTTPS ベース URL が必要です",
                        "사용자 지정 다운로드 소스에는 유효한 HTTPS 기본 URL이 필요합니다",
                    )
                    .to_string()
                })?;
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
    use crate::app_lang::tr;
    let trimmed = raw.trim().trim_end_matches('/');
    let parsed = url::Url::parse(trimmed).map_err(|e| {
        format!(
            "{}: {e}",
            tr(
                "自定义下载源 URL 格式非法",
                "自訂下載來源 URL 格式無效",
                "Invalid custom download source URL",
                "カスタムダウンロード元 URL の形式が無効です",
                "사용자 지정 다운로드 소스 URL 형식이 잘못되었습니다",
            )
        )
    })?;
    if parsed.scheme() != "https" {
        return Err(tr(
            "自定义下载源仅允许 HTTPS 协议",
            "自訂下載來源僅允許 HTTPS 協定",
            "Custom download source only allows HTTPS",
            "カスタムダウンロード元は HTTPS のみ許可されています",
            "사용자 지정 다운로드 소스는 HTTPS 프로토콜만 허용됩니다",
        )
        .to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(tr(
            "公开模型下载源不允许包含账号或密码凭据",
            "公開模型下載來源不允許包含帳號或密碼憑證",
            "Public model download source must not contain credentials",
            "公開モデルダウンロード元に認証情報を含めることはできません",
            "공개 모델 다운로드 소스에는 계정이나 비밀번호를 포함할 수 없습니다",
        )
        .to_string());
    }
    if parsed.host_str().is_none() {
        return Err(tr(
            "自定义下载源缺少有效主机名",
            "自訂下載來源缺少有效主機名稱",
            "Custom download source is missing a valid hostname",
            "カスタムダウンロード元に有効なホスト名がありません",
            "사용자 지정 다운로드 소스에 유효한 호스트 이름이 없습니다",
        )
        .to_string());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(tr(
            "自定义下载源根地址不应包含查询参数或锚点",
            "自訂下載來源根位址不應包含查詢參數或錨點",
            "Custom download source base URL must not contain query parameters or fragments",
            "カスタムダウンロード元のベース URL にクエリやフラグメントを含めることはできません",
            "사용자 지정 다운로드 소스 기본 URL에는 쿼리 매개변수나 프래그먼트를 포함할 수 없습니다",
        )
        .to_string());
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
        VoiceDownloadProvider::Custom => validated.custom_base_url.ok_or_else(|| {
            crate::app_lang::tr(
                "缺少自定义 HTTPS 根地址",
                "缺少自訂 HTTPS 根位址",
                "Missing custom HTTPS base URL",
                "カスタム HTTPS ベース URL が不足しています",
                "사용자 지정 HTTPS 기본 URL이 없습니다",
            )
            .to_string()
        })?,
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
                let name = model_spec(model_id).localized_display_name();
                return Err(match crate::app_lang::current_app_lang() {
                    crate::app_lang::AppLang::ZhCn => format!("模型 {name} 正在下载中"),
                    crate::app_lang::AppLang::ZhTw => format!("模型 {name} 正在下載中"),
                    crate::app_lang::AppLang::EnUs => format!("Model {name} is already downloading"),
                    crate::app_lang::AppLang::JaJp => format!("モデル {name} はダウンロード中です"),
                    crate::app_lang::AppLang::KoKr => format!("모델 {name} 다운로드가 이미 진행 중입니다"),
                });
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
        display_name: spec.localized_display_name().to_string(),
        actual_model_name: spec.localized_actual_model_name().to_string(),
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
        let _ = crate::commands::utils::emit_to_webview_if_ready(
            handle,
            VOICE_DOWNLOAD_PROGRESS_EVENT,
            evt.clone(),
        );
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
        let name = spec.localized_display_name();
        let err_msg = match crate::app_lang::current_app_lang() {
            crate::app_lang::AppLang::ZhCn => format!("存储空间不足，下载 {name} 还缺少约 {missing_mib} MiB（{missing} 字节）可用空间"),
            crate::app_lang::AppLang::ZhTw => format!("儲存空間不足，下載 {name} 還缺少約 {missing_mib} MiB（{missing} 位元組）可用空間"),
            crate::app_lang::AppLang::EnUs => format!("Insufficient storage space: downloading {name} requires about {missing_mib} MiB ({missing} bytes) more free space"),
            crate::app_lang::AppLang::JaJp => format!("ストレージ容量不足：{name} のダウンロードにはあと約 {missing_mib} MiB（{missing} バイト）の空き容量が必要です"),
            crate::app_lang::AppLang::KoKr => format!("저장 공간 부족: {name} 다운로드에 약 {missing_mib} MiB({missing} 바이트)의 여유 공간이 더 필요합니다"),
        };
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
                return Err(crate::app_lang::tr(
                    "下载已取消",
                    "下載已取消",
                    "Download cancelled",
                    "ダウンロードがキャンセルされました",
                    "다운로드가 취소되었습니다",
                )
                .to_string());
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
        let msg = format!(
            "{}: {load_err}",
            crate::app_lang::tr(
                "模型试加载失败，已拒绝发布并保留原有状态",
                "模型試載入失敗，已拒絕發佈並保留原有狀態",
                "Model trial load failed; publication rejected and previous state preserved",
                "モデルの試験読み込みに失敗しました。公開を中止し元の状態を維持します",
                "모델 시험 로드 실패로 게시가 거부되었으며 이전 상태를 유지합니다",
            )
        );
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
            return Err(sel.error.unwrap_or_else(|| {
                crate::app_lang::tr(
                    "下载完成但激活模型试加载失败，已恢复原选择",
                    "下載完成但啟用模型試載入失敗，已恢復原選擇",
                    "Download completed, but activating the model failed; previous selection restored",
                    "ダウンロードは完了しましたがモデルの有効化に失敗したため元の選択を復元しました",
                    "다운로드는 완료되었으나 모델 활성화 시험 로드에 실패하여 이전 선택을 복원했습니다",
                )
                .to_string()
            }));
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
    use crate::app_lang::{current_app_lang, tr, AppLang};
    let spec = model_spec(model_id);
    if !source_path.is_file() {
        return Err(format!(
            "{}: {}",
            tr("找不到离线模型文件", "找不到離線模型檔案", "Offline model file not found", "オフラインモデルファイルが見つかりません", "오프라인 모델 파일을 찾을 수 없습니다"),
            source_path.display()
        ));
    }

    let meta = fs::metadata(source_path).map_err(|e| {
        format!(
            "{}: {e}",
            tr("读取模型文件属性失败", "讀取模型檔案屬性失敗", "Failed to read model file metadata", "モデルファイル情報の読み込みに失敗", "모델 파일 메타데이터 읽기 실패")
        )
    })?;
    if meta.len() != spec.expected_bytes {
        let fname = spec.filename;
        let exp = spec.expected_bytes;
        let act = meta.len();
        return Err(match current_app_lang() {
            AppLang::ZhCn => format!("离线模型文件大小不匹配（{fname}）：期望 {exp} 字节，实际 {act} 字节"),
            AppLang::ZhTw => format!("離線模型檔案大小不符（{fname}）：預期 {exp} 位元組，實際 {act} 位元組"),
            AppLang::EnUs => format!("Offline model file size mismatch ({fname}): expected {exp} bytes, got {act} bytes"),
            AppLang::JaJp => format!("オフラインモデルファイルサイズが不一致（{fname}）：期待値 {exp} バイト、実際 {act} バイト"),
            AppLang::KoKr => format!("오프라인 모델 파일 크기 불일치 ({fname}): 예상 {exp} 바이트, 실제 {act} 바이트"),
        });
    }

    let avail_space = match available_storage_override {
        Some(opt) => opt,
        None => available_disk_space_bytes(&models_dir(data_root)),
    };
    if let Some(missing) = compute_missing_storage_bytes(spec.expected_bytes, 0, avail_space) {
        let missing_mib = (missing as f64 / 1_048_576.0).ceil() as u64;
        let name = spec.localized_display_name();
        let msg = match current_app_lang() {
            AppLang::ZhCn => format!("存储空间不足，导入 {name} 还缺少约 {missing_mib} MiB（{missing} 字节）可用空间"),
            AppLang::ZhTw => format!("儲存空間不足，匯入 {name} 還缺少約 {missing_mib} MiB（{missing} 位元組）可用空間"),
            AppLang::EnUs => format!("Insufficient storage space: importing {name} requires about {missing_mib} MiB ({missing} bytes) more free space"),
            AppLang::JaJp => format!("ストレージ容量不足：{name} のインポートにはあと約 {missing_mib} MiB（{missing} バイト）の空き容量が必要です"),
            AppLang::KoKr => format!("저장 공간 부족: {name} 가져오기에 약 {missing_mib} MiB({missing} 바이트)의 여유 공간이 더 필요합니다"),
        };
        tracker.finish_error(model_id, msg.clone(), Some(missing));
        return Err(msg);
    }

    let actual_sha = sha256_file(source_path)?;
    if !actual_sha.eq_ignore_ascii_case(spec.sha256) {
        let exp = spec.sha256;
        return Err(match current_app_lang() {
            AppLang::ZhCn => format!("离线模型 SHA-256 校验失败：期望 {exp}，实际 {actual_sha}"),
            AppLang::ZhTw => format!("離線模型 SHA-256 校驗失敗：預期 {exp}，實際 {actual_sha}"),
            AppLang::EnUs => format!("Offline model SHA-256 mismatch: expected {exp}, got {actual_sha}"),
            AppLang::JaJp => format!("オフラインモデルの SHA-256 が不一致：期待値 {exp}、実際 {actual_sha}"),
            AppLang::KoKr => format!("오프라인 모델 SHA-256 검증 실패: 예상 {exp}, 실제 {actual_sha}"),
        });
    }

    // Stage into downloads dir before trial-load & atomic publish
    let dl_dir = downloads_dir(data_root);
    fs::create_dir_all(&dl_dir).map_err(|e| {
        format!(
            "{}: {e}",
            tr("创建模型暂存目录失败", "建立模型暫存目錄失敗", "Failed to create model staging directory", "モデルステージングディレクトリの作成に失敗", "모델 스테이징 디렉터리 생성 실패")
        )
    })?;
    let staging_path = dl_dir.join(format!("{}.import.tmp", spec.filename));
    fs::copy(source_path, &staging_path).map_err(|e| {
        format!(
            "{}: {e}",
            tr("复制模型到暂存目录失败", "複製模型到暫存目錄失敗", "Failed to copy model to staging directory", "モデルのステージングディレクトリへのコピーに失敗", "스테이징 디렉터리로 모델 복사 실패")
        )
    })?;

    if let Err(load_err) = worker.trial_load(model_id, staging_path.clone(), false) {
        let _ = fs::remove_file(&staging_path);
        return Err(format!(
            "{}: {load_err}",
            tr("离线模型试加载失败，已拒绝发布", "離線模型試載入失敗，已拒絕發佈", "Offline model trial load failed; publication rejected", "オフラインモデルの試験読み込みに失敗しました。公開を中止しました", "오프라인 모델 시험 로드 실패로 게시가 거부되었습니다")
        ));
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
            source_label: crate::app_lang::tr(
                "离线导入",
                "離線匯入",
                "Offline Import",
                "オフラインインポート",
                "오프라인 가져오기",
            )
            .to_string(),
            installed_at: chrono::Utc::now().to_rfc3339(),
        },
    );
    save_device_state(data_root, &device_state)?;
    tracker.finish_ok(model_id);

    if activate_after_import {
        let sel = select_model(data_root, worker, Some(model_id))?;
        if !sel.ok {
            return Err(sel.error.unwrap_or_else(|| {
                crate::app_lang::tr(
                    "离线导入完成但试加载激活失败，已恢复原选择",
                    "離線匯入完成但試載入啟用失敗，已恢復原選擇",
                    "Offline import completed, but activating the model failed; previous selection restored",
                    "オフラインインポートは完了しましたがモデルの有効化に失敗したため元の選択を復元しました",
                    "오프라인 가져오기는 완료되었으나 모델 활성화 시험 로드에 실패하여 이전 선택을 복원했습니다",
                )
                .to_string()
            }));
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
        let name = spec.localized_display_name();
        return Ok(VoiceSelectModelResult {
            ok: false,
            active_model_id: previous,
            previous_model_id: previous,
            load_time_ms: None,
            error: Some(match crate::app_lang::current_app_lang() {
                crate::app_lang::AppLang::ZhCn => format!("模型 {name} 尚未下载到本地"),
                crate::app_lang::AppLang::ZhTw => format!("模型 {name} 尚未下載到本機"),
                crate::app_lang::AppLang::EnUs => format!("Model {name} has not been downloaded locally yet"),
                crate::app_lang::AppLang::JaJp => format!("モデル {name} はまだローカルにダウンロードされていません"),
                crate::app_lang::AppLang::KoKr => format!("모델 {name}이(가) 아직 로컬에 다운로드되지 않았습니다"),
            }),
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
                error: Some(format!(
                    "{}: {err}",
                    crate::app_lang::tr(
                        "切换模型试加载失败，已恢复原选择",
                        "切換模型試載入失敗，已恢復原選擇",
                        "Failed to trial-load selected model; previous selection restored",
                        "モデル切り替え時の試験読み込みに失敗したため元の選択を復元しました",
                        "모델 전환 시험 로드에 실패하여 이전 선택을 복원했습니다",
                    )
                )),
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
        fs::remove_file(&final_path).map_err(|e| {
            format!(
                "{}: {e}",
                crate::app_lang::tr(
                    "删除模型权重文件失败",
                    "刪除模型權重檔案失敗",
                    "Failed to delete model weight file",
                    "モデル重みファイルの削除に失敗",
                    "모델 가중치 파일 삭제 실패",
                )
            )
        })?;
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
