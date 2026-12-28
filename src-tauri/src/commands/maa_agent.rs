//! Agent 相关命令
//!
//! 提供 MaaFramework Agent 启动和管理功能

use log::{debug, error, info, warn};
use std::collections::HashMap;
use std::fs::OpenOptions;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;

use chrono::Local;
use tauri::{Manager, State};

use maa_framework::agent_client::AgentClient;
use maa_framework::controller::Controller;
use maa_framework::resource::Resource;
use maa_framework::tasker::Tasker;

use super::types::{AgentConfig, ControllerInfo, MaaState, StartupTasks, TaskConfig};
use super::utils::{dispatch_task_callback, emit_callback_event, get_logs_dir, normalize_path};
use regex::Regex;
use std::sync::LazyLock;
use std::time::{Duration, Instant};

/// Agent 输出事件载荷
#[derive(Clone, serde::Serialize)]
pub struct AgentOutputEvent {
    pub instance_id: String,
    pub stream: String,
    pub line: String,
}

/// Dedicated stdin pipes detached from `InstanceRuntime.agent_children` so runtime control
/// writes NEVER hold the global `MaaState.instances` mutex during potentially blocking I/O.
#[cfg(not(target_os = "android"))]
static FGA_CONTROL_CHANNELS: std::sync::OnceLock<
    Mutex<HashMap<String, Vec<Arc<Mutex<std::process::ChildStdin>>>>>,
> = std::sync::OnceLock::new();

#[cfg(not(target_os = "android"))]
fn fga_control_channels(
) -> &'static Mutex<HashMap<String, Vec<Arc<Mutex<std::process::ChildStdin>>>>> {
    FGA_CONTROL_CHANNELS.get_or_init(|| Mutex::new(HashMap::new()))
}

#[cfg(not(target_os = "android"))]
fn register_fga_control_stdins(instance_id: &str, children: &mut [std::process::Child]) {
    let mut extracted = Vec::new();
    for child in children.iter_mut() {
        if let Some(stdin) = child.stdin.take() {
            extracted.push(Arc::new(Mutex::new(stdin)));
        }
    }
    if extracted.is_empty() {
        return;
    }
    let mut map = fga_control_channels()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    map.entry(instance_id.to_string())
        .or_default()
        .extend(extracted);
}

#[cfg(not(target_os = "android"))]
pub(super) fn clear_fga_control_stdins(instance_id: &str) {
    let mut map = fga_control_channels()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    map.remove(instance_id);
}

/// Requests a change; only the Agent's runState event confirms the boundary.
#[tauri::command]
pub async fn fgaa_set_paused(app: tauri::AppHandle, instance_id: String, native_task_id: i64, paused: bool) -> Result<(), String> {
    if let Some(rt) = crate::agent_console::shared_runtime() {
        rt.arbiter.set_local_paused(&instance_id, paused);
    }
    #[cfg(target_os = "android")]
    { crate::fgaa_android_runtime::set_paused(&app, &instance_id, native_task_id, paused).await }
    #[cfg(not(target_os = "android"))]
    { tauri::async_runtime::spawn_blocking(move || {
        send_fga_control(&app, &instance_id, native_task_id,
            serde_json::json!({"command":"setPaused","nativeTaskId":native_task_id,"paused":paused}))
    }).await.map_err(|e| e.to_string())? }
}

#[tauri::command]
pub async fn fgaa_set_stop_after_run(app: tauri::AppHandle, instance_id: String, native_task_id: i64, enabled: bool) -> Result<(), String> {
    #[cfg(target_os = "android")]
    { crate::fgaa_android_runtime::set_stop_after_run(&app, &instance_id, native_task_id, enabled).await }
    #[cfg(not(target_os = "android"))]
    { tauri::async_runtime::spawn_blocking(move || {
        send_fga_control(&app, &instance_id, native_task_id,
            serde_json::json!({"command":"setStopAfterRun","nativeTaskId":native_task_id,"enabled":enabled}))
    }).await.map_err(|e| e.to_string())? }
}

/// Writes a compact (<512 bytes) JSON control line to the FGA Agent's detached `ChildStdin`
/// WITHOUT holding `MaaState.instances` during stdin I/O (P4-7 Section 5.4).
#[cfg(not(target_os = "android"))]
pub(crate) fn send_fga_control(
    app: &tauri::AppHandle,
    instance_id: &str,
    native_task_id: i64,
    command: serde_json::Value,
) -> Result<(), String> {
    let serialized = command.to_string();
    if serialized.len() >= 512 {
        return Err(format!(
            "FGA control command exceeds 512-byte stdin frame limit ({} bytes)",
            serialized.len()
        ));
    }

    // 1. Validate task liveness under brief `instances` lock, then drop lock BEFORE any I/O.
    {
        let state = app.state::<Arc<MaaState>>();
        let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
        let instance = instances.get_mut(instance_id).ok_or("Instance unavailable")?;
        if instance.stop_in_progress || !instance.task_ids.contains(&native_task_id) {
            return Err("Task is not available for runtime control".into());
        }
        // Fallback extraction if any child still holds its raw stdin handle.
        register_fga_control_stdins(instance_id, &mut instance.agent_children);
    }

    // 2. Clone the detached `Arc<Mutex<ChildStdin>>` and drop map lock before writing.
    let stdin_arc = {
        let map = fga_control_channels()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let list = map
            .get(instance_id)
            .filter(|v| !v.is_empty())
            .ok_or("FGA control channel unavailable; reconnect the device")?;
        if list.len() > 1 {
            return Err("Ambiguous FGA control channel".into());
        }
        Arc::clone(&list[0])
    };

    // 3. Perform stdin write strictly under the per-child pipe lock.
    let mut input = stdin_arc.lock().map_err(|e| e.to_string())?;
    writeln!(input, "{serialized}").map_err(|e| e.to_string())?;
    input.flush().map_err(|e| e.to_string())
}

#[cfg(not(target_os = "android"))]
pub(crate) fn send_fga_set_paused_v2(
    app: &tauri::AppHandle,
    instance_id: &str,
    native_task_id: i64,
    command_id: &str,
    run_id: &str,
    control_epoch: u64,
    paused: bool,
) -> Result<(), String> {
    send_fga_control(
        app,
        instance_id,
        native_task_id,
        serde_json::json!({
            "protocolVersion": 1,
            "commandId": command_id,
            "command": "setPaused",
            "runId": run_id,
            "nativeTaskId": native_task_id,
            "controlEpoch": control_epoch,
            "paused": paused,
        }),
    )
}

#[cfg(not(target_os = "android"))]
pub(crate) fn send_fga_set_stop_after_run_v2(
    app: &tauri::AppHandle,
    instance_id: &str,
    native_task_id: i64,
    command_id: &str,
    run_id: &str,
    control_epoch: u64,
    enabled: bool,
) -> Result<(), String> {
    send_fga_control(
        app,
        instance_id,
        native_task_id,
        serde_json::json!({
            "protocolVersion": 1,
            "commandId": command_id,
            "command": "setStopAfterRun",
            "runId": run_id,
            "nativeTaskId": native_task_id,
            "controlEpoch": control_epoch,
            "stopAfterRun": enabled,
        }),
    )
}

#[cfg(not(target_os = "android"))]
pub(crate) fn send_fga_stage_battle_patch(
    app: &tauri::AppHandle,
    instance_id: &str,
    native_task_id: i64,
    command_id: &str,
    run_id: &str,
    control_epoch: u64,
    patch_id: &str,
    sha256: &str,
) -> Result<(), String> {
    send_fga_control(
        app,
        instance_id,
        native_task_id,
        serde_json::json!({
            "protocolVersion": 1,
            "commandId": command_id,
            "command": "stageBattlePatch",
            "runId": run_id,
            "nativeTaskId": native_task_id,
            "controlEpoch": control_epoch,
            "patchId": patch_id,
            "sha256": sha256,
        }),
    )
}

#[cfg(not(target_os = "android"))]
pub(crate) fn send_fga_cancel_staged_patch(
    app: &tauri::AppHandle,
    instance_id: &str,
    native_task_id: i64,
    command_id: &str,
    run_id: &str,
    control_epoch: u64,
    patch_id: &str,
) -> Result<(), String> {
    send_fga_control(
        app,
        instance_id,
        native_task_id,
        serde_json::json!({
            "protocolVersion": 1,
            "commandId": command_id,
            "command": "cancelStagedPatch",
            "runId": run_id,
            "nativeTaskId": native_task_id,
            "controlEpoch": control_epoch,
            "patchId": patch_id,
        }),
    )
}

#[cfg(not(target_os = "android"))]
#[allow(clippy::too_many_arguments)]
pub(crate) fn send_fga_adjust_batch_quota(
    app: &tauri::AppHandle,
    instance_id: &str,
    native_task_id: i64,
    command_id: &str,
    run_id: &str,
    control_epoch: u64,
    limit_runs: Option<u32>,
    refill_count: Option<u32>,
) -> Result<(), String> {
    let mut payload = serde_json::Map::new();
    payload.insert("protocolVersion".into(), serde_json::json!(1));
    payload.insert("commandId".into(), serde_json::json!(command_id));
    payload.insert("command".into(), serde_json::json!("adjustBatchQuota"));
    payload.insert("runId".into(), serde_json::json!(run_id));
    payload.insert("nativeTaskId".into(), serde_json::json!(native_task_id));
    payload.insert("controlEpoch".into(), serde_json::json!(control_epoch));
    if let Some(runs) = limit_runs {
        payload.insert("limitRuns".into(), serde_json::json!(runs));
    }
    if let Some(refills) = refill_count {
        payload.insert("refillCount".into(), serde_json::json!(refills));
    }
    send_fga_control(
        app,
        instance_id,
        native_task_id,
        serde_json::Value::Object(payload),
    )
}

/// Sends a compact (<512 bytes) `sceneEpoch`-bound enum recovery command (`dismiss_modal`,
/// `continue_without_click`, `retry_support`, `withdraw_battle`) over the detached FGA stdin
/// channel (P4-7d §5.5).
#[cfg(not(target_os = "android"))]
#[allow(clippy::too_many_arguments)]
pub(crate) fn send_fga_recovery_action(
    app: &tauri::AppHandle,
    instance_id: &str,
    native_task_id: i64,
    command_id: &str,
    run_id: &str,
    control_epoch: u64,
    expected_scene_epoch: u64,
    action: &str,
    button_index: Option<u32>,
) -> Result<(), String> {
    if !matches!(
        action,
        "dismiss_modal" | "retry_support" | "withdraw_battle" | "continue_without_click"
    ) {
        return Err(format!("Unsupported recovery action enum: '{action}'"));
    }
    let mut payload = serde_json::json!({
        "protocolVersion": 1,
        "commandId": command_id,
        "command": "recoveryAction",
        "runId": run_id,
        "nativeTaskId": native_task_id,
        "controlEpoch": control_epoch,
        "expectedSceneEpoch": expected_scene_epoch,
        "action": action,
    });
    if let (Some(idx), Some(obj)) = (button_index, payload.as_object_mut()) {
        obj.insert("buttonIndex".into(), serde_json::json!(idx));
    }
    send_fga_control(app, instance_id, native_task_id, payload)
}

/// Resolves resource bundle paths from explicit `resource_dir`, `project_interface` (`resource[0].path`),
/// or well-known FGAA relative bundle directories under `exe_dir`.
fn resolve_resource_bundle_paths_from_candidates(
    configured_resource_dir: Option<&Path>,
    project_interface: Option<&serde_json::Value>,
    base_dir: Option<&Path>,
    exe_dir: Option<&Path>,
) -> Result<Vec<PathBuf>, String> {
    if let Some(dir) = configured_resource_dir {
        if dir.is_dir() {
            return Ok(vec![dir.to_path_buf()]);
        }
    }

    let anchor_dir = base_dir
        .filter(|p| !p.as_os_str().is_empty() && p.is_dir())
        .or_else(|| exe_dir.filter(|p| p.is_dir()));

    if let (Some(pi), Some(anchor)) = (project_interface, anchor_dir) {
        if let Some(paths_arr) = pi
            .get("resource")
            .and_then(|v| v.as_array())
            .and_then(|arr| arr.first())
            .and_then(|res| res.get("path"))
            .and_then(|v| v.as_array())
        {
            let mut resolved = Vec::new();
            for item in paths_arr {
                let Some(raw) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
                    continue;
                };
                let expanded = raw.replace("{PROJECT_DIR}", &anchor.to_string_lossy());
                let rel = expanded
                    .trim_start_matches("./")
                    .trim_start_matches(".\\");
                let candidate = if Path::new(rel).is_absolute() {
                    normalize_path(rel)
                } else {
                    normalize_path(&anchor.join(rel).to_string_lossy())
                };
                if candidate.is_dir() && !resolved.contains(&candidate) {
                    resolved.push(candidate);
                }
            }
            if !resolved.is_empty() {
                return Ok(resolved);
            }
        }
    }

    if let Some(root) = anchor_dir {
        let candidates = [
            root.join("resource"),
            root.join("resources").join("mxu").join("resource"),
            root.to_path_buf(),
        ];
        for candidate in candidates {
            if candidate.join("pipeline").is_dir() || (candidate.is_dir() && candidate != root) {
                return Ok(vec![candidate]);
            }
        }
    }

    Err("RESOURCE_BUNDLE_NOT_FOUND: Unable to locate default FGAA resource directory".into())
}

/// Resolves the default Maa resource bundle paths for auto-prewarming an instance
/// before overlay / task / declarative batch launch (eliminating Issue #23 "Resource not loaded").
fn resolve_default_resource_bundle_paths(
    app: &tauri::AppHandle,
    maa_state: &MaaState,
) -> Result<Vec<String>, String> {
    let configured_dir = maa_state
        .resource_dir
        .lock()
        .ok()
        .and_then(|guard| guard.clone());
    let (pi_opt, base_path_opt) = app
        .try_state::<Arc<super::AppConfigState>>()
        .map(|cfg| {
            let pi = cfg.project_interface.lock().ok().and_then(|g| g.clone());
            let base = cfg
                .base_path
                .lock()
                .ok()
                .map(|g| g.trim().to_string())
                .filter(|s| !s.is_empty())
                .map(PathBuf::from);
            (pi, base)
        })
        .unwrap_or((None, None));
    let exe_dir = super::utils::get_exe_directory().ok();
    let paths = resolve_resource_bundle_paths_from_candidates(
        configured_dir.as_deref(),
        pi_opt.as_ref(),
        base_path_opt.as_deref(),
        exe_dir.as_deref(),
    )?;
    Ok(paths
        .into_iter()
        .map(|p| p.to_string_lossy().to_string())
        .collect())
}

static RESOURCE_PREWARM_LOCK: Mutex<()> = Mutex::new(());

/// Non-blocking guard on `RESOURCE_PREWARM_LOCK` so idle OCR eviction never collides with
/// an in-flight `auto_prewarm_resource_for_instance` and vice versa (strictly lock-order safe).
pub(crate) fn try_lock_resource_prewarm(
) -> Result<std::sync::MutexGuard<'static, ()>, std::sync::TryLockError<std::sync::MutexGuard<'static, ()>>>
{
    RESOURCE_PREWARM_LOCK.try_lock()
}

/// Ensures `instance.resource` is created and fully loaded before starting an overlay task,
/// direct task, or declarative batch (P4-7d §5.5, fixes Issue #23).
/// Returns `Ok(true)` if this call posted & loaded the bundle, `Ok(false)` if already warm
/// (or finished loading from an in-flight prewarm).
pub(crate) fn auto_prewarm_resource_for_instance(
    app: &tauri::AppHandle,
    maa_state: &Arc<MaaState>,
    instance_id: &str,
    explicit_paths: Option<&[String]>,
) -> Result<bool, String> {
    let (has_resource, already_loaded) = {
        let instances = maa_state.instances.lock().map_err(|e| e.to_string())?;
        let instance = instances.get(instance_id).ok_or("Instance not found")?;
        let loaded = instance.resource.as_ref().is_some_and(|r| r.loaded());
        (instance.resource.is_some(), loaded)
    };
    if already_loaded {
        return Ok(false);
    }

    let _prewarm_guard = RESOURCE_PREWARM_LOCK.lock().map_err(|e| e.to_string())?;

    // Re-check under the prewarm lock in case a concurrent caller just finished loading.
    let (has_resource_now, already_loaded_now) = {
        let instances = maa_state.instances.lock().map_err(|e| e.to_string())?;
        let instance = instances.get(instance_id).ok_or("Instance not found")?;
        let loaded = instance.resource.as_ref().is_some_and(|r| r.loaded());
        (instance.resource.is_some(), loaded)
    };
    if already_loaded_now {
        return Ok(false);
    }

    // If a background warm (e.g. from "开启悬浮按钮并连接") already created the Resource and posted
    // its bundles, wait for it to finish rather than double-posting bundles.
    if has_resource || has_resource_now {
        let inflight_deadline = Instant::now() + Duration::from_secs(12);
        while Instant::now() < inflight_deadline {
            let loaded = {
                let instances = maa_state.instances.lock().map_err(|e| e.to_string())?;
                instances
                    .get(instance_id)
                    .and_then(|i| i.resource.as_ref())
                    .is_some_and(|r| r.loaded())
            };
            if loaded {
                super::utils::emit_state_changed(app, instance_id, "resource-loaded");
                return Ok(false);
            }
            thread::sleep(Duration::from_millis(25));
        }
    }

    super::maa_core::ensure_maa_loaded()?;
    let paths: Vec<String> = match explicit_paths.filter(|p| !p.is_empty()) {
        Some(custom) => custom.to_vec(),
        None => resolve_default_resource_bundle_paths(app, maa_state)?,
    };

    let app_cb = app.clone();
    let inst_cb = instance_id.to_string();
    let res_ids = super::maa_core::load_resource_impl(
        maa_state,
        instance_id,
        &paths,
        Arc::new(move |msg, detail| emit_callback_event(&app_cb, &inst_cb, msg, detail)),
        Some(app),
    )?;
    if res_ids.is_empty() {
        return Err("RESOURCE_PREWARM_EMPTY: No resource bundle jobs were posted".into());
    }

    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        let (all_succeeded, failed_id, loaded) = {
            let instances = maa_state.instances.lock().map_err(|e| e.to_string())?;
            let Some(resource) = instances.get(instance_id).and_then(|i| i.resource.as_ref()) else {
                return Err("RESOURCE_PREWARM_ABORTED: Instance resource was cleared during load".into());
            };
            let failed = res_ids
                .iter()
                .copied()
                .find(|&id| resource.status(id) == maa_framework::MaaStatus::FAILED);
            let all_ok = res_ids
                .iter()
                .all(|&id| resource.status(id) == maa_framework::MaaStatus::SUCCEEDED);
            (all_ok, failed, resource.loaded())
        };
        if let Some(id) = failed_id {
            return Err(format!(
                "RESOURCE_PREWARM_FAILED: Resource bundle job {id} failed to load"
            ));
        }
        if all_succeeded && loaded {
            super::utils::emit_state_changed(app, instance_id, "resource-loaded");
            return Ok(true);
        }
        if Instant::now() >= deadline {
            return Err("RESOURCE_PREWARM_TIMEOUT: Resource bundle did not finish loading within 15s".into());
        }
        thread::sleep(Duration::from_millis(25));
    }
}

/// Optional desktop headless Laplace worker invocation via locally installed `node` binary
/// (zero new Cargo/npm dependencies, bounded timeout, `CREATE_NO_WINDOW`).
/// Returns `Err("SIMULATOR_UNAVAILABLE: ...")` when `node` or `laplace-worker.js` is absent.
#[cfg(desktop)]
pub(crate) fn invoke_node_laplace_simulation(
    sim_payload: &serde_json::Value,
    timeout_secs: u64,
) -> Result<serde_json::Value, String> {
    let exe_dir = super::utils::get_exe_directory().unwrap_or_else(|_| PathBuf::from("."));
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let worker_candidates = [
        exe_dir.join("laplace").join("laplace-worker.js"),
        exe_dir.join("public").join("laplace").join("laplace-worker.js"),
        cwd.join("public").join("laplace").join("laplace-worker.js"),
        cwd.join("upstream")
            .join("mxu")
            .join("public")
            .join("laplace")
            .join("laplace-worker.js"),
    ];
    let worker_path = worker_candidates
        .into_iter()
        .find(|p| p.is_file())
        .ok_or_else(|| {
            "SIMULATOR_UNAVAILABLE: laplace-worker.js not found on disk".to_string()
        })?;

    // Lightweight inline Node harness that loads the pure-Dart compiled `laplace-worker.js`
    // in a minimal WebWorker shim (`self.postMessage` / `self.onmessage`) and executes
    // `initKernel` + `runBatch` (or `createSession`) deterministically over stdin/stdout.
    const NODE_HARNESS: &str = r#"
const fs = require('fs');
const vm = require('vm');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', async () => {
  try {
    const req = JSON.parse(input);
    const code = fs.readFileSync(req.workerPath, 'utf8');
    let nextId = 1;
    const pending = new Map();
    const sandbox = {
      console,
      setTimeout,
      clearTimeout,
      URL,
      TextEncoder,
      TextDecoder,
      Uint8Array,
      ArrayBuffer,
      DataView,
      Math,
      Date,
      JSON,
      Promise,
      performance: globalThis.performance || { now: () => Date.now() },
      postMessage(msg) {
        if (msg && msg.id && pending.has(msg.id)) {
          const { resolve, reject } = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.ok === false || msg.error) reject(new Error(JSON.stringify(msg.error || msg)));
          else resolve(msg.result ?? msg.payload ?? msg);
        }
      },
      addEventListener(type, fn) {
        if (type === 'message') sandbox._listeners.push(fn);
      },
      removeEventListener() {},
      _listeners: [],
      onmessage: null,
    };
    sandbox.self = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(code, sandbox, { filename: 'laplace-worker.js' });
    const callWorker = (op, payload) => new Promise((resolve, reject) => {
      const id = String(nextId++);
      pending.set(id, { resolve, reject });
      const ev = { data: { id, op, payload } };
      if (typeof sandbox.onmessage === 'function') sandbox.onmessage(ev);
      for (const fn of sandbox._listeners) fn(ev);
    });
    const payload = req.payload || {};
    if (payload.initPayload) {
      await callWorker('initKernel', payload.initPayload);
    }
    const op = payload.op || 'runBatch';
    const result = await callWorker(op, payload.opPayload || payload);
    process.stdout.write(JSON.stringify({ ok: true, result }) + '\n');
  } catch (err) {
    process.stdout.write(JSON.stringify({ ok: false, error: String(err && err.message || err) }) + '\n');
    process.exitCode = 1;
  }
});
"#;

    let mut process = Command::new("node");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        process.creation_flags(0x08000000);
    }
    let mut child = process
        .args(["-e", NODE_HARNESS])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("SIMULATOR_UNAVAILABLE: node runtime not available ({e})"))?;

    let envelope = serde_json::json!({
        "workerPath": worker_path.to_string_lossy(),
        "payload": sim_payload,
    })
    .to_string();

    if let Some(mut stdin) = child.stdin.take() {
        if let Err(err) = stdin.write_all(envelope.as_bytes()) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("SIMULATOR_UNAVAILABLE: failed to send payload ({err})"));
        }
    }

    let deadline = Instant::now() + Duration::from_secs(timeout_secs.clamp(5, 60));
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(25)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("SIMULATOR_TIMEOUT: headless Laplace simulation timed out".into());
            }
        }
    }

    let output = child
        .wait_with_output()
        .map_err(|e| format!("SIMULATOR_UNAVAILABLE: {e}"))?;
    let parsed: serde_json::Value = serde_json::from_slice(&output.stdout).map_err(|_| {
        "SIMULATOR_UNAVAILABLE: invalid JSON output from headless Laplace worker".to_string()
    })?;
    if parsed.get("ok").and_then(|v| v.as_bool()) == Some(true) {
        Ok(parsed["result"].clone())
    } else {
        Err(format!(
            "SIMULATOR_EXECUTION_ERROR: {}",
            parsed
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("unknown simulation error")
        ))
    }
}

#[cfg(not(desktop))]
pub(crate) fn invoke_node_laplace_simulation(
    _sim_payload: &serde_json::Value,
    _timeout_secs: u64,
) -> Result<serde_json::Value, String> {
    Err("SIMULATOR_UNAVAILABLE: desktop headless node runner is unavailable on mobile".into())
}

/// Bounded JVM memory & GC flags for desktop `FgaAgentMainKt` (B2).
/// Preserves C2 JIT so Avatar Vision vector dot-products stay at peak speed while bounding heap/CodeCache
/// and returning idle regions via G1 periodic GC.
pub(crate) const FGA_AGENT_JVM_FLAGS: &[&str] = &[
    "-Xms32m",
    "-Xmx384m",
    "-XX:+UseG1GC",
    "-XX:G1PeriodicGCInterval=30000",
    "-XX:MinHeapFreeRatio=15",
    "-XX:MaxHeapFreeRatio=30",
    "-XX:ParallelGCThreads=2",
    "-XX:ConcGCThreads=1",
    "-XX:ReservedCodeCacheSize=64m",
];

/// Bounded short-lived JVM flags for `MainKt` validators/parsers (B2).
#[cfg(any(desktop, test))]
pub(crate) const MAIN_KT_VALIDATOR_JVM_FLAGS: &[&str] = &[
    "-Xms16m",
    "-Xmx128m",
    "-XX:+UseSerialGC",
    "-XX:TieredStopAtLevel=1",
];

fn has_equivalent_jvm_flag(jvm_args: &[String], flag: &str) -> bool {
    if flag.starts_with("-Xms") {
        return jvm_args.iter().any(|a| a.starts_with("-Xms"));
    }
    if flag.starts_with("-Xmx") {
        return jvm_args.iter().any(|a| a.starts_with("-Xmx"));
    }
    if flag == "-XX:+UseG1GC" {
        return jvm_args
            .iter()
            .any(|a| (a.starts_with("-XX:+Use") || a.starts_with("-XX:-Use")) && a.ends_with("GC"));
    }
    if let Some((key, _)) = flag.split_once('=') {
        let prefix = format!("{key}=");
        return jvm_args.iter().any(|a| a.starts_with(&prefix));
    }
    jvm_args.iter().any(|a| a == flag)
}

/// Ensures desktop `FgaAgentMainKt` spawns with bounded heap/GC/CodeCache flags placed before `-cp`
/// without duplicating or overriding flags already specified in `interface.json`.
pub(crate) fn inject_fga_agent_jvm_flags(args: &mut Vec<String>) {
    let Some(main_idx) = args
        .iter()
        .position(|arg| arg == "io.github.fgaa.host.FgaAgentMainKt")
    else {
        return;
    };
    let jvm_args = &args[..main_idx];
    let missing: Vec<String> = FGA_AGENT_JVM_FLAGS
        .iter()
        .filter(|flag| !has_equivalent_jvm_flag(jvm_args, flag))
        .map(|flag| (*flag).to_string())
        .collect();
    if !missing.is_empty() {
        args.splice(0..0, missing);
    }
}

/// Runs Layer-4 full Kotlin `Main.kt` `validateBattlePatch` / `validateBattleConfig` on desktop
/// with a bounded 15-second timeout and `CREATE_NO_WINDOW`.
#[cfg(desktop)]
pub(crate) fn invoke_jvm_validate_battle_patch(
    candidate_battle_config: &serde_json::Value,
    changed_fields: &[String],
) -> Result<serde_json::Value, String> {
    let root = super::utils::get_exe_directory()?;
    let java = root.join(if cfg!(windows) {
        "runtime/java/bin/java.exe"
    } else {
        "runtime/java/bin/java"
    });
    let libraries = root.join("agent/lib");
    if !java.is_file() || !libraries.is_dir() {
        return Err("ENGINE_VALIDATOR_UNAVAILABLE: Bundled JVM validator not found".into());
    }

    let mut process = Command::new(&java);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        process.creation_flags(0x08000000);
    }
    let mut child = process
        .args(MAIN_KT_VALIDATOR_JVM_FLAGS)
        .args(["-Dfile.encoding=UTF-8", "-cp"])
        .arg(libraries.join("*"))
        .arg("io.github.fgaa.host.MainKt")
        .current_dir(&root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("ENGINE_VALIDATOR_UNAVAILABLE: {e}"))?;

    let request = serde_json::json!({
        "protocol": 1,
        "id": "validate-patch",
        "operation": "validateBattlePatch",
        "configuration": candidate_battle_config,
        "changedFields": changed_fields,
    })
    .to_string();

    let sent = child
        .stdin
        .take()
        .ok_or_else(|| "Validator stdin unavailable".to_string())
        .and_then(|mut stream| writeln!(stream, "{request}").map_err(|e| e.to_string()));
    if let Err(error) = sent {
        let _ = child.kill();
        let _ = child.wait();
        return Err(error);
    }

    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("ENGINE_VALIDATOR_TIMEOUT: JVM validator did not finish in 15s".into());
            }
        }
    }

    let output = child.wait_with_output().map_err(|e| e.to_string())?;
    let parsed: serde_json::Value = serde_json::from_slice(&output.stdout)
        .map_err(|_| "ENGINE_VALIDATOR_INVALID_RESPONSE".to_string())?;
    if !output.status.success() || parsed["protocol"] != 1 || parsed["id"] != "validate-patch" {
        return Err("ENGINE_VALIDATOR_INVALID_RESPONSE".into());
    }
    if parsed["ok"] != true {
        return Err(parsed["error"]
            .as_str()
            .unwrap_or("Engine validator rejected candidate patch")
            .to_string());
    }
    Ok(parsed["result"].clone())
}

const AGENT_OUTPUT_VISIBLE_BATCH_WINDOW: Duration = Duration::from_millis(1);
const AGENT_OUTPUT_HIDDEN_BATCH_WINDOW: Duration = Duration::from_millis(250);

/// Returns `true` for protocol-1 terminal or critical state lines that must flush immediately
/// even while the desktop main window is hidden to the system tray.
pub(crate) fn is_critical_agent_output_line(line: &str) -> bool {
    let trimmed = line.trim_start();
    if !trimmed.starts_with('{') || !trimmed.contains("\"event\"") {
        return false;
    }
    let Ok(value) = serde_json::from_str::<serde_json::Value>(trimmed) else {
        return false;
    };
    if value.get("protocol").and_then(|v| v.as_u64()) != Some(1) {
        return false;
    }
    matches!(
        value.get("event").and_then(|v| v.as_str()),
        Some(
            "finished"
                | "started"
                | "modalBlocked"
                | "modalResolved"
                | "attention"
                | "error"
                | "stopped"
        )
    )
}

struct AgentOutputBatchState {
    lines: Vec<String>,
    first_stream: Option<String>,
    has_mixed_streams: bool,
    flush_deadline: Option<Instant>,
    flush_immediately: bool,
    worker_started: bool,
    shutdown: bool,
}

struct AgentOutputBatcherCore {
    emit: Box<dyn Fn(&str, &str) + Send + Sync>,
    is_hidden: Box<dyn Fn() -> bool + Send + Sync>,
    state: Mutex<AgentOutputBatchState>,
    cv: Condvar,
    /// 串行化「取出批次 + 发送」，保证 flush 返回时之前入队的输出均已发出
    emit_lock: Mutex<()>,
    #[cfg(test)]
    worker_spawn_count: std::sync::atomic::AtomicUsize,
}

impl AgentOutputBatcherCore {
    fn new(
        emit: Box<dyn Fn(&str, &str) + Send + Sync>,
        is_hidden: Box<dyn Fn() -> bool + Send + Sync>,
    ) -> Arc<Self> {
        Arc::new(Self {
            emit,
            is_hidden,
            state: Mutex::new(AgentOutputBatchState {
                lines: Vec::new(),
                first_stream: None,
                has_mixed_streams: false,
                flush_deadline: None,
                flush_immediately: false,
                worker_started: false,
                shutdown: false,
            }),
            cv: Condvar::new(),
            emit_lock: Mutex::new(()),
            #[cfg(test)]
            worker_spawn_count: std::sync::atomic::AtomicUsize::new(0),
        })
    }

    fn drain_locked(state: &mut AgentOutputBatchState) -> Option<(String, String)> {
        if state.lines.is_empty() {
            state.flush_deadline = None;
            state.flush_immediately = false;
            return None;
        }
        let merged_line = state.lines.join("\n");
        state.lines.clear();
        let stream = if state.has_mixed_streams {
            "mixed".to_string()
        } else {
            state
                .first_stream
                .take()
                .unwrap_or_else(|| "stdout".to_string())
        };
        state.has_mixed_streams = false;
        state.flush_deadline = None;
        state.flush_immediately = false;
        Some((stream, merged_line))
    }

    fn enqueue(self: &Arc<Self>, stream: &str, line: &str) {
        let critical = is_critical_agent_output_line(line);
        let window = if critical {
            Duration::ZERO
        } else if (self.is_hidden)() {
            AGENT_OUTPUT_HIDDEN_BATCH_WINDOW
        } else {
            AGENT_OUTPUT_VISIBLE_BATCH_WINDOW
        };

        let should_spawn = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            state.lines.push(line.to_string());
            match state.first_stream.as_ref() {
                None => state.first_stream = Some(stream.to_string()),
                Some(existing) if existing != stream => state.has_mixed_streams = true,
                _ => {}
            }
            if critical {
                state.flush_immediately = true;
                state.flush_deadline = None;
            } else if !state.flush_immediately {
                let candidate = Instant::now() + window;
                state.flush_deadline = Some(match state.flush_deadline {
                    Some(existing) if existing <= candidate => existing,
                    _ => candidate,
                });
            }

            if state.worker_started || state.shutdown {
                false
            } else {
                state.worker_started = true;
                true
            }
        };

        if should_spawn {
            #[cfg(test)]
            self.worker_spawn_count
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let core = Arc::clone(self);
            if let Err(err) = thread::Builder::new()
                .name("mxu-agent-output".into())
                .spawn(move || core.worker_loop())
            {
                warn!("[agent_output] Failed to spawn persistent flusher thread: {err}");
                {
                    let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
                    state.worker_started = false;
                }
                self.flush();
            }
        } else {
            self.cv.notify_one();
        }
    }

    fn worker_loop(self: Arc<Self>) {
        loop {
            {
                let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
                loop {
                    if state.lines.is_empty() {
                        if state.shutdown {
                            return;
                        }
                        state = self.cv.wait(state).unwrap_or_else(|e| e.into_inner());
                        continue;
                    }
                    if state.shutdown || state.flush_immediately {
                        break;
                    }
                    match state.flush_deadline {
                        Some(deadline) => {
                            let now = Instant::now();
                            if deadline > now {
                                let (guard, _) = self
                                    .cv
                                    .wait_timeout(state, deadline.duration_since(now))
                                    .unwrap_or_else(|e| e.into_inner());
                                state = guard;
                            } else {
                                break;
                            }
                        }
                        None => break,
                    }
                }
            }

            let _emit_guard = self.emit_lock.lock().unwrap_or_else(|e| e.into_inner());
            let payload = {
                let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
                if state.lines.is_empty() {
                    state.flush_deadline = None;
                    state.flush_immediately = false;
                    None
                } else if state.shutdown
                    || state.flush_immediately
                    || state
                        .flush_deadline
                        .map_or(true, |deadline| Instant::now() >= deadline)
                {
                    Self::drain_locked(&mut state)
                } else {
                    None
                }
            };
            if let Some((stream, merged_line)) = payload {
                (self.emit)(&stream, &merged_line);
            }
        }
    }

    fn flush(&self) {
        let _emit_guard = self.emit_lock.lock().unwrap_or_else(|e| e.into_inner());
        let payload = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            Self::drain_locked(&mut state)
        };
        if let Some((stream, merged_line)) = payload {
            (self.emit)(&stream, &merged_line);
        }
    }

    fn shutdown(&self) {
        {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            state.shutdown = true;
        }
        self.cv.notify_all();
    }
}

pub(crate) struct AgentOutputBatcher {
    app: tauri::AppHandle,
    instance_id: String,
    core: Arc<AgentOutputBatcherCore>,
}

impl AgentOutputBatcher {
    pub(crate) fn new(app: tauri::AppHandle, instance_id: String) -> Arc<Self> {
        let emit_app = app.clone();
        let emit_instance_id = instance_id.clone();
        let core = AgentOutputBatcherCore::new(
            Box::new(move |stream, merged_line| {
                emit_agent_output(&emit_app, &emit_instance_id, stream, merged_line);
            }),
            Box::new(super::utils::is_desktop_main_window_hidden_to_tray),
        );
        Arc::new(Self {
            app,
            instance_id,
            core,
        })
    }

    pub(crate) fn enqueue(self: &Arc<Self>, stream: &str, line: &str) {
        self.core.enqueue(stream, line);
    }

    /// 立即发送已排队的输出，用于进程结束时保证输出先于后续日志到达前端
    pub(crate) fn flush(&self) {
        self.core.flush();
    }
}

impl Drop for AgentOutputBatcher {
    fn drop(&mut self) {
        self.core.shutdown();
    }
}

/// 子进程输出日志文件（延迟创建：仅在有实际输出时才打开文件）
pub(crate) struct ChildOutputLog {
    path: PathBuf,
    file: Mutex<Option<std::fs::File>>,
}

impl ChildOutputLog {
    pub(crate) fn new(file_name: &str) -> Arc<Self> {
        Arc::new(Self {
            path: get_logs_dir().join(file_name),
            file: Mutex::new(None),
        })
    }

    fn write_line(&self, stream: &str, line: &str) {
        if let Ok(mut guard) = self.file.lock() {
            if guard.is_none() {
                *guard = OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&self.path)
                    .ok();
            }
            if let Some(file) = guard.as_mut() {
                let timestamp = Local::now().format("%Y-%m-%d %H:%M:%S");
                let _ = writeln!(file, "{} [{}] {}", timestamp, stream, line);
            }
        }
    }
}

/// 在单独线程中按行读取子进程输出：写入日志文件、记录日志并发送到前端日志面板。
/// Agent 与 pretask 共用。
pub(crate) fn spawn_child_output_reader<R: Read + Send + 'static>(
    source: R,
    stream: &'static str,
    log_tag: String,
    log_file: Arc<ChildOutputLog>,
    batcher: Arc<AgentOutputBatcher>,
) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let mut reader = BufReader::new(source);
        let mut buffer = Vec::new();
        let mut fgaa_run = crate::fgaa_output::FgaaOutputRun::default();
        loop {
            buffer.clear();
            match reader.read_until(b'\n', &mut buffer) {
                Ok(0) => break,
                Ok(_) => {
                    let line = String::from_utf8_lossy(&buffer);
                    let clean_line = super::log_secrets::redact(line.trim_end());
                    let clean_line = clean_line.as_str();
                    if stream == "stdout" {
                        fgaa_run.observe_for_instance_with_app(
                            &batcher.instance_id,
                            clean_line,
                            Some(&batcher.app),
                        );
                    }
                    log_file.write_line(stream, clean_line);
                    if stream == "stderr" {
                        warn!(target: "agent", "[{}][{}] {}", log_tag, stream, clean_line);
                    } else {
                        info!(target: "agent", "[{}][{}] {}", log_tag, stream, clean_line);
                    }
                    batcher.enqueue(stream, clean_line);
                }
                Err(_) => break,
            }
        }
        if let Some(payload) = fgaa_run.closed_payload() {
            // Drain final task events before reporting EOF/read failure. A completed
            // run remains completed; only an unfinished run loses its transport.
            batcher.flush();
            emit_agent_output(
                &batcher.app,
                &batcher.instance_id,
                "fgaa-output-closed",
                &payload,
            );
            if let Some(task_id) = fgaa_run.unfinished_task_id() {
                if let Some(state) = batcher.app.try_state::<Arc<MaaState>>() {
                    super::utils::stop_fgaa_queue(&state, &batcher.app, &batcher.instance_id, task_id);
                }
            }
        }
    })
}

/// 发送 Agent 输出事件（Tauri WebView + WebSocket 浏览器客户端）
pub(crate) fn emit_agent_output(app: &tauri::AppHandle, instance_id: &str, stream: &str, line: &str) {
    let target_app = super::utils::active_app_handle(app);
    let clean_line = strip_ansi_escapes(line);

    // 广播到所有 WebSocket 客户端
    if let Some(ws) = target_app.try_state::<Arc<crate::ws_broadcast::WsBroadcast>>() {
        ws.send(crate::ws_broadcast::WsEvent::AgentOutput {
            instance_id: instance_id.to_string(),
            stream: stream.to_string(),
            line: clean_line.clone(),
        });
    }

    // 发送到 Tauri WebView（Android 回收/销毁态静默跳过）
    let event = AgentOutputEvent {
        instance_id: instance_id.to_string(),
        stream: stream.to_string(),
        line: clean_line,
    };
    if let Err(e) = super::utils::emit_to_webview_if_ready(&target_app, "maa-agent-output", event) {
        if super::utils::is_webview_emit_ready() {
            log::error!("[agent_output] Failed to emit event: {}", e);
        } else {
            log::debug!(
                "[agent_output] Suppressed event emit while WebView detached: {}",
                e
            );
        }
    }
}

/// 移除 ANSI 转义序列
static ANSI_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07?").unwrap());

fn strip_ansi_escapes(s: &str) -> String {
    ANSI_RE.replace_all(s, "").into_owned()
}

/// 判断给定 child_exec 是否是“裸命令名”（仅包含单个普通组件且不含路径分隔符）。
///
/// 例如 `python` / `node` / `git` 返回 true，`./agent.py` / `subdir/tool` 返回 false。
fn is_bare_command(child_exec: &str, path: &Path) -> bool {
    // `python/`、`python\` 这类带分隔符输入应视为路径而非裸命令。
    if child_exec.contains('/') || child_exec.contains('\\') {
        return false;
    }

    let mut components = path.components();
    matches!(components.next(), Some(Component::Normal(_))) && components.next().is_none()
}

/// child_exec 的解析类别。
enum ChildExecKind {
    Empty,
    BareCommand,
    RelativePath,
    AbsoluteOrPrefixedPath,
}

/// 对 child_exec 做一次统一分类，供后续路径解析逻辑复用。
fn classify_child_exec(child_exec: &str) -> ChildExecKind {
    if child_exec.is_empty() {
        return ChildExecKind::Empty;
    }

    let path = Path::new(child_exec);
    let first = path.components().next();

    if is_bare_command(child_exec, path) {
        return ChildExecKind::BareCommand;
    }

    // 根目录路径（如 /usr/bin/python 或 \Windows\System32）不拼接 cwd。
    if matches!(first, Some(Component::RootDir)) {
        return ChildExecKind::AbsoluteOrPrefixedPath;
    }

    // Windows 盘符前缀（如 C:python.exe / C:\Python\python.exe）不拼接 cwd
    if matches!(first, Some(Component::Prefix(_))) {
        return ChildExecKind::AbsoluteOrPrefixedPath;
    }

    // 其余都视作相对路径（如 ./x、../x、subdir/x）。
    ChildExecKind::RelativePath
}

/// 解析 agent 可执行入口路径：
/// - 空字符串 child_exec -> 原样返回（不拼接 cwd、不做规范化）
/// - 裸命令名（如 `python` / `node`）-> 原样返回，由系统 PATH 解析
/// - 相对路径型 child_exec -> 先基于 cwd 拼接，再通过 `normalize_path` 规范化
/// - 绝对路径 / 带盘符前缀路径 -> 不拼接 cwd，但会通过 `normalize_path` 规范化
///
/// 供 Agent 启动与 pretask 执行共用，确保相对入口的解析行为一致：Windows 下相对
/// 可执行路径会相对“父进程当前目录”而非子进程 `current_dir` 解析，因此必须在拼好
/// 绝对路径后再交给 `Command`，否则会出现“系统找不到指定的路径 (os error 3)”。
pub(crate) fn resolve_child_exec_path(child_exec: &str, cwd: &str) -> PathBuf {
    match classify_child_exec(child_exec) {
        // 空字符串由上层提前校验；这里保守返回原值，避免误拼 cwd。
        ChildExecKind::Empty => PathBuf::from(child_exec),
        // 裸命令名（例如 python / node）直接走 PATH，不做路径规范化。
        ChildExecKind::BareCommand => PathBuf::from(child_exec),
        ChildExecKind::RelativePath => {
            let joined = Path::new(cwd).join(child_exec);
            normalize_path(&joined.to_string_lossy())
        }
        ChildExecKind::AbsoluteOrPrefixedPath => normalize_path(child_exec),
    }
}

/// Windows Application Control policy rejection (Smart App Control).
///
/// `CreateProcess` returns this when an executable is blocked as untrusted.
/// Typical message: "An Application Control policy has blocked this file."
#[cfg(windows)]
const WINDOWS_ERROR_APPLICATION_CONTROL_BLOCKED: i32 = 4551;

fn agent_spawn_hint_tag(error: &std::io::Error) -> Option<&'static str> {
    if error.kind() == std::io::ErrorKind::NotFound {
        return Some(" [[hint:spawn_file_not_found]]");
    }
    #[cfg(windows)]
    if error.raw_os_error() == Some(WINDOWS_ERROR_APPLICATION_CONTROL_BLOCKED) {
        return Some(" [[hint:spawn_app_control]]");
    }
    None
}

/// Agent stdout 关闭后，判断它是不是在运行中意外退出
fn spawn_agent_exit_watcher(
    app: tauri::AppHandle,
    instance_id: String,
    agent_index: usize,
    pid: u32,
    stdout_reader: thread::JoinHandle<()>,
    output_batcher: Arc<AgentOutputBatcher>,
) {
    thread::spawn(move || {
        let _ = stdout_reader.join();
        // stdout 关闭到进程退出码可读之间可能有短暂间隔
        for _ in 0..20 {
            match check_unexpected_agent_exit(&app, &instance_id, pid) {
                None => return,
                Some(None) => thread::sleep(Duration::from_millis(100)),
                Some(Some(status)) => {
                    error!(
                        "[agent#{}] Agent process exited unexpectedly: {}",
                        agent_index, status
                    );
                    // 先送出 Agent 最后的输出（如崩溃转储路径），再报错
                    output_batcher.flush();
                    let details = serde_json::json!({
                        "agent_index": agent_index,
                        "exit_status": status,
                    });
                    crate::avatar_vision_ota::unpin_run(&format!("agent:{instance_id}"));
                    if let Ok(nav_root) = crate::navigation_packs::nav_root_dir() {
                        let _ = crate::navigation_packs::leases::release_lease(
                            &nav_root,
                            &format!("agent-{instance_id}"),
                        );
                    }
                    emit_callback_event(
                        &app,
                        &instance_id,
                        "MXU.Agent.Exited".to_string(),
                        details.to_string(),
                    );
                    let state = app.state::<Arc<MaaState>>();
                    match super::maa_core::stop_task_impl(&app, &state, &instance_id) {
                        Ok(()) => {
                            super::utils::emit_state_changed(&app, &instance_id, "task-stopped")
                        }
                        Err(e) => warn!("[agent#{}] Failed to stop tasks: {}", agent_index, e),
                    }
                    return;
                }
            }
        }
        warn!(
            "[agent#{}] stdout closed but process is still running",
            agent_index
        );
    });
}

/// 返回 None 表示该 Agent 不在实例的 agent_children 中（已被 MXU 停止回收，或尚未登记），不报错；
/// Some(None) 表示进程尚未退出，Some(Some(status)) 表示意外退出。
fn check_unexpected_agent_exit(
    app: &tauri::AppHandle,
    instance_id: &str,
    pid: u32,
) -> Option<Option<String>> {
    let state = app.state::<Arc<MaaState>>();
    let mut instances = state.instances.lock().ok()?;
    let instance = instances.get_mut(instance_id)?;
    let pos = instance
        .agent_children
        .iter()
        .position(|child| child.id() == pid)?;
    let status = match instance.agent_children[pos].try_wait() {
        Ok(Some(status)) => status,
        Ok(None) => return Some(None),
        Err(e) => {
            warn!("Failed to query agent process {}: {}", pid, e);
            return None;
        }
    };
    // 卡在 Agent 调用里的任务会无限等待回包，改为立即超时才能停下来
    if let Some(client) = instance.agent_clients.get(pos) {
        let _ = client.set_timeout(0);
    }
    Some(Some(status.to_string()))
}

/// 启动单个 Agent 子进程并完成连接
async fn start_single_agent(
    app: tauri::AppHandle,
    agent: AgentConfig,
    agent_index: usize,
    instance_id: String,
    cwd: String,
    tcp_compat_mode: bool,
    resource: Resource,
    controller: Controller,
    tasker: Tasker,
    pi_envs: Arc<HashMap<String, String>>,
) -> Result<(AgentClient, std::process::Child), String> {
    info!(
        "[agent#{}] Starting agent: {}",
        agent_index, agent.child_exec
    );

    // 将整个启动过程移入 spawn_blocking，避免阻塞 async runtime 线程
    tauri::async_runtime::spawn_blocking(move || {
        let mut client = if tcp_compat_mode && agent.identifier.is_none() {
            debug!("[agent#{}] Creating TCP agent client...", agent_index);
            AgentClient::create_tcp(0).or_else(|e| {
                warn!(
                    "[agent#{}] TCP compat mode requested but failed: {}, falling back to default (IPC)",
                    agent_index, e
                );
                AgentClient::new(None)
            }).map_err(|e| e.to_string())?
        } else {
            debug!("[agent#{}] Creating default agent client...", agent_index);
            AgentClient::new(agent.identifier.as_deref()).map_err(|e| e.to_string())?
        };

        if let Err(e) = client.bind(resource.clone()) {
            warn!("[agent#{}] Failed to bind resource: {}", agent_index, e);
            return Err(e.to_string());
        }

        let socket_id = client
            .identifier()
            .ok_or_else(|| format!("Failed to get identifier for agent #{}", agent_index))?;
        info!("[agent#{}] Agent socket_id: {}", agent_index, socket_id);

        // 启动子进程
        let mut args = agent.child_args.clone().unwrap_or_default();
        inject_fga_agent_jvm_flags(&mut args);
        // Slim Windows distribution: rewrite `--mxu ./maafw` when the legacy sibling folder is absent
        // so the JVM Agent loads MaaFramework.dll & MaaAgentServer.dll from the verified component dir.
        if let Some(mxu_idx) = args.iter().position(|a| a == "--mxu") {
            if let Some(dir_arg) = args.get_mut(mxu_idx + 1) {
                let candidate = Path::new(&cwd).join(dir_arg.as_str());
                let has_legacy_maa = candidate.join("MaaFramework.dll").is_file()
                    || candidate.join("libMaaFramework.so").is_file()
                    || candidate.join("libMaaFramework.dylib").is_file();
                if !has_legacy_maa {
                    if let Some(component_maa) = crate::automation_component::resolve_active_maafw_dir() {
                        info!(
                            "[agent#{}] Redirecting --mxu from {} to verified component dir {}",
                            agent_index,
                            dir_arg,
                            component_maa.display()
                        );
                        *dir_arg = component_maa.to_string_lossy().to_string();
                    }
                }
            }
        }
        args.push(socket_id.clone());

        let child_exec = agent.child_exec.trim();
        if child_exec.is_empty() {
            return Err(format!(
                "Failed to spawn agent #{}: child_exec is empty",
                agent_index
            ));
        }

        let exec_path = resolve_child_exec_path(child_exec, &cwd);

        info!(
            "[agent#{}] Spawning process: {:?} in {}",
            agent_index, exec_path, cwd
        );

        #[cfg(windows)]
        let mut cmd = {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            let mut c = Command::new(&exec_path);
            c.creation_flags(CREATE_NO_WINDOW);
            c
        };

        #[cfg(not(windows))]
        let mut cmd = Command::new(&exec_path);

        cmd.args(&args)
            .current_dir(&cwd)
            .env("PYTHONIOENCODING", "utf-8")
            .env("PYTHONUTF8", "1")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if args.iter().any(|arg| arg == "io.github.fgaa.host.FgaAgentMainKt") {
            cmd.stdin(Stdio::piped());
        }

        // Phase 2 Avatar Vision v2 path handoff (host-trusted env vars, separate from PI_* user envs).
        let bundled_resource_candidate = {
            let cwd_res = Path::new(&cwd).join("resource");
            if cwd_res.join("model").join("avatar").is_dir() {
                Some(cwd_res)
            } else {
                super::utils::get_exe_directory()
                    .ok()
                    .map(|d| d.join("resource"))
            }
        };
        let bundled_avatar_dir = crate::avatar_vision_ota::resolve_bundled_avatar_vision_dir(
            bundled_resource_candidate.as_deref(),
        );
        let effective_avatar_dir = super::utils::get_app_data_dir()
            .ok()
            .and_then(|data_dir| {
                crate::avatar_vision_ota::resolve_effective_avatar_vision_dir(
                    &data_dir,
                    bundled_resource_candidate.as_deref(),
                )
            })
            .or_else(|| bundled_avatar_dir.clone());
        if let Some(ref effective_dir) = effective_avatar_dir {
            info!(
                "[agent#{}] Injecting FGAA_AVATAR_VISION_DIR={}",
                agent_index,
                effective_dir.display()
            );
            cmd.env("FGAA_AVATAR_VISION_DIR", effective_dir);
        }
        if let Some(ref bundled_dir) = bundled_avatar_dir {
            cmd.env("FGAA_AVATAR_VISION_BUNDLED_DIR", bundled_dir);
        }

        // Phase 4 P4-6c Unified Navigation Storage Root handoff (alongside FGAA_AVATAR_VISION_DIR).
        if let Ok(app_data_dir) = super::utils::get_app_data_dir() {
            let nav_ota_dir = crate::navigation_packs::resolve_ota_dir_with_migration(&app_data_dir);
            let nav_root = crate::navigation_packs::nav_root_from_app_data(&app_data_dir);
            info!(
                "[agent#{}] Injecting FGAA_NAVIGATION_ROOT={}",
                agent_index,
                nav_root.display()
            );
            cmd.env("FGAA_NAVIGATION_ROOT", &nav_root);
            cmd.env("FGAA_NAVIGATION_OTA_DIR", &nav_ota_dir);
        }

        // PI v2.5.0: 仅允许注入 PI_* 环境变量，避免覆盖宿主进程关键环境。
        let mut injected_count = 0usize;
        for (key, value) in pi_envs.iter() {
            if !key.starts_with("PI_") {
                warn!(
                    "[agent#{}] Skipping non-PI_ env key from pi_envs: {}",
                    agent_index, key
                );
                continue;
            }

            cmd.env(key, value);
            injected_count += 1;
        }
        if injected_count > 0 {
            info!(
                "[agent#{}] Injected {} PI_* env vars (requested: {})",
                agent_index,
                injected_count,
                pi_envs.len()
            );
        } else if !pi_envs.is_empty() {
            warn!(
                "[agent#{}] No PI_* env vars were injected ({} entries provided)",
                agent_index,
                pi_envs.len()
            );
        }

        let mut child = cmd.spawn().map_err(|e| {
            let mut msg = format!(
                "Failed to spawn agent #{}: {} (path: {:?})",
                agent_index, e, exec_path
            );
            if let Some(tag) = agent_spawn_hint_tag(&e) {
                msg.push_str(tag);
            }
            msg
        })?;

        // agent 日志文件路径（延迟创建：仅在有实际输出时才打开文件）
        let pid = child.id();
        let log_file = ChildOutputLog::new(&format!("mxu-agent-{}-{}.log", agent_index, pid));
        let output_batcher = AgentOutputBatcher::new(app.clone(), instance_id.clone());

        if let Some(stdout) = child.stdout.take() {
            let stdout_reader = spawn_child_output_reader(
                stdout,
                "stdout",
                format!("agent#{}", agent_index),
                log_file.clone(),
                output_batcher.clone(),
            );
            spawn_agent_exit_watcher(
                app.clone(),
                instance_id.clone(),
                agent_index,
                pid,
                stdout_reader,
                output_batcher.clone(),
            );
        }
        if let Some(stderr) = child.stderr.take() {
            spawn_child_output_reader(
                stderr,
                "stderr",
                format!("agent#{}", agent_index),
                log_file.clone(),
                output_batcher.clone(),
            );
        }

        // Agent 连接沿用无限等待，不从 PI 读取额外的超时字段。
        if let Err(e) = client.set_timeout(-1) {
            warn!("Failed to set timeout for agent #{}: {}", agent_index, e);
        }

        info!("[agent#{}] Connecting to agent...", agent_index);

        if let Err(e) = client.connect() {
             error!("[agent#{}] Connection failed: {}", agent_index, e);
             let _ = child.kill();
             let _ = child.wait();
             return Err(e.to_string());
        }

        info!("[agent#{}] Connected successfully!", agent_index);

        // 注册 Agent sink
        if let Err(e) = client.register_sinks(resource, controller, tasker) {
            error!("[agent#{}] Failed to register sinks: {}", agent_index, e);
            let _ = child.kill();
            let _ = child.wait();
            return Err(e.to_string());
        }

        Ok((client, child))
    }).await.map_err(|e| e.to_string())?
}

/// 启动任务的核心实现（Tauri invoke 和 HTTP handler 共享）
pub async fn start_tasks_impl(
    app: tauri::AppHandle,
    maa_state: &Arc<MaaState>,
    instance_id: String,
    tasks: Vec<TaskConfig>,
    agent_configs: Option<Vec<AgentConfig>>,
    cwd: String,
    tcp_compat_mode: bool,
    pi_envs: Option<HashMap<String, String>>,
    reset_state: bool,
    controller_info: Option<ControllerInfo>,
    startup_run: bool,
) -> Result<Vec<i64>, String> {
    info!("start_tasks_impl called");

    // 和手动提权串行化，按实际提交到 Tasker 的结果记录本次启动任务。
    let startup_tasks = if startup_run {
        let state = maa_state.startup_tasks.lock().await;
        if *state == StartupTasks::Restarting {
            return Err("TASKER_STOPPING".into());
        }
        Some(state)
    } else {
        None
    };

    // 上一轮的完成通知与 Agent 注销可能仍在进行；不要让旧注销晚于新注册。
    let completion = {
        let instances = maa_state.instances.lock().map_err(|e| e.to_string())?;
        Arc::clone(
            &instances
                .get(&instance_id)
                .ok_or("Instance not found")?
                .run_completion,
        )
    };
    let start_completion = Arc::clone(&completion);
    let start_state = Arc::clone(maa_state);
    let start_app = app.clone();
    let start_instance_id = instance_id.clone();
    #[cfg(target_os = "android")]
    {
        if let Err(error) = crate::fgaa_android_host::maybe_rebind_rotated_android_native(
            &app,
            maa_state,
            &instance_id,
        )
        .await
        {
            debug!(
                "[start_tasks] Android rotated native capture rebind deferred for {}: {}",
                instance_id, error
            );
        }
    }
    let _start_permit = tauri::async_runtime::spawn_blocking(move || {
        super::utils::acquire_task_start(
            &start_state,
            &start_app,
            &start_instance_id,
            &start_completion,
            reset_state,
        )
    })
    .await
    .map_err(|e| e.to_string())??;

    info!("instance_id: {}", instance_id);
    info!("task count: {}", tasks.len());
    info!(
        "agent count: {}",
        agent_configs.as_ref().map_or(0, Vec::len)
    );
    info!("cwd: {}, tcp_compat_mode: {}", cwd, tcp_compat_mode);

    let needs_resource_prewarm = {
        let instances = maa_state.instances.lock().map_err(|e| e.to_string())?;
        instances
            .get(&instance_id)
            .is_some_and(|inst| inst.resource.as_ref().is_none_or(|r| !r.loaded()))
    };
    if needs_resource_prewarm {
        let prewarm_app = app.clone();
        let prewarm_state = Arc::clone(maa_state);
        let prewarm_instance = instance_id.clone();
        tauri::async_runtime::spawn_blocking(move || {
            auto_prewarm_resource_for_instance(&prewarm_app, &prewarm_state, &prewarm_instance, None)
        })
        .await
        .map_err(|e| e.to_string())??;
    }

    let (resource, controller, tasker) = {
        debug!("[start_tasks] Acquiring instances lock...");
        let mut instances = maa_state.instances.lock().map_err(|e| e.to_string())?;
        debug!("[start_tasks] Instances lock acquired");
        let instance = instances.get_mut(&instance_id).ok_or("INSTANCE_REPLACED")?;
        if !Arc::ptr_eq(&instance.run_completion, &completion) {
            return Err("INSTANCE_REPLACED".to_string());
        }
        debug!("[start_tasks] Instance found: {}", instance_id);

        let res = instance
            .resource
            .as_ref()
            .ok_or("Resource not loaded")?
            .clone();
        debug!("[start_tasks] Resource acquired");

        let ctrl = instance
            .controller
            .as_ref()
            .ok_or("Controller not connected")?
            .clone();
        debug!("[start_tasks] Controller acquired");

        // 创建或获取 tasker（若已有 tasker 但未初始化则自动丢弃并重建）
        let needs_new_tasker = match instance.tasker.as_ref() {
            None => true,
            Some(t) => !t.inited(),
        };
        if needs_new_tasker {
            if instance.tasker.is_some() {
                instance.ensure_tasker_idle()?;
                warn!("[start_tasks] Existing tasker is not initialized, discarding and rebuilding...");
                instance.tasker = None;
                instance.needs_cache_clear = false;
            }

            debug!("[start_tasks] Creating new tasker...");
            let t = Tasker::new().map_err(|e| e.to_string())?;
            debug!("[start_tasks] Tasker created");

            // 添加回调 Sink，用于接收任务状态通知并更新后端 TaskRunState
            debug!("[start_tasks] Adding tasker sink...");
            let app_handle = app.clone();
            let maa_state_for_sink = Arc::clone(maa_state);
            let inst_id_for_sink = instance_id.clone();
            let lifetime = instance.callback_lifetime.clone();
            t.add_sink(move |msg, detail| {
                dispatch_task_callback(
                    &maa_state_for_sink,
                    &app_handle,
                    &inst_id_for_sink,
                    &lifetime,
                    msg,
                    detail,
                );
            })
            .map_err(|e| e.to_string())?;
            debug!("[start_tasks] Tasker sink added");

            // 添加 Context Sink，用于接收 Node 级别的通知（包含 focus 消息）
            debug!("[start_tasks] Adding tasker context sink...");
            let app_handle = app.clone();
            let inst_id_for_ctx_sink = instance_id.clone();
            let lifetime = instance.callback_lifetime.clone();
            t.add_context_sink(move |msg, detail| {
                if !lifetime.is_active() {
                    return;
                }
                // 遥测：把失败节点挂到任务 Span 下，形成失败链路
                super::telemetry::on_node_event(&inst_id_for_ctx_sink, msg, detail);
                super::focus::emit_context(
                    &app_handle,
                    &inst_id_for_ctx_sink,
                    msg,
                    detail,
                    &lifetime,
                );
            })
            .map_err(|e| e.to_string())?;
            debug!("[start_tasks] Tasker context sink added");

            debug!("[start_tasks] Binding resource and controller...");
            t.bind(&res, &ctrl).map_err(|e| e.to_string())?;
            debug!("[start_tasks] Resource and controller bound");

            instance.tasker = Some(t);
            debug!("[start_tasks] Tasker created and stored");
        } else {
            debug!("[start_tasks] Using existing initialized tasker");
        }

        let t = instance.tasker.as_ref().unwrap().clone();
        (res, ctrl, t)
    };
    debug!("[start_tasks] Resource, controller and tasker acquired, proceeding...");

    // 检查 Tasker 初始化状态
    if !tasker.inited() {
        error!("[start_tasks] Tasker not properly initialized");
        return Err("Tasker not properly initialized".to_string());
    }

    // 启动所有 Agent（如果配置了）
    debug!("[start_tasks] Checking agent configs...");
    if let Some(configs) = agent_configs {
        if configs.is_empty() {
            debug!("[start_tasks] Agent configs list is empty, skipping agent setup");
        } else {
            info!("[start_tasks] Starting {} agent(s)...", configs.len());

            // PI v2.11.0: 使用后端实际数据目录，不随资源目录或客户端传值变化。
            let data_dir = super::utils::resolve_user_data_dir()?;
            let mut pi_envs = pi_envs.unwrap_or_default();
            pi_envs.insert(
                "PI_USER_DATA_DIR".to_string(),
                data_dir.to_string_lossy().to_string(),
            );
            let pi_envs = Arc::new(pi_envs);

            // Pin the active Avatar Vision OTA version and acquire a disk lease for the active
            // Navigation catalog/packs for the lifetime of this desktop agent run.
            let avatar_pin_key = format!("agent:{instance_id}");
            let nav_lease_run_id = format!("agent-{instance_id}");
            if let Ok(app_data_dir) = super::utils::get_app_data_dir() {
                let _ = crate::avatar_vision_ota::pin_run(
                    &crate::avatar_vision_ota::avatar_vision_root(&app_data_dir),
                    &avatar_pin_key,
                );
                let _ = crate::navigation_packs::resolve_ota_dir_with_migration(&app_data_dir);
                let nav_root = crate::navigation_packs::nav_root_from_app_data(&app_data_dir);
                let _ = crate::navigation_packs::leases::acquire_lease(
                    &nav_root,
                    &nav_lease_run_id,
                    None,
                );
            }

            // 用于收集所有成功启动的 agent，失败时需要回滚清理
            let mut new_clients = Vec::new();
            let mut new_children = Vec::new();

            for (idx, config) in configs.iter().enumerate() {
                let res_clone = resource.clone();
                let ctrl_clone = controller.clone();
                let tasker_clone = tasker.clone();
                let app_handle = app.clone();
                let inst_id = instance_id.clone();
                let cwd_clone = cwd.clone();
                let pi_envs_clone = Arc::clone(&pi_envs);

                match start_single_agent(
                    app_handle,
                    config.clone(),
                    idx,
                    inst_id,
                    cwd_clone,
                    tcp_compat_mode,
                    res_clone,
                    ctrl_clone,
                    tasker_clone,
                    pi_envs_clone,
                )
                .await
                {
                    Ok((client, child)) => {
                        new_clients.push(client);
                        new_children.push(child);
                    }
                    Err(e) => {
                        error!(
                            "[start_tasks] Agent #{} failed to start: {}, cleaning up previously started agents...",
                            idx, e
                        );

                        // 回滚：清理已启动的 agent
                        for client in &new_clients {
                            let _ = client.disconnect();
                        }
                        for mut child in new_children {
                            let _ = child.kill();
                            let _ = child.wait();
                        }
                        crate::avatar_vision_ota::unpin_run(&avatar_pin_key);
                        if let Ok(nav_root) = crate::navigation_packs::nav_root_dir() {
                            let _ = crate::navigation_packs::leases::release_lease(
                                &nav_root,
                                &nav_lease_run_id,
                            );
                        }
                        return Err(format!("Agent start failed: {}", e));
                    }
                }
            }

            // A destroyed/recreated ID must not receive the old instance's Agents.
            let attached = {
                let mut instances = maa_state.instances.lock().map_err(|e| e.to_string())?;
                if let Some(instance) = instances
                    .get_mut(&instance_id)
                    .filter(|instance| Arc::ptr_eq(&instance.run_completion, &completion))
                {
                    #[cfg(not(target_os = "android"))]
                    register_fga_control_stdins(&instance_id, &mut new_children);
                    instance.agent_clients.append(&mut new_clients);
                    instance.agent_children.append(&mut new_children);
                    true
                } else {
                    false
                }
            };
            if !attached {
                stop_agent_resources(new_clients, new_children);
                crate::avatar_vision_ota::unpin_run(&avatar_pin_key);
                if let Ok(nav_root) = crate::navigation_packs::nav_root_dir() {
                    let _ = crate::navigation_packs::leases::release_lease(
                        &nav_root,
                        &nav_lease_run_id,
                    );
                }
                return Err("INSTANCE_REPLACED".to_string());
            }

            info!(
                "[start_tasks] All {} agent(s) started successfully",
                configs.len()
            );

            info!("[start_tasks] Tasks started with agent(s)");
        }
    } else {
        debug!("[start_tasks] No agent configs, skipping agent setup");
    };

    // 遥测：整批运行开始（仅首批；追加批次沿用已有 Transaction）
    // 必须在 post_task 之前，否则首个任务的开始回调会早于 Transaction 创建、丢掉它的 Span
    if reset_state {
        let task_names: Vec<String> = tasks
            .iter()
            .map(|task| task.task_name.clone().unwrap_or_else(|| task.entry.clone()))
            .collect();
        super::telemetry::on_run_start(&instance_id, &task_names, controller_info.as_ref());
    }

    debug!("[start_tasks] Submitting {} tasks...", tasks.len());
    // (maa_task_id, selected_task_id) 配对列表，用于后续初始化 TaskRunState
    let mut task_id_pairs: Vec<(i64, Option<String>)> = Vec::new();
    // 持锁提交，确保任务开始回调不会早于遥测元数据登记
    let mut telemetry_posting = super::telemetry::begin_posting(&instance_id);
    let task_ids_ret;
    let completion_to_schedule;
    let idle_observer;
    {
        // 初始化/追加后端 TaskRunState（单一真相来源）并缓存 task_ids
        debug!(
            "[start_tasks] Updating TaskRunState (reset_state={})...",
            reset_state
        );
        let mut instances = maa_state.instances.lock().map_err(|e| e.to_string())?;
        let instance = instances.get_mut(&instance_id).ok_or("INSTANCE_REPLACED")?;
        if !Arc::ptr_eq(&instance.run_completion, &completion) {
            return Err("INSTANCE_REPLACED".to_string());
        }
        // Stop may arrive while Agent registration is awaiting a child process,
        // even when the previous tasks have already become idle.
        if instance.stop_in_progress || completion.submission_cancelled() {
            return Err("TASKER_STOPPING".to_string());
        }
        // The old queue can lose its final callback while this append awaits
        // Agent registration. Do not resurrect it by posting into an idle Tasker.
        if instance.has_abandoned_queue() {
            completion.cancel_submission();
            let finishing = instance.begin_stop();
            drop(instances);
            drop(telemetry_posting);
            if let Some((tasker, finishing)) = finishing {
                super::utils::schedule_run_completion(
                    maa_state,
                    &app,
                    &instance_id,
                    tasker,
                    finishing,
                );
            }
            return Err("TASKER_STOPPING".into());
        }
        if reset_state {
            // 首批：重置任务运行状态
            instance.task_ids.clear();
            instance.task_results.clear();
            instance.task_entries.clear();
            let state = &mut instance.task_run_state;
            state.statuses.clear();
            state.mappings.clear();
            state.pending_task_ids.clear();
            state.fgaa_cancelled_ids.clear();
            state.user_cancelled_ids.clear();
            state.current_task_index = 0;
        }
        for (idx, task) in tasks.iter().enumerate() {
            debug!("[start_tasks] Preparing task {}: entry={}", idx, task.entry);

            info!(
                "[start_tasks] Calling post_task: entry={}, override_len={}",
                task.entry,
                task.pipeline_override.len()
            );
            match super::maa_core::post_task_id(&tasker, &task.entry, &task.pipeline_override) {
                Ok(task_id) => {
                    info!("[start_tasks] post_task returned task_id: {}", task_id);
                    task_id_pairs.push((task_id, task.selected_task_id.clone()));
                    instance.record_task_submitted(task_id, &task.entry);
                    // 立即登记，保证回调不会先于状态
                    let state = &mut instance.task_run_state;
                    state.pending_task_ids.push(task_id);
                    if let Some(sel_id) = &task.selected_task_id {
                        state.mappings.insert(task_id, sel_id.clone());
                        state.statuses.insert(sel_id.clone(), "pending".to_string());
                    }
                    if let Some(posting) = telemetry_posting.as_mut() {
                        posting.register(
                            task_id,
                            super::telemetry::TaskMeta {
                                // 缺少 interface 任务名时退回 entry，保证 Span 有可读的名字
                                name: task.task_name.clone().unwrap_or_else(|| task.entry.clone()),
                                options: task.options.clone().unwrap_or_default(),
                            },
                        );
                    }
                    debug!(
                        "[start_tasks] Task {} submitted successfully, task_id: {}",
                        idx, task_id
                    );
                }
                Err(error) => {
                    warn!(
                        "[start_tasks] Failed to post task {}: {}",
                        task.entry, error
                    );
                    instance.submission_failed = true;
                    if let Some(selected_id) = &task.selected_task_id {
                        instance
                            .task_run_state
                            .statuses
                            .insert(selected_id.clone(), "failed".to_string());
                    }
                }
            }
        }
        let task_ids: Vec<i64> = task_id_pairs.iter().map(|(id, _)| *id).collect();
        task_ids_ret = task_ids.clone();
        debug!(
            "[start_tasks] All tasks submitted, total: {} task_ids",
            task_ids.len()
        );
        let state = &mut instance.task_run_state;
        state.overall_status = Some("Running".to_string());
        if reset_state {
            instance.task_ids = task_ids;
        } else {
            instance.task_ids.extend(task_ids);
        }
        completion_to_schedule = instance
            .queue_result()
            .and_then(|succeeded| instance.begin_completion(succeeded));
        idle_observer = completion.begin_idle_observer();
        debug!("[start_tasks] TaskRunState updated");
    }
    // 提交完成，释放遥测状态锁（后续有 await，不能继续持有）
    drop(telemetry_posting);
    if let Some(mut state) = startup_tasks {
        if !task_ids_ret.is_empty() {
            *state = StartupTasks::Started;
        }
    }

    // 通知所有客户端：任务已启动，需刷新运行时状态
    super::utils::emit_state_changed(&app, &instance_id, "task-started");
    if let Some((tasker, completion)) = completion_to_schedule {
        super::utils::schedule_run_completion(maa_state, &app, &instance_id, tasker, completion);
    }
    if let Some(generation) = idle_observer {
        super::utils::schedule_idle_observer(maa_state, &app, &instance_id, completion, generation);
    }

    info!(
        "[start_tasks] start_tasks_impl completed successfully, returning {} task_ids",
        task_ids_ret.len()
    );

    Ok(task_ids_ret)
}

/// 启动任务（支持多个 Agent）— Tauri invoke 入口，委托给 start_tasks_impl
#[tauri::command]
pub async fn maa_start_tasks(
    app: tauri::AppHandle,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    tasks: Vec<TaskConfig>,
    agent_configs: Option<Vec<AgentConfig>>,
    cwd: String,
    tcp_compat_mode: bool,
    pi_envs: Option<HashMap<String, String>>,
    reset_state: Option<bool>,
    controller_info: Option<ControllerInfo>,
    startup_run: Option<bool>,
) -> Result<Vec<i64>, String> {
    super::maa_core::ensure_maa_loaded()?;
    start_tasks_impl(
        app,
        &state,
        instance_id,
        tasks,
        agent_configs,
        cwd,
        tcp_compat_mode,
        pi_envs,
        reset_state.unwrap_or(true),
        controller_info,
        startup_run.unwrap_or(false),
    )
    .await
}

/// 停止所有 Agent 的核心实现（Tauri invoke 和 HTTP handler 共享）
pub fn stop_agent_impl(maa_state: &Arc<MaaState>, instance_id: &str) -> Result<(), String> {
    info!("stop_agent_impl called for instance: {}", instance_id);

    let (completion, generation) = {
        let instances = maa_state.instances.lock().map_err(|e| e.to_string())?;
        let instance = instances.get(instance_id).ok_or("INSTANCE_REPLACED")?;
        (
            Arc::clone(&instance.run_completion),
            instance.run_completion.generation(),
        )
    };
    let Some(_stop_permit) = completion.acquire_generation(generation) else {
        return Ok(()); // The observed run already finished; leave newer Agents alone.
    };

    let (clients, children) = {
        let mut instances = maa_state.instances.lock().map_err(|e| e.to_string())?;
        let instance = instances.get_mut(instance_id).ok_or("INSTANCE_REPLACED")?;
        if !Arc::ptr_eq(&instance.run_completion, &completion) {
            return Err("INSTANCE_REPLACED".to_string());
        }

        #[cfg(not(target_os = "android"))]
        clear_fga_control_stdins(instance_id);
        (
            std::mem::take(&mut instance.agent_clients),
            std::mem::take(&mut instance.agent_children),
        )
    };

    stop_agent_resources(clients, children);
    crate::avatar_vision_ota::unpin_run(&format!("agent:{instance_id}"));
    if let Ok(nav_root) = crate::navigation_packs::nav_root_dir() {
        let _ = crate::navigation_packs::leases::release_lease(
            &nav_root,
            &format!("agent-{instance_id}"),
        );
    }
    Ok(())
}

/// 清理已从实例取走的本轮 Agent，避免后台清理误取下一轮的 Agent。
pub(super) fn stop_agent_resources(clients: Vec<AgentClient>, children: Vec<std::process::Child>) {
    if clients.is_empty() && children.is_empty() {
        debug!("[stop_agent] No agents to stop");
        return;
    }

    info!(
        "[stop_agent] Stopping {} agent client(s) and {} child process(es)...",
        clients.len(),
        children.len()
    );

    // 在 disconnect 前启动看门狗，避免 Agent 收尾卡死时永远阻塞完成通知。
    let reaper = thread::spawn(move || {
        let mut children: Vec<_> = children.into_iter().enumerate().collect();
        // One deadline for the whole batch, below the frontend's 8s stop budget.
        let deadline = Instant::now() + Duration::from_secs(5);
        while !children.is_empty() && Instant::now() < deadline {
            children.retain_mut(|(i, child)| match child.try_wait() {
                Ok(Some(_)) => {
                    info!("Background: Agent #{} child process exited", i);
                    false
                }
                Ok(None) => true,
                Err(error) => {
                    warn!("Error waiting for agent #{}: {}", i, error);
                    let _ = child.kill();
                    let _ = child.wait();
                    false
                }
            });
            if !children.is_empty() {
                thread::sleep(Duration::from_millis(100));
            }
        }
        for (i, mut child) in children {
            warn!("Agent process #{} did not exit in time, killing it...", i);
            let _ = child.kill();
            let _ = child.wait();
        }
    });

    // 同步断开所有 client：确保 custom 反注册在返回前完成，
    // 避免旧 agent 的反注册晚于新 agent 的注册，误删新 agent 的同名 custom 条目。
    for client in &clients {
        let _ = client.disconnect();
    }
    drop(clients); // Drop 同步执行 clear_custom_registration()
                   // -q 会在完成通知后退出；先回收本轮子进程，避免退出时丢下后台看门狗。
    if reaper.join().is_err() {
        warn!("Agent child reaper panicked");
    }
}

/// 停止所有 Agent 并断开连接 — Tauri invoke 入口，委托给 stop_agent_impl
#[tauri::command]
pub fn maa_stop_agent(state: State<'_, Arc<MaaState>>, instance_id: String) -> Result<(), String> {
    stop_agent_impl(&state, &instance_id)
}

#[cfg(test)]
mod resource_prewarm_tests {
    use super::resolve_resource_bundle_paths_from_candidates;

    #[test]
    fn resolves_configured_interface_and_fallback_resource_bundle_paths() {
        let root = std::env::temp_dir().join(format!(
            "fgaa-res-prewarm-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let explicit = root.join("explicit_res");
        let bundled = root.join("bundle");
        let bundled_res = bundled.join("resource");
        let custom_pi_res = bundled.join("custom_pack");
        std::fs::create_dir_all(explicit.join("pipeline")).unwrap();
        std::fs::create_dir_all(bundled_res.join("pipeline")).unwrap();
        std::fs::create_dir_all(custom_pi_res.join("pipeline")).unwrap();

        // 1. Explicit resource_dir takes priority.
        let paths = resolve_resource_bundle_paths_from_candidates(
            Some(&explicit),
            None,
            None,
            Some(&bundled),
        )
        .unwrap();
        assert_eq!(paths, vec![explicit.clone()]);

        // 2. ProjectInterface resource[0].path resolved against base/exe dir.
        let pi = serde_json::json!({
            "resource": [{ "name": "Cn", "path": ["./custom_pack", "./resource"] }]
        });
        let paths = resolve_resource_bundle_paths_from_candidates(
            None,
            Some(&pi),
            Some(&bundled),
            None,
        )
        .unwrap();
        assert_eq!(paths, vec![custom_pi_res.clone(), bundled_res.clone()]);

        // 3. Fallback to <exe_dir>/resource when no explicit dir or PI is set.
        let paths = resolve_resource_bundle_paths_from_candidates(
            None,
            None,
            None,
            Some(&bundled),
        )
        .unwrap();
        assert_eq!(paths, vec![bundled_res.clone()]);

        // 4. Error when no valid directory exists.
        let missing = root.join("does-not-exist");
        assert!(resolve_resource_bundle_paths_from_candidates(
            None,
            None,
            None,
            Some(&missing),
        )
        .is_err());

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn injects_bounded_jvm_flags_for_fga_agent_without_duplicating_or_touching_other_agents() {
        let mut args: Vec<String> = vec![
            "-cp".into(),
            "./agent/lib/*".into(),
            "io.github.fgaa.host.FgaAgentMainKt".into(),
            "--mxu".into(),
            "./maafw".into(),
            "./data/fga".into(),
        ];
        super::inject_fga_agent_jvm_flags(&mut args);
        let main_pos = args
            .iter()
            .position(|a| a == "io.github.fgaa.host.FgaAgentMainKt")
            .unwrap();
        assert_eq!(&args[..super::FGA_AGENT_JVM_FLAGS.len()], super::FGA_AGENT_JVM_FLAGS);
        assert!(args.iter().position(|a| a == "-cp").unwrap() < main_pos);
        assert!(!args.iter().any(|a| a.contains("TieredStopAtLevel")), "C2 JIT must stay enabled");

        // Idempotent when already present, and preserves custom overrides.
        let mut custom: Vec<String> = vec![
            "-Xmx512m".into(),
            "-XX:+UseSerialGC".into(),
            "-cp".into(),
            "./agent/lib/*".into(),
            "io.github.fgaa.host.FgaAgentMainKt".into(),
        ];
        super::inject_fga_agent_jvm_flags(&mut custom);
        assert_eq!(custom.iter().filter(|a| a.starts_with("-Xmx")).count(), 1);
        assert!(custom.contains(&"-Xmx512m".to_string()));
        assert_eq!(custom.iter().filter(|a| a.ends_with("GC")).count(), 1);
        assert!(custom.contains(&"-XX:+UseSerialGC".to_string()));
        assert!(custom.contains(&"-XX:ReservedCodeCacheSize=64m".to_string()));

        // Non-FGA agents (e.g. Python) remain completely untouched.
        let mut py_args: Vec<String> = vec!["agent/main.py".into()];
        super::inject_fga_agent_jvm_flags(&mut py_args);
        assert_eq!(py_args, vec!["agent/main.py".to_string()]);
    }

    #[test]
    fn persistent_agent_output_batcher_spawns_once_across_idle_bursts() {
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc, Mutex,
        };
        use std::time::{Duration, Instant};

        let emitted: Arc<Mutex<Vec<(String, String)>>> = Arc::new(Mutex::new(Vec::new()));
        let emitted_cb = Arc::clone(&emitted);
        let hidden = Arc::new(AtomicBool::new(false));
        let hidden_cb = Arc::clone(&hidden);

        let core = super::AgentOutputBatcherCore::new(
            Box::new(move |stream, line| {
                emitted_cb
                    .lock()
                    .unwrap()
                    .push((stream.to_string(), line.to_string()));
            }),
            Box::new(move || hidden_cb.load(Ordering::Acquire)),
        );

        let wait_for_emits = |expected: usize, timeout: Duration| {
            let deadline = Instant::now() + timeout;
            while Instant::now() < deadline {
                if emitted.lock().unwrap().len() >= expected {
                    return true;
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            false
        };

        // 3 separated idle->active bursts must reuse the exact same single persistent worker thread.
        core.enqueue("stdout", "burst-1");
        assert!(wait_for_emits(1, Duration::from_secs(1)));
        std::thread::sleep(Duration::from_millis(20));

        core.enqueue("stdout", "burst-2");
        assert!(wait_for_emits(2, Duration::from_secs(1)));
        std::thread::sleep(Duration::from_millis(20));

        core.enqueue("stderr", "burst-3");
        assert!(wait_for_emits(3, Duration::from_secs(1)));

        assert_eq!(core.worker_spawn_count.load(Ordering::SeqCst), 1);
        assert_eq!(
            *emitted.lock().unwrap(),
            vec![
                ("stdout".into(), "burst-1".into()),
                ("stdout".into(), "burst-2".into()),
                ("stderr".into(), "burst-3".into()),
            ]
        );
        core.shutdown();
    }

    #[test]
    fn hidden_window_widens_batching_but_flushes_critical_events_immediately() {
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc, Mutex,
        };
        use std::time::{Duration, Instant};

        let emitted: Arc<Mutex<Vec<(String, String, Instant)>>> = Arc::new(Mutex::new(Vec::new()));
        let emitted_cb = Arc::clone(&emitted);
        let hidden = Arc::new(AtomicBool::new(true));
        let hidden_cb = Arc::clone(&hidden);

        let core = super::AgentOutputBatcherCore::new(
            Box::new(move |stream, line| {
                emitted_cb
                    .lock()
                    .unwrap()
                    .push((stream.to_string(), line.to_string(), Instant::now()));
            }),
            Box::new(move || hidden_cb.load(Ordering::Acquire)),
        );

        // Non-critical lines while hidden coalesce into a single ~250ms batch.
        let t0 = Instant::now();
        core.enqueue("stdout", "ordinary-1");
        std::thread::sleep(Duration::from_millis(40));
        assert!(
            emitted.lock().unwrap().is_empty(),
            "non-critical lines while hidden should wait for the 250ms batch window"
        );
        core.enqueue("stderr", "ordinary-2");

        let wait_deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < wait_deadline && emitted.lock().unwrap().is_empty() {
            std::thread::sleep(Duration::from_millis(10));
        }
        {
            let rows = emitted.lock().unwrap();
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].0, "mixed");
            assert_eq!(rows[0].1, "ordinary-1\nordinary-2");
            assert!(
                rows[0].2.duration_since(t0) >= Duration::from_millis(200),
                "hidden batch should not fire at 1ms"
            );
        }

        // Critical protocol-1 finished event flushes immediately even while hidden.
        let critical_line = r#"{"protocol":1,"event":"finished","runId":"12345678-1234-1234-1234-123456789abc","nativeTaskId":9,"payload":{"status":"completed"}}"#;
        assert!(super::is_critical_agent_output_line(critical_line));
        assert!(!super::is_critical_agent_output_line("plain log line"));
        assert!(!super::is_critical_agent_output_line(
            r#"{"protocol":1,"event":"battleProgress","payload":{}}"#
        ));

        let t_crit = Instant::now();
        core.enqueue("stdout", "queued-before-finished");
        core.enqueue("stdout", critical_line);

        let crit_deadline = Instant::now() + Duration::from_millis(150);
        while Instant::now() < crit_deadline && emitted.lock().unwrap().len() < 2 {
            std::thread::sleep(Duration::from_millis(5));
        }
        {
            let rows = emitted.lock().unwrap();
            assert_eq!(rows.len(), 2, "critical event must flush immediately while hidden");
            assert!(rows[1].1.contains("queued-before-finished"));
            assert!(rows[1].1.contains("\"event\":\"finished\""));
            assert!(
                rows[1].2.duration_since(t_crit) < Duration::from_millis(150),
                "critical event must not wait 250ms"
            );
        }

        // Explicit flush drains synchronously even while hidden.
        core.enqueue("stdout", "final-before-exit");
        core.flush();
        assert_eq!(emitted.lock().unwrap().len(), 3);
        assert_eq!(emitted.lock().unwrap()[2].1, "final-before-exit");
        assert_eq!(core.worker_spawn_count.load(Ordering::SeqCst), 1);

        core.shutdown();
    }

    #[test]
    fn critical_event_followed_by_non_critical_line_while_hidden_still_flushes_immediately() {
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc, Mutex,
        };
        use std::time::{Duration, Instant};

        let emitted: Arc<Mutex<Vec<(String, String, Instant)>>> = Arc::new(Mutex::new(Vec::new()));
        let emitted_cb = Arc::clone(&emitted);
        let hidden = Arc::new(AtomicBool::new(true));
        let hidden_cb = Arc::clone(&hidden);

        let core = super::AgentOutputBatcherCore::new(
            Box::new(move |stream, line| {
                emitted_cb
                    .lock()
                    .unwrap()
                    .push((stream.to_string(), line.to_string(), Instant::now()));
            }),
            Box::new(move || hidden_cb.load(Ordering::Acquire)),
        );

        let critical_line = r#"{"protocol":1,"event":"finished","runId":"12345678-1234-1234-1234-123456789abc","nativeTaskId":12,"payload":{"status":"completed"}}"#;

        // Deterministically force the race where a non-critical line arrives before the worker
        // drains the critical line (by holding `emit_lock` while both lines are enqueued).
        let t_start = {
            let _hold_emit = core.emit_lock.lock().unwrap();
            core.enqueue("stdout", critical_line);
            core.enqueue("stdout", "trailing-non-critical-after-finished");
            {
                let state = core.state.lock().unwrap();
                assert!(
                    state.flush_immediately,
                    "trailing non-critical line must not clear flush_immediately"
                );
                assert!(
                    state.flush_deadline.is_none(),
                    "trailing non-critical line must not arm a 250ms deadline"
                );
            }
            Instant::now()
        };

        let deadline = Instant::now() + Duration::from_millis(100);
        while Instant::now() < deadline && emitted.lock().unwrap().is_empty() {
            std::thread::sleep(Duration::from_millis(2));
        }

        {
            let rows = emitted.lock().unwrap();
            assert_eq!(rows.len(), 1, "critical + trailing line must flush in <100ms");
            assert!(rows[0].1.contains("\"event\":\"finished\""));
            assert!(rows[0].1.contains("trailing-non-critical-after-finished"));
            assert!(
                rows[0].2.duration_since(t_start) < Duration::from_millis(100),
                "critical event must not be delayed to 250ms by trailing non-critical output"
            );
        }

        // Also test unblocked back-to-back enqueue while hidden: critical then non-critical.
        let t_second = Instant::now();
        let modal_line = r#"{"protocol":1,"event":"modalBlocked","runId":"12345678-1234-1234-1234-123456789abc","nativeTaskId":13,"payload":{}}"#;
        core.enqueue("stdout", modal_line);
        core.enqueue("stderr", "trailing-stderr-line");

        let deadline2 = Instant::now() + Duration::from_millis(100);
        while Instant::now() < deadline2
            && !emitted
                .lock()
                .unwrap()
                .iter()
                .any(|(_, msg, _)| msg.contains("\"event\":\"modalBlocked\""))
        {
            std::thread::sleep(Duration::from_millis(2));
        }
        {
            let rows = emitted.lock().unwrap();
            let modal_row = rows
                .iter()
                .find(|(_, msg, _)| msg.contains("\"event\":\"modalBlocked\""))
                .expect("modalBlocked must flush in <100ms even when followed by non-critical stderr");
            assert!(
                modal_row.2.duration_since(t_second) < Duration::from_millis(100),
                "modalBlocked must not wait 250ms"
            );
        }

        assert_eq!(core.worker_spawn_count.load(Ordering::SeqCst), 1);
        core.shutdown();
    }
}
