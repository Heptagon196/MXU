//! Dynamic `whisper.cpp` loader (`libloading`), dedicated single-model inference worker thread,
//! idle memory release, cooperative cancellation, low-memory dispatch guard, Japanese prompt
//! builder, and unreliable-recognition detector.

use crate::voice_asr::audio::{merge_chunk_transcripts, split_long_audio_chunks, AudioSignalStats};
use crate::voice_asr::{resolve_whisper_library_path, VoiceModelId, DEFAULT_IDLE_UNLOAD_SECS};
use serde::Deserialize;
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

const RECOMMENDED_FREE_RAM_SMALL: u64 = 1_536 * 1024 * 1024; // ~1.5 GiB
const RECOMMENDED_FREE_RAM_KOTOBA: u64 = 3_072 * 1024 * 1024; // ~3.0 GiB
const CRITICAL_BATCH_FREE_RAM_SMALL: u64 = 512 * 1024 * 1024; // 512 MiB
const CRITICAL_BATCH_FREE_RAM_KOTOBA: u64 = 1_024 * 1024 * 1024; // 1 GiB

pub const MAX_INITIAL_PROMPT_CHARS: usize = 180;

#[derive(Clone, Debug)]
pub struct WhisperRuntimeInfo {
    pub available: bool,
    pub path: Option<String>,
    pub version: Option<String>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WhisperSegment {
    #[serde(default)]
    pub start_ms: i64,
    #[serde(default)]
    pub end_ms: i64,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub no_speech_prob: f32,
    #[serde(default)]
    pub avg_logprob: f64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawWhisperOutput {
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub segments: Vec<WhisperSegment>,
}

/// Abstract loaded model instance (implemented by `DynamicWhisperModel` and unit-test mocks).
pub trait LoadedWhisperModel: Send {
    fn transcribe_ja(
        &mut self,
        samples: &[f32],
        n_threads: i32,
        initial_prompt: Option<&str>,
        abort_flag: &Arc<AtomicBool>,
    ) -> Result<RawWhisperOutput, String>;
}

/// Abstract Whisper native runtime backend (implemented by `DynamicWhisperBackend` and unit-test mocks).
pub trait WhisperBackend: Send + Sync {
    fn runtime_info(&self) -> WhisperRuntimeInfo;
    fn load_model(&self, model_path: &Path) -> Result<Box<dyn LoadedWhisperModel>, String>;
}

/// Abstract memory probe (default uses `sysinfo`, injectable for low-memory unit tests).
pub trait MemoryProbe: Send + Sync {
    fn memory_bytes(&self) -> (Option<u64>, Option<u64>); // (available, total)
}

pub struct SysinfoMemoryProbe;

impl MemoryProbe for SysinfoMemoryProbe {
    fn memory_bytes(&self) -> (Option<u64>, Option<u64>) {
        use sysinfo::{MemoryRefreshKind, RefreshKind, System};
        let sys = System::new_with_specifics(
            RefreshKind::new().with_memory(MemoryRefreshKind::everything()),
        );
        let avail = sys.available_memory();
        let total = sys.total_memory();
        (
            if avail > 0 { Some(avail) } else { None },
            if total > 0 { Some(total) } else { None },
        )
    }
}

pub fn recommended_free_ram_bytes(model_id: VoiceModelId) -> u64 {
    match model_id {
        VoiceModelId::Small => RECOMMENDED_FREE_RAM_SMALL,
        VoiceModelId::Kotoba => RECOMMENDED_FREE_RAM_KOTOBA,
    }
}

pub fn critical_batch_free_ram_bytes(model_id: VoiceModelId) -> u64 {
    match model_id {
        VoiceModelId::Small => CRITICAL_BATCH_FREE_RAM_SMALL,
        VoiceModelId::Kotoba => CRITICAL_BATCH_FREE_RAM_KOTOBA,
    }
}

// ============================================================================
// Dynamic libloading Whisper C ABI Backend
// ============================================================================

type FnAbiLevel = unsafe extern "C" fn() -> u32;
type FnAbiVersion = unsafe extern "C" fn() -> *const c_char;
type FnInitFromFile = unsafe extern "C" fn(*const c_char, *mut c_char, usize) -> *mut c_void;
type FnFree = unsafe extern "C" fn(*mut c_void);
type FnAbortCb = unsafe extern "C" fn(*mut c_void) -> c_int;
type FnTranscribeJaAlloc = unsafe extern "C" fn(
    *mut c_void,
    *const f32,
    i32,
    i32,
    *const c_char,
    Option<FnAbortCb>,
    *mut c_void,
    *mut c_char,
    usize,
) -> *mut c_char;
type FnFreeString = unsafe extern "C" fn(*mut c_char);

struct LoadedWhisperLibrary {
    _lib: libloading::Library,
    path: PathBuf,
    version: String,
    fn_init_from_file: FnInitFromFile,
    fn_free: FnFree,
    fn_transcribe_ja_alloc: FnTranscribeJaAlloc,
    fn_free_string: FnFreeString,
}

unsafe impl Send for LoadedWhisperLibrary {}
unsafe impl Sync for LoadedWhisperLibrary {}

impl LoadedWhisperLibrary {
    fn open(path: &Path) -> Result<Self, String> {
        use crate::app_lang::tr;
        unsafe {
            let lib = libloading::Library::new(path).map_err(|e| {
                format!(
                    "{} ({}): {e}",
                    tr(
                        "加载 whisper.cpp 原生库失败",
                        "載入 whisper.cpp 原生函式庫失敗",
                        "Failed to load native whisper.cpp library",
                        "whisper.cpp ネイティブライブラリの読み込みに失敗",
                        "whisper.cpp 네이티브 라이브러리 로드 실패",
                    ),
                    path.display()
                )
            })?;

            let missing_sym = || {
                tr("缺少符号", "缺少符號", "Missing symbol", "シンボルが見つかりません", "심볼 누락")
            };
            let abi_level: libloading::Symbol<FnAbiLevel> = lib
                .get(b"fgaa_whisper_abi_level\0")
                .map_err(|e| format!("{} fgaa_whisper_abi_level: {e}", missing_sym()))?;
            let level = abi_level();
            if level != 1 {
                return Err(format!(
                    "{}: {level}",
                    tr(
                        "不支持的 fgaa_whisper ABI 版本",
                        "不支援的 fgaa_whisper ABI 版本",
                        "Unsupported fgaa_whisper ABI level",
                        "非対応の fgaa_whisper ABI バージョン",
                        "지원하지 않는 fgaa_whisper ABI 버전",
                    )
                ));
            }

            let abi_version: libloading::Symbol<FnAbiVersion> = lib
                .get(b"fgaa_whisper_abi_version\0")
                .map_err(|e| format!("{} fgaa_whisper_abi_version: {e}", missing_sym()))?;
            let ver_ptr = abi_version();
            let version = if ver_ptr.is_null() {
                "unknown".to_string()
            } else {
                CStr::from_ptr(ver_ptr).to_string_lossy().into_owned()
            };

            let fn_init_from_file: FnInitFromFile = *lib
                .get::<FnInitFromFile>(b"fgaa_whisper_init_from_file\0")
                .map_err(|e| format!("{} fgaa_whisper_init_from_file: {e}", missing_sym()))?;
            let fn_free: FnFree = *lib
                .get::<FnFree>(b"fgaa_whisper_free\0")
                .map_err(|e| format!("{} fgaa_whisper_free: {e}", missing_sym()))?;
            let fn_transcribe_ja_alloc: FnTranscribeJaAlloc = *lib
                .get::<FnTranscribeJaAlloc>(b"fgaa_whisper_transcribe_ja_alloc\0")
                .map_err(|e| format!("{} fgaa_whisper_transcribe_ja_alloc: {e}", missing_sym()))?;
            let fn_free_string: FnFreeString = *lib
                .get::<FnFreeString>(b"fgaa_whisper_free_string\0")
                .map_err(|e| format!("{} fgaa_whisper_free_string: {e}", missing_sym()))?;

            Ok(Self {
                _lib: lib,
                path: path.to_path_buf(),
                version,
                fn_init_from_file,
                fn_free,
                fn_transcribe_ja_alloc,
                fn_free_string,
            })
        }
    }
}

pub struct DynamicWhisperBackend {
    explicit_path: Option<PathBuf>,
    cached_lib: Mutex<Option<Arc<LoadedWhisperLibrary>>>,
}

impl DynamicWhisperBackend {
    pub fn new(explicit_path: Option<PathBuf>) -> Self {
        Self {
            explicit_path,
            cached_lib: Mutex::new(None),
        }
    }

    fn resolve_path(&self) -> Option<PathBuf> {
        self.explicit_path
            .clone()
            .filter(|p| p.is_file() || cfg!(target_os = "android"))
            .or_else(resolve_whisper_library_path)
    }

    fn ensure_library(&self) -> Result<Arc<LoadedWhisperLibrary>, String> {
        let mut guard = self.cached_lib.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(lib) = guard.as_ref() {
            return Ok(lib.clone());
        }
        let path = self.resolve_path().ok_or_else(|| {
            crate::app_lang::tr(
                "未找到本地 whisper.cpp 原生运行库（fgaa_whisper.dll / libfgaa_whisper.so），请运行 tools/build-whisper-native.ps1 构建",
                "未找到本機 whisper.cpp 原生執行函式庫（fgaa_whisper.dll / libfgaa_whisper.so），請執行 tools/build-whisper-native.ps1 建置",
                "Local whisper.cpp native library (fgaa_whisper.dll / libfgaa_whisper.so) not found. Please build it with tools/build-whisper-native.ps1.",
                "ローカルの whisper.cpp ネイティブライブラリ（fgaa_whisper.dll / libfgaa_whisper.so）が見つかりません。tools/build-whisper-native.ps1 でビルドしてください。",
                "로컬 whisper.cpp 네이티브 라이브러리(fgaa_whisper.dll / libfgaa_whisper.so)를 찾을 수 없습니다. tools/build-whisper-native.ps1로 빌드하세요.",
            )
            .to_string()
        })?;
        let loaded = Arc::new(LoadedWhisperLibrary::open(&path)?);
        *guard = Some(loaded.clone());
        Ok(loaded)
    }
}

struct DynamicWhisperModel {
    lib: Arc<LoadedWhisperLibrary>,
    ctx: *mut c_void,
}

unsafe impl Send for DynamicWhisperModel {}

impl Drop for DynamicWhisperModel {
    fn drop(&mut self) {
        if !self.ctx.is_null() {
            unsafe {
                (self.lib.fn_free)(self.ctx);
            }
            self.ctx = std::ptr::null_mut();
        }
    }
}

unsafe extern "C" fn whisper_abort_trampoline(user_data: *mut c_void) -> c_int {
    if user_data.is_null() {
        return 0;
    }
    let flag = &*(user_data as *const AtomicBool);
    if flag.load(Ordering::SeqCst) {
        1
    } else {
        0
    }
}

impl LoadedWhisperModel for DynamicWhisperModel {
    fn transcribe_ja(
        &mut self,
        samples: &[f32],
        n_threads: i32,
        initial_prompt: Option<&str>,
        abort_flag: &Arc<AtomicBool>,
    ) -> Result<RawWhisperOutput, String> {
        if abort_flag.load(Ordering::SeqCst) {
            return Err("CANCELLED".to_string());
        }
        let prompt_cstr = match initial_prompt.filter(|s| !s.trim().is_empty()) {
            Some(p) => Some(CString::new(p.replace('\0', " ")).map_err(|e| {
                format!(
                    "{}: {e}",
                    crate::app_lang::tr("提示词编码失败", "提示詞編碼失敗", "Failed to encode prompt", "プロンプトのエンコードに失敗", "프롬프트 인코딩 실패")
                )
            })?),
            None => None,
        };
        let mut err_buf = vec![0u8; 512];
        let flag_ptr = Arc::as_ptr(abort_flag) as *mut c_void;

        let json_ptr = unsafe {
            (self.lib.fn_transcribe_ja_alloc)(
                self.ctx,
                samples.as_ptr(),
                samples.len() as i32,
                n_threads,
                prompt_cstr
                    .as_ref()
                    .map(|c| c.as_ptr())
                    .unwrap_or(std::ptr::null()),
                Some(whisper_abort_trampoline),
                flag_ptr,
                err_buf.as_mut_ptr() as *mut c_char,
                err_buf.len(),
            )
        };

        if json_ptr.is_null() {
            let err_cstr = unsafe { CStr::from_ptr(err_buf.as_ptr() as *const c_char) };
            let err_str = err_cstr.to_string_lossy().into_owned();
            if err_str.starts_with("ABORTED:") || abort_flag.load(Ordering::SeqCst) {
                return Err("CANCELLED".to_string());
            }
            return Err(if err_str.is_empty() {
                crate::app_lang::tr(
                    "whisper.cpp 转写失败",
                    "whisper.cpp 轉寫失敗",
                    "whisper.cpp transcription failed",
                    "whisper.cpp 文字起こしに失敗しました",
                    "whisper.cpp 전사 실패",
                )
                .to_string()
            } else {
                err_str
            });
        }

        let json_str = unsafe {
            let s = CStr::from_ptr(json_ptr).to_string_lossy().into_owned();
            (self.lib.fn_free_string)(json_ptr);
            s
        };

        serde_json::from_str::<RawWhisperOutput>(&json_str).map_err(|e| {
            format!(
                "{}: {e}",
                crate::app_lang::tr(
                    "解析 whisper.cpp 输出失败",
                    "解析 whisper.cpp 輸出失敗",
                    "Failed to parse whisper.cpp output",
                    "whisper.cpp 出力の解析に失敗",
                    "whisper.cpp 출력 파싱 실패",
                )
            )
        })
    }
}

impl WhisperBackend for DynamicWhisperBackend {
    fn runtime_info(&self) -> WhisperRuntimeInfo {
        match self.ensure_library() {
            Ok(lib) => WhisperRuntimeInfo {
                available: true,
                path: Some(lib.path.to_string_lossy().to_string()),
                version: Some(lib.version.clone()),
                error: None,
            },
            Err(err) => WhisperRuntimeInfo {
                available: false,
                path: self
                    .resolve_path()
                    .map(|p| p.to_string_lossy().to_string()),
                version: None,
                error: Some(err),
            },
        }
    }

    fn load_model(&self, model_path: &Path) -> Result<Box<dyn LoadedWhisperModel>, String> {
        let lib = self.ensure_library()?;
        let path_str = model_path.to_string_lossy();
        let cpath = CString::new(path_str.as_bytes()).map_err(|_| {
            format!(
                "{}: {path_str}",
                crate::app_lang::tr(
                    "模型路径包含非法字符",
                    "模型路徑包含無效字元",
                    "Model path contains invalid characters",
                    "モデルパスに無効な文字が含まれています",
                    "모델 경로에 잘못된 문자가 포함되어 있습니다",
                )
            )
        })?;
        let mut err_buf = vec![0u8; 512];
        let ctx = unsafe {
            (lib.fn_init_from_file)(
                cpath.as_ptr(),
                err_buf.as_mut_ptr() as *mut c_char,
                err_buf.len(),
            )
        };
        if ctx.is_null() {
            let err_cstr = unsafe { CStr::from_ptr(err_buf.as_ptr() as *const c_char) };
            let msg = err_cstr.to_string_lossy().into_owned();
            return Err(if msg.is_empty() {
                crate::app_lang::tr("模型加载失败", "模型載入失敗", "Failed to load model", "モデルの読み込みに失敗しました", "모델 로드 실패").to_string()
            } else {
                msg
            });
        }
        Ok(Box::new(DynamicWhisperModel { lib, ctx }))
    }
}

// ============================================================================
// Unreliable Recognition Detection & Prompt Builder
// ============================================================================

const SHORT_EXCLAMATION_FILLERS: &[&str] = &[
    "あ", "あっ", "ああ", "う", "うっ", "え", "えっ", "お", "おっ", "は", "はっ", "はあ", "ふ",
    "ふっ", "ふふ", "く", "くっ", "ん", "んっ", "や", "やっ", "わ", "わっ", "っ", "へっ", "ちっ",
];

fn strip_jp_punctuation(s: &str) -> String {
    s.chars()
        .filter(|c| {
            !c.is_whitespace()
                && !matches!(
                    c,
                    '。' | '、' | '！' | '？' | '!' | '?' | '…' | '・' | '「' | '」' | '『' | '』'
                        | '（' | '）' | '(' | ')' | '—' | '─' | '-' | '~' | '〜' | '.' | ','
                )
        })
        .collect()
}

fn has_repetition_loop(clean_text: &str) -> bool {
    let chars: Vec<char> = clean_text.chars().collect();
    if chars.len() < 6 {
        return false;
    }

    // 1. Same single character repeated >= 6 times consecutively (e.g., "ああああああ")
    let mut run = 1usize;
    for i in 1..chars.len() {
        if chars[i] == chars[i - 1] {
            run += 1;
            if run >= 6 {
                return true;
            }
        } else {
            run = 1;
        }
    }

    // 2. Any 2..=24 char n-gram repeated >= 3 times consecutively
    let max_unit = (chars.len() / 3).min(24);
    for unit_len in 2..=max_unit {
        for start in 0..=chars.len().saturating_sub(unit_len * 3) {
            let unit = &chars[start..start + unit_len];
            let mut reps = 1usize;
            let mut pos = start + unit_len;
            while pos + unit_len <= chars.len() && &chars[pos..pos + unit_len] == unit {
                reps += 1;
                pos += unit_len;
            }
            if reps >= 3 {
                return true;
            }
        }
    }
    false
}

/// Detect silence/empty audio, short ambiguous exclamations, low-confidence decoding,
/// or Whisper repetition hallucinations so the UI marks "未可靠识别" & offers promptless retry.
pub fn detect_unreliable_recognition(
    text: &str,
    segments: &[WhisperSegment],
    signal_stats: &AudioSignalStats,
) -> (bool, Vec<String>) {
    let mut reasons: Vec<String> = Vec::new();
    let trimmed = text.trim();
    let clean = strip_jp_punctuation(trimmed);

    // 1. Blank / silence check
    if clean.is_empty() || signal_stats.peak < 0.004 || signal_stats.active_speech_ms < 80 {
        reasons.push("silence_or_empty".to_string());
    }

    // 2. Short exclamation / grunt check
    let char_count = clean.chars().count();
    if !clean.is_empty()
        && signal_stats.duration_ms <= 1_400
        && (char_count <= 2 || SHORT_EXCLAMATION_FILLERS.contains(&clean.as_str()))
    {
        reasons.push("short_exclamation".to_string());
    }

    // 3. Segment confidence check
    if !segments.is_empty() {
        let mean_no_speech: f32 =
            segments.iter().map(|s| s.no_speech_prob).sum::<f32>() / segments.len() as f32;
        let mean_logprob: f64 =
            segments.iter().map(|s| s.avg_logprob).sum::<f64>() / segments.len() as f64;
        if mean_no_speech >= 0.72 || mean_logprob <= -1.25 {
            reasons.push("low_confidence".to_string());
        }

        // Duplicate identical segments >= 3 times
        if segments.len() >= 3 {
            let mut dup_run = 1usize;
            for i in 1..segments.len() {
                let prev = strip_jp_punctuation(&segments[i - 1].text);
                let cur = strip_jp_punctuation(&segments[i].text);
                if !cur.is_empty() && cur == prev {
                    dup_run += 1;
                    if dup_run >= 3 {
                        if !reasons.iter().any(|r| r == "repetition_loop") {
                            reasons.push("repetition_loop".to_string());
                        }
                        break;
                    }
                } else {
                    dup_run = 1;
                }
            }
        }
    }

    // 4. Text-level repetition loop check
    if has_repetition_loop(&clean) && !reasons.iter().any(|r| r == "repetition_loop") {
        reasons.push("repetition_loop".to_string());
    }

    (!reasons.is_empty(), reasons)
}

/// Format concise Japanese entity terms into a bounded `initial_prompt`.
/// Strictly prohibits long reference answers or full dialogue sentences.
pub fn format_initial_prompt(terms: &[String]) -> (String, Vec<String>) {
    let mut kept: Vec<String> = Vec::new();
    let mut prompt = String::new();
    for raw in terms {
        let cleaned = raw
            .trim()
            .replace(['\r', '\n', '\0'], " ")
            .trim()
            .to_string();
        if cleaned.is_empty() || cleaned.chars().count() > 36 {
            continue;
        }
        if kept.contains(&cleaned) {
            continue;
        }
        let next_len = prompt.chars().count()
            + if prompt.is_empty() { 0 } else { 1 }
            + cleaned.chars().count();
        if next_len > MAX_INITIAL_PROMPT_CHARS || kept.len() >= 12 {
            break;
        }
        if !prompt.is_empty() {
            prompt.push('、');
        }
        prompt.push_str(&cleaned);
        kept.push(cleaned);
    }
    (prompt, kept)
}

pub fn sanitize_initial_prompt_override(raw: &str) -> Option<String> {
    let parts: Vec<String> = raw
        .split(['、', ',', '，', '\n'])
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let (prompt, _) = format_initial_prompt(&parts);
    if prompt.is_empty() {
        None
    } else {
        Some(prompt)
    }
}

// ============================================================================
// Dedicated Single-Model Worker Thread
// ============================================================================

const LOADED_NONE: u8 = 0;
const LOADED_SMALL: u8 = 1;
const LOADED_KOTOBA: u8 = 2;

fn model_to_u8(m: Option<VoiceModelId>) -> u8 {
    match m {
        None => LOADED_NONE,
        Some(VoiceModelId::Small) => LOADED_SMALL,
        Some(VoiceModelId::Kotoba) => LOADED_KOTOBA,
    }
}

fn u8_to_model(v: u8) -> Option<VoiceModelId> {
    match v {
        LOADED_SMALL => Some(VoiceModelId::Small),
        LOADED_KOTOBA => Some(VoiceModelId::Kotoba),
        _ => None,
    }
}

#[derive(Clone, Debug)]
pub struct WorkerTranscribeOutput {
    pub text: String,
    pub unreliable: bool,
    pub unreliable_reasons: Vec<String>,
    pub load_time_ms: u64,
    pub transcribe_time_ms: u64,
    pub chunk_count: usize,
    pub low_memory_warning: bool,
}

enum WorkerCommand {
    TrialLoad {
        model_id: VoiceModelId,
        model_path: PathBuf,
        keep_loaded: bool,
        reply: mpsc::Sender<Result<u64, String>>,
    },
    Transcribe {
        model_id: VoiceModelId,
        model_path: PathBuf,
        pcm_16k: Vec<f32>,
        signal_stats: AudioSignalStats,
        initial_prompt: Option<String>,
        abort_flag: Arc<AtomicBool>,
        is_batch_item: bool,
        reply: tokio::sync::oneshot::Sender<Result<WorkerTranscribeOutput, String>>,
    },
    Unload {
        reply: mpsc::Sender<bool>,
    },
    SetIdleTimeout(Duration),
    Shutdown,
}

struct LoadedModelSlot {
    model_id: VoiceModelId,
    model_path: PathBuf,
    instance: Box<dyn LoadedWhisperModel>,
}

pub struct VoiceEngineWorker {
    tx: mpsc::Sender<WorkerCommand>,
    backend: Arc<dyn WhisperBackend>,
    memory_probe: Arc<dyn MemoryProbe>,
    loaded_model: Arc<AtomicU8>,
    busy: Arc<AtomicBool>,
    active_abort: Mutex<Option<(Option<String>, Arc<AtomicBool>)>>,
    idle_unload_ms: Arc<AtomicU64>,
}

impl VoiceEngineWorker {
    pub fn new(
        backend: Arc<dyn WhisperBackend>,
        memory_probe: Arc<dyn MemoryProbe>,
        idle_unload: Duration,
    ) -> Self {
        let (tx, rx) = mpsc::channel::<WorkerCommand>();
        let loaded_model = Arc::new(AtomicU8::new(LOADED_NONE));
        let busy = Arc::new(AtomicBool::new(false));
        let idle_unload_ms = Arc::new(AtomicU64::new(
            idle_unload.as_millis().max(50) as u64,
        ));

        let b_clone = backend.clone();
        let m_clone = memory_probe.clone();
        let l_clone = loaded_model.clone();
        let busy_clone = busy.clone();
        let idle_clone = idle_unload_ms.clone();

        std::thread::Builder::new()
            .name("fgaa-voice-asr-worker".to_string())
            .spawn(move || {
                worker_loop(rx, b_clone, m_clone, l_clone, busy_clone, idle_clone);
            })
            .expect("failed to spawn voice-asr worker thread");

        Self {
            tx,
            backend,
            memory_probe,
            loaded_model,
            busy,
            active_abort: Mutex::new(None),
            idle_unload_ms,
        }
    }

    pub fn new_default() -> Self {
        Self::new(
            Arc::new(DynamicWhisperBackend::new(None)),
            Arc::new(SysinfoMemoryProbe),
            Duration::from_secs(DEFAULT_IDLE_UNLOAD_SECS),
        )
    }

    pub fn runtime_info(&self) -> WhisperRuntimeInfo {
        self.backend.runtime_info()
    }

    pub fn loaded_model_id(&self) -> Option<VoiceModelId> {
        u8_to_model(self.loaded_model.load(Ordering::SeqCst))
    }

    pub fn is_busy(&self) -> bool {
        self.busy.load(Ordering::SeqCst)
    }

    pub fn memory_bytes(&self) -> (Option<u64>, Option<u64>) {
        self.memory_probe.memory_bytes()
    }

    pub fn low_memory_warning(&self, active_model: Option<VoiceModelId>) -> bool {
        let Some(mid) = active_model else {
            return false;
        };
        let (avail, _) = self.memory_probe.memory_bytes();
        avail.is_some_and(|a| a < recommended_free_ram_bytes(mid))
    }

    pub fn set_idle_timeout(&self, dur: Duration) {
        let ms = dur.as_millis().max(50) as u64;
        self.idle_unload_ms.store(ms, Ordering::SeqCst);
        let _ = self.tx.send(WorkerCommand::SetIdleTimeout(Duration::from_millis(ms)));
    }

    /// Trial-load a model on the dedicated worker thread (serialized behind any in-flight line).
    /// Returns load duration in ms on success.
    pub fn trial_load(
        &self,
        model_id: VoiceModelId,
        model_path: PathBuf,
        keep_loaded: bool,
    ) -> Result<u64, String> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.tx
            .send(WorkerCommand::TrialLoad {
                model_id,
                model_path,
                keep_loaded,
                reply: reply_tx,
            })
            .map_err(|_| {
                crate::app_lang::tr(
                    "语音转写工作线程不可用",
                    "語音轉寫背景執行緒不可用",
                    "Voice transcription worker thread is unavailable",
                    "音声文字起こしワーカースレッドが利用できません",
                    "음성 전사 작업 스레드를 사용할 수 없습니다",
                )
                .to_string()
            })?;
        reply_rx.recv().map_err(|_| {
            crate::app_lang::tr(
                "语音转写工作线程提前退出",
                "語音轉寫背景執行緒提前結束",
                "Voice transcription worker thread exited unexpectedly",
                "音声文字起こしワーカースレッドが予期せず終了しました",
                "음성 전사 작업 스레드가 예기치 않게 종료되었습니다",
            )
            .to_string()
        })?
    }

    fn start_transcribe(
        &self,
        model_id: VoiceModelId,
        model_path: PathBuf,
        pcm_16k: Vec<f32>,
        signal_stats: AudioSignalStats,
        initial_prompt: Option<String>,
        task_id: Option<String>,
        is_batch_item: bool,
    ) -> Result<
        (
            Arc<AtomicBool>,
            tokio::sync::oneshot::Receiver<Result<WorkerTranscribeOutput, String>>,
        ),
        String,
    > {
        let abort_flag = Arc::new(AtomicBool::new(false));
        {
            let mut slot = self.active_abort.lock().unwrap_or_else(|e| e.into_inner());
            *slot = Some((task_id, abort_flag.clone()));
        }
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        let send_res = self.tx.send(WorkerCommand::Transcribe {
            model_id,
            model_path,
            pcm_16k,
            signal_stats,
            initial_prompt,
            abort_flag: abort_flag.clone(),
            is_batch_item,
            reply: reply_tx,
        });
        if send_res.is_err() {
            self.clear_active_abort(&abort_flag);
            return Err(crate::app_lang::tr(
                "语音转写工作线程不可用",
                "語音轉寫背景執行緒不可用",
                "Voice transcription worker thread is unavailable",
                "音声文字起こしワーカースレッドが利用できません",
                "음성 전사 작업 스레드를 사용할 수 없습니다",
            )
            .to_string());
        }
        Ok((abort_flag, reply_rx))
    }

    fn clear_active_abort(&self, abort_flag: &Arc<AtomicBool>) {
        let mut slot = self.active_abort.lock().unwrap_or_else(|e| e.into_inner());
        if slot
            .as_ref()
            .is_some_and(|(_, f)| Arc::ptr_eq(f, abort_flag))
        {
            *slot = None;
        }
    }

    /// Synchronous blocking transcribe (safe for non-Tokio threads and sync unit tests).
    pub fn transcribe(
        &self,
        model_id: VoiceModelId,
        model_path: PathBuf,
        pcm_16k: Vec<f32>,
        signal_stats: AudioSignalStats,
        initial_prompt: Option<String>,
        task_id: Option<String>,
        is_batch_item: bool,
    ) -> Result<WorkerTranscribeOutput, String> {
        let (abort_flag, reply_rx) = self.start_transcribe(
            model_id,
            model_path,
            pcm_16k,
            signal_stats,
            initial_prompt,
            task_id,
            is_batch_item,
        )?;
        let result = reply_rx.blocking_recv().map_err(|_| {
            crate::app_lang::tr(
                "语音转写工作线程提前退出",
                "語音轉寫背景執行緒提前結束",
                "Voice transcription worker thread exited unexpectedly",
                "音声文字起こしワーカースレッドが予期せず終了しました",
                "음성 전사 작업 스레드가 예기치 않게 종료되었습니다",
            )
            .to_string()
        })?;
        self.clear_active_abort(&abort_flag);
        result
    }

    /// Async transcribe safe on both single-threaded (`current_thread`) and multi-threaded Tokio runtimes.
    pub async fn transcribe_async(
        &self,
        model_id: VoiceModelId,
        model_path: PathBuf,
        pcm_16k: Vec<f32>,
        signal_stats: AudioSignalStats,
        initial_prompt: Option<String>,
        task_id: Option<String>,
        is_batch_item: bool,
    ) -> Result<WorkerTranscribeOutput, String> {
        let (abort_flag, reply_rx) = self.start_transcribe(
            model_id,
            model_path,
            pcm_16k,
            signal_stats,
            initial_prompt,
            task_id,
            is_batch_item,
        )?;
        let result = reply_rx.await.map_err(|_| {
            crate::app_lang::tr(
                "语音转写工作线程提前退出",
                "語音轉寫背景執行緒提前結束",
                "Voice transcription worker thread exited unexpectedly",
                "音声文字起こしワーカースレッドが予期せず終了しました",
                "음성 전사 작업 스레드가 예기치 않게 종료되었습니다",
            )
            .to_string()
        })?;
        self.clear_active_abort(&abort_flag);
        result
    }

    pub fn cancel_transcription(&self, task_id: Option<&str>) -> bool {
        let guard = self.active_abort.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((active_id, flag)) = guard.as_ref() {
            if task_id.is_none() || active_id.as_deref() == task_id {
                flag.store(true, Ordering::SeqCst);
                return true;
            }
        }
        false
    }

    pub fn unload(&self) -> bool {
        let (reply_tx, reply_rx) = mpsc::channel();
        if self.tx.send(WorkerCommand::Unload { reply: reply_tx }).is_err() {
            return false;
        }
        reply_rx.recv().unwrap_or(false)
    }
}

impl Drop for VoiceEngineWorker {
    fn drop(&mut self) {
        let _ = self.tx.send(WorkerCommand::Shutdown);
    }
}

fn default_whisper_threads() -> i32 {
    let cpus = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);
    (cpus.clamp(2, 8)) as i32
}

fn worker_loop(
    rx: mpsc::Receiver<WorkerCommand>,
    backend: Arc<dyn WhisperBackend>,
    memory_probe: Arc<dyn MemoryProbe>,
    loaded_indicator: Arc<AtomicU8>,
    busy_indicator: Arc<AtomicBool>,
    idle_unload_ms: Arc<AtomicU64>,
) {
    let mut loaded: Option<LoadedModelSlot> = None;
    let mut idle_timeout = Duration::from_millis(idle_unload_ms.load(Ordering::SeqCst));

    loop {
        let cmd = if loaded.is_some() {
            match rx.recv_timeout(idle_timeout) {
                Ok(c) => c,
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    // Release model memory automatically after idle timeout!
                    loaded = None;
                    loaded_indicator.store(LOADED_NONE, Ordering::SeqCst);
                    continue;
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        } else {
            match rx.recv() {
                Ok(c) => c,
                Err(_) => break,
            }
        };

        match cmd {
            WorkerCommand::Shutdown => {
                drop(loaded);
                loaded_indicator.store(LOADED_NONE, Ordering::SeqCst);
                break;
            }
            WorkerCommand::SetIdleTimeout(dur) => {
                idle_timeout = dur;
            }
            WorkerCommand::Unload { reply } => {
                let was_loaded = loaded.is_some();
                loaded = None;
                loaded_indicator.store(LOADED_NONE, Ordering::SeqCst);
                let _ = reply.send(was_loaded);
            }
            WorkerCommand::TrialLoad {
                model_id,
                model_path,
                keep_loaded,
                reply,
            } => {
                busy_indicator.store(true, Ordering::SeqCst);
                // If already loaded with same path and keep_loaded, reuse immediately!
                if keep_loaded
                    && loaded
                        .as_ref()
                        .is_some_and(|s| s.model_id == model_id && s.model_path == model_path)
                {
                    busy_indicator.store(false, Ordering::SeqCst);
                    let _ = reply.send(Ok(0));
                    continue;
                }

                // Strictly enforce single-model residency: unload existing model BEFORE loading new one
                // when keep_loaded is true so peak memory doesn't hold two models simultaneously.
                let previous_meta = loaded
                    .as_ref()
                    .map(|s| (s.model_id, s.model_path.clone()));
                if loaded.is_some() {
                    loaded = None;
                    loaded_indicator.store(LOADED_NONE, Ordering::SeqCst);
                }

                let start = Instant::now();
                match backend.load_model(&model_path) {
                    Ok(instance) => {
                        let elapsed = start.elapsed().as_millis() as u64;
                        if keep_loaded {
                            loaded = Some(LoadedModelSlot {
                                model_id,
                                model_path,
                                instance,
                            });
                            loaded_indicator.store(model_to_u8(Some(model_id)), Ordering::SeqCst);
                        } else {
                            drop(instance);
                            // Restore previously loaded model if one was resident and this was a staging-only trial load
                            if let Some((prev_id, prev_path)) = previous_meta {
                                if prev_path.is_file() {
                                    if let Ok(prev_inst) = backend.load_model(&prev_path) {
                                        loaded = Some(LoadedModelSlot {
                                            model_id: prev_id,
                                            model_path: prev_path,
                                            instance: prev_inst,
                                        });
                                        loaded_indicator
                                            .store(model_to_u8(Some(prev_id)), Ordering::SeqCst);
                                    }
                                }
                            }
                        }
                        busy_indicator.store(false, Ordering::SeqCst);
                        let _ = reply.send(Ok(elapsed));
                    }
                    Err(err) => {
                        // Roll back: try to restore previously loaded model if it still exists
                        if let Some((prev_id, prev_path)) = previous_meta {
                            if prev_path.is_file() {
                                if let Ok(prev_inst) = backend.load_model(&prev_path) {
                                    loaded = Some(LoadedModelSlot {
                                        model_id: prev_id,
                                        model_path: prev_path,
                                        instance: prev_inst,
                                    });
                                    loaded_indicator
                                        .store(model_to_u8(Some(prev_id)), Ordering::SeqCst);
                                }
                            }
                        }
                        busy_indicator.store(false, Ordering::SeqCst);
                        let _ = reply.send(Err(err));
                    }
                }
            }
            WorkerCommand::Transcribe {
                model_id,
                model_path,
                pcm_16k,
                signal_stats,
                initial_prompt,
                abort_flag,
                is_batch_item,
                reply,
            } => {
                busy_indicator.store(true, Ordering::SeqCst);

                let res = (|| -> Result<WorkerTranscribeOutput, String> {
                    if abort_flag.load(Ordering::SeqCst) {
                        return Err("CANCELLED".to_string());
                    }

                    let (avail_mem, _) = memory_probe.memory_bytes();
                    let low_memory_warning =
                        avail_mem.is_some_and(|a| a < recommended_free_ram_bytes(model_id));

                    // Stop dispatching new batch items when system memory hits critical threshold.
                    if is_batch_item
                        && avail_mem.is_some_and(|a| a < critical_batch_free_ram_bytes(model_id))
                    {
                        let mib = avail_mem.unwrap_or(0) / (1024 * 1024);
                        return Err(match crate::app_lang::current_app_lang() {
                            crate::app_lang::AppLang::ZhCn => format!("LOW_MEMORY_STOP: 当前可用内存不足（约 {mib} MiB），已停止继续派发批量转写并保留已完成进度"),
                            crate::app_lang::AppLang::ZhTw => format!("LOW_MEMORY_STOP: 目前可用記憶體不足（約 {mib} MiB），已停止繼續派發批次轉寫並保留已完成進度"),
                            crate::app_lang::AppLang::EnUs => format!("LOW_MEMORY_STOP: Available memory is too low (~{mib} MiB). Stopped dispatching batch transcriptions while keeping completed progress."),
                            crate::app_lang::AppLang::JaJp => format!("LOW_MEMORY_STOP: 利用可能メモリが不足しています（約 {mib} MiB）。完了済みの進捗を保持したまま一括文字起こしを停止しました。"),
                            crate::app_lang::AppLang::KoKr => format!("LOW_MEMORY_STOP: 사용 가능한 메모리가 부족합니다(약 {mib} MiB). 완료된 진행 상황을 유지한 채 일괄 전사를 중지했습니다."),
                        });
                    }

                    // Reuse already-loaded model if matching; otherwise unload old model first!
                    let mut load_time_ms = 0u64;
                    let needs_load = !loaded
                        .as_ref()
                        .is_some_and(|s| s.model_id == model_id && s.model_path == model_path);
                    if needs_load {
                        loaded = None;
                        loaded_indicator.store(LOADED_NONE, Ordering::SeqCst);
                        let load_start = Instant::now();
                        let instance = backend.load_model(&model_path)?;
                        load_time_ms = load_start.elapsed().as_millis() as u64;
                        loaded = Some(LoadedModelSlot {
                            model_id,
                            model_path,
                            instance,
                        });
                        loaded_indicator.store(model_to_u8(Some(model_id)), Ordering::SeqCst);
                    }

                    let chunks = split_long_audio_chunks(&pcm_16k);
                    if chunks.is_empty() {
                        return Ok(WorkerTranscribeOutput {
                            text: String::new(),
                            unreliable: true,
                            unreliable_reasons: vec!["silence_or_empty".to_string()],
                            load_time_ms,
                            transcribe_time_ms: 0,
                            chunk_count: 0,
                            low_memory_warning,
                        });
                    }

                    let n_threads = default_whisper_threads();
                    let slot = loaded.as_mut().expect("loaded model must exist");
                    let t_start = Instant::now();
                    let mut chunk_texts: Vec<String> = Vec::with_capacity(chunks.len());
                    let mut all_segments: Vec<WhisperSegment> = Vec::new();

                    for chunk in &chunks {
                        if abort_flag.load(Ordering::SeqCst) {
                            return Err("CANCELLED".to_string());
                        }
                        let out = slot.instance.transcribe_ja(
                            &chunk.samples,
                            n_threads,
                            initial_prompt.as_deref(),
                            &abort_flag,
                        )?;
                        chunk_texts.push(out.text);
                        all_segments.extend(out.segments);
                    }

                    let transcribe_time_ms = t_start.elapsed().as_millis() as u64;
                    let merged_text = merge_chunk_transcripts(&chunk_texts);
                    let (unreliable, unreliable_reasons) =
                        detect_unreliable_recognition(&merged_text, &all_segments, &signal_stats);

                    Ok(WorkerTranscribeOutput {
                        text: merged_text,
                        unreliable,
                        unreliable_reasons,
                        load_time_ms,
                        transcribe_time_ms,
                        chunk_count: chunks.len(),
                        low_memory_warning,
                    })
                })();

                busy_indicator.store(false, Ordering::SeqCst);
                let _ = reply.send(res);
            }
        }
    }
}
