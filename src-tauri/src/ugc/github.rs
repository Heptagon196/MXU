//! GitHub transport, source configuration, isolated PAT credential storage,
//! and GitHub repository/subfolder URL parsing for FGAA Phase 3 Community UGC.

use crate::app_lang::{current_app_lang, tr, AppLang};
use crate::commands::app_config::AppConfigState;
use crate::fgaa_storage::{atomic_write, storage_root};
use reqwest::header::{ACCEPT, AUTHORIZATION, ETAG, IF_NONE_MATCH, USER_AGENT};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use url::Url;
use zeroize::Zeroize;

pub const DEFAULT_OFFICIAL_SOURCE_ID: &str = "official";
pub const MAX_REPO_FILES: usize = 200;
pub const MAX_SINGLE_FILE_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_TOTAL_FETCH_BYTES: usize = 10 * 1024 * 1024;
pub const MAX_LOCALIZATION_REPO_FILES: usize = 2_000;
pub const MAX_LOCALIZATION_SINGLE_FILE_BYTES: usize = 512 * 1024;
pub const MAX_LOCALIZATION_TOTAL_FETCH_BYTES: usize = 25 * 1024 * 1024;
const TOKEN_SLOT: &str = "github_token";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RepoFetchLimits {
    pub max_repo_files: usize,
    pub max_single_file_bytes: usize,
    pub max_total_fetch_bytes: usize,
}

impl RepoFetchLimits {
    pub const STANDARD: Self = Self {
        max_repo_files: MAX_REPO_FILES,
        max_single_file_bytes: MAX_SINGLE_FILE_BYTES,
        max_total_fetch_bytes: MAX_TOTAL_FETCH_BYTES,
    };

    pub const WIKI_LOCALIZATION: Self = Self {
        max_repo_files: MAX_LOCALIZATION_REPO_FILES,
        max_single_file_bytes: MAX_LOCALIZATION_SINGLE_FILE_BYTES,
        max_total_fetch_bytes: MAX_LOCALIZATION_TOTAL_FETCH_BYTES,
    };
}

static SETTINGS_LOCK: Mutex<()> = Mutex::new(());

pub fn default_localization_category() -> String {
    "图鉴汉化".into()
}

pub fn default_navigation_category() -> String {
    "导航适配".into()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UgcSourceConfig {
    pub id: String,
    pub display_name: String,
    pub url: String,
    pub owner: String,
    pub repo: String,
    pub party_category: String,
    pub skill_category: String,
    #[serde(default = "default_localization_category")]
    pub localization_category: String,
    #[serde(default = "default_navigation_category")]
    pub navigation_category: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub readonly: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UgcSettings {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    #[serde(default = "default_true")]
    pub use_token: bool,
    #[serde(default)]
    pub proxy_override: Option<String>,
    /// Read-only effective proxy hint (resolved from proxyOverride or MXU global proxy).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_proxy: Option<String>,
    #[serde(default)]
    pub sources: Vec<UgcSourceConfig>,
}

fn default_schema_version() -> u32 {
    1
}

/// Internal persisted representation (includes cached non-secret viewer login).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedUgcSettings {
    #[serde(default = "default_schema_version")]
    schema_version: u32,
    #[serde(default = "default_true")]
    use_token: bool,
    #[serde(default)]
    proxy_override: Option<String>,
    #[serde(default)]
    sources: Vec<UgcSourceConfig>,
    #[serde(default)]
    cached_token_login: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UgcTokenStatus {
    pub configured: bool,
    pub enabled: bool,
    pub login: Option<String>,
    pub token_hint: Option<String>,
    pub backend: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UgcTestSourceResult {
    pub ok: bool,
    pub mode: String,
    pub message: String,
    pub category_found: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitHubRepoRef {
    pub owner: String,
    pub repo: String,
    #[serde(default)]
    pub r#ref: Option<String>,
    #[serde(default)]
    pub subpath: String,
    #[serde(default)]
    pub canonical_url: String,
}

#[derive(Debug, Clone)]
pub struct GitHubEndpoints {
    pub web_base: String,
    pub api_base: String,
    pub raw_base: String,
    pub allow_insecure_loopback: bool,
}

impl Default for GitHubEndpoints {
    fn default() -> Self {
        Self {
            web_base: "https://github.com".into(),
            api_base: "https://api.github.com".into(),
            raw_base: "https://raw.githubusercontent.com".into(),
            allow_insecure_loopback: false,
        }
    }
}

#[derive(Debug, Clone)]
pub struct CommitHeadResult {
    pub not_modified: bool,
    pub commit_sha: Option<String>,
    pub tree_sha: Option<String>,
    pub etag: Option<String>,
}

#[derive(Debug, Clone)]
pub struct GitTreeBlob {
    pub path: String,
    pub sha: String,
    pub size: Option<u64>,
}

pub fn default_official_source() -> UgcSourceConfig {
    UgcSourceConfig {
        id: DEFAULT_OFFICIAL_SOURCE_ID.into(),
        display_name: tr(
            "FGAA 官方社区源",
            "FGAA 官方社群來源",
            "FGAA Official Community Source",
            "FGAA 公式コミュニティソース",
            "FGAA 공식 커뮤니티 소스",
        )
        .into(),
        url: "https://github.com/Heptagon196/FGAA".into(),
        owner: "Heptagon196".into(),
        repo: "FGAA".into(),
        party_category: "配队".into(),
        skill_category: "AI 技能".into(),
        localization_category: default_localization_category(),
        navigation_category: default_navigation_category(),
        enabled: true,
        readonly: true,
    }
}

pub fn default_ugc_settings() -> UgcSettings {
    UgcSettings {
        schema_version: 1,
        use_token: true,
        proxy_override: None,
        effective_proxy: None,
        sources: vec![default_official_source()],
    }
}

pub fn is_valid_github_owner(owner: &str) -> bool {
    !owner.is_empty()
        && owner.len() <= 39
        && !owner.starts_with('-')
        && !owner.ends_with('-')
        && owner
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-')
}

pub fn is_valid_github_repo(repo: &str) -> bool {
    !repo.is_empty()
        && repo.len() <= 100
        && repo != "."
        && repo != ".."
        && repo
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

pub fn normalize_relative_subpath(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_matches('/');
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    if trimmed.contains('\\') || trimmed.contains('\0') {
        return Err("UGC_INVALID_PATH: Path contains forbidden backslash or null byte".into());
    }
    let mut parts = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(format!("UGC_INVALID_PATH: Unsafe path segment in '{raw}'"));
        }
        if seg.contains(':') {
            return Err(format!("UGC_INVALID_PATH: Forbidden character ':' in '{raw}'"));
        }
        parts.push(seg);
    }
    Ok(parts.join("/"))
}

pub fn build_canonical_repo_url(
    owner: &str,
    repo: &str,
    git_ref: Option<&str>,
    subpath: &str,
) -> String {
    match (git_ref.map(str::trim).filter(|s| !s.is_empty()), subpath) {
        (None, "") => format!("https://github.com/{owner}/{repo}"),
        (Some(r), "") => format!("https://github.com/{owner}/{repo}/tree/{r}"),
        (Some(r), sub) => format!("https://github.com/{owner}/{repo}/tree/{r}/{sub}"),
        (None, sub) => format!("https://github.com/{owner}/{repo}/tree/HEAD/{sub}"),
    }
}

pub fn validate_repo_ref(repo_ref: &GitHubRepoRef) -> Result<GitHubRepoRef, String> {
    let owner = repo_ref.owner.trim();
    let repo = repo_ref.repo.trim().trim_end_matches(".git");
    if !is_valid_github_owner(owner) || !is_valid_github_repo(repo) {
        return Err("NOT_A_GITHUB_REPO: Invalid GitHub owner or repository name".into());
    }
    let git_ref = repo_ref
        .r#ref
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| {
            if s.contains("..") || s.contains('\\') || s.contains('\0') || s.contains(' ') {
                Err("NOT_A_GITHUB_REPO: Invalid git ref".to_string())
            } else {
                Ok(s.to_string())
            }
        })
        .transpose()?;
    let subpath = normalize_relative_subpath(&repo_ref.subpath)?;
    let canonical_url = build_canonical_repo_url(owner, repo, git_ref.as_deref(), &subpath);
    Ok(GitHubRepoRef {
        owner: owner.to_string(),
        repo: repo.to_string(),
        r#ref: git_ref,
        subpath,
        canonical_url,
    })
}

/// Parses a GitHub repository or subfolder URL into a validated `GitHubRepoRef`.
/// Strictly accepts `https://github.com/...` only (unless test loopback is allowed for internal checks).
pub fn parse_github_repo_url(raw_url: &str) -> Result<GitHubRepoRef, String> {
    let trimmed = raw_url.trim();
    let lower_raw = trimmed.to_ascii_lowercase();
    if trimmed.contains('\\')
        || trimmed.contains('\0')
        || trimmed.contains("/../")
        || trimmed.ends_with("/..")
        || lower_raw.contains("%2e%2e")
        || lower_raw.contains("%5c")
    {
        return Err("UGC_INVALID_PATH: URL contains forbidden path traversal segment".into());
    }
    let parsed = Url::parse(trimmed).map_err(|_| {
        tr(
            "NOT_A_GITHUB_REPO: 请输入合法的 https://github.com/owner/repo 或子目录链接",
            "NOT_A_GITHUB_REPO: 請輸入合法的 https://github.com/owner/repo 或子目錄連結",
            "NOT_A_GITHUB_REPO: Please enter a valid https://github.com/owner/repo or subdirectory URL",
            "NOT_A_GITHUB_REPO: 有効な https://github.com/owner/repo またはサブディレクトリ URL を入力してください",
            "NOT_A_GITHUB_REPO: 유효한 https://github.com/owner/repo 또는 하위 디렉터리 URL을 입력하세요",
        )
        .to_string()
    })?;

    if parsed.scheme() != "https" {
        return Err(tr(
            "NOT_A_GITHUB_REPO: 仅支持 HTTPS GitHub 仓库地址（普通链接请使用一次性导入）",
            "NOT_A_GITHUB_REPO: 僅支援 HTTPS GitHub 儲存庫網址（一般連結請使用一次性匯入）",
            "NOT_A_GITHUB_REPO: Only HTTPS GitHub repository URLs are supported (use one-time import for regular links)",
            "NOT_A_GITHUB_REPO: HTTPS の GitHub リポジトリ URL のみ対応しています（通常のリンクは一回限りのインポートを使用してください）",
            "NOT_A_GITHUB_REPO: HTTPS GitHub 저장소 주소만 지원됩니다 (일반 링크는 일회성 가져오기를 사용하세요)",
        )
        .into());
    }
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    if host != "github.com" {
        return Err(tr(
            "NOT_A_GITHUB_REPO: 仅支持 github.com 仓库或子文件夹订阅，非 GitHub 链接请使用一次性导入",
            "NOT_A_GITHUB_REPO: 僅支援 github.com 儲存庫或子資料夾訂閱，非 GitHub 連結請使用一次性匯入",
            "NOT_A_GITHUB_REPO: Only github.com repository or subfolder subscriptions are supported; use one-time import for non-GitHub links",
            "NOT_A_GITHUB_REPO: github.com のリポジトリまたはサブフォルダの購読のみ対応しています。GitHub 以外のリンクは一回限りのインポートを使用してください",
            "NOT_A_GITHUB_REPO: github.com 저장소 또는 하위 폴더 구독만 지원됩니다. 비-GitHub 링크는 일회성 가져오기를 사용하세요",
        )
        .into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("NOT_A_GITHUB_REPO: URL must not contain embedded credentials".into());
    }

    let segments: Vec<String> = parsed
        .path_segments()
        .map(|s| {
            s.filter(|p| !p.is_empty())
                .map(|p| urlencoding::decode(p).unwrap_or_else(|_| p.into()).into_owned())
                .collect()
        })
        .unwrap_or_default();

    if segments.len() < 2 {
        return Err(tr(
            "NOT_A_GITHUB_REPO: 缺少仓库所有者或仓库名",
            "NOT_A_GITHUB_REPO: 缺少儲存庫擁有者或儲存庫名稱",
            "NOT_A_GITHUB_REPO: Missing repository owner or repository name",
            "NOT_A_GITHUB_REPO: リポジトリ所有者またはリポジトリ名が不足しています",
            "NOT_A_GITHUB_REPO: 저장소 소유자 또는 저장소 이름이 누락되었습니다",
        )
        .into());
    }
    let owner = segments[0].clone();
    let repo = segments[1].trim_end_matches(".git").to_string();
    if !is_valid_github_owner(&owner) || !is_valid_github_repo(&repo) {
        return Err(tr(
            "NOT_A_GITHUB_REPO: 非法的 GitHub 仓库地址",
            "NOT_A_GITHUB_REPO: 無效的 GitHub 儲存庫網址",
            "NOT_A_GITHUB_REPO: Invalid GitHub repository URL",
            "NOT_A_GITHUB_REPO: 無効な GitHub リポジトリ URL です",
            "NOT_A_GITHUB_REPO: 잘못된 GitHub 저장소 주소입니다",
        )
        .into());
    }

    let (git_ref, subpath) = if segments.len() == 2 {
        (None, String::new())
    } else if segments[2] == "tree" {
        if segments.len() < 4 {
            return Err(tr(
                "NOT_A_GITHUB_REPO: /tree/ 后缺少分支名",
                "NOT_A_GITHUB_REPO: /tree/ 後缺少分支名稱",
                "NOT_A_GITHUB_REPO: Missing branch name after /tree/",
                "NOT_A_GITHUB_REPO: /tree/ の後にブランチ名がありません",
                "NOT_A_GITHUB_REPO: /tree/ 뒤에 브랜치 이름이 없습니다",
            )
            .into());
        }
        let r = segments[3].clone();
        let sub = if segments.len() > 4 {
            normalize_relative_subpath(&segments[4..].join("/"))?
        } else {
            String::new()
        };
        (Some(r), sub)
    } else {
        return Err(tr(
            "NOT_A_GITHUB_REPO: 仅支持仓库根地址或 /tree/<branch>/<subpath> 子目录地址",
            "NOT_A_GITHUB_REPO: 僅支援儲存庫根網址或 /tree/<branch>/<subpath> 子目錄網址",
            "NOT_A_GITHUB_REPO: Only repository root URLs or /tree/<branch>/<subpath> subdirectory URLs are supported",
            "NOT_A_GITHUB_REPO: リポジトリルート URL または /tree/<branch>/<subpath> サブディレクトリ URL のみ対応しています",
            "NOT_A_GITHUB_REPO: 저장소 루트 주소 또는 /tree/<branch>/<subpath> 하위 디렉터리 주소만 지원됩니다",
        )
        .into());
    };

    validate_repo_ref(&GitHubRepoRef {
        owner,
        repo,
        r#ref: git_ref,
        subpath,
        canonical_url: String::new(),
    })
}

/// Validates that a URL is safe for SSRF and matches allowed GitHub hosts.
pub fn validate_outbound_url(
    raw_url: &str,
    allowed_hosts: &[&str],
    allow_insecure_loopback: bool,
) -> Result<Url, String> {
    let parsed = Url::parse(raw_url).map_err(|e| format!("UGC_INVALID_URL: {e}"))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("UGC_INVALID_URL: Credentials in URL are forbidden".into());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "UGC_INVALID_URL: Missing host".to_string())?
        .to_ascii_lowercase();

    if allow_insecure_loopback
        && parsed.scheme() == "http"
        && (host == "127.0.0.1" || host == "localhost")
    {
        return Ok(parsed);
    }

    if parsed.scheme() != "https" {
        return Err("UGC_HTTPS_REQUIRED: Only HTTPS URLs are permitted".into());
    }
    if !allowed_hosts.iter().any(|h| h.eq_ignore_ascii_case(&host)) {
        return Err(format!("UGC_HOST_NOT_ALLOWED: Host '{host}' is not in GitHub allowlist"));
    }
    Ok(parsed)
}

/// Strictly validates attachment download URLs per §3.3 & P4-6c §7.2 allowlist.
pub fn validate_attachment_url(raw_url: &str, allow_insecure_loopback: bool) -> Result<Url, String> {
    let parsed = validate_outbound_url(
        raw_url,
        &[
            "github.com",
            "user-attachments.githubusercontent.com",
            "objects.githubusercontent.com",
            "release-assets.githubusercontent.com",
        ],
        allow_insecure_loopback,
    )?;
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    if host == "github.com" {
        let path = parsed.path();
        let is_user_attachment = path.starts_with("/user-attachments/");
        let is_release_asset = path.contains("/releases/download/");
        if !is_user_attachment && !is_release_asset {
            return Err(
                "UGC_ATTACHMENT_NOT_ALLOWED: github.com attachment must be under /user-attachments/ or /releases/download/"
                    .into(),
            );
        }
    }
    Ok(parsed)
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

pub fn compute_subtree_fingerprint(blobs: &[GitTreeBlob]) -> String {
    let mut pairs: Vec<String> = blobs
        .iter()
        .map(|b| format!("{}:{}", b.path, b.sha))
        .collect();
    pairs.sort();
    sha256_hex(pairs.join("\n").as_bytes())
}

// ============================================================================
// Isolated Credential Storage (Windows CredWriteW / Unix 0o600 private vault)
// ============================================================================

pub fn make_token_hint(token: &str) -> Option<String> {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return None;
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 6 {
        return Some("****".into());
    }
    let prefix: String = chars[..4.min(chars.len())].iter().collect();
    let suffix: String = chars[chars.len() - 4..].iter().collect();
    Some(format!("{prefix}...{suffix}"))
}

pub fn register_token_for_log_redaction(token: &str) {
    let trimmed = token.trim();
    if !trimmed.is_empty() {
        crate::commands::log_secrets::register(&[trimmed.to_string()]);
    }
}

pub fn secret_backend_name() -> &'static str {
    secret_backend::backend_name()
}

pub fn write_github_token(root: &Path, token: &str) -> Result<(), String> {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return delete_github_token(root);
    }
    register_token_for_log_redaction(trimmed);
    secret_backend::write_secret(root, TOKEN_SLOT, trimmed)
}

pub fn read_github_token(root: &Path) -> Result<Option<String>, String> {
    let value = secret_backend::read_secret(root, TOKEN_SLOT)?;
    if let Some(ref secret) = value {
        register_token_for_log_redaction(secret);
    }
    Ok(value)
}

pub fn delete_github_token(root: &Path) -> Result<(), String> {
    secret_backend::delete_secret(root, TOKEN_SLOT)
}

#[cfg(all(windows, not(test)))]
mod secret_backend {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use std::ptr;
    use zeroize::Zeroize;

    const CRED_TYPE_GENERIC: u32 = 1;
    const CRED_PERSIST_LOCAL_MACHINE: u32 = 2;
    const WINDOWS_PREFIX: &str = "io.github.heptagon196.fgaa:ugc:";

    #[repr(C)]
    struct CredentialW {
        flags: u32,
        cred_type: u32,
        target_name: *mut u16,
        comment: *mut u16,
        last_written_low: u32,
        last_written_high: u32,
        credential_blob_size: u32,
        credential_blob: *mut u8,
        persist: u32,
        attribute_count: u32,
        attributes: *mut std::ffi::c_void,
        target_alias: *mut u16,
        user_name: *mut u16,
    }

    #[link(name = "advapi32")]
    extern "system" {
        fn CredWriteW(credential: *const CredentialW, flags: u32) -> i32;
        fn CredReadW(
            target_name: *const u16,
            cred_type: u32,
            flags: u32,
            credential: *mut *mut CredentialW,
        ) -> i32;
        fn CredDeleteW(target_name: *const u16, cred_type: u32, flags: u32) -> i32;
        fn CredFree(buffer: *mut std::ffi::c_void);
    }

    fn to_wide(value: &str) -> Vec<u16> {
        OsStr::new(value)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    pub fn backend_name() -> &'static str {
        "windows_credential_manager"
    }

    pub fn write_secret(_root: &Path, slot: &str, secret: &str) -> Result<(), String> {
        let mut target = to_wide(&format!("{WINDOWS_PREFIX}{slot}"));
        let mut user = to_wide("fgaa-ugc-github-pat");
        let mut bytes = secret.as_bytes().to_vec();
        let cred = CredentialW {
            flags: 0,
            cred_type: CRED_TYPE_GENERIC,
            target_name: target.as_mut_ptr(),
            comment: ptr::null_mut(),
            last_written_low: 0,
            last_written_high: 0,
            credential_blob_size: bytes.len() as u32,
            credential_blob: bytes.as_mut_ptr(),
            persist: CRED_PERSIST_LOCAL_MACHINE,
            attribute_count: 0,
            attributes: ptr::null_mut(),
            target_alias: ptr::null_mut(),
            user_name: user.as_mut_ptr(),
        };
        let ok = unsafe { CredWriteW(&cred, 0) };
        bytes.zeroize();
        if ok == 0 {
            return Err("UGC_SECRET_STORE_ERROR: Failed to write GitHub PAT to Windows Credential Manager".into());
        }
        Ok(())
    }

    pub fn read_secret(_root: &Path, slot: &str) -> Result<Option<String>, String> {
        let target = to_wide(&format!("{WINDOWS_PREFIX}{slot}"));
        let mut out: *mut CredentialW = ptr::null_mut();
        let ok = unsafe { CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut out) };
        if ok == 0 || out.is_null() {
            return Ok(None);
        }
        let result = unsafe {
            let cred = &*out;
            if cred.credential_blob.is_null() || cred.credential_blob_size == 0 {
                Ok(None)
            } else {
                let slice = std::slice::from_raw_parts(
                    cred.credential_blob,
                    cred.credential_blob_size as usize,
                );
                String::from_utf8(slice.to_vec())
                    .map(Some)
                    .map_err(|_| "UGC_SECRET_CORRUPTED: Invalid UTF-8 in credential store".into())
            }
        };
        unsafe { CredFree(out as *mut std::ffi::c_void) };
        result
    }

    pub fn delete_secret(_root: &Path, slot: &str) -> Result<(), String> {
        let target = to_wide(&format!("{WINDOWS_PREFIX}{slot}"));
        unsafe {
            let _ = CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0);
        }
        Ok(())
    }
}

#[cfg(any(not(windows), test))]
mod secret_backend {
    use crate::fgaa_storage::atomic_write;
    use std::collections::HashMap;
    use std::fs;
    use std::path::{Path, PathBuf};
    use zeroize::Zeroize;

    fn vault_path(root: &Path) -> PathBuf {
        root.join("data").join("fgaa").join("ugc-secrets.vault")
    }

    pub fn backend_name() -> &'static str {
        #[cfg(target_os = "android")]
        {
            "android_private_host_vault"
        }
        #[cfg(not(target_os = "android"))]
        {
            "host_private_vault"
        }
    }

    fn load_map(root: &Path) -> Result<HashMap<String, String>, String> {
        let path = vault_path(root);
        if !path.exists() {
            return Ok(HashMap::new());
        }
        let mut raw = fs::read_to_string(&path).map_err(|e| e.to_string())?;
        let parsed = serde_json::from_str(&raw)
            .map_err(|_| "UGC_SECRET_CORRUPTED: Corrupted UGC secret vault".to_string());
        raw.zeroize();
        parsed
    }

    fn save_map(root: &Path, map: &HashMap<String, String>) -> Result<(), String> {
        let path = vault_path(root);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut payload = serde_json::to_string(map).map_err(|e| e.to_string())?;
        let res = atomic_write(&path, &payload);
        payload.zeroize();
        res?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
        }
        Ok(())
    }

    pub fn write_secret(root: &Path, slot: &str, secret: &str) -> Result<(), String> {
        let mut map = load_map(root)?;
        map.insert(slot.to_string(), secret.to_string());
        let res = save_map(root, &map);
        for v in map.values_mut() {
            v.zeroize();
        }
        res
    }

    pub fn read_secret(root: &Path, slot: &str) -> Result<Option<String>, String> {
        let mut map = load_map(root)?;
        let out = map.remove(slot);
        for v in map.values_mut() {
            v.zeroize();
        }
        Ok(out)
    }

    pub fn delete_secret(root: &Path, slot: &str) -> Result<(), String> {
        let mut map = load_map(root)?;
        if let Some(mut old) = map.remove(slot) {
            old.zeroize();
        }
        let res = save_map(root, &map);
        for v in map.values_mut() {
            v.zeroize();
        }
        res
    }
}

// ============================================================================
// Settings Persistence (<storage_root>/data/fgaa/ugc-sources.json)
// ============================================================================

fn settings_path(root: &Path) -> PathBuf {
    root.join("data").join("fgaa").join("ugc-sources.json")
}

fn normalize_proxy(proxy: Option<&str>) -> Result<Option<String>, String> {
    let Some(raw) = proxy.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let parsed = Url::parse(raw).map_err(|e| match current_app_lang() {
        AppLang::ZhCn => format!("UGC_INVALID_PROXY: 代理地址格式无效（支持 http:// / https:// / socks5://）: {e}"),
        AppLang::ZhTw => format!("UGC_INVALID_PROXY: 代理網址格式無效（支援 http:// / https:// / socks5://）: {e}"),
        AppLang::EnUs => format!("UGC_INVALID_PROXY: Invalid proxy URL format (supports http:// / https:// / socks5://): {e}"),
        AppLang::JaJp => format!("UGC_INVALID_PROXY: プロキシ URL 形式が無効です（http:// / https:// / socks5:// に対応）: {e}"),
        AppLang::KoKr => format!("UGC_INVALID_PROXY: 프록시 주소 형식이 잘못되었습니다 (http:// / https:// / socks5:// 지원): {e}"),
    })?;
    match parsed.scheme() {
        "http" | "https" | "socks5" | "socks5h" => Ok(Some(raw.to_string())),
        other => Err(match current_app_lang() {
            AppLang::ZhCn => format!("UGC_INVALID_PROXY: 不支持的代理协议 '{other}'"),
            AppLang::ZhTw => format!("UGC_INVALID_PROXY: 不支援的代理通訊協定 '{other}'"),
            AppLang::EnUs => format!("UGC_INVALID_PROXY: Unsupported proxy protocol '{other}'"),
            AppLang::JaJp => format!("UGC_INVALID_PROXY: 非対応のプロキシプロトコルです '{other}'"),
            AppLang::KoKr => format!("UGC_INVALID_PROXY: 지원하지 않는 프록시 프로토콜 '{other}'"),
        }),
    }
}

fn normalize_source(src: &UgcSourceConfig) -> Result<UgcSourceConfig, String> {
    let id = src.id.trim().to_string();
    if id.is_empty() || id.len() > 64 {
        return Err("UGC_INVALID_SOURCE: Source ID must be 1..64 characters".into());
    }
    let (owner, repo, url) = if !src.url.trim().is_empty() {
        let parsed = parse_github_repo_url(src.url.trim())?;
        (
            parsed.owner.clone(),
            parsed.repo.clone(),
            format!("https://github.com/{}/{}", parsed.owner, parsed.repo),
        )
    } else {
        let o = src.owner.trim();
        let r = src.repo.trim().trim_end_matches(".git");
        if !is_valid_github_owner(o) || !is_valid_github_repo(r) {
            return Err("UGC_INVALID_SOURCE: Invalid GitHub owner/repo".into());
        }
        (o.to_string(), r.to_string(), format!("https://github.com/{o}/{r}"))
    };
    let display_name = if src.display_name.trim().is_empty() {
        format!("{owner}/{repo}")
    } else {
        src.display_name.trim().to_string()
    };
    let party_category = if src.party_category.trim().is_empty() {
        "配队".into()
    } else {
        src.party_category.trim().to_string()
    };
    let skill_category = if src.skill_category.trim().is_empty() {
        "AI 技能".into()
    } else {
        src.skill_category.trim().to_string()
    };
    let localization_category = if src.localization_category.trim().is_empty() {
        default_localization_category()
    } else {
        src.localization_category.trim().to_string()
    };
    let navigation_category = if src.navigation_category.trim().is_empty() {
        default_navigation_category()
    } else {
        src.navigation_category.trim().to_string()
    };
    Ok(UgcSourceConfig {
        id,
        display_name,
        url,
        owner,
        repo,
        party_category,
        skill_category,
        localization_category,
        navigation_category,
        enabled: src.enabled,
        readonly: false,
    })
}

fn load_persisted_settings(root: &Path) -> Result<PersistedUgcSettings, String> {
    let path = settings_path(root);
    if !path.exists() {
        let def = default_ugc_settings();
        return Ok(PersistedUgcSettings {
            schema_version: 1,
            use_token: def.use_token,
            proxy_override: def.proxy_override,
            sources: def.sources,
            cached_token_login: None,
        });
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("UGC_STORAGE_READ: {e}"))?;
    let mut parsed: PersistedUgcSettings =
        serde_json::from_str(&raw).map_err(|e| format!("UGC_STORAGE_CORRUPT: {e}"))?;
    if parsed.schema_version != 1 {
        return Err(format!(
            "UGC_STORAGE_VERSION: Unsupported ugc-sources.json version {}",
            parsed.schema_version
        ));
    }
    ensure_official_source(&mut parsed.sources);
    Ok(parsed)
}

fn save_persisted_settings(root: &Path, persisted: &PersistedUgcSettings) -> Result<(), String> {
    let path = settings_path(root);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("UGC_STORAGE_WRITE: {e}"))?;
    }
    if path.exists() {
        if let Ok(prev) = fs::read_to_string(&path) {
            let _ = atomic_write(&path.with_extension("json.bak"), &prev);
        }
    }
    let serialized = serde_json::to_string_pretty(persisted)
        .map_err(|e| format!("UGC_STORAGE_SERIALIZE: {e}"))?;
    atomic_write(&path, &serialized)
}

fn ensure_official_source(sources: &mut Vec<UgcSourceConfig>) {
    let mut official = default_official_source();
    if let Some(existing) = sources.iter().find(|s| s.id == DEFAULT_OFFICIAL_SOURCE_ID) {
        official.enabled = existing.enabled;
    }
    sources.retain(|s| s.id != DEFAULT_OFFICIAL_SOURCE_ID);
    sources.insert(0, official);
}

pub fn load_ugc_settings_from_root(
    root: &Path,
    inherited_proxy: Option<String>,
) -> Result<UgcSettings, String> {
    let _guard = SETTINGS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let persisted = load_persisted_settings(root)?;
    let effective_proxy = persisted
        .proxy_override
        .clone()
        .filter(|s| !s.trim().is_empty())
        .or(inherited_proxy);
    Ok(UgcSettings {
        schema_version: 1,
        use_token: persisted.use_token,
        proxy_override: persisted.proxy_override,
        effective_proxy,
        sources: persisted.sources,
    })
}

pub fn save_ugc_settings_to_root(
    root: &Path,
    settings: UgcSettings,
    inherited_proxy: Option<String>,
) -> Result<UgcSettings, String> {
    let _guard = SETTINGS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let prev = load_persisted_settings(root).unwrap_or(PersistedUgcSettings {
        schema_version: 1,
        use_token: true,
        proxy_override: None,
        sources: vec![default_official_source()],
        cached_token_login: None,
    });
    let proxy_override = normalize_proxy(settings.proxy_override.as_deref())?;
    let mut normalized_sources = Vec::new();
    let mut seen_ids = std::collections::HashSet::new();
    for src in &settings.sources {
        if src.id == DEFAULT_OFFICIAL_SOURCE_ID {
            let mut off = default_official_source();
            off.enabled = src.enabled;
            if seen_ids.insert(off.id.clone()) {
                normalized_sources.push(off);
            }
            continue;
        }
        let clean = normalize_source(src)?;
        if !seen_ids.insert(clean.id.clone()) {
            return Err(format!("UGC_DUPLICATE_SOURCE: Duplicate source id '{}'", clean.id));
        }
        normalized_sources.push(clean);
    }
    ensure_official_source(&mut normalized_sources);

    let persisted = PersistedUgcSettings {
        schema_version: 1,
        use_token: settings.use_token,
        proxy_override: proxy_override.clone(),
        sources: normalized_sources.clone(),
        cached_token_login: prev.cached_token_login,
    };
    save_persisted_settings(root, &persisted)?;

    let effective_proxy = proxy_override.clone().or(inherited_proxy);
    Ok(UgcSettings {
        schema_version: 1,
        use_token: persisted.use_token,
        proxy_override,
        effective_proxy,
        sources: normalized_sources,
    })
}

pub fn find_source(root: &Path, source_id: &str) -> Result<UgcSourceConfig, String> {
    let settings = load_ugc_settings_from_root(root, None)?;
    settings
        .sources
        .into_iter()
        .find(|s| s.id == source_id)
        .ok_or_else(|| format!("UGC_SOURCE_NOT_FOUND: Community source '{source_id}' not found"))
}

pub fn read_global_mxu_proxy(app_config: Option<&AppConfigState>) -> Option<String> {
    let state = app_config?;
    let cfg = state.config.lock().ok()?;
    cfg.pointer("/settings/proxy/url")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

pub fn get_active_token_for_requests(root: &Path) -> Result<Option<String>, String> {
    let persisted = {
        let _guard = SETTINGS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        load_persisted_settings(root)?
    };
    if !persisted.use_token {
        return Ok(None);
    }
    read_github_token(root)
}

pub fn get_token_status_from_root(root: &Path) -> Result<UgcTokenStatus, String> {
    let persisted = {
        let _guard = SETTINGS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        load_persisted_settings(root)?
    };
    let mut token = read_github_token(root)?;
    let configured = token.as_deref().is_some_and(|t| !t.trim().is_empty());
    let token_hint = token.as_deref().and_then(make_token_hint);
    if let Some(ref mut t) = token {
        t.zeroize();
    }
    Ok(UgcTokenStatus {
        configured,
        enabled: configured && persisted.use_token,
        login: if configured {
            persisted.cached_token_login
        } else {
            None
        },
        token_hint,
        backend: secret_backend_name().into(),
    })
}

pub fn update_cached_token_login(root: &Path, login: Option<String>) -> Result<(), String> {
    let _guard = SETTINGS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut persisted = load_persisted_settings(root)?;
    persisted.cached_token_login = login;
    save_persisted_settings(root, &persisted)
}

// ============================================================================
// HTTP / GraphQL / GitHub REST / Raw Client
// ============================================================================

#[derive(Clone)]
pub struct GitHubClient {
    http: reqwest::Client,
    pub endpoints: GitHubEndpoints,
}

impl GitHubClient {
    pub fn new(proxy_url: Option<&str>, endpoints: GitHubEndpoints) -> Result<Self, String> {
        let mut builder = reqwest::Client::builder()
            .user_agent("FGAA-UGC/1.0")
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30));

        if let Some(proxy) = proxy_url.map(str::trim).filter(|s| !s.is_empty()) {
            let p = reqwest::Proxy::all(proxy).map_err(|e| match current_app_lang() {
                AppLang::ZhCn => format!("UGC_PROXY_ERROR: 代理配置失败（请检查 http:// 或 socks5:// 格式）: {e}"),
                AppLang::ZhTw => format!("UGC_PROXY_ERROR: 代理設定失敗（請檢查 http:// 或 socks5:// 格式）: {e}"),
                AppLang::EnUs => format!("UGC_PROXY_ERROR: Failed to configure proxy (check http:// or socks5:// format): {e}"),
                AppLang::JaJp => format!("UGC_PROXY_ERROR: プロキシ設定に失敗しました（http:// または socks5:// 形式を確認してください）: {e}"),
                AppLang::KoKr => format!("UGC_PROXY_ERROR: 프록시 설정에 실패했습니다 (http:// 또는 socks5:// 형식을 확인하세요): {e}"),
            })?;
            builder = builder.proxy(p);
        }

        let http = builder
            .build()
            .map_err(|e| format!("UGC_HTTP_INIT_ERROR: Failed to build HTTP client: {e}"))?;
        Ok(Self { http, endpoints })
    }

    pub fn from_root(
        root: &Path,
        inherited_proxy: Option<String>,
        endpoints: GitHubEndpoints,
    ) -> Result<Self, String> {
        let settings = load_ugc_settings_from_root(root, inherited_proxy)?;
        Self::new(settings.effective_proxy.as_deref(), endpoints)
    }

    pub(crate) fn map_http_status_error(
        status: reqwest::StatusCode,
        context: &str,
        body_hint: &str,
    ) -> String {
        let trimmed_hint = body_hint.trim();
        let brief: String = trimmed_hint.chars().take(240).collect();
        match status.as_u16() {
            401 => match current_app_lang() {
                AppLang::ZhCn => format!("UGC_GITHUB_AUTH_FAILED (401): GitHub Token 无效或已过期（{context}）"),
                AppLang::ZhTw => format!("UGC_GITHUB_AUTH_FAILED (401): GitHub Token 無效或已過期（{context}）"),
                AppLang::EnUs => format!("UGC_GITHUB_AUTH_FAILED (401): GitHub Token is invalid or expired ({context})"),
                AppLang::JaJp => format!("UGC_GITHUB_AUTH_FAILED (401): GitHub Token が無効または期限切れです（{context}）"),
                AppLang::KoKr => format!("UGC_GITHUB_AUTH_FAILED (401): GitHub Token이 유효하지 않거나 만료되었습니다 ({context})"),
            },
            403 => {
                if brief.to_ascii_lowercase().contains("rate limit") {
                    match current_app_lang() {
                        AppLang::ZhCn => format!("UGC_GITHUB_RATE_LIMITED (403): GitHub API 触发速率限制，请配置 PAT 或稍后重试（{context}）"),
                        AppLang::ZhTw => format!("UGC_GITHUB_RATE_LIMITED (403): GitHub API 觸發速率限制，請設定 PAT 或稍後重試（{context}）"),
                        AppLang::EnUs => format!("UGC_GITHUB_RATE_LIMITED (403): GitHub API rate limit exceeded; configure a PAT or retry later ({context})"),
                        AppLang::JaJp => format!("UGC_GITHUB_RATE_LIMITED (403): GitHub API のレート制限に達しました。PAT を設定するか後ほど再試行してください（{context}）"),
                        AppLang::KoKr => format!("UGC_GITHUB_RATE_LIMITED (403): GitHub API 요청 한도를 초과했습니다. PAT를 설정하거나 잠시 후 다시 시도하세요 ({context})"),
                    }
                } else {
                    match current_app_lang() {
                        AppLang::ZhCn => format!("UGC_GITHUB_FORBIDDEN (403): 权限不足或请求被拒绝（{context}）"),
                        AppLang::ZhTw => format!("UGC_GITHUB_FORBIDDEN (403): 權限不足或請求遭拒（{context}）"),
                        AppLang::EnUs => format!("UGC_GITHUB_FORBIDDEN (403): Insufficient permissions or request denied ({context})"),
                        AppLang::JaJp => format!("UGC_GITHUB_FORBIDDEN (403): 権限が不足しているかリクエストが拒否されました（{context}）"),
                        AppLang::KoKr => format!("UGC_GITHUB_FORBIDDEN (403): 권한이 부족하거나 요청이 거부되었습니다 ({context})"),
                    }
                }
            }
            404 => match current_app_lang() {
                AppLang::ZhCn => format!("UGC_GITHUB_NOT_FOUND (404): 仓库、分支、目录或帖子不存在（{context}）"),
                AppLang::ZhTw => format!("UGC_GITHUB_NOT_FOUND (404): 儲存庫、分支、目錄或貼文不存在（{context}）"),
                AppLang::EnUs => format!("UGC_GITHUB_NOT_FOUND (404): Repository, branch, directory, or discussion not found ({context})"),
                AppLang::JaJp => format!("UGC_GITHUB_NOT_FOUND (404): リポジトリ、ブランチ、ディレクトリ、または投稿が見つかりません（{context}）"),
                AppLang::KoKr => format!("UGC_GITHUB_NOT_FOUND (404): 저장소, 브랜치, 디렉터리 또는 게시글을 찾을 수 없습니다 ({context})"),
            },
            _ => format!("UGC_GITHUB_HTTP_{}: {context} ({brief})", status.as_u16()),
        }
    }

    pub async fn graphql(
        &self,
        token: &str,
        query: &str,
        variables: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        register_token_for_log_redaction(token);
        let url = format!("{}/graphql", self.endpoints.api_base.trim_end_matches('/'));
        validate_outbound_url(
            &url,
            &["api.github.com"],
            self.endpoints.allow_insecure_loopback,
        )?;
        let resp = self
            .http
            .post(&url)
            .header(AUTHORIZATION, format!("Bearer {}", token.trim()))
            .header(ACCEPT, "application/vnd.github+json")
            .header(USER_AGENT, "FGAA-UGC/1.0")
            .json(&serde_json::json!({
                "query": query,
                "variables": variables,
            }))
            .send()
            .await
            .map_err(|e| match current_app_lang() {
                AppLang::ZhCn => format!("UGC_NETWORK_ERROR: 无法连接 GitHub GraphQL（请检查网络或代理设置）: {e}"),
                AppLang::ZhTw => format!("UGC_NETWORK_ERROR: 無法連線至 GitHub GraphQL（請檢查網路或代理設定）: {e}"),
                AppLang::EnUs => format!("UGC_NETWORK_ERROR: Unable to connect to GitHub GraphQL (check network or proxy settings): {e}"),
                AppLang::JaJp => format!("UGC_NETWORK_ERROR: GitHub GraphQL に接続できません（ネットワークまたはプロキシ設定を確認してください）: {e}"),
                AppLang::KoKr => format!("UGC_NETWORK_ERROR: GitHub GraphQL에 연결할 수 없습니다 (네트워크 또는 프록시 설정을 확인하세요): {e}"),
            })?;

        let status = resp.status();
        let text = resp
            .text()
            .await
            .map_err(|e| format!("UGC_NETWORK_READ_ERROR: {e}"))?;
        if !status.is_success() {
            return Err(Self::map_http_status_error(status, "GraphQL", &text));
        }
        let body: serde_json::Value =
            serde_json::from_str(&text).map_err(|e| format!("UGC_GRAPHQL_PARSE_ERROR: {e}"))?;
        if let Some(errors) = body.get("errors").and_then(|v| v.as_array()) {
            if !errors.is_empty() {
                let msgs: Vec<String> = errors
                    .iter()
                    .filter_map(|e| e.get("message").and_then(|m| m.as_str()).map(ToString::to_string))
                    .collect();
                return Err(format!("UGC_GRAPHQL_ERROR: {}", msgs.join("; ")));
            }
        }
        body.get("data")
            .cloned()
            .ok_or_else(|| "UGC_GRAPHQL_ERROR: Missing 'data' field in response".into())
    }

    pub async fn verify_token_login(&self, token: &str) -> Result<String, String> {
        let data = self
            .graphql(token, "query { viewer { login } }", serde_json::json!({}))
            .await?;
        data.pointer("/viewer/login")
            .and_then(|v| v.as_str())
            .map(ToString::to_string)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "UGC_GITHUB_AUTH_FAILED: Could not resolve viewer.login".into())
    }

    pub async fn fetch_default_branch(
        &self,
        owner: &str,
        repo: &str,
        token: Option<&str>,
    ) -> Result<String, String> {
        let url = format!(
            "{}/repos/{}/{}",
            self.endpoints.api_base.trim_end_matches('/'),
            owner,
            repo
        );
        validate_outbound_url(
            &url,
            &["api.github.com"],
            self.endpoints.allow_insecure_loopback,
        )?;
        let mut req = self
            .http
            .get(&url)
            .header(ACCEPT, "application/vnd.github+json")
            .header(USER_AGENT, "FGAA-UGC/1.0");
        if let Some(t) = token.map(str::trim).filter(|s| !s.is_empty()) {
            register_token_for_log_redaction(t);
            req = req.header(AUTHORIZATION, format!("Bearer {t}"));
        }
        let resp = req
            .send()
            .await
            .map_err(|e| match current_app_lang() {
                AppLang::ZhCn => format!("UGC_NETWORK_ERROR: 无法访问 GitHub 仓库元数据: {e}"),
                AppLang::ZhTw => format!("UGC_NETWORK_ERROR: 無法存取 GitHub 儲存庫中繼資料: {e}"),
                AppLang::EnUs => format!("UGC_NETWORK_ERROR: Failed to access GitHub repository metadata: {e}"),
                AppLang::JaJp => format!("UGC_NETWORK_ERROR: GitHub リポジトリのメタデータにアクセスできません: {e}"),
                AppLang::KoKr => format!("UGC_NETWORK_ERROR: GitHub 저장소 메타데이터에 접근할 수 없습니다: {e}"),
            })?;
        let status = resp.status();
        let text = resp.text().await.map_err(|e| format!("UGC_NETWORK_READ_ERROR: {e}"))?;
        if !status.is_success() {
            return Err(Self::map_http_status_error(status, "fetch_default_branch", &text));
        }
        let json: serde_json::Value =
            serde_json::from_str(&text).map_err(|e| format!("UGC_API_PARSE_ERROR: {e}"))?;
        json.get("default_branch")
            .and_then(|v| v.as_str())
            .map(ToString::to_string)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "UGC_API_PARSE_ERROR: Missing default_branch".into())
    }

    /// Resolves ambiguous `/tree/<ref>/<subpath>` when branch names contain `/`
    /// (e.g. `feature/event-2026/parties`).
    pub async fn resolve_repo_ref_with_branch_disambiguation(
        &self,
        repo_ref: &GitHubRepoRef,
        token: Option<&str>,
    ) -> Result<(GitHubRepoRef, String), String> {
        let clean = validate_repo_ref(repo_ref)?;
        if let Some(r) = clean.r#ref.clone() {
            // Try the direct ref first; if 404 and subpath is non-empty, try extending ref with subpath segments.
            match self
                .fetch_commit_head(&clean.owner, &clean.repo, &r, None, token)
                .await
            {
                Ok(_) => return Ok((clean, r)),
                Err(first_err) if !clean.subpath.is_empty() && first_err.contains("404") => {
                    let sub_parts: Vec<&str> = clean.subpath.split('/').collect();
                    let mut candidate_ref = r.clone();
                    for idx in 0..sub_parts.len() {
                        candidate_ref.push('/');
                        candidate_ref.push_str(sub_parts[idx]);
                        if self
                            .fetch_commit_head(&clean.owner, &clean.repo, &candidate_ref, None, token)
                            .await
                            .is_ok()
                        {
                            let new_subpath = sub_parts[idx + 1..].join("/");
                            let updated = validate_repo_ref(&GitHubRepoRef {
                                owner: clean.owner.clone(),
                                repo: clean.repo.clone(),
                                r#ref: Some(candidate_ref.clone()),
                                subpath: new_subpath,
                                canonical_url: String::new(),
                            })?;
                            return Ok((updated, candidate_ref));
                        }
                    }
                    Err(first_err)
                }
                Err(err) => Err(err),
            }
        } else {
            let default_branch = self
                .fetch_default_branch(&clean.owner, &clean.repo, token)
                .await?;
            Ok((clean, default_branch))
        }
    }

    pub async fn fetch_commit_head(
        &self,
        owner: &str,
        repo: &str,
        git_ref: &str,
        if_none_match: Option<&str>,
        token: Option<&str>,
    ) -> Result<CommitHeadResult, String> {
        let encoded_ref = urlencoding::encode(git_ref);
        let url = format!(
            "{}/repos/{}/{}/commits/{}",
            self.endpoints.api_base.trim_end_matches('/'),
            owner,
            repo,
            encoded_ref
        );
        validate_outbound_url(
            &url,
            &["api.github.com"],
            self.endpoints.allow_insecure_loopback,
        )?;
        let mut req = self
            .http
            .get(&url)
            .header(ACCEPT, "application/vnd.github+json")
            .header(USER_AGENT, "FGAA-UGC/1.0");
        if let Some(etag) = if_none_match.map(str::trim).filter(|s| !s.is_empty()) {
            req = req.header(IF_NONE_MATCH, etag);
        }
        if let Some(t) = token.map(str::trim).filter(|s| !s.is_empty()) {
            register_token_for_log_redaction(t);
            req = req.header(AUTHORIZATION, format!("Bearer {t}"));
        }
        let resp = req
            .send()
            .await
            .map_err(|e| match current_app_lang() {
                AppLang::ZhCn => format!("UGC_NETWORK_ERROR: 无法获取仓库提交信息: {e}"),
                AppLang::ZhTw => format!("UGC_NETWORK_ERROR: 無法取得儲存庫提交資訊: {e}"),
                AppLang::EnUs => format!("UGC_NETWORK_ERROR: Failed to fetch repository commit info: {e}"),
                AppLang::JaJp => format!("UGC_NETWORK_ERROR: リポジトリのコミット情報を取得できません: {e}"),
                AppLang::KoKr => format!("UGC_NETWORK_ERROR: 저장소 커밋 정보를 가져올 수 없습니다: {e}"),
            })?;
        let status = resp.status();
        let etag = resp
            .headers()
            .get(ETAG)
            .and_then(|v| v.to_str().ok())
            .map(ToString::to_string);
        if status == reqwest::StatusCode::NOT_MODIFIED {
            return Ok(CommitHeadResult {
                not_modified: true,
                commit_sha: None,
                tree_sha: None,
                etag,
            });
        }
        let text = resp.text().await.map_err(|e| format!("UGC_NETWORK_READ_ERROR: {e}"))?;
        if !status.is_success() {
            return Err(Self::map_http_status_error(status, "fetch_commit_head", &text));
        }
        let json: serde_json::Value =
            serde_json::from_str(&text).map_err(|e| format!("UGC_API_PARSE_ERROR: {e}"))?;
        let commit_sha = json
            .get("sha")
            .and_then(|v| v.as_str())
            .map(ToString::to_string)
            .ok_or_else(|| "UGC_API_PARSE_ERROR: Missing commit sha".to_string())?;
        let tree_sha = json
            .pointer("/commit/tree/sha")
            .and_then(|v| v.as_str())
            .map(ToString::to_string)
            .unwrap_or_else(|| commit_sha.clone());
        Ok(CommitHeadResult {
            not_modified: false,
            commit_sha: Some(commit_sha),
            tree_sha: Some(tree_sha),
            etag,
        })
    }

    /// Fetches recursive git tree and filters strictly to safe blob files under `subpath`.
    /// Skips symlinks (`120000`), submodules (`160000`), and non-blobs. Enforces `RepoFetchLimits::STANDARD`.
    pub async fn fetch_subtree_blobs(
        &self,
        owner: &str,
        repo: &str,
        tree_sha: &str,
        subpath: &str,
        token: Option<&str>,
    ) -> Result<(Vec<GitTreeBlob>, Vec<String>), String> {
        self.fetch_subtree_blobs_with_limits(
            owner,
            repo,
            tree_sha,
            subpath,
            token,
            RepoFetchLimits::STANDARD,
        )
        .await
    }

    /// Parameterized version of `fetch_subtree_blobs` enforcing custom `RepoFetchLimits`
    /// (e.g. `RepoFetchLimits::WIKI_LOCALIZATION` with 2,000 files).
    pub async fn fetch_subtree_blobs_with_limits(
        &self,
        owner: &str,
        repo: &str,
        tree_sha: &str,
        subpath: &str,
        token: Option<&str>,
        limits: RepoFetchLimits,
    ) -> Result<(Vec<GitTreeBlob>, Vec<String>), String> {
        let clean_subpath = normalize_relative_subpath(subpath)?;
        let url = format!(
            "{}/repos/{}/{}/git/trees/{}?recursive=1",
            self.endpoints.api_base.trim_end_matches('/'),
            owner,
            repo,
            urlencoding::encode(tree_sha)
        );
        validate_outbound_url(
            &url,
            &["api.github.com"],
            self.endpoints.allow_insecure_loopback,
        )?;
        let mut req = self
            .http
            .get(&url)
            .header(ACCEPT, "application/vnd.github+json")
            .header(USER_AGENT, "FGAA-UGC/1.0");
        if let Some(t) = token.map(str::trim).filter(|s| !s.is_empty()) {
            register_token_for_log_redaction(t);
            req = req.header(AUTHORIZATION, format!("Bearer {t}"));
        }
        let resp = req
            .send()
            .await
            .map_err(|e| match current_app_lang() {
                AppLang::ZhCn => format!("UGC_NETWORK_ERROR: 无法读取仓库目录树: {e}"),
                AppLang::ZhTw => format!("UGC_NETWORK_ERROR: 無法讀取儲存庫目錄樹: {e}"),
                AppLang::EnUs => format!("UGC_NETWORK_ERROR: Failed to read repository directory tree: {e}"),
                AppLang::JaJp => format!("UGC_NETWORK_ERROR: リポジトリのディレクトリツリーを読み取れません: {e}"),
                AppLang::KoKr => format!("UGC_NETWORK_ERROR: 저장소 디렉터리 트리를 읽을 수 없습니다: {e}"),
            })?;
        let status = resp.status();
        let text = resp.text().await.map_err(|e| format!("UGC_NETWORK_READ_ERROR: {e}"))?;
        if !status.is_success() {
            return Err(Self::map_http_status_error(status, "fetch_subtree_blobs", &text));
        }
        let json: serde_json::Value =
            serde_json::from_str(&text).map_err(|e| format!("UGC_API_PARSE_ERROR: {e}"))?;
        let entries = json
            .get("tree")
            .and_then(|v| v.as_array())
            .ok_or_else(|| "UGC_API_PARSE_ERROR: Missing tree array".to_string())?;

        let prefix = if clean_subpath.is_empty() {
            String::new()
        } else {
            format!("{clean_subpath}/")
        };

        let mut blobs = Vec::new();
        let mut warnings = Vec::new();
        for entry in entries {
            let Some(raw_path) = entry.get("path").and_then(|v| v.as_str()) else {
                continue;
            };
            let rel_path = if prefix.is_empty() {
                raw_path
            } else if let Some(stripped) = raw_path.strip_prefix(&prefix) {
                stripped
            } else {
                continue;
            };

            let item_type = entry.get("type").and_then(|v| v.as_str()).unwrap_or("");
            let mode = entry.get("mode").and_then(|v| v.as_str()).unwrap_or("");
            if mode == "120000" {
                warnings.push(match current_app_lang() {
                    AppLang::ZhCn => format!("已跳过符号链接: {rel_path}"),
                    AppLang::ZhTw => format!("已略過符號連結: {rel_path}"),
                    AppLang::EnUs => format!("Skipped symlink: {rel_path}"),
                    AppLang::JaJp => format!("シンボリックリンクをスキップしました: {rel_path}"),
                    AppLang::KoKr => format!("심볼릭 링크를 건너뛰었습니다: {rel_path}"),
                });
                continue;
            }
            if mode == "160000" || item_type == "commit" {
                warnings.push(match current_app_lang() {
                    AppLang::ZhCn => format!("已跳过子模块: {rel_path}"),
                    AppLang::ZhTw => format!("已略過子模組: {rel_path}"),
                    AppLang::EnUs => format!("Skipped submodule: {rel_path}"),
                    AppLang::JaJp => format!("サブモジュールをスキップしました: {rel_path}"),
                    AppLang::KoKr => format!("서브모듈을 건너뛰었습니다: {rel_path}"),
                });
                continue;
            }
            if item_type != "blob" {
                continue;
            }
            let normalized = match normalize_relative_subpath(rel_path) {
                Ok(p) if !p.is_empty() => p,
                _ => {
                    warnings.push(match current_app_lang() {
                        AppLang::ZhCn => format!("已跳过不安全路径: {rel_path}"),
                        AppLang::ZhTw => format!("已略過不安全路徑: {rel_path}"),
                        AppLang::EnUs => format!("Skipped unsafe path: {rel_path}"),
                        AppLang::JaJp => format!("安全でないパスをスキップしました: {rel_path}"),
                        AppLang::KoKr => format!("안전하지 않은 경로를 건너뛰었습니다: {rel_path}"),
                    });
                    continue;
                }
            };
            let sha = entry
                .get("sha")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let size = entry.get("size").and_then(|v| v.as_u64());
            blobs.push(GitTreeBlob {
                path: normalized,
                sha,
                size,
            });
            if blobs.len() > limits.max_repo_files {
                let max_files = limits.max_repo_files;
                return Err(match current_app_lang() {
                    AppLang::ZhCn => format!("UGC_REPO_TOO_MANY_FILES: 目标目录文件数超过上限（{max_files}）"),
                    AppLang::ZhTw => format!("UGC_REPO_TOO_MANY_FILES: 目標目錄檔案數超過上限（{max_files}）"),
                    AppLang::EnUs => format!("UGC_REPO_TOO_MANY_FILES: Target directory file count exceeds limit ({max_files})"),
                    AppLang::JaJp => format!("UGC_REPO_TOO_MANY_FILES: 対象ディレクトリのファイル数が上限（{max_files}）を超えています"),
                    AppLang::KoKr => format!("UGC_REPO_TOO_MANY_FILES: 대상 디렉터리의 파일 수가 한도({max_files})를 초과했습니다"),
                });
            }
        }
        blobs.sort_by(|a, b| a.path.cmp(&b.path));
        Ok((blobs, warnings))
    }

    pub async fn fetch_raw_file(
        &self,
        owner: &str,
        repo: &str,
        commit_sha: &str,
        repo_relative_path: &str,
        token: Option<&str>,
        total_fetched_bytes: &mut usize,
    ) -> Result<Vec<u8>, String> {
        self.fetch_raw_file_with_limits(
            owner,
            repo,
            commit_sha,
            repo_relative_path,
            token,
            total_fetched_bytes,
            RepoFetchLimits::STANDARD,
        )
        .await
    }

    pub async fn fetch_raw_file_with_limits(
        &self,
        owner: &str,
        repo: &str,
        commit_sha: &str,
        repo_relative_path: &str,
        token: Option<&str>,
        total_fetched_bytes: &mut usize,
        limits: RepoFetchLimits,
    ) -> Result<Vec<u8>, String> {
        let bytes = self
            .fetch_raw_file_bytes_limited(
                owner,
                repo,
                commit_sha,
                repo_relative_path,
                token,
                limits.max_single_file_bytes,
                Some((
                    *total_fetched_bytes,
                    limits.max_total_fetch_bytes,
                )),
            )
            .await?;
        *total_fetched_bytes += bytes.len();
        if *total_fetched_bytes > limits.max_total_fetch_bytes {
            let max_total = limits.max_total_fetch_bytes;
            return Err(match current_app_lang() {
                AppLang::ZhCn => format!("UGC_FETCH_SIZE_LIMIT: 单次拉取总大小超过 {max_total} bytes 上限"),
                AppLang::ZhTw => format!("UGC_FETCH_SIZE_LIMIT: 單次拉取總大小超過 {max_total} bytes 上限"),
                AppLang::EnUs => format!("UGC_FETCH_SIZE_LIMIT: Total single fetch size exceeds {max_total} bytes limit"),
                AppLang::JaJp => format!("UGC_FETCH_SIZE_LIMIT: 1 回の取得合計サイズが上限（{max_total} bytes）を超えています"),
                AppLang::KoKr => format!("UGC_FETCH_SIZE_LIMIT: 단일 가져오기 총 크기가 {max_total} bytes 한도를 초과했습니다"),
            });
        }
        Ok(bytes)
    }

    /// Concurrency-safe raw file fetcher enforcing a single-file size limit (and optional cumulative pre-check).
    pub async fn fetch_raw_file_bytes_limited(
        &self,
        owner: &str,
        repo: &str,
        commit_sha: &str,
        repo_relative_path: &str,
        token: Option<&str>,
        max_single_file_bytes: usize,
        cumulative_limit: Option<(usize, usize)>,
    ) -> Result<Vec<u8>, String> {
        let safe_path = normalize_relative_subpath(repo_relative_path)?;
        if safe_path.is_empty() {
            return Err("UGC_INVALID_PATH: Empty file path".into());
        }
        let encoded_path = safe_path
            .split('/')
            .map(|seg| urlencoding::encode(seg).into_owned())
            .collect::<Vec<_>>()
            .join("/");
        let url = format!(
            "{}/{}/{}/{}/{}",
            self.endpoints.raw_base.trim_end_matches('/'),
            owner,
            repo,
            urlencoding::encode(commit_sha),
            encoded_path
        );
        validate_outbound_url(
            &url,
            &["raw.githubusercontent.com"],
            self.endpoints.allow_insecure_loopback,
        )?;
        let mut req = self.http.get(&url).header(USER_AGENT, "FGAA-UGC/1.0");
        if let Some(t) = token.map(str::trim).filter(|s| !s.is_empty()) {
            register_token_for_log_redaction(t);
            req = req.header(AUTHORIZATION, format!("Bearer {t}"));
        }
        let resp = req
            .send()
            .await
            .map_err(|e| match current_app_lang() {
                AppLang::ZhCn => format!("UGC_NETWORK_ERROR: 无法下载文件 {safe_path}: {e}"),
                AppLang::ZhTw => format!("UGC_NETWORK_ERROR: 無法下載檔案 {safe_path}: {e}"),
                AppLang::EnUs => format!("UGC_NETWORK_ERROR: Failed to download file {safe_path}: {e}"),
                AppLang::JaJp => format!("UGC_NETWORK_ERROR: ファイル {safe_path} のダウンロードに失敗しました: {e}"),
                AppLang::KoKr => format!("UGC_NETWORK_ERROR: 파일 {safe_path} 다운로드에 실패했습니다: {e}"),
            })?;
        let status = resp.status();
        if !status.is_success() {
            let text = resp.text().await.unwrap_or_default();
            return Err(Self::map_http_status_error(status, &safe_path, &text));
        }
        if let Some(cl) = resp.content_length() {
            if cl as usize > max_single_file_bytes {
                return Err(match current_app_lang() {
                    AppLang::ZhCn => format!("UGC_FILE_TOO_LARGE: 文件 '{safe_path}' 超过单文件 {max_single_file_bytes} bytes 上限"),
                    AppLang::ZhTw => format!("UGC_FILE_TOO_LARGE: 檔案 '{safe_path}' 超過單檔案 {max_single_file_bytes} bytes 上限"),
                    AppLang::EnUs => format!("UGC_FILE_TOO_LARGE: File '{safe_path}' exceeds per-file {max_single_file_bytes} bytes limit"),
                    AppLang::JaJp => format!("UGC_FILE_TOO_LARGE: ファイル '{safe_path}' が単一ファイルの上限（{max_single_file_bytes} bytes）を超えています"),
                    AppLang::KoKr => format!("UGC_FILE_TOO_LARGE: 파일 '{safe_path}'이(가) 단일 파일 한도({max_single_file_bytes} bytes)를 초과했습니다"),
                });
            }
            if let Some((current_total, max_total)) = cumulative_limit {
                if current_total + (cl as usize) > max_total {
                    return Err(match current_app_lang() {
                        AppLang::ZhCn => format!("UGC_FETCH_SIZE_LIMIT: 单次拉取总大小超过 {max_total} bytes 上限"),
                        AppLang::ZhTw => format!("UGC_FETCH_SIZE_LIMIT: 單次拉取總大小超過 {max_total} bytes 上限"),
                        AppLang::EnUs => format!("UGC_FETCH_SIZE_LIMIT: Total single fetch size exceeds {max_total} bytes limit"),
                        AppLang::JaJp => format!("UGC_FETCH_SIZE_LIMIT: 1 回の取得合計サイズが上限（{max_total} bytes）を超えています"),
                        AppLang::KoKr => format!("UGC_FETCH_SIZE_LIMIT: 단일 가져오기 총 크기가 {max_total} bytes 한도를 초과했습니다"),
                    });
                }
            }
        }
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| format!("UGC_NETWORK_READ_ERROR: {e}"))?;
        if bytes.len() > max_single_file_bytes {
            return Err(match current_app_lang() {
                AppLang::ZhCn => format!("UGC_FILE_TOO_LARGE: 文件 '{safe_path}' 超过单文件 {max_single_file_bytes} bytes 上限"),
                AppLang::ZhTw => format!("UGC_FILE_TOO_LARGE: 檔案 '{safe_path}' 超過單檔案 {max_single_file_bytes} bytes 上限"),
                AppLang::EnUs => format!("UGC_FILE_TOO_LARGE: File '{safe_path}' exceeds per-file {max_single_file_bytes} bytes limit"),
                AppLang::JaJp => format!("UGC_FILE_TOO_LARGE: ファイル '{safe_path}' が単一ファイルの上限（{max_single_file_bytes} bytes）を超えています"),
                AppLang::KoKr => format!("UGC_FILE_TOO_LARGE: 파일 '{safe_path}'이(가) 단일 파일 한도({max_single_file_bytes} bytes)를 초과했습니다"),
            });
        }
        Ok(bytes.to_vec())
    }

    pub async fn fetch_public_html(&self, url: &str) -> Result<(u16, String), String> {
        validate_outbound_url(
            url,
            &["github.com"],
            self.endpoints.allow_insecure_loopback,
        )?;
        let resp = self
            .http
            .get(url)
            .header(ACCEPT, "text/html,application/xhtml+xml")
            .header(USER_AGENT, "Mozilla/5.0 FGAA-UGC/1.0")
            .send()
            .await
            .map_err(|e| match current_app_lang() {
                AppLang::ZhCn => format!("UGC_NETWORK_ERROR: 无法访问 GitHub 公开页面: {e}"),
                AppLang::ZhTw => format!("UGC_NETWORK_ERROR: 無法存取 GitHub 公開頁面: {e}"),
                AppLang::EnUs => format!("UGC_NETWORK_ERROR: Failed to access GitHub public page: {e}"),
                AppLang::JaJp => format!("UGC_NETWORK_ERROR: GitHub 公開ページにアクセスできません: {e}"),
                AppLang::KoKr => format!("UGC_NETWORK_ERROR: GitHub 공개 페이지에 접근할 수 없습니다: {e}"),
            })?;
        let status = resp.status().as_u16();
        let body = resp
            .text()
            .await
            .map_err(|e| format!("UGC_NETWORK_READ_ERROR: {e}"))?;
        Ok((status, body))
    }

    pub async fn fetch_attachment_bytes(&self, raw_url: &str) -> Result<Vec<u8>, String> {
        self.fetch_attachment_bytes_limited(raw_url, MAX_TOTAL_FETCH_BYTES)
            .await
    }

    pub async fn fetch_attachment_bytes_limited(
        &self,
        raw_url: &str,
        max_bytes: usize,
    ) -> Result<Vec<u8>, String> {
        validate_attachment_url(raw_url, self.endpoints.allow_insecure_loopback)?;
        let resp = self
            .http
            .get(raw_url)
            .header(USER_AGENT, "FGAA-UGC/1.0")
            .send()
            .await
            .map_err(|e| match current_app_lang() {
                AppLang::ZhCn => format!("UGC_NETWORK_ERROR: 无法下载附件: {e}"),
                AppLang::ZhTw => format!("UGC_NETWORK_ERROR: 無法下載附件: {e}"),
                AppLang::EnUs => format!("UGC_NETWORK_ERROR: Failed to download attachment: {e}"),
                AppLang::JaJp => format!("UGC_NETWORK_ERROR: 添付ファイルのダウンロードに失敗しました: {e}"),
                AppLang::KoKr => format!("UGC_NETWORK_ERROR: 첨부 파일 다운로드에 실패했습니다: {e}"),
            })?;
        let status = resp.status();
        if !status.is_success() {
            let text = resp.text().await.unwrap_or_default();
            return Err(Self::map_http_status_error(status, "attachment", &text));
        }
        if let Some(cl) = resp.content_length() {
            if cl as usize > max_bytes {
                return Err(format!(
                    "UGC_ATTACHMENT_TOO_LARGE: Attachment size exceeds {max_bytes} bytes limit"
                ));
            }
        }
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| format!("UGC_NETWORK_READ_ERROR: {e}"))?;
        if bytes.len() > max_bytes {
            return Err(format!(
                "UGC_ATTACHMENT_TOO_LARGE: Attachment size exceeds {max_bytes} bytes limit"
            ));
        }
        Ok(bytes.to_vec())
    }
}

pub async fn save_and_verify_token(
    root: &Path,
    token: &str,
    inherited_proxy: Option<String>,
    endpoints: GitHubEndpoints,
) -> Result<UgcTokenStatus, String> {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return Err(tr(
            "UGC_TOKEN_EMPTY: GitHub Token 不能为空",
            "UGC_TOKEN_EMPTY: GitHub Token 不能為空",
            "UGC_TOKEN_EMPTY: GitHub Token cannot be empty",
            "UGC_TOKEN_EMPTY: GitHub Token を空にすることはできません",
            "UGC_TOKEN_EMPTY: GitHub Token은 비워 둘 수 없습니다",
        )
        .into());
    }
    register_token_for_log_redaction(trimmed);
    let client = GitHubClient::from_root(root, inherited_proxy, endpoints)?;
    let login = client.verify_token_login(trimmed).await?;
    write_github_token(root, trimmed)?;
    update_cached_token_login(root, Some(login))?;
    get_token_status_from_root(root)
}

pub fn clear_token_from_root(root: &Path) -> Result<UgcTokenStatus, String> {
    delete_github_token(root)?;
    update_cached_token_login(root, None)?;
    get_token_status_from_root(root)
}

pub async fn test_source_connection(
    root: &Path,
    source_id: &str,
    category_kind: &str,
    inherited_proxy: Option<String>,
    endpoints: GitHubEndpoints,
) -> Result<UgcTestSourceResult, String> {
    let source = find_source(root, source_id)?;
    let category_name = match category_kind {
        "party" => source.party_category.as_str(),
        "skill" => source.skill_category.as_str(),
        "localization" => source.localization_category.as_str(),
        "navigation" => source.navigation_category.as_str(),
        other => return Err(format!("UGC_INVALID_KIND: Unknown category kind '{other}'")),
    };
    let client = GitHubClient::from_root(root, inherited_proxy, endpoints)?;
    let token = get_active_token_for_requests(root)?;

    if let Some(tok) = token.as_deref() {
        let query = r#"
            query($owner: String!, $repo: String!) {
              repository(owner: $owner, name: $repo) {
                nameWithOwner
                discussionCategories(first: 50) {
                  nodes { id name slug }
                }
              }
            }
        "#;
        let data = client
            .graphql(
                tok,
                query,
                serde_json::json!({ "owner": source.owner, "repo": source.repo }),
            )
            .await?;
        let repo_obj = data.get("repository").filter(|v| !v.is_null());
        if repo_obj.is_none() {
            let owner = &source.owner;
            let repo = &source.repo;
            return Ok(UgcTestSourceResult {
                ok: false,
                mode: "graphql".into(),
                message: match current_app_lang() {
                    AppLang::ZhCn => format!("未找到仓库 {owner}/{repo}"),
                    AppLang::ZhTw => format!("找不到儲存庫 {owner}/{repo}"),
                    AppLang::EnUs => format!("Repository {owner}/{repo} not found"),
                    AppLang::JaJp => format!("リポジトリ {owner}/{repo} が見つかりません"),
                    AppLang::KoKr => format!("저장소 {owner}/{repo}을(를) 찾을 수 없습니다"),
                },
                category_found: false,
            });
        }
        let nodes = data
            .pointer("/repository/discussionCategories/nodes")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let found = nodes.iter().any(|n| {
            let name = n.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let slug = n.get("slug").and_then(|v| v.as_str()).unwrap_or("");
            name.eq_ignore_ascii_case(category_name) || slug.eq_ignore_ascii_case(category_name)
        });
        Ok(UgcTestSourceResult {
            ok: true,
            mode: "graphql".into(),
            message: if found {
                match current_app_lang() {
                    AppLang::ZhCn => format!("连接成功（GraphQL），已匹配分类「{category_name}」"),
                    AppLang::ZhTw => format!("連線成功（GraphQL），已符合分類「{category_name}」"),
                    AppLang::EnUs => format!("Connected (GraphQL), matched category \"{category_name}\""),
                    AppLang::JaJp => format!("接続成功（GraphQL）、カテゴリ「{category_name}」に一致しました"),
                    AppLang::KoKr => format!("연결 성공 (GraphQL), 카테고리 \"{category_name}\" 일치"),
                }
            } else {
                match current_app_lang() {
                    AppLang::ZhCn => format!("仓库连接成功（GraphQL），但未找到分类「{category_name}」"),
                    AppLang::ZhTw => format!("儲存庫連線成功（GraphQL），但找不到分類「{category_name}」"),
                    AppLang::EnUs => format!("Repository connected (GraphQL), but category \"{category_name}\" was not found"),
                    AppLang::JaJp => format!("リポジトリへの接続に成功しました（GraphQL）が、カテゴリ「{category_name}」が見つかりません"),
                    AppLang::KoKr => format!("저장소에 연결되었지만 (GraphQL), 카테고리 \"{category_name}\"을(를) 찾을 수 없습니다"),
                }
            },
            category_found: found,
        })
    } else {
        let slug = urlencoding::encode(category_name);
        let url = format!(
            "{}/{}/{}/discussions/categories/{}",
            client.endpoints.web_base.trim_end_matches('/'),
            source.owner,
            source.repo,
            slug
        );
        let (status, _html) = client.fetch_public_html(&url).await?;
        if status == 200 {
            return Ok(UgcTestSourceResult {
                ok: true,
                mode: "public_html".into(),
                message: match current_app_lang() {
                    AppLang::ZhCn => format!("公开页面连接成功（游客模式），分类「{category_name}」可访问"),
                    AppLang::ZhTw => format!("公開頁面連線成功（訪客模式），分類「{category_name}」可存取"),
                    AppLang::EnUs => format!("Public page connected (guest mode), category \"{category_name}\" is accessible"),
                    AppLang::JaJp => format!("公開ページへの接続に成功しました（ゲストモード）、カテゴリ「{category_name}」にアクセス可能です"),
                    AppLang::KoKr => format!("공개 페이지 연결 성공 (게스트 모드), 카테고리 \"{category_name}\"에 접근 가능합니다"),
                },
                category_found: true,
            });
        }
        // Fallback check repository discussions root
        let root_url = format!(
            "{}/{}/{}/discussions",
            client.endpoints.web_base.trim_end_matches('/'),
            source.owner,
            source.repo
        );
        let (root_status, _html) = client.fetch_public_html(&root_url).await?;
        let owner = &source.owner;
        let repo = &source.repo;
        Ok(UgcTestSourceResult {
            ok: root_status == 200,
            mode: "public_html".into(),
            message: if root_status == 200 {
                match current_app_lang() {
                    AppLang::ZhCn => format!("Discussions 公开页可访问，但分类「{category_name}」返回 HTTP {status}"),
                    AppLang::ZhTw => format!("Discussions 公開頁可存取，但分類「{category_name}」回傳 HTTP {status}"),
                    AppLang::EnUs => format!("Discussions public page is accessible, but category \"{category_name}\" returned HTTP {status}"),
                    AppLang::JaJp => format!("Discussions 公開ページにはアクセスできますが、カテゴリ「{category_name}」が HTTP {status} を返しました"),
                    AppLang::KoKr => format!("Discussions 공개 페이지에 접근 가능하지만 카테고리 \"{category_name}\"이(가) HTTP {status}을(를) 반환했습니다"),
                }
            } else {
                match current_app_lang() {
                    AppLang::ZhCn => format!("无法访问 {owner}/{repo} Discussions（HTTP {root_status}）"),
                    AppLang::ZhTw => format!("無法存取 {owner}/{repo} Discussions（HTTP {root_status}）"),
                    AppLang::EnUs => format!("Unable to access {owner}/{repo} Discussions (HTTP {root_status})"),
                    AppLang::JaJp => format!("{owner}/{repo} の Discussions にアクセスできません（HTTP {root_status}）"),
                    AppLang::KoKr => format!("{owner}/{repo} Discussions에 접근할 수 없습니다 (HTTP {root_status})"),
                }
            },
            category_found: false,
        })
    }
}

// ============================================================================
// Tauri Commands (§6.1)
// ============================================================================

#[tauri::command]
pub async fn fgaa_ugc_get_settings(
    app_config: tauri::State<'_, std::sync::Arc<AppConfigState>>,
) -> Result<UgcSettings, String> {
    let inherited = read_global_mxu_proxy(Some(&app_config));
    tauri::async_runtime::spawn_blocking(move || {
        let root = storage_root()?;
        load_ugc_settings_from_root(&root, inherited)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_ugc_save_settings(
    app_config: tauri::State<'_, std::sync::Arc<AppConfigState>>,
    settings: UgcSettings,
) -> Result<UgcSettings, String> {
    let inherited = read_global_mxu_proxy(Some(&app_config));
    tauri::async_runtime::spawn_blocking(move || {
        let root = storage_root()?;
        save_ugc_settings_to_root(&root, settings, inherited)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_ugc_token_status() -> Result<UgcTokenStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = storage_root()?;
        get_token_status_from_root(&root)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_ugc_save_token(
    app_config: tauri::State<'_, std::sync::Arc<AppConfigState>>,
    token: String,
) -> Result<UgcTokenStatus, String> {
    let inherited = read_global_mxu_proxy(Some(&app_config));
    let root = tauri::async_runtime::spawn_blocking(storage_root)
        .await
        .map_err(|e| e.to_string())??;
    save_and_verify_token(&root, &token, inherited, GitHubEndpoints::default()).await
}

#[tauri::command]
pub async fn fgaa_ugc_clear_token() -> Result<UgcTokenStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = storage_root()?;
        clear_token_from_root(&root)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_ugc_test_source(
    app_config: tauri::State<'_, std::sync::Arc<AppConfigState>>,
    source_id: String,
    category_kind: String,
) -> Result<UgcTestSourceResult, String> {
    let inherited = read_global_mxu_proxy(Some(&app_config));
    let root = tauri::async_runtime::spawn_blocking(storage_root)
        .await
        .map_err(|e| e.to_string())??;
    test_source_connection(
        &root,
        &source_id,
        &category_kind,
        inherited,
        GitHubEndpoints::default(),
    )
    .await
}
