//! Host-authoritative `RunSnapshotStore` reducing raw `TaskEvents` JSON lines and `MaaState`
//! into structured, sanitized read models with honest `null` semantics and bounded SSE replay.
//!
//! Security & honesty invariants (Sections 3.2, 4.3, 6.3):
//! - Unknown / unobservable fields (e.g. current AP, apple inventory, wave/turn in legacy runs)
//!   are strictly `None` / `null` — NEVER `0` or guessed.
//! - Every observed field group carries `{ observedAt, freshness, source, sequence }`.
//! - `BetweenRuns.refills` is recorded as cumulative `refillsConsumed`, never apple inventory.
//! - Zero raw logs, zero stack traces, zero local file paths, zero raw stdout lines outbound.
//! - Cross-run sanitized incidents are archived and paginated by `(profileId, region)`.
//! - Bounded replay ring + `tokio::sync::broadcast` supports SSE `Last-Event-ID` & gap->resync.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::{LazyLock, RwLock};

use chrono::{DateTime, Utc};
use regex::Regex;
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;
use uuid::Uuid;

use super::arbiter::{
    CommandReceiptStatus, ControlState, InstanceEpochs, PatchLifecycleState, RunControlArbiter,
};
use super::budget::RefillResource;
use super::ledger::CampaignLedgerStore;
use super::store::redact_audit_text;
use super::traces::{
    parse_battle_trace_summary_payload, parse_frontline_servants, FrontlineServantInfo,
    RecentTracesStore,
};

const MAX_REPLAY_EVENTS: usize = 512;
const MAX_INCIDENTS_ARCHIVE: usize = 500;
const SSE_BROADCAST_CAPACITY: usize = 256;

static WIN_PATH_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[A-Za-z]:\\[^\s,;\]\x22']+").unwrap());
static UNIX_PATH_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:/(?:Users|home|data|storage|var|tmp|opt|etc)/[^\s,;\]\x22']+)").unwrap());
static STACK_FRAME_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)(?:^\s*Caused by:.*$|\bat\s+[A-Za-z0-9_$.<>]+\([^)\r\n]*\))").unwrap()
});

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Freshness {
    Live,
    Estimated,
    Stale,
    Unknown,
}

/// Per-field observation metadata inside `AccountResourcesSnapshot` (API-03).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceFieldMeta {
    #[serde(with = "super::rfc3339")]
    pub observed_at: DateTime<Utc>,
    pub freshness: Freshness,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DataSource {
    EngineTaskEvent,
    HostMaaState,
    Derived,
    Unavailable,
}

/// Honest observed value wrapper: unobservable fields MUST serialize `value: null` with
/// `freshness: "unknown"` and `source: "unavailable"`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservedField<T> {
    pub value: Option<T>,
    #[serde(default, with = "super::rfc3339_opt")]
    pub observed_at: Option<DateTime<Utc>>,
    pub freshness: Freshness,
    pub source: DataSource,
    pub sequence: Option<u64>,
}

impl<T> ObservedField<T> {
    pub fn unknown() -> Self {
        Self {
            value: None,
            observed_at: None,
            freshness: Freshness::Unknown,
            source: DataSource::Unavailable,
            sequence: None,
        }
    }

    pub fn live(value: T, source: DataSource, sequence: Option<u64>, now: DateTime<Utc>) -> Self {
        Self {
            value: Some(value),
            observed_at: Some(now),
            freshness: Freshness::Live,
            source,
            sequence,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum RunLifecycleStatus {
    #[default]
    Idle,
    Running,
    Paused,
    Stopping,
    Completed,
    Stopped,
    Attention,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchStateSummary {
    pub patch_id: String,
    pub state: PatchLifecycleState,
    pub boundary_seq: Option<u64>,
    #[serde(with = "super::rfc3339")]
    pub updated_at: DateTime<Utc>,
}

/// Sanitized clickable button observed on a blocked modal (index + OCR label; ZERO raw x/y).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModalButtonInfo {
    pub index: u32,
    pub label: String,
}

/// Structured OCR summary of an active blocking modal bound to `sceneEpoch` (T32 / T33).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservedModal {
    pub modal_type: String,
    pub title: String,
    pub body: String,
    #[serde(default)]
    pub buttons: Vec<ModalButtonInfo>,
    pub scene_epoch: u64,
    pub stall_seconds: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub available_snapshot_id: Option<String>,
    #[serde(with = "super::rfc3339")]
    pub observed_at: DateTime<Utc>,
}

/// Watchdog no-progress stall report emitted by the engine (T32).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchdogStallInfo {
    pub reason: String,
    pub stall_seconds: u64,
    pub idle_polls: u32,
    pub last_screen: String,
    pub scene_epoch: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub available_snapshot_id: Option<String>,
    #[serde(with = "super::rfc3339")]
    pub observed_at: DateTime<Utc>,
}

/// Honest device & runtime health snapshot (unknown fields stay strictly `null`, T38 / RC-11).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DeviceHealthSnapshot {
    #[serde(default)]
    pub battery_percent: Option<u8>,
    #[serde(default)]
    pub is_charging: Option<bool>,
    #[serde(default)]
    pub temperature_c: Option<f32>,
    #[serde(default)]
    pub screen_on: Option<bool>,
    #[serde(default)]
    pub keyguard_locked: Option<bool>,
    #[serde(default)]
    pub game_process_alive: Option<bool>,
    #[serde(default)]
    pub transport_kind: Option<String>,
    #[serde(default)]
    pub display_id: Option<i32>,
    #[serde(default)]
    pub capture_health_state: Option<String>,
    #[serde(default)]
    pub virtual_input_faulted: Option<bool>,
    #[serde(default)]
    pub black_frame_detected: Option<bool>,
    #[serde(default)]
    pub consecutive_black_frames: Option<u32>,
    #[serde(default)]
    pub screensaver_active: Option<bool>,
}

/// Honest account resource / inventory / QP / AP snapshot (unknown fields stay strictly `null`, T38).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AccountResourcesSnapshot {
    #[serde(default)]
    pub current_ap: Option<u32>,
    #[serde(default)]
    pub max_ap: Option<u32>,
    #[serde(default)]
    pub command_spells: Option<u8>,
    #[serde(default)]
    pub qp: Option<u64>,
    #[serde(default)]
    pub qp_near_cap: Option<bool>,
    #[serde(default)]
    pub mana_prisms: Option<u64>,
    #[serde(default)]
    pub rare_prisms: Option<u64>,
    #[serde(default)]
    pub sq_balance: Option<u32>,
    #[serde(default)]
    pub apples_by_type: Option<BTreeMap<String, u32>>,
    #[serde(default)]
    pub servant_box_used: Option<u32>,
    #[serde(default)]
    pub servant_box_max: Option<u32>,
    #[serde(default)]
    pub ce_box_used: Option<u32>,
    #[serde(default)]
    pub ce_box_max: Option<u32>,
    #[serde(default)]
    pub last_inventory_full_audit: Option<serde_json::Value>,
    /// Independent observation timestamps & freshness (`live` | `estimated`) per field group (API-03).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub field_meta: BTreeMap<String, ResourceFieldMeta>,
}

/// Host-authoritative snapshot of one instance's current/latest run.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunSnapshot {
    pub instance_id: String,
    pub connected: ObservedField<bool>,
    pub run_id: Option<String>,
    pub native_task_id: Option<i64>,
    pub task_id: Option<String>,
    pub mode: Option<String>,
    pub profile_id: Option<String>,
    pub region: Option<String>,
    pub status: RunLifecycleStatus,
    pub finish_reason: Option<String>,
    pub stop_after_run: ObservedField<bool>,
    pub completed_runs: ObservedField<u64>,
    /// Cumulative refills consumed during this run (`BetweenRuns.refills`), NEVER apple stock.
    pub refills_consumed: ObservedField<u64>,
    pub ce_drops: ObservedField<u64>,
    /// Strictly `null` until dedicated AP observation exists.
    pub current_ap: ObservedField<u64>,
    /// Strictly `null` until dedicated apple stock observation exists.
    pub apple_inventory: ObservedField<serde_json::Value>,
    /// Populated only when engine emits explicit wave/turn telemetry (otherwise strictly `null`).
    pub current_wave: ObservedField<u32>,
    pub current_turn: ObservedField<u32>,
    /// Live frontline servants observed via PartyConfirm / ServantTracker vision (RC-06).
    #[serde(default = "ObservedField::unknown")]
    pub frontline_servants: ObservedField<Vec<FrontlineServantInfo>>,
    /// Most recent detected screen/mode from `FGAA_Detect` (`launcher_detected`) or progress events.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_detected_screen: Option<String>,
    /// Active unknown/blocking modal observed via single-frame OCR (P4-7d / T32).
    #[serde(default)]
    pub active_modal: Option<ObservedModal>,
    /// Active Watchdog no-progress stall info (P4-7d / T32).
    #[serde(default)]
    pub watchdog_stall: Option<WatchdogStallInfo>,
    /// Honest device health telemetry (`value: null` until explicitly reported).
    #[serde(default = "ObservedField::unknown")]
    pub device_health: ObservedField<DeviceHealthSnapshot>,
    /// Honest account resources / QP / SQ / box capacity (`value: null` until explicitly reported).
    #[serde(default = "ObservedField::unknown")]
    pub account_resources: ObservedField<AccountResourcesSnapshot>,
    pub last_boundary_seq: Option<u64>,
    pub last_patch_state: Option<PatchStateSummary>,
    pub epochs: InstanceEpochs,
    pub control_state: ControlState,
    pub last_sequence: u64,
    #[serde(with = "super::rfc3339")]
    pub updated_at: DateTime<Utc>,
}

impl RunSnapshot {
    pub fn empty(instance_id: impl Into<String>) -> Self {
        Self {
            instance_id: instance_id.into(),
            connected: ObservedField::unknown(),
            run_id: None,
            native_task_id: None,
            task_id: None,
            mode: None,
            profile_id: None,
            region: None,
            status: RunLifecycleStatus::Idle,
            finish_reason: None,
            stop_after_run: ObservedField::unknown(),
            completed_runs: ObservedField::unknown(),
            refills_consumed: ObservedField::unknown(),
            ce_drops: ObservedField::unknown(),
            current_ap: ObservedField::unknown(),
            apple_inventory: ObservedField::unknown(),
            current_wave: ObservedField::unknown(),
            current_turn: ObservedField::unknown(),
            frontline_servants: ObservedField::unknown(),
            last_detected_screen: None,
            active_modal: None,
            watchdog_stall: None,
            device_health: ObservedField::unknown(),
            account_resources: ObservedField::unknown(),
            last_boundary_seq: None,
            last_patch_state: None,
            epochs: InstanceEpochs::default(),
            control_state: ControlState::Idle,
            last_sequence: 0,
            updated_at: Utc::now(),
        }
    }
}

/// Sanitized structured event emitted over JSON API and SSE streams.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SanitizedEvent {
    pub event_id: u64,
    pub instance_id: String,
    pub run_id: String,
    pub native_task_id: i64,
    pub sequence: u64,
    pub event_type: String,
    pub code: Option<String>,
    pub summary: serde_json::Value,
    #[serde(with = "super::rfc3339")]
    pub observed_at: DateTime<Utc>,
}

/// Sanitized cross-run incident record indexed by `(profileId, region)` for `/incidents`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SanitizedIncidentRecord {
    pub incident_id: String,
    pub profile_id: String,
    pub region: String,
    pub instance_id: String,
    pub run_id: String,
    pub first_anomaly_code: String,
    pub first_anomaly_step: String,
    pub last_confirmed_step: String,
    pub observed_summary: String,
    #[serde(with = "super::rfc3339")]
    pub occurred_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IncidentPage {
    pub total: usize,
    pub offset: usize,
    pub limit: usize,
    pub items: Vec<SanitizedIncidentRecord>,
}

#[derive(Debug, Clone)]
pub enum SseReplayResult {
    Events(Vec<SanitizedEvent>),
    ResyncRequired {
        oldest_available_id: Option<u64>,
        latest_id: u64,
    },
}

/// Sanitizes untrusted text (anomaly details, notes, error messages) so no secrets, local paths,
/// stack frames, or control characters ever leave the host (Section 4.3 / T23 / T25).
pub fn sanitize_untrusted_text(raw: &str, max_chars: usize) -> String {
    let no_stack = STACK_FRAME_RE.replace_all(raw, "[stack_omitted]");
    let no_win_paths = WIN_PATH_RE.replace_all(&no_stack, "[path_redacted]");
    let no_unix_paths = UNIX_PATH_RE.replace_all(&no_win_paths, "[path_redacted]");
    let no_secrets = redact_audit_text(&no_unix_paths);
    no_secrets
        .chars()
        .map(|c| if c.is_control() && c != ' ' { ' ' } else { c })
        .take(max_chars)
        .collect::<String>()
        .trim()
        .to_string()
}

#[derive(Debug, Default, Clone)]
struct HealthAlertState {
    temp_high: bool,
    black_frame: bool,
    battery_low: bool,
}

struct SnapshotStoreInner {
    snapshots: HashMap<String, RunSnapshot>,
    last_refills_by_resource: HashMap<String, BTreeMap<RefillResource, u64>>,
    last_inventory_full_report: HashMap<String, serde_json::Value>,
    health_alerts: HashMap<String, HealthAlertState>,
    next_event_id: u64,
    replay_buffer: VecDeque<SanitizedEvent>,
    incidents: VecDeque<SanitizedIncidentRecord>,
}

fn push_replay_event_locked(
    inner: &mut SnapshotStoreInner,
    instance_id: &str,
    run_id: &str,
    native_task_id: i64,
    sequence: u64,
    event_type: &str,
    code: Option<String>,
    summary: serde_json::Value,
    now: DateTime<Utc>,
) -> SanitizedEvent {
    let event_id = inner.next_event_id;
    inner.next_event_id += 1;
    let event = SanitizedEvent {
        event_id,
        instance_id: instance_id.to_string(),
        run_id: run_id.to_string(),
        native_task_id,
        sequence,
        event_type: event_type.to_string(),
        code,
        summary,
        observed_at: now,
    };
    if inner.replay_buffer.len() >= MAX_REPLAY_EVENTS {
        inner.replay_buffer.pop_front();
    }
    inner.replay_buffer.push_back(event.clone());
    event
}

fn evaluate_health_alerts_locked(
    inner: &mut SnapshotStoreInner,
    instance_id: &str,
    run_id: Option<&str>,
    native_task_id: i64,
    sequence: u64,
    health: &DeviceHealthSnapshot,
    now: DateTime<Utc>,
) -> Vec<SanitizedEvent> {
    let mut pending: Vec<(&'static str, &'static str, serde_json::Value)> = Vec::new();
    {
        let st = inner
            .health_alerts
            .entry(instance_id.to_string())
            .or_default();
        if let Some(temp_c) = health.temperature_c {
            if !st.temp_high && temp_c >= 44.0 {
                st.temp_high = true;
                pending.push((
                    "temperatureHigh",
                    "TemperatureHigh",
                    serde_json::json!({
                        "temperatureC": temp_c,
                        "thresholdC": 44.0,
                    }),
                ));
            } else if st.temp_high && temp_c <= 41.5 {
                st.temp_high = false;
                pending.push((
                    "temperatureRecovered",
                    "TemperatureRecovered",
                    serde_json::json!({
                        "temperatureC": temp_c,
                        "thresholdC": 41.5,
                    }),
                ));
            }
        }
        match health.black_frame_detected {
            Some(true) if !st.black_frame => {
                st.black_frame = true;
                pending.push((
                    "blackFrameDetected",
                    "BlackFrameDetected",
                    serde_json::json!({
                        "consecutiveBlackFrames": health.consecutive_black_frames,
                        "displayId": health.display_id,
                        "transportKind": health.transport_kind,
                    }),
                ));
            }
            Some(false) => {
                st.black_frame = false;
            }
            _ => {}
        }
        if let Some(batt) = health.battery_percent {
            if !st.battery_low && batt <= 20 && health.is_charging == Some(false) {
                st.battery_low = true;
                pending.push((
                    "batteryLow",
                    "BatteryLow",
                    serde_json::json!({
                        "batteryPercent": batt,
                        "isCharging": false,
                        "thresholdPercent": 20,
                    }),
                ));
            } else if st.battery_low && (batt > 25 || health.is_charging == Some(true)) {
                st.battery_low = false;
            }
        }
    }

    let rid = run_id.unwrap_or("");
    let mut emitted = Vec::with_capacity(pending.len());
    for (event_type, code, summary) in pending {
        emitted.push(push_replay_event_locked(
            inner,
            instance_id,
            rid,
            native_task_id,
            sequence,
            event_type,
            Some(code.to_string()),
            summary,
            now,
        ));
    }
    emitted
}

fn extract_inventory_burn_count(report: &serde_json::Map<String, serde_json::Value>) -> u64 {
    report
        .get("burnedCount")
        .or_else(|| report.get("clearedCount"))
        .or_else(|| report.get("soldCount"))
        .or_else(|| report.get("selectedCount"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0)
}

fn parse_freshness_str(raw: Option<&str>) -> Freshness {
    match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("estimated") => Freshness::Estimated,
        Some("stale") => Freshness::Stale,
        Some("unknown") => Freshness::Unknown,
        _ => Freshness::Live,
    }
}

fn sanitize_quest_entries_json(raw: Option<&serde_json::Value>) -> Vec<serde_json::Value> {
    let Some(arr) = raw.and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in arr.iter().take(20) {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let title = obj
            .get("title")
            .and_then(|v| v.as_str())
            .map(|s| sanitize_untrusted_text(s, 120))
            .unwrap_or_default();
        let center_x = obj
            .get("centerX")
            .or_else(|| obj.get("clickX"))
            .and_then(|v| v.as_f64())
            .map(|n| n.clamp(0.0, 1.0))
            .unwrap_or(0.5);
        let center_y = obj
            .get("centerY")
            .or_else(|| obj.get("clickY"))
            .and_then(|v| v.as_f64())
            .map(|n| n.clamp(0.0, 1.0))
            .unwrap_or(0.5);
        let mut entry = serde_json::Map::new();
        entry.insert("title".into(), serde_json::json!(title));
        if let Some(ap) = obj.get("apCost").and_then(|v| v.as_u64()) {
            entry.insert("apCost".into(), serde_json::json!(ap.min(u64::from(u32::MAX)) as u32));
        }
        if let Some(rem) = obj.get("remainingCount").and_then(|v| v.as_u64()) {
            entry.insert("remainingCount".into(), serde_json::json!(rem));
        }
        if let Some(hp) = obj.get("raidRemainingHp").and_then(|v| v.as_u64()) {
            entry.insert("raidRemainingHp".into(), serde_json::json!(hp));
        }
        entry.insert("centerX".into(), serde_json::json!(center_x));
        entry.insert("centerY".into(), serde_json::json!(center_y));
        if let Some(vis) = obj.get("isFullyVisible").and_then(|v| v.as_bool()) {
            entry.insert("isFullyVisible".into(), serde_json::json!(vis));
        }
        out.push(serde_json::Value::Object(entry));
    }
    out
}

fn merge_account_resources(
    existing: &mut AccountResourcesSnapshot,
    incoming: &AccountResourcesSnapshot,
    now: DateTime<Utc>,
) {
    let pick_meta = |key: &str| {
        incoming
            .field_meta
            .get(key)
            .cloned()
            .unwrap_or(ResourceFieldMeta {
                observed_at: now,
                freshness: Freshness::Live,
            })
    };
    let mut ap_updated = false;
    if let Some(v) = incoming.current_ap {
        existing.current_ap = Some(v);
        ap_updated = true;
    }
    if let Some(v) = incoming.max_ap {
        existing.max_ap = Some(v);
        ap_updated = true;
    }
    if ap_updated {
        existing.field_meta.insert("ap".into(), pick_meta("ap"));
    }
    if let Some(v) = incoming.command_spells {
        existing.command_spells = Some(v);
        existing
            .field_meta
            .insert("commandSpells".into(), pick_meta("commandSpells"));
    }
    let mut qp_updated = false;
    if let Some(v) = incoming.qp {
        existing.qp = Some(v);
        qp_updated = true;
    }
    if let Some(v) = incoming.qp_near_cap {
        existing.qp_near_cap = Some(v);
        qp_updated = true;
    }
    if qp_updated {
        existing.field_meta.insert("qp".into(), pick_meta("qp"));
    }
    if let Some(v) = incoming.mana_prisms {
        existing.mana_prisms = Some(v);
        existing
            .field_meta
            .insert("manaPrisms".into(), pick_meta("manaPrisms"));
    }
    if let Some(v) = incoming.rare_prisms {
        existing.rare_prisms = Some(v);
        existing
            .field_meta
            .insert("rarePrisms".into(), pick_meta("rarePrisms"));
    }
    if let Some(v) = incoming.sq_balance {
        existing.sq_balance = Some(v);
        existing
            .field_meta
            .insert("sqBalance".into(), pick_meta("sqBalance"));
    }
    if let Some(ref apples) = incoming.apples_by_type {
        let merged = existing.apples_by_type.get_or_insert_with(BTreeMap::new);
        for (k, &v) in apples {
            merged.insert(k.clone(), v);
        }
        existing
            .field_meta
            .insert("applesByType".into(), pick_meta("applesByType"));
    }
    let mut servant_box_updated = false;
    if let Some(v) = incoming.servant_box_used {
        existing.servant_box_used = Some(v);
        servant_box_updated = true;
    }
    if let Some(v) = incoming.servant_box_max {
        existing.servant_box_max = Some(v);
        servant_box_updated = true;
    }
    if servant_box_updated {
        existing
            .field_meta
            .insert("servantBox".into(), pick_meta("servantBox"));
    }
    let mut ce_box_updated = false;
    if let Some(v) = incoming.ce_box_used {
        existing.ce_box_used = Some(v);
        ce_box_updated = true;
    }
    if let Some(v) = incoming.ce_box_max {
        existing.ce_box_max = Some(v);
        ce_box_updated = true;
    }
    if ce_box_updated {
        existing
            .field_meta
            .insert("ceBox".into(), pick_meta("ceBox"));
    }
    if let Some(ref audit) = incoming.last_inventory_full_audit {
        existing.last_inventory_full_audit = Some(audit.clone());
        existing.field_meta.insert(
            "lastInventoryFullAudit".into(),
            pick_meta("lastInventoryFullAudit"),
        );
    }
}

pub(crate) fn parse_refill_resource_name(raw: &str) -> Option<RefillResource> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "sq" | "saintquartz" | "saint_quartz" => Some(RefillResource::Sq),
        "gold" | "golden" => Some(RefillResource::Gold),
        "silver" => Some(RefillResource::Silver),
        "bronze" => Some(RefillResource::Bronze),
        "copper" => Some(RefillResource::Copper),
        _ => None,
    }
}

pub(crate) fn format_inventory_full_summary(
    report: &serde_json::Map<String, serde_json::Value>,
) -> String {
    let full_kind = report
        .get("fullKind")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| {
            match report
                .get("kind")
                .and_then(|v| v.as_str())
                .unwrap_or("unknown")
                .trim()
                .to_ascii_lowercase()
                .as_str()
            {
                "servant" => "servant_full".to_string(),
                "craft_essence" | "ce" => "ce_full".to_string(),
                _ => "unknown_full".to_string(),
            }
        });
    let action = report
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("stop");
    let configured_servant = report
        .get("configuredServantAction")
        .and_then(|v| v.as_str());
    let configured_ce = report
        .get("configuredCeAction")
        .and_then(|v| v.as_str());
    let outcome = report
        .get("outcome")
        .and_then(|v| v.as_str())
        .unwrap_or("stopped");
    let reason = report
        .get("reason")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let mut parts = vec![
        format!("fullKind={}", sanitize_untrusted_text(&full_kind, 32)),
        format!("action={}", sanitize_untrusted_text(action, 32)),
    ];
    if let Some(sa) = configured_servant {
        parts.push(format!(
            "configuredServantAction={}",
            sanitize_untrusted_text(sa, 32)
        ));
    }
    if let Some(ca) = configured_ce {
        parts.push(format!(
            "configuredCeAction={}",
            sanitize_untrusted_text(ca, 32)
        ));
    }
    parts.push(format!("outcome={}", sanitize_untrusted_text(outcome, 32)));
    if !reason.trim().is_empty() {
        parts.push(format!("reason={}", sanitize_untrusted_text(reason, 64)));
    }
    sanitize_untrusted_text(&parts.join(" "), 240)
}

#[allow(clippy::too_many_arguments)]
fn reconcile_refill_deltas(
    prev_total: u64,
    next_total: u64,
    payload: &serde_json::Map<String, serde_json::Value>,
    default_refill_resource: Option<RefillResource>,
    last_by_res: &mut BTreeMap<RefillResource, u64>,
    ledger: Option<&CampaignLedgerStore>,
    observed_refills: &mut Vec<(Option<RefillResource>, u32)>,
) {
    let total_delta = next_total.saturating_sub(prev_total);
    let mut accounted_delta = 0u64;

    if let Some(by_res) = payload.get("refillsByResource").and_then(|v| v.as_object()) {
        for (key, val) in by_res {
            let Some(res) = parse_refill_resource_name(key) else {
                continue;
            };
            let Some(count) = val.as_u64() else {
                continue;
            };
            let prev_res = last_by_res.get(&res).copied().unwrap_or(0);
            if count > prev_res {
                let d = count - prev_res;
                last_by_res.insert(res, count);
                accounted_delta = accounted_delta.saturating_add(d);
                if let Some(led) = ledger {
                    led.record_refill_consumed(res, d);
                }
                observed_refills.push((Some(res), d.min(u64::from(u32::MAX)) as u32));
            }
        }
    } else if let Some(sq_total) = payload.get("sqRefills").and_then(|v| v.as_u64()) {
        let prev_sq = last_by_res.get(&RefillResource::Sq).copied().unwrap_or(0);
        if sq_total > prev_sq {
            let d = sq_total - prev_sq;
            last_by_res.insert(RefillResource::Sq, sq_total);
            accounted_delta = accounted_delta.saturating_add(d);
            if let Some(led) = ledger {
                led.record_refill_consumed(RefillResource::Sq, d);
            }
            observed_refills.push((Some(RefillResource::Sq), d.min(u64::from(u32::MAX)) as u32));
        }
    }

    let remaining_delta = total_delta.saturating_sub(accounted_delta);
    if remaining_delta > 0 {
        let explicit_res = payload
            .get("lastRefillResource")
            .or_else(|| payload.get("refillResource"))
            .and_then(|v| v.as_str())
            .and_then(parse_refill_resource_name);
        let chosen = explicit_res.or(default_refill_resource);
        if let Some(res) = chosen {
            let entry = last_by_res.entry(res).or_insert(0);
            *entry = entry.saturating_add(remaining_delta);
            if let Some(led) = ledger {
                led.record_refill_consumed(res, remaining_delta);
            }
            observed_refills.push((Some(res), remaining_delta.min(u64::from(u32::MAX)) as u32));
        } else {
            if let Some(led) = ledger {
                led.record_unclassified_apple_refill(remaining_delta);
            }
            observed_refills.push((None, remaining_delta.min(u64::from(u32::MAX)) as u32));
        }
    }
}

/// Host-authoritative snapshot store & SSE event bus.
pub struct RunSnapshotStore {
    inner: RwLock<SnapshotStoreInner>,
    tx: broadcast::Sender<SanitizedEvent>,
}

impl Default for RunSnapshotStore {
    fn default() -> Self {
        Self::new()
    }
}

impl RunSnapshotStore {
    pub fn new() -> Self {
        let (tx, _rx) = broadcast::channel(SSE_BROADCAST_CAPACITY);
        Self {
            inner: RwLock::new(SnapshotStoreInner {
                snapshots: HashMap::new(),
                last_refills_by_resource: HashMap::new(),
                last_inventory_full_report: HashMap::new(),
                health_alerts: HashMap::new(),
                next_event_id: 1,
                replay_buffer: VecDeque::with_capacity(MAX_REPLAY_EVENTS),
                incidents: VecDeque::with_capacity(MAX_INCIDENTS_ARCHIVE),
            }),
            tx,
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<SanitizedEvent> {
        self.tx.subscribe()
    }

    /// Returns the latest monotonic event ID assigned on the bus (`0` if no events yet).
    pub fn latest_event_id(&self) -> u64 {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        guard.next_event_id.saturating_sub(1)
    }

    /// Replays events strictly after `last_event_id` for SSE `Last-Event-ID`.
    /// Returns `ResyncRequired` when the requested ID fell out of the bounded ring.
    pub fn replay_since(&self, last_event_id: u64) -> SseReplayResult {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let latest_id = guard.next_event_id.saturating_sub(1);
        if last_event_id >= latest_id {
            return SseReplayResult::Events(Vec::new());
        }
        let Some(oldest) = guard.replay_buffer.front().map(|e| e.event_id) else {
            return SseReplayResult::ResyncRequired {
                oldest_available_id: None,
                latest_id,
            };
        };
        if last_event_id + 1 < oldest {
            return SseReplayResult::ResyncRequired {
                oldest_available_id: Some(oldest),
                latest_id,
            };
        }
        let events = guard
            .replay_buffer
            .iter()
            .filter(|e| e.event_id > last_event_id)
            .cloned()
            .collect();
        SseReplayResult::Events(events)
    }

    pub fn get_snapshot(
        &self,
        instance_id: &str,
        arbiter: Option<&RunControlArbiter>,
    ) -> RunSnapshot {
        let mut snap = {
            let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
            guard
                .snapshots
                .get(instance_id)
                .cloned()
                .unwrap_or_else(|| RunSnapshot::empty(instance_id))
        };
        if let Some(arb) = arbiter {
            let summary = arb.summary(instance_id);
            snap.epochs = summary.epochs;
            snap.control_state = summary.control_state;
        }
        snap
    }

    pub fn list_snapshots(&self, arbiter: Option<&RunControlArbiter>) -> Vec<RunSnapshot> {
        let ids: Vec<String> = {
            let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
            guard.snapshots.keys().cloned().collect()
        };
        ids.into_iter()
            .map(|id| self.get_snapshot(&id, arbiter))
            .collect()
    }

    /// Updates connection / profile scope metadata from host `MaaState`.
    pub fn update_host_metadata(
        &self,
        instance_id: &str,
        connected: bool,
        profile_id: Option<String>,
        region: Option<String>,
    ) {
        let now = Utc::now();
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let snap = guard
            .snapshots
            .entry(instance_id.to_string())
            .or_insert_with(|| RunSnapshot::empty(instance_id));
        snap.connected = ObservedField::live(connected, DataSource::HostMaaState, None, now);
        if let Some(pid) = profile_id {
            snap.profile_id = Some(sanitize_untrusted_text(&pid, 80));
        }
        if let Some(reg) = region {
            snap.region = Some(sanitize_untrusted_text(&reg, 16));
        }
        snap.updated_at = now;
    }

    /// Clears any active modal / watchdog stall on `instance_id` and bumps `sceneEpoch`.
    pub fn clear_active_modal(&self, instance_id: &str, arbiter: Option<&RunControlArbiter>) {
        let now = Utc::now();
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let snap = guard
            .snapshots
            .entry(instance_id.to_string())
            .or_insert_with(|| RunSnapshot::empty(instance_id));
        let had_modal = snap.active_modal.take().is_some() || snap.watchdog_stall.take().is_some();
        if had_modal {
            if let Some(arb) = arbiter {
                arb.bump_scene_epoch(instance_id);
                snap.epochs = arb.epochs(instance_id);
            }
            snap.updated_at = now;
        }
    }

    /// Updates host-reported device health telemetry (unknown sub-fields remain `None`),
    /// evaluates health alert thresholds (API-07), and emits any triggered alerts onto the
    /// replay buffer + broadcast channel.
    pub fn update_device_health(
        &self,
        instance_id: &str,
        health: DeviceHealthSnapshot,
    ) -> Vec<SanitizedEvent> {
        let now = Utc::now();
        let emitted = {
            let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
            let (run_id, native_task_id, seq) = {
                let snap = guard
                    .snapshots
                    .entry(instance_id.to_string())
                    .or_insert_with(|| RunSnapshot::empty(instance_id));
                snap.device_health =
                    ObservedField::live(health.clone(), DataSource::HostMaaState, None, now);
                snap.updated_at = now;
                (
                    snap.run_id.clone(),
                    snap.native_task_id.unwrap_or(0),
                    snap.last_sequence,
                )
            };
            evaluate_health_alerts_locked(
                &mut guard,
                instance_id,
                run_id.as_deref(),
                native_task_id,
                seq,
                &health,
                now,
            )
        };
        for evt in &emitted {
            let _ = self.tx.send(evt.clone());
        }
        emitted
    }

    /// Merges observed account resources / AP / QP / SQ / box capacity into the existing snapshot,
    /// preserving previously observed groups and tracking per-group `field_meta` (API-03).
    pub fn update_account_resources(&self, instance_id: &str, resources: AccountResourcesSnapshot) {
        let now = Utc::now();
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let snap = guard
            .snapshots
            .entry(instance_id.to_string())
            .or_insert_with(|| RunSnapshot::empty(instance_id));
        let mut merged = snap.account_resources.value.clone().unwrap_or_default();
        merge_account_resources(&mut merged, &resources, now);
        if let Some(ap) = merged.current_ap {
            snap.current_ap = ObservedField::live(u64::from(ap), DataSource::HostMaaState, None, now);
        }
        if let Some(ref apples) = merged.apples_by_type {
            if let Ok(val) = serde_json::to_value(apples) {
                snap.apple_inventory = ObservedField::live(val, DataSource::HostMaaState, None, now);
            }
        }
        snap.account_resources =
            ObservedField::live(merged, DataSource::HostMaaState, None, now);
        snap.updated_at = now;
    }

    /// Reduces a raw stdout line from the Kotlin engine BEFORE GUI emission.
    /// Ignores non-protocol lines completely (zero raw stdout storage!).
    pub fn observe_task_event_line(
        &self,
        instance_id: &str,
        line: &str,
        arbiter: Option<&RunControlArbiter>,
    ) -> Option<SanitizedEvent> {
        self.observe_task_event_line_with_sinks(instance_id, line, arbiter, None, None)
    }

    /// Reduces a raw stdout line from the Kotlin engine, also updating `RecentTracesStore` and
    /// `CampaignLedgerStore` when supplied by `AgentConsoleRuntime` (P4-7d).
    pub fn observe_task_event_line_with_sinks(
        &self,
        instance_id: &str,
        line: &str,
        arbiter: Option<&RunControlArbiter>,
        traces: Option<&RecentTracesStore>,
        ledger: Option<&CampaignLedgerStore>,
    ) -> Option<SanitizedEvent> {
        self.observe_task_event_line_full(instance_id, line, arbiter, traces, ledger, None)
            .map(|(evt, _)| evt)
    }

    /// Full host reduction entry point returning `(SanitizedEvent, observed_refills)` so the
    /// runtime can immediately synchronize `TaskResourceBudget::record_observed_refill` (RC-07).
    pub fn observe_task_event_line_full(
        &self,
        instance_id: &str,
        line: &str,
        arbiter: Option<&RunControlArbiter>,
        traces: Option<&RecentTracesStore>,
        ledger: Option<&CampaignLedgerStore>,
        default_refill_resource: Option<RefillResource>,
    ) -> Option<(SanitizedEvent, Vec<(Option<RefillResource>, u32)>)> {
        let (evt, refills, _alerts) = self.observe_task_event_line_with_alerts(
            instance_id,
            line,
            arbiter,
            traces,
            ledger,
            default_refill_resource,
        )?;
        Some((evt, refills))
    }

    /// Full host reduction entry point returning `(SanitizedEvent, observed_refills, health_alerts)`
    /// so the runtime can synchronize budgets, optimistic SQ decrements, and local webhooks (API-03/07).
    pub fn observe_task_event_line_with_alerts(
        &self,
        instance_id: &str,
        line: &str,
        arbiter: Option<&RunControlArbiter>,
        traces: Option<&RecentTracesStore>,
        ledger: Option<&CampaignLedgerStore>,
        default_refill_resource: Option<RefillResource>,
    ) -> Option<(
        SanitizedEvent,
        Vec<(Option<RefillResource>, u32)>,
        Vec<SanitizedEvent>,
    )> {
        if line.len() > 131_072 {
            return None;
        }
        let value: serde_json::Value = serde_json::from_str(line).ok()?;
        if value.get("protocol").and_then(|v| v.as_u64()) != Some(1) {
            return None;
        }
        let event_type = value.get("event").and_then(|v| v.as_str())?;
        let run_id = value.get("runId").and_then(|v| v.as_str())?;
        if run_id.len() != 36 {
            return None;
        }
        let native_task_id = value.get("nativeTaskId").and_then(|v| v.as_i64())?;
        let sequence = value.get("sequence").and_then(|v| v.as_u64())?;
        if sequence == 0 {
            return None;
        }
        let payload = value.get("payload")?.as_object()?;
        let now = Utc::now();

        let (sanitized_code, sanitized_summary, observed_refills, health_alerts) = self
            .apply_event_to_snapshot(
                instance_id,
                run_id,
                native_task_id,
                sequence,
                event_type,
                payload,
                arbiter,
                traces,
                ledger,
                default_refill_resource,
                now,
            )?;

        let event = {
            let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
            push_replay_event_locked(
                &mut guard,
                instance_id,
                run_id,
                native_task_id,
                sequence,
                event_type,
                sanitized_code,
                sanitized_summary,
                now,
            )
        };

        let _ = self.tx.send(event.clone());
        for alert in &health_alerts {
            let _ = self.tx.send(alert.clone());
        }
        Some((event, observed_refills, health_alerts))
    }

    #[allow(clippy::too_many_arguments)]
    fn apply_event_to_snapshot(
        &self,
        instance_id: &str,
        run_id: &str,
        native_task_id: i64,
        sequence: u64,
        event_type: &str,
        payload: &serde_json::Map<String, serde_json::Value>,
        arbiter: Option<&RunControlArbiter>,
        traces: Option<&RecentTracesStore>,
        ledger: Option<&CampaignLedgerStore>,
        default_refill_resource: Option<RefillResource>,
        now: DateTime<Utc>,
    ) -> Option<(
        Option<String>,
        serde_json::Value,
        Vec<(Option<RefillResource>, u32)>,
        Vec<SanitizedEvent>,
    )> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let mut pending_health_for_alerts: Option<DeviceHealthSnapshot> = None;
        let SnapshotStoreInner {
            ref mut snapshots,
            ref mut last_refills_by_resource,
            ref mut last_inventory_full_report,
            ref mut incidents,
            ..
        } = *guard;
        let snap = snapshots
            .entry(instance_id.to_string())
            .or_insert_with(|| RunSnapshot::empty(instance_id));

        let mut incident_to_archive: Option<SanitizedIncidentRecord> = None;
        let mut observed_refills: Vec<(Option<RefillResource>, u32)> = Vec::new();

        let result = match event_type {
            "started" => {
                let mode_opt = payload
                    .get("mode")
                    .and_then(|v| v.as_str())
                    .map(|s| sanitize_untrusted_text(s, 40));
                if matches!(mode_opt.as_deref(), Some("Detect") | Some("SkipStory")) {
                    snap.last_sequence = sequence;
                    snap.updated_at = now;
                    (
                        Some("Started".to_string()),
                        serde_json::json!({
                            "taskId": payload.get("taskId").and_then(|v| v.as_str()).map(|s| sanitize_untrusted_text(s, 80)),
                            "mode": mode_opt,
                        }),
                    )
                } else {
                    snap.run_id = Some(run_id.to_string());
                    snap.native_task_id = Some(native_task_id);
                    snap.task_id = payload
                        .get("taskId")
                        .and_then(|v| v.as_str())
                        .map(|s| sanitize_untrusted_text(s, 80));
                    snap.mode = mode_opt;
                    snap.status = RunLifecycleStatus::Running;
                    snap.finish_reason = None;
                    snap.stop_after_run =
                        ObservedField::live(false, DataSource::EngineTaskEvent, Some(sequence), now);
                    // Reset per-run counters to honest Unknown until observed.
                    snap.completed_runs = ObservedField::unknown();
                    snap.refills_consumed = ObservedField::unknown();
                    snap.ce_drops = ObservedField::unknown();
                    snap.current_ap = ObservedField::unknown();
                    snap.apple_inventory = ObservedField::unknown();
                    snap.current_wave = ObservedField::unknown();
                    snap.current_turn = ObservedField::unknown();
                    snap.frontline_servants = ObservedField::unknown();
                    snap.active_modal = None;
                    snap.watchdog_stall = None;
                    snap.last_boundary_seq = None;
                    snap.last_patch_state = None;
                    snap.last_sequence = sequence;
                    snap.updated_at = now;
                    last_refills_by_resource.remove(instance_id);
                    last_inventory_full_report.remove(instance_id);
                    if let Some(arb) = arbiter {
                        snap.epochs = arb.on_run_started(instance_id, run_id);
                        snap.control_state = ControlState::Normal;
                    }
                    (
                        Some("Started".to_string()),
                        serde_json::json!({
                            "taskId": snap.task_id,
                            "mode": snap.mode,
                        }),
                    )
                }
            }
            "finished" => {
                let status_str = payload.get("status").and_then(|v| v.as_str()).unwrap_or("failed");
                let reason = payload
                    .get("reason")
                    .and_then(|v| v.as_str())
                    .map(|s| sanitize_untrusted_text(s, 128));
                if reason.as_deref() == Some("launcher_detected") {
                    let details = payload.get("details");
                    let detected_mode = details
                        .and_then(|v| v.get("mode"))
                        .and_then(|v| v.as_str())
                        .map(|s| sanitize_untrusted_text(s, 48));
                    let screen_kind = details
                        .and_then(|v| v.get("screenKind"))
                        .and_then(|v| v.as_str())
                        .map(|s| sanitize_untrusted_text(s, 48));
                    let skip_button_available = details
                        .and_then(|v| {
                            v.get("skipButtonAvailable")
                                .or_else(|| v.get("storySkipVisible"))
                        })
                        .and_then(|v| v.as_bool());
                    let quest_entries =
                        sanitize_quest_entries_json(details.and_then(|v| v.get("questEntries")));
                    if let Some(ref dm) = detected_mode {
                        snap.last_detected_screen = Some(dm.clone());
                    }
                    snap.last_sequence = sequence;
                    snap.updated_at = now;
                    (
                        Some("Finished".to_string()),
                        serde_json::json!({
                            "status": status_str,
                            "reason": reason,
                            "detectedMode": detected_mode,
                            "screenKind": screen_kind,
                            "skipButtonAvailable": skip_button_available,
                            "questEntries": quest_entries,
                        }),
                    )
                } else if matches!(
                    reason.as_deref(),
                    Some("story_skipped")
                        | Some("not_on_story_screen")
                        | Some("skip_confirm_not_verified")
                ) {
                    let details = payload.get("details");
                    let skipped = details
                        .and_then(|v| v.get("skipped"))
                        .and_then(|v| v.as_bool())
                        .unwrap_or(reason.as_deref() == Some("story_skipped"));
                    let previous_screen_kind = details
                        .and_then(|v| v.get("previousScreenKind"))
                        .and_then(|v| v.as_str())
                        .map(|s| sanitize_untrusted_text(s, 48));
                    let screen_kind = details
                        .and_then(|v| v.get("screenKind"))
                        .and_then(|v| v.as_str())
                        .map(|s| sanitize_untrusted_text(s, 48));
                    let detected_mode = details
                        .and_then(|v| v.get("mode"))
                        .and_then(|v| v.as_str())
                        .map(|s| sanitize_untrusted_text(s, 48));
                    let quest_entries =
                        sanitize_quest_entries_json(details.and_then(|v| v.get("questEntries")));
                    snap.last_sequence = sequence;
                    snap.updated_at = now;
                    (
                        Some("Finished".to_string()),
                        serde_json::json!({
                            "status": status_str,
                            "reason": reason,
                            "skipped": skipped,
                            "previousScreenKind": previous_screen_kind,
                            "screenKind": screen_kind,
                            "detectedMode": detected_mode,
                            "questEntries": quest_entries,
                        }),
                    )
                } else {
                    snap.status = match status_str {
                        "completed" => RunLifecycleStatus::Completed,
                        "stopped" => RunLifecycleStatus::Stopped,
                        "attention" => RunLifecycleStatus::Attention,
                        _ => RunLifecycleStatus::Failed,
                    };
                    snap.finish_reason = reason.clone();
                    // RC-04/RC-09: Clear active modal/stall without unsolicited host sceneEpoch bump.
                    snap.active_modal = None;
                    snap.watchdog_stall = None;
                    snap.last_sequence = sequence;
                    snap.updated_at = now;

                    let mut inv_full_summary: Option<String> = None;

                    if let Some(details) = payload.get("details").and_then(|v| v.as_object()) {
                        if let Some(battle) = details.get("battle").and_then(|v| v.as_object()) {
                            let prev_runs = snap.completed_runs.value.unwrap_or(0);
                            let prev_refills = snap.refills_consumed.value.unwrap_or(0);
                            let prev_ces = snap.ce_drops.value.unwrap_or(0);

                            let mut run_delta = 0u64;
                            let mut ce_delta = 0u64;

                            if let Some(runs) = battle
                                .get("runs")
                                .or_else(|| battle.get("timesRan"))
                                .and_then(|v| v.as_u64())
                            {
                                let next_runs = runs.max(prev_runs);
                                run_delta = next_runs.saturating_sub(prev_runs);
                                snap.completed_runs = ObservedField::live(
                                    next_runs,
                                    DataSource::EngineTaskEvent,
                                    Some(sequence),
                                    now,
                                );
                            }
                            if let Some(ces) = battle
                                .get("ceDrops")
                                .or_else(|| battle.get("ceDropCount"))
                                .and_then(|v| v.as_u64())
                            {
                                let next_ces = ces.max(prev_ces);
                                ce_delta = next_ces.saturating_sub(prev_ces);
                                snap.ce_drops = ObservedField::live(
                                    next_ces,
                                    DataSource::EngineTaskEvent,
                                    Some(sequence),
                                    now,
                                );
                            }
                            let materials_map: Option<HashMap<String, u64>> = battle
                                .get("materials")
                                .and_then(|v| v.as_object())
                                .map(|obj| {
                                    obj.iter()
                                        .filter_map(|(k, v)| v.as_u64().map(|n| (k.clone(), n)))
                                        .collect()
                                })
                                .filter(|m: &HashMap<String, u64>| !m.is_empty());

                            if let Some(led) = ledger {
                                if run_delta > 0 || ce_delta > 0 || materials_map.is_some() {
                                    led.record_run_completed(
                                        snap.task_id.as_deref(),
                                        run_delta,
                                        ce_delta,
                                        materials_map.as_ref(),
                                    );
                                }
                                let elapsed_secs = battle
                                    .get("elapsedSeconds")
                                    .or_else(|| battle.get("durationSecs"))
                                    .and_then(|v| v.as_u64())
                                    .or_else(|| {
                                        battle
                                            .get("elapsedMs")
                                            .and_then(|v| v.as_u64())
                                            .map(|ms| ms / 1000)
                                    })
                                    .unwrap_or(0);
                                if elapsed_secs > 0 {
                                    led.record_elapsed_secs(elapsed_secs);
                                }
                            }

                            if let Some(refills) = battle
                                .get("refills")
                                .or_else(|| battle.get("timesRefilled"))
                                .and_then(|v| v.as_u64())
                            {
                                let next_refills = refills.max(prev_refills);
                                snap.refills_consumed = ObservedField::live(
                                    next_refills,
                                    DataSource::EngineTaskEvent,
                                    Some(sequence),
                                    now,
                                );
                                let by_res_entry = last_refills_by_resource
                                    .entry(instance_id.to_string())
                                    .or_default();
                                reconcile_refill_deltas(
                                    prev_refills,
                                    next_refills,
                                    battle,
                                    default_refill_resource,
                                    by_res_entry,
                                    ledger,
                                    &mut observed_refills,
                                );
                            }
                        }

                        if let Some(inv) = details.get("inventoryFull").and_then(|v| v.as_object()) {
                            let summary = format_inventory_full_summary(inv);
                            inv_full_summary = Some(summary);
                            let inv_val = serde_json::Value::Object(inv.clone());
                            last_inventory_full_report
                                .insert(instance_id.to_string(), inv_val.clone());
                            let mut acct = snap
                                .account_resources
                                .value
                                .clone()
                                .unwrap_or_default();
                            acct.last_inventory_full_audit = Some(inv_val);
                            acct.field_meta.insert(
                                "lastInventoryFullAudit".into(),
                                ResourceFieldMeta {
                                    observed_at: now,
                                    freshness: Freshness::Live,
                                },
                            );
                            snap.account_resources = ObservedField::live(
                                acct,
                                DataSource::EngineTaskEvent,
                                Some(sequence),
                                now,
                            );
                            if let Some(led) = ledger {
                                let burned = extract_inventory_burn_count(inv);
                                if burned > 0 {
                                    led.record_auto_burns(burned);
                                }
                            }
                        }

                        if let Some(inc) = details.get("incident").and_then(|v| v.as_object()) {
                            let profile_id = snap
                                .profile_id
                                .clone()
                                .unwrap_or_else(|| "local-default".to_string());
                            let region = snap
                                .region
                                .clone()
                                .unwrap_or_else(|| "unknown".to_string());
                            let first_code = sanitize_untrusted_text(
                                inc.get("firstAnomalyCode")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("unknown"),
                                80,
                            );
                            let mut obs = sanitize_untrusted_text(
                                inc.get("observed")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or(""),
                                256,
                            );
                            let inv_summary_for_inc = inv_full_summary.clone().or_else(|| {
                                if first_code == "inventory_full"
                                    || reason.as_deref() == Some("inventory_full")
                                {
                                    last_inventory_full_report
                                        .get(instance_id)
                                        .and_then(|v| v.as_object())
                                        .map(format_inventory_full_summary)
                                } else {
                                    None
                                }
                            });
                            if let Some(extra) = inv_summary_for_inc {
                                if obs.is_empty() {
                                    obs = extra;
                                } else if !obs.contains(&extra) {
                                    obs = sanitize_untrusted_text(&format!("{obs}; {extra}"), 256);
                                }
                            }
                            incident_to_archive = Some(SanitizedIncidentRecord {
                                incident_id: format!("inc-{}", Uuid::new_v4().simple()),
                                profile_id,
                                region,
                                instance_id: instance_id.to_string(),
                                run_id: run_id.to_string(),
                                first_anomaly_code: first_code,
                                first_anomaly_step: sanitize_untrusted_text(
                                    inc.get("firstAnomalyStep")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("unknown"),
                                    80,
                                ),
                                last_confirmed_step: sanitize_untrusted_text(
                                    inc.get("lastConfirmedStep")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("unknown"),
                                    80,
                                ),
                                observed_summary: obs,
                                occurred_at: now,
                            });
                        }
                    }

                    if incident_to_archive.is_none() && reason.as_deref() == Some("inventory_full") {
                        let summary = inv_full_summary.or_else(|| {
                            last_inventory_full_report
                                .get(instance_id)
                                .and_then(|v| v.as_object())
                                .map(format_inventory_full_summary)
                        })
                        .unwrap_or_else(|| "fullKind=unknown_full action=stop".to_string());
                        incident_to_archive = Some(SanitizedIncidentRecord {
                            incident_id: format!("inc-{}", Uuid::new_v4().simple()),
                            profile_id: snap
                                .profile_id
                                .clone()
                                .unwrap_or_else(|| "local-default".to_string()),
                            region: snap
                                .region
                                .clone()
                                .unwrap_or_else(|| "unknown".to_string()),
                            instance_id: instance_id.to_string(),
                            run_id: run_id.to_string(),
                            first_anomaly_code: "inventory_full".to_string(),
                            first_anomaly_step: "after_selecting_quest".to_string(),
                            last_confirmed_step: "inventory_full_detected".to_string(),
                            observed_summary: sanitize_untrusted_text(&summary, 256),
                            occurred_at: now,
                        });
                    }

                    if let Some(arb) = arbiter {
                        arb.on_run_finished(instance_id);
                        let s = arb.summary(instance_id);
                        snap.epochs = s.epochs;
                        snap.control_state = s.control_state;
                    }
                    (
                        Some("Finished".to_string()),
                        serde_json::json!({
                            "status": status_str,
                            "reason": reason,
                            "completedRuns": snap.completed_runs.value,
                            "refillsConsumed": snap.refills_consumed.value,
                        }),
                    )
                }
            }
            "runState" => {
                let state = payload.get("state").and_then(|v| v.as_str())?;
                let reason = payload
                    .get("reason")
                    .and_then(|v| v.as_str())
                    .map(|s| sanitize_untrusted_text(s, 80));
                snap.status = match state {
                    "paused" => RunLifecycleStatus::Paused,
                    "running" => RunLifecycleStatus::Running,
                    _ => return None,
                };
                if let Some(arb) = arbiter {
                    match state {
                        "paused" => {
                            let is_arb_reason = reason.as_deref().is_some_and(|r| {
                                let l = r.to_ascii_lowercase();
                                l.contains("arbitration")
                                    || l.contains("watchdog")
                                    || l.contains("modal")
                                    || l.contains("stall")
                                    || l.contains("withdraw")
                            });
                            if is_arb_reason
                                || snap.active_modal.is_some()
                                || snap.watchdog_stall.is_some()
                            {
                                arb.set_arbitration_paused(
                                    instance_id,
                                    reason.as_deref().unwrap_or("modal_arbitration"),
                                );
                            }
                        }
                        "running" => {
                            arb.clear_arbitration_paused(instance_id);
                        }
                        _ => {}
                    }
                    let s = arb.summary(instance_id);
                    snap.epochs = s.epochs;
                    snap.control_state = s.control_state;
                }
                snap.last_sequence = sequence;
                snap.updated_at = now;
                (
                    Some("RunState".to_string()),
                    serde_json::json!({ "state": state, "reason": reason }),
                )
            }
            "modalResolved" => {
                let resolution = sanitize_untrusted_text(
                    payload
                        .get("resolution")
                        .or_else(|| payload.get("outcome"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("resolved"),
                    48,
                );
                let modal_type = payload
                    .get("modalType")
                    .and_then(|v| v.as_str())
                    .map(|s| sanitize_untrusted_text(s, 48));
                let recovered_screen = payload
                    .get("recoveredScreen")
                    .and_then(|v| v.as_str())
                    .map(|s| sanitize_untrusted_text(s, 64));
                let command_id = payload
                    .get("commandId")
                    .and_then(|v| v.as_str())
                    .map(|s| sanitize_untrusted_text(s, 80));

                snap.active_modal = None;
                snap.watchdog_stall = None;
                if let Some(ref scr) = recovered_screen {
                    snap.last_detected_screen = Some(scr.clone());
                }

                let payload_scene_epoch = payload.get("sceneEpoch").and_then(|v| v.as_u64());
                let scene_epoch = match (arbiter, payload_scene_epoch) {
                    (Some(arb), Some(engine_epoch)) => arb.sync_scene_epoch(instance_id, engine_epoch),
                    (Some(arb), None) => arb.epochs(instance_id).scene_epoch,
                    (None, Some(engine_epoch)) => engine_epoch,
                    (None, None) => snap.epochs.scene_epoch,
                };

                let is_timeout_paused = resolution == "timeout_paused"
                    || resolution == "paused_for_arbitration";
                if is_timeout_paused {
                    snap.status = RunLifecycleStatus::Paused;
                    if let Some(arb) = arbiter {
                        arb.set_arbitration_paused(instance_id, format!("modal_{resolution}"));
                    }
                } else {
                    if snap.status == RunLifecycleStatus::Attention {
                        snap.status = RunLifecycleStatus::Running;
                    }
                    if let Some(arb) = arbiter {
                        arb.clear_arbitration_paused(instance_id);
                    }
                }
                if let Some(arb) = arbiter {
                    let s = arb.summary(instance_id);
                    snap.epochs = s.epochs;
                    snap.control_state = s.control_state;
                } else {
                    snap.epochs.scene_epoch = scene_epoch;
                }
                snap.last_sequence = sequence;
                snap.updated_at = now;
                if let Some(led) = ledger {
                    led.record_intervention(
                        "modal_resolved",
                        instance_id,
                        Some(run_id),
                        &format!(
                            "resolution={resolution} modalType={} recoveredScreen={}",
                            modal_type.as_deref().unwrap_or("-"),
                            recovered_screen.as_deref().unwrap_or("-"),
                        ),
                    );
                }
                (
                    Some("ModalResolved".to_string()),
                    serde_json::json!({
                        "resolution": resolution,
                        "modalType": modal_type,
                        "sceneEpoch": scene_epoch,
                        "recoveredScreen": recovered_screen,
                        "commandId": command_id,
                    }),
                )
            }
            "resourceConsumption" => {
                let prev_runs = snap.completed_runs.value.unwrap_or(0);
                let prev_refills = snap.refills_consumed.value.unwrap_or(0);
                let prev_ces = snap.ce_drops.value.unwrap_or(0);

                let mut run_delta = 0u64;
                let mut ce_delta = 0u64;

                if let Some(runs) = payload.get("completedRuns").and_then(|v| v.as_u64()) {
                    let next_runs = runs.max(prev_runs);
                    run_delta = next_runs.saturating_sub(prev_runs);
                    snap.completed_runs = ObservedField::live(
                        next_runs,
                        DataSource::EngineTaskEvent,
                        Some(sequence),
                        now,
                    );
                }
                if let Some(ces) = payload.get("ceDrops").and_then(|v| v.as_u64()) {
                    let next_ces = ces.max(prev_ces);
                    ce_delta = next_ces.saturating_sub(prev_ces);
                    snap.ce_drops = ObservedField::live(
                        next_ces,
                        DataSource::EngineTaskEvent,
                        Some(sequence),
                        now,
                    );
                }
                let materials_map: Option<HashMap<String, u64>> = payload
                    .get("materials")
                    .and_then(|v| v.as_object())
                    .map(|obj| {
                        obj.iter()
                            .filter_map(|(k, v)| v.as_u64().map(|n| (k.clone(), n)))
                            .collect()
                    })
                    .filter(|m: &HashMap<String, u64>| !m.is_empty());

                if let Some(led) = ledger {
                    if run_delta > 0 || ce_delta > 0 || materials_map.is_some() {
                        led.record_run_completed(
                            snap.task_id.as_deref(),
                            run_delta,
                            ce_delta,
                            materials_map.as_ref(),
                        );
                    }
                }

                if let Some(refills) = payload.get("refills").and_then(|v| v.as_u64()) {
                    let next_refills = refills.max(prev_refills);
                    snap.refills_consumed = ObservedField::live(
                        next_refills,
                        DataSource::EngineTaskEvent,
                        Some(sequence),
                        now,
                    );
                    let by_res_entry = last_refills_by_resource
                        .entry(instance_id.to_string())
                        .or_default();
                    reconcile_refill_deltas(
                        prev_refills,
                        next_refills,
                        payload,
                        default_refill_resource,
                        by_res_entry,
                        ledger,
                        &mut observed_refills,
                    );
                }

                snap.last_sequence = sequence;
                snap.updated_at = now;
                (
                    Some("ResourceConsumption".to_string()),
                    serde_json::json!({
                        "completedRuns": snap.completed_runs.value,
                        "refillsConsumed": snap.refills_consumed.value,
                        "ceDrops": snap.ce_drops.value,
                        "lastRefillResource": payload.get("lastRefillResource").and_then(|v| v.as_str()).map(|s| sanitize_untrusted_text(s, 24)),
                        "sqRefills": payload.get("sqRefills").and_then(|v| v.as_u64()),
                    }),
                )
            }
            "battleProgress" => {
                if let Some(wave) = payload.get("wave").and_then(|v| v.as_u64()) {
                    snap.current_wave = ObservedField::live(
                        wave as u32,
                        DataSource::EngineTaskEvent,
                        Some(sequence),
                        now,
                    );
                }
                if let Some(turn) = payload.get("turn").and_then(|v| v.as_u64()) {
                    snap.current_turn = ObservedField::live(
                        turn as u32,
                        DataSource::EngineTaskEvent,
                        Some(sequence),
                        now,
                    );
                }
                let prev_runs = snap.completed_runs.value.unwrap_or(0);
                if let Some(runs) = payload.get("completedRuns").and_then(|v| v.as_u64()) {
                    let next_runs = runs.max(prev_runs);
                    let delta = next_runs.saturating_sub(prev_runs);
                    snap.completed_runs = ObservedField::live(
                        next_runs,
                        DataSource::EngineTaskEvent,
                        Some(sequence),
                        now,
                    );
                    if delta > 0 {
                        if let Some(led) = ledger {
                            led.record_run_completed(snap.task_id.as_deref(), delta, 0, None);
                        }
                    }
                }
                let prev_refills = snap.refills_consumed.value.unwrap_or(0);
                if let Some(refills) = payload.get("refillsConsumed").and_then(|v| v.as_u64()) {
                    let next_refills = refills.max(prev_refills);
                    snap.refills_consumed = ObservedField::live(
                        next_refills,
                        DataSource::EngineTaskEvent,
                        Some(sequence),
                        now,
                    );
                    let by_res_entry = last_refills_by_resource
                        .entry(instance_id.to_string())
                        .or_default();
                    reconcile_refill_deltas(
                        prev_refills,
                        next_refills,
                        payload,
                        default_refill_resource,
                        by_res_entry,
                        ledger,
                        &mut observed_refills,
                    );
                }
                let frontline = parse_frontline_servants(payload.get("frontlineServants"));
                if !frontline.is_empty() {
                    snap.frontline_servants = ObservedField::live(
                        frontline,
                        DataSource::EngineTaskEvent,
                        Some(sequence),
                        now,
                    );
                }
                snap.last_detected_screen = Some("battle".to_string());
                snap.last_sequence = sequence;
                snap.updated_at = now;
                (
                    Some("BattleProgress".to_string()),
                    serde_json::json!({
                        "wave": snap.current_wave.value,
                        "turn": snap.current_turn.value,
                        "completedRuns": snap.completed_runs.value,
                        "refillsConsumed": snap.refills_consumed.value,
                        "frontlineCount": snap.frontline_servants.value.as_ref().map_or(0, Vec::len),
                    }),
                )
            }
            "runOptions" => {
                let stop_after = payload.get("stopAfterRun").and_then(|v| v.as_bool())?;
                snap.stop_after_run =
                    ObservedField::live(stop_after, DataSource::EngineTaskEvent, Some(sequence), now);
                snap.last_sequence = sequence;
                snap.updated_at = now;
                (
                    Some("RunOptions".to_string()),
                    serde_json::json!({ "stopAfterRun": stop_after }),
                )
            }
            "notify" => {
                let code = payload.get("code").and_then(|v| v.as_str())?;
                snap.last_sequence = sequence;
                snap.updated_at = now;
                match code {
                    "BetweenRuns" => {
                        let prev_runs = snap.completed_runs.value.unwrap_or(0);
                        let prev_refills = snap.refills_consumed.value.unwrap_or(0);
                        let prev_ces = snap.ce_drops.value.unwrap_or(0);
                        if let Some(runs) = payload.get("runs").and_then(|v| v.as_u64()) {
                            let next_runs = runs.max(prev_runs);
                            snap.completed_runs = ObservedField::live(
                                next_runs,
                                DataSource::EngineTaskEvent,
                                Some(sequence),
                                now,
                            );
                            if let Some(led) = ledger {
                                let delta = next_runs.saturating_sub(prev_runs);
                                let ce_delta = payload
                                    .get("ceDrops")
                                    .and_then(|v| v.as_u64())
                                    .unwrap_or(prev_ces)
                                    .max(prev_ces)
                                    .saturating_sub(prev_ces);
                                if delta > 0 || ce_delta > 0 {
                                    led.record_run_completed(
                                        snap.task_id.as_deref(),
                                        delta,
                                        ce_delta,
                                        None,
                                    );
                                }
                            }
                        }
                        if let Some(refills) = payload.get("refills").and_then(|v| v.as_u64()) {
                            let next_refills = refills.max(prev_refills);
                            snap.refills_consumed = ObservedField::live(
                                next_refills,
                                DataSource::EngineTaskEvent,
                                Some(sequence),
                                now,
                            );
                            let by_res_entry = last_refills_by_resource
                                .entry(instance_id.to_string())
                                .or_default();
                            reconcile_refill_deltas(
                                prev_refills,
                                next_refills,
                                payload,
                                default_refill_resource,
                                by_res_entry,
                                ledger,
                                &mut observed_refills,
                            );
                        }
                        if let Some(ces) = payload.get("ceDrops").and_then(|v| v.as_u64()) {
                            let next_ces = ces.max(prev_ces);
                            snap.ce_drops = ObservedField::live(
                                next_ces,
                                DataSource::EngineTaskEvent,
                                Some(sequence),
                                now,
                            );
                        }
                        (
                            Some(code.to_string()),
                            serde_json::json!({
                                "runs": snap.completed_runs.value,
                                "refillsConsumed": snap.refills_consumed.value,
                                "ceDrops": snap.ce_drops.value,
                            }),
                        )
                    }
                    "WaitForAPRegen" => (
                        Some(code.to_string()),
                        serde_json::json!({ "minutes": payload.get("minutes") }),
                    ),
                    "BondLevelUp" => {
                        if let Some(led) = ledger {
                            led.record_bond_delta("party_bond_level_up", 1);
                        }
                        (
                            Some(code.to_string()),
                            serde_json::json!({ "code": code }),
                        )
                    }
                    "CEGet" | "CEDropped" | "SupportListUpdatingIn"
                    | "FailedToDetermineCards" => (
                        Some(code.to_string()),
                        serde_json::json!({ "code": code }),
                    ),
                    _ => return None,
                }
            }
            "log" => {
                let code = payload.get("code").and_then(|v| v.as_str())?;
                snap.last_sequence = sequence;
                snap.updated_at = now;
                match code {
                    "ConditionalBattleCompleted"
                    | "ConditionalBattlePaused"
                    | "WaveChanged"
                    | "BattleTurn"
                    | "ClickingNPs"
                    | "ClickingCards" => {
                        if let Some(wave) = payload.get("wave").and_then(|v| v.as_u64()) {
                            snap.current_wave = ObservedField::live(
                                wave as u32,
                                DataSource::EngineTaskEvent,
                                Some(sequence),
                                now,
                            );
                        }
                        if let Some(turn) = payload.get("turn").and_then(|v| v.as_u64()) {
                            snap.current_turn = ObservedField::live(
                                turn as u32,
                                DataSource::EngineTaskEvent,
                                Some(sequence),
                                now,
                            );
                        }
                        (
                            Some(code.to_string()),
                            serde_json::json!({
                                "wave": snap.current_wave.value,
                                "turn": snap.current_turn.value,
                                "reason": payload.get("reason").and_then(|v| v.as_str()).map(|s| sanitize_untrusted_text(s, 80)),
                            }),
                        )
                    }
                    "InventoryFullReport" => {
                        let report_obj = payload
                            .get("report")
                            .and_then(|v| v.as_object())
                            .unwrap_or(payload);
                        let summary = format_inventory_full_summary(report_obj);
                        let report_val = serde_json::Value::Object(report_obj.clone());
                        last_inventory_full_report
                            .insert(instance_id.to_string(), report_val.clone());
                        let mut acct = snap
                            .account_resources
                            .value
                            .clone()
                            .unwrap_or_default();
                        acct.last_inventory_full_audit = Some(report_val);
                        acct.field_meta.insert(
                            "lastInventoryFullAudit".into(),
                            ResourceFieldMeta {
                                observed_at: now,
                                freshness: Freshness::Live,
                            },
                        );
                        snap.account_resources = ObservedField::live(
                            acct,
                            DataSource::EngineTaskEvent,
                            Some(sequence),
                            now,
                        );
                        if let Some(led) = ledger {
                            let burned = extract_inventory_burn_count(report_obj);
                            if burned > 0 {
                                led.record_auto_burns(burned);
                            }
                            led.record_intervention(
                                "inventory_full",
                                instance_id,
                                Some(run_id),
                                &summary,
                            );
                        }
                        (
                            Some("InventoryFullReport".to_string()),
                            serde_json::json!({
                                "code": "InventoryFullReport",
                                "fullKind": report_obj.get("fullKind").and_then(|v| v.as_str()).map(|s| sanitize_untrusted_text(s, 32)),
                                "action": report_obj.get("action").and_then(|v| v.as_str()).map(|s| sanitize_untrusted_text(s, 32)),
                                "summary": summary,
                            }),
                        )
                    }
                    "RunBreakdown" => {
                        if let Some(record) = payload.get("record").and_then(|v| v.as_object()) {
                            if let Some(pid) = record.get("profileId").and_then(|v| v.as_str()) {
                                snap.profile_id = Some(sanitize_untrusted_text(pid, 80));
                            }
                            if let Some(server) = record.get("server").and_then(|v| v.as_str()) {
                                snap.region = Some(sanitize_untrusted_text(server, 16));
                            }
                        }
                        (
                            Some(code.to_string()),
                            serde_json::json!({ "code": "RunBreakdown" }),
                        )
                    }
                    "NavigationLocated" | "NavigationStopped" | "ExtendedSupportStopped" => (
                        Some(code.to_string()),
                        serde_json::json!({
                            "code": code,
                            "reason": payload.get("reason").and_then(|v| v.as_str()).map(|s| sanitize_untrusted_text(s, 80)),
                        }),
                    ),
                    _ => return None,
                }
            }
            "commandReceipt" => {
                let command_id = payload.get("commandId").and_then(|v| v.as_str())?;
                let status_str = payload.get("status").and_then(|v| v.as_str())?;
                let status = match status_str {
                    "accepted" => CommandReceiptStatus::Accepted,
                    "staged" | "acknowledged" => CommandReceiptStatus::Acknowledged,
                    "applied" => CommandReceiptStatus::Applied,
                    "rejected" | "expired" | "superseded" | "failed" | "cancelled" => {
                        CommandReceiptStatus::Rejected
                    }
                    _ => CommandReceiptStatus::Unknown,
                };
                let detail = payload
                    .get("detail")
                    .and_then(serde_json::Value::as_str)
                    .or_else(|| payload.get("reason").and_then(serde_json::Value::as_str))
                    .map(|s| sanitize_untrusted_text(s, 160));
                if let Some(arb) = arbiter {
                    arb.update_receipt(instance_id, command_id, status, detail.clone());
                }
                snap.last_sequence = sequence;
                snap.updated_at = now;
                (
                    Some("CommandReceipt".to_string()),
                    serde_json::json!({
                        "commandId": sanitize_untrusted_text(command_id, 80),
                        "status": status_str,
                        "detail": detail,
                    }),
                )
            }
            "betweenRunsBoundary" => {
                let phase = payload.get("phase").and_then(|v| v.as_str())?;
                let boundary_seq = payload.get("boundarySeq").and_then(|v| v.as_u64())?;
                // RC-04/RC-09: Engine owns sceneEpoch; do not unsolicitedly bump on host.
                snap.active_modal = None;
                snap.watchdog_stall = None;
                snap.last_boundary_seq = Some(boundary_seq);
                snap.last_sequence = sequence;
                snap.updated_at = now;
                (
                    Some("BetweenRunsBoundary".to_string()),
                    serde_json::json!({
                        "phase": sanitize_untrusted_text(phase, 40),
                        "boundarySeq": boundary_seq,
                    }),
                )
            }
            "battleTraceSummary" => {
                let summary = parse_battle_trace_summary_payload(instance_id, run_id, payload, now)?;
                let stored = if let Some(store) = traces {
                    store.record_trace(summary)
                } else {
                    summary
                };
                if !stored.frontline_servants.is_empty() {
                    snap.frontline_servants = ObservedField::live(
                        stored.frontline_servants.clone(),
                        DataSource::EngineTaskEvent,
                        Some(sequence),
                        now,
                    );
                }
                if let Some(led) = ledger {
                    if !stored.anomalies.is_empty() {
                        led.record_intervention(
                            "battle_trace_anomaly",
                            instance_id,
                            Some(&stored.run_id),
                            &format!(
                                "run={} outcome={} anomalies={}",
                                stored.run_index,
                                stored.outcome,
                                stored.anomalies.join("; ")
                            ),
                        );
                    }
                }
                snap.last_sequence = sequence;
                snap.updated_at = now;
                (
                    Some("BattleTraceSummary".to_string()),
                    serde_json::json!({
                        "runId": stored.run_id,
                        "runIndex": stored.run_index,
                        "turnsActual": stored.turns_actual,
                        "outcome": stored.outcome,
                        "anomaliesCount": stored.anomalies.len(),
                        "availableSnapshotsCount": stored.available_snapshots.len(),
                    }),
                )
            }
            "modalBlocked" => {
                let modal_type = sanitize_untrusted_text(
                    payload
                        .get("modalType")
                        .and_then(|v| v.as_str())
                        .unwrap_or("unknown_dialog"),
                    48,
                );
                let title = sanitize_untrusted_text(
                    payload.get("title").and_then(|v| v.as_str()).unwrap_or(""),
                    120,
                );
                let body = sanitize_untrusted_text(
                    payload.get("body").and_then(|v| v.as_str()).unwrap_or(""),
                    300,
                );
                let stall_seconds = payload
                    .get("stallSeconds")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let available_snapshot_id = payload
                    .get("availableSnapshotId")
                    .and_then(|v| v.as_str())
                    .map(|s| sanitize_untrusted_text(s, 80))
                    .filter(|s| !s.is_empty());
                let buttons: Vec<ModalButtonInfo> = payload
                    .get("buttons")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .take(8)
                            .enumerate()
                            .filter_map(|(fallback_idx, item)| {
                                if let Some(s) = item.as_str() {
                                    Some(ModalButtonInfo {
                                        index: fallback_idx as u32,
                                        label: sanitize_untrusted_text(s, 64),
                                    })
                                } else {
                                    let obj = item.as_object()?;
                                    let index = obj
                                        .get("index")
                                        .and_then(|v| v.as_u64())
                                        .unwrap_or(fallback_idx as u64)
                                        as u32;
                                    let label = sanitize_untrusted_text(
                                        obj.get("label").and_then(|v| v.as_str()).unwrap_or(""),
                                        64,
                                    );
                                    Some(ModalButtonInfo { index, label })
                                }
                            })
                            .collect()
                    })
                    .unwrap_or_default();

                let payload_scene_epoch = payload.get("sceneEpoch").and_then(|v| v.as_u64());
                let scene_epoch = match (arbiter, payload_scene_epoch) {
                    (Some(arb), Some(engine_epoch)) => arb.sync_scene_epoch(instance_id, engine_epoch),
                    (Some(arb), None) => arb.bump_scene_epoch(instance_id),
                    (None, Some(engine_epoch)) => engine_epoch,
                    (None, None) => snap.epochs.scene_epoch + 1,
                };
                if let Some(arb) = arbiter {
                    snap.epochs = arb.epochs(instance_id);
                } else {
                    snap.epochs.scene_epoch = scene_epoch;
                }
                let modal = ObservedModal {
                    modal_type: modal_type.clone(),
                    title: title.clone(),
                    body: body.clone(),
                    buttons: buttons.clone(),
                    scene_epoch,
                    stall_seconds,
                    available_snapshot_id: available_snapshot_id.clone(),
                    observed_at: now,
                };
                snap.active_modal = Some(modal);
                snap.status = RunLifecycleStatus::Attention;
                snap.last_sequence = sequence;
                snap.updated_at = now;
                if let Some(led) = ledger {
                    led.record_intervention(
                        "modal_blocked",
                        instance_id,
                        Some(run_id),
                        &format!("type={modal_type} title={title} body={body}"),
                    );
                }
                (
                    Some("ModalBlocked".to_string()),
                    serde_json::json!({
                        "modalType": modal_type,
                        "title": title,
                        "body": body,
                        "buttons": buttons,
                        "sceneEpoch": scene_epoch,
                        "stallSeconds": stall_seconds,
                        "availableSnapshotId": available_snapshot_id,
                    }),
                )
            }
            "watchdogStall" => {
                let reason = sanitize_untrusted_text(
                    payload
                        .get("reason")
                        .and_then(|v| v.as_str())
                        .unwrap_or("no_progress"),
                    80,
                );
                let stall_seconds = payload
                    .get("stallSeconds")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let idle_polls = payload
                    .get("idlePolls")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0) as u32;
                let last_screen = sanitize_untrusted_text(
                    payload
                        .get("lastScreen")
                        .and_then(|v| v.as_str())
                        .unwrap_or("unknown"),
                    64,
                );
                let available_snapshot_id = payload
                    .get("availableSnapshotId")
                    .and_then(|v| v.as_str())
                    .map(|s| sanitize_untrusted_text(s, 80))
                    .filter(|s| !s.is_empty());
                let payload_scene_epoch = payload.get("sceneEpoch").and_then(|v| v.as_u64());
                let scene_epoch = match (arbiter, payload_scene_epoch) {
                    (Some(arb), Some(engine_epoch)) => arb.sync_scene_epoch(instance_id, engine_epoch),
                    (Some(arb), None) => arb.bump_scene_epoch(instance_id),
                    (None, Some(engine_epoch)) => engine_epoch,
                    (None, None) => snap.epochs.scene_epoch + 1,
                };
                if let Some(arb) = arbiter {
                    snap.epochs = arb.epochs(instance_id);
                } else {
                    snap.epochs.scene_epoch = scene_epoch;
                }
                snap.watchdog_stall = Some(WatchdogStallInfo {
                    reason: reason.clone(),
                    stall_seconds,
                    idle_polls,
                    last_screen: last_screen.clone(),
                    scene_epoch,
                    available_snapshot_id: available_snapshot_id.clone(),
                    observed_at: now,
                });
                snap.status = RunLifecycleStatus::Attention;
                snap.last_sequence = sequence;
                snap.updated_at = now;
                if let Some(led) = ledger {
                    led.record_intervention(
                        "watchdog_stall",
                        instance_id,
                        Some(run_id),
                        &format!("reason={reason} stallSeconds={stall_seconds} lastScreen={last_screen}"),
                    );
                }
                (
                    Some("WatchdogStall".to_string()),
                    serde_json::json!({
                        "reason": reason,
                        "stallSeconds": stall_seconds,
                        "idlePolls": idle_polls,
                        "lastScreen": last_screen,
                        "sceneEpoch": scene_epoch,
                        "availableSnapshotId": available_snapshot_id,
                    }),
                )
            }
            "deviceHealth" => {
                let health = DeviceHealthSnapshot {
                    battery_percent: payload
                        .get("batteryPercent")
                        .and_then(|v| v.as_u64())
                        .map(|n| n.min(100) as u8),
                    is_charging: payload.get("isCharging").and_then(|v| v.as_bool()),
                    temperature_c: payload
                        .get("temperatureC")
                        .and_then(|v| v.as_f64())
                        .map(|n| n as f32),
                    screen_on: payload.get("screenOn").and_then(|v| v.as_bool()),
                    keyguard_locked: payload.get("keyguardLocked").and_then(|v| v.as_bool()),
                    game_process_alive: payload.get("gameProcessAlive").and_then(|v| v.as_bool()),
                    transport_kind: payload
                        .get("transportKind")
                        .and_then(|v| v.as_str())
                        .map(|s| sanitize_untrusted_text(s, 32)),
                    display_id: payload
                        .get("displayId")
                        .and_then(|v| v.as_i64())
                        .and_then(|n| i32::try_from(n).ok()),
                    capture_health_state: payload
                        .get("captureHealthState")
                        .and_then(|v| v.as_str())
                        .map(|s| sanitize_untrusted_text(s, 48)),
                    virtual_input_faulted: payload
                        .get("virtualInputFaulted")
                        .and_then(|v| v.as_bool()),
                    black_frame_detected: payload
                        .get("blackFrameDetected")
                        .and_then(|v| v.as_bool()),
                    consecutive_black_frames: payload
                        .get("consecutiveBlackFrames")
                        .and_then(|v| v.as_u64())
                        .map(|n| n.min(u64::from(u32::MAX)) as u32),
                    screensaver_active: payload
                        .get("screensaverActive")
                        .and_then(|v| v.as_bool()),
                };
                pending_health_for_alerts = Some(health.clone());
                snap.device_health = ObservedField::live(
                    health.clone(),
                    DataSource::EngineTaskEvent,
                    Some(sequence),
                    now,
                );
                snap.last_sequence = sequence;
                snap.updated_at = now;
                (
                    Some("DeviceHealth".to_string()),
                    serde_json::to_value(health).unwrap_or_else(|_| serde_json::json!({})),
                )
            }
            "accountResources" => {
                let qp = payload.get("qp").and_then(|v| v.as_u64());
                let qp_near_cap = payload
                    .get("qpNearCap")
                    .and_then(|v| v.as_bool())
                    .or_else(|| qp.map(|v| v >= 9_500_000_000));
                let apples_by_type = payload
                    .get("applesByType")
                    .and_then(|v| v.as_object())
                    .map(|obj| {
                        obj.iter()
                            .filter_map(|(k, v)| {
                                v.as_u64()
                                    .map(|n| (sanitize_untrusted_text(k, 24), n.min(u64::from(u32::MAX)) as u32))
                            })
                            .collect::<BTreeMap<_, _>>()
                    });
                let mut incoming_field_meta = BTreeMap::new();
                if let Some(meta_obj) = payload.get("fieldMeta").and_then(|v| v.as_object()) {
                    for (k, v) in meta_obj {
                        let clean_k = sanitize_untrusted_text(k, 32);
                        if clean_k.is_empty() {
                            continue;
                        }
                        let freshness =
                            parse_freshness_str(v.get("freshness").and_then(|f| f.as_str()));
                        let observed_at = v
                            .get("observedAt")
                            .and_then(|o| o.as_str())
                            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                            .map(|dt| dt.with_timezone(&Utc))
                            .unwrap_or(now);
                        incoming_field_meta.insert(
                            clean_k,
                            ResourceFieldMeta {
                                observed_at,
                                freshness,
                            },
                        );
                    }
                }
                let incoming = AccountResourcesSnapshot {
                    current_ap: payload
                        .get("currentAp")
                        .and_then(|v| v.as_u64())
                        .map(|n| n as u32),
                    max_ap: payload
                        .get("maxAp")
                        .and_then(|v| v.as_u64())
                        .map(|n| n as u32),
                    command_spells: payload
                        .get("commandSpells")
                        .and_then(|v| v.as_u64())
                        .map(|n| n.min(3) as u8),
                    qp,
                    qp_near_cap,
                    mana_prisms: payload.get("manaPrisms").and_then(|v| v.as_u64()),
                    rare_prisms: payload.get("rarePrisms").and_then(|v| v.as_u64()),
                    sq_balance: payload
                        .get("sqBalance")
                        .and_then(|v| v.as_u64())
                        .map(|n| n.min(u64::from(u32::MAX)) as u32),
                    apples_by_type,
                    servant_box_used: payload
                        .get("servantBoxUsed")
                        .and_then(|v| v.as_u64())
                        .map(|n| n as u32),
                    servant_box_max: payload
                        .get("servantBoxMax")
                        .and_then(|v| v.as_u64())
                        .map(|n| n as u32),
                    ce_box_used: payload
                        .get("ceBoxUsed")
                        .and_then(|v| v.as_u64())
                        .map(|n| n as u32),
                    ce_box_max: payload
                        .get("ceBoxMax")
                        .and_then(|v| v.as_u64())
                        .map(|n| n as u32),
                    last_inventory_full_audit: payload.get("lastInventoryFullAudit").cloned(),
                    field_meta: incoming_field_meta,
                };
                let mut merged = snap.account_resources.value.clone().unwrap_or_default();
                merge_account_resources(&mut merged, &incoming, now);
                if let Some(ap) = merged.current_ap {
                    snap.current_ap = ObservedField::live(
                        u64::from(ap),
                        DataSource::EngineTaskEvent,
                        Some(sequence),
                        now,
                    );
                }
                if let Some(ref apples) = merged.apples_by_type {
                    if let Ok(val) = serde_json::to_value(apples) {
                        snap.apple_inventory = ObservedField::live(
                            val,
                            DataSource::EngineTaskEvent,
                            Some(sequence),
                            now,
                        );
                    }
                }
                snap.account_resources = ObservedField::live(
                    merged.clone(),
                    DataSource::EngineTaskEvent,
                    Some(sequence),
                    now,
                );
                snap.last_sequence = sequence;
                snap.updated_at = now;
                (
                    Some("AccountResources".to_string()),
                    serde_json::to_value(merged).unwrap_or_else(|_| serde_json::json!({})),
                )
            }
            "patchState" => {
                let patch_id = payload.get("patchId").and_then(|v| v.as_str())?;
                let state_str = payload.get("state").and_then(|v| v.as_str())?;
                let boundary_seq = payload.get("boundarySeq").and_then(|v| v.as_u64());
                let parsed_state = match state_str {
                    "validated" => PatchLifecycleState::Validated,
                    "staging" => PatchLifecycleState::Staging,
                    "staged" => PatchLifecycleState::Staged,
                    "applying" => PatchLifecycleState::Applying,
                    "applied" => PatchLifecycleState::Applied,
                    "rejected" => PatchLifecycleState::Rejected,
                    "cancelled" => PatchLifecycleState::Cancelled,
                    "expired" => PatchLifecycleState::Expired,
                    "superseded" => PatchLifecycleState::Superseded,
                    "failed" => PatchLifecycleState::Failed,
                    _ => PatchLifecycleState::Unknown,
                };
                if let Some(arb) = arbiter {
                    let _ = arb.update_patch_state(instance_id, patch_id, parsed_state, boundary_seq);
                }
                snap.last_patch_state = Some(PatchStateSummary {
                    patch_id: sanitize_untrusted_text(patch_id, 80),
                    state: parsed_state,
                    boundary_seq,
                    updated_at: now,
                });
                snap.last_sequence = sequence;
                snap.updated_at = now;
                (
                    Some("PatchState".to_string()),
                    serde_json::json!({
                        "patchId": sanitize_untrusted_text(patch_id, 80),
                        "state": state_str,
                        "boundarySeq": boundary_seq,
                    }),
                )
            }
            // Intentionally ignore `highlight` / `overlayVisibility` / unknown noisy events.
            _ => return None,
        };

        // API-03: Optimistically decrement sqBalance & mark freshness as Estimated on SQ refills.
        let sq_refill_delta: u32 = observed_refills
            .iter()
            .filter_map(|(res, delta)| {
                if *res == Some(RefillResource::Sq) {
                    Some(*delta)
                } else {
                    None
                }
            })
            .fold(0u32, u32::saturating_add);
        if sq_refill_delta > 0 {
            if let Some(ref mut acct) = snap.account_resources.value {
                if let Some(ref mut sq) = acct.sq_balance {
                    *sq = sq.saturating_sub(sq_refill_delta);
                    acct.field_meta.insert(
                        "sqBalance".into(),
                        ResourceFieldMeta {
                            observed_at: now,
                            freshness: Freshness::Estimated,
                        },
                    );
                }
            }
        }

        if let Some(incident) = incident_to_archive {
            if incidents.len() >= MAX_INCIDENTS_ARCHIVE {
                incidents.pop_front();
            }
            incidents.push_back(incident);
        }

        let health_alerts = if let Some(ref health) = pending_health_for_alerts {
            evaluate_health_alerts_locked(
                &mut guard,
                instance_id,
                Some(run_id),
                native_task_id,
                sequence,
                health,
                now,
            )
        } else {
            Vec::new()
        };

        Some((result.0, result.1, observed_refills, health_alerts))
    }

    /// Directly archives a sanitized incident record (e.g. from Android or host-side fault).
    pub fn record_sanitized_incident(&self, mut incident: SanitizedIncidentRecord) {
        incident.first_anomaly_code = sanitize_untrusted_text(&incident.first_anomaly_code, 80);
        incident.first_anomaly_step = sanitize_untrusted_text(&incident.first_anomaly_step, 80);
        incident.last_confirmed_step = sanitize_untrusted_text(&incident.last_confirmed_step, 80);
        incident.observed_summary = sanitize_untrusted_text(&incident.observed_summary, 256);
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        if guard.incidents.len() >= MAX_INCIDENTS_ARCHIVE {
            guard.incidents.pop_front();
        }
        guard.incidents.push_back(incident);
    }

    /// Paginated read-only incident query filtered by `(profileId, region)`.
    pub fn query_incidents(
        &self,
        profile_id: Option<&str>,
        region: Option<&str>,
        offset: usize,
        limit: usize,
    ) -> IncidentPage {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let capped_limit = limit.clamp(1, 100);
        let matching: Vec<SanitizedIncidentRecord> = guard
            .incidents
            .iter()
            .rev()
            .filter(|inc| {
                profile_id.is_none_or(|p| inc.profile_id == p)
                    && region.is_none_or(|r| inc.region.eq_ignore_ascii_case(r))
            })
            .cloned()
            .collect();
        let total = matching.len();
        let items = matching
            .into_iter()
            .skip(offset)
            .take(capped_limit)
            .collect();
        IncidentPage {
            total,
            offset,
            limit: capped_limit,
            items,
        }
    }
}
