//! Executor-level non-expandable `TaskResourceBudget` (hard-excluding Saint Quartz) and
//! immutable `PreVerifiedPlanRegistry` shared across P4-5 and P4-7.
//!
//! Security invariants (Section 5.2 / T08 / T09):
//! 1. `RefillResource::Sq` is unconditionally stripped and rejected at the host/executor layer
//!    for all externally managed runs.
//! 2. Consumed refill count is strictly monotonic and NEVER resets across disconnect/reconnect,
//!    session re-issuance, or pre-verified plan switches.
//! 3. External agents may only toggle or tighten pre-authorized non-SQ apple caps within the
//!    original task budget — NEVER expand `original_cap` or add new refill resources.
//! 4. Pre-verified plan eligibility is bound to an immutable SHA-256 `contentHash` plus
//!    `(profileId, region, engineCompatibility)`; any mutation to `battle-library.json`
//!    immediately invalidates eligibility.

use std::collections::{BTreeMap, HashMap, HashSet};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::store::SqRefillPolicy;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub enum RefillResource {
    Copper,
    Bronze,
    Silver,
    Gold,
    #[serde(alias = "SQ", alias = "sq", alias = "SaintQuartz")]
    Sq,
}

impl RefillResource {
    pub fn is_sq(self) -> bool {
        matches!(self, RefillResource::Sq)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BudgetError {
    SqPermanentlyForbidden,
    SqPolicyLocalUiOnly,
    BudgetExpansionForbidden {
        requested: u32,
        original_cap: u32,
    },
    ResourceNotPreAuthorized {
        resource: RefillResource,
    },
    RefillDisabled,
    BudgetExhausted {
        consumed: u32,
        in_flight: u32,
        effective_cap: u32,
    },
    UnknownRefillOutcomePaused,
    UnknownReservation(String),
    PreVerifiedPlanNotFound(String),
    PreVerifiedPlanTampered {
        preset_id: String,
        expected_hash: String,
        actual_hash: String,
    },
    PreVerifiedPlanScopeMismatch {
        preset_id: String,
        reason: String,
    },
    ExternalDraftCannotBePreVerified,
}

impl BudgetError {
    pub fn code(&self) -> &'static str {
        match self {
            BudgetError::SqPermanentlyForbidden => "SQ_PERMANENTLY_FORBIDDEN",
            BudgetError::SqPolicyLocalUiOnly => "SQ_POLICY_LOCAL_UI_ONLY",
            BudgetError::BudgetExpansionForbidden { .. } => "BUDGET_EXPANSION_FORBIDDEN",
            BudgetError::ResourceNotPreAuthorized { .. } => "RESOURCE_NOT_PRE_AUTHORIZED",
            BudgetError::RefillDisabled => "REFILL_DISABLED",
            BudgetError::BudgetExhausted { .. } => "BUDGET_EXHAUSTED",
            BudgetError::UnknownRefillOutcomePaused => "UNKNOWN_REFILL_OUTCOME_PAUSED",
            BudgetError::UnknownReservation(_) => "UNKNOWN_RESERVATION",
            BudgetError::PreVerifiedPlanNotFound(_) => "PRE_VERIFIED_PLAN_NOT_FOUND",
            BudgetError::PreVerifiedPlanTampered { .. } => "PRE_VERIFIED_PLAN_TAMPERED",
            BudgetError::PreVerifiedPlanScopeMismatch { .. } => "PRE_VERIFIED_PLAN_SCOPE_MISMATCH",
            BudgetError::ExternalDraftCannotBePreVerified => "EXTERNAL_DRAFT_CANNOT_BE_PREVERIFIED",
        }
    }
}

/// Validates that an external Agent request NEVER enables or modifies the local-UI-only SQ switch (T39).
pub fn validate_external_sq_update(
    current: SqRefillPolicy,
    requested_allow_sq: Option<bool>,
) -> Result<(), BudgetError> {
    if requested_allow_sq.is_some() {
        let _ = current;
        return Err(BudgetError::SqPolicyLocalUiOnly);
    }
    Ok(())
}

impl std::fmt::Display for BudgetError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for BudgetError {}

/// Immutable snapshot of a task's resource budget for status reporting and audit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskResourceBudgetSnapshot {
    pub task_id: String,
    pub run_id: String,
    pub externally_managed: bool,
    pub sq_hard_forbidden: bool,
    pub sq_policy: SqRefillPolicy,
    pub sq_consumed_in_campaign: u32,
    pub known_sq_balance: Option<u32>,
    pub original_allowed_resources: Vec<RefillResource>,
    pub active_allowed_resources: Vec<RefillResource>,
    pub original_cap: u32,
    pub active_cap: u32,
    pub p45_approved_extra: u32,
    pub consumed: u32,
    pub in_flight_reserved: u32,
    pub remaining_for_external: u32,
    pub refill_enabled: bool,
    pub unknown_refill_paused: bool,
    pub last_config_revision: u64,
}

/// Monotonic, non-expandable task-level resource budget enforced at host/executor layer.
#[derive(Debug, Clone)]
pub struct TaskResourceBudget {
    task_id: String,
    run_id: String,
    externally_managed: bool,
    sq_policy: SqRefillPolicy,
    sq_consumed_in_campaign: u32,
    known_sq_balance: Option<u32>,
    original_allowed_resources: Vec<RefillResource>,
    active_allowed_resources: Vec<RefillResource>,
    original_cap: u32,
    active_cap: u32,
    p45_approved_extra: u32,
    consumed: u32,
    in_flight_reservations: HashSet<String>,
    in_flight_sq_reservations: HashSet<String>,
    refill_enabled: bool,
    unknown_refill_paused: bool,
    last_config_revision: u64,
}

impl TaskResourceBudget {
    /// Creates a task-level budget locked by the local user at run start.
    /// Defaults to hard-forbidding SQ (`SqRefillPolicy::default()`).
    pub fn new_for_task(
        task_id: impl Into<String>,
        run_id: impl Into<String>,
        externally_managed: bool,
        allowed_resources: Vec<RefillResource>,
        original_cap: u32,
        refill_enabled: bool,
    ) -> Self {
        Self::new_for_task_with_sq_policy(
            task_id,
            run_id,
            externally_managed,
            allowed_resources,
            original_cap,
            refill_enabled,
            SqRefillPolicy::default(),
            0,
            None,
        )
    }

    /// Creates a task-level budget bound to an explicit local-UI-only `SqRefillPolicy` (T39).
    /// When `sq_policy.is_unlocked()` is false on an externally managed run, `RefillResource::Sq`
    /// is unconditionally stripped.
    #[allow(clippy::too_many_arguments)]
    pub fn new_for_task_with_sq_policy(
        task_id: impl Into<String>,
        run_id: impl Into<String>,
        externally_managed: bool,
        allowed_resources: Vec<RefillResource>,
        original_cap: u32,
        refill_enabled: bool,
        sq_policy: SqRefillPolicy,
        sq_consumed_in_campaign: u32,
        known_sq_balance: Option<u32>,
    ) -> Self {
        let sq_allowed = !externally_managed || sq_policy.is_unlocked();
        let mut filtered: Vec<RefillResource> = allowed_resources
            .into_iter()
            .filter(|r| sq_allowed || !r.is_sq())
            .collect();
        filtered.sort();
        filtered.dedup();
        Self {
            task_id: task_id.into(),
            run_id: run_id.into(),
            externally_managed,
            sq_policy,
            sq_consumed_in_campaign,
            known_sq_balance,
            active_allowed_resources: filtered.clone(),
            original_allowed_resources: filtered,
            original_cap,
            active_cap: original_cap,
            p45_approved_extra: 0,
            consumed: 0,
            in_flight_reservations: HashSet::new(),
            in_flight_sq_reservations: HashSet::new(),
            refill_enabled: refill_enabled && original_cap > 0,
            unknown_refill_paused: false,
            last_config_revision: 0,
        }
    }

    /// Local-UI-only update of SQ dual-hard-lock policy on an active budget.
    pub fn apply_local_sq_policy(&mut self, next: SqRefillPolicy) {
        self.sq_policy = next;
        if self.externally_managed && !next.is_unlocked() {
            self.active_allowed_resources.retain(|r| !r.is_sq());
            self.original_allowed_resources.retain(|r| !r.is_sq());
        }
    }

    pub fn update_known_sq_balance(&mut self, balance: Option<u32>) {
        self.known_sq_balance = balance;
    }

    pub fn sync_campaign_sq_consumed(&mut self, consumed: u32) {
        if consumed > self.sq_consumed_in_campaign {
            self.sq_consumed_in_campaign = consumed;
        }
    }

    pub fn sq_policy(&self) -> SqRefillPolicy {
        self.sq_policy
    }

    /// Returns the single configured refill resource when unambiguous (used as fallback if an
    /// engine event omits explicit `lastRefillResource`/`refillsByResource`).
    pub fn single_configured_resource(&self) -> Option<RefillResource> {
        if self.active_allowed_resources.len() == 1 {
            Some(self.active_allowed_resources[0])
        } else if self.original_allowed_resources.len() == 1 {
            Some(self.original_allowed_resources[0])
        } else {
            None
        }
    }

    /// Records an observed positive refill delta reported by live engine events (`resourceConsumption`,
    /// `BetweenRuns`, `finished.details.battle`) so `budget.consumed` and `sq_consumed_in_campaign`
    /// stay accurate in real time (RC-07).
    pub fn record_observed_refill(&mut self, resource: Option<RefillResource>, delta: u32) {
        if delta == 0 {
            return;
        }
        self.consumed = self.consumed.saturating_add(delta);
        if resource == Some(RefillResource::Sq) {
            self.sq_consumed_in_campaign = self.sq_consumed_in_campaign.saturating_add(delta);
            if let Some(ref mut bal) = self.known_sq_balance {
                *bal = bal.saturating_sub(delta);
            }
        }
    }

    /// Total effective cap including any explicit human P4-5 approved extra quota.
    pub fn effective_cap(&self) -> u32 {
        self.active_cap.saturating_add(self.p45_approved_extra)
    }

    pub fn consumed(&self) -> u32 {
        self.consumed
    }

    pub fn in_flight_reserved(&self) -> u32 {
        self.in_flight_reservations.len() as u32
    }

    pub fn remaining(&self) -> u32 {
        self.effective_cap()
            .saturating_sub(self.consumed.saturating_add(self.in_flight_reserved()))
    }

    pub fn is_unknown_refill_paused(&self) -> bool {
        self.unknown_refill_paused
    }

    /// Applies an external agent's refill adjustment (requires `operator` + `allow_apple_toggle`).
    /// Can ONLY disable/enable pre-authorized non-SQ apples or tighten `active_cap <= original_cap`.
    pub fn apply_external_adjustment(
        &mut self,
        requested_enabled: bool,
        requested_cap: Option<u32>,
        requested_resources: Option<&[RefillResource]>,
    ) -> Result<(), BudgetError> {
        if let Some(resources) = requested_resources {
            for &res in resources {
                if res.is_sq() {
                    return Err(BudgetError::SqPermanentlyForbidden);
                }
                if !self.original_allowed_resources.contains(&res) {
                    return Err(BudgetError::ResourceNotPreAuthorized { resource: res });
                }
            }
        }
        if let Some(cap) = requested_cap {
            if cap > self.original_cap {
                return Err(BudgetError::BudgetExpansionForbidden {
                    requested: cap,
                    original_cap: self.original_cap,
                });
            }
            self.active_cap = cap;
        }
        if let Some(resources) = requested_resources {
            let mut next = resources.to_vec();
            next.sort();
            next.dedup();
            self.active_allowed_resources = next;
        }
        self.refill_enabled = requested_enabled && self.active_cap > 0;
        Ok(())
    }

    /// Only explicit human P4-5 remote approval may grant additional non-SQ quota.
    pub fn apply_p45_human_approval(&mut self, extra_apples: u32) {
        self.p45_approved_extra = self.p45_approved_extra.saturating_add(extra_apples);
    }

    /// API-05: Online quota adjustment for an active operator-started declarative batch
    /// (`POST /batches/active/adjust`). Preserves already-authorized resources, NEVER resets
    /// `consumed`, and strictly enforces the local-UI `allowSqRefill` hard gate whenever the
    /// active batch uses Saint Quartz.
    pub fn adjust_active_batch_quota(
        &mut self,
        new_refill_cap: u32,
        sq_policy: SqRefillPolicy,
    ) -> Result<(), BudgetError> {
        self.sq_policy = sq_policy;
        let uses_sq = self.active_allowed_resources.iter().any(|r| r.is_sq())
            || self.original_allowed_resources.iter().any(|r| r.is_sq());
        if self.externally_managed && uses_sq && !sq_policy.is_unlocked() {
            return Err(BudgetError::SqPolicyLocalUiOnly);
        }
        let effective = new_refill_cap.max(self.consumed);
        self.original_cap = effective;
        self.active_cap = effective;
        self.refill_enabled = effective > 0 && !self.active_allowed_resources.is_empty();
        Ok(())
    }

    /// Executor-layer pre-spend guard. Hard-forbids SQ by default; permits SQ unrestrictedly
    /// whenever local-UI `allow_sq_refill == true` (T39).
    pub fn reserve_refill(&mut self, resource: RefillResource) -> Result<String, BudgetError> {
        if self.externally_managed && resource.is_sq() && !self.sq_policy.is_unlocked() {
            return Err(BudgetError::SqPermanentlyForbidden);
        }
        if self.unknown_refill_paused {
            return Err(BudgetError::UnknownRefillOutcomePaused);
        }
        if !self.refill_enabled {
            return Err(BudgetError::RefillDisabled);
        }
        if !self.active_allowed_resources.contains(&resource) {
            return Err(BudgetError::ResourceNotPreAuthorized { resource });
        }
        let in_flight = self.in_flight_reserved();
        let cap = self.effective_cap();
        if self.consumed.saturating_add(in_flight) >= cap {
            return Err(BudgetError::BudgetExhausted {
                consumed: self.consumed,
                in_flight,
                effective_cap: cap,
            });
        }
        let reservation_id = format!("refill-{}", Uuid::new_v4().simple());
        self.in_flight_reservations.insert(reservation_id.clone());
        if resource.is_sq() {
            self.in_flight_sq_reservations
                .insert(reservation_id.clone());
        }
        Ok(reservation_id)
    }

    /// Confirms an in-flight refill actually consumed 1 resource unit.
    pub fn confirm_refill(&mut self, reservation_id: &str) -> Result<(), BudgetError> {
        if !self.in_flight_reservations.remove(reservation_id) {
            return Err(BudgetError::UnknownReservation(reservation_id.to_string()));
        }
        self.consumed = self.consumed.saturating_add(1);
        if self.in_flight_sq_reservations.remove(reservation_id) {
            self.sq_consumed_in_campaign = self.sq_consumed_in_campaign.saturating_add(1);
            if let Some(ref mut bal) = self.known_sq_balance {
                *bal = bal.saturating_sub(1);
            }
        }
        Ok(())
    }

    /// Releases an in-flight reservation when definitely NOT spent.
    pub fn cancel_unspent_refill(&mut self, reservation_id: &str) -> Result<(), BudgetError> {
        if !self.in_flight_reservations.remove(reservation_id) {
            return Err(BudgetError::UnknownReservation(reservation_id.to_string()));
        }
        self.in_flight_sq_reservations.remove(reservation_id);
        Ok(())
    }

    /// When refill outcome cannot be confirmed (e.g. crash/timeout), conservatively keep the unit
    /// counted and force pause to prevent duplicate spending.
    pub fn mark_refill_unknown(&mut self, reservation_id: &str) -> Result<(), BudgetError> {
        if !self.in_flight_reservations.remove(reservation_id) {
            return Err(BudgetError::UnknownReservation(reservation_id.to_string()));
        }
        self.consumed = self.consumed.saturating_add(1);
        if self.in_flight_sq_reservations.remove(reservation_id) {
            self.sq_consumed_in_campaign = self.sq_consumed_in_campaign.saturating_add(1);
            self.known_sq_balance = None;
        }
        self.unknown_refill_paused = true;
        Ok(())
    }

    /// Preserves monotonic consumed count & locked cap across reconnect, re-auth, or plan switch.
    pub fn carry_over_across_transition(&mut self, new_run_config_revision: u64) {
        if new_run_config_revision > self.last_config_revision {
            self.last_config_revision = new_run_config_revision;
        }
        // Explicitly do NOT reset `consumed`, `original_cap`, or `in_flight_reservations`.
    }

    /// Local user can clear an unknown-refill protective pause after manually inspecting the game.
    pub fn local_clear_unknown_refill_pause(&mut self) {
        self.unknown_refill_paused = false;
    }

    pub fn snapshot(&self) -> TaskResourceBudgetSnapshot {
        TaskResourceBudgetSnapshot {
            task_id: self.task_id.clone(),
            run_id: self.run_id.clone(),
            externally_managed: self.externally_managed,
            sq_hard_forbidden: self.externally_managed && !self.sq_policy.is_unlocked(),
            sq_policy: self.sq_policy,
            sq_consumed_in_campaign: self.sq_consumed_in_campaign,
            known_sq_balance: self.known_sq_balance,
            original_allowed_resources: self.original_allowed_resources.clone(),
            active_allowed_resources: self.active_allowed_resources.clone(),
            original_cap: self.original_cap,
            active_cap: self.active_cap,
            p45_approved_extra: self.p45_approved_extra,
            consumed: self.consumed,
            in_flight_reserved: self.in_flight_reserved(),
            remaining_for_external: self.remaining(),
            refill_enabled: self.refill_enabled,
            unknown_refill_paused: self.unknown_refill_paused,
            last_config_revision: self.last_config_revision,
        }
    }
}

// ============================================================================
// Immutable Pre-Verified Plan Eligibility Registry (Shared w/ P4-5)
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlanVerifierOrigin {
    LocalTrustedUi,
    LocalStressVerified,
    ExternalDraft,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreVerifiedResourcePolicy {
    pub allowed_resources: Vec<RefillResource>,
    pub max_refills: u32,
}

/// Immutable pre-verified plan eligibility record (Section 5.2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreVerifiedPlanRecord {
    pub preset_id: String,
    pub content_hash: String,
    pub schema_version: u32,
    pub engine_compatibility: String,
    pub profile_id: String,
    pub region: String,
    pub quest_identity: String,
    pub formation_fingerprint: String,
    pub resource_policy: PreVerifiedResourcePolicy,
    #[serde(with = "super::rfc3339")]
    pub verified_at: DateTime<Utc>,
    pub verified_by: PlanVerifierOrigin,
}

/// Computes a deterministic canonical JSON SHA-256 hex digest (object keys sorted recursively).
pub fn canonical_json_sha256_hex(value: &serde_json::Value) -> String {
    let mut canonical = String::new();
    write_canonical_json(value, &mut canonical);
    let digest = Sha256::digest(canonical.as_bytes());
    hex_lower(&digest)
}

fn write_canonical_json(value: &serde_json::Value, out: &mut String) {
    match value {
        serde_json::Value::Null => out.push_str("null"),
        serde_json::Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        serde_json::Value::Number(n) => out.push_str(&n.to_string()),
        serde_json::Value::String(s) => {
            if let Ok(encoded) = serde_json::to_string(s) {
                out.push_str(&encoded);
            }
        }
        serde_json::Value::Array(items) => {
            out.push('[');
            for (idx, item) in items.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_canonical_json(item, out);
            }
            out.push(']');
        }
        serde_json::Value::Object(map) => {
            let sorted: BTreeMap<&String, &serde_json::Value> = map.iter().collect();
            out.push('{');
            for (idx, (k, v)) in sorted.into_iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                if let Ok(encoded_k) = serde_json::to_string(k) {
                    out.push_str(&encoded_k);
                }
                out.push(':');
                write_canonical_json(v, out);
            }
            out.push('}');
        }
    }
}

pub(crate) fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

#[derive(Debug, Default)]
pub struct PreVerifiedPlanRegistry {
    records: HashMap<String, PreVerifiedPlanRecord>,
}

impl PreVerifiedPlanRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers a pre-verified plan record signed by a local trusted flow.
    /// External drafts and SQ-bearing resource policies are unconditionally rejected.
    pub fn register(&mut self, record: PreVerifiedPlanRecord) -> Result<(), BudgetError> {
        if record.verified_by == PlanVerifierOrigin::ExternalDraft {
            return Err(BudgetError::ExternalDraftCannotBePreVerified);
        }
        if record
            .resource_policy
            .allowed_resources
            .iter()
            .any(|r| r.is_sq())
        {
            return Err(BudgetError::SqPermanentlyForbidden);
        }
        self.records.insert(record.preset_id.clone(), record);
        Ok(())
    }

    pub fn remove(&mut self, preset_id: &str) -> Option<PreVerifiedPlanRecord> {
        self.records.remove(preset_id)
    }

    pub fn contains(&self, preset_id: &str) -> bool {
        self.records.contains_key(preset_id)
    }

    pub fn list(&self) -> Vec<PreVerifiedPlanRecord> {
        self.records.values().cloned().collect()
    }

    /// Verifies that `preset_id` still matches its immutable `content_hash` in `battle-library.json`
    /// as well as `(profile_id, region, engine_compatibility)` (T09 / T18).
    pub fn verify_eligibility(
        &self,
        preset_id: &str,
        live_library_entry: &serde_json::Value,
        profile_id: &str,
        region: &str,
        engine_compatibility: &str,
    ) -> Result<&PreVerifiedPlanRecord, BudgetError> {
        self.verify_eligibility_with_sq_policy(
            preset_id,
            live_library_entry,
            profile_id,
            region,
            engine_compatibility,
            SqRefillPolicy::default(),
        )
    }

    /// Variant of `verify_eligibility` aware of the local-UI-only `SqRefillPolicy` (T39).
    pub fn verify_eligibility_with_sq_policy(
        &self,
        preset_id: &str,
        live_library_entry: &serde_json::Value,
        profile_id: &str,
        region: &str,
        engine_compatibility: &str,
        sq_policy: SqRefillPolicy,
    ) -> Result<&PreVerifiedPlanRecord, BudgetError> {
        let record = self
            .records
            .get(preset_id)
            .ok_or_else(|| BudgetError::PreVerifiedPlanNotFound(preset_id.to_string()))?;

        if record.verified_by == PlanVerifierOrigin::ExternalDraft {
            return Err(BudgetError::ExternalDraftCannotBePreVerified);
        }
        if !sq_policy.is_unlocked()
            && record
                .resource_policy
                .allowed_resources
                .iter()
                .any(|r| r.is_sq())
        {
            return Err(BudgetError::SqPermanentlyForbidden);
        }

        let actual_hash = canonical_json_sha256_hex(live_library_entry);
        if actual_hash != record.content_hash {
            return Err(BudgetError::PreVerifiedPlanTampered {
                preset_id: preset_id.to_string(),
                expected_hash: record.content_hash.clone(),
                actual_hash,
            });
        }
        if record.profile_id != profile_id || record.region != region {
            return Err(BudgetError::PreVerifiedPlanScopeMismatch {
                preset_id: preset_id.to_string(),
                reason: format!(
                    "expected ({}, {}), got ({}, {})",
                    record.profile_id, record.region, profile_id, region
                ),
            });
        }
        if record.engine_compatibility != engine_compatibility {
            return Err(BudgetError::PreVerifiedPlanScopeMismatch {
                preset_id: preset_id.to_string(),
                reason: format!(
                    "engine compatibility mismatch: expected {}, got {}",
                    record.engine_compatibility, engine_compatibility
                ),
            });
        }
        Ok(record)
    }
}
