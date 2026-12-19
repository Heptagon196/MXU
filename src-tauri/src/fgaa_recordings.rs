use std::{fs, path::{Path, PathBuf}};

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Recording { name: String, bytes: u64, modified_ms: u64 }

fn valid_name(name: &str) -> bool {
    let Some(stem) = name.strip_prefix("recording-").and_then(|v| v.strip_suffix(".mp4").or_else(|| v.strip_suffix(".avi"))) else { return false; };
    stem.len() == 36 && stem.chars().enumerate().all(|(i,c)|
        if [8,13,18,23].contains(&i) { c == '-' } else { c.is_ascii_hexdigit() })
}
fn folder(root: &Path) -> Result<PathBuf, String> {
    #[cfg(desktop)]
    let data = crate::fgaa_data_location::selected(root)?;
    #[cfg(not(desktop))]
    let data = root.join("data/fga");
    let path = data.join("recordings");
    if path.exists() && path.canonicalize().map_err(|e| e.to_string())?.parent() != Some(data.canonicalize().map_err(|e| e.to_string())?.as_path()) {
        return Err("Recording directory is outside the data directory".into());
    }
    Ok(path)
}
fn resolve(folder: &Path, name: &str) -> Result<PathBuf, String> {
    if !valid_name(name) { return Err("Invalid recording name".into()); }
    let path = folder.join(name);
    let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
    if !meta.is_file() || meta.file_type().is_symlink() { return Err("Recording is not a regular file".into()); }
    Ok(path)
}
fn list(folder: &Path) -> Result<Vec<Recording>, String> {
    if !folder.exists() { return Ok(vec![]); }
    let mut items = vec![];
    for entry in fs::read_dir(folder).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if !valid_name(&name) || !entry.file_type().map_err(|e| e.to_string())?.is_file() { continue; }
        let meta = entry.metadata().map_err(|e| e.to_string())?;
        items.push(Recording { name, bytes: meta.len(), modified_ms: meta.modified().ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok()).map(|time| time.as_millis() as u64).unwrap_or(0) });
    }
    items.sort_by(|a,b| b.modified_ms.cmp(&a.modified_ms).then(a.name.cmp(&b.name)));
    Ok(items)
}
#[tauri::command]
pub async fn fgaa_list_recordings() -> Result<Vec<Recording>, String> {
    tauri::async_runtime::spawn_blocking(|| list(&folder(&crate::fgaa_storage::storage_root()?)?)).await.map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn fgaa_open_recording(app: tauri::AppHandle, name: String) -> Result<(), String> {
    let checked_name = name.clone();
    let path = tauri::async_runtime::spawn_blocking(move || resolve(&folder(&crate::fgaa_storage::storage_root()?)?, &checked_name)).await.map_err(|e| e.to_string())??;
    #[cfg(target_os = "android")]
    { let _ = path; crate::fgaa_android_runtime::open_recording(&app, &name).await }
    #[cfg(not(target_os = "android"))]
    { use tauri_plugin_opener::OpenerExt; app.opener().open_path(path.to_string_lossy().into_owned(), None::<&str>).map_err(|e| e.to_string()) }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn only_final_recording_names_are_accepted() {
        assert!(valid_name("recording-96e2721f-3c29-4351-9b3f-4f8299318d87.mp4"));
        assert!(valid_name("recording-96e2721f-3c29-4351-9b3f-4f8299318d87.avi"));
        for name in ["../video.mp4", "recording-96e2721f-3c29-4351-9b3f-4f8299318d87.partial.mp4", "recording-anything.mp4"] { assert!(!valid_name(name)); }
    }
}
