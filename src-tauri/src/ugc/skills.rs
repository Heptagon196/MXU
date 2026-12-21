//! External declarative AI Skill persistence, strict static security validation,
//! GitHub repository single/multi-skill discovery, and privilege-audited updates.

use crate::app_lang::{current_app_lang, tr, AppLang};
use crate::commands::app_config::AppConfigState;
use crate::fgaa_storage::{atomic_write, storage_root};
use crate::ugc::github::{
    compute_subtree_fingerprint, get_active_token_for_requests, normalize_relative_subpath,
    read_global_mxu_proxy, sha256_hex, validate_repo_ref, GitHubClient, GitHubEndpoints,
    GitHubRepoRef, GitTreeBlob,
};
use chrono::Utc;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

static SKILLS_LOCK: Mutex<()> = Mutex::new(());

pub const MAX_MANIFEST_BYTES: usize = 16 * 1024;
pub const MAX_SKILL_MD_BYTES: usize = 64 * 1024;
pub const MAX_REFERENCES_TOTAL_BYTES: usize = 256 * 1024;
pub const MAX_REFERENCE_FILES: usize = 5;

/// Permanently reserved IDs of FGAA's 12 built-in AI skills.
pub const BUILTIN_SKILL_IDS: &[&str] = &[
    "audit_account",
    "calculate_budget",
    "compare_routes",
    "compose_battle",
    "extract_guide",
    "find_and_adapt_team",
    "optimize_battle",
    "orchestrate_plan_and_tasks",
    "review_and_recalculate",
    "understand_goal",
    "verify_battle",
    "verify_events",
];

/// Forbidden manifest fields (declarative-only enforcement, §5.3).
pub const FORBIDDEN_MANIFEST_FIELDS: &[&str] = &[
    "apiKey",
    "secret",
    "token",
    "authorization",
    "script",
    "command",
    "exec",
    "shell",
    "code",
    "entry",
    "binary",
    "mcpServer",
];

/// Allowed declarative effects (§5.3). `privileged_game_read` and `privileged_game_input` are banned.
pub const ALLOWED_SKILL_EFFECTS: &[&str] = &[
    "local_read",
    "local_compute",
    "draft_write",
    "network_public_read",
];

/// Hard-banned tool names aligned with `toolRegistry.ts::FORBIDDEN_TOOL_NAMES`
/// plus privileged game control/capture tools.
pub const FORBIDDEN_SKILL_TOOLS: &[&str] = &[
    "bash",
    "shell",
    "exec",
    "terminal",
    "fs.read",
    "fs.write",
    "file.read",
    "file.write",
    "eval",
    "adb.shell",
    "adb.tap",
    "device.clickRaw",
    "http.fetchAny",
    "game.capture",
    "game.click",
    "battle.traceDiff",
];

const FORBIDDEN_TOOL_PREFIXES: &[&str] = &[
    "game.", "adb.", "device.", "shell.", "fs.", "file.", "exec.",
];

/// Known non-privileged FGAA host tools (synced with `src/fgaa/ai/*.ts`).
pub const KNOWN_ALLOWED_HOST_TOOLS: &[&str] = &[
    "memory.read",
    "memory.propose",
    "constraints.resolve",
    "account.coverage",
    "roster.search",
    "inventory.items",
    "equipment.search",
    "boards.inspect",
    "boards.compare",
    "scan.propose",
    "catalog.resolve",
    "catalog.effects",
    "guide.extract",
    "teams.search",
    "teams.get",
    "teams.match",
    "teams.substitute",
    "support.derive",
    "battle.draft",
    "battle.patch",
    "battle.optimize",
    "battle.validate",
    "battle.simulate",
    "battle.explain",
    "growth.breakpoint",
    "growth.cost",
    "inventory.allocate",
    "plans.conflicts",
    "events.exchange",
    "materials.sources",
    "farm.optimize",
    "farm.compare",
    "plans.list",
    "plans.read",
    "plans.draft",
    "plans.recalculate",
    "reminders.preview",
    "schedule.list",
    "schedule.upsert",
    "schedule.toggle",
    "schedule.delete",
    "route.capabilities",
    "task.preview",
    "runs.review",
    "user.ask",
    "permission.request",
    "calendar.search",
    "sources.search",
    "quest.inspect",
    "web.search",
    "web.read",
    "web.find",
    "browser",
];

// ============================================================================
// Data Models (§5.1, §5.2, §5.5, §6.3, §6.4)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExternalSkillExample {
    pub goal: String,
    pub expected_outcome: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalSkillManifest {
    pub id: String,
    pub version: u32,
    pub title: String,
    #[serde(default)]
    pub title_en: Option<String>,
    pub when: String,
    #[serde(default)]
    pub not_when: Option<String>,
    #[serde(default)]
    pub requires: Vec<String>,
    #[serde(default)]
    pub optional: Vec<String>,
    #[serde(default)]
    pub tools: Vec<String>,
    #[serde(default)]
    pub produces: Vec<String>,
    #[serde(default)]
    pub effects: Vec<String>,
    #[serde(default)]
    pub outcomes: Vec<String>,
    #[serde(default)]
    pub max_tool_calls: Option<u32>,
    #[serde(default)]
    pub examples: Vec<ExternalSkillExample>,
    /// Captures any unknown extra fields so our validator can reject forbidden keys!
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalSkillPackageInput {
    pub manifest: ExternalSkillManifest,
    pub instructions: String,
    #[serde(default)]
    pub references: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExternalSkillRepoTracking {
    pub repo_ref: GitHubRepoRef,
    #[serde(default)]
    pub discussion_url: Option<String>,
    pub last_commit_sha: String,
    pub last_tree_sha: String,
    pub subtree_fingerprint: String,
    #[serde(default)]
    pub etag: Option<String>,
    pub last_checked_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExternalSkillRecord {
    pub qualified_id: String,
    pub raw_id: String,
    pub version: u32,
    pub title: String,
    pub enabled: bool,
    pub installed_at: String,
    pub updated_at: String,
    pub package_dir: String,
    pub content_sha256: String,
    pub approved_tools: Vec<String>,
    pub approved_effects: Vec<String>,
    /// `"github_repo"` | `"discussion"` | `"local_import"`
    pub source_kind: String,
    #[serde(default)]
    pub origin_url: Option<String>,
    #[serde(default)]
    pub repo_tracking: Option<ExternalSkillRepoTracking>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExternalSkillRegistryDocument {
    version: u32,
    skills: Vec<ExternalSkillRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalSkillSourceMeta {
    pub source_kind: String,
    #[serde(default)]
    pub namespace: Option<String>,
    #[serde(default)]
    pub origin_url: Option<String>,
    #[serde(default)]
    pub repo_tracking: Option<ExternalSkillRepoTracking>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillValidationSummary {
    pub valid: bool,
    pub errors: Vec<String>,
    pub warnings: Vec<String>,
    pub unsupported_tools: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalSkillDetail {
    pub record: ExternalSkillRecord,
    pub pkg: ExternalSkillPackageInput,
    pub unsupported_tools: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectedRepoSkillItem {
    pub subpath: String,
    pub raw_id: String,
    pub qualified_id: String,
    pub version: u32,
    pub title: String,
    pub title_en: Option<String>,
    pub when: String,
    pub tools: Vec<String>,
    pub effects: Vec<String>,
    pub valid: bool,
    pub validation_errors: Vec<String>,
    pub validation_warnings: Vec<String>,
    pub already_installed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchedGitHubSkill {
    pub repo_ref: GitHubRepoRef,
    pub resolved_ref: String,
    pub commit_sha: String,
    pub tree_sha: String,
    pub subtree_fingerprint: String,
    pub etag: Option<String>,
    pub qualified_id: String,
    pub raw_id: String,
    pub content_sha256: String,
    pub pkg: ExternalSkillPackageInput,
    pub validation: SkillValidationSummary,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalSkillUpdatePreview {
    pub qualified_id: String,
    pub old_version: u32,
    pub new_version: u32,
    pub old_commit_sha: String,
    pub new_commit_sha: String,
    pub new_tree_sha: String,
    pub new_subtree_fingerprint: String,
    pub new_etag: Option<String>,
    pub new_content_sha256: String,
    pub added_tools: Vec<String>,
    pub removed_tools: Vec<String>,
    pub added_effects: Vec<String>,
    pub removed_effects: Vec<String>,
    pub unsupported_tools: Vec<String>,
    pub instructions_diff: String,
    pub new_package: ExternalSkillPackageInput,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillUpdateCheckResult {
    pub qualified_id: String,
    /// `"up_to_date"` | `"update_available"` | `"not_trackable"` | `"error"`
    pub status: String,
    pub has_update: bool,
    pub requires_permission_reapproval: bool,
    pub error_message: Option<String>,
    pub preview: Option<ExternalSkillUpdatePreview>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UninstallExternalSkillResult {
    pub removed: bool,
}

// ============================================================================
// Strict Static Validator (`validate_external_skill_package`)
// ============================================================================

pub fn normalize_namespace(raw: Option<&str>, fallback: &str) -> String {
    let source = raw
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback);
    let cleaned: String = source
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c.to_ascii_lowercase()
            } else {
                '_'
            }
        })
        .collect::<String>()
        .trim_matches('_')
        .chars()
        .take(39)
        .collect();
    if cleaned.is_empty() {
        "local".into()
    } else {
        cleaned
    }
}

pub fn build_qualified_skill_id(namespace: &str, raw_id: &str) -> String {
    format!("ext.{}.{}", normalize_namespace(Some(namespace), "local"), raw_id)
}

fn safe_package_dir_name(qualified_id: &str) -> String {
    let cleaned: String = qualified_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' {
                c.to_ascii_lowercase()
            } else {
                '_'
            }
        })
        .collect();
    let short_hash = &sha256_hex(qualified_id.as_bytes())[..8];
    format!("{cleaned}_{short_hash}")
}

fn check_forbidden_keys_in_json(
    value: &serde_json::Value,
    path: &str,
    errors: &mut Vec<String>,
) {
    match value {
        serde_json::Value::Object(map) => {
            for (k, v) in map {
                if FORBIDDEN_MANIFEST_FIELDS
                    .iter()
                    .any(|f| f.eq_ignore_ascii_case(k))
                {
                    let prefix = if path.is_empty() { "" } else { path };
                    errors.push(match current_app_lang() {
                        AppLang::ZhCn => format!("UGC_SKILL_FORBIDDEN_FIELD: manifest 包含禁用字段 '{prefix}{k}'"),
                        AppLang::ZhTw => format!("UGC_SKILL_FORBIDDEN_FIELD: manifest 包含禁用欄位 '{prefix}{k}'"),
                        AppLang::EnUs => format!("UGC_SKILL_FORBIDDEN_FIELD: manifest contains forbidden field '{prefix}{k}'"),
                        AppLang::JaJp => format!("UGC_SKILL_FORBIDDEN_FIELD: manifest に禁止フィールド '{prefix}{k}' が含まれています"),
                        AppLang::KoKr => format!("UGC_SKILL_FORBIDDEN_FIELD: manifest에 금지된 필드 '{prefix}{k}'이(가) 포함되어 있습니다"),
                    });
                }
                let next = if path.is_empty() {
                    format!("{k}.")
                } else {
                    format!("{path}{k}.")
                };
                check_forbidden_keys_in_json(v, &next, errors);
            }
        }
        serde_json::Value::Array(arr) => {
            for item in arr {
                check_forbidden_keys_in_json(item, path, errors);
            }
        }
        _ => {}
    }
}

pub fn is_forbidden_tool_name(tool: &str) -> bool {
    let trimmed = tool.trim();
    let lower = trimmed.to_ascii_lowercase();
    if FORBIDDEN_SKILL_TOOLS
        .iter()
        .any(|f| f.eq_ignore_ascii_case(trimmed))
    {
        return true;
    }
    FORBIDDEN_TOOL_PREFIXES
        .iter()
        .any(|prefix| lower.starts_with(prefix))
}

pub fn is_allowed_reference_path(rel_path: &str) -> Result<String, String> {
    if rel_path.contains('\\') || rel_path.contains('\0') || rel_path.contains("..") {
        return Err(match current_app_lang() {
            AppLang::ZhCn => format!("UGC_SKILL_UNSAFE_PATH: 非法参考文件路径 '{rel_path}'"),
            AppLang::ZhTw => format!("UGC_SKILL_UNSAFE_PATH: 無效參考檔案路徑 '{rel_path}'"),
            AppLang::EnUs => format!("UGC_SKILL_UNSAFE_PATH: Invalid reference file path '{rel_path}'"),
            AppLang::JaJp => format!("UGC_SKILL_UNSAFE_PATH: 無効な参照ファイルパスです '{rel_path}'"),
            AppLang::KoKr => format!("UGC_SKILL_UNSAFE_PATH: 잘못된 참조 파일 경로 '{rel_path}'"),
        });
    }
    let normalized = normalize_relative_subpath(rel_path)?;
    // Accept either "references/<name>.<ext>" or bare "<name>.<ext>" (normalized to "references/<name>.<ext>")
    let file_part = if let Some(rest) = normalized.strip_prefix("references/") {
        rest
    } else if !normalized.contains('/') {
        normalized.as_str()
    } else {
        return Err(match current_app_lang() {
            AppLang::ZhCn => format!("UGC_SKILL_UNSAFE_PATH: 参考文件仅允许位于 references/ 一级目录下: '{rel_path}'"),
            AppLang::ZhTw => format!("UGC_SKILL_UNSAFE_PATH: 參考檔案僅允許位於 references/ 第一層目錄下: '{rel_path}'"),
            AppLang::EnUs => format!("UGC_SKILL_UNSAFE_PATH: Reference files are only allowed directly under references/: '{rel_path}'"),
            AppLang::JaJp => format!("UGC_SKILL_UNSAFE_PATH: 参照ファイルは references/ 直下にのみ配置できます: '{rel_path}'"),
            AppLang::KoKr => format!("UGC_SKILL_UNSAFE_PATH: 참조 파일은 references/ 바로 아래에만 허용됩니다: '{rel_path}'"),
        });
    };
    if file_part.is_empty() || file_part.contains('/') || file_part.starts_with('.') {
        return Err(match current_app_lang() {
            AppLang::ZhCn => format!("UGC_SKILL_UNSAFE_PATH: 非法参考文件名 '{rel_path}'"),
            AppLang::ZhTw => format!("UGC_SKILL_UNSAFE_PATH: 無效參考檔案名稱 '{rel_path}'"),
            AppLang::EnUs => format!("UGC_SKILL_UNSAFE_PATH: Invalid reference file name '{rel_path}'"),
            AppLang::JaJp => format!("UGC_SKILL_UNSAFE_PATH: 無効な参照ファイル名です '{rel_path}'"),
            AppLang::KoKr => format!("UGC_SKILL_UNSAFE_PATH: 잘못된 참조 파일 이름 '{rel_path}'"),
        });
    }
    let lower = file_part.to_ascii_lowercase();
    if !(lower.ends_with(".md") || lower.ends_with(".json") || lower.ends_with(".txt")) {
        return Err(match current_app_lang() {
            AppLang::ZhCn => format!("UGC_SKILL_FORBIDDEN_FILE: 仅允许 .md/.json/.txt 静态文本参考文件，拒绝 '{rel_path}'"),
            AppLang::ZhTw => format!("UGC_SKILL_FORBIDDEN_FILE: 僅允許 .md/.json/.txt 靜態文字參考檔案，拒絕 '{rel_path}'"),
            AppLang::EnUs => format!("UGC_SKILL_FORBIDDEN_FILE: Only static text reference files (.md/.json/.txt) are allowed; rejected '{rel_path}'"),
            AppLang::JaJp => format!("UGC_SKILL_FORBIDDEN_FILE: .md/.json/.txt の静的テキスト参照ファイルのみ許可されています。拒否しました: '{rel_path}'"),
            AppLang::KoKr => format!("UGC_SKILL_FORBIDDEN_FILE: .md/.json/.txt 정적 텍스트 참조 파일만 허용됩니다. 거부됨: '{rel_path}'"),
        });
    }
    Ok(format!("references/{file_part}"))
}

pub fn validate_skill_repo_file_list(rel_files: &[String]) -> Result<(), Vec<String>> {
    let mut errors = Vec::new();
    let mut ref_count = 0usize;
    for path in rel_files {
        if path == "manifest.json" || path == "SKILL.md" {
            continue;
        }
        if path.starts_with("references/") {
            match is_allowed_reference_path(path) {
                Ok(_) => {
                    ref_count += 1;
                }
                Err(err) => errors.push(err),
            }
        } else {
            errors.push(match current_app_lang() {
                AppLang::ZhCn => format!("UGC_SKILL_FORBIDDEN_FILE: 外部 Skill 目录仅允许 manifest.json、SKILL.md 与 references/*.{{md,json,txt}}，检测到禁止文件 '{path}'"),
                AppLang::ZhTw => format!("UGC_SKILL_FORBIDDEN_FILE: 外部 Skill 目錄僅允許 manifest.json、SKILL.md 與 references/*.{{md,json,txt}}，偵測到禁止檔案 '{path}'"),
                AppLang::EnUs => format!("UGC_SKILL_FORBIDDEN_FILE: External Skill directory only allows manifest.json, SKILL.md, and references/*.{{md,json,txt}}; forbidden file detected: '{path}'"),
                AppLang::JaJp => format!("UGC_SKILL_FORBIDDEN_FILE: 外部 Skill ディレクトリでは manifest.json、SKILL.md、references/*.{{md,json,txt}} のみ許可されています。禁止ファイルを検出しました: '{path}'"),
                AppLang::KoKr => format!("UGC_SKILL_FORBIDDEN_FILE: 외부 Skill 디렉터리에는 manifest.json, SKILL.md, references/*.{{md,json,txt}}만 허용됩니다. 금지된 파일 감지: '{path}'"),
            });
        }
    }
    if ref_count > MAX_REFERENCE_FILES {
        errors.push(match current_app_lang() {
            AppLang::ZhCn => format!("UGC_SKILL_TOO_MANY_REFS: references/ 文件数量超过上限（最多 {MAX_REFERENCE_FILES} 个）"),
            AppLang::ZhTw => format!("UGC_SKILL_TOO_MANY_REFS: references/ 檔案數量超過上限（最多 {MAX_REFERENCE_FILES} 個）"),
            AppLang::EnUs => format!("UGC_SKILL_TOO_MANY_REFS: references/ file count exceeds limit (max {MAX_REFERENCE_FILES})"),
            AppLang::JaJp => format!("UGC_SKILL_TOO_MANY_REFS: references/ のファイル数が上限（最大 {MAX_REFERENCE_FILES} 件）を超えています"),
            AppLang::KoKr => format!("UGC_SKILL_TOO_MANY_REFS: references/ 파일 수가 한도(최대 {MAX_REFERENCE_FILES}개)를 초과했습니다"),
        });
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors)
    }
}

pub fn compute_skill_package_sha256(pkg: &ExternalSkillPackageInput) -> String {
    let manifest_bytes = serde_json::to_vec(&pkg.manifest).unwrap_or_default();
    let mut hasher_input = Vec::new();
    hasher_input.extend_from_slice(&manifest_bytes);
    hasher_input.extend_from_slice(b"\n--SKILL--\n");
    hasher_input.extend_from_slice(pkg.instructions.trim().as_bytes());
    for (k, v) in &pkg.references {
        hasher_input.extend_from_slice(b"\n--REF:");
        hasher_input.extend_from_slice(k.as_bytes());
        hasher_input.extend_from_slice(b"--\n");
        hasher_input.extend_from_slice(v.as_bytes());
    }
    sha256_hex(&hasher_input)
}

/// Validates an external skill package strictly against §5.3 declarative-only rules.
/// Returns a sanitized copy of the package (clamped `maxToolCalls`, normalized reference paths)
/// along with `SkillValidationSummary`.
pub fn validate_external_skill_package(
    pkg: &ExternalSkillPackageInput,
    raw_manifest_json: Option<&serde_json::Value>,
    repo_dir_files: Option<&[String]>,
) -> (ExternalSkillPackageInput, SkillValidationSummary) {
    let mut errors = Vec::new();
    let mut warnings = Vec::new();
    let mut unsupported_tools = Vec::new();

    if let Some(files) = repo_dir_files {
        if let Err(file_errs) = validate_skill_repo_file_list(files) {
            errors.extend(file_errs);
        }
    }

    let id_re = Regex::new(r"^[a-z][a-z0-9_]{1,47}$").unwrap();
    let raw_id = pkg.manifest.id.trim();
    if !id_re.is_match(raw_id) {
        errors.push(match current_app_lang() {
            AppLang::ZhCn => format!("UGC_SKILL_INVALID_ID: manifest.id '{raw_id}' 必须匹配 ^[a-z][a-z0-9_]{{1,47}}$"),
            AppLang::ZhTw => format!("UGC_SKILL_INVALID_ID: manifest.id '{raw_id}' 必須符合 ^[a-z][a-z0-9_]{{1,47}}$"),
            AppLang::EnUs => format!("UGC_SKILL_INVALID_ID: manifest.id '{raw_id}' must match ^[a-z][a-z0-9_]{{1,47}}$"),
            AppLang::JaJp => format!("UGC_SKILL_INVALID_ID: manifest.id '{raw_id}' は ^[a-z][a-z0-9_]{{1,47}}$ に一致する必要があります"),
            AppLang::KoKr => format!("UGC_SKILL_INVALID_ID: manifest.id '{raw_id}'은(는) ^[a-z][a-z0-9_]{{1,47}}$ 패턴과 일치해야 합니다"),
        });
    }
    if BUILTIN_SKILL_IDS.contains(&raw_id) {
        errors.push(match current_app_lang() {
            AppLang::ZhCn => format!("UGC_SKILL_RESERVED_BUILTIN_ID: '{raw_id}' 为 FGAA 内置保留技能 ID，禁止覆盖或同名冲突"),
            AppLang::ZhTw => format!("UGC_SKILL_RESERVED_BUILTIN_ID: '{raw_id}' 為 FGAA 內建保留技能 ID，禁止覆寫或同名衝突"),
            AppLang::EnUs => format!("UGC_SKILL_RESERVED_BUILTIN_ID: '{raw_id}' is a reserved built-in FGAA skill ID and cannot be overridden or duplicated"),
            AppLang::JaJp => format!("UGC_SKILL_RESERVED_BUILTIN_ID: '{raw_id}' は FGAA の組み込み予約スキル ID のため、上書きや重複はできません"),
            AppLang::KoKr => format!("UGC_SKILL_RESERVED_BUILTIN_ID: '{raw_id}'은(는) FGAA 기본 예약 스킬 ID이므로 덮어쓰거나 중복 사용할 수 없습니다"),
        });
    }
    if pkg.manifest.version < 1 {
        errors.push(
            tr(
                "UGC_SKILL_INVALID_VERSION: manifest.version 必须为正整数",
                "UGC_SKILL_INVALID_VERSION: manifest.version 必須為正整數",
                "UGC_SKILL_INVALID_VERSION: manifest.version must be a positive integer",
                "UGC_SKILL_INVALID_VERSION: manifest.version は正の整数である必要があります",
                "UGC_SKILL_INVALID_VERSION: manifest.version은 양의 정수여야 합니다",
            )
            .into(),
        );
    }
    if pkg.manifest.title.trim().is_empty() {
        errors.push(
            tr(
                "UGC_SKILL_MISSING_TITLE: manifest.title 不能为空",
                "UGC_SKILL_MISSING_TITLE: manifest.title 不能為空",
                "UGC_SKILL_MISSING_TITLE: manifest.title cannot be empty",
                "UGC_SKILL_MISSING_TITLE: manifest.title を空にすることはできません",
                "UGC_SKILL_MISSING_TITLE: manifest.title은 비워 둘 수 없습니다",
            )
            .into(),
        );
    }
    if pkg.manifest.when.trim().is_empty() {
        errors.push(
            tr(
                "UGC_SKILL_MISSING_WHEN: manifest.when 不能为空",
                "UGC_SKILL_MISSING_WHEN: manifest.when 不能為空",
                "UGC_SKILL_MISSING_WHEN: manifest.when cannot be empty",
                "UGC_SKILL_MISSING_WHEN: manifest.when を空にすることはできません",
                "UGC_SKILL_MISSING_WHEN: manifest.when은 비워 둘 수 없습니다",
            )
            .into(),
        );
    }
    if pkg.manifest.produces.is_empty() {
        warnings.push(
            tr(
                "manifest.produces 为空",
                "manifest.produces 為空",
                "manifest.produces is empty",
                "manifest.produces が空です",
                "manifest.produces가 비어 있습니다",
            )
            .into(),
        );
    }
    if pkg.manifest.outcomes.is_empty() {
        warnings.push(
            tr(
                "manifest.outcomes 为空",
                "manifest.outcomes 為空",
                "manifest.outcomes is empty",
                "manifest.outcomes が空です",
                "manifest.outcomes가 비어 있습니다",
            )
            .into(),
        );
    }

    // Forbidden fields check on extra map & raw manifest JSON
    for key in pkg.manifest.extra.keys() {
        if FORBIDDEN_MANIFEST_FIELDS
            .iter()
            .any(|f| f.eq_ignore_ascii_case(key))
        {
            errors.push(match current_app_lang() {
                AppLang::ZhCn => format!("UGC_SKILL_FORBIDDEN_FIELD: manifest 包含禁用字段 '{key}'"),
                AppLang::ZhTw => format!("UGC_SKILL_FORBIDDEN_FIELD: manifest 包含禁用欄位 '{key}'"),
                AppLang::EnUs => format!("UGC_SKILL_FORBIDDEN_FIELD: manifest contains forbidden field '{key}'"),
                AppLang::JaJp => format!("UGC_SKILL_FORBIDDEN_FIELD: manifest に禁止フィールド '{key}' が含まれています"),
                AppLang::KoKr => format!("UGC_SKILL_FORBIDDEN_FIELD: manifest에 금지된 필드 '{key}'이(가) 포함되어 있습니다"),
            });
        }
    }
    if let Some(raw_val) = raw_manifest_json {
        check_forbidden_keys_in_json(raw_val, "", &mut errors);
    } else if let Ok(val) = serde_json::to_value(&pkg.manifest) {
        check_forbidden_keys_in_json(&val, "", &mut errors);
    }

    // Manifest size check
    let manifest_size = serde_json::to_vec(&pkg.manifest).map(|b| b.len()).unwrap_or(0);
    if manifest_size > MAX_MANIFEST_BYTES {
        errors.push(match current_app_lang() {
            AppLang::ZhCn => format!("UGC_SKILL_MANIFEST_TOO_LARGE: manifest.json 超过 16 KiB 上限 ({manifest_size} bytes)"),
            AppLang::ZhTw => format!("UGC_SKILL_MANIFEST_TOO_LARGE: manifest.json 超過 16 KiB 上限 ({manifest_size} bytes)"),
            AppLang::EnUs => format!("UGC_SKILL_MANIFEST_TOO_LARGE: manifest.json exceeds 16 KiB limit ({manifest_size} bytes)"),
            AppLang::JaJp => format!("UGC_SKILL_MANIFEST_TOO_LARGE: manifest.json が 16 KiB 上限を超えています ({manifest_size} bytes)"),
            AppLang::KoKr => format!("UGC_SKILL_MANIFEST_TOO_LARGE: manifest.json이 16 KiB 한도를 초과했습니다 ({manifest_size} bytes)"),
        });
    }

    // SKILL.md check
    if pkg.instructions.trim().is_empty() {
        errors.push(
            tr(
                "UGC_SKILL_EMPTY_INSTRUCTIONS: SKILL.md 不能为空",
                "UGC_SKILL_EMPTY_INSTRUCTIONS: SKILL.md 不能為空",
                "UGC_SKILL_EMPTY_INSTRUCTIONS: SKILL.md cannot be empty",
                "UGC_SKILL_EMPTY_INSTRUCTIONS: SKILL.md を空にすることはできません",
                "UGC_SKILL_EMPTY_INSTRUCTIONS: SKILL.md는 비워 둘 수 없습니다",
            )
            .into(),
        );
    }
    if pkg.instructions.len() > MAX_SKILL_MD_BYTES {
        let len = pkg.instructions.len();
        errors.push(match current_app_lang() {
            AppLang::ZhCn => format!("UGC_SKILL_INSTRUCTIONS_TOO_LARGE: SKILL.md 超过 64 KiB 上限 ({len} bytes)"),
            AppLang::ZhTw => format!("UGC_SKILL_INSTRUCTIONS_TOO_LARGE: SKILL.md 超過 64 KiB 上限 ({len} bytes)"),
            AppLang::EnUs => format!("UGC_SKILL_INSTRUCTIONS_TOO_LARGE: SKILL.md exceeds 64 KiB limit ({len} bytes)"),
            AppLang::JaJp => format!("UGC_SKILL_INSTRUCTIONS_TOO_LARGE: SKILL.md が 64 KiB 上限を超えています ({len} bytes)"),
            AppLang::KoKr => format!("UGC_SKILL_INSTRUCTIONS_TOO_LARGE: SKILL.md가 64 KiB 한도를 초과했습니다 ({len} bytes)"),
        });
    }
    if pkg.instructions.contains('\0') {
        errors.push(
            tr(
                "UGC_SKILL_BINARY_CONTENT: SKILL.md 包含空字节/二进制内容",
                "UGC_SKILL_BINARY_CONTENT: SKILL.md 包含空位元組/二進位內容",
                "UGC_SKILL_BINARY_CONTENT: SKILL.md contains null bytes or binary content",
                "UGC_SKILL_BINARY_CONTENT: SKILL.md にヌルバイトまたはバイナリデータが含まれています",
                "UGC_SKILL_BINARY_CONTENT: SKILL.md에 널 바이트 또는 바이너리 내용이 포함되어 있습니다",
            )
            .into(),
        );
    }

    // Effects allowlist
    if pkg.manifest.effects.is_empty() {
        errors.push(
            tr(
                "UGC_SKILL_MISSING_EFFECTS: manifest.effects 不能为空",
                "UGC_SKILL_MISSING_EFFECTS: manifest.effects 不能為空",
                "UGC_SKILL_MISSING_EFFECTS: manifest.effects cannot be empty",
                "UGC_SKILL_MISSING_EFFECTS: manifest.effects を空にすることはできません",
                "UGC_SKILL_MISSING_EFFECTS: manifest.effects는 비워 둘 수 없습니다",
            )
            .into(),
        );
    }
    for eff in &pkg.manifest.effects {
        if !ALLOWED_SKILL_EFFECTS.contains(&eff.as_str()) {
            errors.push(match current_app_lang() {
                AppLang::ZhCn => format!("UGC_SKILL_FORBIDDEN_EFFECT: 禁止申请效应 '{eff}'（仅允许 local_read / local_compute / draft_write / network_public_read）"),
                AppLang::ZhTw => format!("UGC_SKILL_FORBIDDEN_EFFECT: 禁止申請效應 '{eff}'（僅允許 local_read / local_compute / draft_write / network_public_read）"),
                AppLang::EnUs => format!("UGC_SKILL_FORBIDDEN_EFFECT: Forbidden effect '{eff}' (only local_read / local_compute / draft_write / network_public_read are allowed)"),
                AppLang::JaJp => format!("UGC_SKILL_FORBIDDEN_EFFECT: エフェクト '{eff}' の要求は禁止されています（local_read / local_compute / draft_write / network_public_read のみ許可）"),
                AppLang::KoKr => format!("UGC_SKILL_FORBIDDEN_EFFECT: 효과 '{eff}' 요청은 금지되어 있습니다 (local_read / local_compute / draft_write / network_public_read만 허용)"),
            });
        }
    }

    // Tools blocklist & known tool check
    if pkg.manifest.tools.is_empty() {
        errors.push(
            tr(
                "UGC_SKILL_MISSING_TOOLS: manifest.tools 不能为空",
                "UGC_SKILL_MISSING_TOOLS: manifest.tools 不能為空",
                "UGC_SKILL_MISSING_TOOLS: manifest.tools cannot be empty",
                "UGC_SKILL_MISSING_TOOLS: manifest.tools を空にすることはできません",
                "UGC_SKILL_MISSING_TOOLS: manifest.tools는 비워 둘 수 없습니다",
            )
            .into(),
        );
    }
    let mut seen_tools = HashSet::new();
    for tool in &pkg.manifest.tools {
        let trimmed = tool.trim();
        if trimmed.is_empty() {
            errors.push(
                tr(
                    "UGC_SKILL_INVALID_TOOL: manifest.tools 包含空工具名",
                    "UGC_SKILL_INVALID_TOOL: manifest.tools 包含空工具名稱",
                    "UGC_SKILL_INVALID_TOOL: manifest.tools contains an empty tool name",
                    "UGC_SKILL_INVALID_TOOL: manifest.tools に空のツール名が含まれています",
                    "UGC_SKILL_INVALID_TOOL: manifest.tools에 빈 도구 이름이 포함되어 있습니다",
                )
                .into(),
            );
            continue;
        }
        if is_forbidden_tool_name(trimmed) {
            errors.push(match current_app_lang() {
                AppLang::ZhCn => format!("UGC_SKILL_FORBIDDEN_TOOL: 禁止申请高危/特权工具 '{trimmed}'"),
                AppLang::ZhTw => format!("UGC_SKILL_FORBIDDEN_TOOL: 禁止申請高危/特權工具 '{trimmed}'"),
                AppLang::EnUs => format!("UGC_SKILL_FORBIDDEN_TOOL: Forbidden high-risk or privileged tool '{trimmed}'"),
                AppLang::JaJp => format!("UGC_SKILL_FORBIDDEN_TOOL: 高リスク・特権ツール '{trimmed}' の要求は禁止されています"),
                AppLang::KoKr => format!("UGC_SKILL_FORBIDDEN_TOOL: 고위험/특권 도구 '{trimmed}' 요청은 금지되어 있습니다"),
            });
            continue;
        }
        if seen_tools.insert(trimmed.to_string()) && !KNOWN_ALLOWED_HOST_TOOLS.contains(&trimmed) {
            unsupported_tools.push(trimmed.to_string());
            warnings.push(match current_app_lang() {
                AppLang::ZhCn => format!("当前版本 FGAA 不支持工具 '{trimmed}'，安装后将不会被授予"),
                AppLang::ZhTw => format!("目前版本 FGAA 不支援工具 '{trimmed}'，安裝後將不會被授予"),
                AppLang::EnUs => format!("Current FGAA version does not support tool '{trimmed}'; it will not be granted after installation"),
                AppLang::JaJp => format!("現在のバージョンの FGAA はツール '{trimmed}' に対応していないため、インストール後も付与されません"),
                AppLang::KoKr => format!("현재 버전의 FGAA는 도구 '{trimmed}'을(를) 지원하지 않으므로 설치 후 권한이 부여되지 않습니다"),
            });
        }
    }

    // References validation
    let mut normalized_refs = BTreeMap::new();
    let mut total_ref_bytes = 0usize;
    if pkg.references.len() > MAX_REFERENCE_FILES {
        errors.push(match current_app_lang() {
            AppLang::ZhCn => format!("UGC_SKILL_TOO_MANY_REFS: references 文件数超过上限（最多 {MAX_REFERENCE_FILES} 个）"),
            AppLang::ZhTw => format!("UGC_SKILL_TOO_MANY_REFS: references 檔案數超過上限（最多 {MAX_REFERENCE_FILES} 個）"),
            AppLang::EnUs => format!("UGC_SKILL_TOO_MANY_REFS: references file count exceeds limit (max {MAX_REFERENCE_FILES})"),
            AppLang::JaJp => format!("UGC_SKILL_TOO_MANY_REFS: references のファイル数が上限（最大 {MAX_REFERENCE_FILES} 件）を超えています"),
            AppLang::KoKr => format!("UGC_SKILL_TOO_MANY_REFS: references 파일 수가 한도(최대 {MAX_REFERENCE_FILES}개)를 초과했습니다"),
        });
    }
    for (ref_path, content) in &pkg.references {
        match is_allowed_reference_path(ref_path) {
            Ok(norm_path) => {
                if content.contains('\0') {
                    errors.push(match current_app_lang() {
                        AppLang::ZhCn => format!("UGC_SKILL_BINARY_CONTENT: 参考文件 '{ref_path}' 包含二进制空字节"),
                        AppLang::ZhTw => format!("UGC_SKILL_BINARY_CONTENT: 參考檔案 '{ref_path}' 包含二進位空位元組"),
                        AppLang::EnUs => format!("UGC_SKILL_BINARY_CONTENT: Reference file '{ref_path}' contains binary null bytes"),
                        AppLang::JaJp => format!("UGC_SKILL_BINARY_CONTENT: 参照ファイル '{ref_path}' にバイナリのヌルバイトが含まれています"),
                        AppLang::KoKr => format!("UGC_SKILL_BINARY_CONTENT: 참조 파일 '{ref_path}'에 바이너리 널 바이트가 포함되어 있습니다"),
                    });
                }
                total_ref_bytes += content.len();
                normalized_refs.insert(norm_path, content.clone());
            }
            Err(err) => errors.push(err),
        }
    }
    if total_ref_bytes > MAX_REFERENCES_TOTAL_BYTES {
        errors.push(match current_app_lang() {
            AppLang::ZhCn => format!("UGC_SKILL_REFS_TOO_LARGE: references 总体积超过 256 KiB 上限 ({total_ref_bytes} bytes)"),
            AppLang::ZhTw => format!("UGC_SKILL_REFS_TOO_LARGE: references 總體積超過 256 KiB 上限 ({total_ref_bytes} bytes)"),
            AppLang::EnUs => format!("UGC_SKILL_REFS_TOO_LARGE: Total references size exceeds 256 KiB limit ({total_ref_bytes} bytes)"),
            AppLang::JaJp => format!("UGC_SKILL_REFS_TOO_LARGE: references の合計サイズが 256 KiB 上限を超えています ({total_ref_bytes} bytes)"),
            AppLang::KoKr => format!("UGC_SKILL_REFS_TOO_LARGE: references 총 크기가 256 KiB 한도를 초과했습니다 ({total_ref_bytes} bytes)"),
        });
    }

    // Sanitized clone with clamped maxToolCalls [1, 12]
    let mut clean_manifest = pkg.manifest.clone();
    clean_manifest.id = raw_id.to_string();
    clean_manifest.max_tool_calls = Some(clean_manifest.max_tool_calls.unwrap_or(6).clamp(1, 12));
    clean_manifest.extra.clear();

    let clean_pkg = ExternalSkillPackageInput {
        manifest: clean_manifest,
        instructions: pkg.instructions.trim().to_string(),
        references: normalized_refs,
    };

    let summary = SkillValidationSummary {
        valid: errors.is_empty(),
        errors,
        warnings,
        unsupported_tools,
    };
    (clean_pkg, summary)
}

// ============================================================================
// Persistence (`<storage_root>/data/fgaa/external-skills/`)
// ============================================================================

fn skills_root_dir(root: &Path) -> PathBuf {
    root.join("data").join("fgaa").join("external-skills")
}

fn registry_path(root: &Path) -> PathBuf {
    skills_root_dir(root).join("registry.json")
}

fn packages_dir(root: &Path) -> PathBuf {
    skills_root_dir(root).join("packages")
}

fn pending_dir(root: &Path) -> PathBuf {
    skills_root_dir(root).join(".pending")
}

fn load_registry(root: &Path) -> Result<ExternalSkillRegistryDocument, String> {
    let path = registry_path(root);
    if !path.exists() {
        return Ok(ExternalSkillRegistryDocument {
            version: 1,
            skills: vec![],
        });
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("UGC_SKILL_REGISTRY_READ: {e}"))?;
    let doc: ExternalSkillRegistryDocument =
        serde_json::from_str(&raw).map_err(|e| format!("UGC_SKILL_REGISTRY_CORRUPT: {e}"))?;
    if doc.version != 1 {
        return Err(format!(
            "UGC_SKILL_REGISTRY_VERSION: Unsupported version {}",
            doc.version
        ));
    }
    Ok(doc)
}

fn save_registry(root: &Path, doc: &ExternalSkillRegistryDocument) -> Result<(), String> {
    let path = registry_path(root);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("UGC_SKILL_REGISTRY_WRITE: {e}"))?;
    }
    if path.exists() {
        if let Ok(prev) = fs::read_to_string(&path) {
            let _ = atomic_write(&path.with_extension("json.bak"), &prev);
        }
    }
    let serialized = serde_json::to_string_pretty(doc)
        .map_err(|e| format!("UGC_SKILL_REGISTRY_SERIALIZE: {e}"))?;
    atomic_write(&path, &serialized)
}

fn write_skill_package_dir(
    root: &Path,
    package_dir_name: &str,
    pkg: &ExternalSkillPackageInput,
) -> Result<(), String> {
    let base = packages_dir(root);
    fs::create_dir_all(&base).map_err(|e| format!("UGC_SKILL_WRITE: {e}"))?;
    let final_dir = base.join(package_dir_name);
    let staging_dir = base.join(format!(".staging-{package_dir_name}-{}", uuid::Uuid::new_v4()));
    let backup_dir = base.join(format!(".old-{package_dir_name}-{}", uuid::Uuid::new_v4()));

    fs::create_dir_all(&staging_dir).map_err(|e| format!("UGC_SKILL_WRITE: {e}"))?;
    let write_res = (|| -> Result<(), String> {
        let manifest_json = serde_json::to_string_pretty(&pkg.manifest)
            .map_err(|e| format!("UGC_SKILL_SERIALIZE: {e}"))?;
        atomic_write(&staging_dir.join("manifest.json"), &manifest_json)?;
        atomic_write(&staging_dir.join("SKILL.md"), &pkg.instructions)?;
        if !pkg.references.is_empty() {
            let refs_dir = staging_dir.join("references");
            fs::create_dir_all(&refs_dir).map_err(|e| format!("UGC_SKILL_WRITE: {e}"))?;
            for (rel_path, content) in &pkg.references {
                let norm = is_allowed_reference_path(rel_path)?;
                let filename = norm.strip_prefix("references/").unwrap_or(&norm);
                atomic_write(&refs_dir.join(filename), content)?;
            }
        }
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_dir_all(&staging_dir);
        return Err(err);
    }

    if final_dir.exists() {
        fs::rename(&final_dir, &backup_dir).map_err(|e| {
            let _ = fs::remove_dir_all(&staging_dir);
            format!("UGC_SKILL_SWAP: {e}")
        })?;
    }
    if let Err(err) = fs::rename(&staging_dir, &final_dir) {
        if backup_dir.exists() {
            let _ = fs::rename(&backup_dir, &final_dir);
        }
        let _ = fs::remove_dir_all(&staging_dir);
        return Err(format!("UGC_SKILL_SWAP: {err}"));
    }
    if backup_dir.exists() {
        let _ = fs::remove_dir_all(&backup_dir);
    }
    Ok(())
}

fn read_skill_package_dir(root: &Path, package_dir_name: &str) -> Result<ExternalSkillPackageInput, String> {
    let dir = packages_dir(root).join(package_dir_name);
    let manifest_raw = fs::read_to_string(dir.join("manifest.json"))
        .map_err(|e| format!("UGC_SKILL_READ: {e}"))?;
    let manifest: ExternalSkillManifest = serde_json::from_str(&manifest_raw)
        .map_err(|e| format!("UGC_SKILL_MANIFEST_CORRUPT: {e}"))?;
    let instructions =
        fs::read_to_string(dir.join("SKILL.md")).map_err(|e| format!("UGC_SKILL_READ: {e}"))?;

    let mut references = BTreeMap::new();
    let refs_dir = dir.join("references");
    if refs_dir.is_dir() {
        for entry in fs::read_dir(&refs_dir).map_err(|e| format!("UGC_SKILL_READ: {e}"))? {
            let entry = entry.map_err(|e| format!("UGC_SKILL_READ: {e}"))?;
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                let rel = format!("references/{name}");
                if is_allowed_reference_path(&rel).is_ok() {
                    let content = fs::read_to_string(&path)
                        .map_err(|e| format!("UGC_SKILL_READ: {e}"))?;
                    references.insert(rel, content);
                }
            }
        }
    }
    Ok(ExternalSkillPackageInput {
        manifest,
        instructions,
        references,
    })
}

fn save_pending_update(root: &Path, preview: &ExternalSkillUpdatePreview) -> Result<(), String> {
    let dir = pending_dir(root);
    fs::create_dir_all(&dir).map_err(|e| format!("UGC_SKILL_PENDING_WRITE: {e}"))?;
    let file = dir.join(format!("{}.json", safe_package_dir_name(&preview.qualified_id)));
    let serialized = serde_json::to_string_pretty(preview)
        .map_err(|e| format!("UGC_SKILL_PENDING_SERIALIZE: {e}"))?;
    atomic_write(&file, &serialized)
}

fn load_pending_update(root: &Path, qualified_id: &str) -> Result<ExternalSkillUpdatePreview, String> {
    let file = pending_dir(root).join(format!("{}.json", safe_package_dir_name(qualified_id)));
    if !file.exists() {
        return Err(match current_app_lang() {
            AppLang::ZhCn => format!("UGC_SKILL_NO_PENDING_UPDATE: 请先对 '{qualified_id}' 执行检测更新"),
            AppLang::ZhTw => format!("UGC_SKILL_NO_PENDING_UPDATE: 請先對 '{qualified_id}' 執行檢查更新"),
            AppLang::EnUs => format!("UGC_SKILL_NO_PENDING_UPDATE: Please check for updates on '{qualified_id}' first"),
            AppLang::JaJp => format!("UGC_SKILL_NO_PENDING_UPDATE: 先に '{qualified_id}' の更新チェックを実行してください"),
            AppLang::KoKr => format!("UGC_SKILL_NO_PENDING_UPDATE: 먼저 '{qualified_id}'의 업데이트 확인을 실행하세요"),
        });
    }
    let raw = fs::read_to_string(&file).map_err(|e| format!("UGC_SKILL_PENDING_READ: {e}"))?;
    serde_json::from_str(&raw).map_err(|e| format!("UGC_SKILL_PENDING_CORRUPT: {e}"))
}

fn clear_pending_update(root: &Path, qualified_id: &str) {
    let file = pending_dir(root).join(format!("{}.json", safe_package_dir_name(qualified_id)));
    let _ = fs::remove_file(file);
}

fn filter_approved_tools(
    manifest_tools: &[String],
    requested_approved: &[String],
) -> Result<Vec<String>, String> {
    let manifest_set: HashSet<&str> = manifest_tools.iter().map(String::as_str).collect();
    let mut approved = Vec::new();
    let mut seen = HashSet::new();
    for t in requested_approved {
        let trimmed = t.trim();
        if is_forbidden_tool_name(trimmed) {
            return Err(match current_app_lang() {
                AppLang::ZhCn => format!("UGC_SKILL_FORBIDDEN_TOOL: 禁止批准高危/特权工具 '{trimmed}'"),
                AppLang::ZhTw => format!("UGC_SKILL_FORBIDDEN_TOOL: 禁止核准高危/特權工具 '{trimmed}'"),
                AppLang::EnUs => format!("UGC_SKILL_FORBIDDEN_TOOL: Approving high-risk or privileged tool '{trimmed}' is forbidden"),
                AppLang::JaJp => format!("UGC_SKILL_FORBIDDEN_TOOL: 高リスク・特権ツール '{trimmed}' の承認は禁止されています"),
                AppLang::KoKr => format!("UGC_SKILL_FORBIDDEN_TOOL: 고위험/특권 도구 '{trimmed}' 승인은 금지되어 있습니다"),
            });
        }
        if !KNOWN_ALLOWED_HOST_TOOLS.contains(&trimmed) {
            continue;
        }
        if manifest_set.contains(trimmed) && seen.insert(trimmed.to_string()) {
            approved.push(trimmed.to_string());
        }
    }
    Ok(approved)
}

fn filter_approved_effects(
    manifest_effects: &[String],
    requested_approved: &[String],
) -> Result<Vec<String>, String> {
    let manifest_set: HashSet<&str> = manifest_effects.iter().map(String::as_str).collect();
    let mut approved = Vec::new();
    let mut seen = HashSet::new();
    for eff in requested_approved {
        let trimmed = eff.trim();
        if !ALLOWED_SKILL_EFFECTS.contains(&trimmed) {
            return Err(match current_app_lang() {
                AppLang::ZhCn => format!("UGC_SKILL_FORBIDDEN_EFFECT: 禁止批准效应 '{trimmed}'"),
                AppLang::ZhTw => format!("UGC_SKILL_FORBIDDEN_EFFECT: 禁止核准效應 '{trimmed}'"),
                AppLang::EnUs => format!("UGC_SKILL_FORBIDDEN_EFFECT: Approving effect '{trimmed}' is forbidden"),
                AppLang::JaJp => format!("UGC_SKILL_FORBIDDEN_EFFECT: エフェクト '{trimmed}' の承認は禁止されています"),
                AppLang::KoKr => format!("UGC_SKILL_FORBIDDEN_EFFECT: 효과 '{trimmed}' 승인은 금지되어 있습니다"),
            });
        }
        if manifest_set.contains(trimmed) && seen.insert(trimmed.to_string()) {
            approved.push(trimmed.to_string());
        }
    }
    Ok(approved)
}

pub fn list_external_skills_from_root(root: &Path) -> Result<Vec<ExternalSkillDetail>, String> {
    let _guard = SKILLS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let reg = load_registry(root)?;
    let mut details = Vec::new();
    for record in reg.skills {
        match read_skill_package_dir(root, &record.package_dir) {
            Ok(pkg) => {
                let (clean_pkg, summary) = validate_external_skill_package(&pkg, None, None);
                if summary.valid {
                    details.push(ExternalSkillDetail {
                        record,
                        pkg: clean_pkg,
                        unsupported_tools: summary.unsupported_tools,
                    });
                }
            }
            Err(_) => continue,
        }
    }
    Ok(details)
}

pub fn install_external_skill_to_root(
    root: &Path,
    pkg: &ExternalSkillPackageInput,
    source_meta: &ExternalSkillSourceMeta,
    approved_tools: &[String],
    approved_effects: &[String],
    enable_after_install: bool,
) -> Result<ExternalSkillRecord, String> {
    let (clean_pkg, validation) = validate_external_skill_package(pkg, None, None);
    if !validation.valid {
        return Err(validation.errors.join("; "));
    }

    let source_kind = match source_meta.source_kind.as_str() {
        "github_repo" => "github_repo",
        "discussion" => "discussion",
        "local_import" => "local_import",
        other => {
            return Err(format!(
                "UGC_SKILL_INVALID_SOURCE_KIND: Unsupported sourceKind '{other}'"
            ))
        }
    };

    let repo_tracking = if source_kind == "github_repo" {
        let mut rt = source_meta.repo_tracking.clone().ok_or_else(|| {
            tr(
                "UGC_SKILL_MISSING_REPO_TRACKING: github_repo 来源必须提供 repoTracking",
                "UGC_SKILL_MISSING_REPO_TRACKING: github_repo 來源必須提供 repoTracking",
                "UGC_SKILL_MISSING_REPO_TRACKING: github_repo source must provide repoTracking",
                "UGC_SKILL_MISSING_REPO_TRACKING: github_repo ソースには repoTracking が必要です",
                "UGC_SKILL_MISSING_REPO_TRACKING: github_repo 소스에는 repoTracking이 필요합니다",
            )
            .to_string()
        })?;
        rt.repo_ref = validate_repo_ref(&rt.repo_ref)?;
        Some(rt)
    } else {
        // Non-GitHub-repo sources MUST NOT establish update tracking (§1.2, §5.2)
        None
    };

    let ns_fallback = repo_tracking
        .as_ref()
        .map(|rt| rt.repo_ref.owner.as_str())
        .unwrap_or("local");
    let namespace = normalize_namespace(source_meta.namespace.as_deref(), ns_fallback);
    let qualified_id = build_qualified_skill_id(&namespace, &clean_pkg.manifest.id);
    if !qualified_id.starts_with("ext.") {
        return Err(tr(
            "UGC_SKILL_NAMESPACE_REQUIRED: 外部 Skill 必须位于 ext.* 命名空间下",
            "UGC_SKILL_NAMESPACE_REQUIRED: 外部 Skill 必須位於 ext.* 命名空間下",
            "UGC_SKILL_NAMESPACE_REQUIRED: External Skills must be under the ext.* namespace",
            "UGC_SKILL_NAMESPACE_REQUIRED: 外部 Skill は ext.* 名前空間に属している必要があります",
            "UGC_SKILL_NAMESPACE_REQUIRED: 외부 Skill은 ext.* 네임스페이스 아래에 있어야 합니다",
        )
        .into());
    }

    let clean_approved_tools = filter_approved_tools(&clean_pkg.manifest.tools, approved_tools)?;
    let clean_approved_effects =
        filter_approved_effects(&clean_pkg.manifest.effects, approved_effects)?;

    let package_dir = safe_package_dir_name(&qualified_id);
    let content_sha256 = compute_skill_package_sha256(&clean_pkg);
    let now = Utc::now().to_rfc3339();

    let _guard = SKILLS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    write_skill_package_dir(root, &package_dir, &clean_pkg)?;

    let mut reg = load_registry(root)?;
    let installed_at = reg
        .skills
        .iter()
        .find(|s| s.qualified_id == qualified_id)
        .map(|s| s.installed_at.clone())
        .unwrap_or_else(|| now.clone());

    let record = ExternalSkillRecord {
        qualified_id: qualified_id.clone(),
        raw_id: clean_pkg.manifest.id.clone(),
        version: clean_pkg.manifest.version,
        title: clean_pkg.manifest.title.clone(),
        enabled: enable_after_install,
        installed_at,
        updated_at: now,
        package_dir,
        content_sha256,
        approved_tools: clean_approved_tools,
        approved_effects: clean_approved_effects,
        source_kind: source_kind.into(),
        origin_url: source_meta.origin_url.clone(),
        repo_tracking,
    };

    reg.skills.retain(|s| s.qualified_id != qualified_id);
    reg.skills.push(record.clone());
    reg.skills.sort_by(|a, b| a.qualified_id.cmp(&b.qualified_id));
    save_registry(root, &reg)?;
    clear_pending_update(root, &qualified_id);
    Ok(record)
}

pub fn set_external_skill_enabled_in_root(
    root: &Path,
    qualified_id: &str,
    enabled: bool,
) -> Result<ExternalSkillRecord, String> {
    let _guard = SKILLS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut reg = load_registry(root)?;
    let record = reg
        .skills
        .iter_mut()
        .find(|s| s.qualified_id == qualified_id)
        .ok_or_else(|| format!("UGC_SKILL_NOT_FOUND: External skill '{qualified_id}' not found"))?;
    record.enabled = enabled;
    record.updated_at = Utc::now().to_rfc3339();
    let updated = record.clone();
    save_registry(root, &reg)?;
    Ok(updated)
}

pub fn uninstall_external_skill_from_root(
    root: &Path,
    qualified_id: &str,
) -> Result<UninstallExternalSkillResult, String> {
    let _guard = SKILLS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut reg = load_registry(root)?;
    let existing = reg
        .skills
        .iter()
        .find(|s| s.qualified_id == qualified_id)
        .cloned();
    let Some(record) = existing else {
        return Ok(UninstallExternalSkillResult { removed: false });
    };
    reg.skills.retain(|s| s.qualified_id != qualified_id);
    save_registry(root, &reg)?;
    let dir = packages_dir(root).join(&record.package_dir);
    if dir.exists() {
        let _ = fs::remove_dir_all(&dir);
    }
    clear_pending_update(root, qualified_id);
    Ok(UninstallExternalSkillResult { removed: true })
}

// ============================================================================
// GitHub Repo Discovery & Privilege-Audited Updates (§5.2, §5.5)
// ============================================================================

fn join_repo_path(base: &str, child: &str) -> String {
    match (base.trim_matches('/'), child.trim_matches('/')) {
        ("", c) => c.to_string(),
        (b, "") => b.to_string(),
        (b, c) => format!("{b}/{c}"),
    }
}

struct DiscoveredSkillDir {
    /// Relative to inspected `repo_ref.subpath` (`""` for single skill mode, `"<child>"` for multi-skill mode).
    local_dir: String,
    /// Full path relative to repo root.
    repo_subpath: String,
    /// Blobs strictly inside this skill directory (paths relative to skill dir root).
    blobs: Vec<GitTreeBlob>,
}

fn discover_skill_directories(
    repo_subpath: &str,
    blobs: &[GitTreeBlob],
) -> Result<(String, Vec<DiscoveredSkillDir>), String> {
    let has_root_manifest = blobs.iter().any(|b| b.path == "manifest.json");
    let has_root_skill_md = blobs.iter().any(|b| b.path == "SKILL.md");

    if has_root_manifest && has_root_skill_md {
        return Ok((
            "ai_skill_single".into(),
            vec![DiscoveredSkillDir {
                local_dir: String::new(),
                repo_subpath: repo_subpath.to_string(),
                blobs: blobs.to_vec(),
            }],
        ));
    }

    // Group blobs by first path segment for multi-skill directory mode
    let mut by_child: BTreeMap<String, Vec<GitTreeBlob>> = BTreeMap::new();
    for blob in blobs {
        if let Some((child, rest)) = blob.path.split_once('/') {
            by_child
                .entry(child.to_string())
                .or_default()
                .push(GitTreeBlob {
                    path: rest.to_string(),
                    sha: blob.sha.clone(),
                    size: blob.size,
                });
        }
    }

    let mut dirs = Vec::new();
    for (child, child_blobs) in by_child {
        let has_m = child_blobs.iter().any(|b| b.path == "manifest.json");
        let has_s = child_blobs.iter().any(|b| b.path == "SKILL.md");
        if has_m && has_s {
            dirs.push(DiscoveredSkillDir {
                repo_subpath: join_repo_path(repo_subpath, &child),
                local_dir: child,
                blobs: child_blobs,
            });
        }
    }

    if dirs.is_empty() {
        return Err(tr(
            "UGC_SKILL_NOT_FOUND_IN_REPO: 目标仓库或子目录中未发现 manifest.json + SKILL.md",
            "UGC_SKILL_NOT_FOUND_IN_REPO: 目標儲存庫或子目錄中未發現 manifest.json + SKILL.md",
            "UGC_SKILL_NOT_FOUND_IN_REPO: No manifest.json + SKILL.md found in target repository or subdirectory",
            "UGC_SKILL_NOT_FOUND_IN_REPO: 対象リポジトリまたはサブディレクトリに manifest.json + SKILL.md が見つかりません",
            "UGC_SKILL_NOT_FOUND_IN_REPO: 대상 저장소 또는 하위 디렉터리에서 manifest.json + SKILL.md를 찾을 수 없습니다",
        )
        .into());
    }

    Ok(("ai_skill_directory".into(), dirs))
}

async fn fetch_and_validate_single_skill_dir(
    client: &GitHubClient,
    owner: &str,
    repo: &str,
    commit_sha: &str,
    dir: &DiscoveredSkillDir,
    token: Option<&str>,
    total_bytes: &mut usize,
) -> Result<(ExternalSkillPackageInput, SkillValidationSummary), String> {
    let rel_files: Vec<String> = dir.blobs.iter().map(|b| b.path.clone()).collect();
    let manifest_path = join_repo_path(&dir.repo_subpath, "manifest.json");
    let skill_md_path = join_repo_path(&dir.repo_subpath, "SKILL.md");

    let manifest_bytes = client
        .fetch_raw_file(owner, repo, commit_sha, &manifest_path, token, total_bytes)
        .await?;
    if manifest_bytes.len() > MAX_MANIFEST_BYTES {
        let len = manifest_bytes.len();
        return Err(match current_app_lang() {
            AppLang::ZhCn => format!("UGC_SKILL_MANIFEST_TOO_LARGE: manifest.json 超过 16 KiB 上限 ({len} bytes)"),
            AppLang::ZhTw => format!("UGC_SKILL_MANIFEST_TOO_LARGE: manifest.json 超過 16 KiB 上限 ({len} bytes)"),
            AppLang::EnUs => format!("UGC_SKILL_MANIFEST_TOO_LARGE: manifest.json exceeds 16 KiB limit ({len} bytes)"),
            AppLang::JaJp => format!("UGC_SKILL_MANIFEST_TOO_LARGE: manifest.json が 16 KiB 上限を超えています ({len} bytes)"),
            AppLang::KoKr => format!("UGC_SKILL_MANIFEST_TOO_LARGE: manifest.json이 16 KiB 한도를 초과했습니다 ({len} bytes)"),
        });
    }
    let raw_manifest_val: serde_json::Value = serde_json::from_slice(&manifest_bytes)
        .map_err(|e| format!("UGC_SKILL_MANIFEST_PARSE: {e}"))?;
    let manifest: ExternalSkillManifest = serde_json::from_value(raw_manifest_val.clone())
        .map_err(|e| format!("UGC_SKILL_MANIFEST_SCHEMA: {e}"))?;

    let skill_md_bytes = client
        .fetch_raw_file(owner, repo, commit_sha, &skill_md_path, token, total_bytes)
        .await?;
    let instructions = String::from_utf8(skill_md_bytes).map_err(|_| {
        tr(
            "UGC_SKILL_BINARY_CONTENT: SKILL.md 不是合法 UTF-8 文本",
            "UGC_SKILL_BINARY_CONTENT: SKILL.md 不是合法 UTF-8 文字",
            "UGC_SKILL_BINARY_CONTENT: SKILL.md is not valid UTF-8 text",
            "UGC_SKILL_BINARY_CONTENT: SKILL.md は有効な UTF-8 テキストではありません",
            "UGC_SKILL_BINARY_CONTENT: SKILL.md가 유효한 UTF-8 텍스트가 아닙니다",
        )
        .to_string()
    })?;

    let mut references = BTreeMap::new();
    for blob in &dir.blobs {
        if blob.path.starts_with("references/") && is_allowed_reference_path(&blob.path).is_ok() {
            let full_ref_path = join_repo_path(&dir.repo_subpath, &blob.path);
            let ref_bytes = client
                .fetch_raw_file(owner, repo, commit_sha, &full_ref_path, token, total_bytes)
                .await?;
            let text = String::from_utf8(ref_bytes).map_err(|_| {
                let ref_p = &blob.path;
                match current_app_lang() {
                    AppLang::ZhCn => format!("UGC_SKILL_BINARY_CONTENT: 参考文件 '{ref_p}' 不是合法 UTF-8 文本"),
                    AppLang::ZhTw => format!("UGC_SKILL_BINARY_CONTENT: 參考檔案 '{ref_p}' 不是合法 UTF-8 文字"),
                    AppLang::EnUs => format!("UGC_SKILL_BINARY_CONTENT: Reference file '{ref_p}' is not valid UTF-8 text"),
                    AppLang::JaJp => format!("UGC_SKILL_BINARY_CONTENT: 参照ファイル '{ref_p}' は有効な UTF-8 テキストではありません"),
                    AppLang::KoKr => format!("UGC_SKILL_BINARY_CONTENT: 참조 파일 '{ref_p}'이(가) 유효한 UTF-8 텍스트가 아닙니다"),
                }
            })?;
            references.insert(blob.path.clone(), text);
        }
    }

    let raw_pkg = ExternalSkillPackageInput {
        manifest,
        instructions,
        references,
    };
    let (clean_pkg, summary) =
        validate_external_skill_package(&raw_pkg, Some(&raw_manifest_val), Some(&rel_files));
    Ok((clean_pkg, summary))
}

pub async fn inspect_skills_in_repo(
    root: &Path,
    client: &GitHubClient,
    repo_ref: &GitHubRepoRef,
    commit_sha: &str,
    blobs: &[GitTreeBlob],
    token: Option<&str>,
) -> Result<(String, Vec<InspectedRepoSkillItem>, Vec<String>), String> {
    let (detected_kind, dirs) = discover_skill_directories(&repo_ref.subpath, blobs)?;
    let installed_ids: HashSet<String> = {
        let _guard = SKILLS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        load_registry(root)
            .map(|r| r.skills.into_iter().map(|s| s.qualified_id).collect())
            .unwrap_or_default()
    };

    let mut total_bytes = 0usize;
    let mut items = Vec::new();
    let mut warnings = Vec::new();

    for dir in dirs {
        match fetch_and_validate_single_skill_dir(
            client,
            &repo_ref.owner,
            &repo_ref.repo,
            commit_sha,
            &dir,
            token,
            &mut total_bytes,
        )
        .await
        {
            Ok((clean_pkg, summary)) => {
                let qualified_id =
                    build_qualified_skill_id(&repo_ref.owner, &clean_pkg.manifest.id);
                let already_installed = installed_ids.contains(&qualified_id);
                items.push(InspectedRepoSkillItem {
                    subpath: dir.repo_subpath,
                    raw_id: clean_pkg.manifest.id,
                    qualified_id,
                    version: clean_pkg.manifest.version,
                    title: clean_pkg.manifest.title,
                    title_en: clean_pkg.manifest.title_en,
                    when: clean_pkg.manifest.when,
                    tools: clean_pkg.manifest.tools,
                    effects: clean_pkg.manifest.effects,
                    valid: summary.valid,
                    validation_errors: summary.errors,
                    validation_warnings: summary.warnings,
                    already_installed,
                });
            }
            Err(err) => {
                let sub = &dir.repo_subpath;
                warnings.push(match current_app_lang() {
                    AppLang::ZhCn => format!("解析技能目录 '{sub}' 失败: {err}"),
                    AppLang::ZhTw => format!("解析技能目錄 '{sub}' 失敗: {err}"),
                    AppLang::EnUs => format!("Failed to parse skill directory '{sub}': {err}"),
                    AppLang::JaJp => format!("スキルディレクトリ '{sub}' の解析に失敗しました: {err}"),
                    AppLang::KoKr => format!("스킬 디렉터리 '{sub}' 파싱 실패: {err}"),
                });
                items.push(InspectedRepoSkillItem {
                    subpath: dir.repo_subpath.clone(),
                    raw_id: dir.local_dir.clone(),
                    qualified_id: build_qualified_skill_id(&repo_ref.owner, &dir.local_dir),
                    version: 0,
                    title: dir.local_dir,
                    title_en: None,
                    when: String::new(),
                    tools: vec![],
                    effects: vec![],
                    valid: false,
                    validation_errors: vec![err],
                    validation_warnings: vec![],
                    already_installed: false,
                });
            }
        }
    }

    Ok((detected_kind, items, warnings))
}

pub async fn fetch_github_skills_service(
    root: &Path,
    repo_ref: &GitHubRepoRef,
    selected_subpaths: Option<&[String]>,
    inherited_proxy: Option<String>,
    endpoints: GitHubEndpoints,
) -> Result<Vec<FetchedGitHubSkill>, String> {
    let client = GitHubClient::from_root(root, inherited_proxy, endpoints)?;
    let token = get_active_token_for_requests(root)?;
    let (resolved_repo_ref, resolved_ref) = client
        .resolve_repo_ref_with_branch_disambiguation(repo_ref, token.as_deref())
        .await?;
    let head = client
        .fetch_commit_head(
            &resolved_repo_ref.owner,
            &resolved_repo_ref.repo,
            &resolved_ref,
            None,
            token.as_deref(),
        )
        .await?;
    let commit_sha = head
        .commit_sha
        .ok_or_else(|| "UGC_API_PARSE_ERROR: Missing commit sha".to_string())?;
    let tree_sha = head.tree_sha.unwrap_or_else(|| commit_sha.clone());
    let (blobs, _) = client
        .fetch_subtree_blobs(
            &resolved_repo_ref.owner,
            &resolved_repo_ref.repo,
            &tree_sha,
            &resolved_repo_ref.subpath,
            token.as_deref(),
        )
        .await?;

    let (_, dirs) = discover_skill_directories(&resolved_repo_ref.subpath, &blobs)?;
    let selected_set: Option<HashSet<String>> = selected_subpaths
        .filter(|s| !s.is_empty())
        .map(|list| {
            list.iter()
                .filter_map(|p| normalize_relative_subpath(p).ok())
                .collect()
        });

    let mut total_bytes = 0usize;
    let mut results = Vec::new();
    for dir in dirs {
        if let Some(ref filter) = selected_set {
            if !filter.contains(&dir.repo_subpath) && !filter.contains(&dir.local_dir) {
                continue;
            }
        }
        let (clean_pkg, validation) = fetch_and_validate_single_skill_dir(
            &client,
            &resolved_repo_ref.owner,
            &resolved_repo_ref.repo,
            &commit_sha,
            &dir,
            token.as_deref(),
            &mut total_bytes,
        )
        .await?;
        let exact_ref = validate_repo_ref(&GitHubRepoRef {
            owner: resolved_repo_ref.owner.clone(),
            repo: resolved_repo_ref.repo.clone(),
            r#ref: Some(resolved_ref.clone()),
            subpath: dir.repo_subpath.clone(),
            canonical_url: String::new(),
        })?;
        let subtree_fingerprint = compute_subtree_fingerprint(&dir.blobs);
        let qualified_id =
            build_qualified_skill_id(&resolved_repo_ref.owner, &clean_pkg.manifest.id);
        let content_sha256 = compute_skill_package_sha256(&clean_pkg);
        let raw_id = clean_pkg.manifest.id.clone();

        results.push(FetchedGitHubSkill {
            repo_ref: exact_ref,
            resolved_ref: resolved_ref.clone(),
            commit_sha: commit_sha.clone(),
            tree_sha: tree_sha.clone(),
            subtree_fingerprint,
            etag: head.etag.clone(),
            qualified_id,
            raw_id,
            content_sha256,
            pkg: clean_pkg,
            validation,
        });
    }
    Ok(results)
}

fn build_simple_line_diff(old_text: &str, new_text: &str) -> String {
    let old_lines: Vec<&str> = old_text.lines().collect();
    let new_lines: Vec<&str> = new_text.lines().collect();
    let old_set: HashSet<&str> = old_lines.iter().copied().collect();
    let new_set: HashSet<&str> = new_lines.iter().copied().collect();

    let mut diff_lines = Vec::new();
    for line in &old_lines {
        if !new_set.contains(line) {
            diff_lines.push(format!("- {line}"));
        }
    }
    for line in &new_lines {
        if !old_set.contains(line) {
            diff_lines.push(format!("+ {line}"));
        }
    }
    if diff_lines.is_empty() && old_text != new_text {
        diff_lines.push(
            tr(
                "~ (行顺序或空白有调整)",
                "~ (行順序或空白有調整)",
                "~ (line order or whitespace adjusted)",
                "~ (行の順序または空白が変更されました)",
                "~ (줄 순서 또는 공백이 조정됨)",
            )
            .into(),
        );
    }
    diff_lines.join("\n")
}

pub async fn check_github_skill_update_service(
    root: &Path,
    qualified_ids: Option<&[String]>,
    inherited_proxy: Option<String>,
    endpoints: GitHubEndpoints,
) -> Result<Vec<SkillUpdateCheckResult>, String> {
    let records = {
        let _guard = SKILLS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        load_registry(root)?.skills
    };

    let targets: Vec<ExternalSkillRecord> = match qualified_ids.filter(|s| !s.is_empty()) {
        Some(ids) => {
            let set: HashSet<&str> = ids.iter().map(String::as_str).collect();
            records
                .into_iter()
                .filter(|r| set.contains(r.qualified_id.as_str()))
                .collect()
        }
        None => records
            .into_iter()
            .filter(|r| r.source_kind == "github_repo")
            .collect(),
    };

    let client = GitHubClient::from_root(root, inherited_proxy, endpoints)?;
    let token = get_active_token_for_requests(root)?;
    let mut results = Vec::new();
    let mut commit_cache: HashMap<(String, String, String), crate::ugc::github::CommitHeadResult> =
        HashMap::new();

    for record in targets {
        if record.source_kind != "github_repo" {
            results.push(SkillUpdateCheckResult {
                qualified_id: record.qualified_id,
                status: "not_trackable".into(),
                has_update: false,
                requires_permission_reapproval: false,
                error_message: Some(
                    tr(
                        "非 GitHub 仓库来源的外部 Skill 不支持自动检测更新",
                        "非 GitHub 儲存庫來源的外部 Skill 不支援自動檢查更新",
                        "External Skills not from a GitHub repository do not support automatic update checks",
                        "GitHub リポジトリ以外から導入された外部 Skill は自動更新チェックに対応していません",
                        "GitHub 저장소 출처가 아닌 외부 Skill은 자동 업데이트 확인을 지원하지 않습니다",
                    )
                    .into(),
                ),
                preview: None,
            });
            continue;
        }
        let Some(ref tracking) = record.repo_tracking else {
            results.push(SkillUpdateCheckResult {
                qualified_id: record.qualified_id,
                status: "not_trackable".into(),
                has_update: false,
                requires_permission_reapproval: false,
                error_message: Some(
                    tr(
                        "缺少 GitHub 仓库追踪元数据",
                        "缺少 GitHub 儲存庫追蹤中繼資料",
                        "Missing GitHub repository tracking metadata",
                        "GitHub リポジトリの追跡メタデータが不足しています",
                        "GitHub 저장소 추적 메타데이터가 누락되었습니다",
                    )
                    .into(),
                ),
                preview: None,
            });
            continue;
        };

        let check_res: Result<SkillUpdateCheckResult, String> = async {
            let (resolved_repo_ref, resolved_ref) = client
                .resolve_repo_ref_with_branch_disambiguation(&tracking.repo_ref, token.as_deref())
                .await?;
            let cache_key = (
                resolved_repo_ref.owner.clone(),
                resolved_repo_ref.repo.clone(),
                resolved_ref.clone(),
            );
            let head = if let Some(cached) = commit_cache.get(&cache_key) {
                cached.clone()
            } else {
                let h = client
                    .fetch_commit_head(
                        &resolved_repo_ref.owner,
                        &resolved_repo_ref.repo,
                        &resolved_ref,
                        tracking.etag.as_deref(),
                        token.as_deref(),
                    )
                    .await?;
                // Only cache concrete non-304 commit heads with a valid commit_sha.
                // A 304 Not Modified response is scoped exclusively to this skill's ETag
                // and must never be reused for sibling skills in the same repository.
                if !h.not_modified && h.commit_sha.is_some() {
                    commit_cache.insert(cache_key, h.clone());
                }
                h
            };

            if head.not_modified
                || head.commit_sha.as_deref() == Some(tracking.last_commit_sha.as_str())
            {
                return Ok(SkillUpdateCheckResult {
                    qualified_id: record.qualified_id.clone(),
                    status: "up_to_date".into(),
                    has_update: false,
                    requires_permission_reapproval: false,
                    error_message: None,
                    preview: None,
                });
            }

            let commit_sha = head
                .commit_sha
                .ok_or_else(|| "UGC_API_PARSE_ERROR: Missing commit sha".to_string())?;
            let tree_sha = head.tree_sha.unwrap_or_else(|| commit_sha.clone());
            let (blobs, _) = client
                .fetch_subtree_blobs(
                    &resolved_repo_ref.owner,
                    &resolved_repo_ref.repo,
                    &tree_sha,
                    &resolved_repo_ref.subpath,
                    token.as_deref(),
                )
                .await?;
            let subtree_fingerprint = compute_subtree_fingerprint(&blobs);
            if subtree_fingerprint == tracking.subtree_fingerprint {
                return Ok(SkillUpdateCheckResult {
                    qualified_id: record.qualified_id.clone(),
                    status: "up_to_date".into(),
                    has_update: false,
                    requires_permission_reapproval: false,
                    error_message: None,
                    preview: None,
                });
            }

            let dir = DiscoveredSkillDir {
                local_dir: String::new(),
                repo_subpath: resolved_repo_ref.subpath.clone(),
                blobs,
            };
            let mut total_bytes = 0usize;
            let (new_pkg, validation) = fetch_and_validate_single_skill_dir(
                &client,
                &resolved_repo_ref.owner,
                &resolved_repo_ref.repo,
                &commit_sha,
                &dir,
                token.as_deref(),
                &mut total_bytes,
            )
            .await?;
            if !validation.valid {
                let joined = validation.errors.join("; ");
                return Err(match current_app_lang() {
                    AppLang::ZhCn => format!("UGC_SKILL_UPDATE_VALIDATION_FAILED: 远端新版本未通过安全校验: {joined}"),
                    AppLang::ZhTw => format!("UGC_SKILL_UPDATE_VALIDATION_FAILED: 遠端新版本未通過安全驗證: {joined}"),
                    AppLang::EnUs => format!("UGC_SKILL_UPDATE_VALIDATION_FAILED: Remote new version failed security validation: {joined}"),
                    AppLang::JaJp => format!("UGC_SKILL_UPDATE_VALIDATION_FAILED: リモートの新バージョンがセキュリティ検証に失敗しました: {joined}"),
                    AppLang::KoKr => format!("UGC_SKILL_UPDATE_VALIDATION_FAILED: 원격 새 버전이 보안 검증을 통과하지 못했습니다: {joined}"),
                });
            }

            let new_content_sha256 = compute_skill_package_sha256(&new_pkg);
            if new_content_sha256 == record.content_sha256 {
                return Ok(SkillUpdateCheckResult {
                    qualified_id: record.qualified_id.clone(),
                    status: "up_to_date".into(),
                    has_update: false,
                    requires_permission_reapproval: false,
                    error_message: None,
                    preview: None,
                });
            }

            let old_pkg = read_skill_package_dir(root, &record.package_dir)?;
            let old_approved_tools: HashSet<&str> =
                record.approved_tools.iter().map(String::as_str).collect();
            let old_approved_effects: HashSet<&str> =
                record.approved_effects.iter().map(String::as_str).collect();
            let new_tools_set: HashSet<&str> =
                new_pkg.manifest.tools.iter().map(String::as_str).collect();
            let new_effects_set: HashSet<&str> =
                new_pkg.manifest.effects.iter().map(String::as_str).collect();

            let added_tools: Vec<String> = new_pkg
                .manifest
                .tools
                .iter()
                .filter(|t| !old_approved_tools.contains(t.as_str()))
                .cloned()
                .collect();
            let removed_tools: Vec<String> = record
                .approved_tools
                .iter()
                .filter(|t| !new_tools_set.contains(t.as_str()))
                .cloned()
                .collect();
            let added_effects: Vec<String> = new_pkg
                .manifest
                .effects
                .iter()
                .filter(|e| !old_approved_effects.contains(e.as_str()))
                .cloned()
                .collect();
            let removed_effects: Vec<String> = record
                .approved_effects
                .iter()
                .filter(|e| !new_effects_set.contains(e.as_str()))
                .cloned()
                .collect();

            let requires_permission_reapproval =
                !added_tools.is_empty() || !added_effects.is_empty();
            let instructions_diff =
                build_simple_line_diff(&old_pkg.instructions, &new_pkg.instructions);

            let preview = ExternalSkillUpdatePreview {
                qualified_id: record.qualified_id.clone(),
                old_version: record.version,
                new_version: new_pkg.manifest.version,
                old_commit_sha: tracking.last_commit_sha.clone(),
                new_commit_sha: commit_sha,
                new_tree_sha: tree_sha,
                new_subtree_fingerprint: subtree_fingerprint,
                new_etag: head.etag,
                new_content_sha256,
                added_tools,
                removed_tools,
                added_effects,
                removed_effects,
                unsupported_tools: validation.unsupported_tools,
                instructions_diff,
                new_package: new_pkg,
            };
            {
                let _guard = SKILLS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
                save_pending_update(root, &preview)?;
            }

            Ok(SkillUpdateCheckResult {
                qualified_id: record.qualified_id.clone(),
                status: "update_available".into(),
                has_update: true,
                requires_permission_reapproval,
                error_message: None,
                preview: Some(preview),
            })
        }
        .await;

        match check_res {
            Ok(item) => results.push(item),
            Err(err) => results.push(SkillUpdateCheckResult {
                qualified_id: record.qualified_id,
                status: "error".into(),
                has_update: false,
                requires_permission_reapproval: false,
                error_message: Some(err),
                preview: None,
            }),
        }
    }

    Ok(results)
}

pub fn apply_external_skill_update_to_root(
    root: &Path,
    qualified_id: &str,
    approved_tools: &[String],
    approved_effects: &[String],
    confirm_privilege_expansion: bool,
) -> Result<ExternalSkillRecord, String> {
    let _guard = SKILLS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut reg = load_registry(root)?;
    let idx = reg
        .skills
        .iter()
        .position(|s| s.qualified_id == qualified_id)
        .ok_or_else(|| format!("UGC_SKILL_NOT_FOUND: External skill '{qualified_id}' not found"))?;
    let existing = reg.skills[idx].clone();
    if existing.source_kind != "github_repo" {
        return Err(tr(
            "UGC_SKILL_NOT_TRACKABLE: 非 GitHub 仓库来源的 Skill 不支持更新",
            "UGC_SKILL_NOT_TRACKABLE: 非 GitHub 儲存庫來源的 Skill 不支援更新",
            "UGC_SKILL_NOT_TRACKABLE: Skills not sourced from a GitHub repository do not support updates",
            "UGC_SKILL_NOT_TRACKABLE: GitHub リポジトリ由来でない Skill は更新に対応していません",
            "UGC_SKILL_NOT_TRACKABLE: GitHub 저장소 출처가 아닌 Skill은 업데이트를 지원하지 않습니다",
        )
        .into());
    }

    let preview = load_pending_update(root, qualified_id)?;
    let (clean_pkg, validation) =
        validate_external_skill_package(&preview.new_package, None, None);
    if !validation.valid {
        return Err(validation.errors.join("; "));
    }

    let has_privilege_expansion =
        !preview.added_tools.is_empty() || !preview.added_effects.is_empty();
    if has_privilege_expansion && !confirm_privilege_expansion {
        let added_tools = &preview.added_tools;
        let added_effects = &preview.added_effects;
        return Err(match current_app_lang() {
            AppLang::ZhCn => format!("UGC_SKILL_REAPPROVAL_REQUIRED: 检测到权限扩大（新增工具: {added_tools:?}, 新增效应: {added_effects:?}），必须由用户重新审核并确认后才能升级"),
            AppLang::ZhTw => format!("UGC_SKILL_REAPPROVAL_REQUIRED: 偵測到權限擴大（新增工具: {added_tools:?}, 新增效應: {added_effects:?}），必須由使用者重新審核並確認後才能升級"),
            AppLang::EnUs => format!("UGC_SKILL_REAPPROVAL_REQUIRED: Privilege expansion detected (added tools: {added_tools:?}, added effects: {added_effects:?}); user re-approval is required before upgrading"),
            AppLang::JaJp => format!("UGC_SKILL_REAPPROVAL_REQUIRED: 権限の拡大を検出しました（追加ツール: {added_tools:?}、追加エフェクト: {added_effects:?}）。アップグレードにはユーザーの再承認が必要です"),
            AppLang::KoKr => format!("UGC_SKILL_REAPPROVAL_REQUIRED: 권한 확대가 감지되었습니다 (추가 도구: {added_tools:?}, 추가 효과: {added_effects:?}). 업그레이드하려면 사용자의 재승인이 필요합니다"),
        });
    }

    let clean_approved_tools = filter_approved_tools(&clean_pkg.manifest.tools, approved_tools)?;
    let clean_approved_effects =
        filter_approved_effects(&clean_pkg.manifest.effects, approved_effects)?;

    // Ensure every new effect declared by the skill is explicitly approved
    let approved_effect_set: HashSet<&str> =
        clean_approved_effects.iter().map(String::as_str).collect();
    for eff in &clean_pkg.manifest.effects {
        if !approved_effect_set.contains(eff.as_str()) {
            return Err(match current_app_lang() {
                AppLang::ZhCn => format!("UGC_SKILL_REAPPROVAL_REQUIRED: 必须明确批准新增效应 '{eff}' 才能完成升级"),
                AppLang::ZhTw => format!("UGC_SKILL_REAPPROVAL_REQUIRED: 必須明確核准新增效應 '{eff}' 才能完成升級"),
                AppLang::EnUs => format!("UGC_SKILL_REAPPROVAL_REQUIRED: New effect '{eff}' must be explicitly approved to complete upgrade"),
                AppLang::JaJp => format!("UGC_SKILL_REAPPROVAL_REQUIRED: アップグレードを完了するには追加エフェクト '{eff}' を明示的に承認する必要があります"),
                AppLang::KoKr => format!("UGC_SKILL_REAPPROVAL_REQUIRED: 업그레이드를 완료하려면 새 효과 '{eff}'을(를) 명시적으로 승인해야 합니다"),
            });
        }
    }

    write_skill_package_dir(root, &existing.package_dir, &clean_pkg)?;

    let now = Utc::now().to_rfc3339();
    let mut updated = existing;
    updated.version = clean_pkg.manifest.version;
    updated.title = clean_pkg.manifest.title.clone();
    updated.updated_at = now.clone();
    updated.content_sha256 = preview.new_content_sha256;
    updated.approved_tools = clean_approved_tools;
    updated.approved_effects = clean_approved_effects;
    if let Some(ref mut tracking) = updated.repo_tracking {
        tracking.last_commit_sha = preview.new_commit_sha;
        tracking.last_tree_sha = preview.new_tree_sha;
        tracking.subtree_fingerprint = preview.new_subtree_fingerprint;
        tracking.etag = preview.new_etag;
        tracking.last_checked_at = now;
    }

    reg.skills[idx] = updated.clone();
    save_registry(root, &reg)?;
    clear_pending_update(root, qualified_id);
    Ok(updated)
}

// ============================================================================
// Tauri Commands (§6.3 & §6.4 External Skills)
// ============================================================================

#[tauri::command]
pub async fn fgaa_ugc_fetch_github_skills(
    app_config: tauri::State<'_, std::sync::Arc<AppConfigState>>,
    repo_ref: GitHubRepoRef,
    selected_subpaths: Option<Vec<String>>,
) -> Result<Vec<FetchedGitHubSkill>, String> {
    let inherited = read_global_mxu_proxy(Some(&app_config));
    let root = tauri::async_runtime::spawn_blocking(storage_root)
        .await
        .map_err(|e| e.to_string())??;
    fetch_github_skills_service(
        &root,
        &repo_ref,
        selected_subpaths.as_deref(),
        inherited,
        GitHubEndpoints::default(),
    )
    .await
}

#[tauri::command]
pub async fn fgaa_ugc_check_github_skill_update(
    app_config: tauri::State<'_, std::sync::Arc<AppConfigState>>,
    qualified_ids: Option<Vec<String>>,
) -> Result<Vec<SkillUpdateCheckResult>, String> {
    let inherited = read_global_mxu_proxy(Some(&app_config));
    let root = tauri::async_runtime::spawn_blocking(storage_root)
        .await
        .map_err(|e| e.to_string())??;
    check_github_skill_update_service(
        &root,
        qualified_ids.as_deref(),
        inherited,
        GitHubEndpoints::default(),
    )
    .await
}

#[tauri::command]
pub async fn fgaa_ugc_list_external_skills() -> Result<Vec<ExternalSkillDetail>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = storage_root()?;
        list_external_skills_from_root(&root)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_ugc_install_external_skill(
    pkg: ExternalSkillPackageInput,
    source_meta: ExternalSkillSourceMeta,
    approved_tools: Vec<String>,
    approved_effects: Vec<String>,
    enable_after_install: Option<bool>,
) -> Result<ExternalSkillRecord, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = storage_root()?;
        install_external_skill_to_root(
            &root,
            &pkg,
            &source_meta,
            &approved_tools,
            &approved_effects,
            enable_after_install.unwrap_or(false),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_ugc_apply_external_skill_update(
    qualified_id: String,
    approved_tools: Vec<String>,
    approved_effects: Vec<String>,
    confirm_privilege_expansion: Option<bool>,
) -> Result<ExternalSkillRecord, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = storage_root()?;
        apply_external_skill_update_to_root(
            &root,
            &qualified_id,
            &approved_tools,
            &approved_effects,
            confirm_privilege_expansion.unwrap_or(false),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_ugc_set_external_skill_enabled(
    qualified_id: String,
    enabled: bool,
) -> Result<ExternalSkillRecord, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = storage_root()?;
        set_external_skill_enabled_in_root(&root, &qualified_id, enabled)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_ugc_uninstall_external_skill(
    qualified_id: String,
) -> Result<UninstallExternalSkillResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = storage_root()?;
        uninstall_external_skill_from_root(&root, &qualified_id)
    })
    .await
    .map_err(|e| e.to_string())?
}
