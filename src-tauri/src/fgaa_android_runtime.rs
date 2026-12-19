#[cfg(target_os = "android")]
use tauri::Manager;

#[cfg(target_os = "android")]
struct AndroidRuntime(tauri::plugin::PluginHandle<tauri::Wry>);

#[cfg(target_os = "android")]
static NATIVE_APP: std::sync::OnceLock<tauri::AppHandle> = std::sync::OnceLock::new();

#[cfg(target_os = "android")]
pub(crate) fn release_input(generation: i64) -> Result<(), String> {
    let app = NATIVE_APP.get().ok_or("Android runtime is not initialized")?;
    app.state::<AndroidRuntime>().0
        .run_mobile_plugin::<serde_json::Value>("releaseNativeTouches", serde_json::json!({ "generation": generation }))
        .map(|_| ()).map_err(|error| error.to_string())
}

#[cfg(target_os = "android")]
pub(crate) fn revoke_input(session: i32) -> Option<i64> {
    let generation = crate::fgaa_android_frames::revoke_session(session)?;
    // Revocation is synchronous; cleanup never blocks the UI or an instance lock.
    if let Some(app) = NATIVE_APP.get().cloned() {
        tauri::async_runtime::spawn(async move {
            let result: Result<serde_json::Value, _> = app.state::<AndroidRuntime>().0
                .run_mobile_plugin_async("releaseNativeTouches", serde_json::json!({ "generation": generation })).await;
            if let Err(error) = result { log::warn!("Native touch cleanup failed: {error}"); }
        });
    }
    Some(generation)
}

#[cfg(target_os = "android")]
pub(crate) fn controller_config(session: i32) -> Result<maa_framework::common::AndroidNativeControllerConfig, String> {
    #[derive(serde::Deserialize)]
    struct Ready { library_path: String, session: i32, width: i32, height: i32, display_id: i32 }
    let app = NATIVE_APP.get().ok_or("Android runtime is not initialized")?;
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
#[cfg(target_os = "android")]
pub(crate) fn native_touch(args: serde_json::Value) -> Result<(), String> {
    let app = NATIVE_APP.get().ok_or("Android runtime is not initialized")?;
    let command = if args["method"] == 1 { "nativeStartGame" } else { "nativeTouch" };
    app.state::<AndroidRuntime>()
        .0
        .run_mobile_plugin::<serde_json::Value>(command, args)
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[cfg(target_os = "android")]
pub fn init() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("fgaa-android-runtime")
        .setup(|app, api| {
            let handle = api.register_android_plugin("com.misteo.mxu", "AndroidRuntimePlugin")?;
            app.manage(AndroidRuntime(handle));
            let _ = NATIVE_APP.set(app.clone());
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
#[tauri::command]
pub async fn fgaa_android_virtual_create(app: tauri::AppHandle, width: u32, height: u32, density: u32) -> Result<serde_json::Value, String> {
    invoke_input(&app, "virtualCreate", serde_json::json!({ "width": width, "height": height, "density": density })).await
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
