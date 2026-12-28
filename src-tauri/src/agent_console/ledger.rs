//! P4-7d Cross-Restart Persistent Campaign Ledger (`campaign-ledger.json`, Section 5.5 / T38).
//!
//! Strictly device-local (under `<storage_root>/data/fgaa/agent-console/campaign-ledger.json`,
//! excluded from WebDAV sync by `is_strictly_local_non_sync_path`). Survives app & external Agent
//! restarts so long-running multi-day farming sessions recover full cumulative accounting on read.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::RwLock;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::fgaa_storage::atomic_write;

use super::budget::RefillResource;
use super::snapshot::sanitize_untrusted_text;

const MAX_INTERVENTIONS: usize = 200;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LedgerIntervention {
    pub id: String,
    #[serde(with = "super::rfc3339")]
    pub occurred_at: DateTime<Utc>,
    pub kind: String,
    pub instance_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    pub summary: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CampaignLedger {
    pub schema_version: u32,
    pub campaign_id: String,
    #[serde(with = "super::rfc3339")]
    pub started_at: DateTime<Utc>,
    #[serde(with = "super::rfc3339")]
    pub updated_at: DateTime<Utc>,
    pub total_runs: u64,
    #[serde(default)]
    pub runs_by_quest: BTreeMap<String, u64>,
    #[serde(default)]
    pub apples_consumed: BTreeMap<String, u64>,
    #[serde(default)]
    pub sq_consumed: u64,
    /// API-05: Unified refill counts keyed by resource (`copper|bronze|silver|gold|sq|unclassified`).
    #[serde(default)]
    pub total_refills_by_resource: BTreeMap<String, u64>,
    /// API-05: Cumulative auto-burned / cleared items across inventory-full audits in this campaign.
    #[serde(default)]
    pub total_auto_burns: u64,
    /// API-05: Cumulative battle elapsed seconds recorded across batches in this campaign.
    #[serde(default)]
    pub total_elapsed_secs: u64,
    /// API-05: Distinct declarative batch IDs attached to this campaign.
    #[serde(default)]
    pub batch_ids: Vec<String>,
    #[serde(default)]
    pub bond_deltas: BTreeMap<String, i64>,
    #[serde(default)]
    pub material_drops: BTreeMap<String, u64>,
    #[serde(default)]
    pub ce_drops: u64,
    #[serde(default)]
    pub interventions: Vec<LedgerIntervention>,
}

impl CampaignLedger {
    pub fn new(campaign_id: Option<String>) -> Self {
        let now = Utc::now();
        let id = campaign_id
            .map(|s| sanitize_untrusted_text(&s, 80))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("camp-{}", Uuid::new_v4().simple()));
        Self {
            schema_version: 2,
            campaign_id: id,
            started_at: now,
            updated_at: now,
            total_runs: 0,
            runs_by_quest: BTreeMap::new(),
            apples_consumed: BTreeMap::new(),
            sq_consumed: 0,
            total_refills_by_resource: BTreeMap::new(),
            total_auto_burns: 0,
            total_elapsed_secs: 0,
            batch_ids: Vec::new(),
            bond_deltas: BTreeMap::new(),
            material_drops: BTreeMap::new(),
            ce_drops: 0,
            interventions: Vec::new(),
        }
    }

    fn backfill_refills_map(&mut self) {
        if self.total_refills_by_resource.is_empty() {
            for (k, &v) in &self.apples_consumed {
                if v > 0 {
                    *self.total_refills_by_resource.entry(k.clone()).or_insert(0) += v;
                }
            }
            if self.sq_consumed > 0 {
                *self
                    .total_refills_by_resource
                    .entry("sq".to_string())
                    .or_insert(0) += self.sq_consumed;
            }
        }
        if self.schema_version < 2 {
            self.schema_version = 2;
        }
    }
}

/// Persistent v2 multi-campaign ledger file (`campaign-ledger.json`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CampaignLedgerFile {
    schema_version: u32,
    active_campaign_id: String,
    campaigns: BTreeMap<String, CampaignLedger>,
}

impl CampaignLedgerFile {
    fn new_default() -> Self {
        let ledger = CampaignLedger::new(None);
        let active_id = ledger.campaign_id.clone();
        let mut campaigns = BTreeMap::new();
        campaigns.insert(active_id.clone(), ledger);
        Self {
            schema_version: 2,
            active_campaign_id: active_id,
            campaigns,
        }
    }

    fn active_mut(&mut self) -> &mut CampaignLedger {
        let id = self.active_campaign_id.clone();
        self.campaigns
            .entry(id.clone())
            .or_insert_with(|| CampaignLedger::new(Some(id)))
    }

    fn active(&self) -> CampaignLedger {
        self.campaigns
            .get(&self.active_campaign_id)
            .cloned()
            .or_else(|| self.campaigns.values().next().cloned())
            .unwrap_or_else(|| CampaignLedger::new(Some(self.active_campaign_id.clone())))
    }
}

/// Thread-safe, atomically persisted multi-campaign ledger store (v2 with v1 migration).
pub struct CampaignLedgerStore {
    file_path: PathBuf,
    inner: RwLock<CampaignLedgerFile>,
}

impl CampaignLedgerStore {
    pub fn load_or_new(file_path: PathBuf) -> Self {
        let initial = if file_path.is_file() {
            fs::read_to_string(&file_path)
                .ok()
                .and_then(|raw| {
                    if let Ok(mut v2) = serde_json::from_str::<CampaignLedgerFile>(&raw) {
                        if v2.schema_version >= 2 && !v2.campaigns.is_empty() {
                            for ledger in v2.campaigns.values_mut() {
                                ledger.backfill_refills_map();
                            }
                            if !v2.campaigns.contains_key(&v2.active_campaign_id) {
                                if let Some(first_key) = v2.campaigns.keys().next().cloned() {
                                    v2.active_campaign_id = first_key;
                                }
                            }
                            return Some(v2);
                        }
                    }
                    // Seamless v1 single-object migration.
                    if let Ok(mut v1) = serde_json::from_str::<CampaignLedger>(&raw) {
                        v1.backfill_refills_map();
                        let active_id = v1.campaign_id.clone();
                        let mut campaigns = BTreeMap::new();
                        campaigns.insert(active_id.clone(), v1);
                        return Some(CampaignLedgerFile {
                            schema_version: 2,
                            active_campaign_id: active_id,
                            campaigns,
                        });
                    }
                    None
                })
                .unwrap_or_else(CampaignLedgerFile::new_default)
        } else {
            CampaignLedgerFile::new_default()
        };
        Self {
            file_path,
            inner: RwLock::new(initial),
        }
    }

    pub fn file_path(&self) -> &Path {
        &self.file_path
    }

    pub fn snapshot(&self) -> CampaignLedger {
        self.inner
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .active()
    }

    /// API-05: Retrieves a specific persisted campaign ledger by `campaignId`.
    pub fn snapshot_for_campaign(&self, campaign_id: &str) -> Option<CampaignLedger> {
        let trimmed = campaign_id.trim();
        if trimmed.is_empty() {
            return None;
        }
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        guard.campaigns.get(trimmed).cloned()
    }

    /// API-05: Lists all persisted campaign IDs.
    pub fn campaign_ids(&self) -> Vec<String> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        guard.campaigns.keys().cloned().collect()
    }

    /// API-05: Selects or creates `campaign_id` (if supplied) as the active campaign and records
    /// `batch_id` in its `batch_ids` list.
    pub fn attach_batch(&self, campaign_id: Option<&str>, batch_id: &str) -> CampaignLedger {
        let clean_batch = sanitize_untrusted_text(batch_id, 80);
        let (snapshot, file_clone) = {
            let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
            if let Some(cid) = campaign_id
                .map(|s| sanitize_untrusted_text(s, 80))
                .filter(|s| !s.is_empty())
            {
                guard.active_campaign_id = cid.clone();
                guard
                    .campaigns
                    .entry(cid.clone())
                    .or_insert_with(|| CampaignLedger::new(Some(cid)));
            }
            let active = guard.active_mut();
            if !clean_batch.is_empty() && !active.batch_ids.contains(&clean_batch) {
                active.batch_ids.push(clean_batch);
            }
            active.updated_at = Utc::now();
            (active.clone(), guard.clone())
        };
        let _ = self.persist(&file_clone);
        snapshot
    }

    pub fn sq_consumed(&self) -> u64 {
        self.inner
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .active()
            .sq_consumed
    }

    /// Records a completed battle run delta, optional quest bucket, CE drops, and material drops.
    pub fn record_run_completed(
        &self,
        quest_id: Option<&str>,
        runs_delta: u64,
        ce_drops_delta: u64,
        material_drops: Option<&HashMap<String, u64>>,
    ) -> CampaignLedger {
        let (updated, file_clone) = {
            let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
            let active = guard.active_mut();
            active.total_runs = active.total_runs.saturating_add(runs_delta);
            if let Some(qid) = quest_id.map(str::trim).filter(|s| !s.is_empty()) {
                let clean_q = sanitize_untrusted_text(qid, 80);
                if !clean_q.is_empty() {
                    let entry = active.runs_by_quest.entry(clean_q).or_insert(0);
                    *entry = entry.saturating_add(runs_delta);
                }
            }
            active.ce_drops = active.ce_drops.saturating_add(ce_drops_delta);
            if let Some(drops) = material_drops {
                for (mat, &qty) in drops {
                    if qty == 0 {
                        continue;
                    }
                    let clean_mat = sanitize_untrusted_text(mat, 64);
                    if !clean_mat.is_empty() {
                        let entry = active.material_drops.entry(clean_mat).or_insert(0);
                        *entry = entry.saturating_add(qty);
                    }
                }
            }
            active.updated_at = Utc::now();
            (active.clone(), guard.clone())
        };
        let _ = self.persist(&file_clone);
        updated
    }

    /// Records stamina refill consumption (apples by type or Saint Quartz).
    pub fn record_refill_consumed(&self, resource: RefillResource, delta: u64) -> CampaignLedger {
        if delta == 0 {
            return self.snapshot();
        }
        let (updated, file_clone) = {
            let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
            let active = guard.active_mut();
            let key = match resource {
                RefillResource::Copper => "copper",
                RefillResource::Bronze => "bronze",
                RefillResource::Silver => "silver",
                RefillResource::Gold => "gold",
                RefillResource::Sq => "sq",
            };
            if resource.is_sq() {
                active.sq_consumed = active.sq_consumed.saturating_add(delta);
            } else {
                let entry = active.apples_consumed.entry(key.to_string()).or_insert(0);
                *entry = entry.saturating_add(delta);
            }
            let unified = active
                .total_refills_by_resource
                .entry(key.to_string())
                .or_insert(0);
            *unified = unified.saturating_add(delta);
            active.updated_at = Utc::now();
            (active.clone(), guard.clone())
        };
        let _ = self.persist(&file_clone);
        updated
    }

    /// Records a generic refill delta when the exact apple type was not reported by legacy events.
    pub fn record_unclassified_apple_refill(&self, delta: u64) -> CampaignLedger {
        if delta == 0 {
            return self.snapshot();
        }
        let (updated, file_clone) = {
            let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
            let active = guard.active_mut();
            let entry = active
                .apples_consumed
                .entry("unclassified".to_string())
                .or_insert(0);
            *entry = entry.saturating_add(delta);
            let unified = active
                .total_refills_by_resource
                .entry("unclassified".to_string())
                .or_insert(0);
            *unified = unified.saturating_add(delta);
            active.updated_at = Utc::now();
            (active.clone(), guard.clone())
        };
        let _ = self.persist(&file_clone);
        updated
    }

    /// API-05: Records auto-burned / cleared count from inventory-full handling.
    pub fn record_auto_burns(&self, delta: u64) -> CampaignLedger {
        if delta == 0 {
            return self.snapshot();
        }
        let (updated, file_clone) = {
            let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
            let active = guard.active_mut();
            active.total_auto_burns = active.total_auto_burns.saturating_add(delta);
            active.updated_at = Utc::now();
            (active.clone(), guard.clone())
        };
        let _ = self.persist(&file_clone);
        updated
    }

    /// API-05: Records elapsed battle seconds for the active campaign.
    pub fn record_elapsed_secs(&self, delta_secs: u64) -> CampaignLedger {
        if delta_secs == 0 {
            return self.snapshot();
        }
        let (updated, file_clone) = {
            let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
            let active = guard.active_mut();
            active.total_elapsed_secs = active.total_elapsed_secs.saturating_add(delta_secs);
            active.updated_at = Utc::now();
            (active.clone(), guard.clone())
        };
        let _ = self.persist(&file_clone);
        updated
    }

    /// Records a servant bond level / milestone delta (e.g. `BondLevelUp` or scanned bond change).
    pub fn record_bond_delta(&self, servant_key: &str, delta: i64) -> CampaignLedger {
        if delta == 0 {
            return self.snapshot();
        }
        let clean_key = sanitize_untrusted_text(servant_key, 64);
        if clean_key.is_empty() {
            return self.snapshot();
        }
        let (updated, file_clone) = {
            let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
            let active = guard.active_mut();
            let entry = active.bond_deltas.entry(clean_key).or_insert(0);
            *entry = entry.saturating_add(delta);
            active.updated_at = Utc::now();
            (active.clone(), guard.clone())
        };
        let _ = self.persist(&file_clone);
        updated
    }

    /// Appends a sanitized intervention entry (modal block, watchdog stall, recovery, takeover, stop trigger).
    pub fn record_intervention(
        &self,
        kind: &str,
        instance_id: &str,
        run_id: Option<&str>,
        summary: &str,
    ) -> LedgerIntervention {
        let entry = LedgerIntervention {
            id: format!("intv-{}", Uuid::new_v4().simple()),
            occurred_at: Utc::now(),
            kind: sanitize_untrusted_text(kind, 48),
            instance_id: sanitize_untrusted_text(instance_id, 80),
            run_id: run_id.map(|r| sanitize_untrusted_text(r, 80)),
            summary: sanitize_untrusted_text(summary, 240),
        };
        let file_clone = {
            let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
            let active = guard.active_mut();
            if active.interventions.len() >= MAX_INTERVENTIONS {
                let overflow = active.interventions.len() + 1 - MAX_INTERVENTIONS;
                active.interventions.drain(0..overflow);
            }
            active.interventions.push(entry.clone());
            active.updated_at = entry.occurred_at;
            guard.clone()
        };
        let _ = self.persist(&file_clone);
        entry
    }

    /// Local-UI-only campaign reset: starts a fresh campaign ledger and persists immediately.
    pub fn reset_campaign(&self, campaign_id: Option<String>) -> Result<CampaignLedger, String> {
        let fresh = CampaignLedger::new(campaign_id);
        let file_clone = {
            let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
            guard.active_campaign_id = fresh.campaign_id.clone();
            guard
                .campaigns
                .insert(fresh.campaign_id.clone(), fresh.clone());
            guard.clone()
        };
        self.persist(&file_clone)?;
        Ok(fresh)
    }

    fn persist(&self, file: &CampaignLedgerFile) -> Result<(), String> {
        if let Some(parent) = self.file_path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let payload = serde_json::to_string_pretty(file).map_err(|e| e.to_string())?;
        atomic_write(&self.file_path, &payload)
    }
}
