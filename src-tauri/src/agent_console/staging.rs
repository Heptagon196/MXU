//! Isolated draft creation (`agent-drafts/<draftId>.json`) and atomic between-runs patch
//! staging (`agent-staged/<patchId>.json` + SHA-256 + `RunControlArbiter` state machine).
//!
//! Security invariants (Sections 4.2, 5.4 / T10 / T11 / T13):
//! - External drafts NEVER mutate `battle-library.json` directly.
//! - Staging requires a valid, unexpired `validationId` bound to the caller's session AND
//!   exact current `(controlEpoch, runConfigRevision, connectionGeneration)` (412 if drifted!).
//! - Normalized patch is written atomically into host-managed `agent-staged/<patchId>.json`
//!   (clients cannot specify filesystem paths) with SHA-256 verification.

use std::path::PathBuf;
use std::sync::Arc;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::arbiter::{
    ArbiterError, CommandReceiptStatus, ExternalControlRequest, IdempotencyLookup,
    PatchLifecycleState, PreconditionExpectation,
};
use super::auth::{sha256_hex, AuthenticatedSession};
use super::server::{AgentControlDispatcher, DispatchError, StagePatchDispatch};
use super::store::{AgentDraftRecord, DraftStatus};
use super::validator::{ApplyTiming, ValidationRecord};
use super::AgentConsoleRuntime;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedPatchResult {
    pub patch_id: String,
    pub command_id: String,
    pub validation_id: String,
    pub run_id: String,
    pub candidate_sha256: String,
    pub control_epoch: u64,
    pub base_revision: u64,
    pub state: PatchLifecycleState,
}

#[derive(Debug, Clone)]
pub enum StagingError {
    ValidationNotFoundOrExpired(String),
    ValidationSessionMismatch,
    DraftOnlyValidationCannotBeStaged,
    PreconditionDrifted {
        field: &'static str,
        expected: u64,
        actual: u64,
    },
    Arbiter(ArbiterError),
    NoActiveRun,
    Storage(String),
    DispatchUnavailable(String),
}

impl StagingError {
    pub fn http_status(&self) -> u16 {
        match self {
            StagingError::ValidationNotFoundOrExpired(_)
            | StagingError::PreconditionDrifted { .. } => 412,
            StagingError::ValidationSessionMismatch => 403,
            StagingError::DraftOnlyValidationCannotBeStaged => 422,
            StagingError::Arbiter(e) => e.http_status(),
            StagingError::NoActiveRun => 409,
            StagingError::Storage(_) => 500,
            StagingError::DispatchUnavailable(_) => 503,
        }
    }

    pub fn code(&self) -> &'static str {
        match self {
            StagingError::ValidationNotFoundOrExpired(_) => "VALIDATION_EXPIRED_OR_NOT_FOUND",
            StagingError::ValidationSessionMismatch => "VALIDATION_SESSION_MISMATCH",
            StagingError::DraftOnlyValidationCannotBeStaged => "VALIDATION_DRAFT_ONLY",
            StagingError::PreconditionDrifted { .. } => "PRECONDITION_FAILED",
            StagingError::Arbiter(e) => e.error_code(),
            StagingError::NoActiveRun => "NO_ACTIVE_RUN",
            StagingError::Storage(_) => "STAGING_STORAGE_ERROR",
            StagingError::DispatchUnavailable(_) => "ENGINE_DISPATCH_UNAVAILABLE",
        }
    }

    pub fn message(&self) -> String {
        match self {
            StagingError::ValidationNotFoundOrExpired(id) => {
                format!("Validation '{id}' not found or expired; re-run Dry-Run validation")
            }
            StagingError::ValidationSessionMismatch => {
                "validationId does not belong to this session".into()
            }
            StagingError::DraftOnlyValidationCannotBeStaged => {
                "validationId was issued for draft_only and cannot be staged for next_run".into()
            }
            StagingError::PreconditionDrifted {
                field,
                expected,
                actual,
            } => format!(
                "Configuration or control state changed since validation ({field}: expected {expected}, actual {actual}); re-validate"
            ),
            StagingError::Arbiter(e) => e.to_string(),
            StagingError::NoActiveRun => "No active battle run on target instance".into(),
            StagingError::Storage(e) => e.clone(),
            StagingError::DispatchUnavailable(e) => e.clone(),
        }
    }
}

/// Saves an isolated draft in `data/fgaa/agent-drafts/<draftId>.json` from a validated ticket.
pub fn save_isolated_draft(
    runtime: &AgentConsoleRuntime,
    session: &AuthenticatedSession,
    validation_id: &str,
    title_override: Option<String>,
    notes_override: Option<String>,
    base_preset_id: Option<String>,
) -> Result<AgentDraftRecord, StagingError> {
    let rec = load_session_validation(runtime, session, validation_id)?;
    let epochs = runtime.arbiter.epochs(&rec.instance_id);
    let draft_id = format!("draft-{}", Uuid::new_v4().simple());
    let draft = AgentDraftRecord {
        draft_id: draft_id.clone(),
        session_id: session.session_id.clone(),
        title: title_override
            .or(rec.title)
            .unwrap_or_else(|| format!("Agent Draft {}", &draft_id[..12])),
        notes: notes_override.or(rec.notes),
        base_preset_id,
        base_library_revision: epochs.library_revision,
        validation_id: Some(rec.validation_id),
        candidate_sha256: rec.candidate_hash,
        candidate_battle_config: rec.normalized_candidate,
        diff_summary: rec.diff,
        created_at: Utc::now(),
        status: DraftStatus::PendingReview,
    };
    runtime
        .paths
        .save_draft(&draft)
        .map_err(StagingError::Storage)?;
    runtime.audit.record_security_event(
        "save_draft",
        "saved",
        201,
        Some(&session.session_id),
        if session.is_trusted_peer {
            "trusted_peer"
        } else {
            "external_session"
        },
        Some(&rec.instance_id),
        rec.run_id.as_deref(),
        &format!("draftId={draft_id}"),
    );
    Ok(draft)
}

/// Stages a validated battle config patch atomically into `agent-staged/<patchId>.json` and
/// dispatches the compact (<512 char) control command to the engine.
pub async fn stage_validated_patch(
    runtime: &Arc<AgentConsoleRuntime>,
    dispatcher: &Arc<dyn AgentControlDispatcher>,
    session: &AuthenticatedSession,
    instance_id: &str,
    validation_id: &str,
    idempotency_key: Option<&str>,
) -> Result<(u16, serde_json::Value), StagingError> {
    let rec = load_session_validation(runtime, session, validation_id)?;
    if rec.apply_timing != ApplyTiming::NextRun {
        return Err(StagingError::DraftOnlyValidationCannotBeStaged);
    }
    if rec.instance_id != instance_id {
        return Err(StagingError::PreconditionDrifted {
            field: "instanceId",
            expected: 0,
            actual: 1,
        });
    }

    // Check idempotency before touching arbiter or disk (T12).
    let req_hash = sha256_hex(format!("{instance_id}:{validation_id}:{}", rec.candidate_hash).as_bytes());
    if let Some(key) = idempotency_key {
        match runtime
            .arbiter
            .check_idempotency(instance_id, key, &req_hash)
            .map_err(StagingError::Arbiter)?
        {
            IdempotencyLookup::Replay(prev) => {
                return Ok((prev.status_code, prev.response_json));
            }
            IdempotencyLookup::New => {}
        }
    }

    // Re-verify epochs match the exact validation snapshot (T11 -> 412).
    let epochs = runtime.arbiter.epochs(instance_id);
    if epochs.control_epoch != rec.control_epoch {
        return Err(StagingError::PreconditionDrifted {
            field: "controlEpoch",
            expected: rec.control_epoch,
            actual: epochs.control_epoch,
        });
    }
    if epochs.run_config_revision != rec.base_revision {
        return Err(StagingError::PreconditionDrifted {
            field: "runConfigRevision",
            expected: rec.base_revision,
            actual: epochs.run_config_revision,
        });
    }
    if epochs.connection_generation != rec.connection_generation {
        return Err(StagingError::PreconditionDrifted {
            field: "connectionGeneration",
            expected: rec.connection_generation,
            actual: epochs.connection_generation,
        });
    }

    let snap = runtime
        .snapshots
        .get_snapshot(instance_id, Some(&runtime.arbiter));
    let Some(run_id) = snap.run_id.or(rec.run_id.clone()) else {
        return Err(StagingError::NoActiveRun);
    };
    let native_task_id = snap.native_task_id.unwrap_or(0);

    let patch_id = format!("patch-{}", Uuid::new_v4().simple());
    let staged_payload = serde_json::json!({
        "protocolVersion": 1,
        "patchId": patch_id,
        "validationId": rec.validation_id,
        "runId": run_id,
        "controlEpoch": rec.control_epoch,
        "baseRevision": rec.base_revision,
        "candidateHash": rec.candidate_hash,
        "ephemeral": true,
        "battleConfig": rec.normalized_candidate,
        "battleConfigPatch": rec.patch_only,
    });
    let serialized = serde_json::to_string(&staged_payload)
        .map_err(|e| StagingError::Storage(e.to_string()))?;
    let file_sha256 = sha256_hex(serialized.as_bytes());

    // Admit via RunControlArbiter (single-writer, single-staged-patch, AI-6/P4-5/local-pause checks).
    let receipt = runtime
        .arbiter
        .admit_external_control(
            instance_id,
            &session.session_id,
            Some(native_task_id),
            ExternalControlRequest::StagePatch {
                patch_id: patch_id.clone(),
                run_id: run_id.clone(),
                candidate_sha256: file_sha256.clone(),
            },
            PreconditionExpectation {
                expected_control_epoch: Some(rec.control_epoch),
                expected_run_config_revision: Some(rec.base_revision),
                expected_connection_generation: Some(rec.connection_generation),
            },
        )
        .map_err(StagingError::Arbiter)?;

    let staged_path: PathBuf = runtime
        .paths
        .write_staged_patch(&patch_id, &serialized)
        .map_err(StagingError::Storage)?;

    let dispatch_req = StagePatchDispatch {
        command_id: receipt.command_id.clone(),
        run_id: run_id.clone(),
        native_task_id,
        control_epoch: receipt.control_epoch,
        patch_id: patch_id.clone(),
        sha256: file_sha256.clone(),
        staged_path,
    };

    let final_state = match dispatcher
        .dispatch_stage_patch(instance_id.to_string(), dispatch_req)
        .await
    {
        Ok(()) => {
            let _ = runtime.arbiter.update_patch_state(
                instance_id,
                &patch_id,
                PatchLifecycleState::Staged,
                None,
            );
            runtime.arbiter.update_receipt(
                instance_id,
                &receipt.command_id,
                CommandReceiptStatus::Acknowledged,
                Some("staged for next between-runs boundary".into()),
            );
            PatchLifecycleState::Staged
        }
        Err(DispatchError::Unavailable(msg)) => {
            let _ = runtime.paths.remove_staged_patch(&patch_id);
            let _ = runtime.arbiter.update_patch_state(
                instance_id,
                &patch_id,
                PatchLifecycleState::Failed,
                None,
            );
            runtime.arbiter.update_receipt(
                instance_id,
                &receipt.command_id,
                CommandReceiptStatus::Rejected,
                Some(msg.clone()),
            );
            return Err(StagingError::DispatchUnavailable(msg));
        }
        Err(DispatchError::UnknownDelivery(msg)) => {
            // T13: receipt lost / uncertain delivery -> honestly report `unknown`, do not blindly retry.
            let _ = runtime.arbiter.update_patch_state(
                instance_id,
                &patch_id,
                PatchLifecycleState::Unknown,
                None,
            );
            runtime.arbiter.update_receipt(
                instance_id,
                &receipt.command_id,
                CommandReceiptStatus::Unknown,
                Some(msg),
            );
            PatchLifecycleState::Unknown
        }
        Err(
            DispatchError::Rejected(msg)
            | DispatchError::InvalidInput(msg)
            | DispatchError::Structured { message: msg, .. },
        ) => {
            let _ = runtime.paths.remove_staged_patch(&patch_id);
            let _ = runtime.arbiter.update_patch_state(
                instance_id,
                &patch_id,
                PatchLifecycleState::Rejected,
                None,
            );
            runtime.arbiter.update_receipt(
                instance_id,
                &receipt.command_id,
                CommandReceiptStatus::Rejected,
                Some(msg.clone()),
            );
            return Err(StagingError::Arbiter(ArbiterError::Conflict {
                code: "ENGINE_REJECTED_PATCH",
                message: msg,
            }));
        }
    };

    let result = StagedPatchResult {
        patch_id: patch_id.clone(),
        command_id: receipt.command_id,
        validation_id: rec.validation_id,
        run_id: run_id.clone(),
        candidate_sha256: file_sha256,
        control_epoch: receipt.control_epoch,
        base_revision: rec.base_revision,
        state: final_state,
    };
    let body = serde_json::to_value(&result).unwrap_or_default();
    if let Some(key) = idempotency_key {
        runtime
            .arbiter
            .store_idempotency(instance_id, key.to_string(), req_hash, 202, body.clone());
    }
    runtime.audit.record_security_event(
        "stage_battle_patch",
        "accepted",
        202,
        Some(&session.session_id),
        if session.is_trusted_peer {
            "trusted_peer"
        } else {
            "external_session"
        },
        Some(instance_id),
        Some(&run_id),
        &format!("patchId={patch_id} state={final_state:?}"),
    );
    Ok((202, body))
}

/// Withdraws the caller's own pending staged patch (permitted even during local/safety pause).
pub async fn withdraw_staged_patch(
    runtime: &Arc<AgentConsoleRuntime>,
    dispatcher: &Arc<dyn AgentControlDispatcher>,
    session: &AuthenticatedSession,
    instance_id: &str,
    patch_id: &str,
) -> Result<serde_json::Value, StagingError> {
    let snap = runtime
        .snapshots
        .get_snapshot(instance_id, Some(&runtime.arbiter));
    let native_task_id = snap.native_task_id.unwrap_or(0);
    let receipt = runtime
        .arbiter
        .admit_external_control(
            instance_id,
            &session.session_id,
            Some(native_task_id),
            ExternalControlRequest::WithdrawOwnPatch {
                patch_id: patch_id.to_string(),
            },
            PreconditionExpectation {
                expected_control_epoch: None,
                expected_run_config_revision: None,
                expected_connection_generation: None,
            },
        )
        .map_err(StagingError::Arbiter)?;

    let _ = runtime.paths.remove_staged_patch(patch_id);
    let _ = dispatcher
        .dispatch_cancel_patch(
            instance_id.to_string(),
            native_task_id,
            patch_id.to_string(),
            receipt.command_id.clone(),
        )
        .await;

    runtime.audit.record_security_event(
        "withdraw_staged_patch",
        "cancelled",
        202,
        Some(&session.session_id),
        if session.is_trusted_peer {
            "trusted_peer"
        } else {
            "external_session"
        },
        Some(instance_id),
        snap.run_id.as_deref(),
        &format!("patchId={patch_id}"),
    );

    Ok(serde_json::json!({
        "commandId": receipt.command_id,
        "patchId": patch_id,
        "state": "cancelled",
    }))
}

fn load_session_validation(
    runtime: &AgentConsoleRuntime,
    session: &AuthenticatedSession,
    validation_id: &str,
) -> Result<ValidationRecord, StagingError> {
    let rec = runtime
        .validations
        .get_valid(validation_id, Utc::now())
        .ok_or_else(|| StagingError::ValidationNotFoundOrExpired(validation_id.to_string()))?;
    if rec.session_id != session.session_id {
        return Err(StagingError::ValidationSessionMismatch);
    }
    Ok(rec)
}
