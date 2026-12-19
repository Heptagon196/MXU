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

#[cfg(target_os = "android")]
pub(crate) fn controller_config(session: i32) -> Result<maa_framework::common::AndroidNativeControllerConfig, String> {
    #[derive(serde::Deserialize)]
    struct Ready { library_path: String, session: i32, width: i32, height: i32, display_id: i32 }
    let app = current_native_app().ok_or("Android runtime is not initialized")?;
    let ready: Ready = app.state::<AndroidRuntime>().0
        .run_mobile_plugin("nativeControllerConfig", serde_json::json!({}))
        .map_err(|error| error.to_string())?;
    if ready.session != session { return Err("Screen capture session changed; reconnect".into()); }
    let display_id = u32::try_from(ready.display_id).map_err(|_| "Invalid capture display")?;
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
}
