//! Phase 4: Local Servant Voice Transcription (Chaldea Wiki only) powered by `whisper.cpp`.
//!
//! Scope strictly limited to Chaldea Wiki servant voice audio URLs/cache — never captures
//! microphone, system audio, or live game audio.

pub mod audio;
pub mod commands;
pub mod engine;
pub mod models;
pub mod store;

#[cfg(test)]
mod tests;

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;

pub const VOICE_DOWNLOAD_PROGRESS_EVENT: &str = "fgaa-voice-download-progress";
pub const DEFAULT_IDLE_UNLOAD_SECS: u64 = 180;
pub const MIN_IDLE_UNLOAD_SECS: u64 = 15;
pub const MAX_IDLE_UNLOAD_SECS: u64 = 3600;

/// Supported pinned Whisper model identifiers.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VoiceModelId {
    Small,
    Kotoba,
}

impl VoiceModelId {
    pub const ALL: [VoiceModelId; 2] = [VoiceModelId::Small, VoiceModelId::Kotoba];

    pub fn as_str(self) -> &'static str {
        match self {
            VoiceModelId::Small => "small",
            VoiceModelId::Kotoba => "kotoba",
        }
    }

    pub fn from_str_id(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "small" => Some(VoiceModelId::Small),
            "kotoba" => Some(VoiceModelId::Kotoba),
            _ => None,
        }
    }
}

/// Independent Hugging Face download source provider (completely decoupled from GitHub proxy).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum VoiceDownloadProvider {
    #[default]
    Huggingface,
    HfMirror,
    Custom,
}

impl VoiceDownloadProvider {
    pub fn display_label(self) -> &'static str {
        let lang = crate::app_lang::current_app_lang();
        match self {
            VoiceDownloadProvider::Huggingface => lang.pick(
                "Hugging Face 官方",
                "Hugging Face 官方",
                "Hugging Face Official",
                "Hugging Face 公式",
                "Hugging Face 공식",
            ),
            VoiceDownloadProvider::HfMirror => "HF-Mirror",
            VoiceDownloadProvider::Custom => lang.pick(
                "自定义 HTTPS 源",
                "自訂 HTTPS 來源",
                "Custom HTTPS Source",
                "カスタム HTTPS ソース",
                "사용자 지정 HTTPS 소스",
            ),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceDownloadSourceConfig {
    #[serde(default)]
    pub provider: VoiceDownloadProvider,
    #[serde(default)]
    pub custom_base_url: Option<String>,
    /// Per docs/ai/servant-voice-transcription.md initial probe: HF-Mirror stays manual-only
    /// by default until full package & resume verification passes.
    #[serde(default)]
    pub allow_auto_fallback: bool,
}

impl Default for VoiceDownloadSourceConfig {
    fn default() -> Self {
        Self {
            provider: VoiceDownloadProvider::Huggingface,
            custom_base_url: None,
            allow_auto_fallback: false,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceDownloadProgressEvent {
    pub model_id: VoiceModelId,
    /// "preparing" | "downloading" | "verifying" | "trial_loading" | "publishing" | "completed" | "paused" | "cancelled" | "error"
    pub phase: String,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub speed_bytes_per_sec: u64,
    pub source_url: String,
    pub provider: VoiceDownloadProvider,
    pub resumed: bool,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub missing_storage_bytes: Option<u64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceModelStatus {
    pub id: VoiceModelId,
    pub display_name: String,
    pub actual_model_name: String,
    pub filename: String,
    pub repo: String,
    pub revision: String,
    pub expected_bytes: u64,
    pub sha256: String,
    pub recommended_free_storage_bytes: u64,
    pub recommended_free_memory_bytes: u64,
    /// "not_downloaded" | "downloading" | "paused" | "verifying" | "ready" | "error"
    pub state: String,
    pub installed: bool,
    pub active: bool,
    pub loaded: bool,
    pub local_bytes: u64,
    pub partial_bytes: u64,
    #[serde(default)]
    pub source_label: Option<String>,
    #[serde(default)]
    pub local_path: Option<String>,
    #[serde(default)]
    pub installed_at: Option<String>,
    #[serde(default)]
    pub last_error: Option<String>,
    #[serde(default)]
    pub missing_storage_bytes: Option<u64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceBenchmarkRecord {
    pub model_id: VoiceModelId,
    pub model_version: String,
    pub svt_id: i64,
    pub voice_key: String,
    pub audio_duration_ms: u64,
    pub load_time_ms: u64,
    pub transcribe_time_ms: u64,
    pub text: String,
    pub unreliable: bool,
    #[serde(default)]
    pub unreliable_reasons: Vec<String>,
    pub tested_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceAsrStatus {
    pub runtime_available: bool,
    #[serde(default)]
    pub runtime_path: Option<String>,
    #[serde(default)]
    pub runtime_version: Option<String>,
    #[serde(default)]
    pub runtime_error: Option<String>,
    #[serde(default)]
    pub active_model_id: Option<VoiceModelId>,
    #[serde(default)]
    pub loaded_model_id: Option<VoiceModelId>,
    pub busy: bool,
    pub download_source: VoiceDownloadSourceConfig,
    pub models: Vec<VoiceModelStatus>,
    #[serde(default)]
    pub device_benchmarks: BTreeMap<String, VoiceBenchmarkRecord>,
    pub available_storage_bytes: u64,
    pub available_memory_bytes: u64,
    pub total_memory_bytes: u64,
    pub low_memory_warning: bool,
    pub default_use_initial_prompt: bool,
    pub idle_unload_secs: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceSettingsUpdateInput {
    #[serde(default)]
    pub default_use_initial_prompt: Option<bool>,
    #[serde(default)]
    pub idle_unload_secs: Option<u64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceDownloadModelInput {
    pub model_id: VoiceModelId,
    #[serde(default)]
    pub activate_after_download: bool,
    #[serde(default)]
    pub source_override: Option<VoiceDownloadSourceConfig>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceImportModelInput {
    pub model_id: VoiceModelId,
    pub source_path: String,
    #[serde(default)]
    pub activate_after_import: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceSelectModelResult {
    pub ok: bool,
    #[serde(default)]
    pub active_model_id: Option<VoiceModelId>,
    #[serde(default)]
    pub previous_model_id: Option<VoiceModelId>,
    #[serde(default)]
    pub load_time_ms: Option<u64>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceAudioSegmentStatus {
    pub index: usize,
    pub url: String,
    pub cached: bool,
    #[serde(default)]
    pub local_path: Option<String>,
    pub size_bytes: u64,
    pub delay_secs: f64,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoicePrepareAudioInput {
    pub svt_id: i64,
    pub voice_key: String,
    #[serde(default)]
    pub audio_assets: Vec<String>,
    #[serde(default)]
    pub delay: Vec<f64>,
    #[serde(default)]
    pub offline_only: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoicePreparedAudioInfo {
    pub svt_id: i64,
    pub voice_key: String,
    pub audio_content_sha256: String,
    pub total_duration_ms: u64,
    pub segment_count: usize,
    #[serde(default)]
    pub cached_segments: Vec<VoiceAudioSegmentStatus>,
    #[serde(default)]
    pub failed_segments: Vec<VoiceAudioSegmentStatus>,
    pub all_cached: bool,
    pub is_empty_track: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceBuildPromptInput {
    pub svt_id: i64,
    #[serde(default)]
    pub group_type: String,
    #[serde(default)]
    pub related_svt_ids: Vec<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoicePromptPreview {
    pub prompt: String,
    #[serde(default)]
    pub terms: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceTranscribeLineInput {
    pub svt_id: i64,
    pub voice_key: String,
    #[serde(default)]
    pub voice_ids: Vec<String>,
    #[serde(default)]
    pub group_type: String,
    #[serde(default)]
    pub audio_assets: Vec<String>,
    #[serde(default)]
    pub delay: Vec<f64>,
    #[serde(default)]
    pub model_id: Option<VoiceModelId>,
    #[serde(default)]
    pub use_initial_prompt: Option<bool>,
    #[serde(default)]
    pub initial_prompt_override: Option<String>,
    #[serde(default)]
    pub related_svt_ids: Vec<i64>,
    #[serde(default)]
    pub force_retranscribe: bool,
    #[serde(default)]
    pub offline_only: bool,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub is_batch_item: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceBenchmarkInput {
    pub svt_id: i64,
    pub voice_key: String,
    #[serde(default)]
    pub group_type: String,
    #[serde(default)]
    pub audio_assets: Vec<String>,
    #[serde(default)]
    pub delay: Vec<f64>,
    #[serde(default)]
    pub model_id: Option<VoiceModelId>,
    #[serde(default)]
    pub use_initial_prompt: Option<bool>,
    #[serde(default)]
    pub related_svt_ids: Vec<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceModelTranscript {
    pub model_id: VoiceModelId,
    pub model_version: String,
    pub audio_content_sha256: String,
    pub text: String,
    pub unreliable: bool,
    #[serde(default)]
    pub unreliable_reasons: Vec<String>,
    pub used_initial_prompt: bool,
    pub audio_duration_ms: u64,
    pub transcribe_time_ms: u64,
    pub created_at: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceManualRevision {
    pub text: String,
    #[serde(default)]
    pub base_model_id: Option<VoiceModelId>,
    pub updated_at: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceTranscriptRecord {
    pub svt_id: i64,
    pub voice_key: String,
    #[serde(default)]
    pub voice_ids: Vec<String>,
    #[serde(default)]
    pub audio_content_sha256: String,
    #[serde(default)]
    pub results_by_model: BTreeMap<String, VoiceModelTranscript>,
    #[serde(default)]
    pub preferred_model_id: Option<VoiceModelId>,
    #[serde(default)]
    pub manual_revision: Option<VoiceManualRevision>,
    pub updated_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceTranscribeResult {
    pub svt_id: i64,
    pub voice_key: String,
    pub model_id: VoiceModelId,
    pub model_version: String,
    pub audio_content_sha256: String,
    pub text: String,
    pub unreliable: bool,
    #[serde(default)]
    pub unreliable_reasons: Vec<String>,
    pub used_initial_prompt: bool,
    #[serde(default)]
    pub initial_prompt_used: Option<String>,
    pub from_cache: bool,
    pub audio_duration_ms: u64,
    pub load_time_ms: u64,
    pub transcribe_time_ms: u64,
    pub segment_count: usize,
    pub chunk_count: usize,
    pub failed_audio_segments: usize,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub failed_audio_segment_details: Vec<VoiceAudioSegmentStatus>,
    pub low_memory_warning: bool,
    pub created_at: String,
    pub entry: VoiceTranscriptRecord,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceServantTranscripts {
    pub svt_id: i64,
    #[serde(default)]
    pub records: BTreeMap<String, VoiceTranscriptRecord>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceSaveRevisionInput {
    pub svt_id: i64,
    pub voice_key: String,
    pub revised_text: String,
    #[serde(default)]
    pub base_model_id: Option<VoiceModelId>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceRestoreOriginalInput {
    pub svt_id: i64,
    pub voice_key: String,
    #[serde(default)]
    pub preferred_model_id: Option<VoiceModelId>,
}

/// Pure-text WebDAV sync payload for servant voice transcripts and manual revisions.
/// Strictly excludes model weights, download state, original audio cache, benchmarks, and batch progress.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceSyncPayload {
    pub schema_version: u32,
    pub exported_at: String,
    #[serde(default)]
    pub records: Vec<VoiceTranscriptRecord>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceSyncImportSummary {
    pub imported_servants: usize,
    pub imported_records: usize,
    pub merged_records: usize,
    pub skipped_records: usize,
}

/// Resolve the native `fgaa_whisper` shared library path across desktop, Android, and dev builds.
pub fn resolve_whisper_library_path() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("FGAA_WHISPER_LIB") {
        let p = PathBuf::from(explicit.trim());
        if p.is_file() {
            return Some(p);
        }
    }

    #[cfg(target_os = "windows")]
    let lib_name = "fgaa_whisper.dll";
    #[cfg(target_os = "macos")]
    let lib_name = "libfgaa_whisper.dylib";
    #[cfg(all(unix, not(target_os = "macos")))]
    let lib_name = "libfgaa_whisper.so";

    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(exe_dir) = crate::commands::utils::get_exe_directory() {
        candidates.push(exe_dir.join(lib_name));
        candidates.push(exe_dir.join("bin").join(lib_name));
        candidates.push(exe_dir.join("native").join(lib_name));
    }
    if let Ok(data_dir) = crate::commands::utils::get_app_data_dir() {
        candidates.push(data_dir.join("native").join(lib_name));
        candidates.push(data_dir.join("voice-asr").join("bin").join(lib_name));
    }

    // Development checkout fallback (target/whisper-native/...)
    if let Ok(cwd) = std::env::current_dir() {
        #[cfg(target_os = "windows")]
        let sub = "windows-x64";
        #[cfg(target_os = "android")]
        let sub = "android-arm64";
        #[cfg(not(any(target_os = "windows", target_os = "android")))]
        let sub = "linux-x64";

        candidates.push(cwd.join("target").join("whisper-native").join(sub).join(lib_name));
        if let Some(p1) = cwd.parent() {
            candidates.push(p1.join("target").join("whisper-native").join(sub).join(lib_name));
            if let Some(p2) = p1.parent() {
                candidates.push(p2.join("target").join("whisper-native").join(sub).join(lib_name));
                if let Some(p3) = p2.parent() {
                    candidates.push(p3.join("target").join("whisper-native").join(sub).join(lib_name));
                }
            }
        }
    }

    for c in candidates {
        if c.is_file() {
            return Some(c);
        }
    }

    // On Android, packaged jniLibs/arm64-v8a/libfgaa_whisper.so is loaded by soname via dlopen.
    #[cfg(target_os = "android")]
    {
        return Some(PathBuf::from(lib_name));
    }

    #[cfg(not(target_os = "android"))]
    None
}
