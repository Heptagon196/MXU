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
    crate::fgaa_android_runtime::attach_native_app(app);
    crate::commands::utils::on_android_activity_attached();
}

/// Ensures `APP` is populated if still empty without changing WebView attach/reclaim flags.
/// Used by headless `Resource` registration paths that may execute while `MainActivity` is reclaimed.
fn ensure_app_handle_stored(app: &tauri::AppHandle) {
    if let Ok(mut slot) = APP.write() {
        if slot.is_none() {
            *slot = Some(app.clone());
        }
    }
}

pub(crate) fn on_webview_detached_or_reclaimed() {
    if let Some(maa_state) = crate::shared_maa_state() {
        let cleared = maa_state.screenshot_service.clear_non_expiring_subscribers();
        if cleared > 0 {
            log::debug!(
                "[android-lifecycle] Cleared {} local WebView screenshot subscriber(s) on reclaim/detach",
                cleared
            );
        }
    }
    crate::agent_console::commands::fail_pending_sim_requests(
        "WebView is currently reclaimed or detached",
    );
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
    if duration_ms > 0 {
        crate::fgaa_android_frames::note_pixel_consumer_activity(duration_ms as u64);
    }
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

/// C3 lazy JVM pixel pull-up invoked when `GetLockedPixels()` or `recordingFrame()` runs
/// while `FRAMES.current` is `None` (producer published via zero-copy `publishMeta`).
/// Caller MUST NOT hold `FRAMES` mutex when calling this function.
pub(crate) fn pull_frame_pixels(
    session: i32,
    display_id: i32,
    capture_width: u32,
    capture_height: u32,
) -> Option<Vec<u8>> {
    let bridge = BRIDGE.get()?;
    let mut env = bridge.vm.attach_current_thread().ok()?;
    let cw = i32::try_from(capture_width).ok()?;
    let ch = i32::try_from(capture_height).ok()?;
    // Push a bounded JNI local frame so the returned 3.3-7.4 MiB jbyteArray local ref is
    // popped immediately instead of leaking on persistently attached Maa C++ worker threads.
    let result = env.with_local_frame(8, |env| -> jni::errors::Result<Option<Vec<u8>>> {
        let ret = env
            .call_method(
                bridge.object.as_obj(),
                "pullFramePixels",
                "(IIII)[B",
                &[
                    JValue::Int(session),
                    JValue::Int(display_id),
                    JValue::Int(cw),
                    JValue::Int(ch),
                ],
            )?
            .l()?;
        if ret.is_null() {
            return Ok(None);
        }
        let array = jni::objects::JByteArray::from(ret);
        Ok(Some(env.convert_byte_array(array)?))
    });
    if result.is_err() {
        let _ = env.exception_clear();
    }
    result.ok().flatten()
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

pub(crate) fn set_fga_paused_direct(payload: &str) -> Result<String, String> {
    call_bridge_json_command("setFgaPausedDirectJson", payload)
}

pub(crate) fn set_fga_stop_after_run_direct(payload: &str) -> Result<String, String> {
    call_bridge_json_command("setFgaStopAfterRunDirectJson", payload)
}

pub(crate) fn stage_battle_patch_direct(payload: &str) -> Result<String, String> {
    call_bridge_json_command("stageBattlePatchDirectJson", payload)
}

pub(crate) fn cancel_staged_patch_direct(payload: &str) -> Result<String, String> {
    call_bridge_json_command("cancelStagedPatchDirectJson", payload)
}

pub(crate) fn dispatch_recovery_action_direct(payload: &str) -> Result<String, String> {
    call_bridge_json_command("dispatchRecoveryActionDirectJson", payload)
}

pub(crate) fn dispatch_fallback_input_direct_json(payload: &str) -> Result<String, String> {
    call_bridge_json_command("dispatchFallbackInputDirectJson", payload)
}

pub(crate) fn launch_game_direct_json(payload: &str) -> Result<String, String> {
    call_bridge_json_command("launchGameDirectJson", payload)
}

pub(crate) fn device_health_direct_json() -> Result<String, String> {
    call_bridge_json_query("deviceHealthDirectJson")
}

pub(crate) fn acquire_fresh_frame_direct_json() -> Result<String, String> {
    call_bridge_json_query("acquireFreshFrameDirectJson")
}

pub(crate) fn runtime_diagnostics_direct_json() -> Result<String, String> {
    call_bridge_json_query("runtimeDiagnosticsDirectJson")
}

pub(crate) fn adjust_batch_quota_direct_json(payload: &str) -> Result<String, String> {
    call_bridge_json_command("adjustBatchQuotaDirectJson", payload)
}

pub(crate) fn set_screensaver_direct_json(payload: &str) -> Result<String, String> {
    call_bridge_json_command("setScreensaverDirectJson", payload)
}

pub(crate) fn release_display_direct_json() -> Result<String, String> {
    call_bridge_json_query("releaseDisplayDirectJson")
}

pub(crate) fn validate_battle_config_direct(payload: &str) -> Result<String, String> {
    call_bridge_json_command("validateBattleConfigDirectJson", payload)
}

pub(crate) fn validate_run_direct(payload: &str) -> Result<String, String> {
    call_bridge_json_command("validateRunDirectJson", payload)
}

pub(crate) fn validate_battle_patch_direct(payload: &str) -> Result<String, String> {
    call_bridge_json_command("validateBattlePatchDirectJson", payload)
}

pub(crate) fn validate_nav_packs_direct(payload: &str) -> Result<String, String> {
    call_bridge_json_command("validateNavPacksDirectJson", payload)
}

pub(crate) fn build_nav_catalog_direct(payload: &str) -> Result<String, String> {
    call_bridge_json_command("buildNavCatalogDirectJson", payload)
}

pub(crate) fn nav_authoring_seed_direct(payload: &str) -> Result<String, String> {
    call_bridge_json_command("navAuthoringSeedDirectJson", payload)
}

pub(crate) fn nav_authoring_calibrate_direct(payload: &str) -> Result<String, String> {
    call_bridge_json_command("navAuthoringCalibrateDirectJson", payload)
}

pub(crate) fn nav_authoring_replay_direct(payload: &str) -> Result<String, String> {
    call_bridge_json_command("navAuthoringReplayDirectJson", payload)
}

pub(crate) fn nav_authoring_export_direct(payload: &str) -> Result<String, String> {
    call_bridge_json_command("navAuthoringExportDirectJson", payload)
}

pub(crate) fn lan_discovery_start_window_direct(payload: &str) -> Result<String, String> {
    call_bridge_json_command("startLanDiscoveryWindowDirectJson", payload)
}

pub(crate) fn lan_discovery_stop_window_direct() -> Result<String, String> {
    call_bridge_json_query("stopLanDiscoveryWindowDirectJson")
}

pub(crate) fn lan_discovery_status_direct() -> Result<String, String> {
    call_bridge_json_query("lanDiscoveryStatusDirectJson")
}

pub(crate) fn current_network_fingerprint_direct_json() -> Result<String, String> {
    call_bridge_json_query("currentNetworkFingerprintJson")
}

pub(crate) fn update_remote_session_badge_direct(payload: &str) -> Result<(), String> {
    call_bridge_string_method("updateRemoteSessionBadgeJson", payload)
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

pub(crate) fn android_native_rebind_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

async fn query_native_controller_config_with_rotation_retry(
) -> Option<crate::fgaa_android_runtime::NativeControllerReady> {
    for attempt in 0..5 {
        let queried = tokio::task::spawn_blocking(native_controller_config_direct)
            .await
            .ok()?;
        match queried {
            Ok(ready) => return Some(ready),
            Err(err)
                if attempt < 4
                    && crate::fgaa_android_runtime::is_transient_rotation_config_error(&err) =>
            {
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
            Err(_) => return None,
        }
    }
    None
}

/// Transparently rebinds an ALREADY-bound idle `AndroidNative` controller when a
/// default-display orientation change (Portrait <-> Landscape) rotated `capture_session`.
/// Serialized via `android_native_rebind_lock()` so concurrent status polls / task launches
/// never race or double-rebind.
pub(crate) async fn maybe_rebind_rotated_android_native(
    app: &tauri::AppHandle,
    state: &std::sync::Arc<crate::commands::MaaState>,
    instance_id: &str,
) -> Result<bool, String> {
    let _guard = android_native_rebind_lock().lock().await;
    let (current_config, bound_backend, has_controller, native_capture_valid) = {
        let instances = state.instances.lock().map_err(|e| e.to_string())?;
        let Some(instance) = instances.get(instance_id) else {
            return Ok(false);
        };
        if instance.ensure_tasker_idle().is_err() {
            return Ok(false);
        }
        let has_controller = instance
            .controller
            .as_ref()
            .is_some_and(|controller| controller.connected());
        let native_capture_valid = instance.validate_native_capture().is_ok();
        let needs_check = matches!(
            instance.controller_config,
            Some(crate::commands::types::ControllerConfig::AndroidNative { .. })
        ) && (!has_controller || !native_capture_valid);
        if !needs_check {
            return Ok(false);
        }
        (
            instance.controller_config.clone(),
            instance.android_native_backend.clone(),
            has_controller,
            native_capture_valid,
        )
    };

    let Some(ready) = query_native_controller_config_with_rotation_retry().await else {
        return Ok(false);
    };
    let Some(new_config) = crate::fgaa_android_runtime::plan_android_native_rotation_rebind(
        current_config.as_ref(),
        bound_backend.as_deref(),
        has_controller,
        native_capture_valid,
        &ready,
    ) else {
        return Ok(false);
    };

    let app_config = app
        .state::<std::sync::Arc<crate::commands::AppConfigState>>()
        .inner()
        .clone();
    let cb_app = app.clone();
    let cb_instance = instance_id.to_owned();
    let conn_id = crate::commands::maa_core::connect_controller_impl(
        state.clone(),
        app_config,
        instance_id.to_owned(),
        new_config,
        std::sync::Arc::new(move |msg, detail| {
            crate::commands::utils::emit_callback_event(&cb_app, &cb_instance, msg, detail);
        }),
    )
    .await?;
    let controller = {
        let instances = state.instances.lock().map_err(|e| e.to_string())?;
        instances
            .get(instance_id)
            .and_then(|instance| instance.controller.clone())
            .ok_or_else(|| "Controller not connected".to_string())?
    };
    let status = tokio::task::spawn_blocking(move || controller.wait(conn_id))
        .await
        .map_err(|e| e.to_string())?;
    if status != maa_framework::MaaStatus::SUCCEEDED {
        return Err("Could not rebind rotated Android native controller".into());
    }
    crate::commands::utils::emit_state_changed(app, instance_id, "connected");
    Ok(true)
}

fn maybe_rebind_overlay_local_shizuku(
    app: &tauri::AppHandle,
    state: &std::sync::Arc<crate::commands::MaaState>,
    instance_id: &str,
) -> Result<(), (&'static str, String)> {
    tauri::async_runtime::block_on(async {
        let _guard = android_native_rebind_lock().lock().await;
        let (current_config, bound_backend, has_controller, native_capture_valid, instance_missing) = {
            let instances = state
                .instances
                .lock()
                .map_err(|e| ("launch_failed", e.to_string()))?;
            if let Some(instance) = instances.get(instance_id) {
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
                    instance.android_native_backend.clone(),
                    has_controller,
                    native_capture_valid,
                    false,
                )
            } else {
                (None, None, false, false, true)
            }
        };
        let Some(ready) = query_native_controller_config_with_rotation_retry().await else {
            return Ok(());
        };
        let new_config = crate::fgaa_android_runtime::plan_android_native_rotation_rebind(
            current_config.as_ref(),
            bound_backend.as_deref(),
            has_controller,
            native_capture_valid,
            &ready,
        )
        .or_else(|| {
            crate::fgaa_android_runtime::plan_overlay_local_shizuku_rebind(
                current_config.as_ref(),
                has_controller,
                native_capture_valid,
                &ready,
            )
        });
        let Some(new_config) = new_config else {
            return Ok(());
        };
        if instance_missing {
            let mut instances = state
                .instances
                .lock()
                .map_err(|e| ("launch_failed", e.to_string()))?;
            instances
                .entry(instance_id.to_owned())
                .or_insert_with(crate::commands::types::InstanceRuntime::default);
        }
        let app_config = app
            .state::<std::sync::Arc<crate::commands::AppConfigState>>()
            .inner()
            .clone();
        let cb_app = app.clone();
        let cb_instance = instance_id.to_owned();
        let conn_id = crate::commands::maa_core::connect_controller_impl(
            state.clone(),
            app_config,
            instance_id.to_owned(),
            new_config,
            std::sync::Arc::new(move |msg, detail| {
                crate::commands::utils::emit_callback_event(&cb_app, &cb_instance, msg, detail);
            }),
        )
        .await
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
        let status = tokio::task::spawn_blocking(move || controller.wait(conn_id))
            .await
            .map_err(|e| ("launch_failed", e.to_string()))?;
        if status != maa_framework::MaaStatus::SUCCEEDED {
            return Err((
                "connection_required",
                "Could not rebind local native controller".into(),
            ));
        }
        crate::commands::utils::emit_state_changed(app, instance_id, "connected");
        Ok(())
    })
}

fn submit_overlay(mut preset: crate::fgaa_overlay_launcher::OverlayPreset) -> Result<i64, (&'static str, String)> {
    let app = current_app().ok_or(("connection_required", "FGAA is not initialized".into()))?;
    let state = app.state::<std::sync::Arc<crate::commands::MaaState>>();
    maybe_rebind_overlay_local_shizuku(&app, state.inner(), &preset.instance_id)?;
    // Issue #23: Auto lazy-load MAA Resource Bundle whenever unmounted on cold-start overlay launch / detectPage.
    if let Err(error) = crate::commands::maa_agent::auto_prewarm_resource_for_instance(
        &app,
        state.inner(),
        &preset.instance_id,
        None,
    ) {
        log::warn!(
            "Overlay resource lazy-load failed for instance {}: {}",
            preset.instance_id,
            error
        );
        return Err(("launch_failed", error));
    }
    // Issue #24: Reload latest battle-library.json from disk on FGAA_Battle overlay launches.
    match crate::fgaa_overlay_launcher::refresh_selected_preset_from_disk(&mut preset) {
        Ok(true) => {
            let _ = crate::commands::utils::emit_to_webview_if_ready(
                &app,
                "fgaa-battle-library-disk-updated",
                serde_json::json!({
                    "instanceId": preset.instance_id,
                    "presetId": preset.id,
                }),
            );
        }
        Ok(false) => {}
        Err(error) => {
            log::warn!(
                "Overlay battle-library reload failed for preset {}: {}",
                preset.id,
                error
            );
            return Err(("launch_failed", error));
        }
    }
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
        let newly_cancelled = crate::task_cancellation::mark_requested_with_results(
            &mut runtime.task_run_state,
            &runtime.task_results,
        );
        crate::task_cancellation::mark_single_requested(&mut runtime.task_run_state, task);
        for cancelled_id in newly_cancelled {
            runtime.record_terminal_task(
                cancelled_id,
                crate::commands::types::TaskStatus::Stopped,
                None,
                Some("overlay_stop"),
                None,
            );
        }
        runtime.record_terminal_task(
            task,
            crate::commands::types::TaskStatus::Stopped,
            None,
            Some("overlay_stop"),
            None,
        );
        runtime.needs_cache_clear = true;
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
        let tasker = runtime.tasker.clone();
        runtime.poll_detection_with(
            task,
            cancel != 0,
            || {
                let tasker = tasker.as_ref().ok_or("Tasker not created")?;
                let detail = tasker.get_task_detail(task).map_err(|e| e.to_string())?;
                Ok(detail
                    .as_ref()
                    .map(crate::commands::types::NativeTaskSnapshot::from_detail))
            },
            || {
                let tasker = tasker.as_ref().ok_or("Tasker not created")?;
                tasker.post_stop().map(|_| ()).map_err(|e| e.to_string())
            },
        )
    })();
    let reply = match result { Ok(active) => serde_json::json!({"active":active}), Err(error) => serde_json::json!({"error":error}) };
    env.new_string(reply.to_string()).map(|s|s.into_raw()).unwrap_or(std::ptr::null_mut())
}

#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFgaBridge_launchCurrentPage(
    mut env: jni::JNIEnv,
    _object: JObject,
    revision: jni::sys::jlong,
    id: JString,
    options: JString,
    launch_id: JString,
) -> jni::sys::jstring {
    let result = (|| -> Result<(i64, Option<String>), (&'static str, String)> {
        let id = env
            .get_string(&id)
            .map(String::from)
            .map_err(|e| ("launch_failed", e.to_string()))?;
        let options = env
            .get_string(&options)
            .map(String::from)
            .map_err(|e| ("launch_failed", e.to_string()))?;
        let launch_id = if launch_id.is_null() {
            None
        } else {
            let raw = env
                .get_string(&launch_id)
                .map(String::from)
                .map_err(|e| ("launch_failed", e.to_string()))?;
            Some(
                crate::fgaa_overlay_options::validate_launch_id(&raw)
                    .map_err(|e| ("launch_failed", e))?,
            )
        };
        let revision =
            u64::try_from(revision).map_err(|e| ("configuration_changed", e.to_string()))?;
        let preset =
            crate::fgaa_overlay_launcher::launch(revision, &id, &options, launch_id.as_deref())?;
        let task = submit_overlay(preset)?;
        Ok((task, launch_id))
    })();
    let reply = match result {
        Ok((task, Some(launch_id))) => {
            serde_json::json!({"taskId": task, "launchId": launch_id})
        }
        Ok((task, None)) => serde_json::json!({"taskId": task}),
        Err((code, error)) => serde_json::json!({"code": code, "error": error}),
    };
    env.new_string(reply.to_string())
        .map(|s| s.into_raw())
        .unwrap_or(std::ptr::null_mut())
}

fn resolve_battle_launcher_storage_root() -> Option<std::path::PathBuf> {
    crate::agent_console::shared_runtime()
        .map(|rt| rt.paths.storage_root.clone())
        .or_else(|| crate::fgaa_storage::storage_root().ok())
}

#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFgaBridge_loadBattleLauncherOptionsJson(
    mut env: jni::JNIEnv,
    _object: JObject,
    preset_id: JString,
) -> jni::sys::jstring {
    let result = (|| -> Option<String> {
        let id: String = env.get_string(&preset_id).ok()?.into();
        let root = resolve_battle_launcher_storage_root()?;
        let opts =
            crate::agent_console::launcher_options::load_preset_options_if_present(&root, &id)
                .ok()??;
        serde_json::to_string(&opts).ok()
    })();
    match result {
        Some(json) => env
            .new_string(json)
            .map(|s| s.into_raw())
            .unwrap_or(std::ptr::null_mut()),
        None => std::ptr::null_mut(),
    }
}

#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFgaBridge_saveBattleLauncherOptionsJson(
    mut env: jni::JNIEnv,
    _object: JObject,
    preset_id: JString,
    options_json: JString,
) -> jni::sys::jboolean {
    let saved = (|| -> Result<bool, String> {
        let id: String = env
            .get_string(&preset_id)
            .map(String::from)
            .map_err(|e| e.to_string())?;
        let raw: String = env
            .get_string(&options_json)
            .map(String::from)
            .map_err(|e| e.to_string())?;
        let root = resolve_battle_launcher_storage_root()
            .ok_or_else(|| "Storage root unavailable".to_string())?;
        let opts: crate::agent_console::launcher_options::BattleLauncherOptions =
            serde_json::from_str(&raw)
                .map_err(|e| format!("Invalid BattleLauncherOptions JSON: {e}"))?;
        crate::agent_console::launcher_options::save_preset_options(&root, &id, opts)?;
        Ok(true)
    })();
    match saved {
        Ok(true) => 1u8,
        Ok(false) => 0u8,
        Err(err) => {
            log::warn!("saveBattleLauncherOptionsJson failed: {err}");
            0u8
        }
    }
}

#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFgaBridge_applyBattleLauncherConsumptionJson(
    mut env: jni::JNIEnv,
    _object: JObject,
    preset_id: JString,
    delta_json: JString,
) -> jni::sys::jstring {
    let result = (|| -> Result<String, String> {
        let id: String = env
            .get_string(&preset_id)
            .map(String::from)
            .map_err(|e| e.to_string())?;
        let raw: String = env
            .get_string(&delta_json)
            .map(String::from)
            .map_err(|e| e.to_string())?;
        let root = resolve_battle_launcher_storage_root()
            .ok_or_else(|| "Storage root unavailable".to_string())?;
        let delta: crate::agent_console::launcher_options::ConsumptionDelta =
            serde_json::from_str(&raw)
                .map_err(|e| format!("Invalid ConsumptionDelta JSON: {e}"))?;
        let updated =
            crate::agent_console::launcher_options::apply_consumption_delta(&root, &id, delta)?;
        serde_json::to_string(&updated).map_err(|e| e.to_string())
    })();
    match result {
        Ok(json) => env
            .new_string(json)
            .map(|s| s.into_raw())
            .unwrap_or(std::ptr::null_mut()),
        Err(err) => {
            log::warn!("applyBattleLauncherConsumptionJson failed: {err}");
            std::ptr::null_mut()
        }
    }
}

// null: unavailable; empty: external controller; five values: native capture
// `[session, generation, display_id, capture_width, capture_height]`.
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
        let snap = crate::fgaa_android_frames::native_snapshot()?;
        if snap.session != *capture_session { return None; }
        let values = [
            i64::from(snap.session),
            snap.generation,
            i64::from(snap.display_id),
            i64::from(snap.capture_width),
            i64::from(snap.capture_height),
        ];
        let array = env.new_long_array(values.len() as i32).ok()?;
        env.set_long_array_region(&array, 0, &values).ok()?;
        Some(array.into_raw())
    })();
    result.unwrap_or(std::ptr::null_mut())
}

// C4: null: unavailable; empty: external controller; seven values: native capture
// `[session, generation, display_id, capture_width, capture_height, display_width, display_height]`.
// Do not wait on an instance lock from a Maa callback.
#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFgaBridge_battleIdentity(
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
        let snap = crate::fgaa_android_frames::native_snapshot()?;
        if snap.session != *capture_session { return None; }
        let values = [
            i64::from(snap.session),
            snap.generation,
            i64::from(snap.display_id),
            i64::from(snap.capture_width),
            i64::from(snap.capture_height),
            i64::from(snap.display_width),
            i64::from(snap.display_height),
        ];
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
        .filter(|snap| snap.session == session)
        .map(|snap| snap.generation)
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
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFgaBridge_notifyTrimMemory(
    _env: jni::JNIEnv,
    _object: JObject,
    level: jni::sys::jint,
) -> jni::sys::jboolean {
    u8::from(crate::chaldea_data::handle_android_trim_memory(level))
}

#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFgaBridge_notifyProactiveBattleMemoryTrim(
    _env: jni::JNIEnv,
    _object: JObject,
) -> jni::sys::jboolean {
    u8::from(crate::chaldea_data::handle_android_proactive_battle_trim())
}

#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFgaBridge_purgeNativeHeap(
    _env: jni::JNIEnv,
    _object: JObject,
) -> jni::sys::jboolean {
    u8::from(crate::commands::utils::purge_android_native_heap())
}

#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFgaBridge_nativeHeapAllocatorStatsJson(
    env: jni::JNIEnv,
    _object: JObject,
) -> jni::sys::jstring {
    crate::commands::utils::native_heap_allocator_stats_json()
        .and_then(|json| env.new_string(json).ok())
        .map(|s| s.into_raw())
        .unwrap_or(std::ptr::null_mut())
}

#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFgaBridge_notifyWebViewLifecycle(
    _env: jni::JNIEnv,
    _object: JObject,
    attached: jni::sys::jboolean,
    reclaim_intentional: jni::sys::jboolean,
) {
    let is_attached = attached != 0;
    let is_reclaim_intentional = reclaim_intentional != 0;
    log::info!(
        "[android-lifecycle] notifyWebViewLifecycle(attached={}, reclaim_intentional={})",
        is_attached,
        is_reclaim_intentional
    );
    crate::commands::utils::set_android_webview_lifecycle(is_attached, is_reclaim_intentional);
    if !is_attached {
        on_webview_detached_or_reclaimed();
    }
}

#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFgaBridge_revokeRemoteAgentSessions(
    mut env: jni::JNIEnv,
    _object: JObject,
    instance: JString,
    session_id: JString,
) -> jni::sys::jstring {
    let reply = (|| -> Result<serde_json::Value, String> {
        let instance_str = env
            .get_string(&instance)
            .map(String::from)
            .unwrap_or_default();
        let session_str = env
            .get_string(&session_id)
            .map(String::from)
            .unwrap_or_default();
        let Some(rt) = crate::agent_console::shared_runtime() else {
            return Ok(serde_json::json!({ "ok": true, "revokedCount": 0, "runtimeReady": false }));
        };
        let target_instance = if instance_str.trim().is_empty() {
            "default"
        } else {
            instance_str.trim()
        };
        let revoked_count = if !session_str.trim().is_empty() {
            let revoked = rt.revoke_session_and_leases(session_str.trim())?;
            usize::from(revoked)
        } else {
            let active_ids: Vec<String> = rt
                .auth
                .list_sessions()
                .into_iter()
                .filter(|s| !s.revoked)
                .map(|s| s.session_id)
                .collect();
            let mut count = 0usize;
            for sid in active_ids {
                if rt.revoke_session_and_leases(&sid).unwrap_or(false) {
                    count += 1;
                }
            }
            count
        };
        let report = rt.local_takeover(target_instance);
        Ok(serde_json::json!({
            "ok": true,
            "revokedCount": revoked_count,
            "newControlEpoch": report.new_control_epoch,
            "hostRevocationMicros": report.host_revocation_micros,
        }))
    })();
    let payload = match reply {
        Ok(data) => data,
        Err(error) => serde_json::json!({ "ok": false, "error": error }),
    };
    env.new_string(payload.to_string())
        .map(|s| s.into_raw())
        .unwrap_or(std::ptr::null_mut())
}

#[no_mangle]
pub extern "system" fn Java_io_github_heptagon196_fgaa_NativeFgaBridge_emit(
    mut env: jni::JNIEnv, _object: JObject, instance: JString, line: JString,
) {
    let result = (|| -> jni::errors::Result<()> {
        let instance: String = env.get_string(&instance)?.into();
        let line: String = env.get_string(&line)?.into();
        // Feed TaskEvents into host-authoritative RunSnapshotStore BEFORE GUI broadcast so
        // headless Android background runs stay authoritative even when WebView is destroyed.
        if let Some(rt) = crate::agent_console::shared_runtime() {
            rt.observe_task_event_line(&instance, &line);
            crate::agent_console::commands::drain_and_dispatch_pending_stop_trigger(
                &instance,
                current_app().as_ref(),
            );
        }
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
    let _nav_lease = crate::navigation_packs::leases::NavigationLeaseGuard::acquire_default(format!(
        "android-run-{instance}-{}",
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
    ensure_app_handle_stored(app);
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


