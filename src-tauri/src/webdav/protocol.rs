//! WebDAV sync protocol engine: config persistence, immutable objects/blobs, CAS manifest commits,
//! staged pull with atomic verification, local recovery points, unbind, and one-way backup snapshots.

use crate::fgaa_storage::atomic_write;
use crate::webdav::client::{is_strong_etag, validate_webdav_base_url, PutCondition, PutOutcome, WebDavClient};
use crate::webdav::crypto::{
    decrypt_blob_binary, decrypt_json_envelope, encrypt_blob_binary, encrypt_json_envelope,
    sha256_hex, EncryptedEnvelope,
};
use crate::webdav::secrets::{
    backend_name, clear_all_secrets, delete_secret, make_secret_hint, read_secret, write_secret,
    SecretKind, ZeroizingSecret, DEFAULT_SECRET_SLOT,
};
use crate::webdav::{
    default_device_platform, generate_device_id, generate_space_id, normalize_remote_dir,
    validate_stable_id, WebDavBackupSnapshotMeta, WebDavBackupSnapshotResult, WebDavCommitResult,
    WebDavConfigView, WebDavConnectionTestResult, WebDavCreateRecoveryPointInput,
    WebDavDeviceRegistration, WebDavDownloadedBackupSnapshot, WebDavInitOrJoinSpaceInput,
    WebDavInitOrJoinSpaceResult, WebDavManifest, WebDavManifestBlobEntry,
    WebDavManifestObjectEntry, WebDavPersistedConfig, WebDavPullStagingInput,
    WebDavPullStagingResult, WebDavPutAndCommitInput, WebDavRecoveryPointMeta,
    WebDavRemoteManifestResult, WebDavRestoreRecoveryPointResult, WebDavSaveConfigInput,
    WebDavStagedBlob, WebDavStagedObject, WebDavTestConnectionInput, WebDavUnbindInput,
    WebDavUnbindResult, WebDavUploadBackupSnapshotInput, MAX_BLOB_BYTES, MAX_MANIFEST_BYTES,
    MAX_OBJECT_BYTES, MAX_RECOVERY_POINTS, WEBDAV_CONFIG_VERSION, WEBDAV_SCHEMA_VERSION,
};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

static CONFIG_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static RECOVERY_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn config_lock() -> &'static Mutex<()> {
    CONFIG_LOCK.get_or_init(|| Mutex::new(()))
}

fn recovery_lock() -> &'static Mutex<()> {
    RECOVERY_LOCK.get_or_init(|| Mutex::new(()))
}

pub fn config_path(root: &Path) -> PathBuf {
    root.join("data").join("fgaa").join("webdav-sync.json")
}

fn staging_root(root: &Path) -> PathBuf {
    root.join("data").join("fgaa").join("webdav-staging")
}

fn recovery_root(root: &Path) -> PathBuf {
    root.join("data").join("fgaa").join("webdav-recovery")
}

struct StagingDirGuard {
    dir: PathBuf,
}

impl StagingDirGuard {
    fn create(root: &Path) -> Result<Self, String> {
        let dir = staging_root(root).join(format!("stage_{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&dir)
            .map_err(|e| format!("WEBDAV_STAGING_ERROR: Failed creating staging dir: {e}"))?;
        Ok(Self { dir })
    }

    fn path(&self) -> &Path {
        &self.dir
    }
}

impl Drop for StagingDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteObjectDocument {
    schema_version: u32,
    object_id: String,
    revision: String,
    category: String,
    encrypted: bool,
    #[serde(default)]
    deleted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    payload: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    envelope: Option<EncryptedEnvelope>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteBackupSnapshotDocument {
    schema_version: u32,
    snapshot_id: String,
    created_at: String,
    #[serde(default)]
    label: Option<String>,
    encrypted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    payload: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    envelope: Option<EncryptedEnvelope>,
}

// ---------- Config Persistence ----------

pub fn load_persisted_config(root: &Path) -> Result<WebDavPersistedConfig, String> {
    let path = config_path(root);
    if !path.exists() {
        let mut cfg = WebDavPersistedConfig::default();
        if cfg.device_id.trim().is_empty() {
            cfg.device_id = generate_device_id();
        }
        return Ok(cfg);
    }
    let meta = fs::metadata(&path).map_err(|e| format!("WEBDAV_CONFIG_ERROR: {e}"))?;
    if meta.len() > 2 * 1024 * 1024 {
        return Err("WEBDAV_CONFIG_ERROR: Config file exceeds size limit".into());
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("WEBDAV_CONFIG_ERROR: {e}"))?;
    let mut cfg: WebDavPersistedConfig =
        serde_json::from_str(&raw).map_err(|e| format!("WEBDAV_CONFIG_ERROR: {e}"))?;
    if cfg.version != WEBDAV_CONFIG_VERSION {
        return Err(format!(
            "WEBDAV_CONFIG_VERSION_ERROR: Unsupported config version {}",
            cfg.version
        ));
    }
    if cfg.device_id.trim().is_empty() {
        cfg.device_id = generate_device_id();
    }
    Ok(cfg)
}

fn save_persisted_config(root: &Path, cfg: &WebDavPersistedConfig) -> Result<(), String> {
    let path = config_path(root);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("WEBDAV_CONFIG_ERROR: {e}"))?;
    }
    let encoded =
        serde_json::to_string_pretty(cfg).map_err(|e| format!("WEBDAV_CONFIG_ERROR: {e}"))?;
    atomic_write(&path, &encoded)
}

pub fn build_config_view(root: &Path, cfg: &WebDavPersistedConfig) -> Result<WebDavConfigView, String> {
    let password = read_secret(root, SecretKind::WebDavPassword, DEFAULT_SECRET_SLOT)?;
    let passphrase = read_secret(root, SecretKind::UnlockPassphrase, DEFAULT_SECRET_SLOT)?;
    Ok(WebDavConfigView {
        version: cfg.version,
        enabled: cfg.enabled,
        paused: cfg.paused,
        base_url: cfg.base_url.clone(),
        username: cfg.username.clone(),
        remote_dir: cfg.remote_dir.clone(),
        space_id: cfg.space_id.clone(),
        device_id: cfg.device_id.clone(),
        device_name: cfg.device_name.clone(),
        linked_profile_id: cfg.linked_profile_id.clone(),
        linked_region: cfg.linked_region.clone(),
        wifi_only_attachments: cfg.wifi_only_attachments,
        scopes: cfg.scopes.clone(),
        supports_conditional_write: cfg.supports_conditional_write,
        last_synced_at: cfg.last_synced_at.clone(),
        last_remote_etag: cfg.last_remote_etag.clone(),
        has_password: password.as_deref().is_some_and(|s| !s.trim().is_empty()),
        password_hint: password.as_deref().and_then(make_secret_hint),
        has_passphrase: passphrase.as_deref().is_some_and(|s| !s.trim().is_empty()),
        passphrase_hint: passphrase.as_deref().and_then(make_secret_hint),
        credential_backend: backend_name().to_string(),
    })
}

pub fn get_config_view(root: &Path) -> Result<WebDavConfigView, String> {
    let _guard = config_lock().lock().unwrap_or_else(|e| e.into_inner());
    let cfg = load_persisted_config(root)?;
    build_config_view(root, &cfg)
}

pub fn save_config_from_input(
    root: &Path,
    input: WebDavSaveConfigInput,
) -> Result<WebDavConfigView, String> {
    let _guard = config_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut cfg = load_persisted_config(root)?;

    if let Some(enabled) = input.enabled {
        cfg.enabled = enabled;
    }
    if let Some(paused) = input.paused {
        cfg.paused = paused;
    }
    if let Some(base_url) = input.base_url {
        let trimmed = base_url.trim();
        if trimmed.is_empty() {
            cfg.base_url.clear();
        } else {
            cfg.base_url = validate_webdav_base_url(trimmed)?;
        }
    }
    if let Some(username) = input.username {
        cfg.username = username.trim().to_string();
    }
    if let Some(remote_dir) = input.remote_dir {
        cfg.remote_dir = normalize_remote_dir(&remote_dir)?;
    }
    if let Some(space_id_opt) = input.space_id {
        cfg.space_id = match space_id_opt {
            Some(s) if !s.trim().is_empty() => Some(validate_stable_id("spaceId", &s)?),
            _ => None,
        };
    }
    if let Some(device_name) = input.device_name {
        cfg.device_name = device_name.trim().to_string();
    }
    if let Some(profile_opt) = input.linked_profile_id {
        cfg.linked_profile_id = profile_opt.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    }
    if let Some(region_opt) = input.linked_region {
        cfg.linked_region = region_opt.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    }
    if let Some(wifi_only) = input.wifi_only_attachments {
        cfg.wifi_only_attachments = wifi_only;
    }
    if let Some(ref scopes_patch) = input.scopes {
        cfg.scopes.apply_patch(scopes_patch);
    }
    if let Some(supports_cw) = input.supports_conditional_write {
        cfg.supports_conditional_write = supports_cw;
    }
    if let Some(last_synced_at) = input.last_synced_at {
        cfg.last_synced_at = last_synced_at;
    }
    if let Some(last_etag) = input.last_remote_etag {
        cfg.last_remote_etag = last_etag;
    }

    if input.clear_password {
        delete_secret(root, SecretKind::WebDavPassword, DEFAULT_SECRET_SLOT)?;
    } else if let Some(password) = input.password {
        if !password.trim().is_empty() {
            write_secret(root, SecretKind::WebDavPassword, DEFAULT_SECRET_SLOT, &password)?;
        }
    }

    if input.clear_passphrase {
        delete_secret(root, SecretKind::UnlockPassphrase, DEFAULT_SECRET_SLOT)?;
    } else if let Some(passphrase) = input.passphrase {
        if !passphrase.trim().is_empty() {
            write_secret(
                root,
                SecretKind::UnlockPassphrase,
                DEFAULT_SECRET_SLOT,
                &passphrase,
            )?;
        }
    }

    save_persisted_config(root, &cfg)?;
    build_config_view(root, &cfg)
}

fn build_client_from_config(
    root: &Path,
    override_url: Option<&str>,
    override_user: Option<&str>,
    override_pass: Option<&str>,
    override_dir: Option<&str>,
) -> Result<(WebDavPersistedConfig, WebDavClient), String> {
    let cfg = {
        let _guard = config_lock().lock().unwrap_or_else(|e| e.into_inner());
        load_persisted_config(root)?
    };
    let base_url = override_url
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&cfg.base_url);
    let username = override_user
        .map(str::trim)
        .unwrap_or(&cfg.username);
    let remote_dir = override_dir.unwrap_or(&cfg.remote_dir);
    let stored_pass = if override_pass.is_some_and(|p| !p.trim().is_empty()) {
        override_pass.map(|s| ZeroizingSecret::new(s.trim().to_string()))
    } else {
        read_secret(root, SecretKind::WebDavPassword, DEFAULT_SECRET_SLOT)?
            .map(ZeroizingSecret::new)
    };
    let client = WebDavClient::new(
        base_url,
        remote_dir,
        username,
        stored_pass.as_ref().map(ZeroizingSecret::as_str),
    )?;
    Ok((cfg, client))
}

fn resolve_space_id(cfg: &WebDavPersistedConfig, override_space_id: Option<&str>) -> Result<String, String> {
    let raw = override_space_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(cfg.space_id.as_deref())
        .ok_or_else(|| "WEBDAV_NO_SPACE_BOUND: No WebDAV sync space configured".to_string())?;
    validate_stable_id("spaceId", raw)
}

fn manifest_rel_path(space_id: &str) -> String {
    format!("FGAA/v1/{space_id}/manifest.json")
}

fn object_rel_path(space_id: &str, object_id: &str, revision: &str) -> String {
    format!("FGAA/v1/{space_id}/objects/{object_id}/{revision}.json")
}

fn blob_rel_path(space_id: &str, blob_id: &str) -> String {
    format!("FGAA/v1/{space_id}/blobs/{blob_id}")
}

fn backup_rel_path(snapshot_id: &str) -> String {
    format!("FGAA/v1/backups/{snapshot_id}/snapshot.json")
}

// ---------- Connection Test & Space Init/Join ----------

pub async fn execute_test_connection(
    root: &Path,
    input: Option<WebDavTestConnectionInput>,
) -> WebDavConnectionTestResult {
    let inp = input.unwrap_or_default();
    let (_cfg, client) = match build_client_from_config(
        root,
        inp.base_url.as_deref(),
        inp.username.as_deref(),
        inp.password.as_deref(),
        inp.remote_dir.as_deref(),
    ) {
        Ok(pair) => pair,
        Err(err) => {
            return WebDavConnectionTestResult {
                ok: false,
                supports_conditional_write: false,
                can_read: false,
                can_write: false,
                can_cleanup: false,
                degraded_reason: None,
                spaces: Vec::new(),
                error: Some(err),
            };
        }
    };

    let result = client.probe_capabilities().await;
    // If testing against saved config (no ephemeral baseUrl override), cache capability result.
    if result.ok && inp.base_url.as_deref().unwrap_or("").trim().is_empty() {
        let _ = {
            let _guard = config_lock().lock().unwrap_or_else(|e| e.into_inner());
            if let Ok(mut persisted) = load_persisted_config(root) {
                persisted.supports_conditional_write = Some(result.supports_conditional_write);
                let _ = save_persisted_config(root, &persisted);
            }
            Ok::<(), String>(())
        };
    }
    result
}

pub async fn execute_init_or_join_space(
    root: &Path,
    input: WebDavInitOrJoinSpaceInput,
) -> Result<WebDavInitOrJoinSpaceResult, String> {
    let mode = input.mode.trim().to_ascii_lowercase();
    if mode != "create" && mode != "join" {
        return Err("WEBDAV_INVALID_MODE: mode must be 'create' or 'join'".into());
    }
    let device_name = input.device_name.trim().to_string();
    if device_name.is_empty() {
        return Err("WEBDAV_INVALID_DEVICE_NAME: Device name cannot be empty".into());
    }

    if let Some(ref passphrase) = input.passphrase {
        if !passphrase.trim().is_empty() {
            write_secret(
                root,
                SecretKind::UnlockPassphrase,
                DEFAULT_SECRET_SLOT,
                passphrase,
            )?;
        }
    }

    let (mut cfg, client) = build_client_from_config(root, None, None, None, None)?;

    // Determine conditional write support if not already probed.
    let supports_cw = match cfg.supports_conditional_write {
        Some(v) => v,
        None => {
            let probe = client.probe_capabilities().await;
            if !probe.ok {
                return Err(probe
                    .error
                    .unwrap_or_else(|| "WEBDAV_CONNECTION_FAILED".into()));
            }
            probe.supports_conditional_write
        }
    };

    let (space_id, created) = if mode == "create" {
        let sid = match input.space_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(custom) => validate_stable_id("spaceId", custom)?,
            None => generate_space_id(),
        };
        client
            .ensure_collection_chain(&format!("FGAA/v1/{sid}/objects"))
            .await?;
        client
            .ensure_collection_chain(&format!("FGAA/v1/{sid}/blobs"))
            .await?;
        (sid, true)
    } else {
        let sid_raw = input
            .space_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "WEBDAV_INVALID_ID: spaceId is required when joining a space".to_string())?;
        let sid = validate_stable_id("spaceId", sid_raw)?;
        client
            .ensure_collection_chain(&format!("FGAA/v1/{sid}/objects"))
            .await?;
        client
            .ensure_collection_chain(&format!("FGAA/v1/{sid}/blobs"))
            .await?;
        (sid, false)
    };

    let manifest_res = fetch_remote_manifest_with_client(&client, &space_id).await?;
    if manifest_res.exists && !manifest_res.compatible {
        return Err(manifest_res.error.unwrap_or_else(|| {
            "WEBDAV_UNSUPPORTED_SCHEMA_VERSION: Remote space uses a newer schema version".into()
        }));
    }

    // Persist space binding & device metadata without touching remote data (safe for blank devices!)
    let device_id = cfg.device_id.clone();
    {
        let _guard = config_lock().lock().unwrap_or_else(|e| e.into_inner());
        cfg = load_persisted_config(root)?;
        cfg.space_id = Some(space_id.clone());
        cfg.device_name = device_name.clone();
        cfg.linked_profile_id = input
            .linked_profile_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        cfg.linked_region = input
            .linked_region
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        cfg.supports_conditional_write = Some(supports_cw);
        cfg.last_remote_etag = manifest_res.etag.clone();
        save_persisted_config(root, &cfg)?;
    }

    Ok(WebDavInitOrJoinSpaceResult {
        space_id,
        device_id,
        device_name,
        created,
        supports_conditional_write: supports_cw,
        remote_manifest_exists: manifest_res.exists,
        remote_manifest: manifest_res.manifest,
        remote_etag: manifest_res.etag,
    })
}

// ---------- Fetch Remote Manifest ----------

async fn fetch_remote_manifest_with_client(
    client: &WebDavClient,
    space_id: &str,
) -> Result<WebDavRemoteManifestResult, String> {
    let rel = manifest_rel_path(space_id);
    let get_res = client.get(&rel).await?;
    if !get_res.found {
        return Ok(WebDavRemoteManifestResult {
            exists: false,
            compatible: true,
            schema_version: None,
            supported_schema_version: WEBDAV_SCHEMA_VERSION,
            etag: None,
            strong_etag: false,
            manifest: None,
            error: None,
        });
    }
    if get_res.body.len() > MAX_MANIFEST_BYTES {
        return Err("WEBDAV_MANIFEST_TOO_LARGE: Remote manifest exceeds 8 MiB limit".into());
    }

    let raw_value: Value = serde_json::from_slice(&get_res.body)
        .map_err(|e| format!("WEBDAV_INTEGRITY_ERROR: Malformed remote manifest JSON: {e}"))?;
    let schema_version = raw_value
        .get("schemaVersion")
        .and_then(|v| v.as_u64())
        .map(|v| v as u32);
    let strong_etag = get_res.etag.as_deref().is_some_and(is_strong_etag);

    match schema_version {
        Some(ver) if ver > WEBDAV_SCHEMA_VERSION => {
            return Ok(WebDavRemoteManifestResult {
                exists: true,
                compatible: false,
                schema_version: Some(ver),
                supported_schema_version: WEBDAV_SCHEMA_VERSION,
                etag: get_res.etag,
                strong_etag,
                manifest: None,
                error: Some(format!(
                    "WEBDAV_UNSUPPORTED_SCHEMA_VERSION: Remote schemaVersion {ver} > supported {WEBDAV_SCHEMA_VERSION}"
                )),
            });
        }
        None | Some(0) => {
            return Ok(WebDavRemoteManifestResult {
                exists: true,
                compatible: false,
                schema_version,
                supported_schema_version: WEBDAV_SCHEMA_VERSION,
                etag: get_res.etag,
                strong_etag,
                manifest: None,
                error: Some(
                    "WEBDAV_UNSUPPORTED_SCHEMA_VERSION: Remote manifest missing valid schemaVersion"
                        .into(),
                ),
            });
        }
        _ => {}
    }

    let manifest: WebDavManifest = serde_json::from_value(raw_value)
        .map_err(|e| format!("WEBDAV_INTEGRITY_ERROR: Invalid remote manifest schema: {e}"))?;
    if manifest.space_id != space_id {
        return Err(format!(
            "WEBDAV_INTEGRITY_ERROR: Manifest spaceId '{}' does not match expected '{}'",
            manifest.space_id, space_id
        ));
    }

    Ok(WebDavRemoteManifestResult {
        exists: true,
        compatible: true,
        schema_version: Some(manifest.schema_version),
        supported_schema_version: WEBDAV_SCHEMA_VERSION,
        etag: get_res.etag,
        strong_etag,
        manifest: Some(manifest),
        error: None,
    })
}

pub async fn execute_fetch_remote_manifest(
    root: &Path,
    space_id: Option<String>,
) -> Result<WebDavRemoteManifestResult, String> {
    let (cfg, client) = build_client_from_config(root, None, None, None, None)?;
    let sid = resolve_space_id(&cfg, space_id.as_deref())?;
    fetch_remote_manifest_with_client(&client, &sid).await
}

// ---------- Put Immutable Objects/Blobs + CAS Manifest Commit ----------

pub async fn execute_put_objects_and_commit(
    root: &Path,
    mut input: WebDavPutAndCommitInput,
) -> Result<WebDavCommitResult, String> {
    let (cfg, client) = build_client_from_config(root, None, None, None, None)?;
    if cfg.supports_conditional_write == Some(false) {
        return Err(
            "WEBDAV_CONDITIONAL_WRITE_UNSUPPORTED: Remote server does not support reliable conditional writes; use one-way backup snapshot instead"
                .into(),
        );
    }

    let space_id = resolve_space_id(&cfg, input.space_id.as_deref())?;
    if input.manifest.schema_version != WEBDAV_SCHEMA_VERSION {
        return Err(format!(
            "WEBDAV_UNSUPPORTED_SCHEMA_VERSION: Manifest schemaVersion must be {WEBDAV_SCHEMA_VERSION}"
        ));
    }
    input.manifest.space_id = space_id.clone();

    // Validate expected ETag if provided
    let commit_condition = match input.expected_etag.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(etag) => {
            if !is_strong_etag(etag) {
                return Err(format!(
                    "WEBDAV_WEAK_ETAG: Refusing conditional commit with weak ETag ({etag})"
                ));
            }
            PutCondition::IfMatch(etag.to_string())
        }
        None => PutCondition::IfNoneMatchStar,
    };

    // Load unlock passphrase if any object or blob requires encryption
    let needs_crypto =
        input.objects.iter().any(|o| o.encrypted) || input.blobs.iter().any(|b| b.encrypted);
    let passphrase = if needs_crypto {
        let secret = read_secret(root, SecretKind::UnlockPassphrase, DEFAULT_SECRET_SLOT)?
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| {
                "WEBDAV_UNLOCK_REQUIRED: Client encryption passphrase must be set before uploading encrypted content"
                    .to_string()
            })?;
        Some(ZeroizingSecret::new(secret))
    } else {
        None
    };

    // Ensure remote directories exist
    client
        .ensure_collection_chain(&format!("FGAA/v1/{space_id}/objects"))
        .await?;
    client
        .ensure_collection_chain(&format!("FGAA/v1/{space_id}/blobs"))
        .await?;

    let mut uploaded_blobs = Vec::new();
    let mut uploaded_objects = Vec::new();
    let now_iso = chrono::Utc::now().to_rfc3339();

    // 1. Upload immutable blobs first and verify digest via readback
    for blob in &input.blobs {
        let blob_id = validate_stable_id("blobId", &blob.blob_id)?;
        let plaintext = B64
            .decode(blob.data_base64.trim())
            .map_err(|_| format!("WEBDAV_INVALID_BLOB: Invalid base64 for blob {blob_id}"))?;
        if plaintext.len() > MAX_BLOB_BYTES {
            return Err(format!(
                "WEBDAV_BLOB_TOO_LARGE: Blob {blob_id} exceeds 32 MiB limit"
            ));
        }
        let plaintext_sha = sha256_hex(&plaintext);
        let wire_bytes = if blob.encrypted {
            let aad = format!("{space_id}:blob:{blob_id}");
            encrypt_blob_binary(&plaintext, passphrase.as_ref().unwrap().as_str(), &aad)?
        } else {
            plaintext
        };
        let wire_sha = sha256_hex(&wire_bytes);
        let wire_len = wire_bytes.len() as u64;
        let rel = blob_rel_path(&space_id, &blob_id);

        // Try immutable create; if already exists (412), verify content matches expected digest
        match client
            .put(
                &rel,
                wire_bytes.clone(),
                "application/octet-stream",
                PutCondition::IfNoneMatchStar,
            )
            .await?
        {
            PutOutcome::CreatedOrUpdated { .. } => {}
            PutOutcome::PreconditionFailed { .. } => {
                // Existing blob at immutable ID: verify digest matches, else overwrite only if unencrypted/different
                let existing = client.get(&rel).await?;
                if !existing.found || sha256_hex(&existing.body) != wire_sha {
                    client
                        .put(
                            &rel,
                            wire_bytes.clone(),
                            "application/octet-stream",
                            PutCondition::Unconditional,
                        )
                        .await?;
                }
            }
        }

        // Readback verification before manifest commit
        let verify = client.get(&rel).await?;
        if !verify.found || sha256_hex(&verify.body) != wire_sha {
            return Err(format!(
                "WEBDAV_UPLOAD_VERIFY_FAILED: Digest mismatch verifying uploaded blob {blob_id}"
            ));
        }

        // Update manifest blob metadata with authoritative wire SHA-256 & size
        input.manifest.blobs.insert(
            blob_id.clone(),
            WebDavManifestBlobEntry {
                blob_id: blob_id.clone(),
                sha256: wire_sha,
                plaintext_sha256: Some(plaintext_sha),
                size_bytes: wire_len,
                mime_type: blob.mime_type.clone(),
                encrypted: blob.encrypted,
                required: blob.required,
                category: blob.category.clone(),
                updated_at: now_iso.clone(),
            },
        );
        uploaded_blobs.push(blob_id);
    }

    // 2. Upload immutable object revisions and verify digest via readback
    for obj in &input.objects {
        let object_id = validate_stable_id("objectId", &obj.object_id)?;
        let revision = validate_stable_id("revision", &obj.revision)?;

        client
            .ensure_collection_chain(&format!("FGAA/v1/{space_id}/objects/{object_id}"))
            .await?;

        let doc = if obj.encrypted {
            let aad = format!("{space_id}:{object_id}:{revision}");
            let envelope =
                encrypt_json_envelope(&obj.payload, passphrase.as_ref().unwrap().as_str(), &aad)?;
            RemoteObjectDocument {
                schema_version: WEBDAV_SCHEMA_VERSION,
                object_id: object_id.clone(),
                revision: revision.clone(),
                category: obj.category.clone(),
                encrypted: true,
                deleted: obj.deleted,
                payload: None,
                envelope: Some(envelope),
            }
        } else {
            RemoteObjectDocument {
                schema_version: WEBDAV_SCHEMA_VERSION,
                object_id: object_id.clone(),
                revision: revision.clone(),
                category: obj.category.clone(),
                encrypted: false,
                deleted: obj.deleted,
                payload: Some(obj.payload.clone()),
                envelope: None,
            }
        };

        let wire_bytes =
            serde_json::to_vec(&doc).map_err(|e| format!("WEBDAV_SERIALIZE_ERROR: {e}"))?;
        if wire_bytes.len() > MAX_OBJECT_BYTES {
            return Err(format!(
                "WEBDAV_OBJECT_TOO_LARGE: Object {object_id}/{revision} exceeds 16 MiB limit"
            ));
        }
        let wire_sha = sha256_hex(&wire_bytes);
        let wire_len = wire_bytes.len() as u64;
        let rel = object_rel_path(&space_id, &object_id, &revision);

        match client
            .put(
                &rel,
                wire_bytes.clone(),
                "application/json",
                PutCondition::IfNoneMatchStar,
            )
            .await?
        {
            PutOutcome::CreatedOrUpdated { .. } => {}
            PutOutcome::PreconditionFailed { .. } => {
                // Revision already exists; verify identical or fail immutable invariant
                let existing = client.get(&rel).await?;
                if !existing.found || sha256_hex(&existing.body) != wire_sha {
                    return Err(format!(
                        "WEBDAV_IMMUTABLE_CONFLICT: Object {object_id}/{revision} already exists with different content"
                    ));
                }
            }
        }

        // Verify uploaded object digest before committing manifest
        let verify = client.get(&rel).await?;
        if !verify.found || sha256_hex(&verify.body) != wire_sha {
            return Err(format!(
                "WEBDAV_UPLOAD_VERIFY_FAILED: Digest mismatch verifying object {object_id}/{revision}"
            ));
        }

        // Update manifest object entry with authoritative sha256 & sizeBytes
        let entry = input
            .manifest
            .objects
            .entry(object_id.clone())
            .or_insert_with(|| WebDavManifestObjectEntry {
                object_id: object_id.clone(),
                category: obj.category.clone(),
                revision: revision.clone(),
                base_revision: None,
                sha256: wire_sha.clone(),
                encrypted: obj.encrypted,
                deleted: obj.deleted,
                updated_at: now_iso.clone(),
                updated_by_device_id: cfg.device_id.clone(),
                size_bytes: wire_len,
                blob_refs: Vec::new(),
            });
        entry.revision = revision.clone();
        entry.category = obj.category.clone();
        entry.sha256 = wire_sha;
        entry.encrypted = obj.encrypted;
        entry.deleted = obj.deleted;
        entry.size_bytes = wire_len;

        uploaded_objects.push(format!("{object_id}/{revision}"));
    }

    // Ensure current device is registered in manifest
    input.manifest.devices.entry(cfg.device_id.clone()).or_insert_with(|| {
        WebDavDeviceRegistration {
            device_id: cfg.device_id.clone(),
            device_name: if cfg.device_name.is_empty() {
                cfg.device_id.clone()
            } else {
                cfg.device_name.clone()
            },
            platform: default_device_platform().to_string(),
            linked_profile_id: cfg.linked_profile_id.clone(),
            linked_region: cfg.linked_region.clone(),
            last_seen_at: now_iso.clone(),
        }
    });

    // 3. Commit manifest.json with CAS condition (If-Match or If-None-Match: *)
    let manifest_bytes = serde_json::to_vec_pretty(&input.manifest)
        .map_err(|e| format!("WEBDAV_SERIALIZE_ERROR: {e}"))?;
    let manifest_path = manifest_rel_path(&space_id);

    match client
        .put(
            &manifest_path,
            manifest_bytes,
            "application/json",
            commit_condition,
        )
        .await?
    {
        PutOutcome::CreatedOrUpdated { etag, .. } => {
            {
                let _guard = config_lock().lock().unwrap_or_else(|e| e.into_inner());
                if let Ok(mut persisted) = load_persisted_config(root) {
                    persisted.last_synced_at = Some(now_iso);
                    persisted.last_remote_etag = etag.clone();
                    let _ = save_persisted_config(root, &persisted);
                }
            }
            Ok(WebDavCommitResult {
                committed: true,
                new_etag: etag,
                conflict: false,
                conflict_remote_manifest: None,
                conflict_remote_etag: None,
                uploaded_objects,
                uploaded_blobs,
                error: None,
            })
        }
        PutOutcome::PreconditionFailed { .. } => {
            // Re-read latest remote manifest so caller can merge & retry
            let latest = fetch_remote_manifest_with_client(&client, &space_id).await.ok();
            let (conflict_manifest, conflict_etag) = match latest {
                Some(res) if res.exists && res.compatible => (res.manifest, res.etag),
                Some(res) => (None, res.etag),
                None => (None, None),
            };
            Ok(WebDavCommitResult {
                committed: false,
                new_etag: None,
                conflict: true,
                conflict_remote_manifest: conflict_manifest,
                conflict_remote_etag: conflict_etag,
                uploaded_objects,
                uploaded_blobs,
                error: Some(
                    "WEBDAV_MANIFEST_CONFLICT: Remote manifest changed (HTTP 412); reload and merge"
                        .into(),
                ),
            })
        }
    }
}

// ---------- Staged Pull & Integrity Verification ----------

fn pull_error(code: &str, msg: String, etag: Option<String>, manifest: Option<WebDavManifest>) -> WebDavPullStagingResult {
    WebDavPullStagingResult {
        ok: false,
        etag,
        manifest,
        objects: Vec::new(),
        blobs: Vec::new(),
        deferred_blobs: Vec::new(),
        missing_optional_blobs: Vec::new(),
        missing_required_blobs: Vec::new(),
        error_code: Some(code.to_string()),
        error: Some(msg),
    }
}

pub async fn execute_pull_staging_bundle(
    root: &Path,
    input: WebDavPullStagingInput,
) -> Result<WebDavPullStagingResult, String> {
    let (cfg, client) = build_client_from_config(root, None, None, None, None)?;
    let space_id = resolve_space_id(&cfg, input.space_id.as_deref())?;

    // 1. Fetch and validate remote manifest
    let manifest_res = match fetch_remote_manifest_with_client(&client, &space_id).await {
        Ok(res) => res,
        Err(err) => {
            let code = classify_error_code(&err);
            return Ok(pull_error(code, err, None, None));
        }
    };

    if !manifest_res.exists {
        return Ok(WebDavPullStagingResult {
            ok: true,
            etag: None,
            manifest: None,
            objects: Vec::new(),
            blobs: Vec::new(),
            deferred_blobs: Vec::new(),
            missing_optional_blobs: Vec::new(),
            missing_required_blobs: Vec::new(),
            error_code: None,
            error: None,
        });
    }

    if !manifest_res.compatible {
        return Ok(pull_error(
            "WEBDAV_UNSUPPORTED_SCHEMA_VERSION",
            manifest_res
                .error
                .unwrap_or_else(|| "Unsupported remote schema version".into()),
            manifest_res.etag,
            None,
        ));
    }

    let manifest = manifest_res.manifest.unwrap();
    let etag = manifest_res.etag;

    // 2. Create RAII temporary staging directory (auto-cleaned on exit or error)
    let staging = StagingDirGuard::create(root)?;

    // Determine which objects to pull
    let target_object_ids: Vec<String> = match input.object_ids {
        Some(ref ids) if !ids.is_empty() => ids.clone(),
        _ => manifest.objects.keys().cloned().collect(),
    };

    let mut passphrase_cache: Option<ZeroizingSecret> = None;
    let mut staged_objects = Vec::new();
    let mut referenced_blob_ids = BTreeSet::new();

    // 3. Download, stage, verify SHA-256, and decrypt every requested object
    for obj_id in &target_object_ids {
        let Some(entry) = manifest.objects.get(obj_id) else {
            continue;
        };
        let safe_obj_id = match validate_stable_id("objectId", &entry.object_id) {
            Ok(id) => id,
            Err(e) => return Ok(pull_error("WEBDAV_INTEGRITY_ERROR", e, etag, Some(manifest))),
        };
        let safe_rev = match validate_stable_id("revision", &entry.revision) {
            Ok(rev) => rev,
            Err(e) => return Ok(pull_error("WEBDAV_INTEGRITY_ERROR", e, etag, Some(manifest))),
        };

        let rel = object_rel_path(&space_id, &safe_obj_id, &safe_rev);
        let get_res = match client.get(&rel).await {
            Ok(r) => r,
            Err(e) => {
                let code = classify_error_code(&e);
                return Ok(pull_error(code, e, etag, Some(manifest)));
            }
        };
        if !get_res.found {
            return Ok(pull_error(
                "WEBDAV_INTEGRITY_ERROR",
                format!("Missing referenced object {safe_obj_id}/{safe_rev} on remote"),
                etag,
                Some(manifest),
            ));
        }
        if get_res.body.len() > MAX_OBJECT_BYTES {
            return Ok(pull_error(
                "WEBDAV_INTEGRITY_ERROR",
                format!("Object {safe_obj_id}/{safe_rev} exceeds size limit"),
                etag,
                Some(manifest),
            ));
        }

        // Write to staging directory first
        let staged_file = staging
            .path()
            .join(format!("obj_{safe_obj_id}_{safe_rev}.json"));
        if let Err(e) = fs::write(&staged_file, &get_res.body) {
            return Ok(pull_error(
                "WEBDAV_STAGING_ERROR",
                format!("Failed staging object: {e}"),
                etag,
                Some(manifest),
            ));
        }

        // Verify SHA-256 digest against manifest
        let actual_sha = sha256_hex(&get_res.body);
        if !entry.sha256.is_empty() && actual_sha != entry.sha256 {
            return Ok(pull_error(
                "WEBDAV_INTEGRITY_ERROR",
                format!(
                    "SHA-256 mismatch for object {safe_obj_id}/{safe_rev}: expected {}, got {actual_sha}",
                    entry.sha256
                ),
                etag,
                Some(manifest),
            ));
        }

        // Parse & validate remote object document
        let doc: RemoteObjectDocument = match serde_json::from_slice(&get_res.body) {
            Ok(d) => d,
            Err(e) => {
                return Ok(pull_error(
                    "WEBDAV_INTEGRITY_ERROR",
                    format!("Corrupted JSON in object {safe_obj_id}/{safe_rev}: {e}"),
                    etag,
                    Some(manifest),
                ));
            }
        };
        if doc.schema_version != WEBDAV_SCHEMA_VERSION {
            return Ok(pull_error(
                "WEBDAV_UNSUPPORTED_SCHEMA_VERSION",
                format!(
                    "Object {safe_obj_id}/{safe_rev} uses unsupported schemaVersion {}",
                    doc.schema_version
                ),
                etag,
                Some(manifest),
            ));
        }
        if doc.object_id != safe_obj_id || doc.revision != safe_rev {
            return Ok(pull_error(
                "WEBDAV_INTEGRITY_ERROR",
                format!("Object identity mismatch inside {safe_obj_id}/{safe_rev}"),
                etag,
                Some(manifest),
            ));
        }

        let payload = if doc.encrypted {
            if passphrase_cache.is_none() {
                match read_secret(root, SecretKind::UnlockPassphrase, DEFAULT_SECRET_SLOT)? {
                    Some(secret) if !secret.trim().is_empty() => {
                        passphrase_cache = Some(ZeroizingSecret::new(secret));
                    }
                    _ => {
                        return Ok(pull_error(
                            "WEBDAV_UNLOCK_REQUIRED",
                            "Client unlock passphrase is required to decrypt synced content".into(),
                            etag,
                            Some(manifest),
                        ));
                    }
                }
            }
            let Some(ref envelope) = doc.envelope else {
                return Ok(pull_error(
                    "WEBDAV_INTEGRITY_ERROR",
                    format!("Encrypted object {safe_obj_id}/{safe_rev} missing envelope"),
                    etag,
                    Some(manifest),
                ));
            };
            let expected_aad = format!("{space_id}:{safe_obj_id}:{safe_rev}");
            match decrypt_json_envelope(
                envelope,
                passphrase_cache.as_ref().unwrap().as_str(),
                &expected_aad,
            ) {
                Ok(val) => val,
                Err(e) => {
                    let code = classify_error_code(&e);
                    return Ok(pull_error(code, e, etag, Some(manifest)));
                }
            }
        } else {
            match doc.payload {
                Some(val) => val,
                None => {
                    return Ok(pull_error(
                        "WEBDAV_INTEGRITY_ERROR",
                        format!("Plaintext object {safe_obj_id}/{safe_rev} missing payload"),
                        etag,
                        Some(manifest),
                    ));
                }
            }
        };

        for bref in &entry.blob_refs {
            referenced_blob_ids.insert(bref.clone());
        }

        staged_objects.push(WebDavStagedObject {
            object_id: safe_obj_id,
            revision: safe_rev,
            category: doc.category,
            encrypted: doc.encrypted,
            deleted: doc.deleted || entry.deleted,
            sha256: actual_sha,
            payload,
        });
    }

    // 4. Determine which blobs to pull
    let target_blob_ids: Vec<String> = match input.blob_ids {
        Some(ref ids) => ids.clone(),
        None => {
            if referenced_blob_ids.is_empty() {
                manifest.blobs.keys().cloned().collect()
            } else {
                referenced_blob_ids.into_iter().collect()
            }
        }
    };

    let wifi_only = input
        .wifi_only_attachments
        .unwrap_or(cfg.wifi_only_attachments);
    let mut staged_blobs = Vec::new();
    let mut deferred_blobs = Vec::new();
    let mut missing_optional_blobs = Vec::new();
    let mut missing_required_blobs = Vec::new();

    for blob_id in &target_blob_ids {
        let Some(bentry) = manifest.blobs.get(blob_id) else {
            missing_optional_blobs.push(blob_id.clone());
            continue;
        };
        let safe_blob_id = match validate_stable_id("blobId", &bentry.blob_id) {
            Ok(id) => id,
            Err(e) => return Ok(pull_error("WEBDAV_INTEGRITY_ERROR", e, etag, Some(manifest))),
        };

        // Policy: optional attachments can be skipped when requested or on metered network
        let is_optional_attachment = !bentry.required;
        if is_optional_attachment && (input.skip_attachments || (wifi_only && input.is_metered_network)) {
            deferred_blobs.push(safe_blob_id);
            continue;
        }

        let rel = blob_rel_path(&space_id, &safe_blob_id);
        let get_res = match client.get(&rel).await {
            Ok(r) => r,
            Err(e) => {
                let code = classify_error_code(&e);
                return Ok(pull_error(code, e, etag, Some(manifest)));
            }
        };

        if !get_res.found {
            if bentry.required {
                missing_required_blobs.push(safe_blob_id);
            } else {
                missing_optional_blobs.push(safe_blob_id);
            }
            continue;
        }

        if get_res.body.len() > MAX_BLOB_BYTES {
            return Ok(pull_error(
                "WEBDAV_INTEGRITY_ERROR",
                format!("Blob {safe_blob_id} exceeds 32 MiB size limit"),
                etag,
                Some(manifest),
            ));
        }

        let staged_file = staging.path().join(format!("blob_{safe_blob_id}"));
        if let Err(e) = fs::write(&staged_file, &get_res.body) {
            return Ok(pull_error(
                "WEBDAV_STAGING_ERROR",
                format!("Failed staging blob: {e}"),
                etag,
                Some(manifest),
            ));
        }

        let wire_sha = sha256_hex(&get_res.body);
        if !bentry.sha256.is_empty() && wire_sha != bentry.sha256 {
            return Ok(pull_error(
                "WEBDAV_INTEGRITY_ERROR",
                format!(
                    "SHA-256 mismatch for blob {safe_blob_id}: expected {}, got {wire_sha}",
                    bentry.sha256
                ),
                etag,
                Some(manifest),
            ));
        }

        let plaintext_bytes = if bentry.encrypted {
            if passphrase_cache.is_none() {
                match read_secret(root, SecretKind::UnlockPassphrase, DEFAULT_SECRET_SLOT)? {
                    Some(secret) if !secret.trim().is_empty() => {
                        passphrase_cache = Some(ZeroizingSecret::new(secret));
                    }
                    _ => {
                        return Ok(pull_error(
                            "WEBDAV_UNLOCK_REQUIRED",
                            "Client unlock passphrase is required to decrypt synced attachment".into(),
                            etag,
                            Some(manifest),
                        ));
                    }
                }
            }
            let aad = format!("{space_id}:blob:{safe_blob_id}");
            match decrypt_blob_binary(
                &get_res.body,
                passphrase_cache.as_ref().unwrap().as_str(),
                &aad,
            ) {
                Ok(plain) => plain,
                Err(e) => {
                    let code = classify_error_code(&e);
                    return Ok(pull_error(code, e, etag, Some(manifest)));
                }
            }
        } else {
            get_res.body
        };

        let plain_sha = sha256_hex(&plaintext_bytes);
        if let Some(ref expected_plain_sha) = bentry.plaintext_sha256 {
            if !expected_plain_sha.is_empty() && plain_sha != *expected_plain_sha {
                return Ok(pull_error(
                    "WEBDAV_INTEGRITY_ERROR",
                    format!("Plaintext SHA-256 mismatch for blob {safe_blob_id}"),
                    etag,
                    Some(manifest),
                ));
            }
        }

        staged_blobs.push(WebDavStagedBlob {
            blob_id: safe_blob_id,
            mime_type: bentry.mime_type.clone(),
            encrypted: bentry.encrypted,
            required: bentry.required,
            category: bentry.category.clone(),
            sha256: plain_sha,
            size_bytes: plaintext_bytes.len() as u64,
            data_base64: B64.encode(&plaintext_bytes),
        });
    }

    Ok(WebDavPullStagingResult {
        ok: true,
        etag,
        manifest: Some(manifest),
        objects: staged_objects,
        blobs: staged_blobs,
        deferred_blobs,
        missing_optional_blobs,
        missing_required_blobs,
        error_code: None,
        error: None,
    })
}

fn classify_error_code(err: &str) -> &'static str {
    if err.starts_with("WEBDAV_UNSUPPORTED_SCHEMA_VERSION")
        || err.starts_with("WEBDAV_UNSUPPORTED_ENVELOPE_VERSION")
    {
        "WEBDAV_UNSUPPORTED_SCHEMA_VERSION"
    } else if err.starts_with("WEBDAV_UNLOCK_REQUIRED") {
        "WEBDAV_UNLOCK_REQUIRED"
    } else if err.starts_with("WEBDAV_DECRYPT_FAILED") {
        "WEBDAV_DECRYPT_FAILED"
    } else if err.starts_with("WEBDAV_INTEGRITY_ERROR") {
        "WEBDAV_INTEGRITY_ERROR"
    } else if err.starts_with("WEBDAV_AUTH_ERROR") {
        "WEBDAV_AUTH_ERROR"
    } else if err.starts_with("WEBDAV_NETWORK_ERROR") || err.starts_with("WEBDAV_TIMEOUT") {
        "WEBDAV_NETWORK_ERROR"
    } else {
        "WEBDAV_SYNC_ERROR"
    }
}

// ---------- Local Recovery Points ----------

pub fn create_recovery_point(
    root: &Path,
    input: WebDavCreateRecoveryPointInput,
) -> Result<WebDavRecoveryPointMeta, String> {
    let _guard = recovery_lock().lock().unwrap_or_else(|e| e.into_inner());
    let cfg = {
        let _cfg_guard = config_lock().lock().unwrap_or_else(|e| e.into_inner());
        load_persisted_config(root)?
    };

    let now = chrono::Utc::now();
    let point_id = format!(
        "rp_{}_{}",
        now.format("%Y%m%dT%H%M%SZ"),
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    );
    let point_dir = recovery_root(root).join(&point_id);
    fs::create_dir_all(&point_dir)
        .map_err(|e| format!("WEBDAV_RECOVERY_ERROR: Failed creating recovery dir: {e}"))?;

    let payload_str = serde_json::to_string(&input.payload)
        .map_err(|e| format!("WEBDAV_RECOVERY_ERROR: Failed serializing snapshot: {e}"))?;
    let sha = sha256_hex(payload_str.as_bytes());
    let size_bytes = payload_str.len() as u64;

    let meta = WebDavRecoveryPointMeta {
        id: point_id,
        created_at: now.to_rfc3339(),
        reason: input.reason.trim().to_string(),
        space_id: cfg.space_id,
        device_id: cfg.device_id,
        summary: input.summary,
        size_bytes,
        item_count: input.item_count,
        sha256: sha,
    };

    atomic_write(&point_dir.join("snapshot.json"), &payload_str)?;
    let meta_str = serde_json::to_string_pretty(&meta)
        .map_err(|e| format!("WEBDAV_RECOVERY_ERROR: Failed serializing meta: {e}"))?;
    atomic_write(&point_dir.join("meta.json"), &meta_str)?;

    prune_old_recovery_points(root);
    Ok(meta)
}

pub fn list_recovery_points(root: &Path) -> Result<Vec<WebDavRecoveryPointMeta>, String> {
    let _guard = recovery_lock().lock().unwrap_or_else(|e| e.into_inner());
    let dir = recovery_root(root);
    if !dir.exists() {
        return Ok(Vec::new());
    }
    let mut points = Vec::new();
    for entry in fs::read_dir(&dir).map_err(|e| format!("WEBDAV_RECOVERY_ERROR: {e}"))? {
        let Ok(entry) = entry else { continue };
        let meta_path = entry.path().join("meta.json");
        if !meta_path.exists() {
            continue;
        }
        if let Ok(raw) = fs::read_to_string(&meta_path) {
            if let Ok(meta) = serde_json::from_str::<WebDavRecoveryPointMeta>(&raw) {
                points.push(meta);
            }
        }
    }
    points.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    Ok(points)
}

pub fn restore_recovery_point(
    root: &Path,
    point_id: &str,
) -> Result<WebDavRestoreRecoveryPointResult, String> {
    let _guard = recovery_lock().lock().unwrap_or_else(|e| e.into_inner());
    let safe_id = validate_stable_id("pointId", point_id)?;
    let point_dir = recovery_root(root).join(&safe_id);
    let meta_path = point_dir.join("meta.json");
    let snap_path = point_dir.join("snapshot.json");
    if !meta_path.exists() || !snap_path.exists() {
        return Err(format!("WEBDAV_RECOVERY_NOT_FOUND: Recovery point {safe_id} not found"));
    }

    let meta_raw =
        fs::read_to_string(&meta_path).map_err(|e| format!("WEBDAV_RECOVERY_ERROR: {e}"))?;
    let meta: WebDavRecoveryPointMeta =
        serde_json::from_str(&meta_raw).map_err(|e| format!("WEBDAV_RECOVERY_ERROR: {e}"))?;

    let snap_raw =
        fs::read_to_string(&snap_path).map_err(|e| format!("WEBDAV_RECOVERY_ERROR: {e}"))?;
    let actual_sha = sha256_hex(snap_raw.as_bytes());
    if actual_sha != meta.sha256 {
        return Err(
            "WEBDAV_RECOVERY_CORRUPTED: Recovery point SHA-256 verification failed".into(),
        );
    }
    let payload: Value = serde_json::from_str(&snap_raw)
        .map_err(|e| format!("WEBDAV_RECOVERY_CORRUPTED: Invalid snapshot JSON: {e}"))?;

    Ok(WebDavRestoreRecoveryPointResult { meta, payload })
}

fn prune_old_recovery_points(root: &Path) {
    let dir = recovery_root(root);
    let Ok(entries) = fs::read_dir(&dir) else {
        return;
    };
    let mut items: Vec<(String, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let meta_path = entry.path().join("meta.json");
        if let Ok(raw) = fs::read_to_string(&meta_path) {
            if let Ok(meta) = serde_json::from_str::<WebDavRecoveryPointMeta>(&raw) {
                items.push((meta.created_at, entry.path()));
            }
        }
    }
    items.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, path) in items.into_iter().skip(MAX_RECOVERY_POINTS) {
        let _ = fs::remove_dir_all(path);
    }
}

// ---------- Unbind & Explicit Remote Cleanup ----------

pub async fn execute_unbind(
    root: &Path,
    input: WebDavUnbindInput,
) -> Result<WebDavUnbindResult, String> {
    let cfg = {
        let _guard = config_lock().lock().unwrap_or_else(|e| e.into_inner());
        load_persisted_config(root)?
    };

    let mut remote_cleared = false;
    if input.clear_remote {
        let bound_space = cfg.space_id.as_deref().ok_or_else(|| {
            "WEBDAV_UNBIND_ERROR: Cannot clear remote data when no spaceId is bound".to_string()
        })?;
        let confirmed = input.confirm_space_id.as_deref().map(str::trim);
        if confirmed != Some(bound_space) {
            return Err(
                "WEBDAV_UNBIND_CONFIRMATION_REQUIRED: Explicit confirmSpaceId matching the current spaceId is required to clear remote data"
                    .into(),
            );
        }
        let (_, client) = build_client_from_config(root, None, None, None, None)?;
        let space_path = format!("FGAA/v1/{bound_space}");
        // Delete manifest first, then collection recursively
        let _ = client.delete(&manifest_rel_path(bound_space), false).await;
        client.delete(&space_path, true).await?;
        remote_cleared = true;
    }

    // Clear local sync config & secrets ONLY (preserve all local user data & recovery points)
    {
        let _guard = config_lock().lock().unwrap_or_else(|e| e.into_inner());
        let mut reset = WebDavPersistedConfig::default();
        reset.device_id = cfg.device_id;
        save_persisted_config(root, &reset)?;
        clear_all_secrets(root, DEFAULT_SECRET_SLOT)?;
    }

    Ok(WebDavUnbindResult {
        unbound: true,
        remote_cleared,
        error: None,
    })
}

// ---------- One-Way Versioned Backup Snapshots (Degraded Mode / Manual Import) ----------

pub async fn execute_upload_backup_snapshot(
    root: &Path,
    input: WebDavUploadBackupSnapshotInput,
) -> Result<WebDavBackupSnapshotResult, String> {
    let (_cfg, client) = build_client_from_config(root, None, None, None, None)?;
    let now = chrono::Utc::now();
    let snapshot_id = format!(
        "bak_{}_{}",
        now.format("%Y%m%dT%H%M%SZ"),
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    );
    let created_at = now.to_rfc3339();

    let doc = if input.encrypt {
        let secret = read_secret(root, SecretKind::UnlockPassphrase, DEFAULT_SECRET_SLOT)?
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| {
                "WEBDAV_UNLOCK_REQUIRED: Client unlock passphrase is required for encrypted backup"
                    .to_string()
            })?;
        let z = ZeroizingSecret::new(secret);
        let aad = format!("backup:{snapshot_id}");
        let envelope = encrypt_json_envelope(&input.payload, z.as_str(), &aad)?;
        RemoteBackupSnapshotDocument {
            schema_version: WEBDAV_SCHEMA_VERSION,
            snapshot_id: snapshot_id.clone(),
            created_at: created_at.clone(),
            label: input.label,
            encrypted: true,
            payload: None,
            envelope: Some(envelope),
        }
    } else {
        RemoteBackupSnapshotDocument {
            schema_version: WEBDAV_SCHEMA_VERSION,
            snapshot_id: snapshot_id.clone(),
            created_at: created_at.clone(),
            label: input.label,
            encrypted: false,
            payload: Some(input.payload),
            envelope: None,
        }
    };

    let wire_bytes =
        serde_json::to_vec(&doc).map_err(|e| format!("WEBDAV_SERIALIZE_ERROR: {e}"))?;
    let wire_sha = sha256_hex(&wire_bytes);
    let size_bytes = wire_bytes.len() as u64;

    client
        .ensure_collection_chain(&format!("FGAA/v1/backups/{snapshot_id}"))
        .await?;
    let rel = backup_rel_path(&snapshot_id);
    // Unconditional write to a brand-new immutable snapshot path (works without If-Match/ETag!)
    client
        .put(&rel, wire_bytes, "application/json", PutCondition::Unconditional)
        .await?;

    // Verify readback digest
    let verify = client.get(&rel).await?;
    if !verify.found || sha256_hex(&verify.body) != wire_sha {
        return Err("WEBDAV_UPLOAD_VERIFY_FAILED: Backup snapshot digest mismatch".into());
    }

    Ok(WebDavBackupSnapshotResult {
        snapshot_id,
        remote_path: rel,
        created_at,
        size_bytes,
        sha256: wire_sha,
        encrypted: input.encrypt,
    })
}

pub async fn execute_list_backup_snapshots(
    root: &Path,
) -> Result<Vec<WebDavBackupSnapshotMeta>, String> {
    let (_cfg, client) = build_client_from_config(root, None, None, None, None)?;
    let Some(entries) = client.propfind("FGAA/v1/backups", "1").await? else {
        return Ok(Vec::new());
    };
    let mut snapshots = Vec::new();
    for entry in entries {
        if !entry.is_collection {
            continue;
        }
        let name = entry.name.trim_matches('/');
        if name.is_empty() || name.eq_ignore_ascii_case("backups") || name.starts_with('.') {
            continue;
        }
        if validate_stable_id("snapshotId", name).is_err() {
            continue;
        }
        let rel = backup_rel_path(name);
        if let Ok(res) = client.get(&rel).await {
            if res.found {
                if let Ok(doc) = serde_json::from_slice::<RemoteBackupSnapshotDocument>(&res.body) {
                    snapshots.push(WebDavBackupSnapshotMeta {
                        snapshot_id: doc.snapshot_id,
                        remote_path: rel,
                        created_at: doc.created_at,
                        label: doc.label,
                        size_bytes: res.body.len() as u64,
                        encrypted: doc.encrypted,
                        schema_version: doc.schema_version,
                    });
                }
            }
        }
    }
    snapshots.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    Ok(snapshots)
}

pub async fn execute_download_backup_snapshot(
    root: &Path,
    snapshot_id: &str,
) -> Result<WebDavDownloadedBackupSnapshot, String> {
    let safe_id = validate_stable_id("snapshotId", snapshot_id)?;
    let (_cfg, client) = build_client_from_config(root, None, None, None, None)?;
    let rel = backup_rel_path(&safe_id);
    let get_res = client.get(&rel).await?;
    if !get_res.found {
        return Err(format!("WEBDAV_BACKUP_NOT_FOUND: Snapshot {safe_id} not found"));
    }
    let wire_sha = sha256_hex(&get_res.body);
    let doc: RemoteBackupSnapshotDocument = serde_json::from_slice(&get_res.body)
        .map_err(|e| format!("WEBDAV_INTEGRITY_ERROR: Malformed backup snapshot JSON: {e}"))?;
    if doc.schema_version != WEBDAV_SCHEMA_VERSION {
        return Err(format!(
            "WEBDAV_UNSUPPORTED_SCHEMA_VERSION: Backup snapshot schemaVersion {} > supported {WEBDAV_SCHEMA_VERSION}",
            doc.schema_version
        ));
    }
    let payload = if doc.encrypted {
        let secret = read_secret(root, SecretKind::UnlockPassphrase, DEFAULT_SECRET_SLOT)?
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| {
                "WEBDAV_UNLOCK_REQUIRED: Client unlock passphrase is required to decrypt backup snapshot"
                    .to_string()
            })?;
        let z = ZeroizingSecret::new(secret);
        let envelope = doc.envelope.as_ref().ok_or_else(|| {
            "WEBDAV_INTEGRITY_ERROR: Encrypted backup snapshot missing envelope".to_string()
        })?;
        let aad = format!("backup:{safe_id}");
        decrypt_json_envelope(envelope, z.as_str(), &aad)?
    } else {
        doc.payload.ok_or_else(|| {
            "WEBDAV_INTEGRITY_ERROR: Plaintext backup snapshot missing payload".to_string()
        })?
    };

    Ok(WebDavDownloadedBackupSnapshot {
        snapshot_id: doc.snapshot_id,
        created_at: doc.created_at,
        label: doc.label,
        encrypted: doc.encrypted,
        sha256: wire_sha,
        payload,
    })
}
