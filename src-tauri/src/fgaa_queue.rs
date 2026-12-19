//! FGA failures stop the remaining queue; never apply an old run's failure to a new run.
use crate::commands::types::TaskRunState;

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
            | "FGAA_SupportImageMaker"
            | "FGAA_ServantLevel"
            | "FGAA_CEBomb"
    )
}

pub(crate) fn is_historical(state: &TaskRunState, task_id: i64) -> bool {
    state.pending_task_ids.iter().take(state.current_task_index).any(|id| *id == task_id)
}

pub(crate) fn is_active(state: &TaskRunState, task_id: i64) -> bool {
    state.overall_status.as_deref() == Some("Running")
        && state.pending_task_ids.iter().skip(state.current_task_index).any(|id| *id == task_id)
        && state
            .mappings
            .get(&task_id)
            .and_then(|id| state.statuses.get(id))
            .is_some_and(|status| status == "pending" || status == "running")
}

pub(crate) fn abort(state: &mut TaskRunState, task_id: i64) -> bool {
    if !is_active(state, task_id) {
        return false;
    }
    // Snapshot before mutating statuses: several native tasks can share a row.
    let active: Vec<_> = state.pending_task_ids.iter().skip(state.current_task_index)
        .filter_map(|id| {
            let selected = state.mappings.get(id)?;
            let status = state.statuses.get(selected)?;
            matches!(status.as_str(), "pending" | "running").then(|| (*id, selected.clone()))
        }).collect();
    for (id, selected) in active {
        state.statuses.insert(selected, "failed".into());
        if !state.fgaa_cancelled_ids.contains(&id) { state.fgaa_cancelled_ids.push(id); }
    }
    state.overall_status = Some("Failed".to_string());
    true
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
}
