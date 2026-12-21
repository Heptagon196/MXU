//! Shared pinned-artifact HTTP downloader with strict HTTP 206 / Content-Range validation,
//! zero-credential public requests, HTML error-page rejection, full SHA-256 verification,
//! disk-space estimation, and atomic file publication.

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

pub const DEFAULT_CONNECT_TIMEOUT_SECS: u64 = 20;
pub const DEFAULT_STALL_TIMEOUT_SECS: u64 = 45;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PartialDownloadMeta {
    pub pinned_url: String,
    pub sha256: String,
    pub expected_size: u64,
    #[serde(default)]
    pub etag: Option<String>,
    #[serde(default)]
    pub last_modified: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ContentRange {
    pub start: u64,
    pub end: u64,
    pub total: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ResumeDecision {
    /// HTTP 206 with verified Content-Range start == resume_offset and matching total/identity.
    Append,
    /// Server ignored Range (e.g. returned HTTP 200 full entity). Must truncate .part to 0 and
    /// write from scratch; NEVER append to existing partial bytes.
    RestartFromZero { reason: String },
    /// Protocol or integrity mismatch; abort without corrupting partial file.
    Reject(String),
}

#[derive(Clone, Debug)]
pub struct DownloadProgress {
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub speed_bytes_per_sec: u64,
    pub resumed: bool,
}

#[derive(Clone, Debug)]
pub struct DownloadOutcome {
    pub downloaded_bytes: u64,
    pub sha256: String,
    pub resumed: bool,
    pub restarted_from_zero: bool,
}

#[derive(Clone, Debug)]
pub struct PinnedDownloadOptions {
    pub connect_timeout_secs: u64,
    pub stall_timeout_secs: u64,
    /// When true and a Range request receives HTTP 200, reject instead of restarting from 0.
    /// In either mode, appending to an existing partial file on HTTP 200 is strictly forbidden.
    pub reject_200_on_resume: bool,
}

impl Default for PinnedDownloadOptions {
    fn default() -> Self {
        Self {
            connect_timeout_secs: DEFAULT_CONNECT_TIMEOUT_SECS,
            stall_timeout_secs: DEFAULT_STALL_TIMEOUT_SECS,
            reject_200_on_resume: false,
        }
    }
}

/// Build an HTTP client strictly for public artifact downloads.
/// Never attaches Authorization headers, cookies, or private proxy credentials.
pub fn build_public_http_client(timeout_secs: Option<u64>) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(DEFAULT_CONNECT_TIMEOUT_SECS))
        .user_agent(crate::commands::utils::build_user_agent())
        .redirect(reqwest::redirect::Policy::limited(8));
    if let Some(secs) = timeout_secs {
        builder = builder.timeout(Duration::from_secs(secs));
    }
    builder
        .build()
        .map_err(|e| {
            format!(
                "{}: {e}",
                crate::app_lang::tr(
                    "初始化公开下载客户端失败",
                    "初始化公開下載用戶端失敗",
                    "Failed to initialize public download client",
                    "公開ダウンロードクライアントの初期化に失敗しました",
                    "공개 다운로드 클라이언트 초기화 실패",
                )
            )
        })
}

pub fn looks_like_html_error(content_type: Option<&str>, first_chunk: &[u8]) -> bool {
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

/// Parse HTTP `Content-Range` header of the form `bytes START-END/TOTAL` or `bytes START-END/*`.
pub fn parse_content_range(header_val: &str) -> Option<ContentRange> {
    let rest = header_val.trim().strip_prefix("bytes ")?;
    let (range_part, total_part) = rest.split_once('/')?;
    let (start_str, end_str) = range_part.split_once('-')?;
    let start = start_str.trim().parse::<u64>().ok()?;
    let end = end_str.trim().parse::<u64>().ok()?;
    if end < start {
        return None;
    }
    let total = if total_part.trim() == "*" {
        None
    } else {
        Some(total_part.trim().parse::<u64>().ok()?)
    };
    if let Some(t) = total {
        if end >= t {
            return None;
        }
    }
    Some(ContentRange { start, end, total })
}

/// Evaluate how to handle an HTTP response when `resume_offset` bytes are already on disk.
/// Guarantees that HTTP 200 can NEVER result in `ResumeDecision::Append`.
pub fn evaluate_resume_response(
    resume_offset: u64,
    expected_size: u64,
    status: reqwest::StatusCode,
    content_range_header: Option<&str>,
    content_length: Option<u64>,
    saved_etag: Option<&str>,
    resp_etag: Option<&str>,
    saved_lm: Option<&str>,
    resp_lm: Option<&str>,
    reject_200_on_resume: bool,
) -> ResumeDecision {
    if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
        return ResumeDecision::Reject(
            crate::app_lang::tr(
                "服务器返回 HTTP 416，续传偏移超出范围",
                "伺服器回傳 HTTP 416，續傳位移超出範圍",
                "Server returned HTTP 416: resume offset out of range",
                "サーバーが HTTP 416 を返しました。再開オフセットが範囲外です",
                "서버가 HTTP 416을 반환했습니다. 이어받기 오프셋이 범위를 벗어났습니다",
            )
            .to_string(),
        );
    }

    if resume_offset == 0 {
        if status == reqwest::StatusCode::OK || status == reqwest::StatusCode::PARTIAL_CONTENT {
            if let Some(cl) = content_length {
                if status == reqwest::StatusCode::OK && cl != expected_size {
                    return ResumeDecision::Reject(match crate::app_lang::current_app_lang() {
                        crate::app_lang::AppLang::ZhCn => {
                            format!("远端文件总长度不匹配: 期望 {expected_size} 字节，实际 {cl} 字节")
                        }
                        crate::app_lang::AppLang::ZhTw => {
                            format!("遠端檔案總長度不符: 預期 {expected_size} 位元組，實際 {cl} 位元組")
                        }
                        crate::app_lang::AppLang::EnUs => format!(
                            "Remote file total length mismatch: expected {expected_size} bytes, got {cl} bytes"
                        ),
                        crate::app_lang::AppLang::JaJp => format!(
                            "リモートファイルの総サイズが一致しません: 期待値 {expected_size} バイト、実際 {cl} バイト"
                        ),
                        crate::app_lang::AppLang::KoKr => format!(
                            "원격 파일 전체 크기 불일치: 예상 {expected_size}바이트, 실제 {cl}바이트"
                        ),
                    });
                }
            }
            return ResumeDecision::RestartFromZero {
                reason: "fresh_download".to_string(),
            };
        }
        return ResumeDecision::Reject(format!(
            "{}: {}",
            crate::app_lang::tr(
                "HTTP 状态异常",
                "HTTP 狀態異常",
                "Unexpected HTTP status",
                "HTTP ステータス異常",
                "비정상적인 HTTP 상태",
            ),
            status.as_u16()
        ));
    }

    // Resuming an existing partial download (resume_offset > 0)
    if status == reqwest::StatusCode::OK {
        if reject_200_on_resume {
            return ResumeDecision::Reject(
                crate::app_lang::tr(
                    "续传请求收到 HTTP 200 整文件而非 HTTP 206 分段，已禁止追加",
                    "續傳請求收到 HTTP 200 完整檔案而非 HTTP 206 分段，已禁止附加",
                    "Resume request received full HTTP 200 body instead of HTTP 206 partial content; appending refused",
                    "再開リクエストに対して HTTP 206 ではなく HTTP 200 全体が返されたため、追記を拒否しました",
                    "이어받기 요청에 HTTP 206 분할 응답 대신 HTTP 200 전체 응답이 반환되어 추가를 거부했습니다",
                )
                .to_string(),
            );
        }
        if let Some(cl) = content_length {
            if cl != expected_size {
                return ResumeDecision::Reject(match crate::app_lang::current_app_lang() {
                    crate::app_lang::AppLang::ZhCn => {
                        format!("HTTP 200 整文件长度不匹配: 期望 {expected_size} 字节，实际 {cl} 字节")
                    }
                    crate::app_lang::AppLang::ZhTw => {
                        format!("HTTP 200 完整檔案長度不符: 預期 {expected_size} 位元組，實際 {cl} 位元組")
                    }
                    crate::app_lang::AppLang::EnUs => format!(
                        "HTTP 200 full body length mismatch: expected {expected_size} bytes, got {cl} bytes"
                    ),
                    crate::app_lang::AppLang::JaJp => format!(
                        "HTTP 200 全体ファイル長が一致しません: 期待値 {expected_size} バイト、実際 {cl} バイト"
                    ),
                    crate::app_lang::AppLang::KoKr => format!(
                        "HTTP 200 전체 파일 크기 불일치: 예상 {expected_size}바이트, 실제 {cl}바이트"
                    ),
                });
            }
        }
        return ResumeDecision::RestartFromZero {
            reason: "http_200_full_body_forbid_append".to_string(),
        };
    }

    if status != reqwest::StatusCode::PARTIAL_CONTENT {
        return ResumeDecision::Reject(format!(
            "{}: {}",
            crate::app_lang::tr(
                "HTTP 状态异常",
                "HTTP 狀態異常",
                "Unexpected HTTP status",
                "HTTP ステータス異常",
                "비정상적인 HTTP 상태",
            ),
            status.as_u16()
        ));
    }

    let Some(cr_raw) = content_range_header else {
        return ResumeDecision::Reject(
            crate::app_lang::tr(
                "HTTP 206 缺少 Content-Range 响应头，禁止追加",
                "HTTP 206 缺少 Content-Range 回應標頭，禁止附加",
                "HTTP 206 response is missing the Content-Range header; appending refused",
                "HTTP 206 レスポンスに Content-Range ヘッダーがないため、追記を拒否しました",
                "HTTP 206 응답에 Content-Range 헤더가 없어 추가를 거부했습니다",
            )
            .to_string(),
        );
    };
    let Some(cr) = parse_content_range(cr_raw) else {
        return ResumeDecision::Reject(format!(
            "{}: {cr_raw}",
            crate::app_lang::tr(
                "HTTP 206 Content-Range 格式非法",
                "HTTP 206 Content-Range 格式無效",
                "Invalid HTTP 206 Content-Range format",
                "HTTP 206 Content-Range の形式が無効です",
                "잘못된 HTTP 206 Content-Range 형식",
            )
        ));
    };

    if cr.start != resume_offset {
        return ResumeDecision::Reject(match crate::app_lang::current_app_lang() {
            crate::app_lang::AppLang::ZhCn => format!(
                "HTTP 206 Content-Range 起始偏移不匹配: 期望 {resume_offset}，实际 {}",
                cr.start
            ),
            crate::app_lang::AppLang::ZhTw => format!(
                "HTTP 206 Content-Range 起始位移不符: 預期 {resume_offset}，實際 {}",
                cr.start
            ),
            crate::app_lang::AppLang::EnUs => format!(
                "HTTP 206 Content-Range start offset mismatch: expected {resume_offset}, got {}",
                cr.start
            ),
            crate::app_lang::AppLang::JaJp => format!(
                "HTTP 206 Content-Range の開始オフセットが一致しません: 期待値 {resume_offset}、実際 {}",
                cr.start
            ),
            crate::app_lang::AppLang::KoKr => format!(
                "HTTP 206 Content-Range 시작 오프셋 불일치: 예상 {resume_offset}, 실제 {}",
                cr.start
            ),
        });
    }
    if let Some(total) = cr.total {
        if total != expected_size {
            return ResumeDecision::Reject(match crate::app_lang::current_app_lang() {
                crate::app_lang::AppLang::ZhCn => {
                    format!("HTTP 206 Content-Range 总长度不匹配: 期望 {expected_size}，实际 {total}")
                }
                crate::app_lang::AppLang::ZhTw => {
                    format!("HTTP 206 Content-Range 總長度不符: 預期 {expected_size}，實際 {total}")
                }
                crate::app_lang::AppLang::EnUs => format!(
                    "HTTP 206 Content-Range total length mismatch: expected {expected_size}, got {total}"
                ),
                crate::app_lang::AppLang::JaJp => format!(
                    "HTTP 206 Content-Range の総サイズが一致しません: 期待値 {expected_size}、実際 {total}"
                ),
                crate::app_lang::AppLang::KoKr => format!(
                    "HTTP 206 Content-Range 전체 크기 불일치: 예상 {expected_size}, 실제 {total}"
                ),
            });
        }
    }
    if let (Some(a), Some(b)) = (saved_etag, resp_etag) {
        if a != b {
            return ResumeDecision::Reject(
                crate::app_lang::tr(
                    "远端文件 ETag 已变化，无法安全续传，请重新下载",
                    "遠端檔案 ETag 已變更，無法安全續傳，請重新下載",
                    "Remote file ETag has changed; cannot resume safely, please download again",
                    "リモートファイルの ETag が変更されたため安全に再開できません。再ダウンロードしてください",
                    "원격 파일의 ETag가 변경되어 안전하게 이어받을 수 없습니다. 다시 다운로드해 주세요",
                )
                .to_string(),
            );
        }
    }
    if let (Some(a), Some(b)) = (saved_lm, resp_lm) {
        if a != b {
            return ResumeDecision::Reject(
                crate::app_lang::tr(
                    "远端文件 Last-Modified 已变化，无法安全续传，请重新下载",
                    "遠端檔案 Last-Modified 已變更，無法安全續傳，請重新下載",
                    "Remote file Last-Modified has changed; cannot resume safely, please download again",
                    "リモートファイルの Last-Modified が変更されたため安全に再開できません。再ダウンロードしてください",
                    "원격 파일의 Last-Modified가 변경되어 안전하게 이어받을 수 없습니다. 다시 다운로드해 주세요",
                )
                .to_string(),
            );
        }
    }

    ResumeDecision::Append
}

pub fn sha256_bytes(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

pub fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|e| {
        format!(
            "{} {}: {e}",
            crate::app_lang::tr(
                "打开文件失败",
                "開啟檔案失敗",
                "Failed to open file",
                "ファイルを開けませんでした",
                "파일 열기 실패",
            ),
            path.display()
        )
    })?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 128 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|e| {
            format!(
                "{} {}: {e}",
                crate::app_lang::tr(
                    "读取文件校验失败",
                    "讀取檔案校驗失敗",
                    "Failed to read file for verification",
                    "検証用ファイルの読み込みに失敗しました",
                    "검증용 파일 읽기 실패",
                ),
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

/// Best-effort available disk space in bytes for the filesystem hosting `path`.
pub fn available_disk_space_bytes(path: &Path) -> Option<u64> {
    #[cfg(unix)]
    {
        use std::ffi::CString;
        let probe = existing_ancestor(path)?;
        let cpath = CString::new(probe.to_string_lossy().as_bytes()).ok()?;
        let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
        let rc = unsafe { libc::statvfs(cpath.as_ptr(), &mut stat) };
        if rc == 0 {
            return Some((stat.f_bavail as u64).saturating_mul(stat.f_frsize as u64));
        }
        None
    }
    #[cfg(not(unix))]
    {
        let probe = existing_ancestor(path)?;
        let canonical = fs::canonicalize(&probe).unwrap_or(probe);
        let norm_probe = normalize_path_for_mount_match(&canonical);
        let disks = sysinfo::Disks::new_with_refreshed_list();
        let mut best: Option<(usize, u64)> = None;
        for disk in disks.list() {
            let mount_norm = normalize_path_for_mount_match(disk.mount_point());
            if norm_probe.starts_with(&mount_norm) {
                let score = mount_norm.len();
                if best.is_none_or(|(prev, _)| score > prev) {
                    best = Some((score, disk.available_space()));
                }
            }
        }
        best.map(|(_, avail)| avail)
    }
}

fn existing_ancestor(path: &Path) -> Option<PathBuf> {
    let mut cur = path.to_path_buf();
    loop {
        if cur.exists() {
            return Some(cur);
        }
        if !cur.pop() {
            return None;
        }
    }
}

#[cfg(not(unix))]
fn normalize_path_for_mount_match(path: &Path) -> String {
    let s = path.to_string_lossy();
    let stripped = s.strip_prefix(r"\\?\").unwrap_or(&s);
    stripped.replace('/', "\\").to_ascii_lowercase()
}

/// Atomically publish `staging_path` to `final_path`.
/// If `final_path` already exists, backs it up temporarily so any publish failure restores the
/// previous known-good version.
pub fn atomic_publish_file(staging_path: &Path, final_path: &Path) -> Result<(), String> {
    if !staging_path.is_file() {
        return Err(format!(
            "{}: {}",
            crate::app_lang::tr(
                "待发布临时文件不存在",
                "待發佈暫存檔不存在",
                "Staging file to publish does not exist",
                "公開予定の一時ファイルが存在しません",
                "게시할 임시 파일이 존재하지 않습니다",
            ),
            staging_path.display()
        ));
    }
    if let Some(parent) = final_path.parent() {
        fs::create_dir_all(parent).map_err(|e| {
            format!(
                "{}: {e}",
                crate::app_lang::tr(
                    "创建目标目录失败",
                    "建立目標目錄失敗",
                    "Failed to create target directory",
                    "出力先ディレクトリの作成に失敗しました",
                    "대상 디렉터리 생성 실패",
                )
            )
        })?;
    }

    let backup_path = final_path.with_extension("prev.bak");
    let had_existing = final_path.exists();
    if had_existing {
        let _ = fs::remove_file(&backup_path);
        fs::rename(final_path, &backup_path).map_err(|e| {
            format!(
                "{}: {e}",
                crate::app_lang::tr(
                    "备份旧版本文件失败",
                    "備份舊版本檔案失敗",
                    "Failed to back up previous file version",
                    "旧バージョンファイルのバックアップに失敗しました",
                    "이전 버전 파일 백업 실패",
                )
            )
        })?;
    }

    match fs::rename(staging_path, final_path) {
        Ok(()) => {
            if had_existing {
                let _ = fs::remove_file(&backup_path);
            }
            Ok(())
        }
        Err(rename_err) => {
            // Cross-device fallback (copy to sibling tmp, then rename)
            let sibling_tmp = final_path.with_extension("publish.tmp");
            let copy_res = fs::copy(staging_path, &sibling_tmp)
                .and_then(|_| fs::rename(&sibling_tmp, final_path));
            match copy_res {
                Ok(()) => {
                    let _ = fs::remove_file(staging_path);
                    if had_existing {
                        let _ = fs::remove_file(&backup_path);
                    }
                    Ok(())
                }
                Err(copy_err) => {
                    let _ = fs::remove_file(&sibling_tmp);
                    if had_existing && backup_path.exists() {
                        let _ = fs::rename(&backup_path, final_path);
                    }
                    Err(format!(
                        "{}: rename={rename_err}; fallback={copy_err}",
                        crate::app_lang::tr(
                            "原子发布文件失败",
                            "原子發佈檔案失敗",
                            "Failed to atomically publish file",
                            "ファイルのアトミック公開に失敗しました",
                            "파일 원자적 게시 실패",
                        )
                    ))
                }
            }
        }
    }
}

/// Download a pinned file from `pinned_url` to `part_path` with resume support, strict 206 /
/// Content-Range validation, HTML rejection, full SHA-256 verification, and cooperative cancel.
/// On completion, `part_path` holds the verified file ready for trial-load & atomic publish.
#[allow(clippy::too_many_arguments)]
pub async fn download_pinned_file<F>(
    client: &reqwest::Client,
    pinned_url: &str,
    expected_size: u64,
    expected_sha256: &str,
    part_path: &Path,
    meta_path: &Path,
    cancel_flag: &AtomicBool,
    options: &PinnedDownloadOptions,
    mut on_progress: F,
) -> Result<DownloadOutcome, String>
where
    F: FnMut(DownloadProgress),
{
    if let Some(parent) = part_path.parent() {
        fs::create_dir_all(parent).map_err(|e| {
            format!(
                "{}: {e}",
                crate::app_lang::tr(
                    "创建下载缓存目录失败",
                    "建立下載快取目錄失敗",
                    "Failed to create download cache directory",
                    "ダウンロードキャッシュディレクトリの作成に失敗しました",
                    "다운로드 캐시 디렉터리 생성 실패",
                )
            )
        })?;
    }

    let saved_meta = fs::read_to_string(meta_path)
        .ok()
        .and_then(|s| serde_json::from_str::<PartialDownloadMeta>(&s).ok());

    let mut resume_offset = 0u64;
    if let (Some(meta), Ok(part_meta)) = (saved_meta.as_ref(), fs::metadata(part_path)) {
        if meta.sha256.eq_ignore_ascii_case(expected_sha256)
            && meta.expected_size == expected_size
            && part_meta.len() > 0
        {
            if part_meta.len() == expected_size {
                // Already fully downloaded to part_path; verify hash directly!
                let digest = sha256_file(part_path)?;
                if digest.eq_ignore_ascii_case(expected_sha256) {
                    return Ok(DownloadOutcome {
                        downloaded_bytes: expected_size,
                        sha256: digest,
                        resumed: true,
                        restarted_from_zero: false,
                    });
                } else {
                    let _ = fs::remove_file(part_path);
                    let _ = fs::remove_file(meta_path);
                }
            } else if part_meta.len() < expected_size {
                resume_offset = part_meta.len();
            } else {
                // Oversized corrupt partial; remove before requesting fresh copy
                let _ = fs::remove_file(part_path);
                let _ = fs::remove_file(meta_path);
            }
        }
    }

    if cancel_flag.load(Ordering::SeqCst) {
        return Err("CANCELLED".to_string());
    }

    // Always re-request the pinned URL (never cache temporary signed redirect URLs).
    let mut req = client.get(pinned_url);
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

    let resp = tokio::time::timeout(
        Duration::from_secs(options.stall_timeout_secs),
        req.send(),
    )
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
            crate::app_lang::tr(
                "网络请求失败",
                "網路請求失敗",
                "Network request failed",
                "ネットワークリクエストに失敗しました",
                "네트워크 요청 실패",
            )
        )
    })?;

    let status = resp.status();
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let content_range = resp
        .headers()
        .get(reqwest::header::CONTENT_RANGE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let content_length = resp.content_length();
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

    let decision = evaluate_resume_response(
        resume_offset,
        expected_size,
        status,
        content_range.as_deref(),
        content_length,
        saved_meta.as_ref().and_then(|m| m.etag.as_deref()),
        resp_etag.as_deref(),
        saved_meta.as_ref().and_then(|m| m.last_modified.as_deref()),
        resp_lm.as_deref(),
        options.reject_200_on_resume,
    );

    let (appending, restarted_from_zero) = match decision {
        ResumeDecision::Append => (true, false),
        ResumeDecision::RestartFromZero { .. } => {
            let restarted = resume_offset > 0;
            resume_offset = 0;
            (false, restarted)
        }
        ResumeDecision::Reject(msg) => {
            if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
                let _ = fs::remove_file(part_path);
                let _ = fs::remove_file(meta_path);
            }
            return Err(msg);
        }
    };

    let mut out_file = if appending {
        OpenOptions::new()
            .append(true)
            .open(part_path)
            .map_err(|e| {
                format!(
                    "{}: {e}",
                    crate::app_lang::tr(
                        "打开续传文件失败",
                        "開啟續傳檔案失敗",
                        "Failed to open partial file for resume",
                        "再開用ファイルを開けませんでした",
                        "이어받기 파일 열기 실패",
                    )
                )
            })?
    } else {
        File::create(part_path).map_err(|e| {
            format!(
                "{}: {e}",
                crate::app_lang::tr(
                    "创建临时下载文件失败",
                    "建立暫存下載檔案失敗",
                    "Failed to create temporary download file",
                    "一時ダウンロードファイルの作成に失敗しました",
                    "임시 다운로드 파일 생성 실패",
                )
            )
        })?
    };

    let meta = PartialDownloadMeta {
        pinned_url: pinned_url.to_string(),
        sha256: expected_sha256.to_string(),
        expected_size,
        etag: resp_etag,
        last_modified: resp_lm,
    };
    if let Ok(meta_bytes) = serde_json::to_vec(&meta) {
        let _ = fs::write(meta_path, meta_bytes);
    }

    let mut downloaded = resume_offset;
    let mut stream = resp.bytes_stream();
    let mut checked_first_chunk = appending;
    let started_at = Instant::now();
    let mut last_chunk_at = Instant::now();
    let mut last_emit = Instant::now() - Duration::from_secs(1);
    let mut bytes_this_session = 0u64;
    let stall_limit = Duration::from_secs(options.stall_timeout_secs);

    loop {
        if cancel_flag.load(Ordering::SeqCst) {
            let _ = out_file.flush();
            drop(out_file);
            return Err("CANCELLED".to_string());
        }

        let next_item = match tokio::time::timeout(Duration::from_millis(200), stream.next()).await {
            Ok(item) => item,
            Err(_) => {
                if last_chunk_at.elapsed() >= stall_limit {
                    return Err(crate::app_lang::tr(
                        "下载传输停滞超时",
                        "下載傳輸停滯逾時",
                        "Download transfer stalled and timed out",
                        "ダウンロード転送が停滞してタイムアウトしました",
                        "다운로드 전송이 중단되어 시간 초과되었습니다",
                    )
                    .to_string());
                }
                continue;
            }
        };

        let Some(chunk_res) = next_item else {
            break;
        };
        last_chunk_at = Instant::now();

        if cancel_flag.load(Ordering::SeqCst) {
            let _ = out_file.flush();
            drop(out_file);
            return Err("CANCELLED".to_string());
        }
        let chunk = chunk_res.map_err(|e| {
            format!(
                "{}: {e}",
                crate::app_lang::tr(
                    "读取响应流失败",
                    "讀取回應串流失敗",
                    "Failed to read response stream",
                    "レスポンスストリームの読み込みに失敗しました",
                    "응답 스트림 읽기 실패",
                )
            )
        })?;
        if chunk.is_empty() {
            continue;
        }
        if !checked_first_chunk {
            checked_first_chunk = true;
            if looks_like_html_error(content_type.as_deref(), &chunk) {
                drop(out_file);
                let _ = fs::remove_file(part_path);
                let _ = fs::remove_file(meta_path);
                return Err(crate::app_lang::tr(
                    "下载源返回了 HTML 页面而非模型权重文件",
                    "下載來源回傳了 HTML 頁面而非模型權重檔案",
                    "Download source returned an HTML page instead of a model weights file",
                    "ダウンロード元がモデル重みファイルではなく HTML ページを返しました",
                    "다운로드 소스에서 모델 가중치 파일 대신 HTML 페이지를 반환했습니다",
                )
                .to_string());
            }
        }
        if downloaded.saturating_add(chunk.len() as u64) > expected_size {
            drop(out_file);
            let _ = fs::remove_file(part_path);
            let _ = fs::remove_file(meta_path);
            return Err(match crate::app_lang::current_app_lang() {
                crate::app_lang::AppLang::ZhCn => format!(
                    "下载字节数超出预期长度 ({expected_size} 字节)，已中止并清理异常缓存"
                ),
                crate::app_lang::AppLang::ZhTw => format!(
                    "下載位元組數超出預期長度 ({expected_size} 位元組)，已中止並清理異常快取"
                ),
                crate::app_lang::AppLang::EnUs => format!(
                    "Downloaded bytes exceeded expected length ({expected_size} bytes); aborted and cleaned corrupt cache"
                ),
                crate::app_lang::AppLang::JaJp => format!(
                    "ダウンロードバイト数が想定サイズ（{expected_size} バイト）を超えたため中止し、異常キャッシュを削除しました"
                ),
                crate::app_lang::AppLang::KoKr => format!(
                    "다운로드된 바이트가 예상 크기({expected_size}바이트)를 초과하여 중단하고 비정상 캐시를 정리했습니다"
                ),
            });
        }
        out_file.write_all(&chunk).map_err(|e| {
            format!(
                "{}: {e}",
                crate::app_lang::tr(
                    "写入临时文件失败",
                    "寫入暫存檔失敗",
                    "Failed to write temporary file",
                    "一時ファイルの書き込みに失敗しました",
                    "임시 파일 쓰기 실패",
                )
            )
        })?;
        downloaded += chunk.len() as u64;
        bytes_this_session += chunk.len() as u64;

        if last_emit.elapsed() >= Duration::from_millis(200) || downloaded == expected_size {
            last_emit = Instant::now();
            let elapsed = started_at.elapsed().as_secs_f64().max(0.05);
            let speed = (bytes_this_session as f64 / elapsed) as u64;
            on_progress(DownloadProgress {
                downloaded_bytes: downloaded,
                total_bytes: expected_size,
                speed_bytes_per_sec: speed,
                resumed: appending,
            });
        }
    }

    out_file.flush().map_err(|e| {
        format!(
            "{}: {e}",
            crate::app_lang::tr(
                "刷新临时文件失败",
                "重新整理暫存檔失敗",
                "Failed to flush temporary file",
                "一時ファイルのフラッシュに失敗しました",
                "임시 파일 플러시 실패",
            )
        )
    })?;
    drop(out_file);

    let actual_len = fs::metadata(part_path)
        .map_err(|e| {
            format!(
                "{}: {e}",
                crate::app_lang::tr(
                    "读取已下载文件长度失败",
                    "讀取已下載檔案長度失敗",
                    "Failed to read downloaded file size",
                    "ダウンロード済みファイルサイズの取得に失敗しました",
                    "다운로드된 파일 크기 읽기 실패",
                )
            )
        })?
        .len();
    if actual_len != expected_size {
        return Err(match crate::app_lang::current_app_lang() {
            crate::app_lang::AppLang::ZhCn => {
                format!("下载未完成或长度不匹配: 期望 {expected_size} 字节，实际 {actual_len} 字节")
            }
            crate::app_lang::AppLang::ZhTw => {
                format!("下載未完成或長度不符: 預期 {expected_size} 位元組，實際 {actual_len} 位元組")
            }
            crate::app_lang::AppLang::EnUs => format!(
                "Download incomplete or size mismatch: expected {expected_size} bytes, got {actual_len} bytes"
            ),
            crate::app_lang::AppLang::JaJp => format!(
                "ダウンロードが未完了またはサイズ不一致です: 期待値 {expected_size} バイト、実際 {actual_len} バイト"
            ),
            crate::app_lang::AppLang::KoKr => format!(
                "다운로드가 완료되지 않았거나 크기가 일치하지 않습니다: 예상 {expected_size}바이트, 실제 {actual_len}바이트"
            ),
        });
    }

    let actual_sha = sha256_file(part_path)?;
    if !actual_sha.eq_ignore_ascii_case(expected_sha256) {
        let _ = fs::remove_file(part_path);
        let _ = fs::remove_file(meta_path);
        return Err(match crate::app_lang::current_app_lang() {
            crate::app_lang::AppLang::ZhCn => {
                format!("SHA-256 校验失败: 期望 {expected_sha256}，实际 {actual_sha}")
            }
            crate::app_lang::AppLang::ZhTw => {
                format!("SHA-256 校驗失敗: 預期 {expected_sha256}，實際 {actual_sha}")
            }
            crate::app_lang::AppLang::EnUs => {
                format!("SHA-256 verification failed: expected {expected_sha256}, got {actual_sha}")
            }
            crate::app_lang::AppLang::JaJp => format!(
                "SHA-256 検証に失敗しました: 期待値 {expected_sha256}、実際 {actual_sha}"
            ),
            crate::app_lang::AppLang::KoKr => {
                format!("SHA-256 검증 실패: 예상 {expected_sha256}, 실제 {actual_sha}")
            }
        });
    }

    Ok(DownloadOutcome {
        downloaded_bytes: actual_len,
        sha256: actual_sha,
        resumed: appending,
        restarted_from_zero,
    })
}
