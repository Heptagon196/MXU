//! Unified host-authoritative `RunControlArbiter` shared by Local UI, P4-5, AI-6, and P4-7.
//!
//! Enforces:
//! - 5 orthogonal version epochs (`controlEpoch`, `sceneEpoch`, `runConfigRevision`,
//!   `libraryRevision`, `connectionGeneration`) + monotonic `boundarySeq`.
//! - Strict arbitration matrix across Normal, ExternalPaused, LocalPaused, SafetyPaused,
//!   P45Approval, Ai6Recovery, LocalTakeover, Stopping, and Finished.
//! - Unconditional local takeover / emergency stop priority with instant in-memory revocation.
//! - Strict own-session resume (local/safety pause or AI-6 recovery returns 409 Conflict).
//! - Single external writer per instance, single staged patch per run, and `idempotencyKey`
//!   deduplication / conflict detection.

use std::collections::HashMap;
use std::sync::RwLock;
use std::time::Instant;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// 5 orthogonal version dimensions + monotonic between-runs boundary sequence (Section 3.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct InstanceEpochs {
    /// Bumps on control ownership switch, local takeover, authorization change, or revocation.
    pub control_epoch: u64,
    /// Bumps on semantic screen transitions (P4-5 only; NEVER invalidates between-run patches).
    pub scene_epoch: u64,
    /// Bumps when the running task's immutable config snapshot changes.
    pub run_config_revision: u64,
    /// Bumps when formal `battle-library.json` changes.
    pub library_revision: u64,
    /// Bumps on controller disconnect/reconnect or display change; invalidates stale grants.
    pub connection_generation: u64,
    /// Monotonically incremented on each confirmed between-runs commit boundary.
    pub boundary_seq: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ControlActor {
    LocalUser,
    P45Approval { approval_id: String },
    Ai6Recovery { grant_id: String },
    ExternalSession { session_id: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum ControlState {
    #[default]
    Idle,
    Normal,
    ExternalPaused {
        session_id: String,
        #[serde(with = "super::rfc3339")]
        paused_at: DateTime<Utc>,
    },
    LocalPaused {
        #[serde(with = "super::rfc3339")]
        paused_at: DateTime<Utc>,
    },
    SafetyPaused {
        reason: String,
        #[serde(with = "super::rfc3339")]
        paused_at: DateTime<Utc>,
    },
    /// Engine paused due to modal/watchdog arbitration (distinct from LocalPaused & non-modal
    /// SafetyPaused so T17 remains strictly protected while Resume/Recovery/FallbackInput work).
    ArbitrationPaused {
        reason: String,
        #[serde(with = "super::rfc3339")]
        paused_at: DateTime<Utc>,
    },
    P45Approval {
        approval_id: String,
        #[serde(with = "super::rfc3339")]
        started_at: DateTime<Utc>,
    },
    Ai6Recovery {
        grant_id: String,
        #[serde(with = "super::rfc3339")]
        started_at: DateTime<Utc>,
    },
    LocalTakeover {
        #[serde(with = "super::rfc3339")]
        taken_at: DateTime<Utc>,
    },
    Stopping {
        requested_by: ControlActor,
        #[serde(with = "super::rfc3339")]
        started_at: DateTime<Utc>,
    },
    Finished,
}

impl ControlState {
    pub fn as_str(&self) -> &'static str {
        match self {
            ControlState::Idle => "idle",
            ControlState::Normal => "normal",
            ControlState::ExternalPaused { .. } => "external_paused",
            ControlState::LocalPaused { .. } => "local_paused",
            ControlState::SafetyPaused { .. } => "safety_paused",
            ControlState::ArbitrationPaused { .. } => "arbitration_paused",
            ControlState::P45Approval { .. } => "p45_approval",
            ControlState::Ai6Recovery { .. } => "ai6_recovery",
            ControlState::LocalTakeover { .. } => "local_takeover",
            ControlState::Stopping { .. } => "stopping",
            ControlState::Finished => "finished",
        }
    }

    pub fn is_restricted_read_only(&self) -> bool {
        matches!(
            self,
            ControlState::LocalPaused { .. }
                | ControlState::SafetyPaused { .. }
                | ControlState::P45Approval { .. }
                | ControlState::Ai6Recovery { .. }
                | ControlState::Stopping { .. }
                | ControlState::Finished
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PatchLifecycleState {
    Validated,
    Staging,
    Staged,
    Applying,
    Applied,
    Rejected,
    Cancelled,
    Expired,
    Superseded,
    Failed,
    Unknown,
}

impl PatchLifecycleState {
    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            PatchLifecycleState::Applied
                | PatchLifecycleState::Rejected
                | PatchLifecycleState::Cancelled
                | PatchLifecycleState::Expired
                | PatchLifecycleState::Superseded
                | PatchLifecycleState::Failed
                | PatchLifecycleState::Unknown
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedPatchSlot {
    pub patch_id: String,
    pub session_id: String,
    pub run_id: String,
    pub control_epoch: u64,
    pub connection_generation: u64,
    pub base_run_config_revision: u64,
    pub candidate_sha256: String,
    pub state: PatchLifecycleState,
    pub committed_boundary_seq: Option<u64>,
    #[serde(with = "super::rfc3339")]
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CommandReceiptStatus {
    Accepted,
    Acknowledged,
    Applied,
    Rejected,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandReceipt {
    pub command_id: String,
    pub instance_id: String,
    pub run_id: Option<String>,
    pub native_task_id: Option<i64>,
    pub action: String,
    pub actor: ControlActor,
    pub control_epoch: u64,
    pub status: CommandReceiptStatus,
    pub detail: Option<String>,
    #[serde(with = "super::rfc3339")]
    pub created_at: DateTime<Utc>,
    #[serde(with = "super::rfc3339")]
    pub updated_at: DateTime<Utc>,
}

/// Strict enum-only recovery primitives bound to `sceneEpoch` (Section 5.5 / T33).
/// Raw x/y coordinates are NEVER accepted here.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecoveryActionKind {
    DismissModal,
    RetrySupport,
    WithdrawBattle,
    ContinueWithoutClick,
}

impl RecoveryActionKind {
    pub fn as_str(self) -> &'static str {
        match self {
            RecoveryActionKind::DismissModal => "dismiss_modal",
            RecoveryActionKind::RetrySupport => "retry_support",
            RecoveryActionKind::WithdrawBattle => "withdraw_battle",
            RecoveryActionKind::ContinueWithoutClick => "continue_without_click",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "dismiss_modal" => Some(RecoveryActionKind::DismissModal),
            "retry_support" => Some(RecoveryActionKind::RetrySupport),
            "withdraw_battle" => Some(RecoveryActionKind::WithdrawBattle),
            "continue_without_click" => Some(RecoveryActionKind::ContinueWithoutClick),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreconditionExpectation {
    pub expected_control_epoch: Option<u64>,
    pub expected_run_config_revision: Option<u64>,
    pub expected_connection_generation: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum ExternalControlRequest {
    Pause,
    Resume,
    FinishCurrentBattle,
    StopQueueAfterBattle,
    CancelRun,
    StagePatch {
        patch_id: String,
        run_id: String,
        candidate_sha256: String,
    },
    WithdrawOwnPatch {
        patch_id: String,
    },
    AdjustAppleBudget,
    AdjustActiveBatchQuota,
    SwitchPreVerifiedPlan,
}

impl ExternalControlRequest {
    pub fn name(&self) -> &'static str {
        match self {
            ExternalControlRequest::Pause => "pause",
            ExternalControlRequest::Resume => "resume",
            ExternalControlRequest::FinishCurrentBattle => "finish_current_battle",
            ExternalControlRequest::StopQueueAfterBattle => "stop_queue_after_battle",
            ExternalControlRequest::CancelRun => "cancel_run",
            ExternalControlRequest::StagePatch { .. } => "stage_patch",
            ExternalControlRequest::WithdrawOwnPatch { .. } => "withdraw_own_patch",
            ExternalControlRequest::AdjustAppleBudget => "adjust_apple_budget",
            ExternalControlRequest::AdjustActiveBatchQuota => "adjust_active_batch_quota",
            ExternalControlRequest::SwitchPreVerifiedPlan => "switch_pre_verified_plan",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdempotencyOutcome {
    pub key: String,
    pub request_hash: String,
    pub status_code: u16,
    pub response_json: serde_json::Value,
    #[serde(with = "super::rfc3339")]
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IdempotencyLookup {
    New,
    Replay(IdempotencyOutcome),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalRevocationReport {
    pub instance_id: String,
    pub new_control_epoch: u64,
    pub revoked_writer_session: Option<String>,
    pub cancelled_patch_id: Option<String>,
    pub host_revocation_micros: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArbiterInstanceSummary {
    pub instance_id: String,
    pub active_run_id: Option<String>,
    pub control_state: ControlState,
    pub epochs: InstanceEpochs,
    pub active_writer_session: Option<String>,
    pub active_staged_patch: Option<StagedPatchSlot>,
    pub stop_queue_after_battle: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ArbiterError {
    Conflict {
        code: &'static str,
        message: String,
    },
    PreconditionFailed {
        field: &'static str,
        expected: u64,
        actual: u64,
    },
}

impl ArbiterError {
    pub fn http_status(&self) -> u16 {
        match self {
            ArbiterError::Conflict { .. } => 409,
            ArbiterError::PreconditionFailed { .. } => 412,
        }
    }

    pub fn error_code(&self) -> &'static str {
        match self {
            ArbiterError::Conflict { code, .. } => code,
            ArbiterError::PreconditionFailed { .. } => "PRECONDITION_FAILED",
        }
    }
}

impl std::fmt::Display for ArbiterError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ArbiterError::Conflict { code, message } => write!(f, "{code}: {message}"),
            ArbiterError::PreconditionFailed {
                field,
                expected,
                actual,
            } => write!(
                f,
                "PRECONDITION_FAILED: {field} expected {expected}, actual {actual}"
            ),
        }
    }
}

impl std::error::Error for ArbiterError {}

const MAX_IDEMPOTENCY_ENTRIES: usize = 256;
const MAX_RECEIPTS_PER_INSTANCE: usize = 256;

#[derive(Default)]
struct InstanceArbiterState {
    active_run_id: Option<String>,
    control_state: ControlState,
    epochs: InstanceEpochs,
    active_writer_session: Option<String>,
    active_staged_patch: Option<StagedPatchSlot>,
    stop_queue_after_battle: bool,
    idempotency: HashMap<String, IdempotencyOutcome>,
    receipts: HashMap<String, CommandReceipt>,
    receipt_order: Vec<String>,
}

/// Host-authoritative serialized run control arbiter.
#[derive(Default)]
pub struct RunControlArbiter {
    instances: RwLock<HashMap<String, InstanceArbiterState>>,
}

impl RunControlArbiter {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn summary(&self, instance_id: &str) -> ArbiterInstanceSummary {
        let guard = self.instances.read().unwrap_or_else(|e| e.into_inner());
        let state = guard.get(instance_id);
        ArbiterInstanceSummary {
            instance_id: instance_id.to_string(),
            active_run_id: state.and_then(|s| s.active_run_id.clone()),
            control_state: state
                .map(|s| s.control_state.clone())
                .unwrap_or(ControlState::Idle),
            epochs: state.map(|s| s.epochs).unwrap_or_default(),
            active_writer_session: state.and_then(|s| s.active_writer_session.clone()),
            active_staged_patch: state.and_then(|s| s.active_staged_patch.clone()),
            stop_queue_after_battle: state.map(|s| s.stop_queue_after_battle).unwrap_or(false),
        }
    }

    pub fn epochs(&self, instance_id: &str) -> InstanceEpochs {
        let guard = self.instances.read().unwrap_or_else(|e| e.into_inner());
        guard
            .get(instance_id)
            .map(|s| s.epochs)
            .unwrap_or_default()
    }

    /// Transitions an instance into an active `Normal` run.
    /// Resets `scene_epoch = 0` so each new run stays synchronized with Kotlin `RunBattleControl.bindRun()`.
    pub fn on_run_started(&self, instance_id: &str, run_id: &str) -> InstanceEpochs {
        let mut guard = self.instances.write().unwrap_or_else(|e| e.into_inner());
        let entry = guard.entry(instance_id.to_string()).or_default();
        entry.active_run_id = Some(run_id.to_string());
        entry.control_state = ControlState::Normal;
        entry.epochs.control_epoch += 1;
        entry.epochs.scene_epoch = 0;
        entry.epochs.run_config_revision += 1;
        entry.active_writer_session = None;
        entry.active_staged_patch = None;
        entry.stop_queue_after_battle = false;
        entry.epochs
    }

    /// Transitions an instance to `Finished` and expires any unapplied staged patch (T04).
    pub fn on_run_finished(&self, instance_id: &str) -> Option<StagedPatchSlot> {
        let mut guard = self.instances.write().unwrap_or_else(|e| e.into_inner());
        let entry = guard.entry(instance_id.to_string()).or_default();
        entry.control_state = ControlState::Finished;
        entry.epochs.control_epoch += 1;
        entry.active_writer_session = None;
        entry.stop_queue_after_battle = false;
        if let Some(ref mut patch) = entry.active_staged_patch {
            if !patch.state.is_terminal() {
                patch.state = PatchLifecycleState::Expired;
                patch.updated_at = Utc::now();
            }
        }
        entry.active_staged_patch.clone()
    }

    /// Bumps `sceneEpoch` ONLY — explicitly does NOT bump `controlEpoch` or invalidate patches.
    pub fn bump_scene_epoch(&self, instance_id: &str) -> u64 {
        let mut guard = self.instances.write().unwrap_or_else(|e| e.into_inner());
        let entry = guard.entry(instance_id.to_string()).or_default();
        entry.epochs.scene_epoch += 1;
        entry.epochs.scene_epoch
    }

    /// Authoritatively synchronizes `sceneEpoch` with the engine-reported `sceneEpoch`
    /// so paired `watchdogStall` + `modalBlocked` + `modalResolved` events and multi-batch
    /// runs never drift out of step with Kotlin `RunBattleControl`.
    pub fn sync_scene_epoch(&self, instance_id: &str, engine_scene_epoch: u64) -> u64 {
        let mut guard = self.instances.write().unwrap_or_else(|e| e.into_inner());
        let entry = guard.entry(instance_id.to_string()).or_default();
        entry.epochs.scene_epoch = engine_scene_epoch;
        entry.epochs.scene_epoch
    }

    /// Bumps `libraryRevision` when `battle-library.json` changes.
    pub fn bump_library_revision(&self, instance_id: &str) -> u64 {
        let mut guard = self.instances.write().unwrap_or_else(|e| e.into_inner());
        let entry = guard.entry(instance_id.to_string()).or_default();
        entry.epochs.library_revision += 1;
        entry.epochs.library_revision
    }

    /// Bumps `runConfigRevision` (e.g., local user edited active config or committed a patch).
    pub fn bump_run_config_revision(&self, instance_id: &str) -> u64 {
        let mut guard = self.instances.write().unwrap_or_else(|e| e.into_inner());
        let entry = guard.entry(instance_id.to_string()).or_default();
        entry.epochs.run_config_revision += 1;
        entry.epochs.run_config_revision
    }

    /// Increments `connectionGeneration` on device disconnect/reconnect or display change (T18).
    /// Immediately invalidates stale external writer leases and pending patches.
    pub fn on_connection_generation_changed(&self, instance_id: &str) -> InstanceEpochs {
        let mut guard = self.instances.write().unwrap_or_else(|e| e.into_inner());
        let entry = guard.entry(instance_id.to_string()).or_default();
        entry.epochs.connection_generation += 1;
        entry.epochs.control_epoch += 1;
        entry.active_writer_session = None;
        if let Some(ref mut patch) = entry.active_staged_patch {
            if !patch.state.is_terminal() {
                patch.state = PatchLifecycleState::Expired;
                patch.updated_at = Utc::now();
            }
        }
        entry.epochs
    }

    /// Local user manually paused the run. External agents are strictly forbidden from resuming (T17).
    pub fn set_local_paused(&self, instance_id: &str, paused: bool) -> InstanceEpochs {
        let mut guard = self.instances.write().unwrap_or_else(|e| e.into_inner());
        let entry = guard.entry(instance_id.to_string()).or_default();
        entry.epochs.control_epoch += 1;
        if paused {
            entry.control_state = ControlState::LocalPaused {
                paused_at: Utc::now(),
            };
        } else if matches!(
            entry.control_state,
            ControlState::LocalPaused { .. }
                | ControlState::SafetyPaused { .. }
                | ControlState::ArbitrationPaused { .. }
                | ControlState::ExternalPaused { .. }
                | ControlState::LocalTakeover { .. }
        ) {
            entry.control_state = ControlState::Normal;
        }
        entry.epochs
    }

    /// Safety / guard pause (e.g. foreground guard, unknown refill outcome). Cannot be resumed externally (T17).
    pub fn set_safety_paused(&self, instance_id: &str, reason: impl Into<String>) -> InstanceEpochs {
        let mut guard = self.instances.write().unwrap_or_else(|e| e.into_inner());
        let entry = guard.entry(instance_id.to_string()).or_default();
        entry.epochs.control_epoch += 1;
        entry.control_state = ControlState::SafetyPaused {
            reason: reason.into(),
            paused_at: Utc::now(),
        };
        entry.epochs
    }

    /// Modal/watchdog arbitration pause (distinct from `LocalPaused` & non-modal `SafetyPaused`
    /// so T17 local/safety protections remain intact while external Resume/Recovery/FallbackInput work).
    pub fn set_arbitration_paused(
        &self,
        instance_id: &str,
        reason: impl Into<String>,
    ) -> InstanceEpochs {
        let mut guard = self.instances.write().unwrap_or_else(|e| e.into_inner());
        let entry = guard.entry(instance_id.to_string()).or_default();
        let can_transition = matches!(
            entry.control_state,
            ControlState::Normal | ControlState::ArbitrationPaused { .. }
        );
        if can_transition {
            let was_normal = matches!(entry.control_state, ControlState::Normal);
            entry.control_state = ControlState::ArbitrationPaused {
                reason: reason.into(),
                paused_at: Utc::now(),
            };
            if was_normal {
                entry.epochs.control_epoch += 1;
            }
        }
        entry.epochs
    }

    /// Restores `ArbitrationPaused` (or modal/watchdog `SafetyPaused`) back to `Normal`.
    pub fn clear_arbitration_paused(&self, instance_id: &str) -> InstanceEpochs {
        let mut guard = self.instances.write().unwrap_or_else(|e| e.into_inner());
        let entry = guard.entry(instance_id.to_string()).or_default();
        let should_clear = matches!(
            &entry.control_state,
            ControlState::ArbitrationPaused { .. }
        ) || matches!(
            &entry.control_state,
            ControlState::SafetyPaused { reason, .. }
                if matches!(reason.as_str(), "modal_blocked" | "watchdog_stall")
        );
        if should_clear {
            entry.control_state = ControlState::Normal;
            entry.epochs.control_epoch += 1;
        }
        entry.epochs
    }

    /// P4-5 remote approval lock: freezes conflicting external P4-7 writes (T15).
    pub fn enter_p45_approval(&self, instance_id: &str, approval_id: &str) -> InstanceEpochs {
        let mut guard = self.instances.write().unwrap_or_else(|e| e.into_inner());
        let entry = guard.entry(instance_id.to_string()).or_default();
        entry.epochs.control_epoch += 1;
        entry.control_state = ControlState::P45Approval {
            approval_id: approval_id.to_string(),
            started_at: Utc::now(),
        };
        entry.epochs
    }

    pub fn leave_p45_approval(&self, instance_id: &str, approval_id: &str) -> InstanceEpochs {
        let mut guard = self.instances.write().unwrap_or_else(|e| e.into_inner());
        let entry = guard.entry(instance_id.to_string()).or_default();
        if matches!(
            &entry.control_state,
            ControlState::P45Approval { approval_id: id, .. } if id == approval_id
        ) {
            entry.epochs.control_epoch += 1;
            entry.control_state = ControlState::Normal;
        }
        entry.epochs
    }

    /// AI-6 Smart Recovery exclusive lease: blocks ALL external P4-7 control/writes (T16).
    pub fn enter_ai6_recovery(&self, instance_id: &str, grant_id: &str) -> InstanceEpochs {
        let mut guard = self.instances.write().unwrap_or_else(|e| e.into_inner());
        let entry = guard.entry(instance_id.to_string()).or_default();
        entry.epochs.control_epoch += 1;
        entry.active_writer_session = None;
        entry.control_state = ControlState::Ai6Recovery {
            grant_id: grant_id.to_string(),
            started_at: Utc::now(),
        };
        entry.epochs
    }

    pub fn leave_ai6_recovery(&self, instance_id: &str, grant_id: &str) -> InstanceEpochs {
        let mut guard = self.instances.write().unwrap_or_else(|e| e.into_inner());
        let entry = guard.entry(instance_id.to_string()).or_default();
        if matches!(
            &entry.control_state,
            ControlState::Ai6Recovery { grant_id: id, .. } if id == grant_id
        ) {
            entry.epochs.control_epoch += 1;
            entry.control_state = ControlState::Normal;
        }
        entry.epochs
    }

    /// Unconditional local takeover (Section 3.3 / T14):
    /// Immediately bumps `controlEpoch`, revokes external write lease, cancels pending patch.
    pub fn local_takeover(&self, instance_id: &str) -> LocalRevocationReport {
        let started = Instant::now();
        let mut guard = self.instances.write().unwrap_or_else(|e| e.into_inner());
        let entry = guard.entry(instance_id.to_string()).or_default();
        entry.epochs.control_epoch += 1;
        entry.control_state = ControlState::LocalTakeover {
            taken_at: Utc::now(),
        };
        let revoked_writer_session = entry.active_writer_session.take();
        let mut cancelled_patch_id = None;
        if let Some(ref mut patch) = entry.active_staged_patch {
            if !patch.state.is_terminal() {
                patch.state = PatchLifecycleState::Cancelled;
                patch.updated_at = Utc::now();
                cancelled_patch_id = Some(patch.patch_id.clone());
            }
        }
        LocalRevocationReport {
            instance_id: instance_id.to_string(),
            new_control_epoch: entry.epochs.control_epoch,
            revoked_writer_session,
            cancelled_patch_id,
            host_revocation_micros: started.elapsed().as_micros() as u64,
        }
    }

    /// Unconditional local emergency stop: highest global priority across all actors (T14).
    pub fn local_emergency_stop(&self, instance_id: &str) -> LocalRevocationReport {
        let started = Instant::now();
        let mut guard = self.instances.write().unwrap_or_else(|e| e.into_inner());
        let entry = guard.entry(instance_id.to_string()).or_default();
        entry.epochs.control_epoch += 1;
        entry.control_state = ControlState::Stopping {
            requested_by: ControlActor::LocalUser,
            started_at: Utc::now(),
        };
        let revoked_writer_session = entry.active_writer_session.take();
        let mut cancelled_patch_id = None;
        if let Some(ref mut patch) = entry.active_staged_patch {
            if !patch.state.is_terminal() {
                patch.state = PatchLifecycleState::Cancelled;
                patch.updated_at = Utc::now();
                cancelled_patch_id = Some(patch.patch_id.clone());
            }
        }
        LocalRevocationReport {
            instance_id: instance_id.to_string(),
            new_control_epoch: entry.epochs.control_epoch,
            revoked_writer_session,
            cancelled_patch_id,
            host_revocation_micros: started.elapsed().as_micros() as u64,
        }
    }

    /// Revokes any writer lease & pending patches owned by a revoked/expired external session.
    pub fn on_session_revoked(&self, session_id: &str) {
        let mut guard = self.instances.write().unwrap_or_else(|e| e.into_inner());
        for entry in guard.values_mut() {
            let mut touched = false;
            if entry.active_writer_session.as_deref() == Some(session_id) {
                entry.active_writer_session = None;
                touched = true;
            }
            if let Some(ref mut patch) = entry.active_staged_patch {
                if patch.session_id == session_id && !patch.state.is_terminal() {
                    patch.state = PatchLifecycleState::Cancelled;
                    patch.updated_at = Utc::now();
                    touched = true;
                }
            }
            if touched {
                entry.epochs.control_epoch += 1;
            }
        }
    }

    /// Checks `idempotencyKey` before executing an external control/write request (T12).
    pub fn check_idempotency(
        &self,
        instance_id: &str,
        key: &str,
        request_hash: &str,
    ) -> Result<IdempotencyLookup, ArbiterError> {
        let guard = self.instances.read().unwrap_or_else(|e| e.into_inner());
        let Some(entry) = guard.get(instance_id) else {
            return Ok(IdempotencyLookup::New);
        };
        let Some(existing) = entry.idempotency.get(key) else {
            return Ok(IdempotencyLookup::New);
        };
        if existing.request_hash == request_hash {
            Ok(IdempotencyLookup::Replay(existing.clone()))
        } else {
            Err(ArbiterError::Conflict {
                code: "IDEMPOTENCY_KEY_CONFLICT",
                message: format!(
                    "idempotencyKey '{key}' was already used with a different request payload"
                ),
            })
        }
    }

    pub fn store_idempotency(
        &self,
        instance_id: &str,
        key: String,
        request_hash: String,
        status_code: u16,
        response_json: serde_json::Value,
    ) {
        let mut guard = self.instances.write().unwrap_or_else(|e| e.into_inner());
        let entry = guard.entry(instance_id.to_string()).or_default();
        if entry.idempotency.len() >= MAX_IDEMPOTENCY_ENTRIES {
            // Evict oldest entry.
            if let Some(oldest_key) = entry
                .idempotency
                .iter()
                .min_by_key(|(_, v)| v.created_at)
                .map(|(k, _)| k.clone())
            {
                entry.idempotency.remove(&oldest_key);
            }
        }
        entry.idempotency.insert(
            key.clone(),
            IdempotencyOutcome {
                key,
                request_hash,
                status_code,
                response_json,
                created_at: Utc::now(),
            },
        );
    }

    /// Serialized arbitration entry point for ALL external P4-7 control/write actions.
    pub fn admit_external_control(
        &self,
        instance_id: &str,
        session_id: &str,
        native_task_id: Option<i64>,
        request: ExternalControlRequest,
        preconditions: PreconditionExpectation,
    ) -> Result<CommandReceipt, ArbiterError> {
        let mut guard = self.instances.write().unwrap_or_else(|e| e.into_inner());
        let entry = guard.entry(instance_id.to_string()).or_default();

        // 1. Verify optimistic-lock preconditions (412 Precondition Failed).
        if let Some(expected) = preconditions.expected_control_epoch {
            if entry.epochs.control_epoch != expected {
                return Err(ArbiterError::PreconditionFailed {
                    field: "controlEpoch",
                    expected,
                    actual: entry.epochs.control_epoch,
                });
            }
        }
        if let Some(expected) = preconditions.expected_run_config_revision {
            if entry.epochs.run_config_revision != expected {
                return Err(ArbiterError::PreconditionFailed {
                    field: "runConfigRevision",
                    expected,
                    actual: entry.epochs.run_config_revision,
                });
            }
        }
        if let Some(expected) = preconditions.expected_connection_generation {
            if entry.epochs.connection_generation != expected {
                return Err(ArbiterError::PreconditionFailed {
                    field: "connectionGeneration",
                    expected,
                    actual: entry.epochs.connection_generation,
                });
            }
        }

        // 2. Enforce control state arbitration matrix (Section 3.3).
        match (&entry.control_state, &request) {
            (ControlState::Ai6Recovery { .. }, _) => {
                return Err(ArbiterError::Conflict {
                    code: "AI6_RECOVERY_EXCLUSIVE",
                    message: "AI-6 Smart Recovery holds exclusive instance control".into(),
                });
            }
            (ControlState::P45Approval { .. }, _) => {
                return Err(ArbiterError::Conflict {
                    code: "P45_APPROVAL_ACTIVE",
                    message: "Instance is waiting on P4-5 human remote approval".into(),
                });
            }
            (ControlState::LocalTakeover { .. }, _) => {
                return Err(ArbiterError::Conflict {
                    code: "LOCAL_TAKEOVER_ACTIVE",
                    message: "Local user has taken over control".into(),
                });
            }
            (ControlState::Stopping { .. } | ControlState::Finished | ControlState::Idle, _) => {
                return Err(ArbiterError::Conflict {
                    code: "RUN_NOT_CONTROLLABLE",
                    message: format!(
                        "Instance is in '{}' state and cannot accept external control",
                        entry.control_state.as_str()
                    ),
                });
            }
            (
                ControlState::LocalPaused { .. } | ControlState::SafetyPaused { .. },
                ExternalControlRequest::WithdrawOwnPatch { .. },
            ) => {
                // Explicitly allowed by Section 3.3 matrix: withdraw own staged patch while locally paused.
            }
            (ControlState::LocalPaused { .. }, ExternalControlRequest::Resume) => {
                return Err(ArbiterError::Conflict {
                    code: "LOCAL_PAUSE_CANNOT_BE_RESUMED_EXTERNALLY",
                    message: "External sessions are permanently forbidden from resuming a local manual pause".into(),
                });
            }
            (ControlState::SafetyPaused { .. }, ExternalControlRequest::Resume) => {
                return Err(ArbiterError::Conflict {
                    code: "SAFETY_PAUSE_CANNOT_BE_RESUMED_EXTERNALLY",
                    message: "External sessions are permanently forbidden from resuming a safety pause".into(),
                });
            }
            (ControlState::LocalPaused { .. } | ControlState::SafetyPaused { .. }, _) => {
                return Err(ArbiterError::Conflict {
                    code: "LOCAL_OR_SAFETY_PAUSED",
                    message: "Only withdrawing own staged patch is permitted during local or safety pause".into(),
                });
            }
            (
                ControlState::ArbitrationPaused { .. },
                ExternalControlRequest::Resume
                | ExternalControlRequest::CancelRun
                | ExternalControlRequest::FinishCurrentBattle
                | ExternalControlRequest::StopQueueAfterBattle
                | ExternalControlRequest::WithdrawOwnPatch { .. },
            ) => {}
            (ControlState::ArbitrationPaused { .. }, _) => {
                return Err(ArbiterError::Conflict {
                    code: "ARBITRATION_PAUSED",
                    message: "Instance is paused for modal/watchdog arbitration; resume, cancel, stop-after-battle, recovery, or fallback-input are permitted".into(),
                });
            }
            (
                ControlState::ExternalPaused {
                    session_id: owner, ..
                },
                ExternalControlRequest::Resume,
            ) if owner != session_id => {
                return Err(ArbiterError::Conflict {
                    code: "PAUSED_BY_ANOTHER_SESSION",
                    message: "Only the external session that initiated pause may resume it".into(),
                });
            }
            (ControlState::Normal, ExternalControlRequest::Resume) => {
                return Err(ArbiterError::Conflict {
                    code: "RUN_NOT_PAUSED",
                    message: "Run is not externally paused".into(),
                });
            }
            _ => {}
        }

        // 3. Enforce single external writer per instance (T10 / T15).
        if let Some(ref writer) = entry.active_writer_session {
            if writer != session_id {
                return Err(ArbiterError::Conflict {
                    code: "EXTERNAL_WRITER_CONFLICT",
                    message: "Another external session currently holds the write lease on this instance".into(),
                });
            }
        }

        // 4. Execute state transition & single-staged-patch invariant.
        let action_name = request.name().to_string();
        match request {
            ExternalControlRequest::Pause => {
                entry.active_writer_session = Some(session_id.to_string());
                entry.epochs.control_epoch += 1;
                entry.control_state = ControlState::ExternalPaused {
                    session_id: session_id.to_string(),
                    paused_at: Utc::now(),
                };
            }
            ExternalControlRequest::Resume => {
                entry.epochs.control_epoch += 1;
                entry.control_state = ControlState::Normal;
            }
            ExternalControlRequest::FinishCurrentBattle => {
                entry.active_writer_session = Some(session_id.to_string());
            }
            ExternalControlRequest::StopQueueAfterBattle => {
                entry.active_writer_session = Some(session_id.to_string());
                entry.stop_queue_after_battle = true;
            }
            ExternalControlRequest::CancelRun => {
                entry.active_writer_session = Some(session_id.to_string());
                entry.epochs.control_epoch += 1;
                entry.control_state = ControlState::Stopping {
                    requested_by: ControlActor::ExternalSession {
                        session_id: session_id.to_string(),
                    },
                    started_at: Utc::now(),
                };
            }
            ExternalControlRequest::StagePatch {
                patch_id,
                run_id,
                candidate_sha256,
            } => {
                if let Some(ref existing) = entry.active_staged_patch {
                    if !existing.state.is_terminal() {
                        return Err(ArbiterError::Conflict {
                            code: "STAGED_PATCH_ALREADY_PENDING",
                            message: format!(
                                "Patch '{}' is already pending for this run; withdraw it first",
                                existing.patch_id
                            ),
                        });
                    }
                }
                entry.active_writer_session = Some(session_id.to_string());
                entry.active_staged_patch = Some(StagedPatchSlot {
                    patch_id,
                    session_id: session_id.to_string(),
                    run_id,
                    control_epoch: entry.epochs.control_epoch,
                    connection_generation: entry.epochs.connection_generation,
                    base_run_config_revision: entry.epochs.run_config_revision,
                    candidate_sha256,
                    state: PatchLifecycleState::Staging,
                    committed_boundary_seq: None,
                    updated_at: Utc::now(),
                });
            }
            ExternalControlRequest::WithdrawOwnPatch { patch_id } => {
                let Some(ref mut patch) = entry.active_staged_patch else {
                    return Err(ArbiterError::Conflict {
                        code: "NO_STAGED_PATCH",
                        message: "No staged patch exists to withdraw".into(),
                    });
                };
                if patch.patch_id != patch_id || patch.session_id != session_id {
                    return Err(ArbiterError::Conflict {
                        code: "PATCH_OWNER_MISMATCH",
                        message: "Cannot withdraw a patch owned by another session".into(),
                    });
                }
                if patch.state.is_terminal() {
                    return Err(ArbiterError::Conflict {
                        code: "PATCH_ALREADY_TERMINAL",
                        message: "Staged patch is already in a terminal state".into(),
                    });
                }
                patch.state = PatchLifecycleState::Cancelled;
                patch.updated_at = Utc::now();
            }
            ExternalControlRequest::AdjustAppleBudget
            | ExternalControlRequest::AdjustActiveBatchQuota
            | ExternalControlRequest::SwitchPreVerifiedPlan => {
                entry.active_writer_session = Some(session_id.to_string());
            }
        }

        let now = Utc::now();
        let receipt = CommandReceipt {
            command_id: format!("cmd-{}", Uuid::new_v4().simple()),
            instance_id: instance_id.to_string(),
            run_id: entry.active_run_id.clone(),
            native_task_id,
            action: action_name,
            actor: ControlActor::ExternalSession {
                session_id: session_id.to_string(),
            },
            control_epoch: entry.epochs.control_epoch,
            status: CommandReceiptStatus::Accepted,
            detail: None,
            created_at: now,
            updated_at: now,
        };
        Self::push_receipt(entry, receipt.clone());
        Ok(receipt)
    }

    /// Serialized arbitration for `sceneEpoch`-bound enum recovery actions (Section 5.5 / T33).
    /// Enforces `controlEpoch`, `connectionGeneration`, AND `sceneEpoch == expected_scene_epoch`
    /// (returning `412 Precondition Failed` on any screen drift).
    #[allow(clippy::too_many_arguments)]
    pub fn admit_recovery_action(
        &self,
        instance_id: &str,
        session_id: &str,
        native_task_id: Option<i64>,
        action: RecoveryActionKind,
        button_index: Option<u32>,
        expected_control_epoch: Option<u64>,
        expected_scene_epoch: u64,
        expected_connection_generation: Option<u64>,
    ) -> Result<CommandReceipt, ArbiterError> {
        let mut guard = self.instances.write().unwrap_or_else(|e| e.into_inner());
        let entry = guard.entry(instance_id.to_string()).or_default();

        // 1. Optimistic locks: controlEpoch, connectionGeneration, AND sceneEpoch (412).
        if let Some(expected) = expected_control_epoch {
            if entry.epochs.control_epoch != expected {
                return Err(ArbiterError::PreconditionFailed {
                    field: "controlEpoch",
                    expected,
                    actual: entry.epochs.control_epoch,
                });
            }
        }
        if entry.epochs.scene_epoch != expected_scene_epoch {
            return Err(ArbiterError::PreconditionFailed {
                field: "sceneEpoch",
                expected: expected_scene_epoch,
                actual: entry.epochs.scene_epoch,
            });
        }
        if let Some(expected) = expected_connection_generation {
            if entry.epochs.connection_generation != expected {
                return Err(ArbiterError::PreconditionFailed {
                    field: "connectionGeneration",
                    expected,
                    actual: entry.epochs.connection_generation,
                });
            }
        }

        // 2. Arbitration matrix: block AI-6, P4-5, local takeover, local manual pause, stopped/idle.
        match &entry.control_state {
            ControlState::Ai6Recovery { .. } => {
                return Err(ArbiterError::Conflict {
                    code: "AI6_RECOVERY_EXCLUSIVE",
                    message: "AI-6 Smart Recovery holds exclusive instance control".into(),
                });
            }
            ControlState::P45Approval { .. } => {
                return Err(ArbiterError::Conflict {
                    code: "P45_APPROVAL_ACTIVE",
                    message: "Instance is waiting on P4-5 human remote approval".into(),
                });
            }
            ControlState::LocalTakeover { .. } => {
                return Err(ArbiterError::Conflict {
                    code: "LOCAL_TAKEOVER_ACTIVE",
                    message: "Local user has taken over control".into(),
                });
            }
            ControlState::LocalPaused { .. } => {
                return Err(ArbiterError::Conflict {
                    code: "LOCAL_PAUSE_ACTIVE",
                    message: "Recovery action is forbidden while locally paused".into(),
                });
            }
            ControlState::Stopping { .. } | ControlState::Finished | ControlState::Idle => {
                return Err(ArbiterError::Conflict {
                    code: "RUN_NOT_CONTROLLABLE",
                    message: format!(
                        "Instance is in '{}' state and cannot accept recovery action",
                        entry.control_state.as_str()
                    ),
                });
            }
            ControlState::ExternalPaused {
                session_id: owner, ..
            } if owner != session_id => {
                return Err(ArbiterError::Conflict {
                    code: "PAUSED_BY_ANOTHER_SESSION",
                    message: "Another external session holds the pause on this instance".into(),
                });
            }
            ControlState::SafetyPaused { reason, .. }
                if reason != "modal_blocked" && reason != "watchdog_stall" =>
            {
                return Err(ArbiterError::Conflict {
                    code: "SAFETY_PAUSE_ACTIVE",
                    message: "Recovery action cannot override a non-modal safety pause".into(),
                });
            }
            ControlState::Normal
            | ControlState::ExternalPaused { .. }
            | ControlState::ArbitrationPaused { .. }
            | ControlState::SafetyPaused { .. } => {}
        }

        // 3. Single external writer per instance.
        if let Some(ref writer) = entry.active_writer_session {
            if writer != session_id {
                return Err(ArbiterError::Conflict {
                    code: "EXTERNAL_WRITER_CONFLICT",
                    message: "Another external session currently holds the write lease on this instance".into(),
                });
            }
        }
        entry.active_writer_session = Some(session_id.to_string());
        // If we were paused due to arbitration/modal/watchdog, return to Normal upon accepting recovery.
        if matches!(&entry.control_state, ControlState::ArbitrationPaused { .. })
            || matches!(
                &entry.control_state,
                ControlState::SafetyPaused { reason, .. }
                    if reason == "modal_blocked" || reason == "watchdog_stall"
            )
        {
            entry.control_state = ControlState::Normal;
        }

        let now = Utc::now();
        let detail = button_index.map(|idx| format!("buttonIndex={idx}"));
        let receipt = CommandReceipt {
            command_id: format!("cmd-{}", Uuid::new_v4().simple()),
            instance_id: instance_id.to_string(),
            run_id: entry.active_run_id.clone(),
            native_task_id,
            action: format!("recovery:{}", action.as_str()),
            actor: ControlActor::ExternalSession {
                session_id: session_id.to_string(),
            },
            control_epoch: entry.epochs.control_epoch,
            status: CommandReceiptStatus::Accepted,
            detail,
            created_at: now,
            updated_at: now,
        };
        Self::push_receipt(entry, receipt.clone());
        Ok(receipt)
    }

    /// Serialized arbitration for guarded fallback manual input (`tap` / `swipe` / `back`)
    /// with ZERO count budget limit.
    ///
    /// Invariants:
    /// - Requires BOTH `expected_control_epoch` AND `expected_scene_epoch` match (`412` on drift),
    ///   plus optional `expected_connection_generation` (`412` on drift).
    /// - Allowed ONLY when state is:
    ///   - `ExternalPaused` owned by `session_id`, OR
    ///   - `SafetyPaused` with modal/stall reason (`"modal_blocked"` / `"watchdog_stall"`), OR
    ///   - `Normal` when `has_active_modal_or_stall == true`.
    /// - Rejected with `409 FALLBACK_INPUT_REQUIRES_PAUSED_OR_STALLED` during active normal farming,
    ///   and rejected with `409` during `LocalPaused`, `LocalTakeover`, `Ai6Recovery`,
    ///   `P45Approval`, `Stopping`, `Finished`, `Idle`, or non-modal `SafetyPaused`.
    /// - Enforces single external writer per instance (`409 EXTERNAL_WRITER_CONFLICT`).
    #[allow(clippy::too_many_arguments)]
    pub fn admit_fallback_input(
        &self,
        instance_id: &str,
        session_id: &str,
        native_task_id: Option<i64>,
        action_desc: &str,
        expected_control_epoch: u64,
        expected_scene_epoch: u64,
        expected_connection_generation: Option<u64>,
        has_active_modal_or_stall: bool,
        allow_idle_operator: bool,
    ) -> Result<CommandReceipt, ArbiterError> {
        let mut guard = self.instances.write().unwrap_or_else(|e| e.into_inner());
        let entry = guard.entry(instance_id.to_string()).or_default();

        // 1. Optimistic locks: BOTH controlEpoch and sceneEpoch are required (412 on drift).
        if entry.epochs.control_epoch != expected_control_epoch {
            return Err(ArbiterError::PreconditionFailed {
                field: "controlEpoch",
                expected: expected_control_epoch,
                actual: entry.epochs.control_epoch,
            });
        }
        if entry.epochs.scene_epoch != expected_scene_epoch {
            return Err(ArbiterError::PreconditionFailed {
                field: "sceneEpoch",
                expected: expected_scene_epoch,
                actual: entry.epochs.scene_epoch,
            });
        }
        if let Some(expected) = expected_connection_generation {
            if entry.epochs.connection_generation != expected {
                return Err(ArbiterError::PreconditionFailed {
                    field: "connectionGeneration",
                    expected,
                    actual: entry.epochs.connection_generation,
                });
            }
        }

        // 2. Control-state admission matrix (409 on active normal farming or non-admissible states).
        match &entry.control_state {
            ControlState::Ai6Recovery { .. } => {
                return Err(ArbiterError::Conflict {
                    code: "AI6_RECOVERY_EXCLUSIVE",
                    message: "AI-6 Smart Recovery holds exclusive instance control".into(),
                });
            }
            ControlState::P45Approval { .. } => {
                return Err(ArbiterError::Conflict {
                    code: "P45_APPROVAL_ACTIVE",
                    message: "Instance is waiting on P4-5 human remote approval".into(),
                });
            }
            ControlState::LocalTakeover { .. } => {
                return Err(ArbiterError::Conflict {
                    code: "LOCAL_TAKEOVER_ACTIVE",
                    message: "Local user has taken over control".into(),
                });
            }
            ControlState::LocalPaused { .. } => {
                return Err(ArbiterError::Conflict {
                    code: "LOCAL_PAUSE_ACTIVE",
                    message: "Fallback input is forbidden while locally paused".into(),
                });
            }
            ControlState::Stopping { .. } => {
                return Err(ArbiterError::Conflict {
                    code: "RUN_NOT_CONTROLLABLE",
                    message: "Instance is in 'stopping' state and cannot accept fallback input".into(),
                });
            }
            ControlState::Idle | ControlState::Finished if allow_idle_operator => {}
            ControlState::Idle | ControlState::Finished => {
                return Err(ArbiterError::Conflict {
                    code: "RUN_NOT_CONTROLLABLE",
                    message: format!(
                        "Instance is in '{}' state and cannot accept fallback input",
                        entry.control_state.as_str()
                    ),
                });
            }
            ControlState::ExternalPaused {
                session_id: owner, ..
            } if owner != session_id => {
                return Err(ArbiterError::Conflict {
                    code: "PAUSED_BY_ANOTHER_SESSION",
                    message: "Another external session holds the pause on this instance".into(),
                });
            }
            ControlState::ExternalPaused { .. } | ControlState::ArbitrationPaused { .. } => {}
            ControlState::SafetyPaused { reason, .. }
                if reason == "modal_blocked" || reason == "watchdog_stall" => {}
            ControlState::SafetyPaused { .. } => {
                return Err(ArbiterError::Conflict {
                    code: "SAFETY_PAUSE_ACTIVE",
                    message: "Fallback input cannot override a non-modal safety pause".into(),
                });
            }
            ControlState::Normal if has_active_modal_or_stall => {}
            ControlState::Normal => {
                return Err(ArbiterError::Conflict {
                    code: "FALLBACK_INPUT_REQUIRES_PAUSED_OR_STALLED",
                    message: "Fallback manual input requires the run to be externally paused by this session or blocked on a modal/stall".into(),
                });
            }
        }

        // 3. Single external writer per instance.
        if let Some(ref writer) = entry.active_writer_session {
            if writer != session_id {
                return Err(ArbiterError::Conflict {
                    code: "EXTERNAL_WRITER_CONFLICT",
                    message: "Another external session currently holds the write lease on this instance".into(),
                });
            }
        }
        entry.active_writer_session = Some(session_id.to_string());

        let now = Utc::now();
        let receipt = CommandReceipt {
            command_id: format!("cmd-{}", Uuid::new_v4().simple()),
            instance_id: instance_id.to_string(),
            run_id: entry.active_run_id.clone(),
            native_task_id,
            action: format!("fallback_input:{action_desc}"),
            actor: ControlActor::ExternalSession {
                session_id: session_id.to_string(),
            },
            control_epoch: entry.epochs.control_epoch,
            status: CommandReceiptStatus::Accepted,
            detail: Some(format!("sceneEpoch={expected_scene_epoch}")),
            created_at: now,
            updated_at: now,
        };
        Self::push_receipt(entry, receipt.clone());
        Ok(receipt)
    }

    /// Updates staged patch lifecycle state (including at-most-once `boundary_seq` commit, T06).
    pub fn update_patch_state(
        &self,
        instance_id: &str,
        patch_id: &str,
        next_state: PatchLifecycleState,
        boundary_seq: Option<u64>,
    ) -> Result<StagedPatchSlot, ArbiterError> {
        let mut guard = self.instances.write().unwrap_or_else(|e| e.into_inner());
        let entry = guard.entry(instance_id.to_string()).or_default();
        let Some(ref mut patch) = entry.active_staged_patch else {
            return Err(ArbiterError::Conflict {
                code: "NO_STAGED_PATCH",
                message: format!("Patch '{patch_id}' not found"),
            });
        };
        if patch.patch_id != patch_id {
            return Err(ArbiterError::Conflict {
                code: "PATCH_ID_MISMATCH",
                message: format!("Active patch is '{}', not '{patch_id}'", patch.patch_id),
            });
        }
        if let Some(seq) = boundary_seq {
            if next_state == PatchLifecycleState::Applied {
                if seq <= entry.epochs.boundary_seq {
                    return Err(ArbiterError::Conflict {
                        code: "DUPLICATE_BOUNDARY_COMMIT",
                        message: format!(
                            "Boundary seq {seq} already committed (current={})",
                            entry.epochs.boundary_seq
                        ),
                    });
                }
                entry.epochs.boundary_seq = seq;
                entry.epochs.run_config_revision += 1;
                patch.committed_boundary_seq = Some(seq);
            }
        }
        patch.state = next_state;
        patch.updated_at = Utc::now();
        Ok(patch.clone())
    }

    /// Updates a command receipt once engine acknowledgement arrives (or marks `Unknown` on timeout).
    pub fn update_receipt(
        &self,
        instance_id: &str,
        command_id: &str,
        status: CommandReceiptStatus,
        detail: Option<String>,
    ) -> Option<CommandReceipt> {
        let mut guard = self.instances.write().unwrap_or_else(|e| e.into_inner());
        let entry = guard.get_mut(instance_id)?;
        let receipt = entry.receipts.get_mut(command_id)?;
        receipt.status = status;
        receipt.detail = detail;
        receipt.updated_at = Utc::now();
        Some(receipt.clone())
    }

    pub fn get_receipt(&self, instance_id: &str, command_id: &str) -> Option<CommandReceipt> {
        let guard = self.instances.read().unwrap_or_else(|e| e.into_inner());
        guard
            .get(instance_id)
            .and_then(|entry| entry.receipts.get(command_id).cloned())
    }

    pub fn release_writer_lease(&self, instance_id: &str, session_id: &str) -> bool {
        let mut guard = self.instances.write().unwrap_or_else(|e| e.into_inner());
        let Some(entry) = guard.get_mut(instance_id) else {
            return false;
        };
        if entry.active_writer_session.as_deref() == Some(session_id) {
            entry.active_writer_session = None;
            return true;
        }
        false
    }

    fn push_receipt(entry: &mut InstanceArbiterState, receipt: CommandReceipt) {
        if entry.receipt_order.len() >= MAX_RECEIPTS_PER_INSTANCE {
            let oldest = entry.receipt_order.remove(0);
            entry.receipts.remove(&oldest);
        }
        entry.receipt_order.push(receipt.command_id.clone());
        entry.receipts.insert(receipt.command_id.clone(), receipt);
    }
}
