//! Cross-platform `.fgaanav` ZIP staging & container security validator (§3.5 P0-5).
//!
//! Enforces:
//! - Archive size <= 16 MiB, entry count <= 256, total decompressed bytes <= 32 MiB
//! - Strict ASCII canonical relative paths (`..`, `\`, `:`, leading `/`, depth > 6 rejected)
//! - Exact & case-folded duplicate path rejection (prevents Windows case-insensitive collision)
//! - Symlink, non-regular Unix file mode, and encrypted entry rejection
//! - Whitelisted directory/extension schema ONLY (`nav-pack.json`, `scenes/*.json`,
//!   `maps/*.json`, `targets/<region>/<questId>-<phase>.json`, `templates/*.png`, `checks/cases.json`)
//! - JSON UTF-8, syntax, <= 1 MiB size cap, nesting depth <= 16
//! - Pure-Rust cross-platform PNG validation (`png_check::validate_template_png`)
//! - Bidirectional 1:1 SHA-256 verification against `nav-pack.json.files`

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};

use serde_json::Value;
use sha2::{Digest, Sha256};
use tempfile::TempDir;

use super::png_check;
use super::{
    is_valid_pack_id, is_valid_pack_version, is_valid_region_lower, is_valid_sha256_hex,
    NavValidationIssue,
};

pub const MAX_ARCHIVE_BYTES: usize = 16 * 1024 * 1024; // 16 MiB
pub const MAX_ENTRY_COUNT: usize = 256;
pub const MAX_TOTAL_DECOMPRESSED_BYTES: usize = 32 * 1024 * 1024; // 32 MiB
pub const MAX_JSON_FILE_BYTES: usize = 1024 * 1024; // 1 MiB
pub const MAX_JSON_NESTING_DEPTH: usize = 16;
pub const MAX_PATH_LEN: usize = 160;
pub const MAX_PATH_DEPTH: usize = 6;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AllowedPackFileKind {
    Manifest,
    Json,
    Png,
}

#[derive(Debug)]
pub struct StagedNavPack {
    pub temp_dir: TempDir,
    pub sha256: String,
    pub byte_length: u64,
    pub pack_id: String,
    pub pack_version: String,
    pub display_name: String,
    pub region: String,
    pub locale: Option<String>,
    pub scope_kind: String,
    pub min_host_capability_version: u32,
    pub manifest: Value,
    pub extracted_files: BTreeMap<String, String>, // rel_path -> sha256
    pub event_window: Option<Value>,
}

impl StagedNavPack {
    pub fn dir_path(&self) -> &Path {
        self.temp_dir.path()
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

/// Validates and classifies a relative file path inside a `.fgaanav` archive.
fn validate_and_classify_path(raw: &str) -> Result<AllowedPackFileKind, NavValidationIssue> {
    if raw.is_empty()
        || raw.len() > MAX_PATH_LEN
        || raw.starts_with('/')
        || raw.ends_with('/')
        || raw.contains('\\')
        || raw.contains(':')
        || raw.contains('\0')
    {
        return Err(NavValidationIssue {
            code: "invalid_pack_path".into(),
            path: Some(raw.to_string()),
            message: format!("Unsafe archive entry path: '{raw}'"),
        });
    }
    if !raw
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'/'))
    {
        return Err(NavValidationIssue {
            code: "invalid_pack_path".into(),
            path: Some(raw.to_string()),
            message: format!("Path contains non-ASCII or disallowed characters: '{raw}'"),
        });
    }

    let segments: Vec<&str> = raw.split('/').collect();
    if segments.len() > MAX_PATH_DEPTH {
        return Err(NavValidationIssue {
            code: "invalid_pack_path".into(),
            path: Some(raw.to_string()),
            message: format!("Path depth {} exceeds limit {MAX_PATH_DEPTH}", segments.len()),
        });
    }
    for seg in &segments {
        if seg.is_empty() || *seg == "." || *seg == ".." {
            return Err(NavValidationIssue {
                code: "path_traversal".into(),
                path: Some(raw.to_string()),
                message: format!("Path traversal or empty segment forbidden in '{raw}'"),
            });
        }
    }

    match segments.as_slice() {
        ["nav-pack.json"] => Ok(AllowedPackFileKind::Manifest),
        ["scenes", file] if is_safe_stem_with_ext(file, ".json") => Ok(AllowedPackFileKind::Json),
        ["maps", file] if is_safe_stem_with_ext(file, ".json") => Ok(AllowedPackFileKind::Json),
        ["targets", region, file]
            if is_valid_region_lower(region) && is_valid_target_filename(file) =>
        {
            Ok(AllowedPackFileKind::Json)
        }
        ["templates", file] if is_safe_stem_with_ext(file, ".png") => Ok(AllowedPackFileKind::Png),
        ["checks", "cases.json"] => Ok(AllowedPackFileKind::Json),
        _ => Err(NavValidationIssue {
            code: "disallowed_entry_path".into(),
            path: Some(raw.to_string()),
            message: format!(
                "Entry '{raw}' is not in the allowed .fgaanav schema paths/extensions"
            ),
        }),
    }
}

fn validate_dir_entry_path(raw: &str) -> Result<(), NavValidationIssue> {
    let trimmed = raw.trim_end_matches('/');
    if trimmed.is_empty() {
        return Ok(());
    }
    if trimmed.len() > MAX_PATH_LEN
        || trimmed.starts_with('/')
        || trimmed.contains('\\')
        || trimmed.contains(':')
        || trimmed.contains('\0')
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'/'))
    {
        return Err(NavValidationIssue {
            code: "invalid_pack_path".into(),
            path: Some(raw.to_string()),
            message: format!("Unsafe directory entry path: '{raw}'"),
        });
    }
    let segments: Vec<&str> = trimmed.split('/').collect();
    if segments.len() > MAX_PATH_DEPTH {
        return Err(NavValidationIssue {
            code: "invalid_pack_path".into(),
            path: Some(raw.to_string()),
            message: format!("Directory depth exceeds limit {MAX_PATH_DEPTH}: '{raw}'"),
        });
    }
    for seg in &segments {
        if seg.is_empty() || *seg == "." || *seg == ".." {
            return Err(NavValidationIssue {
                code: "path_traversal".into(),
                path: Some(raw.to_string()),
                message: format!("Directory path traversal forbidden in '{raw}'"),
            });
        }
    }
    match segments.as_slice() {
        ["scenes"] | ["maps"] | ["targets"] | ["templates"] | ["checks"] => Ok(()),
        ["targets", region] if is_valid_region_lower(region) => Ok(()),
        _ => Err(NavValidationIssue {
            code: "disallowed_entry_path".into(),
            path: Some(raw.to_string()),
            message: format!("Disallowed directory entry in .fgaanav: '{raw}'"),
        }),
    }
}

fn is_safe_stem_with_ext(file: &str, ext: &str) -> bool {
    let Some(stem) = file.strip_suffix(ext) else {
        return false;
    };
    !stem.is_empty()
        && stem != "."
        && stem != ".."
        && !stem.starts_with('.')
        && stem
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
}

fn is_valid_target_filename(file: &str) -> bool {
    let Some(stem) = file.strip_suffix(".json") else {
        return false;
    };
    let Some((quest_id, phase)) = stem.split_once('-') else {
        return false;
    };
    !quest_id.is_empty()
        && quest_id.len() <= 16
        && quest_id.bytes().all(|b| b.is_ascii_digit())
        && !phase.is_empty()
        && phase.len() <= 8
        && phase.bytes().all(|b| b.is_ascii_digit())
}

fn check_json_depth(value: &Value, depth: usize) -> Result<(), NavValidationIssue> {
    if depth > MAX_JSON_NESTING_DEPTH {
        return Err(NavValidationIssue {
            code: "json_depth_exceeded".into(),
            path: None,
            message: format!("JSON nesting depth exceeds limit {MAX_JSON_NESTING_DEPTH}"),
        });
    }
    match value {
        Value::Array(arr) => {
            for item in arr {
                check_json_depth(item, depth + 1)?;
            }
        }
        Value::Object(map) => {
            for v in map.values() {
                check_json_depth(v, depth + 1)?;
            }
        }
        _ => {}
    }
    Ok(())
}

/// Stage & validate a `.fgaanav` ZIP file from disk into a temporary directory under `staging_parent`.
pub fn stage_nav_pack_file(
    file_path: &Path,
    staging_parent: Option<&Path>,
) -> Result<StagedNavPack, Vec<NavValidationIssue>> {
    let meta = fs::metadata(file_path).map_err(|e| {
        vec![NavValidationIssue {
            code: "file_unreadable".into(),
            path: Some(file_path.to_string_lossy().to_string()),
            message: format!("Cannot read .fgaanav file: {e}"),
        }]
    })?;
    if !meta.is_file() {
        return Err(vec![NavValidationIssue {
            code: "file_unreadable".into(),
            path: Some(file_path.to_string_lossy().to_string()),
            message: "Provided path is not a regular file".into(),
        }]);
    }
    if meta.len() > MAX_ARCHIVE_BYTES as u64 {
        return Err(vec![NavValidationIssue {
            code: "archive_too_large".into(),
            path: Some(file_path.to_string_lossy().to_string()),
            message: format!(
                "Archive size {} exceeds limit {} bytes",
                meta.len(),
                MAX_ARCHIVE_BYTES
            ),
        }]);
    }
    let bytes = fs::read(file_path).map_err(|e| {
        vec![NavValidationIssue {
            code: "file_unreadable".into(),
            path: Some(file_path.to_string_lossy().to_string()),
            message: format!("Failed reading .fgaanav file: {e}"),
        }]
    })?;
    stage_nav_pack_bytes(&bytes, staging_parent)
}

/// Stage & validate raw `.fgaanav` ZIP bytes into an auto-cleaning `TempDir`.
pub fn stage_nav_pack_bytes(
    archive_bytes: &[u8],
    staging_parent: Option<&Path>,
) -> Result<StagedNavPack, Vec<NavValidationIssue>> {
    if archive_bytes.is_empty() {
        return Err(vec![NavValidationIssue {
            code: "invalid_zip".into(),
            path: None,
            message: "Archive is empty".into(),
        }]);
    }
    if archive_bytes.len() > MAX_ARCHIVE_BYTES {
        return Err(vec![NavValidationIssue {
            code: "archive_too_large".into(),
            path: None,
            message: format!(
                "Archive size {} exceeds limit {} bytes",
                archive_bytes.len(),
                MAX_ARCHIVE_BYTES
            ),
        }]);
    }

    let archive_sha256 = sha256_hex(archive_bytes);
    let cursor = Cursor::new(archive_bytes);
    let mut archive = zip::ZipArchive::new(cursor).map_err(|e| {
        vec![NavValidationIssue {
            code: "invalid_zip".into(),
            path: None,
            message: format!("Not a valid .fgaanav ZIP archive: {e}"),
        }]
    })?;

    if archive.len() == 0 {
        return Err(vec![NavValidationIssue {
            code: "invalid_zip".into(),
            path: None,
            message: "ZIP archive contains no entries".into(),
        }]);
    }
    if archive.len() > MAX_ENTRY_COUNT {
        return Err(vec![NavValidationIssue {
            code: "too_many_entries".into(),
            path: None,
            message: format!(
                "Archive entry count {} exceeds limit {MAX_ENTRY_COUNT}",
                archive.len()
            ),
        }]);
    }

    let temp_dir = match staging_parent {
        Some(parent) => {
            fs::create_dir_all(parent).map_err(|e| {
                vec![NavValidationIssue {
                    code: "staging_io_error".into(),
                    path: None,
                    message: format!("Failed creating staging parent dir: {e}"),
                }]
            })?;
            tempfile::Builder::new()
                .prefix("navpack-stage-")
                .tempdir_in(parent)
                .map_err(|e| {
                    vec![NavValidationIssue {
                        code: "staging_io_error".into(),
                        path: None,
                        message: format!("Failed creating staging dir: {e}"),
                    }]
                })?
        }
        None => tempfile::Builder::new()
            .prefix("navpack-stage-")
            .tempdir()
            .map_err(|e| {
                vec![NavValidationIssue {
                    code: "staging_io_error".into(),
                    path: None,
                    message: format!("Failed creating staging dir: {e}"),
                }]
            })?,
    };

    let mut seen_folded: HashSet<String> = HashSet::new();
    let mut total_decompressed: usize = 0;
    let mut extracted_files: BTreeMap<String, String> = BTreeMap::new();
    let mut template_dims: BTreeMap<String, (u32, u32)> = BTreeMap::new();
    let mut manifest_val: Option<Value> = None;

    for idx in 0..archive.len() {
        let entry = match archive.by_index(idx) {
            Ok(f) => f,
            Err(e) => {
                let code = if e.to_string().to_ascii_lowercase().contains("password")
                    || e.to_string().to_ascii_lowercase().contains("encrypt")
                {
                    "encrypted_entry"
                } else {
                    "invalid_zip"
                };
                return Err(vec![NavValidationIssue {
                    code: code.into(),
                    path: None,
                    message: format!("Failed reading ZIP entry #{idx}: {e}"),
                }]);
            }
        };

        if entry.encrypted() {
            return Err(vec![NavValidationIssue {
                code: "encrypted_entry".into(),
                path: Some(entry.name().to_string()),
                message: format!("Encrypted ZIP entry forbidden: '{}'", entry.name()),
            }]);
        }

        // Reject symlinks and any non-regular Unix file types (FIFO, devices, sockets).
        if entry.is_symlink() {
            return Err(vec![NavValidationIssue {
                code: "symlink_forbidden".into(),
                path: Some(entry.name().to_string()),
                message: format!("Symbolic link entry forbidden in .fgaanav: '{}'", entry.name()),
            }]);
        }
        if let Some(mode) = entry.unix_mode() {
            let file_type = mode & 0o170000;
            if file_type == 0o120000 {
                return Err(vec![NavValidationIssue {
                    code: "symlink_forbidden".into(),
                    path: Some(entry.name().to_string()),
                    message: format!("Symbolic link entry forbidden in .fgaanav: '{}'", entry.name()),
                }]);
            }
            if file_type != 0 && file_type != 0o100000 && file_type != 0o040000 {
                return Err(vec![NavValidationIssue {
                    code: "non_regular_entry".into(),
                    path: Some(entry.name().to_string()),
                    message: format!(
                        "Non-regular file mode (0o{:o}) forbidden: '{}'",
                        mode,
                        entry.name()
                    ),
                }]);
            }
        }

        let raw_name = entry.name().to_string();
        if entry.is_dir() {
            validate_dir_entry_path(&raw_name).map_err(|e| vec![e])?;
            continue;
        }

        let kind = validate_and_classify_path(&raw_name).map_err(|e| vec![e])?;
        let folded = raw_name.to_ascii_lowercase();
        if !seen_folded.insert(folded) {
            return Err(vec![NavValidationIssue {
                code: "duplicate_entry_path".into(),
                path: Some(raw_name.clone()),
                message: format!("Duplicate or case-colliding ZIP entry path: '{raw_name}'"),
            }]);
        }

        let per_file_cap = match kind {
            AllowedPackFileKind::Manifest | AllowedPackFileKind::Json => MAX_JSON_FILE_BYTES,
            AllowedPackFileKind::Png => png_check::MAX_PNG_FILE_BYTES,
        };
        let remaining_total = MAX_TOTAL_DECOMPRESSED_BYTES.saturating_sub(total_decompressed);
        let read_cap = per_file_cap.min(remaining_total);

        let mut buf = Vec::new();
        let mut limited = entry.take((read_cap + 1) as u64);
        limited.read_to_end(&mut buf).map_err(|e| {
            vec![NavValidationIssue {
                code: "invalid_zip".into(),
                path: Some(raw_name.clone()),
                message: format!("Failed decompressing '{raw_name}': {e}"),
            }]
        })?;

        if buf.len() > remaining_total {
            return Err(vec![NavValidationIssue {
                code: "zip_bomb".into(),
                path: Some(raw_name.clone()),
                message: format!(
                    "Total decompressed size exceeds limit {} bytes while extracting '{raw_name}'",
                    MAX_TOTAL_DECOMPRESSED_BYTES
                ),
            }]);
        }
        if buf.len() > per_file_cap {
            return Err(vec![NavValidationIssue {
                code: "file_too_large".into(),
                path: Some(raw_name.clone()),
                message: format!(
                    "Entry '{raw_name}' exceeds single-file cap of {per_file_cap} bytes"
                ),
            }]);
        }
        total_decompressed += buf.len();

        match kind {
            AllowedPackFileKind::Manifest | AllowedPackFileKind::Json => {
                let text = std::str::from_utf8(&buf).map_err(|e| {
                    vec![NavValidationIssue {
                        code: "invalid_json".into(),
                        path: Some(raw_name.clone()),
                        message: format!("Entry '{raw_name}' is not valid UTF-8: {e}"),
                    }]
                })?;
                let parsed: Value = serde_json::from_str(text).map_err(|e| {
                    vec![NavValidationIssue {
                        code: "invalid_json".into(),
                        path: Some(raw_name.clone()),
                        message: format!("Entry '{raw_name}' is not valid JSON: {e}"),
                    }]
                })?;
                if let Err(mut depth_err) = check_json_depth(&parsed, 0) {
                    depth_err.path = Some(raw_name.clone());
                    return Err(vec![depth_err]);
                }
                if kind == AllowedPackFileKind::Manifest {
                    manifest_val = Some(parsed);
                }
            }
            AllowedPackFileKind::Png => {
                let info = png_check::validate_template_png(&buf).map_err(|e| {
                    vec![NavValidationIssue {
                        code: e.code.into(),
                        path: Some(raw_name.clone()),
                        message: format!("Template PNG '{raw_name}' rejected: {}", e.message),
                    }]
                })?;
                template_dims.insert(raw_name.clone(), (info.width, info.height));
            }
        }

        let file_sha = sha256_hex(&buf);
        let dest_path = join_validated_rel(temp_dir.path(), &raw_name);
        if let Some(parent) = dest_path.parent() {
            fs::create_dir_all(parent).map_err(|e| {
                vec![NavValidationIssue {
                    code: "staging_io_error".into(),
                    path: Some(raw_name.clone()),
                    message: format!("Failed creating staging parent dir: {e}"),
                }]
            })?;
        }
        fs::write(&dest_path, &buf).map_err(|e| {
            vec![NavValidationIssue {
                code: "staging_io_error".into(),
                path: Some(raw_name.clone()),
                message: format!("Failed writing staged file '{raw_name}': {e}"),
            }]
        })?;
        if kind != AllowedPackFileKind::Manifest {
            extracted_files.insert(raw_name, file_sha);
        }
    }

    let manifest = manifest_val.ok_or_else(|| {
        vec![NavValidationIssue {
            code: "missing_manifest".into(),
            path: Some("nav-pack.json".into()),
            message: "Archive is missing required nav-pack.json".into(),
        }]
    })?;

    let mut errors = Vec::new();
    let Some(obj) = manifest.as_object() else {
        return Err(vec![NavValidationIssue {
            code: "invalid_manifest_schema".into(),
            path: Some("nav-pack.json".into()),
            message: "nav-pack.json must be a JSON object".into(),
        }]);
    };

    let schema_version = obj.get("schemaVersion").and_then(|v| v.as_u64()).unwrap_or(0);
    if schema_version != 1 {
        errors.push(NavValidationIssue {
            code: "unsupported_schema_version".into(),
            path: Some("nav-pack.json".into()),
            message: format!("Unsupported nav-pack.json schemaVersion: {schema_version}"),
        });
    }

    let pack_id = obj
        .get("packId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if !is_valid_pack_id(&pack_id) {
        errors.push(NavValidationIssue {
            code: "invalid_pack_id".into(),
            path: Some("nav-pack.json".into()),
            message: format!("Invalid packId '{pack_id}'"),
        });
    }

    let pack_version = obj
        .get("packVersion")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if !is_valid_pack_version(&pack_version) {
        errors.push(NavValidationIssue {
            code: "invalid_pack_version".into(),
            path: Some("nav-pack.json".into()),
            message: format!("Invalid packVersion '{pack_version}'"),
        });
    }

    let display_name = obj
        .get("displayName")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if display_name.is_empty() || display_name.len() > 200 {
        errors.push(NavValidationIssue {
            code: "invalid_manifest_schema".into(),
            path: Some("nav-pack.json".into()),
            message: "displayName must be 1..=200 characters".into(),
        });
    }

    let region = obj
        .get("region")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if !is_valid_region_lower(&region) {
        errors.push(NavValidationIssue {
            code: "invalid_region".into(),
            path: Some("nav-pack.json".into()),
            message: format!("Invalid region '{region}' (expected cn|jp|na|tw|kr)"),
        });
    }

    let locale = obj
        .get("locale")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let scope_kind = obj
        .get("scopeKind")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if !matches!(
        scope_kind.as_str(),
        "single_quest" | "spot" | "floor" | "chapter" | "event"
    ) {
        errors.push(NavValidationIssue {
            code: "invalid_scope_kind".into(),
            path: Some("nav-pack.json".into()),
            message: format!("Invalid scopeKind '{scope_kind}'"),
        });
    }

    let min_host_capability_version = obj
        .get("minHostCapabilityVersion")
        .and_then(|v| v.as_u64())
        .and_then(|n| u32::try_from(n).ok())
        .unwrap_or(1);

    // Bidirectional 1:1 SHA-256 verification against `nav-pack.json.files`
    match obj.get("files").and_then(|v| v.as_object()) {
        None => errors.push(NavValidationIssue {
            code: "missing_files_map".into(),
            path: Some("nav-pack.json".into()),
            message: "nav-pack.json is missing required 'files' digest map".into(),
        }),
        Some(declared_files) => {
            for (rel, digest_val) in declared_files {
                let expected = digest_val.as_str().unwrap_or("");
                if !is_valid_sha256_hex(expected) {
                    errors.push(NavValidationIssue {
                        code: "invalid_digest_format".into(),
                        path: Some(rel.clone()),
                        message: format!("Invalid SHA-256 digest declared for '{rel}'"),
                    });
                    continue;
                }
                match extracted_files.get(rel) {
                    None => errors.push(NavValidationIssue {
                        code: "missing_declared_file".into(),
                        path: Some(rel.clone()),
                        message: format!("File declared in nav-pack.json.files is missing: '{rel}'"),
                    }),
                    Some(actual) if actual != expected => errors.push(NavValidationIssue {
                        code: "digest_mismatch".into(),
                        path: Some(rel.clone()),
                        message: format!(
                            "SHA-256 mismatch for '{rel}': expected={expected} actual={actual}"
                        ),
                    }),
                    Some(_) => {}
                }
            }
            for rel in extracted_files.keys() {
                if !declared_files.contains_key(rel) {
                    errors.push(NavValidationIssue {
                        code: "undeclared_file".into(),
                        path: Some(rel.clone()),
                        message: format!(
                            "Archive file '{rel}' is not declared in nav-pack.json.files"
                        ),
                    });
                }
            }
        }
    }

    // Verify template dimension consistency if declared in `entries.templates`
    if let Some(templates) = obj
        .get("entries")
        .and_then(|v| v.get("templates"))
        .and_then(|v| v.as_array())
    {
        for tpl in templates {
            if let Some(path) = tpl.get("path").and_then(|v| v.as_str()) {
                if let Some(&(actual_w, actual_h)) = template_dims.get(path) {
                    if let Some(decl_w) = tpl.get("width").and_then(|v| v.as_u64()) {
                        if decl_w != u64::from(actual_w) {
                            errors.push(NavValidationIssue {
                                code: "template_dimension_mismatch".into(),
                                path: Some(path.to_string()),
                                message: format!(
                                    "Template '{path}' width mismatch: declared {decl_w} != actual {actual_w}"
                                ),
                            });
                        }
                    }
                    if let Some(decl_h) = tpl.get("height").and_then(|v| v.as_u64()) {
                        if decl_h != u64::from(actual_h) {
                            errors.push(NavValidationIssue {
                                code: "template_dimension_mismatch".into(),
                                path: Some(path.to_string()),
                                message: format!(
                                    "Template '{path}' height mismatch: declared {decl_h} != actual {actual_h}"
                                ),
                            });
                        }
                    }
                } else {
                    errors.push(NavValidationIssue {
                        code: "missing_template_file".into(),
                        path: Some(path.to_string()),
                        message: format!("Template declared in entries.templates missing: '{path}'"),
                    });
                }
            }
        }
    }

    if !errors.is_empty() {
        return Err(errors);
    }

    let event_window = obj
        .get("eventWindow")
        .filter(|v| !v.is_null())
        .cloned();

    Ok(StagedNavPack {
        temp_dir,
        sha256: archive_sha256,
        byte_length: archive_bytes.len() as u64,
        pack_id,
        pack_version,
        display_name,
        region,
        locale,
        scope_kind,
        min_host_capability_version,
        manifest,
        extracted_files,
        event_window,
    })
}

/// Re-verifies an already-unpacked immutable pack directory on disk against its `nav-pack.json`
/// SHA-256 table and PNG checks (used during rollback verification).
pub fn verify_installed_pack_dir(pack_dir: &Path) -> Result<(), String> {
    let manifest_path = pack_dir.join("nav-pack.json");
    let raw = fs::read_to_string(&manifest_path)
        .map_err(|e| format!("Missing nav-pack.json in {}: {e}", pack_dir.display()))?;
    let manifest: Value = serde_json::from_str(&raw)
        .map_err(|e| format!("Corrupt nav-pack.json in {}: {e}", pack_dir.display()))?;
    let files = manifest
        .get("files")
        .and_then(|v| v.as_object())
        .ok_or_else(|| "nav-pack.json missing files map".to_string())?;
    for (rel, digest_val) in files {
        let kind = validate_and_classify_path(rel).map_err(|e| e.message)?;
        let expected = digest_val
            .as_str()
            .filter(|s| is_valid_sha256_hex(s))
            .ok_or_else(|| format!("Invalid SHA-256 entry for {rel}"))?;
        let full = join_validated_rel(pack_dir, rel);
        let bytes = fs::read(&full)
            .map_err(|e| format!("Missing pack file {rel}: {e}"))?;
        let actual = sha256_hex(&bytes);
        if actual != expected {
            return Err(format!(
                "SHA-256 mismatch for {rel}: expected={expected} actual={actual}"
            ));
        }
        if kind == AllowedPackFileKind::Png {
            png_check::validate_template_png(&bytes)
                .map_err(|e| format!("Corrupt PNG {rel}: {}", e.message))?;
        }
    }
    Ok(())
}

fn join_validated_rel(base: &Path, rel: &str) -> PathBuf {
    let mut out = base.to_path_buf();
    for seg in rel.split('/') {
        out.push(seg);
    }
    out
}

#[cfg(test)]
pub mod test_helpers {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    pub fn build_valid_fuyuki_xb_pack_bytes(pack_id: &str, version: &str) -> Vec<u8> {
        let scene_json = serde_json::json!({
            "schemaVersion": 1,
            "sceneId": "war-100",
            "region": "cn",
            "baseWidth": 1280,
            "baseHeight": 720,
            "coordinateSpace": "gameArea_720p",
            "nodes": [
                {
                    "id": "quest_list",
                    "kind": "quest_list",
                    "requiredClues": [{
                        "type": "ocr_text",
                        "texts": ["未确认坐标X-B"],
                        "matchKind": "contains_normalized",
                        "area": { "x": 580, "y": 40, "width": 640, "height": 110, "wideAnchor": "right" },
                        "minConfidence": 0.85
                    }]
                },
                {
                    "id": "support",
                    "kind": "support",
                    "requiredClues": [{
                        "type": "ocr_text",
                        "texts": ["助战选择"],
                        "matchKind": "contains_normalized",
                        "area": { "x": 0, "y": 0, "width": 520, "height": 110, "wideAnchor": "left" },
                        "minConfidence": 0.85
                    }]
                }
            ],
            "transitions": [{
                "id": "quest_list_to_support",
                "fromNodeId": "quest_list",
                "toNodeId": "support",
                "actionType": "select_quest_row",
                "requiresTargetRow": true,
                "verified": true,
                "defaultLatencyMs": 1500,
                "recoveryCostMs": 4500,
                "maxRetries": 2,
                "settleTimeoutMs": 5000
            }]
        })
        .to_string();

        let target_json = serde_json::json!({
            "schemaVersion": 1,
            "questKey": "CN/93000002/3",
            "target": { "region": "cn", "questId": 93000002, "phase": 3 },
            "category": "main_free_quest",
            "context": {
                "warId": 100,
                "chapterOrEventId": "war-100",
                "chapterOrEventName": "特异点F 冬木",
                "spotId": "spot-10002",
                "locale": "zh-CN"
            },
            "sceneRef": "war-100",
            "spotLabels": ["未确认坐标X-B"],
            "row": {
                "titles": ["爆炸中心地"],
                "baseAp": 4,
                "halfApAllowed": false,
                "kind": "free",
                "repeatPolicy": "repeatLast",
                "requireFreeTag": true,
                "clearRequirement": "any",
                "requireRewardObtained": false,
                "minConfidence": 0.88
            },
            "expectedEnd": "support",
            "verifiedStarts": ["quest_list"],
            "estimatedActionsByStart": { "quest_list": 1 },
            "installable": true,
            "missing": []
        })
        .to_string();

        let cases_json = serde_json::json!({
            "schemaVersion": 1,
            "cases": [{
                "id": "xb-pos-1",
                "questKey": "CN/93000002/3",
                "kind": "positive",
                "startNode": "quest_list",
                "frames": [],
                "expected": { "outcome": "complete", "expectedTargetNode": "support", "maxActions": 1, "zeroInputRequired": false }
            }]
        })
        .to_string();

        let tpl_png = png_check::encode_solid_rgba_png(32, 32, [20, 40, 80, 255]);

        let files_map = serde_json::json!({
            "scenes/war-100.json": sha256_hex(scene_json.as_bytes()),
            "targets/cn/93000002-3.json": sha256_hex(target_json.as_bytes()),
            "templates/marker.png": sha256_hex(&tpl_png),
            "checks/cases.json": sha256_hex(cases_json.as_bytes()),
        });

        let manifest = serde_json::json!({
            "schemaVersion": 1,
            "packId": pack_id,
            "packVersion": version,
            "displayName": format!("国服 冬木 X-B ({pack_id})"),
            "description": "Test pack",
            "author": "tester",
            "region": "cn",
            "locale": "zh-CN",
            "scopeKind": "single_quest",
            "minHostCapabilityVersion": 1,
            "createdAt": "2026-12-26T12:00:00Z",
            "eventWindow": null,
            "entries": {
                "scenes": ["scenes/war-100.json"],
                "maps": [],
                "targets": ["targets/cn/93000002-3.json"],
                "templates": [{
                    "id": "tpl-marker",
                    "path": "templates/marker.png",
                    "refGameAreaHeight": 720,
                    "width": 32,
                    "height": 32,
                    "matchMode": "template"
                }],
                "checks": "checks/cases.json"
            },
            "files": files_map
        })
        .to_string();

        build_zip_from_entries(&[
            ("nav-pack.json", manifest.as_bytes(), None),
            ("scenes/war-100.json", scene_json.as_bytes(), None),
            ("targets/cn/93000002-3.json", target_json.as_bytes(), None),
            ("templates/marker.png", &tpl_png, None),
            ("checks/cases.json", cases_json.as_bytes(), None),
        ])
    }

    pub fn build_zip_from_entries(entries: &[(&str, &[u8], Option<u32>)]) -> Vec<u8> {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut cursor);
            for &(name, data, unix_mode) in entries {
                let mut opts = SimpleFileOptions::default()
                    .compression_method(zip::CompressionMethod::Deflated);
                if unix_mode.is_some_and(|m| (m & 0o170000) == 0o120000) {
                    zw.add_symlink(name, String::from_utf8_lossy(data), opts)
                        .unwrap();
                } else {
                    if let Some(mode) = unix_mode {
                        opts = opts.unix_permissions(mode);
                    }
                    zw.start_file(name, opts).unwrap();
                    zw.write_all(data).unwrap();
                }
            }
            zw.finish().unwrap();
        }
        cursor.into_inner()
    }
}

#[cfg(test)]
mod tests {
    use super::test_helpers::*;
    use super::*;

    #[test]
    fn stages_valid_fgaanav_pack_and_verifies_on_disk() {
        let bytes = build_valid_fuyuki_xb_pack_bytes("cn-fuyuki-xb", "1.0.0");
        let staged = stage_nav_pack_bytes(&bytes, None).expect("valid pack must stage");
        assert_eq!(staged.pack_id, "cn-fuyuki-xb");
        assert_eq!(staged.pack_version, "1.0.0");
        assert_eq!(staged.region, "cn");
        assert!(staged.dir_path().join("nav-pack.json").is_file());
        assert!(staged.dir_path().join("templates/marker.png").is_file());
        verify_installed_pack_dir(staged.dir_path()).expect("on-disk verification must pass");
    }

    #[test]
    fn rejects_path_traversal_symlink_duplicate_disallowed_ext_and_digest_tamper() {
        // 1. Path traversal `../`
        let traversal = build_zip_from_entries(&[("../evil.json", b"{}", None)]);
        let errs = stage_nav_pack_bytes(&traversal, None).unwrap_err();
        assert_eq!(errs[0].code, "path_traversal");

        // 2. Backslash & drive letter
        let win_path = build_zip_from_entries(&[("C:\\evil.json", b"{}", None)]);
        assert_eq!(
            stage_nav_pack_bytes(&win_path, None).unwrap_err()[0].code,
            "invalid_pack_path"
        );

        // 3. Symlink unix mode (0o120777)
        let symlink =
            build_zip_from_entries(&[("scenes/link.json", b"/etc/passwd", Some(0o120777))]);
        assert_eq!(
            stage_nav_pack_bytes(&symlink, None).unwrap_err()[0].code,
            "symlink_forbidden"
        );

        // 4. Case-folded duplicate entry
        let dup = build_zip_from_entries(&[
            ("scenes/war-100.json", b"{}", None),
            ("scenes/WAR-100.json", b"{}", None),
        ]);
        assert_eq!(
            stage_nav_pack_bytes(&dup, None).unwrap_err()[0].code,
            "duplicate_entry_path"
        );

        // 5. Disallowed extension (.sh)
        let bad_ext = build_zip_from_entries(&[("scenes/run.sh", b"#!/bin/sh", None)]);
        assert_eq!(
            stage_nav_pack_bytes(&bad_ext, None).unwrap_err()[0].code,
            "disallowed_entry_path"
        );

        // 6. Corrupted PNG inside templates/
        let bad_png = build_zip_from_entries(&[("templates/bad.png", b"not-a-png", None)]);
        assert_eq!(
            stage_nav_pack_bytes(&bad_png, None).unwrap_err()[0].code,
            "corrupted_png"
        );

        // 7. SHA-256 digest mismatch
        let scene = b"{}";
        let manifest = serde_json::json!({
            "schemaVersion": 1,
            "packId": "cn-test",
            "packVersion": "1.0.0",
            "displayName": "Test",
            "region": "cn",
            "scopeKind": "single_quest",
            "minHostCapabilityVersion": 1,
            "files": { "scenes/a.json": "0".repeat(64) }
        })
        .to_string();
        let tamper = build_zip_from_entries(&[
            ("nav-pack.json", manifest.as_bytes(), None),
            ("scenes/a.json", scene, None),
        ]);
        let errs = stage_nav_pack_bytes(&tamper, None).unwrap_err();
        assert!(errs.iter().any(|e| e.code == "digest_mismatch"));
    }

    #[test]
    fn rejects_zip_bomb_exceeding_total_decompressed_cap() {
        // 35 files of 1 MiB each of valid JSON spaces => 35 MiB > 32 MiB cap, compresses tiny!
        let mut one_mb_json = Vec::with_capacity(MAX_JSON_FILE_BYTES);
        one_mb_json.push(b'{');
        one_mb_json.resize(MAX_JSON_FILE_BYTES - 1, b' ');
        one_mb_json.push(b'}');

        let names: Vec<String> = (0..35).map(|i| format!("scenes/s{i}.json")).collect();
        let entries: Vec<(&str, &[u8], Option<u32>)> = names
            .iter()
            .map(|n| (n.as_str(), one_mb_json.as_slice(), None))
            .collect();
        let zip_bytes = build_zip_from_entries(&entries);
        assert!(zip_bytes.len() < 1_000_000, "test zip bomb should compress well");
        let errs = stage_nav_pack_bytes(&zip_bytes, None).unwrap_err();
        assert_eq!(errs[0].code, "zip_bomb");
    }
}
