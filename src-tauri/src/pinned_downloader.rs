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
        .map_err(|e| format!("初始化公开下载客户端失败: {e}"))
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
        return ResumeDecision::Reject("服务器返回 HTTP 416，续传偏移超出范围".to_string());
    }

    if resume_offset == 0 {
        if status == reqwest::StatusCode::OK || status == reqwest::StatusCode::PARTIAL_CONTENT {
            if let Some(cl) = content_length {
                if status == reqwest::StatusCode::OK && cl != expected_size {
                    return ResumeDecision::Reject(format!(
                        "远端文件总长度不匹配: 期望 {expected_size} 字节，实际 {cl} 字节"
                    ));
                }
            }
            return ResumeDecision::RestartFromZero {
                reason: "fresh_download".to_string(),
            };
        }
        return ResumeDecision::Reject(format!("HTTP 状态异常: {}", status.as_u16()));
    }

    // Resuming an existing partial download (resume_offset > 0)
    if status == reqwest::StatusCode::OK {
        if reject_200_on_resume {
            return ResumeDecision::Reject(
                "续传请求收到 HTTP 200 整文件而非 HTTP 206 分段，已禁止追加".to_string(),
            );
        }
        if let Some(cl) = content_length {
            if cl != expected_size {
                return ResumeDecision::Reject(format!(
                    "HTTP 200 整文件长度不匹配: 期望 {expected_size} 字节，实际 {cl} 字节"
                ));
            }
        }
        return ResumeDecision::RestartFromZero {
            reason: "http_200_full_body_forbid_append".to_string(),
        };
    }

    if status != reqwest::StatusCode::PARTIAL_CONTENT {
        return ResumeDecision::Reject(format!("HTTP 状态异常: {}", status.as_u16()));
    }

    let Some(cr_raw) = content_range_header else {
        return ResumeDecision::Reject("HTTP 206 缺少 Content-Range 响应头，禁止追加".to_string());
    };
    let Some(cr) = parse_content_range(cr_raw) else {
        return ResumeDecision::Reject(format!(
            "HTTP 206 Content-Range 格式非法: {cr_raw}"
        ));
    };

    if cr.start != resume_offset {
        return ResumeDecision::Reject(format!(
            "HTTP 206 Content-Range 起始偏移不匹配: 期望 {resume_offset}，实际 {}",
            cr.start
        ));
    }
    if let Some(total) = cr.total {
        if total != expected_size {
            return ResumeDecision::Reject(format!(
                "HTTP 206 Content-Range 总长度不匹配: 期望 {expected_size}，实际 {total}"
            ));
        }
    }
    if let (Some(a), Some(b)) = (saved_etag, resp_etag) {
        if a != b {
            return ResumeDecision::Reject(
                "远端文件 ETag 已变化，无法安全续传，请重新下载".to_string(),
            );
        }
    }
    if let (Some(a), Some(b)) = (saved_lm, resp_lm) {
        if a != b {
            return ResumeDecision::Reject(
                "远端文件 Last-Modified 已变化，无法安全续传，请重新下载".to_string(),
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
    let mut file = File::open(path).map_err(|e| format!("打开文件失败 {}: {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 128 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("读取文件校验失败 {}: {e}", path.display()))?;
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
        return Err(format!("待发布临时文件不存在: {}", staging_path.display()));
    }
    if let Some(parent) = final_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目标目录失败: {e}"))?;
    }

    let backup_path = final_path.with_extension("prev.bak");
    let had_existing = final_path.exists();
    if had_existing {
        let _ = fs::remove_file(&backup_path);
        fs::rename(final_path, &backup_path)
            .map_err(|e| format!("备份旧版本文件失败: {e}"))?;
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
                        "原子发布文件失败: rename={rename_err}; fallback={copy_err}"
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
        fs::create_dir_all(parent).map_err(|e| format!("创建下载缓存目录失败: {e}"))?;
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
    .map_err(|_| "连接或响应超时".to_string())?
    .map_err(|e| format!("网络请求失败: {e}"))?;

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
            .map_err(|e| format!("打开续传文件失败: {e}"))?
    } else {
        File::create(part_path).map_err(|e| format!("创建临时下载文件失败: {e}"))?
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
                    return Err("下载传输停滞超时".to_string());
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
        let chunk = chunk_res.map_err(|e| format!("读取响应流失败: {e}"))?;
        if chunk.is_empty() {
            continue;
        }
        if !checked_first_chunk {
            checked_first_chunk = true;
            if looks_like_html_error(content_type.as_deref(), &chunk) {
                drop(out_file);
                let _ = fs::remove_file(part_path);
                let _ = fs::remove_file(meta_path);
                return Err("下载源返回了 HTML 页面而非模型权重文件".to_string());
            }
        }
        if downloaded.saturating_add(chunk.len() as u64) > expected_size {
            drop(out_file);
            let _ = fs::remove_file(part_path);
            let _ = fs::remove_file(meta_path);
            return Err(format!(
                "下载字节数超出预期长度 ({expected_size} 字节)，已中止并清理异常缓存"
            ));
        }
        out_file
            .write_all(&chunk)
            .map_err(|e| format!("写入临时文件失败: {e}"))?;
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

    out_file
        .flush()
        .map_err(|e| format!("刷新临时文件失败: {e}"))?;
    drop(out_file);

    let actual_len = fs::metadata(part_path)
        .map_err(|e| format!("读取已下载文件长度失败: {e}"))?
        .len();
    if actual_len != expected_size {
        return Err(format!(
            "下载未完成或长度不匹配: 期望 {expected_size} 字节，实际 {actual_len} 字节"
        ));
    }

    let actual_sha = sha256_file(part_path)?;
    if !actual_sha.eq_ignore_ascii_case(expected_sha256) {
        let _ = fs::remove_file(part_path);
        let _ = fs::remove_file(meta_path);
        return Err(format!(
            "SHA-256 校验失败: 期望 {expected_sha256}，实际 {actual_sha}"
        ));
    }

    Ok(DownloadOutcome {
        downloaded_bytes: actual_len,
        sha256: actual_sha,
        resumed: appending,
        restarted_from_zero,
    })
}
