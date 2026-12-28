//! Shared per-preset Battle launcher options (`<storage_root>/data/fgaa/battle-launcher-options.json`)
//! shared between the Android Floating Overlay (`OverlayOptionsStore.kt` via JNI) and the
//! external Agent Console (`GET /agent/api/v1/presets`, `PUT /agent/api/v1/presets/:preset_id/launcher-options`,
//! `POST /agent/api/v1/batches/start`, and MCP `fgaa.presets.list` / `fgaa.batch.start`).
//!
//! All 10 Overlay Battle parameters are serialized in canonical `snake_case` matching
//! `OverlayOptionsStore.kt` and accepted in both `snake_case` and `camelCase` on deserialize.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::fgaa_storage::atomic_write;

use super::budget::{canonical_json_sha256_hex, RefillResource};
use super::snapshot::sanitize_untrusted_text;

pub const BATTLE_LAUNCHER_OPTIONS_VERSION: u32 = 1;
pub const ALLOWED_REFILL_RESOURCES: &[&str] = &["none", "Copper", "Bronze", "Silver", "Gold", "SQ"];
const MAX_OPTIONS_FILE_BYTES: usize = 8 * 1024 * 1024;
const MAX_BATTLE_LIBRARY_BYTES: usize = 32 * 1024 * 1024;

static FILE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn file_lock() -> &'static Mutex<()> {
    FILE_LOCK.get_or_init(|| Mutex::new(()))
}

fn default_refill_resource() -> String {
    "none".to_string()
}

fn default_limit_one() -> u32 {
    1
}

/// Canonical 10-parameter Battle launcher options matching Android Overlay Battle options 1:1.
/// Serializes canonical `snake_case`; deserializes both `snake_case` and `camelCase` aliases.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BattleLauncherOptions {
    #[serde(default = "default_refill_resource", alias = "refillResource")]
    pub refill_resource: String,
    #[serde(default, alias = "refillCount")]
    pub refill_count: u32,
    #[serde(
        default,
        alias = "waitForApRegeneration",
        alias = "waitForAPRegeneration"
    )]
    pub wait_for_ap_regeneration: bool,
    #[serde(default, alias = "shouldLimitRuns")]
    pub should_limit_runs: bool,
    #[serde(default = "default_limit_one", alias = "limitRuns")]
    pub limit_runs: u32,
    #[serde(default, alias = "shouldLimitMats")]
    pub should_limit_mats: bool,
    #[serde(default = "default_limit_one", alias = "limitMats")]
    pub limit_mats: u32,
    #[serde(default, alias = "shouldLimitCes", alias = "shouldLimitCEs")]
    pub should_limit_ces: bool,
    #[serde(default = "default_limit_one", alias = "limitCes", alias = "limitCEs")]
    pub limit_ces: u32,
    #[serde(default, alias = "navigateQuest")]
    pub navigate_quest: bool,
}

impl Default for BattleLauncherOptions {
    fn default() -> Self {
        Self {
            refill_resource: default_refill_resource(),
            refill_count: 0,
            wait_for_ap_regeneration: false,
            should_limit_runs: false,
            limit_runs: 1,
            should_limit_mats: false,
            limit_mats: 1,
            should_limit_ces: false,
            limit_ces: 1,
            navigate_quest: false,
        }
    }
}

impl BattleLauncherOptions {
    pub fn validate(&self) -> Result<(), String> {
        if !ALLOWED_REFILL_RESOURCES.contains(&self.refill_resource.as_str()) {
            return Err(format!(
                "INVALID_REFILL_RESOURCE: '{}' must be one of {:?}",
                self.refill_resource, ALLOWED_REFILL_RESOURCES
            ));
        }
        if self.refill_count > 999 {
            return Err(format!(
                "INVALID_REFILL_COUNT: {} must be in 0..=999",
                self.refill_count
            ));
        }
        if !(1..=999).contains(&self.limit_runs) {
            return Err(format!(
                "INVALID_LIMIT_RUNS: {} must be in 1..=999",
                self.limit_runs
            ));
        }
        if !(1..=999).contains(&self.limit_mats) {
            return Err(format!(
                "INVALID_LIMIT_MATS: {} must be in 1..=999",
                self.limit_mats
            ));
        }
        if !(1..=999).contains(&self.limit_ces) {
            return Err(format!(
                "INVALID_LIMIT_CES: {} must be in 1..=999",
                self.limit_ces
            ));
        }
        Ok(())
    }

    pub fn is_sq_refill(&self) -> bool {
        self.refill_resource == "SQ"
    }

    pub fn refill_resource_enum(&self) -> Option<RefillResource> {
        match self.refill_resource.as_str() {
            "Copper" => Some(RefillResource::Copper),
            "Bronze" => Some(RefillResource::Bronze),
            "Silver" => Some(RefillResource::Silver),
            "Gold" => Some(RefillResource::Gold),
            "SQ" => Some(RefillResource::Sq),
            _ => None,
        }
    }

    pub fn resource_wire_name(res: RefillResource) -> &'static str {
        match res {
            RefillResource::Copper => "Copper",
            RefillResource::Bronze => "Bronze",
            RefillResource::Silver => "Silver",
            RefillResource::Gold => "Gold",
            RefillResource::Sq => "SQ",
        }
    }

    pub fn apply_patch(&mut self, patch: &BattleLauncherOptionsPatch) {
        if let Some(ref res) = patch.refill_resource {
            self.refill_resource = normalize_refill_resource(res);
        }
        if let Some(v) = patch.refill_count {
            self.refill_count = v;
        }
        if let Some(v) = patch.wait_for_ap_regeneration {
            self.wait_for_ap_regeneration = v;
        }
        if let Some(v) = patch.should_limit_runs {
            self.should_limit_runs = v;
        }
        if let Some(v) = patch.limit_runs {
            self.limit_runs = v;
        }
        if let Some(v) = patch.should_limit_mats {
            self.should_limit_mats = v;
        }
        if let Some(v) = patch.limit_mats {
            self.limit_mats = v;
        }
        if let Some(v) = patch.should_limit_ces {
            self.should_limit_ces = v;
        }
        if let Some(v) = patch.limit_ces {
            self.limit_ces = v;
        }
        if let Some(v) = patch.navigate_quest {
            self.navigate_quest = v;
        }
    }

    pub fn apply_delta(&mut self, delta: ConsumptionDelta) {
        if delta.refills > 0 {
            self.refill_count = self.refill_count.saturating_sub(delta.refills);
        }
        if self.should_limit_runs && delta.runs > 0 {
            let rem = i64::from(self.limit_runs) - i64::from(delta.runs);
            if rem <= 0 {
                self.limit_runs = 1;
                self.should_limit_runs = false;
            } else {
                self.limit_runs = rem.clamp(1, 999) as u32;
            }
        }
        if self.should_limit_mats && delta.materials > 0 {
            let rem = i64::from(self.limit_mats) - i64::from(delta.materials);
            if rem <= 0 {
                self.limit_mats = 1;
                self.should_limit_mats = false;
            } else {
                self.limit_mats = rem.clamp(1, 999) as u32;
            }
        }
        if self.should_limit_ces && delta.ce_drops > 0 {
            let rem = i64::from(self.limit_ces) - i64::from(delta.ce_drops);
            if rem <= 0 {
                self.limit_ces = 1;
                self.should_limit_ces = false;
            } else {
                self.limit_ces = rem.clamp(1, 999) as u32;
            }
        }
    }
}

/// Normalizes minor spelling aliases for `refill_resource` while letting invalid strings fail validation.
pub fn normalize_refill_resource(raw: &str) -> String {
    let trimmed = raw.trim();
    match trimmed {
        "Sq" | "sq" | "SaintQuartz" => "SQ".to_string(),
        "None" | "NONE" => "none".to_string(),
        other => other.to_string(),
    }
}

/// Partial update payload accepting both `snake_case` and `camelCase` field names.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BattleLauncherOptionsPatch {
    #[serde(default, alias = "refillResource", alias = "refill_resource")]
    pub refill_resource: Option<String>,
    #[serde(default, alias = "refillCount", alias = "refill_count")]
    pub refill_count: Option<u32>,
    #[serde(
        default,
        alias = "waitForApRegeneration",
        alias = "waitForAPRegeneration",
        alias = "wait_for_ap_regeneration"
    )]
    pub wait_for_ap_regeneration: Option<bool>,
    #[serde(default, alias = "shouldLimitRuns", alias = "should_limit_runs")]
    pub should_limit_runs: Option<bool>,
    #[serde(default, alias = "limitRuns", alias = "limit_runs")]
    pub limit_runs: Option<u32>,
    #[serde(default, alias = "shouldLimitMats", alias = "should_limit_mats")]
    pub should_limit_mats: Option<bool>,
    #[serde(default, alias = "limitMats", alias = "limit_mats")]
    pub limit_mats: Option<u32>,
    #[serde(
        default,
        alias = "shouldLimitCes",
        alias = "shouldLimitCEs",
        alias = "should_limit_ces"
    )]
    pub should_limit_ces: Option<bool>,
    #[serde(
        default,
        alias = "limitCes",
        alias = "limitCEs",
        alias = "limit_ces"
    )]
    pub limit_ces: Option<u32>,
    #[serde(default, alias = "navigateQuest", alias = "navigate_quest")]
    pub navigate_quest: Option<bool>,
}

/// Positive live consumption increments applied atomically to a preset's persisted options.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConsumptionDelta {
    #[serde(default)]
    pub refills: u32,
    #[serde(default)]
    pub runs: u32,
    #[serde(default)]
    pub materials: u32,
    #[serde(default, alias = "ceDrops", alias = "ce_drops")]
    pub ce_drops: u32,
}

impl ConsumptionDelta {
    pub fn is_empty(self) -> bool {
        self.refills == 0 && self.runs == 0 && self.materials == 0 && self.ce_drops == 0
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct BattleLauncherOptionsDoc {
    #[serde(default = "default_version")]
    version: u32,
    #[serde(default)]
    presets: BTreeMap<String, BattleLauncherOptions>,
}

fn default_version() -> u32 {
    BATTLE_LAUNCHER_OPTIONS_VERSION
}

impl Default for BattleLauncherOptionsDoc {
    fn default() -> Self {
        Self {
            version: BATTLE_LAUNCHER_OPTIONS_VERSION,
            presets: BTreeMap::new(),
        }
    }
}

pub fn options_file_path(storage_root: &Path) -> PathBuf {
    storage_root
        .join("data")
        .join("fgaa")
        .join("battle-launcher-options.json")
}

fn normalize_preset_id(preset_id: &str) -> Result<String, String> {
    let trimmed = preset_id.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return Err("INVALID_PRESET_ID: presetId must be 1..=128 characters".into());
    }
    if trimmed.chars().any(char::is_control) {
        return Err("INVALID_PRESET_ID: control characters are forbidden".into());
    }
    Ok(trimmed.to_string())
}

fn read_doc_locked(path: &Path) -> Result<BattleLauncherOptionsDoc, String> {
    if !path.exists() {
        return Ok(BattleLauncherOptionsDoc::default());
    }
    let meta = fs::metadata(path).map_err(|e| e.to_string())?;
    if meta.len() as usize > MAX_OPTIONS_FILE_BYTES {
        return Err("battle-launcher-options.json exceeds maximum size".into());
    }
    let raw = fs::read_to_string(path).map_err(|e| e.to_string())?;
    if raw.trim().is_empty() {
        return Ok(BattleLauncherOptionsDoc::default());
    }
    let mut doc: BattleLauncherOptionsDoc = serde_json::from_str(&raw)
        .map_err(|e| format!("Invalid battle-launcher-options.json: {e}"))?;
    doc.version = BATTLE_LAUNCHER_OPTIONS_VERSION;
    Ok(doc)
}

fn write_doc_locked(path: &Path, doc: &BattleLauncherOptionsDoc) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let payload = serde_json::to_string_pretty(doc).map_err(|e| e.to_string())?;
    atomic_write(path, &payload)
}

/// Loads persisted `BattleLauncherOptions` for `preset_id` if explicitly saved on disk (`None` if absent).
pub fn load_preset_options_if_present(
    storage_root: &Path,
    preset_id: &str,
) -> Result<Option<BattleLauncherOptions>, String> {
    let id = normalize_preset_id(preset_id)?;
    let _guard = file_lock().lock().unwrap_or_else(|e| e.into_inner());
    let doc = read_doc_locked(&options_file_path(storage_root))?;
    Ok(doc.presets.get(&id).cloned())
}

/// Loads persisted `BattleLauncherOptions` for `preset_id`, returning canonical defaults if absent.
pub fn load_preset_options(
    storage_root: &Path,
    preset_id: &str,
) -> Result<BattleLauncherOptions, String> {
    Ok(load_preset_options_if_present(storage_root, preset_id)?.unwrap_or_default())
}

/// Loads the entire `presets` map from `battle-launcher-options.json`.
pub fn load_all_preset_options(
    storage_root: &Path,
) -> Result<BTreeMap<String, BattleLauncherOptions>, String> {
    let _guard = file_lock().lock().unwrap_or_else(|e| e.into_inner());
    let doc = read_doc_locked(&options_file_path(storage_root))?;
    Ok(doc.presets)
}

/// Validates and atomically persists `options` for `preset_id`.
pub fn save_preset_options(
    storage_root: &Path,
    preset_id: &str,
    mut options: BattleLauncherOptions,
) -> Result<BattleLauncherOptions, String> {
    let id = normalize_preset_id(preset_id)?;
    options.refill_resource = normalize_refill_resource(&options.refill_resource);
    options.validate()?;

    let _guard = file_lock().lock().unwrap_or_else(|e| e.into_inner());
    let path = options_file_path(storage_root);
    let mut doc = read_doc_locked(&path)?;
    doc.presets.insert(id, options.clone());
    write_doc_locked(&path, &doc)?;
    Ok(options)
}

/// Applies live consumption `delta` to `preset_id` and persists atomically immediately.
pub fn apply_consumption_delta(
    storage_root: &Path,
    preset_id: &str,
    delta: ConsumptionDelta,
) -> Result<BattleLauncherOptions, String> {
    let id = normalize_preset_id(preset_id)?;
    let _guard = file_lock().lock().unwrap_or_else(|e| e.into_inner());
    let path = options_file_path(storage_root);
    let mut doc = read_doc_locked(&path)?;
    let mut options = doc.presets.get(&id).cloned().unwrap_or_default();
    if !delta.is_empty() {
        options.apply_delta(delta);
        doc.presets.insert(id, options.clone());
        write_doc_locked(&path, &doc)?;
    }
    Ok(options)
}

/// Summary of one local `battle-library.json` preset paired with its current 10-field launcher options
/// and key read-only summary metadata (RC-06).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BattlePresetWithLauncherOptions {
    pub preset_id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server: Option<String>,
    pub content_hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skill_command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub card_priority: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub support_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub party: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brave_chains: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rearrange_cards: Option<String>,
    #[serde(default)]
    pub has_conditional_battle: bool,
    pub launcher_options: BattleLauncherOptions,
}

/// Full sanitized detail of one local `battle-library.json` preset (`GET /api/v1/presets/:preset_id`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BattlePresetDetail {
    pub preset_id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server: Option<String>,
    pub content_hash: String,
    pub launcher_options: BattleLauncherOptions,
    pub battle_config: Value,
}

fn value_as_compact_string(val: &Value, max_chars: usize) -> Option<String> {
    match val {
        Value::String(s) => {
            let clean = sanitize_untrusted_text(s, max_chars);
            if clean.is_empty() { None } else { Some(clean) }
        }
        Value::Bool(b) => Some(b.to_string()),
        Value::Number(n) => Some(n.to_string()),
        Value::Array(arr) => {
            let joined: Vec<String> = arr
                .iter()
                .filter_map(|v| match v {
                    Value::String(s) => Some(sanitize_untrusted_text(s, 32)),
                    Value::Bool(b) => Some(if *b { "T".into() } else { "F".into() }),
                    Value::Number(n) => Some(n.to_string()),
                    _ => None,
                })
                .collect();
            if joined.is_empty() {
                None
            } else {
                Some(sanitize_untrusted_text(&joined.join(","), max_chars))
            }
        }
        _ => None,
    }
}

fn detect_has_conditional_battle(data: &Value) -> bool {
    let Some(pe) = data.get("fgaa_party_editor").and_then(Value::as_object) else {
        return false;
    };
    if pe
        .get("hasConditionalBattle")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return true;
    }
    if let Some(cb) = pe.get("conditionalBattle") {
        if cb.as_bool() == Some(true) {
            return true;
        }
        if let Some(obj) = cb.as_object() {
            if obj.get("enabled").and_then(Value::as_bool) == Some(true) {
                return true;
            }
            if obj
                .get("rules")
                .and_then(Value::as_array)
                .is_some_and(|a| !a.is_empty())
            {
                return true;
            }
        }
    }
    pe.get("waves")
        .and_then(Value::as_array)
        .is_some_and(|waves| {
            waves.iter().any(|w| {
                w.get("branches")
                    .or_else(|| w.get("conditions"))
                    .and_then(Value::as_array)
                    .is_some_and(|b| !b.is_empty())
            })
        })
}

fn sanitize_battle_config_value(val: &Value, depth: usize) -> Value {
    if depth > 16 {
        return Value::Null;
    }
    match val {
        Value::String(s) => Value::String(sanitize_untrusted_text(s, 2048)),
        Value::Array(arr) => Value::Array(
            arr.iter()
                .map(|v| sanitize_battle_config_value(v, depth + 1))
                .collect(),
        ),
        Value::Object(map) => {
            let mut out = serde_json::Map::with_capacity(map.len());
            for (k, v) in map {
                out.insert(k.clone(), sanitize_battle_config_value(v, depth + 1));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

fn build_preset_summary(
    id: &str,
    item: &Value,
    saved_map: &BTreeMap<String, BattleLauncherOptions>,
) -> BattlePresetWithLauncherOptions {
    let data = item.get("data").unwrap_or(item);
    let name = data
        .get("autoskill_name")
        .or_else(|| item.get("name"))
        .and_then(Value::as_str)
        .map(|s| sanitize_untrusted_text(s, 120))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| id.to_string());
    let server = data
        .get("battle_config_server")
        .or_else(|| item.get("server"))
        .and_then(Value::as_str)
        .map(|s| sanitize_untrusted_text(s, 32))
        .filter(|s| !s.is_empty());
    let content_hash = canonical_json_sha256_hex(data);
    let skill_command = data
        .get("autoskill_cmd")
        .and_then(|v| value_as_compact_string(v, 512));
    let card_priority = data
        .get("card_priority")
        .and_then(|v| value_as_compact_string(v, 128));
    let support_mode = data
        .get("support_mode")
        .and_then(|v| value_as_compact_string(v, 64));
    let party = data.get("autoskill_party").and_then(|v| {
        v.as_i64()
            .or_else(|| v.as_str().and_then(|s| s.trim().parse::<i64>().ok()))
    });
    let brave_chains = data
        .get("auto_skill_brave_chains")
        .and_then(|v| value_as_compact_string(v, 128));
    let rearrange_cards = data
        .get("auto_skill_rearrange_cards")
        .and_then(|v| value_as_compact_string(v, 128));
    let has_conditional_battle = detect_has_conditional_battle(data);
    let launcher_options = saved_map.get(id).cloned().unwrap_or_default();

    BattlePresetWithLauncherOptions {
        preset_id: id.to_string(),
        name,
        server,
        content_hash,
        skill_command,
        card_priority,
        support_mode,
        party,
        brave_chains,
        rearrange_cards,
        has_conditional_battle,
        launcher_options,
    }
}

/// Lists all local `battle-library.json` presets paired with their current persisted 10-field
/// `BattleLauncherOptions` and summary fields (fresh disk read of both files).
pub fn list_battle_presets_with_options(
    storage_root: &Path,
) -> Result<Vec<BattlePresetWithLauncherOptions>, String> {
    let lib_path = storage_root
        .join("data")
        .join("fgaa")
        .join("battle-library.json");
    if !lib_path.exists() {
        return Ok(Vec::new());
    }
    let meta = fs::metadata(&lib_path).map_err(|e| e.to_string())?;
    if meta.len() as usize > MAX_BATTLE_LIBRARY_BYTES {
        return Err("battle-library.json exceeds maximum size".into());
    }
    let raw = fs::read_to_string(&lib_path).map_err(|e| e.to_string())?;
    let doc: Value = serde_json::from_str(&raw)
        .map_err(|e| format!("Invalid battle-library.json: {e}"))?;
    let saved_map = load_all_preset_options(storage_root).unwrap_or_default();

    let mut out = Vec::new();
    for container_key in ["entries", "configs", "items"] {
        let Some(collection) = doc.get(container_key) else {
            continue;
        };
        if let Some(arr) = collection.as_array() {
            for item in arr {
                let Some(id) = item
                    .get("id")
                    .or_else(|| item.get("uuid"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    continue;
                };
                out.push(build_preset_summary(id, item, &saved_map));
            }
            break;
        } else if let Some(map) = collection.as_object() {
            for (id, item) in map {
                out.push(build_preset_summary(id, item, &saved_map));
            }
            break;
        }
    }

    Ok(out)
}

/// Returns the full sanitized detail of one preset from fresh disk `battle-library.json` (RC-06).
pub fn get_battle_preset_detail(
    storage_root: &Path,
    preset_id: &str,
) -> Result<Option<BattlePresetDetail>, String> {
    let id = normalize_preset_id(preset_id)?;
    let lib_path = storage_root
        .join("data")
        .join("fgaa")
        .join("battle-library.json");
    if !lib_path.exists() {
        return Ok(None);
    }
    let meta = fs::metadata(&lib_path).map_err(|e| e.to_string())?;
    if meta.len() as usize > MAX_BATTLE_LIBRARY_BYTES {
        return Err("battle-library.json exceeds maximum size".into());
    }
    let raw = fs::read_to_string(&lib_path).map_err(|e| e.to_string())?;
    let doc: Value = serde_json::from_str(&raw)
        .map_err(|e| format!("Invalid battle-library.json: {e}"))?;
    let saved_map = load_all_preset_options(storage_root).unwrap_or_default();

    for container_key in ["entries", "configs", "items"] {
        let Some(collection) = doc.get(container_key) else {
            continue;
        };
        let found_item = if let Some(arr) = collection.as_array() {
            arr.iter().find(|item| {
                item.get("id").and_then(Value::as_str).map(str::trim) == Some(id.as_str())
                    || item.get("uuid").and_then(Value::as_str).map(str::trim) == Some(id.as_str())
            })
        } else if let Some(map) = collection.as_object() {
            map.get(&id)
        } else {
            None
        };
        if let Some(item) = found_item {
            let data = item.get("data").unwrap_or(item);
            let summary = build_preset_summary(&id, item, &saved_map);
            return Ok(Some(BattlePresetDetail {
                preset_id: summary.preset_id,
                name: summary.name,
                server: summary.server,
                content_hash: summary.content_hash,
                launcher_options: summary.launcher_options,
                battle_config: sanitize_battle_config_value(data, 0),
            }));
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::TempDir;

    #[test]
    fn options_serde_accepts_camel_and_snake_and_serializes_canonical_snake() {
        let from_camel: BattleLauncherOptions = serde_json::from_value(json!({
            "refillResource": "Gold",
            "refillCount": 5,
            "waitForApRegeneration": true,
            "shouldLimitRuns": true,
            "limitRuns": 10,
            "shouldLimitMats": true,
            "limitMats": 4,
            "shouldLimitCes": true,
            "limitCes": 2,
            "navigateQuest": true
        }))
        .unwrap();
        assert!(from_camel.validate().is_ok());

        let serialized = serde_json::to_value(&from_camel).unwrap();
        assert_eq!(serialized["refill_resource"], "Gold");
        assert_eq!(serialized["refill_count"], 5);
        assert_eq!(serialized["wait_for_ap_regeneration"], true);
        assert_eq!(serialized["should_limit_runs"], true);
        assert_eq!(serialized["limit_runs"], 10);
        assert_eq!(serialized["should_limit_mats"], true);
        assert_eq!(serialized["limit_mats"], 4);
        assert_eq!(serialized["should_limit_ces"], true);
        assert_eq!(serialized["limit_ces"], 2);
        assert_eq!(serialized["navigate_quest"], true);
    }

    #[test]
    fn save_load_validate_and_live_decrement() {
        let dir = TempDir::new().unwrap();
        assert!(load_preset_options_if_present(dir.path(), "p1")
            .unwrap()
            .is_none());

        // Bounds validation rejects out-of-range values & unknown refill_resource.
        let mut bad = BattleLauncherOptions::default();
        bad.refill_resource = "Rainbow".into();
        assert!(save_preset_options(dir.path(), "p1", bad).is_err());

        let mut bad_runs = BattleLauncherOptions::default();
        bad_runs.limit_runs = 0;
        assert!(save_preset_options(dir.path(), "p1", bad_runs).is_err());

        // Save valid options for p1 & p2 (isolated per preset).
        let p1 = BattleLauncherOptions {
            refill_resource: "Gold".into(),
            refill_count: 3,
            wait_for_ap_regeneration: false,
            should_limit_runs: true,
            limit_runs: 2,
            should_limit_mats: true,
            limit_mats: 5,
            should_limit_ces: true,
            limit_ces: 1,
            navigate_quest: true,
        };
        save_preset_options(dir.path(), "p1", p1.clone()).unwrap();
        save_preset_options(
            dir.path(),
            "p2",
            BattleLauncherOptions {
                refill_resource: "Silver".into(),
                refill_count: 8,
                ..Default::default()
            },
        )
        .unwrap();

        // Live decrement on p1: refills 3->2, runs 2->1, mats 5->3, ces 1->0 (resets to 1 + should=false).
        let after1 = apply_consumption_delta(
            dir.path(),
            "p1",
            ConsumptionDelta {
                refills: 1,
                runs: 1,
                materials: 2,
                ce_drops: 1,
            },
        )
        .unwrap();
        assert_eq!(after1.refill_resource, "Gold");
        assert_eq!(after1.refill_count, 2);
        assert!(after1.should_limit_runs);
        assert_eq!(after1.limit_runs, 1);
        assert!(after1.should_limit_mats);
        assert_eq!(after1.limit_mats, 3);
        assert!(!after1.should_limit_ces);
        assert_eq!(after1.limit_ces, 1);

        // Second run hits runs=0 -> resets limit_runs=1 and should_limit_runs=false!
        let after2 = apply_consumption_delta(
            dir.path(),
            "p1",
            ConsumptionDelta {
                refills: 5, // saturates at 0, keeps refill_resource="Gold"
                runs: 1,
                materials: 0,
                ce_drops: 0,
            },
        )
        .unwrap();
        assert_eq!(after2.refill_resource, "Gold");
        assert_eq!(after2.refill_count, 0);
        assert!(!after2.should_limit_runs);
        assert_eq!(after2.limit_runs, 1);

        // p2 remained completely untouched.
        let p2_loaded = load_preset_options(dir.path(), "p2").unwrap();
        assert_eq!(p2_loaded.refill_resource, "Silver");
        assert_eq!(p2_loaded.refill_count, 8);
    }
}
