#[cfg(target_os = "android")]
use tauri::Manager;

#[cfg(target_os = "android")]
struct AndroidRuntime(tauri::plugin::PluginHandle<tauri::Wry>);

#[cfg(target_os = "android")]
static NATIVE_APP: std::sync::RwLock<Option<tauri::AppHandle>> = std::sync::RwLock::new(None);

#[cfg(target_os = "android")]
fn current_native_app() -> Option<tauri::AppHandle> {
    NATIVE_APP.read().ok().and_then(|slot| slot.clone())
}

#[cfg(target_os = "android")]
pub(crate) fn release_input(generation: i64) -> Result<(), String> {
    match crate::fgaa_android_host::release_native_touches_direct(generation) {
        Ok(()) => Ok(()),
        Err(direct_err) => {
            let Some(app) = current_native_app() else { return Err(direct_err); };
            app.state::<AndroidRuntime>().0
                .run_mobile_plugin::<serde_json::Value>("releaseNativeTouches", serde_json::json!({ "generation": generation }))
                .map(|_| ()).map_err(|error| format!("{direct_err}; plugin fallback: {error}"))
        }
    }
}

#[cfg(target_os = "android")]
pub(crate) fn revoke_input(session: i32) -> Option<i64> {
    let generation = crate::fgaa_android_frames::revoke_session(session)?;
    // Revocation is synchronous; cleanup never blocks the UI or an instance lock,
    // and runs directly via NativeFgaBridge JNI so it works even after MainActivity.onDestroy().
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(error) = release_input(generation) {
            log::warn!("Native touch cleanup failed: {error}");
        }
    });
    Some(generation)
}

#[cfg(any(target_os = "android", test))]
#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
pub(crate) struct NativeControllerReady {
    pub(crate) library_path: String,
    pub(crate) session: i32,
    pub(crate) width: i32,
    pub(crate) height: i32,
    pub(crate) display_id: i32,
    #[serde(default)]
    pub(crate) orientation: Option<i32>,
    #[serde(default)]
    pub(crate) backend: Option<String>,
}

#[cfg(any(target_os = "android", test))]
pub(crate) fn parse_native_controller_config_json(
    raw: &str,
) -> Result<NativeControllerReady, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Native controller configuration is unavailable".into());
    }
    let value: serde_json::Value = serde_json::from_str(trimmed)
        .map_err(|error| format!("Invalid native controller config JSON: {error}"))?;
    if let Some(error) = value
        .get("error")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Err(error.to_string());
    }
    serde_json::from_value(value)
        .map_err(|error| format!("Invalid native controller config fields: {error}"))
}

#[cfg(any(target_os = "android", test))]
pub(crate) fn plan_overlay_local_shizuku_rebind(
    current_config: Option<&crate::commands::types::ControllerConfig>,
    has_controller: bool,
    native_capture_valid: bool,
    ready: &NativeControllerReady,
) -> Option<crate::commands::types::ControllerConfig> {
    let (eligible, display_short_side) = match current_config {
        None => (true, None),
        Some(crate::commands::types::ControllerConfig::AndroidNative {
            display_short_side,
            ..
        }) => (!has_controller || !native_capture_valid, *display_short_side),
        Some(_) => (false, None),
    };
    if !eligible {
        return None;
    }
    if ready.backend.as_deref() != Some("LOCAL_SHIZUKU")
        || ready.session < 0
        || ready.display_id != 0
        || ready.width <= 0
        || ready.height <= 0
        || ready.library_path.trim().is_empty()
    {
        return None;
    }
    Some(crate::commands::types::ControllerConfig::AndroidNative {
        capture_session: ready.session,
        display_short_side,
    })
}

#[cfg(any(target_os = "android", test))]
fn validate_native_controller_ready(
    ready: NativeControllerReady,
    expected_session: i32,
) -> Result<(NativeControllerReady, u32), String> {
    if ready.session != expected_session {
        return Err("Screen capture session changed; reconnect".into());
    }
    if ready.library_path.trim().is_empty() {
        return Err("Android native library path is missing".into());
    }
    if ready.width <= 0 || ready.height <= 0 {
        return Err("Invalid capture resolution".into());
    }
    let display_id = u32::try_from(ready.display_id).map_err(|_| "Invalid capture display")?;
    match ready.backend.as_deref() {
        Some("VIRTUAL_SHIZUKU") if display_id == 0 => {
            return Err("Virtual capture backend requires a non-default display".into());
        }
        Some("LOCAL_SHIZUKU" | "LOCAL_ACCESSIBILITY") if display_id != 0 => {
            return Err("Local capture backend requires default display".into());
        }
        _ => {}
    }
    Ok((ready, display_id))
}

#[cfg(target_os = "android")]
pub(crate) fn controller_config(session: i32) -> Result<maa_framework::common::AndroidNativeControllerConfig, String> {
    let ready = match crate::fgaa_android_host::native_controller_config_direct() {
        Ok(ready) => ready,
        Err(direct_err) => {
            let Some(app) = current_native_app() else { return Err(direct_err); };
            app.state::<AndroidRuntime>().0
                .run_mobile_plugin::<NativeControllerReady>("nativeControllerConfig", serde_json::json!({}))
                .map_err(|error| format!("{direct_err}; plugin fallback: {error}"))?
        }
    };
    let (ready, display_id) = validate_native_controller_ready(ready, session)?;
    crate::fgaa_android_frames::bind_session(session)?;
    Ok(maa_framework::common::AndroidNativeControllerConfig {
        library_path: ready.library_path,
        screen_resolution: maa_framework::common::AndroidScreenResolution { width: ready.width, height: ready.height },
        display_id: Some(display_id), force_stop: Some(false),
    })
}

// Called by Maa's controller worker, never by the Android UI thread.
// Routes directly via NativeFgaBridge JNI so background runs continue even when MainActivity is destroyed.
#[cfg(target_os = "android")]
pub(crate) fn native_touch(args: serde_json::Value) -> Result<(), String> {
    let direct = if args["method"] == 1 {
        crate::fgaa_android_host::native_start_game_direct(&args)
    } else {
        crate::fgaa_android_host::native_touch_direct(&args)
    };
    match direct {
        Ok(()) => Ok(()),
        Err(direct_err) => {
            let Some(app) = current_native_app() else { return Err(direct_err); };
            let command = if args["method"] == 1 { "nativeStartGame" } else { "nativeTouch" };
            app.state::<AndroidRuntime>()
                .0
                .run_mobile_plugin::<serde_json::Value>(command, args)
                .map(|_| ())
                .map_err(|error| format!("{direct_err}; plugin fallback: {error}"))
        }
    }
}

#[cfg(target_os = "android")]
pub fn init() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("fgaa-android-runtime")
        .setup(|app, api| {
            let handle = api.register_android_plugin("io.github.heptagon196.fgaa", "AndroidRuntimePlugin")?;
            app.manage(AndroidRuntime(handle));
            if let Ok(mut slot) = NATIVE_APP.write() {
                *slot = Some(app.clone());
            }
            crate::fgaa_android_host::attach_app(app);
            Ok(())
        })
        .build()
}

#[cfg(target_os = "android")]
pub async fn library_directory(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    #[derive(serde::Deserialize)]
    struct Directory {
        path: String,
    }
    let result: Directory = app
        .state::<AndroidRuntime>()
        .0
        .run_mobile_plugin_async("libraryDirectory", serde_json::json!({}))
        .await
        .map_err(|error| error.to_string())?;
    if result.path.is_empty() {
        return Err("Android native library directory unavailable".into());
    }
    Ok(result.path.into())
}

pub(crate) async fn invoke_input(
    app: &tauri::AppHandle,
    command: &str,
    args: serde_json::Value,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        app.state::<AndroidRuntime>()
            .0
            .run_mobile_plugin_async(command, args)
            .await
            .map_err(|error| error.to_string())
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, command, args);
        Err("Local input requires Android".into())
    }
}

#[tauri::command]
pub async fn fgaa_android_capture_status(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    invoke_input(&app, "captureStatus", serde_json::json!({})).await
}
#[tauri::command]
pub async fn fgaa_android_capture_start(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    invoke_input(&app, "startCapture", serde_json::json!({})).await
}
#[tauri::command]
pub async fn fgaa_android_capture_stop(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    invoke_input(&app, "stopCapture", serde_json::json!({})).await
}

#[tauri::command]
pub async fn fgaa_android_capture_preview(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    invoke_input(&app, "capturePreview", serde_json::json!({})).await
}

#[tauri::command]
pub async fn fgaa_android_input_status(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    invoke_input(&app, "inputStatus", serde_json::json!({})).await
}
#[tauri::command]
pub async fn fgaa_android_input_settings(
    app: tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    invoke_input(&app, "openInputSettings", serde_json::json!({})).await
}
#[tauri::command]
pub async fn fgaa_android_gesture(
    app: tauri::AppHandle,
    args: serde_json::Value,
) -> Result<serde_json::Value, String> {
    invoke_input(&app, "gesture", args).await
}

#[tauri::command]
pub async fn fgaa_android_touch(app: tauri::AppHandle, args: serde_json::Value) -> Result<serde_json::Value, String> {
    invoke_input(&app, "touch", args).await
}

#[tauri::command]
pub async fn fgaa_android_release_touches(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    invoke_input(&app, "releaseTouches", serde_json::json!({})).await
}

#[tauri::command]
pub async fn fgaa_android_system_theme(app: tauri::AppHandle, dark: bool) -> Result<serde_json::Value, String> {
    invoke_input(&app, "systemTheme", serde_json::json!({ "dark": dark })).await
}

#[tauri::command]
pub async fn fgaa_android_shizuku_status(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    invoke_input(&app, "shizukuStatus", serde_json::json!({})).await
}

#[tauri::command]
pub async fn fgaa_android_shizuku_request(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    invoke_input(&app, "shizukuRequest", serde_json::json!({})).await
}

fn local_shizuku_start_payload(
    preferred_tier: Option<i32>,
    foreground_app_guard_enabled: Option<bool>,
    target_package: Option<String>,
) -> serde_json::Value {
    let mut map = serde_json::Map::new();
    if let Some(tier) = preferred_tier {
        map.insert("preferredTier".into(), serde_json::json!(tier));
    }
    if let Some(enabled) = foreground_app_guard_enabled {
        map.insert(
            "foregroundAppGuardEnabled".into(),
            serde_json::json!(enabled),
        );
    }
    if let Some(pkg) = target_package {
        map.insert("targetPackage".into(), serde_json::json!(pkg.trim()));
    }
    serde_json::Value::Object(map)
}

#[tauri::command]
pub async fn fgaa_android_local_shizuku_status(
    app: tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    invoke_input(&app, "localShizukuStatus", serde_json::json!({})).await
}

#[tauri::command]
pub async fn fgaa_android_local_shizuku_start(
    app: tauri::AppHandle,
    preferred_tier: Option<i32>,
    foreground_app_guard_enabled: Option<bool>,
    target_package: Option<String>,
) -> Result<serde_json::Value, String> {
    let payload =
        local_shizuku_start_payload(preferred_tier, foreground_app_guard_enabled, target_package);
    invoke_input(&app, "startLocalShizuku", payload).await
}

#[tauri::command]
pub async fn fgaa_android_local_shizuku_stop(
    app: tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    invoke_input(&app, "stopLocalShizuku", serde_json::json!({})).await
}

#[tauri::command]
pub async fn fgaa_android_overlay_permission_status(
    app: tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    invoke_input(&app, "overlayPermissionStatus", serde_json::json!({})).await
}

#[tauri::command]
pub async fn fgaa_android_open_overlay_settings(
    app: tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    invoke_input(&app, "openOverlaySettings", serde_json::json!({})).await
}

#[tauri::command]
pub async fn fgaa_android_grant_overlay_via_shizuku(
    app: tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    invoke_input(&app, "grantOverlayViaShizuku", serde_json::json!({})).await
}

#[tauri::command]
pub async fn fgaa_android_virtual_status(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    invoke_input(&app, "virtualStatus", serde_json::json!({})).await
}
#[tauri::command]
pub async fn fgaa_android_virtual_connect(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    invoke_input(&app, "virtualConnect", serde_json::json!({})).await
}
#[tauri::command]
pub async fn fgaa_android_virtual_disconnect(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    invoke_input(&app, "virtualDisconnect", serde_json::json!({})).await
}
fn virtual_create_payload(width: u32, height: u32, density: u32, compatible_only: Option<bool>) -> serde_json::Value {
    serde_json::json!({
        "width": width,
        "height": height,
        "density": density,
        "compatibleOnly": compatible_only.unwrap_or(false),
    })
}

#[tauri::command]
pub async fn fgaa_android_virtual_create(
    app: tauri::AppHandle,
    width: u32,
    height: u32,
    density: u32,
    compatible_only: Option<bool>,
) -> Result<serde_json::Value, String> {
    invoke_input(&app, "virtualCreate", virtual_create_payload(width, height, density, compatible_only)).await
}
#[tauri::command]
pub async fn fgaa_android_virtual_release(app: tauri::AppHandle, generation: i64) -> Result<serde_json::Value, String> {
    invoke_input(&app, "virtualRelease", serde_json::json!({ "generation": generation })).await
}

#[tauri::command]
pub async fn fgaa_android_virtual_frame(app: tauri::AppHandle, generation: i64) -> Result<serde_json::Value, String> {
    invoke_input(&app, "virtualFrame", serde_json::json!({ "generation": generation })).await
}

#[tauri::command]
pub async fn fgaa_android_virtual_touch(app: tauri::AppHandle, generation: i64, method: i32, contact: i32, x: i32, y: i32, width: i32, height: i32) -> Result<serde_json::Value, String> {
    invoke_input(&app, "virtualTouch", serde_json::json!({ "generation": generation, "method": method, "contact": contact, "x": x, "y": y, "width": width, "height": height })).await
}

#[tauri::command]
pub async fn fgaa_android_virtual_cancel_touches(app: tauri::AppHandle, generation: i64) -> Result<serde_json::Value, String> {
    invoke_input(&app, "virtualCancelTouches", serde_json::json!({ "generation": generation })).await
}

#[tauri::command]
pub async fn fgaa_android_virtual_capture_start(app: tauri::AppHandle, generation: i64) -> Result<serde_json::Value, String> {
    invoke_input(&app, "virtualCaptureStart", serde_json::json!({ "generation": generation })).await
}
#[tauri::command]
pub async fn fgaa_android_virtual_capture_stop(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    invoke_input(&app, "virtualCaptureStop", serde_json::json!({})).await
}
#[tauri::command]
pub async fn fgaa_android_virtual_capture_status(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    invoke_input(&app, "virtualCaptureStatus", serde_json::json!({})).await
}

#[tauri::command]
pub async fn fgaa_android_virtual_games(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    invoke_input(&app, "virtualGames", serde_json::json!({})).await
}
#[tauri::command]
pub async fn fgaa_android_virtual_launch_game(app: tauri::AppHandle, generation: i64, package_name: String) -> Result<serde_json::Value, String> {
    invoke_input(&app, "virtualLaunchGame", serde_json::json!({ "generation": generation, "packageName": package_name })).await
}

fn export_diagnostics_payload(
    include_screenshot: Option<bool>,
    resource_version: Option<String>,
    task_phase: Option<String>,
    stop_reason: Option<String>,
) -> serde_json::Value {
    serde_json::json!({
        "includeScreenshot": include_screenshot.unwrap_or(false),
        "resourceVersion": resource_version.unwrap_or_default(),
        "taskPhase": task_phase.unwrap_or_default(),
        "stopReason": stop_reason.unwrap_or_default(),
    })
}

fn check_resource_update_payload(
    manual: Option<bool>,
    update_source_url: Option<String>,
    chaldea_data_version: Option<String>,
    maa_runtime_version: Option<String>,
) -> serde_json::Value {
    serde_json::json!({
        "manual": manual.unwrap_or(false),
        "updateSourceUrl": update_source_url.unwrap_or_default(),
        "chaldeaDataVersion": chaldea_data_version.unwrap_or_default(),
        "maaRuntimeVersion": maa_runtime_version.unwrap_or_default(),
    })
}

#[tauri::command]
pub async fn fgaa_android_tap_telemetry_status(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    invoke_input(&app, "tapTelemetryStatus", serde_json::json!({})).await
}
#[tauri::command]
pub async fn fgaa_android_set_tap_timing_experiment(app: tauri::AppHandle, mode: String) -> Result<serde_json::Value, String> {
    invoke_input(&app, "setTapTimingExperiment", serde_json::json!({ "mode": mode })).await
}
#[tauri::command]
pub async fn fgaa_android_reset_tap_telemetry(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    invoke_input(&app, "resetTapTelemetry", serde_json::json!({})).await
}

#[tauri::command]
pub async fn fgaa_android_screensaver_status(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    invoke_input(&app, "screensaverStatus", serde_json::json!({})).await
}
#[tauri::command]
pub async fn fgaa_android_screensaver_start(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    invoke_input(&app, "screensaverStart", serde_json::json!({})).await
}
#[tauri::command]
pub async fn fgaa_android_screensaver_stop(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    invoke_input(&app, "screensaverStop", serde_json::json!({})).await
}

#[tauri::command]
pub async fn fgaa_android_export_diagnostics(
    app: tauri::AppHandle,
    include_screenshot: Option<bool>,
    resource_version: Option<String>,
    task_phase: Option<String>,
    stop_reason: Option<String>,
) -> Result<serde_json::Value, String> {
    let payload = export_diagnostics_payload(include_screenshot, resource_version, task_phase, stop_reason);
    invoke_input(&app, "exportDiagnostics", payload).await
}

#[tauri::command]
pub async fn fgaa_android_component_versions(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    invoke_input(&app, "componentVersions", serde_json::json!({})).await
}
#[tauri::command]
pub async fn fgaa_android_repair_automation_resources(app: tauri::AppHandle, bundle_path: String) -> Result<serde_json::Value, String> {
    invoke_input(&app, "repairAutomationResources", serde_json::json!({ "bundlePath": bundle_path })).await
}
#[tauri::command]
pub async fn fgaa_android_rollback_automation_resources(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    invoke_input(&app, "rollbackAutomationResources", serde_json::json!({})).await
}
fn task_supervisor_cancel_payload(reason: Option<String>) -> serde_json::Value {
    let resolved = reason
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "user_requested".to_string());
    serde_json::json!({
        "reason": resolved,
    })
}

#[tauri::command]
pub async fn fgaa_android_check_automation_resource_update(
    app: tauri::AppHandle,
    manual: Option<bool>,
    update_source_url: Option<String>,
    chaldea_data_version: Option<String>,
    maa_runtime_version: Option<String>,
) -> Result<serde_json::Value, String> {
    let payload = check_resource_update_payload(manual, update_source_url, chaldea_data_version, maa_runtime_version);
    invoke_input(&app, "checkAutomationResourceUpdate", payload).await
}

#[tauri::command]
pub async fn fgaa_android_task_supervisor_status(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    invoke_input(&app, "taskSupervisorStatus", serde_json::json!({})).await
}

#[tauri::command]
pub async fn fgaa_android_task_supervisor_cancel(
    app: tauri::AppHandle,
    reason: Option<String>,
) -> Result<serde_json::Value, String> {
    let payload = task_supervisor_cancel_payload(reason);
    invoke_input(&app, "taskSupervisorCancel", payload).await
}

fn validate_overlay_server(server: &str) -> Result<String, String> {
    let trimmed = server.trim();
    if matches!(trimmed, "Cn" | "Tw" | "Jp" | "Jp BFGO" | "En" | "En BFGO" | "Kr") {
        Ok(trimmed.to_string())
    } else {
        Err(format!("Unsupported FGA overlay server: {trimmed}"))
    }
}

#[tauri::command]
pub async fn fgaa_android_get_overlay_server(
    app: tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    invoke_input(&app, "getOverlayServer", serde_json::json!({})).await
}

#[tauri::command]
pub async fn fgaa_android_set_overlay_server(
    app: tauri::AppHandle,
    server: String,
) -> Result<serde_json::Value, String> {
    let validated = validate_overlay_server(&server)?;
    invoke_input(&app, "setOverlayServer", serde_json::json!({ "server": validated })).await
}

#[tauri::command]
pub async fn fgaa_android_pi_capabilities(
    app: tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let direct = tokio::task::spawn_blocking(crate::fgaa_android_host::probe_headless_pi_capabilities)
            .await
            .map_err(|e| e.to_string())?;
        if let Ok(raw) = direct {
            if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw) {
                return Ok(parsed);
            }
        }
        invoke_input(&app, "piCapabilities", serde_json::json!({})).await
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Err("Android headless Pi runtime requires Android".into())
    }
}

#[tauri::command]
pub async fn fgaa_android_pi_recovery_status(
    app: tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let direct = tokio::task::spawn_blocking(crate::fgaa_android_host::headless_pi_recovery_status)
            .await
            .map_err(|e| e.to_string())?;
        if let Ok(raw) = direct {
            if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw) {
                return Ok(parsed);
            }
        }
        invoke_input(&app, "piRecoveryStatus", serde_json::json!({})).await
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Err("Android headless Pi runtime requires Android".into())
    }
}

#[tauri::command]
pub async fn fgaa_android_pi_trigger_recovery(
    app: tauri::AppHandle,
    request: serde_json::Value,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let payload = request.to_string();
        let payload_direct = payload.clone();
        let direct = tokio::task::spawn_blocking(move || {
            crate::fgaa_android_host::headless_pi_trigger_recovery(&payload_direct)
        })
        .await
        .map_err(|e| e.to_string())?;
        if let Ok(raw) = direct {
            if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw) {
                return Ok(parsed);
            }
        }
        invoke_input(&app, "piTriggerRecovery", serde_json::json!({ "requestJson": payload })).await
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, request);
        Err("Android headless Pi runtime requires Android".into())
    }
}

#[tauri::command]
pub async fn fgaa_android_pi_cancel_recovery(
    app: tauri::AppHandle,
    reason: Option<String>,
) -> Result<serde_json::Value, String> {
    let resolved = reason
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "user_requested".to_string());
    #[cfg(target_os = "android")]
    {
        let reason_direct = resolved.clone();
        let direct = tokio::task::spawn_blocking(move || {
            crate::fgaa_android_host::headless_pi_cancel_recovery(&reason_direct)
        })
        .await
        .map_err(|e| e.to_string())?;
        if let Ok(raw) = direct {
            if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw) {
                return Ok(parsed);
            }
        }
        invoke_input(&app, "piCancelRecovery", serde_json::json!({ "reason": resolved })).await
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, resolved);
        Err("Android headless Pi runtime requires Android".into())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkStatusPayload {
    pub online: bool,
    pub metered: bool,
    pub transport: String,
    pub source: String,
}

impl NetworkStatusPayload {
    pub fn desktop() -> Self {
        Self {
            online: true,
            metered: false,
            transport: "desktop".to_string(),
            source: "desktop".to_string(),
        }
    }
}

#[tauri::command]
pub async fn fgaa_network_status(app: tauri::AppHandle) -> Result<NetworkStatusPayload, String> {
    #[cfg(target_os = "android")]
    {
        let raw = invoke_input(&app, "networkStatus", serde_json::json!({})).await?;
        serde_json::from_value::<NetworkStatusPayload>(raw)
            .map_err(|error| format!("Invalid Android network status payload: {error}"))
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Ok(NetworkStatusPayload::desktop())
    }
}

#[cfg(target_os = "android")]
pub(crate) async fn open_recording(app: &tauri::AppHandle, name: &str) -> Result<(), String> {
    invoke_input(app, "openRecording", serde_json::json!({ "name": name })).await.map(|_| ())
}

#[cfg(target_os = "android")]
pub(crate) async fn set_paused(app: &tauri::AppHandle, instance_id: &str, native_task_id: i64, paused: bool) -> Result<(), String> {
    invoke_input(app, "setFgaPaused", serde_json::json!({"instanceId":instance_id,"nativeTaskId":native_task_id,"paused":paused})).await.map(|_| ())
}

#[cfg(target_os = "android")]
pub(crate) async fn set_stop_after_run(app: &tauri::AppHandle, instance_id: &str, native_task_id: i64, enabled: bool) -> Result<(), String> {
    invoke_input(app, "setFgaStopAfterRun", serde_json::json!({"instanceId":instance_id,"nativeTaskId":native_task_id,"enabled":enabled})).await.map(|_| ())
}

/// Propagate the currently effective Avatar Vision directory (OTA active or bundled fallback)
/// into Android `NativeFgaBridge` so `System.getProperty("fgaa.avatarVisionDir")` stays current.
pub(crate) fn sync_avatar_vision_directory() {
    #[cfg(target_os = "android")]
    {
        let effective = crate::avatar_vision_ota::resolve_effective_avatar_vision_dir_default();
        if let Err(err) = crate::fgaa_android_host::set_avatar_vision_directory(effective.as_deref()) {
            log::debug!("Deferred Android avatar vision dir sync: {err}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diagnostics_payload_matches_kotlin_invoke_arg_casing() {
        let defaults = export_diagnostics_payload(None, None, None, None);
        assert_eq!(
            defaults,
            serde_json::json!({
                "includeScreenshot": false,
                "resourceVersion": "",
                "taskPhase": "",
                "stopReason": "",
            })
        );
        let custom = export_diagnostics_payload(
            Some(true),
            Some("2026.12.19".into()),
            Some("running".into()),
            Some("user_stop".into()),
        );
        assert_eq!(custom["includeScreenshot"], true);
        assert_eq!(custom["resourceVersion"], "2026.12.19");
        assert_eq!(custom["taskPhase"], "running");
        assert_eq!(custom["stopReason"], "user_stop");
    }

    #[test]
    fn resource_update_payload_matches_kotlin_invoke_arg_casing() {
        let startup = check_resource_update_payload(None, None, None, None);
        assert_eq!(
            startup,
            serde_json::json!({
                "manual": false,
                "updateSourceUrl": "",
                "chaldeaDataVersion": "",
                "maaRuntimeVersion": "",
            })
        );
        let manual = check_resource_update_payload(
            Some(true),
            Some("https://example.invalid/manifest.json".into()),
            Some("2026.12.19".into()),
            Some("6.1.0-rc.1".into()),
        );
        assert_eq!(manual["manual"], true);
        assert_eq!(manual["updateSourceUrl"], "https://example.invalid/manifest.json");
        assert_eq!(manual["chaldeaDataVersion"], "2026.12.19");
        assert_eq!(manual["maaRuntimeVersion"], "6.1.0-rc.1");
    }

    #[test]
    fn task_supervisor_cancel_payload_defaults_and_preserves_reason() {
        assert_eq!(
            task_supervisor_cancel_payload(None),
            serde_json::json!({ "reason": "user_requested" })
        );
        assert_eq!(
            task_supervisor_cancel_payload(Some("   ".into())),
            serde_json::json!({ "reason": "user_requested" })
        );
        assert_eq!(
            task_supervisor_cancel_payload(Some("notification_stop_task".into())),
            serde_json::json!({ "reason": "notification_stop_task" })
        );
    }

    #[test]
    fn virtual_create_payload_defaults_compatible_only_to_false() {
        assert_eq!(
            virtual_create_payload(1280, 720, 240, None),
            serde_json::json!({
                "width": 1280,
                "height": 720,
                "density": 240,
                "compatibleOnly": false,
            })
        );
        assert_eq!(
            virtual_create_payload(0, 0, 0, Some(true)),
            serde_json::json!({
                "width": 0,
                "height": 0,
                "density": 0,
                "compatibleOnly": true,
            })
        );
    }

    #[test]
    fn overlay_server_validation_accepts_all_seven_servers() {
        for s in ["Cn", "Tw", "Jp", "Jp BFGO", "En", "En BFGO", "Kr"] {
            assert_eq!(validate_overlay_server(s).unwrap(), s);
        }
        assert!(validate_overlay_server("").is_err());
        assert!(validate_overlay_server("Unknown").is_err());
    }

    #[test]
    fn local_shizuku_start_payload_omits_unset_fields_and_forwards_camel_case() {
        assert_eq!(
            local_shizuku_start_payload(None, None, None),
            serde_json::json!({})
        );
        assert_eq!(
            local_shizuku_start_payload(
                Some(2),
                Some(false),
                Some("  com.bilibili.fatego  ".into()),
            ),
            serde_json::json!({
                "preferredTier": 2,
                "foregroundAppGuardEnabled": false,
                "targetPackage": "com.bilibili.fatego",
            })
        );
        assert_eq!(
            local_shizuku_start_payload(Some(0), Some(true), None),
            serde_json::json!({
                "preferredTier": 0,
                "foregroundAppGuardEnabled": true,
            })
        );
    }

    #[test]
    fn native_controller_ready_handles_local_shizuku_virtual_and_legacy_payloads() {
        let local_shizuku: NativeControllerReady = serde_json::from_value(serde_json::json!({
            "library_path": "/data/app/lib/arm64/libmxu_lib.so",
            "session": 7,
            "width": 1920,
            "height": 1080,
            "display_id": 0,
            "orientation": 1,
            "backend": "LOCAL_SHIZUKU",
        }))
        .unwrap();
        let (validated, display_id) = validate_native_controller_ready(local_shizuku, 7).unwrap();
        assert_eq!(display_id, 0);
        assert_eq!(validated.orientation, Some(1));
        assert_eq!(validated.backend.as_deref(), Some("LOCAL_SHIZUKU"));

        let virtual_payload: NativeControllerReady = serde_json::from_value(serde_json::json!({
            "library_path": "/data/app/lib/arm64/libmxu_lib.so",
            "session": 9,
            "width": 1280,
            "height": 720,
            "display_id": 12,
            "orientation": 0,
            "backend": "VIRTUAL_SHIZUKU",
            "active": true,
            "draining": false,
            "error": "",
        }))
        .unwrap();
        let (_, virtual_display_id) = validate_native_controller_ready(virtual_payload, 9).unwrap();
        assert_eq!(virtual_display_id, 12);

        let legacy: NativeControllerReady = serde_json::from_value(serde_json::json!({
            "library_path": "/data/app/lib/arm64/libmxu_lib.so",
            "session": 3,
            "width": 1920,
            "height": 1080,
            "display_id": 0,
        }))
        .unwrap();
        let (legacy_validated, legacy_display_id) =
            validate_native_controller_ready(legacy, 3).unwrap();
        assert_eq!(legacy_display_id, 0);
        assert_eq!(legacy_validated.orientation, None);
        assert_eq!(legacy_validated.backend, None);
    }

    #[test]
    fn native_controller_ready_rejects_mismatched_display_session_or_resolution() {
        let base = |session: i32, display_id: i32, width: i32, height: i32, backend: Option<&str>| {
            NativeControllerReady {
                library_path: "/data/app/lib/arm64/libmxu_lib.so".into(),
                session,
                width,
                height,
                display_id,
                orientation: Some(0),
                backend: backend.map(str::to_string),
            }
        };
        assert!(validate_native_controller_ready(base(2, 0, 1920, 1080, Some("LOCAL_SHIZUKU")), 1).is_err());
        assert!(validate_native_controller_ready(base(1, 0, 1920, 1080, Some("VIRTUAL_SHIZUKU")), 1).is_err());
        assert!(validate_native_controller_ready(base(1, 5, 1920, 1080, Some("LOCAL_SHIZUKU")), 1).is_err());
        assert!(validate_native_controller_ready(base(1, 5, 1920, 1080, Some("LOCAL_ACCESSIBILITY")), 1).is_err());
        assert!(validate_native_controller_ready(base(1, -1, 1920, 1080, None), 1).is_err());
        assert!(validate_native_controller_ready(base(1, 0, 0, 1080, Some("LOCAL_SHIZUKU")), 1).is_err());
    }

    #[test]
    fn parse_native_controller_config_json_handles_success_and_error_payloads() {
        let parsed = parse_native_controller_config_json(
            r#"{"library_path":"/data/app/lib/arm64/libmxu_lib.so","session":2,"width":2400,"height":1080,"display_id":0,"orientation":1,"backend":"LOCAL_SHIZUKU"}"#,
        )
        .unwrap();
        assert_eq!(parsed.session, 2);
        assert_eq!(parsed.display_id, 0);
        assert_eq!(parsed.width, 2400);
        assert_eq!(parsed.height, 1080);
        assert_eq!(parsed.orientation, Some(1));
        assert_eq!(parsed.backend.as_deref(), Some("LOCAL_SHIZUKU"));

        assert_eq!(
            parse_native_controller_config_json(r#"{"error":"Capture is inactive"}"#),
            Err("Capture is inactive".to_string())
        );
        assert!(parse_native_controller_config_json("").is_err());
        assert!(parse_native_controller_config_json("not-json").is_err());
    }

    #[test]
    fn overlay_local_shizuku_rebind_plans_rebind_after_rotation_and_guards_other_backends() {
        use crate::commands::types::ControllerConfig;

        let local_shizuku_ready = NativeControllerReady {
            library_path: "/data/app/lib/arm64/libmxu_lib.so".into(),
            session: 2,
            width: 2400,
            height: 1080,
            display_id: 0,
            orientation: Some(1),
            backend: Some("LOCAL_SHIZUKU".into()),
        };

        // Rotation invalidated old session=1; rebind to session=2 while preserving display_short_side.
        let stale = ControllerConfig::AndroidNative {
            capture_session: 1,
            display_short_side: Some(720),
        };
        assert_eq!(
            plan_overlay_local_shizuku_rebind(Some(&stale), true, false, &local_shizuku_ready),
            Some(ControllerConfig::AndroidNative {
                capture_session: 2,
                display_short_side: Some(720),
            })
        );

        // No controller configured yet; auto-bind to active LOCAL_SHIZUKU session.
        assert_eq!(
            plan_overlay_local_shizuku_rebind(None, false, true, &local_shizuku_ready),
            Some(ControllerConfig::AndroidNative {
                capture_session: 2,
                display_short_side: None,
            })
        );

        // Already connected and capture session valid; no redundant rebind.
        assert_eq!(
            plan_overlay_local_shizuku_rebind(Some(&stale), true, true, &local_shizuku_ready),
            None
        );

        // Non-LOCAL_SHIZUKU backends never trigger LOCAL_SHIZUKU overlay auto-rebind.
        let mut virtual_ready = local_shizuku_ready.clone();
        virtual_ready.backend = Some("VIRTUAL_SHIZUKU".into());
        virtual_ready.display_id = 5;
        assert_eq!(
            plan_overlay_local_shizuku_rebind(Some(&stale), true, false, &virtual_ready),
            None
        );

        let mut a11y_ready = local_shizuku_ready.clone();
        a11y_ready.backend = Some("LOCAL_ACCESSIBILITY".into());
        assert_eq!(
            plan_overlay_local_shizuku_rebind(Some(&stale), true, false, &a11y_ready),
            None
        );

        // Reject invalid display_id != 0 or negative session on LOCAL_SHIZUKU.
        let mut bad_display = local_shizuku_ready.clone();
        bad_display.display_id = 1;
        assert_eq!(
            plan_overlay_local_shizuku_rebind(Some(&stale), true, false, &bad_display),
            None
        );
        let mut bad_session = local_shizuku_ready.clone();
        bad_session.session = -1;
        assert_eq!(
            plan_overlay_local_shizuku_rebind(Some(&stale), true, false, &bad_session),
            None
        );

        // External non-AndroidNative controller is never overwritten.
        let external = ControllerConfig::Custom {
            name: "ext".into(),
            display_short_side: None,
            display_long_side: None,
            display_expand: None,
            display_raw: None,
        };
        assert_eq!(
            plan_overlay_local_shizuku_rebind(Some(&external), false, false, &local_shizuku_ready),
            None
        );
    }

    #[test]
    fn network_status_payload_serializes_desktop_and_parses_android_native() {
        let desktop = serde_json::to_value(NetworkStatusPayload::desktop()).unwrap();
        assert_eq!(
            desktop,
            serde_json::json!({
                "online": true,
                "metered": false,
                "transport": "desktop",
                "source": "desktop",
            })
        );

        let android_cellular: NetworkStatusPayload = serde_json::from_value(serde_json::json!({
            "online": true,
            "metered": true,
            "transport": "cellular",
            "source": "android_native",
        }))
        .unwrap();
        assert!(android_cellular.online);
        assert!(android_cellular.metered);
        assert_eq!(android_cellular.transport, "cellular");
        assert_eq!(android_cellular.source, "android_native");
    }
}
