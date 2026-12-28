//! Keep explicit user stops from becoming successful runs on late Maa callbacks.
use crate::commands::types::{TaskOutcome, TaskRunState};
use std::collections::HashMap;

/// An explicitly selected native launcher task may have no saved task-list row.
/// Call only after checking that this exact task is still pending/running.
pub(crate) fn mark_single_requested(state: &mut TaskRunState, task_id: i64) {
    state.record_user_cancelled_id(task_id);
    if let Some(row) = state.mappings.get(&task_id) { state.statuses.insert(row.clone(), "stopped".into()); }
    state.overall_status = Some(if state.statuses.values().any(|s| s == "failed") { "Failed" } else { "Stopped" }.into());
}

#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn mark_requested(state: &mut TaskRunState) {
    let _ = mark_requested_with_results(state, &HashMap::new());
}

/// Mark all active remaining tasks in the current queue (both mapped UI rows and
/// unmapped raw/overlay tasks) as explicitly stopped by the user.
/// Returns all native task IDs recorded into `user_cancelled_ids`.
pub(crate) fn mark_requested_with_results(
    state: &mut TaskRunState,
    task_results: &HashMap<i64, TaskOutcome>,
) -> Vec<i64> {
    // A saved row can belong to several historical/native runs. Snapshot the
    // active queue suffix before changing row statuses, otherwise the first ID
    // marks the shared row stopped and prevents the current ID being recorded.
    let queue_running = state.overall_status.as_deref() == Some("Running");
    let cancelled: Vec<(i64, Option<String>)> = state
        .pending_task_ids
        .iter()
        .skip(state.current_task_index)
        .filter_map(|id| match state.mappings.get(id) {
            Some(selected) => {
                let status = state.statuses.get(selected)?;
                matches!(status.as_str(), "pending" | "running")
                    .then(|| (*id, Some(selected.clone())))
            }
            None => (queue_running
                && !task_results.contains_key(id)
                && !state.fgaa_cancelled_ids.contains(id)
                && !state.user_cancelled_ids.contains(id))
            .then_some((*id, None)),
        })
        .collect();
    let changed = !cancelled.is_empty();
    let mut cancelled_ids = Vec::with_capacity(cancelled.len());
    for (id, selected) in cancelled {
        if let Some(selected) = selected {
            state.statuses.insert(selected, "stopped".into());
        }
        state.record_user_cancelled_id(id);
        cancelled_ids.push(id);
    }
    // Preserve real failures and completed tasks; an explicit stop is neither.
    if changed {
        state.overall_status = Some(
            if state.statuses.values().any(|s| s == "failed")
                || task_results
                    .values()
                    .any(|outcome| *outcome == TaskOutcome::Failed)
            {
                "Failed"
            } else {
                "Stopped"
            }
            .into(),
        );
    }
    cancelled_ids
}

pub(crate) fn callback_message<'a>(
    state: &TaskRunState,
    message: &'a str,
    details: &str,
) -> &'a str {
    if !matches!(message, "Tasker.Task.Succeeded" | "Tasker.Task.Failed") {
        return message;
    }
    let task_id = serde_json::from_str::<serde_json::Value>(details)
        .ok()
        .and_then(|value| value["task_id"].as_i64());
    if task_id.is_some_and(|id| state.user_cancelled_ids.contains(&id)) {
        "Tasker.Task.Cancelled"
    } else {
        message
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn repeated_row_in_queue_records_each_native_cancellation() {
        let mut state = TaskRunState::default();
        state.pending_task_ids = vec![10, 11];
        state.mappings.insert(10, "same-row".into());
        state.mappings.insert(11, "same-row".into());
        state.statuses.insert("same-row".into(), "running".into());
        mark_requested(&mut state);
        for id in [10, 11] {
            assert_eq!(callback_message(&state, "Tasker.Task.Failed", &format!(r#"{{"task_id":{id}}}"#)), "Tasker.Task.Cancelled");
        }
    }

    #[test]
    fn retrying_same_row_does_not_cancel_historical_native_tasks() {
        let mut state = TaskRunState::default();
        state.pending_task_ids = vec![10, 11, 12];
        state.current_task_index = 2;
        for id in [10, 11, 12] { state.mappings.insert(id, "same-row".into()); }
        state.statuses.insert("same-row".into(), "running".into());
        mark_requested(&mut state);
        mark_requested(&mut state);
        assert_eq!(state.user_cancelled_ids, vec![12]);
        assert_eq!(state.overall_status.as_deref(), Some("Stopped"));
        assert_eq!(callback_message(&state, "Tasker.Task.Failed", r#"{"task_id":12}"#), "Tasker.Task.Cancelled");
        assert_eq!(callback_message(&state, "Tasker.Task.Failed", r#"{"task_id":10}"#), "Tasker.Task.Failed");
    }
    #[test]
    fn native_task_without_a_saved_row_keeps_its_cancelled_terminal_status() {
        let mut state = TaskRunState::default();
        state.overall_status = Some("Succeeded".into());
        mark_single_requested(&mut state, 42);
        mark_single_requested(&mut state, 42);
        assert_eq!(state.user_cancelled_ids, vec![42]);
        assert_eq!(state.overall_status.as_deref(), Some("Stopped"));
        assert_eq!(callback_message(&state, "Tasker.Task.Succeeded", r#"{"task_id":42}"#), "Tasker.Task.Cancelled");
        assert_eq!(callback_message(&state, "Tasker.Task.Succeeded", r#"{"task_id":43}"#), "Tasker.Task.Succeeded");
    }

    #[test]
    fn stop_preserves_completed_tasks_and_classifies_late_callbacks() {
        let mut state = TaskRunState::default();
        state.overall_status = Some("Running".into());
        for (id, status) in [(1, "succeeded"), (2, "running"), (3, "pending")] {
            state.pending_task_ids.push(id);
            state.mappings.insert(id, id.to_string());
            state.statuses.insert(id.to_string(), status.into());
        }
        mark_requested(&mut state);
        mark_requested(&mut state);
        assert_eq!(state.statuses["1"], "succeeded");
        assert_eq!(state.statuses["2"], "stopped");
        assert_eq!(state.statuses["3"], "stopped");
        assert_eq!(state.user_cancelled_ids.len(), 2);
        assert_eq!(state.overall_status.as_deref(), Some("Stopped"));
        for message in ["Tasker.Task.Succeeded", "Tasker.Task.Failed"] {
            assert_eq!(
                callback_message(&state, message, r#"{"task_id":2}"#),
                "Tasker.Task.Cancelled"
            );
            assert_eq!(
                callback_message(&state, message, r#"{"task_id":1}"#),
                message
            );
            assert_eq!(
                callback_message(&state, message, r#"{"task_id":99}"#),
                message
            );
            assert_eq!(callback_message(&state, message, "invalid"), message);
        }
        // A replacement run has no old stop intent.
        assert_eq!(
            callback_message(
                &TaskRunState::default(),
                "Tasker.Task.Succeeded",
                r#"{"task_id":4}"#
            ),
            "Tasker.Task.Succeeded"
        );
    }

    #[test]
    fn stop_after_completion_does_not_turn_success_into_failure() {
        let mut state = TaskRunState::default();
        state.overall_status = Some("Succeeded".into());
        mark_requested(&mut state);
        assert_eq!(state.overall_status.as_deref(), Some("Succeeded"));
    }

    #[test]
    fn stop_does_not_hide_an_existing_failure() {
        let mut state = TaskRunState::default();
        for (id, status) in [(1, "failed"), (2, "running")] {
            state.pending_task_ids.push(id);
            state.mappings.insert(id, id.to_string());
            state.statuses.insert(id.to_string(), status.into());
        }
        mark_requested(&mut state);
        assert_eq!(state.statuses["1"], "failed");
        assert_eq!(state.statuses["2"], "stopped");
        assert_eq!(state.user_cancelled_ids, vec![2]);
        assert_eq!(state.overall_status.as_deref(), Some("Failed"));
    }

    #[test]
    fn mark_requested_with_results_records_unmapped_pending_tasks_only() {
        let mut state = TaskRunState::default();
        state.overall_status = Some("Running".into());
        state.pending_task_ids = vec![1, 2, 3];
        state.mappings.insert(1, "row-1".into());
        state.statuses.insert("row-1".into(), "succeeded".into());
        let mut results = HashMap::new();
        results.insert(1, TaskOutcome::Succeeded);
        results.insert(2, TaskOutcome::Succeeded); // unmapped & already finished

        let cancelled = mark_requested_with_results(&mut state, &results);
        assert_eq!(cancelled, vec![3]);
        assert_eq!(state.user_cancelled_ids, vec![3]);
        assert_eq!(state.overall_status.as_deref(), Some("Stopped"));
        assert_eq!(
            callback_message(&state, "Tasker.Task.Succeeded", r#"{"task_id":3}"#),
            "Tasker.Task.Cancelled"
        );
        assert_eq!(
            callback_message(&state, "Tasker.Task.Succeeded", r#"{"task_id":2}"#),
            "Tasker.Task.Succeeded"
        );
    }
}
