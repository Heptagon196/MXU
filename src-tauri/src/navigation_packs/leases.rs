//! Cross-process disk lease management and unleased revision garbage collection (§3.2 P0-2).
//!
//! Leases live at `<nav_root>/leases/<runId>.json` and record the exact `catalogRev`,
//! `otaVersion`, and `pinnedPacks` used by an active navigation/battle run so concurrent
//! updates, removals, or rollbacks never mutate or delete files in use by running tasks.

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

use sysinfo::{Pid, ProcessesToUpdate, System};

use super::{
    atomic_write_json, catalog_dir, leases_dir, now_epoch_ms, ota_dir, packs_dir,
    ActiveCatalogPointer, LeaseSummary, NavigationCatalogSnapshot, NavigationDiskLease,
    PackRegistryDocument, PinnedPackLeaseEntry,
};

/// Maximum lifetime (24 hours) for leases whose owning PID cannot be verified live
/// (e.g., cross-process/Android fallback).
pub const STALE_LEASE_MAX_AGE_MS: i64 = 86_400_000;

pub fn is_valid_run_id(run_id: &str) -> bool {
    let bytes = run_id.as_bytes();
    if bytes.is_empty() || bytes.len() > 128 {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

pub fn lease_file_path(nav_root: &Path, run_id: &str) -> Result<PathBuf, String> {
    if !is_valid_run_id(run_id) {
        return Err(format!("invalid_run_id: unsafe runId '{run_id}'"));
    }
    Ok(leases_dir(nav_root).join(format!("{run_id}.json")))
}

/// Checks whether a PID on the local host is currently alive.
/// On Android, all in-process runs share the current PID; cross-PID inspection may be restricted
/// by SELinux, so non-self PIDs fall back to age-based staleness.
fn is_pid_alive(pid: u32) -> Option<bool> {
    if pid == 0 {
        return Some(false);
    }
    if pid == std::process::id() {
        return Some(true);
    }
    #[cfg(target_os = "android")]
    {
        // Android SELinux often restricts inspecting other PIDs; rely on age-based fallback.
        None
    }
    #[cfg(not(target_os = "android"))]
    {
        let mut system = System::new();
        let target = Pid::from_u32(pid);
        system.refresh_processes(ProcessesToUpdate::Some(&[target]), true);
        Some(system.process(target).is_some())
    }
}

fn is_lease_stale(lease: &NavigationDiskLease, now_ms: i64) -> bool {
    if now_ms.saturating_sub(lease.started_at_epoch_ms) > STALE_LEASE_MAX_AGE_MS {
        return true;
    }
    match is_pid_alive(lease.pid) {
        Some(false) => true,
        Some(true) | None => false,
    }
}

/// Acquire a cross-process disk lease pinning the active (or requested) catalog revision,
/// its enabled packs, and the active OTA version.
pub fn acquire_lease(
    nav_root: &Path,
    run_id: &str,
    requested_rev: Option<u64>,
) -> Result<NavigationDiskLease, String> {
    let path = lease_file_path(nav_root, run_id)?;
    let pointer_path = catalog_dir(nav_root).join("active-catalog.json");
    let pointer: Option<ActiveCatalogPointer> = fs::read_to_string(&pointer_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok());

    let resolved_rev = requested_rev
        .filter(|&r| r > 0)
        .or_else(|| pointer.as_ref().map(|p| p.active_rev))
        .unwrap_or(0);

    let rev_path = catalog_dir(nav_root).join(format!("rev-{resolved_rev}.json"));
    let snapshot: Option<NavigationCatalogSnapshot> = fs::read_to_string(&rev_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok());

    let (ota_version, pinned_packs) = match snapshot {
        Some(snap) => {
            let packs = snap
                .packs
                .into_iter()
                .filter(|p| p.enabled)
                .map(|p| PinnedPackLeaseEntry {
                    pack_id: p.pack_id,
                    sha256: p.sha256,
                    pack_dir: p.pack_dir,
                })
                .collect();
            (snap.ota_version, packs)
        }
        None => {
            // Fall back to OTA state.json if no catalog rev exists yet.
            let ota_ver = fs::read_to_string(ota_dir(nav_root).join("state.json"))
                .ok()
                .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
                .and_then(|v| {
                    v.get("activeVersion")
                        .and_then(|x| x.as_str())
                        .map(str::to_string)
                });
            (ota_ver, Vec::new())
        }
    };

    let lease = NavigationDiskLease {
        schema_version: 1,
        run_id: run_id.to_string(),
        pid: std::process::id(),
        started_at_epoch_ms: now_epoch_ms(),
        catalog_rev: resolved_rev,
        ota_version,
        pinned_packs,
    };

    atomic_write_json(&path, &lease)?;
    Ok(lease)
}

/// Release a previously acquired disk lease. Returns `true` if a lease file was removed.
pub fn release_lease(nav_root: &Path, run_id: &str) -> bool {
    let Ok(path) = lease_file_path(nav_root, run_id) else {
        return false;
    };
    fs::remove_file(path).is_ok()
}

/// Scans `<nav_root>/leases/*.json`, prunes stale or corrupted lease files, and returns live leases.
pub fn list_and_prune_active_leases(nav_root: &Path) -> Vec<NavigationDiskLease> {
    let dir = leases_dir(nav_root);
    let Ok(entries) = fs::read_dir(&dir) else {
        return Vec::new();
    };
    let now_ms = now_epoch_ms();
    let mut live = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&path) else {
            let _ = fs::remove_file(&path);
            continue;
        };
        let Ok(lease) = serde_json::from_str::<NavigationDiskLease>(&raw) else {
            let _ = fs::remove_file(&path);
            continue;
        };
        if is_lease_stale(&lease, now_ms) {
            let _ = fs::remove_file(&path);
            continue;
        }
        live.push(lease);
    }
    live.sort_by(|a, b| a.started_at_epoch_ms.cmp(&b.started_at_epoch_ms));
    live
}

pub fn active_lease_summaries(nav_root: &Path) -> Vec<LeaseSummary> {
    list_and_prune_active_leases(nav_root)
        .into_iter()
        .map(|l| LeaseSummary {
            run_id: l.run_id,
            pid: l.pid,
            catalog_rev: l.catalog_rev,
            started_at_epoch_ms: l.started_at_epoch_ms,
        })
        .collect()
}

/// Returns all OTA version identifiers currently pinned by any active disk lease.
pub fn leased_ota_versions(nav_root: &Path) -> BTreeSet<String> {
    list_and_prune_active_leases(nav_root)
        .into_iter()
        .filter_map(|l| l.ota_version)
        .collect()
}

/// Returns all run IDs currently holding a disk lease pinning an OTA version.
pub fn leased_ota_run_ids(nav_root: &Path) -> Vec<String> {
    list_and_prune_active_leases(nav_root)
        .into_iter()
        .filter(|l| l.ota_version.is_some())
        .map(|l| l.run_id)
        .collect()
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct GcReport {
    pub removed_catalog_revs: Vec<u64>,
    pub removed_pack_dirs: Vec<String>,
    pub removed_ota_versions: Vec<String>,
}

/// Garbage-collects unleased old catalog revisions, pack revisions, and OTA versions.
/// Strictly preserves everything referenced by:
/// - `activeRev` and `previousRev` in `active-catalog.json` (and the packs listed in those snapshots)
/// - `catalog/registry.json`
/// - `ota/state.json` (`activeVersion` and `previousValidVersion`)
/// - Any live disk lease in `leases/*.json`
pub fn gc_unleased(nav_root: &Path) -> GcReport {
    let mut report = GcReport::default();
    let live_leases = list_and_prune_active_leases(nav_root);

    let mut keep_revs: BTreeSet<u64> = BTreeSet::new();
    let mut keep_pack_rel_dirs: BTreeSet<String> = BTreeSet::new();
    let mut keep_ota_versions: BTreeSet<String> = BTreeSet::new();

    for lease in &live_leases {
        if lease.catalog_rev > 0 {
            keep_revs.insert(lease.catalog_rev);
        }
        if let Some(ref ota_v) = lease.ota_version {
            keep_ota_versions.insert(ota_v.clone());
        }
        for p in &lease.pinned_packs {
            keep_pack_rel_dirs.insert(normalize_rel(&p.pack_dir));
        }
    }

    let cdir = catalog_dir(nav_root);
    if let Ok(raw) = fs::read_to_string(cdir.join("active-catalog.json")) {
        if let Ok(ptr) = serde_json::from_str::<ActiveCatalogPointer>(&raw) {
            if ptr.active_rev > 0 {
                keep_revs.insert(ptr.active_rev);
            }
            if let Some(prev) = ptr.previous_rev {
                if prev > 0 {
                    keep_revs.insert(prev);
                }
            }
        }
    }

    if let Ok(raw) = fs::read_to_string(cdir.join("registry.json")) {
        if let Ok(reg) = serde_json::from_str::<PackRegistryDocument>(&raw) {
            for pack in reg.packs {
                keep_pack_rel_dirs.insert(normalize_rel(&pack.pack_dir));
            }
        }
    }

    // Preserve all packs and OTA versions referenced by any kept catalog revision.
    for &rev in &keep_revs {
        let rev_file = cdir.join(format!("rev-{rev}.json"));
        if let Ok(raw) = fs::read_to_string(&rev_file) {
            if let Ok(snap) = serde_json::from_str::<NavigationCatalogSnapshot>(&raw) {
                if let Some(ota_v) = snap.ota_version {
                    keep_ota_versions.insert(ota_v);
                }
                for p in snap.packs {
                    keep_pack_rel_dirs.insert(normalize_rel(&p.pack_dir));
                }
            }
        }
    }

    // Preserve active & previous OTA versions from ota/state.json.
    if let Ok(raw) = fs::read_to_string(ota_dir(nav_root).join("state.json")) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
            for key in ["activeVersion", "previousValidVersion"] {
                if let Some(v) = val.get(key).and_then(|x| x.as_str()) {
                    keep_ota_versions.insert(v.to_string());
                }
            }
        }
    }

    // 1. Prune unreferenced `catalog/rev-*.json`
    if let Ok(entries) = fs::read_dir(&cdir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if let Some(num_str) = name
                .strip_prefix("rev-")
                .and_then(|s| s.strip_suffix(".json"))
            {
                if let Ok(rev) = num_str.parse::<u64>() {
                    if !keep_revs.contains(&rev) && fs::remove_file(entry.path()).is_ok() {
                        report.removed_catalog_revs.push(rev);
                    }
                }
            }
        }
    }

    // 2. Prune unreferenced `packs/<packId>/<sha256>/`
    let pdir = packs_dir(nav_root);
    if let Ok(pack_id_entries) = fs::read_dir(&pdir) {
        for pack_id_entry in pack_id_entries.flatten() {
            let pack_id_path = pack_id_entry.path();
            if !pack_id_path.is_dir() {
                continue;
            }
            let pack_id = pack_id_entry.file_name().to_string_lossy().to_string();
            let mut remaining = 0usize;
            if let Ok(sha_entries) = fs::read_dir(&pack_id_path) {
                for sha_entry in sha_entries.flatten() {
                    let sha_path = sha_entry.path();
                    if !sha_path.is_dir() {
                        remaining += 1;
                        continue;
                    }
                    let sha = sha_entry.file_name().to_string_lossy().to_string();
                    let rel = format!("packs/{pack_id}/{sha}");
                    if !keep_pack_rel_dirs.contains(&rel) {
                        if fs::remove_dir_all(&sha_path).is_ok() {
                            report.removed_pack_dirs.push(rel);
                        } else {
                            remaining += 1;
                        }
                    } else {
                        remaining += 1;
                    }
                }
            }
            if remaining == 0 {
                let _ = fs::remove_dir(&pack_id_path);
            }
        }
    }

    // 3. Prune unreferenced `ota/versions/<ver>/`
    let ota_versions = ota_dir(nav_root).join("versions");
    if let Ok(entries) = fs::read_dir(&ota_versions) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let ver = entry.file_name().to_string_lossy().to_string();
            if !keep_ota_versions.contains(&ver) && fs::remove_dir_all(&path).is_ok() {
                report.removed_ota_versions.push(ver);
            }
        }
    }

    report
}

fn normalize_rel(rel: &str) -> String {
    rel.trim()
        .replace('\\', "/")
        .trim_matches('/')
        .to_string()
}

/// RAII guard that holds a disk lease for the lifetime of an in-process Android or Desktop run.
pub struct NavigationLeaseGuard {
    nav_root: PathBuf,
    run_id: String,
    active: bool,
}

impl NavigationLeaseGuard {
    pub fn acquire_default(run_id: impl Into<String>) -> Self {
        let run_id = run_id.into();
        match super::nav_root_dir() {
            Ok(root) => {
                let active = acquire_lease(&root, &run_id, None).is_ok();
                Self {
                    nav_root: root,
                    run_id,
                    active,
                }
            }
            Err(_) => Self {
                nav_root: PathBuf::new(),
                run_id,
                active: false,
            },
        }
    }
}

impl Drop for NavigationLeaseGuard {
    fn drop(&mut self) {
        if self.active {
            let _ = release_lease(&self.nav_root, &self.run_id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::navigation_packs::{CatalogPackSummary, PackOriginRecord};

    #[test]
    fn disk_lease_protects_old_revision_and_pack_until_released_then_gc_reclaims() {
        let tmp = tempfile::tempdir().unwrap();
        let nav_root = tmp.path().join("navigation");
        let cdir = catalog_dir(&nav_root);
        let old_pack_dir = packs_dir(&nav_root).join("cn-fuyuki-xb").join("a".repeat(64));
        let new_pack_dir = packs_dir(&nav_root).join("cn-fuyuki-xb").join("b".repeat(64));
        fs::create_dir_all(&cdir).unwrap();
        fs::create_dir_all(&old_pack_dir).unwrap();
        fs::create_dir_all(&new_pack_dir).unwrap();
        fs::write(old_pack_dir.join("nav-pack.json"), b"{}").unwrap();
        fs::write(new_pack_dir.join("nav-pack.json"), b"{}").unwrap();

        let make_snap = |rev: u64, sha: String| NavigationCatalogSnapshot {
            schema_version: 1,
            catalog_rev: rev,
            generated_at_epoch_ms: now_epoch_ms(),
            host_capability_version: 1,
            ota_version: Some(format!("ota-{rev}")),
            previous_catalog_rev: (rev > 1).then_some(rev - 1),
            can_rollback: rev > 1,
            active_leases: vec![],
            packs: vec![CatalogPackSummary {
                pack_id: "cn-fuyuki-xb".into(),
                pack_version: format!("1.0.{rev}"),
                sha256: sha.clone(),
                display_name: "X-B".into(),
                region: "cn".into(),
                locale: Some("zh-CN".into()),
                scope_kind: "single_quest".into(),
                source_tier: "community".into(),
                origin: PackOriginRecord {
                    kind: "local_file".into(),
                    r#ref: "xb.fgaanav".into(),
                    url: None,
                    subscription_id: None,
                },
                enabled: true,
                compatible: true,
                incompatibility_reason: None,
                installed_at_epoch_ms: now_epoch_ms(),
                quest_keys: vec!["CN/93000002/3".into()],
                pack_dir: format!("packs/cn-fuyuki-xb/{sha}"),
                webdav_synced: false,
            }],
            entries: vec![],
            conflicts: vec![],
            coverage_summary: Default::default(),
        };

        // Write rev-1 active, acquire lease on rev-1
        atomic_write_json(&cdir.join("rev-1.json"), &make_snap(1, "a".repeat(64))).unwrap();
        atomic_write_json(
            &cdir.join("active-catalog.json"),
            &ActiveCatalogPointer {
                schema_version: 1,
                active_rev: 1,
                previous_rev: None,
                active_catalog_file: "rev-1.json".into(),
                previous_catalog_file: None,
                user_pinned_sources: Default::default(),
                updated_at_epoch_ms: now_epoch_ms(),
                last_error: None,
            },
        )
        .unwrap();

        let lease = acquire_lease(&nav_root, "run-live-1", None).unwrap();
        assert_eq!(lease.catalog_rev, 1);
        assert_eq!(lease.pinned_packs.len(), 1);

        // Advance active catalog to rev-3 (previousRev = 2), pushing rev-1 out of active/previous!
        atomic_write_json(&cdir.join("rev-2.json"), &make_snap(2, "b".repeat(64))).unwrap();
        atomic_write_json(&cdir.join("rev-3.json"), &make_snap(3, "b".repeat(64))).unwrap();
        atomic_write_json(
            &cdir.join("active-catalog.json"),
            &ActiveCatalogPointer {
                schema_version: 1,
                active_rev: 3,
                previous_rev: Some(2),
                active_catalog_file: "rev-3.json".into(),
                previous_catalog_file: Some("rev-2.json".into()),
                user_pinned_sources: Default::default(),
                updated_at_epoch_ms: now_epoch_ms(),
                last_error: None,
            },
        )
        .unwrap();

        // GC while lease is held MUST preserve rev-1.json AND old_pack_dir!
        let report_held = gc_unleased(&nav_root);
        assert!(report_held.removed_catalog_revs.is_empty());
        assert!(report_held.removed_pack_dirs.is_empty());
        assert!(cdir.join("rev-1.json").is_file());
        assert!(old_pack_dir.is_dir());

        // Release lease -> GC now reclaims rev-1.json and old_pack_dir, leaving rev-2/rev-3/new_pack_dir intact!
        assert!(release_lease(&nav_root, "run-live-1"));
        let report_freed = gc_unleased(&nav_root);
        assert_eq!(report_freed.removed_catalog_revs, vec![1]);
        assert_eq!(report_freed.removed_pack_dirs.len(), 1);
        assert!(!cdir.join("rev-1.json").exists());
        assert!(!old_pack_dir.exists());
        assert!(cdir.join("rev-2.json").is_file());
        assert!(cdir.join("rev-3.json").is_file());
        assert!(new_pack_dir.is_dir());
    }

    #[test]
    fn prunes_stale_expired_leases_automatically() {
        let tmp = tempfile::tempdir().unwrap();
        let nav_root = tmp.path().join("navigation");
        let stale = NavigationDiskLease {
            schema_version: 1,
            run_id: "stale-run".into(),
            pid: 999_999_999,
            started_at_epoch_ms: now_epoch_ms() - STALE_LEASE_MAX_AGE_MS - 5000,
            catalog_rev: 1,
            ota_version: None,
            pinned_packs: vec![],
        };
        atomic_write_json(&lease_file_path(&nav_root, "stale-run").unwrap(), &stale).unwrap();
        let live = list_and_prune_active_leases(&nav_root);
        assert!(live.is_empty());
        assert!(!lease_file_path(&nav_root, "stale-run").unwrap().exists());
    }
}
