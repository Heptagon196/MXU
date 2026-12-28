//! P4-7d Declarative Pre-Authorized Batch Launch & Composite Stop Conditions
//! (Section 5.5 / T36 / T37, fixes Issues #23 & #24).
//!
//! Guarantees:
//! 1. Fresh disk read of `data/fgaa/battle-library.json` on every batch start (fixes #24 stale
//!    in-memory config) verified against `PreVerifiedPlanRegistry` immutable SHA-256 `contentHash`.
//! 2. Enforces the local-UI-only SQ switch (`SqRefillPolicy.allow_sq_refill`) whenever SQ is
//!    requested in `refillPriorityQueue`, `refillResource`, or `resourceLimits`.
//! 3. Evaluates composite stop conditions (`maxRuns`, `bondTarget`, `materialTarget`, `deadline`,
//!    `raidHpThreshold`) on every snapshot/ledger update to trigger graceful `finish_current_battle`
//!    + `stop_queue_after_battle`.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use super::budget::{
    canonical_json_sha256_hex, BudgetError, PreVerifiedPlanRegistry, RefillResource,
};
use super::launcher_options::{
    load_preset_options, normalize_refill_resource, BattleLauncherOptions,
    BattleLauncherOptionsPatch,
};
use super::ledger::CampaignLedger;
use super::server::LaunchGameMode;
use super::snapshot::RunSnapshot;
use super::store::SqRefillPolicy;

const MAX_BATTLE_LIBRARY_BYTES: usize = 32 * 1024 * 1024;
const LOCAL_LIBRARY_DEFAULT_MAX_REFILLS: u32 = 999;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BondTargetCondition {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub servant_key: Option<String>,
    pub target_bond_delta: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaterialTargetCondition {
    pub material_key: String,
    pub target_count: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CompositeStopConditions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_runs: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bond_target: Option<BondTargetCondition>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub material_target: Option<MaterialTargetCondition>,
    #[serde(default, with = "super::rfc3339_opt")]
    pub deadline: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raid_hp_threshold: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DeclarativeResourceLimits {
    #[serde(default)]
    pub max_refills: Option<u32>,
    #[serde(default)]
    pub allow_sq: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeclarativeBatchRequest {
    #[serde(default)]
    pub instance_id: Option<String>,
    /// API-05: Optional persistent campaign slot ID (e.g. `"lb0-20261227"`).
    #[serde(default)]
    pub campaign_id: Option<String>,
    pub preset_id: String,
    #[serde(default)]
    pub profile_id: String,
    #[serde(default)]
    pub region: String,
    #[serde(default)]
    pub engine_compatibility: Option<String>,
    #[serde(default)]
    pub refill_priority_queue: Vec<RefillResource>,
    #[serde(default)]
    pub resource_limits: Option<DeclarativeResourceLimits>,
    #[serde(default)]
    pub stop_conditions: CompositeStopConditions,
    #[serde(default)]
    pub auto_launch_game: bool,
    #[serde(default)]
    pub launch_mode: LaunchGameMode,
    #[serde(default)]
    pub launch_package_name: Option<String>,
    /// Optional validated `next_run` patch ID (`POST /battle-config/validate`) to merge ephemerally
    /// onto the fresh disk preset entry at batch start WITHOUT mutating `battle-library.json` (RC-06).
    #[serde(default)]
    pub override_patch_validation_id: Option<String>,
    // Full 10-param Overlay Battle launcher options parity (camelCase & snake_case accepted):
    #[serde(default, alias = "refill_resource")]
    pub refill_resource: Option<String>,
    #[serde(default, alias = "refill_count")]
    pub refill_count: Option<u32>,
    #[serde(
        default,
        alias = "waitForAPRegeneration",
        alias = "wait_for_ap_regeneration"
    )]
    pub wait_for_ap_regeneration: Option<bool>,
    #[serde(default, alias = "should_limit_runs")]
    pub should_limit_runs: Option<bool>,
    #[serde(default, alias = "limit_runs")]
    pub limit_runs: Option<u32>,
    #[serde(default, alias = "should_limit_mats")]
    pub should_limit_mats: Option<bool>,
    #[serde(default, alias = "limit_mats")]
    pub limit_mats: Option<u32>,
    #[serde(default, alias = "shouldLimitCEs", alias = "should_limit_ces")]
    pub should_limit_ces: Option<bool>,
    #[serde(default, alias = "limitCEs", alias = "limit_ces")]
    pub limit_ces: Option<u32>,
    #[serde(default, alias = "navigate_quest")]
    pub navigate_quest: Option<bool>,
}

impl DeclarativeBatchRequest {
    pub fn launcher_options_patch(&self) -> BattleLauncherOptionsPatch {
        BattleLauncherOptionsPatch {
            refill_resource: self.refill_resource.clone(),
            refill_count: self.refill_count,
            wait_for_ap_regeneration: self.wait_for_ap_regeneration,
            should_limit_runs: self.should_limit_runs,
            limit_runs: self.limit_runs,
            should_limit_mats: self.should_limit_mats,
            limit_mats: self.limit_mats,
            should_limit_ces: self.should_limit_ces,
            limit_ces: self.limit_ces,
            navigate_quest: self.navigate_quest,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StopTriggerReason {
    pub kind: String,
    pub detail: String,
    #[serde(with = "super::rfc3339")]
    pub triggered_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveBatchPolicy {
    pub batch_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub campaign_id: Option<String>,
    pub instance_id: String,
    pub preset_id: String,
    pub content_hash: String,
    pub refill_priority_queue: Vec<RefillResource>,
    pub stop_conditions: CompositeStopConditions,
    pub baseline_total_runs: u64,
    #[serde(default)]
    pub baseline_material_drops: BTreeMap<String, u64>,
    #[serde(default)]
    pub baseline_bond_deltas: BTreeMap<String, i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub triggered_reason: Option<StopTriggerReason>,
    #[serde(with = "super::rfc3339")]
    pub started_at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
pub struct ValidatedBatchLaunchPlan {
    pub policy: ActiveBatchPolicy,
    pub live_battle_entry: Value,
    pub effective_allowed_resources: Vec<RefillResource>,
    pub effective_max_refills: u32,
    pub sq_allowed: bool,
    pub launcher_options: BattleLauncherOptions,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BatchLaunchError {
    InvalidRequest(String),
    LibraryUnavailable(String),
    PresetNotFound(String),
    Budget(BudgetError),
}

impl BatchLaunchError {
    pub fn http_status(&self) -> u16 {
        match self {
            BatchLaunchError::InvalidRequest(_) => 422,
            BatchLaunchError::LibraryUnavailable(_) => 503,
            BatchLaunchError::PresetNotFound(_) => 404,
            BatchLaunchError::Budget(err) => match err {
                BudgetError::SqPolicyLocalUiOnly
                | BudgetError::SqPermanentlyForbidden
                | BudgetError::BudgetExpansionForbidden { .. }
                | BudgetError::ResourceNotPreAuthorized { .. }
                | BudgetError::ExternalDraftCannotBePreVerified => 403,
                BudgetError::PreVerifiedPlanNotFound(_) => 404,
                BudgetError::PreVerifiedPlanTampered { .. }
                | BudgetError::PreVerifiedPlanScopeMismatch { .. } => 409,
                _ => 409,
            },
        }
    }

    pub fn code(&self) -> &'static str {
        match self {
            BatchLaunchError::InvalidRequest(_) => "INVALID_BATCH_REQUEST",
            BatchLaunchError::LibraryUnavailable(_) => "BATTLE_LIBRARY_UNAVAILABLE",
            BatchLaunchError::PresetNotFound(_) => "PRESET_NOT_FOUND",
            BatchLaunchError::Budget(err) => err.code(),
        }
    }
}

impl std::fmt::Display for BatchLaunchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for BatchLaunchError {}

fn extract_entry_from_collection(collection: &Value, preset_id: &str) -> Option<Value> {
    if let Some(entries) = collection.as_array() {
        for item in entries {
            let matches_id = item.get("id").and_then(Value::as_str) == Some(preset_id)
                || item.get("uuid").and_then(Value::as_str) == Some(preset_id);
            if matches_id {
                return Some(item.get("data").cloned().unwrap_or_else(|| item.clone()));
            }
        }
    } else if let Some(map) = collection.as_object() {
        if let Some(entry) = map.get(preset_id) {
            return Some(entry.get("data").cloned().unwrap_or_else(|| entry.clone()));
        }
    }
    None
}

fn canonical_region_alias(raw: &str) -> String {
    let trimmed = raw.trim();
    let without_bfgo = trimmed
        .strip_suffix(" BFGO")
        .or_else(|| trimmed.strip_suffix(" bfgo"))
        .or_else(|| trimmed.strip_suffix(" Bfgo"))
        .unwrap_or(trimmed)
        .trim();
    match without_bfgo.to_ascii_uppercase().as_str() {
        "EN" | "NA" | "US" => "NA".to_string(),
        "CN" | "ZH" => "CN".to_string(),
        "JP" => "JP".to_string(),
        "TW" => "TW".to_string(),
        "KR" => "KR".to_string(),
        other => other.to_string(),
    }
}

fn regions_compatible(requested_region: &str, entry_server: &str) -> bool {
    canonical_region_alias(requested_region) == canonical_region_alias(entry_server)
}

/// Reads `<storage_root>/data/fgaa/battle-library.json` fresh from disk (fixing Issue #24)
/// and extracts the entry matching `preset_id`.
///
/// Matches the real MXU v1 disk schema `{ "version": 1, "entries": [ { "id": "...", "data": { ... } } ] }`
/// as well as flat entries, object maps, and legacy `configs`/`items` containers.
pub fn read_fresh_battle_library_entry(
    storage_root: &Path,
    preset_id: &str,
) -> Result<Value, BatchLaunchError> {
    let trimmed = preset_id.trim();
    if trimmed.is_empty() || trimmed.len() > 80 {
        return Err(BatchLaunchError::InvalidRequest(
            "presetId must be 1..=80 characters".into(),
        ));
    }
    let path = storage_root
        .join("data")
        .join("fgaa")
        .join("battle-library.json");
    let meta = fs::metadata(&path).map_err(|e| {
        BatchLaunchError::LibraryUnavailable(format!("battle-library.json unavailable: {e}"))
    })?;
    if meta.len() as usize > MAX_BATTLE_LIBRARY_BYTES {
        return Err(BatchLaunchError::LibraryUnavailable(
            "battle-library.json exceeds maximum size".into(),
        ));
    }
    let raw = fs::read_to_string(&path).map_err(|e| {
        BatchLaunchError::LibraryUnavailable(format!("Failed reading battle-library.json: {e}"))
    })?;
    let doc: Value = serde_json::from_str(&raw).map_err(|e| {
        BatchLaunchError::LibraryUnavailable(format!("Invalid battle-library.json: {e}"))
    })?;

    for container_key in ["entries", "configs", "items"] {
        if let Some(collection) = doc.get(container_key) {
            if let Some(found) = extract_entry_from_collection(collection, trimmed) {
                return Ok(found);
            }
        }
    }
    Err(BatchLaunchError::PresetNotFound(format!(
        "Preset '{trimmed}' not found in live battle-library.json"
    )))
}

/// Validates a declarative batch launch request against:
/// 1. Local-UI-only SQ switch (`SqRefillPolicy.allow_sq_refill`),
/// 2. Fresh disk `battle-library.json` entry (unknown/draft-only presets fail closed with 404
///    `PRESET_NOT_FOUND`),
/// 3. If explicitly pinned in `PreVerifiedPlanRegistry`: strict SHA-256 tamper & scope & cap check;
///    otherwise: implicit authorization for user-owned local `battle-library.json` entries (external
///    Agents can never write to `battle-library.json`, only `agent-drafts/`).
#[allow(clippy::too_many_arguments)]
pub fn validate_declarative_batch(
    storage_root: &Path,
    instance_id: &str,
    req: &DeclarativeBatchRequest,
    pre_verified: &PreVerifiedPlanRegistry,
    sq_policy: SqRefillPolicy,
    sq_consumed_in_campaign: u64,
    known_sq_balance: Option<u32>,
    baseline_ledger: &CampaignLedger,
) -> Result<ValidatedBatchLaunchPlan, BatchLaunchError> {
    let _ = (sq_consumed_in_campaign, known_sq_balance);
    if req.preset_id.trim().is_empty() {
        return Err(BatchLaunchError::InvalidRequest("presetId is required".into()));
    }

    // Load persisted per-preset BattleLauncherOptions and merge explicit request fields
    // (also honoring legacy refillPriorityQueue / resourceLimits.maxRefills / stopConditions.maxRuns
    // when the corresponding new 10-param fields are omitted).
    let mut launcher_options = load_preset_options(storage_root, &req.preset_id)
        .unwrap_or_default();
    let had_persisted_refill_resource = launcher_options.refill_resource != "none";
    launcher_options.apply_patch(&req.launcher_options_patch());

    if req.refill_resource.is_none() {
        if let Some(&first_res) = req.refill_priority_queue.first() {
            launcher_options.refill_resource =
                BattleLauncherOptions::resource_wire_name(first_res).to_string();
        }
    }
    if req.refill_count.is_none() {
        if let Some(max_refills) = req.resource_limits.as_ref().and_then(|l| l.max_refills) {
            launcher_options.refill_count = max_refills.min(999);
        }
    }
    if req.should_limit_runs.is_none() && req.limit_runs.is_none() {
        if let Some(max_runs) = req.stop_conditions.max_runs {
            launcher_options.should_limit_runs = true;
            launcher_options.limit_runs = max_runs.clamp(1, 999) as u32;
        }
    }
    launcher_options.refill_resource = normalize_refill_resource(&launcher_options.refill_resource);
    launcher_options
        .validate()
        .map_err(BatchLaunchError::InvalidRequest)?;

    let requests_sq = launcher_options.is_sq_refill()
        || req.refill_priority_queue.iter().any(|r| r.is_sq())
        || req
            .resource_limits
            .as_ref()
            .and_then(|l| l.allow_sq)
            .unwrap_or(false);

    // 1. Single local-UI-only SQ rule: once `allow_sq_refill == true`, SQ is 100% unrestricted.
    if requests_sq && !sq_policy.allow_sq_refill {
        return Err(BatchLaunchError::Budget(BudgetError::SqPolicyLocalUiOnly));
    }

    // 2. Fresh disk read of `battle-library.json` (fixes #24; unknown / draft-only presets fail closed).
    let live_entry = read_fresh_battle_library_entry(storage_root, &req.preset_id)?;

    let (resolved_preset_id, content_hash, allowed_non_sq_resources, plan_max) =
        if pre_verified.contains(&req.preset_id) {
            if req.profile_id.trim().is_empty() || req.region.trim().is_empty() {
                return Err(BatchLaunchError::InvalidRequest(
                    "profileId and region are required for pinned pre-verified plans".into(),
                ));
            }
            let engine_compat = req
                .engine_compatibility
                .as_deref()
                .unwrap_or("fgaa-v1");
            let verified = pre_verified
                .verify_eligibility_with_sq_policy(
                    &req.preset_id,
                    &live_entry,
                    &req.profile_id,
                    &req.region,
                    engine_compat,
                    sq_policy,
                )
                .map_err(BatchLaunchError::Budget)?;
            (
                verified.preset_id.clone(),
                verified.content_hash.clone(),
                verified.resource_policy.allowed_resources.clone(),
                verified.resource_policy.max_refills,
            )
        } else {
            // User-owned local `battle-library.json` preset (external Agents can NEVER write to
            // `battle-library.json`, only isolated `agent-drafts/`): implicitly pre-authorized
            // for non-SQ apple refills while preserving strict region & SQ hard-lock enforcement.
            let _effective_profile = if req.profile_id.trim().is_empty() {
                "default"
            } else {
                req.profile_id.trim()
            };
            let entry_server = live_entry
                .get("battle_config_server")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if !req.region.trim().is_empty() {
                if let Some(server) = entry_server {
                    if !regions_compatible(req.region.trim(), server) {
                        return Err(BatchLaunchError::Budget(
                            BudgetError::PreVerifiedPlanScopeMismatch {
                                preset_id: req.preset_id.clone(),
                                reason: format!(
                                    "requested region '{}' is incompatible with battle_config_server '{}'",
                                    req.region.trim(),
                                    server
                                ),
                            },
                        ));
                    }
                }
            }
            let _effective_region = if !req.region.trim().is_empty() {
                req.region.trim()
            } else {
                entry_server.unwrap_or("CN")
            };
            (
                req.preset_id.trim().to_string(),
                canonical_json_sha256_hex(&live_entry),
                vec![
                    RefillResource::Copper,
                    RefillResource::Bronze,
                    RefillResource::Silver,
                    RefillResource::Gold,
                ],
                LOCAL_LIBRARY_DEFAULT_MAX_REFILLS,
            )
        };

    // 3. Reconcile refill priority queue, 10-param launcher options & refill ceiling (strictly non-expanding).
    let requested_cap_override = req
        .refill_count
        .or_else(|| req.resource_limits.as_ref().and_then(|l| l.max_refills))
        .or_else(|| {
            if launcher_options.refill_count > 0 || launcher_options.refill_resource == "none" && req.refill_resource.is_some() {
                Some(launcher_options.refill_count)
            } else {
                None
            }
        });
    let effective_max_refills = match requested_cap_override {
        Some(requested) if requested > plan_max => {
            return Err(BatchLaunchError::Budget(
                BudgetError::BudgetExpansionForbidden {
                    requested,
                    original_cap: plan_max,
                },
            ));
        }
        Some(requested) => requested,
        None => plan_max,
    };

    let mut effective_resources = Vec::new();
    let explicit_launcher_res = launcher_options.refill_resource_enum();
    let source_queue: Vec<RefillResource> = if !req.refill_priority_queue.is_empty() {
        let mut q = req.refill_priority_queue.clone();
        if let Some(lr) = explicit_launcher_res {
            if !q.contains(&lr) {
                q.insert(0, lr);
            }
        }
        q
    } else if req.refill_resource.is_some() || had_persisted_refill_resource {
        explicit_launcher_res.into_iter().collect()
    } else {
        allowed_non_sq_resources.clone()
    };

    for &res in &source_queue {
        if res.is_sq() {
            if !sq_policy.is_unlocked() {
                return Err(BatchLaunchError::Budget(BudgetError::SqPolicyLocalUiOnly));
            }
            if !effective_resources.contains(&res) {
                effective_resources.push(res);
            }
        } else {
            if !allowed_non_sq_resources.contains(&res) {
                return Err(BatchLaunchError::Budget(
                    BudgetError::ResourceNotPreAuthorized { resource: res },
                ));
            }
            if !effective_resources.contains(&res) {
                effective_resources.push(res);
            }
        }
    }

    let campaign_id = req
        .campaign_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| super::snapshot::sanitize_untrusted_text(s, 80))
        .filter(|s| !s.is_empty());

    let policy = ActiveBatchPolicy {
        batch_id: format!("batch-{}", Uuid::new_v4().simple()),
        campaign_id,
        instance_id: instance_id.to_string(),
        preset_id: resolved_preset_id,
        content_hash,
        refill_priority_queue: effective_resources.clone(),
        stop_conditions: req.stop_conditions.clone(),
        baseline_total_runs: baseline_ledger.total_runs,
        baseline_material_drops: baseline_ledger.material_drops.clone(),
        baseline_bond_deltas: baseline_ledger.bond_deltas.clone(),
        triggered_reason: None,
        started_at: Utc::now(),
    };

    Ok(ValidatedBatchLaunchPlan {
        policy,
        live_battle_entry: live_entry,
        effective_allowed_resources: effective_resources,
        effective_max_refills,
        sq_allowed: requests_sq && sq_policy.is_unlocked(),
        launcher_options,
    })
}

/// Evaluates composite stop conditions (`maxRuns`, `bondTarget`, `materialTarget`, `deadline`,
/// `raidHpThreshold`). Returns the first triggered reason so the host can issue graceful
/// `finish_current_battle` + `stop_queue_after_battle` (T37).
pub fn evaluate_stop_conditions(
    policy: &ActiveBatchPolicy,
    snapshot: &RunSnapshot,
    ledger: &CampaignLedger,
    current_raid_hp: Option<u64>,
    now: DateTime<Utc>,
) -> Option<StopTriggerReason> {
    if let Some(ref already) = policy.triggered_reason {
        return Some(already.clone());
    }
    let cond = &policy.stop_conditions;

    // 1. maxRuns (either current run's reported completedRuns or ledger delta since batch start).
    if let Some(max_runs) = cond.max_runs {
        let snap_runs = snapshot.completed_runs.value.unwrap_or(0);
        let ledger_delta = ledger
            .total_runs
            .saturating_sub(policy.baseline_total_runs);
        let effective_runs = snap_runs.max(ledger_delta);
        if effective_runs >= max_runs {
            return Some(StopTriggerReason {
                kind: "max_runs".into(),
                detail: format!("Completed {effective_runs} / {max_runs} target runs"),
                triggered_at: now,
            });
        }
    }

    // 2. bondTarget (specific servant key or total bond level-ups across batch).
    if let Some(ref bond_target) = cond.bond_target {
        let gained = if let Some(ref key) = bond_target.servant_key {
            let current = ledger.bond_deltas.get(key).copied().unwrap_or(0);
            let base = policy.baseline_bond_deltas.get(key).copied().unwrap_or(0);
            current.saturating_sub(base)
        } else {
            let current_sum: i64 = ledger.bond_deltas.values().copied().sum();
            let base_sum: i64 = policy.baseline_bond_deltas.values().copied().sum();
            current_sum.saturating_sub(base_sum)
        };
        if gained >= bond_target.target_bond_delta {
            return Some(StopTriggerReason {
                kind: "bond_target".into(),
                detail: format!(
                    "Bond target reached: gained {gained} >= {}",
                    bond_target.target_bond_delta
                ),
                triggered_at: now,
            });
        }
    }

    // 3. materialTarget (cumulative drops since batch start).
    if let Some(ref mat_target) = cond.material_target {
        let current = ledger
            .material_drops
            .get(&mat_target.material_key)
            .copied()
            .unwrap_or(0);
        let base = policy
            .baseline_material_drops
            .get(&mat_target.material_key)
            .copied()
            .unwrap_or(0);
        let farmed = current.saturating_sub(base);
        if farmed >= mat_target.target_count {
            return Some(StopTriggerReason {
                kind: "material_target".into(),
                detail: format!(
                    "Material '{}' target reached: {farmed} / {}",
                    mat_target.material_key, mat_target.target_count
                ),
                triggered_at: now,
            });
        }
    }

    // 4. deadline (wall-clock UTC cutoff).
    if let Some(deadline) = cond.deadline {
        if now >= deadline {
            return Some(StopTriggerReason {
                kind: "deadline".into(),
                detail: format!("Batch deadline {} reached", deadline.to_rfc3339()),
                triggered_at: now,
            });
        }
    }

    // 5. raidHpThreshold (raid boss remaining HP at or below threshold).
    if let (Some(threshold), Some(remaining_hp)) = (cond.raid_hp_threshold, current_raid_hp) {
        if remaining_hp <= threshold {
            return Some(StopTriggerReason {
                kind: "raid_hp_threshold".into(),
                detail: format!("Raid HP {remaining_hp} <= threshold {threshold}"),
                triggered_at: now,
            });
        }
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_console::budget::{
        PlanVerifierOrigin, PreVerifiedPlanRecord, PreVerifiedResourcePolicy,
    };
    use serde_json::json;
    use tempfile::TempDir;

    fn write_real_v1_battle_library(root: &Path, entries: Value) {
        let dir = root.join("data").join("fgaa");
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("battle-library.json"),
            json!({
                "version": 1,
                "entries": entries
            })
            .to_string(),
        )
        .unwrap();
    }

    #[test]
    fn local_battle_library_preset_authorizes_without_pre_verified_registry_and_omitted_profile_region() {
        let dir = TempDir::new().unwrap();
        let fga_data = json!({
            "autoskill_name": "90++ 3T Castoria",
            "autoskill_cmd": "a1,b2,#,c3",
            "battle_config_server": "Cn",
            "card_priority": "WB,WA,WQ"
        });
        write_real_v1_battle_library(
            dir.path(),
            json!([{
                "id": "local-preset-uuid-01",
                "data": fga_data
            }]),
        );

        let req: DeclarativeBatchRequest = serde_json::from_value(json!({
            "presetId": "local-preset-uuid-01",
            "resourceLimits": { "maxRefills": 12 },
            "stopConditions": { "maxRuns": 5 }
        }))
        .expect("profileId and region must be optional");
        assert!(req.profile_id.is_empty());
        assert!(req.region.is_empty());

        let empty_registry = PreVerifiedPlanRegistry::new();
        let ledger = CampaignLedger::new(None);
        let plan = validate_declarative_batch(
            dir.path(),
            "inst_real_12345",
            &req,
            &empty_registry,
            SqRefillPolicy::default(),
            0,
            None,
            &ledger,
        )
        .expect("local battle-library.json preset must pass without manual PreVerifiedPlanRegistry");

        assert_eq!(plan.policy.preset_id, "local-preset-uuid-01");
        assert_eq!(plan.policy.content_hash, canonical_json_sha256_hex(&fga_data));
        assert_eq!(plan.effective_max_refills, 12);
        assert_eq!(
            plan.effective_allowed_resources,
            vec![
                RefillResource::Copper,
                RefillResource::Bronze,
                RefillResource::Silver,
                RefillResource::Gold,
            ]
        );
        assert!(!plan.sq_allowed);

        // Compatible case-insensitive region alias (`CN` vs `Cn`, `NA` vs `En BFGO`) passes.
        let mut req_cn = req.clone();
        req_cn.region = "CN".into();
        assert!(validate_declarative_batch(
            dir.path(),
            "inst_real_12345",
            &req_cn,
            &empty_registry,
            SqRefillPolicy::default(),
            0,
            None,
            &ledger,
        )
        .is_ok());

        // Incompatible explicit region (`JP` vs `Cn`) fails closed with scope mismatch.
        let mut req_mismatch = req;
        req_mismatch.region = "JP".into();
        let err = validate_declarative_batch(
            dir.path(),
            "inst_real_12345",
            &req_mismatch,
            &empty_registry,
            SqRefillPolicy::default(),
            0,
            None,
            &ledger,
        )
        .unwrap_err();
        assert_eq!(err.code(), "PRE_VERIFIED_PLAN_SCOPE_MISMATCH");
        assert_eq!(err.http_status(), 409);
    }

    #[test]
    fn unknown_or_draft_only_preset_still_fails_closed_with_404_preset_not_found() {
        let dir = TempDir::new().unwrap();
        write_real_v1_battle_library(
            dir.path(),
            json!([{
                "id": "only-local-preset",
                "data": { "autoskill_cmd": "a1", "battle_config_server": "Cn" }
            }]),
        );
        // Simulate an external draft file that was never promoted into battle-library.json.
        let drafts_dir = dir.path().join("data").join("fgaa").join("agent-drafts");
        fs::create_dir_all(&drafts_dir).unwrap();
        fs::write(
            drafts_dir.join("draft-unpromoted.json"),
            json!({ "draftId": "draft-unpromoted", "title": "Draft" }).to_string(),
        )
        .unwrap();

        let req: DeclarativeBatchRequest = serde_json::from_value(json!({
            "presetId": "draft-unpromoted"
        }))
        .unwrap();
        let err = validate_declarative_batch(
            dir.path(),
            "inst-1",
            &req,
            &PreVerifiedPlanRegistry::new(),
            SqRefillPolicy::default(),
            0,
            None,
            &CampaignLedger::new(None),
        )
        .unwrap_err();
        assert_eq!(err.http_status(), 404);
        assert_eq!(err.code(), "PRESET_NOT_FOUND");
    }

    #[test]
    fn local_library_preset_enforces_only_local_ui_sq_switch_without_cap_or_floor() {
        let dir = TempDir::new().unwrap();
        write_real_v1_battle_library(
            dir.path(),
            json!([{
                "id": "local-sq-test",
                "data": { "autoskill_cmd": "a1", "battle_config_server": "En BFGO" }
            }]),
        );
        let req: DeclarativeBatchRequest = serde_json::from_value(json!({
            "presetId": "local-sq-test",
            "region": "NA",
            "refillResource": "SQ",
            "refillCount": 5
        }))
        .unwrap();
        let empty_reg = PreVerifiedPlanRegistry::new();
        let ledger = CampaignLedger::new(None);

        // 1. Local SQ switch OFF -> 403 SQ_POLICY_LOCAL_UI_ONLY.
        let err_off = validate_declarative_batch(
            dir.path(),
            "inst-1",
            &req,
            &empty_reg,
            SqRefillPolicy::default(),
            0,
            Some(500),
            &ledger,
        )
        .unwrap_err();
        assert_eq!(err_off.http_status(), 403);
        assert_eq!(err_off.code(), "SQ_POLICY_LOCAL_UI_ONLY");

        // 2. Local SQ switch ON -> unrestricted even when known_sq_balance is None and consumed is high!
        let sq_unlocked = SqRefillPolicy {
            allow_sq_refill: true,
        };
        let ok_plan = validate_declarative_batch(
            dir.path(),
            "inst-1",
            &req,
            &empty_reg,
            sq_unlocked,
            999,
            None,
            &ledger,
        )
        .expect("SQ refill must succeed with unknown balance once allow_sq_refill == true");
        assert!(ok_plan.sq_allowed);
    }

    #[test]
    fn pinned_pre_verified_plan_still_rejects_tamper_and_cap_expansion() {
        let dir = TempDir::new().unwrap();
        let original = json!({
            "autoskill_cmd": "a1,b2",
            "battle_config_server": "Jp"
        });
        write_real_v1_battle_library(
            dir.path(),
            json!([{ "id": "pinned-plan", "data": original }]),
        );

        let mut reg = PreVerifiedPlanRegistry::new();
        reg.register(PreVerifiedPlanRecord {
            preset_id: "pinned-plan".into(),
            content_hash: canonical_json_sha256_hex(&original),
            schema_version: 1,
            engine_compatibility: "fgaa-v1".into(),
            profile_id: "p1".into(),
            region: "JP".into(),
            quest_identity: "q1".into(),
            formation_fingerprint: "fp1".into(),
            resource_policy: PreVerifiedResourcePolicy {
                allowed_resources: vec![RefillResource::Gold],
                max_refills: 5,
            },
            verified_at: Utc::now(),
            verified_by: PlanVerifierOrigin::LocalTrustedUi,
        })
        .unwrap();

        // Cap expansion rejected with 403 BUDGET_EXPANSION_FORBIDDEN.
        let expand_req: DeclarativeBatchRequest = serde_json::from_value(json!({
            "presetId": "pinned-plan",
            "profileId": "p1",
            "region": "JP",
            "resourceLimits": { "maxRefills": 6 }
        }))
        .unwrap();
        let expand_err = validate_declarative_batch(
            dir.path(),
            "inst-1",
            &expand_req,
            &reg,
            SqRefillPolicy::default(),
            0,
            None,
            &CampaignLedger::new(None),
        )
        .unwrap_err();
        assert_eq!(expand_err.http_status(), 403);
        assert_eq!(expand_err.code(), "BUDGET_EXPANSION_FORBIDDEN");

        // Tamper on disk rejected with 409 PRE_VERIFIED_PLAN_TAMPERED.
        write_real_v1_battle_library(
            dir.path(),
            json!([{
                "id": "pinned-plan",
                "data": { "autoskill_cmd": "e3", "battle_config_server": "Jp" }
            }]),
        );
        let ok_cap_req: DeclarativeBatchRequest = serde_json::from_value(json!({
            "presetId": "pinned-plan",
            "profileId": "p1",
            "region": "JP",
            "resourceLimits": { "maxRefills": 3 }
        }))
        .unwrap();
        let tamper_err = validate_declarative_batch(
            dir.path(),
            "inst-1",
            &ok_cap_req,
            &reg,
            SqRefillPolicy::default(),
            0,
            None,
            &CampaignLedger::new(None),
        )
        .unwrap_err();
        assert_eq!(tamper_err.http_status(), 409);
        assert_eq!(tamper_err.code(), "PRE_VERIFIED_PLAN_TAMPERED");
    }
}
