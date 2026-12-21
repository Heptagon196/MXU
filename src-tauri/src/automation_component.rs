//! Unified Automation Component ("自动化组件（MaaFramework + OCR）") installer, verifier,
//! offline importer, rollback manager, and GitHub download accelerator.
//!
//! All upstream URLs, expected sizes, and SHA-256 digests are pinned directly inside this
//! signed application binary. Digests are never fetched from any proxy or third-party server.

use futures_util::StreamExt;
use log::{info, warn};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};

pub const COMPONENT_ID: &str = "automation-core";
pub const MAA_VERSION: &str = "v6.1.0-rc.1";
pub const OCR_REVISION: &str = "dabcd4681ac990dc4361de26416d986abd80e4aa";
pub const COMPONENT_VERSION: &str = "v6.1.0-rc.1-ocr-dabcd468";
pub const GH_PROXY_PREFIX: &str = "https://gh-proxy.com/";

const CONNECT_TIMEOUT_SECS: u64 = 15;
const STALL_TIMEOUT_SECS: u64 = 30;
const TEST_TIMEOUT_SECS: u64 = 12;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpstreamKind {
    Release,
    Raw,
}

#[derive(Debug, Clone, Copy)]
pub struct PinnedUpstreamFile {
    pub id: &'static str,
    pub label: &'static str,
    pub relative_dest: &'static str,
    pub url: &'static str,
    pub size: u64,
    pub sha256: &'static str,
    pub kind: UpstreamKind,
}

pub const ANDROID_MAA_ARCHIVE: PinnedUpstreamFile = PinnedUpstreamFile {
    id: "maa-android-aarch64",
    label: "MaaFramework Android ARM64 (v6.1.0-rc.1)",
    relative_dest: "downloads/MAA-android-aarch64-v6.1.0-rc.1.zip",
    url: "https://github.com/MaaXYZ/MaaFramework/releases/download/v6.1.0-rc.1/MAA-android-aarch64-v6.1.0-rc.1.zip",
    size: 60_184_919,
    sha256: "e65f0c7f0460f67929196afca9a4ec7cc8adf1d958eb6e20e9b2bd52aeb0072f",
    kind: UpstreamKind::Release,
};

pub const WINDOWS_MAA_ARCHIVE: PinnedUpstreamFile = PinnedUpstreamFile {
    id: "maa-win-x86_64",
    label: "MaaFramework Windows x64 (v6.1.0-rc.1)",
    relative_dest: "downloads/MAA-win-x86_64-v6.1.0-rc.1.zip",
    url: "https://github.com/MaaXYZ/MaaFramework/releases/download/v6.1.0-rc.1/MAA-win-x86_64-v6.1.0-rc.1.zip",
    size: 99_586_708,
    sha256: "c42a40e28952b7634bc56bbbb4f584e9857d4c416aa2b311f4a63663d65424dd",
    kind: UpstreamKind::Release,
};

/// A4 audited Android ARM64 Maa libraries required for FGAA runtime & ADB/Native controllers.
/// Excludes unused AgentServer, AgentClient, iOS/xdb, Record, Replay, demo plugins, and libc++_shared
/// (already shipped in APK nativeLibraryDir for libopencv_java4.so).
pub const ANDROID_MAA_ALLOWED_LIBS: &[&str] = &[
    "bin/libopencv_world4.so",
    "bin/libonnxruntime.so",
    "bin/libncnn.so",
    "bin/libfastdeploy_ppocr.so",
    "bin/libMaaUtils.so",
    "bin/libMaaControlUnit.so",
    "bin/libMaaAndroidNativeControlUnit.so",
    "bin/libMaaAdbControlUnit.so",
    "bin/libMaaCustomControlUnit.so",
    "bin/libMaaIpcControlUnit.so",
    "bin/libMaaFramework.so",
    "bin/libMaaToolkit.so",
];

/// Topological dlopen order on Android so Bionic resolves every DT_NEEDED library from the
/// verified component directory before loading libMaaFramework.so and libMaaToolkit.so.
pub const ANDROID_MAA_PRELOAD_ORDER: &[&str] = &[
    "libopencv_world4.so",
    "libonnxruntime.so",
    "libncnn.so",
    "libfastdeploy_ppocr.so",
    "libMaaUtils.so",
    "libMaaControlUnit.so",
    "libMaaAndroidNativeControlUnit.so",
    "libMaaAdbControlUnit.so",
    "libMaaCustomControlUnit.so",
    "libMaaIpcControlUnit.so",
    "libMaaFramework.so",
    "libMaaToolkit.so",
];

/// Audited Windows x64 Maa runtime files extracted from official upstream ZIP.
/// Excludes Node bindings (.node), demo plugins, and non-Windows/mobile-only control units.
pub const WINDOWS_MAA_ALLOWED_BIN_FILES: &[&str] = &[
    "bin/concrt140.dll",
    "bin/DirectML.dll",
    "bin/dxcompiler.dll",
    "bin/dxil.dll",
    "bin/fastdeploy_ppocr_maa.dll",
    "bin/MaaAdbControlUnit.dll",
    "bin/MaaAgentClient.dll",
    "bin/MaaAgentServer.dll",
    "bin/MaaControllerProvider.exe",
    "bin/MaaControlUnit.dll",
    "bin/MaaCustomControlUnit.dll",
    "bin/MaaFramework.dll",
    "bin/MaaIpcControlUnit.dll",
    "bin/MaaRecordControlUnit.dll",
    "bin/MaaReplayControlUnit.dll",
    "bin/MaaToolkit.dll",
    "bin/MaaUtils.dll",
    "bin/MaaWin32ControlUnit.dll",
    "bin/msvcp140.dll",
    "bin/msvcp140_1.dll",
    "bin/msvcp140_2.dll",
    "bin/msvcp140_atomic_wait.dll",
    "bin/msvcp140_codecvt_ids.dll",
    "bin/onnxruntime_maa.dll",
    "bin/opencv_world4_maa.dll",
    "bin/vcruntime140.dll",
    "bin/vcruntime140_1.dll",
    "bin/webgpu_dawn_maa.dll",
];

pub const PINNED_OCR_FILES: &[PinnedUpstreamFile] = &[
    PinnedUpstreamFile {
        id: "ocr-zh-det",
        label: "中文 OCR 检测模型 (det.onnx)",
        relative_dest: "resource/model/ocr/det.onnx",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/OCR/ppocr_v4/zh_cn/det.onnx",
        size: 4_731_945,
        sha256: "767e663dded50813dca0abc9a49859e345e0f74a48b387661188f096a9211d74",
        kind: UpstreamKind::Raw,
    },
    PinnedUpstreamFile {
        id: "ocr-zh-rec",
        label: "中文 OCR 识别模型 (rec.onnx)",
        relative_dest: "resource/model/ocr/rec.onnx",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/OCR/ppocr_v4/zh_cn/rec.onnx",
        size: 10_816_419,
        sha256: "da4815ea386ee8083be319da8d20e70f4fdb0b6404ba0d2da7f675831e1b37fa",
        kind: UpstreamKind::Raw,
    },
    PinnedUpstreamFile {
        id: "ocr-zh-keys",
        label: "中文 OCR 字典 (keys.txt)",
        relative_dest: "resource/model/ocr/keys.txt",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/OCR/ppocr_v4/zh_cn/keys.txt",
        size: 26_249,
        sha256: "28b2362ad4ab2dc38769aa72feb535e3a9ddb3fd2a7585a05920e6393b1dc7f7",
        kind: UpstreamKind::Raw,
    },
    PinnedUpstreamFile {
        id: "ocr-zh-readme",
        label: "中文 OCR 说明 (README.md)",
        relative_dest: "resource/model/ocr/README.md",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/OCR/ppocr_v4/zh_cn/README.md",
        size: 588,
        sha256: "e201a33f7c8f4bdcbdca67c4365ce4bfdc6e07b3f6d6688c66d80be0a7dea42b",
        kind: UpstreamKind::Raw,
    },
    PinnedUpstreamFile {
        id: "ocr-zh-license",
        label: "OCR 许可协议 (LICENSE)",
        relative_dest: "resource/model/ocr/LICENSE",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/LICENSE",
        size: 1_060,
        sha256: "2f8ab70ffd1bd53863a27835be02757a657de693e2a2aef9111dbbfa2c5737f0",
        kind: UpstreamKind::Raw,
    },
    PinnedUpstreamFile {
        id: "ocr-en-rec",
        label: "英文 OCR 识别模型 (fgaa_en/rec.onnx)",
        relative_dest: "resource/model/ocr/fgaa_en/rec.onnx",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/OCR/ppocr_v4/en_us/rec.onnx",
        size: 7_656_612,
        sha256: "af88197ae6ab9f391e59f3f26ad8a6851c1cbbebb91d37834fb7bc21f779a8d7",
        kind: UpstreamKind::Raw,
    },
    PinnedUpstreamFile {
        id: "ocr-en-keys",
        label: "英文 OCR 字典 (fgaa_en/keys.txt)",
        relative_dest: "resource/model/ocr/fgaa_en/keys.txt",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/OCR/ppocr_v4/en_us/keys.txt",
        size: 190,
        sha256: "5662df9d2d03f0e8ca0d3b0649d6acbab904b6a14b3d3521463c71c37c668ce3",
        kind: UpstreamKind::Raw,
    },
    PinnedUpstreamFile {
        id: "ocr-en-readme",
        label: "英文 OCR 说明 (fgaa_en/README.md)",
        relative_dest: "resource/model/ocr/fgaa_en/README.md",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/OCR/ppocr_v4/en_us/README.md",
        size: 506,
        sha256: "dca83a274b29a969ea75be35d2237c085f233efed967e8ef334b24073d56ede5",
        kind: UpstreamKind::Raw,
    },
    PinnedUpstreamFile {
        id: "ocr-en-license",
        label: "英文 OCR 许可协议 (fgaa_en/LICENSE)",
        relative_dest: "resource/model/ocr/fgaa_en/LICENSE",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/LICENSE",
        size: 1_060,
        sha256: "2f8ab70ffd1bd53863a27835be02757a657de693e2a2aef9111dbbfa2c5737f0",
        kind: UpstreamKind::Raw,
    },
];

pub fn current_platform_arch() -> (&'static str, &'static str) {
    #[cfg(target_os = "android")]
    {
        ("android", "aarch64")
    }
    #[cfg(target_os = "windows")]
    {
        ("windows", "x86_64")
    }
    #[cfg(not(any(target_os = "android", target_os = "windows")))]
    {
        (std::env::consts::OS, std::env::consts::ARCH)
    }
}

pub fn current_maa_archive() -> Result<PinnedUpstreamFile, String> {
    match current_platform_arch() {
        ("android", "aarch64") => Ok(ANDROID_MAA_ARCHIVE),
        ("windows", "x86_64") => Ok(WINDOWS_MAA_ARCHIVE),
        (os, arch) => Err(format!(
            "Unsupported platform for pinned MaaFramework automation component: {os}/{arch}"
        )),
    }
}

pub fn total_download_bytes_for_current_platform() -> u64 {
    let maa = current_maa_archive().map(|f| f.size).unwrap_or(0);
    let ocr: u64 = PINNED_OCR_FILES.iter().map(|f| f.size).sum();
    maa + ocr
}

// ============================================================================
// GitHub Acceleration Settings & Route Planning
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AcceleratorMode {
    /// Default: direct GitHub first, automatically switch to gh-proxy.com on failure.
    Auto,
    /// Direct GitHub only, never fall back to any proxy.
    Direct,
    /// Always use chosen proxy (gh-proxy.com or validated custom HTTPS prefix).
    Proxy,
}

impl Default for AcceleratorMode {
    fn default() -> Self {
        Self::Auto
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProxyProvider {
    GhProxy,
    Custom,
}

impl Default for ProxyProvider {
    fn default() -> Self {
        Self::GhProxy
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubAcceleratorConfig {
    #[serde(default)]
    pub mode: AcceleratorMode,
    #[serde(default)]
    pub proxy_provider: ProxyProvider,
    #[serde(default)]
    pub custom_url: String,
}

impl Default for GitHubAcceleratorConfig {
    fn default() -> Self {
        Self {
            mode: AcceleratorMode::Auto,
            proxy_provider: ProxyProvider::GhProxy,
            custom_url: String::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadRoute {
    pub id: String,
    pub label: String,
    pub is_third_party: bool,
    pub prefix: Option<String>,
}

impl DownloadRoute {
    pub fn direct() -> Self {
        Self {
            id: "direct".into(),
            label: "GitHub 直连".into(),
            is_third_party: false,
            prefix: None,
        }
    }

    pub fn gh_proxy() -> Self {
        Self {
            id: "gh-proxy".into(),
            label: "gh-proxy.com（第三方加速）".into(),
            is_third_party: true,
            prefix: Some(GH_PROXY_PREFIX.to_string()),
        }
    }

    pub fn custom(normalized_prefix: String) -> Self {
        Self {
            id: "custom-proxy".into(),
            label: format!("自定义加速（{normalized_prefix}，第三方）"),
            is_third_party: true,
            prefix: Some(normalized_prefix),
        }
    }

    pub fn build_url(&self, original_upstream_url: &str) -> String {
        rewrite_upstream_url(original_upstream_url, self.prefix.as_deref())
    }
}

/// Validate and normalize a custom GitHub proxy prefix:
/// - Must be non-empty HTTPS URL
/// - Must have a valid host
/// - Must NOT contain username/password credentials
/// - Must NOT contain query string or fragment
/// - Ensures trailing slash '/'
pub fn normalize_custom_proxy_prefix(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("自定义加速网址不能为空".into());
    }
    let parsed = url::Url::parse(trimmed).map_err(|e| format!("无效的网址格式: {e}"))?;
    if parsed.scheme() != "https" {
        return Err("自定义加速网址必须使用 https:// 协议".into());
    }
    if parsed.host_str().is_none() {
        return Err("自定义加速网址缺少主机名".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("自定义加速网址不允许包含账号或密码".into());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("自定义加速网址不能包含查询参数或锚点".into());
    }
    let mut normalized = parsed.to_string();
    if !normalized.ends_with('/') {
        normalized.push('/');
    }
    Ok(normalized)
}

/// Rewrite a pinned upstream URL using an optional proxy prefix.
/// Always operates on the raw upstream URL so proxies are never nested.
pub fn rewrite_upstream_url(original_upstream_url: &str, proxy_prefix: Option<&str>) -> String {
    let clean_origin = original_upstream_url.trim();
    match proxy_prefix {
        None => clean_origin.to_string(),
        Some(prefix) => {
            let mut p = prefix.trim().to_string();
            if !p.ends_with('/') {
                p.push('/');
            }
            format!("{p}{clean_origin}")
        }
    }
}

/// Build the ordered route plan for a given GitHub accelerator configuration.
/// Each route is attempted at most once per download round.
pub fn build_route_plan(config: &GitHubAcceleratorConfig) -> Result<Vec<DownloadRoute>, String> {
    match config.mode {
        AcceleratorMode::Auto => Ok(vec![DownloadRoute::direct(), DownloadRoute::gh_proxy()]),
        AcceleratorMode::Direct => Ok(vec![DownloadRoute::direct()]),
        AcceleratorMode::Proxy => match config.proxy_provider {
            ProxyProvider::GhProxy => Ok(vec![DownloadRoute::gh_proxy()]),
            ProxyProvider::Custom => {
                let normalized = normalize_custom_proxy_prefix(&config.custom_url)?;
                Ok(vec![DownloadRoute::custom(normalized)])
            }
        },
    }
}

pub fn validate_accelerator_config(
    mut config: GitHubAcceleratorConfig,
) -> Result<GitHubAcceleratorConfig, String> {
    if !config.custom_url.trim().is_empty() {
        config.custom_url = normalize_custom_proxy_prefix(&config.custom_url)?;
    } else if config.mode == AcceleratorMode::Proxy
        && config.proxy_provider == ProxyProvider::Custom
    {
        return Err("选择自定义网址时必须填写有效的 HTTPS 前缀".into());
    } else {
        config.custom_url.clear();
    }
    Ok(config)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointProbeResult {
    pub kind: UpstreamKind,
    pub ok: bool,
    pub status_code: Option<u16>,
    pub latency_ms: u64,
    pub tested_url: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcceleratorTestReport {
    pub route_label: String,
    pub is_third_party: bool,
    pub release: EndpointProbeResult,
    pub raw: EndpointProbeResult,
}

// ============================================================================
// Component State, Active Pointer & Installed Manifest
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ComponentLifecycleState {
    Missing,
    Downloading,
    Verifying,
    Installed,
    Loading,
    Ready,
    NeedsRepair,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActiveComponentPointer {
    schema_version: u32,
    active_version: String,
    previous_version: Option<String>,
    updated_at_epoch_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstalledComponentManifest {
    schema_version: u32,
    component_id: String,
    version: String,
    maa_version: String,
    ocr_revision: String,
    platform: String,
    arch: String,
    installed_at_epoch_ms: u64,
    source_mode: String,
    files: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComponentFailureItem {
    pub file_id: String,
    pub label: String,
    pub upstream_url: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationComponentProgress {
    pub state: ComponentLifecycleState,
    pub phase: String,
    pub current_file_id: Option<String>,
    pub current_file_label: Option<String>,
    pub current_route: Option<String>,
    pub current_route_third_party: bool,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub speed_bytes_per_sec: u64,
    pub completed_files: usize,
    pub total_files: usize,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationComponentStatus {
    pub component_id: String,
    pub state: ComponentLifecycleState,
    pub platform: String,
    pub arch: String,
    pub target_version: String,
    pub maa_version: String,
    pub ocr_revision: String,
    pub installed_version: Option<String>,
    pub previous_version: Option<String>,
    pub can_rollback: bool,
    pub maa_dir: Option<String>,
    pub ocr_resource_dir: Option<String>,
    pub download_total_bytes: u64,
    pub installed_disk_bytes: u64,
    pub maa_loaded: bool,
    pub maa_loaded_version: Option<String>,
    pub requires_restart: bool,
    pub active_route_label: Option<String>,
    pub active_route_third_party: bool,
    pub missing_files: Vec<String>,
    pub corrupt_files: Vec<String>,
    pub last_error: Option<String>,
    pub failures: Vec<ComponentFailureItem>,
    pub accelerator: GitHubAcceleratorConfig,
    pub has_resumable_cache: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComponentActionResult {
    pub ok: bool,
    pub requires_restart: bool,
    pub message: String,
    pub status: AutomationComponentStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PartialDownloadMeta {
    url: String,
    sha256: String,
    total_size: u64,
    etag: Option<String>,
    last_modified: Option<String>,
}

// ============================================================================
// Runtime Single-Flight State
// ============================================================================

struct RuntimeCoordinator {
    busy: AtomicBool,
    cancel_requested: AtomicBool,
    requires_restart: AtomicBool,
    progress: Mutex<Option<AutomationComponentProgress>>,
    last_route: Mutex<Option<(String, bool)>>,
    last_error: Mutex<Option<String>>,
    last_failures: Mutex<Vec<ComponentFailureItem>>,
    /// Single-flight guard so concurrent connect/run/settings install calls share one operation.
    op_lock: tokio::sync::Mutex<()>,
}

static COORDINATOR: LazyLock<RuntimeCoordinator> = LazyLock::new(|| RuntimeCoordinator {
    busy: AtomicBool::new(false),
    cancel_requested: AtomicBool::new(false),
    requires_restart: AtomicBool::new(false),
    progress: Mutex::new(None),
    last_route: Mutex::new(None),
    last_error: Mutex::new(None),
    last_failures: Mutex::new(Vec::new()),
    op_lock: tokio::sync::Mutex::const_new(()),
});

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn sha256_bytes(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}

fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|e| format!("无法打开 {}: {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("读取 {} 失败: {e}", path.display()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

fn validate_safe_rel_path(rel: &str) -> Result<(), String> {
    if rel.contains(['\\', ':'])
        || rel
            .split('/')
            .any(|seg| matches!(seg, "" | "." | ".."))
    {
        return Err(format!("不安全的相对路径: {rel}"));
    }
    Ok(())
}

fn component_root(data_dir: &Path) -> PathBuf {
    data_dir.join("components").join("automation")
}

fn downloads_dir(data_dir: &Path) -> PathBuf {
    component_root(data_dir).join("downloads")
}

fn versions_dir(data_dir: &Path) -> PathBuf {
    component_root(data_dir).join("versions")
}

fn active_pointer_path(data_dir: &Path) -> PathBuf {
    component_root(data_dir).join("active.json")
}

fn accelerator_config_path(data_dir: &Path) -> PathBuf {
    data_dir.join("config").join("github-accelerator.json")
}

fn atomic_write_bytes(dest: &Path, content: &[u8]) -> Result<(), String> {
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败 {}: {e}", parent.display()))?;
    }
    let tmp = dest.with_extension(format!(
        "tmp-{}-{}",
        std::process::id(),
        now_epoch_ms()
    ));
    fs::write(&tmp, content).map_err(|e| format!("写入临时文件失败 {}: {e}", tmp.display()))?;
    if dest.exists() {
        let _ = fs::remove_file(dest);
    }
    fs::rename(&tmp, dest).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("原子替换 {} 失败: {e}", dest.display())
    })
}

pub fn load_accelerator_config(data_dir: &Path) -> GitHubAcceleratorConfig {
    let path = accelerator_config_path(data_dir);
    let Ok(text) = fs::read_to_string(&path) else {
        return GitHubAcceleratorConfig::default();
    };
    serde_json::from_str::<GitHubAcceleratorConfig>(&text)
        .ok()
        .and_then(|c| validate_accelerator_config(c).ok())
        .unwrap_or_default()
}

pub fn save_accelerator_config(
    data_dir: &Path,
    config: GitHubAcceleratorConfig,
) -> Result<GitHubAcceleratorConfig, String> {
    let validated = validate_accelerator_config(config)?;
    let bytes = serde_json::to_vec_pretty(&validated).map_err(|e| e.to_string())?;
    atomic_write_bytes(&accelerator_config_path(data_dir), &bytes)?;
    Ok(validated)
}

fn read_active_pointer(data_dir: &Path) -> Option<ActiveComponentPointer> {
    let text = fs::read_to_string(active_pointer_path(data_dir)).ok()?;
    serde_json::from_str(&text).ok()
}

fn write_active_pointer(data_dir: &Path, pointer: &ActiveComponentPointer) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(pointer).map_err(|e| e.to_string())?;
    atomic_write_bytes(&active_pointer_path(data_dir), &bytes)
}

fn dir_disk_bytes(root: &Path) -> u64 {
    let mut total = 0u64;
    let Ok(entries) = fs::read_dir(root) else {
        return 0;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            total = total.saturating_add(dir_disk_bytes(&path));
        } else if let Ok(meta) = entry.metadata() {
            total = total.saturating_add(meta.len());
        }
    }
    total
}

fn verify_version_dir(version_dir: &Path) -> (bool, Vec<String>, Vec<String>) {
    let manifest_path = version_dir.join("installed-manifest.json");
    let Ok(text) = fs::read_to_string(&manifest_path) else {
        return (false, vec!["installed-manifest.json".into()], vec![]);
    };
    let Ok(manifest) = serde_json::from_str::<InstalledComponentManifest>(&text) else {
        return (false, vec![], vec!["installed-manifest.json".into()]);
    };
    let mut missing = Vec::new();
    let mut corrupt = Vec::new();

    // Verify every file recorded in the installed manifest.
    for (rel, expected_sha) in &manifest.files {
        if validate_safe_rel_path(rel).is_err() {
            corrupt.push(rel.clone());
            continue;
        }
        let path = version_dir.join(rel);
        if !path.is_file() {
            missing.push(rel.clone());
            continue;
        }
        match sha256_file(&path) {
            Ok(actual) if actual == *expected_sha => {}
            _ => corrupt.push(rel.clone()),
        }
    }

    // Ensure all pinned OCR files are present and match current built-in pinned digests.
    for ocr in PINNED_OCR_FILES {
        let path = version_dir.join(ocr.relative_dest);
        if !path.is_file() {
            if !missing.iter().any(|m| m == ocr.relative_dest) {
                missing.push(ocr.relative_dest.to_string());
            }
        } else if sha256_file(&path).ok().as_deref() != Some(ocr.sha256)
            && !corrupt.iter().any(|c| c == ocr.relative_dest)
        {
            corrupt.push(ocr.relative_dest.to_string());
        }
    }

    // Ensure the core platform Maa library exists.
    #[cfg(target_os = "android")]
    let core_lib = "maafw/libMaaFramework.so";
    #[cfg(target_os = "windows")]
    let core_lib = "maafw/MaaFramework.dll";
    #[cfg(not(any(target_os = "android", target_os = "windows")))]
    let core_lib = "maafw/libMaaFramework.so";

    if !version_dir.join(core_lib).is_file() && !missing.iter().any(|m| m == core_lib) {
        missing.push(core_lib.to_string());
    }

    let ok = missing.is_empty() && corrupt.is_empty();
    (ok, missing, corrupt)
}

/// Resolve the active, verified Automation Component's `maafw` library directory if installed.
pub fn resolve_active_maafw_dir() -> Option<PathBuf> {
    let data_dir = crate::commands::utils::get_app_data_dir().ok()?;
    let pointer = read_active_pointer(&data_dir)?;
    let version_dir = versions_dir(&data_dir).join(&pointer.active_version);
    let (ok, _, _) = verify_version_dir(&version_dir);
    if ok {
        let dir = version_dir.join("maafw");
        if dir.is_dir() {
            return Some(dir);
        }
    }
    None
}

/// Resolve the active, verified Automation Component's `resource` overlay directory
/// (containing `model/ocr/...`) if installed and valid.
pub fn resolve_active_ocr_resource_dir() -> Option<PathBuf> {
    let data_dir = crate::commands::utils::get_app_data_dir().ok()?;
    let pointer = read_active_pointer(&data_dir)?;
    let version_dir = versions_dir(&data_dir).join(&pointer.active_version);
    let (ok, _, _) = verify_version_dir(&version_dir);
    if ok {
        let dir = version_dir.join("resource");
        if dir.join("model/ocr/det.onnx").is_file()
            && dir.join("model/ocr/fgaa_en/rec.onnx").is_file()
        {
            return Some(dir);
        }
    }
    None
}

/// Check whether a given base resource directory already contains valid pinned OCR models
/// (for example in dev/debug workspaces).
pub fn resource_dir_has_valid_ocr(resource_dir: &Path) -> bool {
    PINNED_OCR_FILES.iter().all(|ocr| {
        let rel = ocr
            .relative_dest
            .strip_prefix("resource/")
            .unwrap_or(ocr.relative_dest);
        let candidate = resource_dir.join(rel);
        candidate.is_file() && sha256_file(&candidate).ok().as_deref() == Some(ocr.sha256)
    })
}

/// On Android, pre-load Maa's shared library dependencies with RTLD_NOW | RTLD_GLOBAL in strict
/// topological order so Bionic resolves every DT_NEEDED library from the external component dir.
#[cfg(target_os = "android")]
pub fn preload_android_maa_dependencies(maafw_dir: &Path) -> Result<(), String> {
    use std::ffi::CString;
    for lib_name in ANDROID_MAA_PRELOAD_ORDER {
        let path = maafw_dir.join(lib_name);
        if !path.is_file() {
            return Err(format!("自动化组件缺少必要原生库: {}", path.display()));
        }
        // Android 14+ (API 34+) Safer Dynamic Code Loading requires dynamically loaded .so files
        // in app data storage to be read-only (0444).
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o444));
        }
        let cpath = CString::new(path.to_string_lossy().as_bytes())
            .map_err(|_| format!("非法库路径: {}", path.display()))?;
        let handle = unsafe { libc::dlopen(cpath.as_ptr(), libc::RTLD_NOW | libc::RTLD_GLOBAL) };
        if handle.is_null() {
            let err_msg = unsafe {
                let err_ptr = libc::dlerror();
                if err_ptr.is_null() {
                    "unknown dlopen error".to_string()
                } else {
                    std::ffi::CStr::from_ptr(err_ptr)
                        .to_string_lossy()
                        .into_owned()
                }
            };
            return Err(format!("加载原生库 {lib_name} 失败: {err_msg}"));
        }
    }
    Ok(())
}

// ============================================================================
// HTTP Download Engine (Resume, Route Failover, HTML Rejection, Strict SHA-256)
// ============================================================================

fn build_public_http_client(timeout_secs: Option<u64>) -> Result<reqwest::Client, String> {
    // Public component downloads MUST NOT attach private GitHub PATs, Cookies, or auth headers.
    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(CONNECT_TIMEOUT_SECS))
        .user_agent(crate::commands::utils::build_user_agent())
        .redirect(reqwest::redirect::Policy::limited(8));
    if let Some(secs) = timeout_secs {
        builder = builder.timeout(Duration::from_secs(secs));
    }
    builder.build().map_err(|e| format!("初始化下载客户端失败: {e}"))
}

fn looks_like_html_error(content_type: Option<&str>, first_chunk: &[u8]) -> bool {
    if let Some(ct) = content_type {
        let lower = ct.to_ascii_lowercase();
        if lower.contains("text/html") || lower.contains("application/xhtml") {
            return true;
        }
    }
    let prefix = std::str::from_utf8(&first_chunk[..first_chunk.len().min(256)])
        .unwrap_or("")
        .trim_start()
        .to_ascii_lowercase();
    prefix.starts_with("<!doctype html") || prefix.starts_with("<html")
}

fn parse_content_range_start(header_val: &str) -> Option<(u64, Option<u64>)> {
    // Example: "bytes 1024-2047/4096" or "bytes 1024-2047/*"
    let rest = header_val.trim().strip_prefix("bytes ")?;
    let (range_part, total_part) = rest.split_once('/')?;
    let (start_str, _end_str) = range_part.split_once('-')?;
    let start = start_str.trim().parse::<u64>().ok()?;
    let total = if total_part.trim() == "*" {
        None
    } else {
        total_part.trim().parse::<u64>().ok()
    };
    Some((start, total))
}

fn emit_progress(app: Option<&AppHandle>, progress: AutomationComponentProgress) {
    if let Ok(mut slot) = COORDINATOR.progress.lock() {
        *slot = Some(progress.clone());
    }
    if let Some(handle) = app {
        let _ = handle.emit("automation-component-progress", &progress);
    }
}

fn find_reusable_local_ocr(data_dir: &Path, ocr: &PinnedUpstreamFile) -> Option<PathBuf> {
    let rel_under_resource = ocr
        .relative_dest
        .strip_prefix("resource/")
        .unwrap_or(ocr.relative_dest);
    let mut candidates = Vec::new();
    if let Some(pointer) = read_active_pointer(data_dir) {
        candidates.push(
            versions_dir(data_dir)
                .join(&pointer.active_version)
                .join(ocr.relative_dest),
        );
        if let Some(prev) = pointer.previous_version {
            candidates.push(versions_dir(data_dir).join(prev).join(ocr.relative_dest));
        }
    }
    candidates.push(data_dir.join("resource").join(rel_under_resource));
    if let Ok(exe_dir) = crate::commands::utils::get_exe_directory() {
        candidates.push(exe_dir.join("resource").join(rel_under_resource));
    }
    for path in candidates {
        if path.is_file() && sha256_file(&path).ok().as_deref() == Some(ocr.sha256) {
            return Some(path);
        }
    }
    None
}

async fn download_single_file_with_routes(
    client: &reqwest::Client,
    file: &PinnedUpstreamFile,
    dest_path: &Path,
    routes: &[DownloadRoute],
    app: Option<&AppHandle>,
    completed_bytes_before: u64,
    total_bytes_all: u64,
    completed_files: usize,
    total_files: usize,
) -> Result<(DownloadRoute, bool), String> {
    // Already verified in downloads cache? Reuse immediately!
    if dest_path.is_file() && sha256_file(dest_path).ok().as_deref() == Some(file.sha256) {
        return Ok((DownloadRoute::direct(), true));
    }

    if let Some(parent) = dest_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建缓存目录失败: {e}"))?;
    }
    let part_path = dest_path.with_extension("part");
    let meta_path = dest_path.with_extension("meta.json");

    let mut last_err = String::new();
    for route in routes {
        if COORDINATOR.cancel_requested.load(Ordering::SeqCst) {
            return Err("CANCELLED".into());
        }
        let target_url = route.build_url(file.url);
        if let Ok(mut slot) = COORDINATOR.last_route.lock() {
            *slot = Some((route.label.clone(), route.is_third_party));
        }
        info!(
            "[automation-component] downloading {} via {} -> {}",
            file.id, route.id, target_url
        );

        match attempt_download_once(
            client,
            file,
            &target_url,
            route,
            dest_path,
            &part_path,
            &meta_path,
            app,
            completed_bytes_before,
            total_bytes_all,
            completed_files,
            total_files,
        )
        .await
        {
            Ok(()) => return Ok((route.clone(), false)),
            Err(err) if err == "CANCELLED" => return Err(err),
            Err(err) => {
                warn!(
                    "[automation-component] route {} failed for {}: {}",
                    route.id, file.id, err
                );
                last_err = format!("[{}] {}", route.label, err);
            }
        }
    }
    Err(if last_err.is_empty() {
        "没有可用的下载线路".into()
    } else {
        last_err
    })
}

#[allow(clippy::too_many_arguments)]
async fn attempt_download_once(
    client: &reqwest::Client,
    file: &PinnedUpstreamFile,
    target_url: &str,
    route: &DownloadRoute,
    dest_path: &Path,
    part_path: &Path,
    meta_path: &Path,
    app: Option<&AppHandle>,
    completed_bytes_before: u64,
    total_bytes_all: u64,
    completed_files: usize,
    total_files: usize,
) -> Result<(), String> {
    let mut resume_offset = 0u64;
    let saved_meta = fs::read_to_string(meta_path)
        .ok()
        .and_then(|s| serde_json::from_str::<PartialDownloadMeta>(&s).ok());
    if let (Some(meta), Ok(part_meta)) = (saved_meta.as_ref(), fs::metadata(part_path)) {
        if meta.sha256 == file.sha256 && part_meta.len() > 0 && part_meta.len() < file.size {
            resume_offset = part_meta.len();
        }
    }

    let mut req = client.get(target_url);
    if resume_offset > 0 {
        req = req.header(reqwest::header::RANGE, format!("bytes={resume_offset}-"));
        if let Some(meta) = saved_meta.as_ref() {
            if let Some(etag) = &meta.etag {
                req = req.header(reqwest::header::IF_RANGE, etag.as_str());
            } else if let Some(lm) = &meta.last_modified {
                req = req.header(reqwest::header::IF_RANGE, lm.as_str());
            }
        }
    }

    let resp = tokio::time::timeout(Duration::from_secs(STALL_TIMEOUT_SECS), req.send())
        .await
        .map_err(|_| "连接或响应超时".to_string())?
        .map_err(|e| format!("网络请求失败: {e}"))?;

    let status = resp.status();
    if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
        let _ = fs::remove_file(part_path);
        let _ = fs::remove_file(meta_path);
        return Err("断点续传偏移不匹配，已重置缓存".into());
    }
    if !(status.is_success() || status == reqwest::StatusCode::PARTIAL_CONTENT) {
        return Err(format!("HTTP 状态异常: {}", status.as_u16()));
    }

    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let resp_etag = resp
        .headers()
        .get(reqwest::header::ETAG)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let resp_lm = resp
        .headers()
        .get(reqwest::header::LAST_MODIFIED)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);

    let mut appending = false;
    if resume_offset > 0 && status == reqwest::StatusCode::PARTIAL_CONTENT {
        let range_ok = resp
            .headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .and_then(parse_content_range_start)
            .is_some_and(|(start, total)| {
                start == resume_offset && total.is_none_or(|t| t == file.size)
            });
        let identity_ok = saved_meta.as_ref().is_some_and(|meta| {
            let etag_ok = match (&meta.etag, &resp_etag) {
                (Some(a), Some(b)) => a == b,
                _ => true,
            };
            let lm_ok = match (&meta.last_modified, &resp_lm) {
                (Some(a), Some(b)) => a == b,
                _ => true,
            };
            etag_ok && lm_ok
        });
        if range_ok && identity_ok {
            appending = true;
        } else {
            resume_offset = 0;
        }
    } else {
        resume_offset = 0;
    }

    let mut out_file = if appending {
        OpenOptions::new()
            .append(true)
            .open(part_path)
            .map_err(|e| format!("打开续传文件失败: {e}"))?
    } else {
        File::create(part_path).map_err(|e| format!("创建临时下载文件失败: {e}"))?
    };

    let meta = PartialDownloadMeta {
        url: file.url.to_string(),
        sha256: file.sha256.to_string(),
        total_size: file.size,
        etag: resp_etag,
        last_modified: resp_lm,
    };
    if let Ok(meta_bytes) = serde_json::to_vec(&meta) {
        let _ = fs::write(meta_path, meta_bytes);
    }

    let mut downloaded_this_file = resume_offset;
    let mut stream = resp.bytes_stream();
    let mut checked_first_chunk = appending;
    let started_at = Instant::now();
    let mut last_emit = Instant::now() - Duration::from_secs(1);
    let mut bytes_since_start = 0u64;

    while let Some(chunk_res) =
        tokio::time::timeout(Duration::from_secs(STALL_TIMEOUT_SECS), stream.next())
            .await
            .map_err(|_| "下载传输停滞超时".to_string())?
    {
        if COORDINATOR.cancel_requested.load(Ordering::SeqCst) {
            let _ = out_file.flush();
            return Err("CANCELLED".into());
        }
        let chunk = chunk_res.map_err(|e| format!("读取响应流失败: {e}"))?;
        if !checked_first_chunk {
            checked_first_chunk = true;
            if looks_like_html_error(content_type.as_deref(), &chunk) {
                drop(out_file);
                let _ = fs::remove_file(part_path);
                let _ = fs::remove_file(meta_path);
                return Err("线路返回了 HTML 错误页而非目标文件".into());
            }
        }
        out_file
            .write_all(&chunk)
            .map_err(|e| format!("写入磁盘失败（请检查剩余空间）: {e}"))?;
        downloaded_this_file = downloaded_this_file.saturating_add(chunk.len() as u64);
        bytes_since_start = bytes_since_start.saturating_add(chunk.len() as u64);

        if downloaded_this_file > file.size {
            drop(out_file);
            let _ = fs::remove_file(part_path);
            let _ = fs::remove_file(meta_path);
            return Err(format!(
                "文件大小超出预期（预期 {} 字节）",
                file.size
            ));
        }

        if last_emit.elapsed() >= Duration::from_millis(120) {
            last_emit = Instant::now();
            let elapsed = started_at.elapsed().as_secs_f64().max(0.05);
            let speed = (bytes_since_start as f64 / elapsed) as u64;
            emit_progress(
                app,
                AutomationComponentProgress {
                    state: ComponentLifecycleState::Downloading,
                    phase: "downloading".into(),
                    current_file_id: Some(file.id.into()),
                    current_file_label: Some(file.label.into()),
                    current_route: Some(route.label.clone()),
                    current_route_third_party: route.is_third_party,
                    downloaded_bytes: completed_bytes_before.saturating_add(downloaded_this_file),
                    total_bytes: total_bytes_all,
                    speed_bytes_per_sec: speed,
                    completed_files,
                    total_files,
                    message: None,
                },
            );
        }
    }
    out_file.flush().map_err(|e| format!("刷盘失败: {e}"))?;
    drop(out_file);

    if downloaded_this_file != file.size {
        return Err(format!(
            "下载不完整（已收到 {downloaded_this_file}/{} 字节）",
            file.size
        ));
    }

    // Strict SHA-256 verification against built-in digest.
    let actual_sha = sha256_file(part_path)?;
    if actual_sha != file.sha256 {
        let _ = fs::remove_file(part_path);
        let _ = fs::remove_file(meta_path);
        return Err(format!(
            "SHA-256 校验失败（已丢弃损坏文件）：期望 {}，实际 {}",
            &file.sha256[..12],
            &actual_sha[..12]
        ));
    }

    if dest_path.exists() {
        let _ = fs::remove_file(dest_path);
    }
    fs::rename(part_path, dest_path).map_err(|e| format!("保存校验文件失败: {e}"))?;
    let _ = fs::remove_file(meta_path);
    Ok(())
}

// ============================================================================
// Archive Allowlist Extraction & Staging
// ============================================================================

fn validate_extracted_binary(platform: &str, name: &str, bytes: &[u8]) -> Result<(), String> {
    match platform {
        "android" => {
            if name.ends_with(".so") {
                // ELF64 little-endian EM_AARCH64 (183)
                if bytes.len() < 20
                    || &bytes[0..6] != b"\x7fELF\x02\x01"
                    || u16::from_le_bytes([bytes[18], bytes[19]]) != 183
                {
                    return Err(format!("原生库架构不匹配（非 Android ARM64 ELF）: {name}"));
                }
            }
            Ok(())
        }
        "windows" => {
            if name.ends_with(".dll") || name.ends_with(".exe") {
                if bytes.len() < 2 || &bytes[0..2] != b"MZ" {
                    return Err(format!("无效的 Windows PE 二进制文件: {name}"));
                }
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

fn extract_verified_maa_archive(
    archive_path: &Path,
    staging_root: &Path,
    platform: &str,
    recorded_files: &mut BTreeMap<String, String>,
) -> Result<(), String> {
    let file = File::open(archive_path)
        .map_err(|e| format!("无法打开 MaaFramework 压缩包 {}: {e}", archive_path.display()))?;
    let mut zip =
        zip::ZipArchive::new(file).map_err(|e| format!("MaaFramework ZIP 格式损坏: {e}"))?;

    let allowed_bin: &[&str] = match platform {
        "android" => ANDROID_MAA_ALLOWED_LIBS,
        "windows" => WINDOWS_MAA_ALLOWED_BIN_FILES,
        other => return Err(format!("不支持的平台: {other}")),
    };

    let maafw_dest = staging_root.join("maafw");
    fs::create_dir_all(&maafw_dest).map_err(|e| format!("创建 maafw 目录失败: {e}"))?;

    let mut extracted_count = 0usize;
    for idx in 0..zip.len() {
        let mut entry = zip.by_index(idx).map_err(|e| e.to_string())?;
        if entry.is_dir() {
            continue;
        }
        let name = entry.name().replace('\\', "/");
        if validate_safe_rel_path(&name).is_err() {
            continue;
        }

        let target_rel = if allowed_bin.contains(&name.as_str()) {
            let file_name = Path::new(&name)
                .file_name()
                .and_then(|s| s.to_str())
                .ok_or_else(|| format!("非法条目名: {name}"))?;
            format!("maafw/{file_name}")
        } else if name == "LICENSE.md" {
            "licenses/MaaFramework.md".to_string()
        } else if platform == "windows" && name.starts_with("share/MaaAgentBinary/") {
            name.clone()
        } else {
            continue;
        };

        let mut bytes = Vec::with_capacity(entry.size() as usize);
        entry
            .read_to_end(&mut bytes)
            .map_err(|e| format!("解压 {name} 失败: {e}"))?;
        validate_extracted_binary(platform, &name, &bytes)?;

        let out_path = staging_root.join(&target_rel);
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::write(&out_path, &bytes).map_err(|e| format!("写入 {} 失败: {e}", out_path.display()))?;
        #[cfg(all(target_os = "android", unix))]
        if target_rel.ends_with(".so") {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&out_path, fs::Permissions::from_mode(0o444));
        }

        recorded_files.insert(target_rel, sha256_bytes(&bytes));
        extracted_count += 1;
    }

    if extracted_count < allowed_bin.len() {
        return Err(format!(
            "MaaFramework 压缩包缺少必要运行库（仅提取 {extracted_count}/{}）",
            allowed_bin.len()
        ));
    }
    Ok(())
}

/// Assemble and atomically activate a version directory from verified Maa ZIP + verified OCR map.
fn stage_and_activate_component(
    data_dir: &Path,
    maa_zip_path: &Path,
    ocr_sources: &BTreeMap<String, PathBuf>,
    source_mode: &str,
) -> Result<PathBuf, String> {
    let (platform, arch) = current_platform_arch();
    let expected_archive = current_maa_archive()?;

    // Re-verify ZIP digest before extracting.
    let actual_zip_sha = sha256_file(maa_zip_path)?;
    if actual_zip_sha != expected_archive.sha256 {
        return Err(format!(
            "MaaFramework 压缩包 SHA-256 不匹配：期望 {}，实际 {}",
            &expected_archive.sha256[..12],
            &actual_zip_sha[..12]
        ));
    }

    let versions = versions_dir(data_dir);
    fs::create_dir_all(&versions).map_err(|e| format!("创建组件版本目录失败: {e}"))?;
    let nonce = now_epoch_ms();
    let staging = versions.join(format!(".stage-{}-{nonce}", std::process::id()));
    fs::create_dir_all(&staging).map_err(|e| format!("创建暂存目录失败: {e}"))?;

    let mut recorded_files = BTreeMap::new();
    let stage_result: Result<(), String> = (|| {
        extract_verified_maa_archive(maa_zip_path, &staging, platform, &mut recorded_files)?;

        for ocr in PINNED_OCR_FILES {
            let src = ocr_sources
                .get(ocr.id)
                .ok_or_else(|| format!("缺少 OCR 文件: {}", ocr.relative_dest))?;
            let bytes =
                fs::read(src).map_err(|e| format!("读取 {} 失败: {e}", src.display()))?;
            let actual = sha256_bytes(&bytes);
            if actual != ocr.sha256 {
                return Err(format!(
                    "OCR 文件 {} 校验失败：期望 {}，实际 {}",
                    ocr.relative_dest,
                    &ocr.sha256[..12],
                    &actual[..12]
                ));
            }
            let dest = staging.join(ocr.relative_dest);
            if let Some(parent) = dest.parent() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            fs::write(&dest, &bytes).map_err(|e| format!("写入 {} 失败: {e}", dest.display()))?;
            recorded_files.insert(ocr.relative_dest.to_string(), actual);
        }

        let manifest = InstalledComponentManifest {
            schema_version: 1,
            component_id: COMPONENT_ID.to_string(),
            version: COMPONENT_VERSION.to_string(),
            maa_version: MAA_VERSION.to_string(),
            ocr_revision: OCR_REVISION.to_string(),
            platform: platform.to_string(),
            arch: arch.to_string(),
            installed_at_epoch_ms: nonce,
            source_mode: source_mode.to_string(),
            files: recorded_files,
        };
        let manifest_bytes = serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?;
        fs::write(staging.join("installed-manifest.json"), manifest_bytes)
            .map_err(|e| format!("写入组件清单失败: {e}"))?;
        Ok(())
    })();

    if let Err(err) = stage_result {
        let _ = fs::remove_dir_all(&staging);
        return Err(err);
    }

    // Verify staged directory before switching pointer.
    let (valid, missing, corrupt) = verify_version_dir(&staging);
    if !valid {
        let _ = fs::remove_dir_all(&staging);
        return Err(format!(
            "暂存组件完整性检查失败（缺失 {} 个，损坏 {} 个）",
            missing.len(),
            corrupt.len()
        ));
    }

    let version_folder_name = format!("{COMPONENT_VERSION}-{nonce}");
    let final_dir = versions.join(&version_folder_name);
    fs::rename(&staging, &final_dir).map_err(|e| {
        let _ = fs::remove_dir_all(&staging);
        format!("原子发布组件目录失败: {e}")
    })?;

    let prev_pointer = read_active_pointer(data_dir);
    let previous_version = prev_pointer
        .as_ref()
        .map(|p| p.active_version.clone())
        .filter(|v| v != &version_folder_name && versions.join(v).is_dir());

    let new_pointer = ActiveComponentPointer {
        schema_version: 1,
        active_version: version_folder_name,
        previous_version,
        updated_at_epoch_ms: now_epoch_ms(),
    };
    write_active_pointer(data_dir, &new_pointer)?;
    Ok(final_dir)
}

/// Self-check the active component:
/// 1. All files match pinned SHA-256 digests
/// 2. MaaFramework loads & reports version
/// 3. Resource bundle loads base + OCR overlay without error
async fn run_post_install_self_check(app: &AppHandle, installed_dir: &Path) -> Result<String, String> {
    let (ok, missing, corrupt) = verify_version_dir(installed_dir);
    if !ok {
        return Err(format!(
            "组件文件完整性自检失败：缺失 {:?}，损坏 {:?}",
            missing, corrupt
        ));
    }

    let maafw_dir = installed_dir.join("maafw");
    let ocr_res_dir = installed_dir.join("resource");

    let state = app.state::<Arc<crate::commands::MaaState>>();
    let loaded_version =
        crate::commands::maa_core::maa_init(app.clone(), state, Some(maafw_dir.to_string_lossy().to_string()))
            .await
            .map_err(|e| format!("MaaFramework 原生库加载自检失败: {e}"))?;

    // Verify Resource can load base bundle (if available) + OCR overlay bundle cleanly.
    let ocr_dir_clone = ocr_res_dir.clone();
    let base_res_dir = crate::commands::utils::get_exe_directory()
        .ok()
        .map(|d| d.join("resource"))
        .filter(|p| p.is_dir());

    tokio::task::spawn_blocking(move || -> Result<(), String> {
        let res = maa_framework::resource::Resource::new()
            .map_err(|e| format!("创建 MaaResource 失败: {e}"))?;
        if let Some(base) = base_res_dir {
            let job = res
                .post_bundle(&base.to_string_lossy())
                .map_err(|e| format!("加载基础资源目录失败: {e}"))?;
            let status = job.wait();
            if status != maa_framework::MaaStatus::SUCCEEDED {
                return Err(format!("基础资源加载自检未通过: {status:?}"));
            }
        }
        let job = res
            .post_bundle(&ocr_dir_clone.to_string_lossy())
            .map_err(|e| format!("加载 OCR 资源目录失败: {e}"))?;
        let status = job.wait();
        if status != maa_framework::MaaStatus::SUCCEEDED {
            return Err(format!("OCR 资源加载自检未通过: {status:?}"));
        }
        if !res.loaded() {
            return Err("MaaResource 自检状态为未加载".into());
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())??;

    Ok(loaded_version)
}

fn has_running_maa_tasks(app: &AppHandle) -> bool {
    let Some(state) = app.try_state::<Arc<crate::commands::MaaState>>() else {
        return false;
    };
    state
        .instances
        .lock()
        .map(|instances| {
            instances
                .values()
                .any(|inst| inst.tasker.as_ref().is_some_and(|t| t.running()))
        })
        .unwrap_or(false)
}

pub fn build_status_snapshot(data_dir: &Path) -> AutomationComponentStatus {
    let (platform, arch) = current_platform_arch();
    let accelerator = load_accelerator_config(data_dir);
    let pointer = read_active_pointer(data_dir);
    let maa_loaded_version = maa_framework::sys::loaded_library()
        .and_then(|_| std::panic::catch_unwind(|| maa_framework::maa_version().to_string()).ok());
    let maa_loaded = maa_loaded_version.is_some();
    let requires_restart = COORDINATOR.requires_restart.load(Ordering::SeqCst);
    let last_route = COORDINATOR.last_route.lock().ok().and_then(|g| g.clone());
    let last_error = COORDINATOR.last_error.lock().ok().and_then(|g| g.clone());
    let failures = COORDINATOR
        .last_failures
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();

    let has_resumable_cache = fs::read_dir(downloads_dir(data_dir))
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .any(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            name.ends_with(".part") || name.ends_with(".zip") || name.ends_with(".onnx")
        });

    let mut installed_version = None;
    let mut previous_version = None;
    let mut can_rollback = false;
    let mut maa_dir = None;
    let mut ocr_resource_dir = None;
    let mut installed_disk_bytes = 0u64;
    let mut missing_files = Vec::new();
    let mut corrupt_files = Vec::new();

    let mut state = if COORDINATOR.busy.load(Ordering::SeqCst) {
        COORDINATOR
            .progress
            .lock()
            .ok()
            .and_then(|p| p.as_ref().map(|x| x.state.clone()))
            .unwrap_or(ComponentLifecycleState::Downloading)
    } else if let Some(ptr) = pointer {
        let active_dir = versions_dir(data_dir).join(&ptr.active_version);
        if let Some(prev) = &ptr.previous_version {
            let prev_dir = versions_dir(data_dir).join(prev);
            let (prev_ok, _, _) = verify_version_dir(&prev_dir);
            if prev_ok {
                previous_version = Some(prev.clone());
                can_rollback = true;
            }
        }
        let (ok, missing, corrupt) = verify_version_dir(&active_dir);
        missing_files = missing;
        corrupt_files = corrupt;
        if ok {
            installed_version = Some(ptr.active_version);
            maa_dir = Some(active_dir.join("maafw").to_string_lossy().to_string());
            ocr_resource_dir = Some(active_dir.join("resource").to_string_lossy().to_string());
            installed_disk_bytes = dir_disk_bytes(&active_dir);
            if maa_loaded {
                ComponentLifecycleState::Ready
            } else {
                ComponentLifecycleState::Installed
            }
        } else {
            installed_version = Some(ptr.active_version);
            ComponentLifecycleState::NeedsRepair
        }
    } else {
        // Fallback check: dev/debug local workspace may already have both legacy maafw and OCR.
        let dev_maafw = crate::commands::utils::get_maafw_dir()
            .ok()
            .filter(|p| p.join("MaaFramework.dll").is_file() || p.join("libMaaFramework.so").is_file());
        let dev_res = crate::commands::utils::get_exe_directory()
            .ok()
            .map(|d| d.join("resource"))
            .filter(|p| resource_dir_has_valid_ocr(p));
        if let (Some(m), Some(r)) = (dev_maafw, dev_res) {
            maa_dir = Some(m.to_string_lossy().to_string());
            ocr_resource_dir = Some(r.to_string_lossy().to_string());
            installed_version = Some("local-workspace".into());
            if maa_loaded {
                ComponentLifecycleState::Ready
            } else {
                ComponentLifecycleState::Installed
            }
        } else {
            ComponentLifecycleState::Missing
        }
    };

    if matches!(state, ComponentLifecycleState::Missing) && last_error.is_some() {
        state = ComponentLifecycleState::Error;
    }

    AutomationComponentStatus {
        component_id: COMPONENT_ID.to_string(),
        state,
        platform: platform.to_string(),
        arch: arch.to_string(),
        target_version: COMPONENT_VERSION.to_string(),
        maa_version: MAA_VERSION.to_string(),
        ocr_revision: OCR_REVISION.to_string(),
        installed_version,
        previous_version,
        can_rollback,
        maa_dir,
        ocr_resource_dir,
        download_total_bytes: total_download_bytes_for_current_platform(),
        installed_disk_bytes,
        maa_loaded,
        maa_loaded_version,
        requires_restart,
        active_route_label: last_route.as_ref().map(|(l, _)| l.clone()),
        active_route_third_party: last_route.as_ref().is_some_and(|(_, tp)| *tp),
        missing_files,
        corrupt_files,
        last_error,
        failures,
        accelerator,
        has_resumable_cache,
    }
}

// ============================================================================
// Tauri Commands
// ============================================================================

#[tauri::command]
pub async fn automation_component_status() -> Result<AutomationComponentStatus, String> {
    let data_dir = crate::commands::utils::get_app_data_dir()?;
    Ok(build_status_snapshot(&data_dir))
}

#[tauri::command]
pub async fn github_accelerator_get_config() -> Result<GitHubAcceleratorConfig, String> {
    let data_dir = crate::commands::utils::get_app_data_dir()?;
    Ok(load_accelerator_config(&data_dir))
}

#[tauri::command]
pub async fn github_accelerator_set_config(
    config: GitHubAcceleratorConfig,
) -> Result<GitHubAcceleratorConfig, String> {
    let data_dir = crate::commands::utils::get_app_data_dir()?;
    save_accelerator_config(&data_dir, config)
}

async fn probe_single_endpoint(
    client: &reqwest::Client,
    route: &DownloadRoute,
    upstream_url: &str,
    kind: UpstreamKind,
) -> EndpointProbeResult {
    let tested_url = route.build_url(upstream_url);
    let started = Instant::now();
    let req = client
        .get(&tested_url)
        .header(reqwest::header::RANGE, "bytes=0-63");
    match req.send().await {
        Ok(resp) => {
            let status = resp.status();
            let ct = resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            let bytes = resp.bytes().await.unwrap_or_default();
            let latency_ms = started.elapsed().as_millis() as u64;
            let is_html = looks_like_html_error(ct.as_deref(), &bytes);
            let ok = (status.is_success() || status == reqwest::StatusCode::PARTIAL_CONTENT)
                && !is_html
                && !bytes.is_empty();
            EndpointProbeResult {
                kind,
                ok,
                status_code: Some(status.as_u16()),
                latency_ms,
                tested_url,
                error: if ok {
                    None
                } else if is_html {
                    Some("返回了 HTML 页面而非文件内容".into())
                } else {
                    Some(format!("HTTP {}", status.as_u16()))
                },
            }
        }
        Err(e) => EndpointProbeResult {
            kind,
            ok: false,
            status_code: None,
            latency_ms: started.elapsed().as_millis() as u64,
            tested_url,
            error: Some(e.to_string()),
        },
    }
}

#[tauri::command]
pub async fn github_accelerator_test(
    config: Option<GitHubAcceleratorConfig>,
) -> Result<AcceleratorTestReport, String> {
    let data_dir = crate::commands::utils::get_app_data_dir()?;
    let cfg = match config {
        Some(c) => validate_accelerator_config(c)?,
        None => load_accelerator_config(&data_dir),
    };
    let route = match cfg.mode {
        AcceleratorMode::Direct => DownloadRoute::direct(),
        AcceleratorMode::Auto => DownloadRoute::gh_proxy(),
        AcceleratorMode::Proxy => match cfg.proxy_provider {
            ProxyProvider::GhProxy => DownloadRoute::gh_proxy(),
            ProxyProvider::Custom => {
                DownloadRoute::custom(normalize_custom_proxy_prefix(&cfg.custom_url)?)
            }
        },
    };
    let client = build_public_http_client(Some(TEST_TIMEOUT_SECS))?;
    let archive = current_maa_archive().unwrap_or(WINDOWS_MAA_ARCHIVE);
    let raw_sample = &PINNED_OCR_FILES[6]; // fgaa_en/keys.txt (190 bytes)
    let (release, raw) = tokio::join!(
        probe_single_endpoint(&client, &route, archive.url, UpstreamKind::Release),
        probe_single_endpoint(&client, &route, raw_sample.url, UpstreamKind::Raw),
    );
    Ok(AcceleratorTestReport {
        route_label: route.label,
        is_third_party: route.is_third_party,
        release,
        raw,
    })
}

#[tauri::command]
pub async fn automation_component_cancel() -> Result<bool, String> {
    if COORDINATOR.busy.load(Ordering::SeqCst) {
        COORDINATOR.cancel_requested.store(true, Ordering::SeqCst);
        Ok(true)
    } else {
        Ok(false)
    }
}

#[tauri::command]
pub async fn automation_component_install(app: AppHandle) -> Result<ComponentActionResult, String> {
    // Single-flight: concurrent calls await the same lock instead of duplicating downloads.
    let _op_guard = COORDINATOR.op_lock.lock().await;
    if has_running_maa_tasks(&app) {
        return Err("当前有自动化任务正在运行，请先停止任务再安装或修复组件".into());
    }

    let data_dir = crate::commands::utils::get_app_data_dir()?;
    let archive = current_maa_archive()?;
    let accel_cfg = load_accelerator_config(&data_dir);
    let routes = build_route_plan(&accel_cfg)?;

    COORDINATOR.cancel_requested.store(false, Ordering::SeqCst);
    COORDINATOR.busy.store(true, Ordering::SeqCst);
    if let Ok(mut e) = COORDINATOR.last_error.lock() {
        *e = None;
    }
    if let Ok(mut f) = COORDINATOR.last_failures.lock() {
        f.clear();
    }

    let total_files = 1 + PINNED_OCR_FILES.len();
    let total_bytes = total_download_bytes_for_current_platform();
    let dl_root = downloads_dir(&data_dir);
    let client = build_public_http_client(None)?;

    let run_result: Result<(PathBuf, String), String> = async {
        let mut completed_bytes = 0u64;
        let mut completed_files = 0usize;
        let mut failures: Vec<ComponentFailureItem> = Vec::new();

        // 1. Download MaaFramework official upstream ZIP.
        let maa_dest = dl_root.join(format!("{}-{}.zip", archive.id, MAA_VERSION));
        emit_progress(
            Some(&app),
            AutomationComponentProgress {
                state: ComponentLifecycleState::Downloading,
                phase: "downloading".into(),
                current_file_id: Some(archive.id.into()),
                current_file_label: Some(archive.label.into()),
                current_route: routes.first().map(|r| r.label.clone()),
                current_route_third_party: routes.first().is_some_and(|r| r.is_third_party),
                downloaded_bytes: completed_bytes,
                total_bytes,
                speed_bytes_per_sec: 0,
                completed_files,
                total_files,
                message: Some("正在准备 MaaFramework 运行库".into()),
            },
        );

        match download_single_file_with_routes(
            &client,
            &archive,
            &maa_dest,
            &routes,
            Some(&app),
            completed_bytes,
            total_bytes,
            completed_files,
            total_files,
        )
        .await
        {
            Ok(_) => {
                completed_bytes = completed_bytes.saturating_add(archive.size);
                completed_files += 1;
            }
            Err(err) if err == "CANCELLED" => return Err("已取消下载（已校验分块已保留）".into()),
            Err(err) => {
                failures.push(ComponentFailureItem {
                    file_id: archive.id.into(),
                    label: archive.label.into(),
                    upstream_url: archive.url.into(),
                    reason: err,
                });
            }
        }

        // 2. Download or reuse all 9 pinned OCR files.
        let mut ocr_sources: BTreeMap<String, PathBuf> = BTreeMap::new();
        for ocr in PINNED_OCR_FILES {
            if COORDINATOR.cancel_requested.load(Ordering::SeqCst) {
                return Err("已取消下载（已校验分块已保留）".into());
            }
            if let Some(reused) = find_reusable_local_ocr(&data_dir, ocr) {
                ocr_sources.insert(ocr.id.into(), reused);
                completed_bytes = completed_bytes.saturating_add(ocr.size);
                completed_files += 1;
                continue;
            }
            let ocr_dest = dl_root.join(format!("{}-{}.blob", ocr.id, &ocr.sha256[..12]));
            match download_single_file_with_routes(
                &client,
                ocr,
                &ocr_dest,
                &routes,
                Some(&app),
                completed_bytes,
                total_bytes,
                completed_files,
                total_files,
            )
            .await
            {
                Ok(_) => {
                    ocr_sources.insert(ocr.id.into(), ocr_dest);
                    completed_bytes = completed_bytes.saturating_add(ocr.size);
                    completed_files += 1;
                }
                Err(err) if err == "CANCELLED" => {
                    return Err("已取消下载（已校验分块已保留）".into());
                }
                Err(err) => {
                    failures.push(ComponentFailureItem {
                        file_id: ocr.id.into(),
                        label: ocr.label.into(),
                        upstream_url: ocr.url.into(),
                        reason: err,
                    });
                }
            }
        }

        if !failures.is_empty() {
            if let Ok(mut f) = COORDINATOR.last_failures.lock() {
                *f = failures.clone();
            }
            let summary = failures
                .iter()
                .map(|x| format!("{}: {}", x.label, x.reason))
                .collect::<Vec<_>>()
                .join("；");
            return Err(format!("部分组件文件下载失败：{summary}"));
        }

        // 3. Extract, verify digests, and atomically activate.
        emit_progress(
            Some(&app),
            AutomationComponentProgress {
                state: ComponentLifecycleState::Verifying,
                phase: "extracting".into(),
                current_file_id: None,
                current_file_label: Some("正在校验并组装自动化组件".into()),
                current_route: None,
                current_route_third_party: false,
                downloaded_bytes: total_bytes,
                total_bytes,
                speed_bytes_per_sec: 0,
                completed_files: total_files,
                total_files,
                message: Some("正在校验 SHA-256 并解压运行库与 OCR 模型".into()),
            },
        );

        let data_dir_clone = data_dir.clone();
        let maa_dest_clone = maa_dest.clone();
        let installed_dir = tokio::task::spawn_blocking(move || {
            stage_and_activate_component(&data_dir_clone, &maa_dest_clone, &ocr_sources, "online")
        })
        .await
        .map_err(|e| e.to_string())??;

        // 4. Load library & self-check resource + OCR models before marking usable.
        emit_progress(
            Some(&app),
            AutomationComponentProgress {
                state: ComponentLifecycleState::Loading,
                phase: "self_check".into(),
                current_file_id: None,
                current_file_label: Some("正在加载运行库并自检 OCR 资源".into()),
                current_route: None,
                current_route_third_party: false,
                downloaded_bytes: total_bytes,
                total_bytes,
                speed_bytes_per_sec: 0,
                completed_files: total_files,
                total_files,
                message: Some("正在验证原生库加载与中英文 OCR 模型完整性".into()),
            },
        );

        let loaded_ver = run_post_install_self_check(&app, &installed_dir).await?;
        Ok((installed_dir, loaded_ver))
    }
    .await;

    COORDINATOR.busy.store(false, Ordering::SeqCst);
    match run_result {
        Ok((_dir, loaded_ver)) => {
            if let Ok(mut e) = COORDINATOR.last_error.lock() {
                *e = None;
            }
            emit_progress(
                Some(&app),
                AutomationComponentProgress {
                    state: ComponentLifecycleState::Ready,
                    phase: "ready".into(),
                    current_file_id: None,
                    current_file_label: None,
                    current_route: None,
                    current_route_third_party: false,
                    downloaded_bytes: total_bytes,
                    total_bytes,
                    speed_bytes_per_sec: 0,
                    completed_files: total_files,
                    total_files,
                    message: Some(format!("自动化组件已就绪（MaaFramework {loaded_ver}）")),
                },
            );
            let status = build_status_snapshot(&data_dir);
            Ok(ComponentActionResult {
                ok: true,
                requires_restart: COORDINATOR.requires_restart.load(Ordering::SeqCst),
                message: format!("自动化组件安装并自检通过（MaaFramework {loaded_ver}）"),
                status,
            })
        }
        Err(err) => {
            if let Ok(mut e) = COORDINATOR.last_error.lock() {
                *e = Some(err.clone());
            }
            let status = build_status_snapshot(&data_dir);
            emit_progress(
                Some(&app),
                AutomationComponentProgress {
                    state: status.state.clone(),
                    phase: "error".into(),
                    current_file_id: None,
                    current_file_label: None,
                    current_route: None,
                    current_route_third_party: false,
                    downloaded_bytes: 0,
                    total_bytes,
                    speed_bytes_per_sec: 0,
                    completed_files: 0,
                    total_files,
                    message: Some(err.clone()),
                },
            );
            Ok(ComponentActionResult {
                ok: false,
                requires_restart: false,
                message: err,
                status,
            })
        }
    }
}

/// Offline import: accepts local official MaaFramework ZIP + local OCR directory
/// (containing `det.onnx`, `rec.onnx`, `keys.txt`, `README.md`, `LICENSE`, and `fgaa_en/...`
/// OR the `resource/model/ocr` layout), validates every file against built-in SHA-256 digests,
/// extracts and atomically activates, then runs post-install self-check.
#[tauri::command]
pub async fn automation_component_import_offline(
    app: AppHandle,
    maa_zip_path: String,
    ocr_dir_path: String,
) -> Result<ComponentActionResult, String> {
    let _op_guard = COORDINATOR.op_lock.lock().await;
    if has_running_maa_tasks(&app) {
        return Err("当前有自动化任务正在运行，请先停止任务再导入离线组件".into());
    }
    let data_dir = crate::commands::utils::get_app_data_dir()?;
    let zip_path = PathBuf::from(maa_zip_path.trim());
    let ocr_root = PathBuf::from(ocr_dir_path.trim());
    if !zip_path.is_file() {
        return Err(format!("找不到指定的 MaaFramework ZIP 文件: {}", zip_path.display()));
    }
    if !ocr_root.is_dir() {
        return Err(format!("找不到指定的 OCR 目录: {}", ocr_root.display()));
    }

    // Locate each of the 9 pinned OCR files inside ocr_root (supports both `model/ocr` root
    // and `resource/` parent root).
    let mut ocr_sources = BTreeMap::new();
    for ocr in PINNED_OCR_FILES {
        let under_ocr = ocr
            .relative_dest
            .strip_prefix("resource/model/ocr/")
            .unwrap_or(ocr.relative_dest);
        let under_res = ocr
            .relative_dest
            .strip_prefix("resource/")
            .unwrap_or(ocr.relative_dest);
        let candidates = [
            ocr_root.join(under_ocr),
            ocr_root.join(under_res),
            ocr_root.join(ocr.relative_dest),
        ];
        let found = candidates.into_iter().find(|p| p.is_file()).ok_or_else(|| {
            format!(
                "离线 OCR 目录缺少文件：{}（目录：{}）",
                under_ocr,
                ocr_root.display()
            )
        })?;
        ocr_sources.insert(ocr.id.to_string(), found);
    }

    COORDINATOR.busy.store(true, Ordering::SeqCst);
    let data_dir_clone = data_dir.clone();
    let stage_res = tokio::task::spawn_blocking(move || {
        stage_and_activate_component(&data_dir_clone, &zip_path, &ocr_sources, "offline-import")
    })
    .await
    .map_err(|e| e.to_string())?;

    let final_res = match stage_res {
        Ok(installed_dir) => run_post_install_self_check(&app, &installed_dir)
            .await
            .map(|ver| format!("离线导入并自检通过（MaaFramework {ver}）")),
        Err(e) => Err(e),
    };
    COORDINATOR.busy.store(false, Ordering::SeqCst);

    match final_res {
        Ok(msg) => {
            if let Ok(mut e) = COORDINATOR.last_error.lock() {
                *e = None;
            }
            if let Ok(mut f) = COORDINATOR.last_failures.lock() {
                f.clear();
            }
            let status = build_status_snapshot(&data_dir);
            Ok(ComponentActionResult {
                ok: true,
                requires_restart: COORDINATOR.requires_restart.load(Ordering::SeqCst),
                message: msg,
                status,
            })
        }
        Err(err) => {
            if let Ok(mut e) = COORDINATOR.last_error.lock() {
                *e = Some(err.clone());
            }
            let status = build_status_snapshot(&data_dir);
            Ok(ComponentActionResult {
                ok: false,
                requires_restart: false,
                message: err,
                status,
            })
        }
    }
}

#[tauri::command]
pub async fn automation_component_verify(app: AppHandle) -> Result<ComponentActionResult, String> {
    let _op_guard = COORDINATOR.op_lock.lock().await;
    let data_dir = crate::commands::utils::get_app_data_dir()?;
    let Some(pointer) = read_active_pointer(&data_dir) else {
        let status = build_status_snapshot(&data_dir);
        return Ok(ComponentActionResult {
            ok: matches!(
                status.state,
                ComponentLifecycleState::Installed | ComponentLifecycleState::Ready
            ),
            requires_restart: false,
            message: if matches!(
                status.state,
                ComponentLifecycleState::Installed | ComponentLifecycleState::Ready
            ) {
                "本地工作区自动化组件完整".into()
            } else {
                "尚未安装自动化组件".into()
            },
            status,
        });
    };
    let active_dir = versions_dir(&data_dir).join(&pointer.active_version);
    match run_post_install_self_check(&app, &active_dir).await {
        Ok(ver) => {
            if let Ok(mut e) = COORDINATOR.last_error.lock() {
                *e = None;
            }
            let status = build_status_snapshot(&data_dir);
            Ok(ComponentActionResult {
                ok: true,
                requires_restart: false,
                message: format!("自动化组件校验与自检通过（MaaFramework {ver}）"),
                status,
            })
        }
        Err(err) => {
            if let Ok(mut e) = COORDINATOR.last_error.lock() {
                *e = Some(err.clone());
            }
            let status = build_status_snapshot(&data_dir);
            Ok(ComponentActionResult {
                ok: false,
                requires_restart: false,
                message: err,
                status,
            })
        }
    }
}

#[tauri::command]
pub async fn automation_component_rollback(app: AppHandle) -> Result<ComponentActionResult, String> {
    let _op_guard = COORDINATOR.op_lock.lock().await;
    if has_running_maa_tasks(&app) {
        return Err("当前有自动化任务正在运行，请先停止任务再回退组件版本".into());
    }
    let data_dir = crate::commands::utils::get_app_data_dir()?;
    let Some(pointer) = read_active_pointer(&data_dir) else {
        return Err("没有可回退的组件版本".into());
    };
    let Some(prev) = pointer.previous_version.clone() else {
        return Err("没有上一个可用组件版本可供回退".into());
    };
    let prev_dir = versions_dir(&data_dir).join(&prev);
    let (ok, missing, corrupt) = verify_version_dir(&prev_dir);
    if !ok {
        return Err(format!(
            "上一版本目录已损坏，无法回退（缺失 {} 个，损坏 {} 个）",
            missing.len(),
            corrupt.len()
        ));
    }

    let next_pointer = ActiveComponentPointer {
        schema_version: 1,
        active_version: prev.clone(),
        previous_version: Some(pointer.active_version),
        updated_at_epoch_ms: now_epoch_ms(),
    };
    write_active_pointer(&data_dir, &next_pointer)?;

    let already_loaded = maa_framework::sys::loaded_library().is_some();
    if already_loaded {
        COORDINATOR.requires_restart.store(true, Ordering::SeqCst);
    }
    let status = build_status_snapshot(&data_dir);
    Ok(ComponentActionResult {
        ok: true,
        requires_restart: already_loaded,
        message: if already_loaded {
            format!("已切换回组件版本 {prev}，因运行库已在进程中加载，重启应用后生效")
        } else {
            format!("已回退至组件版本 {prev}（运行库与 OCR 模型已同步回退）")
        },
        status,
    })
}

// ============================================================================
// Unit Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn custom_proxy_normalization_enforces_https_no_credentials_and_trailing_slash() {
        assert_eq!(
            normalize_custom_proxy_prefix("https://gh-proxy.com").unwrap(),
            "https://gh-proxy.com/"
        );
        assert_eq!(
            normalize_custom_proxy_prefix("https://mirror.example.com/gh").unwrap(),
            "https://mirror.example.com/gh/"
        );
        assert!(normalize_custom_proxy_prefix("").is_err());
        assert!(normalize_custom_proxy_prefix("http://gh-proxy.com/").is_err());
        assert!(normalize_custom_proxy_prefix("https://user:pass@gh-proxy.com/").is_err());
        assert!(normalize_custom_proxy_prefix("https://gh-proxy.com/?a=1").is_err());
    }

    #[test]
    fn rewrite_upstream_url_never_double_wraps() {
        let origin = ANDROID_MAA_ARCHIVE.url;
        let r1 = DownloadRoute::direct().build_url(origin);
        let r2 = DownloadRoute::gh_proxy().build_url(origin);
        assert_eq!(r1, origin);
        assert_eq!(r2, format!("https://gh-proxy.com/{origin}"));
        assert_eq!(r2.matches("gh-proxy.com").count(), 1);
    }

    #[test]
    fn route_plan_respects_direct_only_and_auto_fallback() {
        let auto_plan = build_route_plan(&GitHubAcceleratorConfig::default()).unwrap();
        assert_eq!(auto_plan.len(), 2);
        assert_eq!(auto_plan[0].id, "direct");
        assert_eq!(auto_plan[1].id, "gh-proxy");

        let direct_plan = build_route_plan(&GitHubAcceleratorConfig {
            mode: AcceleratorMode::Direct,
            ..Default::default()
        })
        .unwrap();
        assert_eq!(direct_plan.len(), 1);
        assert_eq!(direct_plan[0].id, "direct");

        let custom_plan = build_route_plan(&GitHubAcceleratorConfig {
            mode: AcceleratorMode::Proxy,
            proxy_provider: ProxyProvider::Custom,
            custom_url: "https://edge.example.org/proxy".into(),
        })
        .unwrap();
        assert_eq!(custom_plan.len(), 1);
        assert_eq!(
            custom_plan[0].prefix.as_deref(),
            Some("https://edge.example.org/proxy/")
        );
    }

    #[test]
    fn html_error_page_detection_and_range_header_parsing() {
        assert!(looks_like_html_error(Some("text/html; charset=utf-8"), b"ok"));
        assert!(looks_like_html_error(None, b"<!DOCTYPE html><html>502</html>"));
        assert!(!looks_like_html_error(
            Some("application/octet-stream"),
            b"PK\x03\x04binary"
        ));
        assert_eq!(
            parse_content_range_start("bytes 1024-2047/4096"),
            Some((1024, Some(4096)))
        );
        assert_eq!(
            parse_content_range_start("bytes 512-1023/*"),
            Some((512, None))
        );
    }

    #[test]
    fn pinned_ocr_total_matches_exact_bytes() {
        let ocr_total: u64 = PINNED_OCR_FILES.iter().map(|f| f.size).sum();
        assert_eq!(ocr_total, 23_234_629);
        assert_eq!(PINNED_OCR_FILES.len(), 9);
    }
}
