//! Authoritative Navigation Pack Catalog & Immutable Lifecycle Manager (§3.2, §4.7, §6.2-6.3).
//!
//! Guarantees:
//! - Packs install into immutable content-addressed `packs/<packId>/<sha256>/` directories.
//! - Every mutation produces a new immutable `catalog/rev-<n>.json` and atomically swaps
//!   `catalog/active-catalog.json`, leaving any active leased runs completely unaffected.
//! - Multi-source conflict pinning (`user_pinned > official > community`) is persisted in
//!   `active-catalog.json.userPinnedSources` and never silently overwritten on pack updates.
//! - Rollback re-verifies SHA-256 and PNG integrity of all packs in `previousRev` before switching.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use super::kotlin_bridge::{
    is_engine_unavailable_error, HostKotlinNavBackend, NavRpcBackend, ValidatePackItemResult,
};
use super::leases::{active_lease_summaries, gc_unleased};
use super::staging::{
    sha256_hex, stage_nav_pack_bytes, stage_nav_pack_file, verify_installed_pack_dir, StagedNavPack,
};
use super::{
    atomic_write_json, catalog_dir, emit_navigation_catalog_updated, is_valid_pack_id,
    is_valid_quest_key, is_valid_sha256_hex, now_epoch_ms, ota_dir, packs_dir, staging_root_dir,
    ActiveCatalogPointer, CatalogPackSummary, InstalledPackRecord, NavPackInstallResult,
    NavPackPreviewResult, NavValidationIssue, NavigationCatalogSnapshot, PackOriginRecord,
    PackRegistryDocument, HOST_NAV_PACK_CAPABILITY_VERSION,
};

static CATALOG_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn catalog_lock() -> &'static Mutex<()> {
    CATALOG_LOCK.get_or_init(|| Mutex::new(()))
}

fn pointer_path(nav_root: &Path) -> PathBuf {
    catalog_dir(nav_root).join("active-catalog.json")
}

fn registry_path(nav_root: &Path) -> PathBuf {
    catalog_dir(nav_root).join("registry.json")
}

fn rev_file_path(nav_root: &Path, rev: u64) -> PathBuf {
    catalog_dir(nav_root).join(format!("rev-{rev}.json"))
}

pub fn load_pointer(nav_root: &Path) -> ActiveCatalogPointer {
    fs::read_to_string(pointer_path(nav_root))
        .ok()
        .and_then(|s| serde_json::from_str::<ActiveCatalogPointer>(&s).ok())
        .unwrap_or_default()
}

pub fn load_registry(nav_root: &Path) -> PackRegistryDocument {
    fs::read_to_string(registry_path(nav_root))
        .ok()
        .and_then(|s| serde_json::from_str::<PackRegistryDocument>(&s).ok())
        .unwrap_or_default()
}

fn resolve_active_ota(nav_root: &Path) -> (Option<PathBuf>, Option<String>) {
    let ota_root = ota_dir(nav_root);
    let status = crate::navigation_ota::navigation_ota_status_in_dir(&ota_root);
    let dir = status
        .active_root
        .map(PathBuf::from)
        .filter(|p| p.is_dir());
    (dir, status.active_version)
}

/// Reads the currently active `NavigationCatalogSnapshot` directly from disk if present,
/// enriching `activeLeases` with live disk leases.
pub fn read_active_catalog_from_disk(nav_root: &Path) -> Option<NavigationCatalogSnapshot> {
    let ptr = load_pointer(nav_root);
    if ptr.active_rev == 0 {
        return None;
    }
    let raw = fs::read_to_string(rev_file_path(nav_root, ptr.active_rev)).ok()?;
    let mut snap = serde_json::from_str::<NavigationCatalogSnapshot>(&raw).ok()?;
    snap.active_leases = active_lease_summaries(nav_root);
    snap.previous_catalog_rev = ptr.previous_rev;
    snap.can_rollback = ptr
        .previous_rev
        .is_some_and(|prev| prev > 0 && rev_file_path(nav_root, prev).is_file());
    Some(snap)
}

/// Returns the current `NavigationCatalogSnapshot`, building revision 1 via Kotlin if none exists yet.
pub fn get_or_init_catalog(
    nav_root: &Path,
    backend: &dyn NavRpcBackend,
) -> Result<NavigationCatalogSnapshot, String> {
    let _guard = catalog_lock().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(existing) = read_active_catalog_from_disk(nav_root) {
        return Ok(existing);
    }
    let reg = load_registry(nav_root);
    let ptr = load_pointer(nav_root);
    match rebuild_and_commit_locked(nav_root, backend, &reg, &ptr, None, false) {
        Ok(snap) => Ok(snap),
        Err(err) if is_engine_unavailable_error(&err) && reg.packs.is_empty() => {
            let (_, ota_ver) = resolve_active_ota(nav_root);
            let mut empty = NavigationCatalogSnapshot::empty(ota_ver);
            empty.active_leases = active_lease_summaries(nav_root);
            Ok(empty)
        }
        Err(err) => Err(err),
    }
}

/// List all installed pack summaries from the active catalog.
pub fn list_installed_packs(
    nav_root: &Path,
    backend: &dyn NavRpcBackend,
) -> Result<Vec<CatalogPackSummary>, String> {
    let snap = get_or_init_catalog(nav_root, backend)?;
    Ok(snap.packs)
}

/// Preview a `.fgaanav` file from disk without mutating `packs/` or `catalog/`.
pub fn preview_pack_file(
    nav_root: &Path,
    backend: &dyn NavRpcBackend,
    file_path: &Path,
) -> Result<NavPackPreviewResult, String> {
    let raw_bytes = match fs::read(file_path) {
        Ok(b) => b,
        Err(e) => {
            return Ok(rejected_preview(
                "",
                0,
                vec![NavValidationIssue {
                    code: "file_unreadable".into(),
                    path: Some(file_path.to_string_lossy().to_string()),
                    message: format!("Cannot read .fgaanav file: {e}"),
                }],
            ));
        }
    };
    preview_pack_bytes(nav_root, backend, &raw_bytes)
}

/// Preview raw `.fgaanav` ZIP bytes in staging + Kotlin `validateNavPacks` (never writes to `packs/`).
pub fn preview_pack_bytes(
    nav_root: &Path,
    backend: &dyn NavRpcBackend,
    archive_bytes: &[u8],
) -> Result<NavPackPreviewResult, String> {
    let sha = sha256_hex(archive_bytes);
    let byte_len = archive_bytes.len() as u64;
    let staging_parent = staging_root_dir(nav_root);

    let staged = match stage_nav_pack_bytes(archive_bytes, Some(&staging_parent)) {
        Ok(s) => s,
        Err(errors) => return Ok(rejected_preview(&sha, byte_len, errors)),
    };

    let kotlin_res = HostKotlinNavBackend::invoke_validate_nav_packs(
        backend,
        &[staged.dir_path().to_path_buf()],
        Some(now_epoch_ms()),
    )?;
    let Some(item) = kotlin_res.results.into_iter().next() else {
        return Ok(rejected_preview(
            &sha,
            byte_len,
            vec![NavValidationIssue {
                code: "validator_empty_result".into(),
                path: None,
                message: "Kotlin validator returned no result for staged pack".into(),
            }],
        ));
    };

    Ok(build_preview_from_staged(&staged, item))
}

fn build_preview_from_staged(
    staged: &StagedNavPack,
    item: ValidatePackItemResult,
) -> NavPackPreviewResult {
    let compatible =
        item.compatible && staged.min_host_capability_version <= HOST_NAV_PACK_CAPABILITY_VERSION;
    let mut status_by_quest = BTreeMap::new();
    let now_ms = now_epoch_ms();
    let expired = is_event_window_expired(staged.event_window.as_ref(), now_ms);

    for qk in &item.quest_keys {
        let starts = item
            .verified_starts_by_quest
            .get(qk)
            .cloned()
            .unwrap_or_default();
        let st = if !compatible {
            "incompatible"
        } else if expired {
            "expired"
        } else if starts.iter().any(|s| s == "terminal") {
            "ready_to_locate"
        } else if !starts.is_empty() {
            "partial_start_only"
        } else {
            "candidate_only"
        };
        status_by_quest.insert(qk.clone(), st.to_string());
    }

    NavPackPreviewResult {
        valid: item.valid && compatible,
        compatible,
        installable: item.valid && item.installable && compatible,
        pack_id: Some(item.pack_id.unwrap_or_else(|| staged.pack_id.clone())),
        pack_version: Some(
            item.pack_version
                .unwrap_or_else(|| staged.pack_version.clone()),
        ),
        display_name: Some(staged.display_name.clone()),
        sha256: staged.sha256.clone(),
        byte_length: staged.byte_length,
        region: Some(staged.region.clone()),
        scope_kind: Some(staged.scope_kind.clone()),
        quest_keys: item.quest_keys,
        status_by_quest,
        verified_starts_by_quest: item.verified_starts_by_quest,
        verification_tier: item.verification_tier,
        event_window: staged.event_window.clone(),
        case_summary: Some(item.case_summary),
        errors: item.errors,
        warnings: item.warnings,
        webdav_synced: false,
    }
}

fn rejected_preview(
    sha256: &str,
    byte_length: u64,
    errors: Vec<NavValidationIssue>,
) -> NavPackPreviewResult {
    NavPackPreviewResult {
        valid: false,
        compatible: false,
        installable: false,
        pack_id: None,
        pack_version: None,
        display_name: None,
        sha256: sha256.to_string(),
        byte_length,
        region: None,
        scope_kind: None,
        quest_keys: Vec::new(),
        status_by_quest: BTreeMap::new(),
        verified_starts_by_quest: BTreeMap::new(),
        verification_tier: "unverified".to_string(),
        event_window: None,
        case_summary: None,
        errors,
        warnings: Vec::new(),
        webdav_synced: false,
    }
}

fn is_event_window_expired(event_window: Option<&serde_json::Value>, now_ms: i64) -> bool {
    let Some(ew) = event_window.and_then(|v| v.as_object()) else {
        return false;
    };
    ew.get("openUntilEpochMs")
        .and_then(|v| v.as_i64())
        .is_some_and(|until| now_ms > until)
}

/// Install a `.fgaanav` file from disk through staging + Kotlin validation + immutable atomic catalog swap.
pub fn install_pack_file(
    nav_root: &Path,
    backend: &dyn NavRpcBackend,
    file_path: &Path,
    origin: PackOriginRecord,
    source_tier: &str,
    enable_after_install: bool,
    app: Option<&tauri::AppHandle>,
) -> Result<NavPackInstallResult, String> {
    let staging_parent = staging_root_dir(nav_root);
    let staged = match stage_nav_pack_file(file_path, Some(&staging_parent)) {
        Ok(s) => s,
        Err(errors) => {
            let reason = errors
                .first()
                .map(|e| e.code.clone())
                .unwrap_or_else(|| "staging_rejected".into());
            let message = errors
                .first()
                .map(|e| e.message.clone())
                .unwrap_or_else(|| "Pack failed container security validation".into());
            return Ok(NavPackInstallResult {
                status: "rejected".into(),
                pack_id: None,
                pack_version: None,
                sha256: None,
                reason: Some(reason),
                message,
                errors,
                catalog: None,
            });
        }
    };
    install_staged_pack(
        nav_root,
        backend,
        staged,
        origin,
        source_tier,
        enable_after_install,
        app,
    )
}

/// Install raw `.fgaanav` bytes (shared by local import, UGC Discussions, and UGC GitHub Collections).
pub fn install_pack_bytes(
    nav_root: &Path,
    backend: &dyn NavRpcBackend,
    archive_bytes: &[u8],
    origin: PackOriginRecord,
    source_tier: &str,
    enable_after_install: bool,
    app: Option<&tauri::AppHandle>,
) -> Result<NavPackInstallResult, String> {
    let staging_parent = staging_root_dir(nav_root);
    let staged = match stage_nav_pack_bytes(archive_bytes, Some(&staging_parent)) {
        Ok(s) => s,
        Err(errors) => {
            let reason = errors
                .first()
                .map(|e| e.code.clone())
                .unwrap_or_else(|| "staging_rejected".into());
            let message = errors
                .first()
                .map(|e| e.message.clone())
                .unwrap_or_else(|| "Pack failed container security validation".into());
            return Ok(NavPackInstallResult {
                status: "rejected".into(),
                pack_id: None,
                pack_version: None,
                sha256: Some(sha256_hex(archive_bytes)),
                reason: Some(reason),
                message,
                errors,
                catalog: None,
            });
        }
    };
    install_staged_pack(
        nav_root,
        backend,
        staged,
        origin,
        source_tier,
        enable_after_install,
        app,
    )
}

fn install_staged_pack(
    nav_root: &Path,
    backend: &dyn NavRpcBackend,
    staged: StagedNavPack,
    origin: PackOriginRecord,
    source_tier: &str,
    enable_after_install: bool,
    app: Option<&tauri::AppHandle>,
) -> Result<NavPackInstallResult, String> {
    // 1. Run Kotlin semantic, reference, reachability & positive/negative case validation.
    let val_resp = HostKotlinNavBackend::invoke_validate_nav_packs(
        backend,
        &[staged.dir_path().to_path_buf()],
        Some(now_epoch_ms()),
    )?;
    let Some(val_item) = val_resp.results.into_iter().next() else {
        return Ok(NavPackInstallResult {
            status: "rejected".into(),
            pack_id: Some(staged.pack_id),
            pack_version: Some(staged.pack_version),
            sha256: Some(staged.sha256),
            reason: Some("validator_empty_result".into()),
            message: "Kotlin validator returned no result".into(),
            errors: vec![],
            catalog: None,
        });
    };

    let compatible =
        val_item.compatible && staged.min_host_capability_version <= HOST_NAV_PACK_CAPABILITY_VERSION;
    if !val_item.valid || !val_item.installable || !compatible {
        let mut errors = val_item.errors;
        if !compatible {
            errors.push(NavValidationIssue {
                code: "incompatible_host_capability".into(),
                path: Some("nav-pack.json".into()),
                message: format!(
                    "Pack requires host capability version {} > supported {}",
                    staged.min_host_capability_version, HOST_NAV_PACK_CAPABILITY_VERSION
                ),
            });
        } else if !val_item.installable && errors.is_empty() {
            errors.push(NavValidationIssue {
                code: "pack_not_installable".into(),
                path: None,
                message: "Pack has no verified installable targets".into(),
            });
        }
        let reason = errors
            .first()
            .map(|e| e.code.clone())
            .unwrap_or_else(|| "validation_failed".into());
        let message = errors
            .first()
            .map(|e| e.message.clone())
            .unwrap_or_else(|| "Pack failed Kotlin validation".into());
        return Ok(NavPackInstallResult {
            status: "rejected".into(),
            pack_id: Some(staged.pack_id),
            pack_version: Some(staged.pack_version),
            sha256: Some(staged.sha256),
            reason: Some(reason),
            message,
            errors,
            catalog: None,
        });
    }

    // 2. Acquire catalog lock, place into immutable `packs/<packId>/<sha256>/`, update registry & catalog.
    let _guard = catalog_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut registry = load_registry(nav_root);
    let ptr = load_pointer(nav_root);

    let rel_pack_dir = format!("packs/{}/{}", staged.pack_id, staged.sha256);
    let target_dir = packs_dir(nav_root).join(&staged.pack_id).join(&staged.sha256);

    // Check if exact (packId, sha256) is already installed and intact on disk.
    let already_exists = registry
        .packs
        .iter()
        .any(|p| p.pack_id == staged.pack_id && p.sha256 == staged.sha256)
        && target_dir.is_dir()
        && verify_installed_pack_dir(&target_dir).is_ok();

    if already_exists {
        // Ensure enabled state matches request if caller asked to enable.
        let mut changed = false;
        for p in &mut registry.packs {
            if p.pack_id == staged.pack_id && p.sha256 == staged.sha256 {
                if enable_after_install && !p.enabled {
                    p.enabled = true;
                    changed = true;
                }
            }
        }
        let catalog = if changed {
            rebuild_and_commit_locked(nav_root, backend, &registry, &ptr, app, true)?
        } else {
            match read_active_catalog_from_disk(nav_root) {
                Some(snap) => snap,
                None => rebuild_and_commit_locked(nav_root, backend, &registry, &ptr, app, false)?,
            }
        };
        return Ok(NavPackInstallResult {
            status: "already_installed".into(),
            pack_id: Some(staged.pack_id),
            pack_version: Some(staged.pack_version),
            sha256: Some(staged.sha256),
            reason: None,
            message: "Identical navigation pack revision is already installed".into(),
            errors: vec![],
            catalog: Some(catalog),
        });
    }

    // Immutable placement: never overwrite an existing valid content-addressed directory!
    if !target_dir.exists() {
        if let Some(parent) = target_dir.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed creating pack directory parent: {e}"))?;
        }
        // Move staged temp_dir atomically if on same filesystem, or copy into sibling temp and rename.
        let staged_path = staged.temp_dir.keep();
        if let Err(_rename_err) = fs::rename(&staged_path, &target_dir) {
            let sibling_tmp = target_dir
                .parent()
                .unwrap()
                .join(format!(".{}.tmp.{}", staged.sha256, uuid::Uuid::new_v4()));
            let copy_res = copy_tree_all(&staged_path, &sibling_tmp)
                .and_then(|_| {
                    fs::rename(&sibling_tmp, &target_dir)
                        .map_err(|e| format!("Failed finalizing pack dir rename: {e}"))
                });
            let _ = fs::remove_dir_all(&staged_path);
            if let Err(err) = copy_res {
                let _ = fs::remove_dir_all(&sibling_tmp);
                return Err(err);
            }
        }
    }

    // Disable older revisions of the SAME packId in registry (they stay on disk if leased, or are GC'd after rev swap).
    // Note: active/previous rev snapshots keep references to old revisions for instant rollback.
    registry
        .packs
        .retain(|p| !(p.pack_id == staged.pack_id && p.sha256 == staged.sha256));
    if enable_after_install {
        for p in &mut registry.packs {
            if p.pack_id == staged.pack_id {
                p.enabled = false;
            }
        }
    }
    registry.packs.push(InstalledPackRecord {
        pack_id: staged.pack_id.clone(),
        pack_version: staged.pack_version.clone(),
        sha256: staged.sha256.clone(),
        pack_dir: rel_pack_dir,
        source_tier: if source_tier == "official" {
            "official".to_string()
        } else {
            "community".to_string()
        },
        enabled: enable_after_install,
        installed_at_epoch_ms: now_epoch_ms(),
        origin,
    });

    let catalog = rebuild_and_commit_locked(nav_root, backend, &registry, &ptr, app, true)?;
    Ok(NavPackInstallResult {
        status: "installed".into(),
        pack_id: Some(staged.pack_id.clone()),
        pack_version: Some(staged.pack_version.clone()),
        sha256: Some(staged.sha256.clone()),
        reason: None,
        message: format!(
            "Installed and verified navigation pack {} ({})",
            staged.pack_id, staged.pack_version
        ),
        errors: vec![],
        catalog: Some(catalog),
    })
}

/// Enable or disable an installed pack revision and atomically publish a new catalog rev.
pub fn set_pack_enabled(
    nav_root: &Path,
    backend: &dyn NavRpcBackend,
    pack_id: &str,
    sha256: &str,
    enabled: bool,
    app: Option<&tauri::AppHandle>,
) -> Result<NavigationCatalogSnapshot, String> {
    if !is_valid_pack_id(pack_id) || !is_valid_sha256_hex(sha256) {
        return Err("Invalid packId or sha256".into());
    }
    let _guard = catalog_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut registry = load_registry(nav_root);
    let ptr = load_pointer(nav_root);
    let mut found = false;
    for p in &mut registry.packs {
        if p.pack_id == pack_id && p.sha256 == sha256 {
            p.enabled = enabled;
            found = true;
        } else if enabled && p.pack_id == pack_id {
            // Keep only one revision of the same packId enabled at a time.
            p.enabled = false;
        }
    }
    if !found {
        return Err(format!(
            "Navigation pack not found: {pack_id} ({sha256})"
        ));
    }
    rebuild_and_commit_locked(nav_root, backend, &registry, &ptr, app, true)
}

/// Remove a pack revision from the registry and atomically publish a new catalog rev.
/// Unleased pack directories are immediately reclaimed by GC; leased ones stay intact until run finish.
pub fn remove_pack(
    nav_root: &Path,
    backend: &dyn NavRpcBackend,
    pack_id: &str,
    sha256: &str,
    app: Option<&tauri::AppHandle>,
) -> Result<NavigationCatalogSnapshot, String> {
    if !is_valid_pack_id(pack_id) || !is_valid_sha256_hex(sha256) {
        return Err("Invalid packId or sha256".into());
    }
    let _guard = catalog_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut registry = load_registry(nav_root);
    let mut ptr = load_pointer(nav_root);
    let before = registry.packs.len();
    registry
        .packs
        .retain(|p| !(p.pack_id == pack_id && p.sha256 == sha256));
    if registry.packs.len() == before {
        return Err(format!(
            "Navigation pack not found: {pack_id} ({sha256})"
        ));
    }
    let still_has_pack_id = registry.packs.iter().any(|p| p.pack_id == pack_id);
    if !still_has_pack_id {
        ptr.user_pinned_sources.retain(|_, pinned_id| pinned_id != pack_id);
    }
    rebuild_and_commit_locked(nav_root, backend, &registry, &ptr, app, true)
}

/// Pin or clear the user-selected source `packId` for an exact `questKey` (`user_pinned` tier).
pub fn select_source_for_quest(
    nav_root: &Path,
    backend: &dyn NavRpcBackend,
    quest_key: &str,
    pack_id: Option<&str>,
    app: Option<&tauri::AppHandle>,
) -> Result<NavigationCatalogSnapshot, String> {
    if !is_valid_quest_key(quest_key) {
        return Err(format!(
            "Invalid questKey '{quest_key}' (expected REGION/questId/phase)"
        ));
    }
    let _guard = catalog_lock().lock().unwrap_or_else(|e| e.into_inner());
    let registry = load_registry(nav_root);
    let mut ptr = load_pointer(nav_root);
    match pack_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(pid) => {
            if pid != "official" && !is_valid_pack_id(pid) {
                return Err(format!("Invalid packId '{pid}'"));
            }
            ptr.user_pinned_sources
                .insert(quest_key.to_string(), pid.to_string());
        }
        None => {
            ptr.user_pinned_sources.remove(quest_key);
        }
    }
    rebuild_and_commit_locked(nav_root, backend, &registry, &ptr, app, true)
}

/// Atomically rolls back `active-catalog.json` to `previousRev` after re-verifying SHA-256 & PNGs
/// of every enabled pack referenced by `previousRev`. Active leased tasks remain untouched.
pub fn rollback_catalog(
    nav_root: &Path,
    app: Option<&tauri::AppHandle>,
) -> Result<NavigationCatalogSnapshot, String> {
    let _guard = catalog_lock().lock().unwrap_or_else(|e| e.into_inner());
    let ptr = load_pointer(nav_root);
    let Some(prev_rev) = ptr.previous_rev.filter(|&r| r > 0) else {
        return Err("no_previous_catalog_rev: No previous catalog revision available for rollback".into());
    };
    let prev_path = rev_file_path(nav_root, prev_rev);
    let raw = fs::read_to_string(&prev_path).map_err(|e| {
        format!("previous_catalog_missing: Previous catalog rev-{prev_rev}.json unreadable: {e}")
    })?;
    let mut prev_snap: NavigationCatalogSnapshot = serde_json::from_str(&raw).map_err(|e| {
        format!("previous_catalog_corrupt: Previous catalog rev-{prev_rev}.json invalid JSON: {e}")
    })?;

    // Re-verify integrity of every enabled pack in `previousRev` before switching pointer.
    for pack in &prev_snap.packs {
        if pack.enabled {
            let full_pack_dir = nav_root.join(&pack.pack_dir);
            if let Err(err) = verify_installed_pack_dir(&full_pack_dir) {
                let mut err_ptr = ptr;
                err_ptr.last_error = Some(err.clone());
                err_ptr.updated_at_epoch_ms = now_epoch_ms();
                let _ = atomic_write_json(&pointer_path(nav_root), &err_ptr);
                return Err(format!(
                    "previous_pack_corrupt: Pack {} failed verification during rollback: {err}",
                    pack.pack_id
                ));
            }
        }
    }

    // Reconstruct registry & userPinnedSources from verified `prev_snap`.
    let restored_registry = PackRegistryDocument {
        schema_version: 1,
        packs: prev_snap
            .packs
            .iter()
            .map(|p| InstalledPackRecord {
                pack_id: p.pack_id.clone(),
                pack_version: p.pack_version.clone(),
                sha256: p.sha256.clone(),
                pack_dir: p.pack_dir.clone(),
                source_tier: p.source_tier.clone(),
                enabled: p.enabled,
                installed_at_epoch_ms: p.installed_at_epoch_ms,
                origin: p.origin.clone(),
            })
            .collect(),
    };
    let mut restored_pins = BTreeMap::new();
    for entry in &prev_snap.entries {
        if entry.winning_source.priority_tier == "user_pinned" {
            restored_pins.insert(entry.quest_key.clone(), entry.winning_source.pack_id.clone());
        }
    }

    let next_ptr = ActiveCatalogPointer {
        schema_version: 1,
        active_rev: prev_rev,
        previous_rev: None,
        active_catalog_file: format!("rev-{prev_rev}.json"),
        previous_catalog_file: None,
        user_pinned_sources: restored_pins,
        updated_at_epoch_ms: now_epoch_ms(),
        last_error: None,
    };

    atomic_write_json(&registry_path(nav_root), &restored_registry)?;
    atomic_write_json(&pointer_path(nav_root), &next_ptr)?;
    let _ = gc_unleased(nav_root);

    prev_snap.active_leases = active_lease_summaries(nav_root);
    prev_snap.previous_catalog_rev = None;
    prev_snap.can_rollback = false;
    emit_navigation_catalog_updated(app, &prev_snap);
    Ok(prev_snap)
}

/// Rebuilds the unified catalog after official OTA install or rollback and notifies clients.
pub fn refresh_catalog_after_ota_change(
    nav_root: &Path,
    backend: &dyn NavRpcBackend,
    app: Option<&tauri::AppHandle>,
) -> Result<NavigationCatalogSnapshot, String> {
    let _guard = catalog_lock().lock().unwrap_or_else(|e| e.into_inner());
    let registry = load_registry(nav_root);
    let ptr = load_pointer(nav_root);
    rebuild_and_commit_locked(nav_root, backend, &registry, &ptr, app, true)
}

fn rebuild_and_commit_locked(
    nav_root: &Path,
    backend: &dyn NavRpcBackend,
    registry: &PackRegistryDocument,
    prev_ptr: &ActiveCatalogPointer,
    app: Option<&tauri::AppHandle>,
    record_previous_rev: bool,
) -> Result<NavigationCatalogSnapshot, String> {
    let next_rev = prev_ptr.active_rev.saturating_add(1);
    let previous_rev = if record_previous_rev && prev_ptr.active_rev > 0 {
        Some(prev_ptr.active_rev)
    } else {
        prev_ptr.previous_rev
    };
    let can_rollback = previous_rev
        .is_some_and(|r| r > 0 && rev_file_path(nav_root, r).is_file());
    let active_leases = active_lease_summaries(nav_root);
    let (ota_active_dir, ota_version) = resolve_active_ota(nav_root);

    let build_resp = HostKotlinNavBackend::invoke_build_nav_catalog(
        backend,
        nav_root,
        ota_active_dir.as_deref(),
        ota_version.as_deref(),
        &registry.packs,
        &prev_ptr.user_pinned_sources,
        next_rev,
        previous_rev,
        can_rollback,
        &active_leases,
        Some(now_epoch_ms()),
    )?;

    let mut snap = build_resp.catalog;
    snap.catalog_rev = next_rev;
    snap.previous_catalog_rev = previous_rev;
    snap.can_rollback = can_rollback;
    snap.active_leases = active_leases;
    if snap.ota_version.is_none() {
        snap.ota_version = ota_version;
    }

    // Atomic sequence: write immutable rev-<n>.json -> write registry.json -> atomic swap active-catalog.json.
    atomic_write_json(&rev_file_path(nav_root, next_rev), &snap)?;
    atomic_write_json(&registry_path(nav_root), registry)?;
    let next_ptr = ActiveCatalogPointer {
        schema_version: 1,
        active_rev: next_rev,
        previous_rev,
        active_catalog_file: format!("rev-{next_rev}.json"),
        previous_catalog_file: previous_rev.map(|r| format!("rev-{r}.json")),
        user_pinned_sources: prev_ptr.user_pinned_sources.clone(),
        updated_at_epoch_ms: now_epoch_ms(),
        last_error: None,
    };
    atomic_write_json(&pointer_path(nav_root), &next_ptr)?;

    let _ = gc_unleased(nav_root);
    emit_navigation_catalog_updated(app, &snap);
    Ok(snap)
}

fn copy_tree_all(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("Failed creating {}: {e}", dst.display()))?;
    for entry in fs::read_dir(src).map_err(|e| format!("Failed reading {}: {e}", src.display()))? {
        let entry = entry.map_err(|e| e.to_string())?;
        let ft = entry.file_type().map_err(|e| e.to_string())?;
        if ft.is_symlink() {
            continue;
        }
        let sp = entry.path();
        let dp = dst.join(entry.file_name());
        if ft.is_dir() {
            copy_tree_all(&sp, &dp)?;
        } else if ft.is_file() {
            fs::copy(&sp, &dp).map_err(|e| format!("Failed copying {}: {e}", sp.display()))?;
        }
    }
    Ok(())
}

#[cfg(test)]
pub mod test_backend {
    use super::*;
    use crate::navigation_packs::{
        CatalogConflictItem, CatalogCoverageSummary, CatalogTargetEntry, CatalogWinningSource,
        LeaseSummary, NavCaseSummary,
    };
    use serde_json::{json, Value};
    use std::collections::BTreeMap;

    /// Pure-Rust deterministic mock of Kotlin `NavigationRpcHandler` for unit/integration tests
    /// (also checks broken scene/template references in staged packs!).
    pub struct MockKotlinNavBackend;

    impl NavRpcBackend for MockKotlinNavBackend {
        fn invoke_raw(&self, operation: &str, payload: Value) -> Result<Value, String> {
            match operation {
                "validateNavPacks" => {
                    let dirs = payload["packDirs"]
                        .as_array()
                        .ok_or("Missing packDirs")?;
                    let mut results = Vec::new();
                    for dir_val in dirs {
                        let dir_str = dir_val.as_str().unwrap_or("");
                        let dir = Path::new(dir_str);
                        results.push(validate_pack_dir_mock(dir));
                    }
                    Ok(json!({ "results": results }))
                }
                "buildNavCatalog" => {
                    let nav_root = Path::new(payload["navigationRoot"].as_str().unwrap_or(""));
                    let rev = payload["catalogRev"].as_u64().unwrap_or(1);
                    let prev_rev = payload.get("previousCatalogRev").and_then(|v| v.as_u64());
                    let can_rollback = payload["canRollback"].as_bool().unwrap_or(false);
                    let ota_ver = payload.get("otaVersion").and_then(|v| v.as_str()).map(String::from);
                    let installed: Vec<InstalledPackRecord> =
                        serde_json::from_value(payload["installedPacks"].clone()).unwrap_or_default();
                    let pins: BTreeMap<String, String> =
                        serde_json::from_value(payload["userPinnedSources"].clone()).unwrap_or_default();
                    let leases: Vec<LeaseSummary> =
                        serde_json::from_value(payload["activeLeases"].clone()).unwrap_or_default();

                    let mut pack_summaries = Vec::new();
                    let mut candidates_by_quest: BTreeMap<String, Vec<(InstalledPackRecord, Value, Value)>> =
                        BTreeMap::new();

                    for rec in installed {
                        let full_dir = nav_root.join(&rec.pack_dir);
                        let manifest: Value = fs::read_to_string(full_dir.join("nav-pack.json"))
                            .ok()
                            .and_then(|s| serde_json::from_str(&s).ok())
                            .unwrap_or_default();
                        let targets = manifest
                            .pointer("/entries/targets")
                            .and_then(|v| v.as_array())
                            .cloned()
                            .unwrap_or_default();
                        let mut qks = Vec::new();
                        for t_rel in targets {
                            if let Some(rel) = t_rel.as_str() {
                                if let Ok(t_raw) = fs::read_to_string(full_dir.join(rel)) {
                                    if let Ok(t_val) = serde_json::from_str::<Value>(&t_raw) {
                                        if let Some(qk) = t_val["questKey"].as_str() {
                                            qks.push(qk.to_string());
                                            if rec.enabled {
                                                candidates_by_quest
                                                    .entry(qk.to_string())
                                                    .or_default()
                                                    .push((rec.clone(), manifest.clone(), t_val));
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        pack_summaries.push(CatalogPackSummary {
                            pack_id: rec.pack_id.clone(),
                            pack_version: rec.pack_version.clone(),
                            sha256: rec.sha256.clone(),
                            display_name: manifest["displayName"]
                                .as_str()
                                .unwrap_or(&rec.pack_id)
                                .to_string(),
                            region: manifest["region"].as_str().unwrap_or("cn").to_string(),
                            locale: manifest["locale"].as_str().map(String::from),
                            scope_kind: manifest["scopeKind"]
                                .as_str()
                                .unwrap_or("single_quest")
                                .to_string(),
                            source_tier: rec.source_tier.clone(),
                            origin: rec.origin.clone(),
                            enabled: rec.enabled,
                            compatible: true,
                            incompatibility_reason: None,
                            installed_at_epoch_ms: rec.installed_at_epoch_ms,
                            quest_keys: qks,
                            pack_dir: rec.pack_dir.clone(),
                            webdav_synced: false,
                        });
                    }

                    let mut entries = Vec::new();
                    let mut conflicts = Vec::new();
                    for (qk, mut cands) in candidates_by_quest {
                        let pinned_id = pins.get(&qk).map(String::as_str);
                        // Priority: user_pinned > official > community -> installed_at desc -> pack_id asc
                        cands.sort_by(|a, b| {
                            let rank = |r: &InstalledPackRecord| -> u8 {
                                if pinned_id == Some(r.pack_id.as_str()) {
                                    0
                                } else if r.source_tier == "official" {
                                    1
                                } else {
                                    2
                                }
                            };
                            rank(&a.0)
                                .cmp(&rank(&b.0))
                                .then_with(|| b.0.installed_at_epoch_ms.cmp(&a.0.installed_at_epoch_ms))
                                .then_with(|| a.0.pack_id.cmp(&b.0.pack_id))
                        });
                        let winner = &cands[0];
                        let has_conflict = cands.len() > 1;
                        let user_pinned = pinned_id == Some(winner.0.pack_id.as_str());
                        let alt_ids: Vec<String> = cands
                            .iter()
                            .skip(1)
                            .map(|c| c.0.pack_id.clone())
                            .collect();
                        if has_conflict {
                            conflicts.push(CatalogConflictItem {
                                quest_key: qk.clone(),
                                winning_pack_id: winner.0.pack_id.clone(),
                                candidate_pack_ids: cands.iter().map(|c| c.0.pack_id.clone()).collect(),
                                user_pinned_pack_id: if user_pinned {
                                    Some(winner.0.pack_id.clone())
                                } else {
                                    None
                                },
                                requires_user_choice: !user_pinned,
                            });
                        }
                        let t_val = &winner.2;
                        let verified_starts: Vec<String> = t_val["verifiedStarts"]
                            .as_array()
                            .map(|arr| {
                                arr.iter()
                                    .filter_map(|x| x.as_str().map(String::from))
                                    .collect()
                            })
                            .unwrap_or_default();
                        let status = if verified_starts.iter().any(|s| s == "terminal") {
                            "ready_to_locate"
                        } else if !verified_starts.is_empty() {
                            "partial_start_only"
                        } else {
                            "candidate_only"
                        };
                        let priority_tier = if user_pinned {
                            "user_pinned"
                        } else {
                            winner.0.source_tier.as_str()
                        };
                        entries.push(CatalogTargetEntry {
                            quest_key: qk.clone(),
                            region: t_val.pointer("/target/region").and_then(|v| v.as_str()).unwrap_or("cn").into(),
                            quest_id: t_val.pointer("/target/questId").and_then(|v| v.as_i64()).unwrap_or(0),
                            phase: t_val.pointer("/target/phase").and_then(|v| v.as_i64()).unwrap_or(1),
                            name: t_val.pointer("/row/titles/0").and_then(|v| v.as_str()).unwrap_or(&qk).into(),
                            chapter_or_event_id: t_val.pointer("/context/chapterOrEventId").and_then(|v| v.as_str()).map(String::from),
                            chapter_or_event_name: t_val.pointer("/context/chapterOrEventName").and_then(|v| v.as_str()).map(String::from),
                            category: t_val.get("category").and_then(|v| v.as_str()).map(String::from),
                            ap_cost: t_val.pointer("/row/baseAp").and_then(|v| v.as_i64()),
                            half_ap_allowed: t_val.pointer("/row/halfApAllowed").and_then(|v| v.as_bool()).unwrap_or(false),
                            runner_kind: "graph_v1".into(),
                            status: status.into(),
                            auto_nav_supported: !verified_starts.is_empty(),
                            verified_starts,
                            estimated_actions_by_start: Default::default(),
                            verification_tier: "rules_replayed".into(),
                            local_device_verified_at_epoch_ms: None,
                            winning_source: CatalogWinningSource {
                                priority_tier: priority_tier.into(),
                                pack_id: winner.0.pack_id.clone(),
                                pack_version: winner.0.pack_version.clone(),
                                pack_sha256: Some(winner.0.sha256.clone()),
                                pack_dir: Some(winner.0.pack_dir.clone()),
                            },
                            event_window: winner.1.get("eventWindow").filter(|v| !v.is_null()).cloned(),
                            has_conflict,
                            alternative_pack_ids: alt_ids,
                        });
                    }

                    let coverage = CatalogCoverageSummary {
                        total_entries: entries.len(),
                        ready_to_locate_count: entries.iter().filter(|e| e.status == "ready_to_locate").count(),
                        partial_start_only_count: entries.iter().filter(|e| e.status == "partial_start_only").count(),
                        local_device_verified_count: 0,
                        author_reported_device_count: 0,
                        rules_replayed_count: entries.len(),
                        expired_count: 0,
                        conflict_count: conflicts.len(),
                    };

                    let snap = NavigationCatalogSnapshot {
                        schema_version: 1,
                        catalog_rev: rev,
                        generated_at_epoch_ms: now_epoch_ms(),
                        host_capability_version: 1,
                        ota_version: ota_ver,
                        previous_catalog_rev: prev_rev,
                        can_rollback,
                        active_leases: leases,
                        packs: pack_summaries,
                        entries,
                        conflicts,
                        coverage_summary: coverage,
                    };
                    Ok(json!({
                        "catalog": snap,
                        "coverageReport": {},
                        "rejectedPacks": []
                    }))
                }
                "navAuthoringSeed" => Ok(json!({
                    "dataSource": "chaldea_local",
                    "dataVersion": "test-2026",
                    "candidates": [{
                        "questKey": "CN/93000002/3",
                        "region": "cn",
                        "questId": 93000002,
                        "phase": 3,
                        "warId": 100,
                        "chapterName": "特异点F 冬木",
                        "spotId": "spot-10002",
                        "spotName": "未确认坐标X-B",
                        "questTitle": "爆炸中心地",
                        "baseAp": 4,
                        "kind": "free",
                        "repeatPolicy": "repeatLast",
                        "alreadyCoveredInCatalog": false,
                        "conflicts": ["same_ap_with_CN/93000003/3"],
                        "notes": []
                    }]
                })),
                "navAuthoringCalibrate" => Ok(json!({
                    "draft": {
                        "navPack": { "schemaVersion": 1, "packId": "cn-fuyuki-xb", "packVersion": "1.0.0" },
                        "scenes": {},
                        "maps": {},
                        "targets": {},
                        "cases": { "schemaVersion": 1, "cases": [] },
                        "templates": []
                    },
                    "matchedEvidence": [],
                    "geometryFit": { "mode": "landmark_first", "anchorCount": 0 },
                    "gaps": [{
                        "code": "missing_terminal_entry",
                        "severity": "info",
                        "message": "请补充终端入口截图以支持从终端出发",
                        "suggestedAction": "capture_terminal"
                    }],
                    "privacyIssues": [],
                    "verifiedStarts": ["quest_list"]
                })),
                "navAuthoringReplay" => Ok(json!({
                    "passed": true,
                    "verifiedStarts": ["quest_list"],
                    "caseResults": [{
                        "caseId": "case-1",
                        "kind": "positive",
                        "startNode": "quest_list",
                        "passed": true,
                        "outcome": "complete",
                        "emittedActions": 1,
                        "steps": 1
                    }],
                    "uncoveredTransitions": [],
                    "zeroMistakeVerified": true
                })),
                "navAuthoringExport" => {
                    let out_path = Path::new(payload["outputZipPath"].as_str().unwrap_or(""));
                    let pack_id = payload["packId"].as_str().unwrap_or("cn-fuyuki-xb");
                    let pack_ver = payload["packVersion"].as_str().unwrap_or("1.0.0");
                    let bytes = crate::navigation_packs::staging::test_helpers::build_valid_fuyuki_xb_pack_bytes(pack_id, pack_ver);
                    if let Some(p) = out_path.parent() {
                        fs::create_dir_all(p).map_err(|e| e.to_string())?;
                    }
                    fs::write(out_path, &bytes).map_err(|e| e.to_string())?;
                    Ok(json!({
                        "ok": true,
                        "outputZipPath": out_path.to_string_lossy(),
                        "sha256": sha256_hex(&bytes),
                        "byteLength": bytes.len(),
                        "questKeys": ["CN/93000002/3"],
                        "verifiedStartsByQuest": { "CN/93000002/3": ["quest_list"] },
                        "includedFiles": ["nav-pack.json", "scenes/war-100.json", "targets/cn/93000002-3.json", "templates/marker.png", "checks/cases.json"],
                        "missingGapsByQuest": {},
                        "privacyCheckPassed": true,
                        "validationResult": validate_pack_dir_mock(out_path)
                    }))
                }
                other => Err(format!("Unsupported mock op: {other}")),
            }
        }
    }

    fn validate_pack_dir_mock(dir: &Path) -> Value {
        let manifest: Value = match fs::read_to_string(dir.join("nav-pack.json"))
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
        {
            Some(v) => v,
            None => {
                return json!({
                    "packDir": dir.to_string_lossy(),
                    "valid": false,
                    "compatible": false,
                    "installable": false,
                    "questKeys": [],
                    "verifiedStartsByQuest": {},
                    "verificationTier": "unverified",
                    "caseSummary": NavCaseSummary::default(),
                    "errors": [{ "code": "missing_manifest", "message": "Missing nav-pack.json" }],
                    "warnings": []
                });
            }
        };
        let mut errors: Vec<NavValidationIssue> = Vec::new();
        let mut scene_ids = std::collections::HashSet::new();
        if let Some(scenes) = manifest.pointer("/entries/scenes").and_then(|v| v.as_array()) {
            for s in scenes {
                if let Some(rel) = s.as_str() {
                    if let Ok(raw) = fs::read_to_string(dir.join(rel)) {
                        if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                            if let Some(id) = v["sceneId"].as_str() {
                                scene_ids.insert(id.to_string());
                            }
                        }
                    } else {
                        errors.push(NavValidationIssue {
                            code: "broken_scene_ref".into(),
                            path: Some(rel.to_string()),
                            message: format!("Scene file missing: {rel}"),
                        });
                    }
                }
            }
        }

        let mut quest_keys = Vec::new();
        let mut starts_by_quest: BTreeMap<String, Vec<String>> = BTreeMap::new();
        let mut installable = false;
        if let Some(targets) = manifest.pointer("/entries/targets").and_then(|v| v.as_array()) {
            for t in targets {
                if let Some(rel) = t.as_str() {
                    let Ok(raw) = fs::read_to_string(dir.join(rel)) else {
                        errors.push(NavValidationIssue {
                            code: "broken_target_ref".into(),
                            path: Some(rel.to_string()),
                            message: format!("Target file missing: {rel}"),
                        });
                        continue;
                    };
                    let Ok(v) = serde_json::from_str::<Value>(&raw) else {
                        continue;
                    };
                    if let Some(sr) = v["sceneRef"].as_str() {
                        if !scene_ids.contains(sr) {
                            errors.push(NavValidationIssue {
                                code: "broken_scene_ref".into(),
                                path: Some(rel.to_string()),
                                message: format!("Target references unknown sceneRef '{sr}'"),
                            });
                        }
                    }
                    if let Some(qk) = v["questKey"].as_str() {
                        quest_keys.push(qk.to_string());
                        let starts: Vec<String> = v["verifiedStarts"]
                            .as_array()
                            .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                            .unwrap_or_default();
                        if !starts.is_empty() && v["installable"].as_bool().unwrap_or(false) {
                            installable = true;
                        }
                        starts_by_quest.insert(qk.to_string(), starts);
                    }
                }
            }
        }

        let min_cap = manifest["minHostCapabilityVersion"].as_u64().unwrap_or(1);
        let compatible = min_cap <= u64::from(HOST_NAV_PACK_CAPABILITY_VERSION);
        let valid = errors.is_empty() && compatible && !quest_keys.is_empty();
        json!({
            "packDir": dir.to_string_lossy(),
            "valid": valid,
            "packId": manifest["packId"],
            "packVersion": manifest["packVersion"],
            "compatible": compatible,
            "installable": valid && installable,
            "questKeys": quest_keys,
            "verifiedStartsByQuest": starts_by_quest,
            "verificationTier": "rules_replayed",
            "caseSummary": { "total": 1, "passed": 1, "failed": 0, "positivePassed": 1, "negativePassed": 0 },
            "errors": errors,
            "warnings": []
        })
    }
}

#[cfg(test)]
mod tests {
    use super::test_backend::MockKotlinNavBackend;
    use super::*;
    use crate::navigation_packs::leases::{acquire_lease, release_lease};
    use crate::navigation_packs::staging::test_helpers::{
        build_valid_fuyuki_xb_pack_bytes, build_zip_from_entries,
    };

    fn local_origin(name: &str) -> PackOriginRecord {
        PackOriginRecord {
            kind: "local_file".into(),
            r#ref: name.into(),
            url: None,
            subscription_id: None,
        }
    }

    #[test]
    fn install_atomic_switch_broken_ref_rejection_conflict_selection_lease_and_rollback() {
        let tmp = tempfile::tempdir().unwrap();
        let nav_root = tmp.path().join("data").join("fgaa").join("navigation");
        let backend = MockKotlinNavBackend;

        // 1. Install pack A (cn-fuyuki-xb 1.0.0)
        let bytes_a = build_valid_fuyuki_xb_pack_bytes("cn-fuyuki-xb", "1.0.0");
        let res_a = install_pack_bytes(
            &nav_root,
            &backend,
            &bytes_a,
            local_origin("xb-a.fgaanav"),
            "community",
            true,
            None,
        )
        .unwrap();
        assert_eq!(res_a.status, "installed");
        let cat1 = res_a.catalog.unwrap();
        assert_eq!(cat1.catalog_rev, 1);
        assert_eq!(cat1.entries.len(), 1);
        assert_eq!(cat1.entries[0].quest_key, "CN/93000002/3");
        assert_eq!(cat1.entries[0].winning_source.pack_id, "cn-fuyuki-xb");
        let sha_a = res_a.sha256.unwrap();

        // 2. Acquire active disk lease on rev-1 (simulating in-flight task)
        let lease = acquire_lease(&nav_root, "task-midrun-1", None).unwrap();
        assert_eq!(lease.catalog_rev, 1);

        // 3. Reject a pack with broken sceneRef -> active rev MUST stay at 1 intact!
        let bad_target = serde_json::json!({
            "schemaVersion": 1,
            "questKey": "CN/93000002/3",
            "target": { "region": "cn", "questId": 93000002, "phase": 3 },
            "sceneRef": "missing-scene",
            "verifiedStarts": ["quest_list"],
            "installable": true
        })
        .to_string();
        let bad_manifest = serde_json::json!({
            "schemaVersion": 1,
            "packId": "cn-broken-ref",
            "packVersion": "1.0.0",
            "displayName": "Broken",
            "region": "cn",
            "scopeKind": "single_quest",
            "minHostCapabilityVersion": 1,
            "entries": { "scenes": [], "targets": ["targets/cn/93000002-3.json"] },
            "files": { "targets/cn/93000002-3.json": sha256_hex(bad_target.as_bytes()) }
        })
        .to_string();
        let bad_zip = build_zip_from_entries(&[
            ("nav-pack.json", bad_manifest.as_bytes(), None),
            ("targets/cn/93000002-3.json", bad_target.as_bytes(), None),
        ]);
        let bad_res = install_pack_bytes(
            &nav_root,
            &backend,
            &bad_zip,
            local_origin("broken.fgaanav"),
            "community",
            true,
            None,
        )
        .unwrap();
        assert_eq!(bad_res.status, "rejected");
        assert_eq!(bad_res.reason.as_deref(), Some("broken_scene_ref"));
        assert_eq!(read_active_catalog_from_disk(&nav_root).unwrap().catalog_rev, 1);

        // 4. Install second competing pack B for the same questKey -> conflict detected!
        let bytes_b = build_valid_fuyuki_xb_pack_bytes("cn-fuyuki-xb-alt", "1.0.0");
        let res_b = install_pack_bytes(
            &nav_root,
            &backend,
            &bytes_b,
            local_origin("xb-b.fgaanav"),
            "community",
            true,
            None,
        )
        .unwrap();
        assert_eq!(res_b.status, "installed");
        let cat2 = res_b.catalog.unwrap();
        assert_eq!(cat2.catalog_rev, 2);
        assert_eq!(cat2.conflicts.len(), 1);
        assert!(cat2.conflicts[0].requires_user_choice);

        // 5. User pins pack A explicitly -> priorityTier becomes user_pinned, requires_user_choice=false!
        let cat3 = select_source_for_quest(
            &nav_root,
            &backend,
            "CN/93000002/3",
            Some("cn-fuyuki-xb"),
            None,
        )
        .unwrap();
        assert_eq!(cat3.catalog_rev, 3);
        assert_eq!(cat3.entries[0].winning_source.priority_tier, "user_pinned");
        assert_eq!(cat3.entries[0].winning_source.pack_id, "cn-fuyuki-xb");
        assert!(!cat3.conflicts[0].requires_user_choice);

        // 6. Rollback from rev-3 to rev-2 succeeds after verifying pack SHA-256 on disk;
        //    meanwhile rev-1 and pack A remain protected by `task-midrun-1` lease!
        let cat_rb = rollback_catalog(&nav_root, None).unwrap();
        assert_eq!(cat_rb.catalog_rev, 2);
        assert!(catalog_dir(&nav_root).join("rev-1.json").is_file());
        assert!(packs_dir(&nav_root).join("cn-fuyuki-xb").join(&sha_a).is_dir());

        // 7. Disable pack A -> entry falls back to pack B; release lease and remove pack A -> GC cleans old pack A dir
        let sha_b = res_b.sha256.unwrap();
        let cat_dis = set_pack_enabled(&nav_root, &backend, "cn-fuyuki-xb", &sha_a, false, None).unwrap();
        assert_eq!(cat_dis.entries[0].winning_source.pack_id, "cn-fuyuki-xb-alt");
        assert!(release_lease(&nav_root, "task-midrun-1"));
        let cat_rm = remove_pack(&nav_root, &backend, "cn-fuyuki-xb", &sha_a, None).unwrap();
        assert_eq!(cat_rm.packs.len(), 1);
        assert_eq!(cat_rm.packs[0].sha256, sha_b);
    }

    #[test]
    fn rollback_refuses_tampered_previous_pack_and_preserves_active_catalog() {
        let tmp = tempfile::tempdir().unwrap();
        let nav_root = tmp.path().join("data").join("fgaa").join("navigation");
        let backend = MockKotlinNavBackend;

        let bytes_v1 = build_valid_fuyuki_xb_pack_bytes("cn-fuyuki-xb", "1.0.0");
        let res_v1 = install_pack_bytes(
            &nav_root,
            &backend,
            &bytes_v1,
            local_origin("xb-v1.fgaanav"),
            "community",
            true,
            None,
        )
        .unwrap();
        let sha_v1 = res_v1.sha256.unwrap();

        let bytes_v2 = build_valid_fuyuki_xb_pack_bytes("cn-fuyuki-xb", "1.1.0");
        let res_v2 = install_pack_bytes(
            &nav_root,
            &backend,
            &bytes_v2,
            local_origin("xb-v2.fgaanav"),
            "community",
            true,
            None,
        )
        .unwrap();
        assert_eq!(res_v2.catalog.unwrap().catalog_rev, 2);

        // Tamper a file inside v1's immutable pack directory on disk
        fs::write(
            packs_dir(&nav_root)
                .join("cn-fuyuki-xb")
                .join(&sha_v1)
                .join("scenes/war-100.json"),
            b"{\"tampered\":true}",
        )
        .unwrap();

        let err = rollback_catalog(&nav_root, None).unwrap_err();
        assert!(err.contains("previous_pack_corrupt"), "unexpected err: {err}");
        // Active catalog remains rev-2 intact!
        assert_eq!(read_active_catalog_from_disk(&nav_root).unwrap().catalog_rev, 2);
    }
}
