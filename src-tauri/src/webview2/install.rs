//! WebView2 下载与本地解压
//!
//! 从微软官方 CDN 下载 **Fixed Version Runtime（固定版本运行时）**，
//! 解压到程序目录下的 `cache/webview2_runtime/` 目录，通过环境变量
//! `WEBVIEW2_BROWSER_EXECUTABLE_FOLDER` 指定运行时路径，不影响系统。

use super::detection::{is_webview2_disabled, is_webview2_installed};
use super::dialog::CustomDialog;
use super::LOG_TARGET;
use log::{info, warn};
use mxu_lib::app_lang::{system_app_lang, AppLang};
use mxu_lib::early_log;
use std::io::Read;
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use winsafe::GetSystemDirectory;

/// WebView2 Fixed Version Runtime 版本号及对应的下载 GUID。
/// **三者必须保持一致**——更新版本时需同时更新 `WEBVIEW2_VERSION`、`GUID_X64` 和 `GUID_ARM64`。
/// GUID 可在 https://developer.microsoft.com/en-us/microsoft-edge/webview2/ 页面
/// 从 Fixed Version 的下载链接中获取，
/// 或前往 https://github.com/nicehash/NiceHashQuickMiner/releases 查看
const WEBVIEW2_VERSION: &str = "145.0.3800.65";
/// 对应 WEBVIEW2_VERSION 145.0.3800.65 的 x64 下载 GUID
const GUID_X64: &str = "c411606c-d282-4304-8420-8ae6b1dd3e9a";
/// 对应 WEBVIEW2_VERSION 145.0.3800.65 的 ARM64 下载 GUID
const GUID_ARM64: &str = "2d2cf37b-d24c-4c72-b5bc-e8061e7a7583";

/// 隐藏控制台窗口标志
const CREATE_NO_WINDOW: u32 = 0x08000000;

/// 获取当前架构对应的下载标签和 GUID
fn get_arch_info() -> Result<(&'static str, &'static str), String> {
    match std::env::consts::ARCH {
        "x86_64" => Ok(("x64", GUID_X64)),
        "aarch64" => Ok(("arm64", GUID_ARM64)),
        other => Err(match system_app_lang() {
            AppLang::ZhCn => format!(
                "不支持的 CPU 架构: {}。当前应用仅支持 64 位 Windows（x64、ARM64），请在 64 位系统上运行。",
                other
            ),
            AppLang::ZhTw => format!(
                "不支援的 CPU 架構: {}。目前應用程式僅支援 64 位元 Windows（x64、ARM64），請在 64 位元系統上執行。",
                other
            ),
            AppLang::JaJp => format!(
                "未対応の CPU アーキテクチャです: {}。64 ビット Windows（x64 / ARM64）のみ対応しています。",
                other
            ),
            AppLang::KoKr => format!(
                "지원하지 않는 CPU 아키텍처입니다: {}. 64비트 Windows(x64, ARM64)만 지원합니다.",
                other
            ),
            AppLang::EnUs => format!(
                "Unsupported CPU architecture: {}. Only 64-bit Windows (x64, ARM64) is supported.",
                other
            ),
        }),
    }
}

/// 获取 WebView2 固定版本运行时的目录路径（exe 同级 cache 目录下）
pub fn get_webview2_runtime_dir() -> Result<PathBuf, String> {
    let exe_path = std::env::current_exe().map_err(|e| format!("获取程序路径失败: {}", e))?;
    let exe_dir = exe_path
        .parent()
        .ok_or_else(|| "无法获取程序目录".to_string())?;
    Ok(exe_dir.join("cache").join("webview2_runtime"))
}

/// 验证运行时目录包含关键可执行文件
fn validate_runtime_dir(runtime_dir: &std::path::Path) -> Result<(), String> {
    if !runtime_dir.join("msedgewebview2.exe").exists() {
        return Err(system_app_lang()
            .pick(
                "解压后的 WebView2 运行时目录不完整（未找到 msedgewebview2.exe）。\n请删除 cache/webview2_runtime/ 目录后重启程序重试。",
                "解壓後的 WebView2 執行階段目錄不完整（找不到 msedgewebview2.exe）。\n請刪除 cache/webview2_runtime/ 目錄後重新啟動程式再試。",
                "The extracted WebView2 runtime directory is incomplete (msedgewebview2.exe not found).\nPlease delete cache/webview2_runtime/ and restart the application.",
                "展開された WebView2 ランタイムディレクトリが不完全です（msedgewebview2.exe が見つかりません）。\ncache/webview2_runtime/ を削除してからアプリを再起動してください。",
                "압축 해제된 WebView2 런타임 디렉터리가 불완전합니다(msedgewebview2.exe를 찾을 수 없음).\ncache/webview2_runtime/ 폴더를 삭제한 후 앱을 다시 시작하세요.",
            )
            .to_string());
    }
    Ok(())
}

fn show_download_failed_dialog(error: &str) {
    let lang = system_app_lang();
    let title = lang.pick(
        "WebView2 下载失败",
        "WebView2 下載失敗",
        "WebView2 Download Failed",
        "WebView2 ダウンロード失敗",
        "WebView2 다운로드 실패",
    );
    match get_arch_info() {
        Ok((arch_label, _)) => {
            let cab_name = format!(
                "Microsoft.WebView2.FixedVersionRuntime.{}.{}.cab",
                WEBVIEW2_VERSION, arch_label
            );
            let message = match lang {
                AppLang::ZhCn => format!(
                    "系统 WebView2 不可用，下载独立 WebView2 运行时失败：\r\n\
                     {}\r\n\r\n\
                     【方法一】检查网络连接后重启程序重试\r\n\r\n\
                     【方法二】手动下载 cab 文件并放到程序同目录\r\n\
                     1. 前往 https://aka.ms/webview2installer\r\n\
                        选择 \"Fixed Version\" 下载对应架构（{}）的 cab 文件\r\n\
                     2. 将下载的 cab 文件（文件名类似 {}）\r\n\
                        放到本程序 exe 所在目录下\r\n\
                     3. 重启程序，将自动检测并解压使用\r\n\r\n\
                     【方法三】手动安装系统 WebView2 运行时\r\n\
                     前往 https://aka.ms/webview2installer\r\n\
                     下载 Evergreen Bootstrapper，运行安装后重启电脑即可",
                    error, arch_label, cab_name
                ),
                AppLang::ZhTw => format!(
                    "系統 WebView2 無法使用，下載獨立 WebView2 執行階段失敗：\r\n\
                     {}\r\n\r\n\
                     【方法一】檢查網路連線後重新啟動程式再試\r\n\r\n\
                     【方法二】手動下載 cab 檔案並放到程式同目錄\r\n\
                     1. 前往 https://aka.ms/webview2installer\r\n\
                        選擇 \"Fixed Version\" 下載對應架構（{}）的 cab 檔案\r\n\
                     2. 將下載的 cab 檔案（檔名類似 {}）\r\n\
                        放到本程式 exe 所在目錄下\r\n\
                     3. 重新啟動程式，將自動偵測並解壓使用\r\n\r\n\
                     【方法三】手動安裝系統 WebView2 執行階段\r\n\
                     前往 https://aka.ms/webview2installer\r\n\
                     下載 Evergreen Bootstrapper，執行安裝後重新啟動電腦即可",
                    error, arch_label, cab_name
                ),
                AppLang::JaJp => format!(
                    "システムの WebView2 が利用できず、独立版 WebView2 ランタイムのダウンロードに失敗しました：\r\n\
                     {}\r\n\r\n\
                     【方法 1】ネットワーク接続を確認してアプリを再起動してください\r\n\r\n\
                     【方法 2】cab ファイルを手動ダウンロードしてアプリと同じフォルダに配置\r\n\
                     1. https://aka.ms/webview2installer を開き、\r\n\
                        \"Fixed Version\" から対応アーキテクチャ（{}）の cab をダウンロード\r\n\
                     2. ダウンロードした cab（例: {}）を本アプリの exe と同じフォルダに配置\r\n\
                     3. アプリを再起動すると自動的に展開されます\r\n\r\n\
                     【方法 3】システム WebView2 ランタイムを手動インストール\r\n\
                     https://aka.ms/webview2installer から Evergreen Bootstrapper をダウンロードしてインストールしてください",
                    error, arch_label, cab_name
                ),
                AppLang::KoKr => format!(
                    "시스템 WebView2를 사용할 수 없으며 독립 WebView2 런타임 다운로드에 실패했습니다:\r\n\
                     {}\r\n\r\n\
                     [방법 1] 네트워크 연결을 확인한 뒤 앱을 다시 시작하세요\r\n\r\n\
                     [방법 2] cab 파일을 수동으로 다운로드하여 앱 폴더에 배치\r\n\
                     1. https://aka.ms/webview2installer 에서\r\n\
                        \"Fixed Version\"의 해당 아키텍처({}) cab 파일을 다운로드\r\n\
                     2. 다운로드한 cab 파일(예: {})을 exe 파일과 같은 폴더에 복사\r\n\
                     3. 앱을 다시 시작하면 자동으로 압축 해제됩니다\r\n\r\n\
                     [방법 3] 시스템 WebView2 런타임 수동 설치\r\n\
                     https://aka.ms/webview2installer 에서 Evergreen Bootstrapper를 다운로드하여 설치하세요",
                    error, arch_label, cab_name
                ),
                AppLang::EnUs => format!(
                    "System WebView2 is unavailable and downloading the standalone WebView2 Runtime failed:\r\n\
                     {}\r\n\r\n\
                     [Option 1] Check your network connection and restart the app.\r\n\r\n\
                     [Option 2] Manually place the Fixed Version .cab next to the executable:\r\n\
                     1. Visit https://aka.ms/webview2installer\r\n\
                        and download the Fixed Version .cab for {}\r\n\
                     2. Place the downloaded .cab (e.g. {})\r\n\
                        in the same directory as this executable\r\n\
                     3. Restart the app to extract and use it automatically\r\n\r\n\
                     [Option 3] Install the system WebView2 Runtime:\r\n\
                     Visit https://aka.ms/webview2installer,\r\n\
                     run the Evergreen Bootstrapper, then restart your PC.",
                    error, arch_label, cab_name
                ),
            };
            CustomDialog::show_error(title, &message);
        }
        Err(arch_err) => {
            let message = match lang {
                AppLang::ZhCn => format!(
                    "系统 WebView2 不可用，下载独立 WebView2 运行时失败：\r\n\
                     {}\r\n\r\n\
                     此外，无法判断当前系统架构：{}\r\n\r\n\
                     【手动安装系统 WebView2 运行时】\r\n\
                     前往 https://aka.ms/webview2installer\r\n\
                     下载 Evergreen Bootstrapper，运行安装后重启电脑即可",
                    error, arch_err
                ),
                AppLang::ZhTw => format!(
                    "系統 WebView2 無法使用，下載獨立 WebView2 執行階段失敗：\r\n\
                     {}\r\n\r\n\
                     此外，無法判斷目前系統架構：{}\r\n\r\n\
                     【手動安裝系統 WebView2 執行階段】\r\n\
                     前往 https://aka.ms/webview2installer\r\n\
                     下載 Evergreen Bootstrapper，執行安裝後重新啟動電腦即可",
                    error, arch_err
                ),
                AppLang::JaJp => format!(
                    "システムの WebView2 が利用できず、独立版ランタイムのダウンロードに失敗しました：\r\n\
                     {}\r\n\r\n\
                     システムアーキテクチャの判定にも失敗しました: {}\r\n\r\n\
                     https://aka.ms/webview2installer から Evergreen Bootstrapper を手動インストールしてください。",
                    error, arch_err
                ),
                AppLang::KoKr => format!(
                    "시스템 WebView2를 사용할 수 없으며 독립 런타임 다운로드에 실패했습니다:\r\n\
                     {}\r\n\r\n\
                     시스템 아키텍처 확인 실패: {}\r\n\r\n\
                     https://aka.ms/webview2installer 에서 Evergreen Bootstrapper를 수동 설치하세요.",
                    error, arch_err
                ),
                AppLang::EnUs => format!(
                    "System WebView2 is unavailable and downloading the standalone WebView2 Runtime failed:\r\n\
                     {}\r\n\r\n\
                     Additionally, CPU architecture could not be determined: {}\r\n\r\n\
                     Please visit https://aka.ms/webview2installer and install the Evergreen Bootstrapper.",
                    error, arch_err
                ),
            };
            CustomDialog::show_error(title, &message);
        }
    }
}

/// 递归复制目录内容
fn copy_dir_recursive(src: &std::path::Path, dst: &std::path::Path) -> Result<(), String> {
    std::fs::create_dir_all(dst).map_err(|e| format!("无法创建目录 [{}]: {}", dst.display(), e))?;

    for entry in
        std::fs::read_dir(src).map_err(|e| format!("无法读取目录 [{}]: {}", src.display(), e))?
    {
        let entry = entry.map_err(|e| format!("无法读取目录条目: {}", e))?;
        let src_item = entry.path();
        let dst_item = dst.join(entry.file_name());

        let file_type = entry
            .file_type()
            .map_err(|e| format!("无法获取文件类型: {}", e))?;
        if file_type.is_symlink() {
            // WebView2 cab 中不应包含符号链接，跳过以避免安全风险
            continue;
        }

        if file_type.is_dir() {
            copy_dir_recursive(&src_item, &dst_item)?;
        } else {
            std::fs::copy(&src_item, &dst_item).map_err(|e| {
                format!(
                    "无法复制文件 [{}] -> [{}]: {}",
                    src_item.display(),
                    dst_item.display(),
                    e
                )
            })?;
        }
    }
    Ok(())
}

/// 获取 expand.exe 的完整路径（通过 Windows API 获取系统目录，避免依赖可被篡改的环境变量）
fn get_expand_exe_path() -> Result<std::path::PathBuf, String> {
    let res = GetSystemDirectory();
    if let Ok(path) = res {
        let expand_path = std::path::PathBuf::from(path).join("expand.exe");
        if expand_path.exists() {
            Ok(expand_path)
        } else {
            Err(format!(
                "未找到 expand.exe，请确认系统完整性。\n预期路径: {}",
                expand_path.display()
            ))
        }
    } else {
        Err("GetSystemDirectory 调用失败，无法获取系统目录".to_string())
    }
}

/// 解压 cab 文件到 WebView2 运行时目录
fn extract_cab_to_runtime(
    cab_path: &std::path::Path,
    runtime_dir: &std::path::Path,
) -> Result<(), String> {
    let expand_exe = get_expand_exe_path()?;

    let temp_dir = std::env::temp_dir();
    let extract_temp = temp_dir.join(format!("mxu_webview2_extract_{}", std::process::id()));

    let _ = std::fs::remove_dir_all(&extract_temp);
    std::fs::create_dir_all(&extract_temp).map_err(|e| format!("创建临时目录失败: {}", e))?;

    let result = do_extract(&expand_exe, cab_path, &extract_temp, runtime_dir);

    // 无论成功还是失败，始终尝试清理临时目录
    let _ = std::fs::remove_dir_all(&extract_temp);

    result
}

/// `extract_cab_to_runtime` 的内部实现，拆分出来以便外层统一清理临时目录
fn do_extract(
    expand_exe: &std::path::Path,
    cab_path: &std::path::Path,
    extract_temp: &std::path::Path,
    runtime_dir: &std::path::Path,
) -> Result<(), String> {
    let status = std::process::Command::new(expand_exe)
        .arg(cab_path)
        .arg("-F:*")
        .arg(extract_temp)
        .creation_flags(CREATE_NO_WINDOW)
        .status()
        .map_err(|e| format!("运行 expand.exe 失败: {}", e))?;

    if !status.success() {
        return Err(format!("解压失败，退出码: {}", status.code().unwrap_or(-1)));
    }

    // cab 解压后文件可能在版本子目录中
    let mut source_dir = extract_temp.to_path_buf();
    if let Ok(entries) = std::fs::read_dir(extract_temp) {
        for entry in entries.flatten() {
            if entry.path().is_dir()
                && entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("Microsoft.WebView2")
            {
                source_dir = entry.path();
                break;
            }
        }
    }

    // 准备目标目录：删除前检查是否为符号链接/重解析点（含 junction/mount point），
    // 防止通过构造链接删除任意目录
    if runtime_dir.exists() {
        let meta = std::fs::symlink_metadata(runtime_dir)
            .map_err(|e| format!("读取运行时目录元数据失败: {}", e))?;
        let is_reparse = {
            use std::os::windows::fs::MetadataExt;
            const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
            meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
        };
        if meta.file_type().is_symlink() || is_reparse {
            return Err(format!(
                "运行时目录 [{}] 是符号链接或重解析点，出于安全原因拒绝操作。\n\
                请手动删除该链接后重试。",
                runtime_dir.display()
            ));
        }
        if let Err(e) = std::fs::remove_dir_all(runtime_dir) {
            let msg = if e.kind() == std::io::ErrorKind::PermissionDenied {
                format!(
                    "删除旧的 WebView2 运行时目录失败，可能有正在运行的程序正在使用该目录。\n\n\
                    请关闭所有已运行的本应用实例后重试。\n\n系统错误: {}",
                    e
                )
            } else {
                format!("删除旧的 WebView2 运行时目录失败: {}", e)
            };
            return Err(msg);
        }
    }
    std::fs::create_dir_all(runtime_dir).map_err(|e| {
        if e.kind() == std::io::ErrorKind::PermissionDenied {
            format!(
                "创建运行时目录失败，可能缺少权限或有程序占用该路径。\n\n\
                请关闭所有已运行的本应用实例或以管理员身份重新运行。\n\n系统错误: {}",
                e
            )
        } else {
            format!("创建运行时目录失败: {}", e)
        }
    })?;

    copy_dir_recursive(&source_dir, runtime_dir)?;

    Ok(())
}

/// 检测 exe 同目录下是否存在已下载的 cab 文件，供网络不佳的用户手动放置使用。
/// 优先使用架构匹配的 cab 文件；仅存在不匹配的则弹出警告并返回 None 继续下载。
fn try_extract_local_cab(runtime_dir: &std::path::Path) -> Option<Result<(), String>> {
    let exe_path = match std::env::current_exe() {
        Ok(p) => p,
        Err(e) => {
            warn!(
                "try_extract_local_cab: 获取程序路径失败，跳过本地 cab 检测: {}",
                e
            );
            return None;
        }
    };
    let exe_dir = match exe_path.parent() {
        Some(d) => d,
        None => {
            warn!("try_extract_local_cab: 无法获取程序目录，跳过本地 cab 检测");
            return None;
        }
    };
    let (expected_arch, _) = match get_arch_info() {
        Ok(info) => info,
        Err(e) => {
            warn!(
                "try_extract_local_cab: 获取架构信息失败，跳过本地 cab 检测: {}",
                e
            );
            return None;
        }
    };

    // 收集所有 cab 文件，区分架构匹配与不匹配
    let mut matched: Option<std::path::PathBuf> = None;
    let mut mismatched_arch: Option<String> = None;

    match std::fs::read_dir(exe_dir) {
        Ok(entries) => {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let name_str = name.to_string_lossy();
                if name_str.starts_with("Microsoft.WebView2.FixedVersionRuntime.")
                    && name_str.ends_with(".cab")
                {
                    let cab_arch = name_str
                        .trim_end_matches(".cab")
                        .rsplit('.')
                        .next()
                        .unwrap_or("");
                    if cab_arch.eq_ignore_ascii_case(expected_arch) {
                        matched = Some(entry.path());
                        break;
                    } else {
                        mismatched_arch = Some(cab_arch.to_string());
                    }
                }
            }
        }
        Err(e) => {
            warn!(
                "try_extract_local_cab: 读取程序目录失败，跳过本地 cab 检测: {}",
                e
            );
            return None;
        }
    }

    // 优先使用架构匹配的 cab
    // 注意：整个操作（解压 + 删除）统一处理 IO 错误，
    // 如果在操作过程中文件被外部删除/修改（TOCTOU），视为 cab 不可用并回退到在线下载
    if let Some(cab_path) = matched {
        info!("检测到本地 WebView2 cab 文件: {}", cab_path.display());
        let lang = system_app_lang();
        let progress_dialog = CustomDialog::new_progress(
            lang.pick(
                "正在解压 WebView2",
                "正在解壓 WebView2",
                "Extracting WebView2",
                "WebView2 を展開中",
                "WebView2 압축 해제 중",
            ),
            lang.pick(
                "检测到本地 WebView2 运行时 cab 文件，正在解压...",
                "偵測到本機 WebView2 執行階段 cab 檔案，正在解壓...",
                "Local WebView2 runtime .cab detected, extracting...",
                "ローカルの WebView2 cab ファイルを検出しました。展開しています...",
                "로컬 WebView2 런타임 cab 파일을 감지했습니다. 압축 해제 중...",
            ),
        );

        let result = extract_cab_to_runtime(&cab_path, runtime_dir);

        if let Some(pw) = progress_dialog {
            pw.close();
        }

        match result {
            Ok(()) => {
                info!("本地 WebView2 cab 解压成功");
                let _ = std::fs::remove_file(&cab_path);
                return Some(Ok(()));
            }
            Err(e) => {
                // 本地 cab 解压失败（可能文件损坏或被移除），删除并回退到在线下载
                warn!("本地 WebView2 cab 解压失败，将回退到在线下载: {}", e);
                let _ = std::fs::remove_file(&cab_path);
                return None;
            }
        }
    }

    // 仅存在不匹配的 cab，弹窗提示
    if let Some(cab_arch) = mismatched_arch {
        let lang = system_app_lang();
        let title = lang.pick(
            "WebView2 架构不匹配",
            "WebView2 架構不符",
            "WebView2 Architecture Mismatch",
            "WebView2 アーキテクチャ不一致",
            "WebView2 아키텍처 불일치",
        );
        let msg = match lang {
            AppLang::ZhCn => format!(
                "检测到本地 WebView2 运行时 cab 文件，但架构不匹配：\r\n\
                 文件架构: {}\r\n\
                 系统架构: {}\r\n\r\n\
                 将忽略该文件并尝试在线下载正确版本。",
                cab_arch, expected_arch
            ),
            AppLang::ZhTw => format!(
                "偵測到本機 WebView2 執行階段 cab 檔案，但架構不符：\r\n\
                 檔案架構: {}\r\n\
                 系統架構: {}\r\n\r\n\
                 將忽略該檔案並嘗試線上線下載正確版本。",
                cab_arch, expected_arch
            ),
            AppLang::JaJp => format!(
                "ローカルの WebView2 cab ファイルを検出しましたが、アーキテクチャが一致しません：\r\n\
                 ファイル: {}\r\n\
                 システム: {}\r\n\r\n\
                 このファイルを無視して正しいバージョンのダウンロードを試みます。",
                cab_arch, expected_arch
            ),
            AppLang::KoKr => format!(
                "로컬 WebView2 cab 파일을 감지했으나 아키텍처가 일치하지 않습니다:\r\n\
                 파일 아키텍처: {}\r\n\
                 시스템 아키텍처: {}\r\n\r\n\
                 이 파일을 무시하고 올바른 버전을 온라인으로 다운로드합니다.",
                cab_arch, expected_arch
            ),
            AppLang::EnUs => format!(
                "A local WebView2 runtime .cab was found, but its architecture does not match:\r\n\
                 File architecture: {}\r\n\
                 System architecture: {}\r\n\r\n\
                 This file will be ignored and the matching runtime will be downloaded instead.",
                cab_arch, expected_arch
            ),
        };
        CustomDialog::show_error(title, &msg);
    }

    None
}

/// 下载或解压 WebView2 Fixed Version Runtime 到本地
pub fn download_and_extract() -> Result<(), String> {
    let (arch_label, guid) = get_arch_info()?;
    let cab_name = format!(
        "Microsoft.WebView2.FixedVersionRuntime.{}.{}.cab",
        WEBVIEW2_VERSION, arch_label
    );
    let download_url = format!(
        "https://msedge.sf.dl.delivery.mp.microsoft.com/filestreamingservice/files/{}/{}",
        guid, cab_name
    );

    let runtime_dir = get_webview2_runtime_dir()?;

    // 优先检测 exe 同目录下是否存在已下载的 cab 文件
    if let Some(result) = try_extract_local_cab(&runtime_dir) {
        if result.is_ok() {
            info!("已从本地 cab 安装 WebView2 固定版本运行时");
            validate_runtime_dir(&runtime_dir)?;
            std::env::set_var("WEBVIEW2_BROWSER_EXECUTABLE_FOLDER", &runtime_dir);
        }
        return result;
    }

    info!(
        "本地 cab 不可用，开始从 CDN 下载 WebView2: {}",
        download_url
    );
    let lang = system_app_lang();
    let progress_dialog = CustomDialog::new_progress(
        lang.pick(
            "正在下载 WebView2",
            "正在下載 WebView2",
            "Downloading WebView2",
            "WebView2 をダウンロード中",
            "WebView2 다운로드 중",
        ),
        lang.pick(
            "系统 WebView2 不可用，正在下载独立 WebView2...",
            "系統 WebView2 無法使用，正在下載獨立 WebView2...",
            "System WebView2 is unavailable. Downloading standalone WebView2...",
            "システム WebView2 が利用できないため、独立版をダウンロードしています...",
            "시스템 WebView2를 사용할 수 없어 독립 WebView2를 다운로드하는 중...",
        ),
    );

    let temp_dir = std::env::temp_dir();
    let cab_path = temp_dir.join(format!("{}_{}", std::process::id(), &cab_name));

    // 下载 cab 文件（流式写入磁盘）
    let download_result = (|| -> Result<(), String> {
        let client = reqwest::blocking::Client::builder()
            .danger_accept_invalid_certs(false)
            .tls_built_in_root_certs(true)
            .connect_timeout(std::time::Duration::from_secs(30))
            .timeout(std::time::Duration::from_secs(600))
            .build()
            .map_err(|e| format!("创建 HTTP 客户端失败: {}", e))?;

        let response = client
            .get(&download_url)
            .send()
            .map_err(|e| format!("网络请求失败: {}", e))?;

        if !response.status().is_success() {
            return Err(format!("服务器返回错误: {}", response.status()));
        }

        let total_size = response.content_length().unwrap_or(0);
        let mut downloaded: u64 = 0;
        let mut reader = std::io::BufReader::with_capacity(256 * 1024, response);
        let mut file =
            std::fs::File::create(&cab_path).map_err(|e| format!("创建下载文件失败: {}", e))?;
        let mut chunk = [0u8; 256 * 1024];
        let mut last_ui_update = std::time::Instant::now();

        loop {
            let bytes_read = reader
                .read(&mut chunk)
                .map_err(|e| format!("读取下载内容失败: {}", e))?;

            if bytes_read == 0 {
                break;
            }

            std::io::Write::write_all(&mut file, &chunk[..bytes_read])
                .map_err(|e| format!("写入文件失败: {}", e))?;
            downloaded += bytes_read as u64;

            // 节流 UI 更新，避免 run_ui_thread 跨线程同步调用阻塞下载
            if last_ui_update.elapsed() >= std::time::Duration::from_millis(200) {
                last_ui_update = std::time::Instant::now();
                if let Some(ref pw) = progress_dialog {
                    let prefix = lang.pick(
                        "正在下载独立 WebView2...",
                        "正在下載獨立 WebView2...",
                        "Downloading standalone WebView2...",
                        "独立版 WebView2 をダウンロード中...",
                        "독립 WebView2 다운로드 중...",
                    );
                    if total_size > 0 {
                        let percent = ((downloaded as f64 / total_size as f64) * 100.0) as u32;
                        pw.set_progress(percent);
                        pw.set_status(format!(
                            "{} {:.1} MB / {:.1} MB",
                            prefix,
                            downloaded as f64 / 1024.0 / 1024.0,
                            total_size as f64 / 1024.0 / 1024.0
                        ));
                    } else {
                        pw.set_status(format!(
                            "{} {:.1} MB",
                            prefix,
                            downloaded as f64 / 1024.0 / 1024.0
                        ));
                    }
                }
            }
        }

        std::io::Write::flush(&mut file).map_err(|e| format!("刷新文件缓冲失败: {}", e))?;

        Ok(())
    })();

    let download_err = download_result.err();
    if let Some(ref e) = download_err {
        if let Some(pw) = progress_dialog {
            pw.close();
        }
        let _ = std::fs::remove_file(&cab_path);
        return Err(e.clone());
    }

    // 更新进度：解压中
    if let Some(ref pw) = progress_dialog {
        pw.set_progress(100);
        pw.set_status(
            lang.pick(
                "正在解压...",
                "正在解壓...",
                "Extracting...",
                "展開中...",
                "압축 해제 중...",
            )
            .to_string(),
        );
    }

    // 解压 cab 文件
    let extract_result = extract_cab_to_runtime(&cab_path, &runtime_dir);

    if let Some(pw) = progress_dialog {
        pw.close();
    }

    // 清理下载的 cab 文件
    let _ = std::fs::remove_file(&cab_path);

    extract_result?;

    // 校验运行时目录完整性
    validate_runtime_dir(&runtime_dir)?;

    // 设置环境变量供当前进程使用
    info!(
        "已从 CDN 下载并安装 WebView2 固定版本运行时: {}",
        runtime_dir.display()
    );
    std::env::set_var("WEBVIEW2_BROWSER_EXECUTABLE_FOLDER", &runtime_dir);

    Ok(())
}

/// 确保 WebView2 可用：优先使用系统安装，不可用时自动下载独立运行时
pub fn ensure_webview2() -> bool {
    // 检测 WebView2 是否被禁用，弹窗提示后继续走独立运行时流程
    if let Some(reason) = is_webview2_disabled() {
        early_log::warn(LOG_TARGET, &format!("系统 WebView2 已被禁用: {}", reason));
        let lang = system_app_lang();
        let title = lang.pick(
            "系统 WebView2 已被禁用",
            "系統 WebView2 已被停用",
            "System WebView2 Is Disabled",
            "システム WebView2 が無効化されています",
            "시스템 WebView2가 비활성화됨",
        );
        let body = match lang {
            AppLang::ZhCn => format!(
                "检测到系统 WebView2 已被禁用：\r\n{}\r\n\r\n\
                 【什么是 WebView2？】\r\n\
                 WebView2 是微软提供的网页渲染组件，本程序依赖它来显示界面。\r\n\r\n\
                 【如何解决？】\r\n\
                 方法一：如果使用了 Edge Blocker 等工具，请解除禁用或删除注册表中的 IFEO 拦截项。\r\n\
                 方法二：修改组策略（gpedit.msc > 计算机配置 > 管理模板 > Microsoft Edge WebView2）。\r\n\r\n\
                 点击确定后将尝试下载独立 WebView2 运行时以继续运行。\r\n\
                 若想恢复使用系统 WebView2，请删除 exe 目录下的 cache/webview2_runtime 文件夹。",
                reason
            ),
            AppLang::ZhTw => format!(
                "偵測到系統 WebView2 已被停用：\r\n{}\r\n\r\n\
                 【什麼是 WebView2？】\r\n\
                 WebView2 是微軟提供的網頁渲染元件，本程式需要它來顯示介面。\r\n\r\n\
                 【如何解決？】\r\n\
                 方法一：若曾使用 Edge Blocker 等工具，請解除封鎖或刪除登錄檔中的 IFEO 攔截項。\r\n\
                 方法二：修改群組原則（gpedit.msc > 電腦設定 > 系統管理範本 > Microsoft Edge WebView2）。\r\n\r\n\
                 按一下「確定」後將嘗試下載獨立 WebView2 執行階段以繼續執行。\r\n\
                 若想恢復使用系統 WebView2，請刪除 exe 目錄下的 cache/webview2_runtime 資料夾。",
                reason
            ),
            AppLang::JaJp => format!(
                "システムの WebView2 が無効化されています：\r\n{}\r\n\r\n\
                 WebView2 は Microsoft が提供する画面描画コンポーネントで、本アプリの動作に必要です。\r\n\
                 Edge Blocker 等のツールやグループポリシーで無効化されている場合は解除してください。\r\n\r\n\
                 OK を押すと独立版 WebView2 ランタイムのダウンロードを試みます。\r\n\
                 システム WebView2 に戻す場合は cache/webview2_runtime フォルダを削除してください。",
                reason
            ),
            AppLang::KoKr => format!(
                "시스템 WebView2가 비활성화되어 있습니다:\r\n{}\r\n\r\n\
                 WebView2는 이 앱의 UI 표시에 필요한 Microsoft 렌더링 구성 요소입니다.\r\n\
                 Edge Blocker 또는 그룹 정책으로 차단된 경우 차단을 해제해 주세요.\r\n\r\n\
                 확인을 누르면 독립 WebView2 런타임 다운로드를 시도합니다.\r\n\
                 시스템 WebView2로 복원하려면 cache/webview2_runtime 폴더를 삭제하세요.",
                reason
            ),
            AppLang::EnUs => format!(
                "System WebView2 is currently disabled:\r\n{}\r\n\r\n\
                 WebView2 is Microsoft's web rendering runtime required to display the app UI.\r\n\
                 If you used a blocker tool (such as Edge Blocker) or Group Policy, please unblock it.\r\n\r\n\
                 Click OK to download a standalone WebView2 Runtime to continue.\r\n\
                 To switch back to system WebView2 later, delete the cache/webview2_runtime folder.",
                reason
            ),
        };
        CustomDialog::show_error(title, &body);
    } else if is_webview2_installed() {
        // 系统 WebView2 可用且未被禁用，直接使用
        early_log::info(LOG_TARGET, "使用系统 WebView2");
        return true;
    }

    // 系统不可用或被禁用，下载独立 WebView2 运行时
    early_log::info(LOG_TARGET, "系统 WebView2 不可用，尝试下载独立运行时");
    match download_and_extract() {
        Ok(()) => {
            early_log::info(LOG_TARGET, "独立 WebView2 运行时已就绪");
            true
        }
        Err(e) => {
            early_log::warn(LOG_TARGET, &format!("独立 WebView2 运行时下载失败: {}", e));
            show_download_failed_dialog(&e);
            false
        }
    }
}
