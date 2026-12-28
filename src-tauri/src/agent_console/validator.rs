//! Strict JSON patch parser (UTF-8, size/depth cap, duplicate-key & unknown-key rejection with
//! RFC 6901 JSON Pointer diagnostics) and 5-layer validation record store (`validationId`).
//!
//! Security invariants (Sections 4.2, 5.4 / T08 / T11 / T22):
//! - Rejects payloads > 64 KiB or nesting depth > 12.
//! - Rejects duplicate JSON object keys at ANY nesting level (never silently overwrites).
//! - Rejects unknown fields, `requires_restart` fields (`autoskill_party`, Mystic Code swap,
//!   cross-quest re-navigation), and any `SQ` / Saint Quartz refill attempt.
//! - Issues short-lived immutable `validationId` bound to `(sessionId, instanceId, runId,
//!   controlEpoch, connectionGeneration, baseRevision, candidateHash)` so staging is byte-exact.

use std::collections::{HashMap, HashSet};
use std::sync::RwLock;

use chrono::{DateTime, Duration as ChronoDuration, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::budget::canonical_json_sha256_hex;

/// Maximum JSON patch body size (64 KiB).
pub const MAX_PATCH_JSON_BYTES: usize = 64 * 1024;
/// Maximum JSON nesting depth allowed in battle config patches.
pub const MAX_PATCH_JSON_DEPTH: usize = 12;
/// Validation record validity window (5 minutes).
pub const VALIDATION_RECORD_TTL_SECS: i64 = 300;
/// Validator schema/engine contract version.
pub const HOST_VALIDATOR_VERSION: &str = "p47-validator-v1";

/// Allowed top-level envelope keys for `POST /battle-config/validate`.
const ALLOWED_ENVELOPE_KEYS: &[&str] = &[
    "battleConfigPatch",
    "baseBattleConfig",
    "presetId",
    "applyTiming",
    "title",
    "notes",
    "expectedControlEpoch",
    "expectedRunConfigRevision",
    "expectedConnectionGeneration",
    "idempotencyKey",
];

/// Fields that can be applied dynamically at the next run boundary (Section 5.4).
pub const NEXT_RUN_DYNAMIC_FIELDS: &[&str] = &[
    "auto_choose_target",
    "shuffle_cards",
    "shuffle_cards_wave",
    "auto_skill_brave_chains",
    "auto_skill_rearrange_cards",
    "use_chain_priority",
    "use_chain_priority_per_wave",
    "chain_priority",
    "add_raid_delay",
    "raid_delay_seconds",
    "autoskill_notes",
];

/// Fields that require atomic `BattleRunPlan` rebuild at `NEXT_RUN_COMMITTED` (Section 5.4).
pub const NEXT_RUN_REBUILD_FIELDS: &[&str] = &[
    "autoskill_cmd",
    "card_priority",
    "use_servant_priority",
    "use_servant_priority_per_wave",
    "servant_priority",
    "spam_x",
    "support_friend_names_list",
    "support_pref_servant_list",
    "support_pref_ce_list",
    "support_pref_ce_mlb",
    "support_friends_only",
    "support_mode",
    "support_fallback",
    "autoskill_support_class",
    "also_check_all",
    "support_max_ascended",
    "support_skill_max_1",
    "support_skill_max_2",
    "support_skill_max_3",
    "support_grand_servant",
    "support_bond_ce_effect",
    "support_require_both_normal_and_reward_match",
    "fgaa_party_editor",
];

/// Fields that require restarting the task and are explicitly excluded from P4-7b hot patches.
pub const REQUIRES_RESTART_FIELDS: &[&str] = &[
    "autoskill_party",
    "mystic_code",
    "mystic_code_id",
    "navigate_quest",
    "quest_id",
    "quest_target",
    "battle_config_server",
    "server",
];

/// Fields that are permanently forbidden for external agents.
pub const PERMANENTLY_FORBIDDEN_FIELDS: &[&str] = &[
    "refill_resource",
    "refill_resources",
    "refill_count",
    "rainbow_apple",
    "sq",
    "adb_command",
    "shell",
    "raw_click",
    "api_key",
    "credentials",
    "webdav",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ApplyTiming {
    #[default]
    NextRun,
    DraftOnly,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PatchFieldCategory {
    NextRunDynamic,
    NextRunRebuild,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidationFieldError {
    /// RFC 6901 JSON Pointer (e.g. `"/battleConfigPatch/autoskill_party"`).
    pub pointer: String,
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedPatchRequest {
    pub battle_config_patch: serde_json::Map<String, serde_json::Value>,
    pub base_battle_config: Option<serde_json::Map<String, serde_json::Value>>,
    #[serde(default)]
    pub preset_id: Option<String>,
    pub apply_timing: ApplyTiming,
    pub title: Option<String>,
    pub notes: Option<String>,
    pub expected_control_epoch: Option<u64>,
    pub expected_run_config_revision: Option<u64>,
    pub expected_connection_generation: Option<u64>,
    pub idempotency_key: Option<String>,
    pub categories: Vec<PatchFieldCategory>,
}

/// Short-lived immutable validation ticket returned by Dry-Run validation and consumed by Stage/Draft.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidationRecord {
    pub validation_id: String,
    pub session_id: String,
    pub instance_id: String,
    pub run_id: Option<String>,
    pub control_epoch: u64,
    pub connection_generation: u64,
    pub base_revision: u64,
    pub candidate_hash: String,
    pub validator_version: String,
    pub apply_timing: ApplyTiming,
    #[serde(with = "super::rfc3339")]
    pub expires_at: DateTime<Utc>,
    pub warnings: Vec<String>,
    pub diff: Vec<String>,
    pub categories: Vec<PatchFieldCategory>,
    pub title: Option<String>,
    pub notes: Option<String>,
    pub normalized_candidate: serde_json::Value,
    pub patch_only: serde_json::Value,
}

/// Layer-4 engine validation result returned by `AgentControlDispatcher::run_layer4_validator`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Layer4ValidationResult {
    pub valid: bool,
    pub errors: Vec<ValidationFieldError>,
    pub warnings: Vec<String>,
    pub validator_version: String,
}

/// Parses and validates raw JSON bytes strictly against:
/// 1. Size cap (`64 KiB`) and UTF-8 validity
/// 2. Nesting depth cap (`12`)
/// 3. Duplicate object key rejection at EVERY nesting level
/// 4. Strict field whitelist (`battleConfigPatch`, `requires_restart` rejection, SQ rejection)
pub fn parse_and_validate_patch_json(raw: &str) -> Result<ParsedPatchRequest, Vec<ValidationFieldError>> {
    if raw.len() > MAX_PATCH_JSON_BYTES {
        return Err(vec![ValidationFieldError {
            pointer: "".into(),
            code: "PAYLOAD_TOO_LARGE".into(),
            message: format!(
                "Patch payload ({} bytes) exceeds {} byte limit",
                raw.len(),
                MAX_PATCH_JSON_BYTES
            ),
        }]);
    }

    let root = parse_strict_json(raw, MAX_PATCH_JSON_DEPTH)?;
    let Some(root_obj) = root.as_object() else {
        return Err(vec![ValidationFieldError {
            pointer: "".into(),
            code: "EXPECTED_OBJECT".into(),
            message: "Patch request body must be a JSON object".into(),
        }]);
    };

    let mut errors = Vec::new();
    for key in root_obj.keys() {
        if !ALLOWED_ENVELOPE_KEYS.contains(&key.as_str()) {
            errors.push(ValidationFieldError {
                pointer: json_pointer(&[key]),
                code: "UNKNOWN_FIELD".into(),
                message: format!("Unknown top-level field '{key}'"),
            });
        }
    }

    let apply_timing = match root_obj.get("applyTiming") {
        None | Some(serde_json::Value::Null) => ApplyTiming::NextRun,
        Some(serde_json::Value::String(s)) if s == "next_run" => ApplyTiming::NextRun,
        Some(serde_json::Value::String(s)) if s == "draft_only" => ApplyTiming::DraftOnly,
        Some(_) => {
            errors.push(ValidationFieldError {
                pointer: "/applyTiming".into(),
                code: "INVALID_ENUM".into(),
                message: "applyTiming must be 'next_run' or 'draft_only'".into(),
            });
            ApplyTiming::NextRun
        }
    };

    let patch_obj = match root_obj.get("battleConfigPatch") {
        Some(serde_json::Value::Object(map)) if !map.is_empty() => map.clone(),
        Some(serde_json::Value::Object(_)) => {
            errors.push(ValidationFieldError {
                pointer: "/battleConfigPatch".into(),
                code: "EMPTY_PATCH".into(),
                message: "battleConfigPatch must contain at least one field".into(),
            });
            serde_json::Map::new()
        }
        _ => {
            errors.push(ValidationFieldError {
                pointer: "/battleConfigPatch".into(),
                code: "MISSING_OR_INVALID_PATCH".into(),
                message: "battleConfigPatch must be a non-empty JSON object".into(),
            });
            serde_json::Map::new()
        }
    };

    let base_battle_config = match root_obj.get("baseBattleConfig") {
        None | Some(serde_json::Value::Null) => None,
        Some(serde_json::Value::Object(map)) => Some(map.clone()),
        Some(_) => {
            errors.push(ValidationFieldError {
                pointer: "/baseBattleConfig".into(),
                code: "INVALID_TYPE".into(),
                message: "baseBattleConfig must be a JSON object".into(),
            });
            None
        }
    };

    let mut has_dynamic = false;
    let mut has_rebuild = false;

    for (key, val) in &patch_obj {
        let ptr = json_pointer(&["battleConfigPatch", key]);
        if PERMANENTLY_FORBIDDEN_FIELDS.contains(&key.as_str()) {
            errors.push(ValidationFieldError {
                pointer: ptr,
                code: "PERMANENTLY_FORBIDDEN_FIELD".into(),
                message: format!(
                    "Field '{key}' is permanently forbidden for external agent patches"
                ),
            });
            continue;
        }
        if REQUIRES_RESTART_FIELDS.contains(&key.as_str()) {
            if apply_timing == ApplyTiming::NextRun {
                errors.push(ValidationFieldError {
                    pointer: ptr,
                    code: "REQUIRES_RESTART_FIELD".into(),
                    message: format!(
                        "Field '{key}' requires task restart and cannot be patched between runs"
                    ),
                });
                continue;
            }
        }
        if NEXT_RUN_DYNAMIC_FIELDS.contains(&key.as_str()) {
            has_dynamic = true;
        } else if NEXT_RUN_REBUILD_FIELDS.contains(&key.as_str()) {
            has_rebuild = true;
        } else if !REQUIRES_RESTART_FIELDS.contains(&key.as_str()) {
            errors.push(ValidationFieldError {
                pointer: ptr,
                code: "UNKNOWN_BATTLE_FIELD".into(),
                message: format!("Field '{key}' is not in the whitelisted battle config patch schema"),
            });
            continue;
        }

        // Scan nested values for forbidden SQ/Saint Quartz refill attempts.
        scan_for_forbidden_sq(val, &["battleConfigPatch", key], &mut errors);
    }

    let preset_id = extract_opt_string(root_obj, "presetId", 80, &mut errors);
    let title = extract_opt_string(root_obj, "title", 120, &mut errors);
    let notes = extract_opt_string(root_obj, "notes", 1024, &mut errors);
    let idempotency_key = extract_opt_string(root_obj, "idempotencyKey", 128, &mut errors);
    let expected_control_epoch = extract_opt_u64(root_obj, "expectedControlEpoch", &mut errors);
    let expected_run_config_revision =
        extract_opt_u64(root_obj, "expectedRunConfigRevision", &mut errors);
    let expected_connection_generation =
        extract_opt_u64(root_obj, "expectedConnectionGeneration", &mut errors);

    if !errors.is_empty() {
        return Err(errors);
    }

    let mut categories = Vec::new();
    if has_dynamic {
        categories.push(PatchFieldCategory::NextRunDynamic);
    }
    if has_rebuild {
        categories.push(PatchFieldCategory::NextRunRebuild);
    }

    Ok(ParsedPatchRequest {
        battle_config_patch: patch_obj,
        base_battle_config,
        preset_id,
        apply_timing,
        title,
        notes,
        expected_control_epoch,
        expected_run_config_revision,
        expected_connection_generation,
        idempotency_key,
        categories,
    })
}

/// Merges `patch` onto an immutable `base` object (missing keys stay unchanged, `null` removes
/// optional field, arrays replace wholesale) and returns `(merged_json, diff_summary, sha256)`.
pub fn merge_battle_config_patch(
    base: &serde_json::Map<String, serde_json::Value>,
    patch: &serde_json::Map<String, serde_json::Value>,
) -> (serde_json::Value, Vec<String>, String) {
    let mut merged = base.clone();
    let mut diff = Vec::new();
    let mut keys: Vec<&String> = patch.keys().collect();
    keys.sort();
    for key in keys {
        let new_val = &patch[key];
        let old_val = base.get(key);
        if new_val.is_null() {
            if merged.remove(key).is_some() {
                diff.push(format!("remove /battleConfig/{key}"));
            }
        } else if old_val != Some(new_val) {
            let verb = if old_val.is_some() { "replace" } else { "set" };
            merged.insert(key.clone(), new_val.clone());
            diff.push(format!("{verb} /battleConfig/{key}"));
        }
    }
    let merged_val = serde_json::Value::Object(merged);
    let hash = canonical_json_sha256_hex(&merged_val);
    (merged_val, diff, hash)
}

fn scan_for_forbidden_sq(
    val: &serde_json::Value,
    path: &[&str],
    errors: &mut Vec<ValidationFieldError>,
) {
    match val {
        serde_json::Value::Object(map) => {
            for (k, v) in map {
                let lower_k = k.to_ascii_lowercase();
                let mut next_path = path.to_vec();
                next_path.push(k.as_str());
                if lower_k.contains("refill") || lower_k == "sq" || lower_k == "rainbow_apple" {
                    if let Some(s) = v.as_str() {
                        if s.eq_ignore_ascii_case("sq") || s.eq_ignore_ascii_case("saintquartz") {
                            errors.push(ValidationFieldError {
                                pointer: json_pointer(&next_path),
                                code: "SQ_PERMANENTLY_FORBIDDEN".into(),
                                message: "Saint Quartz (SQ) refill is permanently forbidden".into(),
                            });
                        }
                    } else if lower_k == "sq" || lower_k == "rainbow_apple" {
                        errors.push(ValidationFieldError {
                            pointer: json_pointer(&next_path),
                            code: "SQ_PERMANENTLY_FORBIDDEN".into(),
                            message: "Saint Quartz (SQ) refill is permanently forbidden".into(),
                        });
                    }
                }
                scan_for_forbidden_sq(v, &next_path, errors);
            }
        }
        serde_json::Value::Array(items) => {
            for (i, item) in items.iter().enumerate() {
                let idx = i.to_string();
                let mut next_path = path.to_vec();
                next_path.push(&idx);
                if let Some(s) = item.as_str() {
                    if path.last().is_some_and(|k| k.to_ascii_lowercase().contains("refill"))
                        && (s.eq_ignore_ascii_case("sq") || s.eq_ignore_ascii_case("saintquartz"))
                    {
                        errors.push(ValidationFieldError {
                            pointer: json_pointer(&next_path),
                            code: "SQ_PERMANENTLY_FORBIDDEN".into(),
                            message: "Saint Quartz (SQ) refill is permanently forbidden".into(),
                        });
                    }
                }
                scan_for_forbidden_sq(item, &next_path, errors);
            }
        }
        _ => {}
    }
}

fn extract_opt_string(
    obj: &serde_json::Map<String, serde_json::Value>,
    key: &str,
    max_len: usize,
    errors: &mut Vec<ValidationFieldError>,
) -> Option<String> {
    match obj.get(key) {
        None | Some(serde_json::Value::Null) => None,
        Some(serde_json::Value::String(s)) => {
            if s.len() > max_len {
                errors.push(ValidationFieldError {
                    pointer: json_pointer(&[key]),
                    code: "STRING_TOO_LONG".into(),
                    message: format!("'{key}' exceeds maximum length of {max_len}"),
                });
                None
            } else {
                Some(s.clone())
            }
        }
        Some(_) => {
            errors.push(ValidationFieldError {
                pointer: json_pointer(&[key]),
                code: "INVALID_TYPE".into(),
                message: format!("'{key}' must be a string"),
            });
            None
        }
    }
}

fn extract_opt_u64(
    obj: &serde_json::Map<String, serde_json::Value>,
    key: &str,
    errors: &mut Vec<ValidationFieldError>,
) -> Option<u64> {
    match obj.get(key) {
        None | Some(serde_json::Value::Null) => None,
        Some(v) => match v.as_u64() {
            Some(n) => Some(n),
            None => {
                errors.push(ValidationFieldError {
                    pointer: json_pointer(&[key]),
                    code: "INVALID_TYPE".into(),
                    message: format!("'{key}' must be a non-negative integer"),
                });
                None
            }
        },
    }
}

fn json_pointer(segments: &[&str]) -> String {
    let mut out = String::new();
    for seg in segments {
        out.push('/');
        for ch in seg.chars() {
            match ch {
                '~' => out.push_str("~0"),
                '/' => out.push_str("~1"),
                _ => out.push(ch),
            }
        }
    }
    out
}

// ============================================================================
// Recursive-Descent Strict JSON Parser (Duplicate Keys & Depth Cap)
// ============================================================================

struct StrictJsonParser<'a> {
    bytes: &'a [u8],
    pos: usize,
    max_depth: usize,
}

pub fn parse_strict_json(
    input: &str,
    max_depth: usize,
) -> Result<serde_json::Value, Vec<ValidationFieldError>> {
    let mut parser = StrictJsonParser {
        bytes: input.as_bytes(),
        pos: 0,
        max_depth,
    };
    let mut path = Vec::new();
    parser.skip_ws();
    let val = parser.parse_value(0, &mut path)?;
    parser.skip_ws();
    if parser.pos != parser.bytes.len() {
        return Err(vec![ValidationFieldError {
            pointer: "".into(),
            code: "TRAILING_CHARACTERS".into(),
            message: "Unexpected trailing data after JSON value".into(),
        }]);
    }
    Ok(val)
}

impl<'a> StrictJsonParser<'a> {
    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len()
            && matches!(self.bytes[self.pos], b' ' | b'\t' | b'\r' | b'\n')
        {
            self.pos += 1;
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn parse_value(
        &mut self,
        depth: usize,
        path: &mut Vec<String>,
    ) -> Result<serde_json::Value, Vec<ValidationFieldError>> {
        if depth > self.max_depth {
            let refs: Vec<&str> = path.iter().map(String::as_str).collect();
            return Err(vec![ValidationFieldError {
                pointer: json_pointer(&refs),
                code: "MAX_DEPTH_EXCEEDED".into(),
                message: format!("JSON nesting depth exceeded maximum of {}", self.max_depth),
            }]);
        }
        self.skip_ws();
        match self.peek() {
            Some(b'{') => self.parse_object(depth, path),
            Some(b'[') => self.parse_array(depth, path),
            Some(b'"') => self.parse_string(path).map(serde_json::Value::String),
            Some(b't') | Some(b'f') | Some(b'n') | Some(b'-') | Some(b'0'..=b'9') => {
                self.parse_primitive(path)
            }
            _ => {
                let refs: Vec<&str> = path.iter().map(String::as_str).collect();
                Err(vec![ValidationFieldError {
                    pointer: json_pointer(&refs),
                    code: "INVALID_JSON".into(),
                    message: format!("Unexpected token at byte offset {}", self.pos),
                }])
            }
        }
    }

    fn parse_object(
        &mut self,
        depth: usize,
        path: &mut Vec<String>,
    ) -> Result<serde_json::Value, Vec<ValidationFieldError>> {
        self.pos += 1; // '{'
        self.skip_ws();
        let mut map = serde_json::Map::new();
        let mut seen = HashSet::new();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Ok(serde_json::Value::Object(map));
        }
        loop {
            self.skip_ws();
            let key = self.parse_string(path)?;
            if !seen.insert(key.clone()) {
                path.push(key.clone());
                let refs: Vec<&str> = path.iter().map(String::as_str).collect();
                let ptr = json_pointer(&refs);
                path.pop();
                return Err(vec![ValidationFieldError {
                    pointer: ptr,
                    code: "DUPLICATE_KEY".into(),
                    message: format!("Duplicate JSON object key '{key}' is forbidden"),
                }]);
            }
            self.skip_ws();
            if self.peek() != Some(b':') {
                let refs: Vec<&str> = path.iter().map(String::as_str).collect();
                return Err(vec![ValidationFieldError {
                    pointer: json_pointer(&refs),
                    code: "INVALID_JSON".into(),
                    message: format!("Expected ':' after object key '{key}'"),
                }]);
            }
            self.pos += 1;
            path.push(key.clone());
            let val = self.parse_value(depth + 1, path)?;
            path.pop();
            map.insert(key, val);

            self.skip_ws();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b'}') => {
                    self.pos += 1;
                    return Ok(serde_json::Value::Object(map));
                }
                _ => {
                    let refs: Vec<&str> = path.iter().map(String::as_str).collect();
                    return Err(vec![ValidationFieldError {
                        pointer: json_pointer(&refs),
                        code: "INVALID_JSON".into(),
                        message: "Expected ',' or '}' in JSON object".into(),
                    }]);
                }
            }
        }
    }

    fn parse_array(
        &mut self,
        depth: usize,
        path: &mut Vec<String>,
    ) -> Result<serde_json::Value, Vec<ValidationFieldError>> {
        self.pos += 1; // '['
        self.skip_ws();
        let mut items = Vec::new();
        if self.peek() == Some(b']') {
            self.pos += 1;
            return Ok(serde_json::Value::Array(items));
        }
        let mut index = 0usize;
        loop {
            path.push(index.to_string());
            let val = self.parse_value(depth + 1, path)?;
            path.pop();
            items.push(val);
            index += 1;

            self.skip_ws();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b']') => {
                    self.pos += 1;
                    return Ok(serde_json::Value::Array(items));
                }
                _ => {
                    let refs: Vec<&str> = path.iter().map(String::as_str).collect();
                    return Err(vec![ValidationFieldError {
                        pointer: json_pointer(&refs),
                        code: "INVALID_JSON".into(),
                        message: "Expected ',' or ']' in JSON array".into(),
                    }]);
                }
            }
        }
    }

    fn parse_string(&mut self, path: &[String]) -> Result<String, Vec<ValidationFieldError>> {
        if self.peek() != Some(b'"') {
            let refs: Vec<&str> = path.iter().map(String::as_str).collect();
            return Err(vec![ValidationFieldError {
                pointer: json_pointer(&refs),
                code: "INVALID_JSON".into(),
                message: "Expected JSON string".into(),
            }]);
        }
        let start = self.pos;
        self.pos += 1;
        while self.pos < self.bytes.len() {
            match self.bytes[self.pos] {
                b'\\' => {
                    self.pos += 2;
                }
                b'"' => {
                    self.pos += 1;
                    let slice = std::str::from_utf8(&self.bytes[start..self.pos]).map_err(|_| {
                        let refs: Vec<&str> = path.iter().map(String::as_str).collect();
                        vec![ValidationFieldError {
                            pointer: json_pointer(&refs),
                            code: "INVALID_UTF8".into(),
                            message: "Invalid UTF-8 in JSON string".into(),
                        }]
                    })?;
                    return serde_json::from_str::<String>(slice).map_err(|e| {
                        let refs: Vec<&str> = path.iter().map(String::as_str).collect();
                        vec![ValidationFieldError {
                            pointer: json_pointer(&refs),
                            code: "INVALID_JSON".into(),
                            message: format!("Invalid JSON string: {e}"),
                        }]
                    });
                }
                _ => self.pos += 1,
            }
        }
        let refs: Vec<&str> = path.iter().map(String::as_str).collect();
        Err(vec![ValidationFieldError {
            pointer: json_pointer(&refs),
            code: "UNTERMINATED_STRING".into(),
            message: "Unterminated JSON string".into(),
        }])
    }

    fn parse_primitive(
        &mut self,
        path: &[String],
    ) -> Result<serde_json::Value, Vec<ValidationFieldError>> {
        let start = self.pos;
        while self.pos < self.bytes.len()
            && !matches!(
                self.bytes[self.pos],
                b' ' | b'\t' | b'\r' | b'\n' | b',' | b'}' | b']'
            )
        {
            self.pos += 1;
        }
        let slice = std::str::from_utf8(&self.bytes[start..self.pos]).map_err(|_| {
            let refs: Vec<&str> = path.iter().map(String::as_str).collect();
            vec![ValidationFieldError {
                pointer: json_pointer(&refs),
                code: "INVALID_UTF8".into(),
                message: "Invalid UTF-8 in JSON literal".into(),
            }]
        })?;
        serde_json::from_str::<serde_json::Value>(slice).map_err(|e| {
            let refs: Vec<&str> = path.iter().map(String::as_str).collect();
            vec![ValidationFieldError {
                pointer: json_pointer(&refs),
                code: "INVALID_JSON".into(),
                message: format!("Invalid JSON literal '{slice}': {e}"),
            }]
        })
    }
}

// ============================================================================
// Short-Lived Immutable Validation Store
// ============================================================================

const MAX_VALIDATION_RECORDS: usize = 256;

#[derive(Default)]
pub struct ValidationStore {
    records: RwLock<HashMap<String, ValidationRecord>>,
}

impl ValidationStore {
    pub fn new() -> Self {
        Self::default()
    }

    #[allow(clippy::too_many_arguments)]
    pub fn issue(
        &self,
        session_id: String,
        instance_id: String,
        run_id: Option<String>,
        control_epoch: u64,
        connection_generation: u64,
        base_revision: u64,
        candidate_hash: String,
        validator_version: String,
        apply_timing: ApplyTiming,
        warnings: Vec<String>,
        diff: Vec<String>,
        categories: Vec<PatchFieldCategory>,
        title: Option<String>,
        notes: Option<String>,
        normalized_candidate: serde_json::Value,
        patch_only: serde_json::Value,
    ) -> ValidationRecord {
        let now = Utc::now();
        let record = ValidationRecord {
            validation_id: format!("val-{}", Uuid::new_v4().simple()),
            session_id,
            instance_id,
            run_id,
            control_epoch,
            connection_generation,
            base_revision,
            candidate_hash,
            validator_version,
            apply_timing,
            expires_at: now + ChronoDuration::seconds(VALIDATION_RECORD_TTL_SECS),
            warnings,
            diff,
            categories,
            title,
            notes,
            normalized_candidate,
            patch_only,
        };
        let mut guard = self.records.write().unwrap_or_else(|e| e.into_inner());
        guard.retain(|_, r| r.expires_at > now);
        if guard.len() >= MAX_VALIDATION_RECORDS {
            if let Some(oldest) = guard
                .iter()
                .min_by_key(|(_, r)| r.expires_at)
                .map(|(k, _)| k.clone())
            {
                guard.remove(&oldest);
            }
        }
        guard.insert(record.validation_id.clone(), record.clone());
        record
    }

    pub fn get_valid(&self, validation_id: &str, now: DateTime<Utc>) -> Option<ValidationRecord> {
        let guard = self.records.read().unwrap_or_else(|e| e.into_inner());
        let rec = guard.get(validation_id)?;
        if now >= rec.expires_at {
            return None;
        }
        Some(rec.clone())
    }
}
