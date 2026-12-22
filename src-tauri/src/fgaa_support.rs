//! Uses the same support/<kind>/<reference> layout as JvmStorageProvider.
use base64::Engine;
use std::{
    collections::HashMap,
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::OnceLock,
};

#[cfg(not(target_os = "android"))]
fn find_bundled_host_jar() -> Option<PathBuf> {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let packaged = dir.join("agent/lib/host.jar");
            if packaged.is_file() {
                return Some(packaged);
            }
            // Walk up from target/{debug,release}/mxu.exe or test binary in workspace dev builds.
            let mut cur = dir.to_path_buf();
            for _ in 0..8 {
                let candidate = cur.join("engine/host/build/install/host/lib/host.jar");
                if candidate.is_file() {
                    return Some(candidate);
                }
                if !cur.pop() {
                    break;
                }
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        let mut cur = cwd;
        for _ in 0..6 {
            let candidate = cur.join("engine/host/build/install/host/lib/host.jar");
            if candidate.is_file() {
                return Some(candidate);
            }
            if !cur.pop() {
                break;
            }
        }
    }
    None
}

#[cfg(not(target_os = "android"))]
fn find_dev_fga_main_dir() -> Option<PathBuf> {
    for start in [
        std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.to_path_buf())),
        std::env::current_dir().ok(),
    ]
    .into_iter()
    .flatten()
    {
        let mut cur = start;
        for _ in 0..8 {
            let candidate = cur.join("upstream/fga/app/src/main");
            if candidate.is_dir() {
                return Some(candidate);
            }
            if !cur.pop() {
                break;
            }
        }
    }
    None
}

fn parse_materials_properties(text: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some((k, v)) = trimmed.split_once('=') {
            map.insert(k.trim().to_string(), v.trim().to_string());
        }
    }
    map
}

fn read_bundled_fga_entry(entry_path: &str) -> Result<Vec<u8>, String> {
    let clean = entry_path.trim_start_matches('/');
    if clean.contains("..") || clean.contains('\\') || !clean.starts_with("fga/") {
        return Err("Invalid bundled FGA resource path".into());
    }
    #[cfg(target_os = "android")]
    {
        return crate::fgaa_android_host::read_bundled_resource(&format!("/{clean}"));
    }
    #[cfg(not(target_os = "android"))]
    {
        if let Some(jar_path) = find_bundled_host_jar() {
            let file = fs::File::open(&jar_path).map_err(|e| e.to_string())?;
            let mut archive = zip::ZipArchive::new(file).map_err(|e| e.to_string())?;
            let mut entry = archive
                .by_name(clean)
                .map_err(|e| format!("Missing bundled entry {clean}: {e}"))?;
            let mut buf = Vec::with_capacity(entry.size().min(4 * 1024 * 1024) as usize);
            entry.read_to_end(&mut buf).map_err(|e| e.to_string())?;
            return Ok(buf);
        }
        if let Some(fga_main) = find_dev_fga_main_dir() {
            if let Some(rel) = clean.strip_prefix("fga/materials/") {
                let p = fga_main.join("res/drawable").join(rel);
                if p.is_file() {
                    return fs::read(&p).map_err(|e| e.to_string());
                }
            }
            if let Some(rel) = clean.strip_prefix("fga/assets/") {
                let p = fga_main.join("assets").join(rel);
                if p.is_file() {
                    return fs::read(&p).map_err(|e| e.to_string());
                }
            }
        }
        Err(format!("Bundled FGA archive unavailable for {clean}"))
    }
}

fn material_mapping() -> Result<&'static HashMap<String, String>, String> {
    static MAP: OnceLock<HashMap<String, String>> = OnceLock::new();
    if let Some(map) = MAP.get() {
        return Ok(map);
    }
    let bytes = read_bundled_fga_entry("fga/materials.properties")?;
    let text = String::from_utf8(bytes).map_err(|e| e.to_string())?;
    let parsed = parse_materials_properties(&text);
    Ok(MAP.get_or_init(|| parsed))
}

/// Read a bundled FGA material PNG by enum id (e.g. "Arrowhead") from the single
/// authoritative copy in `host.jar` (desktop) or APK classpath (Android).
pub(crate) fn read_bundled_material_png(id: &str) -> Result<Vec<u8>, String> {
    if id.is_empty() || id.len() > 64 || !id.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err("Invalid material id".into());
    }
    let map = material_mapping()?;
    let filename = map
        .get(id)
        .ok_or_else(|| format!("Unknown material id: {id}"))?;
    read_bundled_fga_entry(&format!("fga/materials/{filename}"))
}

fn resolve(root: &Path, relative: &str) -> Result<PathBuf, String> {
    #[cfg(desktop)]
    if relative == "data/fga" || relative.starts_with("data/fga/") {
        let selected = crate::fgaa_data_location::selected(root)?;
        // Keep the original default-path behavior, including creation by callers.
        if selected != root.join("data/fga") {
            return if relative == "data/fga" { Ok(selected) }
                else { resolve_within(&selected, &relative["data/fga/".len()..]) };
        }
    }
    resolve_within(root, relative)
}

fn resolve_within(root: &Path, relative: &str) -> Result<PathBuf, String> {
    let base = root.canonicalize().map_err(|e| e.to_string())?;
    let mut path = base.clone();
    for part in relative.split('/') {
        if part.is_empty() || part == "." || part == ".." || part.contains(['\\', ':']) {
            return Err("Invalid support path".into());
        }
        path.push(part);
        match fs::symlink_metadata(&path) {
            Ok(_) => {
                if !path
                    .canonicalize()
                    .map_err(|e| e.to_string())?
                    .starts_with(&base)
                {
                    return Err("Support path escapes application data".into());
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    Ok(path)
}

fn normalize_support_server(server: Option<&str>) -> Result<Option<&'static str>, String> {
    let Some(raw) = server.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    match raw.to_ascii_lowercase().as_str() {
        "shared" | "legacy" | "all" => Ok(None),
        "cn" => Ok(Some("Cn")),
        "jp" | "jp bfgo" => Ok(Some("Jp")),
        "en" | "en bfgo" | "na" => Ok(Some("En")),
        "tw" => Ok(Some("Tw")),
        "kr" => Ok(Some("Kr")),
        _ => Err("Unsupported support image server".into()),
    }
}

fn support_kind_relative(server: Option<&str>, kind: &str) -> Result<String, String> {
    if !["servant", "ce", "friend"].contains(&kind) {
        return Err("Unknown support image kind".into());
    }
    match normalize_support_server(server)? {
        Some(simple) => Ok(format!("data/fga/support/{simple}/{kind}")),
        None => Ok(format!("data/fga/support/{kind}")),
    }
}

fn image_path(root: &Path, kind: &str, name: &str, server: Option<&str>) -> Result<PathBuf, String> {
    if !["servant", "ce", "friend"].contains(&kind)
        || name.len() > 240
        || !name.to_ascii_lowercase().ends_with(".png")
        || name.split('/').count() > 2
    {
        return Err("Invalid support image name".into());
    }
    for part in name.split('/') {
        let stem = part.split('.').next().unwrap_or("").to_ascii_uppercase();
        let reserved = ["CON", "PRN", "AUX", "NUL"].contains(&stem.as_str())
            || (stem.len() == 4
                && (stem.starts_with("COM") || stem.starts_with("LPT"))
                && matches!(stem.as_bytes()[3], b'1'..=b'9'));
        if reserved
            || part.ends_with(['.', ' '])
            || part.chars().any(|c| c < ' ' || "\\:*?\"<>|".contains(c))
            || part.to_ascii_lowercase().contains("nomedia")
        {
            return Err("Invalid support image name".into());
        }
    }
    let prefix = support_kind_relative(server, kind)?;
    resolve(root, &format!("{prefix}/{name}"))
}

const MAX_IMAGE_BYTES: usize = 4 * 1024 * 1024;
fn validate_png(data: &[u8]) -> Result<(), String> {
    if data.len() < 33
        || data.len() > MAX_IMAGE_BYTES
        || &data[..8] != b"\x89PNG\r\n\x1a\n"
        || &data[12..16] != b"IHDR"
    {
        return Err("Expected a PNG image up to 4 MiB".into());
    }
    let width = u32::from_be_bytes(data[16..20].try_into().unwrap());
    let height = u32::from_be_bytes(data[20..24].try_into().unwrap());
    if width == 0 || height == 0 || width > 2048 || height > 2048 {
        return Err("Support image dimensions must be 1..2048 pixels".into());
    }
    tauri::image::Image::from_bytes(data).map_err(|_| "Invalid PNG image".to_string())?;
    Ok(())
}

fn import_image(root: &Path, kind: &str, name: &str, data: &[u8], server: Option<&str>) -> Result<(), String> {
    let path = image_path(root, kind, name, server)?;
    validate_png(data)?;
    fs::create_dir_all(path.parent().ok_or("Missing support parent")?)
        .map_err(|e| e.to_string())?;
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::AlreadyExists {
                "Support image already exists".into()
            } else {
                e.to_string()
            }
        })?;
    let result = file.write_all(data).and_then(|_| file.sync_all());
    drop(file);
    if let Err(error) = result {
        let _ = fs::remove_file(path);
        return Err(error.to_string());
    }
    Ok(())
}

fn preview_image(root: &Path, kind: &str, name: &str, server: Option<&str>) -> Result<String, String> {
    let path = image_path(root, kind, name, server)?;
    let data = read_png(&path)?;
    Ok(format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(data)
    ))
}

fn read_png(path: &Path) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let file = fs::File::open(path).map_err(|e| e.to_string())?;
    let mut data = Vec::new();
    file.take((MAX_IMAGE_BYTES + 1) as u64)
        .read_to_end(&mut data)
        .map_err(|e| e.to_string())?;
    validate_png(&data)?;
    Ok(data)
}

fn captured_path(root: &Path, session: &str, file: &str) -> Result<PathBuf, String> {
    if session.len() != 36
        || !session.bytes().enumerate().all(|(i, c)| {
            if [8, 13, 18, 23].contains(&i) {
                c == b'-'
            } else {
                c.is_ascii_hexdigit()
            }
        })
    {
        return Err("Invalid support capture session".into());
    }
    let valid = (0..2)
        .any(|i| file == format!("servant_{i}.png") || file == format!("friend_{i}.png"))
        || (0..6).any(|i| file == format!("ce_{i}.png"));
    if !valid {
        return Err("Invalid captured image".into());
    }
    resolve(root, &format!("data/fga/support-temp/{session}/{file}"))
}

fn captured_files(root: &Path, session: &str) -> Result<Vec<String>, String> {
    let mut files = vec![];
    for kind in ["servant", "ce", "friend"] {
        for i in 0..(if kind == "ce" { 6 } else { 2 }) {
            let name = format!("{kind}_{i}.png");
            if captured_path(root, session, &name)?.is_file() {
                files.push(name);
            }
        }
    }
    Ok(files)
}

fn save_captured(root: &Path, session: &str, file: &str, name: &str, server: Option<&str>) -> Result<(), String> {
    let source = captured_path(root, session, file)?;
    let data = read_png(&source)?;
    let kind = file.split('_').next().ok_or("Invalid image kind")?;
    import_image(root, kind, name, &data, server)?;
    fs::remove_file(source).map_err(|e| e.to_string())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureSession {
    session: String,
    count: usize,
    completed_at: u64,
}

fn pending_captures(root: &Path) -> Result<Vec<CaptureSession>, String> {
    let parent = resolve(root, "data/fga/support-temp")?;
    if !parent.exists() {
        return Ok(vec![]);
    }
    let mut sessions = vec![];
    for entry in fs::read_dir(parent).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let session = entry.file_name().to_string_lossy().into_owned();
        if captured_path(root, &session, "servant_0.png").is_err() {
            continue;
        }
        let ready = resolve(root, &format!("data/fga/support-temp/{session}/ready"))?;
        if !ready.is_file() {
            continue;
        }
        let count = captured_files(root, &session)?.len();
        if count == 0 {
            continue;
        }
        let completed_at = fs::metadata(ready)
            .and_then(|metadata| metadata.modified())
            .map_err(|e| e.to_string())?
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
            .min(u64::MAX as u128) as u64;
        sessions.push(CaptureSession {
            session,
            count,
            completed_at,
        });
    }
    sessions.sort_by(|a, b| {
        b.completed_at
            .cmp(&a.completed_at)
            .then(a.session.cmp(&b.session))
    });
    Ok(sessions)
}

#[tauri::command]
pub async fn fgaa_pending_support_captures() -> Result<Vec<CaptureSession>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        pending_captures(&crate::fgaa_storage::storage_root()?)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_list_captured_support_images(session: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        captured_files(&crate::fgaa_storage::storage_root()?, &session)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn preview_navigation_evidence(root: &Path, hash: &str) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    use std::io::Read;
    if hash.len() != 64 || !hash.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)) {
        return Err("Invalid navigation image fingerprint".into());
    }
    let path = resolve(root, &format!("data/fga/navigation-evidence/{hash}.png"))?;
    let mut data = Vec::new();
    fs::File::open(path).map_err(|e| e.to_string())?
        .take(8 * 1024 * 1024 + 1).read_to_end(&mut data).map_err(|e| e.to_string())?;
    if data.len() > 8 * 1024 * 1024 || data.len() < 33
        || &data[..8] != b"\x89PNG\r\n\x1a\n" || &data[12..16] != b"IHDR" {
        return Err("Invalid navigation PNG".into());
    }
    let width = u32::from_be_bytes(data[16..20].try_into().unwrap());
    let height = u32::from_be_bytes(data[20..24].try_into().unwrap());
    if width == 0 || height == 0 || width > 8192 || height > 8192 || u64::from(width) * u64::from(height) > 16_777_216 {
        return Err("Invalid navigation image dimensions".into());
    }
    if format!("{:x}", Sha256::digest(&data)) != hash {
        return Err("Navigation image fingerprint mismatch".into());
    }
    tauri::image::Image::from_bytes(&data).map_err(|_| "Invalid navigation PNG".to_string())?;
    Ok(format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(data)))
}

#[tauri::command]
pub async fn fgaa_preview_navigation_evidence(hash: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        preview_navigation_evidence(&crate::fgaa_storage::storage_root()?, &hash)
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_preview_captured_support_image(
    session: String,
    file: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = captured_path(&crate::fgaa_storage::storage_root()?, &session, &file)?;
        Ok(format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(read_png(&path)?)
        ))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_save_captured_support_image(
    _app: tauri::AppHandle,
    session: String,
    file: String,
    name: String,
    server: Option<String>,
) -> Result<(), String> {
    let normalized_server = normalize_support_server(server.as_deref())?;
    #[cfg(target_os = "android")]
    {
        let capture_session = session.clone();
        let capture_file = file.clone();
        let (source, bytes) = tauri::async_runtime::spawn_blocking(move || {
            let source = captured_path(&crate::fgaa_storage::storage_root()?, &capture_session, &capture_file)?;
            let bytes = read_png(&source)?;
            Ok::<_, String>((source, bytes))
        }).await.map_err(|e| e.to_string())??;
        if crate::fgaa_document_storage::route::<bool>(&_app, serde_json::json!({
            "operation": "import", "kind": file.split('_').next(), "name": name,
            "server": normalized_server.unwrap_or(""),
            "data": base64::engine::general_purpose::STANDARD.encode(bytes)
        })).await?.is_some() {
            return fs::remove_file(source).map_err(|e| e.to_string());
        }
    }
    tauri::async_runtime::spawn_blocking(move || {
        save_captured(
            &crate::fgaa_storage::storage_root()?,
            &session,
            &file,
            &name,
            normalized_server,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_import_support_image(
    _app: tauri::AppHandle,
    kind: String,
    name: String,
    data: String,
    server: Option<String>,
) -> Result<(), String> {
    let normalized_server = normalize_support_server(server.as_deref())?;
    if data.len() > MAX_IMAGE_BYTES * 4 / 3 + 4 {
        return Err("Support image is too large".into());
    }
    #[cfg(target_os = "android")]
    if crate::fgaa_document_storage::route::<bool>(&_app, serde_json::json!({"operation":"import", "kind":kind, "name":name, "data":data, "server": normalized_server.unwrap_or("")})).await?.is_some() { return Ok(()); }
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(data)
            .map_err(|_| "Invalid image encoding")?;
        import_image(&crate::fgaa_storage::storage_root()?, &kind, &name, &bytes, normalized_server)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_preview_support_image(
    _app: tauri::AppHandle,
    kind: String,
    name: String,
    server: Option<String>,
) -> Result<String, String> {
    let normalized_server = normalize_support_server(server.as_deref())?;
    #[cfg(target_os = "android")]
    if let Some(value) = crate::fgaa_document_storage::route(&_app, serde_json::json!({"operation":"preview", "kind":kind, "name":name, "server": normalized_server.unwrap_or("")})).await? { return Ok(value); }
    tauri::async_runtime::spawn_blocking(move || {
        preview_image(&crate::fgaa_storage::storage_root()?, &kind, &name, normalized_server)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn list(root: &Path, kind: &str, server: Option<&str>) -> Result<Vec<String>, String> {
    let relative = support_kind_relative(server, kind)?;
    let directory = resolve(root, &relative)?;
    if !directory.exists() {
        return Ok(vec![]);
    }
    let mut names = vec![];
    for entry in fs::read_dir(&directory).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| "Unsupported support filename")?;
        if name.to_lowercase().contains("nomedia") {
            continue;
        }
        let path = resolve(root, &format!("{relative}/{name}"))?;
        if path.is_file() || path.is_dir() {
            names.push(name);
        }
    }
    names.sort();
    Ok(names)
}

#[cfg(not(target_os = "android"))]
fn collect_bundled_support_images() -> Result<Vec<(String, Vec<u8>)>, String> {
    if let Some(jar_path) = find_bundled_host_jar() {
        let file = fs::File::open(&jar_path).map_err(|e| e.to_string())?;
        let mut archive = zip::ZipArchive::new(file).map_err(|e| e.to_string())?;
        let mut list_text = String::new();
        archive
            .by_name("fga/support-images.txt")
            .map_err(|e| format!("Missing fga/support-images.txt in host.jar: {e}"))?
            .read_to_string(&mut list_text)
            .map_err(|e| e.to_string())?;
        let mut items = Vec::new();
        for name in list_text.lines().map(str::trim).filter(|s| s.ends_with(".png")) {
            let entry_name = format!("fga/assets/Support/{name}");
            let mut entry = archive
                .by_name(&entry_name)
                .map_err(|e| format!("Missing bundled support image {name}: {e}"))?;
            let mut data = Vec::with_capacity(entry.size().min(MAX_IMAGE_BYTES as u64) as usize);
            entry.read_to_end(&mut data).map_err(|e| e.to_string())?;
            items.push((name.to_string(), data));
        }
        return Ok(items);
    }
    if let Some(fga_main) = find_dev_fga_main_dir() {
        let support_root = fga_main.join("assets/Support");
        if support_root.is_dir() {
            let mut items = Vec::new();
            fn walk(root: &Path, dir: &Path, out: &mut Vec<(String, Vec<u8>)>) -> Result<(), String> {
                for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
                    let entry = entry.map_err(|e| e.to_string())?;
                    let path = entry.path();
                    if path.is_dir() {
                        walk(root, &path, out)?;
                    } else if path.extension().and_then(|s| s.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("png")) {
                        let rel = path
                            .strip_prefix(root)
                            .map_err(|e| e.to_string())?
                            .to_string_lossy()
                            .replace('\\', "/");
                        let data = fs::read(&path).map_err(|e| e.to_string())?;
                        out.push((rel, data));
                    }
                }
                Ok(())
            }
            walk(&support_root, &support_root, &mut items)?;
            items.sort_by(|a, b| a.0.cmp(&b.0));
            return Ok(items);
        }
    }
    Err("Bundled support images archive (agent/lib/host.jar) not found".into())
}

#[cfg(not(target_os = "android"))]
fn install(root: &Path, server: Option<&str>) -> Result<usize, String> {
    let normalized = normalize_support_server(server)?;
    let bundled = collect_bundled_support_images()?;
    let mut copied = 0;
    for (name, data) in bundled {
        let relative = match normalized {
            Some(simple) => format!("data/fga/support/{simple}/{name}"),
            None => format!("data/fga/support/{name}"),
        };
        let path = resolve(root, &relative)?;
        fs::create_dir_all(path.parent().ok_or("Missing support parent")?)
            .map_err(|e| e.to_string())?;
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
        {
            Ok(mut file) => {
                let result = file.write_all(&data).and_then(|_| file.sync_all());
                drop(file);
                if let Err(error) = result {
                    let _ = fs::remove_file(&path);
                    return Err(error.to_string());
                }
                copied += 1;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    Ok(copied)
}

fn image_files(root: &Path, kind: &str, server: Option<&str>) -> Result<Vec<String>, String> {
    let prefix = support_kind_relative(server, kind)?;
    let mut files = vec![];
    for reference in list(root, kind, server)? {
        let path = resolve(root, &format!("{prefix}/{reference}"))?;
        let candidates = if path.is_dir() {
            fs::read_dir(path)
                .map_err(|e| e.to_string())?
                .map(|entry| {
                    entry
                        .map(|entry| format!("{reference}/{}", entry.file_name().to_string_lossy()))
                        .map_err(|e| e.to_string())
                })
                .collect::<Result<Vec<_>, _>>()?
        } else {
            vec![reference]
        };
        for name in candidates {
            if let Ok(path) = image_path(root, kind, &name, server) {
                if path.is_file() {
                    files.push(name);
                }
            }
        }
    }
    files.sort();
    Ok(files)
}

#[tauri::command]
pub async fn fgaa_list_support_image_files(
    _app: tauri::AppHandle,
    kind: String,
    server: Option<String>,
) -> Result<Vec<String>, String> {
    let normalized_server = normalize_support_server(server.as_deref())?;
    #[cfg(target_os = "android")]
    if let Some(value) = crate::fgaa_document_storage::route(&_app, serde_json::json!({"operation":"files", "kind":kind, "server": normalized_server.unwrap_or("")})).await? { return Ok(value); }
    tauri::async_runtime::spawn_blocking(move || {
        image_files(&crate::fgaa_storage::storage_root()?, &kind, normalized_server)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageInfo {
    data_directory: String,
    configuration_directory: String,
    servants: usize,
    ces: usize,
    friends: usize,
}

#[tauri::command]
pub async fn fgaa_support_storage_info(
    _app: tauri::AppHandle,
    server: Option<String>,
) -> Result<StorageInfo, String> {
    let normalized_server = normalize_support_server(server.as_deref())?;
    #[cfg(target_os = "android")]
    if let Some(value) = crate::fgaa_document_storage::route(&_app, serde_json::json!({"operation":"info", "server": normalized_server.unwrap_or("")})).await? { return Ok(value); }
    tauri::async_runtime::spawn_blocking(move || {
        let root = crate::fgaa_storage::storage_root()?;
        Ok(StorageInfo {
            data_directory: resolve(&root, "data/fga")?.to_string_lossy().into_owned(),
            configuration_directory: resolve(&root, "data/fgaa")?.to_string_lossy().into_owned(),
            servants: list(&root, "servant", normalized_server)?.len(),
            ces: list(&root, "ce", normalized_server)?.len(),
            friends: list(&root, "friend", normalized_server)?.len(),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_list_support_images(
    _app: tauri::AppHandle,
    kind: String,
    server: Option<String>,
) -> Result<Vec<String>, String> {
    let normalized_server = normalize_support_server(server.as_deref())?;
    #[cfg(target_os = "android")]
    if let Some(value) = crate::fgaa_document_storage::route(&_app, serde_json::json!({"operation":"list", "kind":kind, "server": normalized_server.unwrap_or("")})).await? { return Ok(value); }
    tauri::async_runtime::spawn_blocking(move || {
        list(&crate::fgaa_storage::storage_root()?, &kind, normalized_server)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_extract_support_images(
    _app: tauri::AppHandle,
    server: Option<String>,
) -> Result<usize, String> {
    let normalized_server = normalize_support_server(server.as_deref())?;
    #[cfg(target_os = "android")]
    {
        return crate::fgaa_document_storage::route::<usize>(
            &_app,
            serde_json::json!({"operation":"extract", "server": normalized_server.unwrap_or("")}),
        )
        .await?
        .ok_or_else(|| "Android support image extraction did not complete".to_string());
    }
    #[cfg(not(target_os = "android"))]
    tauri::async_runtime::spawn_blocking(move || {
        install(&crate::fgaa_storage::storage_root()?, normalized_server)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_png() -> Vec<u8> {
        // Minimal valid 1x1 RGBA PNG
        vec![
            0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
            0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
            0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
            0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
            0x89, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x44, 0x41,
            0x54, 0x78, 0x9C, 0x63, 0xF8, 0xCF, 0xC0, 0xF0,
            0x1F, 0x00, 0x05, 0x00, 0x01, 0xFF, 0x89, 0x99,
            0x3D, 0x1D, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45,
            0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
        ]
    }

    #[test]
    fn navigation_preview_checks_identity_and_missing_evidence() {
        use sha2::{Digest, Sha256};
        let root = std::env::temp_dir().join(format!("fgaa-navigation-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        let folder = root.join("data/fga/navigation-evidence");
        fs::create_dir_all(&folder).unwrap();
        let png = sample_png();
        let hash = format!("{:x}", Sha256::digest(&png));
        fs::write(folder.join(format!("{hash}.png")), &png).unwrap();
        assert_eq!(preview_navigation_evidence(&root, &hash).unwrap(), format!("data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(&png)));
        assert!(preview_navigation_evidence(&root, "../escape").is_err());
        assert!(preview_navigation_evidence(&root, &hash.to_uppercase()).is_err());
        assert!(preview_navigation_evidence(&root, &"0".repeat(64)).is_err());
        let wrong = "1".repeat(64);
        fs::write(folder.join(format!("{wrong}.png")), &png).unwrap();
        assert!(preview_navigation_evidence(&root, &wrong).unwrap_err().contains("fingerprint mismatch"));
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(desktop)]
    #[test]
    fn custom_root_routes_images_and_captures_without_moving_configuration() {
        let root = std::env::temp_dir().join(format!("fgaa-custom-root-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(root.join("data/fgaa")).unwrap();
        let custom = root.join("custom");
        fs::create_dir(&custom).unwrap();
        fs::write(root.join("data/fgaa/storage-location.json"),
            serde_json::json!({"version":1,"directory":custom}).to_string()).unwrap();
        let custom = custom.canonicalize().unwrap();
        assert_eq!(resolve(&root, "data/fga").unwrap(), custom);
        assert_eq!(resolve(&root, "data/fga/support/friend/test.png").unwrap(), custom.join("support/friend/test.png"));
        assert_eq!(resolve(&root, "data/fga/support-temp/session/ready").unwrap(), custom.join("support-temp/session/ready"));
        assert_eq!(resolve(&root, "data/fgaa").unwrap(), root.canonicalize().unwrap().join("data/fgaa"));
        assert!(resolve(&root, "data/fga/../escape").is_err());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn custom_import_roundtrip_preserves_existing_and_rejects_invalid_data() {
        let root = std::env::temp_dir().join(format!(
            "fgaa-import-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&root).unwrap();
        let png = sample_png();
        let session = "12345678-1234-1234-1234-123456789abc";
        let other_session = "12345678-1234-1234-1234-123456789abd";
        let source = captured_path(&root, session, "friend_0.png").unwrap();
        fs::create_dir_all(source.parent().unwrap()).unwrap();
        fs::write(&source, &png).unwrap();
        assert!(pending_captures(&root).unwrap().is_empty());
        fs::write(source.parent().unwrap().join("ready"), b"1").unwrap();
        let pending = pending_captures(&root).unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].session, session);
        assert_eq!(pending[0].count, 1);
        assert_eq!(
            captured_files(&root, session).unwrap(),
            vec!["friend_0.png"]
        );
        assert!(captured_files(&root, other_session).unwrap().is_empty());
        assert!(captured_files(&root, "../outside").is_err());
        assert!(captured_path(&root, session, "../friend_0.png").is_err());
        assert!(captured_path(&root, session, "ce_6.png").is_err());
        assert!(save_captured(&root, session, "friend_0.png", "../bad.png", None).is_err());
        assert!(source.exists());
        import_image(&root, "friend", "Existing.png", &png, None).unwrap();
        assert!(save_captured(&root, session, "friend_0.png", "Existing.png", None).is_err());
        assert!(source.exists());
        save_captured(&root, session, "friend_0.png", "Saved.png", None).unwrap();
        assert!(!source.exists());
        assert!(pending_captures(&root).unwrap().is_empty());
        assert_eq!(
            fs::read(root.join("data/fga/support/friend/Saved.png")).unwrap(),
            &png[..]
        );
        assert!(captured_files(&root, session).unwrap().is_empty());
        import_image(&root, "servant", "Custom/portrait.png", &png, None).unwrap();
        assert_eq!(list(&root, "servant", None).unwrap(), vec!["Custom"]);
        assert_eq!(
            image_files(&root, "servant", None).unwrap(),
            vec!["Custom/portrait.png"]
        );
        import_image(&root, "servant", "Custom/second.png", &png, None).unwrap();
        import_image(&root, "servant", "single.png", &png, None).unwrap();
        assert_eq!(
            image_files(&root, "servant", None).unwrap(),
            vec!["Custom/portrait.png", "Custom/second.png", "single.png"]
        );
        fs::write(root.join("data/fga/support/servant/Custom/.nomedia"), []).unwrap();
        fs::write(root.join("data/fga/support/servant/notes.txt"), []).unwrap();
        assert_eq!(image_files(&root, "servant", None).unwrap().len(), 3);
        assert_eq!(
            preview_image(&root, "servant", "Custom/portrait.png", None).unwrap(),
            format!(
                "data:image/png;base64,{}",
                base64::engine::general_purpose::STANDARD.encode(&png)
            )
        );
        assert!(import_image(&root, "servant", "Custom/portrait.png", &png, None).is_err());
        assert_eq!(
            fs::read(root.join("data/fga/support/servant/Custom/portrait.png")).unwrap(),
            &png[..]
        );
        for name in [
            "../escape.png",
            "CON.png",
            "a/b/c.png",
            "bad\\name.png",
            "bad.png ",
            "a:bad.png",
        ] {
            assert!(import_image(&root, "ce", name, &png, None).is_err(), "{name}");
        }
        assert!(import_image(&root, "unknown", "a.png", &png, None).is_err());
        assert!(import_image(&root, "ce", "invalid.png", b"not a PNG", None).is_err());
        assert!(!root.join("data/fga/support/ce/invalid.png").exists());
        let mut oversized = png.to_vec();
        oversized[16..20].copy_from_slice(&2049u32.to_be_bytes());
        assert!(validate_png(&oversized).is_err());
        assert!(validate_png(&vec![0; MAX_IMAGE_BYTES + 1]).is_err());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn extraction_preserves_custom_images_and_lists_runtime_references() {
        let root = std::env::temp_dir().join(format!(
            "fgaa-support-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&root).unwrap();
        assert!(list(&root, "servant", None).unwrap().is_empty());
        assert!(list(&root, "../ce", None).is_err());
        assert!(resolve(&root, "data/../outside").is_err());
        let count = install(&root, None).unwrap();
        assert!(count > 0);
        let name = list(&root, "ce", None).unwrap().remove(0);
        let image = root.join("data/fga/support/ce").join(&name);
        fs::write(&image, b"custom user content").unwrap();
        assert_eq!(install(&root, None).unwrap(), 0);
        assert_eq!(fs::read(&image).unwrap(), b"custom user content");
        assert!(!list(&root, "servant", None).unwrap().is_empty());
        assert!(list(&root, "friend", None).unwrap().is_empty());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn per_server_support_images_are_scoped_and_isolated_from_legacy_root() {
        let root = std::env::temp_dir().join(format!(
            "fgaa-support-server-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&root).unwrap();
        let png = sample_png();

        assert_eq!(normalize_support_server(None).unwrap(), None);
        assert_eq!(normalize_support_server(Some("")).unwrap(), None);
        assert_eq!(normalize_support_server(Some("shared")).unwrap(), None);
        assert_eq!(normalize_support_server(Some("CN")).unwrap(), Some("Cn"));
        assert_eq!(normalize_support_server(Some("Jp BFGO")).unwrap(), Some("Jp"));
        assert_eq!(normalize_support_server(Some("NA")).unwrap(), Some("En"));
        assert_eq!(normalize_support_server(Some("En BFGO")).unwrap(), Some("En"));
        assert_eq!(normalize_support_server(Some("Tw")).unwrap(), Some("Tw"));
        assert_eq!(normalize_support_server(Some("Kr")).unwrap(), Some("Kr"));
        assert!(normalize_support_server(Some("../escape")).is_err());

        import_image(&root, "servant", "castoria.png", &png, Some("Jp")).unwrap();
        import_image(&root, "servant", "oberon.png", &png, Some("Cn")).unwrap();
        import_image(&root, "servant", "shared_merlin.png", &png, None).unwrap();

        assert_eq!(list(&root, "servant", Some("Jp BFGO")).unwrap(), vec!["castoria.png"]);
        assert_eq!(list(&root, "servant", Some("Cn")).unwrap(), vec!["oberon.png"]);
        assert_eq!(list(&root, "servant", None).unwrap(), vec!["shared_merlin.png"]);
        assert!(root.join("data/fga/support/Jp/servant/castoria.png").is_file());
        assert!(root.join("data/fga/support/Cn/servant/oberon.png").is_file());
        assert!(preview_image(&root, "servant", "castoria.png", Some("Jp")).is_ok());
        assert!(preview_image(&root, "servant", "castoria.png", Some("Cn")).is_err());

        fs::remove_dir_all(root).unwrap();
    }
}
