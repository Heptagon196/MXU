//! Cross-platform Rust <-> Kotlin batch RPC bridge for Navigation Packs (§3.4 & §6.1-6.2).
//!
//! - Desktop: invokes bundled JVM `io.github.fgaa.host.MainKt` with `CREATE_NO_WINDOW` and a
//!   bounded 30-second timeout over Protocol v1 line-delimited JSON stdin/stdout.
//! - Android: calls `NativeFgaBridge.*DirectJson` JNI methods in-process (backed by pure Kotlin
//!   `io.github.fgaa.host.NavigationRpcHandler` inside `host-android-core.jar`).

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::{
    InstalledPackRecord, LeaseSummary, NavCaseSummary, NavValidationIssue,
    NavigationCatalogSnapshot, HOST_NAV_PACK_CAPABILITY_VERSION,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidatePackItemResult {
    pub pack_dir: String,
    pub valid: bool,
    #[serde(default)]
    pub pack_id: Option<String>,
    #[serde(default)]
    pub pack_version: Option<String>,
    #[serde(default)]
    pub compatible: bool,
    #[serde(default)]
    pub installable: bool,
    #[serde(default)]
    pub quest_keys: Vec<String>,
    #[serde(default)]
    pub verified_starts_by_quest: BTreeMap<String, Vec<String>>,
    #[serde(default = "default_unverified_tier")]
    pub verification_tier: String,
    #[serde(default)]
    pub case_summary: NavCaseSummary,
    #[serde(default)]
    pub errors: Vec<NavValidationIssue>,
    #[serde(default)]
    pub warnings: Vec<String>,
}

fn default_unverified_tier() -> String {
    "unverified".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidateNavPacksResponse {
    pub results: Vec<ValidatePackItemResult>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RejectedPackNotice {
    pub pack_id: String,
    pub sha256: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildNavCatalogResponse {
    pub catalog: NavigationCatalogSnapshot,
    #[serde(default)]
    pub coverage_report: Value,
    #[serde(default)]
    pub rejected_packs: Vec<RejectedPackNotice>,
}

/// Abstraction over the Kotlin RPC transport so tests can inject deterministic mocks or real JVM.
pub trait NavRpcBackend: Send + Sync {
    fn invoke_raw(&self, operation: &str, payload: Value) -> Result<Value, String>;
}

/// Default production backend: Desktop `MainKt` subprocess or Android JNI `NativeFgaBridge`.
#[derive(Debug, Default, Clone, Copy)]
pub struct HostKotlinNavBackend;

impl HostKotlinNavBackend {
    pub fn invoke_validate_nav_packs(
        backend: &dyn NavRpcBackend,
        pack_dirs: &[PathBuf],
        now_epoch_ms: Option<i64>,
    ) -> Result<ValidateNavPacksResponse, String> {
        let dirs: Vec<String> = pack_dirs
            .iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect();
        let mut payload = json!({
            "packDirs": dirs,
            "hostCapabilityVersion": HOST_NAV_PACK_CAPABILITY_VERSION,
        });
        if let Some(ts) = now_epoch_ms {
            payload["nowEpochMs"] = json!(ts);
        }
        let result = backend.invoke_raw("validateNavPacks", payload)?;
        serde_json::from_value(result)
            .map_err(|e| format!("Invalid validateNavPacks response: {e}"))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn invoke_build_nav_catalog(
        backend: &dyn NavRpcBackend,
        navigation_root: &std::path::Path,
        ota_dir: Option<&std::path::Path>,
        ota_version: Option<&str>,
        installed_packs: &[InstalledPackRecord],
        user_pinned_sources: &BTreeMap<String, String>,
        catalog_rev: u64,
        previous_catalog_rev: Option<u64>,
        can_rollback: bool,
        active_leases: &[LeaseSummary],
        now_epoch_ms: Option<i64>,
    ) -> Result<BuildNavCatalogResponse, String> {
        let mut payload = json!({
            "navigationRoot": navigation_root.to_string_lossy(),
            "installedPacks": installed_packs,
            "userPinnedSources": user_pinned_sources,
            "catalogRev": catalog_rev,
            "canRollback": can_rollback,
            "activeLeases": active_leases,
        });
        if let Some(dir) = ota_dir {
            payload["otaDir"] = json!(dir.to_string_lossy());
        }
        if let Some(ver) = ota_version {
            payload["otaVersion"] = json!(ver);
        }
        if let Some(prev) = previous_catalog_rev {
            payload["previousCatalogRev"] = json!(prev);
        }
        if let Some(ts) = now_epoch_ms {
            payload["nowEpochMs"] = json!(ts);
        }
        let result = backend.invoke_raw("buildNavCatalog", payload)?;
        serde_json::from_value(result)
            .map_err(|e| format!("Invalid buildNavCatalog response: {e}"))
    }

    pub fn invoke_authoring_seed(
        backend: &dyn NavRpcBackend,
        payload: Value,
    ) -> Result<Value, String> {
        backend.invoke_raw("navAuthoringSeed", payload)
    }

    pub fn invoke_authoring_calibrate(
        backend: &dyn NavRpcBackend,
        payload: Value,
    ) -> Result<Value, String> {
        backend.invoke_raw("navAuthoringCalibrate", payload)
    }

    pub fn invoke_authoring_replay(
        backend: &dyn NavRpcBackend,
        payload: Value,
    ) -> Result<Value, String> {
        backend.invoke_raw("navAuthoringReplay", payload)
    }

    pub fn invoke_authoring_export(
        backend: &dyn NavRpcBackend,
        payload: Value,
    ) -> Result<Value, String> {
        backend.invoke_raw("navAuthoringExport", payload)
    }
}

impl NavRpcBackend for HostKotlinNavBackend {
    fn invoke_raw(&self, operation: &str, payload: Value) -> Result<Value, String> {
        let req_id = format!("nav-{}", uuid::Uuid::new_v4().simple());
        let mut request = match payload {
            Value::Object(map) => map,
            _ => return Err("RPC payload must be a JSON object".into()),
        };
        request.insert("protocol".into(), json!(1));
        request.insert("id".into(), json!(req_id));
        request.insert("operation".into(), json!(operation));
        let request_value = Value::Object(request);

        #[cfg(target_os = "android")]
        {
            let raw = match operation {
                "validateNavPacks" => {
                    crate::fgaa_android_host::validate_nav_packs_direct(&request_value.to_string())
                }
                "buildNavCatalog" => {
                    crate::fgaa_android_host::build_nav_catalog_direct(&request_value.to_string())
                }
                "navAuthoringSeed" => {
                    crate::fgaa_android_host::nav_authoring_seed_direct(&request_value.to_string())
                }
                "navAuthoringCalibrate" => {
                    crate::fgaa_android_host::nav_authoring_calibrate_direct(
                        &request_value.to_string(),
                    )
                }
                "navAuthoringReplay" => {
                    crate::fgaa_android_host::nav_authoring_replay_direct(
                        &request_value.to_string(),
                    )
                }
                "navAuthoringExport" => {
                    crate::fgaa_android_host::nav_authoring_export_direct(
                        &request_value.to_string(),
                    )
                }
                other => return Err(format!("Unsupported Android nav RPC operation: {other}")),
            }?;
            parse_rpc_envelope(&raw, &req_id)
        }

        #[cfg(desktop)]
        {
            invoke_desktop_main_kt(&request_value, &req_id)
        }

        #[cfg(all(not(desktop), not(target_os = "android")))]
        {
            let _ = (operation, request_value);
            Err("NAV_ENGINE_UNAVAILABLE: Kotlin navigation engine unavailable on this platform".into())
        }
    }
}

fn parse_rpc_envelope(raw: &str, expected_id: &str) -> Result<Value, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("NAV_RPC_INVALID_RESPONSE: Empty response from Kotlin navigation engine".into());
    }
    let parsed: Value = serde_json::from_str(trimmed)
        .map_err(|e| format!("NAV_RPC_INVALID_RESPONSE: Failed parsing Kotlin JSON ({e})"))?;
    if parsed.get("protocol").and_then(|v| v.as_i64()) != Some(1) {
        return Err("NAV_RPC_INVALID_RESPONSE: Unsupported protocol version in response".into());
    }
    if parsed.get("id").and_then(|v| v.as_str()) != Some(expected_id) {
        return Err("NAV_RPC_INVALID_RESPONSE: Response request id mismatch".into());
    }
    if parsed.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        let err = parsed
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("Kotlin navigation RPC returned ok=false");
        return Err(err.to_string());
    }
    parsed
        .get("result")
        .cloned()
        .ok_or_else(|| "NAV_RPC_INVALID_RESPONSE: Missing result object".to_string())
}

#[cfg(desktop)]
fn resolve_desktop_java_and_libs() -> Result<(PathBuf, PathBuf, PathBuf), String> {
    if let (Some(java_env), Some(lib_env)) = (
        std::env::var_os("FGAA_JAVA_BIN"),
        std::env::var_os("FGAA_ENGINE_LIB_DIR"),
    ) {
        let java = PathBuf::from(java_env);
        let libs = PathBuf::from(lib_env);
        if java.is_file() && libs.is_dir() {
            let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
            return Ok((java, libs, cwd));
        }
    }

    let root = crate::commands::utils::get_exe_directory()?;
    let java = root.join(if cfg!(windows) {
        "runtime/java/bin/java.exe"
    } else {
        "runtime/java/bin/java"
    });
    let libs = root.join("agent/lib");
    if java.is_file() && libs.is_dir() {
        return Ok((java, libs, root));
    }

    Err(format!(
        "NAV_ENGINE_UNAVAILABLE: Bundled JVM navigation engine not found at {} / {}",
        java.display(),
        libs.display()
    ))
}

#[cfg(desktop)]
fn invoke_desktop_main_kt(request: &Value, expected_id: &str) -> Result<Value, String> {
    use std::io::Write;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    let (java, libraries, cwd) = resolve_desktop_java_and_libs()?;
    let mut process = Command::new(&java);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        process.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = process
        .args([
            "-Xms16m",
            "-Xmx256m",
            "-XX:+UseSerialGC",
            "-XX:TieredStopAtLevel=1",
            "-Dfile.encoding=UTF-8",
            "-cp",
        ])
        .arg(libraries.join("*"))
        .arg("io.github.fgaa.host.MainKt")
        .current_dir(&cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("NAV_ENGINE_UNAVAILABLE: Failed to spawn JVM ({e})"))?;

    let input = request.to_string();
    let sent = child
        .stdin
        .take()
        .ok_or_else(|| "NAV_RPC_IO_ERROR: JVM stdin unavailable".to_string())
        .and_then(|mut stream| {
            writeln!(stream, "{input}").map_err(|e| format!("NAV_RPC_IO_ERROR: {e}"))
        });
    if let Err(err) = sent {
        let _ = child.kill();
        let _ = child.wait();
        return Err(err);
    }

    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(20));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("NAV_RPC_TIMEOUT: Kotlin navigation RPC timed out after 30s".into());
            }
        }
    }

    let output = child
        .wait_with_output()
        .map_err(|e| format!("NAV_RPC_IO_ERROR: {e}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let last_line = stdout
        .lines()
        .rev()
        .find(|line| !line.trim().is_empty())
        .unwrap_or("");
    if !output.status.success() && last_line.is_empty() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let brief: String = stderr.trim().chars().take(300).collect();
        return Err(format!(
            "NAV_RPC_PROCESS_FAILED: JVM exited with {} ({brief})",
            output.status
        ));
    }
    parse_rpc_envelope(last_line, expected_id)
}

/// Checks whether the error indicates the JVM binary/distribution isn't staged in this build.
pub fn is_engine_unavailable_error(err: &str) -> bool {
    err.contains("NAV_ENGINE_UNAVAILABLE")
}
