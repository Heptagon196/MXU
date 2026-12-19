use tauri::Manager;

#[cfg(target_os = "android")]
struct DocumentStorage(tauri::plugin::PluginHandle<tauri::Wry>);

#[cfg(target_os = "android")]
pub fn init() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("fgaa-document-storage")
        .setup(|app, api| {
            app.manage(DocumentStorage(api.register_android_plugin("io.github.heptagon196.fgaa", "StorageDirectoryPlugin")?));
            Ok(())
        }).build()
}

#[cfg(target_os = "android")]
pub async fn route<T: serde::de::DeserializeOwned>(app: &tauri::AppHandle, args: serde_json::Value) -> Result<Option<T>, String> {
    let response: serde_json::Value = app.state::<DocumentStorage>().0.run_mobile_plugin_async("operation", args).await.map_err(|e| e.to_string())?;
    if response["active"] == false { return Ok(None); }
    serde_json::from_value(response["value"].clone()).map(Some).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn fgaa_choose_data_directory(app: tauri::AppHandle, reset: bool) -> Result<bool, String> {
    #[cfg(target_os = "android")]
    {
        let result: serde_json::Value = app.state::<DocumentStorage>().0.run_mobile_plugin_async(if reset { "reset" } else { "choose" }, serde_json::json!({})).await.map_err(|e| e.to_string())?;
        Ok(result["changed"] == true)
    }
    #[cfg(not(target_os = "android"))]
    {
        use tauri_plugin_dialog::DialogExt;
        tauri::async_runtime::spawn_blocking(move || {
            let chosen = if reset { None } else {
                match app.dialog().file().blocking_pick_folder() {
                    Some(path) => Some(path.into_path().map_err(|e| e.to_string())?),
                    None => return Ok(false),
                }
            };
            // Serialize with task starts; check after the dialog, since a task
            // may have started while the picker was open.
            let state = app.state::<std::sync::Arc<crate::commands::MaaState>>();
            let instances = state.instances.lock().map_err(|e| e.to_string())?;
            if instances.values().any(|instance| instance.tasker.as_ref().is_some_and(|tasker| tasker.running())) {
                return Err("Stop running tasks before changing the data directory".into());
            }
            crate::fgaa_data_location::choose(&crate::fgaa_storage::storage_root()?, chosen.as_deref())?;
            Ok(true)
        }).await.map_err(|e| e.to_string())?
    }
}
