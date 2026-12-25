use jni::{objects::{GlobalRef, JObject, JString, JValue}, JavaVM};
use std::sync::{OnceLock, RwLock};
use tauri::Manager;

struct Bridge { vm: JavaVM, object: GlobalRef }
static BRIDGE: OnceLock<Bridge> = OnceLock::new();
static APP: RwLock<Option<tauri::AppHandle>> = RwLock::new(None);

pub(crate) fn attach_app(app: &tauri::AppHandle) {
    if let Ok(mut slot) = APP.write() {
        *slot = Some(app.clone());
    }
}

pub(crate) fn current_app() -> Option<tauri::AppHandle> {
    APP.read().ok().and_then(|slot| slot.clone())
}

pub(crate) fn has_active_background_session() -> bool {
    let Some(bridge) = BRIDGE.get() else { return false; };
    let Ok(mut env) = bridge.vm.attach_current_thread() else { return false; };
    let result = env
        .call_method(bridge.object.as_obj(), "hasActiveBackgroundSession", "()Z", &[])
        .and_then(|v| v.z());
    if result.is_err() {
        let _ = env.exception_clear();
    }
    result.unwrap_or(false)
}

pub(crate) fn nudge_local_shizuku_preview(duration_ms: i64) {
    let Some(bridge) = BRIDGE.get() else { return; };
    let Ok(mut env) = bridge.vm.attach_current_thread() else { return; };
    let res = env.call_method(
        bridge.object.as_obj(),
        "bumpLocalShizukuPreview",
        "(J)V",
        &[JValue::Long(duration_ms)],
    );
    if res.is_err() {
        let _ = env.exception_clear();
    }
}

fn call_bridge_string_method(method: &str, payload: &str) -> Result<(), String> {
    let bridge = BRIDGE.get().ok_or("FGA Android bridge is not initialized")?;
    let mut env = bridge.vm.attach_current_thread().map_err(|e| e.to_string())?;
    let result = (|| -> jni::errors::Result<String> {
        let arg = env.new_string(payload)?;
        let ret = env
            .call_method(
                bridge.object.as_obj(),
                method,
                "(Ljava/lang/String;)Ljava/lang/String;",
                &[JValue::Object(&arg)],
            )?
            .l()?;
        if ret.is_null() {
            return Ok(String::new());
        }
        let jstr = JString::from(ret);
        let value: String = env.get_string(&jstr)?.into();
        Ok(value)
    })();
    if result.is_err() {
        let _ = env.exception_clear();
    }
    let error = result.map_err(|e| e.to_string())?;
    if error.is_empty() { Ok(()) } else { Err(error) }
}

pub(crate) fn read_bundled_resource(path: &str) -> Result<Vec<u8>, String> {
    if !path.starts_with("/fga/") || path.contains("..") || path.contains('\\') {
        return Err("Invalid bundled resource path".into());
    }
    let bridge = BRIDGE.get().ok_or("FGA Android bridge is not initialized")?;
    let mut env = bridge.vm.attach_current_thread().map_err(|e| e.to_string())?;
    let result = (|| -> jni::errors::Result<Option<Vec<u8>>> {
        let arg = env.new_string(path)?;
        let ret = env
            .call_method(
                bridge.object.as_obj(),
                "readBundledResource",
                "(Ljava/lang/String;)[B",
                &[JValue::Object(&arg)],
            )?
            .l()?;
        if ret.is_null() {
            return Ok(None);
        }
        let array = jni::objects::JByteArray::from(ret);
        Ok(Some(env.convert_byte_array(array)?))
    })();
    if result.is_err() {
        let _ = env.exception_clear();
    }
    result
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("Bundled resource not found: {path}"))
}

pub(crate) fn native_touch_direct(payload: &serde_json::Value) -> Result<(), String> {
    call_bridge_string_method("nativeTouchJson", &payload.to_string())
}

pub(crate) fn native_start_game_direct(payload: &serde_json::Value) -> Result<(), String> {
    call_bridge_string_method("nativeStartGameJson", &payload.to_string())
}

pub(crate) fn native_controller_config_direct(
) -> Result<crate::fgaa_android_runtime::NativeControllerReady, String> {
    let bridge = BRIDGE.get().ok_or("FGA Android bridge is not initialized")?;
    let mut env = bridge.vm.attach_current_thread().map_err(|e| e.to_string())?;
    let result = (|| -> jni::errors::Result<String> {
        let ret = env
            .call_method(
                bridge.object.as_obj(),
                "nativeControllerConfigJson",
                "()Ljava/lang/String;",
                &[],
            )?
            .l()?;
        if ret.is_null() {
            return Ok(String::new());
        }
        let jstr = JString::from(ret);
        let value: String = env.get_string(&jstr)?.into();
        Ok(value)
    })();
    if result.is_err() {
        let _ = env.exception_clear();
    }
    let raw = result.map_err(|e| e.to_string())?;
    crate::fgaa_android_runtime::parse_native_controller_config_json(&raw)
}

pub(crate) fn set_maa_library_directory(dir: &std::path::Path) -> Result<(), String> {
    call_bridge_string_method("setMaaLibraryDirectory", &dir.to_string_lossy())
}

pub(crate) fn set_avatar_vision_directory(dir: Option<&std::path::Path>) -> Result<(), String> {
    let payload = dir
        .map(|d| d.to_string_lossy().to_string())
        .unwrap_or_default();
    call_bridge_string_method("setAvatarVisionDirectory", &payload)
}

fn call_bridge_json_query(method: &str) -> Result<String, String> {
    let bridge = BRIDGE.get().ok_or("FGA Android bridge is not initialized")?;
    let mut env = bridge.vm.attach_current_thread().map_err(|e| e.to_string())?;
    let result = (|| -> jni::errors::Result<String> {
        let ret = env
            .call_method(bridge.object.as_obj(), method, "()Ljava/lang/String;", &[])?
            .l()?;
        if ret.is_null() {
            return Ok(String::new());
        }
        let jstr = JString::from(ret);
        let value: String = env.get_string(&jstr)?.into();
        Ok(value)
    })();
    if result.is_err() {
        let _ = env.exception_clear();
    }
    result.map_err(|e| e.to_string())
}

fn call_bridge_json_command(method: &str, payload: &str) -> Result<String, String> {
    let bridge = BRIDGE.get().ok_or("FGA Android bridge is not initialized")?;
    let mut env = bridge.vm.attach_current_thread().map_err(|e| e.to_string())?;
    let result = (|| -> jni::errors::Result<String> {
        let arg = env.new_string(payload)?;
        let ret = env
            .call_method(
                bridge.object.as_obj(),
                method,
                "(Ljava/lang/String;)Ljava/lang/String;",
                &[JValue::Object(&arg)],
            )?
            .l()?;
        if ret.is_null() {
            return Ok(String::new());
        }
        let jstr = JString::from(ret);
        let value: String = env.get_string(&jstr)?.into();
        Ok(value)
    })();
    if result.is_err() {
        let _ = env.exception_clear();
    }
    result.map_err(|e| e.to_string())
}

pub(crate) fn probe_headless_pi_capabilities() -> Result<String, String> {
    call_bridge_json_query("probeHeadlessPiCapabilitiesJson")
}

pub(crate) fn headless_pi_recovery_status() -> Result<String, String> {
    call_bridge_json_query("headlessPiRecoveryStatusJson")
}

pub(crate) fn headless_pi_trigger_recovery(payload: &str) -> Result<String, String> {
    call_bridge_json_command("triggerHeadlessPiRecoveryJson", payload)
}

pub(crate) fn headless_pi_cancel_recovery(reason: &str) -> Result<String, String> {
    call_bridge_json_command("cancelHeadlessPiRecoveryJson", reason)
}

pub(crate) fn fetch_isolated_webview_json(payload: &str) -> Result<String, String> {
    call_bridge_json_command("fetchIsolatedWebViewJson", payload)
}

pub(crate) fn release_native_touches_direct(generation: i64) -> Result<(), String> {
    let bridge = BRIDGE.get().ok_or("FGA Android bridge is not initialized")?;
    let mut env = bridge.vm.attach_current_thread().map_err(|e| e.to_string())?;
    let result = (|| -> jni::errors::Result<String> {
        let ret = env
            .call_method(
                bridge.object.as_obj(),
                "releaseNativeTouchesDirect",
                "(J)Ljava/lang/String;",
                &[JValue::Long(generation)],
            )?
            .l()?;
        if ret.is_null() {
            return Ok(String::new());
        }
        let jstr = JString::from(ret);
        let value: String = env.get_string(&jstr)?.into();
        Ok(value)
    })();
    if result.is_err() {
        let _ = env.exception_clear();
    }
    let error = result.map_err(|e| e.to_string())?;
    if error.is_empty() { Ok(()) } else { Err(error) }
}

fn maybe_rebind_overlay_local_shizuku(
    app: &tauri::AppHandle,
    state: &std::sync::Arc<crate::commands::MaaState>,
    instance_id: &str,
) -> Result<(), (&'static str, String)> {
    let (current_config, has_controller, native_capture_valid) = {
        let instances = state
            .instances
            .lock()
            .map_err(|e| ("launch_failed", e.to_string()))?;
        let Some(instance) = instances.get(instance_id) else {
            return Ok(());
        };
        if let Err(error) = instance.ensure_tasker_idle() {
            return Err(("launch_failed", error));
        }
        let has_controller = instance
            .controller
            .as_ref()
            .is_some_and(|controller| controller.connected());
        let native_capture_valid = instance.validate_native_capture().is_ok();
        let needs_check = match &instance.controller_config {
            None => true,
            Some(crate::commands::types::ControllerConfig::AndroidNative { .. }) => {
                !has_controller || !native_capture_valid
            }
            Some(_) => false,
        };
        if !needs_check {
            return Ok(());
        }
        (
            instance.controller_config.clone(),
            has_controller,
            native_capture_valid,
        )
    };
    let Ok(ready) = native_controller_config_direct() else {
        return Ok(());
    };
    let Some(new_config) = crate::fgaa_android_runtime::plan_overlay_local_shizuku_rebind(
        current_config.as_ref(),
        has_controller,
        native_capture_valid,
        &ready,
    ) else {
        return Ok(());
    };
    let app_config = app
        .state::<std::sync::Arc<crate::commands::AppConfigState>>()
        .inner()
        .clone();
    let cb_app = app.clone();
    let cb_instance = instance_id.to_owned();
    let conn_id = tauri::async_runtime::block_on(crate::commands::maa_core::connect_controller_impl(
        state.clone(),
        app_config,
        instance_id.to_owned(),
        new_config,
        std::sync::Arc::new(move |msg, detail| {
            crate::commands::utils::emit_callback_event(&cb_app, &cb_instance, msg, detail);
        }),
    ))
    .map_err(|error| ("connection_required", error))?;
    let controller = {
        let instances = state
            .instances
            .lock()
            .map_err(|e| ("launch_failed", e.to_string()))?;
        instances
            .get(instance_id)
            .and_then(|instance| instance.controller.clone())
            .ok_or(("connection_required", "Controller not connected".into()))?
    };
    if controller.wait(conn_id) != maa_framework::MaaStatus::SUCCEEDED {
        return Err((
            "connection_required",
            "Could not rebind local Shizuku controller".into(),
        ));
    }
    crate::commands::utils::emit_state_changed(app, instance_id, "connected");
    Ok(())
}

fn submit_overlay(preset: crate::fgaa_overlay_launcher::OverlayPreset) -> Result<i64, (&'static str, String)> {
    let app = current_app().ok_or(("connection_required", "FGAA is not initialized".into()))?;
    let state = app.state::<std::sync::Arc<crate::commands::MaaState>>();
    maybe_rebind_overlay_local_shizuku(&app, state.inner(), &preset.instance_id)?;
    let task = crate::commands::maa_core::run_task_with_policy(&app, &state,
        &preset.instance_id, &preset.entry, &preset.pipeline_override, preset.selected_task_id.as_deref(), true)
        .map_err(|error| ("launch_failed", error))?;
    crate::commands::utils::emit_state_changed(&app, &preset.instance_id, "task-started");
    Ok(task)
}

// Read from Maa itself, including pipeline-only tasks which never enter FGA.
// Invoked on the overlay worker; null means temporarily unavailable, not idle.
#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFgaBridge_overlayTask(
    env: jni::JNIEnv, _object: JObject,
) -> jni::sys::jstring {
    let result = (|| {
        let app = current_app()?;
        let state = app.state::<std::sync::Arc<crate::commands::MaaState>>();
        let instances = state.instances.try_lock().ok()?;
        let mut reply = serde_json::json!({});
        for (id, runtime) in instances.iter() {
            if matches!(runtime.controller_config.as_ref(), Some(crate::commands::types::ControllerConfig::AndroidNative { .. }))
                && runtime.tasker.as_ref().is_some_and(|tasker| tasker.running()) {
                if let Some(task) = runtime.task_ids.last() {
                    reply = serde_json::json!({"instanceId":id,"taskId":task});
                    break;
                }
            }
        }
        env.new_string(reply.to_string()).ok().map(|s| s.into_raw())
    })();
    result.unwrap_or(std::ptr::null_mut())
}

// A tap carries the observed task identity, so a late tap cannot stop a new run.
#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFgaBridge_stopOverlayTask(
    mut env: jni::JNIEnv, _object: JObject, instance: JString, task: jni::sys::jlong,
) {
    let result = (|| -> Result<(), String> {
        let id = env.get_string(&instance).map(String::from).map_err(|e| e.to_string())?;
        let app = current_app().ok_or("FGAA is not initialized")?;
        let state = app.state::<std::sync::Arc<crate::commands::MaaState>>();
        let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
        let runtime = instances.get_mut(&id).ok_or("Instance not found")?;
        if runtime.task_ids.last() != Some(&task) { return Ok(()); }
        let tasker = runtime.tasker.as_ref().ok_or("Tasker not created")?;
        if !tasker.running() { return Ok(()); }
        tasker.post_stop().map_err(|e| e.to_string())?;
        crate::task_cancellation::mark_requested(&mut runtime.task_run_state);
        crate::task_cancellation::mark_single_requested(&mut runtime.task_run_state, task);
        Ok(())
    })();
    if let Err(error) = result { log::warn!("Overlay task stop failed: {error}"); }
}

#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFgaBridge_launcherPresets(
    env: jni::JNIEnv, _object: JObject,
) -> jni::sys::jstring {
    let value = crate::fgaa_overlay_launcher::catalog().unwrap_or_else(|error|
        serde_json::json!({"error":error}).to_string());
    env.new_string(value).map(|s| s.into_raw()).unwrap_or(std::ptr::null_mut())
}

// Called on the launcher's worker, never on Android's main thread.
#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFgaBridge_launchPreset(
    mut env: jni::JNIEnv, _object: JObject, revision: jni::sys::jlong, id: JString,
) -> jni::sys::jstring {
    // Stable codes are for localized UI; details stay available for diagnostics.
    let result = (|| -> Result<i64, (&'static str, String)> {
        let id = env.get_string(&id).map(String::from).map_err(|e| ("launch_failed", e.to_string()))?;
        let revision = u64::try_from(revision).map_err(|e| ("configuration_changed", e.to_string()))?;
        let preset = crate::fgaa_overlay_launcher::select(revision, &id)
            .map_err(|error| ("configuration_changed", error))?;
        submit_overlay(preset)
    })();
    let reply = match result {
        Ok(task) => serde_json::json!({"taskId":task}),
        Err((code, error)) => serde_json::json!({"code":code,"error":error}),
    };
    env.new_string(reply.to_string()).map(|s|s.into_raw()).unwrap_or(std::ptr::null_mut())
}

#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFgaBridge_detectPage(
    mut env: jni::JNIEnv, _object: JObject, revision: jni::sys::jlong, server: JString,
) -> jni::sys::jstring {
    let result = (|| -> Result<(i64, String), (&'static str, String)> {
        let server = env.get_string(&server).map(String::from).map_err(|e| ("launch_failed", e.to_string()))?;
        let revision = u64::try_from(revision).map_err(|e| ("configuration_changed", e.to_string()))?;
        let detection = crate::fgaa_overlay_launcher::detection(revision, &server)
            .map_err(|error| ("configuration_changed", error))?;
        let instance = detection.instance_id.clone();
        submit_overlay(detection).map(|task| (task, instance))
    })();
    let reply = match result {
        Ok((task, instance)) => serde_json::json!({"taskId":task,"instanceId":instance}),
        Err((code, error)) => serde_json::json!({"code":code,"error":error}),
    };
    env.new_string(reply.to_string()).map(|s|s.into_raw()).unwrap_or(std::ptr::null_mut())
}

// Poll/cancel the exact detection task under the instance lock. A late cancel
// cannot stop a subsequent task or a task queued from the main application.
#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFgaBridge_pollDetection(
    mut env: jni::JNIEnv, _object: JObject, instance: JString, task: jni::sys::jlong, cancel: jni::sys::jboolean,
) -> jni::sys::jstring {
    let result = (|| -> Result<bool, String> {
        let instance = env.get_string(&instance).map(String::from).map_err(|e| e.to_string())?;
        let app = current_app().ok_or("FGAA is not initialized")?;
        let state = app.state::<std::sync::Arc<crate::commands::MaaState>>();
        let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
        let runtime = instances.get_mut(&instance).ok_or("Instance not found")?;
        let tasker = runtime.tasker.as_ref().ok_or("Tasker not created")?;
        let detail = tasker.get_task_detail(task).map_err(|e| e.to_string())?;
        let active = detail.as_ref().is_some_and(|d|
            d.status == maa_framework::MaaStatus::PENDING || d.status == maa_framework::MaaStatus::RUNNING);
        if cancel != 0 && active && detail.as_ref().is_some_and(|d| d.entry == "FGAA_Detect")
            && runtime.task_ids.last() == Some(&task) {
            tasker.post_stop().map_err(|e| e.to_string())?;
            crate::task_cancellation::mark_single_requested(&mut runtime.task_run_state, task);
        }
        Ok(active)
    })();
    let reply = match result { Ok(active) => serde_json::json!({"active":active}), Err(error) => serde_json::json!({"error":error}) };
    env.new_string(reply.to_string()).map(|s|s.into_raw()).unwrap_or(std::ptr::null_mut())
}

#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFgaBridge_launchCurrentPage(
    mut env: jni::JNIEnv, _object: JObject, revision: jni::sys::jlong, id: JString, options: JString,
) -> jni::sys::jstring {
    let result = (|| -> Result<i64, (&'static str, String)> {
        let id = env.get_string(&id).map(String::from).map_err(|e| ("launch_failed", e.to_string()))?;
        let options = env.get_string(&options).map(String::from).map_err(|e| ("launch_failed", e.to_string()))?;
        let revision = u64::try_from(revision).map_err(|e| ("configuration_changed", e.to_string()))?;
        let preset = crate::fgaa_overlay_launcher::launch(revision, &id, &options)
            .map_err(|error| ("configuration_changed", error))?;
        submit_overlay(preset)
    })();
    let reply = match result {
        Ok(task) => serde_json::json!({"taskId":task}),
        Err((code, error)) => serde_json::json!({"code":code,"error":error}),
    };
    env.new_string(reply.to_string()).map(|s|s.into_raw()).unwrap_or(std::ptr::null_mut())
}

// null: unavailable; empty: external controller; five values: native capture.
// Do not wait on an instance lock from a Maa callback.
#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFgaBridge_recordingIdentity(
    mut env: jni::JNIEnv, _object: JObject, instance: JString,
) -> jni::sys::jlongArray {
    let result = (|| {
        let instance = env.get_string(&instance).ok().map(String::from)?;
        let app = current_app()?;
        let state = app.state::<std::sync::Arc<crate::commands::MaaState>>();
        let instances = state.instances.try_lock().ok()?;
        let runtime = instances.get(&instance)?;
        let crate::commands::types::ControllerConfig::AndroidNative { capture_session, .. } = runtime.controller_config.as_ref()? else {
            return Some(env.new_long_array(0).ok()?.into_raw());
        };
        let (session, width, height, generation, display) = crate::fgaa_android_frames::native_snapshot()?;
        if session != *capture_session { return None; }
        let values = [i64::from(session), generation, i64::from(display), i64::from(width), i64::from(height)];
        let array = env.new_long_array(values.len() as i32).ok()?;
        env.set_long_array_region(&array, 0, &values).ok()?;
        Some(array.into_raw())
    })();
    result.unwrap_or(std::ptr::null_mut())
}
#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFgaBridge_requestStop(
    mut env: jni::JNIEnv, _object: JObject, instance: JString,
) {
    let Ok(instance) = env.get_string(&instance).map(String::from) else { return; };
    let Some(app) = current_app() else { return; };
    // Never wait for Maa's instance lock on Android's main/service thread.
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<std::sync::Arc<crate::commands::MaaState>>();
        match crate::commands::maa_core::stop_task_impl(&app, &state, &instance) {
            Ok(()) => crate::commands::utils::emit_state_changed(&app, &instance, "task-stopped"),
            Err(error) => log::error!("Android notification stop failed: {error}"),
        }
    });
}

#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFgaBridge_aiProxyChat(
    mut env: jni::JNIEnv,
    _object: JObject,
    request_json: JString,
) -> jni::sys::jstring {
    let result = (|| -> Result<serde_json::Value, String> {
        let raw: String = env
            .get_string(&request_json)
            .map(String::from)
            .map_err(|e| e.to_string())?;
        let req: crate::fgaa_ai::AiProxyChatRequest =
            serde_json::from_str(&raw).map_err(|e| format!("Invalid aiProxyChat JSON: {e}"))?;
        let response = tauri::async_runtime::block_on(crate::fgaa_ai::execute_headless_proxy_chat(req))?;
        serde_json::to_value(response).map_err(|e| e.to_string())
    })();
    let envelope = match result {
        Ok(data) => serde_json::json!({ "ok": true, "data": data }),
        Err(error) => serde_json::json!({ "ok": false, "error": error }),
    };
    env.new_string(envelope.to_string())
        .map(|s| s.into_raw())
        .unwrap_or(std::ptr::null_mut())
}

#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFgaBridge_aiProxyCancel(
    mut env: jni::JNIEnv,
    _object: JObject,
    request_id: JString,
) -> jni::sys::jboolean {
    let cancelled = env
        .get_string(&request_id)
        .ok()
        .map(String::from)
        .map(|id| crate::fgaa_ai::cancel_in_flight_request(&id))
        .unwrap_or(false);
    u8::from(cancelled)
}

#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFgaBridge_aiRegisterLoopbackTestProvider(
    #[allow(unused_mut)] mut env: jni::JNIEnv,
    _object: JObject,
    #[allow(unused_variables)] payload_json: JString,
) -> jni::sys::jstring {
    #[cfg(not(debug_assertions))]
    let reply = serde_json::json!({
        "ok": false,
        "error": "Loopback verification provider registration is disabled in release builds"
    });

    #[cfg(debug_assertions)]
    let reply = {
        let result = (|| -> Result<serde_json::Value, String> {
            let raw: String = env
                .get_string(&payload_json)
                .map(String::from)
                .map_err(|e| e.to_string())?;
            let val: serde_json::Value = serde_json::from_str(&raw)
                .map_err(|e| format!("Invalid provider payload JSON: {e}"))?;
            let action = val.get("action").and_then(|v| v.as_str()).unwrap_or("register");
            let provider_id = val
                .get("providerId")
                .and_then(|v| v.as_str())
                .unwrap_or("local-verify-mock");
            let base_url = val.get("baseUrl").and_then(|v| v.as_str());
            let model = val.get("model").and_then(|v| v.as_str());
            let api_key = val.get("apiKey").and_then(|v| v.as_str());
            crate::fgaa_ai::manage_loopback_verification_provider(
                action,
                provider_id,
                base_url,
                model,
                api_key,
            )
        })();
        match result {
            Ok(data) => data,
            Err(error) => serde_json::json!({ "ok": false, "error": error }),
        }
    };

    env.new_string(reply.to_string())
        .map(|s| s.into_raw())
        .unwrap_or(std::ptr::null_mut())
}

#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFgaBridge_activeInputGeneration(
    _env: jni::JNIEnv,
    _object: JObject,
    session: jni::sys::jint,
) -> jni::sys::jlong {
    crate::fgaa_android_frames::native_snapshot()
        .filter(|(active_session, _, _, _, _)| *active_session == session)
        .map(|(_, _, _, generation, _)| generation)
        .unwrap_or(0)
}

#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFgaBridge_bind(
    env: jni::JNIEnv, object: JObject,
) -> jni::sys::jboolean {
    let result = (|| -> jni::errors::Result<bool> {
        let bridge = Bridge { vm: env.get_java_vm()?, object: env.new_global_ref(object)? };
        Ok(BRIDGE.set(bridge).is_ok() || BRIDGE.get().is_some())
    })();
    u8::from(result.unwrap_or(false))
}

#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFgaBridge_emit(
    mut env: jni::JNIEnv, _object: JObject, instance: JString, line: JString,
) {
    let result = (|| -> jni::errors::Result<()> {
        let instance: String = env.get_string(&instance)?.into();
        let line: String = env.get_string(&line)?.into();
        if let Some(app) = current_app() {
            crate::commands::maa_agent::emit_agent_output(&app, &instance, "stdout", &line);
        }
        Ok(())
    })();
    if let Err(error) = result { log::error!("FGA Android event failed: {error}"); }
}

#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFgaBridge_effectiveAvatarVisionDir(
    env: jni::JNIEnv,
    _object: JObject,
) -> jni::sys::jstring {
    crate::avatar_vision_ota::resolve_effective_avatar_vision_dir_default()
        .and_then(|p| env.new_string(p.to_string_lossy().to_string()).ok())
        .map(|s| s.into_raw())
        .unwrap_or(std::ptr::null_mut())
}

#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFgaBridge_bundledAvatarVisionDir(
    env: jni::JNIEnv,
    _object: JObject,
) -> jni::sys::jstring {
    crate::avatar_vision_ota::resolve_bundled_avatar_vision_dir_default()
        .and_then(|p| env.new_string(p.to_string_lossy().to_string()).ok())
        .map(|s| s.into_raw())
        .unwrap_or(std::ptr::null_mut())
}

fn run(instance: &str, context: &maa_framework::context::Context,
       args: &maa_framework::custom::ActionArgs) -> Result<bool, String> {
    let _avatar_pin = crate::avatar_vision_ota::AvatarVisionPinGuard::acquire_default(format!(
        "android-run:{instance}:{}",
        args.task_id
    ));
    let bridge = BRIDGE.get().ok_or("FGA Android bridge is not initialized")?;
    let mut env = bridge.vm.attach_current_thread().map_err(|e| e.to_string())?;
    let result = (|| -> jni::errors::Result<bool> {
        let instance = env.new_string(instance)?;
        let node = env.new_string(args.node_name)?;
        let name = env.new_string(args.name)?;
        let parameter = env.new_string(args.param)?;
        env.call_method(bridge.object.as_obj(), "run",
            "(Ljava/lang/String;JJLjava/lang/String;Ljava/lang/String;Ljava/lang/String;J)Z",
            &[JValue::Object(&instance), JValue::Long(context.raw() as i64),
              JValue::Long(args.task_id), JValue::Object(&node), JValue::Object(&name),
              JValue::Object(&parameter), JValue::Long(args.reco_id)])?.z()
    })();
    if result.is_err() { let _ = env.exception_clear(); }
    result.map_err(|e| e.to_string())
}

pub(crate) fn register(resource: &maa_framework::resource::Resource,
    app: &tauri::AppHandle, instance: &str) -> Result<(), String> {
    attach_app(app);
    let bridge = BRIDGE.get().ok_or("FGA Android bridge is not initialized")?;
    let mut env = bridge.vm.attach_current_thread().map_err(|e| e.to_string())?;
    let registered = env.call_method(bridge.object.as_obj(), "registerGameRecognition", "(J)Z",
        &[JValue::Long(resource.raw() as i64)]).and_then(|v| v.z());
    if registered.is_err() { let _ = env.exception_clear(); }
    if !registered.map_err(|e| e.to_string())? {
        return Err("Could not register game-area recognition".into());
    }
    let instance = instance.to_owned();
    resource.register_custom_action("FGAA_RUN", Box::new(maa_framework::custom::FnAction::new(
        move |context, args| match run(&instance, context, args) {
            Ok(result) => result,
            Err(error) => { log::error!("FGA Android action failed: {error}"); false }
        }
    ))).map_err(|e| e.to_string())
}


