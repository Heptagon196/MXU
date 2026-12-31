//! FGA failures stop the remaining queue; never apply an old run's failure to a new run.
//! Also tracks clean `stop_queue_after_battle` requests (P4-7b1) so stopping subsequent queued
//! tasks after a clean battle completion NEVER reuses failure-propagation `abort()`.
use crate::commands::types::{TaskOutcome, TaskRunState};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

static STOP_QUEUE_AFTER_BATTLE: OnceLock<Mutex<HashMap<String, Option<i64>>>> = OnceLock::new();

fn stop_queue_map() -> &'static Mutex<HashMap<String, Option<i64>>> {
    STOP_QUEUE_AFTER_BATTLE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Arms clean queue termination after the current battle finishes (optionally scoped to `native_task_id`).
pub(crate) fn arm_stop_queue_after_battle(instance_id: &str, native_task_id: Option<i64>) {
    let mut map = stop_queue_map().lock().unwrap_or_else(|e| e.into_inner());
    map.insert(instance_id.to_string(), native_task_id);
}

/// Clears any pending clean queue-stop flag for `instance_id`.
pub(crate) fn clear_stop_queue_after_battle(instance_id: &str) {
    let mut map = stop_queue_map().lock().unwrap_or_else(|e| e.into_inner());
    map.remove(instance_id);
}

/// Consumes an armed `stop_queue_after_battle` flag when `completed_task_id` finishes cleanly.
pub(crate) fn take_stop_queue_after_battle(instance_id: &str, completed_task_id: i64) -> bool {
    let mut map = stop_queue_map().lock().unwrap_or_else(|e| e.into_inner());
    match map.get(instance_id).copied() {
        Some(None) => {
            map.remove(instance_id);
            true
        }
        Some(Some(expected)) if expected == completed_task_id => {
            map.remove(instance_id);
            true
        }
        _ => false,
    }
}

/// Stops remaining queued items cleanly after `completed_task_id` succeeded (Section 5.3).
/// Unlike `abort()`, this marks `completed_task_id` as `"succeeded"`, remaining pending items as
/// `"stopped"` (never `"failed"`), and preserves `overall_status = Some("Succeeded")`.
pub(crate) fn stop_remaining_queue_cleanly(state: &mut TaskRunState, completed_task_id: i64) -> bool {
    if !is_active(state, completed_task_id) {
        return false;
    }
    if let Some(selected) = state.mappings.get(&completed_task_id).cloned() {
        state.statuses.insert(selected, "succeeded".into());
    }
    let remaining: Vec<(i64, Option<String>)> = state
        .pending_task_ids
        .iter()
        .skip(state.current_task_index)
        .copied()
        .filter(|&id| id != completed_task_id)
        .map(|id| (id, state.mappings.get(&id).cloned()))
        .collect();
    for (id, selected) in remaining {
        if let Some(sel) = selected {
            if state
                .statuses
                .get(&sel)
                .is_some_and(|s| s == "pending" || s == "running")
            {
                state.statuses.insert(sel, "stopped".into());
            }
        }
        state.record_user_cancelled_id(id);
    }
    state.overall_status = Some("Succeeded".to_string());
    true
}

pub(crate) fn completed(detail: &maa_framework::common::TaskDetail) -> bool {
    !detail.nodes.is_empty()
        && detail.nodes.iter().all(|node| {
            node.as_ref().is_some_and(|node| {
                node.completed && node.action.as_ref().is_some_and(|action| action.success)
            })
        })
}

pub(crate) fn is_fgaa_entry(entry: &str) -> bool {
    matches!(
        entry,
        "FGAA_Detect"
            | "FGAA_Battle"
            | "FGAA_Navigate"
            | "FGAA_StartGame"
            | "FGAA_FP"
            | "FGAA_Lottery"
            | "FGAA_PresentBox"
            | "FGAA_ClaimMailbox"
            | "FGAA_SupportImageMaker"
            | "FGAA_ServantLevel"
            | "FGAA_CEBomb"
            | "FGAA_AccountScan"
    )
}

pub(crate) fn is_historical(state: &TaskRunState, task_id: i64) -> bool {
    state.pending_task_ids.iter().take(state.current_task_index).any(|id| *id == task_id)
}

pub(crate) fn is_active(state: &TaskRunState, task_id: i64) -> bool {
    is_active_with_results(state, &HashMap::new(), task_id)
}

pub(crate) fn is_active_with_results(
    state: &TaskRunState,
    task_results: &HashMap<i64, TaskOutcome>,
    task_id: i64,
) -> bool {
    if state.overall_status.as_deref() != Some("Running")
        || !state
            .pending_task_ids
            .iter()
            .skip(state.current_task_index)
            .any(|id| *id == task_id)
        || state.fgaa_cancelled_ids.contains(&task_id)
        || state.user_cancelled_ids.contains(&task_id)
    {
        return false;
    }
    match state.mappings.get(&task_id) {
        Some(selected) => state
            .statuses
            .get(selected)
            .is_some_and(|status| status == "pending" || status == "running"),
        None => !task_results.contains_key(&task_id),
    }
}

#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn abort(state: &mut TaskRunState, task_id: i64) -> bool {
    !abort_with_results(state, &HashMap::new(), task_id).is_empty()
}

/// Abort all active remaining tasks in the current queue (both mapped and unmapped).
/// Returns the native task IDs marked as FGAA-aborted, or empty if `task_id` was not active.
pub(crate) fn abort_with_results(
    state: &mut TaskRunState,
    task_results: &HashMap<i64, TaskOutcome>,
    task_id: i64,
) -> Vec<i64> {
    if !is_active_with_results(state, task_results, task_id) {
        return Vec::new();
    }
    // Snapshot before mutating statuses: several native tasks can share a row.
    let active: Vec<(i64, Option<String>)> = state
        .pending_task_ids
        .iter()
        .skip(state.current_task_index)
        .filter_map(|id| match state.mappings.get(id) {
            Some(selected) => {
                let status = state.statuses.get(selected)?;
                matches!(status.as_str(), "pending" | "running")
                    .then(|| (*id, Some(selected.clone())))
            }
            None => (!task_results.contains_key(id)
                && !state.fgaa_cancelled_ids.contains(id)
                && !state.user_cancelled_ids.contains(id))
            .then_some((*id, None)),
        })
        .collect();
    let mut aborted_ids = Vec::with_capacity(active.len());
    for (id, selected) in active {
        if let Some(selected) = selected {
            state.statuses.insert(selected, "failed".into());
        }
        state.record_fgaa_cancelled_id(id);
        aborted_ids.push(id);
    }
    state.overall_status = Some("Failed".to_string());
    aborted_ids
}

#[cfg(test)]
mod tests {
    use super::*;
    fn repeated_row_state() -> TaskRunState {
        let mut state = TaskRunState::default();
        state.overall_status = Some("Running".into());
        state.pending_task_ids = vec![10, 11, 12];
        state.current_task_index = 1;
        for id in [10, 11, 12] { state.mappings.insert(id, "retry".into()); }
        state.statuses.insert("retry".into(), "running".into());
        state
    }

    #[test]
    fn historical_failure_cannot_abort_a_retry_of_the_same_row() {
        let mut state = repeated_row_state();
        assert!(is_historical(&state, 10));
        assert!(!is_historical(&state, 11));
        assert!(!is_historical(&state, 12));
        assert!(!is_historical(&state, 99));
        assert!(!abort(&mut state, 10));
        assert_eq!(state.overall_status.as_deref(), Some("Running"));
        assert_eq!(state.statuses["retry"], "running");
        assert!(state.fgaa_cancelled_ids.is_empty());
    }

    #[test]
    fn failure_records_all_active_native_ids_for_a_shared_row() {
        let mut state = repeated_row_state();
        assert!(abort(&mut state, 11));
        let mut cancelled = state.fgaa_cancelled_ids.clone();
        cancelled.sort_unstable();
        assert_eq!(cancelled, vec![11, 12]);
        assert_eq!(state.statuses["retry"], "failed");
        assert_eq!(state.overall_status.as_deref(), Some("Failed"));
        assert!(!abort(&mut state, 11));
        assert_eq!(state.fgaa_cancelled_ids.len(), 2);
    }
    #[test]
    fn every_published_fga_action_uses_failure_handling() {
        let pipeline: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../resources/mxu/resource/pipeline/fgaa.json"
        )).unwrap();
        for (entry, node) in pipeline.as_object().unwrap() {
            if node["custom_action"] == "FGAA_RUN" {
                assert!(is_fgaa_entry(entry), "Unprotected published FGA task: {entry}");
            }
        }
        assert!(is_fgaa_entry("FGAA_StartGame"));
        assert!(!is_fgaa_entry("ordinary_task"));
    }
    #[test]
    fn native_success_status_is_insufficient_without_completed_action() {
        use maa_framework::common::{
            ActionDetail, ActionEnum, MaaStatus, NodeDetail, Rect, TaskDetail,
        };
        let mut detail = TaskDetail {
            entry: "FGAA_FP".into(),
            node_id_list: vec![1],
            status: MaaStatus::SUCCEEDED,
            nodes: vec![Some(NodeDetail {
                node_name: "FGAA_FP".into(),
                reco_id: 2,
                act_id: 3,
                recognition: None,
                completed: true,
                action: Some(ActionDetail {
                    action_id: 3,
                    node_name: "FGAA_FP".into(),
                    action: ActionEnum::Custom,
                    box_rect: Rect::default(),
                    success: true,
                    detail: serde_json::json!({}),
                }),
            })],
        };
        assert!(completed(&detail));
        detail.nodes[0]
            .as_mut()
            .unwrap()
            .action
            .as_mut()
            .unwrap()
            .success = false;
        assert!(!completed(&detail));
        detail.nodes[0].as_mut().unwrap().action = None;
        assert!(!completed(&detail));
        detail.nodes[0] = None;
        assert!(!completed(&detail));
        detail.nodes.clear();
        assert!(!completed(&detail));
    }
    #[test]
    fn failure_preserves_finished_tasks_and_rejects_stale_ids() {
        let mut state = TaskRunState::default();
        state.overall_status = Some("Running".into());
        for (id, status) in [(1, "succeeded"), (2, "running"), (3, "pending")] {
            state.pending_task_ids.push(id);
            state.mappings.insert(id, id.to_string());
            state.statuses.insert(id.to_string(), status.into());
        }
        assert!(!abort(&mut state, 99));
        assert!(!abort(&mut state, 1));
        assert!(abort(&mut state, 2));
        assert_eq!(state.statuses["1"], "succeeded");
        assert_eq!(state.statuses["2"], "failed");
        assert_eq!(state.statuses["3"], "failed");
        assert_eq!(state.fgaa_cancelled_ids.len(), 2);
        assert!(!abort(&mut state, 2));
        assert!(!is_fgaa_entry("ordinary_task"));
        assert!(is_fgaa_entry("FGAA_FP"));
    }

    #[test]
    fn clean_stop_queue_after_battle_completes_without_failure_propagation() {
        let mut state = TaskRunState::default();
        state.overall_status = Some("Running".into());
        for (id, status) in [(101, "running"), (102, "pending"), (103, "pending")] {
            state.pending_task_ids.push(id);
            state.mappings.insert(id, format!("task-{id}"));
            state.statuses.insert(format!("task-{id}"), status.into());
        }
        arm_stop_queue_after_battle("inst-clean", Some(101));
        assert!(!take_stop_queue_after_battle("inst-clean", 999));
        assert!(take_stop_queue_after_battle("inst-clean", 101));
        assert!(!take_stop_queue_after_battle("inst-clean", 101));

        assert!(stop_remaining_queue_cleanly(&mut state, 101));
        assert_eq!(state.statuses["task-101"], "succeeded");
        assert_eq!(state.statuses["task-102"], "stopped");
        assert_eq!(state.statuses["task-103"], "stopped");
        assert_eq!(state.overall_status.as_deref(), Some("Succeeded"));
        assert!(state.fgaa_cancelled_ids.is_empty());
        assert_eq!(state.user_cancelled_ids, vec![102, 103]);
    }

    #[test]
    fn unmapped_fgaa_tasks_are_active_and_respect_finished_results() {
        let mut state = TaskRunState::default();
        state.overall_status = Some("Running".into());
        state.pending_task_ids = vec![1, 2, 3];
        let mut results = HashMap::new();
        results.insert(1, TaskOutcome::Succeeded);

        assert!(!is_active_with_results(&state, &results, 1));
        assert!(is_active_with_results(&state, &results, 2));
        assert!(is_active_with_results(&state, &results, 3));

        let aborted = abort_with_results(&mut state, &results, 2);
        assert_eq!(aborted, vec![2, 3]);
        assert_eq!(state.fgaa_cancelled_ids, vec![2, 3]);
        assert_eq!(state.overall_status.as_deref(), Some("Failed"));
        assert!(abort_with_results(&mut state, &results, 2).is_empty());
    }
}
