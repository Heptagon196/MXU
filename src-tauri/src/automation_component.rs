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
use tauri::{AppHandle, Manager};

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
        label: "Chinese OCR Detection Model (det.onnx)",
        relative_dest: "resource/model/ocr/det.onnx",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/OCR/ppocr_v4/zh_cn/det.onnx",
        size: 4_731_945,
        sha256: "767e663dded50813dca0abc9a49859e345e0f74a48b387661188f096a9211d74",
        kind: UpstreamKind::Raw,
    },
    PinnedUpstreamFile {
        id: "ocr-zh-rec",
        label: "Chinese OCR Recognition Model (rec.onnx)",
        relative_dest: "resource/model/ocr/rec.onnx",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/OCR/ppocr_v4/zh_cn/rec.onnx",
        size: 10_816_419,
        sha256: "da4815ea386ee8083be319da8d20e70f4fdb0b6404ba0d2da7f675831e1b37fa",
        kind: UpstreamKind::Raw,
    },
    PinnedUpstreamFile {
        id: "ocr-zh-keys",
        label: "Chinese OCR Dictionary (keys.txt)",
        relative_dest: "resource/model/ocr/keys.txt",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/OCR/ppocr_v4/zh_cn/keys.txt",
        size: 26_249,
        sha256: "28b2362ad4ab2dc38769aa72feb535e3a9ddb3fd2a7585a05920e6393b1dc7f7",
        kind: UpstreamKind::Raw,
    },
    PinnedUpstreamFile {
        id: "ocr-zh-readme",
        label: "Chinese OCR Notes (README.md)",
        relative_dest: "resource/model/ocr/README.md",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/OCR/ppocr_v4/zh_cn/README.md",
        size: 588,
        sha256: "e201a33f7c8f4bdcbdca67c4365ce4bfdc6e07b3f6d6688c66d80be0a7dea42b",
        kind: UpstreamKind::Raw,
    },
    PinnedUpstreamFile {
        id: "ocr-zh-license",
        label: "OCR License (LICENSE)",
        relative_dest: "resource/model/ocr/LICENSE",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/LICENSE",
        size: 1_060,
        sha256: "2f8ab70ffd1bd53863a27835be02757a657de693e2a2aef9111dbbfa2c5737f0",
        kind: UpstreamKind::Raw,
    },
    PinnedUpstreamFile {
        id: "ocr-en-rec",
        label: "English OCR Recognition Model (fgaa_en/rec.onnx)",
        relative_dest: "resource/model/ocr/fgaa_en/rec.onnx",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/OCR/ppocr_v4/en_us/rec.onnx",
        size: 7_656_612,
        sha256: "af88197ae6ab9f391e59f3f26ad8a6851c1cbbebb91d37834fb7bc21f779a8d7",
        kind: UpstreamKind::Raw,
    },
    PinnedUpstreamFile {
        id: "ocr-en-keys",
        label: "English OCR Dictionary (fgaa_en/keys.txt)",
        relative_dest: "resource/model/ocr/fgaa_en/keys.txt",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/OCR/ppocr_v4/en_us/keys.txt",
        size: 190,
        sha256: "5662df9d2d03f0e8ca0d3b0649d6acbab904b6a14b3d3521463c71c37c668ce3",
        kind: UpstreamKind::Raw,
    },
    PinnedUpstreamFile {
        id: "ocr-en-readme",
        label: "English OCR Notes (fgaa_en/README.md)",
        relative_dest: "resource/model/ocr/fgaa_en/README.md",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/OCR/ppocr_v4/en_us/README.md",
        size: 506,
        sha256: "dca83a274b29a969ea75be35d2237c085f233efed967e8ef334b24073d56ede5",
        kind: UpstreamKind::Raw,
    },
    PinnedUpstreamFile {
        id: "ocr-en-license",
        label: "English OCR License (fgaa_en/LICENSE)",
        relative_dest: "resource/model/ocr/fgaa_en/LICENSE",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/LICENSE",
        size: 1_060,
        sha256: "2f8ab70ffd1bd53863a27835be02757a657de693e2a2aef9111dbbfa2c5737f0",
        kind: UpstreamKind::Raw,
    },
];

impl PinnedUpstreamFile {
    pub fn localized_label(&self) -> &'static str {
        use crate::app_lang::tr;
        match self.id {
            "ocr-zh-det" => tr(
                "中文 OCR 检测模型 (det.onnx)",
                "中文 OCR 偵測模型 (det.onnx)",
                "Chinese OCR Detection Model (det.onnx)",
                "中国語 OCR 検出モデル (det.onnx)",
                "중국어 OCR 검출 모델 (det.onnx)",
            ),
            "ocr-zh-rec" => tr(
                "中文 OCR 识别模型 (rec.onnx)",
                "中文 OCR 辨識模型 (rec.onnx)",
                "Chinese OCR Recognition Model (rec.onnx)",
                "中国語 OCR 認識モデル (rec.onnx)",
                "중국어 OCR 인식 모델 (rec.onnx)",
            ),
            "ocr-zh-keys" => tr(
                "中文 OCR 字典 (keys.txt)",
                "中文 OCR 字典 (keys.txt)",
                "Chinese OCR Dictionary (keys.txt)",
                "中国語 OCR 辞書 (keys.txt)",
                "중국어 OCR 사전 (keys.txt)",
            ),
            "ocr-zh-readme" => tr(
                "中文 OCR 说明 (README.md)",
                "中文 OCR 說明 (README.md)",
                "Chinese OCR Notes (README.md)",
                "中国語 OCR 説明 (README.md)",
                "중국어 OCR 설명 (README.md)",
            ),
            "ocr-zh-license" => tr(
                "OCR 许可协议 (LICENSE)",
                "OCR 授權條款 (LICENSE)",
                "OCR License (LICENSE)",
                "OCR ライセンス (LICENSE)",
                "OCR 라이선스 (LICENSE)",
            ),
            "ocr-en-rec" => tr(
                "英文 OCR 识别模型 (fgaa_en/rec.onnx)",
                "英文 OCR 辨識模型 (fgaa_en/rec.onnx)",
                "English OCR Recognition Model (fgaa_en/rec.onnx)",
                "英語 OCR 認識モデル (fgaa_en/rec.onnx)",
                "영어 OCR 인식 모델 (fgaa_en/rec.onnx)",
            ),
            "ocr-en-keys" => tr(
                "英文 OCR 字典 (fgaa_en/keys.txt)",
                "英文 OCR 字典 (fgaa_en/keys.txt)",
                "English OCR Dictionary (fgaa_en/keys.txt)",
                "英語 OCR 辞書 (fgaa_en/keys.txt)",
                "영어 OCR 사전 (fgaa_en/keys.txt)",
            ),
            "ocr-en-readme" => tr(
                "英文 OCR 说明 (fgaa_en/README.md)",
                "英文 OCR 說明 (fgaa_en/README.md)",
                "English OCR Notes (fgaa_en/README.md)",
                "英語 OCR 説明 (fgaa_en/README.md)",
                "영어 OCR 설명 (fgaa_en/README.md)",
            ),
            "ocr-en-license" => tr(
                "英文 OCR 许可协议 (fgaa_en/LICENSE)",
                "英文 OCR 授權條款 (fgaa_en/LICENSE)",
                "English OCR License (fgaa_en/LICENSE)",
                "英語 OCR ライセンス (fgaa_en/LICENSE)",
                "영어 OCR 라이선스 (fgaa_en/LICENSE)",
            ),
            _ => self.label,
        }
    }
}

/// Upper bound for optional regional OCR files whose exact byte size is verified by SHA-256.
const MAX_OPTIONAL_OCR_FILE_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Debug, Clone, Copy)]
pub struct RegionalOcrPack {
    pub region: &'static str,
    pub subdir: &'static str,
    pub files: &'static [PinnedUpstreamFile],
}

pub const PINNED_OCR_JA_JP: &[PinnedUpstreamFile] = &[
    PinnedUpstreamFile {
        id: "ocr-ja-det",
        label: "JP OCR det.onnx (ja_jp/det.onnx)",
        relative_dest: "resource/model/ocr/ja_jp/det.onnx",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/OCR/ppocr_v4/zh_cn/det.onnx",
        size: 4_731_945,
        sha256: "767e663dded50813dca0abc9a49859e345e0f74a48b387661188f096a9211d74",
        kind: UpstreamKind::Raw,
    },
    PinnedUpstreamFile {
        id: "ocr-ja-rec",
        label: "JP OCR rec.onnx (ja_jp/rec.onnx)",
        relative_dest: "resource/model/ocr/ja_jp/rec.onnx",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/OCR/ppocr_v3/ja_jp/rec.onnx",
        size: 0,
        sha256: "1e7279358a21173c0d2370e0ac5b96e020db5c774f4d5f350684a59262143965",
        kind: UpstreamKind::Raw,
    },
    PinnedUpstreamFile {
        id: "ocr-ja-keys",
        label: "JP OCR keys.txt (ja_jp/keys.txt)",
        relative_dest: "resource/model/ocr/ja_jp/keys.txt",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/OCR/ppocr_v3/ja_jp/keys.txt",
        size: 0,
        sha256: "1dcfcb41eec90576a945b3084f22ade11ced506e24f14879245b071698f308e8",
        kind: UpstreamKind::Raw,
    },
    PinnedUpstreamFile {
        id: "ocr-ja-readme",
        label: "JP OCR README.md (ja_jp/README.md)",
        relative_dest: "resource/model/ocr/ja_jp/README.md",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/OCR/ppocr_v3/ja_jp/README.md",
        size: 0,
        sha256: "1287f40aeae1057eca669590a7e458a97e31395225ed112d60ba56c44ef93ed3",
        kind: UpstreamKind::Raw,
    },
];

pub const PINNED_OCR_KO_KR: &[PinnedUpstreamFile] = &[
    PinnedUpstreamFile {
        id: "ocr-ko-det",
        label: "KR OCR det.onnx (ko_kr/det.onnx)",
        relative_dest: "resource/model/ocr/ko_kr/det.onnx",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/OCR/ppocr_v4/zh_cn/det.onnx",
        size: 4_731_945,
        sha256: "767e663dded50813dca0abc9a49859e345e0f74a48b387661188f096a9211d74",
        kind: UpstreamKind::Raw,
    },
    PinnedUpstreamFile {
        id: "ocr-ko-rec",
        label: "KR OCR rec.onnx (ko_kr/rec.onnx)",
        relative_dest: "resource/model/ocr/ko_kr/rec.onnx",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/OCR/ppocr_v3/ko_kr/rec.onnx",
        size: 0,
        sha256: "4266592670045361b50919afb3afefcab344d11f0d79ec231762f737927e87f6",
        kind: UpstreamKind::Raw,
    },
    PinnedUpstreamFile {
        id: "ocr-ko-keys",
        label: "KR OCR keys.txt (ko_kr/keys.txt)",
        relative_dest: "resource/model/ocr/ko_kr/keys.txt",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/OCR/ppocr_v3/ko_kr/keys.txt",
        size: 0,
        sha256: "aa1fdc8ae8f7cd40a0ec4edb472eb0421e11427e6ccfee9915440742c18b0a20",
        kind: UpstreamKind::Raw,
    },
    PinnedUpstreamFile {
        id: "ocr-ko-readme",
        label: "KR OCR README.md (ko_kr/README.md)",
        relative_dest: "resource/model/ocr/ko_kr/README.md",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/OCR/ppocr_v3/ko_kr/README.md",
        size: 0,
        sha256: "2cac6e27c6d12dcf2e5b2fc48136062e0202ae2fa448a505a72d94e29110f497",
        kind: UpstreamKind::Raw,
    },
];

pub const PINNED_OCR_ZH_TW: &[PinnedUpstreamFile] = &[
    PinnedUpstreamFile {
        id: "ocr-tw-det",
        label: "TW OCR det.onnx (zh_tw/det.onnx)",
        relative_dest: "resource/model/ocr/zh_tw/det.onnx",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/OCR/ppocr_v3/zh_tw/det.onnx",
        size: 0,
        sha256: "92290f6e259d7fb3966ec87e8c781204e8afed2c88a4cd32fd01c12ca3aeaca9",
        kind: UpstreamKind::Raw,
    },
    PinnedUpstreamFile {
        id: "ocr-tw-rec",
        label: "TW OCR rec.onnx (zh_tw/rec.onnx)",
        relative_dest: "resource/model/ocr/zh_tw/rec.onnx",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/OCR/ppocr_v3/zh_tw/rec.onnx",
        size: 0,
        sha256: "e50fe0418a1ef441d97eba4e8b7f07aa41ce4e5182468e5d5de9795ed6e87e8e",
        kind: UpstreamKind::Raw,
    },
    PinnedUpstreamFile {
        id: "ocr-tw-keys",
        label: "TW OCR keys.txt (zh_tw/keys.txt)",
        relative_dest: "resource/model/ocr/zh_tw/keys.txt",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/OCR/ppocr_v3/zh_tw/keys.txt",
        size: 0,
        sha256: "832551fee1f2fbc97508772d81ebdc8dba12c00de97a35c71c9ddf43ddac1a83",
        kind: UpstreamKind::Raw,
    },
    PinnedUpstreamFile {
        id: "ocr-tw-readme",
        label: "TW OCR README.md (zh_tw/README.md)",
        relative_dest: "resource/model/ocr/zh_tw/README.md",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/OCR/ppocr_v3/zh_tw/README.md",
        size: 0,
        sha256: "02f9017ff85f0be04b56337900a01216ae714bd78735e71e13dcf4d60dca0e1f",
        kind: UpstreamKind::Raw,
    },
];

pub const PINNED_OCR_EN_US: &[PinnedUpstreamFile] = &[
    PinnedUpstreamFile {
        id: "ocr-enus-det",
        label: "EN OCR det.onnx (en_us/det.onnx)",
        relative_dest: "resource/model/ocr/en_us/det.onnx",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/OCR/ppocr_v4/zh_cn/det.onnx",
        size: 4_731_945,
        sha256: "767e663dded50813dca0abc9a49859e345e0f74a48b387661188f096a9211d74",
        kind: UpstreamKind::Raw,
    },
    PinnedUpstreamFile {
        id: "ocr-enus-rec",
        label: "EN OCR rec.onnx (en_us/rec.onnx)",
        relative_dest: "resource/model/ocr/en_us/rec.onnx",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/OCR/ppocr_v4/en_us/rec.onnx",
        size: 7_656_612,
        sha256: "af88197ae6ab9f391e59f3f26ad8a6851c1cbbebb91d37834fb7bc21f779a8d7",
        kind: UpstreamKind::Raw,
    },
    PinnedUpstreamFile {
        id: "ocr-enus-keys",
        label: "EN OCR keys.txt (en_us/keys.txt)",
        relative_dest: "resource/model/ocr/en_us/keys.txt",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/OCR/ppocr_v4/en_us/keys.txt",
        size: 190,
        sha256: "5662df9d2d03f0e8ca0d3b0649d6acbab904b6a14b3d3521463c71c37c668ce3",
        kind: UpstreamKind::Raw,
    },
    PinnedUpstreamFile {
        id: "ocr-enus-readme",
        label: "EN OCR README.md (en_us/README.md)",
        relative_dest: "resource/model/ocr/en_us/README.md",
        url: "https://raw.githubusercontent.com/MaaXYZ/MaaCommonAssets/dabcd4681ac990dc4361de26416d986abd80e4aa/OCR/ppocr_v4/en_us/README.md",
        size: 506,
        sha256: "dca83a274b29a969ea75be35d2237c085f233efed967e8ef334b24073d56ede5",
        kind: UpstreamKind::Raw,
    },
];

pub const OPTIONAL_REGIONAL_OCR_PACKS: &[RegionalOcrPack] = &[
    RegionalOcrPack { region: "jp", subdir: "ja_jp", files: PINNED_OCR_JA_JP },
    RegionalOcrPack { region: "kr", subdir: "ko_kr", files: PINNED_OCR_KO_KR },
    RegionalOcrPack { region: "tw", subdir: "zh_tw", files: PINNED_OCR_ZH_TW },
    RegionalOcrPack { region: "en", subdir: "en_us", files: PINNED_OCR_EN_US },
];

pub fn find_regional_ocr_pack(region_or_subdir: &str) -> Option<&'static RegionalOcrPack> {
    let norm = region_or_subdir.trim().to_ascii_lowercase();
    OPTIONAL_REGIONAL_OCR_PACKS.iter().find(|p| {
        p.region == norm
            || p.subdir == norm
            || (p.region == "en" && matches!(norm.as_str(), "na" | "en-us" | "en_us"))
            || (p.region == "jp" && matches!(norm.as_str(), "ja" | "ja-jp" | "ja_jp"))
            || (p.region == "kr" && matches!(norm.as_str(), "ko" | "ko-kr" | "ko_kr"))
            || (p.region == "tw" && matches!(norm.as_str(), "zh-tw" | "zh_tw"))
    })
}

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
            label: crate::app_lang::tr(
                "GitHub 直连",
                "GitHub 直連",
                "GitHub Direct",
                "GitHub 直接接続",
                "GitHub 직접 연결",
            )
            .into(),
            is_third_party: false,
            prefix: None,
        }
    }

    pub fn gh_proxy() -> Self {
        Self {
            id: "gh-proxy".into(),
            label: crate::app_lang::tr(
                "gh-proxy.com（第三方加速）",
                "gh-proxy.com（第三方加速）",
                "gh-proxy.com (Third-party Proxy)",
                "gh-proxy.com（サードパーティ加速）",
                "gh-proxy.com (서드파티 가속)",
            )
            .into(),
            is_third_party: true,
            prefix: Some(GH_PROXY_PREFIX.to_string()),
        }
    }

    pub fn custom(normalized_prefix: String) -> Self {
        let label = match crate::app_lang::current_app_lang() {
            crate::app_lang::AppLang::ZhCn => format!("自定义加速（{normalized_prefix}，第三方）"),
            crate::app_lang::AppLang::ZhTw => format!("自訂加速（{normalized_prefix}，第三方）"),
            crate::app_lang::AppLang::EnUs => format!("Custom Proxy ({normalized_prefix}, Third-party)"),
            crate::app_lang::AppLang::JaJp => format!("カスタム加速（{normalized_prefix}、サードパーティ）"),
            crate::app_lang::AppLang::KoKr => format!("사용자 지정 가속 ({normalized_prefix}, 서드파티)"),
        };
        Self {
            id: "custom-proxy".into(),
            label,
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
    use crate::app_lang::tr;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(tr(
            "自定义加速网址不能为空",
            "自訂加速網址不能為空",
            "Custom proxy URL cannot be empty",
            "カスタム加速 URL を空にすることはできません",
            "사용자 지정 가속 URL은 비워 둘 수 없습니다",
        )
        .into());
    }
    let parsed = url::Url::parse(trimmed).map_err(|e| {
        format!(
            "{}: {e}",
            tr(
                "无效的网址格式",
                "無效的網址格式",
                "Invalid URL format",
                "無効な URL 形式",
                "잘못된 URL 형식",
            )
        )
    })?;
    if parsed.scheme() != "https" {
        return Err(tr(
            "自定义加速网址必须使用 https:// 协议",
            "自訂加速網址必須使用 https:// 協定",
            "Custom proxy URL must use https://",
            "カスタム加速 URL は https:// を使用する必要があります",
            "사용자 지정 가속 URL은 https:// 프로토콜을 사용해야 합니다",
        )
        .into());
    }
    if parsed.host_str().is_none() {
        return Err(tr(
            "自定义加速网址缺少主机名",
            "自訂加速網址缺少主機名稱",
            "Custom proxy URL is missing a hostname",
            "カスタム加速 URL にホスト名がありません",
            "사용자 지정 가속 URL에 호스트 이름이 없습니다",
        )
        .into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(tr(
            "自定义加速网址不允许包含账号或密码",
            "自訂加速網址不允許包含帳號或密碼",
            "Custom proxy URL must not contain credentials",
            "カスタム加速 URL に認証情報を含めることはできません",
            "사용자 지정 가속 URL에는 계정이나 비밀번호를 포함할 수 없습니다",
        )
        .into());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(tr(
            "自定义加速网址不能包含查询参数或锚点",
            "自訂加速網址不能包含查詢參數或錨點",
            "Custom proxy URL must not contain query parameters or fragments",
            "カスタム加速 URL にクエリやフラグメントを含めることはできません",
            "사용자 지정 가속 URL에는 쿼리 매개변수나 프래그먼트를 포함할 수 없습니다",
        )
        .into());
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
        return Err(crate::app_lang::tr(
            "选择自定义网址时必须填写有效的 HTTPS 前缀",
            "選擇自訂網址時必須填寫有效的 HTTPS 前綴",
            "A valid HTTPS prefix is required when using a custom URL",
            "カスタム URL を使用する場合は有効な HTTPS プレフィックスを入力してください",
            "사용자 지정 URL 선택 시 유효한 HTTPS 접두사를 입력해야 합니다",
        )
        .into());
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
    /// Optional expected file sizes recorded on install/import for `<5ms` startup metadata checks.
    /// Defaults to empty when loading manifests written by older builds (backwards-compatible).
    #[serde(default)]
    file_sizes: BTreeMap<String, u64>,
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
    #[serde(default)]
    pub installed_regional_ocr: Vec<String>,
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
    /// Remembers `(active_version, missing, corrupt)` if a full SHA-256 verification detected
    /// same-size disk tampering, so subsequent fast status polls keep reporting `NeedsRepair`
    /// until repaired/reinstalled/rolled back.
    last_tamper_report: Mutex<Option<(String, Vec<String>, Vec<String>)>>,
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
    last_tamper_report: Mutex::new(None),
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
    let mut file = File::open(path).map_err(|e| {
        format!(
            "{} {}: {e}",
            crate::app_lang::tr("无法打开", "無法開啟", "Failed to open", "開けません", "열 수 없음"),
            path.display()
        )
    })?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|e| {
            format!(
                "{} {}: {e}",
                crate::app_lang::tr("读取失败", "讀取失敗", "Failed to read", "読み込み失敗", "읽기 실패"),
                path.display()
            )
        })?;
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
        return Err(format!(
            "{}: {rel}",
            crate::app_lang::tr(
                "不安全的相对路径",
                "不安全的相對路徑",
                "Unsafe relative path",
                "安全でない相対パス",
                "안전하지 않은 상대 경로",
            )
        ));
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
    use crate::app_lang::tr;
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| {
            format!(
                "{} {}: {e}",
                tr("创建目录失败", "建立目錄失敗", "Failed to create directory", "ディレクトリ作成失敗", "디렉터리 생성 실패"),
                parent.display()
            )
        })?;
    }
    let tmp = dest.with_extension(format!(
        "tmp-{}-{}",
        std::process::id(),
        now_epoch_ms()
    ));
    fs::write(&tmp, content).map_err(|e| {
        format!(
            "{} {}: {e}",
            tr("写入临时文件失败", "寫入暫存檔失敗", "Failed to write temporary file", "一時ファイル書き込み失敗", "임시 파일 쓰기 실패"),
            tmp.display()
        )
    })?;
    if dest.exists() {
        let _ = fs::remove_file(dest);
    }
    fs::rename(&tmp, dest).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!(
            "{} {}: {e}",
            tr("原子替换失败", "原子取代失敗", "Atomic replace failed for", "アトミック置換失敗", "원자적 교체 실패"),
            dest.display()
        )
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

fn core_maa_lib_rel_path() -> &'static str {
    #[cfg(target_os = "android")]
    {
        "maafw/libMaaFramework.so"
    }
    #[cfg(target_os = "windows")]
    {
        "maafw/MaaFramework.dll"
    }
    #[cfg(not(any(target_os = "android", target_os = "windows")))]
    {
        "maafw/libMaaFramework.so"
    }
}

fn read_installed_manifest_version(version_dir: &Path) -> Option<String> {
    let text = fs::read_to_string(version_dir.join("installed-manifest.json")).ok()?;
    let manifest = serde_json::from_str::<InstalledComponentManifest>(&text).ok()?;
    let ver = manifest.version.trim();
    if ver.is_empty() {
        None
    } else {
        Some(ver.to_string())
    }
}

/// Fast structural & metadata verification (`<5ms`, zero file hashing) used on cold startup
/// (`tauri::setup()` -> `resolve_active_maafw_dir()`) and status polling (`automation_component_status()`).
/// Checks manifest JSON, safe relative paths, file existence, non-empty size, exact manifest
/// `file_sizes` (when recorded), exact built-in `PINNED_OCR_FILES` byte sizes (when manifest
/// matches the current OCR revision/version), and core Maa lib.
fn verify_version_dir_fast(version_dir: &Path) -> (bool, Vec<String>, Vec<String>) {
    let manifest_path = version_dir.join("installed-manifest.json");
    let Ok(text) = fs::read_to_string(&manifest_path) else {
        return (false, vec!["installed-manifest.json".into()], vec![]);
    };
    let Ok(manifest) = serde_json::from_str::<InstalledComponentManifest>(&text) else {
        return (false, vec![], vec!["installed-manifest.json".into()]);
    };
    let mut missing = Vec::new();
    let mut corrupt = Vec::new();
    let enforce_current_pinned_ocr =
        manifest.version == COMPONENT_VERSION || manifest.ocr_revision == OCR_REVISION;

    for rel in manifest.files.keys() {
        if validate_safe_rel_path(rel).is_err() {
            corrupt.push(rel.clone());
            continue;
        }
        let path = version_dir.join(rel);
        let Ok(meta) = fs::metadata(&path) else {
            missing.push(rel.clone());
            continue;
        };
        if !meta.is_file() {
            missing.push(rel.clone());
            continue;
        }
        let actual_len = meta.len();
        if let Some(&expected_len) = manifest.file_sizes.get(rel) {
            if actual_len != expected_len {
                corrupt.push(rel.clone());
            }
        } else if actual_len == 0 {
            corrupt.push(rel.clone());
        }
    }

    for ocr in PINNED_OCR_FILES {
        let path = version_dir.join(ocr.relative_dest);
        match fs::metadata(&path) {
            Ok(meta) if meta.is_file() => {
                let len = meta.len();
                let size_bad = if enforce_current_pinned_ocr {
                    (ocr.size > 0 && len != ocr.size) || len == 0
                } else {
                    len == 0
                };
                if size_bad && !corrupt.iter().any(|c| c == ocr.relative_dest) {
                    corrupt.push(ocr.relative_dest.to_string());
                }
            }
            _ => {
                if !missing.iter().any(|m| m == ocr.relative_dest) {
                    missing.push(ocr.relative_dest.to_string());
                }
            }
        }
    }

    let core_lib = core_maa_lib_rel_path();
    match fs::metadata(version_dir.join(core_lib)) {
        Ok(meta) if meta.is_file() && meta.len() > 0 => {}
        Ok(meta) if meta.is_file() => {
            if !corrupt.iter().any(|c| c == core_lib) {
                corrupt.push(core_lib.to_string());
            }
        }
        _ => {
            if !missing.iter().any(|m| m == core_lib) {
                missing.push(core_lib.to_string());
            }
        }
    }

    let ok = missing.is_empty() && corrupt.is_empty();
    (ok, missing, corrupt)
}

/// Full cryptographic SHA-256 integrity check of every file in `version_dir`.
/// Used during `automation_component_verify`, `automation_component_install`,
/// `automation_component_import_offline`, and `automation_component_rollback`.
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

    // Ensure all pinned OCR files are present and match built-in digests when on current revision.
    let enforce_current_pinned_ocr =
        manifest.version == COMPONENT_VERSION || manifest.ocr_revision == OCR_REVISION;
    for ocr in PINNED_OCR_FILES {
        let path = version_dir.join(ocr.relative_dest);
        if !path.is_file() {
            if !missing.iter().any(|m| m == ocr.relative_dest) {
                missing.push(ocr.relative_dest.to_string());
            }
        } else if enforce_current_pinned_ocr
            && sha256_file(&path).ok().as_deref() != Some(ocr.sha256)
            && !corrupt.iter().any(|c| c == ocr.relative_dest)
        {
            corrupt.push(ocr.relative_dest.to_string());
        } else if !enforce_current_pinned_ocr
            && !manifest.files.contains_key(ocr.relative_dest)
            && !corrupt.iter().any(|c| c == ocr.relative_dest)
        {
            corrupt.push(ocr.relative_dest.to_string());
        }
    }

    // Ensure the core platform Maa library exists.
    let core_lib = core_maa_lib_rel_path();

    if !version_dir.join(core_lib).is_file() && !missing.iter().any(|m| m == core_lib) {
        missing.push(core_lib.to_string());
    }

    let ok = missing.is_empty() && corrupt.is_empty();
    (ok, missing, corrupt)
}

/// Resolve the active Automation Component's verified root directory (`versions/<active>`)
/// using fast `<5ms` structural/size checks (safe for `tauri::setup()` main-thread startup path).
pub fn resolve_active_component_root() -> Option<PathBuf> {
    let data_dir = crate::commands::utils::get_app_data_dir().ok()?;
    let pointer = read_active_pointer(&data_dir)?;
    let version_dir = versions_dir(&data_dir).join(&pointer.active_version);
    let (ok, _, _) = verify_version_dir_fast(&version_dir);
    if ok && version_dir.is_dir() {
        Some(version_dir)
    } else {
        None
    }
}

/// Resolve the active Automation Component's `maafw` library directory using fast `<5ms`
/// structural/size checks (safe for `tauri::setup()` main-thread startup path).
pub fn resolve_active_maafw_dir() -> Option<PathBuf> {
    let dir = resolve_active_component_root()?.join("maafw");
    dir.is_dir().then_some(dir)
}

/// Resolve the active Automation Component's `resource` overlay directory
/// (containing `model/ocr/...`) using fast `<5ms` structural/size checks.
pub fn resolve_active_ocr_resource_dir() -> Option<PathBuf> {
    let data_dir = crate::commands::utils::get_app_data_dir().ok()?;
    let pointer = read_active_pointer(&data_dir)?;
    let version_dir = versions_dir(&data_dir).join(&pointer.active_version);
    let (ok, _, _) = verify_version_dir_fast(&version_dir);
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

pub fn regional_ocr_overlay_dir(data_dir: &Path) -> PathBuf {
    component_root(data_dir).join("regional-ocr").join("resource")
}

/// Inspect a `resource` directory and return every installed regional OCR model subdir
/// (`ja_jp`, `ko_kr`, `zh_tw`, `en_us`) whose `det.onnx`, `rec.onnx`, and `keys.txt` are present.
pub fn installed_regional_ocr_in_resource(resource_dir: &Path) -> Vec<String> {
    let mut found = Vec::new();
    for pack in OPTIONAL_REGIONAL_OCR_PACKS {
        let dir = resource_dir.join("model").join("ocr").join(pack.subdir);
        if dir.join("det.onnx").is_file()
            && dir.join("rec.onnx").is_file()
            && dir.join("keys.txt").is_file()
        {
            found.push(pack.subdir.to_string());
        }
    }
    found
}

/// Resolve the persistent optional regional OCR overlay directory (`resource/model/ocr/<subdir>`)
/// when at least one optional regional OCR model is installed.
pub fn resolve_regional_ocr_overlay_dir() -> Option<PathBuf> {
    let data_dir = crate::commands::utils::get_app_data_dir().ok()?;
    let dir = regional_ocr_overlay_dir(&data_dir);
    if !installed_regional_ocr_in_resource(&dir).is_empty() {
        Some(dir)
    } else {
        None
    }
}

/// Check whether a given base resource directory already contains valid pinned OCR models
/// (full SHA-256 verification).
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

/// Fast `<1ms` metadata/size check for pinned OCR models in a dev/debug local workspace.
fn resource_dir_has_valid_ocr_fast(resource_dir: &Path) -> bool {
    PINNED_OCR_FILES.iter().all(|ocr| {
        let rel = ocr
            .relative_dest
            .strip_prefix("resource/")
            .unwrap_or(ocr.relative_dest);
        let candidate = resource_dir.join(rel);
        fs::metadata(&candidate)
            .is_ok_and(|m| m.is_file() && ((ocr.size > 0 && m.len() == ocr.size) || (ocr.size == 0 && m.len() > 0)))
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
            return Err(format!(
                "{}: {}",
                crate::app_lang::tr(
                    "自动化组件缺少必要原生库",
                    "自動化元件缺少必要原生函式庫",
                    "Automation component is missing required native library",
                    "自動化コンポーネントに必要なネイティブライブラリがありません",
                    "자동화 구성 요소에 필요한 네이티브 라이브러리가 없습니다",
                ),
                path.display()
            ));
        }
        // Android 14+ (API 34+) Safer Dynamic Code Loading requires dynamically loaded .so files
        // in app data storage to be read-only (0444).
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o444));
        }
        let cpath = CString::new(path.to_string_lossy().as_bytes()).map_err(|_| {
            format!(
                "{}: {}",
                crate::app_lang::tr("非法库路径", "無效函式庫路徑", "Invalid library path", "無効なライブラリパス", "잘못된 라이브러리 경로"),
                path.display()
            )
        })?;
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
            return Err(format!(
                "{} {lib_name}: {err_msg}",
                crate::app_lang::tr("加载原生库失败", "載入原生函式庫失敗", "Failed to load native library", "ネイティブライブラリの読み込みに失敗", "네이티브 라이브러리 로드 실패")
            ));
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
    builder.build().map_err(|e| {
        format!(
            "{}: {e}",
            crate::app_lang::tr(
                "初始化下载客户端失败",
                "初始化下載用戶端失敗",
                "Failed to initialize download client",
                "ダウンロードクライアントの初期化に失敗",
                "다운로드 클라이언트 초기화 실패",
            )
        )
    })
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
        let _ = crate::commands::utils::emit_to_webview_if_ready(
            handle,
            "automation-component-progress",
            progress,
        );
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
        fs::create_dir_all(parent).map_err(|e| {
            format!(
                "{}: {e}",
                crate::app_lang::tr("创建缓存目录失败", "建立快取目錄失敗", "Failed to create cache directory", "キャッシュディレクトリの作成に失敗", "캐시 디렉터리 생성 실패")
            )
        })?;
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
        crate::app_lang::tr(
            "没有可用的下载线路",
            "沒有可用的下載線路",
            "No download routes available",
            "利用可能なダウンロードルートがありません",
            "사용 가능한 다운로드 경로가 없습니다",
        )
        .into()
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
        let size_limit = if file.size > 0 { file.size } else { MAX_OPTIONAL_OCR_FILE_BYTES };
        if meta.sha256 == file.sha256 && part_meta.len() > 0 && part_meta.len() < size_limit {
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
        .map_err(|_| {
            crate::app_lang::tr(
                "连接或响应超时",
                "連線或回應逾時",
                "Connection or response timed out",
                "接続または応答がタイムアウトしました",
                "연결 또는 응답 시간 초과",
            )
            .to_string()
        })?
        .map_err(|e| {
            format!(
                "{}: {e}",
                crate::app_lang::tr("网络请求失败", "網路請求失敗", "Network request failed", "ネットワークリクエスト失敗", "네트워크 요청 실패")
            )
        })?;

    let status = resp.status();
    if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
        let _ = fs::remove_file(part_path);
        let _ = fs::remove_file(meta_path);
        return Err(crate::app_lang::tr(
            "断点续传偏移不匹配，已重置缓存",
            "斷點續傳偏移不符，已重設快取",
            "Resume range mismatch; cache has been reset",
            "レジュームのオフセットが一致しないためキャッシュをリセットしました",
            "이어받기 오프셋 불일치로 캐시가 초기화되었습니다",
        )
        .into());
    }
    if !(status.is_success() || status == reqwest::StatusCode::PARTIAL_CONTENT) {
        return Err(format!(
            "{}: {}",
            crate::app_lang::tr("HTTP 状态异常", "HTTP 狀態異常", "Unexpected HTTP status", "HTTP ステータス異常", "예기치 않은 HTTP 상태"),
            status.as_u16()
        ));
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
                start == resume_offset && total.is_none_or(|t| file.size == 0 || t == file.size)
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
            .map_err(|e| {
                format!(
                    "{}: {e}",
                    crate::app_lang::tr("打开续传文件失败", "開啟續傳檔案失敗", "Failed to open partial download file", "再開ファイルのオープンに失敗", "이어받기 파일 열기 실패")
                )
            })?
    } else {
        File::create(part_path).map_err(|e| {
            format!(
                "{}: {e}",
                crate::app_lang::tr("创建临时下载文件失败", "建立暫存下載檔案失敗", "Failed to create temporary download file", "一時ダウンロードファイルの作成に失敗", "임시 다운로드 파일 생성 실패")
            )
        })?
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
            .map_err(|_| {
                crate::app_lang::tr(
                    "下载传输停滞超时",
                    "下載傳輸停滯逾時",
                    "Download transfer stalled and timed out",
                    "ダウンロード転送が停滞しタイムアウトしました",
                    "다운로드 전송이 중단되어 시간 초과되었습니다",
                )
                .to_string()
            })?
    {
        if COORDINATOR.cancel_requested.load(Ordering::SeqCst) {
            let _ = out_file.flush();
            return Err("CANCELLED".into());
        }
        let chunk = chunk_res.map_err(|e| {
            format!(
                "{}: {e}",
                crate::app_lang::tr("读取响应流失败", "讀取回應串流失敗", "Failed to read response stream", "応答ストリームの読み込みに失敗", "응답 스트림 읽기 실패")
            )
        })?;
        if !checked_first_chunk {
            checked_first_chunk = true;
            if looks_like_html_error(content_type.as_deref(), &chunk) {
                drop(out_file);
                let _ = fs::remove_file(part_path);
                let _ = fs::remove_file(meta_path);
                return Err(crate::app_lang::tr(
                    "线路返回了 HTML 错误页而非目标文件",
                    "線路傳回了 HTML 錯誤頁而非目標檔案",
                    "Route returned an HTML error page instead of the target file",
                    "ルートが対象ファイルではなく HTML エラーページを返しました",
                    "경로에서 대상 파일 대신 HTML 오류 페이지를 반환했습니다",
                )
                .into());
            }
        }
        out_file.write_all(&chunk).map_err(|e| {
            format!(
                "{}: {e}",
                crate::app_lang::tr(
                    "写入磁盘失败（请检查剩余空间）",
                    "寫入磁碟失敗（請檢查剩餘空間）",
                    "Failed to write to disk (check free space)",
                    "ディスク書き込みに失敗（空き容量を確認してください）",
                    "디스크 쓰기 실패(남은 공간을 확인하세요)",
                )
            )
        })?;
        downloaded_this_file = downloaded_this_file.saturating_add(chunk.len() as u64);
        bytes_since_start = bytes_since_start.saturating_add(chunk.len() as u64);

        let max_allowed = if file.size > 0 { file.size } else { MAX_OPTIONAL_OCR_FILE_BYTES };
        if downloaded_this_file > max_allowed {
            drop(out_file);
            let _ = fs::remove_file(part_path);
            let _ = fs::remove_file(meta_path);
            return Err(format!(
                "Downloaded file exceeds expected size limit ({max_allowed} bytes)"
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
                    current_file_label: Some(file.localized_label().into()),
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
    out_file.flush().map_err(|e| {
        format!(
            "{}: {e}",
            crate::app_lang::tr("刷盘失败", "重新整理磁碟快取失敗", "Failed to flush file", "ディスクフラッシュに失敗", "디스크 플러시 실패")
        )
    })?;
    drop(out_file);

    if file.size > 0 && downloaded_this_file != file.size {
        return Err(format!(
            "Incomplete download ({downloaded_this_file}/{} bytes)",
            file.size
        ));
    }
    if downloaded_this_file == 0 {
        return Err("Incomplete download (0 bytes received)".into());
    }

    // Strict SHA-256 verification against built-in digest.
    let actual_sha = sha256_file(part_path)?;
    if actual_sha != file.sha256 {
        let _ = fs::remove_file(part_path);
        let _ = fs::remove_file(meta_path);
        let exp = &file.sha256[..12];
        let act = &actual_sha[..12];
        return Err(match crate::app_lang::current_app_lang() {
            crate::app_lang::AppLang::ZhCn => format!("SHA-256 校验失败（已丢弃损坏文件）：期望 {exp}，实际 {act}"),
            crate::app_lang::AppLang::ZhTw => format!("SHA-256 校驗失敗（已捨棄損毀檔案）：預期 {exp}，實際 {act}"),
            crate::app_lang::AppLang::EnUs => format!("SHA-256 verification failed (discarded corrupt file): expected {exp}, got {act}"),
            crate::app_lang::AppLang::JaJp => format!("SHA-256 検証失敗（破損ファイルを破棄）：期待値 {exp}、実際 {act}"),
            crate::app_lang::AppLang::KoKr => format!("SHA-256 검증 실패(손상된 파일 삭제됨): 예상 {exp}, 실제 {act}"),
        });
    }

    if dest_path.exists() {
        let _ = fs::remove_file(dest_path);
    }
    fs::rename(part_path, dest_path).map_err(|e| {
        format!(
            "{}: {e}",
            crate::app_lang::tr("保存校验文件失败", "儲存校驗檔案失敗", "Failed to save verified file", "検証済みファイルの保存に失敗", "검증된 파일 저장 실패")
        )
    })?;
    let _ = fs::remove_file(meta_path);
    Ok(())
}

// ============================================================================
// Archive Allowlist Extraction & Staging
// ============================================================================

fn validate_extracted_binary(platform: &str, name: &str, bytes: &[u8]) -> Result<(), String> {
    use crate::app_lang::tr;
    match platform {
        "android" => {
            if name.ends_with(".so") {
                // ELF64 little-endian EM_AARCH64 (183)
                if bytes.len() < 20
                    || &bytes[0..6] != b"\x7fELF\x02\x01"
                    || u16::from_le_bytes([bytes[18], bytes[19]]) != 183
                {
                    return Err(format!(
                        "{}: {name}",
                        tr(
                            "原生库架构不匹配（非 Android ARM64 ELF）",
                            "原生函式庫架構不符（非 Android ARM64 ELF）",
                            "Native library architecture mismatch (not Android ARM64 ELF)",
                            "ネイティブライブラリのアーキテクチャが不一致（Android ARM64 ELF ではありません）",
                            "네이티브 라이브러리 아키텍처 불일치(Android ARM64 ELF 아님)",
                        )
                    ));
                }
            }
            Ok(())
        }
        "windows" => {
            if name.ends_with(".dll") || name.ends_with(".exe") {
                if bytes.len() < 2 || &bytes[0..2] != b"MZ" {
                    return Err(format!(
                        "{}: {name}",
                        tr(
                            "无效的 Windows PE 二进制文件",
                            "無效的 Windows PE 二進位檔案",
                            "Invalid Windows PE binary",
                            "無効な Windows PE バイナリ",
                            "잘못된 Windows PE 바이너리",
                        )
                    ));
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
    recorded_sizes: &mut BTreeMap<String, u64>,
) -> Result<(), String> {
    use crate::app_lang::{current_app_lang, tr, AppLang};
    let file = File::open(archive_path).map_err(|e| {
        format!(
            "{} {}: {e}",
            tr(
                "无法打开 MaaFramework 压缩包",
                "無法開啟 MaaFramework 壓縮檔",
                "Failed to open MaaFramework archive",
                "MaaFramework アーカイブを開けません",
                "MaaFramework 압축 파일을 열 수 없음",
            ),
            archive_path.display()
        )
    })?;
    let mut zip = zip::ZipArchive::new(file).map_err(|e| {
        format!(
            "{}: {e}",
            tr(
                "MaaFramework ZIP 格式损坏",
                "MaaFramework ZIP 格式損毀",
                "Corrupt MaaFramework ZIP archive",
                "MaaFramework ZIP 形式が破損しています",
                "MaaFramework ZIP 형식이 손상되었습니다",
            )
        )
    })?;

    let allowed_bin: &[&str] = match platform {
        "android" => ANDROID_MAA_ALLOWED_LIBS,
        "windows" => WINDOWS_MAA_ALLOWED_BIN_FILES,
        other => {
            return Err(format!(
                "{}: {other}",
                tr("不支持的平台", "不支援的平台", "Unsupported platform", "非対応のプラットフォーム", "지원하지 않는 플랫폼")
            ))
        }
    };

    let maafw_dest = staging_root.join("maafw");
    fs::create_dir_all(&maafw_dest).map_err(|e| {
        format!(
            "{}: {e}",
            tr("创建 maafw 目录失败", "建立 maafw 目錄失敗", "Failed to create maafw directory", "maafw ディレクトリの作成に失敗", "maafw 디렉터리 생성 실패")
        )
    })?;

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
                .ok_or_else(|| {
                    format!(
                        "{}: {name}",
                        tr("非法条目名", "無效項目名稱", "Invalid archive entry name", "無効なエントリ名", "잘못된 항목 이름")
                    )
                })?;
            format!("maafw/{file_name}")
        } else if name == "LICENSE.md" {
            "licenses/MaaFramework.md".to_string()
        } else if platform == "windows" && name.starts_with("share/MaaAgentBinary/") {
            name.clone()
        } else {
            continue;
        };

        let mut bytes = Vec::with_capacity(entry.size() as usize);
        entry.read_to_end(&mut bytes).map_err(|e| {
            format!(
                "{} {name}: {e}",
                tr("解压失败", "解壓縮失敗", "Failed to extract", "展開失敗", "압축 해제 실패")
            )
        })?;
        validate_extracted_binary(platform, &name, &bytes)?;

        let out_path = staging_root.join(&target_rel);
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::write(&out_path, &bytes).map_err(|e| {
            format!(
                "{} {}: {e}",
                tr("写入失败", "寫入失敗", "Failed to write", "書き込み失敗", "쓰기 실패"),
                out_path.display()
            )
        })?;
        #[cfg(all(target_os = "android", unix))]
        if target_rel.ends_with(".so") {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&out_path, fs::Permissions::from_mode(0o444));
        }

        recorded_sizes.insert(target_rel.clone(), bytes.len() as u64);
        recorded_files.insert(target_rel, sha256_bytes(&bytes));
        extracted_count += 1;
    }

    if extracted_count < allowed_bin.len() {
        let total = allowed_bin.len();
        return Err(match current_app_lang() {
            AppLang::ZhCn => format!("MaaFramework 压缩包缺少必要运行库（仅提取 {extracted_count}/{total}）"),
            AppLang::ZhTw => format!("MaaFramework 壓縮檔缺少必要執行函式庫（僅擷取 {extracted_count}/{total}）"),
            AppLang::EnUs => format!("MaaFramework archive is missing required runtime libraries (extracted {extracted_count}/{total})"),
            AppLang::JaJp => format!("MaaFramework アーカイブに必要なランタイムライブラリが不足しています（{extracted_count}/{total} のみ展開）"),
            AppLang::KoKr => format!("MaaFramework 압축 파일에 필요한 런타임 라이브러리가 부족합니다 ({extracted_count}/{total} 추출됨)"),
        });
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
    use crate::app_lang::{current_app_lang, tr, AppLang};
    let (platform, arch) = current_platform_arch();
    let expected_archive = current_maa_archive()?;

    // Re-verify ZIP digest before extracting.
    let actual_zip_sha = sha256_file(maa_zip_path)?;
    if actual_zip_sha != expected_archive.sha256 {
        let exp = &expected_archive.sha256[..12];
        let act = &actual_zip_sha[..12];
        return Err(match current_app_lang() {
            AppLang::ZhCn => format!("MaaFramework 压缩包 SHA-256 不匹配：期望 {exp}，实际 {act}"),
            AppLang::ZhTw => format!("MaaFramework 壓縮檔 SHA-256 不符：預期 {exp}，實際 {act}"),
            AppLang::EnUs => format!("MaaFramework archive SHA-256 mismatch: expected {exp}, got {act}"),
            AppLang::JaJp => format!("MaaFramework アーカイブの SHA-256 が不一致：期待値 {exp}、実際 {act}"),
            AppLang::KoKr => format!("MaaFramework 압축 파일 SHA-256 불일치: 예상 {exp}, 실제 {act}"),
        });
    }

    let versions = versions_dir(data_dir);
    fs::create_dir_all(&versions).map_err(|e| {
        format!(
            "{}: {e}",
            tr("创建组件版本目录失败", "建立元件版本目錄失敗", "Failed to create component versions directory", "コンポーネントバージョンディレクトリの作成に失敗", "구성 요소 버전 디렉터리 생성 실패")
        )
    })?;
    let nonce = now_epoch_ms();
    let staging = versions.join(format!(".stage-{}-{nonce}", std::process::id()));
    fs::create_dir_all(&staging).map_err(|e| {
        format!(
            "{}: {e}",
            tr("创建暂存目录失败", "建立暫存目錄失敗", "Failed to create staging directory", "ステージングディレクトリの作成に失敗", "스테이징 디렉터리 생성 실패")
        )
    })?;

    let mut recorded_files = BTreeMap::new();
    let mut recorded_sizes = BTreeMap::new();
    let stage_result: Result<(), String> = (|| {
        extract_verified_maa_archive(
            maa_zip_path,
            &staging,
            platform,
            &mut recorded_files,
            &mut recorded_sizes,
        )?;

        for ocr in PINNED_OCR_FILES {
            let src = ocr_sources.get(ocr.id).ok_or_else(|| {
                format!(
                    "{}: {}",
                    tr("缺少 OCR 文件", "缺少 OCR 檔案", "Missing OCR file", "OCR ファイルが不足しています", "OCR 파일 누락"),
                    ocr.relative_dest
                )
            })?;
            let bytes = fs::read(src).map_err(|e| {
                format!(
                    "{} {}: {e}",
                    tr("读取失败", "讀取失敗", "Failed to read", "読み込み失敗", "읽기 실패"),
                    src.display()
                )
            })?;
            let actual = sha256_bytes(&bytes);
            if actual != ocr.sha256 {
                let rel = ocr.relative_dest;
                let exp = &ocr.sha256[..12];
                let act = &actual[..12];
                return Err(match current_app_lang() {
                    AppLang::ZhCn => format!("OCR 文件 {rel} 校验失败：期望 {exp}，实际 {act}"),
                    AppLang::ZhTw => format!("OCR 檔案 {rel} 校驗失敗：預期 {exp}，實際 {act}"),
                    AppLang::EnUs => format!("OCR file {rel} checksum mismatch: expected {exp}, got {act}"),
                    AppLang::JaJp => format!("OCR ファイル {rel} の検証失敗：期待値 {exp}、実際 {act}"),
                    AppLang::KoKr => format!("OCR 파일 {rel} 검증 실패: 예상 {exp}, 실제 {act}"),
                });
            }
            let dest = staging.join(ocr.relative_dest);
            if let Some(parent) = dest.parent() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            fs::write(&dest, &bytes).map_err(|e| {
                format!(
                    "{} {}: {e}",
                    tr("写入失败", "寫入失敗", "Failed to write", "書き込み失敗", "쓰기 실패"),
                    dest.display()
                )
            })?;
            recorded_sizes.insert(ocr.relative_dest.to_string(), bytes.len() as u64);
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
            file_sizes: recorded_sizes,
        };
        let manifest_bytes = serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?;
        fs::write(staging.join("installed-manifest.json"), manifest_bytes).map_err(|e| {
            format!(
                "{}: {e}",
                tr("写入组件清单失败", "寫入元件清單失敗", "Failed to write component manifest", "コンポーネントマニフェストの書き込みに失敗", "구성 요소 매니페스트 쓰기 실패")
            )
        })?;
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
        let m = missing.len();
        let c = corrupt.len();
        return Err(match current_app_lang() {
            AppLang::ZhCn => format!("暂存组件完整性检查失败（缺失 {m} 个，损坏 {c} 个）"),
            AppLang::ZhTw => format!("暫存元件完整性檢查失敗（缺失 {m} 個，損毀 {c} 個）"),
            AppLang::EnUs => format!("Staged component integrity check failed ({m} missing, {c} corrupt)"),
            AppLang::JaJp => format!("ステージングコンポーネントの整合性チェックに失敗（不足 {m} 件、破損 {c} 件）"),
            AppLang::KoKr => format!("스테이징 구성 요소 무결성 검사 실패 (누락 {m}개, 손상 {c}개)"),
        });
    }

    let version_folder_name = format!("{COMPONENT_VERSION}-{nonce}");
    let final_dir = versions.join(&version_folder_name);
    fs::rename(&staging, &final_dir).map_err(|e| {
        let _ = fs::remove_dir_all(&staging);
        format!(
            "{}: {e}",
            tr("原子发布组件目录失败", "原子發佈元件目錄失敗", "Failed to atomically publish component directory", "コンポーネントディレクトリのアトミック公開に失敗", "구성 요소 디렉터리 원자적 게시 실패")
        )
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
    if let Ok(mut tamper) = COORDINATOR.last_tamper_report.lock() {
        *tamper = None;
    }
    Ok(final_dir)
}

/// Self-check the active component:
/// 1. All files match pinned SHA-256 digests
/// 2. MaaFramework loads & reports version
/// 3. Resource bundle loads base + OCR overlay without error
async fn run_post_install_self_check(app: &AppHandle, installed_dir: &Path) -> Result<String, String> {
    use crate::app_lang::{current_app_lang, tr, AppLang};
    let (ok, missing, corrupt) = verify_version_dir(installed_dir);
    if !ok {
        return Err(match current_app_lang() {
            AppLang::ZhCn => format!("组件文件完整性自检失败：缺失 {missing:?}，损坏 {corrupt:?}"),
            AppLang::ZhTw => format!("元件檔案完整性自檢失敗：缺失 {missing:?}，損毀 {corrupt:?}"),
            AppLang::EnUs => format!("Component integrity self-check failed: missing {missing:?}, corrupt {corrupt:?}"),
            AppLang::JaJp => format!("コンポーネント整合性セルフチェック失敗：不足 {missing:?}、破損 {corrupt:?}"),
            AppLang::KoKr => format!("구성 요소 무결성 자가 점검 실패: 누락 {missing:?}, 손상 {corrupt:?}"),
        });
    }

    let maafw_dir = installed_dir.join("maafw");
    let ocr_res_dir = installed_dir.join("resource");

    let state = app.state::<Arc<crate::commands::MaaState>>();
    let loaded_version =
        crate::commands::maa_core::maa_init(app.clone(), state, Some(maafw_dir.to_string_lossy().to_string()))
            .await
            .map_err(|e| {
                format!(
                    "{}: {e}",
                    tr(
                        "MaaFramework 原生库加载自检失败",
                        "MaaFramework 原生函式庫載入自檢失敗",
                        "MaaFramework native library load self-check failed",
                        "MaaFramework ネイティブライブラリ読み込みチェックに失敗",
                        "MaaFramework 네이티브 라이브러리 로드 자가 점검 실패",
                    )
                )
            })?;

    // Verify Resource can load base bundle (if available) + OCR overlay bundle cleanly.
    let ocr_dir_clone = ocr_res_dir.clone();
    let base_res_dir = crate::commands::utils::get_exe_directory()
        .ok()
        .map(|d| d.join("resource"))
        .filter(|p| p.is_dir());

    tokio::task::spawn_blocking(move || -> Result<(), String> {
        let res = maa_framework::resource::Resource::new().map_err(|e| {
            format!(
                "{}: {e}",
                tr("创建 MaaResource 失败", "建立 MaaResource 失敗", "Failed to create MaaResource", "MaaResource の作成に失敗", "MaaResource 생성 실패")
            )
        })?;
        crate::commands::maa_core::configure_desktop_resource_ocr_provider(&res);
        if let Some(base) = base_res_dir {
            let job = res.post_bundle(&base.to_string_lossy()).map_err(|e| {
                format!(
                    "{}: {e}",
                    tr("加载基础资源目录失败", "載入基礎資源目錄失敗", "Failed to load base resource directory", "基本リソースディレクトリの読み込みに失敗", "기본 리소스 디렉터리 로드 실패")
                )
            })?;
            let status = job.wait();
            if status != maa_framework::MaaStatus::SUCCEEDED {
                return Err(format!(
                    "{}: {status:?}",
                    tr("基础资源加载自检未通过", "基礎資源載入自檢未通過", "Base resource load self-check failed", "基本リソース読み込みチェック不合格", "기본 리소스 로드 자가 점검 실패")
                ));
            }
        }
        let job = res.post_bundle(&ocr_dir_clone.to_string_lossy()).map_err(|e| {
            format!(
                "{}: {e}",
                tr("加载 OCR 资源目录失败", "載入 OCR 資源目錄失敗", "Failed to load OCR resource directory", "OCR リソースディレクトリの読み込みに失敗", "OCR 리소스 디렉터리 로드 실패")
            )
        })?;
        let status = job.wait();
        if status != maa_framework::MaaStatus::SUCCEEDED {
            return Err(format!(
                "{}: {status:?}",
                tr("OCR 资源加载自检未通过", "OCR 資源載入自檢未通過", "OCR resource load self-check failed", "OCR リソース読み込みチェック不合格", "OCR 리소스 로드 자가 점검 실패")
            ));
        }
        if !res.loaded() {
            return Err(tr(
                "MaaResource 自检状态为未加载",
                "MaaResource 自檢狀態為未載入",
                "MaaResource self-check reports not loaded",
                "MaaResource のセルフチェックが未読み込み状態です",
                "MaaResource 자가 점검 상태가 로드되지 않음으로 보고되었습니다",
            )
            .into());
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
    build_status_snapshot_with_mode(data_dir, false)
}

fn build_status_snapshot_with_mode(
    data_dir: &Path,
    full_hash_verify: bool,
) -> AutomationComponentStatus {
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

    let verify_fn: fn(&Path) -> (bool, Vec<String>, Vec<String>) = if full_hash_verify {
        verify_version_dir
    } else {
        verify_version_dir_fast
    };

    let mut state = if COORDINATOR.busy.load(Ordering::SeqCst) {
        if let Some(ptr) = pointer {
            let active_dir = versions_dir(data_dir).join(&ptr.active_version);
            installed_version = Some(
                read_installed_manifest_version(&active_dir).unwrap_or(ptr.active_version),
            );
        }
        COORDINATOR
            .progress
            .lock()
            .ok()
            .and_then(|p| p.as_ref().map(|x| x.state.clone()))
            .unwrap_or(ComponentLifecycleState::Downloading)
    } else if let Some(ptr) = pointer {
        let active_dir = versions_dir(data_dir).join(&ptr.active_version);
        let resolved_installed_version =
            read_installed_manifest_version(&active_dir).unwrap_or_else(|| ptr.active_version.clone());
        if let Some(prev) = &ptr.previous_version {
            let prev_dir = versions_dir(data_dir).join(prev);
            // Status snapshot always uses fast check for previous_version availability;
            // rollback itself performs full SHA-256 verification before activating.
            let (prev_ok, _, _) = verify_version_dir_fast(&prev_dir);
            if prev_ok {
                previous_version = Some(
                    read_installed_manifest_version(&prev_dir).unwrap_or_else(|| prev.clone()),
                );
                can_rollback = true;
            }
        }
        let (mut ok, mut missing, mut corrupt) = verify_fn(&active_dir);
        if full_hash_verify {
            if let Ok(mut slot) = COORDINATOR.last_tamper_report.lock() {
                if ok {
                    *slot = None;
                } else {
                    *slot = Some((ptr.active_version.clone(), missing.clone(), corrupt.clone()));
                }
            }
        } else if ok {
            if let Ok(slot) = COORDINATOR.last_tamper_report.lock() {
                if let Some((ver, prev_missing, prev_corrupt)) = slot.as_ref() {
                    if ver == &ptr.active_version && (!prev_missing.is_empty() || !prev_corrupt.is_empty()) {
                        ok = false;
                        missing = prev_missing.clone();
                        corrupt = prev_corrupt.clone();
                    }
                }
            }
        }
        missing_files = missing;
        corrupt_files = corrupt;
        if ok {
            installed_version = Some(resolved_installed_version);
            maa_dir = Some(active_dir.join("maafw").to_string_lossy().to_string());
            ocr_resource_dir = Some(active_dir.join("resource").to_string_lossy().to_string());
            installed_disk_bytes = dir_disk_bytes(&active_dir);
            if maa_loaded {
                ComponentLifecycleState::Ready
            } else {
                ComponentLifecycleState::Installed
            }
        } else {
            installed_version = Some(resolved_installed_version);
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
            .filter(|p| {
                if full_hash_verify {
                    resource_dir_has_valid_ocr(p)
                } else {
                    resource_dir_has_valid_ocr_fast(p)
                }
            });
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

    let mut installed_regional_ocr: Vec<String> = Vec::new();
    for candidate in [
        ocr_resource_dir.as_deref().map(PathBuf::from),
        Some(regional_ocr_overlay_dir(data_dir)),
    ]
    .into_iter()
    .flatten()
    {
        for subdir in installed_regional_ocr_in_resource(&candidate) {
            if !installed_regional_ocr.contains(&subdir) {
                installed_regional_ocr.push(subdir);
            }
        }
    }
    installed_regional_ocr.sort();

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
        installed_regional_ocr,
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
                    Some(
                        crate::app_lang::tr(
                            "返回了 HTML 页面而非文件内容",
                            "傳回了 HTML 頁面而非檔案內容",
                            "Returned an HTML page instead of file content",
                            "ファイル内容ではなく HTML ページが返されました",
                            "파일 내용 대신 HTML 페이지가 반환되었습니다",
                        )
                        .into(),
                    )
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
        return Err(crate::app_lang::tr(
            "当前有自动化任务正在运行，请先停止任务再安装或修复组件",
            "目前有自動化任務正在執行，請先停止任務再安裝或修復元件",
            "An automation task is currently running. Stop it before installing or repairing components.",
            "自動化タスクが実行中です。コンポーネントのインストールや修復の前にタスクを停止してください。",
            "자동화 작업이 실행 중입니다. 구성 요소를 설치하거나 복구하기 전에 작업을 중지하세요.",
        )
        .into());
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

    enum InstallRunError {
        Cancelled,
        Failed(String),
    }

    let run_result: Result<(PathBuf, String), InstallRunError> = async {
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
                current_file_label: Some(archive.localized_label().into()),
                current_route: routes.first().map(|r| r.label.clone()),
                current_route_third_party: routes.first().is_some_and(|r| r.is_third_party),
                downloaded_bytes: completed_bytes,
                total_bytes,
                speed_bytes_per_sec: 0,
                completed_files,
                total_files,
                message: Some(
                    crate::app_lang::tr(
                        "正在准备 MaaFramework 运行库",
                        "正在準備 MaaFramework 執行函式庫",
                        "Preparing MaaFramework runtime",
                        "MaaFramework ランタイムを準備中",
                        "MaaFramework 런타임 준비 중",
                    )
                    .into(),
                ),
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
            Err(err) if err == "CANCELLED" => {
                return Err(InstallRunError::Cancelled);
            }
            Err(err) => {
                failures.push(ComponentFailureItem {
                    file_id: archive.id.into(),
                    label: archive.localized_label().into(),
                    upstream_url: archive.url.into(),
                    reason: err,
                });
            }
        }

        // 2. Download or reuse all 9 pinned OCR files.
        let mut ocr_sources: BTreeMap<String, PathBuf> = BTreeMap::new();
        for ocr in PINNED_OCR_FILES {
            if COORDINATOR.cancel_requested.load(Ordering::SeqCst) {
                return Err(InstallRunError::Cancelled);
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
                    return Err(InstallRunError::Cancelled);
                }
                Err(err) => {
                    failures.push(ComponentFailureItem {
                        file_id: ocr.id.into(),
                        label: ocr.localized_label().into(),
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
            return Err(InstallRunError::Failed(format_install_failures_summary(&failures)));
        }

        // 3. Extract, verify digests, and atomically activate.
        emit_progress(
            Some(&app),
            AutomationComponentProgress {
                state: ComponentLifecycleState::Verifying,
                phase: "extracting".into(),
                current_file_id: None,
                current_file_label: Some(
                    crate::app_lang::tr(
                        "正在校验并组装自动化组件",
                        "正在校驗並組裝自動化元件",
                        "Verifying and assembling automation component",
                        "自動化コンポーネントを検証・構築中",
                        "자동화 구성 요소 검증 및 조립 중",
                    )
                    .into(),
                ),
                current_route: None,
                current_route_third_party: false,
                downloaded_bytes: total_bytes,
                total_bytes,
                speed_bytes_per_sec: 0,
                completed_files: total_files,
                total_files,
                message: Some(
                    crate::app_lang::tr(
                        "正在校验 SHA-256 并解压运行库与 OCR 模型",
                        "正在校驗 SHA-256 並解壓縮執行函式庫與 OCR 模型",
                        "Verifying SHA-256 and extracting runtime and OCR models",
                        "SHA-256 を検証し、ランタイムと OCR モデルを展開中",
                        "SHA-256 검증 및 런타임/OCR 모델 압축 해제 중",
                    )
                    .into(),
                ),
            },
        );

        let already_loaded_before_install = maa_framework::sys::loaded_library().is_some();
        let data_dir_clone = data_dir.clone();
        let maa_dest_clone = maa_dest.clone();
        let installed_dir = tokio::task::spawn_blocking(move || {
            stage_and_activate_component(&data_dir_clone, &maa_dest_clone, &ocr_sources, "online")
        })
        .await
        .map_err(|e| InstallRunError::Failed(e.to_string()))?
        .map_err(InstallRunError::Failed)?;
        if already_loaded_before_install {
            COORDINATOR.requires_restart.store(true, Ordering::SeqCst);
        }

        // 4. Load library & self-check resource + OCR models before marking usable.
        emit_progress(
            Some(&app),
            AutomationComponentProgress {
                state: ComponentLifecycleState::Loading,
                phase: "self_check".into(),
                current_file_id: None,
                current_file_label: Some(
                    crate::app_lang::tr(
                        "正在加载运行库并自检 OCR 资源",
                        "正在載入執行函式庫並自檢 OCR 資源",
                        "Loading runtime and self-checking OCR resources",
                        "ランタイムを読み込み、OCR リソースを検証中",
                        "런타임 로드 및 OCR 리소스 자가 점검 중",
                    )
                    .into(),
                ),
                current_route: None,
                current_route_third_party: false,
                downloaded_bytes: total_bytes,
                total_bytes,
                speed_bytes_per_sec: 0,
                completed_files: total_files,
                total_files,
                message: Some(
                    crate::app_lang::tr(
                        "正在验证原生库加载与中英文 OCR 模型完整性",
                        "正在驗證原生函式庫載入與中英文 OCR 模型完整性",
                        "Verifying native library load and base OCR model integrity",
                        "ネイティブライブラリの読み込みと基本 OCR モデルの整合性を検証中",
                        "네이티브 라이브러리 로드 및 기본 OCR 모델 무결성 검증 중",
                    )
                    .into(),
                ),
            },
        );

        let loaded_ver = run_post_install_self_check(&app, &installed_dir)
            .await
            .map_err(InstallRunError::Failed)?;
        Ok((installed_dir, loaded_ver))
    }
    .await;

    COORDINATOR.busy.store(false, Ordering::SeqCst);
    match run_result {
        Ok((_dir, loaded_ver)) => {
            if let Ok(mut e) = COORDINATOR.last_error.lock() {
                *e = None;
            }
            let lang = crate::app_lang::current_app_lang();
            let ready_msg = match lang {
                crate::app_lang::AppLang::ZhCn => format!("自动化组件已就绪（MaaFramework {loaded_ver}）"),
                crate::app_lang::AppLang::ZhTw => format!("自動化元件已就緒（MaaFramework {loaded_ver}）"),
                crate::app_lang::AppLang::JaJp => format!("自動化コンポーネントの準備完了（MaaFramework {loaded_ver}）"),
                crate::app_lang::AppLang::KoKr => format!("자동화 구성 요소 준비 완료 (MaaFramework {loaded_ver})"),
                crate::app_lang::AppLang::EnUs => format!("Automation component ready (MaaFramework {loaded_ver})"),
            };
            let done_msg = match lang {
                crate::app_lang::AppLang::ZhCn => format!("自动化组件安装并自检通过（MaaFramework {loaded_ver}）"),
                crate::app_lang::AppLang::ZhTw => format!("自動化元件安裝並自檢通過（MaaFramework {loaded_ver}）"),
                crate::app_lang::AppLang::JaJp => format!("自動化コンポーネントのインストールと検証が完了しました（MaaFramework {loaded_ver}）"),
                crate::app_lang::AppLang::KoKr => format!("자동화 구성 요소 설치 및 검증 완료 (MaaFramework {loaded_ver})"),
                crate::app_lang::AppLang::EnUs => format!("Automation component installed and verified (MaaFramework {loaded_ver})"),
            };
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
                    message: Some(ready_msg),
                },
            );
            let status = build_status_snapshot(&data_dir);
            Ok(ComponentActionResult {
                ok: true,
                requires_restart: COORDINATOR.requires_restart.load(Ordering::SeqCst),
                message: done_msg,
                status,
            })
        }
        Err(InstallRunError::Cancelled) => {
            // Explicit user cancellation is NOT an error: keep `last_error = None` so status
            // remains `missing` (or its actual installed/needs_repair state) instead of flipping
            // to `error` and hiding the missing component from background update checks.
            if let Ok(mut e) = COORDINATOR.last_error.lock() {
                *e = None;
            }
            let cancelled_msg: String = crate::app_lang::tr(
                "已取消下载（已校验分块已保留）",
                "已取消下載（已校驗分塊已保留）",
                "Download cancelled (verified chunks retained)",
                "ダウンロードをキャンセルしました（検証済みチャンクは保持）",
                "다운로드 취소됨(검증된 청크 유지됨)",
            )
            .into();
            let status = build_status_snapshot(&data_dir);
            emit_progress(
                Some(&app),
                AutomationComponentProgress {
                    state: status.state.clone(),
                    phase: "cancelled".into(),
                    current_file_id: None,
                    current_file_label: None,
                    current_route: None,
                    current_route_third_party: false,
                    downloaded_bytes: 0,
                    total_bytes,
                    speed_bytes_per_sec: 0,
                    completed_files: 0,
                    total_files,
                    message: Some(cancelled_msg.clone()),
                },
            );
            Ok(ComponentActionResult {
                ok: false,
                requires_restart: false,
                message: cancelled_msg,
                status,
            })
        }
        Err(InstallRunError::Failed(err)) => {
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

/// Install an optional regional OCR model pack (`jp`/`ja_jp`, `kr`/`ko_kr`, `tw`/`zh_tw`, `en`/`en_us`)
/// into the persistent regional OCR overlay directory without affecting base `zh_cn` + `fgaa_en` verification.
#[tauri::command]
pub async fn automation_component_install_regional_ocr(
    app: AppHandle,
    region: String,
) -> Result<ComponentActionResult, String> {
    let pack = find_regional_ocr_pack(&region)
        .ok_or_else(|| format!("Unsupported regional OCR model: {region}"))?;
    let _op_guard = COORDINATOR.op_lock.lock().await;
    let data_dir = crate::commands::utils::get_app_data_dir()?;
    let accel_cfg = load_accelerator_config(&data_dir);
    let routes = build_route_plan(&accel_cfg)?;
    let dl_root = downloads_dir(&data_dir);
    let client = build_public_http_client(None)?;

    COORDINATOR.cancel_requested.store(false, Ordering::SeqCst);
    COORDINATOR.busy.store(true, Ordering::SeqCst);

    let total_files = pack.files.len();
    let total_bytes: u64 = pack.files.iter().map(|f| f.size).sum();

    let run_result: Result<(), String> = async {
        let mut completed_bytes = 0u64;
        let mut completed_files = 0usize;
        let mut sources: Vec<(&PinnedUpstreamFile, PathBuf)> = Vec::new();
        for file in pack.files {
            if COORDINATOR.cancel_requested.load(Ordering::SeqCst) {
                return Err("Cancelled".into());
            }
            let dest = dl_root.join(format!("{}-{}.blob", file.id, &file.sha256[..12]));
            if let Some(reused) = find_reusable_local_ocr(&data_dir, file) {
                sources.push((file, reused));
                completed_bytes = completed_bytes.saturating_add(file.size);
                completed_files += 1;
                continue;
            }
            download_single_file_with_routes(
                &client,
                file,
                &dest,
                &routes,
                Some(&app),
                completed_bytes,
                total_bytes,
                completed_files,
                total_files,
            )
            .await?;
            sources.push((file, dest));
            completed_bytes = completed_bytes.saturating_add(file.size);
            completed_files += 1;
        }

        let overlay_root = regional_ocr_overlay_dir(&data_dir);
        for (file, src) in sources {
            let rel = file
                .relative_dest
                .strip_prefix("resource/")
                .unwrap_or(file.relative_dest);
            let target = overlay_root.join(rel);
            let bytes = fs::read(&src).map_err(|e| format!("Failed reading {}: {e}", src.display()))?;
            let actual = sha256_bytes(&bytes);
            if actual != file.sha256 {
                return Err(format!("SHA-256 mismatch for {}", file.relative_dest));
            }
            atomic_write_bytes(&target, &bytes)?;
        }
        Ok(())
    }
    .await;

    COORDINATOR.busy.store(false, Ordering::SeqCst);
    let status = build_status_snapshot(&data_dir);
    let lang = crate::app_lang::current_app_lang();
    match run_result {
        Ok(()) => Ok(ComponentActionResult {
            ok: true,
            requires_restart: false,
            message: match lang {
                crate::app_lang::AppLang::ZhCn => format!("已安装区域 OCR 模型 ({})", pack.subdir),
                crate::app_lang::AppLang::ZhTw => format!("已安裝區域 OCR 模型 ({})", pack.subdir),
                crate::app_lang::AppLang::JaJp => format!("地域 OCR モデルをインストールしました ({})", pack.subdir),
                crate::app_lang::AppLang::KoKr => format!("지역 OCR 모델 설치 완료 ({})", pack.subdir),
                crate::app_lang::AppLang::EnUs => format!("Installed regional OCR model ({})", pack.subdir),
            },
            status,
        }),
        Err(err) => Ok(ComponentActionResult {
            ok: false,
            requires_restart: false,
            message: err,
            status,
        }),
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
        return Err(crate::app_lang::tr(
            "当前有自动化任务正在运行，请先停止任务再导入离线组件",
            "目前有自動化任務正在執行，請先停止任務再匯入離線元件",
            "An automation task is currently running. Stop it before importing offline components.",
            "自動化タスクが実行中です。オフラインインポートの前にタスクを停止してください。",
            "자동화 작업이 실행 중입니다. 오프라인 구성 요소를 가져오기 전에 작업을 중지하세요.",
        )
        .into());
    }
    let data_dir = crate::commands::utils::get_app_data_dir()?;
    let zip_path = PathBuf::from(maa_zip_path.trim());
    let ocr_root = PathBuf::from(ocr_dir_path.trim());
    if !zip_path.is_file() {
        return Err(format!(
            "{}: {}",
            crate::app_lang::tr(
                "找不到指定的 MaaFramework ZIP 文件",
                "找不到指定的 MaaFramework ZIP 檔案",
                "Specified MaaFramework ZIP file not found",
                "指定された MaaFramework ZIP ファイルが見つかりません",
                "지정한 MaaFramework ZIP 파일을 찾을 수 없습니다",
            ),
            zip_path.display()
        ));
    }
    if !ocr_root.is_dir() {
        return Err(format!(
            "{}: {}",
            crate::app_lang::tr(
                "找不到指定的 OCR 目录",
                "找不到指定的 OCR 目錄",
                "Specified OCR directory not found",
                "指定された OCR ディレクトリが見つかりません",
                "지정한 OCR 디렉터리를 찾을 수 없습니다",
            ),
            ocr_root.display()
        ));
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
            match crate::app_lang::current_app_lang() {
                crate::app_lang::AppLang::ZhCn => format!("离线 OCR 目录缺少文件：{under_ocr}（目录：{}）", ocr_root.display()),
                crate::app_lang::AppLang::ZhTw => format!("離線 OCR 目錄缺少檔案：{under_ocr}（目錄：{}）", ocr_root.display()),
                crate::app_lang::AppLang::EnUs => format!("Offline OCR directory is missing file: {under_ocr} (dir: {})", ocr_root.display()),
                crate::app_lang::AppLang::JaJp => format!("オフライン OCR ディレクトリにファイルがありません：{under_ocr}（ディレクトリ：{}）", ocr_root.display()),
                crate::app_lang::AppLang::KoKr => format!("오프라인 OCR 디렉터리에 파일이 누락되었습니다: {under_ocr} (디렉터리: {})", ocr_root.display()),
            }
        })?;
        ocr_sources.insert(ocr.id.to_string(), found);
    }

    let already_loaded_before_import = maa_framework::sys::loaded_library().is_some();
    COORDINATOR.busy.store(true, Ordering::SeqCst);
    let data_dir_clone = data_dir.clone();
    let stage_res = tokio::task::spawn_blocking(move || {
        stage_and_activate_component(&data_dir_clone, &zip_path, &ocr_sources, "offline-import")
    })
    .await
    .map_err(|e| e.to_string())?;

    let final_res = match stage_res {
        Ok(installed_dir) => {
            if already_loaded_before_import {
                COORDINATOR.requires_restart.store(true, Ordering::SeqCst);
            }
            run_post_install_self_check(&app, &installed_dir)
                .await
                .map(|ver| match crate::app_lang::current_app_lang() {
                    crate::app_lang::AppLang::ZhCn => format!("离线导入并自检通过（MaaFramework {ver}）"),
                    crate::app_lang::AppLang::ZhTw => format!("離線匯入並自檢通過（MaaFramework {ver}）"),
                    crate::app_lang::AppLang::EnUs => format!("Offline import and self-check passed (MaaFramework {ver})"),
                    crate::app_lang::AppLang::JaJp => format!("オフラインインポートとセルフチェック完了（MaaFramework {ver}）"),
                    crate::app_lang::AppLang::KoKr => format!("오프라인 가져오기 및 자가 점검 완료 (MaaFramework {ver})"),
                })
        }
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
        let status = build_status_snapshot_with_mode(&data_dir, true);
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
                crate::app_lang::tr(
                    "本地工作区自动化组件完整",
                    "本機工作區自動化元件完整",
                    "Local workspace automation components are intact",
                    "ローカルワークスペースの自動化コンポーネントは正常です",
                    "로컬 작업 공간 자동화 구성 요소가 정상입니다",
                )
                .into()
            } else {
                crate::app_lang::tr(
                    "尚未安装自动化组件",
                    "尚未安裝自動化元件",
                    "Automation component is not installed yet",
                    "自動化コンポーネントはまだインストールされていません",
                    "자동화 구성 요소가 아직 설치되지 않았습니다",
                )
                .into()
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
            let status = build_status_snapshot_with_mode(&data_dir, true);
            Ok(ComponentActionResult {
                ok: true,
                requires_restart: false,
                message: match crate::app_lang::current_app_lang() {
                    crate::app_lang::AppLang::ZhCn => format!("自动化组件校验与自检通过（MaaFramework {ver}）"),
                    crate::app_lang::AppLang::ZhTw => format!("自動化元件校驗與自檢通過（MaaFramework {ver}）"),
                    crate::app_lang::AppLang::EnUs => format!("Automation component verification passed (MaaFramework {ver})"),
                    crate::app_lang::AppLang::JaJp => format!("自動化コンポーネントの検証とセルフチェック完了（MaaFramework {ver}）"),
                    crate::app_lang::AppLang::KoKr => format!("자동화 구성 요소 검증 및 자가 점검 통과 (MaaFramework {ver})"),
                },
                status,
            })
        }
        Err(err) => {
            if let Ok(mut e) = COORDINATOR.last_error.lock() {
                *e = Some(err.clone());
            }
            let status = build_status_snapshot_with_mode(&data_dir, true);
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
        return Err(crate::app_lang::tr(
            "当前有自动化任务正在运行，请先停止任务再回退组件版本",
            "目前有自動化任務正在執行，請先停止任務再回退元件版本",
            "An automation task is currently running. Stop it before rolling back component versions.",
            "自動化タスクが実行中です。ロールバックの前にタスクを停止してください。",
            "자동화 작업이 실행 중입니다. 구성 요소 버전을 롤백하기 전에 작업을 중지하세요.",
        )
        .into());
    }
    let data_dir = crate::commands::utils::get_app_data_dir()?;
    let Some(pointer) = read_active_pointer(&data_dir) else {
        return Err(crate::app_lang::tr(
            "没有可回退的组件版本",
            "沒有可回退的元件版本",
            "No component version available to roll back",
            "ロールバック可能なコンポーネントバージョンがありません",
            "롤백할 수 있는 구성 요소 버전이 없습니다",
        )
        .into());
    };
    let Some(prev) = pointer.previous_version.clone() else {
        return Err(crate::app_lang::tr(
            "没有上一个可用组件版本可供回退",
            "沒有上一個可用元件版本可供回退",
            "No previous component version available to roll back to",
            "ロールバック先となる前のコンポーネントバージョンがありません",
            "롤백할 이전 구성 요소 버전이 없습니다",
        )
        .into());
    };
    let prev_dir = versions_dir(&data_dir).join(&prev);
    let (ok, missing, corrupt) = verify_version_dir(&prev_dir);
    if !ok {
        let m = missing.len();
        let c = corrupt.len();
        return Err(match crate::app_lang::current_app_lang() {
            crate::app_lang::AppLang::ZhCn => format!("上一版本目录已损坏，无法回退（缺失 {m} 个，损坏 {c} 个）"),
            crate::app_lang::AppLang::ZhTw => format!("上一版本目錄已損毀，無法回退（缺失 {m} 個，損毀 {c} 個）"),
            crate::app_lang::AppLang::EnUs => format!("Previous version directory is corrupt and cannot be rolled back ({m} missing, {c} corrupt)"),
            crate::app_lang::AppLang::JaJp => format!("前のバージョンのディレクトリが破損しているためロールバックできません（不足 {m} 件、破損 {c} 件）"),
            crate::app_lang::AppLang::KoKr => format!("이전 버전 디렉터리가 손상되어 롤백할 수 없습니다 (누락 {m}개, 손상 {c}개)"),
        });
    }

    let next_pointer = ActiveComponentPointer {
        schema_version: 1,
        active_version: prev.clone(),
        previous_version: Some(pointer.active_version),
        updated_at_epoch_ms: now_epoch_ms(),
    };
    write_active_pointer(&data_dir, &next_pointer)?;
    if let Ok(mut tamper) = COORDINATOR.last_tamper_report.lock() {
        *tamper = None;
    }

    let already_loaded = maa_framework::sys::loaded_library().is_some();
    if already_loaded {
        COORDINATOR.requires_restart.store(true, Ordering::SeqCst);
    }
    let status = build_status_snapshot(&data_dir);
    Ok(ComponentActionResult {
        ok: true,
        requires_restart: already_loaded,
        message: if already_loaded {
            match crate::app_lang::current_app_lang() {
                crate::app_lang::AppLang::ZhCn => format!("已切换回组件版本 {prev}，因运行库已在进程中加载，重启应用后生效"),
                crate::app_lang::AppLang::ZhTw => format!("已切換回元件版本 {prev}，因執行函式庫已在處理程序中載入，重啟應用程式後生效"),
                crate::app_lang::AppLang::EnUs => format!("Switched back to component version {prev}. Restart the app for the loaded runtime to update."),
                crate::app_lang::AppLang::JaJp => format!("コンポーネントバージョン {prev} に切り替えました。ランタイムが読み込み済みのためアプリ再起動後に反映されます。"),
                crate::app_lang::AppLang::KoKr => format!("구성 요소 버전 {prev}(으)로 전환되었습니다. 런타임이 이미 로드되어 있어 앱 재시작 후 적용됩니다."),
            }
        } else {
            match crate::app_lang::current_app_lang() {
                crate::app_lang::AppLang::ZhCn => format!("已回退至组件版本 {prev}（运行库与 OCR 模型已同步回退）"),
                crate::app_lang::AppLang::ZhTw => format!("已回退至元件版本 {prev}（執行函式庫與 OCR 模型已同步回退）"),
                crate::app_lang::AppLang::EnUs => format!("Rolled back to component version {prev} (runtime and OCR models restored)"),
                crate::app_lang::AppLang::JaJp => format!("コンポーネントバージョン {prev} にロールバックしました（ランタイムと OCR モデルを復元）"),
                crate::app_lang::AppLang::KoKr => format!("구성 요소 버전 {prev}(으)로 롤백되었습니다 (런타임 및 OCR 모델 복원)"),
            }
        },
        status,
    })
}

/// Strip raw `http(s)://...` URLs and clamp a single failure reason to a concise hint
/// so multi-file download failures never produce an unreadable multi-URL wall on the splash screen.
fn compact_failure_reason(raw: &str) -> String {
    let mut out = String::new();
    let mut rest = raw.trim();
    while let Some(idx) = rest.find("http://").or_else(|| rest.find("https://")) {
        out.push_str(&rest[..idx]);
        let after = &rest[idx..];
        let url_end = after
            .find(|c: char| c.is_whitespace() || matches!(c, ')' | ']' | '}' | '"' | '\'' | ',' | ';'))
            .unwrap_or(after.len());
        rest = &after[url_end..];
    }
    out.push_str(rest);
    let cleaned = out
        .replace("for url ()", "")
        .replace("()", "")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let trimmed = cleaned.trim_end_matches([':', '：', ',', '，', ';', '；']).trim();
    let mut clipped: String = trimmed.chars().take(110).collect();
    if trimmed.chars().count() > 110 {
        clipped.push('…');
    }
    clipped
}

/// Format a concise multi-file install failure summary showing the total failure count,
/// the first 2 failed file names, and a compact reason hint (full per-file details remain
/// structured in `status.failures`).
fn format_install_failures_summary(failures: &[ComponentFailureItem]) -> String {
    let count = failures.len();
    let list_sep = crate::app_lang::tr("、", "、", ", ", "・", ", ");
    let first_two = failures
        .iter()
        .take(2)
        .map(|f| f.label.as_str())
        .collect::<Vec<_>>()
        .join(list_sep);
    let reason_hint = failures
        .first()
        .map(|f| compact_failure_reason(&f.reason))
        .unwrap_or_default();
    let lang = crate::app_lang::current_app_lang();

    if count <= 2 {
        let base = match lang {
            crate::app_lang::AppLang::ZhCn => format!("{count} 个组件文件下载失败（{first_two}）"),
            crate::app_lang::AppLang::ZhTw => format!("{count} 個元件檔案下載失敗（{first_two}）"),
            crate::app_lang::AppLang::EnUs => format!("{count} component file(s) failed to download ({first_two})"),
            crate::app_lang::AppLang::JaJp => format!("{count} 件のコンポーネントファイルのダウンロードに失敗（{first_two}）"),
            crate::app_lang::AppLang::KoKr => format!("구성 요소 파일 {count}개 다운로드 실패 ({first_two})"),
        };
        if reason_hint.is_empty() {
            base
        } else {
            let colon = crate::app_lang::tr("：", "：", ": ", "：", ": ");
            format!("{base}{colon}{reason_hint}")
        }
    } else {
        let remaining = count - 2;
        let base = match lang {
            crate::app_lang::AppLang::ZhCn => {
                format!("共 {count} 个组件文件下载失败（{first_two} 等，另 {remaining} 项）")
            }
            crate::app_lang::AppLang::ZhTw => {
                format!("共 {count} 個元件檔案下載失敗（{first_two} 等，另 {remaining} 項）")
            }
            crate::app_lang::AppLang::EnUs => {
                format!("{count} component files failed to download ({first_two}, and {remaining} more)")
            }
            crate::app_lang::AppLang::JaJp => {
                format!("計 {count} 件のコンポーネントファイルのダウンロードに失敗（{first_two} ほか {remaining} 件）")
            }
            crate::app_lang::AppLang::KoKr => {
                format!("총 {count}개 구성 요소 파일 다운로드 실패 ({first_two} 외 {remaining}개)")
            }
        };
        if reason_hint.is_empty() {
            base
        } else {
            let colon = crate::app_lang::tr("：", "：", ": ", "：", ": ");
            format!("{base}{colon}{reason_hint}")
        }
    }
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

    #[test]
    fn fast_verify_checks_structure_and_sizes_while_full_verify_catches_same_size_tamper() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path();
        let version_name = "v-test-1";
        let ver_dir = versions_dir(data_dir).join(version_name);
        fs::create_dir_all(ver_dir.join("maafw")).unwrap();

        let core_rel = core_maa_lib_rel_path();
        let core_bytes = b"MZfake-maa-framework-binary-payload-1234567890";
        fs::write(ver_dir.join(core_rel), core_bytes).unwrap();

        let mut files = BTreeMap::new();
        let mut file_sizes = BTreeMap::new();
        files.insert(core_rel.to_string(), sha256_bytes(core_bytes));
        file_sizes.insert(core_rel.to_string(), core_bytes.len() as u64);

        // Create all 9 pinned OCR files with exact pinned byte lengths.
        for ocr in PINNED_OCR_FILES {
            let dest = ver_dir.join(ocr.relative_dest);
            if let Some(parent) = dest.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            let payload = vec![0x41u8; ocr.size as usize];
            fs::write(&dest, &payload).unwrap();
            files.insert(ocr.relative_dest.to_string(), sha256_bytes(&payload));
            file_sizes.insert(ocr.relative_dest.to_string(), ocr.size);
        }

        let manifest = InstalledComponentManifest {
            schema_version: 1,
            component_id: COMPONENT_ID.into(),
            version: COMPONENT_VERSION.into(),
            maa_version: MAA_VERSION.into(),
            ocr_revision: OCR_REVISION.into(),
            platform: current_platform_arch().0.into(),
            arch: current_platform_arch().1.into(),
            installed_at_epoch_ms: 1,
            source_mode: "test".into(),
            files: files.clone(),
            file_sizes: file_sizes.clone(),
        };
        fs::write(
            ver_dir.join("installed-manifest.json"),
            serde_json::to_vec_pretty(&manifest).unwrap(),
        )
        .unwrap();
        write_active_pointer(
            data_dir,
            &ActiveComponentPointer {
                schema_version: 1,
                active_version: version_name.into(),
                previous_version: None,
                updated_at_epoch_ms: 1,
            },
        )
        .unwrap();

        // 1. Fast metadata check succeeds rapidly even though synthetic OCR payloads differ from real SHA-256.
        let started = Instant::now();
        let (fast_ok, fast_missing, fast_corrupt) = verify_version_dir_fast(&ver_dir);
        let fast_ms = started.elapsed().as_millis();
        assert!(fast_ok, "expected fast verify ok, missing={fast_missing:?}, corrupt={fast_corrupt:?}");
        assert!(fast_ms < 500, "fast verify should be metadata-only (<500ms even on slow CI), took {fast_ms}ms");

        // 2. Full SHA-256 verification catches same-size content tamper on OCR files (C3 guarantee).
        let (full_ok, _, full_corrupt) = verify_version_dir(&ver_dir);
        assert!(!full_ok);
        assert!(
            full_corrupt.iter().any(|c| c == "resource/model/ocr/det.onnx"),
            "full SHA-256 verify must catch same-size tampered det.onnx: {full_corrupt:?}"
        );

        // 3. `build_status_snapshot_with_mode(..., true)` surfaces NeedsRepair + corrupt_files on tamper,
        //    and subsequent fast `build_status_snapshot` remembers the tamper until cleared!
        let full_status = build_status_snapshot_with_mode(data_dir, true);
        assert_eq!(full_status.state, ComponentLifecycleState::NeedsRepair);
        assert!(full_status.corrupt_files.iter().any(|c| c == "resource/model/ocr/det.onnx"));
        let fast_after_tamper = build_status_snapshot(data_dir);
        assert_eq!(fast_after_tamper.state, ComponentLifecycleState::NeedsRepair);
        if let Ok(mut slot) = COORDINATOR.last_tamper_report.lock() {
            *slot = None;
        }

        // 4. Size mismatch on core library is caught immediately even by fast check.
        fs::write(ver_dir.join(core_rel), b"MZshort").unwrap();
        let (size_ok, _, size_corrupt) = verify_version_dir_fast(&ver_dir);
        assert!(!size_ok);
        assert!(size_corrupt.iter().any(|c| c == core_rel));

        // 5. Missing file is caught immediately by fast check.
        fs::remove_file(ver_dir.join(core_rel)).unwrap();
        let (miss_ok, miss_list, _) = verify_version_dir_fast(&ver_dir);
        assert!(!miss_ok);
        assert!(miss_list.iter().any(|m| m == core_rel));

        // 6. Legacy manifest without `fileSizes` remains backwards-compatible.
        fs::write(ver_dir.join(core_rel), core_bytes).unwrap();
        let legacy_manifest = InstalledComponentManifest {
            file_sizes: BTreeMap::new(),
            ..manifest
        };
        fs::write(
            ver_dir.join("installed-manifest.json"),
            serde_json::to_vec_pretty(&legacy_manifest).unwrap(),
        )
        .unwrap();
        let (legacy_ok, legacy_missing, legacy_corrupt) = verify_version_dir_fast(&ver_dir);
        assert!(
            legacy_ok,
            "legacy manifest without fileSizes must pass fast check: missing={legacy_missing:?}, corrupt={legacy_corrupt:?}"
        );
    }

    #[test]
    fn install_failure_summary_is_concise_and_strips_url_wall() {
        let failures: Vec<ComponentFailureItem> = (0..10)
            .map(|i| ComponentFailureItem {
                file_id: format!("file-{i}"),
                label: format!("Component File #{i}"),
                upstream_url: format!("https://github.com/MaaXYZ/example/releases/download/v1/file-{i}.bin"),
                reason: format!(
                    "[GitHub 直连] 网络请求失败: error sending request for url (https://github.com/MaaXYZ/example/releases/download/v1/file-{i}.bin)"
                ),
            })
            .collect();

        let msg = format_install_failures_summary(&failures);
        assert!(msg.contains("10"), "must include total failure count: {msg}");
        assert!(msg.contains("Component File #0"), "must include 1st failed file: {msg}");
        assert!(msg.contains("Component File #1"), "must include 2nd failed file: {msg}");
        assert!(!msg.contains("Component File #2"), "must NOT list all 10 files: {msg}");
        assert!(!msg.contains("https://"), "must strip raw URL wall: {msg}");
        assert!(msg.chars().count() < 260, "summary must stay concise, got {} chars: {msg}", msg.chars().count());
    }

    #[test]
    fn status_snapshot_reports_manifest_version_for_current_and_older_valid_installs() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path();

        // Helper to seed a synthetic valid version directory with a nonce-suffixed folder name.
        let seed_version = |folder_name: &str, logical_version: &str, ocr_rev: &str, ocr_len_override: Option<usize>| {
            let ver_dir = versions_dir(data_dir).join(folder_name);
            fs::create_dir_all(ver_dir.join("maafw")).unwrap();
            let core_rel = core_maa_lib_rel_path();
            let core_bytes = b"MZfake-maa-framework-binary-payload-9876543210";
            fs::write(ver_dir.join(core_rel), core_bytes).unwrap();

            let mut files = BTreeMap::new();
            let mut file_sizes = BTreeMap::new();
            files.insert(core_rel.to_string(), sha256_bytes(core_bytes));
            file_sizes.insert(core_rel.to_string(), core_bytes.len() as u64);

            for ocr in PINNED_OCR_FILES {
                let dest = ver_dir.join(ocr.relative_dest);
                if let Some(parent) = dest.parent() {
                    fs::create_dir_all(parent).unwrap();
                }
                let payload_len = ocr_len_override.unwrap_or(ocr.size as usize);
                let payload = vec![0x42u8; payload_len];
                fs::write(&dest, &payload).unwrap();
                files.insert(ocr.relative_dest.to_string(), sha256_bytes(&payload));
                file_sizes.insert(ocr.relative_dest.to_string(), payload.len() as u64);
            }

            let manifest = InstalledComponentManifest {
                schema_version: 1,
                component_id: COMPONENT_ID.into(),
                version: logical_version.into(),
                maa_version: MAA_VERSION.into(),
                ocr_revision: ocr_rev.into(),
                platform: current_platform_arch().0.into(),
                arch: current_platform_arch().1.into(),
                installed_at_epoch_ms: 1,
                source_mode: "test".into(),
                files,
                file_sizes,
            };
            fs::write(
                ver_dir.join("installed-manifest.json"),
                serde_json::to_vec_pretty(&manifest).unwrap(),
            )
            .unwrap();
        };

        // 1. Current version installed in nonce-suffixed folder matches target_version cleanly.
        let current_folder = format!("{COMPONENT_VERSION}-1734739200000");
        seed_version(&current_folder, COMPONENT_VERSION, OCR_REVISION, None);
        write_active_pointer(
            data_dir,
            &ActiveComponentPointer {
                schema_version: 1,
                active_version: current_folder.clone(),
                previous_version: None,
                updated_at_epoch_ms: 1,
            },
        )
        .unwrap();

        let current_status = build_status_snapshot(data_dir);
        assert_eq!(current_status.state, ComponentLifecycleState::Installed);
        assert_eq!(
            current_status.installed_version.as_deref(),
            Some(COMPONENT_VERSION)
        );
        assert_eq!(current_status.target_version, COMPONENT_VERSION);
        assert!(current_status.download_total_bytes > 0);

        // 2. Older valid version (different version + different OCR revision/sizes) stays runnable
        //    (Installed, not Missing/NeedsRepair) while exposing installed_version != target_version.
        let older_version = "v6.0.0-ocr-00000000";
        let older_folder = format!("{older_version}-1700000000000");
        seed_version(&older_folder, older_version, "0000000000000000000000000000000000000000", Some(128));
        write_active_pointer(
            data_dir,
            &ActiveComponentPointer {
                schema_version: 1,
                active_version: older_folder,
                previous_version: Some(current_folder),
                updated_at_epoch_ms: 2,
            },
        )
        .unwrap();

        let older_status = build_status_snapshot(data_dir);
        assert_eq!(older_status.state, ComponentLifecycleState::Installed);
        assert_eq!(older_status.installed_version.as_deref(), Some(older_version));
        assert_eq!(older_status.target_version, COMPONENT_VERSION);
        assert_ne!(
            older_status.installed_version.as_deref(),
            Some(older_status.target_version.as_str())
        );
        assert_eq!(older_status.previous_version.as_deref(), Some(COMPONENT_VERSION));
        assert!(older_status.can_rollback);
        assert!(older_status.download_total_bytes > 0);
    }
}
