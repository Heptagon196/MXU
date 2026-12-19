use serde::{Deserialize, Serialize};
#[cfg(target_os = "android")]
use tauri::Manager;

#[derive(Clone, Deserialize, Serialize)]
pub struct ExportFile {
    name: String,
    content: String,
}

#[derive(Default, Deserialize, Serialize)]
pub struct ExportResult {
    saved: usize,
    failed: Vec<String>,
    cancelled: bool,
}

fn validate(files: &[ExportFile]) -> Result<(), String> {
    for file in files {
        if file.name.is_empty() || file.name.len() > 240 || !file.name.ends_with(".fga")
            || file.name.chars().any(|c| c.is_control() || "<>:\"/\\|?*".contains(c))
            || file.name.starts_with('.')
        {
            return Err("Invalid export filename".into());
        }
    }
    Ok(())
}

#[cfg(target_os = "android")]
struct ExportPlugin(tauri::plugin::PluginHandle<tauri::Wry>);

#[cfg(target_os = "android")]
pub fn init() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("fgaa-export")
        .setup(|app, api| {
            app.manage(ExportPlugin(api.register_android_plugin("io.github.heptagon196.fgaa", "BattleExportPlugin")?));
            Ok(())
        })
        .build()
}

#[cfg(not(target_os = "android"))]
fn write_files(directory: &std::path::Path, files: &[ExportFile]) -> ExportResult {
    use std::io::Write;
    let mut result = ExportResult::default();
    for file in files {
        let stem = file.name.trim_end_matches(".fga");
        let written = (|| -> std::io::Result<()> {
            for suffix in 0..10000 {
                let name = if suffix == 0 { file.name.clone() } else { format!("{stem} ({suffix}).fga") };
                let path = directory.join(name);
                match std::fs::OpenOptions::new().write(true).create_new(true).open(&path) {
                    Ok(mut output) => {
                        let status = output.write_all(file.content.as_bytes()).and_then(|_| output.sync_all());
                        drop(output);
                        if status.is_err() { let _ = std::fs::remove_file(path); }
                        return status;
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                    Err(error) => return Err(error),
                }
            }
            Err(std::io::Error::other("Too many duplicate filenames"))
        })();
        if written.is_ok() { result.saved += 1; } else { result.failed.push(file.name.clone()); }
    }
    result
}

#[tauri::command]
pub async fn fgaa_export_battles(app: tauri::AppHandle, directory: Option<String>, files: Vec<ExportFile>) -> Result<ExportResult, String> {
    validate(&files)?;
    #[cfg(target_os = "android")]
    {
        let _ = directory;
        app.state::<ExportPlugin>().0.run_mobile_plugin_async("exportFiles", serde_json::json!({ "files": files }))
            .await.map_err(|error| error.to_string())
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        let directory = std::path::PathBuf::from(directory.ok_or("Missing export directory")?);
        if !directory.is_absolute() || !directory.is_dir() { return Err("Invalid export directory".into()); }
        tauri::async_runtime::spawn_blocking(move || write_files(&directory, &files)).await.map_err(|error| error.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn export_preserves_existing_files_and_continues_after_failure() {
        let root = std::env::temp_dir().join(format!("fgaa-export-{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("same.fga"), "existing").unwrap();
        let files = vec![ExportFile { name: "same.fga".into(), content: "first".into() }, ExportFile { name: "same.fga".into(), content: "second".into() }];
        assert!(validate(&files).is_ok());
        let result = write_files(&root, &files);
        assert_eq!(result.saved, 2);
        assert!(result.failed.is_empty());
        assert_eq!(std::fs::read_to_string(root.join("same.fga")).unwrap(), "existing");
        assert_eq!(std::fs::read_to_string(root.join("same (1).fga")).unwrap(), "first");
        assert_eq!(std::fs::read_to_string(root.join("same (2).fga")).unwrap(), "second");
        let result = write_files(&root.join("missing"), &files);
        assert_eq!(result.saved, 0);
        assert_eq!(result.failed.len(), 2);
        assert!(validate(&[ExportFile { name: "../escape.fga".into(), content: "".into() }]).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }
}
