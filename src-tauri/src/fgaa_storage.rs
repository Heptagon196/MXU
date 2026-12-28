use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
};

static STORAGE_LOCK: Mutex<()> = Mutex::new(());
const MAX_SIZE: usize = 32 * 1024 * 1024;

pub(crate) fn storage_root() -> Result<PathBuf, String> {
    // Commands may arrive before setup has published the mobile directories.
    // Run only on the blocking pool: never call the Android path plugin here.
    #[cfg(mobile)]
    {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        loop {
            match crate::commands::utils::get_app_data_dir() {
                Ok(root) => return Ok(root),
                Err(error) if std::time::Instant::now() >= deadline => return Err(error),
                Err(_) => std::thread::sleep(std::time::Duration::from_millis(25)),
            }
        }
    }
    #[cfg(desktop)]
    crate::commands::utils::get_app_data_dir()
}

fn path(root: &Path, key: &str) -> Result<PathBuf, String> {
    let name = match key {
        "library" => "battle-library.json",
        "globals" => "global-settings.json",
        _ => return Err("Unknown FGA document".into()),
    };
    Ok(root.join("data").join("fgaa").join(name))
}

fn validate_for_key(key: &str, value: &str) -> Result<(), String> {
    if value.len() > MAX_SIZE {
        return Err("FGA document too large".into());
    }
    let json: serde_json::Value = serde_json::from_str(value).map_err(|e| e.to_string())?;
    if !json.is_object() || json.get("version").and_then(|v| v.as_u64()) != Some(1) {
        return Err("Unsupported FGA document version".into());
    }
    if key == "globals" {
        if let Some(overrides) = json.get("serverOverrides") {
            if !overrides.is_null() {
                let map = overrides
                    .as_object()
                    .ok_or_else(|| "Invalid serverOverrides map in global settings".to_string())?;
                for (server_key, entry) in map {
                    if server_key.trim().is_empty() || !entry.is_object() {
                        return Err(format!(
                            "Invalid serverOverrides entry for '{server_key}' in global settings"
                        ));
                    }
                }
            }
        }
    }
    Ok(())
}

fn read(key: &str, path: &Path) -> Result<Option<String>, String> {
    match fs::metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
        Ok(meta) if meta.len() > MAX_SIZE as u64 => return Err("FGA document too large".into()),
        Ok(_) => {}
    }
    let value = fs::read_to_string(path).map_err(|e| e.to_string())?;
    validate_for_key(key, &value)?;
    Ok(Some(value))
}

pub(crate) fn sha256_hex(content: &str) -> String {
    format!("{:x}", Sha256::digest(content.as_bytes()))
}

pub(crate) fn read_battle_library_from_root(
    root: &Path,
) -> Result<Option<(String, serde_json::Value)>, String> {
    let target = path(root, "library")?;
    let _guard = STORAGE_LOCK.lock().map_err(|e| e.to_string())?;
    let Some(raw) = read("library", &target)? else {
        return Ok(None);
    };
    let doc: serde_json::Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    Ok(Some((raw, doc)))
}

pub(crate) fn battle_library_sha256_from_root(root: &Path) -> Result<Option<String>, String> {
    Ok(read_battle_library_from_root(root)?.map(|(raw, _)| sha256_hex(&raw)))
}

pub(crate) fn current_battle_library_sha256() -> Option<String> {
    let root = storage_root().ok()?;
    battle_library_sha256_from_root(&root).ok().flatten()
}

#[allow(dead_code)]
pub(crate) fn find_battle_library_entry(
    doc: &serde_json::Value,
    entry_id: &str,
) -> Option<serde_json::Value> {
    let trimmed = entry_id.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(entries) = doc.get("entries").and_then(|v| v.as_array()) {
        for item in entries {
            if item.get("id").and_then(|v| v.as_str()) == Some(trimmed) {
                if let Some(data) = item.get("data").filter(|v| v.is_object()) {
                    return Some(data.clone());
                }
            }
        }
    }
    None
}

#[allow(dead_code)]
fn normalize_server_region(server: &str) -> &str {
    server
        .trim()
        .strip_suffix(" BFGO")
        .unwrap_or_else(|| server.trim())
}

/// Reloads the matching `battleConfig` entry fresh from `<root>/data/fgaa/battle-library.json`
/// into an `FGAA_Battle` pipeline override JSON payload (Issue #24).
///
/// - Non-battle entries (`FGAA_Detect`, `FGAA_FP`, etc.) are returned unchanged (`Ok((orig, false))`).
/// - If `battle-library.json` is absent on disk, preserves the existing snapshot (`Ok((orig, false))`).
/// - If `battle-library.json` is present and valid, updates `custom_action_param.battleConfig`
///   with the live disk entry so external edits (e.g. `adb run-as` overwrite) take effect without
///   restarting FGAA.
#[allow(dead_code)]
pub(crate) fn refresh_battle_config_in_pipeline_override_from_root(
    entry: &str,
    pipeline_override: &str,
    root: &Path,
) -> Result<(String, bool), String> {
    if entry != "FGAA_Battle" {
        return Ok((pipeline_override.to_string(), false));
    }

    let mut parsed: serde_json::Value =
        serde_json::from_str(pipeline_override).map_err(|e| format!("Invalid battle pipeline JSON: {e}"))?;

    let param_ref = if let Some(arr) = parsed.as_array_mut() {
        arr.first_mut()
            .and_then(|v| v.get_mut("FGAA_Battle"))
            .and_then(|v| v.get_mut("custom_action_param"))
    } else {
        parsed
            .get_mut("FGAA_Battle")
            .and_then(|v| v.get_mut("custom_action_param"))
    };

    let Some(param) = param_ref.and_then(|v| v.as_object_mut()) else {
        return Ok((pipeline_override.to_string(), false));
    };

    let battle_config_id = param
        .get("launcher")
        .and_then(|v| v.get("battle_config"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    let Some(entry_id) = battle_config_id else {
        return Ok((pipeline_override.to_string(), false));
    };

    let Some((_raw, doc)) = read_battle_library_from_root(root)? else {
        return Ok((pipeline_override.to_string(), false));
    };

    let Some(mut fresh_data) = find_battle_library_entry(&doc, &entry_id) else {
        return Ok((pipeline_override.to_string(), false));
    };

    if let (Some(task_server), Some(config_server)) = (
        param.get("server").and_then(|v| v.as_str()),
        fresh_data
            .get("battle_config_server")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "Any"),
    ) {
        if normalize_server_region(config_server) != normalize_server_region(task_server) {
            return Err(format!(
                "Battle configuration '{entry_id}' server '{config_server}' does not match task server '{task_server}'"
            ));
        }
    }

    // Preserve host compatibility if the existing snapshot had stripped editor-only metadata
    // (`fgaa_party_editor` with no active runtime features).
    let had_party_editor = param
        .get("battleConfig")
        .and_then(|v| v.get("fgaa_party_editor"))
        .is_some();
    if !had_party_editor {
        if let Some(pe) = fresh_data.get("fgaa_party_editor").and_then(|v| v.as_object()) {
            let has_conditional = pe
                .get("conditionalBattle")
                .is_some_and(|v| !v.is_null());
            let support_source = pe
                .get("supportSource")
                .and_then(|v| v.as_str())
                .unwrap_or("legacy");
            if !has_conditional && support_source == "legacy" {
                if let Some(obj) = fresh_data.as_object_mut() {
                    obj.remove("fgaa_party_editor");
                }
            }
        }
    }

    let changed = param.get("battleConfig") != Some(&fresh_data);
    if !changed {
        return Ok((pipeline_override.to_string(), false));
    }

    param.insert("battleConfig".into(), fresh_data);
    let updated = serde_json::to_string(&parsed).map_err(|e| e.to_string())?;
    log::info!(
        "Refreshed FGAA_Battle config '{}' from disk battle-library.json",
        entry_id
    );
    Ok((updated, true))
}

#[cfg(any(target_os = "android", test))]
#[allow(dead_code)]
pub(crate) fn refresh_battle_config_from_disk(
    entry: &str,
    pipeline_override: &str,
) -> Result<(String, bool), String> {
    let root = storage_root()?;
    refresh_battle_config_in_pipeline_override_from_root(entry, pipeline_override, &root)
}

pub(crate) fn atomic_write(path: &Path, value: &str) -> Result<(), String> {
    let temporary = path.with_extension("tmp");
    let mut file = fs::File::create(&temporary).map_err(|e| e.to_string())?;
    file.write_all(value.as_bytes())
        .map_err(|e| e.to_string())?;
    file.sync_all().map_err(|e| e.to_string())?;
    drop(file);
    fs::rename(&temporary, path).map_err(|e| e.to_string())
}

fn save(root: &Path, key: &str, expected: Option<&str>, value: &str) -> Result<(), String> {
    validate_for_key(key, value)?;
    let target = path(root, key)?;
    let previous = read(key, &target)?;
    if previous.as_deref() != expected {
        return Err("FGA document changed on disk; reload before saving".into());
    }
    fs::create_dir_all(target.parent().unwrap()).map_err(|e| e.to_string())?;
    if let Some(previous) = previous {
        atomic_write(&target.with_extension("json.bak"), &previous)?;
    }
    atomic_write(&target, value)
}

#[tauri::command]
pub async fn fgaa_read_document(key: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = storage_root()?;
        let _guard = STORAGE_LOCK.lock().map_err(|e| e.to_string())?;
        read(&key, &path(&root, &key)?)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn fgaa_save_document(
    key: String,
    expected: Option<String>,
    value: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = storage_root()?;
        let _guard = STORAGE_LOCK.lock().map_err(|e| e.to_string())?;
        save(&root, &key, expected.as_deref(), &value)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn persistence_conflicts_backup_and_corruption() {
        let root = std::env::temp_dir().join(format!(
            "fgaa-storage-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let target = path(&root, "library").unwrap();
        let first = r#"{"version":1,"entries":[]}"#;
        let next = r#"{"version":1,"entries":[{"id":"a","data":{}}]}"#;
        assert_eq!(read("library", &target).unwrap(), None);
        save(&root, "library", None, first).unwrap();
        assert!(save(&root, "library", None, next).is_err());
        assert_eq!(read("library", &target).unwrap().as_deref(), Some(first));
        save(&root, "library", Some(first), next).unwrap();
        assert_eq!(read("library", &target).unwrap().as_deref(), Some(next));
        assert_eq!(
            fs::read_to_string(target.with_extension("json.bak")).unwrap(),
            first
        );
        // A failed staging write must leave the committed document readable.
        fs::create_dir(target.with_extension("tmp")).unwrap();
        assert!(save(&root, "library", Some(next), first).is_err());
        assert_eq!(read("library", &target).unwrap().as_deref(), Some(next));
        fs::remove_dir(target.with_extension("tmp")).unwrap();
        fs::write(&target, "broken").unwrap();
        assert!(save(&root, "library", Some("broken"), first).is_err());
        assert_eq!(fs::read_to_string(&target).unwrap(), "broken");
        assert!(path(&root, "../other").is_err());
        assert!(save(&root, "globals", None, r#"{"version":2}"#).is_err());

        // global-settings.json preserves optional serverOverrides map while enforcing version 1
        let globals_with_overrides = r#"{"version":1,"settings":{"waitMultiplier":1.0},"serverOverrides":{"JP":{"waitMultiplier":1.2},"CN":{"waitMultiplier":0.9}}}"#;
        save(&root, "globals", None, globals_with_overrides).unwrap();
        let globals_path = path(&root, "globals").unwrap();
        assert_eq!(
            read("globals", &globals_path).unwrap().as_deref(),
            Some(globals_with_overrides)
        );
        assert!(save(
            &root,
            "globals",
            Some(globals_with_overrides),
            r#"{"version":1,"serverOverrides":["not-an-object"]}"#
        )
        .is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn refresh_battle_config_reloads_external_disk_edits_without_restart() {
        let root = std::env::temp_dir().join(format!(
            "fgaa-battle-refresh-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let stale_pipeline = serde_json::json!([{
            "FGAA_Battle": {
                "action": "Custom",
                "custom_action": "FGAA_RUN",
                "custom_action_param": {
                    "protocol": 1,
                    "mode": "Battle",
                    "server": "Cn",
                    "globals": {},
                    "launcher": { "battle_config": "lb2-tree" },
                    "battleConfig": {
                        "autoskill_name": "LB2",
                        "autoskill_cmd": "idf3x21ac3df3j6"
                    }
                }
            }
        }])
        .to_string();

        // Missing file on disk gracefully keeps snapshot unchanged.
        let (unchanged, did_change) = refresh_battle_config_in_pipeline_override_from_root(
            "FGAA_Battle",
            &stale_pipeline,
            &root,
        )
        .unwrap();
        assert!(!did_change);
        assert_eq!(unchanged, stale_pipeline);

        // External overwrite writes updated autoskill_cmd (with e3) directly to disk.
        let disk_v2 = serde_json::json!({
            "version": 1,
            "entries": [{
                "id": "lb2-tree",
                "data": {
                    "autoskill_name": "LB2 v2",
                    "autoskill_cmd": "ide3f3x21ac3df3j6",
                    "battle_config_server": "Cn"
                }
            }]
        })
        .to_string();
        let target = path(&root, "library").unwrap();
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        fs::write(&target, &disk_v2).unwrap();

        let (refreshed, did_change) = refresh_battle_config_in_pipeline_override_from_root(
            "FGAA_Battle",
            &stale_pipeline,
            &root,
        )
        .unwrap();
        assert!(did_change);
        let refreshed_val: serde_json::Value = serde_json::from_str(&refreshed).unwrap();
        assert_eq!(
            refreshed_val[0]["FGAA_Battle"]["custom_action_param"]["battleConfig"]["autoskill_cmd"],
            "ide3f3x21ac3df3j6"
        );
        assert_eq!(
            refreshed_val[0]["FGAA_Battle"]["custom_action_param"]["battleConfig"]["autoskill_name"],
            "LB2 v2"
        );

        // Re-running when already up to date reports did_change=false.
        let (_again, did_change_again) = refresh_battle_config_in_pipeline_override_from_root(
            "FGAA_Battle",
            &refreshed,
            &root,
        )
        .unwrap();
        assert!(!did_change_again);

        // Non-battle entries are untouched.
        let detect_pipeline = r#"{"FGAA_Detect":{"custom_action_param":{"mode":"Detect"}}}"#;
        let (detect_out, detect_changed) = refresh_battle_config_in_pipeline_override_from_root(
            "FGAA_Detect",
            detect_pipeline,
            &root,
        )
        .unwrap();
        assert!(!detect_changed);
        assert_eq!(detect_out, detect_pipeline);

        // Server mismatch on disk fails loudly instead of running wrong-server battle config.
        let wrong_server = serde_json::json!({
            "version": 1,
            "entries": [{
                "id": "lb2-tree",
                "data": {
                    "autoskill_name": "LB2 JP",
                    "autoskill_cmd": "ide3f3x21ac3df3j6",
                    "battle_config_server": "Jp"
                }
            }]
        })
        .to_string();
        fs::write(&target, &wrong_server).unwrap();
        assert!(refresh_battle_config_in_pipeline_override_from_root(
            "FGAA_Battle",
            &stale_pipeline,
            &root,
        )
        .is_err());

        // Corrupt JSON on disk fails loudly instead of silently using stale config.
        fs::write(&target, "{corrupt").unwrap();
        assert!(refresh_battle_config_in_pipeline_override_from_root(
            "FGAA_Battle",
            &stale_pipeline,
            &root,
        )
        .is_err());

        fs::remove_dir_all(root).unwrap();
    }
}
