//! Desktop contract shared with FileStorageLocation in the Agent.
use std::{fs, path::{Path, PathBuf}};

pub(crate) fn selected(root: &Path) -> Result<PathBuf, String> {
    let default = root.join("data/fga");
    let settings = root.join("data/fgaa/storage-location.json");
    let metadata = match fs::metadata(&settings) {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(default),
        Err(error) => return Err(error.to_string()),
    };
    if metadata.len() > 64 * 1024 { return Err("Storage location settings are too large".into()); }
    let value: serde_json::Value = serde_json::from_str(&fs::read_to_string(settings).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    if value["version"].as_u64() != Some(1) { return Err("Unsupported storage location version".into()); }
    let directory = value.get("directory").ok_or("Missing storage directory")?;
    if directory.is_null() { return Ok(default); }
    let path = PathBuf::from(directory.as_str().ok_or("Invalid storage directory")?);
    if !path.is_absolute() || !path.is_dir() { return Err("Selected storage directory is unavailable".into()); }
    path.canonicalize().map_err(|e| e.to_string())
}

/// Persist the same versioned contract read by the JVM at each task start.
pub(crate) fn choose(root: &Path, directory: Option<&Path>) -> Result<(), String> {
    if let Some(path) = directory {
        if !path.is_absolute() || !path.is_dir() {
            return Err("Selected storage directory is unavailable".into());
        }
        let probe = path.join(format!(".fgaa-write-check-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
                .map_err(|e| e.to_string())?.as_nanos()));
        let file = fs::OpenOptions::new().write(true).create_new(true).open(&probe)
            .map_err(|e| e.to_string())?;
        let result = file.sync_all().map_err(|e| e.to_string());
        drop(file);
        fs::remove_file(&probe).map_err(|e| e.to_string())?;
        result?;
    }
    let directory = directory.map(|path| path.to_str().ok_or("Storage path is not UTF-8"))
        .transpose()?;
    let target = root.join("data/fgaa/storage-location.json");
    fs::create_dir_all(target.parent().unwrap()).map_err(|e| e.to_string())?;
    crate::fgaa_storage::atomic_write(&target,
        &serde_json::json!({"version": 1, "directory": directory}).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn selection_reset_and_invalid_settings_match_agent_contract() {
        let root = std::env::temp_dir().join(format!("fgaa-location-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(root.join("data/fgaa")).unwrap();
        let config = root.join("data/fgaa/storage-location.json");
        let custom = root.join("custom");
        fs::create_dir(&custom).unwrap();
        assert_eq!(selected(&root).unwrap(), root.join("data/fga"));
        fs::write(&config, serde_json::json!({"version":1,"directory":custom}).to_string()).unwrap();
        assert_eq!(selected(&root).unwrap(), custom.canonicalize().unwrap());
        fs::write(&config, r#"{"version":1,"directory":null}"#).unwrap();
        assert_eq!(selected(&root).unwrap(), root.join("data/fga"));
        for invalid in ["{}", "{", r#"{"version":2,"directory":null}"#,
            r#"{"version":1,"directory":"relative"}"#, r#"{"version":1,"directory":42}"#] {
            fs::write(&config, invalid).unwrap();
            assert!(selected(&root).is_err());
        }
        fs::write(&config, serde_json::json!({"version":1,"directory":root.join("missing")}).to_string()).unwrap();
        assert!(selected(&root).is_err());
        assert!(!root.join("missing").exists());
        choose(&root, Some(&custom)).unwrap();
        assert_eq!(selected(&root).unwrap(), custom.canonicalize().unwrap());
        let saved = fs::read(&config).unwrap();
        assert!(choose(&root, Some(&root.join("not-created"))).is_err());
        assert_eq!(fs::read(&config).unwrap(), saved);
        assert_eq!(fs::read_dir(&custom).unwrap().count(), 0);
        choose(&root, None).unwrap();
        assert_eq!(selected(&root).unwrap(), root.join("data/fga"));
        fs::remove_dir_all(root).unwrap();
    }
}
