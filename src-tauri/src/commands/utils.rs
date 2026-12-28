//! 辅助函数
//!
//! 提供路径处理和其他通用工具函数

use super::run_completion::TaskOutcome;
use super::types::{
    InstanceRuntime, MaaCallbackEvent, MaaState, NativeTaskSnapshot, StateChangedEvent, TaskStatus,
};
use crate::ws_broadcast::{WsBroadcast, WsEvent};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager};

/// Lock-free Android WebView lifecycle gate protecting `wry::MainPipe`'s bounded(8) channel
/// when `MainActivity` is finished (Case A reclaim / OS destroy) or when `RustWebView` is
/// unloaded to `about:blank` during long screensaver farming (Case B reclaim).
#[derive(Debug)]
pub(crate) struct AndroidWebViewLifecycleGate {
    attached: AtomicBool,
    reclaim_intentional: AtomicBool,
}

impl AndroidWebViewLifecycleGate {
    pub(crate) const fn new(attached: bool) -> Self {
        Self {
            attached: AtomicBool::new(attached),
            reclaim_intentional: AtomicBool::new(false),
        }
    }

    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    pub(crate) fn is_emit_ready(&self) -> bool {
        self.attached.load(Ordering::Acquire)
    }

    pub(crate) fn is_reclaim_intentional(&self) -> bool {
        self.reclaim_intentional.load(Ordering::Acquire)
    }

    pub(crate) fn on_activity_attached(&self) {
        self.reclaim_intentional.store(false, Ordering::Release);
        self.attached.store(true, Ordering::Release);
    }

    pub(crate) fn on_activity_destroyed(&self) {
        // Keep `reclaim_intentional` intact until the subsequent `RunEvent::Exit`
        // handler inspects it and until a recreated Activity calls `on_activity_attached`.
        self.attached.store(false, Ordering::Release);
    }

    pub(crate) fn set_lifecycle(&self, attached: bool, reclaim_intentional: bool) {
        if attached {
            self.reclaim_intentional
                .store(reclaim_intentional, Ordering::Release);
            self.attached.store(true, Ordering::Release);
        } else {
            self.attached.store(false, Ordering::Release);
            self.reclaim_intentional
                .store(reclaim_intentional, Ordering::Release);
        }
    }
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
static ANDROID_WEBVIEW_LIFECYCLE: AndroidWebViewLifecycleGate =
    AndroidWebViewLifecycleGate::new(true);

/// Returns `true` when it is safe to push events / JNI plugin calls toward the Tauri WebView.
/// On Android, returns `false` while WebView is reclaimed (`about:blank` / Case B) or
/// `MainActivity` is finishing/destroyed (Case A / OS background kill).
pub(crate) fn is_webview_emit_ready() -> bool {
    #[cfg(target_os = "android")]
    {
        ANDROID_WEBVIEW_LIFECYCLE.is_emit_ready()
    }
    #[cfg(not(target_os = "android"))]
    {
        true
    }
}

/// Returns `true` when the desktop main window is currently hidden to the system tray.
/// Always `false` on mobile targets.
pub(crate) fn is_desktop_main_window_hidden_to_tray() -> bool {
    #[cfg(desktop)]
    {
        crate::tray::is_main_window_hidden_to_tray()
    }
    #[cfg(not(desktop))]
    {
        false
    }
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn is_android_reclaim_intentional() -> bool {
    ANDROID_WEBVIEW_LIFECYCLE.is_reclaim_intentional()
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn on_android_activity_attached() {
    ANDROID_WEBVIEW_LIFECYCLE.on_activity_attached();
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn on_android_activity_destroyed() {
    ANDROID_WEBVIEW_LIFECYCLE.on_activity_destroyed();
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn set_android_webview_lifecycle(attached: bool, reclaim_intentional: bool) {
    ANDROID_WEBVIEW_LIFECYCLE.set_lifecycle(attached, reclaim_intentional);
}

/// Emits a Tauri event to the currently attached WebView only when the WebView is live.
/// Returns `Ok(false)` silently (zero `MainPipe` traffic, zero error logs) when Android
/// WebView is reclaimed or destroyed, and routes to the latest recreated `AppHandle` when live.
pub(crate) fn emit_to_webview_if_ready<S: serde::Serialize + Clone>(
    app: &AppHandle,
    event: &str,
    payload: S,
) -> Result<bool, tauri::Error> {
    if !is_webview_emit_ready() {
        return Ok(false);
    }
    let target_app = active_app_handle(app);
    target_app.emit(event, payload)?;
    Ok(true)
}

#[cfg(mobile)]
static MOBILE_DATA_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
#[cfg(mobile)]
static MOBILE_RESOURCE_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

#[cfg(mobile)]
pub fn init_mobile_paths(app: &AppHandle) -> Result<(), String> {
    if MOBILE_DATA_DIR.get().is_some() && MOBILE_RESOURCE_DIR.get().is_some() {
        return Ok(());
    }
    let path = app.path().app_data_dir().map_err(|error| error.to_string())?;
    std::fs::create_dir_all(&path).map_err(|error| error.to_string())?;
    #[cfg(target_os = "android")]
    let resources = crate::fgaa_bundle::install_embedded(&path)?;
    #[cfg(not(target_os = "android"))]
    let resources = path.clone();
    let _ = MOBILE_RESOURCE_DIR.set(resources);
    let _ = MOBILE_DATA_DIR.set(path);
    Ok(())
}

/// Resolve the currently attached AppHandle (follows recreated Android MainActivity).
pub(crate) fn active_app_handle(app: &AppHandle) -> AppHandle {
    #[cfg(target_os = "android")]
    {
        crate::fgaa_android_host::current_app().unwrap_or_else(|| app.clone())
    }
    #[cfg(not(target_os = "android"))]
    {
        app.clone()
    }
}

/// 发送回调事件到前端（Tauri WebView + WebSocket 浏览器客户端）
pub fn emit_callback_event<S: Into<String>>(
    app: &AppHandle,
    instance_id: &str,
    message: S,
    details: S,
) {
    let message = message.into();
    let details = details.into();

    let target_app = active_app_handle(app);

    // 广播到所有 WebSocket 客户端
    if let Some(ws) = target_app.try_state::<Arc<WsBroadcast>>() {
        ws.send(WsEvent::MaaCallback {
            instance_id: instance_id.to_string(),
            message: message.clone(),
            details: details.clone(),
        });
    }

    // 发送到 Tauri WebView（Android 回收/销毁态静默跳过，避免阻塞 wry MainPipe）
    let event = MaaCallbackEvent {
        instance_id: instance_id.to_string(),
        message,
        details,
    };
    if let Err(e) = emit_to_webview_if_ready(&target_app, "maa-callback", event) {
        if is_webview_emit_ready() {
            log::error!("Failed to emit maa-callback: {}", e);
        } else {
            log::debug!("Suppressed maa-callback emit while WebView detached: {}", e);
        }
    }
}

/// 发送实例状态变更事件（双通道：WS 浏览器客户端 + Tauri WebView）
///
/// Tauri 端和 WebUI 端都会收到此事件，用于刷新 `isRunning`、连接状态等运行时信息。
pub fn emit_state_changed(app: &AppHandle, instance_id: &str, kind: &str) {
    let target_app = active_app_handle(app);

    // 广播到所有 WebSocket 客户端
    if let Some(ws) = target_app.try_state::<Arc<WsBroadcast>>() {
        ws.send(WsEvent::StateChanged {
            instance_id: instance_id.to_string(),
            kind: kind.to_string(),
        });
    }

    // 发送到 Tauri WebView（Android 回收/销毁态静默跳过）
    let event = StateChangedEvent {
        instance_id: instance_id.to_string(),
        kind: kind.to_string(),
    };
    if let Err(e) = emit_to_webview_if_ready(&target_app, "state-changed", event) {
        if is_webview_emit_ready() {
            log::error!("Failed to emit state-changed: {}", e);
        } else {
            log::debug!("Suppressed state-changed emit while WebView detached: {}", e);
        }
    }
}

/// Normalize explicit cancellation for both single-task and queue entry points.
pub fn dispatch_task_callback(
    maa_state: &Arc<MaaState>,
    app: &AppHandle,
    instance_id: &str,
    lifetime: &super::callback_lifecycle::CallbackGuard,
    message: &str,
    details: &str,
) {
    if !lifetime.is_active() {
        return;
    }
    let effective_message = {
        let instances = maa_state.instances.lock().ok();
        let instance = instances.as_ref().and_then(|all| all.get(instance_id));
        instance.map_or(message, |instance| {
            crate::task_cancellation::callback_message(&instance.task_run_state, message, details)
        })
    };
    let (effective_message, normalized) = handle_task_callback(
        maa_state,
        app,
        instance_id,
        lifetime,
        effective_message,
        details,
    );
    emit_callback_event(
        app,
        instance_id,
        effective_message,
        normalized.as_deref().unwrap_or(details),
    );
}

/// 处理 MaaFramework 任务回调，在 Rust 侧更新 TaskRunState（单一真相来源）
///
/// 应在 tasker sink 中调用，在 `emit_callback_event` 之前处理任务状态变更。
/// 负责跟踪 Tasker.Task.Starting / Succeeded / Failed / Cancelled，并在所有任务完成后
/// 更新 `overall_status` 并发射 `tasks-completed` 事件。
/// 返回与状态判定一致的回调名称，以及旧版 StopTask 回调需要修正时供前端转发的详情。
pub fn handle_task_callback<'a>(
    maa_state: &Arc<MaaState>,
    app: &AppHandle,
    instance_id: &str,
    lifetime: &super::callback_lifecycle::CallbackGuard,
    message: &'a str,
    details: &str,
) -> (&'a str, Option<String>) {
    if !message.starts_with("Tasker.Task.") {
        return (message, None);
    }

    let Ok(mut detail) = serde_json::from_str::<serde_json::Value>(details) else {
        return (message, None);
    };
    let Some(task_id) = detail["task_id"].as_i64() else {
        return (message, None);
    };
    let entry = detail["entry"].as_str().map(str::to_owned);
    let reason = detail["reason"].as_str().map(str::to_owned);
    let mut effective_message = message;
    let outcome;
    let mut forwarded_details = None;
    let mut completion = None;
    {
        let mut instances = match maa_state.instances.lock() {
            Ok(g) => g,
            Err(_) => return (effective_message, None),
        };
        let instance = match instances.get_mut(instance_id) {
            Some(i) => i,
            None => return (effective_message, None),
        };
        if !instance.callback_lifetime.is_current(lifetime) {
            return (effective_message, None);
        }
        let state = &instance.task_run_state;
        outcome = TaskOutcome::from_callback(message, detail["status"].as_i64(), reason.as_deref(), || {
            state.pending_task_ids.get(state.current_task_index) == Some(&task_id)
                && !instance.stop_in_progress
                && instance
                    .tasker
                    .as_ref()
                    .is_some_and(|t| t.running() && !t.stopping())
        });
        if outcome.is_none() && message != "Tasker.Task.Starting" {
            return (effective_message, None);
        }
        // Old/duplicate events from a removed queue must not mutate a new run.
        if !instance.task_run_state.pending_task_ids.contains(&task_id) {
            // The synthetic stop task was posted by the framework, not by MXU.
            if outcome.is_some()
                && entry.as_deref() == Some("MaaTaskerPostStop")
                && instance.queue_result().is_none()
            {
                if let Some((tasker, completion)) = instance.begin_framework_stop() {
                    drop(instances);
                    emit_state_changed(app, instance_id, "task-progress");
                    schedule_run_completion(maa_state, app, instance_id, tasker, completion);
                }
            }
            return (effective_message, None);
        }
        if detail["status"].is_null()
            && outcome == Some(TaskOutcome::Succeeded)
            && reason.as_deref() == Some("cancelled")
        {
            detail["reason"] = "completed".into();
            forwarded_details = Some(detail.to_string());
        }
        if instance.task_results.contains_key(&task_id) {
            return (effective_message, forwarded_details); // One terminal outcome per submitted task.
        }
        if crate::fgaa_queue::is_historical(&instance.task_run_state, task_id)
            || instance.task_run_state.fgaa_cancelled_ids.contains(&task_id)
            || instance.task_run_state.user_cancelled_ids.contains(&task_id)
        {
            return (effective_message, forwarded_details);
        }
        let is_fgaa = entry.as_deref().is_some_and(crate::fgaa_queue::is_fgaa_entry);
        let mut fgaa_completed: Option<bool> = None;
        if outcome.is_some() && is_fgaa {
            let completed = instance
                .tasker
                .as_ref()
                .and_then(|tasker| tasker.get_task_detail(task_id).ok().flatten())
                .is_some_and(|detail| crate::fgaa_queue::completed(&detail));
            fgaa_completed = Some(completed);
            if outcome != Some(TaskOutcome::Succeeded) || !completed {
                effective_message = "Tasker.Task.Failed";
                drop(instances);
                stop_fgaa_queue_with_detail(
                    maa_state,
                    app,
                    instance_id,
                    task_id,
                    entry,
                    Some(completed),
                );
                return (effective_message, forwarded_details);
            }
            if crate::fgaa_queue::take_stop_queue_after_battle(instance_id, task_id) {
                instance.task_results.insert(task_id, TaskOutcome::Succeeded);
                instance.record_terminal_task(
                    task_id,
                    TaskStatus::Succeeded,
                    entry.clone(),
                    Some("stop_queue_after_battle"),
                    Some(true),
                );
                crate::fgaa_queue::stop_remaining_queue_cleanly(
                    &mut instance.task_run_state,
                    task_id,
                );
                if let Some(tasker) = instance.tasker.as_ref() {
                    if tasker.running() {
                        let _ = tasker.post_stop();
                    }
                }
                completion = instance.begin_completion(true);
                drop(instances);
                super::telemetry::on_task_finished(instance_id, task_id, TaskOutcome::Succeeded);
                emit_state_changed(app, instance_id, "task-progress");
                if let Some((tasker, completion)) = completion {
                    schedule_run_completion(maa_state, app, instance_id, tasker, completion);
                }
                return (effective_message, forwarded_details);
            }
        }
        if let Some(outcome) = outcome {
            instance.task_results.insert(task_id, outcome);
            let (terminal_status, default_reason) = match outcome {
                TaskOutcome::Succeeded => (TaskStatus::Succeeded, "callback_succeeded"),
                TaskOutcome::Failed => (TaskStatus::Failed, "callback_failed"),
                TaskOutcome::Cancelled => (TaskStatus::Cancelled, "callback_cancelled"),
            };
            instance.record_terminal_task(
                task_id,
                terminal_status,
                entry.clone(),
                reason.as_deref().or(Some(default_reason)),
                fgaa_completed,
            );
            let state = &mut instance.task_run_state;
            if let Some(selected_id) = state.mappings.get(&task_id).cloned() {
                state
                    .statuses
                    .insert(selected_id, outcome.as_str().to_string());
            }

            // selected_task_id is optional in both HTTP APIs. Framework task IDs,
            // rather than UI status mappings, determine whether the queue finished.
            let result = instance.queue_result();
            let all_completed = result.is_some() || instance.stop_in_progress;
            if all_completed {
                completion = instance.begin_completion(result == Some(true));
            } else {
                // A disconnected controller can reject the synthetic stop task.
                // This normal terminal event then owns cleanup of the discarded queue.
                completion = instance.begin_framework_stop();
            }
        } else {
            let state = &mut instance.task_run_state;
            if let Some(idx) = state.pending_task_ids.iter().position(|&id| id == task_id) {
                state.current_task_index = idx;
            }
            if let Some(selected_id) = state.mappings.get(&task_id).cloned() {
                state.statuses.insert(selected_id, "running".to_string());
            }
        }
    }; // 锁在此处释放

    // 遥测埋点（锁外调用，仅操作 telemetry 内部的 RUNS 锁）
    if let Some(outcome) = outcome {
        super::telemetry::on_task_finished(instance_id, task_id, outcome);
    } else {
        super::telemetry::on_task_start(instance_id, task_id);
    }
    // 通知前端刷新状态
    emit_state_changed(app, instance_id, "task-progress");
    if let Some((tasker, completion)) = completion {
        schedule_run_completion(maa_state, app, instance_id, tasker, completion);
    }
    (effective_message, forwarded_details)
}

/// Android Scudo / Bionic native heap allocator statistics (64-bit byte counts from
/// `libc::mallinfo()`, which is identical to `mallinfo2` on Android Bionic where
/// `mallinfo2` is `__RENAME(mallinfo)` with `size_t` fields).
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeHeapAllocatorStats {
    pub arena_bytes: u64,
    pub uordblks_bytes: u64,
    pub fordblks_bytes: u64,
    pub hblkhd_bytes: u64,
}

#[cfg(target_os = "android")]
const ANDROID_M_DECAY_TIME: libc::c_int = -100;
#[cfg(target_os = "android")]
const ANDROID_M_PURGE: libc::c_int = -101;
#[cfg(target_os = "android")]
const ANDROID_M_PURGE_ALL: libc::c_int = -104;

#[cfg(target_os = "android")]
type AndroidMalloptFn = unsafe extern "C" fn(libc::c_int, libc::c_int) -> libc::c_int;

#[cfg(target_os = "android")]
fn resolve_android_mallopt() -> Option<AndroidMalloptFn> {
    static MALLOPT: std::sync::OnceLock<Option<AndroidMalloptFn>> = std::sync::OnceLock::new();
    *MALLOPT.get_or_init(|| {
        // Resolve dynamically via `dlsym` because `minSdk = 24` links against API 24 stubs
        // while Bionic introduced `mallopt()` in API 26 (`M_DECAY_TIME` API 27, `M_PURGE`
        // API 28, `M_PURGE_ALL` API 34).
        const SYM: &[u8] = b"mallopt\0";
        // SAFETY: `SYM` is NUL-terminated; `RTLD_DEFAULT` searches loaded libc symbols.
        let ptr = unsafe { libc::dlsym(libc::RTLD_DEFAULT, SYM.as_ptr().cast()) };
        if ptr.is_null() {
            None
        } else {
            // SAFETY: On Android Bionic API 26+, `mallopt` has C ABI `int mallopt(int, int)`.
            Some(unsafe { std::mem::transmute::<*mut libc::c_void, AndroidMalloptFn>(ptr) })
        }
    })
}

/// Configure Scudo's periodic page-decay interval once at Android startup (`M_DECAY_TIME = 1`,
/// device-specific periodic release without the steady-state latency cost of `0`).
/// Safe idempotent no-op returning `false` on non-Android or pre-API-27 Android.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn init_android_native_heap_decay() -> bool {
    #[cfg(target_os = "android")]
    {
        static APPLIED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
        *APPLIED.get_or_init(|| {
            let Some(mallopt) = resolve_android_mallopt() else {
                return false;
            };
            // SAFETY: Calling Bionic's `mallopt(M_DECAY_TIME, 1)` once at process startup.
            let ok = unsafe { mallopt(ANDROID_M_DECAY_TIME, 1) } == 1;
            log::info!("[android-heap] mallopt(M_DECAY_TIME, 1) applied={ok}");
            ok
        })
    }
    #[cfg(not(target_os = "android"))]
    {
        false
    }
}

/// Explicitly purge unused native heap pages back to the Android kernel via Scudo/Bionic
/// `mallopt(M_PURGE_ALL, 0)` (API 34+) with fallback `mallopt(M_PURGE, 0)` (API 28+).
/// No-op returning `false` on non-Android platforms.
pub(crate) fn purge_android_native_heap() -> bool {
    #[cfg(target_os = "android")]
    {
        let Some(mallopt) = resolve_android_mallopt() else {
            return false;
        };
        // SAFETY: `M_PURGE_ALL` (-104) ignores its value argument and returns 1 on success.
        if unsafe { mallopt(ANDROID_M_PURGE_ALL, 0) } == 1 {
            log::debug!("[android-heap] mallopt(M_PURGE_ALL) succeeded");
            return true;
        }
        // SAFETY: `M_PURGE` (-101) fallback for Android API 28-33; returns 1 on success.
        let purged = unsafe { mallopt(ANDROID_M_PURGE, 0) } == 1;
        log::debug!("[android-heap] mallopt(M_PURGE) fallback result={purged}");
        purged
    }
    #[cfg(not(target_os = "android"))]
    {
        false
    }
}

#[cfg(any(target_os = "windows", test))]
const WINDOWS_WORKING_SET_TRIM_MIN_INTERVAL: std::time::Duration =
    std::time::Duration::from_secs(10);

#[cfg(any(target_os = "windows", test))]
pub(crate) struct WorkingSetTrimLimiter {
    last_trim_at: std::sync::Mutex<Option<std::time::Instant>>,
    min_interval: std::time::Duration,
}

#[cfg(any(target_os = "windows", test))]
impl WorkingSetTrimLimiter {
    pub(crate) const fn new(min_interval: std::time::Duration) -> Self {
        Self {
            last_trim_at: std::sync::Mutex::new(None),
            min_interval,
        }
    }

    /// Execute `trim_fn` at most once per `min_interval` to prevent working-set fault thrash
    /// during active capture or back-to-back evictions.
    pub(crate) fn trim_if_due<F>(&self, now: std::time::Instant, trim_fn: F) -> bool
    where
        F: FnOnce() -> bool,
    {
        {
            let mut guard = self
                .last_trim_at
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(last) = *guard {
                if now.saturating_duration_since(last) < self.min_interval {
                    return false;
                }
            }
            *guard = Some(now);
        }
        trim_fn()
    }
}

#[cfg(target_os = "windows")]
#[link(name = "kernel32")]
extern "system" {
    fn GetCurrentProcess() -> *mut std::ffi::c_void;
    fn SetProcessWorkingSetSize(
        h_process: *mut std::ffi::c_void,
        dw_minimum_working_set_size: usize,
        dw_maximum_working_set_size: usize,
    ) -> i32;
}

#[cfg(target_os = "windows")]
fn invoke_windows_working_set_trim() -> bool {
    // SAFETY: `GetCurrentProcess()` returns the current process pseudo-handle; passing
    // `(usize::MAX, usize::MAX)` (`(SIZE_T)-1`) instructs Windows to trim the working set.
    let ok = unsafe {
        let process = GetCurrentProcess();
        SetProcessWorkingSetSize(process, usize::MAX, usize::MAX) != 0
    };
    if ok {
        log::debug!("[windows-mem] SetProcessWorkingSetSize working-set trim succeeded");
    } else {
        log::debug!(
            "[windows-mem] SetProcessWorkingSetSize working-set trim failed: {}",
            std::io::Error::last_os_error()
        );
    }
    ok
}

#[cfg(target_os = "windows")]
static WINDOWS_WORKING_SET_TRIM_LIMITER: WorkingSetTrimLimiter =
    WorkingSetTrimLimiter::new(WINDOWS_WORKING_SET_TRIM_MIN_INTERVAL);

/// Rate-limited Windows working-set trim (`SetProcessWorkingSetSize(GetCurrentProcess(), -1, -1)`),
/// firing at most once every 10 seconds so active screenshot capture never thrashes on page faults.
#[cfg(target_os = "windows")]
pub(crate) fn trim_windows_working_set_if_due() -> bool {
    WINDOWS_WORKING_SET_TRIM_LIMITER.trim_if_due(
        std::time::Instant::now(),
        invoke_windows_working_set_trim,
    )
}

/// Platform-appropriate idle native memory trim:
/// - Android: Scudo/Bionic `mallopt(M_PURGE_ALL / M_PURGE)`
/// - Windows: rate-limited `SetProcessWorkingSetSize(GetCurrentProcess(), -1, -1)`
/// - Other platforms: safe no-op returning `false`.
pub(crate) fn purge_platform_idle_memory() -> bool {
    #[cfg(target_os = "android")]
    {
        purge_android_native_heap()
    }
    #[cfg(target_os = "windows")]
    {
        trim_windows_working_set_if_due()
    }
    #[cfg(not(any(target_os = "android", target_os = "windows")))]
    {
        false
    }
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn format_native_heap_allocator_stats_json(stats: NativeHeapAllocatorStats) -> String {
    serde_json::to_string(&stats).unwrap_or_else(|_| {
        format!(
            r#"{{"arenaBytes":{},"uordblksBytes":{},"fordblksBytes":{},"hblkhdBytes":{}}}"#,
            stats.arena_bytes, stats.uordblks_bytes, stats.fordblks_bytes, stats.hblkhd_bytes
        )
    })
}

/// Read process native heap allocator statistics on Android via Bionic `mallinfo()`
/// (identical 64-bit `size_t` fields to `mallinfo2` on Android). Returns `None` on non-Android.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn read_android_native_heap_allocator_stats() -> Option<NativeHeapAllocatorStats> {
    #[cfg(target_os = "android")]
    {
        // SAFETY: `libc::mallinfo()` takes no arguments and returns a value-copied struct.
        let info = unsafe { libc::mallinfo() };
        Some(NativeHeapAllocatorStats {
            arena_bytes: info.arena as u64,
            uordblks_bytes: info.uordblks as u64,
            fordblks_bytes: info.fordblks as u64,
            hblkhd_bytes: info.hblkhd as u64,
        })
    }
    #[cfg(not(target_os = "android"))]
    {
        None
    }
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn native_heap_allocator_stats_json() -> Option<String> {
    read_android_native_heap_allocator_stats().map(format_native_heap_allocator_stats_json)
}

/// Result of attempting a safe, lock-free `Tasker::clear_cache()`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CacheClearOutcome {
    NotNeeded,
    Cleared,
    Skipped(&'static str),
    Failed,
}

/// Evaluate all safety preconditions for `Tasker::clear_cache()` inside `finish_when_idle` cleanup.
pub(crate) fn evaluate_idle_cache_clear_guards(
    instance: &InstanceRuntime,
    completion: &Arc<super::run_completion::RunCompletion>,
    expected_generation: u64,
    has_tasker: bool,
    tasker_identity_matches: bool,
    tasker_running: bool,
) -> Result<bool, &'static str> {
    if !instance.needs_cache_clear {
        return Ok(false);
    }
    if !has_tasker {
        return Ok(false);
    }
    if !Arc::ptr_eq(&instance.run_completion, completion) {
        return Err("instance_replaced");
    }
    if !completion.matches_pending_generation(expected_generation) {
        return Err("completion_not_pending_or_generation_mismatch");
    }
    if !tasker_identity_matches {
        return Err("tasker_identity_mismatch");
    }
    if tasker_running {
        return Err("tasker_still_running");
    }
    if instance.has_unfinished_queue() {
        return Err("queue_still_unfinished");
    }
    Ok(true)
}

/// Generic testable idle cleanup cache-clear executor:
/// 1. Under `instances` lock: verifies identity/generation/pending/idle guards and snapshots all
///    pending terminal statuses BEFORE clearing.
/// 2. Releases `instances` lock BEFORE invoking `clear_cache()`.
/// 3. Records `needs_cache_clear = false` and updates atomic counters under brief lock.
#[allow(clippy::too_many_arguments)]
pub(crate) fn run_idle_cache_clear_with<T, FExtract, FRunning, FDetail, FClear>(
    maa_state: &Arc<MaaState>,
    instance_id: &str,
    completion: &Arc<super::run_completion::RunCompletion>,
    expected_generation: u64,
    expected_tasker_id: Option<usize>,
    mut extract_tasker: FExtract,
    mut is_running: FRunning,
    mut get_detail: FDetail,
    clear_cache: FClear,
) -> CacheClearOutcome
where
    FExtract: FnMut(&InstanceRuntime) -> Option<(T, usize)>,
    FRunning: FnMut(&T) -> bool,
    FDetail: FnMut(&T, i64) -> Option<NativeTaskSnapshot>,
    FClear: FnOnce(&T) -> Result<(), String>,
{
    let planned = {
        let Ok(mut instances) = maa_state.instances.lock() else {
            return CacheClearOutcome::Skipped("instances_lock_poisoned");
        };
        let Some(instance) = instances.get_mut(instance_id) else {
            return CacheClearOutcome::Skipped("instance_missing");
        };
        if !Arc::ptr_eq(&instance.run_completion, completion) {
            return CacheClearOutcome::Skipped("instance_replaced");
        }
        let extracted = extract_tasker(instance);
        let (has_tasker, tasker_identity_matches, tasker_running) = match extracted.as_ref() {
            Some((t, id)) => (
                true,
                expected_tasker_id.is_none_or(|expected| expected == *id),
                is_running(t),
            ),
            None => (false, true, false),
        };
        match evaluate_idle_cache_clear_guards(
            instance,
            completion,
            expected_generation,
            has_tasker,
            tasker_identity_matches,
            tasker_running,
        ) {
            Ok(false) => {
                if !has_tasker {
                    instance.needs_cache_clear = false;
                }
                return CacheClearOutcome::NotNeeded;
            }
            Err(reason) => {
                instance
                    .cache_clear_skipped_count
                    .fetch_add(1, Ordering::Relaxed);
                log::debug!(
                    "Skipped Maa Tasker::clear_cache() for {} (gen={}): {}",
                    instance_id,
                    expected_generation,
                    reason
                );
                return CacheClearOutcome::Skipped(reason);
            }
            Ok(true) => {
                // Only snapshot remaining pending_task_ids as terminal once ALL idle,
                // generation, pending-barrier, and Tasker-identity guards have passed.
                instance.snapshot_pending_terminal_tasks(
                    Some((TaskStatus::Cancelled, "stop_requested")),
                    |tid| extracted.as_ref().and_then(|(t, _)| get_detail(t, tid)),
                );
                extracted
            }
        }
    };
    // `state.instances` lock is strictly dropped BEFORE calling `clear_cache()`.
    let Some((tasker_handle, tasker_id)) = planned else {
        return CacheClearOutcome::NotNeeded;
    };
    if is_running(&tasker_handle) || !completion.matches_pending_generation(expected_generation) {
        if let Ok(instances) = maa_state.instances.lock() {
            if let Some(instance) = instances
                .get(instance_id)
                .filter(|i| Arc::ptr_eq(&i.run_completion, completion))
            {
                instance
                    .cache_clear_skipped_count
                    .fetch_add(1, Ordering::Relaxed);
            }
        }
        return CacheClearOutcome::Skipped("pre_clear_recheck_failed");
    }

    match clear_cache(&tasker_handle) {
        Ok(()) => {
            if let Ok(mut instances) = maa_state.instances.lock() {
                if let Some(instance) = instances
                    .get_mut(instance_id)
                    .filter(|i| Arc::ptr_eq(&i.run_completion, completion))
                {
                    let same_tasker = extract_tasker(instance)
                        .is_some_and(|(_, current_id)| current_id == tasker_id);
                    if same_tasker {
                        instance.needs_cache_clear = false;
                    }
                    instance.cache_clear_count.fetch_add(1, Ordering::Relaxed);
                }
            }
            log::debug!(
                "Cleared Maa Tasker cache for {} (gen={})",
                instance_id,
                expected_generation
            );
            CacheClearOutcome::Cleared
        }
        Err(error) => {
            log::warn!(
                "Failed to clear Maa Tasker cache for {} (gen={}): {}",
                instance_id,
                expected_generation,
                error
            );
            if let Ok(mut instances) = maa_state.instances.lock() {
                if let Some(instance) = instances
                    .get_mut(instance_id)
                    .filter(|i| Arc::ptr_eq(&i.run_completion, completion))
                {
                    let same_tasker = extract_tasker(instance)
                        .is_some_and(|(_, current_id)| current_id == tasker_id);
                    if same_tasker {
                        // Never retry in a loop; next submitted run will re-arm `needs_cache_clear`.
                        instance.needs_cache_clear = false;
                    }
                    instance
                        .cache_clear_failed_count
                        .fetch_add(1, Ordering::Relaxed);
                }
            }
            CacheClearOutcome::Failed
        }
    }
}

/// Fallback clear executed ONLY when starting a fresh idle queue (`fresh == true`),
/// NEVER on an append (`fresh == false`). Releases `instances` lock before `clear_cache()`.
pub(crate) fn run_fresh_start_fallback_clear_with<T, FExtract, FRunning, FClear>(
    maa_state: &Arc<MaaState>,
    instance_id: &str,
    completion: &Arc<super::run_completion::RunCompletion>,
    fresh: bool,
    mut extract_tasker: FExtract,
    mut is_running: FRunning,
    clear_cache: FClear,
) -> Result<CacheClearOutcome, String>
where
    FExtract: FnMut(&InstanceRuntime) -> Option<(T, usize)>,
    FRunning: FnMut(&T) -> bool,
    FClear: FnOnce(&T) -> Result<(), String>,
{
    if !fresh {
        return Ok(CacheClearOutcome::NotNeeded);
    }
    let planned = {
        let mut instances = maa_state.instances.lock().map_err(|e| e.to_string())?;
        let instance = instances.get_mut(instance_id).ok_or("INSTANCE_REPLACED")?;
        if !Arc::ptr_eq(&instance.run_completion, completion) {
            return Err("INSTANCE_REPLACED".into());
        }
        if !instance.needs_cache_clear {
            return Ok(CacheClearOutcome::NotNeeded);
        }
        let Some((tasker_handle, tasker_id)) = extract_tasker(instance) else {
            instance.needs_cache_clear = false;
            return Ok(CacheClearOutcome::NotNeeded);
        };
        if is_running(&tasker_handle) {
            instance
                .cache_clear_skipped_count
                .fetch_add(1, Ordering::Relaxed);
            return Ok(CacheClearOutcome::Skipped("fallback_tasker_running"));
        }
        (tasker_handle, tasker_id)
    };
    // `state.instances` lock is dropped while `StartPermit` still serializes queue starts.
    let (tasker_handle, tasker_id) = planned;
    let clear_result = clear_cache(&tasker_handle);
    let mut instances = maa_state.instances.lock().map_err(|e| e.to_string())?;
    let instance = instances.get_mut(instance_id).ok_or("INSTANCE_REPLACED")?;
    if !Arc::ptr_eq(&instance.run_completion, completion) {
        return Err("INSTANCE_REPLACED".into());
    }
    let same_tasker = extract_tasker(instance).is_some_and(|(_, id)| id == tasker_id);
    if same_tasker {
        instance.needs_cache_clear = false;
    }
    match clear_result {
        Ok(()) => {
            instance.cache_clear_count.fetch_add(1, Ordering::Relaxed);
            drop(instances);
            let _ = purge_platform_idle_memory();
            log::debug!(
                "Fallback cleared Maa Tasker cache on fresh idle start for {}",
                instance_id
            );
            Ok(CacheClearOutcome::Cleared)
        }
        Err(error) => {
            instance
                .cache_clear_failed_count
                .fetch_add(1, Ordering::Relaxed);
            log::warn!(
                "Fallback Maa Tasker::clear_cache() failed for {}: {}",
                instance_id,
                error
            );
            Ok(CacheClearOutcome::Failed)
        }
    }
}

/// Result of attempting a safe, lock-free idle `MaaResource` OCR session eviction
/// (`Resource::clear()` + lazy `post_bundle()` reload + Android Scudo heap purge).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum OcrEvictionOutcome {
    NotNeeded,
    Evicted,
    Skipped(&'static str),
    Failed,
}

/// Synchronization mode for `evict_idle_resource_ocr_sessions_with`.
pub(crate) enum OcrEvictionBarrier<'a> {
    /// Caller already owns `RunCompletion::finish_when_idle`'s pending barrier for `expected_generation`.
    CompletionPending {
        completion: &'a Arc<super::run_completion::RunCompletion>,
        expected_generation: u64,
        expected_tasker_id: Option<usize>,
    },
    /// Standalone idle eviction (e.g. post-`detect_screen` or proactive Android memory trim):
    /// acquires a non-blocking `MaintenancePermit` on `RunCompletion` to exclude concurrent task starts.
    StandaloneIdle,
}

struct AtomicFlagResetGuard {
    flag: Arc<AtomicBool>,
}

impl AtomicFlagResetGuard {
    fn new(flag: Arc<AtomicBool>) -> Self {
        Self { flag }
    }
}

impl Drop for AtomicFlagResetGuard {
    fn drop(&mut self) {
        self.flag.store(false, Ordering::Release);
    }
}

/// Evaluate all safety preconditions for idle `MaaResource::clear()` + lazy `post_bundle()`
/// OCR session eviction (matching `evaluate_idle_cache_clear_guards` lock/idle/identity rigor).
#[allow(clippy::too_many_arguments)]
pub(crate) fn evaluate_idle_ocr_eviction_guards(
    instance: &InstanceRuntime,
    completion: &Arc<super::run_completion::RunCompletion>,
    expected_generation: u64,
    require_pending_barrier: bool,
    has_resource: bool,
    has_bundle_paths: bool,
    tasker_identity_matches: bool,
    tasker_running: bool,
) -> Result<bool, &'static str> {
    if !instance.needs_ocr_eviction {
        return Ok(false);
    }
    if !has_resource || !has_bundle_paths {
        return Ok(false);
    }
    if !Arc::ptr_eq(&instance.run_completion, completion) {
        return Err("instance_replaced");
    }
    if require_pending_barrier {
        if !completion.matches_pending_generation(expected_generation) {
            return Err("completion_not_pending_or_generation_mismatch");
        }
    } else if completion.is_retired()
        || completion.is_pending()
        || completion.generation() != expected_generation
    {
        return Err("completion_not_idle_or_generation_mismatch");
    }
    if !tasker_identity_matches {
        return Err("tasker_identity_mismatch");
    }
    if tasker_running {
        return Err("tasker_still_running");
    }
    if instance.has_unfinished_queue() {
        return Err("queue_still_unfinished");
    }
    Ok(true)
}

/// Generic testable idle `MaaResource` OCR session eviction executor:
/// 1. Acquires `RunCompletion` exclusivity (`CompletionPending` already owns the barrier;
///    `StandaloneIdle` takes a non-blocking `MaintenancePermit`) and non-blocking prewarm lock
///    STRICTLY in lock order `(RunCompletion -> RESOURCE_PREWARM_LOCK -> MaaState.instances)`.
/// 2. Verifies all idle/generation/identity guards under `MaaState.instances` lock, claims
///    `ocr_eviction_in_progress`, clones the `Resource` handle & bundle paths, and DROPS
///    `MaaState.instances` BEFORE any native `loaded()` / `clear()` / `post_bundle()` / `wait()`.
/// 3. Pre-checks `is_resource_loaded()` and `validate_paths()` BEFORE `clear()` so a missing
///    directory or in-flight user load is never disrupted.
/// 4. Suppresses internal `Resource.Loading.*` UI callbacks via RAII guard, calls `clear()`
///    (destroying `OCRResMgr` ORT sessions without touching custom actions `FGAA_RUN` or custom
///    recognitions `FGAA_GAME_AREA`), immediately re-posts the recorded bundle paths lazily
///    (~5-15 ms, 0 ONNX loaded), verifies `is_resource_loaded()`, and purges the native heap.
/// 5. Failure tolerance:
///    - If `clear()` fails, logs a warning, increments `ocr_eviction_failed_count`, clears
///      `needs_ocr_eviction` (no retry loop), and leaves the intact `Resource` untouched.
///    - If `clear()` succeeds and `repost_bundles()` or post-reload `is_resource_loaded()` fails,
///      logs an error, increments `ocr_eviction_failed_count`, detaches the cleared resource/tasker
///      (dropping native handles strictly OUTSIDE `instances` lock) so `resource_loaded` is never
///      falsely reported as `true` and the next run cleanly auto-prewarms, then purges the heap.
#[allow(clippy::too_many_arguments)]
pub(crate) fn evict_idle_resource_ocr_sessions_with<
    R,
    T,
    G,
    D,
    FLockPrewarm,
    FExtractResource,
    FExtractTasker,
    FTaskerRunning,
    FResourceLoaded,
    FValidatePaths,
    FClear,
    FRepost,
    FOnReloadFailed,
    FPurge,
>(
    maa_state: &Arc<MaaState>,
    instance_id: &str,
    barrier: OcrEvictionBarrier<'_>,
    try_lock_prewarm: FLockPrewarm,
    mut extract_resource: FExtractResource,
    mut extract_tasker: FExtractTasker,
    mut is_tasker_running: FTaskerRunning,
    mut is_resource_loaded: FResourceLoaded,
    validate_paths: FValidatePaths,
    clear_resource: FClear,
    repost_bundles: FRepost,
    on_post_clear_reload_failed: FOnReloadFailed,
    purge_heap: FPurge,
) -> OcrEvictionOutcome
where
    FLockPrewarm: FnOnce() -> Option<G>,
    FExtractResource: FnMut(&InstanceRuntime) -> Option<(R, usize)>,
    FExtractTasker: FnMut(&InstanceRuntime) -> Option<(T, usize)>,
    FTaskerRunning: FnMut(&T) -> bool,
    FResourceLoaded: FnMut(&R) -> bool,
    FValidatePaths: FnOnce(&[String]) -> bool,
    FClear: FnOnce(&R) -> Result<(), String>,
    FRepost: FnOnce(&R, &[String]) -> Result<(), String>,
    FOnReloadFailed: FnOnce(&mut InstanceRuntime) -> D,
    FPurge: FnOnce() -> bool,
{
    let started_at = std::time::Instant::now();
    let (completion, expected_generation, require_pending_barrier, expected_tasker_id, _maint_permit) =
        match barrier {
            OcrEvictionBarrier::CompletionPending {
                completion,
                expected_generation,
                expected_tasker_id,
            } => (
                Arc::clone(completion),
                expected_generation,
                true,
                expected_tasker_id,
                None,
            ),
            OcrEvictionBarrier::StandaloneIdle => {
                let comp = {
                    let Ok(instances) = maa_state.instances.lock() else {
                        return OcrEvictionOutcome::Skipped("instances_lock_poisoned");
                    };
                    let Some(instance) = instances.get(instance_id) else {
                        return OcrEvictionOutcome::Skipped("instance_missing");
                    };
                    if !instance.needs_ocr_eviction
                        || instance.loaded_resource_bundle_paths.is_empty()
                    {
                        return OcrEvictionOutcome::NotNeeded;
                    }
                    if instance.has_unfinished_queue() || instance.run_completion.is_pending() {
                        instance
                            .ocr_eviction_skipped_count
                            .fetch_add(1, Ordering::Relaxed);
                        return OcrEvictionOutcome::Skipped("instance_not_idle");
                    }
                    Arc::clone(&instance.run_completion)
                };
                let Some(permit) = comp.try_acquire_idle_maintenance() else {
                    if let Ok(instances) = maa_state.instances.lock() {
                        if let Some(instance) = instances
                            .get(instance_id)
                            .filter(|i| Arc::ptr_eq(&i.run_completion, &comp))
                        {
                            instance
                                .ocr_eviction_skipped_count
                                .fetch_add(1, Ordering::Relaxed);
                        }
                    }
                    return OcrEvictionOutcome::Skipped("run_completion_busy");
                };
                let gen_now = comp.generation();
                (comp, gen_now, false, None, Some(permit))
            }
        };

    // Lock order step 2: non-blocking prewarm lock BEFORE acquiring `state.instances`.
    let Some(_prewarm_guard) = try_lock_prewarm() else {
        if let Ok(instances) = maa_state.instances.lock() {
            if let Some(instance) = instances
                .get(instance_id)
                .filter(|i| Arc::ptr_eq(&i.run_completion, &completion))
            {
                instance
                    .ocr_eviction_skipped_count
                    .fetch_add(1, Ordering::Relaxed);
            }
        }
        return OcrEvictionOutcome::Skipped("resource_prewarm_in_progress");
    };

    // Lock order step 3: brief `state.instances` lock to verify guards and snapshot handles.
    let planned = {
        let Ok(mut instances) = maa_state.instances.lock() else {
            return OcrEvictionOutcome::Skipped("instances_lock_poisoned");
        };
        let Some(instance) = instances.get_mut(instance_id) else {
            return OcrEvictionOutcome::Skipped("instance_missing");
        };
        if !Arc::ptr_eq(&instance.run_completion, &completion) {
            return OcrEvictionOutcome::Skipped("instance_replaced");
        }
        let extracted_resource = extract_resource(instance);
        let extracted_tasker = extract_tasker(instance);
        let has_resource = extracted_resource.is_some();
        let has_bundle_paths = !instance.loaded_resource_bundle_paths.is_empty();
        let (tasker_identity_matches, tasker_running) = match extracted_tasker.as_ref() {
            Some((t, id)) => (
                expected_tasker_id.is_none_or(|expected| expected == *id),
                is_tasker_running(t),
            ),
            None => (expected_tasker_id.is_none(), false),
        };
        match evaluate_idle_ocr_eviction_guards(
            instance,
            &completion,
            expected_generation,
            require_pending_barrier,
            has_resource,
            has_bundle_paths,
            tasker_identity_matches,
            tasker_running,
        ) {
            Ok(false) => {
                if !has_resource {
                    instance.needs_ocr_eviction = false;
                }
                return OcrEvictionOutcome::NotNeeded;
            }
            Err(reason) => {
                instance
                    .ocr_eviction_skipped_count
                    .fetch_add(1, Ordering::Relaxed);
                log::debug!(
                    "Skipped idle Maa Resource OCR eviction for {} (gen={}): {}",
                    instance_id,
                    expected_generation,
                    reason
                );
                return OcrEvictionOutcome::Skipped(reason);
            }
            Ok(true) => {
                if instance
                    .ocr_eviction_in_progress
                    .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                    .is_err()
                {
                    instance
                        .ocr_eviction_skipped_count
                        .fetch_add(1, Ordering::Relaxed);
                    return OcrEvictionOutcome::Skipped("ocr_eviction_already_in_progress");
                }
                let Some((resource_handle, resource_id)) = extracted_resource else {
                    instance
                        .ocr_eviction_in_progress
                        .store(false, Ordering::Release);
                    return OcrEvictionOutcome::NotNeeded;
                };
                (
                    resource_handle,
                    resource_id,
                    extracted_tasker.map(|(t, _)| t),
                    instance.loaded_resource_bundle_paths.clone(),
                    Arc::clone(&instance.suppress_resource_reload_events),
                    Arc::clone(&instance.ocr_eviction_in_progress),
                )
            }
        }
    };

    // `state.instances` lock is strictly dropped BEFORE any native Resource/Tasker calls.
    let (
        resource_handle,
        resource_id,
        tasker_handle,
        bundle_paths,
        suppress_flag,
        in_progress_flag,
    ) = planned;
    let _in_progress_guard = AtomicFlagResetGuard::new(in_progress_flag);

    let barrier_valid = if require_pending_barrier {
        completion.matches_pending_generation(expected_generation)
    } else {
        !completion.is_retired()
            && !completion.is_pending()
            && completion.generation() == expected_generation
    };
    if !barrier_valid || tasker_handle.as_ref().is_some_and(&mut is_tasker_running) {
        if let Ok(instances) = maa_state.instances.lock() {
            if let Some(instance) = instances
                .get(instance_id)
                .filter(|i| Arc::ptr_eq(&i.run_completion, &completion))
            {
                instance
                    .ocr_eviction_skipped_count
                    .fetch_add(1, Ordering::Relaxed);
            }
        }
        return OcrEvictionOutcome::Skipped("pre_evict_recheck_failed");
    }

    if !is_resource_loaded(&resource_handle) {
        if let Ok(instances) = maa_state.instances.lock() {
            if let Some(instance) = instances
                .get(instance_id)
                .filter(|i| Arc::ptr_eq(&i.run_completion, &completion))
            {
                instance
                    .ocr_eviction_skipped_count
                    .fetch_add(1, Ordering::Relaxed);
            }
        }
        log::debug!(
            "Skipped idle Maa Resource OCR eviction for {} (gen={}): resource_not_loaded",
            instance_id,
            expected_generation
        );
        return OcrEvictionOutcome::Skipped("resource_not_loaded");
    }

    if !validate_paths(&bundle_paths) {
        if let Ok(instances) = maa_state.instances.lock() {
            if let Some(instance) = instances
                .get(instance_id)
                .filter(|i| Arc::ptr_eq(&i.run_completion, &completion))
            {
                instance
                    .ocr_eviction_skipped_count
                    .fetch_add(1, Ordering::Relaxed);
            }
        }
        log::warn!(
            "Skipped idle Maa Resource OCR eviction for {} (gen={}): one or more recorded bundle paths are missing",
            instance_id,
            expected_generation
        );
        return OcrEvictionOutcome::Skipped("bundle_path_missing");
    }

    // Suppress internal `Resource.Loading.*` events while lazily re-posting recorded bundles.
    suppress_flag.store(true, Ordering::Release);
    let suppress_guard = AtomicFlagResetGuard::new(suppress_flag);

    if let Err(error) = clear_resource(&resource_handle) {
        drop(suppress_guard);
        log::warn!(
            "Failed to clear Maa Resource for idle OCR eviction on {} (gen={}): {}",
            instance_id,
            expected_generation,
            error
        );
        if let Ok(mut instances) = maa_state.instances.lock() {
            if let Some(instance) = instances
                .get_mut(instance_id)
                .filter(|i| Arc::ptr_eq(&i.run_completion, &completion))
            {
                let same_resource = extract_resource(instance)
                    .is_some_and(|(_, current_id)| current_id == resource_id);
                if same_resource {
                    // Never retry in a loop; next submitted run will re-arm `needs_ocr_eviction`.
                    instance.needs_ocr_eviction = false;
                }
                instance
                    .ocr_eviction_failed_count
                    .fetch_add(1, Ordering::Relaxed);
            }
        }
        return OcrEvictionOutcome::Failed;
    }

    let repost_result = repost_bundles(&resource_handle, &bundle_paths).and_then(|()| {
        if is_resource_loaded(&resource_handle) {
            Ok(())
        } else {
            Err("resource.loaded() returned false after lazy bundle re-post".to_string())
        }
    });
    drop(suppress_guard);

    match repost_result {
        Ok(()) => {
            if let Ok(mut instances) = maa_state.instances.lock() {
                if let Some(instance) = instances
                    .get_mut(instance_id)
                    .filter(|i| Arc::ptr_eq(&i.run_completion, &completion))
                {
                    let same_resource = extract_resource(instance)
                        .is_some_and(|(_, current_id)| current_id == resource_id);
                    if same_resource {
                        instance.needs_ocr_eviction = false;
                    }
                    instance.ocr_eviction_count.fetch_add(1, Ordering::Relaxed);
                }
            }
            let heap_purged = purge_heap();
            log::info!(
                "[ocr-evict] Evicted idle Maa Resource OCR sessions for {} (gen={}, bundles={}, elapsed_ms={}, heap_purged={})",
                instance_id,
                expected_generation,
                bundle_paths.len(),
                started_at.elapsed().as_millis(),
                heap_purged
            );
            OcrEvictionOutcome::Evicted
        }
        Err(error) => {
            log::error!(
                "[ocr-evict] Re-posting {} lazy bundle(s) after Resource::clear() failed for {} (gen={}): {}; detaching cleared resource so next run re-prewarms cleanly",
                bundle_paths.len(),
                instance_id,
                expected_generation,
                error
            );
            let detached_handles = {
                if let Ok(mut instances) = maa_state.instances.lock() {
                    instances
                        .get_mut(instance_id)
                        .filter(|i| Arc::ptr_eq(&i.run_completion, &completion))
                        .and_then(|instance| {
                            let same_resource = extract_resource(instance)
                                .is_some_and(|(_, current_id)| current_id == resource_id);
                            instance
                                .ocr_eviction_failed_count
                                .fetch_add(1, Ordering::Relaxed);
                            if same_resource {
                                instance.needs_ocr_eviction = false;
                                Some(on_post_clear_reload_failed(instance))
                            } else {
                                None
                            }
                        })
                } else {
                    None
                }
            };
            // Drop any detached native Resource/Tasker handles strictly OUTSIDE `state.instances`.
            drop(detached_handles);
            // `clear()` already freed OCR sessions, so still purge Scudo free pages.
            let _ = purge_heap();
            OcrEvictionOutcome::Failed
        }
    }
}

fn repost_resource_bundles_lazily(
    resource: &maa_framework::resource::Resource,
    bundle_paths: &[String],
) -> Result<(), String> {
    super::maa_core::configure_desktop_resource_ocr_provider(resource);
    let mut jobs = Vec::with_capacity(bundle_paths.len());
    for path in bundle_paths {
        let job = resource
            .post_bundle(path)
            .map_err(|e| format!("post_bundle({path}) failed: {e}"))?;
        if job.id == 0 {
            return Err(format!("post_bundle({path}) returned MaaInvalidId"));
        }
        jobs.push((path.as_str(), job.id));
    }
    for (path, job_id) in jobs {
        let status = resource.wait(job_id);
        if status != maa_framework::MaaStatus::SUCCEEDED {
            return Err(format!(
                "post_bundle({path}) wait(id={job_id}) finished with status {status:?}"
            ));
        }
    }
    Ok(())
}

/// Trigger (a): Evict idle MaaResource OCR sessions inside `schedule_run_completion`'s
/// `finish_when_idle` barrier right after `run_idle_cache_clear_with`.
pub(crate) fn evict_idle_resource_ocr_sessions_for_completion(
    maa_state: &Arc<MaaState>,
    instance_id: &str,
    completion: &Arc<super::run_completion::RunCompletion>,
    expected_generation: u64,
    expected_tasker_id: Option<usize>,
) -> OcrEvictionOutcome {
    evict_idle_resource_ocr_sessions_with(
        maa_state,
        instance_id,
        OcrEvictionBarrier::CompletionPending {
            completion,
            expected_generation,
            expected_tasker_id,
        },
        || super::maa_agent::try_lock_resource_prewarm().ok(),
        |instance| instance.resource.as_ref().map(|r| (r.clone(), r.raw() as usize)),
        |instance| instance.tasker.as_ref().map(|t| (t.clone(), t.raw() as usize)),
        |t| t.running(),
        |r| r.loaded(),
        |paths| paths.iter().all(|p| std::path::Path::new(p).is_dir()),
        |r| r.clear().map_err(|e| e.to_string()),
        repost_resource_bundles_lazily,
        |instance| {
            instance.needs_cache_clear = false;
            instance.loaded_resource_bundle_paths.clear();
            (instance.tasker.take(), instance.resource.take())
        },
        purge_platform_idle_memory,
    )
}

/// Trigger (b): Evict idle MaaResource OCR sessions for a single instance outside
/// `finish_when_idle` (e.g. post-`detect_screen` cleanup). Never touches running instances.
pub(crate) fn evict_idle_resource_ocr_sessions_standalone(
    maa_state: &Arc<MaaState>,
    instance_id: &str,
) -> OcrEvictionOutcome {
    evict_idle_resource_ocr_sessions_with(
        maa_state,
        instance_id,
        OcrEvictionBarrier::StandaloneIdle,
        || super::maa_agent::try_lock_resource_prewarm().ok(),
        |instance| instance.resource.as_ref().map(|r| (r.clone(), r.raw() as usize)),
        |instance| instance.tasker.as_ref().map(|t| (t.clone(), t.raw() as usize)),
        |t| t.running(),
        |r| r.loaded(),
        |paths| paths.iter().all(|p| std::path::Path::new(p).is_dir()),
        |r| r.clear().map_err(|e| e.to_string()),
        repost_resource_bundles_lazily,
        |instance| {
            instance.needs_cache_clear = false;
            instance.loaded_resource_bundle_paths.clear();
            (instance.tasker.take(), instance.resource.take())
        },
        purge_platform_idle_memory,
    )
}

/// Trigger (c): Evict idle MaaResource OCR sessions across all currently idle instances
/// (called from Android proactive battle trim / background trim). Strictly skips every
/// running instance; never calls `Resource::clear()` while a Tasker is actively executing.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn evict_all_idle_instances_ocr_sessions(maa_state: &Arc<MaaState>) -> usize {
    let candidate_ids: Vec<String> = {
        let Ok(instances) = maa_state.instances.lock() else {
            return 0;
        };
        instances
            .iter()
            .filter_map(|(id, inst)| {
                (inst.needs_ocr_eviction
                    && inst.resource.is_some()
                    && !inst.loaded_resource_bundle_paths.is_empty()
                    && !inst.is_running())
                .then(|| id.clone())
            })
            .collect()
    };
    let mut evicted = 0usize;
    for id in candidate_ids {
        if evict_idle_resource_ocr_sessions_standalone(maa_state, &id)
            == OcrEvictionOutcome::Evicted
        {
            evicted += 1;
        }
    }
    evicted
}

/// Reconcile an abandoned native queue before a new run can reset its state.
/// The observer may not have been scheduled yet when Start arrives after idle.
pub(super) fn acquire_task_start(
    maa_state: &Arc<MaaState>,
    app: &AppHandle,
    instance_id: &str,
    completion: &Arc<super::run_completion::RunCompletion>,
    reset_state: bool,
) -> Result<super::run_completion::StartPermit, String> {
    loop {
        let permit = completion.acquire_start();
        let mut is_fresh_start = false;
        let abandoned = {
            let mut instances = maa_state.instances.lock().map_err(|e| e.to_string())?;
            let instance = instances.get_mut(instance_id).ok_or("INSTANCE_REPLACED")?;
            if !Arc::ptr_eq(&instance.run_completion, completion) {
                return Err("INSTANCE_REPLACED".into());
            }
            match instance.prepare_submission(reset_state) {
                Err(error) if error == "TASK_QUEUE_ABANDONED" => instance.begin_stop(),
                Err(error) => return Err(error),
                Ok(fresh) => {
                    is_fresh_start = fresh;
                    if fresh {
                        crate::fgaa_queue::clear_stop_queue_after_battle(instance_id);
                        super::focus::begin_run(instance_id);
                    }
                    None
                }
            }
        };
        if let Some((tasker, finishing)) = abandoned {
            drop(permit);
            schedule_run_completion(maa_state, app, instance_id, tasker, finishing);
        } else {
            if is_fresh_start {
                let _ = run_fresh_start_fallback_clear_with(
                    maa_state,
                    instance_id,
                    completion,
                    true,
                    |instance| instance.tasker.as_ref().map(|t| (t.clone(), t.raw() as usize)),
                    |tasker| tasker.running(),
                    |tasker| tasker.clear_cache().map_err(|e| e.to_string()),
                )?;
            }
            return Ok(permit);
        }
    }
}

/// Stop only a currently tracked FGA run. Late child EOF cannot stop its replacement.
pub(crate) fn stop_fgaa_queue(
    maa_state: &Arc<MaaState>,
    app: &AppHandle,
    instance_id: &str,
    task_id: i64,
) -> bool {
    stop_fgaa_queue_with_detail(maa_state, app, instance_id, task_id, None, Some(false))
}

fn stop_fgaa_queue_with_detail(
    maa_state: &Arc<MaaState>,
    app: &AppHandle,
    instance_id: &str,
    task_id: i64,
    entry: Option<String>,
    fgaa_completed: Option<bool>,
) -> bool {
    crate::fgaa_queue::clear_stop_queue_after_battle(instance_id);
    let completion = {
        let Ok(mut instances) = maa_state.instances.lock() else {
            return false;
        };
        let Some(instance) = instances.get_mut(instance_id) else {
            return false;
        };
        if !crate::fgaa_queue::is_active_with_results(
            &instance.task_run_state,
            &instance.task_results,
            task_id,
        ) {
            return false;
        }
        let Some(tasker) = instance.tasker.as_ref() else {
            return false;
        };
        instance.fence_native_input();
        if let Err(error) = tasker.post_stop() {
            log::error!("Could not stop interrupted FGA queue: {}", error);
            return false;
        }
        instance.abort_fgaa_queue_state(task_id, entry, fgaa_completed)
    };
    super::telemetry::on_task_finished(instance_id, task_id, TaskOutcome::Failed);
    emit_state_changed(app, instance_id, "task-progress");
    // Schedule async idle cleanup via RunCompletion (never block/disconnect synchronously on the
    // Maa callback thread; cleanup handles telemetry::on_run_finished, agent teardown,
    // Tasker::clear_cache(), and tasks-completed emission in strict order).
    if let Some((tasker, completion)) = completion {
        schedule_run_completion(maa_state, app, instance_id, tasker, completion);
    }
    true
}

/// Agent PostStop can happen after the last ordinary callback, and disconnect
/// can reject its synthetic stop task. Observe idle without blocking appends.
pub(super) fn schedule_idle_observer(
    maa_state: &Arc<MaaState>,
    app: &AppHandle,
    instance_id: &str,
    completion: Arc<super::run_completion::RunCompletion>,
    generation: u64,
) {
    let maa_state = Arc::clone(maa_state);
    let app = app.clone();
    let instance_id = instance_id.to_string();
    std::thread::spawn(move || loop {
        let abandoned = {
            let Ok(mut instances) = maa_state.instances.lock() else {
                return;
            };
            let Some(instance) = instances.get_mut(&instance_id) else {
                return;
            };
            if !Arc::ptr_eq(&instance.run_completion, &completion)
                || completion.generation() != generation
                || !instance.has_unfinished_queue()
            {
                return;
            }
            if instance.has_abandoned_queue() {
                // A startup/append can be awaiting Agent registration. Never
                // claim its Agents or invalidate its queue while it owns a permit.
                completion.try_acquire_generation(generation).map(|permit| {
                    let finishing = instance.begin_stop();
                    (permit, finishing)
                })
            } else {
                None
            }
        };
        if let Some((permit, finishing)) = abandoned {
            drop(permit);
            if let Some((tasker, finishing)) = finishing {
                emit_state_changed(&app, &instance_id, "task-progress");
                schedule_run_completion(&maa_state, &app, &instance_id, tasker, finishing);
            }
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(25));
    });
}

/// Every terminal path shares the same idle/cleanup/notification barrier. Called
/// only after releasing the instance and telemetry locks; begin() owns the worker.
pub(super) fn schedule_run_completion(
    maa_state: &Arc<MaaState>,
    app: &AppHandle,
    instance_id: &str,
    tasker: Option<maa_framework::tasker::Tasker>,
    completion: Arc<super::run_completion::RunCompletion>,
) {
    let maa_state = Arc::clone(maa_state);
    let app = app.clone();
    let instance_id = instance_id.to_string();
    let expected_generation = completion.generation();
    let expected_tasker_raw = tasker.as_ref().map(|t| t.raw() as usize);
    // The framework can become idle only after its callback returns. Never
    // disconnect synchronously on the callback dispatch thread.
    std::thread::spawn(move || {
        completion.finish_when_idle(
            || {
                tasker.as_ref().is_some_and(|tasker| tasker.running())
                    || maa_state.instances.lock().ok().is_some_and(|instances| {
                        instances.get(&instance_id).is_some_and(|instance| {
                            Arc::ptr_eq(&instance.run_completion, &completion)
                                && instance
                                    .tasker
                                    .as_ref()
                                    .is_some_and(|tasker| tasker.running())
                        })
                    })
            },
            || {
                // Start permits are blocked while completion is pending. An
                // already admitted append finishes registering before idle.
                let agents = maa_state.instances.lock().ok().and_then(|mut instances| {
                    instances.get_mut(&instance_id).and_then(|instance| {
                        Arc::ptr_eq(&instance.run_completion, &completion).then(|| {
                            // An already admitted append can extend a queue after
                            // its old terminal callback scheduled this worker.
                            // Reconcile any tail discarded without another callback.
                            if instance.has_unfinished_queue() {
                                instance.begin_stop();
                            }
                            #[cfg(not(target_os = "android"))]
                            super::maa_agent::clear_fga_control_stdins(&instance_id);
                            (
                                std::mem::take(&mut instance.agent_clients),
                                std::mem::take(&mut instance.agent_children),
                                instance.stop_in_progress
                                    || instance
                                        .task_results
                                        .values()
                                        .any(|outcome| *outcome == TaskOutcome::Cancelled),
                                instance.queue_result() == Some(true),
                            )
                        })
                    })
                });
                if let Some((clients, children, cancelled, succeeded)) = agents {
                    // Finish telemetry after the startup permit: a cancellation
                    // during Agent registration can precede on_run_start. Never
                    // take its RUNS lock while holding the instance lock.
                    if cancelled {
                        super::telemetry::on_run_cancelled(&instance_id);
                    } else {
                        super::telemetry::on_run_finished(&instance_id, succeeded);
                    }
                    super::maa_agent::stop_agent_resources(clients, children);
                    crate::avatar_vision_ota::unpin_run(&format!("agent:{instance_id}"));
                    if let Ok(nav_root) = crate::navigation_packs::nav_root_dir() {
                        let _ = crate::navigation_packs::leases::release_lease(
                            &nav_root,
                            &format!("agent-{instance_id}"),
                        );
                    }
                    // Primary P0-A Tasker::clear_cache() point: all agents are disconnected,
                    // StartPermit is still blocked (`state.pending == true`), terminal statuses
                    // are snapshotted before clearing, and `state.instances` lock is dropped
                    // before calling `tasker.clear_cache()`.
                    let cache_outcome = run_idle_cache_clear_with(
                        &maa_state,
                        &instance_id,
                        &completion,
                        expected_generation,
                        expected_tasker_raw,
                        |instance| instance.tasker.as_ref().map(|t| (t.clone(), t.raw() as usize)),
                        |t| t.running(),
                        |t, tid| {
                            t.get_task_detail(tid)
                                .ok()
                                .flatten()
                                .map(|detail| NativeTaskSnapshot::from_detail(&detail))
                        },
                        |t| t.clear_cache().map_err(|e| e.to_string()),
                    );
                    // P0-2 Trigger (a): Evict PaddleOCR/ONNX sessions from idle MaaResource and
                    // immediately re-post recorded bundle paths lazily (0 ONNX loaded), then
                    // purge Scudo native heap pages back to the kernel on Android.
                    let ocr_outcome = evict_idle_resource_ocr_sessions_for_completion(
                        &maa_state,
                        &instance_id,
                        &completion,
                        expected_generation,
                        expected_tasker_raw,
                    );
                    if cache_outcome == CacheClearOutcome::Cleared
                        && ocr_outcome != OcrEvictionOutcome::Evicted
                    {
                        let _ = purge_platform_idle_memory();
                    }
                    super::file_ops::maybe_schedule_maafw_log_prune_async();
                }
            },
            || emit_state_changed(&app, &instance_id, "tasks-completed"),
        );
    });
}

/// 发送配置变更事件（双通道：WS 浏览器客户端 + Tauri WebView）
///
/// 发送方 ID 用于准确跳过自身通知，避免按事件到达顺序误吞其它客户端的更新。
pub fn emit_config_changed(app: &AppHandle, client_id: &str, revision: &str) {
    let target_app = active_app_handle(app);

    // 广播到所有 WebSocket 客户端
    if let Some(ws) = target_app.try_state::<Arc<WsBroadcast>>() {
        ws.send(WsEvent::ConfigChanged {
            client_id: client_id.to_string(),
            revision: revision.to_string(),
        });
    }

    // 发送到 Tauri WebView（路由至最新 AppHandle，Android 回收/销毁态静默跳过）
    if let Err(e) = emit_to_webview_if_ready(
        &target_app,
        "config-changed-external",
        serde_json::json!({ "client_id": client_id, "revision": revision }),
    ) {
        if is_webview_emit_ready() {
            log::error!("Failed to emit config-changed-external: {}", e);
        } else {
            log::debug!(
                "Suppressed config-changed-external emit while WebView detached: {}",
                e
            );
        }
    }
}

/// 获取应用数据目录
/// - macOS: ~/Library/Application Support/MXU/
/// - Linux（`xdg-data-dir` feature）: $XDG_DATA_HOME/{项目名}，默认 ~/.local/share/{项目名}
/// - 其他: exe 所在目录（保持便携式部署）
pub fn get_app_data_dir() -> Result<PathBuf, String> {
    #[cfg(mobile)]
    {
        MOBILE_DATA_DIR.get().cloned().ok_or_else(|| "Mobile paths not initialized".into())
    }
    #[cfg(target_os = "macos")]
    {
        let home = std::env::var("HOME").map_err(|_| {
            crate::app_lang::tr(
                "无法获取 HOME 环境变量",
                "無法取得 HOME 環境變數",
                "Failed to get HOME environment variable",
                "HOME 環境変数を取得できません",
                "HOME 환경 변수를 가져올 수 없습니다",
            )
            .to_string()
        })?;
        let path = PathBuf::from(home)
            .join("Library")
            .join("Application Support")
            .join("MXU");
        Ok(path)
    }

    #[cfg(all(target_os = "linux", feature = "xdg-data-dir"))]
    {
        let interface_path = get_exe_directory()?.join("interface.json");
        let content = match std::fs::read_to_string(&interface_path) {
            Ok(content) => Some(content),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => {
                return Err(format!(
                    "{}: {}",
                    crate::app_lang::tr(
                        "读取 interface.json 失败",
                        "讀取 interface.json 失敗",
                        "Failed to read interface.json",
                        "interface.json の読み込みに失敗しました",
                        "interface.json 읽기 실패",
                    ),
                    e
                ));
            }
        };
        let xdg_data_home = std::env::var_os("XDG_DATA_HOME").map(PathBuf::from);
        let home = std::env::var_os("HOME").map(PathBuf::from);
        linux_data_dir(
            content.as_deref(),
            xdg_data_home.as_deref(),
            home.as_deref(),
        )
    }

    #[cfg(all(
        desktop,
        not(any(
            target_os = "macos",
            all(target_os = "linux", feature = "xdg-data-dir")
        ))
    ))]
    {
        get_exe_directory()
    }
}

/// 解析 `PI_USER_DATA_DIR` 的取值：应用数据目录转成绝对路径。
/// Agent 与 pretask 共用，确保两者看到的是同一个目录。
pub fn resolve_user_data_dir() -> Result<PathBuf, String> {
    let data_dir = get_app_data_dir()?;
    if data_dir.is_absolute() {
        Ok(data_dir)
    } else {
        std::env::current_dir()
            .map_err(|e| e.to_string())
            .map(|cwd| cwd.join(data_dir))
    }
}

#[cfg(all(target_os = "linux", feature = "xdg-data-dir"))]
fn linux_data_dir(
    interface_content: Option<&str>,
    xdg_data_home: Option<&std::path::Path>,
    home: Option<&std::path::Path>,
) -> Result<PathBuf, String> {
    use std::path::{Component, Path};

    let interface = interface_content
        .map(super::app_config::parse_jsonc)
        .transpose()
        .map_err(|e| {
            format!(
                "{}: {}",
                crate::app_lang::tr(
                    "解析 interface.json 失败",
                    "解析 interface.json 失敗",
                    "Failed to parse interface.json",
                    "interface.json の解析に失敗しました",
                    "interface.json 파싱 실패",
                ),
                e
            )
        })?;
    let project_name = interface
        .as_ref()
        .and_then(|value| value.get("name"))
        .and_then(|value| value.as_str())
        .unwrap_or("MXU");
    // 项目名必须是单个目录名，避免绝对路径或 .. 逃逸数据目录。
    let mut components = Path::new(project_name).components();
    if project_name.is_empty()
        || project_name.contains('/')
        || !matches!(components.next(), Some(Component::Normal(_)))
        || components.next().is_some()
    {
        return Err(crate::app_lang::tr(
            "interface.json 的项目名不是有效的目录名",
            "interface.json 的專案名稱不是有效的目錄名稱",
            "Project name in interface.json is not a valid directory name",
            "interface.json のプロジェクト名は有効なディレクトリ名ではありません",
            "interface.json의 프로젝트 이름이 유효한 디렉터리 이름이 아닙니다",
        )
        .to_string());
    }

    let base = match xdg_data_home.filter(|path| path.is_absolute()) {
        Some(path) => path.to_path_buf(),
        None => home
            .filter(|path| path.is_absolute())
            .ok_or_else(|| {
                crate::app_lang::tr(
                    "无法获取有效的 HOME 环境变量",
                    "無法取得有效的 HOME 環境變數",
                    "Failed to get a valid HOME environment variable",
                    "有効な HOME 環境変数を取得できません",
                    "유효한 HOME 환경 변수를 가져올 수 없습니다",
                )
                .to_string()
            })?
            .join(".local")
            .join("share"),
    };
    Ok(base.join(project_name))
}

/// 规范化路径：移除冗余的 `.`、处理 `..`、统一分隔符
/// 使用 Path::components() 解析，不需要路径实际存在
pub fn normalize_path(path: &str) -> PathBuf {
    use std::path::{Component, Path};

    let path = Path::new(path);
    let mut components = Vec::new();

    for component in path.components() {
        match component {
            // 跳过当前目录标记 "."
            Component::CurDir => {}
            // 处理父目录 ".."：如果栈顶是普通目录则弹出，否则保留
            Component::ParentDir => {
                if matches!(components.last(), Some(Component::Normal(_))) {
                    components.pop();
                } else {
                    components.push(component);
                }
            }
            // 保留其他组件（Prefix、RootDir、Normal）
            _ => components.push(component),
        }
    }

    // 重建路径
    components.into_iter().collect()
}

/// 获取日志目录（应用数据目录下的 debug 子目录）
pub fn get_logs_dir() -> PathBuf {
    get_app_data_dir()
        .unwrap_or_else(|_| {
            // 回退到运行时项目目录
            get_exe_directory().unwrap_or_else(|_| PathBuf::from("."))
        })
        .join("debug")
}

/// 获取运行时项目目录（内部使用）：macOS `.app` 内没有 `interface.json` 时为 `.app` 所在目录，否则为可执行文件所在目录。
pub fn get_exe_directory() -> Result<PathBuf, String> {
    #[cfg(mobile)]
    {
        // Android current_exe points at app_process, not a writable app folder.
        MOBILE_RESOURCE_DIR
            .get()
            .cloned()
            .ok_or_else(|| "Mobile paths not initialized".into())
    }
    #[cfg(desktop)]
    {
        let exe_path = std::env::current_exe().map_err(|e| {
            format!(
                "{}: {}",
                crate::app_lang::tr(
                    "获取 exe 路径失败",
                    "取得執行檔路徑失敗",
                    "Failed to get executable path",
                    "実行ファイルパスの取得に失敗しました",
                    "실행 파일 경로 가져오기 실패",
                ),
                e
            )
        })?;
        project_dir_for_executable(&exe_path).ok_or_else(|| {
            crate::app_lang::tr(
                "无法获取 exe 所在目录",
                "無法取得執行檔所在目錄",
                "Failed to get executable directory",
                "実行ファイルのディレクトリを取得できません",
                "실행 파일 디렉터리를 가져올 수 없습니다",
            )
            .to_string()
        })
    }
}

fn project_dir_for_executable(exe_path: &std::path::Path) -> Option<PathBuf> {
    let exe_dir = exe_path.parent()?;

    #[cfg(target_os = "macos")]
    if !exe_dir.join("interface.json").exists() {
        if let Some(project_dir) = macos_app_bundle(exe_path)
            .as_deref()
            .and_then(std::path::Path::parent)
        {
            return Some(project_dir.to_path_buf());
        }
    }

    Some(exe_dir.to_path_buf())
}

#[cfg(any(target_os = "macos", test))]
fn macos_app_bundle(exe_path: &std::path::Path) -> Option<PathBuf> {
    let macos_dir = exe_path.parent()?;
    if macos_dir.file_name()? != "MacOS" {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name()? != "Contents" {
        return None;
    }
    let bundle = contents_dir.parent()?;
    (bundle.extension()? == "app").then(|| bundle.to_path_buf())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn detects_macos_app_bundle_inside_project_directory() {
        let bundle = macos_app_bundle(Path::new("project/MXU.app/Contents/MacOS/mxu"));
        assert_eq!(bundle.as_deref(), Some(Path::new("project/MXU.app")));
        assert_eq!(
            bundle.as_deref().and_then(std::path::Path::parent),
            Some(Path::new("project"))
        );
    }

    #[test]
    fn ignores_non_app_executables() {
        assert!(macos_app_bundle(Path::new("project/mxu")).is_none());
        assert!(macos_app_bundle(Path::new("project/MXU.app/mxu")).is_none());
    }

    #[test]
    fn idle_cache_clear_releases_instances_lock_snapshots_terminal_and_tracks_stats() {
        use std::sync::atomic::{AtomicBool, AtomicUsize};

        let maa_state = Arc::new(MaaState::default());
        let completion = {
            let mut instances = maa_state.instances.lock().unwrap();
            let mut instance = InstanceRuntime::default();
            instance.prepare_submission(false).unwrap();
            instance.task_run_state.overall_status = Some("Running".into());
            instance.task_run_state.pending_task_ids = vec![701, 702];
            instance.task_ids = vec![701, 702];
            instance.record_task_submitted(701, "FGAA_Battle");
            instance.record_task_submitted(702, "ordinary");
            instance.task_results.insert(701, TaskOutcome::Succeeded);
            instance.task_results.insert(702, TaskOutcome::Cancelled);
            let (_, completion) = instance.begin_completion(false).unwrap();
            instances.insert("inst-clear".into(), instance);
            completion
        };
        let expected_gen = completion.generation();
        let clear_calls = AtomicUsize::new(0);
        let lock_was_free = AtomicBool::new(false);

        completion.finish_when_idle(
            || false,
            || {
                let outcome = run_idle_cache_clear_with(
                    &maa_state,
                    "inst-clear",
                    &completion,
                    expected_gen,
                    Some(0x1001),
                    |_| Some((0x1001_usize, 0x1001_usize)),
                    |_| false,
                    |_, tid| match tid {
                        701 => Some(NativeTaskSnapshot {
                            status: maa_framework::MaaStatus::SUCCEEDED,
                            entry: "FGAA_Battle".into(),
                            fgaa_completed: true,
                        }),
                        _ => None,
                    },
                    |_| {
                        // Prove `MaaState.instances` lock is NOT held when calling `clear_cache()`.
                        lock_was_free.store(maa_state.instances.try_lock().is_ok(), Ordering::SeqCst);
                        clear_calls.fetch_add(1, Ordering::SeqCst);
                        Ok(())
                    },
                );
                assert_eq!(outcome, CacheClearOutcome::Cleared);
            },
            || {},
        );

        assert!(lock_was_free.load(Ordering::SeqCst));
        assert_eq!(clear_calls.load(Ordering::SeqCst), 1);
        let instances = maa_state.instances.lock().unwrap();
        let instance = &instances["inst-clear"];
        assert!(!instance.needs_cache_clear);
        assert_eq!(instance.cache_clear_count.load(Ordering::Relaxed), 1);
        assert_eq!(instance.cache_clear_skipped_count.load(Ordering::Relaxed), 0);
        assert_eq!(instance.cache_clear_failed_count.load(Ordering::Relaxed), 0);
        assert_eq!(
            instance.resolve_task_status_with(701, || Ok(None)),
            Ok(TaskStatus::Succeeded)
        );
        assert_eq!(
            instance.resolve_task_status_with(702, || Ok(None)),
            Ok(TaskStatus::Cancelled)
        );
    }

    #[test]
    fn idle_cache_clear_skips_same_id_instance_replacement_and_running_tasker_and_handles_errors() {
        use std::sync::atomic::AtomicUsize;

        // 1. Same-ID instance replacement: old completion worker must never clear new instance's Tasker.
        let maa_state = Arc::new(MaaState::default());
        let old_completion = {
            let mut instances = maa_state.instances.lock().unwrap();
            let mut old_inst = InstanceRuntime::default();
            old_inst.prepare_submission(false).unwrap();
            old_inst.needs_cache_clear = true;
            let (_, old_comp) = old_inst.begin_completion(true).unwrap();
            instances.insert("same-id".into(), old_inst);
            old_comp
        };
        let old_gen = old_completion.generation();
        old_completion.retire();
        {
            let mut instances = maa_state.instances.lock().unwrap();
            let mut replacement = InstanceRuntime::default();
            replacement.needs_cache_clear = true;
            instances.insert("same-id".into(), replacement);
        }
        let outcome = run_idle_cache_clear_with(
            &maa_state,
            "same-id",
            &old_completion,
            old_gen,
            Some(0x2001),
            |_| Some((0x2002_usize, 0x2002_usize)),
            |_| false,
            |_, _| None,
            |_| panic!("retired completion must never clear replacement Tasker"),
        );
        assert_eq!(outcome, CacheClearOutcome::Skipped("instance_replaced"));
        assert!(maa_state.instances.lock().unwrap()["same-id"].needs_cache_clear);

        // 2. Running Tasker skips clear and increments skipped_count; next fresh start runs fallback once,
        //    whereas append (fresh == false) NEVER clears.
        let (comp2, gen2) = {
            let mut instances = maa_state.instances.lock().unwrap();
            let inst = instances.get_mut("same-id").unwrap();
            inst.prepare_submission(false).unwrap();
            inst.needs_cache_clear = true;
            let (_, c) = inst.begin_completion(true).unwrap();
            let g = c.generation();
            (c, g)
        };
        let outcome = run_idle_cache_clear_with(
            &maa_state,
            "same-id",
            &comp2,
            gen2,
            Some(0x3001),
            |_| Some((0x3001_usize, 0x3001_usize)),
            |_| true, // still running -> must skip!
            |_, _| None,
            |_| panic!("running Tasker must not be cleared"),
        );
        assert_eq!(outcome, CacheClearOutcome::Skipped("tasker_still_running"));
        comp2.finish_when_idle(|| false, || {}, || {});
        {
            let instances = maa_state.instances.lock().unwrap();
            let inst = &instances["same-id"];
            assert!(inst.needs_cache_clear);
            assert_eq!(inst.cache_clear_skipped_count.load(Ordering::Relaxed), 1);
        }

        // Append (`fresh == false`) MUST NOT run fallback clear.
        let append_outcome = run_fresh_start_fallback_clear_with(
            &maa_state,
            "same-id",
            &comp2,
            false,
            |_| Some((0x3001_usize, 0x3001_usize)),
            |_| false,
            |_| panic!("append must never call clear_cache"),
        )
        .unwrap();
        assert_eq!(append_outcome, CacheClearOutcome::NotNeeded);

        // Consecutive fresh idle start (`fresh == true`) executes fallback clear once outside lock.
        let fallback_calls = AtomicUsize::new(0);
        let fallback_outcome = run_fresh_start_fallback_clear_with(
            &maa_state,
            "same-id",
            &comp2,
            true,
            |_| Some((0x3001_usize, 0x3001_usize)),
            |_| false,
            |_| {
                assert!(maa_state.instances.try_lock().is_ok());
                fallback_calls.fetch_add(1, Ordering::SeqCst);
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(fallback_outcome, CacheClearOutcome::Cleared);
        assert_eq!(fallback_calls.load(Ordering::SeqCst), 1);
        // Second consecutive fresh start sees needs_cache_clear == false -> no redundant clear!
        let second_fresh = run_fresh_start_fallback_clear_with(
            &maa_state,
            "same-id",
            &comp2,
            true,
            |_| Some((0x3001_usize, 0x3001_usize)),
            |_| false,
            |_| panic!("already-cleared Tasker should not double-clear"),
        )
        .unwrap();
        assert_eq!(second_fresh, CacheClearOutcome::NotNeeded);

        // 3. Clear failure increments failed_count, clears dirty flag (no retry loop), never errors out.
        let (comp3, gen3) = {
            let mut instances = maa_state.instances.lock().unwrap();
            let inst = instances.get_mut("same-id").unwrap();
            inst.prepare_submission(false).unwrap();
            inst.needs_cache_clear = true;
            let (_, c) = inst.begin_completion(true).unwrap();
            let g = c.generation();
            (c, g)
        };
        let fail_outcome = run_idle_cache_clear_with(
            &maa_state,
            "same-id",
            &comp3,
            gen3,
            Some(0x3001),
            |_| Some((0x3001_usize, 0x3001_usize)),
            |_| false,
            |_, _| None,
            |_| Err("simulated clear_cache error".into()),
        );
        assert_eq!(fail_outcome, CacheClearOutcome::Failed);
        comp3.finish_when_idle(|| false, || {}, || {});
        let instances = maa_state.instances.lock().unwrap();
        let inst = &instances["same-id"];
        assert!(!inst.needs_cache_clear);
        assert_eq!(inst.cache_clear_count.load(Ordering::Relaxed), 1);
        assert_eq!(inst.cache_clear_failed_count.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn skipped_idle_cache_clear_never_poisons_terminal_cache_for_running_tasks() {
        let maa_state = Arc::new(MaaState::default());
        let (completion, expected_gen) = {
            let mut instances = maa_state.instances.lock().unwrap();
            let mut instance = InstanceRuntime::default();
            instance.prepare_submission(false).unwrap();
            instance.task_run_state.overall_status = Some("Running".into());
            instance.task_run_state.pending_task_ids = vec![801];
            instance.task_ids = vec![801];
            instance.record_task_submitted(801, "FGAA_Detect");
            let comp = Arc::clone(&instance.run_completion);
            assert!(comp.begin());
            let g = comp.generation();
            instances.insert("inst-running".into(), instance);
            (comp, g)
        };

        // 1. Skipped due to `tasker_still_running`
        assert_eq!(
            run_idle_cache_clear_with(
                &maa_state,
                "inst-running",
                &completion,
                expected_gen,
                Some(0x5001),
                |_| Some((0x5001_usize, 0x5001_usize)),
                |_| true,
                |_, _| None,
                |_| panic!("running Tasker must not be cleared"),
            ),
            CacheClearOutcome::Skipped("tasker_still_running")
        );

        // 2. Skipped due to `tasker_identity_mismatch`
        assert_eq!(
            run_idle_cache_clear_with(
                &maa_state,
                "inst-running",
                &completion,
                expected_gen,
                Some(0x5001),
                |_| Some((0x5002_usize, 0x5002_usize)),
                |_| false,
                |_, _| None,
                |_| panic!("mismatched Tasker must not be cleared"),
            ),
            CacheClearOutcome::Skipped("tasker_identity_mismatch")
        );

        // 3. Skipped due to `completion_not_pending_or_generation_mismatch`
        assert_eq!(
            run_idle_cache_clear_with(
                &maa_state,
                "inst-running",
                &completion,
                expected_gen.wrapping_add(1),
                Some(0x5001),
                |_| Some((0x5001_usize, 0x5001_usize)),
                |_| false,
                |_, _| None,
                |_| panic!("stale generation must not be cleared"),
            ),
            CacheClearOutcome::Skipped("completion_not_pending_or_generation_mismatch")
        );

        // 4. Skipped due to `queue_still_unfinished`
        assert_eq!(
            run_idle_cache_clear_with(
                &maa_state,
                "inst-running",
                &completion,
                expected_gen,
                Some(0x5001),
                |_| Some((0x5001_usize, 0x5001_usize)),
                |_| false,
                |_, _| None,
                |_| panic!("unfinished queue must not be cleared"),
            ),
            CacheClearOutcome::Skipped("queue_still_unfinished")
        );

        // Live task 801 must NOT have been written into terminal_task_cache;
        // both resolve_task_status_with and poll_detection_with must still see it as Running/active!
        let mut instances = maa_state.instances.lock().unwrap();
        let instance = instances.get_mut("inst-running").unwrap();
        assert!(!instance.terminal_task_cache.contains(801));
        assert!(!instance.has_terminal_task_status(801));
        assert_eq!(instance.cache_clear_skipped_count.load(Ordering::Relaxed), 4);
        assert_eq!(
            instance.resolve_task_status_with(801, || Ok(Some(NativeTaskSnapshot {
                status: maa_framework::MaaStatus::RUNNING,
                entry: "FGAA_Detect".into(),
                fgaa_completed: false,
            }))),
            Ok(TaskStatus::Running)
        );
        assert_eq!(
            instance.poll_detection_with(
                801,
                false,
                || Ok(Some(NativeTaskSnapshot {
                    status: maa_framework::MaaStatus::RUNNING,
                    entry: "FGAA_Detect".into(),
                    fgaa_completed: false,
                })),
                || panic!("cancel=false must not post_stop"),
            ),
            Ok(true)
        );
    }

    #[test]
    fn android_heap_helpers_are_safe_noops_on_desktop_and_format_allocator_stats_json() {
        #[cfg(not(target_os = "android"))]
        {
            assert!(!init_android_native_heap_decay());
            assert!(!purge_android_native_heap());
            assert!(read_android_native_heap_allocator_stats().is_none());
            assert!(native_heap_allocator_stats_json().is_none());
        }

        let formatted = format_native_heap_allocator_stats_json(NativeHeapAllocatorStats {
            arena_bytes: 1_092_616_192,
            uordblks_bytes: 531_730_432,
            fordblks_bytes: 555_640_832,
            hblkhd_bytes: 12_582_912,
        });
        let parsed: serde_json::Value = serde_json::from_str(&formatted).unwrap();
        assert_eq!(
            parsed,
            serde_json::json!({
                "arenaBytes": 1_092_616_192u64,
                "uordblksBytes": 531_730_432u64,
                "fordblksBytes": 555_640_832u64,
                "hblkhdBytes": 12_582_912u64,
            })
        );
    }

    #[test]
    fn record_loaded_resource_bundles_preserves_override_precedence_and_deduplicates() {
        let mut instance = InstanceRuntime::default();
        instance.record_loaded_resource_bundles(&[
            " /bundle/base ".into(),
            "".into(),
            "/bundle/ocr".into(),
            "/bundle/regional".into(),
        ]);
        assert_eq!(
            instance.loaded_resource_bundle_paths,
            vec!["/bundle/base", "/bundle/ocr", "/bundle/regional"]
        );

        // Re-loading the same base+ocr sequence keeps exact override precedence without duplicates.
        instance.record_loaded_resource_bundles(&["/bundle/base".into(), "/bundle/ocr".into()]);
        assert_eq!(
            instance.loaded_resource_bundle_paths,
            vec!["/bundle/regional", "/bundle/base", "/bundle/ocr"]
        );
    }

    #[test]
    fn idle_ocr_eviction_releases_instances_lock_suppresses_reload_events_and_purges_heap() {
        use std::sync::atomic::{AtomicBool, AtomicUsize};

        let maa_state = Arc::new(MaaState::default());
        let completion = {
            let mut instances = maa_state.instances.lock().unwrap();
            let mut instance = InstanceRuntime::default();
            instance.prepare_submission(false).unwrap();
            instance.record_loaded_resource_bundles(&[
                "/res/base".into(),
                "/res/ocr".into(),
                "/res/regional".into(),
            ]);
            instance.record_task_submitted(901, "FGAA_Detect");
            instance.task_run_state.pending_task_ids = vec![901];
            instance.task_results.insert(901, TaskOutcome::Succeeded);
            let (_, comp) = instance.begin_completion(true).unwrap();
            instances.insert("inst-ocr".into(), instance);
            comp
        };
        let expected_gen = completion.generation();
        let lock_free_during_clear = AtomicBool::new(false);
        let lock_free_during_repost = AtomicBool::new(false);
        let suppress_active_during_repost = AtomicBool::new(false);
        let reposted_paths = std::sync::Mutex::new(Vec::<String>::new());
        let purge_calls = AtomicUsize::new(0);

        completion.finish_when_idle(
            || false,
            || {
                let outcome = evict_idle_resource_ocr_sessions_with(
                    &maa_state,
                    "inst-ocr",
                    OcrEvictionBarrier::CompletionPending {
                        completion: &completion,
                        expected_generation: expected_gen,
                        expected_tasker_id: Some(0x9001),
                    },
                    || Some(()),
                    |_| Some((0xA001_usize, 0xA001_usize)),
                    |_| Some((0x9001_usize, 0x9001_usize)),
                    |_| false,
                    |_| true,
                    |paths| paths.len() == 3,
                    |_| {
                        lock_free_during_clear
                            .store(maa_state.instances.try_lock().is_ok(), Ordering::SeqCst);
                        Ok(())
                    },
                    |_, paths| {
                        let instances_guard = maa_state.instances.try_lock();
                        lock_free_during_repost.store(instances_guard.is_ok(), Ordering::SeqCst);
                        if let Ok(instances) = instances_guard {
                            suppress_active_during_repost.store(
                                instances["inst-ocr"]
                                    .suppress_resource_reload_events
                                    .load(Ordering::Acquire),
                                Ordering::SeqCst,
                            );
                        }
                        *reposted_paths.lock().unwrap() = paths.to_vec();
                        Ok(())
                    },
                    |_| panic!("reload succeeded; failure hook must not run"),
                    || {
                        purge_calls.fetch_add(1, Ordering::SeqCst);
                        true
                    },
                );
                assert_eq!(outcome, OcrEvictionOutcome::Evicted);

                // Second call while `needs_ocr_eviction == false` is an instant no-op.
                let second = evict_idle_resource_ocr_sessions_with(
                    &maa_state,
                    "inst-ocr",
                    OcrEvictionBarrier::CompletionPending {
                        completion: &completion,
                        expected_generation: expected_gen,
                        expected_tasker_id: Some(0x9001),
                    },
                    || Some(()),
                    |_| Some((0xA001_usize, 0xA001_usize)),
                    |_| Some((0x9001_usize, 0x9001_usize)),
                    |_| false,
                    |_| true,
                    |_| true,
                    |_| panic!("already-evicted resource must not double-clear"),
                    |_, _| panic!("already-evicted resource must not double-repost"),
                    |_| (),
                    || panic!("no-op must not purge again"),
                );
                assert_eq!(second, OcrEvictionOutcome::NotNeeded);
            },
            || {},
        );

        assert!(lock_free_during_clear.load(Ordering::SeqCst));
        assert!(lock_free_during_repost.load(Ordering::SeqCst));
        assert!(suppress_active_during_repost.load(Ordering::SeqCst));
        assert_eq!(
            *reposted_paths.lock().unwrap(),
            vec!["/res/base", "/res/ocr", "/res/regional"]
        );
        assert_eq!(purge_calls.load(Ordering::SeqCst), 1);

        let instances = maa_state.instances.lock().unwrap();
        let inst = &instances["inst-ocr"];
        assert!(!inst.needs_ocr_eviction);
        assert!(!inst.suppress_resource_reload_events.load(Ordering::Acquire));
        assert!(!inst.ocr_eviction_in_progress.load(Ordering::Acquire));
        assert_eq!(inst.ocr_eviction_count.load(Ordering::Relaxed), 1);
        assert_eq!(inst.ocr_eviction_skipped_count.load(Ordering::Relaxed), 0);
        assert_eq!(inst.ocr_eviction_failed_count.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn idle_ocr_eviction_enforces_all_safety_guards_and_standalone_exclusivity() {
        use std::sync::mpsc;
        use std::time::Duration;

        let maa_state = Arc::new(MaaState::default());
        let (completion, expected_gen) = {
            let mut instances = maa_state.instances.lock().unwrap();
            let mut instance = InstanceRuntime::default();
            instance.prepare_submission(false).unwrap();
            instance.record_loaded_resource_bundles(&["/res/base".into()]);
            instance.record_task_submitted(1001, "FGAA_Battle");
            instance.task_run_state.overall_status = Some("Running".into());
            instance.task_run_state.pending_task_ids = vec![1001];
            let comp = Arc::clone(&instance.run_completion);
            assert!(comp.begin());
            let g = comp.generation();
            instances.insert("inst-guards".into(), instance);
            (comp, g)
        };

        // 1. Busy prewarm lock skips before touching resource.
        assert_eq!(
            evict_idle_resource_ocr_sessions_with(
                &maa_state,
                "inst-guards",
                OcrEvictionBarrier::CompletionPending {
                    completion: &completion,
                    expected_generation: expected_gen,
                    expected_tasker_id: Some(0x11),
                },
                || None::<()>,
                |_| Some((0x22_usize, 0x22_usize)),
                |_| Some((0x11_usize, 0x11_usize)),
                |_| false,
                |_| true,
                |_| true,
                |_| panic!("prewarm busy must skip clear"),
                |_, _| panic!("prewarm busy must skip repost"),
                |_| (),
                || false,
            ),
            OcrEvictionOutcome::Skipped("resource_prewarm_in_progress")
        );

        // 2. Running Tasker skips clear.
        assert_eq!(
            evict_idle_resource_ocr_sessions_with(
                &maa_state,
                "inst-guards",
                OcrEvictionBarrier::CompletionPending {
                    completion: &completion,
                    expected_generation: expected_gen,
                    expected_tasker_id: Some(0x11),
                },
                || Some(()),
                |_| Some((0x22_usize, 0x22_usize)),
                |_| Some((0x11_usize, 0x11_usize)),
                |_| true,
                |_| true,
                |_| true,
                |_| panic!("running Tasker must not clear resource"),
                |_, _| panic!("running Tasker must not repost"),
                |_| (),
                || false,
            ),
            OcrEvictionOutcome::Skipped("tasker_still_running")
        );

        // 3. Stale generation skips clear.
        assert_eq!(
            evict_idle_resource_ocr_sessions_with(
                &maa_state,
                "inst-guards",
                OcrEvictionBarrier::CompletionPending {
                    completion: &completion,
                    expected_generation: expected_gen.wrapping_add(1),
                    expected_tasker_id: Some(0x11),
                },
                || Some(()),
                |_| Some((0x22_usize, 0x22_usize)),
                |_| Some((0x11_usize, 0x11_usize)),
                |_| false,
                |_| true,
                |_| true,
                |_| panic!("stale generation must not clear"),
                |_, _| panic!("stale generation must not repost"),
                |_| (),
                || false,
            ),
            OcrEvictionOutcome::Skipped("completion_not_pending_or_generation_mismatch")
        );

        // 4. Mismatched Tasker identity skips clear.
        assert_eq!(
            evict_idle_resource_ocr_sessions_with(
                &maa_state,
                "inst-guards",
                OcrEvictionBarrier::CompletionPending {
                    completion: &completion,
                    expected_generation: expected_gen,
                    expected_tasker_id: Some(0x11),
                },
                || Some(()),
                |_| Some((0x22_usize, 0x22_usize)),
                |_| Some((0x99_usize, 0x99_usize)),
                |_| false,
                |_| true,
                |_| true,
                |_| panic!("mismatched Tasker must not clear"),
                |_, _| panic!("mismatched Tasker must not repost"),
                |_| (),
                || false,
            ),
            OcrEvictionOutcome::Skipped("tasker_identity_mismatch")
        );

        // 5. Unfinished queue skips clear.
        assert_eq!(
            evict_idle_resource_ocr_sessions_with(
                &maa_state,
                "inst-guards",
                OcrEvictionBarrier::CompletionPending {
                    completion: &completion,
                    expected_generation: expected_gen,
                    expected_tasker_id: Some(0x11),
                },
                || Some(()),
                |_| Some((0x22_usize, 0x22_usize)),
                |_| Some((0x11_usize, 0x11_usize)),
                |_| false,
                |_| true,
                |_| true,
                |_| panic!("unfinished queue must not clear"),
                |_, _| panic!("unfinished queue must not repost"),
                |_| (),
                || false,
            ),
            OcrEvictionOutcome::Skipped("queue_still_unfinished")
        );

        // Mark queue finished and complete barrier so StandaloneIdle tests can run.
        {
            let mut instances = maa_state.instances.lock().unwrap();
            let inst = instances.get_mut("inst-guards").unwrap();
            inst.task_results.insert(1001, TaskOutcome::Succeeded);
            inst.task_run_state.overall_status = Some("Succeeded".into());
        }
        completion.finish_when_idle(|| false, || {}, || {});

        // 6. Resource not loaded & missing bundle path both skip cleanly BEFORE clear().
        assert_eq!(
            evict_idle_resource_ocr_sessions_with(
                &maa_state,
                "inst-guards",
                OcrEvictionBarrier::StandaloneIdle,
                || Some(()),
                |_| Some((0x22_usize, 0x22_usize)),
                |_| Some((0x11_usize, 0x11_usize)),
                |_| false,
                |_| false,
                |_| true,
                |_| panic!("unloaded resource must not be cleared"),
                |_, _| panic!("unloaded resource must not be reposted"),
                |_| (),
                || false,
            ),
            OcrEvictionOutcome::Skipped("resource_not_loaded")
        );
        assert_eq!(
            evict_idle_resource_ocr_sessions_with(
                &maa_state,
                "inst-guards",
                OcrEvictionBarrier::StandaloneIdle,
                || Some(()),
                |_| Some((0x22_usize, 0x22_usize)),
                |_| Some((0x11_usize, 0x11_usize)),
                |_| false,
                |_| true,
                |_| false,
                |_| panic!("missing bundle path must skip before clear"),
                |_, _| panic!("missing bundle path must skip before repost"),
                |_| (),
                || false,
            ),
            OcrEvictionOutcome::Skipped("bundle_path_missing")
        );

        // 7. StandaloneIdle holds MaintenancePermit during clear/repost, blocking concurrent acquire_start().
        let (in_clear_tx, in_clear_rx) = mpsc::channel();
        let (resume_tx, resume_rx) = mpsc::channel();
        let state_bg = Arc::clone(&maa_state);
        let evict_thread = std::thread::spawn(move || {
            evict_idle_resource_ocr_sessions_with(
                &state_bg,
                "inst-guards",
                OcrEvictionBarrier::StandaloneIdle,
                || Some(()),
                |_| Some((0x22_usize, 0x22_usize)),
                |_| Some((0x11_usize, 0x11_usize)),
                |_| false,
                |_| true,
                |_| true,
                |_| {
                    in_clear_tx.send(()).unwrap();
                    resume_rx.recv_timeout(Duration::from_secs(3)).unwrap();
                    Ok(())
                },
                |_, _| Ok(()),
                |_| (),
                || false,
            )
        });
        in_clear_rx.recv_timeout(Duration::from_secs(2)).unwrap();

        // While eviction is mid-flight, a concurrent start attempt must wait (never race clear/repost).
        let (start_acquired_tx, start_acquired_rx) = mpsc::channel();
        let comp_start = Arc::clone(&completion);
        let start_thread = std::thread::spawn(move || {
            let _permit = comp_start.acquire_start();
            start_acquired_tx.send(()).unwrap();
        });
        assert!(start_acquired_rx
            .recv_timeout(Duration::from_millis(60))
            .is_err());
        // And an overlapping standalone eviction skips immediately (`run_completion_busy`).
        assert_eq!(
            evict_idle_resource_ocr_sessions_with(
                &maa_state,
                "inst-guards",
                OcrEvictionBarrier::StandaloneIdle,
                || Some(()),
                |_| Some((0x22_usize, 0x22_usize)),
                |_| Some((0x11_usize, 0x11_usize)),
                |_| false,
                |_| true,
                |_| true,
                |_| panic!("overlapping eviction must never run"),
                |_, _| panic!("overlapping eviction must never run"),
                |_| (),
                || false,
            ),
            OcrEvictionOutcome::Skipped("run_completion_busy")
        );

        resume_tx.send(()).unwrap();
        assert_eq!(evict_thread.join().unwrap(), OcrEvictionOutcome::Evicted);
        start_acquired_rx
            .recv_timeout(Duration::from_secs(2))
            .unwrap();
        start_thread.join().unwrap();

        // 8. Same-ID instance replacement skips stale completion barrier.
        let old_comp = Arc::clone(&completion);
        old_comp.retire();
        {
            let mut instances = maa_state.instances.lock().unwrap();
            let mut replacement = InstanceRuntime::default();
            replacement.record_loaded_resource_bundles(&["/res/new".into()]);
            replacement.needs_ocr_eviction = true;
            instances.insert("inst-guards".into(), replacement);
        }
        assert_eq!(
            evict_idle_resource_ocr_sessions_with(
                &maa_state,
                "inst-guards",
                OcrEvictionBarrier::CompletionPending {
                    completion: &old_comp,
                    expected_generation: expected_gen,
                    expected_tasker_id: None,
                },
                || Some(()),
                |_| Some((0x33_usize, 0x33_usize)),
                |_| None::<(usize, usize)>,
                |_| false,
                |_| true,
                |_| true,
                |_| panic!("retired completion must never evict replacement instance"),
                |_, _| panic!("retired completion must never repost"),
                |_| (),
                || false,
            ),
            OcrEvictionOutcome::Skipped("instance_replaced")
        );
        assert!(maa_state.instances.lock().unwrap()["inst-guards"].needs_ocr_eviction);
    }

    #[test]
    fn idle_ocr_eviction_failure_tolerance_never_corrupts_resource_loaded() {
        use std::sync::atomic::{AtomicBool, AtomicUsize};

        let maa_state = Arc::new(MaaState::default());
        {
            let mut instances = maa_state.instances.lock().unwrap();
            let mut inst = InstanceRuntime::default();
            inst.record_loaded_resource_bundles(&["/res/base".into(), "/res/ocr".into()]);
            inst.needs_ocr_eviction = true;
            instances.insert("inst-fail".into(), inst);
        }

        // Case 1: `clear()` fails -> resource & bundle paths remain intact, no repost, no retry loop.
        let outcome = evict_idle_resource_ocr_sessions_with(
            &maa_state,
            "inst-fail",
            OcrEvictionBarrier::StandaloneIdle,
            || Some(()),
            |_| Some((0x44_usize, 0x44_usize)),
            |_| None::<(usize, usize)>,
            |_| false,
            |_| true,
            |_| true,
            |_| Err("simulated ResourceMgr::clear running".into()),
            |_, _| panic!("repost must not run when clear fails"),
            |_| panic!("resource was not cleared; must not detach"),
            || panic!("heap purge not expected when clear failed"),
        );
        assert_eq!(outcome, OcrEvictionOutcome::Failed);
        {
            let instances = maa_state.instances.lock().unwrap();
            let inst = &instances["inst-fail"];
            assert!(!inst.needs_ocr_eviction);
            assert!(!inst.suppress_resource_reload_events.load(Ordering::Acquire));
            assert!(!inst.ocr_eviction_in_progress.load(Ordering::Acquire));
            assert_eq!(
                inst.loaded_resource_bundle_paths,
                vec!["/res/base", "/res/ocr"]
            );
            assert_eq!(inst.ocr_eviction_failed_count.load(Ordering::Relaxed), 1);
        }

        // Case 2: `clear()` succeeds, `repost_bundles()` fails -> detaches cleared resource &
        // drops detached handle STRICTLY OUTSIDE `instances` lock, clears paths, purges heap!
        {
            let mut instances = maa_state.instances.lock().unwrap();
            instances.get_mut("inst-fail").unwrap().needs_ocr_eviction = true;
        }
        struct DropObserver {
            state: Arc<MaaState>,
            dropped_outside_lock: Arc<AtomicBool>,
        }
        impl Drop for DropObserver {
            fn drop(&mut self) {
                self.dropped_outside_lock
                    .store(self.state.instances.try_lock().is_ok(), Ordering::SeqCst);
            }
        }
        let dropped_outside = Arc::new(AtomicBool::new(false));
        let purge_calls = AtomicUsize::new(0);
        let state_for_drop = Arc::clone(&maa_state);
        let dropped_flag = Arc::clone(&dropped_outside);
        let outcome2 = evict_idle_resource_ocr_sessions_with(
            &maa_state,
            "inst-fail",
            OcrEvictionBarrier::StandaloneIdle,
            || Some(()),
            |_| Some((0x44_usize, 0x44_usize)),
            |_| None::<(usize, usize)>,
            |_| false,
            |_| true,
            |_| true,
            |_| Ok(()),
            |_, _| Err("simulated post_bundle IO error".into()),
            |instance| {
                instance.loaded_resource_bundle_paths.clear();
                DropObserver {
                    state: state_for_drop,
                    dropped_outside_lock: dropped_flag,
                }
            },
            || {
                purge_calls.fetch_add(1, Ordering::SeqCst);
                true
            },
        );
        assert_eq!(outcome2, OcrEvictionOutcome::Failed);
        assert!(dropped_outside.load(Ordering::SeqCst));
        assert_eq!(purge_calls.load(Ordering::SeqCst), 1);
        {
            let instances = maa_state.instances.lock().unwrap();
            let inst = &instances["inst-fail"];
            assert!(!inst.needs_ocr_eviction);
            assert!(inst.loaded_resource_bundle_paths.is_empty());
            assert!(!inst.suppress_resource_reload_events.load(Ordering::Acquire));
            assert!(!inst.ocr_eviction_in_progress.load(Ordering::Acquire));
            assert_eq!(inst.ocr_eviction_failed_count.load(Ordering::Relaxed), 2);
        }

        // Case 3: `clear()` + `repost_bundles()` return Ok, but `is_resource_loaded()` is false
        // after reload -> treated as post-clear failure and detaches resource cleanly!
        {
            let mut instances = maa_state.instances.lock().unwrap();
            let inst = instances.get_mut("inst-fail").unwrap();
            inst.record_loaded_resource_bundles(&["/res/base".into()]);
            inst.needs_ocr_eviction = true;
        }
        let load_checks = AtomicUsize::new(0);
        let detached = AtomicBool::new(false);
        let outcome3 = evict_idle_resource_ocr_sessions_with(
            &maa_state,
            "inst-fail",
            OcrEvictionBarrier::StandaloneIdle,
            || Some(()),
            |_| Some((0x55_usize, 0x55_usize)),
            |_| None::<(usize, usize)>,
            |_| false,
            |_| load_checks.fetch_add(1, Ordering::SeqCst) == 0, // true pre-clear, false post-repost
            |_| true,
            |_| Ok(()),
            |_, _| Ok(()),
            |instance| {
                detached.store(true, Ordering::SeqCst);
                instance.loaded_resource_bundle_paths.clear();
            },
            || true,
        );
        assert_eq!(outcome3, OcrEvictionOutcome::Failed);
        assert!(detached.load(Ordering::SeqCst));
        let instances = maa_state.instances.lock().unwrap();
        let inst = &instances["inst-fail"];
        assert!(inst.loaded_resource_bundle_paths.is_empty());
        assert_eq!(inst.ocr_eviction_failed_count.load(Ordering::Relaxed), 3);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_project_dir_follows_interface_location() {
        let root = std::env::temp_dir().join(format!(
            "mxu-project-dir-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let project = root.join("project");
        let macos = project.join("MaaEnd.app/Contents/MacOS");
        let portable = root.join("portable");
        std::fs::create_dir_all(&macos).unwrap();
        std::fs::create_dir_all(&portable).unwrap();
        let exe = macos.join("MaaEnd");

        assert_eq!(project_dir_for_executable(&exe), Some(project));
        std::fs::write(macos.join("interface.json"), b"{}").unwrap();
        assert_eq!(project_dir_for_executable(&exe), Some(macos));
        assert_eq!(
            project_dir_for_executable(&portable.join("mxu")),
            Some(portable)
        );

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn resolve_maa_agent_binary_dir_follows_priority_and_fallbacks() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let root = tmp.path();

        // 1. Active automation component root `<active>/share/MaaAgentBinary` wins over everything.
        let active_root = root.join("active-v1");
        let active_agent = active_root.join("share/MaaAgentBinary");
        std::fs::create_dir_all(active_agent.join("maatouch")).unwrap();

        let pkg_root = root.join("full-pkg");
        let full_maafw = pkg_root.join("maafw");
        let full_sibling_agent = pkg_root.join("share/MaaAgentBinary");
        let nested_share_agent = full_maafw.join("share/MaaAgentBinary");
        let legacy_agent = full_maafw.join("MaaAgentBinary");
        std::fs::create_dir_all(full_sibling_agent.join("minitouch")).unwrap();
        std::fs::create_dir_all(nested_share_agent.join("maatouch")).unwrap();
        std::fs::create_dir_all(legacy_agent.join("maatouch")).unwrap();

        assert_eq!(
            resolve_maa_agent_binary_dir_from_candidates(Some(&active_root), &[&full_maafw]),
            Some(active_agent.clone())
        );

        // 2. Active dir pointing to `bin/` resolves sibling `../share/MaaAgentBinary`.
        let active_bin = active_root.join("bin");
        std::fs::create_dir_all(&active_bin).unwrap();
        assert_eq!(
            resolve_maa_agent_binary_dir_from_candidates(Some(&active_bin), &[&full_maafw]),
            Some(active_agent.clone())
        );

        // 3. Full build sibling `<maafw_dir>/../share/MaaAgentBinary` when no active component.
        assert_eq!(
            resolve_maa_agent_binary_dir_from_candidates(None, &[&full_maafw]),
            Some(full_sibling_agent.clone())
        );

        // 4. `<maafw_dir>/share/MaaAgentBinary` when sibling is absent.
        std::fs::remove_dir_all(&full_sibling_agent).unwrap();
        assert_eq!(
            resolve_maa_agent_binary_dir_from_candidates(None, &[&full_maafw]),
            Some(nested_share_agent.clone())
        );

        // 5. Legacy `<maafw_dir>/MaaAgentBinary` fallback.
        std::fs::remove_dir_all(&nested_share_agent).unwrap();
        assert_eq!(
            resolve_maa_agent_binary_dir_from_candidates(None, &[&full_maafw]),
            Some(legacy_agent.clone())
        );

        // 6. Populated directory (containing maatouch/minitouch) beats an empty higher-priority dir.
        let empty_active_root = root.join("empty-active");
        let empty_active_agent = empty_active_root.join("share/MaaAgentBinary");
        std::fs::create_dir_all(&empty_active_agent).unwrap();
        assert_eq!(
            resolve_maa_agent_binary_dir_from_candidates(Some(&empty_active_root), &[&full_maafw]),
            Some(legacy_agent.clone())
        );

        // 7. Falls back to existing directory when none has maatouch/minitouch populated.
        std::fs::remove_dir_all(&legacy_agent).unwrap();
        assert_eq!(
            resolve_maa_agent_binary_dir_from_candidates(Some(&empty_active_root), &[&full_maafw]),
            Some(empty_active_agent)
        );

        // 8. Returns None when no candidate directory exists.
        let nonexistent = root.join("missing/maafw");
        assert_eq!(
            resolve_maa_agent_binary_dir_from_candidates(None, &[&nonexistent]),
            None
        );
    }

    #[test]
    fn windows_working_set_trim_limiter_enforces_min_interval() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::time::{Duration, Instant};

        let limiter = WorkingSetTrimLimiter::new(Duration::from_secs(10));
        let calls = AtomicUsize::new(0);
        let t0 = Instant::now();

        assert!(limiter.trim_if_due(t0, || {
            calls.fetch_add(1, Ordering::SeqCst);
            true
        }));
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Within 10s window -> rate-limited, callback must not run.
        assert!(!limiter.trim_if_due(t0 + Duration::from_secs(5), || {
            calls.fetch_add(1, Ordering::SeqCst);
            true
        }));
        assert!(!limiter.trim_if_due(t0 + Duration::from_millis(9_999), || {
            calls.fetch_add(1, Ordering::SeqCst);
            true
        }));
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // At >=10s boundary -> allowed again.
        assert!(limiter.trim_if_due(t0 + Duration::from_secs(10), || {
            calls.fetch_add(1, Ordering::SeqCst);
            true
        }));
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        // Immediately afterwards -> rate-limited again.
        assert!(!limiter.trim_if_due(t0 + Duration::from_secs(12), || {
            calls.fetch_add(1, Ordering::SeqCst);
            true
        }));
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn trim_windows_working_set_if_due_rate_limits_real_win32_call() {
        let isolated = WorkingSetTrimLimiter::new(WINDOWS_WORKING_SET_TRIM_MIN_INTERVAL);
        let now = std::time::Instant::now();
        assert!(
            isolated.trim_if_due(now, invoke_windows_working_set_trim),
            "first SetProcessWorkingSetSize call should succeed on Windows"
        );
        assert!(
            !isolated.trim_if_due(now + std::time::Duration::from_secs(1), invoke_windows_working_set_trim),
            "second call within 10s must be skipped by the rate limiter"
        );
        // Exercise the global helper too: an immediate back-to-back second call is always skipped.
        let _ = trim_windows_working_set_if_due();
        assert!(
            !trim_windows_working_set_if_due(),
            "immediate back-to-back global trim must be rate-limited"
        );
    }
}

/// 获取运行时项目目录下的 maafw 子目录
pub fn get_maafw_dir() -> Result<PathBuf, String> {
    Ok(get_exe_directory()?.join("maafw"))
}

fn is_populated_maa_agent_binary_dir(path: &std::path::Path) -> bool {
    path.is_dir() && (path.join("maatouch").exists() || path.join("minitouch").exists())
}

/// Pure candidate resolver for Desktop `MaaAgentBinary` (used by `MaaAdbController` for
/// `maatouch` / `minitouch` initialization on Slim, Full, and dev layouts).
///
/// Priority order:
/// 1. `<active_component_dir>/share/MaaAgentBinary` (and sibling `../share/MaaAgentBinary`
///    when `active_component_dir` points to `bin/` or `maafw/`)
/// 2. `<maafw_dir>/../share/MaaAgentBinary`
/// 3. `<maafw_dir>/share/MaaAgentBinary`
/// 4. `<maafw_dir>/MaaAgentBinary` (legacy fallback)
///
/// Prefers the first existing directory containing `maatouch` or `minitouch`, falling back
/// to the first existing directory if none are populated.
pub(crate) fn resolve_maa_agent_binary_dir_from_candidates(
    active_component_dir: Option<&std::path::Path>,
    maafw_dirs: &[&std::path::Path],
) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::with_capacity(2 + maafw_dirs.len() * 3);
    let mut push_unique = |cand: PathBuf| {
        if !candidates.contains(&cand) {
            candidates.push(cand);
        }
    };

    if let Some(active) = active_component_dir {
        push_unique(active.join("share").join("MaaAgentBinary"));
        if let Some(parent) = active.parent() {
            push_unique(parent.join("share").join("MaaAgentBinary"));
        }
    }

    for maafw_dir in maafw_dirs {
        if let Some(parent) = maafw_dir.parent() {
            push_unique(parent.join("share").join("MaaAgentBinary"));
        }
        push_unique(maafw_dir.join("share").join("MaaAgentBinary"));
        push_unique(maafw_dir.join("MaaAgentBinary"));
    }

    if let Some(populated) = candidates
        .iter()
        .find(|cand| is_populated_maa_agent_binary_dir(cand))
    {
        return Some(populated.clone());
    }
    candidates.into_iter().find(|cand| cand.is_dir())
}

/// Resolve the best existing `MaaAgentBinary` path for `MaaAdbController`.
pub(crate) fn resolve_maa_agent_binary_path(loaded_lib_dir: Option<&std::path::Path>) -> String {
    let active_root = crate::automation_component::resolve_active_component_root();
    let default_maafw_dir = get_maafw_dir().ok();

    let mut maafw_dirs: Vec<&std::path::Path> = Vec::with_capacity(2);
    if let Some(dir) = loaded_lib_dir {
        maafw_dirs.push(dir);
    }
    if let Some(ref dir) = default_maafw_dir {
        if loaded_lib_dir != Some(dir.as_path()) {
            maafw_dirs.push(dir.as_path());
        }
    }

    if let Some(resolved) =
        resolve_maa_agent_binary_dir_from_candidates(active_root.as_deref(), &maafw_dirs)
    {
        log::info!(
            "Resolved MaaAgentBinary directory: {}",
            resolved.display()
        );
        return resolved.to_string_lossy().to_string();
    }

    let fallback = default_maafw_dir
        .map(|p| p.join("MaaAgentBinary").to_string_lossy().to_string())
        .unwrap_or_else(|| "./MaaAgentBinary".to_string());
    log::warn!(
        "MaaAgentBinary directory not found under active component or maafw_dir; falling back to {}",
        fallback
    );
    fallback
}

/// 构建 User-Agent 字符串
pub fn build_user_agent() -> String {
    let version = env!("CARGO_PKG_VERSION");
    let os = std::env::consts::OS;
    let arch = std::env::consts::ARCH;
    let tauri_version = tauri::VERSION;
    format!("MXU/{} ({}; {}) Tauri/{}", version, os, arch, tauri_version)
}

/// macOS 便携目录规范化后，旧资源路径通过符号链接指向此目录。
/// 只接受当前 .app 内的真实资源目录，不能通过符号链接扩大到包外。
#[cfg(any(target_os = "macos", test))]
pub(crate) fn get_macos_bundle_resource_dir(exe_path: &std::path::Path) -> Option<PathBuf> {
    let macos_dir = exe_path.parent()?;
    if macos_dir.file_name()? != "MacOS" {
        return None;
    }
    let contents = macos_dir.parent()?;
    if contents.file_name()? != "Contents" || contents.parent()?.extension()? != "app" {
        return None;
    }
    let contents = contents.canonicalize().ok()?;
    let resources = contents
        .join("Resources")
        .join("MXU-portable")
        .canonicalize()
        .ok()?;
    (resources.is_dir() && resources.starts_with(&contents)).then_some(resources)
}

#[cfg(test)]
mod bundle_resource_tests {
    use super::*;

    #[test]
    fn macos_relocated_resources_are_scoped_to_the_current_bundle() {
        let root = std::env::temp_dir().join(format!(
            "mxu-bundle-resources-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let contents = root.join("MaaEnd.app").join("Contents");
        let macos = contents.join("MacOS");
        let executable = macos.join("mxu");
        let resources = contents.join("Resources").join("MXU-portable");
        std::fs::create_dir_all(&macos).unwrap();
        assert!(get_macos_bundle_resource_dir(&executable).is_none());
        std::fs::create_dir_all(&resources).unwrap();
        assert_eq!(
            get_macos_bundle_resource_dir(&executable),
            Some(resources.canonicalize().unwrap())
        );
        assert!(get_macos_bundle_resource_dir(&root.join("mxu")).is_none());
        assert!(get_macos_bundle_resource_dir(&resources.join("mxu")).is_none());
        std::fs::remove_dir_all(root).unwrap();
    }
}

/// 构建启动程序的 Command
///
/// - 子进程的 stdout/stderr 设为 null，避免继承父进程的标准流。
/// - 当 `use_cmd` 为 true 时（仅 Windows），通过 `cmd /c` 启动并设置
///   `CREATE_NO_WINDOW` 标志隐藏控制台窗口。
///
/// 注意：曾经使用 `CREATE_BREAKAWAY_FROM_JOB` 使子进程脱离父进程 Job 对象，
/// 但 Windows 计划任务创建的 Job 默认不允许 breakaway（未设置
/// `JOB_OBJECT_LIMIT_BREAKAWAY_OK`），导致 `CreateProcessW` 返回
/// `ERROR_ACCESS_DENIED (os error 5)`。
///
/// 手动启动 MXU 时，MXU 不在任何 Job Object 中，该标志没有 Job 可脱离，
/// 被 Windows 静默忽略，因此不会报错——但这只是巧合，不代表该标志真正生效。
/// 计划任务启动时，MXU 被关在限制性 Job 中，该标志才真正触发错误。
///
/// `cmd /c` 本身已改变了 PPID 链，进程树隔离目的已达成，因此移除该标志。
pub fn build_launch_command(
    program: &str,
    args: &[String],
    use_cmd: bool,
) -> std::process::Command {
    use std::process::Stdio;

    let mut cmd = if cfg!(target_os = "windows") && use_cmd {
        let mut c = std::process::Command::new("cmd.exe");
        c.arg("/c").arg(program);
        if !args.is_empty() {
            c.args(args);
        }
        c
    } else {
        let mut c = std::process::Command::new(program);
        if !args.is_empty() {
            c.args(args);
        }
        c
    };

    // 不继承父进程的标准流
    cmd.stdout(Stdio::null()).stderr(Stdio::null());

    #[cfg(target_os = "windows")]
    if use_cmd {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd
}

#[cfg(all(test, target_os = "linux", feature = "xdg-data-dir"))]
mod linux_data_dir_tests {
    use super::linux_data_dir;
    use std::path::{Path, PathBuf};

    const INTERFACE: &str = r#"{"name": "MaaEnd"}"#;

    #[test]
    fn linux_data_dir_uses_xdg_home() {
        assert_eq!(
            linux_data_dir(Some(INTERFACE), Some(Path::new("/data")), None).unwrap(),
            PathBuf::from("/data/MaaEnd")
        );
    }

    #[test]
    fn linux_data_dir_defaults_to_local_share() {
        for xdg in [None, Some(Path::new("")), Some(Path::new("relative"))] {
            assert_eq!(
                linux_data_dir(Some(INTERFACE), xdg, Some(Path::new("/home/user"))).unwrap(),
                PathBuf::from("/home/user/.local/share/MaaEnd")
            );
        }
    }

    #[test]
    fn linux_data_dir_supports_jsonc() {
        assert_eq!(
            linux_data_dir(
                Some("{ // project\n\"name\": \"MaaEnd\" }"),
                Some(Path::new("/data")),
                None,
            )
            .unwrap(),
            PathBuf::from("/data/MaaEnd")
        );
    }

    #[test]
    fn linux_data_dir_defaults_to_mxu_without_project_name() {
        for content in [None, Some("{}")] {
            assert_eq!(
                linux_data_dir(content, Some(Path::new("/data")), None).unwrap(),
                PathBuf::from("/data/MXU")
            );
        }
    }

    #[test]
    fn linux_data_dir_rejects_invalid_project_names() {
        for name in ["", ".", "..", "../MaaEnd", "/tmp/MaaEnd", "a/b", "MaaEnd/"] {
            let content = serde_json::json!({ "name": name }).to_string();
            assert!(linux_data_dir(Some(&content), Some(Path::new("/data")), None).is_err());
        }
    }

    #[test]
    fn linux_data_dir_requires_valid_home_without_xdg() {
        for home in [None, Some(Path::new("")), Some(Path::new("relative"))] {
            assert!(linux_data_dir(Some(INTERFACE), None, home).is_err());
        }
        assert!(linux_data_dir(Some("invalid json"), Some(Path::new("/data")), None).is_err());
    }
}

#[cfg(test)]
mod android_webview_lifecycle_tests {
    use super::AndroidWebViewLifecycleGate;

    #[test]
    fn case_a_background_reclaim_suppresses_emits_preserves_reclaim_flag_until_reattach() {
        let gate = AndroidWebViewLifecycleGate::new(true);
        assert!(gate.is_emit_ready());
        assert!(!gate.is_reclaim_intentional());

        // Step 1: Kotlin notifies before calling MainActivity.finish().
        gate.set_lifecycle(false, true);
        assert!(!gate.is_emit_ready());
        assert!(gate.is_reclaim_intentional());

        // Step 2: tao delivers WindowEvent::Destroyed; reclaim flag MUST remain true for RunEvent::Exit.
        gate.on_activity_destroyed();
        assert!(!gate.is_emit_ready());
        assert!(gate.is_reclaim_intentional());

        // Step 3: User returns; fresh MainActivity calls attach_app -> emits resume and reclaim flag resets.
        gate.on_activity_attached();
        assert!(gate.is_emit_ready());
        assert!(!gate.is_reclaim_intentional());
    }

    #[test]
    fn case_b_screensaver_blank_reclaim_and_wake_restore_toggle_emit_readiness_cleanly() {
        let gate = AndroidWebViewLifecycleGate::new(true);

        // Before loadUrl("about:blank") in screensaver mode.
        gate.set_lifecycle(false, true);
        assert!(!gate.is_emit_ready());
        assert!(gate.is_reclaim_intentional());

        // On screensaver wake before loadUrl(savedUrl).
        gate.set_lifecycle(true, false);
        assert!(gate.is_emit_ready());
        assert!(!gate.is_reclaim_intentional());
    }

    #[test]
    fn unplanned_os_activity_destroy_suppresses_emits_without_setting_intentional_reclaim() {
        let gate = AndroidWebViewLifecycleGate::new(true);

        gate.on_activity_destroyed();
        assert!(!gate.is_emit_ready());
        assert!(!gate.is_reclaim_intentional());

        gate.on_activity_attached();
        assert!(gate.is_emit_ready());
        assert!(!gate.is_reclaim_intentional());
    }
}
