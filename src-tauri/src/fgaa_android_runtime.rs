#[cfg(target_os = "android")]
use tauri::Manager;

#[cfg(target_os = "android")]
struct AndroidRuntime(tauri::plugin::PluginHandle<tauri::Wry>);

#[cfg(target_os = "android")]
static NATIVE_APP: std::sync::RwLock<Option<tauri::AppHandle>> = std::sync::RwLock::new(None);

#[cfg(target_os = "android")]
pub(crate) fn attach_native_app(app: &tauri::AppHandle) {
    if let Ok(mut slot) = NATIVE_APP.write() {
        *slot = Some(app.clone());
    }
}

#[cfg(target_os = "android")]
fn current_native_app() -> Option<tauri::AppHandle> {
    if !crate::commands::utils::is_webview_emit_ready() {
        return None;
    }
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

/// RC-08: Fences in-flight native touches on task stop/cancel by advancing the input generation
/// and releasing touches for the previous generation while preserving `bound_session`.
#[cfg(target_os = "android")]
pub(crate) fn fence_input(session: i32) -> Option<i64> {
    let old_generation = crate::fgaa_android_frames::fence_input_generation(session)?;
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(error) = release_input(old_generation) {
            log::warn!("Native touch fence cleanup failed: {error}");
        }
    });
    Some(old_generation)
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

/// Plans transparent rebinding of an ALREADY-bound idle `AndroidNative` controller
/// after a default-display orientation change (Portrait <-> Landscape) rotated `capture_session`.
///
/// Safety invariants preserved:
/// - Never auto-connects a cold (`None`) or non-`AndroidNative` instance.
/// - Never cross-rebinds across different backends (e.g. `LOCAL_SHIZUKU` vs `LOCAL_ACCESSIBILITY`
///   vs `VIRTUAL_SHIZUKU`).
/// - Only applies to default-display (`display_id == 0`) local backends that rotate with app switches.
#[cfg(any(target_os = "android", test))]
pub(crate) fn plan_android_native_rotation_rebind(
    current_config: Option<&crate::commands::types::ControllerConfig>,
    bound_backend: Option<&str>,
    has_controller: bool,
    native_capture_valid: bool,
    ready: &NativeControllerReady,
) -> Option<crate::commands::types::ControllerConfig> {
    let display_short_side = match current_config {
        Some(crate::commands::types::ControllerConfig::AndroidNative {
            display_short_side,
            ..
        }) if !has_controller || !native_capture_valid => *display_short_side,
        _ => return None,
    };
    let backend = match ready.backend.as_deref() {
        Some("LOCAL_SHIZUKU") => "LOCAL_SHIZUKU",
        Some("LOCAL_ACCESSIBILITY") => "LOCAL_ACCESSIBILITY",
        _ => return None,
    };
    if let Some(expected) = bound_backend {
        if expected != backend {
            return None;
        }
    }
    if ready.session < 0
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

/// Returns true when a `nativeControllerConfig` error reflects a brief in-flight rotation
/// (awaiting the first post-rotation frame) rather than a stopped capture or revoked permission.
#[cfg(any(target_os = "android", test))]
pub(crate) fn is_transient_rotation_config_error(error: &str) -> bool {
    let lower = error.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return false;
    }
    lower.contains("waiting for a fresh")
        || lower.contains("not ready for input")
        || lower.contains("display dimensions changed")
        || lower.contains("display orientation changed")
        || lower.contains("geometry changed")
        || lower.contains("no screen capture frame available")
        || lower.contains("latest observation is stale")
}

#[cfg(any(target_os = "android", test))]
pub(crate) fn clear_idle_android_native_bindings_in_state(
    state: &crate::commands::MaaState,
) -> Vec<i32> {
    let mut retired = Vec::new();
    let mut revoked_sessions = Vec::new();
    if let Ok(mut instances) = state.instances.lock() {
        for (id, instance) in instances.iter_mut() {
            let Some(crate::commands::types::ControllerConfig::AndroidNative {
                capture_session,
                ..
            }) = instance.controller_config
            else {
                continue;
            };
            if instance.ensure_tasker_idle().is_err() {
                continue;
            }
            instance.controller_request.cancel();
            if let Some(subs) = instance.controller_subscribers.take() {
                subs.unsubscribe(id);
            }
            let ctrl = instance.controller.take();
            instance.cached_png_frame.clear();
            let tasker = instance.tasker.take();
            instance.controller_config = None;
            instance.android_native_backend = None;
            retired.push((ctrl, tasker));
            revoked_sessions.push(capture_session);
        }
    }
    for (ctrl, tasker) in retired {
        drop(tasker);
        drop(ctrl);
    }
    revoked_sessions
}

#[cfg(target_os = "android")]
async fn clear_idle_android_native_bindings(app: &tauri::AppHandle) {
    let _guard = crate::fgaa_android_host::android_native_rebind_lock()
        .lock()
        .await;
    let Some(state) = app.try_state::<std::sync::Arc<crate::commands::MaaState>>() else {
        return;
    };
    for session in clear_idle_android_native_bindings_in_state(state.inner()) {
        let _ = revoke_input(session);
    }
}

/// Plans MAA `AndroidNative` controller binding right after external-agent `launch_game_direct`
/// returns a ready `capture_session` (virtual display or local overlay).
#[cfg(any(target_os = "android", test))]
pub(crate) fn plan_agent_launch_native_bind(
    current_config: Option<&crate::commands::types::ControllerConfig>,
    has_controller: bool,
    native_capture_valid: bool,
    target_capture_session: i32,
) -> Option<crate::commands::types::ControllerConfig> {
    if target_capture_session < 0 {
        return None;
    }
    match current_config {
        Some(crate::commands::types::ControllerConfig::AndroidNative {
            capture_session,
            display_short_side,
        }) => {
            if *capture_session == target_capture_session
                && has_controller
                && native_capture_valid
            {
                return None;
            }
            Some(crate::commands::types::ControllerConfig::AndroidNative {
                capture_session: target_capture_session,
                display_short_side: *display_short_side,
            })
        }
        None | Some(_) => Some(crate::commands::types::ControllerConfig::AndroidNative {
            capture_session: target_capture_session,
            display_short_side: None,
        }),
    }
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
pub(crate) fn controller_config(
    session: i32,
) -> Result<(maa_framework::common::AndroidNativeControllerConfig, Option<String>), String> {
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
    let backend = ready.backend;
    Ok((
        maa_framework::common::AndroidNativeControllerConfig {
            library_path: ready.library_path,
            screen_resolution: maa_framework::common::AndroidScreenResolution {
                width: ready.width,
                height: ready.height,
            },
            display_id: Some(display_id),
            force_stop: Some(false),
        },
        backend,
    ))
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
    if !crate::commands::utils::is_webview_emit_ready() {
        return Err("Android Activity/WebView is currently reclaimed or detached".into());
    }
    #[derive(serde::Deserialize)]
    struct Directory {
        path: String,
    }
    let target_app = crate::commands::utils::active_app_handle(app);
    let result: Directory = target_app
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
        if !crate::commands::utils::is_webview_emit_ready() {
            return Err("Android Activity/WebView is currently reclaimed or detached".into());
        }
        let target_app = crate::commands::utils::active_app_handle(app);
        target_app
            .state::<AndroidRuntime>()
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
    let result = invoke_input(&app, "stopCapture", serde_json::json!({})).await;
    #[cfg(target_os = "android")]
    clear_idle_android_native_bindings(&app).await;
    result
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

#[tauri::command]
pub async fn fgaa_android_open_shizuku_app(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    invoke_input(&app, "openShizukuApp", serde_json::json!({})).await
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
    let result = invoke_input(&app, "stopLocalShizuku", serde_json::json!({})).await;
    #[cfg(target_os = "android")]
    clear_idle_android_native_bindings(&app).await;
    result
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
    let result = invoke_input(&app, "virtualDisconnect", serde_json::json!({})).await;
    #[cfg(target_os = "android")]
    clear_idle_android_native_bindings(&app).await;
    result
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

fn webview_reclaim_blocked_payload(blocked: bool, reason: Option<String>) -> serde_json::Value {
    let mut map = serde_json::Map::new();
    map.insert("blocked".into(), serde_json::json!(blocked));
    if let Some(trimmed) = reason.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        map.insert("reason".into(), serde_json::json!(trimmed));
    }
    serde_json::Value::Object(map)
}

#[tauri::command]
pub async fn fgaa_android_webview_reclaim_status(
    app: tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    invoke_input(&app, "webViewReclaimStatus", serde_json::json!({})).await
}

#[tauri::command]
pub async fn fgaa_android_set_webview_reclaim_enabled(
    app: tauri::AppHandle,
    enabled: bool,
) -> Result<serde_json::Value, String> {
    invoke_input(
        &app,
        "setWebViewReclaimEnabled",
        serde_json::json!({ "enabled": enabled }),
    )
    .await
}

#[tauri::command]
pub async fn fgaa_android_set_webview_reclaim_blocked(
    app: tauri::AppHandle,
    blocked: bool,
    reason: Option<String>,
) -> Result<serde_json::Value, String> {
    let payload = webview_reclaim_blocked_payload(blocked, reason);
    invoke_input(&app, "setWebViewReclaimBlocked", payload).await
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

const MAX_OVERLAY_APPEARANCE_BYTES: usize = 32_768;

pub(crate) fn validate_overlay_appearance_payload(payload: &str) -> Result<String, String> {
    let trimmed = payload.trim();
    if trimmed.is_empty() {
        return Err("Overlay appearance payload cannot be empty".into());
    }
    if trimmed.len() > MAX_OVERLAY_APPEARANCE_BYTES {
        return Err(format!(
            "Overlay appearance payload exceeds {MAX_OVERLAY_APPEARANCE_BYTES} bytes"
        ));
    }
    let parsed: serde_json::Value = serde_json::from_str(trimmed)
        .map_err(|error| format!("Invalid overlay appearance JSON: {error}"))?;
    if !parsed.is_object() {
        return Err("Overlay appearance payload must be a JSON object".into());
    }
    Ok(trimmed.to_string())
}

#[tauri::command]
pub async fn fgaa_android_set_overlay_appearance(
    app: tauri::AppHandle,
    payload: String,
) -> Result<(), String> {
    let validated = validate_overlay_appearance_payload(&payload)?;
    #[cfg(target_os = "android")]
    {
        invoke_input(
            &app,
            "setOverlayAppearance",
            serde_json::json!({ "payload": validated }),
        )
        .await
        .map(|_| ())
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, validated);
        Ok(())
    }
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

#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AndroidDirectControlReceipt {
    pub(crate) accepted: bool,
    pub(crate) status: String,
    #[serde(default)]
    pub(crate) reason: Option<String>,
    #[serde(default)]
    pub(crate) applied_revision: Option<i64>,
}

#[allow(dead_code)]
pub(crate) fn parse_android_direct_control_receipt(
    raw: &str,
) -> Result<AndroidDirectControlReceipt, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Empty Android direct control response".into());
    }
    serde_json::from_str::<AndroidDirectControlReceipt>(trimmed)
        .map_err(|error| format!("Invalid Android direct control receipt JSON: {error}"))
}

#[allow(dead_code)]
fn build_pause_direct_payload(
    instance_id: &str,
    native_task_id: i64,
    paused: bool,
    command_id: Option<&str>,
    run_id: Option<&str>,
    control_epoch: Option<u64>,
) -> serde_json::Value {
    let mut map = serde_json::Map::new();
    map.insert("instanceId".into(), serde_json::json!(instance_id));
    map.insert("nativeTaskId".into(), serde_json::json!(native_task_id));
    map.insert("paused".into(), serde_json::json!(paused));
    if let Some(cid) = command_id.filter(|s| !s.trim().is_empty()) {
        map.insert("commandId".into(), serde_json::json!(cid));
    }
    if let Some(rid) = run_id {
        map.insert("runId".into(), serde_json::json!(rid));
    }
    if let Some(epoch) = control_epoch {
        map.insert("controlEpoch".into(), serde_json::json!(epoch));
    }
    serde_json::Value::Object(map)
}

#[allow(dead_code)]
fn build_stop_after_run_direct_payload(
    instance_id: &str,
    native_task_id: i64,
    enabled: bool,
    command_id: Option<&str>,
    run_id: Option<&str>,
    control_epoch: Option<u64>,
) -> serde_json::Value {
    let mut map = serde_json::Map::new();
    map.insert("instanceId".into(), serde_json::json!(instance_id));
    map.insert("nativeTaskId".into(), serde_json::json!(native_task_id));
    map.insert("enabled".into(), serde_json::json!(enabled));
    if let Some(cid) = command_id.filter(|s| !s.trim().is_empty()) {
        map.insert("commandId".into(), serde_json::json!(cid));
    }
    if let Some(rid) = run_id {
        map.insert("runId".into(), serde_json::json!(rid));
    }
    if let Some(epoch) = control_epoch {
        map.insert("controlEpoch".into(), serde_json::json!(epoch));
    }
    serde_json::Value::Object(map)
}

#[allow(dead_code)]
fn build_stage_patch_direct_payload(
    instance_id: &str,
    native_task_id: i64,
    command_id: &str,
    run_id: &str,
    control_epoch: u64,
    patch_id: &str,
    sha256: &str,
) -> serde_json::Value {
    serde_json::json!({
        "instanceId": instance_id,
        "nativeTaskId": native_task_id,
        "commandId": command_id,
        "runId": run_id,
        "controlEpoch": control_epoch,
        "patchId": patch_id,
        "sha256": sha256,
    })
}

#[allow(dead_code)]
fn build_cancel_patch_direct_payload(
    instance_id: &str,
    native_task_id: i64,
    command_id: &str,
    run_id: &str,
    control_epoch: u64,
    patch_id: Option<&str>,
) -> serde_json::Value {
    let mut map = serde_json::Map::new();
    map.insert("instanceId".into(), serde_json::json!(instance_id));
    map.insert("nativeTaskId".into(), serde_json::json!(native_task_id));
    map.insert("commandId".into(), serde_json::json!(command_id));
    map.insert("runId".into(), serde_json::json!(run_id));
    map.insert("controlEpoch".into(), serde_json::json!(control_epoch));
    if let Some(pid) = patch_id.filter(|s| !s.trim().is_empty()) {
        map.insert("patchId".into(), serde_json::json!(pid));
    }
    serde_json::Value::Object(map)
}

#[allow(dead_code)]
fn build_recovery_action_direct_payload(
    instance_id: &str,
    native_task_id: i64,
    command_id: &str,
    run_id: &str,
    control_epoch: u64,
    expected_scene_epoch: u64,
    action: &str,
    button_index: Option<u32>,
) -> serde_json::Value {
    let mut map = serde_json::Map::new();
    map.insert("instanceId".into(), serde_json::json!(instance_id));
    map.insert("nativeTaskId".into(), serde_json::json!(native_task_id));
    map.insert("commandId".into(), serde_json::json!(command_id));
    map.insert("runId".into(), serde_json::json!(run_id));
    map.insert("controlEpoch".into(), serde_json::json!(control_epoch));
    map.insert(
        "expectedSceneEpoch".into(),
        serde_json::json!(expected_scene_epoch),
    );
    map.insert("action".into(), serde_json::json!(action));
    if let Some(idx) = button_index {
        map.insert("buttonIndex".into(), serde_json::json!(idx));
    }
    serde_json::Value::Object(map)
}

#[allow(dead_code)]
fn build_remote_session_badge_payload(
    active: bool,
    role: Option<&str>,
    peer_name: Option<&str>,
    session_id: Option<&str>,
    instance_id: Option<&str>,
) -> serde_json::Value {
    let mut map = serde_json::Map::new();
    map.insert("active".into(), serde_json::json!(active));
    if let Some(r) = role.map(str::trim).filter(|s| !s.is_empty()) {
        map.insert("role".into(), serde_json::json!(r));
    }
    if let Some(p) = peer_name.map(str::trim).filter(|s| !s.is_empty()) {
        map.insert("peerName".into(), serde_json::json!(p));
    }
    if let Some(sid) = session_id.map(str::trim).filter(|s| !s.is_empty()) {
        map.insert("sessionId".into(), serde_json::json!(sid));
    }
    if let Some(iid) = instance_id.map(str::trim).filter(|s| !s.is_empty()) {
        map.insert("instanceId".into(), serde_json::json!(iid));
    }
    serde_json::Value::Object(map)
}

/// Direct JNI pause/resume control bypassing `MainActivity` / `AndroidRuntimePlugin` (T19/T20).
#[allow(dead_code)]
pub(crate) async fn set_paused_direct(
    instance_id: &str,
    native_task_id: i64,
    paused: bool,
    command_id: Option<&str>,
    run_id: Option<&str>,
    control_epoch: Option<u64>,
) -> Result<AndroidDirectControlReceipt, String> {
    let payload = build_pause_direct_payload(
        instance_id,
        native_task_id,
        paused,
        command_id,
        run_id,
        control_epoch,
    )
    .to_string();
    #[cfg(target_os = "android")]
    {
        let raw = tokio::task::spawn_blocking(move || {
            crate::fgaa_android_host::set_fga_paused_direct(&payload)
        })
        .await
        .map_err(|e| e.to_string())??;
        parse_android_direct_control_receipt(&raw)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = payload;
        Err("Android direct FGA control requires Android".into())
    }
}

/// Direct JNI stop-after-run control bypassing `MainActivity` / `AndroidRuntimePlugin` (T19/T20).
#[allow(dead_code)]
pub(crate) async fn set_stop_after_run_direct(
    instance_id: &str,
    native_task_id: i64,
    enabled: bool,
    command_id: Option<&str>,
    run_id: Option<&str>,
    control_epoch: Option<u64>,
) -> Result<AndroidDirectControlReceipt, String> {
    let payload = build_stop_after_run_direct_payload(
        instance_id,
        native_task_id,
        enabled,
        command_id,
        run_id,
        control_epoch,
    )
    .to_string();
    #[cfg(target_os = "android")]
    {
        let raw = tokio::task::spawn_blocking(move || {
            crate::fgaa_android_host::set_fga_stop_after_run_direct(&payload)
        })
        .await
        .map_err(|e| e.to_string())??;
        parse_android_direct_control_receipt(&raw)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = payload;
        Err("Android direct FGA control requires Android".into())
    }
}

/// Direct JNI between-run battle patch staging bypassing `MainActivity` / `AndroidRuntimePlugin`.
#[allow(dead_code)]
pub(crate) async fn stage_battle_patch_direct(
    instance_id: &str,
    native_task_id: i64,
    command_id: &str,
    run_id: &str,
    control_epoch: u64,
    patch_id: &str,
    sha256: &str,
) -> Result<AndroidDirectControlReceipt, String> {
    let payload = build_stage_patch_direct_payload(
        instance_id,
        native_task_id,
        command_id,
        run_id,
        control_epoch,
        patch_id,
        sha256,
    )
    .to_string();
    #[cfg(target_os = "android")]
    {
        let raw = tokio::task::spawn_blocking(move || {
            crate::fgaa_android_host::stage_battle_patch_direct(&payload)
        })
        .await
        .map_err(|e| e.to_string())??;
        parse_android_direct_control_receipt(&raw)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = payload;
        Err("Android direct battle patch staging requires Android".into())
    }
}

/// Direct JNI staged patch cancellation bypassing `MainActivity` / `AndroidRuntimePlugin`.
#[allow(dead_code)]
pub(crate) async fn cancel_staged_patch_direct(
    instance_id: &str,
    native_task_id: i64,
    command_id: &str,
    run_id: &str,
    control_epoch: u64,
    patch_id: Option<&str>,
) -> Result<AndroidDirectControlReceipt, String> {
    let payload = build_cancel_patch_direct_payload(
        instance_id,
        native_task_id,
        command_id,
        run_id,
        control_epoch,
        patch_id,
    )
    .to_string();
    #[cfg(target_os = "android")]
    {
        let raw = tokio::task::spawn_blocking(move || {
            crate::fgaa_android_host::cancel_staged_patch_direct(&payload)
        })
        .await
        .map_err(|e| e.to_string())??;
        parse_android_direct_control_receipt(&raw)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = payload;
        Err("Android direct battle patch cancel requires Android".into())
    }
}

/// Direct JNI `sceneEpoch`-bound enum recovery action bypassing `MainActivity` / `AndroidRuntimePlugin` (P4-7d / T33).
#[allow(dead_code)]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn dispatch_recovery_action_direct(
    instance_id: &str,
    native_task_id: i64,
    command_id: &str,
    run_id: &str,
    control_epoch: u64,
    expected_scene_epoch: u64,
    action: &str,
    button_index: Option<u32>,
) -> Result<AndroidDirectControlReceipt, String> {
    let payload = build_recovery_action_direct_payload(
        instance_id,
        native_task_id,
        command_id,
        run_id,
        control_epoch,
        expected_scene_epoch,
        action,
        button_index,
    )
    .to_string();
    #[cfg(target_os = "android")]
    {
        let raw = tokio::task::spawn_blocking(move || {
            crate::fgaa_android_host::dispatch_recovery_action_direct(&payload)
        })
        .await
        .map_err(|e| e.to_string())??;
        parse_android_direct_control_receipt(&raw)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = payload;
        Err("Android direct recovery action requires Android".into())
    }
}

#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AndroidFallbackInputResponse {
    pub(crate) ok: bool,
    pub(crate) accepted: bool,
    pub(crate) code: String,
    pub(crate) message: String,
    #[serde(default)]
    pub(crate) backend: Option<String>,
    #[serde(default)]
    pub(crate) display_id: Option<i32>,
    #[serde(default)]
    pub(crate) foreground_package: Option<String>,
    #[serde(default)]
    pub(crate) raw: serde_json::Value,
}

#[allow(dead_code)]
pub(crate) fn parse_android_fallback_input_response(
    raw_str: &str,
) -> Result<AndroidFallbackInputResponse, String> {
    let trimmed = raw_str.trim();
    if trimmed.is_empty() {
        return Err("Empty Android fallback input response".into());
    }
    let raw: serde_json::Value = serde_json::from_str(trimmed)
        .map_err(|error| format!("Invalid Android fallback input JSON: {error}"))?;
    let ok = raw.get("ok").and_then(serde_json::Value::as_bool).unwrap_or(false);
    let accepted = raw
        .get("accepted")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    let code = raw
        .get("code")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("DISPATCH_FAILED")
        .to_string();
    let message = raw
        .get("message")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("Android fallback input failed")
        .to_string();
    let backend = raw
        .get("backend")
        .and_then(serde_json::Value::as_str)
        .map(String::from);
    let display_id = raw
        .get("displayId")
        .and_then(serde_json::Value::as_i64)
        .and_then(|v| i32::try_from(v).ok());
    let foreground_package = raw
        .get("foregroundPackage")
        .and_then(serde_json::Value::as_str)
        .filter(|s| !s.is_empty())
        .map(String::from);
    Ok(AndroidFallbackInputResponse {
        ok,
        accepted,
        code,
        message,
        backend,
        display_id,
        foreground_package,
        raw,
    })
}

/// Direct JNI guarded fallback manual input (`tap` / `swipe` / `back`) executed on a blocking
/// worker thread (never on the Android UI thread).
#[allow(dead_code)]
pub(crate) async fn dispatch_fallback_input_direct(
    payload: &serde_json::Value,
) -> Result<AndroidFallbackInputResponse, String> {
    let payload_str = payload.to_string();
    #[cfg(target_os = "android")]
    {
        let raw = tokio::task::spawn_blocking(move || {
            crate::fgaa_android_host::dispatch_fallback_input_direct_json(&payload_str)
        })
        .await
        .map_err(|e| e.to_string())??;
        parse_android_fallback_input_response(&raw)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = payload_str;
        Err("Android direct fallback input requires Android".into())
    }
}

#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AndroidLaunchGameResponse {
    pub(crate) ok: bool,
    pub(crate) accepted: bool,
    pub(crate) code: String,
    pub(crate) message: String,
    #[serde(default)]
    pub(crate) requested_mode: Option<String>,
    #[serde(default)]
    pub(crate) effective_mode: Option<String>,
    #[serde(default)]
    pub(crate) backend: Option<String>,
    #[serde(default)]
    pub(crate) reused: bool,
    #[serde(default)]
    pub(crate) overlay_shown: bool,
    #[serde(default)]
    pub(crate) package_name: Option<String>,
    #[serde(default)]
    pub(crate) server: Option<String>,
    #[serde(default)]
    pub(crate) display_id: Option<i32>,
    #[serde(default)]
    pub(crate) capture_session: Option<i32>,
    #[serde(default)]
    pub(crate) width: Option<i32>,
    #[serde(default)]
    pub(crate) height: Option<i32>,
    #[serde(default)]
    pub(crate) missing_permissions: Vec<String>,
}

#[allow(dead_code)]
pub(crate) fn build_launch_game_direct_payload(
    mode: &str,
    backend: Option<&str>,
    server: Option<&str>,
    package_name: Option<&str>,
    force_recreate: bool,
) -> serde_json::Value {
    let mut map = serde_json::Map::new();
    map.insert("mode".into(), serde_json::json!(mode));
    if let Some(b) = backend.map(str::trim).filter(|s| !s.is_empty()) {
        map.insert("backend".into(), serde_json::json!(b));
    }
    if let Some(s) = server.map(str::trim).filter(|s| !s.is_empty()) {
        map.insert("server".into(), serde_json::json!(s));
    }
    if let Some(pkg) = package_name.map(str::trim).filter(|s| !s.is_empty()) {
        map.insert("packageName".into(), serde_json::json!(pkg));
    }
    if force_recreate {
        map.insert("forceRecreate".into(), serde_json::json!(true));
    }
    serde_json::Value::Object(map)
}

#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AndroidReleaseDisplayResponse {
    pub(crate) ok: bool,
    pub(crate) released: bool,
    #[serde(default)]
    pub(crate) previous_display_id: Option<i32>,
    pub(crate) message: String,
}

#[allow(dead_code)]
pub(crate) fn parse_android_device_health_json(
    raw_str: &str,
) -> Result<crate::agent_console::snapshot::DeviceHealthSnapshot, String> {
    let trimmed = raw_str.trim();
    if trimmed.is_empty() {
        return Err("Empty Android device health response".into());
    }
    let raw: serde_json::Value = serde_json::from_str(trimmed)
        .map_err(|error| format!("Invalid Android device health JSON: {error}"))?;
    let opt_str = |key: &str| {
        raw.get(key)
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| crate::agent_console::snapshot::sanitize_untrusted_text(s, 48))
    };
    Ok(crate::agent_console::snapshot::DeviceHealthSnapshot {
        battery_percent: raw
            .get("batteryPercent")
            .and_then(serde_json::Value::as_u64)
            .map(|n| n.min(100) as u8),
        is_charging: raw.get("isCharging").and_then(serde_json::Value::as_bool),
        temperature_c: raw
            .get("temperatureC")
            .and_then(serde_json::Value::as_f64)
            .map(|n| n as f32),
        screen_on: raw.get("screenOn").and_then(serde_json::Value::as_bool),
        keyguard_locked: raw
            .get("keyguardLocked")
            .and_then(serde_json::Value::as_bool),
        game_process_alive: raw
            .get("gameProcessAlive")
            .and_then(serde_json::Value::as_bool),
        transport_kind: opt_str("transportKind"),
        display_id: raw
            .get("displayId")
            .and_then(serde_json::Value::as_i64)
            .and_then(|v| i32::try_from(v).ok()),
        capture_health_state: opt_str("captureHealthState"),
        virtual_input_faulted: raw
            .get("virtualInputFaulted")
            .and_then(serde_json::Value::as_bool),
        black_frame_detected: raw
            .get("blackFrameDetected")
            .and_then(serde_json::Value::as_bool),
        consecutive_black_frames: raw
            .get("consecutiveBlackFrames")
            .and_then(serde_json::Value::as_u64)
            .map(|n| n.min(u64::from(u32::MAX)) as u32),
        screensaver_active: raw
            .get("screensaverActive")
            .and_then(serde_json::Value::as_bool),
    })
}

#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AndroidFreshFrameMeta {
    pub(crate) ok: bool,
    #[serde(default)]
    pub(crate) frame_sequence: Option<i64>,
    #[serde(default)]
    pub(crate) captured_at_ms: Option<i64>,
    #[serde(default)]
    pub(crate) age_ms: Option<i64>,
    #[serde(default)]
    pub(crate) display_id: Option<i32>,
    #[serde(default)]
    pub(crate) capture_backend: Option<String>,
    #[serde(default)]
    pub(crate) changed: bool,
    #[serde(default)]
    pub(crate) error: Option<String>,
}

#[allow(dead_code)]
pub(crate) fn parse_android_fresh_frame_json(raw_str: &str) -> Result<AndroidFreshFrameMeta, String> {
    let trimmed = raw_str.trim();
    if trimmed.is_empty() {
        return Err("Empty Android fresh frame response".into());
    }
    let raw: serde_json::Value = serde_json::from_str(trimmed)
        .map_err(|error| format!("Invalid Android fresh frame JSON: {error}"))?;
    let ok = raw
        .get("ok")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    Ok(AndroidFreshFrameMeta {
        ok,
        frame_sequence: raw.get("frameSequence").and_then(serde_json::Value::as_i64),
        captured_at_ms: raw.get("capturedAtMs").and_then(serde_json::Value::as_i64),
        age_ms: raw.get("ageMs").and_then(serde_json::Value::as_i64),
        display_id: raw
            .get("displayId")
            .and_then(serde_json::Value::as_i64)
            .and_then(|v| i32::try_from(v).ok()),
        capture_backend: raw
            .get("captureBackend")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_ascii_lowercase()),
        changed: raw
            .get("changed")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false),
        error: raw
            .get("error")
            .and_then(serde_json::Value::as_str)
            .map(String::from),
    })
}

/// Direct JNI call triggering on-demand fresh frame acquisition on Android (API-01).
#[allow(dead_code)]
pub(crate) async fn acquire_fresh_frame_direct() -> Result<AndroidFreshFrameMeta, String> {
    #[cfg(target_os = "android")]
    {
        let raw = tokio::task::spawn_blocking(crate::fgaa_android_host::acquire_fresh_frame_direct_json)
            .await
            .map_err(|e| e.to_string())??;
        parse_android_fresh_frame_json(&raw)
    }
    #[cfg(not(target_os = "android"))]
    {
        Err("Android direct fresh frame acquisition requires Android".into())
    }
}

#[allow(dead_code)]
pub(crate) fn sanitize_runtime_diagnostics_json(
    raw_str: &str,
) -> Result<serde_json::Value, String> {
    let trimmed = raw_str.trim();
    if trimmed.is_empty() {
        return Err("Empty Android runtime diagnostics response".into());
    }
    let mut val: serde_json::Value = serde_json::from_str(trimmed)
        .map_err(|error| format!("Invalid Android runtime diagnostics JSON: {error}"))?;
    if let Some(obj) = val.as_object_mut() {
        if let Some(lines) = obj
            .get("recentLogTail")
            .and_then(serde_json::Value::as_array)
        {
            let sanitized: Vec<serde_json::Value> = lines
                .iter()
                .filter_map(serde_json::Value::as_str)
                .take(50)
                .map(|line| {
                    serde_json::Value::String(
                        crate::agent_console::snapshot::sanitize_untrusted_text(line, 240),
                    )
                })
                .collect();
            obj.insert("recentLogTail".into(), serde_json::Value::Array(sanitized));
        }
        // P2-7: Preserve `smapsTopBuckets` (`{name, pssMiB, swapPssMiB, rssMiB, privateDirtyMiB}`)
        // while sanitizing each bucket's `name` against control chars or unnormalized raw paths.
        if let Some(buckets) = obj
            .get("smapsTopBuckets")
            .and_then(serde_json::Value::as_array)
        {
            let sanitized_buckets: Vec<serde_json::Value> = buckets
                .iter()
                .take(32)
                .cloned()
                .map(|mut entry| {
                    if let Some(map) = entry.as_object_mut() {
                        if let Some(name) = map.get("name").and_then(serde_json::Value::as_str) {
                            let clean = crate::agent_console::snapshot::sanitize_untrusted_text(
                                name, 128,
                            );
                            map.insert("name".into(), serde_json::Value::String(clean));
                        }
                    }
                    entry
                })
                .collect();
            obj.insert(
                "smapsTopBuckets".into(),
                serde_json::Value::Array(sanitized_buckets),
            );
        }
        // `nativeAllocator` (`{allocMiB, freeMiB, arenaMiB, mmapMiB}`) contains pure numeric
        // allocator metrics and is preserved verbatim when present or null.
    }
    Ok(val)
}

/// Direct JNI query for sanitized Android runtime diagnostics (API-02).
#[allow(dead_code)]
pub(crate) async fn runtime_diagnostics_direct() -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let raw =
            tokio::task::spawn_blocking(crate::fgaa_android_host::runtime_diagnostics_direct_json)
                .await
                .map_err(|e| e.to_string())??;
        sanitize_runtime_diagnostics_json(&raw)
    }
    #[cfg(not(target_os = "android"))]
    {
        Err("Android direct runtime diagnostics requires Android".into())
    }
}

/// Direct JNI call for live batch quota adjustment (`adjustBatchQuota`) on Android (API-05).
#[allow(dead_code)]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn adjust_batch_quota_direct(
    instance_id: &str,
    native_task_id: i64,
    command_id: &str,
    run_id: &str,
    control_epoch: u64,
    limit_runs: Option<u32>,
    refill_count: Option<u32>,
) -> Result<AndroidDirectControlReceipt, String> {
    let mut map = serde_json::Map::new();
    map.insert("instanceId".into(), serde_json::json!(instance_id));
    map.insert("nativeTaskId".into(), serde_json::json!(native_task_id));
    map.insert("commandId".into(), serde_json::json!(command_id));
    map.insert("runId".into(), serde_json::json!(run_id));
    map.insert("controlEpoch".into(), serde_json::json!(control_epoch));
    if let Some(runs) = limit_runs {
        map.insert("limitRuns".into(), serde_json::json!(runs));
    }
    if let Some(refills) = refill_count {
        map.insert("refillCount".into(), serde_json::json!(refills));
    }
    let payload = serde_json::Value::Object(map).to_string();
    #[cfg(target_os = "android")]
    {
        let raw = tokio::task::spawn_blocking(move || {
            crate::fgaa_android_host::adjust_batch_quota_direct_json(&payload)
        })
        .await
        .map_err(|e| e.to_string())??;
        parse_android_direct_control_receipt(&raw)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = payload;
        Err("Android direct batch quota adjustment requires Android".into())
    }
}

#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AndroidScreensaverResponse {
    pub(crate) ok: bool,
    #[serde(default)]
    pub(crate) code: Option<String>,
    #[serde(default)]
    pub(crate) screensaver_active: bool,
    #[serde(default)]
    pub(crate) can_activate: Option<bool>,
    #[serde(default)]
    pub(crate) display_id: Option<i32>,
    #[serde(default)]
    pub(crate) last_exit_reason: Option<String>,
    #[serde(default)]
    pub(crate) message: String,
}

#[allow(dead_code)]
pub(crate) fn parse_android_screensaver_response(
    raw_str: &str,
) -> Result<AndroidScreensaverResponse, String> {
    let trimmed = raw_str.trim();
    if trimmed.is_empty() {
        return Err("Empty Android screensaver response".into());
    }
    let raw: serde_json::Value = serde_json::from_str(trimmed)
        .map_err(|error| format!("Invalid Android screensaver JSON: {error}"))?;
    let ok = raw
        .get("ok")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    Ok(AndroidScreensaverResponse {
        ok,
        code: raw
            .get("code")
            .and_then(serde_json::Value::as_str)
            .map(String::from),
        screensaver_active: raw
            .get("screensaverActive")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false),
        can_activate: raw.get("canActivate").and_then(serde_json::Value::as_bool),
        display_id: raw
            .get("displayId")
            .and_then(serde_json::Value::as_i64)
            .and_then(|v| i32::try_from(v).ok()),
        last_exit_reason: raw
            .get("lastExitReason")
            .and_then(serde_json::Value::as_str)
            .map(String::from),
        message: raw
            .get("message")
            .and_then(serde_json::Value::as_str)
            .unwrap_or(if ok {
                "Screensaver state updated"
            } else {
                "Screensaver update failed"
            })
            .to_string(),
    })
}

/// Direct JNI call toggling Android virtual-display black screensaver (API-06).
#[allow(dead_code)]
pub(crate) async fn set_screensaver_direct(
    enabled: bool,
) -> Result<AndroidScreensaverResponse, String> {
    let payload = serde_json::json!({ "enabled": enabled }).to_string();
    #[cfg(target_os = "android")]
    {
        let raw = tokio::task::spawn_blocking(move || {
            crate::fgaa_android_host::set_screensaver_direct_json(&payload)
        })
        .await
        .map_err(|e| e.to_string())??;
        parse_android_screensaver_response(&raw)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = payload;
        Err("In-app virtual display screensaver is only supported on Android".into())
    }
}

/// Direct JNI query for live Android device & virtual display health (RC-11).
#[allow(dead_code)]
pub(crate) fn device_health_direct(
) -> Result<crate::agent_console::snapshot::DeviceHealthSnapshot, String> {
    #[cfg(target_os = "android")]
    {
        let raw = crate::fgaa_android_host::device_health_direct_json()?;
        parse_android_device_health_json(&raw)
    }
    #[cfg(not(target_os = "android"))]
    {
        Err("Android direct device health requires Android".into())
    }
}

#[allow(dead_code)]
pub(crate) fn parse_android_release_display_response(
    raw_str: &str,
) -> Result<AndroidReleaseDisplayResponse, String> {
    let trimmed = raw_str.trim();
    if trimmed.is_empty() {
        return Err("Empty Android release display response".into());
    }
    let raw: serde_json::Value = serde_json::from_str(trimmed)
        .map_err(|error| format!("Invalid Android release display JSON: {error}"))?;
    let ok = raw
        .get("ok")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    let released = raw
        .get("released")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    let previous_display_id = raw
        .get("previousDisplayId")
        .and_then(serde_json::Value::as_i64)
        .and_then(|v| i32::try_from(v).ok());
    let message = raw
        .get("message")
        .and_then(serde_json::Value::as_str)
        .unwrap_or(if ok {
            "Display released"
        } else {
            "Release display failed"
        })
        .to_string();
    Ok(AndroidReleaseDisplayResponse {
        ok,
        released,
        previous_display_id,
        message,
    })
}

/// Direct JNI call to stop capture and tear down the active Android virtual display (RC-11).
#[allow(dead_code)]
pub(crate) async fn release_display_direct() -> Result<AndroidReleaseDisplayResponse, String> {
    #[cfg(target_os = "android")]
    {
        let raw = tokio::task::spawn_blocking(crate::fgaa_android_host::release_display_direct_json)
            .await
            .map_err(|e| e.to_string())??;
        parse_android_release_display_response(&raw)
    }
    #[cfg(not(target_os = "android"))]
    {
        Err("Android direct release display requires Android".into())
    }
}

#[allow(dead_code)]
pub(crate) fn parse_android_launch_game_response(
    raw_str: &str,
) -> Result<AndroidLaunchGameResponse, String> {
    let trimmed = raw_str.trim();
    if trimmed.is_empty() {
        return Err("Empty Android launch game response".into());
    }
    let raw: serde_json::Value = serde_json::from_str(trimmed)
        .map_err(|error| format!("Invalid Android launch game JSON: {error}"))?;
    let ok = raw
        .get("ok")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    let accepted = raw
        .get("accepted")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(ok);
    let code = raw
        .get("code")
        .and_then(serde_json::Value::as_str)
        .unwrap_or(if ok { "OK" } else { "LAUNCH_FAILED" })
        .to_string();
    let message = raw
        .get("message")
        .and_then(serde_json::Value::as_str)
        .unwrap_or(if ok {
            "FGO launched"
        } else {
            "Android game launch failed"
        })
        .to_string();
    let opt_str = |key: &str| {
        raw.get(key)
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
    };
    let opt_i32 = |key: &str| {
        raw.get(key)
            .and_then(serde_json::Value::as_i64)
            .and_then(|v| i32::try_from(v).ok())
    };
    let missing_permissions = raw
        .get("missingPermissions")
        .and_then(serde_json::Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(String::from))
                .collect()
        })
        .unwrap_or_default();

    Ok(AndroidLaunchGameResponse {
        ok,
        accepted,
        code,
        message,
        requested_mode: opt_str("requestedMode"),
        effective_mode: opt_str("effectiveMode"),
        backend: opt_str("backend"),
        reused: raw
            .get("reused")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false),
        overlay_shown: raw
            .get("overlayShown")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false),
        package_name: opt_str("packageName"),
        server: opt_str("server"),
        display_id: opt_i32("displayId"),
        capture_session: opt_i32("captureSession"),
        width: opt_i32("width"),
        height: opt_i32("height"),
        missing_permissions,
    })
}

/// Direct JNI FGO auto-launch (`auto` / `virtual` / `overlay`) executed on a blocking
/// worker thread (never on the Android UI thread), bypassing `MainActivity` / WebView.
#[allow(dead_code)]
pub(crate) async fn launch_game_direct(
    payload: &serde_json::Value,
) -> Result<AndroidLaunchGameResponse, String> {
    let payload_str = payload.to_string();
    #[cfg(target_os = "android")]
    {
        let raw = tokio::task::spawn_blocking(move || {
            crate::fgaa_android_host::launch_game_direct_json(&payload_str)
        })
        .await
        .map_err(|e| e.to_string())??;
        parse_android_launch_game_response(&raw)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = payload_str;
        Err("Android direct FGO launch requires Android".into())
    }
}

/// Direct JNI Layer-4 battle configuration validation via Kotlin `engine/host` validator.
#[allow(dead_code)]
pub(crate) async fn validate_battle_config_direct(
    configuration: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    let payload = serde_json::json!({ "configuration": configuration }).to_string();
    #[cfg(target_os = "android")]
    {
        let raw = tokio::task::spawn_blocking(move || {
            crate::fgaa_android_host::validate_battle_config_direct(&payload)
        })
        .await
        .map_err(|e| e.to_string())??;
        serde_json::from_str::<serde_json::Value>(&raw)
            .map_err(|e| format!("Invalid Android validateBattleConfig JSON: {e}"))
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = payload;
        Err("Android direct battle config validation requires Android".into())
    }
}

/// Direct JNI Layer-4 run snapshot validation via Kotlin `engine/host` validator.
#[allow(dead_code)]
pub(crate) async fn validate_run_direct(
    snapshot: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    let payload = serde_json::json!({ "snapshot": snapshot }).to_string();
    #[cfg(target_os = "android")]
    {
        let raw = tokio::task::spawn_blocking(move || {
            crate::fgaa_android_host::validate_run_direct(&payload)
        })
        .await
        .map_err(|e| e.to_string())??;
        serde_json::from_str::<serde_json::Value>(&raw)
            .map_err(|e| format!("Invalid Android validateRun JSON: {e}"))
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = payload;
        Err("Android direct run validation requires Android".into())
    }
}

/// Direct JNI Layer-4 battle patch validation via Kotlin `engine/host` validator.
#[allow(dead_code)]
pub(crate) async fn validate_battle_patch_direct(
    request: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    let payload = request.to_string();
    #[cfg(target_os = "android")]
    {
        let raw = tokio::task::spawn_blocking(move || {
            crate::fgaa_android_host::validate_battle_patch_direct(&payload)
        })
        .await
        .map_err(|e| e.to_string())??;
        serde_json::from_str::<serde_json::Value>(&raw)
            .map_err(|e| format!("Invalid Android validateBattlePatch JSON: {e}"))
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = payload;
        Err("Android direct battle patch validation requires Android".into())
    }
}

/// Direct JNI dispatch for Phase 4 P4-6c Navigation Pack & Authoring RPCs via `host-android-core.jar`.
#[allow(dead_code)]
pub(crate) async fn nav_rpc_direct(
    operation: &str,
    request: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    let payload = request.to_string();
    let op = operation.to_string();
    #[cfg(target_os = "android")]
    {
        let raw = tokio::task::spawn_blocking(move || match op.as_str() {
            "validateNavPacks" => crate::fgaa_android_host::validate_nav_packs_direct(&payload),
            "buildNavCatalog" => crate::fgaa_android_host::build_nav_catalog_direct(&payload),
            "navAuthoringSeed" => crate::fgaa_android_host::nav_authoring_seed_direct(&payload),
            "navAuthoringCalibrate" => {
                crate::fgaa_android_host::nav_authoring_calibrate_direct(&payload)
            }
            "navAuthoringReplay" => crate::fgaa_android_host::nav_authoring_replay_direct(&payload),
            "navAuthoringExport" => crate::fgaa_android_host::nav_authoring_export_direct(&payload),
            other => Err(format!("Unsupported Android nav RPC operation: {other}")),
        })
        .await
        .map_err(|e| e.to_string())??;
        serde_json::from_str::<serde_json::Value>(&raw)
            .map_err(|e| format!("Invalid Android nav RPC JSON: {e}"))
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (payload, op);
        Err("Android direct navigation RPC requires Android".into())
    }
}

/// Direct JNI start for bounded Android `NsdManager` + short `MulticastLock` LAN discovery window.
#[allow(dead_code)]
pub(crate) async fn start_lan_discovery_window_direct(
    request: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    let payload = request.to_string();
    #[cfg(target_os = "android")]
    {
        let raw = tokio::task::spawn_blocking(move || {
            crate::fgaa_android_host::lan_discovery_start_window_direct(&payload)
        })
        .await
        .map_err(|e| e.to_string())??;
        serde_json::from_str::<serde_json::Value>(&raw)
            .map_err(|e| format!("Invalid Android LAN discovery start JSON: {e}"))
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = payload;
        Err("Android LAN NSD discovery requires Android".into())
    }
}

/// Direct JNI stop for Android `NsdManager` + `MulticastLock` window.
#[allow(dead_code)]
pub(crate) async fn stop_lan_discovery_window_direct() -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let raw = tokio::task::spawn_blocking(
            crate::fgaa_android_host::lan_discovery_stop_window_direct,
        )
        .await
        .map_err(|e| e.to_string())??;
        serde_json::from_str::<serde_json::Value>(&raw)
            .map_err(|e| format!("Invalid Android LAN discovery stop JSON: {e}"))
    }
    #[cfg(not(target_os = "android"))]
    {
        Err("Android LAN NSD discovery requires Android".into())
    }
}

/// Direct JNI status query for Android `NsdManager` discovery window and discovered peers.
#[allow(dead_code)]
pub(crate) async fn lan_discovery_status_direct() -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let raw = tokio::task::spawn_blocking(crate::fgaa_android_host::lan_discovery_status_direct)
            .await
            .map_err(|e| e.to_string())??;
        serde_json::from_str::<serde_json::Value>(&raw)
            .map_err(|e| format!("Invalid Android LAN discovery status JSON: {e}"))
    }
    #[cfg(not(target_os = "android"))]
    {
        Err("Android LAN NSD discovery requires Android".into())
    }
}

/// Direct JNI update for the floating Android run-controls "PC connected" badge (T28).
#[allow(dead_code)]
pub(crate) fn update_remote_session_badge_direct(
    active: bool,
    role: Option<&str>,
    peer_name: Option<&str>,
    session_id: Option<&str>,
    instance_id: Option<&str>,
) -> Result<(), String> {
    let payload =
        build_remote_session_badge_payload(active, role, peer_name, session_id, instance_id)
            .to_string();
    #[cfg(target_os = "android")]
    {
        crate::fgaa_android_host::update_remote_session_badge_direct(&payload)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = payload;
        Ok(())
    }
}

#[cfg(target_os = "android")]
pub(crate) async fn set_paused(app: &tauri::AppHandle, instance_id: &str, native_task_id: i64, paused: bool) -> Result<(), String> {
    match set_paused_direct(instance_id, native_task_id, paused, None, None, None).await {
        Ok(receipt) if receipt.accepted => Ok(()),
        Ok(receipt) => Err(receipt.reason.unwrap_or_else(|| "FGA task is no longer available for pause control".into())),
        Err(direct_err) => {
            invoke_input(app, "setFgaPaused", serde_json::json!({"instanceId":instance_id,"nativeTaskId":native_task_id,"paused":paused}))
                .await
                .map(|_| ())
                .map_err(|plugin_err| format!("{direct_err}; plugin fallback: {plugin_err}"))
        }
    }
}

#[cfg(target_os = "android")]
pub(crate) async fn set_stop_after_run(app: &tauri::AppHandle, instance_id: &str, native_task_id: i64, enabled: bool) -> Result<(), String> {
    match set_stop_after_run_direct(instance_id, native_task_id, enabled, None, None, None).await {
        Ok(receipt) if receipt.accepted => Ok(()),
        Ok(receipt) => Err(receipt.reason.unwrap_or_else(|| "FGA battle is no longer available for runtime control".into())),
        Err(direct_err) => {
            invoke_input(app, "setFgaStopAfterRun", serde_json::json!({"instanceId":instance_id,"nativeTaskId":native_task_id,"enabled":enabled}))
                .await
                .map(|_| ())
                .map_err(|plugin_err| format!("{direct_err}; plugin fallback: {plugin_err}"))
        }
    }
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
    fn overlay_appearance_payload_validation_enforces_json_object_and_size_limit() {
        let valid = serde_json::json!({
            "dark": true,
            "language": "zh-CN",
            "colors": { "bgPrimary": "#191c21" },
            "strings": { "start": "开始" }
        })
        .to_string();
        assert_eq!(validate_overlay_appearance_payload(&valid).unwrap(), valid);

        // Exactly at 32768 bytes is accepted.
        let prefix = r#"{"pad":""#;
        let suffix = r#""}"#;
        let exact = format!(
            "{prefix}{}{suffix}",
            "a".repeat(MAX_OVERLAY_APPEARANCE_BYTES - prefix.len() - suffix.len())
        );
        assert_eq!(exact.len(), MAX_OVERLAY_APPEARANCE_BYTES);
        assert!(validate_overlay_appearance_payload(&exact).is_ok());

        // Over 32768 bytes is rejected.
        let oversized = format!(
            "{prefix}{}{suffix}",
            "a".repeat(MAX_OVERLAY_APPEARANCE_BYTES - prefix.len() - suffix.len() + 1)
        );
        assert!(validate_overlay_appearance_payload(&oversized).is_err());

        // Empty, non-JSON, and non-object JSON payloads are rejected.
        assert!(validate_overlay_appearance_payload("").is_err());
        assert!(validate_overlay_appearance_payload("   ").is_err());
        assert!(validate_overlay_appearance_payload("{bad").is_err());
        assert!(validate_overlay_appearance_payload("[]").is_err());
        assert!(validate_overlay_appearance_payload("null").is_err());
        assert!(validate_overlay_appearance_payload("123").is_err());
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
    fn android_native_rotation_rebind_handles_shizuku_and_accessibility_without_auto_connecting_cold_instances() {
        use crate::commands::types::{ControllerConfig, InstanceRuntime, MaaState};

        let shizuku_ready = NativeControllerReady {
            library_path: "/data/app/lib/arm64/libmxu_lib.so".into(),
            session: 3,
            width: 1080,
            height: 2400,
            display_id: 0,
            orientation: Some(0),
            backend: Some("LOCAL_SHIZUKU".into()),
        };
        let a11y_ready = NativeControllerReady {
            library_path: "/data/app/lib/arm64/libmxu_lib.so".into(),
            session: 4,
            width: 1080,
            height: 2400,
            display_id: 0,
            orientation: Some(0),
            backend: Some("LOCAL_ACCESSIBILITY".into()),
        };
        let virtual_ready = NativeControllerReady {
            library_path: "/data/app/lib/arm64/libmxu_lib.so".into(),
            session: 5,
            width: 1920,
            height: 1080,
            display_id: 12,
            orientation: Some(1),
            backend: Some("VIRTUAL_SHIZUKU".into()),
        };

        let stale = ControllerConfig::AndroidNative {
            capture_session: 1,
            display_short_side: Some(720),
        };

        // Already-bound LOCAL_SHIZUKU rotated Portrait -> Landscape -> Portrait (session 1 -> 3).
        assert_eq!(
            plan_android_native_rotation_rebind(
                Some(&stale),
                Some("LOCAL_SHIZUKU"),
                true,
                false,
                &shizuku_ready,
            ),
            Some(ControllerConfig::AndroidNative {
                capture_session: 3,
                display_short_side: Some(720),
            })
        );

        // Already-bound LOCAL_ACCESSIBILITY rotated (session 1 -> 4).
        assert_eq!(
            plan_android_native_rotation_rebind(
                Some(&stale),
                Some("LOCAL_ACCESSIBILITY"),
                true,
                false,
                &a11y_ready,
            ),
            Some(ControllerConfig::AndroidNative {
                capture_session: 4,
                display_short_side: Some(720),
            })
        );

        // Cold / never-connected or explicitly disconnected instance MUST stay Disconnected!
        assert_eq!(
            plan_android_native_rotation_rebind(None, None, false, false, &shizuku_ready),
            None
        );
        assert_eq!(
            plan_android_native_rotation_rebind(None, None, false, false, &a11y_ready),
            None
        );

        // Already healthy controller does not rebind.
        assert_eq!(
            plan_android_native_rotation_rebind(
                Some(&stale),
                Some("LOCAL_SHIZUKU"),
                true,
                true,
                &shizuku_ready,
            ),
            None
        );

        // Cross-backend switch is never silently auto-rebound.
        assert_eq!(
            plan_android_native_rotation_rebind(
                Some(&stale),
                Some("LOCAL_SHIZUKU"),
                true,
                false,
                &a11y_ready,
            ),
            None
        );
        assert_eq!(
            plan_android_native_rotation_rebind(
                Some(&stale),
                Some("VIRTUAL_SHIZUKU"),
                true,
                false,
                &virtual_ready,
            ),
            None
        );

        // Invalid display_id or empty dimensions rejected.
        let mut bad_display = a11y_ready.clone();
        bad_display.display_id = 2;
        assert_eq!(
            plan_android_native_rotation_rebind(
                Some(&stale),
                Some("LOCAL_ACCESSIBILITY"),
                true,
                false,
                &bad_display,
            ),
            None
        );

        // Transient rotation error classification.
        assert!(is_transient_rotation_config_error(
            "Waiting for a fresh local Shizuku frame before connecting"
        ));
        assert!(is_transient_rotation_config_error(
            "No screen capture frame available"
        ));
        assert!(is_transient_rotation_config_error(
            "Display dimensions changed"
        ));
        assert!(!is_transient_rotation_config_error(
            "Enable FGAA local input first"
        ));
        assert!(!is_transient_rotation_config_error(""));

        // Explicit disconnect cleanup clears idle AndroidNative bindings without touching non-Android controllers.
        let maa_state = MaaState::default();
        {
            let mut instances = maa_state.instances.lock().unwrap();
            let mut native_inst = InstanceRuntime::default();
            native_inst.controller_config = Some(stale.clone());
            native_inst.android_native_backend = Some("LOCAL_SHIZUKU".into());
            instances.insert("android-1".into(), native_inst);

            let mut external_inst = InstanceRuntime::default();
            external_inst.controller_config = Some(ControllerConfig::Custom {
                name: "ext".into(),
                display_short_side: None,
                display_long_side: None,
                display_expand: None,
                display_raw: None,
            });
            instances.insert("ext-1".into(), external_inst);
        }
        let revoked = clear_idle_android_native_bindings_in_state(&maa_state);
        assert_eq!(revoked, vec![1]);
        {
            let instances = maa_state.instances.lock().unwrap();
            assert!(instances["android-1"].controller_config.is_none());
            assert!(instances["android-1"].android_native_backend.is_none());
            assert!(instances["ext-1"].controller_config.is_some());
        }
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

    #[test]
    fn android_direct_control_payloads_and_receipt_parsing_match_kotlin_bridge() {
        let pause_payload = build_pause_direct_payload(
            "inst-1",
            42,
            true,
            Some("cmd-1"),
            Some("run-1"),
            Some(7),
        );
        assert_eq!(
            pause_payload,
            serde_json::json!({
                "instanceId": "inst-1",
                "nativeTaskId": 42,
                "paused": true,
                "commandId": "cmd-1",
                "runId": "run-1",
                "controlEpoch": 7,
            })
        );

        let stop_payload = build_stop_after_run_direct_payload(
            "inst-1",
            42,
            true,
            None,
            None,
            None,
        );
        assert_eq!(
            stop_payload,
            serde_json::json!({
                "instanceId": "inst-1",
                "nativeTaskId": 42,
                "enabled": true,
            })
        );

        let stage_payload = build_stage_patch_direct_payload(
            "inst-1",
            42,
            "cmd-stage-1",
            "run-1",
            9,
            "patch_001",
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        );
        assert_eq!(stage_payload["patchId"], "patch_001");
        assert_eq!(stage_payload["controlEpoch"], 9);

        let cancel_payload = build_cancel_patch_direct_payload(
            "inst-1",
            42,
            "cmd-cancel-1",
            "run-1",
            9,
            None,
        );
        assert!(cancel_payload.get("patchId").is_none());

        let recovery_payload = build_recovery_action_direct_payload(
            "inst-1",
            42,
            "cmd-rec-1",
            "run-1",
            9,
            3,
            "dismiss_modal",
            Some(0),
        );
        assert_eq!(recovery_payload["expectedSceneEpoch"], 3);
        assert_eq!(recovery_payload["action"], "dismiss_modal");
        assert_eq!(recovery_payload["buttonIndex"], 0);

        let retry_payload = build_recovery_action_direct_payload(
            "inst-1",
            42,
            "cmd-rec-2",
            "run-1",
            9,
            4,
            "retry_support",
            None,
        );
        assert!(retry_payload.get("buttonIndex").is_none());

        let accepted = parse_android_direct_control_receipt(
            r#"{"accepted":true,"status":"accepted","appliedRevision":3}"#,
        )
        .unwrap();
        assert!(accepted.accepted);
        assert_eq!(accepted.status, "accepted");
        assert_eq!(accepted.applied_revision, Some(3));

        let rejected = parse_android_direct_control_receipt(
            r#"{"accepted":false,"status":"rejected","reason":"stale_control_epoch"}"#,
        )
        .unwrap();
        assert!(!rejected.accepted);
        assert_eq!(rejected.reason.as_deref(), Some("stale_control_epoch"));
        assert!(parse_android_direct_control_receipt("").is_err());
        assert!(parse_android_direct_control_receipt("{bad").is_err());

        let badge = build_remote_session_badge_payload(
            true,
            Some("tuner"),
            Some("PC-Workstation"),
            Some("sess-9"),
            Some("inst-1"),
        );
        assert_eq!(
            badge,
            serde_json::json!({
                "active": true,
                "role": "tuner",
                "peerName": "PC-Workstation",
                "sessionId": "sess-9",
                "instanceId": "inst-1",
            })
        );

        let fb_ok = parse_android_fallback_input_response(
            r#"{"ok":true,"accepted":true,"code":"OK","message":"ok","backend":"virtual_shizuku","displayId":2,"foregroundPackage":"com.bilibili.fatego","pixelX":640,"pixelY":360,"width":1280,"height":720}"#,
        )
        .unwrap();
        assert!(fb_ok.ok && fb_ok.accepted);
        assert_eq!(fb_ok.code, "OK");
        assert_eq!(fb_ok.backend.as_deref(), Some("virtual_shizuku"));
        assert_eq!(fb_ok.display_id, Some(2));
        assert_eq!(fb_ok.foreground_package.as_deref(), Some("com.bilibili.fatego"));

        let fb_err = parse_android_fallback_input_response(
            r#"{"ok":false,"accepted":false,"code":"UNSAFE_INPUT_CONTEXT","message":"not fgo"}"#,
        )
        .unwrap();
        assert!(!fb_err.ok && !fb_err.accepted);
        assert_eq!(fb_err.code, "UNSAFE_INPUT_CONTEXT");
        assert!(parse_android_fallback_input_response("").is_err());
    }

    #[test]
    fn android_launch_game_payload_response_and_native_bind_plan_match_jni_contract() {
        use crate::commands::types::ControllerConfig;

        assert_eq!(
            build_launch_game_direct_payload("auto", None, None, None, false),
            serde_json::json!({ "mode": "auto" })
        );
        assert_eq!(
            build_launch_game_direct_payload(
                "virtual",
                Some("virtual_shizuku"),
                Some("  Cn  "),
                Some("  com.bilibili.fatego  "),
                true,
            ),
            serde_json::json!({
                "mode": "virtual",
                "backend": "virtual_shizuku",
                "server": "Cn",
                "packageName": "com.bilibili.fatego",
                "forceRecreate": true,
            })
        );

        let ok = parse_android_launch_game_response(
            r#"{"ok":true,"accepted":true,"code":"OK","message":"Launched in virtual display","requestedMode":"auto","effectiveMode":"virtual","backend":"virtual_shizuku","reused":false,"overlayShown":false,"packageName":"com.bilibili.fatego","server":"Cn","displayId":2,"captureSession":3,"width":1280,"height":720,"missingPermissions":[]}"#,
        )
        .unwrap();
        assert!(ok.ok && ok.accepted);
        assert_eq!(ok.code, "OK");
        assert_eq!(ok.effective_mode.as_deref(), Some("virtual"));
        assert_eq!(ok.backend.as_deref(), Some("virtual_shizuku"));
        assert!(!ok.reused);
        assert!(!ok.overlay_shown);
        assert_eq!(ok.package_name.as_deref(), Some("com.bilibili.fatego"));
        assert_eq!(ok.server.as_deref(), Some("Cn"));
        assert_eq!(ok.display_id, Some(2));
        assert_eq!(ok.capture_session, Some(3));
        assert_eq!(ok.width, Some(1280));
        assert_eq!(ok.height, Some(720));
        assert!(ok.missing_permissions.is_empty());

        let missing = parse_android_launch_game_response(
            r#"{"ok":false,"accepted":false,"code":"MISSING_PERMISSIONS","message":"Shizuku required","requestedMode":"virtual","missingPermissions":["shizuku","overlay"]}"#,
        )
        .unwrap();
        assert!(!missing.ok && !missing.accepted);
        assert_eq!(missing.code, "MISSING_PERMISSIONS");
        assert_eq!(missing.missing_permissions, vec!["shizuku", "overlay"]);
        assert!(parse_android_launch_game_response("").is_err());
        assert!(parse_android_launch_game_response("{bad").is_err());

        // Auto-bind plans binding when no controller configured yet.
        assert_eq!(
            plan_agent_launch_native_bind(None, false, false, 3),
            Some(ControllerConfig::AndroidNative {
                capture_session: 3,
                display_short_side: None,
            })
        );

        // Idempotent no-op when already connected & valid on the same capture_session.
        let bound = ControllerConfig::AndroidNative {
            capture_session: 3,
            display_short_side: Some(720),
        };
        assert_eq!(plan_agent_launch_native_bind(Some(&bound), true, true, 3), None);

        // Rebinds if capture_session changed (e.g. switched from overlay session 1 to virtual session 3)
        // while preserving display_short_side.
        assert_eq!(
            plan_agent_launch_native_bind(Some(&bound), true, true, 4),
            Some(ControllerConfig::AndroidNative {
                capture_session: 4,
                display_short_side: Some(720),
            })
        );

        // Rebinds if controller is disconnected or capture session became invalid.
        assert_eq!(
            plan_agent_launch_native_bind(Some(&bound), false, true, 3),
            Some(ControllerConfig::AndroidNative {
                capture_session: 3,
                display_short_side: Some(720),
            })
        );
        assert_eq!(
            plan_agent_launch_native_bind(Some(&bound), true, false, 3),
            Some(ControllerConfig::AndroidNative {
                capture_session: 3,
                display_short_side: Some(720),
            })
        );

        // Negative capture_session never plans a bind.
        assert_eq!(plan_agent_launch_native_bind(None, false, false, -1), None);
    }

    #[test]
    fn rc11_device_health_and_release_display_parsers_match_jni_contract() {
        let health = parse_android_device_health_json(
            r#"{"screenOn":true,"keyguardLocked":false,"batteryPercent":82,"isCharging":true,"temperatureC":34.5,"transportKind":"virtual_shizuku","displayId":2,"gameProcessAlive":true,"captureHealthState":"healthy","virtualInputFaulted":false,"blackFrameDetected":true,"consecutiveBlackFrames":4}"#,
        )
        .unwrap();
        assert_eq!(health.screen_on, Some(true));
        assert_eq!(health.keyguard_locked, Some(false));
        assert_eq!(health.battery_percent, Some(82));
        assert_eq!(health.is_charging, Some(true));
        assert_eq!(health.temperature_c, Some(34.5));
        assert_eq!(health.transport_kind.as_deref(), Some("virtual_shizuku"));
        assert_eq!(health.display_id, Some(2));
        assert_eq!(health.game_process_alive, Some(true));
        assert_eq!(health.capture_health_state.as_deref(), Some("healthy"));
        assert_eq!(health.virtual_input_faulted, Some(false));
        assert_eq!(health.black_frame_detected, Some(true));
        assert_eq!(health.consecutive_black_frames, Some(4));

        // Honest nulls remain None when omitted.
        let sparse = parse_android_device_health_json(r#"{"screenOn":false,"keyguardLocked":true}"#).unwrap();
        assert_eq!(sparse.screen_on, Some(false));
        assert_eq!(sparse.keyguard_locked, Some(true));
        assert_eq!(sparse.battery_percent, None);
        assert_eq!(sparse.display_id, None);
        assert!(parse_android_device_health_json("").is_err());

        let rel = parse_android_release_display_response(
            r#"{"ok":true,"released":true,"previousDisplayId":2,"message":"Virtual display 2 released"}"#,
        )
        .unwrap();
        assert!(rel.ok && rel.released);
        assert_eq!(rel.previous_display_id, Some(2));
        assert!(rel.message.contains("released"));
        assert!(parse_android_release_display_response("").is_err());
    }

    #[test]
    fn webview_reclaim_blocked_payload_forwards_camel_case_and_omits_blank_reason() {
        assert_eq!(
            webview_reclaim_blocked_payload(true, Some("  dirty_editor  ".into())),
            serde_json::json!({ "blocked": true, "reason": "dirty_editor" })
        );
        assert_eq!(
            webview_reclaim_blocked_payload(false, None),
            serde_json::json!({ "blocked": false })
        );
        assert_eq!(
            webview_reclaim_blocked_payload(false, Some("   ".into())),
            serde_json::json!({ "blocked": false })
        );
    }

    #[test]
    fn sanitize_runtime_diagnostics_preserves_smaps_top_buckets_and_native_allocator() {
        let raw = serde_json::json!({
            "observedAt": "2026-12-28T01:00:00Z",
            "processUptimeSecs": 420,
            "memoryMiB": { "pssTotal": 280.4, "nativeHeapPss": 140.2 },
            "smapsTopBuckets": [
                {
                    "name": "[anon:scudo:primary]",
                    "pssMiB": 88.5,
                    "swapPssMiB": 12.1,
                    "rssMiB": 95.0,
                    "privateDirtyMiB": 88.5
                },
                {
                    "name": "libmxu_lib.so",
                    "pssMiB": 42.0,
                    "swapPssMiB": 0.0,
                    "rssMiB": 50.7,
                    "privateDirtyMiB": 0.4
                },
                {
                    "name": "/data/user/0/secret/path/foo.bin",
                    "pssMiB": 1.2,
                    "swapPssMiB": 0.0,
                    "rssMiB": 1.2,
                    "privateDirtyMiB": 1.2
                }
            ],
            "nativeAllocator": {
                "allocMiB": 182.5,
                "freeMiB": 24.3,
                "arenaMiB": 206.8,
                "mmapMiB": 12.0
            },
            "recentLogTail": ["12:00:00 I FGAA: trim complete"]
        })
        .to_string();

        let sanitized = sanitize_runtime_diagnostics_json(&raw).unwrap();
        let buckets = sanitized["smapsTopBuckets"].as_array().unwrap();
        assert_eq!(buckets.len(), 3);
        assert_eq!(buckets[0]["name"], "[anon:scudo:primary]");
        assert_eq!(buckets[0]["pssMiB"], 88.5);
        assert_eq!(buckets[0]["swapPssMiB"], 12.1);
        assert_eq!(buckets[0]["rssMiB"], 95.0);
        assert_eq!(buckets[0]["privateDirtyMiB"], 88.5);
        assert_eq!(buckets[1]["name"], "libmxu_lib.so");
        assert_eq!(buckets[2]["name"], "[path_redacted]");
        assert_eq!(
            sanitized["nativeAllocator"],
            serde_json::json!({
                "allocMiB": 182.5,
                "freeMiB": 24.3,
                "arenaMiB": 206.8,
                "mmapMiB": 12.0
            })
        );

        // Optional fields omitted or null stay clean without breaking deserialization.
        let minimal = sanitize_runtime_diagnostics_json(
            r#"{"observedAt":"2026-12-28T01:00:00Z","recentLogTail":[]}"#,
        )
        .unwrap();
        assert!(minimal.get("smapsTopBuckets").is_none());
        assert!(minimal.get("nativeAllocator").is_none());
    }
}
