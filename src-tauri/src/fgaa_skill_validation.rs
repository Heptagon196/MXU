//! Validate generated commands with the bundled original FGA parser, without starting a task.
#[tauri::command]
pub async fn fgaa_validate_skill(app: tauri::AppHandle, command: String) -> Result<(), String> {
    if command.len() > 65536 { return Err("Skill command too long".into()); }
    #[cfg(target_os = "android")]
    {
        let value = crate::fgaa_android_runtime::invoke_input(&app, "validateFgaSkill", serde_json::json!({"command":command})).await?;
        if value["valid"] != true { return Err("Invalid parser response".into()); }
        Ok(())
    }
    #[cfg(desktop)]
    {
        let _ = app;
        tauri::async_runtime::spawn_blocking(move || {
            validate_desktop(&crate::commands::utils::get_exe_directory()?, &command)
        }).await.map_err(|e| e.to_string())?
    }
    #[cfg(all(not(desktop), not(target_os = "android")))]
    { let _ = (app, command); Err("FGA parser unavailable".into()) }
}

#[cfg(desktop)]
fn validate_desktop(root: &std::path::Path, command: &str) -> Result<(), String> {
    let java = root.join(if cfg!(windows) { "runtime/java/bin/java.exe" } else { "runtime/java/bin/java" });
    let libraries = root.join("agent/lib");
    run_parser(&java, &libraries, root, command)
}

#[cfg(desktop)]
fn run_parser(java: &std::path::Path, libraries: &std::path::Path, root: &std::path::Path, command: &str) -> Result<(), String> {
    use std::{io::Write, process::{Command, Stdio}, time::{Duration, Instant}};
    if !java.is_file() || !libraries.is_dir() { return Err("Bundled FGA parser unavailable".into()); }
    let mut process = Command::new(java);
    #[cfg(windows)] {
        use std::os::windows::process::CommandExt;
        process.creation_flags(0x08000000);
    }
    let mut child = process
        .args(crate::commands::maa_agent::MAIN_KT_VALIDATOR_JVM_FLAGS)
        .args(["-Dfile.encoding=UTF-8", "-cp"])
        .arg(libraries.join("*"))
        .arg("io.github.fgaa.host.MainKt").current_dir(root)
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null())
        .spawn().map_err(|e| e.to_string())?;
    let input = serde_json::json!({"protocol":1,"id":"validate","operation":"validateSkill","command":command}).to_string();
    let sent = child.stdin.take().ok_or("Parser stdin unavailable".to_string())
        .and_then(|mut stream| writeln!(stream, "{input}").map_err(|e| e.to_string()));
    if let Err(error) = sent { let _ = child.kill(); let _ = child.wait(); return Err(error); }
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            _ => { let _ = child.kill(); let _ = child.wait(); return Err("FGA parser did not finish".into()); }
        }
    }
    let output = child.wait_with_output().map_err(|e| e.to_string())?;
    let value: serde_json::Value = serde_json::from_slice(&output.stdout).map_err(|_| "Invalid FGA parser response")?;
    if !output.status.success() || value["protocol"] != 1 || value["id"] != "validate" {
        return Err("Invalid FGA parser response".into());
    }
    if value["ok"] != true || value["result"]["valid"] != true {
        return Err(value["error"].as_str().unwrap_or("FGA parser rejected the command").to_string());
    }
    Ok(())
}

#[cfg(all(test, desktop))]
mod tests {
    #[test]
    #[ignore = "Requires FGAA_PARSER_WORKSPACE and built JVM distribution"]
    fn original_parser_accepts_valid_commands_and_rejects_invalid_commands() {
        let root = std::path::PathBuf::from(std::env::var_os("FGAA_PARSER_WORKSPACE").expect("workspace"));
        let java = root.join(".toolchains/jdk-21.0.9+10/bin/java.exe");
        let libs = root.join("engine/host/build/install/host/lib");
        assert!(super::run_parser(&java, &libs, &root, "a10").is_ok());
        assert!(super::run_parser(&java, &libs, &root, "t2b3j1x13645,456,#,i").is_ok());
        assert!(super::run_parser(&java, &libs, &root, "?").unwrap_err().contains("Unknown character"));
        assert!(super::validate_desktop(&root.join("not-a-package"), "a10").is_err());
    }
}
