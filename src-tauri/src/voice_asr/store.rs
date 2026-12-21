//! Persistence for device-local Whisper model state, benchmarks, and per-servant
//! voice transcripts / manual revisions (plus pure-text WebDAV sync export/import).

use crate::fgaa_storage::atomic_write;
use crate::voice_asr::{
    VoiceBenchmarkRecord, VoiceDownloadSourceConfig, VoiceManualRevision, VoiceModelId,
    VoiceModelTranscript, VoiceServantTranscripts, VoiceSyncImportSummary, VoiceSyncPayload,
    VoiceTranscriptRecord, DEFAULT_IDLE_UNLOAD_SECS, MAX_IDLE_UNLOAD_SECS, MIN_IDLE_UNLOAD_SECS,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

pub const VOICE_SYNC_SCHEMA_VERSION: u32 = 1;
const DEVICE_STATE_SCHEMA_VERSION: u32 = 1;
const TRANSCRIPTS_SCHEMA_VERSION: u32 = 1;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledModelMeta {
    pub model_id: VoiceModelId,
    pub revision: String,
    pub sha256: String,
    pub size_bytes: u64,
    pub source_label: String,
    pub installed_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceDeviceState {
    #[serde(default = "default_device_schema_version")]
    pub schema_version: u32,
    #[serde(default)]
    pub active_model_id: Option<VoiceModelId>,
    #[serde(default)]
    pub download_source: VoiceDownloadSourceConfig,
    #[serde(default)]
    pub installed_models: BTreeMap<String, InstalledModelMeta>,
    #[serde(default)]
    pub benchmarks: BTreeMap<String, VoiceBenchmarkRecord>,
    #[serde(default = "default_true")]
    pub default_use_initial_prompt: bool,
    #[serde(default = "default_idle_unload")]
    pub idle_unload_secs: u64,
}

fn default_device_schema_version() -> u32 {
    DEVICE_STATE_SCHEMA_VERSION
}

fn default_true() -> bool {
    true
}

fn default_idle_unload() -> u64 {
    DEFAULT_IDLE_UNLOAD_SECS
}

impl Default for VoiceDeviceState {
    fn default() -> Self {
        Self {
            schema_version: DEVICE_STATE_SCHEMA_VERSION,
            active_model_id: None,
            download_source: VoiceDownloadSourceConfig::default(),
            installed_models: BTreeMap::new(),
            benchmarks: BTreeMap::new(),
            default_use_initial_prompt: true,
            idle_unload_secs: DEFAULT_IDLE_UNLOAD_SECS,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ServantTranscriptFile {
    #[serde(default = "default_transcripts_schema")]
    schema_version: u32,
    svt_id: i64,
    #[serde(default)]
    records: BTreeMap<String, VoiceTranscriptRecord>,
}

fn default_transcripts_schema() -> u32 {
    TRANSCRIPTS_SCHEMA_VERSION
}

pub fn voice_root_dir(data_root: &Path) -> PathBuf {
    data_root.join("data").join("fgaa").join("voice-asr")
}

pub fn models_dir(data_root: &Path) -> PathBuf {
    voice_root_dir(data_root).join("models")
}

pub fn downloads_dir(data_root: &Path) -> PathBuf {
    voice_root_dir(data_root).join("downloads")
}

pub fn audio_cache_dir(data_root: &Path) -> PathBuf {
    data_root
        .join("chaldea-data")
        .join("voice-audio-cache")
}

pub fn transcripts_dir(data_root: &Path) -> PathBuf {
    voice_root_dir(data_root).join("transcripts")
}

fn device_state_path(data_root: &Path) -> PathBuf {
    voice_root_dir(data_root).join("device-state.json")
}

fn servant_transcript_path(data_root: &Path, svt_id: i64) -> PathBuf {
    transcripts_dir(data_root).join(format!("svt_{svt_id}.json"))
}

pub fn load_device_state(data_root: &Path) -> VoiceDeviceState {
    let path = device_state_path(data_root);
    let Ok(raw) = fs::read_to_string(&path) else {
        return VoiceDeviceState::default();
    };
    let mut state: VoiceDeviceState = serde_json::from_str(&raw).unwrap_or_default();
    state.idle_unload_secs = state
        .idle_unload_secs
        .clamp(MIN_IDLE_UNLOAD_SECS, MAX_IDLE_UNLOAD_SECS);
    state
}

pub fn save_device_state(data_root: &Path, state: &VoiceDeviceState) -> Result<(), String> {
    use crate::app_lang::tr;
    let path = device_state_path(data_root);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| {
            format!(
                "{}: {e}",
                tr("创建语音转写配置目录失败", "建立語音轉寫設定目錄失敗", "Failed to create voice transcription config directory", "音声文字起こし設定ディレクトリの作成に失敗", "음성 전사 설정 디렉터리 생성 실패")
            )
        })?;
    }
    let json = serde_json::to_string_pretty(state).map_err(|e| {
        format!(
            "{}: {e}",
            tr("序列化语音转写设备状态失败", "序列化語音轉寫裝置狀態失敗", "Failed to serialize voice transcription device state", "音声文字起こしデバイス状態のシリアライズに失敗", "음성 전사 장치 상태 직렬화 실패")
        )
    })?;
    atomic_write(&path, &json)
}

pub fn load_servant_transcripts(data_root: &Path, svt_id: i64) -> VoiceServantTranscripts {
    let path = servant_transcript_path(data_root, svt_id);
    let Ok(raw) = fs::read_to_string(&path) else {
        return VoiceServantTranscripts {
            svt_id,
            records: BTreeMap::new(),
        };
    };
    match serde_json::from_str::<ServantTranscriptFile>(&raw) {
        Ok(file) => VoiceServantTranscripts {
            svt_id,
            records: file.records,
        },
        Err(_) => VoiceServantTranscripts {
            svt_id,
            records: BTreeMap::new(),
        },
    }
}

pub fn save_servant_transcripts(
    data_root: &Path,
    data: &VoiceServantTranscripts,
) -> Result<(), String> {
    use crate::app_lang::tr;
    let path = servant_transcript_path(data_root, data.svt_id);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| {
            format!(
                "{}: {e}",
                tr("创建字幕缓存目录失败", "建立字幕快取目錄失敗", "Failed to create transcript cache directory", "字幕キャッシュディレクトリの作成に失敗", "자막 캐시 디렉터리 생성 실패")
            )
        })?;
    }
    let file = ServantTranscriptFile {
        schema_version: TRANSCRIPTS_SCHEMA_VERSION,
        svt_id: data.svt_id,
        records: data.records.clone(),
    };
    let json = serde_json::to_string_pretty(&file).map_err(|e| {
        format!(
            "{}: {e}",
            tr("序列化字幕记录失败", "序列化字幕記錄失敗", "Failed to serialize transcript record", "字幕レコードのシリアライズに失敗", "자막 기록 직렬화 실패")
        )
    })?;
    atomic_write(&path, &json)
}

/// Look up an exact cached model transcript matching `(svtId, voiceKey, audioContentSha256, modelId, modelVersion)`.
pub fn find_cached_model_transcript(
    data_root: &Path,
    svt_id: i64,
    voice_key: &str,
    audio_content_sha256: &str,
    model_id: VoiceModelId,
    model_version: &str,
) -> Option<(VoiceTranscriptRecord, VoiceModelTranscript)> {
    let all = load_servant_transcripts(data_root, svt_id);
    let rec = all.records.get(voice_key)?;
    let model_res = rec.results_by_model.get(model_id.as_str())?;
    if model_res.audio_content_sha256 == audio_content_sha256
        && model_res.model_version == model_version
    {
        return Some((rec.clone(), model_res.clone()));
    }
    None
}

/// Upsert a model transcription result while preserving other model results AND any existing
/// manual revision (never overwriting upstream subtitles).
pub fn upsert_model_transcript(
    data_root: &Path,
    svt_id: i64,
    voice_key: &str,
    voice_ids: &[String],
    transcript: VoiceModelTranscript,
) -> Result<VoiceTranscriptRecord, String> {
    let mut all = load_servant_transcripts(data_root, svt_id);
    let now = chrono::Utc::now().to_rfc3339();
    let rec = all
        .records
        .entry(voice_key.to_string())
        .or_insert_with(|| VoiceTranscriptRecord {
            svt_id,
            voice_key: voice_key.to_string(),
            voice_ids: voice_ids.to_vec(),
            audio_content_sha256: transcript.audio_content_sha256.clone(),
            results_by_model: BTreeMap::new(),
            preferred_model_id: Some(transcript.model_id),
            manual_revision: None,
            updated_at: now.clone(),
        });

    if !voice_ids.is_empty() {
        rec.voice_ids = voice_ids.to_vec();
    }
    rec.audio_content_sha256 = transcript.audio_content_sha256.clone();
    rec.results_by_model
        .insert(transcript.model_id.as_str().to_string(), transcript.clone());
    if rec.preferred_model_id.is_none() {
        rec.preferred_model_id = Some(transcript.model_id);
    }
    rec.updated_at = now;

    let out = rec.clone();
    save_servant_transcripts(data_root, &all)?;
    Ok(out)
}

/// Save a user manual revision without destroying the underlying ASR model results or upstream subtitles.
pub fn save_manual_revision(
    data_root: &Path,
    svt_id: i64,
    voice_key: &str,
    revised_text: &str,
    base_model_id: Option<VoiceModelId>,
) -> Result<VoiceTranscriptRecord, String> {
    let trimmed = revised_text.trim();
    if trimmed.is_empty() {
        return Err(crate::app_lang::tr(
            "修订内容不能为空；如需恢复原文请使用恢复操作",
            "修訂內容不能為空；如需恢復原文請使用恢復操作",
            "Revised text cannot be empty; use Restore to revert to the original transcript",
            "修正内容は空にできません。原文に戻す場合は復元操作を使用してください",
            "수정 내용은 비워 둘 수 없습니다. 원문으로 되돌리려면 복원 기능을 사용하세요",
        )
        .to_string());
    }
    let mut all = load_servant_transcripts(data_root, svt_id);
    let now = chrono::Utc::now().to_rfc3339();
    let rec = all
        .records
        .entry(voice_key.to_string())
        .or_insert_with(|| VoiceTranscriptRecord {
            svt_id,
            voice_key: voice_key.to_string(),
            voice_ids: Vec::new(),
            audio_content_sha256: String::new(),
            results_by_model: BTreeMap::new(),
            preferred_model_id: base_model_id,
            manual_revision: None,
            updated_at: now.clone(),
        });

    rec.manual_revision = Some(VoiceManualRevision {
        text: trimmed.to_string(),
        base_model_id: base_model_id.or(rec.preferred_model_id),
        updated_at: now.clone(),
    });
    if let Some(m) = base_model_id {
        rec.preferred_model_id = Some(m);
    }
    rec.updated_at = now;

    let out = rec.clone();
    save_servant_transcripts(data_root, &all)?;
    Ok(out)
}

/// Clear manual revision and restore original ASR output (optionally choosing preferred model).
pub fn restore_original_transcript(
    data_root: &Path,
    svt_id: i64,
    voice_key: &str,
    preferred_model_id: Option<VoiceModelId>,
) -> Result<VoiceTranscriptRecord, String> {
    let mut all = load_servant_transcripts(data_root, svt_id);
    let rec = all.records.get_mut(voice_key).ok_or_else(|| {
        match crate::app_lang::current_app_lang() {
            crate::app_lang::AppLang::ZhCn => format!("未找到语音条目 {voice_key} 的本地转写记录"),
            crate::app_lang::AppLang::ZhTw => format!("未找到語音項目 {voice_key} 的本機轉寫記錄"),
            crate::app_lang::AppLang::EnUs => format!("No local transcript record found for voice line {voice_key}"),
            crate::app_lang::AppLang::JaJp => format!("ボイス項目 {voice_key} のローカル文字起こし記録が見つかりません"),
            crate::app_lang::AppLang::KoKr => format!("음성 항목 {voice_key}의 로컬 전사 기록을 찾을 수 없습니다"),
        }
    })?;
    rec.manual_revision = None;
    if let Some(m) = preferred_model_id {
        if rec.results_by_model.contains_key(m.as_str()) {
            rec.preferred_model_id = Some(m);
        }
    }
    rec.updated_at = chrono::Utc::now().to_rfc3339();
    let out = rec.clone();
    save_servant_transcripts(data_root, &all)?;
    Ok(out)
}

/// Delete a single model result or the entire local transcript entry (never touches upstream subtitle).
pub fn delete_transcript(
    data_root: &Path,
    svt_id: i64,
    voice_key: &str,
    model_id: Option<VoiceModelId>,
) -> Result<bool, String> {
    let mut all = load_servant_transcripts(data_root, svt_id);
    let changed = match model_id {
        Some(mid) => {
            if let Some(rec) = all.records.get_mut(voice_key) {
                let removed = rec.results_by_model.remove(mid.as_str()).is_some();
                if removed {
                    if rec.preferred_model_id == Some(mid) {
                        rec.preferred_model_id = rec
                            .results_by_model
                            .keys()
                            .next()
                            .and_then(|k| VoiceModelId::from_str_id(k));
                    }
                    rec.updated_at = chrono::Utc::now().to_rfc3339();
                    if rec.results_by_model.is_empty() && rec.manual_revision.is_none() {
                        all.records.remove(voice_key);
                    }
                }
                removed
            } else {
                false
            }
        }
        None => all.records.remove(voice_key).is_some(),
    };
    if changed {
        save_servant_transcripts(data_root, &all)?;
    }
    Ok(changed)
}

/// Export pure-text saved transcripts and manual revisions across all servants for optional WebDAV sync.
/// Strictly excludes model binaries, download metadata, audio caches, benchmarks, and task progress.
pub fn export_sync_payload(data_root: &Path) -> Result<VoiceSyncPayload, String> {
    let dir = transcripts_dir(data_root);
    let mut records = Vec::new();
    if dir.is_dir() {
        let entries = fs::read_dir(&dir).map_err(|e| {
            format!(
                "{}: {e}",
                crate::app_lang::tr("读取字幕目录失败", "讀取字幕目錄失敗", "Failed to read transcripts directory", "字幕ディレクトリの読み込みに失敗", "자막 디렉터리 읽기 실패")
            )
        })?;
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|s| s.to_str()) != Some("json") {
                continue;
            }
            if let Ok(raw) = fs::read_to_string(&path) {
                if let Ok(file) = serde_json::from_str::<ServantTranscriptFile>(&raw) {
                    for rec in file.records.into_values() {
                        if !rec.results_by_model.is_empty() || rec.manual_revision.is_some() {
                            records.push(rec);
                        }
                    }
                }
            }
        }
    }
    records.sort_by(|a, b| a.svt_id.cmp(&b.svt_id).then_with(|| a.voice_key.cmp(&b.voice_key)));
    Ok(VoiceSyncPayload {
        schema_version: VOICE_SYNC_SCHEMA_VERSION,
        exported_at: chrono::Utc::now().to_rfc3339(),
        records,
    })
}

/// Import pure-text transcripts & revisions from a WebDAV sync payload.
/// When `merge` is true, merges model results and chooses the newer manual revision by `updated_at`.
pub fn import_sync_payload(
    data_root: &Path,
    payload: VoiceSyncPayload,
    merge: bool,
) -> Result<VoiceSyncImportSummary, String> {
    if payload.schema_version != VOICE_SYNC_SCHEMA_VERSION {
        return Err(format!(
            "{}: {}",
            crate::app_lang::tr(
                "不支持的语音字幕同步格式版本",
                "不支援的語音字幕同步格式版本",
                "Unsupported voice transcript sync schema version",
                "非対応の音声字幕同期フォーマットバージョン",
                "지원하지 않는 음성 자막 동기화 형식 버전",
            ),
            payload.schema_version
        ));
    }

    let mut by_svt: BTreeMap<i64, Vec<VoiceTranscriptRecord>> = BTreeMap::new();
    for rec in payload.records {
        if rec.svt_id <= 0 || rec.voice_key.trim().is_empty() {
            continue;
        }
        by_svt.entry(rec.svt_id).or_default().push(rec);
    }

    let mut touched_servants = BTreeSet::new();
    let mut imported_records = 0usize;
    let mut merged_records = 0usize;
    let mut skipped_records = 0usize;

    for (svt_id, incoming_list) in by_svt {
        let mut local = if merge {
            load_servant_transcripts(data_root, svt_id)
        } else {
            VoiceServantTranscripts {
                svt_id,
                records: BTreeMap::new(),
            }
        };
        let mut modified = !merge;

        for incoming in incoming_list {
            if let Some(existing) = local.records.get_mut(&incoming.voice_key) {
                let mut changed = false;
                for (mid, inc_res) in incoming.results_by_model {
                    match existing.results_by_model.get(&mid) {
                        Some(cur) if cur.created_at >= inc_res.created_at => {}
                        _ => {
                            existing.results_by_model.insert(mid, inc_res);
                            changed = true;
                        }
                    }
                }
                if let Some(inc_rev) = incoming.manual_revision {
                    let take_inc = match &existing.manual_revision {
                        Some(cur_rev) => inc_rev.updated_at > cur_rev.updated_at,
                        None => true,
                    };
                    if take_inc {
                        existing.manual_revision = Some(inc_rev);
                        changed = true;
                    }
                }
                if existing.voice_ids.is_empty() && !incoming.voice_ids.is_empty() {
                    existing.voice_ids = incoming.voice_ids;
                    changed = true;
                }
                if existing.audio_content_sha256.is_empty() && !incoming.audio_content_sha256.is_empty() {
                    existing.audio_content_sha256 = incoming.audio_content_sha256;
                    changed = true;
                }
                if changed {
                    if incoming.updated_at > existing.updated_at {
                        existing.updated_at = incoming.updated_at;
                    }
                    merged_records += 1;
                    modified = true;
                } else {
                    skipped_records += 1;
                }
            } else {
                local.records.insert(incoming.voice_key.clone(), incoming);
                imported_records += 1;
                modified = true;
            }
        }

        if modified {
            save_servant_transcripts(data_root, &local)?;
            touched_servants.insert(svt_id);
        }
    }

    Ok(VoiceSyncImportSummary {
        imported_servants: touched_servants.len(),
        imported_records,
        merged_records,
        skipped_records,
    })
}
