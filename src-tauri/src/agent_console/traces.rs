//! P4-7d Always-On 10-Run Text `BattleTraceSummary` Ring Buffer & On-Demand Redacted Snapshot Loader
//! (Section 5.5 / T30 / T31 / #121).
//!
//! Security & privacy invariants:
//! - Keeps at most `MAX_RECENT_TRACES` (10) lightweight text summaries persisted atomically to
//!   `<storage_root>/data/fgaa/agent-console/recent-traces.json` (excluded from WebDAV sync).
//! - Default non-debug runs perform ZERO PNG/screenshot I/O and strip all PII (friend/master names,
//!   UIDs, local paths, stack traces, secrets) on ingest.
//! - On-demand image fetch (`load_trace_snapshot_redacted`) ONLY resolves validated basenames inside
//!   `<battle_trace_dir>/screenshots/` (strict regex + canonical path containment, zero client paths)
//!   or the bounded in-memory anomaly PNG ring, and ALWAYS enforces `ScreenshotGate` (global opt-in,
//!   session capability, top-bar & name-band pixel redaction, EXIF/ancillary
//!   chunk stripping, and post-load revocation recheck).

use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, RwLock};

use chrono::{DateTime, Utc};
use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::fgaa_storage::atomic_write;

use super::auth::{AuthenticatedSession, SessionStore};
use super::screenshot_gate::{
    SanitizedScreenshot, ScreenshotGate, ScreenshotGateError, ScreenshotGateSettings,
};
use super::snapshot::sanitize_untrusted_text;

/// Maximum number of recent runs retained in the always-on text trace ring buffer (T30).
pub const MAX_RECENT_TRACES: usize = 10;
/// Maximum in-memory anomaly/modal PNG buffers retained for on-demand fetch.
pub const MAX_IN_MEMORY_ANOMALY_SNAPSHOTS: usize = 16;
/// Maximum raw PNG file size read for on-demand snapshot redaction (12 MiB).
pub const MAX_SNAPSHOT_PNG_BYTES: usize = 12 * 1024 * 1024;
/// Maximum skills / NP / anomaly items stored per run trace summary.
const MAX_SKILLS_PER_TRACE: usize = 64;
const MAX_TURNS_NP_PER_TRACE: usize = 32;
const MAX_ANOMALIES_PER_TRACE: usize = 24;
const MAX_SNAPSHOTS_PER_TRACE: usize = 12;

static SAFE_SNAPSHOT_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9._-]{1,80}$").unwrap());
static SAFE_PNG_BASENAME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9._-]{1,128}\.[Pp][Nn][Gg]$").unwrap());
static PII_UID_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:uid|friend[_\s-]?id|user[_\s-]?id)\s*[:=]\s*[0-9,\s-]{6,16}\b").unwrap()
});
static PII_NAME_KV_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:friend[_\s-]?name|master[_\s-]?name|player[_\s-]?name|account[_\s-]?name)\s*[:=]\s*[^\s,;\}\]]+").unwrap()
});

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceSupportSummary {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub servant_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ce_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skills_maxed: Option<Vec<bool>>,
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceSkillExecution {
    pub wave: u32,
    pub turn: u32,
    pub actor: String,
    pub skill: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceOrderChange {
    pub wave: u32,
    pub turn: u32,
    pub starting: u32,
    pub backup: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceNpAndStars {
    pub wave: u32,
    pub turn: u32,
    #[serde(default)]
    pub nps: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stars: Option<u32>,
}

/// Lightweight metadata-only handle exposed in text traces (T31 / #121).
/// NEVER embeds raw image bytes or absolute host filesystem paths.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceSnapshotHandle {
    pub snapshot_id: String,
    pub kind: String,
    pub trigger: String,
    pub captured_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    pub available: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrontlineServantInfo {
    pub slot: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub servant_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entity_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_icon_id: Option<String>,
    #[serde(default)]
    pub is_support: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confidence: Option<f32>,
    #[serde(default)]
    pub source: String,
}

pub fn parse_frontline_servants(val: Option<&serde_json::Value>) -> Vec<FrontlineServantInfo> {
    val.and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .take(6)
                .filter_map(|item| {
                    let obj = item.as_object()?;
                    let slot = obj.get("slot").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                    let servant_id = obj.get("servantId").and_then(|v| v.as_i64());
                    let entity_id = obj
                        .get("entityId")
                        .and_then(|v| v.as_str())
                        .map(|s| sanitize_trace_text(s, 48))
                        .filter(|s| !s.is_empty());
                    let base_icon_id = obj
                        .get("baseIconId")
                        .and_then(|v| v.as_str())
                        .map(|s| sanitize_trace_text(s, 64))
                        .filter(|s| !s.is_empty());
                    let is_support = obj
                        .get("isSupport")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    let confidence = obj
                        .get("confidence")
                        .and_then(|v| v.as_f64())
                        .filter(|c| c.is_finite())
                        .map(|c| c as f32);
                    let source = sanitize_trace_text(
                        obj.get("source")
                            .and_then(|v| v.as_str())
                            .unwrap_or("unknown"),
                        32,
                    );
                    Some(FrontlineServantInfo {
                        slot,
                        servant_id,
                        entity_id,
                        base_icon_id,
                        is_support,
                        confidence,
                        source,
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Always-on compact text summary for a single battle run (T30).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BattleTraceSummary {
    pub run_id: String,
    pub run_index: u32,
    #[serde(default)]
    pub instance_id: String,
    #[serde(default)]
    pub quest_id: String,
    #[serde(default)]
    pub plan_id: String,
    pub turns_actual: u32,
    pub outcome: String,
    #[serde(default)]
    pub support: Option<TraceSupportSummary>,
    #[serde(default)]
    pub frontline_servants: Vec<FrontlineServantInfo>,
    #[serde(default)]
    pub skills_executed: Vec<TraceSkillExecution>,
    #[serde(default)]
    pub order_change: Option<TraceOrderChange>,
    #[serde(default)]
    pub np_and_stars: Vec<TraceNpAndStars>,
    #[serde(default)]
    pub anomalies: Vec<String>,
    #[serde(default)]
    pub available_snapshots: Vec<TraceSnapshotHandle>,
    #[serde(with = "super::rfc3339")]
    pub recorded_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TraceSnapshotError {
    Gate(ScreenshotGateError),
    InvalidIdentifier(String),
    NotFound(String),
    UnsafePath(String),
    Io(String),
}

impl TraceSnapshotError {
    pub fn http_status(&self) -> u16 {
        match self {
            TraceSnapshotError::Gate(err) => err.http_status(),
            TraceSnapshotError::InvalidIdentifier(_) => 400,
            TraceSnapshotError::NotFound(_) => 404,
            TraceSnapshotError::UnsafePath(_) => 403,
            TraceSnapshotError::Io(_) => 503,
        }
    }

    pub fn code(&self) -> &'static str {
        match self {
            TraceSnapshotError::Gate(err) => err.code(),
            TraceSnapshotError::InvalidIdentifier(_) => "INVALID_SNAPSHOT_ID",
            TraceSnapshotError::NotFound(_) => "TRACE_SNAPSHOT_NOT_FOUND",
            TraceSnapshotError::UnsafePath(_) => "UNSAFE_SNAPSHOT_PATH",
            TraceSnapshotError::Io(_) => "TRACE_SNAPSHOT_IO_ERROR",
        }
    }
}

impl std::fmt::Display for TraceSnapshotError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for TraceSnapshotError {}

/// Strips PII (UIDs, friend/master/player names, filesystem paths, secrets, control chars).
pub fn sanitize_trace_text(raw: &str, max_chars: usize) -> String {
    let step1 = PII_UID_RE.replace_all(raw, "uid=[redacted]");
    let step2 = PII_NAME_KV_RE.replace_all(&step1, "name=[redacted]");
    sanitize_untrusted_text(&step2, max_chars)
}

pub fn is_valid_snapshot_id(snapshot_id: &str) -> bool {
    !snapshot_id.contains("..") && SAFE_SNAPSHOT_ID_RE.is_match(snapshot_id)
}

pub fn is_valid_png_basename(file_name: &str) -> bool {
    !file_name.contains("..")
        && !file_name.contains('/')
        && !file_name.contains('\\')
        && SAFE_PNG_BASENAME_RE.is_match(file_name)
}

/// Sanitizes an incoming `BattleTraceSummary` before ring-buffer storage or API exposure.
pub fn sanitize_trace_summary(mut summary: BattleTraceSummary) -> BattleTraceSummary {
    summary.run_id = sanitize_trace_text(&summary.run_id, 80);
    summary.instance_id = sanitize_trace_text(&summary.instance_id, 80);
    summary.quest_id = sanitize_trace_text(&summary.quest_id, 80);
    summary.plan_id = sanitize_trace_text(&summary.plan_id, 80);
    summary.outcome = sanitize_trace_text(&summary.outcome, 48);

    if let Some(ref mut sup) = summary.support {
        sup.source = sanitize_trace_text(&sup.source, 48);
        if let Some(ref mut flags) = sup.skills_maxed {
            flags.truncate(3);
        }
    }

    summary.frontline_servants.truncate(6);
    for fs in &mut summary.frontline_servants {
        fs.entity_id = fs.entity_id.as_deref().map(|s| sanitize_trace_text(s, 48));
        fs.base_icon_id = fs.base_icon_id.as_deref().map(|s| sanitize_trace_text(s, 64));
        fs.source = sanitize_trace_text(&fs.source, 32);
    }

    summary.skills_executed.truncate(MAX_SKILLS_PER_TRACE);
    for sk in &mut summary.skills_executed {
        sk.actor = sanitize_trace_text(&sk.actor, 32);
        sk.skill = sanitize_trace_text(&sk.skill, 32);
        sk.target = sk.target.as_deref().map(|t| sanitize_trace_text(t, 32));
    }

    summary.np_and_stars.truncate(MAX_TURNS_NP_PER_TRACE);
    for item in &mut summary.np_and_stars {
        item.nps.truncate(6);
        for np in &mut item.nps {
            *np = sanitize_trace_text(np, 24);
        }
    }

    summary.anomalies.truncate(MAX_ANOMALIES_PER_TRACE);
    for a in &mut summary.anomalies {
        *a = sanitize_trace_text(a, 200);
    }

    let mut clean_handles = Vec::new();
    for handle in summary.available_snapshots.into_iter().take(MAX_SNAPSHOTS_PER_TRACE) {
        let sid = handle.snapshot_id.trim().to_string();
        if !is_valid_snapshot_id(&sid) {
            continue;
        }
        let safe_file_name = handle
            .file_name
            .as_deref()
            .map(str::trim)
            .filter(|f| is_valid_png_basename(f))
            .map(ToOwned::to_owned);
        clean_handles.push(TraceSnapshotHandle {
            snapshot_id: sid,
            kind: sanitize_trace_text(&handle.kind, 40),
            trigger: sanitize_trace_text(&handle.trigger, 64),
            captured_at: sanitize_trace_text(&handle.captured_at, 40),
            file_name: safe_file_name,
            width: handle.width,
            height: handle.height,
            available: handle.available,
        });
    }
    summary.available_snapshots = clean_handles;
    summary
}

/// Parses a Kotlin `TaskEvents.battleTraceSummary` JSON payload into a sanitized `BattleTraceSummary`.
pub fn parse_battle_trace_summary_payload(
    instance_id: &str,
    default_run_id: &str,
    payload: &serde_json::Map<String, serde_json::Value>,
    now: DateTime<Utc>,
) -> Option<BattleTraceSummary> {
    let run_id = payload
        .get("runId")
        .and_then(|v| v.as_str())
        .unwrap_or(default_run_id)
        .to_string();
    let run_index = payload
        .get("runIndex")
        .and_then(|v| v.as_u64())
        .unwrap_or(1) as u32;
    let quest_id = payload
        .get("questId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let plan_id = payload
        .get("planId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let turns_actual = payload
        .get("turnsActual")
        .and_then(|v| v.as_u64())
        .unwrap_or(0) as u32;
    let outcome = payload
        .get("outcome")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown")
        .to_string();

    let support = payload
        .get("support")
        .and_then(|v| v.as_object())
        .map(|obj| TraceSupportSummary {
            servant_id: obj.get("servantId").and_then(|v| v.as_i64()),
            ce_id: obj.get("ceId").and_then(|v| v.as_i64()),
            skills_maxed: obj.get("skillsMaxed").and_then(|v| v.as_array()).map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_bool())
                    .take(3)
                    .collect::<Vec<_>>()
            }),
            source: obj
                .get("source")
                .and_then(|v| v.as_str())
                .unwrap_or("unknown")
                .to_string(),
        });

    let frontline_servants = parse_frontline_servants(payload.get("frontlineServants"));

    let skills_executed = payload
        .get("skillsExecuted")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let obj = item.as_object()?;
                    Some(TraceSkillExecution {
                        wave: obj.get("wave").and_then(|v| v.as_u64()).unwrap_or(1) as u32,
                        turn: obj.get("turn").and_then(|v| v.as_u64()).unwrap_or(1) as u32,
                        actor: obj
                            .get("actor")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string(),
                        skill: obj
                            .get("skill")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string(),
                        target: obj.get("target").and_then(|v| {
                            v.as_str()
                                .map(ToOwned::to_owned)
                                .or_else(|| v.as_i64().map(|n| n.to_string()))
                                .or_else(|| v.as_u64().map(|n| n.to_string()))
                        }),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    let order_change = payload
        .get("orderChange")
        .and_then(|v| v.as_object())
        .map(|obj| TraceOrderChange {
            wave: obj.get("wave").and_then(|v| v.as_u64()).unwrap_or(1) as u32,
            turn: obj.get("turn").and_then(|v| v.as_u64()).unwrap_or(1) as u32,
            starting: obj.get("starting").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
            backup: obj.get("backup").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
        });

    let np_and_stars = payload
        .get("npAndStars")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let obj = item.as_object()?;
                    let nps = obj
                        .get("nps")
                        .and_then(|v| v.as_array())
                        .map(|xs| {
                            xs.iter()
                                .filter_map(|x| x.as_str().map(ToOwned::to_owned))
                                .collect()
                        })
                        .unwrap_or_default();
                    Some(TraceNpAndStars {
                        wave: obj.get("wave").and_then(|v| v.as_u64()).unwrap_or(1) as u32,
                        turn: obj.get("turn").and_then(|v| v.as_u64()).unwrap_or(1) as u32,
                        nps,
                        stars: obj.get("stars").and_then(|v| v.as_u64()).map(|n| n as u32),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    let anomalies = payload
        .get("anomalies")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(ToOwned::to_owned))
                .collect()
        })
        .unwrap_or_default();

    let available_snapshots = payload
        .get("availableSnapshots")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let obj = item.as_object()?;
                    let snapshot_id = obj.get("snapshotId").and_then(|v| v.as_str())?.to_string();
                    Some(TraceSnapshotHandle {
                        snapshot_id,
                        kind: obj
                            .get("kind")
                            .and_then(|v| v.as_str())
                            .unwrap_or("anomaly")
                            .to_string(),
                        trigger: obj
                            .get("trigger")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string(),
                        captured_at: obj
                            .get("capturedAt")
                            .and_then(|v| v.as_str())
                            .map(ToOwned::to_owned)
                            .unwrap_or_else(|| now.to_rfc3339()),
                        file_name: obj
                            .get("fileName")
                            .and_then(|v| v.as_str())
                            .map(ToOwned::to_owned),
                        width: obj.get("width").and_then(|v| v.as_u64()).map(|n| n as u32),
                        height: obj.get("height").and_then(|v| v.as_u64()).map(|n| n as u32),
                        available: obj
                            .get("available")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(true),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    Some(sanitize_trace_summary(BattleTraceSummary {
        run_id,
        run_index,
        instance_id: instance_id.to_string(),
        quest_id,
        plan_id,
        turns_actual,
        outcome,
        support,
        frontline_servants,
        skills_executed,
        order_change,
        np_and_stars,
        anomalies,
        available_snapshots,
        recorded_at: now,
    }))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedTracesFile {
    schema_version: u32,
    max_entries: usize,
    traces: Vec<BattleTraceSummary>,
}

struct TracesInner {
    ring: VecDeque<BattleTraceSummary>,
    memory_snapshots: HashMap<(String, String), Vec<u8>>,
    memory_order: VecDeque<(String, String)>,
}

/// Persistent 10-run text trace ring buffer + bounded in-memory anomaly PNG ring.
pub struct RecentTracesStore {
    file_path: PathBuf,
    inner: RwLock<TracesInner>,
}

impl RecentTracesStore {
    pub fn load_or_new(file_path: PathBuf) -> Self {
        let mut ring = VecDeque::with_capacity(MAX_RECENT_TRACES);
        if file_path.is_file() {
            if let Ok(raw) = fs::read_to_string(&file_path) {
                if let Ok(doc) = serde_json::from_str::<PersistedTracesFile>(&raw) {
                    for trace in doc.traces.into_iter().map(sanitize_trace_summary) {
                        if ring.len() >= MAX_RECENT_TRACES {
                            ring.pop_front();
                        }
                        ring.push_back(trace);
                    }
                }
            }
        }
        Self {
            file_path,
            inner: RwLock::new(TracesInner {
                ring,
                memory_snapshots: HashMap::new(),
                memory_order: VecDeque::with_capacity(MAX_IN_MEMORY_ANOMALY_SNAPSHOTS),
            }),
        }
    }

    pub fn file_path(&self) -> &Path {
        &self.file_path
    }

    /// Records a battle trace summary, keeping only the latest 10 runs and atomically persisting JSON.
    pub fn record_trace(&self, summary: BattleTraceSummary) -> BattleTraceSummary {
        let clean = sanitize_trace_summary(summary);
        let to_persist: Vec<BattleTraceSummary> = {
            let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
            if let Some(pos) = guard
                .ring
                .iter()
                .position(|t| t.run_id == clean.run_id && t.run_index == clean.run_index)
            {
                guard.ring.remove(pos);
            }
            while guard.ring.len() >= MAX_RECENT_TRACES {
                guard.ring.pop_front();
            }
            guard.ring.push_back(clean.clone());
            guard.ring.iter().cloned().collect()
        };
        let _ = self.persist_locked_snapshot(&to_persist);
        clean
    }

    /// Returns up to `limit` (default 10) recent traces ordered newest-first.
    pub fn list_traces(&self, limit: Option<usize>) -> Vec<BattleTraceSummary> {
        let cap = limit.unwrap_or(MAX_RECENT_TRACES).min(MAX_RECENT_TRACES);
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        guard.ring.iter().rev().take(cap).cloned().collect()
    }

    /// Returns the newest trace matching `run_id`.
    pub fn get_trace(&self, run_id: &str) -> Option<BattleTraceSummary> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        guard.ring.iter().rev().find(|t| t.run_id == run_id).cloned()
    }

    /// Registers an optional in-memory anomaly/modal PNG frame for on-demand redacted fetch.
    pub fn register_in_memory_snapshot(
        &self,
        run_id: &str,
        snapshot_id: &str,
        png_bytes: Vec<u8>,
    ) -> Result<(), TraceSnapshotError> {
        if !is_valid_snapshot_id(snapshot_id) {
            return Err(TraceSnapshotError::InvalidIdentifier(
                "invalid snapshotId".into(),
            ));
        }
        if png_bytes.is_empty() || png_bytes.len() > MAX_SNAPSHOT_PNG_BYTES {
            return Err(TraceSnapshotError::InvalidIdentifier(
                "snapshot PNG size outside allowed bounds".into(),
            ));
        }
        let key = (run_id.to_string(), snapshot_id.to_string());
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        if !guard.memory_snapshots.contains_key(&key) {
            while guard.memory_order.len() >= MAX_IN_MEMORY_ANOMALY_SNAPSHOTS {
                if let Some(evicted) = guard.memory_order.pop_front() {
                    guard.memory_snapshots.remove(&evicted);
                }
            }
            guard.memory_order.push_back(key.clone());
        }
        guard.memory_snapshots.insert(key, png_bytes);
        Ok(())
    }

    pub fn find_snapshot_handle(
        &self,
        run_id: &str,
        snapshot_id: &str,
    ) -> Option<TraceSnapshotHandle> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        for trace in guard.ring.iter().rev() {
            if trace.run_id != run_id {
                continue;
            }
            if let Some(handle) = trace
                .available_snapshots
                .iter()
                .find(|h| h.snapshot_id == snapshot_id)
            {
                return Some(handle.clone());
            }
        }
        None
    }

    /// Loads an on-demand BattleTrace snapshot and enforces ALL `ScreenshotGate` opt-in,
    /// pixel redaction, EXIF stripping, and revocation checks (T31 / #121).
    #[allow(clippy::too_many_arguments)]
    pub fn load_trace_snapshot_redacted(
        &self,
        run_id: &str,
        snapshot_id: &str,
        screenshot_gate: &ScreenshotGate,
        screenshot_settings: &ScreenshotGateSettings,
        session: &AuthenticatedSession,
        auth_store: &SessionStore,
        bearer_or_path_token: &str,
        battle_trace_dir: Option<&Path>,
        now: DateTime<Utc>,
    ) -> Result<SanitizedScreenshot, TraceSnapshotError> {
        // Gates 1..2 FIRST so unauthorized calls never touch disk.
        screenshot_gate
            .precheck(screenshot_settings, session, now)
            .map_err(TraceSnapshotError::Gate)?;

        if run_id.trim().is_empty() || run_id.len() > 80 || !is_valid_snapshot_id(snapshot_id) {
            return Err(TraceSnapshotError::InvalidIdentifier(
                "invalid runId or snapshotId".into(),
            ));
        }

        let handle = self
            .find_snapshot_handle(run_id, snapshot_id)
            .ok_or_else(|| {
                TraceSnapshotError::NotFound(format!(
                    "Snapshot '{snapshot_id}' not found on trace '{run_id}'"
                ))
            })?;
        if !handle.available {
            return Err(TraceSnapshotError::NotFound(format!(
                "Snapshot '{snapshot_id}' is marked unavailable"
            )));
        }

        // Source 1: bounded in-memory anomaly PNG ring.
        let mem_bytes = {
            let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
            guard
                .memory_snapshots
                .get(&(run_id.to_string(), snapshot_id.to_string()))
                .cloned()
        };

        let raw_png = if let Some(bytes) = mem_bytes {
            bytes
        } else {
            // Source 2: strictly contained `<battle_trace_dir>/screenshots/<safe_basename>`.
            let file_name = handle.file_name.as_deref().ok_or_else(|| {
                TraceSnapshotError::NotFound(
                    "Snapshot has no backing file or in-memory frame".into(),
                )
            })?;
            let trace_dir = battle_trace_dir.ok_or_else(|| {
                TraceSnapshotError::NotFound("Battle trace directory unavailable".into())
            })?;
            read_safe_trace_screenshot_png(trace_dir, file_name)?
        };

        screenshot_gate
            .redact_existing_png_bytes(
                screenshot_settings,
                session,
                auth_store,
                bearer_or_path_token,
                &raw_png,
                now,
            )
            .map_err(TraceSnapshotError::Gate)
    }

    fn persist_locked_snapshot(&self, traces: &[BattleTraceSummary]) -> Result<(), String> {
        if let Some(parent) = self.file_path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let doc = PersistedTracesFile {
            schema_version: 1,
            max_entries: MAX_RECENT_TRACES,
            traces: traces.to_vec(),
        };
        let payload = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?;
        atomic_write(&self.file_path, &payload)
    }
}

/// Resolves ONLY a strictly validated PNG basename inside `<battle_trace_dir>/screenshots/`
/// with symlink refusal and canonical path containment (zero client-controlled paths).
pub fn read_safe_trace_screenshot_png(
    battle_trace_dir: &Path,
    file_name: &str,
) -> Result<Vec<u8>, TraceSnapshotError> {
    if !is_valid_png_basename(file_name) {
        return Err(TraceSnapshotError::UnsafePath(
            "Invalid snapshot filename".into(),
        ));
    }
    let screenshots_dir = battle_trace_dir.join("screenshots");
    let dir_meta = fs::symlink_metadata(&screenshots_dir).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            TraceSnapshotError::NotFound("Battle trace screenshots directory not found".into())
        } else {
            TraceSnapshotError::Io(e.to_string())
        }
    })?;
    if dir_meta.file_type().is_symlink() || !dir_meta.is_dir() {
        return Err(TraceSnapshotError::UnsafePath(
            "Screenshots directory must not be a symlink".into(),
        ));
    }
    let canonical_dir = screenshots_dir
        .canonicalize()
        .map_err(|e| TraceSnapshotError::Io(e.to_string()))?;

    let candidate = screenshots_dir.join(file_name);
    let file_meta = fs::symlink_metadata(&candidate).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            TraceSnapshotError::NotFound(format!("Snapshot file '{file_name}' not found"))
        } else {
            TraceSnapshotError::Io(e.to_string())
        }
    })?;
    if file_meta.file_type().is_symlink() || !file_meta.is_file() {
        return Err(TraceSnapshotError::UnsafePath(
            "Snapshot target must be a regular non-symlink file".into(),
        ));
    }
    if file_meta.len() == 0 || file_meta.len() as usize > MAX_SNAPSHOT_PNG_BYTES {
        return Err(TraceSnapshotError::Io(
            "Snapshot file size outside allowed bounds".into(),
        ));
    }
    let canonical_file = candidate
        .canonicalize()
        .map_err(|e| TraceSnapshotError::Io(e.to_string()))?;
    if !canonical_file.starts_with(&canonical_dir) {
        return Err(TraceSnapshotError::UnsafePath(
            "Snapshot path escapes battle-trace screenshots directory".into(),
        ));
    }
    fs::read(&canonical_file).map_err(|e| TraceSnapshotError::Io(e.to_string()))
}
