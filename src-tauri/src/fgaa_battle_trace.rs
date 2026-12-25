use std::{
    fs,
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};

const TRACE_PREFIX: &str = "trace-";
const TRACE_SUFFIX: &str = ".jsonl";
const SCREENSHOTS_SUBDIR: &str = "screenshots";
const SCREENSHOT_IMAGE_SUFFIX: &str = ".png";
const SCREENSHOT_CONTEXT_SUFFIX: &str = ".context.json";

fn is_battle_trace_file(name: &str) -> bool {
    name.starts_with(TRACE_PREFIX) && name.ends_with(TRACE_SUFFIX)
}

fn is_screenshot_image_file(name: &str) -> bool {
    name.to_ascii_lowercase().ends_with(SCREENSHOT_IMAGE_SUFFIX)
}

fn is_screenshot_artifact_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.ends_with(SCREENSHOT_IMAGE_SUFFIX) || lower.ends_with(SCREENSHOT_CONTEXT_SUFFIX)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BattleTraceStats {
    pub trace_file_count: u64,
    pub screenshot_count: u64,
    pub total_bytes: u64,
    pub directory: String,
    #[serde(default)]
    pub using_custom_directory: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BattleTraceClearResult {
    pub deleted_files: u64,
    pub freed_bytes: u64,
}

fn resolve_fga_data_dir(root: &Path) -> Result<PathBuf, String> {
    #[cfg(desktop)]
    let data = crate::fgaa_data_location::selected(root)?;
    #[cfg(not(desktop))]
    let data = root.join("data/fga");
    Ok(data)
}

fn ensure_not_symlink_escape(data_dir: &Path, candidate: &Path) -> Result<(), String> {
    let meta = match fs::symlink_metadata(candidate) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.to_string()),
    };
    if meta.file_type().is_symlink() {
        return Err("Battle trace path must not be a symlink".into());
    }
    if meta.is_dir() && data_dir.exists() {
        let canonical_data = data_dir.canonicalize().map_err(|e| e.to_string())?;
        let canonical_target = candidate.canonicalize().map_err(|e| e.to_string())?;
        if !canonical_target.starts_with(&canonical_data) {
            return Err("Battle trace path escapes data directory".into());
        }
    }
    Ok(())
}

/// Resolves `<fga_data_dir>/logs/battle-trace` using the exact same FGA data root
/// as `BattleTraceRecorder.defaultDir(runStorage.dataDirectory())` in `engine/host`.
pub(crate) fn battle_trace_dir(root: &Path) -> Result<PathBuf, String> {
    let data = resolve_fga_data_dir(root)?;
    let logs_dir = data.join("logs");
    ensure_not_symlink_escape(&data, &logs_dir)?;
    let trace_dir = logs_dir.join("battle-trace");
    ensure_not_symlink_escape(&data, &trace_dir)?;
    Ok(trace_dir)
}

fn stats_for_dir(base_dir: &Path) -> Result<BattleTraceStats, String> {
    let directory = base_dir.to_string_lossy().into_owned();
    let base_meta = match fs::symlink_metadata(base_dir) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(BattleTraceStats {
                trace_file_count: 0,
                screenshot_count: 0,
                total_bytes: 0,
                directory,
                using_custom_directory: false,
            });
        }
        Err(e) => return Err(e.to_string()),
    };
    if base_meta.file_type().is_symlink() {
        return Err("Battle trace directory must not be a symlink".into());
    }
    if !base_meta.is_dir() {
        return Ok(BattleTraceStats {
            trace_file_count: 0,
            screenshot_count: 0,
            total_bytes: 0,
            directory,
            using_custom_directory: false,
        });
    }

    let mut trace_file_count = 0u64;
    let mut screenshot_count = 0u64;
    let mut total_bytes = 0u64;

    for entry in fs::read_dir(base_dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let ft = entry.file_type().map_err(|e| e.to_string())?;
        if !ft.is_file() {
            continue;
        }
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        if !is_battle_trace_file(name) {
            continue;
        }
        trace_file_count += 1;
        if let Ok(meta) = entry.metadata() {
            total_bytes = total_bytes.saturating_add(meta.len());
        }
    }

    let screenshots_dir = base_dir.join(SCREENSHOTS_SUBDIR);
    if let Ok(ss_meta) = fs::symlink_metadata(&screenshots_dir) {
        if !ss_meta.file_type().is_symlink() && ss_meta.is_dir() {
            for entry in fs::read_dir(&screenshots_dir).map_err(|e| e.to_string())? {
                let entry = entry.map_err(|e| e.to_string())?;
                let ft = entry.file_type().map_err(|e| e.to_string())?;
                if !ft.is_file() {
                    continue;
                }
                let file_name = entry.file_name();
                let Some(name) = file_name.to_str() else {
                    continue;
                };
                if !is_screenshot_artifact_file(name) {
                    continue;
                }
                if is_screenshot_image_file(name) {
                    screenshot_count += 1;
                }
                if let Ok(meta) = entry.metadata() {
                    total_bytes = total_bytes.saturating_add(meta.len());
                }
            }
        }
    }

    Ok(BattleTraceStats {
        trace_file_count,
        screenshot_count,
        total_bytes,
        directory,
        using_custom_directory: false,
    })
}

fn delete_matching_regular_files_in(
    dir: &Path,
    canonical_base: &Path,
    matches: impl Fn(&str) -> bool,
    deleted_files: &mut u64,
    freed_bytes: &mut u64,
) -> Result<(), String> {
    let dir_meta = match fs::symlink_metadata(dir) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.to_string()),
    };
    if dir_meta.file_type().is_symlink() || !dir_meta.is_dir() {
        return Ok(());
    }
    let canonical_dir = dir.canonicalize().map_err(|e| e.to_string())?;
    if !canonical_dir.starts_with(canonical_base) {
        return Err("Refusing to clear directory outside battle-trace root".into());
    }

    for entry in fs::read_dir(&canonical_dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let ft = entry.file_type().map_err(|e| e.to_string())?;
        if !ft.is_file() {
            continue;
        }
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        if !matches(name) {
            continue;
        }
        let path = entry.path();
        let canonical_file = match path.canonicalize() {
            Ok(p) => p,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e.to_string()),
        };
        if !canonical_file.starts_with(canonical_base) {
            continue;
        }
        let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
        match fs::remove_file(&canonical_file) {
            Ok(()) => {
                *deleted_files += 1;
                *freed_bytes = freed_bytes.saturating_add(size);
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    Ok(())
}

fn clear_dir(base_dir: &Path) -> Result<BattleTraceClearResult, String> {
    let base_meta = match fs::symlink_metadata(base_dir) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(BattleTraceClearResult {
                deleted_files: 0,
                freed_bytes: 0,
            });
        }
        Err(e) => return Err(e.to_string()),
    };
    if base_meta.file_type().is_symlink() {
        return Err("Battle trace directory must not be a symlink".into());
    }
    if !base_meta.is_dir() {
        return Ok(BattleTraceClearResult {
            deleted_files: 0,
            freed_bytes: 0,
        });
    }

    let canonical_base = base_dir.canonicalize().map_err(|e| e.to_string())?;
    let mut deleted_files = 0u64;
    let mut freed_bytes = 0u64;

    delete_matching_regular_files_in(
        &base_dir.join(SCREENSHOTS_SUBDIR),
        &canonical_base,
        is_screenshot_artifact_file,
        &mut deleted_files,
        &mut freed_bytes,
    )?;
    delete_matching_regular_files_in(
        base_dir,
        &canonical_base,
        is_battle_trace_file,
        &mut deleted_files,
        &mut freed_bytes,
    )?;

    Ok(BattleTraceClearResult {
        deleted_files,
        freed_bytes,
    })
}

#[tauri::command]
pub async fn fgaa_get_battle_trace_stats(app: tauri::AppHandle) -> Result<BattleTraceStats, String> {
    #[cfg(target_os = "android")]
    {
        if let Some(mut saf_stats) = crate::fgaa_document_storage::route::<BattleTraceStats>(
            &app,
            serde_json::json!({ "operation": "battleTraceStats" }),
        )
        .await?
        {
            saf_stats.using_custom_directory = true;
            // Include any leftover private-dir logs so stats and Clear stay consistent.
            if let Ok(local_stats) = tauri::async_runtime::spawn_blocking(|| {
                let root = crate::fgaa_storage::storage_root()?;
                let dir = battle_trace_dir(&root)?;
                stats_for_dir(&dir)
            })
            .await
            .map_err(|e| e.to_string())?
            {
                saf_stats.trace_file_count = saf_stats
                    .trace_file_count
                    .saturating_add(local_stats.trace_file_count);
                saf_stats.screenshot_count = saf_stats
                    .screenshot_count
                    .saturating_add(local_stats.screenshot_count);
                saf_stats.total_bytes = saf_stats.total_bytes.saturating_add(local_stats.total_bytes);
            }
            return Ok(saf_stats);
        }
    }
    let _ = app;
    tauri::async_runtime::spawn_blocking(|| {
        let root = crate::fgaa_storage::storage_root()?;
        let default_dir = root.join("data/fga");
        let selected_dir = resolve_fga_data_dir(&root)?;
        let dir = battle_trace_dir(&root)?;
        let mut stats = stats_for_dir(&dir)?;
        stats.using_custom_directory = selected_dir != default_dir;
        Ok(stats)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_clear_battle_trace_logs(app: tauri::AppHandle) -> Result<BattleTraceClearResult, String> {
    #[allow(unused_mut)]
    let mut deleted_files = 0u64;
    #[allow(unused_mut)]
    let mut freed_bytes = 0u64;

    #[cfg(target_os = "android")]
    {
        if let Some(saf_result) = crate::fgaa_document_storage::route::<BattleTraceClearResult>(
            &app,
            serde_json::json!({ "operation": "clearBattleTrace" }),
        )
        .await?
        {
            deleted_files = deleted_files.saturating_add(saf_result.deleted_files);
            freed_bytes = freed_bytes.saturating_add(saf_result.freed_bytes);
        }
    }
    let _ = app;

    let local_result = tauri::async_runtime::spawn_blocking(|| {
        let root = crate::fgaa_storage::storage_root()?;
        let dir = battle_trace_dir(&root)?;
        clear_dir(&dir)
    })
    .await
    .map_err(|e| e.to_string())??;

    Ok(BattleTraceClearResult {
        deleted_files: deleted_files.saturating_add(local_result.deleted_files),
        freed_bytes: freed_bytes.saturating_add(local_result.freed_bytes),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(label: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "fgaa-battle-trace-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
    }

    #[test]
    fn missing_directory_returns_zeros_without_creating_files() {
        let root = temp_root("missing");
        let dir = battle_trace_dir(&root).unwrap();
        assert_eq!(dir, root.join("data/fga").join("logs").join("battle-trace"));

        let stats = stats_for_dir(&dir).unwrap();
        assert_eq!(stats.trace_file_count, 0);
        assert_eq!(stats.screenshot_count, 0);
        assert_eq!(stats.total_bytes, 0);
        assert!(!dir.exists());

        let cleared = clear_dir(&dir).unwrap();
        assert_eq!(
            cleared,
            BattleTraceClearResult {
                deleted_files: 0,
                freed_bytes: 0
            }
        );
        assert!(!dir.exists());
    }

    #[test]
    fn stats_and_clear_count_and_remove_only_recognized_trace_and_screenshot_files() {
        let root = temp_root("populated");
        let dir = battle_trace_dir(&root).unwrap();
        let screenshots = dir.join(SCREENSHOTS_SUBDIR);
        let nested_other = dir.join("other-subdir");
        fs::create_dir_all(&screenshots).unwrap();
        fs::create_dir_all(&nested_other).unwrap();

        fs::write(dir.join("trace-20261225.jsonl"), b"{\"a\":1}\n").unwrap(); // 8 bytes
        fs::write(dir.join("trace-20261226.jsonl"), b"{\"b\":22}\n").unwrap(); // 9 bytes
        fs::write(dir.join("notes.txt"), b"1234").unwrap(); // unrelated - must be preserved
        fs::write(dir.join("other.jsonl"), b"{\"x\":0}\n").unwrap(); // missing trace- prefix - preserved
        fs::write(dir.join("trace-draft.txt"), b"draft").unwrap(); // wrong suffix - preserved
        fs::write(screenshots.join("20261225_0001_attack_timeout.png"), b"PNGDATA123").unwrap(); // 10 bytes
        fs::write(screenshots.join("20261225_0001_attack_timeout.context.json"), b"[]").unwrap(); // 2 bytes
        fs::write(screenshots.join("UPPER.PNG"), b"ABC").unwrap(); // 3 bytes
        fs::write(screenshots.join("notes.txt"), b"keep-ss-note").unwrap(); // unrelated - preserved
        fs::write(nested_other.join("keep.txt"), b"keep-me").unwrap();

        let expected_bytes = 8 + 9 + 10 + 2 + 3;
        let stats = stats_for_dir(&dir).unwrap();
        assert_eq!(stats.trace_file_count, 2);
        assert_eq!(stats.screenshot_count, 2);
        assert_eq!(stats.total_bytes, expected_bytes);

        let cleared = clear_dir(&dir).unwrap();
        assert_eq!(cleared.deleted_files, 5);
        assert_eq!(cleared.freed_bytes, expected_bytes);

        let after = stats_for_dir(&dir).unwrap();
        assert_eq!(after.trace_file_count, 0);
        assert_eq!(after.screenshot_count, 0);
        assert_eq!(after.total_bytes, 0);

        // Recognized battle-trace artifacts were deleted.
        assert!(!dir.join("trace-20261225.jsonl").exists());
        assert!(!dir.join("trace-20261226.jsonl").exists());
        assert!(!screenshots.join("20261225_0001_attack_timeout.png").exists());
        assert!(!screenshots.join("20261225_0001_attack_timeout.context.json").exists());
        assert!(!screenshots.join("UPPER.PNG").exists());

        // Unrelated files and nested subdirectories are strictly preserved.
        assert!(dir.join("notes.txt").is_file());
        assert_eq!(fs::read(dir.join("notes.txt")).unwrap(), b"1234");
        assert!(dir.join("other.jsonl").is_file());
        assert!(dir.join("trace-draft.txt").is_file());
        assert!(screenshots.join("notes.txt").is_file());
        assert!(nested_other.join("keep.txt").is_file());

        fs::remove_dir_all(root).unwrap();
    }
}
