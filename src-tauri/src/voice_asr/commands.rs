//! Tauri IPC command handlers for Phase 4 Servant Voice Transcription (`fgaa_voice_*`).

use crate::chaldea_data::collect_servant_prompt_terms;
use crate::fgaa_storage::storage_root;
use crate::pinned_downloader::available_disk_space_bytes;
use crate::voice_asr::audio::prepare_and_decode_voice_audio;
use crate::voice_asr::engine::{
    format_initial_prompt, sanitize_initial_prompt_override, VoiceEngineWorker,
};
use crate::voice_asr::models::{
    build_model_status, delete_model, download_model_with_url, final_model_path,
    import_offline_model, meta_model_path, model_spec, part_model_path, select_model,
    validate_download_source_config, ModelDownloadTracker,
};
use crate::voice_asr::store::{
    delete_transcript, export_sync_payload, find_cached_model_transcript, import_sync_payload,
    load_device_state, load_servant_transcripts, models_dir, restore_original_transcript,
    save_device_state, save_manual_revision, upsert_model_transcript,
};
use crate::voice_asr::{
    VoiceAsrStatus, VoiceBenchmarkInput, VoiceBenchmarkRecord, VoiceBuildPromptInput,
    VoiceDownloadModelInput, VoiceDownloadSourceConfig, VoiceImportModelInput, VoiceModelId,
    VoiceModelStatus, VoiceModelTranscript, VoicePrepareAudioInput, VoicePreparedAudioInfo,
    VoicePromptPreview, VoiceRestoreOriginalInput, VoiceSaveRevisionInput, VoiceSelectModelResult,
    VoiceServantTranscripts, VoiceSettingsUpdateInput, VoiceSyncImportSummary, VoiceSyncPayload,
    VoiceTranscribeLineInput, VoiceTranscribeResult, VoiceTranscriptRecord, MAX_IDLE_UNLOAD_SECS,
    MIN_IDLE_UNLOAD_SECS,
};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

pub struct VoiceAsrRuntime {
    pub worker: VoiceEngineWorker,
    pub downloads: ModelDownloadTracker,
}

static RUNTIME: OnceLock<VoiceAsrRuntime> = OnceLock::new();

pub fn runtime() -> &'static VoiceAsrRuntime {
    RUNTIME.get_or_init(|| {
        let worker = VoiceEngineWorker::new_default();
        if let Ok(root) = storage_root() {
            let state = load_device_state(&root);
            worker.set_idle_timeout(Duration::from_secs(state.idle_unload_secs));
        }
        VoiceAsrRuntime {
            worker,
            downloads: ModelDownloadTracker::new(),
        }
    })
}

async fn resolve_root() -> Result<PathBuf, String> {
    tokio::task::spawn_blocking(storage_root)
        .await
        .map_err(|e| e.to_string())?
}

pub fn build_status_snapshot(
    data_root: &Path,
    worker: &VoiceEngineWorker,
    downloads: &ModelDownloadTracker,
) -> VoiceAsrStatus {
    let mut state = load_device_state(data_root);
    let loaded_model_id = worker.loaded_model_id();

    // If active model weights were removed externally, clear active flag in status view.
    if let Some(active_id) = state.active_model_id {
        let spec = model_spec(active_id);
        let p = final_model_path(data_root, active_id);
        let ok = p.is_file() && fs::metadata(&p).map(|m| m.len()).unwrap_or(0) == spec.expected_bytes;
        if !ok {
            state.active_model_id = None;
        }
    }

    let models = VoiceModelId::ALL
        .iter()
        .map(|&mid| {
            build_model_status(
                data_root,
                mid,
                state.active_model_id,
                loaded_model_id,
                state.installed_models.get(mid.as_str()),
                downloads,
            )
        })
        .collect();

    let rt_info = worker.runtime_info();
    let (avail_mem, total_mem) = worker.memory_bytes();
    let low_memory_warning = worker.low_memory_warning(state.active_model_id);
    let avail_storage = available_disk_space_bytes(&models_dir(data_root));

    VoiceAsrStatus {
        runtime_available: rt_info.available,
        runtime_path: rt_info.path,
        runtime_version: rt_info.version,
        runtime_error: rt_info.error,
        active_model_id: state.active_model_id,
        loaded_model_id,
        busy: worker.is_busy(),
        download_source: state.download_source,
        models,
        device_benchmarks: state.benchmarks,
        available_storage_bytes: avail_storage.unwrap_or(0),
        available_memory_bytes: avail_mem.unwrap_or(0),
        total_memory_bytes: total_mem.unwrap_or(0),
        low_memory_warning,
        default_use_initial_prompt: state.default_use_initial_prompt,
        idle_unload_secs: state.idle_unload_secs,
    }
}

pub async fn transcribe_line_core(
    data_root: &Path,
    worker: &VoiceEngineWorker,
    input: VoiceTranscribeLineInput,
) -> Result<VoiceTranscribeResult, String> {
    let state = load_device_state(data_root);
    let lang = crate::app_lang::current_app_lang();
    let model_id = input
        .model_id
        .or(state.active_model_id)
        .ok_or_else(|| {
            lang.pick(
                "尚未选择或启用语音转写模型，请先下载并选择 Small 或 Kotoba",
                "尚未選擇或啟用語音轉寫模型，請先下載並選擇 Small 或 Kotoba",
                "No speech transcription model selected. Please download and select Small or Kotoba first.",
                "音声文字起こしモデルが選択されていません。先に Small または Kotoba をダウンロードして選択してください。",
                "음성 전사 모델이 선택되지 않았습니다. 먼저 Small 또는 Kotoba를 다운로드하여 선택하세요.",
            )
            .to_string()
        })?;
    let spec = model_spec(model_id);
    let model_path = final_model_path(data_root, model_id);
    if !model_path.is_file() {
        let name = spec.localized_display_name();
        return Err(match lang {
            crate::app_lang::AppLang::ZhCn => format!("模型 {name} 尚未下载到本地"),
            crate::app_lang::AppLang::ZhTw => format!("模型 {name} 尚未下載到本機"),
            crate::app_lang::AppLang::JaJp => format!("モデル {name} はまだダウンロードされていません"),
            crate::app_lang::AppLang::KoKr => format!("모델 {name}이(가) 아직 다운로드되지 않았습니다"),
            crate::app_lang::AppLang::EnUs => format!("Model {name} has not been downloaded locally yet"),
        });
    }

    let decoded = prepare_and_decode_voice_audio(
        data_root,
        input.svt_id,
        &input.voice_key,
        &input.audio_assets,
        &input.delay,
        input.offline_only,
    )
    .await?;

    let use_prompt = input
        .use_initial_prompt
        .unwrap_or(state.default_use_initial_prompt);

    // Exact cache hit check: (svtId, voiceKey, audioContentSha256, modelId, modelVersion)
    if !input.force_retranscribe {
        if let Some((rec, cached)) = find_cached_model_transcript(
            data_root,
            input.svt_id,
            &input.voice_key,
            &decoded.info.audio_content_sha256,
            model_id,
            spec.revision,
        ) {
            return Ok(VoiceTranscribeResult {
                svt_id: input.svt_id,
                voice_key: input.voice_key,
                model_id,
                model_version: cached.model_version.clone(),
                audio_content_sha256: cached.audio_content_sha256.clone(),
                text: cached.text.clone(),
                unreliable: cached.unreliable,
                unreliable_reasons: cached.unreliable_reasons.clone(),
                used_initial_prompt: cached.used_initial_prompt,
                initial_prompt_used: None,
                from_cache: true,
                audio_duration_ms: cached.audio_duration_ms,
                load_time_ms: 0,
                transcribe_time_ms: cached.transcribe_time_ms,
                segment_count: decoded.info.segment_count,
                chunk_count: 1,
                failed_audio_segments: decoded.info.failed_segments.len(),
                failed_audio_segment_details: decoded.info.failed_segments,
                low_memory_warning: worker.low_memory_warning(Some(model_id)),
                created_at: cached.created_at,
                entry: rec,
            });
        }
    }

    if decoded.pcm_16k.is_empty() && !decoded.info.failed_segments.is_empty() {
        let first_err = decoded.info.failed_segments[0]
            .error
            .clone()
            .unwrap_or_else(|| {
                lang.pick(
                    "音频片段加载失败",
                    "音訊片段載入失敗",
                    "Failed to load audio segment",
                    "音声セグメントの読み込みに失敗しました",
                    "오디오 세그먼트 로드 실패",
                )
                .to_string()
            });
        return Err(format!(
            "{}: {first_err}",
            lang.pick(
                "无法获取可解码的图鉴音频片段",
                "無法取得可解碼的圖鑑音訊片段",
                "Failed to obtain decodable wiki audio segment",
                "デコード可能な図鑑音声セグメントを取得できませんでした",
                "디코딩 가능한 도감 오디오 세그먼트를 가져올 수 없습니다",
            )
        ));
    }

    let initial_prompt = if use_prompt {
        if let Some(ov) = input.initial_prompt_override.as_deref() {
            sanitize_initial_prompt_override(ov)
        } else {
            let terms = collect_servant_prompt_terms(
                input.svt_id,
                &input.group_type,
                &input.related_svt_ids,
            );
            let (p, _) = format_initial_prompt(&terms);
            if p.is_empty() {
                None
            } else {
                Some(p)
            }
        }
    } else {
        None
    };

    let pcm = decoded.pcm_16k;
    let stats = decoded.signal_stats;
    let prompt_for_worker = initial_prompt.clone();
    let task_id = input.task_id.clone();
    let is_batch_item = input.is_batch_item;

    let worker_out = worker
        .transcribe_async(
            model_id,
            model_path,
            pcm,
            stats,
            prompt_for_worker,
            task_id,
            is_batch_item,
        )
        .await?;

    let now = chrono::Utc::now().to_rfc3339();
    let model_transcript = VoiceModelTranscript {
        model_id,
        model_version: spec.revision.to_string(),
        audio_content_sha256: decoded.info.audio_content_sha256.clone(),
        text: worker_out.text.clone(),
        unreliable: worker_out.unreliable,
        unreliable_reasons: worker_out.unreliable_reasons.clone(),
        used_initial_prompt: initial_prompt.is_some(),
        audio_duration_ms: decoded.info.total_duration_ms,
        transcribe_time_ms: worker_out.transcribe_time_ms,
        created_at: now.clone(),
    };

    let entry = upsert_model_transcript(
        data_root,
        input.svt_id,
        &input.voice_key,
        &input.voice_ids,
        model_transcript,
    )?;

    Ok(VoiceTranscribeResult {
        svt_id: input.svt_id,
        voice_key: input.voice_key,
        model_id,
        model_version: spec.revision.to_string(),
        audio_content_sha256: decoded.info.audio_content_sha256,
        text: worker_out.text,
        unreliable: worker_out.unreliable,
        unreliable_reasons: worker_out.unreliable_reasons,
        used_initial_prompt: initial_prompt.is_some(),
        initial_prompt_used: initial_prompt,
        from_cache: false,
        audio_duration_ms: decoded.info.total_duration_ms,
        load_time_ms: worker_out.load_time_ms,
        transcribe_time_ms: worker_out.transcribe_time_ms,
        segment_count: decoded.info.segment_count,
        chunk_count: worker_out.chunk_count,
        failed_audio_segments: decoded.info.failed_segments.len(),
        failed_audio_segment_details: decoded.info.failed_segments,
        low_memory_warning: worker_out.low_memory_warning,
        created_at: now,
        entry,
    })
}

// ============================================================================
// 22 Registered Tauri Commands (camelCase parameters & DTOs)
// ============================================================================

#[tauri::command]
pub async fn fgaa_voice_get_status() -> Result<VoiceAsrStatus, String> {
    let root = resolve_root().await?;
    let rt = runtime();
    tokio::task::spawn_blocking(move || build_status_snapshot(&root, &rt.worker, &rt.downloads))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn fgaa_voice_get_download_source() -> Result<VoiceDownloadSourceConfig, String> {
    let root = resolve_root().await?;
    tokio::task::spawn_blocking(move || load_device_state(&root).download_source)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn fgaa_voice_set_download_source(
    config: VoiceDownloadSourceConfig,
) -> Result<VoiceDownloadSourceConfig, String> {
    let validated = validate_download_source_config(&config)?;
    let root = resolve_root().await?;
    tokio::task::spawn_blocking(move || {
        let mut state = load_device_state(&root);
        state.download_source = validated.clone();
        save_device_state(&root, &state)?;
        Ok(validated)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_voice_update_settings(
    input: VoiceSettingsUpdateInput,
) -> Result<VoiceAsrStatus, String> {
    let root = resolve_root().await?;
    let rt = runtime();
    tokio::task::spawn_blocking(move || {
        let mut state = load_device_state(&root);
        if let Some(v) = input.default_use_initial_prompt {
            state.default_use_initial_prompt = v;
        }
        if let Some(secs) = input.idle_unload_secs {
            let clamped = secs.clamp(MIN_IDLE_UNLOAD_SECS, MAX_IDLE_UNLOAD_SECS);
            state.idle_unload_secs = clamped;
            rt.worker.set_idle_timeout(Duration::from_secs(clamped));
        }
        save_device_state(&root, &state)?;
        Ok(build_status_snapshot(&root, &rt.worker, &rt.downloads))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_voice_download_model(
    app: tauri::AppHandle,
    input: VoiceDownloadModelInput,
) -> Result<VoiceModelStatus, String> {
    let root = resolve_root().await?;
    let rt = runtime();
    let source = match input.source_override {
        Some(ov) => ov,
        None => load_device_state(&root).download_source,
    };
    download_model_with_url(
        &root,
        &rt.worker,
        &rt.downloads,
        input.model_id,
        input.activate_after_download,
        &source,
        None,
        None,
        Some(&app),
    )
    .await
}

#[tauri::command]
pub async fn fgaa_voice_pause_download(model_id: VoiceModelId) -> Result<VoiceModelStatus, String> {
    let root = resolve_root().await?;
    let rt = runtime();
    rt.downloads.request_pause(model_id);
    let state = load_device_state(&root);
    Ok(build_model_status(
        &root,
        model_id,
        state.active_model_id,
        rt.worker.loaded_model_id(),
        state.installed_models.get(model_id.as_str()),
        &rt.downloads,
    ))
}

#[tauri::command]
pub async fn fgaa_voice_cancel_download(
    model_id: VoiceModelId,
    delete_partial: Option<bool>,
) -> Result<VoiceModelStatus, String> {
    let root = resolve_root().await?;
    let rt = runtime();
    let should_delete = delete_partial.unwrap_or(false);
    let was_in_flight = rt.downloads.request_cancel(model_id, should_delete);
    if should_delete && !was_in_flight {
        let _ = fs::remove_file(part_model_path(&root, model_id));
        let _ = fs::remove_file(meta_model_path(&root, model_id));
        rt.downloads.clear(model_id);
    }
    let state = load_device_state(&root);
    Ok(build_model_status(
        &root,
        model_id,
        state.active_model_id,
        rt.worker.loaded_model_id(),
        state.installed_models.get(model_id.as_str()),
        &rt.downloads,
    ))
}

#[tauri::command]
pub async fn fgaa_voice_import_model(
    input: VoiceImportModelInput,
) -> Result<VoiceModelStatus, String> {
    let root = resolve_root().await?;
    let rt = runtime();
    tokio::task::spawn_blocking(move || {
        import_offline_model(
            &root,
            &rt.worker,
            &rt.downloads,
            input.model_id,
            Path::new(&input.source_path),
            input.activate_after_import,
            None,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_voice_select_model(
    model_id: Option<VoiceModelId>,
) -> Result<VoiceSelectModelResult, String> {
    let root = resolve_root().await?;
    let rt = runtime();
    tokio::task::spawn_blocking(move || select_model(&root, &rt.worker, model_id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_voice_delete_model(model_id: VoiceModelId) -> Result<VoiceAsrStatus, String> {
    let root = resolve_root().await?;
    let rt = runtime();
    tokio::task::spawn_blocking(move || {
        delete_model(&root, &rt.worker, &rt.downloads, model_id)?;
        Ok(build_status_snapshot(&root, &rt.worker, &rt.downloads))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_voice_unload_model() -> Result<bool, String> {
    let rt = runtime();
    tokio::task::spawn_blocking(move || rt.worker.unload())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn fgaa_voice_prepare_audio(
    input: VoicePrepareAudioInput,
) -> Result<VoicePreparedAudioInfo, String> {
    let root = resolve_root().await?;
    let decoded = prepare_and_decode_voice_audio(
        &root,
        input.svt_id,
        &input.voice_key,
        &input.audio_assets,
        &input.delay,
        input.offline_only,
    )
    .await?;
    Ok(decoded.info)
}

#[tauri::command]
pub async fn fgaa_voice_build_prompt(
    input: VoiceBuildPromptInput,
) -> Result<VoicePromptPreview, String> {
    tokio::task::spawn_blocking(move || {
        let raw_terms =
            collect_servant_prompt_terms(input.svt_id, &input.group_type, &input.related_svt_ids);
        let (prompt, terms) = format_initial_prompt(&raw_terms);
        VoicePromptPreview { prompt, terms }
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn fgaa_voice_transcribe_line(
    input: VoiceTranscribeLineInput,
) -> Result<VoiceTranscribeResult, String> {
    let root = resolve_root().await?;
    let rt = runtime();
    transcribe_line_core(&root, &rt.worker, input).await
}

#[tauri::command]
pub async fn fgaa_voice_benchmark(
    input: VoiceBenchmarkInput,
) -> Result<VoiceBenchmarkRecord, String> {
    let root = resolve_root().await?;
    let rt = runtime();
    // Unload resident model first so benchmark captures real cold load time for this device.
    let _ = tokio::task::spawn_blocking(move || rt.worker.unload()).await;

    let res = transcribe_line_core(
        &root,
        &rt.worker,
        VoiceTranscribeLineInput {
            svt_id: input.svt_id,
            voice_key: input.voice_key.clone(),
            voice_ids: Vec::new(),
            group_type: input.group_type,
            audio_assets: input.audio_assets,
            delay: input.delay,
            model_id: input.model_id,
            use_initial_prompt: input.use_initial_prompt,
            initial_prompt_override: None,
            related_svt_ids: input.related_svt_ids,
            force_retranscribe: true,
            offline_only: false,
            task_id: None,
            is_batch_item: false,
        },
    )
    .await?;

    let record = VoiceBenchmarkRecord {
        model_id: res.model_id,
        model_version: res.model_version,
        svt_id: input.svt_id,
        voice_key: input.voice_key,
        audio_duration_ms: res.audio_duration_ms,
        load_time_ms: res.load_time_ms,
        transcribe_time_ms: res.transcribe_time_ms,
        text: res.text,
        unreliable: res.unreliable,
        unreliable_reasons: res.unreliable_reasons,
        tested_at: chrono::Utc::now().to_rfc3339(),
    };

    let rec_clone = record.clone();
    tokio::task::spawn_blocking(move || {
        let mut state = load_device_state(&root);
        state
            .benchmarks
            .insert(rec_clone.model_id.as_str().to_string(), rec_clone);
        save_device_state(&root, &state)
    })
    .await
    .map_err(|e| e.to_string())??;

    Ok(record)
}

#[tauri::command]
pub async fn fgaa_voice_cancel_transcription(task_id: Option<String>) -> Result<bool, String> {
    let rt = runtime();
    Ok(rt.worker.cancel_transcription(task_id.as_deref()))
}

#[tauri::command]
pub async fn fgaa_voice_list_transcripts(svt_id: i64) -> Result<VoiceServantTranscripts, String> {
    let root = resolve_root().await?;
    tokio::task::spawn_blocking(move || load_servant_transcripts(&root, svt_id))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn fgaa_voice_save_revision(
    input: VoiceSaveRevisionInput,
) -> Result<VoiceTranscriptRecord, String> {
    let root = resolve_root().await?;
    tokio::task::spawn_blocking(move || {
        save_manual_revision(
            &root,
            input.svt_id,
            &input.voice_key,
            &input.revised_text,
            input.base_model_id,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_voice_restore_original(
    input: VoiceRestoreOriginalInput,
) -> Result<VoiceTranscriptRecord, String> {
    let root = resolve_root().await?;
    tokio::task::spawn_blocking(move || {
        restore_original_transcript(
            &root,
            input.svt_id,
            &input.voice_key,
            input.preferred_model_id,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_voice_delete_transcript(
    svt_id: i64,
    voice_key: String,
    model_id: Option<VoiceModelId>,
) -> Result<bool, String> {
    let root = resolve_root().await?;
    tokio::task::spawn_blocking(move || delete_transcript(&root, svt_id, &voice_key, model_id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_voice_export_sync_payload() -> Result<VoiceSyncPayload, String> {
    let root = resolve_root().await?;
    tokio::task::spawn_blocking(move || export_sync_payload(&root))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_voice_import_sync_payload(
    payload: VoiceSyncPayload,
    merge: Option<bool>,
) -> Result<VoiceSyncImportSummary, String> {
    let root = resolve_root().await?;
    tokio::task::spawn_blocking(move || import_sync_payload(&root, payload, merge.unwrap_or(true)))
        .await
        .map_err(|e| e.to_string())?
}
