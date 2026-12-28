//! 类型定义
//!
//! 包含 Tauri 命令使用的数据结构和枚举

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::path::PathBuf;
use std::process::Child;
use std::sync::atomic::AtomicU64;
use std::sync::{Arc, Mutex};
use std::time::Instant;

pub(crate) use super::run_completion::TaskOutcome;
use serde::{Deserialize, Serialize};

use maa_framework::agent_client::AgentClient;
use maa_framework::controller::Controller;
use maa_framework::resource::Resource;
use maa_framework::tasker::Tasker;

// ============================================================================
// 数据类型定义
// ============================================================================

/// ADB 设备信息
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AdbDevice {
    pub name: String,
    pub adb_path: String,
    pub address: String,
    #[serde(with = "u64_as_string")]
    pub screencap_methods: u64,
    #[serde(with = "u64_as_string")]
    pub input_methods: u64,
    pub config: String,
}

/// 将 u64 序列化/反序列化为字符串，避免 JavaScript 精度丢失
mod u64_as_string {
    use serde::{self, Deserialize, Deserializer, Serializer};

    pub fn serialize<S>(value: &u64, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        serializer.serialize_str(&value.to_string())
    }

    pub fn deserialize<'de, D>(deserializer: D) -> Result<u64, D::Error>
    where
        D: Deserializer<'de>,
    {
        let s = String::deserialize(deserializer)?;
        s.parse::<u64>().map_err(serde::de::Error::custom)
    }
}

/// Win32 窗口信息
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Win32Window {
    pub handle: u64,
    pub class_name: String,
    pub window_name: String,
}

/// gamescope 实例（同一 display 上的截图节点 + libei 输入 socket）
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GamescopeInstance {
    pub display_no: u32,
    pub pipewire_node_id: u32,
    pub eis_socket_path: String,
}

/// 控制器类型
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(tag = "type")]
pub enum ControllerConfig {
    AndroidNative {
        capture_session: i32,
        #[serde(default)]
        display_short_side: Option<i32>,
    },
    Adb {
        adb_path: String,
        address: String,
        screencap_methods: String, // u64 作为字符串传递，避免 JS 精度丢失
        input_methods: String,     // u64 作为字符串传递
        config: String,
        #[serde(default)]
        display_short_side: Option<i32>,
        #[serde(default)]
        display_long_side: Option<i32>,
        #[serde(default)]
        display_expand: Option<[i32; 2]>,
        #[serde(default)]
        display_raw: Option<bool>,
    },
    HarmonyOS {
        name: String,
        hdc_path: String,
        hdc_serial: String,
        #[serde(default)]
        display_short_side: Option<i32>,
        #[serde(default)]
        display_long_side: Option<i32>,
        #[serde(default)]
        display_expand: Option<[i32; 2]>,
        #[serde(default)]
        display_raw: Option<bool>,
    },
    Browser {
        name: String,
        target_id: String,
        endpoint: Option<String>,
        executable: Option<String>,
        user_data_dir: Option<String>,
        #[serde(default)]
        display_short_side: Option<i32>,
        #[serde(default)]
        display_long_side: Option<i32>,
        #[serde(default)]
        display_expand: Option<[i32; 2]>,
        #[serde(default)]
        display_raw: Option<bool>,
    },
    Win32Deferred {
        name: String,
        screencap_method: u64,
        mouse_method: u64,
        keyboard_method: u64,
        #[serde(default)]
        display_short_side: Option<i32>,
        #[serde(default)]
        display_long_side: Option<i32>,
        #[serde(default)]
        display_expand: Option<[i32; 2]>,
        #[serde(default)]
        display_raw: Option<bool>,
    },
    Win32ChildSession {
        name: String,
        #[serde(default)]
        display_short_side: Option<i32>,
        #[serde(default)]
        display_long_side: Option<i32>,
        #[serde(default)]
        display_expand: Option<[i32; 2]>,
        #[serde(default)]
        display_raw: Option<bool>,
    },
    Win32 {
        handle: std::num::NonZeroU64,
        screencap_method: u64,
        mouse_method: u64,
        keyboard_method: u64,
        #[serde(default)]
        display_short_side: Option<i32>,
        #[serde(default)]
        display_long_side: Option<i32>,
        #[serde(default)]
        display_expand: Option<[i32; 2]>,
        #[serde(default)]
        display_raw: Option<bool>,
    },
    MacOS {
        handle: u64,
        screencap_method: u64,
        input_method: u64,
        #[serde(default)]
        display_short_side: Option<i32>,
        #[serde(default)]
        display_long_side: Option<i32>,
        #[serde(default)]
        display_expand: Option<[i32; 2]>,
        #[serde(default)]
        display_raw: Option<bool>,
    },
    Gamepad {
        handle: u64,
        #[serde(default)]
        gamepad_type: Option<String>,
        #[serde(default)]
        screencap_method: Option<u64>,
        #[serde(default)]
        display_short_side: Option<i32>,
        #[serde(default)]
        display_long_side: Option<i32>,
        #[serde(default)]
        display_expand: Option<[i32; 2]>,
        #[serde(default)]
        display_raw: Option<bool>,
    },
    #[serde(rename = "IOS")]
    Ios {
        udid: String,
        #[serde(default)]
        connection: super::ios::Transport,
        screencap: Option<String>,
        #[serde(default)]
        config: serde_json::Map<String, serde_json::Value>,
        #[serde(default)]
        display_short_side: Option<i32>,
        #[serde(default)]
        display_long_side: Option<i32>,
        #[serde(default)]
        display_expand: Option<[i32; 2]>,
        #[serde(default)]
        display_raw: Option<bool>,
    },
    PlayCover {
        address: String,
        #[serde(default)]
        uuid: Option<String>,
        #[serde(default)]
        display_short_side: Option<i32>,
        #[serde(default)]
        display_long_side: Option<i32>,
        #[serde(default)]
        display_expand: Option<[i32; 2]>,
        #[serde(default)]
        display_raw: Option<bool>,
    },
    Custom {
        name: String,
        #[serde(default)]
        display_short_side: Option<i32>,
        #[serde(default)]
        display_long_side: Option<i32>,
        #[serde(default)]
        display_expand: Option<[i32; 2]>,
        #[serde(default)]
        display_raw: Option<bool>,
    },
    /// Linux 原生控制器（截图：Wlr/PipeWire，输入：Wlr/UInput/Libei）
    Linux {
        screencap_method: u64,
        input_method: u64,
        #[serde(default)]
        pipewire_source: Option<String>,
        #[serde(default)]
        wlr_socket_path: Option<String>,
        #[serde(default)]
        weston_socket_path: Option<String>,
        #[serde(default)]
        pw_socket_fd: Option<i32>,
        #[serde(default)]
        pw_node_id: Option<u32>,
        #[serde(default)]
        uinput_path: Option<String>,
        #[serde(default)]
        uinput_screen_width: Option<i32>,
        #[serde(default)]
        uinput_screen_height: Option<i32>,
        #[serde(default)]
        eis_socket_path: Option<String>,
        #[serde(default)]
        use_win32_vk_code: Option<bool>,
        #[serde(default)]
        display_short_side: Option<i32>,
        #[serde(default)]
        display_long_side: Option<i32>,
        #[serde(default)]
        display_expand: Option<[i32; 2]>,
        #[serde(default)]
        display_raw: Option<bool>,
    },
}

impl ControllerConfig {
    pub fn display_options(&self) -> super::controller_display::DisplayOptions {
        match self {
            Self::AndroidNative {
                display_short_side, ..
            } => super::controller_display::DisplayOptions {
                short: *display_short_side,
                long: None,
                expand: None,
                raw: None,
            },
            Self::Adb {
                display_short_side,
                display_long_side,
                display_expand,
                display_raw,
                ..
            }
            | Self::HarmonyOS {
                display_short_side,
                display_long_side,
                display_expand,
                display_raw,
                ..
            }
            | Self::Browser {
                display_short_side,
                display_long_side,
                display_expand,
                display_raw,
                ..
            }
            | Self::Win32Deferred {
                display_short_side,
                display_long_side,
                display_expand,
                display_raw,
                ..
            }
            | Self::Win32ChildSession {
                display_short_side,
                display_long_side,
                display_expand,
                display_raw,
                ..
            }
            | Self::Win32 {
                display_short_side,
                display_long_side,
                display_expand,
                display_raw,
                ..
            }
            | Self::MacOS {
                display_short_side,
                display_long_side,
                display_expand,
                display_raw,
                ..
            }
            | Self::Gamepad {
                display_short_side,
                display_long_side,
                display_expand,
                display_raw,
                ..
            }
            | Self::Ios {
                display_short_side,
                display_long_side,
                display_expand,
                display_raw,
                ..
            }
            | Self::PlayCover {
                display_short_side,
                display_long_side,
                display_expand,
                display_raw,
                ..
            }
            | Self::Custom {
                display_short_side,
                display_long_side,
                display_expand,
                display_raw,
                ..
            }
            | Self::Linux {
                display_short_side,
                display_long_side,
                display_expand,
                display_raw,
                ..
            } => super::controller_display::DisplayOptions {
                short: *display_short_side,
                long: *display_long_side,
                expand: *display_expand,
                raw: *display_raw,
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        ControllerConfig, ControllerEventSubscribers, InstanceRuntime, MaaCallbackEvent,
        TaskOutcome,
    };

    #[test]
    fn idle_submission_clears_cancelled_queue_even_without_an_idle_state_query() {
        let mut instance = InstanceRuntime::default();
        instance.stop_in_progress = true;
        instance.stop_started_at = Some(std::time::Instant::now());
        // Task 2 was cancelled before it could emit a terminal callback.
        instance.task_run_state.pending_task_ids = vec![1, 2];
        instance.task_results.insert(1, TaskOutcome::Failed);
        instance
            .task_run_state
            .statuses
            .insert("old".to_string(), "failed".to_string());
        let coordinator = std::sync::Arc::clone(&instance.run_completion);
        let _permit = coordinator.acquire_start();
        assert!(instance.is_running()); // Startup itself counts as running.
        assert!(instance.prepare_submission(false).unwrap()); // Must inspect true Tasker idle.
        assert!(!instance.stop_in_progress);
        assert!(instance.stop_started_at.is_none());
        assert!(instance.task_run_state.pending_task_ids.is_empty());
        assert!(instance.task_results.is_empty());
        assert_eq!(
            instance.task_run_state.statuses.get("old").unwrap(),
            "failed"
        );
        instance.task_run_state.pending_task_ids.push(3);
        instance.task_results.insert(3, TaskOutcome::Succeeded);
        assert_eq!(
            super::super::run_completion::task_queue_result(
                &instance.task_run_state.pending_task_ids,
                &instance.task_results,
            ),
            Some(true)
        );
    }

    #[test]
    fn resetting_an_active_queue_is_rejected_without_losing_old_tasks() {
        let mut instance = InstanceRuntime::default();
        instance.task_ids = vec![1, 2];
        instance.task_run_state.pending_task_ids = vec![1, 2];
        instance.task_results.insert(1, TaskOutcome::Succeeded);
        instance.task_run_state.overall_status = Some("Running".to_string());
        instance.run_completion.reset();
        let generation = instance.run_completion.generation();

        assert_eq!(
            instance.prepare_submission_for(true, true).unwrap_err(),
            "TASK_QUEUE_ALREADY_RUNNING"
        );
        assert_eq!(instance.task_ids, [1, 2]);
        assert_eq!(instance.task_run_state.pending_task_ids, [1, 2]);
        assert_eq!(instance.task_results.get(&1), Some(&TaskOutcome::Succeeded));
        assert_eq!(instance.queue_result(), None);
        assert_eq!(instance.run_completion.generation(), generation);

        // An explicit append belongs to the same run and retains earlier IDs.
        assert!(!instance.prepare_submission_for(true, false).unwrap());
        instance.task_run_state.pending_task_ids.push(3);
        instance.task_results.insert(3, TaskOutcome::Succeeded);
        assert_eq!(instance.queue_result(), None);
        instance.task_results.insert(2, TaskOutcome::Failed);
        assert_eq!(instance.queue_result(), Some(false));
        assert_eq!(instance.run_completion.generation(), generation);

        instance.stop_in_progress = true;
        assert_eq!(
            instance.prepare_submission_for(true, false).unwrap_err(),
            "TASKER_STOPPING"
        );
        assert_eq!(instance.task_run_state.pending_task_ids, [1, 2, 3]);
    }

    #[test]
    fn empty_and_rejected_submissions_complete_without_framework_callbacks() {
        for rejected in [false, true] {
            let mut instance = InstanceRuntime::default();
            let coordinator = std::sync::Arc::clone(&instance.run_completion);
            let startup = coordinator.acquire_start();
            instance.prepare_submission(false).unwrap();
            // No post_task succeeded, so there is no terminal event to wait for.
            instance.submission_failed = rejected;
            let result = instance.queue_result().unwrap();
            assert_eq!(result, !rejected);
            let (_, completion) = instance.begin_completion(result).unwrap();
            assert!(instance.is_running());
            assert!(instance.begin_completion(result).is_none());
            drop(startup);
            let events = std::cell::RefCell::new(Vec::new());
            completion.finish_when_idle(
                || false,
                || events.borrow_mut().push("cleanup"),
                || events.borrow_mut().push("completed"),
            );
            assert!(!instance.is_running());
            assert_eq!(*events.borrow(), ["cleanup", "completed"]);
            assert_eq!(
                instance.task_run_state.overall_status.as_deref(),
                Some(if rejected { "Failed" } else { "Succeeded" })
            );
        }
    }

    #[test]
    fn rejected_posts_make_a_partially_submitted_queue_fail_after_the_rest_finish() {
        let mut instance = InstanceRuntime::default();
        instance.prepare_submission(false).unwrap();
        instance.task_run_state.pending_task_ids.push(7);
        instance.submission_failed = true;
        assert_eq!(instance.queue_result(), None);
        instance.task_results.insert(7, TaskOutcome::Succeeded);
        assert_eq!(instance.queue_result(), Some(false));
        // Failure does not leak into a later run.
        instance.prepare_submission(false).unwrap();
        assert!(!instance.submission_failed);
    }

    #[test]
    fn cancellation_can_finish_without_any_terminal_task_callback() {
        let mut instance = InstanceRuntime::default();
        instance.prepare_submission(false).unwrap();
        instance.task_run_state.pending_task_ids = vec![1, 2, 3];
        instance.task_results.insert(1, TaskOutcome::Succeeded);
        instance.task_run_state.statuses.extend([
            ("A".into(), "succeeded".into()),
            ("B".into(), "running".into()),
            ("C".into(), "pending".into()),
        ]);
        let (_, completion) = instance.begin_stop().unwrap();
        assert_eq!(instance.task_run_state.statuses["A"], "succeeded");
        assert_eq!(instance.task_run_state.statuses["B"], "cancelled");
        assert_eq!(instance.task_run_state.statuses["C"], "cancelled");
        assert!(instance.is_running());
        assert_eq!(
            instance.task_run_state.overall_status.as_deref(),
            Some("Failed")
        );
        completion.finish_when_idle(|| false, || {}, || {});
        assert!(!instance.is_running());
        assert!(!completion.begin());
    }

    #[test]
    fn abandoned_queue_cannot_be_reset_and_stays_idle_after_stop_flag_is_cleared() {
        let mut instance = InstanceRuntime::default();
        instance.prepare_submission(false).unwrap();
        instance.task_run_state.pending_task_ids = vec![1, 2];
        instance.task_run_state.overall_status = Some("Running".into());
        instance.task_results.insert(1, TaskOutcome::Succeeded);
        let generation = instance.run_completion.generation();
        assert!(
            instance.is_running(),
            "native idle does not finish abandoned accepted IDs"
        );
        assert_eq!(
            instance.prepare_submission(false).unwrap_err(),
            "TASK_QUEUE_ABANDONED"
        );
        assert_eq!(instance.run_completion.generation(), generation);
        assert_eq!(instance.task_run_state.pending_task_ids, [1, 2]);

        let (_, finishing) = instance.begin_stop().unwrap();
        finishing.finish_when_idle(|| false, || {}, || {});
        for _ in 0..3 {
            assert!(!instance.is_running());
            // The desktop and HTTP snapshot handlers clear this transient flag.
            instance.stop_in_progress = false;
            instance.stop_started_at = None;
        }
        assert_eq!(
            instance.task_run_state.overall_status.as_deref(),
            Some("Failed")
        );
        assert!(instance.prepare_submission(false).unwrap());
        assert_ne!(instance.run_completion.generation(), generation);
    }

    #[test]
    fn cancellation_before_tasker_setup_is_not_cleared_by_preparation() {
        let mut instance = InstanceRuntime::default();
        let completion = std::sync::Arc::clone(&instance.run_completion);
        let startup = completion.acquire_start();
        assert!(completion.cancel_submission());
        instance.stop_in_progress = true;
        let (_, finishing) = instance.begin_completion(false).unwrap();
        assert_eq!(
            instance.prepare_submission(true).unwrap_err(),
            "TASKER_STOPPING"
        );
        assert!(instance.stop_in_progress);
        assert!(instance.tasker.is_none());
        drop(startup);
        finishing.finish_when_idle(|| false, || {}, || {});
        let _next = completion.acquire_start();
        instance.prepare_submission(true).unwrap();
        assert!(!instance.stop_in_progress);
        assert!(!completion.submission_cancelled());
    }

    use std::sync::{Arc, Mutex};

    #[test]
    fn shared_controller_callbacks_follow_subscription_lifecycle() {
        let subscribers = ControllerEventSubscribers::default();
        let received = Arc::new(Mutex::new(Vec::new()));
        for instance_id in ["adb-a", "adb-b"] {
            let received = Arc::clone(&received);
            subscribers.subscribe(
                instance_id,
                Arc::new(move |message, details| {
                    received.lock().unwrap().push((
                        instance_id,
                        message.to_string(),
                        details.to_string(),
                    ));
                }),
            );
        }
        subscribers.emit("Controller.Action.Succeeded", r#"{"ctrl_id":1}"#);
        let mut first = received.lock().unwrap().drain(..).collect::<Vec<_>>();
        first.sort();
        assert_eq!(
            first.iter().map(|event| event.0).collect::<Vec<_>>(),
            ["adb-a", "adb-b"]
        );
        assert!(
            first
                .iter()
                .all(|event| event.1 == "Controller.Action.Succeeded"
                    && event.2 == r#"{"ctrl_id":1}"#)
        );

        // A switched controllers (or was destroyed); the shared handle still belongs to B.
        subscribers.unsubscribe("adb-a");
        subscribers.emit("Controller.Action.Failed", "{}");
        assert_eq!(
            *received.lock().unwrap(),
            [(
                "adb-b",
                "Controller.Action.Failed".to_string(),
                "{}".to_string()
            )]
        );
    }

    #[test]
    fn controller_subscriber_can_unsubscribe_during_callback() {
        let subscribers = Arc::new(ControllerEventSubscribers::default());
        let weak_subscribers = Arc::downgrade(&subscribers);
        let calls = Arc::new(Mutex::new(0));
        let callback_calls = Arc::clone(&calls);
        subscribers.subscribe(
            "adb-a",
            Arc::new(move |_, _| {
                *callback_calls.lock().unwrap() += 1;
                weak_subscribers.upgrade().unwrap().unsubscribe("adb-a");
            }),
        );
        subscribers.emit("Controller.Action.Succeeded", "{}");
        subscribers.emit("Controller.Action.Succeeded", "{}");
        assert_eq!(*calls.lock().unwrap(), 1);
    }

    #[test]
    fn tauri_callback_payload_preserves_instance_source() {
        let event = MaaCallbackEvent {
            instance_id: "adb-a".to_string(),
            message: "Tasker.Task.Succeeded".to_string(),
            details: r#"{"task_id":42}"#.to_string(),
        };
        let wire = serde_json::to_value(&event).unwrap();
        assert_eq!(wire["instance_id"], "adb-a");
        let decoded: MaaCallbackEvent = serde_json::from_value(wire).unwrap();
        assert_eq!(decoded.instance_id, event.instance_id);
        assert_eq!(decoded.message, event.message);
        assert_eq!(decoded.details, event.details);
    }

    #[test]
    fn deserializes_macos_controller_config_with_default_display_short_side() {
        let config: ControllerConfig = serde_json::from_str(
            r#"{"type":"MacOS","handle":42,"screencap_method":1,"input_method":2}"#,
        )
        .expect("MacOS controller config should deserialize");

        assert_eq!(
            config,
            ControllerConfig::MacOS {
                handle: 42,
                screencap_method: 1,
                input_method: 2,
                display_short_side: None,
                display_long_side: None,
                display_expand: None,
                display_raw: None,
            }
        );
    }

    #[test]
    fn terminal_task_cache_and_cancelled_ids_are_bounded_fifo_512() {
        let mut instance = InstanceRuntime::default();
        for id in 1..=600_i64 {
            instance.record_terminal_task(
                id,
                super::TaskStatus::Succeeded,
                Some("FGAA_Battle".into()),
                Some("callback_succeeded"),
                Some(true),
            );
            instance.task_run_state.record_fgaa_cancelled_id(id);
            instance.task_run_state.record_user_cancelled_id(id);
        }
        assert_eq!(
            instance.terminal_task_cache.len(),
            super::MAX_TERMINAL_TASK_RECORDS
        );
        assert_eq!(
            instance.task_run_state.fgaa_cancelled_ids.len(),
            super::MAX_CANCELLED_TASK_IDS
        );
        assert_eq!(
            instance.task_run_state.user_cancelled_ids.len(),
            super::MAX_CANCELLED_TASK_IDS
        );
        // Oldest 88 entries evicted FIFO; newest 512 entries retained.
        assert!(instance.terminal_task_cache.get(1).is_none());
        assert!(instance.terminal_task_cache.get(88).is_none());
        assert_eq!(
            instance.terminal_task_cache.get(89).map(|r| r.status),
            Some(super::TaskStatus::Succeeded)
        );
        assert_eq!(
            instance.terminal_task_cache.get(600).map(|r| r.status),
            Some(super::TaskStatus::Succeeded)
        );
        assert_eq!(instance.task_run_state.fgaa_cancelled_ids[0], 89);
        assert_eq!(*instance.task_run_state.fgaa_cancelled_ids.last().unwrap(), 600);
        assert_eq!(instance.task_run_state.user_cancelled_ids[0], 89);
        assert_eq!(*instance.task_run_state.user_cancelled_ids.last().unwrap(), 600);
    }

    #[test]
    fn task_status_priority_and_late_reads_survive_simulated_cache_clear() {
        use super::{NativeTaskSnapshot, TaskStatus};
        use maa_framework::MaaStatus;

        let mut instance = InstanceRuntime::default();
        instance.prepare_submission(false).unwrap();
        instance.task_run_state.overall_status = Some("Running".into());
        instance.task_run_state.pending_task_ids = vec![101, 102, 103, 104, 105];
        instance.record_task_submitted(101, "ordinary");
        instance.record_task_submitted(102, "FGAA_Battle");
        instance.record_task_submitted(103, "ordinary");
        instance.record_task_submitted(104, "FGAA_Lottery");
        instance.record_task_submitted(105, "ordinary");

        // Priority 1: user_cancelled_ids beats everything (even fgaa_cancelled + Cancelled + native Succeeded).
        instance.task_run_state.record_user_cancelled_id(101);
        instance.task_run_state.record_fgaa_cancelled_id(101);
        instance.task_results.insert(101, TaskOutcome::Cancelled);
        assert_eq!(
            instance.resolve_task_status_with(101, || Ok(Some(NativeTaskSnapshot {
                status: MaaStatus::SUCCEEDED,
                entry: "ordinary".into(),
                fgaa_completed: true,
            }))),
            Ok(TaskStatus::Stopped)
        );

        // Priority 2: fgaa_cancelled_ids beats task_results Cancelled and native Succeeded.
        instance.task_run_state.record_fgaa_cancelled_id(102);
        instance.task_results.insert(102, TaskOutcome::Cancelled);
        assert_eq!(
            instance.resolve_task_status_with(102, || Ok(Some(NativeTaskSnapshot {
                status: MaaStatus::SUCCEEDED,
                entry: "FGAA_Battle".into(),
                fgaa_completed: true,
            }))),
            Ok(TaskStatus::Failed)
        );

        // Priority 3: task_results == Cancelled beats older native Succeeded.
        instance.task_results.insert(103, TaskOutcome::Cancelled);
        assert_eq!(
            instance.resolve_task_status_with(103, || Ok(Some(NativeTaskSnapshot {
                status: MaaStatus::SUCCEEDED,
                entry: "ordinary".into(),
                fgaa_completed: true,
            }))),
            Ok(TaskStatus::Cancelled)
        );

        // Priority 4: FGAA_* && !completed => Failed even when native status is SUCCEEDED.
        assert_eq!(
            instance.resolve_task_status_with(104, || Ok(Some(NativeTaskSnapshot {
                status: MaaStatus::SUCCEEDED,
                entry: "FGAA_Lottery".into(),
                fgaa_completed: false,
            }))),
            Ok(TaskStatus::Failed)
        );

        // Priority 5: native Running when not yet terminal.
        assert_eq!(
            instance.resolve_task_status_with(105, || Ok(Some(NativeTaskSnapshot {
                status: MaaStatus::RUNNING,
                entry: "ordinary".into(),
                fgaa_completed: false,
            }))),
            Ok(TaskStatus::Running)
        );

        // Now mark 105 succeeded and snapshot all pending tasks BEFORE simulated clear_cache().
        instance.task_results.insert(105, TaskOutcome::Succeeded);
        instance.snapshot_pending_terminal_tasks(None, |tid| match tid {
            104 => Some(NativeTaskSnapshot {
                status: MaaStatus::SUCCEEDED,
                entry: "FGAA_Lottery".into(),
                fgaa_completed: false,
            }),
            105 => Some(NativeTaskSnapshot {
                status: MaaStatus::SUCCEEDED,
                entry: "ordinary".into(),
                fgaa_completed: true,
            }),
            _ => None,
        });

        // Simulate next run clearing task_results and cancelled IDs + Tasker::clear_cache() returning None.
        instance.task_results.clear();
        instance.task_run_state.user_cancelled_ids.clear();
        instance.task_run_state.fgaa_cancelled_ids.clear();
        assert_eq!(instance.resolve_task_status_with(101, || Ok(None)), Ok(TaskStatus::Stopped));
        assert_eq!(instance.resolve_task_status_with(102, || Ok(None)), Ok(TaskStatus::Failed));
        assert_eq!(instance.resolve_task_status_with(103, || Ok(None)), Ok(TaskStatus::Cancelled));
        assert_eq!(instance.resolve_task_status_with(104, || Ok(None)), Ok(TaskStatus::Failed));
        assert_eq!(instance.resolve_task_status_with(105, || Ok(None)), Ok(TaskStatus::Succeeded));
        // Unknown ID falls back to Failed (matching MaaStatus::INVALID).
        assert_eq!(instance.resolve_task_status_with(999, || Ok(None)), Ok(TaskStatus::Failed));
    }

    #[test]
    fn user_stop_snapshots_both_mapped_and_unmapped_tasks_without_flipping_to_failed() {
        use super::TaskStatus;

        let mut instance = InstanceRuntime::default();
        instance.prepare_submission(false).unwrap();
        instance.task_run_state.overall_status = Some("Running".into());
        // 1: mapped & succeeded, 2: mapped & running, 3: unmapped & pending (e.g. overlay/raw /tasks/run).
        instance.task_run_state.pending_task_ids = vec![1, 2, 3];
        instance.task_ids = vec![1, 2, 3];
        instance.task_run_state.mappings.insert(1, "row-a".into());
        instance.task_run_state.mappings.insert(2, "row-b".into());
        instance.task_run_state.statuses.insert("row-a".into(), "succeeded".into());
        instance.task_run_state.statuses.insert("row-b".into(), "running".into());
        instance.task_results.insert(1, TaskOutcome::Succeeded);
        instance.record_terminal_task(1, TaskStatus::Succeeded, Some("A".into()), Some("callback_succeeded"), None);
        instance.record_task_submitted(2, "B");
        instance.record_task_submitted(3, "FGAA_Detect");

        let newly_cancelled = crate::task_cancellation::mark_requested_with_results(
            &mut instance.task_run_state,
            &instance.task_results,
        );
        assert_eq!(newly_cancelled, vec![2, 3]);
        for id in newly_cancelled {
            instance.record_terminal_task(id, TaskStatus::Stopped, None, Some("user_stop"), None);
        }
        let (_, completion) = instance.begin_stop().unwrap();
        completion.finish_when_idle(|| false, || {}, || {});

        // Simulate next run reset + clear_cache (native returns None).
        instance.prepare_submission(true).unwrap();
        instance.task_run_state.user_cancelled_ids.clear();
        assert_eq!(instance.resolve_task_status_with(1, || Ok(None)), Ok(TaskStatus::Succeeded));
        assert_eq!(instance.resolve_task_status_with(2, || Ok(None)), Ok(TaskStatus::Stopped));
        assert_eq!(instance.resolve_task_status_with(3, || Ok(None)), Ok(TaskStatus::Stopped));
    }

    #[test]
    fn fgaa_abort_schedules_run_completion_for_mapped_and_unmapped_tasks() {
        use super::TaskStatus;

        for mapped in [true, false] {
            let mut instance = InstanceRuntime::default();
            instance.prepare_submission(false).unwrap();
            instance.task_run_state.overall_status = Some("Running".into());
            instance.task_run_state.pending_task_ids = vec![10, 11];
            instance.task_ids = vec![10, 11];
            instance.record_task_submitted(10, "FGAA_Battle");
            instance.record_task_submitted(11, "FGAA_Lottery");
            if mapped {
                instance.task_run_state.mappings.insert(10, "t10".into());
                instance.task_run_state.mappings.insert(11, "t11".into());
                instance.task_run_state.statuses.insert("t10".into(), "running".into());
                instance.task_run_state.statuses.insert("t11".into(), "pending".into());
            }

            let (_, completion) = instance
                .abort_fgaa_queue_state(10, Some("FGAA_Battle".into()), Some(false))
                .expect("abort must schedule RunCompletion instead of bypassing it");
            assert!(instance.needs_cache_clear);
            assert!(completion.is_completion_pending());
            assert_eq!(instance.task_run_state.overall_status.as_deref(), Some("Failed"));
            assert_eq!(instance.task_results.get(&10), Some(&TaskOutcome::Failed));
            assert!(instance.task_run_state.fgaa_cancelled_ids.contains(&10));
            assert!(instance.task_run_state.fgaa_cancelled_ids.contains(&11));

            completion.finish_when_idle(|| false, || {}, || {});
            // After clear_cache + subsequent run reset, both IDs remain Failed in bounded host cache.
            instance.prepare_submission(true).unwrap();
            instance.task_run_state.fgaa_cancelled_ids.clear();
            assert_eq!(instance.resolve_task_status_with(10, || Ok(None)), Ok(TaskStatus::Failed));
            assert_eq!(instance.resolve_task_status_with(11, || Ok(None)), Ok(TaskStatus::Failed));
        }
    }

    #[test]
    fn poll_detection_reads_host_terminal_cache_first_and_never_cancels_newer_task() {
        use super::{NativeTaskSnapshot, TaskStatus};
        use maa_framework::MaaStatus;

        let mut instance = InstanceRuntime::default();
        instance.prepare_submission(false).unwrap();
        instance.task_run_state.overall_status = Some("Running".into());
        instance.task_run_state.pending_task_ids = vec![501];
        instance.task_ids = vec![501];
        instance.record_task_submitted(501, "FGAA_Detect");

        // 1. Active detection returns Ok(true) without cancelling when cancel == false.
        let mut stop_calls = 0usize;
        let active = instance
            .poll_detection_with(
                501,
                false,
                || {
                    Ok(Some(NativeTaskSnapshot {
                        status: MaaStatus::RUNNING,
                        entry: "FGAA_Detect".into(),
                        fgaa_completed: false,
                    }))
                },
                || {
                    stop_calls += 1;
                    Ok(())
                },
            )
            .unwrap();
        assert!(active);
        assert_eq!(stop_calls, 0);

        // 2. Timeout cancellation cancels exact active FGAA_Detect task and records Stopped.
        let active = instance
            .poll_detection_with(
                501,
                true,
                || {
                    Ok(Some(NativeTaskSnapshot {
                        status: MaaStatus::RUNNING,
                        entry: "FGAA_Detect".into(),
                        fgaa_completed: false,
                    }))
                },
                || {
                    stop_calls += 1;
                    Ok(())
                },
            )
            .unwrap();
        assert!(active);
        assert_eq!(stop_calls, 1);
        assert_eq!(
            instance.resolve_task_status_with(501, || Ok(None)),
            Ok(TaskStatus::Stopped)
        );

        // 3. Subsequent poll (even after a newer task 502 starts) reads terminal cache -> Ok(false),
        //    never touches native query or cancels 502.
        instance.task_ids = vec![502];
        let active = instance
            .poll_detection_with(
                501,
                true,
                || panic!("finished/cancelled detection must not hit native Tasker"),
                || panic!("late poll must never cancel a newer task"),
            )
            .unwrap();
        assert!(!active);

        // 4. Finished detection whose cache was cleared also returns Ok(false) cleanly.
        instance.record_terminal_task(
            503,
            TaskStatus::Succeeded,
            Some("FGAA_Detect".into()),
            Some("callback_succeeded"),
            Some(true),
        );
        let active = instance
            .poll_detection_with(
                503,
                true,
                || Ok(None),
                || panic!("completed detection must not call post_stop"),
            )
            .unwrap();
        assert!(!active);
    }
}

/// 连接状态
#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum ConnectionStatus {
    Disconnected,
    Connecting,
    Connected,
    Failed(String),
}

/// 任务状态
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TaskStatus {
    Pending,
    Running,
    Succeeded,
    Failed,
    Stopped,
    Cancelled,
}

/// Bounded capacity for host-side terminal task status cache per instance.
pub const MAX_TERMINAL_TASK_RECORDS: usize = 512;

/// Bounded capacity for `TaskRunState.fgaa_cancelled_ids` and `user_cancelled_ids`.
pub const MAX_CANCELLED_TASK_IDS: usize = 512;

fn push_bounded_id(ids: &mut Vec<i64>, id: i64, cap: usize) {
    if !ids.contains(&id) {
        ids.push(id);
    }
    trim_bounded_ids(ids, cap);
}

fn trim_bounded_ids(ids: &mut Vec<i64>, cap: usize) {
    if ids.len() > cap {
        let excess = ids.len() - cap;
        ids.drain(..excess);
    }
}

/// Lightweight snapshot of native `TaskDetail` fields needed for status resolution.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeTaskSnapshot {
    pub status: maa_framework::MaaStatus,
    pub entry: String,
    pub fgaa_completed: bool,
}

impl NativeTaskSnapshot {
    pub fn from_detail(detail: &maa_framework::common::TaskDetail) -> Self {
        Self {
            status: detail.status,
            entry: detail.entry.clone(),
            fgaa_completed: crate::fgaa_queue::completed(detail),
        }
    }
}

/// Bounded host-authoritative terminal task status record that survives `Tasker::clear_cache()`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerminalTaskRecord {
    pub task_id: i64,
    pub status: TaskStatus,
    pub entry: Option<String>,
    pub reason: Option<String>,
    pub fgaa_completed: Option<bool>,
    pub generation: u64,
}

impl TerminalTaskRecord {
    fn precedence(&self) -> u8 {
        match self.status {
            // Priority 1: explicit user stop (`user_cancelled_ids`).
            TaskStatus::Stopped => 5,
            // Priority 2 & 4: FGAA queue failure / incomplete `FGAA_*` action.
            TaskStatus::Failed
                if self.fgaa_completed == Some(false)
                    || self.reason.as_deref().is_some_and(|r| {
                        matches!(r, "fgaa_cancelled" | "fgaa_aborted" | "fgaa_incomplete")
                    }) =>
            {
                4
            }
            // Priority 3: authoritative cancellation (`task_results == Cancelled` / native Cancelled).
            TaskStatus::Cancelled if self.reason.as_deref() != Some("stop_requested") => 3,
            // Priority 5: authoritative terminal outcome (`Succeeded` / `Failed`).
            TaskStatus::Succeeded | TaskStatus::Failed => 2,
            // Provisional fallback snapshot for unconfirmed tasks during `begin_stop`.
            TaskStatus::Cancelled => 1,
            TaskStatus::Pending | TaskStatus::Running => 0,
        }
    }

    pub fn resolved_status(&self) -> TaskStatus {
        if self.status == TaskStatus::Succeeded
            && self
                .entry
                .as_deref()
                .is_some_and(crate::fgaa_queue::is_fgaa_entry)
            && self.fgaa_completed == Some(false)
        {
            TaskStatus::Failed
        } else {
            self.status
        }
    }
}

/// FIFO-bounded per-instance store of terminal task records (`HashMap` + `VecDeque`).
#[derive(Debug, Clone)]
pub struct TerminalTaskCache {
    records: HashMap<i64, TerminalTaskRecord>,
    order: VecDeque<i64>,
    capacity: usize,
}

impl Default for TerminalTaskCache {
    fn default() -> Self {
        Self::with_capacity(MAX_TERMINAL_TASK_RECORDS)
    }
}

impl TerminalTaskCache {
    pub fn with_capacity(capacity: usize) -> Self {
        Self {
            records: HashMap::new(),
            order: VecDeque::new(),
            capacity: capacity.max(1),
        }
    }

    pub fn record(&mut self, record: TerminalTaskRecord) {
        if matches!(record.status, TaskStatus::Pending | TaskStatus::Running) {
            return;
        }
        let task_id = record.task_id;
        if let Some(existing) = self.records.get_mut(&task_id) {
            let new_prec = record.precedence();
            let old_prec = existing.precedence();
            if new_prec > old_prec {
                let merged_entry = record.entry.or_else(|| existing.entry.clone());
                let merged_fgaa = record.fgaa_completed.or(existing.fgaa_completed);
                *existing = TerminalTaskRecord {
                    entry: merged_entry,
                    fgaa_completed: merged_fgaa,
                    ..record
                };
            } else if new_prec == old_prec {
                if existing.entry.is_none() && record.entry.is_some() {
                    existing.entry = record.entry;
                }
                if existing.reason.is_none() && record.reason.is_some() {
                    existing.reason = record.reason;
                }
                if existing.fgaa_completed.is_none() && record.fgaa_completed.is_some() {
                    existing.fgaa_completed = record.fgaa_completed;
                }
            }
            return;
        }

        self.order.push_back(task_id);
        self.records.insert(task_id, record);
        while self.order.len() > self.capacity {
            if let Some(oldest) = self.order.pop_front() {
                self.records.remove(&oldest);
            }
        }
    }

    pub fn get(&self, task_id: i64) -> Option<&TerminalTaskRecord> {
        self.records.get(&task_id)
    }

    pub fn contains(&self, task_id: i64) -> bool {
        self.records.contains_key(&task_id)
    }

    pub fn remove(&mut self, task_id: i64) -> Option<TerminalTaskRecord> {
        let removed = self.records.remove(&task_id);
        if removed.is_some() {
            if let Some(pos) = self.order.iter().position(|&id| id == task_id) {
                self.order.remove(pos);
            }
        }
        removed
    }

    pub fn len(&self) -> usize {
        self.records.len()
    }

    pub fn is_empty(&self) -> bool {
        self.records.is_empty()
    }
}

/// 任务运行状态（后端管理，作为单一真相来源）
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TaskRunState {
    /// FGA queue abort tombstones: ignore late native callbacks for cancelled tasks.
    #[serde(skip)]
    pub fgaa_cancelled_ids: Vec<i64>,
    /// User stop tombstones, scoped to this submitted run.
    #[serde(skip)]
    pub user_cancelled_ids: Vec<i64>,
    /// selectedTaskId → status ("idle"/"pending"/"running"/"succeeded"/"failed"/"stopped"/"cancelled")
    pub statuses: HashMap<String, String>,
    /// maaTaskId → selectedTaskId
    pub mappings: HashMap<i64, String>,
    /// 任务队列（maaTaskId 列表，执行顺序）
    pub pending_task_ids: Vec<i64>,
    /// 当前执行到的任务索引
    pub current_task_index: usize,
    /// 实例级整体状态（None/"Running"/"Succeeded"/"Failed"/"Stopped"）
    pub overall_status: Option<String>,
}

impl TaskRunState {
    pub fn record_fgaa_cancelled_id(&mut self, task_id: i64) {
        push_bounded_id(&mut self.fgaa_cancelled_ids, task_id, MAX_CANCELLED_TASK_IDS);
    }

    pub fn record_user_cancelled_id(&mut self, task_id: i64) {
        push_bounded_id(&mut self.user_cancelled_ids, task_id, MAX_CANCELLED_TASK_IDS);
    }

    pub fn trim_cancelled_ids(&mut self) {
        trim_bounded_ids(&mut self.fgaa_cancelled_ids, MAX_CANCELLED_TASK_IDS);
        trim_bounded_ids(&mut self.user_cancelled_ids, MAX_CANCELLED_TASK_IDS);
    }
}

/// 实例运行时状态（用于前端查询）
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InstanceState {
    /// 控制器是否已连接（通过 MaaControllerConnected API 查询）
    pub connected: bool,
    /// 资源是否已加载（通过 MaaResourceLoaded API 查询）
    pub resource_loaded: bool,
    /// Tasker 是否已初始化
    pub tasker_inited: bool,
    /// 是否有任务正在运行或仍在等待本轮 Agent 注销完成
    pub is_running: bool,
    /// 任务运行状态（后端管理，包含逐任务状态、映射、队列）
    pub task_run_state: TaskRunState,
}

/// 所有实例状态的快照
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AllInstanceStates {
    pub instances: HashMap<String, InstanceState>,
    pub cached_adb_devices: Vec<AdbDevice>,
    pub cached_win32_windows: Vec<Win32Window>,
    pub cached_wlroots_sockets: Vec<String>,
    pub cached_gamescope_instances: Vec<GamescopeInstance>,
}

/// Deterministic 128-bit raw pixel fingerprint used to detect unchanged screenshots
/// before invoking `MaaImageBufferGetEncoded` (`cv::imencode(".png")`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct RawFrameFingerprint {
    pub width: i32,
    pub height: i32,
    pub channels: i32,
    pub image_type: i32,
    pub len: usize,
    pub hash_a: u64,
    pub hash_b: u64,
}

/// Compute a fast 128-bit full-frame fingerprint over raw pixels using 8-byte chunked
/// FNV-1a + SplitMix64 mixing so any single-pixel change triggers a fresh PNG encode.
pub(crate) fn compute_raw_frame_fingerprint(
    width: i32,
    height: i32,
    channels: i32,
    image_type: i32,
    raw: &[u8],
) -> RawFrameFingerprint {
    const FNV_OFFSET_A: u64 = 0xcbf2_9ce4_8422_2325;
    const FNV_PRIME_A: u64 = 0x0000_0100_0000_01b3;
    const SEED_B: u64 = 0x9e37_79b9_7f4a_7c15;
    const MUL_B: u64 = 0xbf58_476d_1ce4_e5b9;

    let mut h_a = FNV_OFFSET_A;
    let mut h_b = SEED_B;

    let meta = ((width as u64) << 32)
        ^ ((height as u64) << 16)
        ^ ((channels as u64) << 8)
        ^ (image_type as u64);
    h_a = (h_a ^ meta).wrapping_mul(FNV_PRIME_A);
    h_b = (h_b ^ (raw.len() as u64)).wrapping_mul(MUL_B);

    let mut chunks = raw.chunks_exact(8);
    for chunk in &mut chunks {
        let word = u64::from_le_bytes([
            chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5], chunk[6], chunk[7],
        ]);
        h_a = (h_a ^ word).wrapping_mul(FNV_PRIME_A);
        h_b = (h_b.rotate_left(27) ^ word).wrapping_mul(MUL_B);
    }
    let rem = chunks.remainder();
    if !rem.is_empty() {
        let mut tail = [0u8; 8];
        tail[..rem.len()].copy_from_slice(rem);
        let word = u64::from_le_bytes(tail);
        h_a = (h_a ^ word).wrapping_mul(FNV_PRIME_A);
        h_b = (h_b.rotate_left(27) ^ word ^ (rem.len() as u64)).wrapping_mul(MUL_B);
    }

    h_a ^= h_a >> 33;
    h_b ^= h_b >> 30;
    h_b = h_b.wrapping_mul(0x94d0_49bb_1331_11eb);
    h_b ^= h_b >> 31;

    RawFrameFingerprint {
        width,
        height,
        channels,
        image_type,
        len: raw.len(),
        hash_a: h_a,
        hash_b: h_b,
    }
}

#[derive(Debug, Clone)]
struct CachedPngFrame {
    fingerprint: RawFrameFingerprint,
    png_bytes: Vec<u8>,
}

/// Strictly bounded (1 frame per instance) PNG cache keyed by raw-pixel fingerprint.
#[derive(Default)]
pub(crate) struct CachedPngSlot {
    inner: Mutex<Option<CachedPngFrame>>,
}

impl CachedPngSlot {
    pub(crate) fn clear(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        *guard = None;
    }

    #[cfg(test)]
    pub(crate) fn is_populated(&self) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }

    fn get_if_matching(&self, fingerprint: RawFrameFingerprint) -> Option<Vec<u8>> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .as_ref()
            .filter(|entry| entry.fingerprint == fingerprint)
            .map(|entry| entry.png_bytes.clone())
    }

    fn store(&self, fingerprint: RawFrameFingerprint, png_bytes: Vec<u8>) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some(CachedPngFrame {
            fingerprint,
            png_bytes,
        });
    }

    /// Return cached PNG bytes when the raw frame fingerprint matches; otherwise invoke `encode`
    /// and cache the newly encoded PNG (bounded to 1 frame). If raw pixel data is unavailable,
    /// clear any stale cache entry and fall back directly to `encode`.
    pub(crate) fn get_or_encode_with<FEncode>(
        &self,
        raw_frame: Option<(i32, i32, i32, i32, &[u8])>,
        encode: FEncode,
    ) -> Result<Vec<u8>, String>
    where
        FEncode: FnOnce() -> Result<Vec<u8>, String>,
    {
        if let Some((width, height, channels, image_type, raw_bytes)) = raw_frame {
            if width > 0 && height > 0 && channels > 0 && !raw_bytes.is_empty() {
                let fp =
                    compute_raw_frame_fingerprint(width, height, channels, image_type, raw_bytes);
                if let Some(cached) = self.get_if_matching(fp) {
                    return Ok(cached);
                }
                let encoded = encode()?;
                if !encoded.is_empty() {
                    self.store(fp, encoded.clone());
                } else {
                    self.clear();
                }
                return Ok(encoded);
            }
        }
        self.clear();
        encode()
    }
}

/// 实例运行时状态（持有 MaaFramework 对象句柄）
#[derive(Default)]
pub struct InstanceRuntime {
    /// Invalidates late callbacks when an instance ID is destroyed and recreated.
    pub callback_lifetime: super::callback_lifecycle::CallbackGuard,
    /// Identifies the latest controller connection request for this instance.
    pub controller_request: super::callback_lifecycle::CallbackGuard,
    pub resource: Option<Resource>,
    pub controller: Option<Controller>,
    /// Bounded 1-frame PNG cache for `maa_get_cached_image` (cleared on disconnect/replace/destroy).
    pub(crate) cached_png_frame: Arc<CachedPngSlot>,
    /// 此实例订阅的控制器事件。独立保存句柄，以便池条目替换后仍能解除旧订阅。
    pub controller_subscribers: Option<Arc<ControllerEventSubscribers>>,
    /// 当前控制器的配置（用于 ControllerPool 引用管理）
    pub controller_config: Option<ControllerConfig>,
    /// Android 原生控制器绑定时的捕获后端标识（`LOCAL_SHIZUKU` / `LOCAL_ACCESSIBILITY` / `VIRTUAL_SHIZUKU`）
    pub android_native_backend: Option<String>,
    pub tasker: Option<Tasker>,
    pub agent_clients: Vec<AgentClient>,
    pub agent_children: Vec<Child>,
    /// 当前运行的任务 ID 列表（用于刷新后恢复状态）
    pub task_ids: Vec<i64>,
    /// 是否正在停止任务（用于防重复 stop）
    pub stop_in_progress: bool,
    /// stop 请求的起始时间（用于节流/重试）
    pub stop_started_at: Option<Instant>,
    /// 任务运行状态（后端管理，单一真相来源）
    pub task_run_state: TaskRunState,
    /// 本轮任务真正空闲并完成 Agent 注销后才允许开始下一轮。
    pub run_completion: Arc<super::run_completion::RunCompletion>,
    /// MaaTaskId → 终态；不依赖可选的 UI selected_task_id 映射。
    pub task_results: HashMap<i64, TaskOutcome>,
    /// MaaTaskId → 提交时的 entry 名（覆盖有映射和无映射任务，供终态缓存使用）。
    pub task_entries: HashMap<i64, String>,
    /// Bounded host-side terminal task status cache that survives `Tasker::clear_cache()`.
    pub terminal_task_cache: TerminalTaskCache,
    /// Marks that the current `Tasker` has executed/posted tasks whose native history should be cleared when idle.
    pub needs_cache_clear: bool,
    /// Ordered bundle paths successfully posted onto `self.resource` via `load_resource_impl`.
    /// Re-posted lazily after idle `Resource::clear()` to evict PaddleOCR/ONNX sessions while
    /// preserving pipeline JSON and custom actions/recognitions.
    pub loaded_resource_bundle_paths: Vec<String>,
    /// Suppresses internal `Resource.Loading.*` callback forwarding during silent idle OCR eviction.
    pub suppress_resource_reload_events: Arc<std::sync::atomic::AtomicBool>,
    /// Prevents overlapping idle OCR eviction attempts on the same instance.
    pub ocr_eviction_in_progress: Arc<std::sync::atomic::AtomicBool>,
    /// Marks that at least one task was submitted since the last idle OCR session eviction.
    pub needs_ocr_eviction: bool,
    /// Count of successful `Tasker::clear_cache()` executions on this instance.
    pub cache_clear_count: AtomicU64,
    /// Count of skipped `Tasker::clear_cache()` attempts (e.g. non-idle / stale generation / replaced Tasker).
    pub cache_clear_skipped_count: AtomicU64,
    /// Count of failed `Tasker::clear_cache()` calls (never fails business outcome, never retried in a loop).
    pub cache_clear_failed_count: AtomicU64,
    /// Count of successful idle `Resource::clear()` + lazy `post_bundle()` OCR session evictions.
    pub ocr_eviction_count: AtomicU64,
    /// Count of skipped idle OCR eviction attempts (e.g. non-idle / stale generation / missing paths).
    pub ocr_eviction_skipped_count: AtomicU64,
    /// Count of failed idle OCR eviction attempts (clear / post_bundle / wait failure).
    pub ocr_eviction_failed_count: AtomicU64,
    /// A rejected post_task is part of this queue's result even without an ID.
    pub submission_failed: bool,
}

impl InstanceRuntime {
    /// Record successfully posted resource bundle paths in load precedence order
    /// (deduplicated so later re-posts keep the exact highest override precedence).
    pub fn record_loaded_resource_bundles(&mut self, paths: &[String]) {
        for path in paths {
            let trimmed = path.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Some(existing_pos) = self
                .loaded_resource_bundle_paths
                .iter()
                .position(|p| p == trimmed)
            {
                self.loaded_resource_bundle_paths.remove(existing_pos);
            }
            self.loaded_resource_bundle_paths
                .push(trimmed.to_string());
        }
    }

    /// Record metadata for a freshly accepted framework task ID.
    pub fn record_task_submitted(&mut self, task_id: i64, entry: &str) {
        self.terminal_task_cache.remove(task_id);
        self.task_entries.insert(task_id, entry.to_string());
        self.needs_cache_clear = true;
        self.needs_ocr_eviction = true;
    }

    /// Record a resolved terminal status into the bounded host cache.
    pub fn record_terminal_task(
        &mut self,
        task_id: i64,
        status: TaskStatus,
        entry: Option<String>,
        reason: Option<&str>,
        fgaa_completed: Option<bool>,
    ) {
        let entry = entry.or_else(|| self.task_entries.get(&task_id).cloned());
        let generation = self.run_completion.generation();
        self.terminal_task_cache.record(TerminalTaskRecord {
            task_id,
            status,
            entry,
            reason: reason.map(str::to_owned),
            fgaa_completed,
            generation,
        });
    }

    /// True if host-authoritative state already knows `task_id` reached a terminal status.
    pub fn has_terminal_task_status(&self, task_id: i64) -> bool {
        self.task_run_state.user_cancelled_ids.contains(&task_id)
            || self.task_run_state.fgaa_cancelled_ids.contains(&task_id)
            || self.task_results.contains_key(&task_id)
            || self.terminal_task_cache.contains(task_id)
    }

    /// Snapshot terminal statuses for every tracked ID in `pending_task_ids` / `task_ids`
    /// (crucially including unmapped tasks with no `selected_task_id`) before `clear_cache()`
    /// or fresh queue reset.
    pub fn snapshot_pending_terminal_tasks<F>(
        &mut self,
        fallback_status: Option<(TaskStatus, &'static str)>,
        mut query_native: F,
    ) where
        F: FnMut(i64) -> Option<NativeTaskSnapshot>,
    {
        let mut ids: Vec<i64> = self.task_run_state.pending_task_ids.clone();
        for &id in &self.task_ids {
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
        for task_id in ids {
            // Priority 1: explicit user stop (`user_cancelled_ids`) -> Stopped
            if self.task_run_state.user_cancelled_ids.contains(&task_id) {
                self.record_terminal_task(
                    task_id,
                    TaskStatus::Stopped,
                    None,
                    Some("user_cancelled"),
                    None,
                );
                continue;
            }
            // Priority 2: FGAA queue failure (`fgaa_cancelled_ids`) -> Failed
            if self.task_run_state.fgaa_cancelled_ids.contains(&task_id) {
                self.record_terminal_task(
                    task_id,
                    TaskStatus::Failed,
                    None,
                    Some("fgaa_cancelled"),
                    Some(false),
                );
                continue;
            }
            // Priority 3: authoritative Cancelled in `task_results`
            if self.task_results.get(&task_id) == Some(&TaskOutcome::Cancelled) {
                self.record_terminal_task(
                    task_id,
                    TaskStatus::Cancelled,
                    None,
                    Some("task_cancelled"),
                    None,
                );
                continue;
            }
            // Priority 4 & 5: inspect native detail when available before `clear_cache()`
            if let Some(native) = query_native(task_id) {
                let is_fgaa = crate::fgaa_queue::is_fgaa_entry(&native.entry);
                match native.status {
                    maa_framework::MaaStatus::SUCCEEDED if is_fgaa && !native.fgaa_completed => {
                        self.record_terminal_task(
                            task_id,
                            TaskStatus::Failed,
                            Some(native.entry),
                            Some("fgaa_incomplete"),
                            Some(false),
                        );
                        continue;
                    }
                    maa_framework::MaaStatus::SUCCEEDED => {
                        self.record_terminal_task(
                            task_id,
                            TaskStatus::Succeeded,
                            Some(native.entry),
                            Some("native_succeeded"),
                            is_fgaa.then_some(true),
                        );
                        continue;
                    }
                    maa_framework::MaaStatus::CANCELLED => {
                        self.record_terminal_task(
                            task_id,
                            TaskStatus::Cancelled,
                            Some(native.entry),
                            Some("native_cancelled"),
                            None,
                        );
                        continue;
                    }
                    maa_framework::MaaStatus::FAILED => {
                        self.record_terminal_task(
                            task_id,
                            TaskStatus::Failed,
                            Some(native.entry),
                            Some("native_failed"),
                            is_fgaa.then_some(false),
                        );
                        continue;
                    }
                    _ => {}
                }
            }
            // Fallback to host-recorded `task_results`
            if let Some(outcome) = self.task_results.get(&task_id).copied() {
                let (status, reason) = match outcome {
                    TaskOutcome::Succeeded => (TaskStatus::Succeeded, "recorded_succeeded"),
                    TaskOutcome::Failed => (TaskStatus::Failed, "recorded_failed"),
                    TaskOutcome::Cancelled => (TaskStatus::Cancelled, "recorded_cancelled"),
                };
                self.record_terminal_task(task_id, status, None, Some(reason), None);
                continue;
            }
            // Optional fallback for remaining pending/running tasks during stop/cleanup.
            if let Some((status, reason)) = fallback_status {
                self.record_terminal_task(task_id, status, None, Some(reason), None);
            }
        }
    }

    /// Resolve a task's status preserving exact 5-step priority and reading bounded host
    /// terminal cache first so late queries after `Tasker::clear_cache()` stay accurate.
    pub fn resolve_task_status_with<F>(
        &self,
        task_id: i64,
        query_native: F,
    ) -> Result<TaskStatus, String>
    where
        F: FnOnce() -> Result<Option<NativeTaskSnapshot>, String>,
    {
        // Priority 1: `user_cancelled_ids` -> Stopped
        if self.task_run_state.user_cancelled_ids.contains(&task_id) {
            return Ok(TaskStatus::Stopped);
        }
        // Priority 2: `fgaa_cancelled_ids` -> Failed
        if self.task_run_state.fgaa_cancelled_ids.contains(&task_id) {
            return Ok(TaskStatus::Failed);
        }
        // Priority 3: `task_results[id] == Cancelled` -> Cancelled
        if self.task_results.get(&task_id) == Some(&TaskOutcome::Cancelled) {
            return Ok(TaskStatus::Cancelled);
        }
        // Bounded host terminal cache survives `Tasker::clear_cache()` and consecutive runs.
        if let Some(record) = self.terminal_task_cache.get(task_id) {
            return Ok(record.resolved_status());
        }
        // Priority 4 & 5: native detail (or fallback to recorded `task_results` if native cleared).
        let detail = query_native()?;
        let status = detail
            .as_ref()
            .map(|d| d.status)
            .unwrap_or(maa_framework::MaaStatus::INVALID);
        let result = match status {
            maa_framework::MaaStatus::PENDING => TaskStatus::Pending,
            maa_framework::MaaStatus::RUNNING => TaskStatus::Running,
            maa_framework::MaaStatus::SUCCEEDED
                if detail.as_ref().is_some_and(|d| {
                    crate::fgaa_queue::is_fgaa_entry(&d.entry) && !d.fgaa_completed
                }) =>
            {
                TaskStatus::Failed
            }
            maa_framework::MaaStatus::SUCCEEDED => TaskStatus::Succeeded,
            maa_framework::MaaStatus::CANCELLED => TaskStatus::Cancelled,
            _ => match self.task_results.get(&task_id) {
                Some(TaskOutcome::Succeeded) => TaskStatus::Succeeded,
                Some(TaskOutcome::Cancelled) => TaskStatus::Cancelled,
                Some(TaskOutcome::Failed) | None => TaskStatus::Failed,
            },
        };
        Ok(result)
    }

    /// Poll or cancel an Android overlay `FGAA_Detect` task.
    /// Reads bounded host terminal cache first so finished/cleared tasks return `Ok(false)` cleanly
    /// and never cancel a subsequent task.
    pub fn poll_detection_with<FDetail, FStop>(
        &mut self,
        task_id: i64,
        cancel: bool,
        query_native: FDetail,
        post_stop: FStop,
    ) -> Result<bool, String>
    where
        FDetail: FnOnce() -> Result<Option<NativeTaskSnapshot>, String>,
        FStop: FnOnce() -> Result<(), String>,
    {
        if self.has_terminal_task_status(task_id) {
            return Ok(false);
        }
        let detail = query_native()?;
        let active = detail.as_ref().is_some_and(|d| {
            d.status == maa_framework::MaaStatus::PENDING
                || d.status == maa_framework::MaaStatus::RUNNING
        });
        if cancel
            && active
            && detail.as_ref().is_some_and(|d| d.entry == "FGAA_Detect")
            && self.task_ids.last() == Some(&task_id)
        {
            post_stop()?;
            crate::task_cancellation::mark_single_requested(&mut self.task_run_state, task_id);
            self.record_terminal_task(
                task_id,
                TaskStatus::Stopped,
                Some("FGAA_Detect".to_string()),
                Some("detection_cancelled"),
                None,
            );
            self.needs_cache_clear = true;
        }
        Ok(active)
    }

    /// Apply FGAA failure-propagation abort state after `post_stop()`, snapshot terminal records
    /// into the bounded host cache, mark `needs_cache_clear`, and schedule `RunCompletion`.
    pub(super) fn abort_fgaa_queue_state(
        &mut self,
        task_id: i64,
        entry: Option<String>,
        fgaa_completed: Option<bool>,
    ) -> Option<(Option<Tasker>, Arc<super::run_completion::RunCompletion>)> {
        let aborted_ids = crate::fgaa_queue::abort_with_results(
            &mut self.task_run_state,
            &self.task_results,
            task_id,
        );
        if aborted_ids.is_empty() {
            return None;
        }
        self.task_results.insert(task_id, TaskOutcome::Failed);
        let reason = if fgaa_completed == Some(false) {
            "fgaa_incomplete"
        } else {
            "fgaa_aborted"
        };
        self.record_terminal_task(
            task_id,
            TaskStatus::Failed,
            entry,
            Some(reason),
            fgaa_completed.or(Some(false)),
        );
        for aborted_id in aborted_ids {
            if aborted_id != task_id {
                self.record_terminal_task(
                    aborted_id,
                    TaskStatus::Failed,
                    None,
                    Some("fgaa_cancelled"),
                    Some(false),
                );
            }
        }
        self.needs_cache_clear = true;
        self.begin_completion(false)
    }

    /// Start a new framework queue after idle, including raw tasks and appends
    /// admitted only after the previous completion worker finished.
    pub fn prepare_submission(&mut self, reset_state: bool) -> Result<bool, String> {
        let running = self.tasker.as_ref().is_some_and(|tasker| tasker.running());
        self.prepare_submission_for(running, reset_state)
    }

    fn prepare_submission_for(&mut self, running: bool, reset_state: bool) -> Result<bool, String> {
        if self.run_completion.submission_cancelled() {
            return Err("TASKER_STOPPING".to_string());
        }
        if !running && self.has_unfinished_queue() {
            return Err("TASK_QUEUE_ABANDONED".to_string());
        }
        if running {
            if self.stop_in_progress {
                return Err("TASKER_STOPPING".to_string());
            }
            if reset_state {
                return Err("TASK_QUEUE_ALREADY_RUNNING".to_string());
            }
            return Ok(false);
        }
        // Preserve already-resolved terminal statuses before clearing the previous queue's state.
        self.snapshot_pending_terminal_tasks(None, |_| None);
        self.stop_in_progress = false;
        self.stop_started_at = None;
        self.task_ids.clear();
        self.task_results.clear();
        self.task_entries.clear();
        self.submission_failed = false;
        self.task_run_state.pending_task_ids.clear();
        self.task_run_state.mappings.clear();
        self.task_run_state.current_task_index = 0;
        self.run_completion.reset();
        // Keep prior selected-task statuses visible; they do not determine when
        // this new framework queue finishes. Only this fresh queue may reopen focus.
        Ok(true)
    }

    pub fn queue_result(&self) -> Option<bool> {
        super::run_completion::task_queue_result(
            &self.task_run_state.pending_task_ids,
            &self.task_results,
        )
        .map(|succeeded| succeeded && !self.submission_failed && !self.stop_in_progress)
    }

    /// A native Stop can discard accepted IDs without delivering a last callback.
    pub(super) fn has_unfinished_queue(&self) -> bool {
        self.task_run_state.overall_status.as_deref() == Some("Running")
            && !self.stop_in_progress
            && self.queue_result().is_none()
    }

    pub(super) fn has_abandoned_queue(&self) -> bool {
        self.has_unfinished_queue() && !self.tasker.as_ref().is_some_and(|tasker| tasker.running())
    }

    /// A late marker from an older Tasker must not stop the current queue.
    pub(super) fn begin_framework_stop(
        &mut self,
    ) -> Option<(Option<Tasker>, Arc<super::run_completion::RunCompletion>)> {
        if self.stop_in_progress || !self.tasker.as_ref().is_some_and(|t| t.stopping()) {
            return None;
        }
        self.run_completion.cancel_submission();
        self.begin_stop()
    }

    pub(super) fn begin_stop(
        &mut self,
    ) -> Option<(Option<Tasker>, Arc<super::run_completion::RunCompletion>)> {
        self.stop_in_progress = true;
        self.stop_started_at = Some(Instant::now());
        for status in self.task_run_state.statuses.values_mut() {
            if status == "pending" || status == "running" {
                *status = "cancelled".to_string();
            }
        }
        self.snapshot_pending_terminal_tasks(
            Some((TaskStatus::Cancelled, "stop_requested")),
            |_| None,
        );
        if self.tasker.is_some() {
            self.needs_cache_clear = true;
        }
        self.begin_completion(false)
    }

    /// Record the terminal result even when no Tasker callback can arrive (an
    /// empty/rejected submission or cancellation before the first task starts).
    pub fn begin_completion(
        &mut self,
        succeeded: bool,
    ) -> Option<(Option<Tasker>, Arc<super::run_completion::RunCompletion>)> {
        self.snapshot_pending_terminal_tasks(None, |_| None);
        if self.tasker.is_some() && !self.task_run_state.pending_task_ids.is_empty() {
            self.needs_cache_clear = true;
        }
        self.task_run_state.overall_status =
            Some(if succeeded { "Succeeded" } else { "Failed" }.to_string());
        self.task_ids.clear();
        self.run_completion
            .begin()
            .then(|| (self.tasker.clone(), Arc::clone(&self.run_completion)))
    }

    /// Tasker idle alone is insufficient while the last callback is handing off
    /// Agent cleanup. Keep all query channels consistent until cleanup finishes.
    pub fn is_running(&self) -> bool {
        self.tasker.as_ref().is_some_and(|tasker| tasker.running())
            || self.run_completion.is_pending()
            || self.has_unfinished_queue()
    }
}

impl InstanceRuntime {
    pub fn ensure_tasker_idle(&self) -> Result<(), String> {
        if self.tasker.as_ref().is_some_and(|tasker| tasker.running()) {
            return Err("Stop the running task before replacing its controller or resources".into());
        }
        Ok(())
    }

    pub fn validate_native_capture(&self) -> Result<(), String> {
        #[cfg(target_os = "android")]
        if let Some(ControllerConfig::AndroidNative { capture_session, .. }) = &self.controller_config {
            if crate::fgaa_android_frames::native_snapshot().map(|snap| snap.session) != Some(*capture_session) {
                return Err("Android capture stopped or session changed; reconnect the controller".into());
            }
        }
        Ok(())
    }

    pub fn controller_connected(&self) -> bool {
        self.validate_native_capture().is_ok() && self.controller.as_ref().is_some_and(|controller| controller.connected())
    }

    pub fn revoke_native_input(&self) {
        #[cfg(target_os = "android")]
        if let Some(ControllerConfig::AndroidNative { capture_session, .. }) = &self.controller_config {
            let _ = crate::fgaa_android_runtime::revoke_input(*capture_session);
        }
    }

    /// RC-08: Fence in-flight native input touches on task stop/cancel without clearing
    /// `bound_session`, keeping `validate_native_capture()` and `controller_connected()` true.
    pub fn fence_native_input(&self) {
        #[cfg(target_os = "android")]
        if let Some(ControllerConfig::AndroidNative { capture_session, .. }) = &self.controller_config {
            let _ = crate::fgaa_android_runtime::fence_input(*capture_session);
        }
    }
}

impl Drop for InstanceRuntime {
    fn drop(&mut self) {
        self.revoke_native_input();
        self.run_completion.retire();
        self.callback_lifetime.cancel();
        self.controller_request.cancel();

        if let Some(tasker) = &self.tasker {
            if tasker.running() {
                if let Err(error) = tasker.post_stop() {
                    log::error!("Could not stop retiring Maa tasker: {error}");
                }
                while tasker.running() {
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
            }
        }
        // 断开并销毁所有 agent
        for client in &self.agent_clients {
            let _ = client.disconnect();
        }
        self.agent_clients.clear();

        // 终止并回收所有 agent 子进程
        for mut child in self.agent_children.drain(..) {
            let _ = child.kill();
            let _ = child.wait();
        }

        if let Some(tasker) = self.tasker.take() {
            drop(tasker);
        }
        self.cached_png_frame.clear();
        if let Some(controller) = self.controller.take() {
            drop(controller);
        }
        if let Some(resource) = self.resource.take() {
            drop(resource);
        }
    }
}

/// 前端运行日志条目（用于跨页面刷新持久化）
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LogEntryDto {
    pub id: String,
    pub timestamp: String,
    #[serde(rename = "type")]
    pub log_type: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub html: Option<String>,
}

/// 每个实例的日志缓冲区默认上限
const DEFAULT_MAX_LOGS: usize = 2000;

/// 运行日志缓冲区（按实例隔离，支持容量限制）
pub struct LogBuffer {
    logs: HashMap<String, VecDeque<LogEntryDto>>,
    max_per_instance: usize,
}

impl Default for LogBuffer {
    fn default() -> Self {
        Self {
            logs: HashMap::new(),
            max_per_instance: DEFAULT_MAX_LOGS,
        }
    }
}

impl LogBuffer {
    pub fn new(max_per_instance: usize) -> Self {
        Self {
            logs: HashMap::new(),
            max_per_instance: max_per_instance.max(100),
        }
    }

    pub fn push(&mut self, instance_id: &str, entry: LogEntryDto) {
        let entries = self.logs.entry(instance_id.to_string()).or_default();
        entries.push_back(entry);
        while entries.len() > self.max_per_instance {
            entries.pop_front();
        }
    }

    pub fn get_all(&self) -> &HashMap<String, VecDeque<LogEntryDto>> {
        &self.logs
    }

    pub fn clear_instance(&mut self, instance_id: &str) {
        if let Some(entries) = self.logs.get_mut(instance_id) {
            entries.clear();
        }
    }

    pub fn set_max(&mut self, max: usize) {
        self.max_per_instance = max.max(100);
    }
}

/// ControllerPool 的回调订阅按实例维护，避免复用控制器后仍只通知最初的实例。
pub type ControllerEventCallback = Arc<dyn Fn(&str, &str) + Send + Sync + 'static>;

#[derive(Default)]
pub struct ControllerEventSubscribers {
    callbacks: Mutex<HashMap<String, ControllerEventCallback>>,
}

impl ControllerEventSubscribers {
    pub fn subscribe(&self, instance_id: &str, callback: ControllerEventCallback) {
        self.callbacks
            .lock()
            .unwrap()
            .insert(instance_id.to_string(), callback);
    }

    pub fn unsubscribe(&self, instance_id: &str) {
        self.callbacks.lock().unwrap().remove(instance_id);
    }

    pub fn emit(&self, message: &str, details: &str) {
        // 先取快照、再释放锁。订阅者可以在回调中更新订阅，不阻塞池的生命周期操作。
        let callbacks: Vec<_> = self.callbacks.lock().unwrap().values().cloned().collect();
        for callback in callbacks {
            callback(message, details);
        }
    }
}

#[derive(Clone)]
pub struct ControllerPoolEntry {
    pub controller: Controller,
    pub subscribers: Arc<ControllerEventSubscribers>,
    pub connection_id: i64,
}

#[derive(Default, PartialEq, Eq)]
pub enum StartupTasks {
    #[default]
    Pending,
    Started,
    Restarting,
}

/// MaaFramework 运行时状态
#[derive(Default)]
pub struct MaaState {
    pub lib_dir: Mutex<Option<PathBuf>>,
    pub resource_dir: Mutex<Option<PathBuf>>,
    pub instances: Mutex<HashMap<String, InstanceRuntime>>,
    pub startup_tasks: tokio::sync::Mutex<StartupTasks>,
    /// 前置程序停止请求（用于中断等待退出）
    pub pre_action_stop_requests: super::pre_action_stops::PreActionStops,
    /// Controller 连接池：相同配置的 Controller 复用同一个 MaaControllerHandle
    pub controller_pool: Mutex<HashMap<ControllerConfig, ControllerPoolEntry>>,
    pub controller_connection_gates: super::callback_lifecycle::ConnectionGates<ControllerConfig>,
    pub win32_child_session_gate: Arc<tokio::sync::Mutex<()>>,
    /// 缓存的 ADB 设备列表（全局共享，避免重复搜索）
    pub cached_adb_devices: Mutex<Vec<AdbDevice>>,
    /// 缓存的 Win32 窗口列表（全局共享）
    pub cached_win32_windows: Mutex<Vec<Win32Window>>,
    /// 缓存的 WlRoots socket 列表（全局共享）
    pub cached_wlroots_sockets: Mutex<Vec<String>>,
    /// 缓存的 gamescope 实例列表（全局共享）
    pub cached_gamescope_instances: Mutex<Vec<GamescopeInstance>>,
    /// Portal ScreenCast 会话的 restore token（仅存内存，不落盘）
    pub portal_restore_token: Mutex<Option<String>>,
    /// 运行日志缓冲区（前端推送，页面刷新后恢复）
    pub log_buffer: Mutex<LogBuffer>,
    /// 后端统一截图服务（确保每实例只有一份 post_screencap 在运行）
    pub screenshot_service: crate::screenshot_service::ScreenshotService,
}

impl MaaState {
    /// 清理所有实例的 agent 子进程
    pub fn cleanup_all_agent_children(&self) {
        let lock_start = std::time::Instant::now();
        let instances = self.instances.lock();
        log::info!(
            "[exit] Acquired instances lock for agent cleanup in {}ms",
            lock_start.elapsed().as_millis()
        );
        if let Ok(mut instances) = instances {
            for (id, instance) in instances.iter_mut() {
                for mut child in instance.agent_children.drain(..) {
                    log::info!("Killing agent child process for instance: {}", id);
                    if let Err(e) = child.kill() {
                        log::warn!(
                            "Failed to kill agent child process for instance {}: {:?}",
                            id,
                            e
                        );
                    }
                    // 回收子进程，避免 *nix 上产生僵尸进程
                    let _ = child.wait();
                }
            }
        }
    }
}

/// Maa回调事件
#[derive(Clone, Serialize, Deserialize)]
pub struct MaaCallbackEvent {
    pub instance_id: String,
    pub message: String,
    pub details: String,
}

/// 实例状态变更事件（用于 Tauri WebView 端监听）
#[derive(Clone, Serialize, Deserialize)]
pub struct StateChangedEvent {
    pub instance_id: String,
    pub kind: String,
}

/// Agent 配置
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentConfig {
    pub child_exec: String,
    pub child_args: Option<Vec<String>>,
    pub identifier: Option<String>,
}

/// 任务配置
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TaskConfig {
    pub entry: String,
    pub pipeline_override: String,
    /// 对应的前端选中任务 ID（用于后端跟踪 per-task 状态）
    #[serde(default)]
    pub selected_task_id: Option<String>,
    /// interface 任务名（如 `SwitchTeam`），仅用于遥测埋点
    #[serde(default)]
    pub task_name: Option<String>,
    /// 任务选项摘要（已由前端脱敏），仅用于遥测埋点
    #[serde(default)]
    pub options: Option<BTreeMap<String, String>>,
}

/// 当前 controller 描述（前端传入，仅用于遥测埋点）
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ControllerInfo {
    /// interface 中的 controller 名，如 `Win32-Front`
    #[serde(default)]
    pub name: Option<String>,
    /// controller 类型，如 `Win32`/`Adb`
    #[serde(default, rename = "type")]
    pub type_name: Option<String>,
}

/// 版本检查结果
#[derive(Serialize)]
pub struct VersionCheckResult {
    /// 当前 MaaFramework 版本
    pub current: String,
    /// 最小支持版本
    pub minimum: String,
    /// 是否满足最小版本要求
    pub is_compatible: bool,
}

/// changes.json 结构
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChangesJson {
    #[serde(default)]
    pub added: Vec<String>,
    #[serde(default)]
    pub deleted: Vec<String>,
    #[serde(default)]
    pub modified: Vec<String>,
}

/// 下载进度事件数据
#[derive(Clone, Serialize)]
pub struct DownloadProgressEvent {
    pub session_id: u64,
    pub downloaded_size: u64,
    pub total_size: u64,
    pub speed: u64,
    pub progress: f64,
}

/// 下载结果
#[derive(Clone, Serialize)]
pub struct DownloadResult {
    /// 下载会话 ID
    pub session_id: u64,
    /// 实际保存的文件路径（可能与请求的路径不同，如果从 URL 或 header 检测到正确的文件名）
    pub actual_save_path: String,
    /// 从 URL 或 Content-Disposition 提取的文件名（如果有）
    pub detected_filename: Option<String>,
}

/// 系统信息结构
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SystemInfo {
    pub os: String,
    pub os_version: String,
    pub arch: String,
    pub tauri_version: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct GitHubAsset {
    pub name: String,
    pub browser_download_url: String,
    pub size: u64,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct GitHubRelease {
    pub tag_name: String,
    pub name: String,
    pub body: Option<String>,
    pub prerelease: bool,
    pub assets: Vec<GitHubAsset>,
}

/// WebView2 目录信息
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WebView2DirInfo {
    pub path: String,
    pub system: bool,
}
