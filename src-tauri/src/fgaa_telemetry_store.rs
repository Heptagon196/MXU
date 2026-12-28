//! Local privacy-safe persistence for Phase 4 P4-3 Run Breakdown Telemetry & Support Pool Liquidity.
//!
//! Layout under `<storage_root>/data/fgaa/telemetry/`:
//! - `runs-breakdown.jsonl`      : append-only NDJSON of `RunBreakdownRecord` (retained <= 180d & <= 20,000 runs)
//! - `runs-monthly-rollup.json`  : compacted monthly aggregates keyed by (YYYY-MM, server, deviceClass, questId, planFingerprint)
//! - `support-liquidity.json`    : dual-window EWMA anonymous support pool profile
//!
//! Strictly enforces zero PII (rejects friend names, game UIDs, raw OCR texts, and local absolute paths).

use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use chrono::{TimeZone, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::fgaa_storage;

const MAX_RUN_RECORD_BYTES: usize = 64 * 1024;
const MAX_LIQUIDITY_BYTES: usize = 16 * 1024 * 1024;
const MAX_ROLLUP_BYTES: usize = 16 * 1024 * 1024;
const DEFAULT_RETENTION_DAYS: i64 = 180;
const DEFAULT_MAX_RUN_LINES: usize = 20_000;

static TELEMETRY_STORE_LOCK: Mutex<()> = Mutex::new(());

const FORBIDDEN_PII_KEYS: &[&str] = &[
    "friendname",
    "friend_name",
    "friendnames",
    "friend_names",
    "uid",
    "playeruid",
    "player_uid",
    "rawocrtexts",
    "raw_ocr_texts",
    "screenshotpath",
    "screenshot_path",
    "imagepath",
    "image_path",
];

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunPhaseDurationsMsDto {
    #[serde(default)]
    pub navigation: u64,
    #[serde(default)]
    pub support_search: u64,
    #[serde(default)]
    pub skill_phase: u64,
    #[serde(default)]
    pub attack_and_np: u64,
    #[serde(default)]
    pub followup_extra: u64,
    #[serde(default)]
    pub settlement: u64,
}

impl RunPhaseDurationsMsDto {
    fn total_ms(&self) -> u64 {
        self.navigation
            .saturating_add(self.support_search)
            .saturating_add(self.skill_phase)
            .saturating_add(self.attack_and_np)
            .saturating_add(self.followup_extra)
            .saturating_add(self.settlement)
    }

    fn add_assign(&mut self, other: &Self) {
        self.navigation = self.navigation.saturating_add(other.navigation);
        self.support_search = self.support_search.saturating_add(other.support_search);
        self.skill_phase = self.skill_phase.saturating_add(other.skill_phase);
        self.attack_and_np = self.attack_and_np.saturating_add(other.attack_and_np);
        self.followup_extra = self.followup_extra.saturating_add(other.followup_extra);
        self.settlement = self.settlement.saturating_add(other.settlement);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunBreakdownRecordDto {
    pub schema_version: u32,
    pub run_id: String,
    pub profile_id: String,
    pub server: String,
    pub device_class: String,
    pub quest_id: String,
    pub plan_id: String,
    pub plan_fingerprint: String,
    pub started_at: i64,
    pub outcome: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub contaminated: Option<bool>,
    pub turns_actual: u32,
    pub turns_planned: u32,
    pub support_refresh_count: u32,
    pub support_scroll_count: u32,
    pub phases_ms: RunPhaseDurationsMsDto,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub drops_observed: Option<BTreeMap<String, u64>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MonthlyRunRollupDto {
    pub schema_version: u32,
    pub month: String,
    pub server: String,
    pub device_class: String,
    pub quest_id: String,
    pub plan_id: String,
    pub plan_fingerprint: String,
    pub total_runs: u64,
    pub clean_runs: u64,
    pub completed_runs: u64,
    pub contaminated_runs: u64,
    pub planned_turn_runs: u64,
    pub total_support_refreshes: u64,
    pub total_support_scrolls: u64,
    pub clean_phase_totals_ms: RunPhaseDurationsMsDto,
    pub clean_total_duration_ms: u64,
    pub total_turns_actual: u64,
    pub total_turns_planned: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub drops_observed: Option<BTreeMap<String, u64>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryRunQueryDto {
    #[serde(default)]
    pub profile_id: Option<String>,
    #[serde(default)]
    pub server: Option<String>,
    #[serde(default)]
    pub device_class: Option<String>,
    #[serde(default)]
    pub quest_id: Option<String>,
    #[serde(default)]
    pub plan_id: Option<String>,
    #[serde(default)]
    pub plan_fingerprint: Option<String>,
    #[serde(default)]
    pub since_ms: Option<i64>,
    #[serde(default)]
    pub until_ms: Option<i64>,
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryStorageStatsDto {
    pub run_count: usize,
    pub rollup_count: usize,
    pub independent_draw_count: u64,
    pub runs_bytes: u64,
    pub liquidity_bytes: u64,
    pub last_updated_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryQueryResultDto {
    pub runs: Vec<RunBreakdownRecordDto>,
    pub rollups: Vec<MonthlyRunRollupDto>,
    pub stats: TelemetryStorageStatsDto,
}

fn telemetry_dir(root: &Path) -> PathBuf {
    root.join("data").join("fgaa").join("telemetry")
}

fn runs_jsonl_path(root: &Path) -> PathBuf {
    telemetry_dir(root).join("runs-breakdown.jsonl")
}

fn monthly_rollup_path(root: &Path) -> PathBuf {
    telemetry_dir(root).join("runs-monthly-rollup.json")
}

fn liquidity_path(root: &Path) -> PathBuf {
    telemetry_dir(root).join("support-liquidity.json")
}

fn contains_local_path_fragment(text: &str) -> bool {
    let bytes = text.as_bytes();
    // Detect Windows drive paths such as C:\ or D:/
    for i in 0..bytes.len().saturating_sub(2) {
        if bytes[i].is_ascii_alphabetic()
            && bytes[i + 1] == b':'
            && (bytes[i + 2] == b'\\' || bytes[i + 2] == b'/')
        {
            return true;
        }
    }
    let lower = text.to_ascii_lowercase();
    lower.contains("/users/")
        || lower.contains("/home/")
        || lower.contains("/data/user/")
        || lower.contains("/data/data/")
        || lower.contains("/storage/emulated/")
        || lower.contains("file:///")
}

/// Recursively verifies that a JSON payload contains zero forbidden PII keys or local file paths.
pub(crate) fn validate_no_pii(value: &Value, depth: usize) -> Result<(), String> {
    if depth > 24 {
        return Err("TELEMETRY_PII_GUARD: JSON nesting too deep".to_owned());
    }
    match value {
        Value::Object(map) => {
            for (k, v) in map {
                let lower = k.to_ascii_lowercase();
                if FORBIDDEN_PII_KEYS.contains(&lower.as_str()) {
                    return Err(format!(
                        "TELEMETRY_PII_REJECTED: forbidden field '{k}' is not permitted"
                    ));
                }
                validate_no_pii(v, depth + 1)?;
            }
            Ok(())
        }
        Value::Array(items) => {
            for item in items {
                validate_no_pii(item, depth + 1)?;
            }
            Ok(())
        }
        Value::String(s) => {
            if contains_local_path_fragment(s) {
                return Err(
                    "TELEMETRY_PII_REJECTED: local filesystem path is not permitted".to_owned(),
                );
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

fn validate_run_record(record: &RunBreakdownRecordDto) -> Result<(), String> {
    if record.schema_version != 1 {
        return Err(format!(
            "TELEMETRY_UNSUPPORTED_SCHEMA: expected schemaVersion 1, got {}",
            record.schema_version
        ));
    }
    if record.run_id.trim().is_empty() || record.run_id.len() > 128 {
        return Err("TELEMETRY_INVALID_RUN_ID".to_owned());
    }
    if record.profile_id.trim().is_empty() || record.profile_id.len() > 128 {
        return Err("TELEMETRY_INVALID_PROFILE_ID".to_owned());
    }
    if !matches!(record.server.as_str(), "CN" | "JP" | "NA" | "TW" | "KR") {
        return Err(format!("TELEMETRY_INVALID_SERVER: {}", record.server));
    }
    if !matches!(
        record.device_class.as_str(),
        "windows_emu" | "android_local" | "android_vdisplay"
    ) {
        return Err(format!(
            "TELEMETRY_INVALID_DEVICE_CLASS: {}",
            record.device_class
        ));
    }
    if !matches!(
        record.outcome.as_str(),
        "completed" | "fallback_followup" | "manual_takeover" | "failed" | "stopped"
    ) {
        return Err(format!("TELEMETRY_INVALID_OUTCOME: {}", record.outcome));
    }
    Ok(())
}

fn month_key_from_epoch_ms(epoch_ms: i64) -> String {
    match Utc.timestamp_millis_opt(epoch_ms).single() {
        Some(dt) => dt.format("%Y-%m").to_string(),
        None => "1970-01".to_owned(),
    }
}

fn read_all_runs(root: &Path) -> Result<Vec<RunBreakdownRecordDto>, String> {
    let path = runs_jsonl_path(root);
    let file = match fs::File::open(&path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("TELEMETRY_READ_RUNS_ERROR: {e}")),
    };
    let reader = BufReader::new(file);
    let mut records = Vec::new();
    for line in reader.lines() {
        let Ok(raw) = line else {
            continue;
        };
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(rec) = serde_json::from_str::<RunBreakdownRecordDto>(trimmed) {
            records.push(rec);
        }
    }
    Ok(records)
}

fn read_all_rollups(root: &Path) -> Result<Vec<MonthlyRunRollupDto>, String> {
    let path = monthly_rollup_path(root);
    match fs::metadata(&path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("TELEMETRY_STAT_ROLLUP_ERROR: {e}")),
        Ok(meta) if meta.len() as usize > MAX_ROLLUP_BYTES => {
            return Err("TELEMETRY_ROLLUP_TOO_LARGE".to_owned());
        }
        Ok(_) => {}
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("TELEMETRY_READ_ROLLUP_ERROR: {e}"))?;
    serde_json::from_str::<Vec<MonthlyRunRollupDto>>(&raw)
        .map_err(|e| format!("TELEMETRY_PARSE_ROLLUP_ERROR: {e}"))
}

fn write_all_rollups(root: &Path, rollups: &[MonthlyRunRollupDto]) -> Result<(), String> {
    let path = monthly_rollup_path(root);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("TELEMETRY_MKDIR_ERROR: {e}"))?;
    }
    let encoded =
        serde_json::to_string_pretty(rollups).map_err(|e| format!("TELEMETRY_JSON_ERROR: {e}"))?;
    fgaa_storage::atomic_write(&path, &encoded)
}

fn write_all_runs_jsonl(root: &Path, runs: &[RunBreakdownRecordDto]) -> Result<(), String> {
    let path = runs_jsonl_path(root);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("TELEMETRY_MKDIR_ERROR: {e}"))?;
    }
    let mut buf = String::new();
    for rec in runs {
        let line =
            serde_json::to_string(rec).map_err(|e| format!("TELEMETRY_JSON_ERROR: {e}"))?;
        buf.push_str(&line);
        buf.push('\n');
    }
    fgaa_storage::atomic_write(&path, &buf)
}

fn merge_into_rollups(
    existing: Vec<MonthlyRunRollupDto>,
    archived: &[RunBreakdownRecordDto],
) -> Vec<MonthlyRunRollupDto> {
    type Key = (String, String, String, String, String);
    let mut map: BTreeMap<Key, MonthlyRunRollupDto> = BTreeMap::new();
    for item in existing {
        let key = (
            item.month.clone(),
            item.server.clone(),
            item.device_class.clone(),
            item.quest_id.clone(),
            item.plan_fingerprint.clone(),
        );
        map.insert(key, item);
    }

    for rec in archived {
        let month = month_key_from_epoch_ms(rec.started_at);
        let key = (
            month.clone(),
            rec.server.clone(),
            rec.device_class.clone(),
            rec.quest_id.clone(),
            rec.plan_fingerprint.clone(),
        );
        let entry = map.entry(key).or_insert_with(|| MonthlyRunRollupDto {
            schema_version: 1,
            month,
            server: rec.server.clone(),
            device_class: rec.device_class.clone(),
            quest_id: rec.quest_id.clone(),
            plan_id: rec.plan_id.clone(),
            plan_fingerprint: rec.plan_fingerprint.clone(),
            total_runs: 0,
            clean_runs: 0,
            completed_runs: 0,
            contaminated_runs: 0,
            planned_turn_runs: 0,
            total_support_refreshes: 0,
            total_support_scrolls: 0,
            clean_phase_totals_ms: RunPhaseDurationsMsDto::default(),
            clean_total_duration_ms: 0,
            total_turns_actual: 0,
            total_turns_planned: 0,
            drops_observed: None,
        });

        let is_contaminated = rec.contaminated.unwrap_or(false) || rec.outcome == "manual_takeover";
        let is_completed = rec.outcome == "completed" || rec.outcome == "fallback_followup";
        entry.total_runs = entry.total_runs.saturating_add(1);
        if is_completed {
            entry.completed_runs = entry.completed_runs.saturating_add(1);
            if rec.turns_planned > 0 && rec.turns_actual <= rec.turns_planned {
                entry.planned_turn_runs = entry.planned_turn_runs.saturating_add(1);
            }
        }
        if is_contaminated {
            entry.contaminated_runs = entry.contaminated_runs.saturating_add(1);
        } else {
            entry.clean_runs = entry.clean_runs.saturating_add(1);
            entry.clean_phase_totals_ms.add_assign(&rec.phases_ms);
            entry.clean_total_duration_ms = entry
                .clean_total_duration_ms
                .saturating_add(rec.phases_ms.total_ms());
        }
        entry.total_support_refreshes = entry
            .total_support_refreshes
            .saturating_add(u64::from(rec.support_refresh_count));
        entry.total_support_scrolls = entry
            .total_support_scrolls
            .saturating_add(u64::from(rec.support_scroll_count));
        entry.total_turns_actual = entry
            .total_turns_actual
            .saturating_add(u64::from(rec.turns_actual));
        entry.total_turns_planned = entry
            .total_turns_planned
            .saturating_add(u64::from(rec.turns_planned));
        if let Some(drops) = &rec.drops_observed {
            if !drops.is_empty() {
                let target = entry.drops_observed.get_or_insert_with(BTreeMap::new);
                for (item_id, count) in drops {
                    let prev = target.get(item_id).copied().unwrap_or(0);
                    target.insert(item_id.clone(), prev.saturating_add(*count));
                }
            }
        }
    }

    map.into_values().collect()
}

fn append_run_with_policy(
    root: &Path,
    record_json: &str,
    now_ms: i64,
    retention_days: i64,
    max_lines: usize,
) -> Result<(), String> {
    if record_json.len() > MAX_RUN_RECORD_BYTES {
        return Err("TELEMETRY_RECORD_TOO_LARGE".to_owned());
    }
    let val: Value =
        serde_json::from_str(record_json).map_err(|e| format!("TELEMETRY_INVALID_JSON: {e}"))?;
    if !val.is_object() {
        return Err("TELEMETRY_INVALID_JSON: root must be object".to_owned());
    }
    validate_no_pii(&val, 0)?;

    let record: RunBreakdownRecordDto =
        serde_json::from_value(val).map_err(|e| format!("TELEMETRY_INVALID_SCHEMA: {e}"))?;
    validate_run_record(&record)?;

    let dir = telemetry_dir(root);
    fs::create_dir_all(&dir).map_err(|e| format!("TELEMETRY_MKDIR_ERROR: {e}"))?;

    let path = runs_jsonl_path(root);
    let cutoff_ms = now_ms.saturating_sub(retention_days.saturating_mul(86_400_000));

    // Check whether compaction is needed (either existing file has old/excess records or this record triggers threshold).
    let mut existing = read_all_runs(root)?;
    let needs_compaction = existing.len() + 1 > max_lines
        || existing.iter().any(|r| r.started_at < cutoff_ms)
        || record.started_at < cutoff_ms;

    if !needs_compaction {
        let mut line =
            serde_json::to_string(&record).map_err(|e| format!("TELEMETRY_JSON_ERROR: {e}"))?;
        line.push('\n');
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .map_err(|e| format!("TELEMETRY_APPEND_ERROR: {e}"))?;
        file.write_all(line.as_bytes())
            .map_err(|e| format!("TELEMETRY_APPEND_ERROR: {e}"))?;
        file.sync_all()
            .map_err(|e| format!("TELEMETRY_SYNC_ERROR: {e}"))?;
        return Ok(());
    }

    existing.push(record);
    existing.sort_by_key(|r| r.started_at);

    let mut archived = Vec::new();
    let mut retained = Vec::new();
    for rec in existing {
        if rec.started_at < cutoff_ms {
            archived.push(rec);
        } else {
            retained.push(rec);
        }
    }
    if retained.len() > max_lines {
        let overflow = retained.len() - max_lines;
        archived.extend(retained.drain(..overflow));
    }

    if !archived.is_empty() {
        let current_rollups = read_all_rollups(root)?;
        let merged = merge_into_rollups(current_rollups, &archived);
        write_all_rollups(root, &merged)?;
    }
    write_all_runs_jsonl(root, &retained)
}

fn load_liquidity_from(root: &Path) -> Result<Option<String>, String> {
    let path = liquidity_path(root);
    match fs::metadata(&path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("TELEMETRY_STAT_LIQUIDITY_ERROR: {e}")),
        Ok(meta) if meta.len() as usize > MAX_LIQUIDITY_BYTES => {
            return Err("TELEMETRY_LIQUIDITY_TOO_LARGE".to_owned());
        }
        Ok(_) => {}
    }
    let raw =
        fs::read_to_string(&path).map_err(|e| format!("TELEMETRY_READ_LIQUIDITY_ERROR: {e}"))?;
    Ok(Some(raw))
}

fn save_liquidity_to(root: &Path, payload_json: &str) -> Result<(), String> {
    if payload_json.len() > MAX_LIQUIDITY_BYTES {
        return Err("TELEMETRY_LIQUIDITY_TOO_LARGE".to_owned());
    }
    let val: Value =
        serde_json::from_str(payload_json).map_err(|e| format!("TELEMETRY_INVALID_JSON: {e}"))?;
    if !val.is_object() {
        return Err("TELEMETRY_INVALID_JSON: root must be object".to_owned());
    }
    if val.get("schemaVersion").and_then(|v| v.as_u64()) != Some(1) {
        return Err("TELEMETRY_UNSUPPORTED_SCHEMA: liquidity schemaVersion must be 1".to_owned());
    }
    validate_no_pii(&val, 0)?;

    let path = liquidity_path(root);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("TELEMETRY_MKDIR_ERROR: {e}"))?;
    }
    fgaa_storage::atomic_write(&path, payload_json)
}

fn compute_storage_stats(root: &Path) -> Result<TelemetryStorageStatsDto, String> {
    let runs_file = runs_jsonl_path(root);
    let rollup_file = monthly_rollup_path(root);
    let liq_file = liquidity_path(root);

    let runs = read_all_runs(root)?;
    let rollups = read_all_rollups(root)?;
    let runs_bytes = fs::metadata(&runs_file).map(|m| m.len()).unwrap_or(0)
        + fs::metadata(&rollup_file).map(|m| m.len()).unwrap_or(0);
    let liquidity_bytes = fs::metadata(&liq_file).map(|m| m.len()).unwrap_or(0);

    let mut independent_draw_count = 0u64;
    let mut last_updated_at = runs.iter().map(|r| r.started_at).max();

    if let Some(raw_liq) = load_liquidity_from(root)? {
        if let Ok(val) = serde_json::from_str::<Value>(&raw_liq) {
            if let Some(ts) = val.get("updatedAt").and_then(|v| v.as_i64()) {
                last_updated_at = Some(last_updated_at.map_or(ts, |prev| prev.max(ts)));
            }
            if let Some(pools) = val.get("pools").and_then(|v| v.as_object()) {
                for pool in pools.values() {
                    if let Some(draws) = pool.get("totalIndependentDraws").and_then(|v| v.as_u64())
                    {
                        independent_draw_count = independent_draw_count.saturating_add(draws);
                    }
                }
            }
        }
    }

    Ok(TelemetryStorageStatsDto {
        run_count: runs.len(),
        rollup_count: rollups.len(),
        independent_draw_count,
        runs_bytes,
        liquidity_bytes,
        last_updated_at,
    })
}

fn query_runs_from(
    root: &Path,
    filter: Option<TelemetryRunQueryDto>,
) -> Result<TelemetryQueryResultDto, String> {
    let f = filter.unwrap_or_default();
    let all_runs = read_all_runs(root)?;
    let all_rollups = read_all_rollups(root)?;
    let stats = compute_storage_stats(root)?;

    let mut filtered_runs: Vec<RunBreakdownRecordDto> = all_runs
        .into_iter()
        .filter(|r| {
            if let Some(ref pid) = f.profile_id {
                if &r.profile_id != pid {
                    return false;
                }
            }
            if let Some(ref srv) = f.server {
                if &r.server != srv {
                    return false;
                }
            }
            if let Some(ref dc) = f.device_class {
                if &r.device_class != dc {
                    return false;
                }
            }
            if let Some(ref qid) = f.quest_id {
                if &r.quest_id != qid {
                    return false;
                }
            }
            if let Some(ref plan_id) = f.plan_id {
                if &r.plan_id != plan_id {
                    return false;
                }
            }
            if let Some(ref fp) = f.plan_fingerprint {
                if &r.plan_fingerprint != fp {
                    return false;
                }
            }
            if let Some(since) = f.since_ms {
                if r.started_at < since {
                    return false;
                }
            }
            if let Some(until) = f.until_ms {
                if r.started_at > until {
                    return false;
                }
            }
            true
        })
        .collect();

    if let Some(limit) = f.limit {
        if filtered_runs.len() > limit {
            let drain_count = filtered_runs.len() - limit;
            filtered_runs.drain(..drain_count);
        }
    }

    let filtered_rollups: Vec<MonthlyRunRollupDto> = all_rollups
        .into_iter()
        .filter(|r| {
            if let Some(ref srv) = f.server {
                if &r.server != srv {
                    return false;
                }
            }
            if let Some(ref dc) = f.device_class {
                if &r.device_class != dc {
                    return false;
                }
            }
            if let Some(ref qid) = f.quest_id {
                if &r.quest_id != qid {
                    return false;
                }
            }
            if let Some(ref plan_id) = f.plan_id {
                if &r.plan_id != plan_id {
                    return false;
                }
            }
            if let Some(ref fp) = f.plan_fingerprint {
                if &r.plan_fingerprint != fp {
                    return false;
                }
            }
            true
        })
        .collect();

    Ok(TelemetryQueryResultDto {
        runs: filtered_runs,
        rollups: filtered_rollups,
        stats,
    })
}

fn remove_if_exists(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("TELEMETRY_CLEAR_ERROR: {e}")),
    }
}

fn clear_telemetry_in(root: &Path, scope: &str) -> Result<TelemetryStorageStatsDto, String> {
    match scope {
        "runs" => {
            remove_if_exists(&runs_jsonl_path(root))?;
            remove_if_exists(&monthly_rollup_path(root))?;
        }
        "liquidity" => {
            remove_if_exists(&liquidity_path(root))?;
        }
        "all" => {
            remove_if_exists(&runs_jsonl_path(root))?;
            remove_if_exists(&monthly_rollup_path(root))?;
            remove_if_exists(&liquidity_path(root))?;
        }
        _ => {
            return Err(format!(
                "TELEMETRY_INVALID_CLEAR_SCOPE: expected 'runs' | 'liquidity' | 'all', got '{scope}'"
            ));
        }
    }
    compute_storage_stats(root)
}

#[tauri::command]
pub async fn fgaa_telemetry_append_run(record_json: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = fgaa_storage::storage_root()?;
        let _guard = TELEMETRY_STORE_LOCK.lock().map_err(|e| e.to_string())?;
        let now_ms = Utc::now().timestamp_millis();
        append_run_with_policy(
            &root,
            &record_json,
            now_ms,
            DEFAULT_RETENTION_DAYS,
            DEFAULT_MAX_RUN_LINES,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_telemetry_query_runs(
    filter: Option<TelemetryRunQueryDto>,
) -> Result<TelemetryQueryResultDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = fgaa_storage::storage_root()?;
        let _guard = TELEMETRY_STORE_LOCK.lock().map_err(|e| e.to_string())?;
        query_runs_from(&root, filter)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_telemetry_load_liquidity() -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = fgaa_storage::storage_root()?;
        let _guard = TELEMETRY_STORE_LOCK.lock().map_err(|e| e.to_string())?;
        load_liquidity_from(&root)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_telemetry_save_liquidity(payload_json: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = fgaa_storage::storage_root()?;
        let _guard = TELEMETRY_STORE_LOCK.lock().map_err(|e| e.to_string())?;
        save_liquidity_to(&root, &payload_json)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_telemetry_get_storage_stats() -> Result<TelemetryStorageStatsDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = fgaa_storage::storage_root()?;
        let _guard = TELEMETRY_STORE_LOCK.lock().map_err(|e| e.to_string())?;
        compute_storage_stats(&root)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_telemetry_clear(scope: String) -> Result<TelemetryStorageStatsDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = fgaa_storage::storage_root()?;
        let _guard = TELEMETRY_STORE_LOCK.lock().map_err(|e| e.to_string())?;
        clear_telemetry_in(&root, &scope)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_run_json(run_id: &str, started_at: i64, contaminated: bool) -> String {
        serde_json::json!({
            "schemaVersion": 1,
            "runId": run_id,
            "profileId": "prof-anon-1",
            "server": "CN",
            "deviceClass": "windows_emu",
            "questId": "94099901",
            "planId": "plan-lotto-90pp",
            "planFingerprint": "fp-abc123",
            "startedAt": started_at,
            "outcome": "completed",
            "contaminated": contaminated,
            "turnsActual": 3,
            "turnsPlanned": 3,
            "supportRefreshCount": 1,
            "supportScrollCount": 2,
            "phasesMs": {
                "navigation": 0,
                "supportSearch": 12000,
                "skillPhase": 28000,
                "attackAndNp": 54000,
                "followupExtra": 0,
                "settlement": 16000
            }
        })
        .to_string()
    }

    #[test]
    fn append_query_compaction_and_rollup() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let now_ms: i64 = 1_798_243_200_000; // 2026-12-26T00:00:00Z
        let old_ms: i64 = now_ms - 200 * 86_400_000; // > 180d ago

        // Append 1 expired run + 4 recent runs with max_lines = 3 to test both age & count compaction
        append_run_with_policy(root, &sample_run_json("r-old", old_ms, false), now_ms, 180, 3)
            .unwrap();
        for i in 0..4 {
            let ts = now_ms - (4 - i) * 60_000;
            append_run_with_policy(
                root,
                &sample_run_json(&format!("r-{i}"), ts, i == 0),
                now_ms,
                180,
                3,
            )
            .unwrap();
        }

        let queried = query_runs_from(
            root,
            Some(TelemetryRunQueryDto {
                server: Some("CN".to_owned()),
                device_class: Some("windows_emu".to_owned()),
                ..Default::default()
            }),
        )
        .unwrap();

        // Only newest 3 retained in JSONL; r-old + r-0 rolled up into monthly rollups
        assert_eq!(queried.runs.len(), 3);
        assert_eq!(queried.runs[0].run_id, "r-1");
        assert_eq!(queried.runs[2].run_id, "r-3");
        assert_eq!(queried.rollups.len(), 2); // old month + current month (r-0 overflowed)
        let total_rolled: u64 = queried.rollups.iter().map(|r| r.total_runs).sum();
        assert_eq!(total_rolled, 2);
        let contaminated_rolled: u64 = queried.rollups.iter().map(|r| r.contaminated_runs).sum();
        assert_eq!(contaminated_rolled, 1);
    }

    #[test]
    fn pii_guard_rejects_friend_names_uids_and_local_paths() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let now_ms = 1_798_243_200_000;

        let bad_key = r#"{"schemaVersion":1,"runId":"r1","profileId":"p1","server":"CN","deviceClass":"windows_emu","questId":"q1","planId":"pl1","planFingerprint":"fp1","startedAt":1798243200000,"outcome":"completed","turnsActual":3,"turnsPlanned":3,"supportRefreshCount":0,"supportScrollCount":0,"phasesMs":{"navigation":0,"supportSearch":0,"skillPhase":0,"attackAndNp":0,"followupExtra":0,"settlement":0},"friendName":"Alice"}"#;
        assert!(append_run_with_policy(root, bad_key, now_ms, 180, 20_000).is_err());

        let bad_path = r#"{"schemaVersion":1,"updatedAt":1798243200000,"pools":{"k":{"note":"C:\\Users\\alice\\shot.png"}}}"#;
        assert!(save_liquidity_to(root, bad_path).is_err());

        let bad_unix_path = r#"{"schemaVersion":1,"updatedAt":1798243200000,"pools":{"k":{"note":"/data/user/0/fgaa/img.png"}}}"#;
        assert!(save_liquidity_to(root, bad_unix_path).is_err());

        let bad_uid = r#"{"schemaVersion":1,"updatedAt":1798243200000,"pools":{"k":{"playerUid":"123,456,789"}}}"#;
        assert!(save_liquidity_to(root, bad_uid).is_err());
    }

    #[test]
    fn clear_all_does_not_touch_battle_library_or_other_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let now_ms = 1_798_243_200_000;

        // Create sibling battle-library.json to prove clear never touches it
        let fgaa_dir = root.join("data").join("fgaa");
        fs::create_dir_all(&fgaa_dir).unwrap();
        let battle_lib = fgaa_dir.join("battle-library.json");
        fs::write(&battle_lib, r#"{"version":1,"entries":[]}"#).unwrap();

        append_run_with_policy(root, &sample_run_json("r1", now_ms, false), now_ms, 180, 20_000)
            .unwrap();
        let liq_json = serde_json::json!({
            "schemaVersion": 1,
            "updatedAt": now_ms,
            "pools": {
                "CN::prof-anon-1::CASTER": {
                    "classTab": "CASTER",
                    "totalIndependentDraws": 20
                }
            }
        })
        .to_string();
        save_liquidity_to(root, &liq_json).unwrap();

        let stats_before = compute_storage_stats(root).unwrap();
        assert_eq!(stats_before.run_count, 1);
        assert_eq!(stats_before.independent_draw_count, 20);
        assert!(stats_before.runs_bytes > 0);
        assert!(stats_before.liquidity_bytes > 0);

        // Clear runs only
        let after_runs = clear_telemetry_in(root, "runs").unwrap();
        assert_eq!(after_runs.run_count, 0);
        assert_eq!(after_runs.independent_draw_count, 20);

        // Clear all
        let after_all = clear_telemetry_in(root, "all").unwrap();
        assert_eq!(after_all.run_count, 0);
        assert_eq!(after_all.independent_draw_count, 0);
        assert_eq!(after_all.runs_bytes, 0);
        assert_eq!(after_all.liquidity_bytes, 0);
        assert_eq!(load_liquidity_from(root).unwrap(), None);

        // Sibling battle-library.json completely untouched!
        assert_eq!(
            fs::read_to_string(&battle_lib).unwrap(),
            r#"{"version":1,"entries":[]}"#
        );
    }
}
