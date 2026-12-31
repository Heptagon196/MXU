//! P4-7 LAN Self-Describing External Agent Console & Controlled Between-Runs Config Update.
//!
//! Wave 1A (P4-7α) shared core & safety foundation:
//! - `arbiter`: `RunControlArbiter`, 5 orthogonal epochs, unconditional local priority, single writer.
//! - `snapshot`: `RunSnapshotStore`, honest `null` semantics, sanitized incident archive, SSE replay.
//! - `budget`: `TaskResourceBudget` (hard SQ exclusion, monotonic) & `PreVerifiedPlanRegistry`.
//! - `auth`: CSPRNG URL-safe tokens (SHA-256 only on disk), constant-time checks, separate MCP
//!   registry, LAN peer pairing, DNS-rebinding `Host` guard, Origin/CSRF check, rate limiter.
//! - `store`: strictly local `agent-console/`, `agent-staged/`, `agent-drafts/` & split-channel audit.
//! - `secrets`: Windows Credential Manager `advapi32` FFI / `0o600` vault for peer tokens.

pub mod arbiter;
pub mod auth;
pub mod batch;
pub mod budget;
pub mod cli;
pub mod commands;
pub mod discovery;
pub mod l10n;
pub mod launcher_options;
pub mod ledger;
pub mod manual;
pub mod mcp;
pub mod mechanics;
pub mod openapi;
pub mod peer_client;
pub mod screenshot_gate;
pub mod secrets;
pub mod server;
pub mod snapshot;
pub mod sse;
pub mod ssr;
pub mod staging;
pub mod store;
pub mod traces;
pub mod validator;

/// Serde adapter for `chrono::DateTime<Utc>` as RFC 3339 strings without requiring
/// `chrono`'s optional `serde` Cargo feature (`--locked` safe).
pub mod rfc3339 {
    use chrono::{DateTime, Utc};
    use serde::{self, Deserialize, Deserializer, Serializer};

    pub fn serialize<S>(dt: &DateTime<Utc>, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        serializer.serialize_str(&dt.to_rfc3339())
    }

    pub fn deserialize<'de, D>(deserializer: D) -> Result<DateTime<Utc>, D::Error>
    where
        D: Deserializer<'de>,
    {
        let s = String::deserialize(deserializer)?;
        DateTime::parse_from_rfc3339(&s)
            .map(|dt| dt.with_timezone(&Utc))
            .map_err(serde::de::Error::custom)
    }
}

/// Serde adapter for `Option<chrono::DateTime<Utc>>` as RFC 3339 strings.
pub mod rfc3339_opt {
    use chrono::{DateTime, Utc};
    use serde::{self, Deserialize, Deserializer, Serializer};

    pub fn serialize<S>(dt: &Option<DateTime<Utc>>, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        match dt {
            Some(v) => serializer.serialize_some(&v.to_rfc3339()),
            None => serializer.serialize_none(),
        }
    }

    pub fn deserialize<'de, D>(deserializer: D) -> Result<Option<DateTime<Utc>>, D::Error>
    where
        D: Deserializer<'de>,
    {
        let opt = Option::<String>::deserialize(deserializer)?;
        match opt {
            Some(s) => DateTime::parse_from_rfc3339(&s)
                .map(|dt| Some(dt.with_timezone(&Utc)))
                .map_err(serde::de::Error::custom),
            None => Ok(None),
        }
    }
}

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Arc, OnceLock, RwLock};

use arbiter::{LocalRevocationReport, RunControlArbiter};
use auth::{generate_high_entropy_token, sha256_hex, RateLimitConfig, RateLimiter, SessionStore};
use batch::{evaluate_stop_conditions, ActiveBatchPolicy, StopTriggerReason};
use budget::{PreVerifiedPlanRegistry, TaskResourceBudget};
use chrono::Utc;
use discovery::{current_network_fingerprint, NetworkFingerprint};
use l10n::ConsoleLocale;
use launcher_options::{apply_consumption_delta, ConsumptionDelta};
use ledger::CampaignLedgerStore;
use screenshot_gate::{ScreenshotGate, ScreenshotGateSettings};
use snapshot::{RunSnapshotStore, SanitizedEvent};
use store::{AgentConsolePaths, AgentConsoleSettings, AuditLogger, SqRefillPolicy};
use tokio::sync::broadcast;
use traces::RecentTracesStore;
use validator::ValidationStore;

static SHARED_RUNTIME: OnceLock<Arc<AgentConsoleRuntime>> = OnceLock::new();

/// Per-instance live consumption tracker registered ONLY for Agent-launched batches.
/// Tasks-tab runs never register here and therefore never mutate `battle-launcher-options.json`.
#[derive(Debug, Clone)]
pub struct ActiveAgentLaunchTracker {
    pub preset_id: String,
    pub batch_id: String,
    pub native_task_id: Option<i64>,
    pub seen_unified_event: bool,
    pub last_refills: u32,
    pub last_runs: u32,
    pub last_mats: u32,
    pub last_ce_drops: u32,
}

/// Process-wide host-authoritative runtime for P4-7 (zero WebView dependency; survives Android
/// `MainActivity` destroy/recreate via `OnceLock`).
pub struct AgentConsoleRuntime {
    pub paths: AgentConsolePaths,
    pub settings: RwLock<AgentConsoleSettings>,
    pub arbiter: Arc<RunControlArbiter>,
    pub snapshots: Arc<RunSnapshotStore>,
    pub traces: Arc<RecentTracesStore>,
    pub ledger: Arc<CampaignLedgerStore>,
    pub auth: Arc<SessionStore>,
    pub budgets: RwLock<HashMap<String, TaskResourceBudget>>,
    pub pre_verified_plans: RwLock<PreVerifiedPlanRegistry>,
    pub batch_policies: RwLock<HashMap<String, ActiveBatchPolicy>>,
    pub rate_limiter: Arc<RateLimiter>,
    pub audit: Arc<AuditLogger>,
    pub validations: Arc<ValidationStore>,
    pub screenshot_gate: Arc<ScreenshotGate>,
    pub active_frontend_instance_id: RwLock<Option<String>>,
    screenshot_settings: RwLock<ScreenshotGateSettings>,
    known_sq_balance: RwLock<Option<u32>>,
    pending_stop_triggers: RwLock<HashMap<String, StopTriggerReason>>,
    agent_launch_trackers: RwLock<HashMap<String, ActiveAgentLaunchTracker>>,
    network_fingerprint_override: RwLock<Option<NetworkFingerprint>>,
    untrusted_notes: RwLock<HashMap<String, String>>,
    approved_pair_tokens: RwLock<HashMap<String, String>>,
    csrf_process_key: String,
    revocation_tx: broadcast::Sender<String>,
    actual_port: AtomicU16,
    listener_running: AtomicBool,
    locale: RwLock<ConsoleLocale>,
    locale_explicit: AtomicBool,
}

fn load_persisted_app_locale(storage_root: &std::path::Path) -> Option<ConsoleLocale> {
    let config_dir = storage_root.join("config");
    let entries = std::fs::read_dir(config_dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        if let Some(lang) = val.pointer("/settings/language").and_then(|v| v.as_str()) {
            if let Some(loc) = ConsoleLocale::from_tag(lang) {
                return Some(loc);
            }
        }
    }
    None
}

impl AgentConsoleRuntime {
    pub fn new(storage_root: impl Into<PathBuf>) -> Result<Arc<Self>, String> {
        let storage_root_buf = storage_root.into();
        let persisted_locale = load_persisted_app_locale(&storage_root_buf);
        let (initial_locale, locale_explicit) = match persisted_locale {
            Some(loc) => (loc, true),
            None => (ConsoleLocale::ZhCn, false),
        };
        let paths = AgentConsolePaths::from_storage_root(storage_root_buf);
        let settings = paths.load_settings()?;
        let auth = Arc::new(SessionStore::load_or_new(paths.clone())?);
        let audit = Arc::new(AuditLogger::new(paths.audit_file.clone()));
        let traces = Arc::new(RecentTracesStore::load_or_new(
            paths.recent_traces_file.clone(),
        ));
        let ledger = Arc::new(CampaignLedgerStore::load_or_new(
            paths.campaign_ledger_file.clone(),
        ));
        let csrf_process_key = generate_high_entropy_token()?;
        let (revocation_tx, _) = broadcast::channel(64);
        Ok(Arc::new(Self {
            paths,
            settings: RwLock::new(settings),
            arbiter: Arc::new(RunControlArbiter::new()),
            snapshots: Arc::new(RunSnapshotStore::new()),
            traces,
            ledger,
            auth,
            budgets: RwLock::new(HashMap::new()),
            pre_verified_plans: RwLock::new(PreVerifiedPlanRegistry::new()),
            batch_policies: RwLock::new(HashMap::new()),
            rate_limiter: RateLimiter::new(RateLimitConfig::default()),
            audit,
            validations: Arc::new(ValidationStore::new()),
            screenshot_gate: Arc::new(ScreenshotGate::new()),
            active_frontend_instance_id: RwLock::new(None),
            screenshot_settings: RwLock::new(ScreenshotGateSettings::default()),
            known_sq_balance: RwLock::new(None),
            pending_stop_triggers: RwLock::new(HashMap::new()),
            agent_launch_trackers: RwLock::new(HashMap::new()),
            network_fingerprint_override: RwLock::new(None),
            untrusted_notes: RwLock::new(HashMap::new()),
            approved_pair_tokens: RwLock::new(HashMap::new()),
            csrf_process_key,
            revocation_tx,
            actual_port: AtomicU16::new(0),
            listener_running: AtomicBool::new(false),
            locale: RwLock::new(initial_locale),
            locale_explicit: AtomicBool::new(locale_explicit),
        }))
    }

    pub fn get_locale(&self) -> ConsoleLocale {
        *self.locale.read().unwrap_or_else(|e| e.into_inner())
    }

    pub fn set_locale(&self, next: ConsoleLocale) {
        {
            let mut guard = self.locale.write().unwrap_or_else(|e| e.into_inner());
            *guard = next;
        }
        self.locale_explicit.store(true, Ordering::Relaxed);
    }

    pub fn has_explicit_locale(&self) -> bool {
        self.locale_explicit.load(Ordering::Relaxed)
    }

    pub fn set_active_frontend_instance_id(&self, id: &str) {
        let trimmed = id.trim();
        let mut guard = self
            .active_frontend_instance_id
            .write()
            .unwrap_or_else(|e| e.into_inner());
        if trimmed.is_empty() {
            *guard = None;
        } else {
            *guard = Some(trimmed.to_string());
        }
    }

    pub fn get_active_frontend_instance_id(&self) -> Option<String> {
        self.active_frontend_instance_id
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn get_screenshot_settings(&self) -> ScreenshotGateSettings {
        self.screenshot_settings
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn set_screenshot_settings(&self, next: ScreenshotGateSettings) {
        let mut guard = self
            .screenshot_settings
            .write()
            .unwrap_or_else(|e| e.into_inner());
        *guard = next;
    }

    pub fn derive_form_csrf_token(&self, session_id: &str, token: &str) -> String {
        sha256_hex(format!("fgaa-csrf-v1:{}:{session_id}:{token}", self.csrf_process_key).as_bytes())
    }

    pub fn subscribe_revocations(&self) -> broadcast::Receiver<String> {
        self.revocation_tx.subscribe()
    }

    pub fn notify_session_revoked(&self, session_id: &str) {
        let _ = self.revocation_tx.send(session_id.to_string());
    }

    pub fn set_untrusted_notes(&self, instance_id: &str, notes: impl Into<String>) {
        let mut guard = self
            .untrusted_notes
            .write()
            .unwrap_or_else(|e| e.into_inner());
        guard.insert(instance_id.to_string(), notes.into());
    }

    pub fn get_untrusted_notes(&self, instance_id: &str) -> Option<String> {
        self.untrusted_notes
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .get(instance_id)
            .cloned()
    }

    pub fn store_approved_pair_token(&self, challenge_id: &str, peer_token: String) {
        let mut guard = self
            .approved_pair_tokens
            .write()
            .unwrap_or_else(|e| e.into_inner());
        guard.insert(challenge_id.to_string(), peer_token);
    }

    pub fn take_approved_pair_token(&self, challenge_id: &str) -> Option<String> {
        let mut guard = self
            .approved_pair_tokens
            .write()
            .unwrap_or_else(|e| e.into_inner());
        guard.remove(challenge_id)
    }

    pub fn get_settings(&self) -> AgentConsoleSettings {
        self.settings
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn update_settings(&self, next: AgentConsoleSettings) -> Result<(), String> {
        self.paths.save_settings(&next)?;
        let mut guard = self.settings.write().unwrap_or_else(|e| e.into_inner());
        *guard = next;
        Ok(())
    }

    pub fn actual_port(&self) -> u16 {
        self.actual_port.load(Ordering::Relaxed)
    }

    pub fn set_listener_state(&self, running: bool, port: u16) {
        self.actual_port.store(port, Ordering::Relaxed);
        self.listener_running.store(running, Ordering::Relaxed);
    }

    pub fn is_listener_running(&self) -> bool {
        self.listener_running.load(Ordering::Relaxed)
    }

    /// Local-UI-only update of the optional local webhook URL (API-07).
    /// NEVER expose this mutation on any external HTTP/SSR/API/MCP route.
    pub fn update_local_webhook_url(&self, raw_url: Option<String>) -> Result<Option<String>, String> {
        let validated = store::validate_local_webhook_url(raw_url)?;
        let mut settings = self.get_settings();
        settings.local_webhook_url = validated.clone();
        self.update_settings(settings)?;
        let host_label = validated
            .as_deref()
            .and_then(|u| url::Url::parse(u).ok())
            .and_then(|u| u.host_str().map(str::to_string))
            .unwrap_or_else(|| "disabled".to_string());
        self.audit.record_security_event(
            "local_webhook_update",
            "updated",
            200,
            None,
            "local_user",
            None,
            None,
            &format!("host={host_label}"),
        );
        Ok(validated)
    }

    pub fn get_local_webhook_url(&self) -> Option<String> {
        self.get_settings().local_webhook_url
    }

    /// Updates host-observed device health, emits threshold alerts onto SSE/poll, and forwards
    /// any triggered alerts to the optional local-UI-only webhook (API-07).
    pub fn observe_device_health(
        &self,
        instance_id: &str,
        health: snapshot::DeviceHealthSnapshot,
    ) -> Vec<SanitizedEvent> {
        let emitted = self.snapshots.update_device_health(instance_id, health);
        for alert in &emitted {
            self.maybe_dispatch_local_webhook(alert);
        }
        emitted
    }

    /// API-07: Fire-and-forget non-blocking POST (5s timeout, 1 attempt) to the local-UI-only
    /// webhook URL when a high-priority abnormal/health/completion event occurs.
    pub fn maybe_dispatch_local_webhook(&self, event: &SanitizedEvent) {
        let is_high_priority = matches!(
            event.event_type.as_str(),
            "modalBlocked"
                | "watchdogStall"
                | "inventoryFull"
                | "batchCompleted"
                | "finished"
                | "temperatureHigh"
                | "temperatureRecovered"
                | "blackFrameDetected"
                | "batteryLow"
        ) || event.code.as_deref() == Some("InventoryFullReport");
        if !is_high_priority {
            return;
        }
        let Some(url) = self.get_local_webhook_url() else {
            return;
        };
        let payload = serde_json::json!({
            "eventId": event.event_id,
            "instanceId": event.instance_id,
            "eventType": event.event_type,
            "code": event.code,
            "summary": event.summary,
            "observedAt": event.observed_at.to_rfc3339(),
        });
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let client = match reqwest::Client::builder()
                    .timeout(std::time::Duration::from_secs(5))
                    .build()
                {
                    Ok(c) => c,
                    Err(_) => return,
                };
                if let Err(err) = client.post(&url).json(&payload).send().await {
                    let host = url::Url::parse(&url)
                        .ok()
                        .and_then(|u| u.host_str().map(str::to_string))
                        .unwrap_or_else(|| "webhook".to_string());
                    log::warn!(
                        "Agent Console local webhook POST to {host} failed: {}",
                        store::redact_audit_text(&err.to_string())
                    );
                }
            });
        }
    }

    /// API-05: Mutates the active `TaskResourceBudget` for `instance_id` under write lock.
    pub fn with_task_budget_mut<R>(
        &self,
        instance_id: &str,
        f: impl FnOnce(&mut budget::TaskResourceBudget) -> R,
    ) -> Option<R> {
        let mut budgets = self.budgets.write().unwrap_or_else(|e| e.into_inner());
        budgets.get_mut(instance_id).map(f)
    }

    pub fn budget_snapshot(&self, instance_id: &str) -> Option<budget::TaskResourceBudgetSnapshot> {
        self.budgets
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .get(instance_id)
            .map(|b| b.snapshot())
    }

    /// API-05: Updates `stop_conditions.max_runs` on the active batch policy (if any) and returns
    /// the updated copy.
    pub fn update_active_batch_limit_runs(
        &self,
        instance_id: &str,
        limit_runs: u32,
    ) -> Option<ActiveBatchPolicy> {
        let mut policies = self
            .batch_policies
            .write()
            .unwrap_or_else(|e| e.into_inner());
        let policy = policies.get_mut(instance_id)?;
        policy.stop_conditions.max_runs = Some(u64::from(limit_runs));
        Some(policy.clone())
    }

    /// Local-UI-only update of the Saint Quartz refill switch (T39).
    /// NEVER expose this mutation on any external HTTP/SSR/API/MCP route.
    pub fn update_local_sq_policy(&self, next: SqRefillPolicy) -> Result<AgentConsoleSettings, String> {
        let mut settings = self.get_settings();
        settings.sq_refill_policy = next;
        self.update_settings(settings.clone())?;
        {
            let mut budgets = self.budgets.write().unwrap_or_else(|e| e.into_inner());
            for budget in budgets.values_mut() {
                budget.apply_local_sq_policy(next);
            }
        }
        self.audit.record_security_event(
            "local_sq_policy_update",
            "updated",
            200,
            None,
            "local_user",
            None,
            None,
            &format!("allowSqRefill={}", next.allow_sq_refill),
        );
        Ok(settings)
    }

    pub fn get_sq_policy(&self) -> SqRefillPolicy {
        self.get_settings().sq_refill_policy
    }

    /// Local-UI-only switch enabling guarded fallback manual input (`tap` / `swipe` / `back`).
    /// NEVER expose this mutation on any external HTTP/SSR/API/MCP route.
    pub fn update_local_fallback_input_enabled(
        &self,
        enabled: bool,
    ) -> Result<AgentConsoleSettings, String> {
        let mut settings = self.get_settings();
        settings.fallback_input_enabled = enabled;
        self.update_settings(settings.clone())?;
        self.audit.record_security_event(
            "local_fallback_input_policy_update",
            "updated",
            200,
            None,
            "local_user",
            None,
            None,
            &format!("fallbackInputEnabled={enabled}"),
        );
        Ok(settings)
    }

    pub fn is_fallback_input_enabled(&self) -> bool {
        self.get_settings().fallback_input_enabled
    }

    pub fn set_known_sq_balance(&self, balance: Option<u32>) {
        {
            let mut guard = self
                .known_sq_balance
                .write()
                .unwrap_or_else(|e| e.into_inner());
            *guard = balance;
        }
        let mut budgets = self.budgets.write().unwrap_or_else(|e| e.into_inner());
        for budget in budgets.values_mut() {
            budget.update_known_sq_balance(balance);
        }
    }

    pub fn known_sq_balance(&self) -> Option<u32> {
        *self
            .known_sq_balance
            .read()
            .unwrap_or_else(|e| e.into_inner())
    }

    pub fn register_batch_policy(&self, policy: ActiveBatchPolicy) {
        let instance_id = policy.instance_id.clone();
        self.pending_stop_triggers
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&instance_id);
        self.batch_policies
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert(instance_id, policy);
    }

    pub fn active_batch_policy(&self, instance_id: &str) -> Option<ActiveBatchPolicy> {
        self.batch_policies
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .get(instance_id)
            .cloned()
    }

    pub fn clear_batch_policy(&self, instance_id: &str) {
        self.batch_policies
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .remove(instance_id);
        self.pending_stop_triggers
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .remove(instance_id);
        self.agent_launch_trackers
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .remove(instance_id);
    }

    /// Registers an Agent-launched Battle batch for live `battle-launcher-options.json` auto-decrement.
    /// Tasks-tab runs NEVER call this method and remain 100% immutable.
    pub fn register_agent_launch_tracker(
        &self,
        instance_id: &str,
        preset_id: impl Into<String>,
        batch_id: impl Into<String>,
        native_task_id: Option<i64>,
    ) {
        let mut guard = self
            .agent_launch_trackers
            .write()
            .unwrap_or_else(|e| e.into_inner());
        guard.insert(
            instance_id.to_string(),
            ActiveAgentLaunchTracker {
                preset_id: preset_id.into(),
                batch_id: batch_id.into(),
                native_task_id: native_task_id.filter(|&id| id > 0),
                seen_unified_event: false,
                last_refills: 0,
                last_runs: 0,
                last_mats: 0,
                last_ce_drops: 0,
            },
        );
    }

    pub fn bind_agent_launch_task_id(&self, instance_id: &str, native_task_id: i64) {
        if native_task_id <= 0 {
            return;
        }
        let mut guard = self
            .agent_launch_trackers
            .write()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(tracker) = guard.get_mut(instance_id) {
            if tracker.native_task_id.is_none() {
                tracker.native_task_id = Some(native_task_id);
            }
        }
    }

    pub fn clear_agent_launch_tracker(&self, instance_id: &str) {
        self.agent_launch_trackers
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .remove(instance_id);
    }

    /// Resolves the active Wi-Fi/network fingerprint (honoring test override if set).
    pub fn current_network_fingerprint(&self) -> NetworkFingerprint {
        if let Some(overridden) = self
            .network_fingerprint_override
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
        {
            return overridden;
        }
        current_network_fingerprint()
    }

    #[allow(dead_code)]
    pub fn set_network_fingerprint_override(&self, next: Option<NetworkFingerprint>) {
        let mut guard = self
            .network_fingerprint_override
            .write()
            .unwrap_or_else(|e| e.into_inner());
        *guard = next;
    }

    fn observe_agent_launch_consumption_line(&self, instance_id: &str, line: &str) {
        if line.len() > 131_072 {
            return;
        }
        // Fast path: skip JSON parse if no Agent-launched batch is active on this instance.
        {
            let guard = self
                .agent_launch_trackers
                .read()
                .unwrap_or_else(|e| e.into_inner());
            if !guard.contains_key(instance_id) {
                return;
            }
        }
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            return;
        };
        if value.get("protocol").and_then(|v| v.as_u64()) != Some(1) {
            return;
        }
        let Some(event_type) = value.get("event").and_then(|v| v.as_str()) else {
            return;
        };
        let Some(payload) = value.get("payload").and_then(|v| v.as_object()) else {
            return;
        };
        let event_task_id = value.get("nativeTaskId").and_then(|v| v.as_i64());

        let (preset_id_opt, delta) = {
            let mut guard = self
                .agent_launch_trackers
                .write()
                .unwrap_or_else(|e| e.into_inner());
            let Some(tracker) = guard.get_mut(instance_id) else {
                return;
            };
            if let (Some(expected_tid), Some(actual_tid)) = (tracker.native_task_id, event_task_id)
            {
                if expected_tid != actual_tid {
                    return;
                }
            }

            let mut delta = ConsumptionDelta::default();
            let advance_u32 = |reported: Option<u64>, last: &mut u32, out: &mut u32| {
                if let Some(raw) = reported {
                    let rep = raw.min(u64::from(u32::MAX)) as u32;
                    if rep > *last {
                        *out = out.saturating_add(rep - *last);
                        *last = rep;
                    }
                }
            };

            match event_type {
                "resourceConsumption" => {
                    let event_mode = payload.get("mode").and_then(|v| v.as_str());
                    if event_mode.is_none() || event_mode == Some("Battle") {
                        tracker.seen_unified_event = true;
                        advance_u32(
                            payload.get("refills").and_then(|v| v.as_u64()),
                            &mut tracker.last_refills,
                            &mut delta.refills,
                        );
                        advance_u32(
                            payload.get("completedRuns").and_then(|v| v.as_u64()),
                            &mut tracker.last_runs,
                            &mut delta.runs,
                        );
                        advance_u32(
                            payload.get("materials").and_then(|v| v.as_u64()),
                            &mut tracker.last_mats,
                            &mut delta.materials,
                        );
                        advance_u32(
                            payload.get("ceDrops").and_then(|v| v.as_u64()),
                            &mut tracker.last_ce_drops,
                            &mut delta.ce_drops,
                        );
                    }
                }
                "notify" => match payload.get("code").and_then(|v| v.as_str()).unwrap_or("") {
                    "BetweenRuns" => {
                        advance_u32(
                            payload.get("refills").and_then(|v| v.as_u64()),
                            &mut tracker.last_refills,
                            &mut delta.refills,
                        );
                        advance_u32(
                            payload.get("runs").and_then(|v| v.as_u64()),
                            &mut tracker.last_runs,
                            &mut delta.runs,
                        );
                        advance_u32(
                            payload.get("ceDrops").and_then(|v| v.as_u64()),
                            &mut tracker.last_ce_drops,
                            &mut delta.ce_drops,
                        );
                    }
                    "CEDropped" => {
                        if !tracker.seen_unified_event {
                            let next = tracker.last_ce_drops.saturating_add(1);
                            advance_u32(
                                Some(u64::from(next)),
                                &mut tracker.last_ce_drops,
                                &mut delta.ce_drops,
                            );
                        }
                    }
                    _ => {}
                },
                "betweenRunsBoundary" => {
                    advance_u32(
                        payload.get("completedRuns").and_then(|v| v.as_u64()),
                        &mut tracker.last_runs,
                        &mut delta.runs,
                    );
                }
                "finished" => {
                    if let Some(battle) = payload
                        .get("details")
                        .and_then(|v| v.get("battle"))
                        .and_then(|v| v.as_object())
                    {
                        advance_u32(
                            battle
                                .get("refills")
                                .or_else(|| battle.get("timesRefilled"))
                                .and_then(|v| v.as_u64()),
                            &mut tracker.last_refills,
                            &mut delta.refills,
                        );
                        advance_u32(
                            battle
                                .get("runs")
                                .or_else(|| battle.get("timesRan"))
                                .and_then(|v| v.as_u64()),
                            &mut tracker.last_runs,
                            &mut delta.runs,
                        );
                        advance_u32(
                            battle
                                .get("ceDrops")
                                .or_else(|| battle.get("ceDropCount"))
                                .and_then(|v| v.as_u64()),
                            &mut tracker.last_ce_drops,
                            &mut delta.ce_drops,
                        );
                        if let Some(mats_obj) =
                            battle.get("materials").and_then(|v| v.as_object())
                        {
                            let total_mats: u64 = mats_obj
                                .values()
                                .filter_map(|v| v.as_u64())
                                .sum();
                            advance_u32(
                                Some(total_mats),
                                &mut tracker.last_mats,
                                &mut delta.materials,
                            );
                        }
                    }
                    let pid = tracker.preset_id.clone();
                    guard.remove(instance_id);
                    return if !delta.is_empty() {
                        let _ = apply_consumption_delta(&self.paths.storage_root, &pid, delta);
                    } else {
                        ()
                    };
                }
                _ => {}
            }

            let pid = if delta.is_empty() {
                None
            } else {
                Some(tracker.preset_id.clone())
            };
            (pid, delta)
        };

        if let Some(preset_id) = preset_id_opt {
            let _ = apply_consumption_delta(&self.paths.storage_root, &preset_id, delta);
        }
    }

    pub fn take_pending_stop_trigger(&self, instance_id: &str) -> Option<StopTriggerReason> {
        self.pending_stop_triggers
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .remove(instance_id)
    }

    /// Evaluates active batch composite stop conditions for `instance_id` and latches any trigger.
    pub fn evaluate_active_batch_stop_conditions(
        &self,
        instance_id: &str,
        current_raid_hp: Option<u64>,
    ) -> Option<StopTriggerReason> {
        let policy = self.active_batch_policy(instance_id)?;
        let snapshot = self.snapshots.get_snapshot(instance_id, Some(&self.arbiter));
        let ledger = self.ledger.snapshot();
        let trigger = evaluate_stop_conditions(&policy, &snapshot, &ledger, current_raid_hp, Utc::now())?;
        {
            let mut policies = self
                .batch_policies
                .write()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(p) = policies.get_mut(instance_id) {
                if p.triggered_reason.is_none() {
                    p.triggered_reason = Some(trigger.clone());
                }
            }
        }
        self.pending_stop_triggers
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert(instance_id.to_string(), trigger.clone());
        self.ledger.record_intervention(
            "batch_stop_triggered",
            instance_id,
            snapshot.run_id.as_deref(),
            &format!("kind={} detail={}", trigger.kind, trigger.detail),
        );
        Some(trigger)
    }

    /// Single host reduction hook called BEFORE GUI event emission.
    /// Automatically updates `RecentTracesStore`, `CampaignLedgerStore`, `TaskResourceBudget`,
    /// `known_sq_balance`, live Agent-launched `battle-launcher-options.json` auto-decrement,
    /// and evaluates any active declarative batch stop conditions (P4-7d / RC-07).
    pub fn observe_task_event_line(&self, instance_id: &str, line: &str) -> Option<SanitizedEvent> {
        self.observe_agent_launch_consumption_line(instance_id, line);

        // Resolve single configured refill resource fallback for events that omit explicit resource.
        let default_refill_resource = {
            let from_budget = self
                .budgets
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .get(instance_id)
                .and_then(|b| b.single_configured_resource());
            from_budget.or_else(|| {
                let policies = self
                    .batch_policies
                    .read()
                    .unwrap_or_else(|e| e.into_inner());
                let policy = policies.get(instance_id)?;
                if policy.refill_priority_queue.len() == 1 {
                    Some(policy.refill_priority_queue[0])
                } else {
                    None
                }
            })
        };

        let (evt, observed_refills, health_alerts) = self
            .snapshots
            .observe_task_event_line_with_alerts(
                instance_id,
                line,
                Some(&self.arbiter),
                Some(&self.traces),
                Some(&self.ledger),
                default_refill_resource,
            )?;

        if !observed_refills.is_empty() {
            let mut sq_delta_total = 0u32;
            let campaign_sq = self.ledger.sq_consumed().min(u64::from(u32::MAX)) as u32;
            {
                let mut budgets = self.budgets.write().unwrap_or_else(|e| e.into_inner());
                let mut budget_opt = budgets.get_mut(instance_id);
                for (res_opt, delta) in &observed_refills {
                    if *res_opt == Some(budget::RefillResource::Sq) {
                        sq_delta_total = sq_delta_total.saturating_add(*delta);
                    }
                    if let Some(budget) = budget_opt.as_deref_mut() {
                        budget.record_observed_refill(*res_opt, *delta);
                    }
                }
                if let Some(budget) = budget_opt {
                    budget.sync_campaign_sq_consumed(campaign_sq);
                }
            }
            if sq_delta_total > 0 {
                let mut guard = self
                    .known_sq_balance
                    .write()
                    .unwrap_or_else(|e| e.into_inner());
                if let Some(ref mut bal) = *guard {
                    *bal = bal.saturating_sub(sq_delta_total);
                }
            }
        }

        if evt.event_type == "accountResources" {
            let sq = evt
                .summary
                .get("sqBalance")
                .and_then(|v| v.as_u64())
                .map(|n| n.min(u64::from(u32::MAX)) as u32);
            if sq.is_some() {
                self.set_known_sq_balance(sq);
            }
        }
        self.maybe_dispatch_local_webhook(&evt);
        for alert in &health_alerts {
            self.maybe_dispatch_local_webhook(alert);
        }
        if matches!(
            evt.event_type.as_str(),
            "notify"
                | "battleTraceSummary"
                | "betweenRunsBoundary"
                | "resourceConsumption"
                | "battleProgress"
        ) {
            let _ = self.evaluate_active_batch_stop_conditions(instance_id, None);
        }
        Some(evt)
    }

    /// Unconditional local takeover with audit record & sub-100ms revocation guarantee.
    pub fn local_takeover(&self, instance_id: &str) -> LocalRevocationReport {
        let report = self.arbiter.local_takeover(instance_id);
        self.audit.record_security_event(
            "local_takeover",
            "revoked",
            200,
            report.revoked_writer_session.as_deref(),
            "local_user",
            Some(instance_id),
            None,
            &format!(
                "epoch={} revocationUs={} cancelledPatch={:?}",
                report.new_control_epoch, report.host_revocation_micros, report.cancelled_patch_id
            ),
        );
        report
    }

    /// Unconditional local emergency stop: revokes all external leases before Tasker `post_stop`.
    pub fn local_emergency_stop(&self, instance_id: &str) -> LocalRevocationReport {
        let report = self.arbiter.local_emergency_stop(instance_id);
        self.audit.record_security_event(
            "local_emergency_stop",
            "revoked",
            200,
            report.revoked_writer_session.as_deref(),
            "local_user",
            Some(instance_id),
            None,
            &format!(
                "epoch={} revocationUs={} cancelledPatch={:?}",
                report.new_control_epoch, report.host_revocation_micros, report.cancelled_patch_id
            ),
        );
        report
    }

    /// Registers or replaces the task resource budget for an instance run.
    pub fn register_task_budget(&self, instance_id: &str, budget: TaskResourceBudget) {
        let mut guard = self.budgets.write().unwrap_or_else(|e| e.into_inner());
        guard.insert(instance_id.to_string(), budget);
    }

    /// Revokes a session and drops any active write lease / pending patches it owned.
    pub fn revoke_session_and_leases(&self, session_id: &str) -> Result<bool, String> {
        let revoked = self.auth.revoke_session(session_id)?;
        if revoked {
            self.arbiter.on_session_revoked(session_id);
            self.notify_session_revoked(session_id);
            self.audit.record_security_event(
                "session_revoke",
                "revoked",
                200,
                Some(session_id),
                "local_user",
                None,
                None,
                "manual session revocation",
            );
        }
        Ok(revoked)
    }
}

/// Initializes (once) and returns the process-wide shared `AgentConsoleRuntime`.
pub fn init_shared_runtime(storage_root: PathBuf) -> Result<Arc<AgentConsoleRuntime>, String> {
    if let Some(existing) = SHARED_RUNTIME.get() {
        return Ok(Arc::clone(existing));
    }
    let runtime = AgentConsoleRuntime::new(storage_root)?;
    let _ = SHARED_RUNTIME.set(Arc::clone(&runtime));
    Ok(SHARED_RUNTIME
        .get()
        .cloned()
        .unwrap_or(runtime))
}

/// Returns the shared `AgentConsoleRuntime` if already initialized.
pub fn shared_runtime() -> Option<Arc<AgentConsoleRuntime>> {
    SHARED_RUNTIME.get().cloned()
}

#[cfg(test)]
mod tests {
    use super::arbiter::*;
    use super::auth::*;
    use super::budget::*;
    use super::secrets::*;
    use super::snapshot::*;
    use super::store::*;
    use super::*;
    use chrono::Duration as ChronoDuration;
    use chrono::Utc;
    use std::net::{IpAddr, Ipv4Addr};
    use tempfile::TempDir;

    // ------------------------------------------------------------------------
    // T08: Hard SQ exclusion & monotonic non-expandable resource budget
    // ------------------------------------------------------------------------
    #[test]
    fn t08_sq_hard_excluded_and_budget_is_monotonic_non_expandable() {
        // Even if SQ is passed at construction on an externally managed run, SQ is hard-stripped.
        let mut budget = TaskResourceBudget::new_for_task(
            "task-1",
            "run-1",
            true,
            vec![RefillResource::Gold, RefillResource::Sq],
            3,
            true,
        );
        let snap = budget.snapshot();
        assert!(snap.sq_hard_forbidden);
        assert_eq!(snap.original_allowed_resources, vec![RefillResource::Gold]);

        // Direct SQ refill attempt at executor layer is permanently rejected.
        assert_eq!(
            budget.reserve_refill(RefillResource::Sq),
            Err(BudgetError::SqPermanentlyForbidden)
        );

        // External agent cannot expand cap or inject SQ or add non-preauthorized Bronze apples.
        assert_eq!(
            budget.apply_external_adjustment(true, Some(5), None),
            Err(BudgetError::BudgetExpansionForbidden {
                requested: 5,
                original_cap: 3,
            })
        );
        assert_eq!(
            budget.apply_external_adjustment(true, Some(2), Some(&[RefillResource::Sq])),
            Err(BudgetError::SqPermanentlyForbidden)
        );
        assert_eq!(
            budget.apply_external_adjustment(true, Some(2), Some(&[RefillResource::Bronze])),
            Err(BudgetError::ResourceNotPreAuthorized {
                resource: RefillResource::Bronze
            })
        );

        // External agent CAN tighten cap to 2 and consume 2 gold apples.
        budget
            .apply_external_adjustment(true, Some(2), Some(&[RefillResource::Gold]))
            .unwrap();
        let r1 = budget.reserve_refill(RefillResource::Gold).unwrap();
        budget.confirm_refill(&r1).unwrap();
        let r2 = budget.reserve_refill(RefillResource::Gold).unwrap();
        budget.confirm_refill(&r2).unwrap();
        assert_eq!(budget.consumed(), 2);
        assert_eq!(budget.remaining(), 0);
        assert!(matches!(
            budget.reserve_refill(RefillResource::Gold),
            Err(BudgetError::BudgetExhausted { .. })
        ));

        // Reconnect / re-auth / plan switch MUST NOT reset consumed count!
        budget.carry_over_across_transition(42);
        assert_eq!(budget.consumed(), 2);
        assert_eq!(budget.remaining(), 0);

        // Even tightening back up to original_cap (3) leaves only 1 remaining (3 - 2 = 1).
        budget.apply_external_adjustment(true, Some(3), None).unwrap();
        assert_eq!(budget.remaining(), 1);

        // Unknown refill outcome conservatively counts as spent & locks refills until local clear.
        let r3 = budget.reserve_refill(RefillResource::Gold).unwrap();
        budget.mark_refill_unknown(&r3).unwrap();
        assert!(budget.is_unknown_refill_paused());
        assert_eq!(budget.consumed(), 3);
        assert_eq!(
            budget.reserve_refill(RefillResource::Gold),
            Err(BudgetError::UnknownRefillOutcomePaused)
        );
    }

    // ------------------------------------------------------------------------
    // T09 & T18: Orthogonal epochs, sceneEpoch non-interference, reconnect invalidation,
    // and pre-verified plan tamper rejection
    // ------------------------------------------------------------------------
    #[test]
    fn t09_epochs_and_scene_epoch_do_not_invalidate_between_run_patch() {
        let arbiter = RunControlArbiter::new();
        let start = arbiter.on_run_started("inst-1", "run-a");

        // Stage a patch with exact epochs.
        let receipt = arbiter
            .admit_external_control(
                "inst-1",
                "sess-1",
                Some(100),
                ExternalControlRequest::StagePatch {
                    patch_id: "patch-1".into(),
                    run_id: "run-a".into(),
                    candidate_sha256: "abc123".into(),
                },
                PreconditionExpectation {
                    expected_control_epoch: Some(start.control_epoch),
                    expected_run_config_revision: Some(start.run_config_revision),
                    expected_connection_generation: Some(start.connection_generation),
                },
            )
            .unwrap();
        assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

        // Normal screen transitions bump sceneEpoch only — MUST NOT invalidate staged patch!
        arbiter.bump_scene_epoch("inst-1");
        arbiter.bump_scene_epoch("inst-1");
        let after_scene = arbiter.summary("inst-1");
        assert_eq!(after_scene.epochs.scene_epoch, 2);
        assert_eq!(after_scene.epochs.control_epoch, start.control_epoch);
        assert_eq!(
            after_scene.active_staged_patch.as_ref().unwrap().state,
            PatchLifecycleState::Staging
        );

        // Stale runConfigRevision precondition fails with 412.
        arbiter.bump_run_config_revision("inst-1");
        let err = arbiter
            .admit_external_control(
                "inst-1",
                "sess-1",
                Some(100),
                ExternalControlRequest::FinishCurrentBattle,
                PreconditionExpectation {
                    expected_control_epoch: Some(start.control_epoch),
                    expected_run_config_revision: Some(start.run_config_revision),
                    expected_connection_generation: Some(start.connection_generation),
                },
            )
            .unwrap_err();
        assert_eq!(err.http_status(), 412);

        // At-most-once commit per boundarySeq (T06): second commit on same boundarySeq fails.
        arbiter
            .update_patch_state("inst-1", "patch-1", PatchLifecycleState::Applied, Some(1))
            .unwrap();
        let dup = arbiter.update_patch_state(
            "inst-1",
            "patch-1",
            PatchLifecycleState::Applied,
            Some(1),
        );
        assert_eq!(dup.unwrap_err().http_status(), 409);

        // T18: Device disconnect/reconnect increments connectionGeneration & expires pending patch.
        let now_epochs = arbiter.epochs("inst-1");
        arbiter
            .admit_external_control(
                "inst-1",
                "sess-1",
                Some(100),
                ExternalControlRequest::StagePatch {
                    patch_id: "patch-2".into(),
                    run_id: "run-a".into(),
                    candidate_sha256: "def456".into(),
                },
                PreconditionExpectation {
                    expected_control_epoch: Some(now_epochs.control_epoch),
                    expected_run_config_revision: Some(now_epochs.run_config_revision),
                    expected_connection_generation: Some(now_epochs.connection_generation),
                },
            )
            .unwrap();
        let reconnected = arbiter.on_connection_generation_changed("inst-1");
        assert_eq!(
            reconnected.connection_generation,
            now_epochs.connection_generation + 1
        );
        let summary = arbiter.summary("inst-1");
        assert!(summary.active_writer_session.is_none());
        assert_eq!(
            summary.active_staged_patch.unwrap().state,
            PatchLifecycleState::Expired
        );
    }

    #[test]
    fn t18_pre_verified_plan_rejects_tampering_and_external_drafts() {
        let mut reg = PreVerifiedPlanRegistry::new();
        let original_entry = serde_json::json!({
            "autoskill_cmd": "a1,b2,#,c3",
            "card_priority": "WB,WA,WQ"
        });
        let hash = canonical_json_sha256_hex(&original_entry);

        // External draft cannot register itself as pre-verified.
        let bad_origin = PreVerifiedPlanRecord {
            preset_id: "preset-draft".into(),
            content_hash: hash.clone(),
            schema_version: 1,
            engine_compatibility: "fgaa-v1".into(),
            profile_id: "p1".into(),
            region: "CN".into(),
            quest_identity: "q-90pp".into(),
            formation_fingerprint: "fp-1".into(),
            resource_policy: PreVerifiedResourcePolicy {
                allowed_resources: vec![RefillResource::Gold],
                max_refills: 2,
            },
            verified_at: Utc::now(),
            verified_by: PlanVerifierOrigin::ExternalDraft,
        };
        assert_eq!(
            reg.register(bad_origin),
            Err(BudgetError::ExternalDraftCannotBePreVerified)
        );

        // Local trusted plan succeeds and validates against identical entry (even with reordered keys).
        let trusted = PreVerifiedPlanRecord {
            preset_id: "preset-1".into(),
            content_hash: hash,
            schema_version: 1,
            engine_compatibility: "fgaa-v1".into(),
            profile_id: "p1".into(),
            region: "CN".into(),
            quest_identity: "q-90pp".into(),
            formation_fingerprint: "fp-1".into(),
            resource_policy: PreVerifiedResourcePolicy {
                allowed_resources: vec![RefillResource::Gold],
                max_refills: 2,
            },
            verified_at: Utc::now(),
            verified_by: PlanVerifierOrigin::LocalTrustedUi,
        };
        reg.register(trusted).unwrap();

        let reordered = serde_json::json!({
            "card_priority": "WB,WA,WQ",
            "autoskill_cmd": "a1,b2,#,c3"
        });
        assert!(reg
            .verify_eligibility("preset-1", &reordered, "p1", "CN", "fgaa-v1")
            .is_ok());

        // Modifying battle-library.json in place immediately invalidates eligibility (T09/T18).
        let tampered = serde_json::json!({
            "autoskill_cmd": "a1,b2,#,c3,d1",
            "card_priority": "WB,WA,WQ"
        });
        assert!(matches!(
            reg.verify_eligibility("preset-1", &tampered, "p1", "CN", "fgaa-v1"),
            Err(BudgetError::PreVerifiedPlanTampered { .. })
        ));

        // Cross-account / cross-region mismatch is rejected.
        assert!(matches!(
            reg.verify_eligibility("preset-1", &reordered, "p2", "CN", "fgaa-v1"),
            Err(BudgetError::PreVerifiedPlanScopeMismatch { .. })
        ));
    }

    // ------------------------------------------------------------------------
    // T10: Session SHA-256 hash-only persistence, TTL, revoke, constant-time, MCP isolation
    // ------------------------------------------------------------------------
    #[test]
    fn t10_session_hash_only_ttl_revoke_and_mcp_isolation() {
        let dir = TempDir::new().unwrap();
        let paths = AgentConsolePaths::from_storage_root(dir.path());
        let store = SessionStore::load_or_new(paths.clone()).unwrap();

        // Memory-only `UntilAppExit` session works immediately and is NOT written to sessions.json.
        let ephemeral = store
            .create_session(
                "overnight-watch",
                SessionRole::Observer,
                SessionCapabilities::default(),
                SessionTtl::UntilAppExit,
            )
            .unwrap();
        assert!(ephemeral.plaintext_token.len() >= 43);
        let auth_ok = store
            .authenticate_web_or_peer_token(&ephemeral.plaintext_token, Utc::now())
            .unwrap();
        assert_eq!(auth_ok.role, SessionRole::Observer);
        assert!(auth_ok.require(ActionPermission::ReadStatus).is_ok());
        assert_eq!(
            auth_ok.require(ActionPermission::Pause).unwrap_err().http_status(),
            403
        );
        assert_eq!(
            auth_ok
                .require(ActionPermission::UseSqRefill)
                .unwrap_err()
                .http_status(),
            403
        );

        // Persistent 24h session writes ONLY SHA-256 hash to disk (zero plaintext token!).
        let timed = store
            .create_session(
                "tuner-24h",
                SessionRole::Tuner,
                SessionCapabilities::default(),
                SessionTtl::Hours24,
            )
            .unwrap();
        let raw_sessions_file = std::fs::read_to_string(&paths.sessions_file).unwrap();
        assert!(!raw_sessions_file.contains(&timed.plaintext_token));
        assert!(!raw_sessions_file.contains(&timed.csrf_token));
        assert!(!raw_sessions_file.contains(&ephemeral.summary.session_id));
        assert!(raw_sessions_file.contains(&sha256_hex(timed.plaintext_token.as_bytes())));

        // Reloading from disk preserves timed session and expires it after 24h.
        let reloaded = SessionStore::load_or_new(paths.clone()).unwrap();
        assert!(reloaded
            .authenticate_web_or_peer_token(&timed.plaintext_token, Utc::now())
            .is_ok());
        assert_eq!(
            reloaded
                .authenticate_web_or_peer_token(
                    &timed.plaintext_token,
                    Utc::now() + ChronoDuration::hours(25)
                )
                .unwrap_err(),
            AuthError::InvalidOrExpiredToken
        );

        // Revocation immediately invalidates the token.
        assert!(reloaded.revoke_session(&timed.summary.session_id).unwrap());
        assert_eq!(
            reloaded
                .authenticate_web_or_peer_token(&timed.plaintext_token, Utc::now())
                .unwrap_err(),
            AuthError::SessionRevoked
        );

        // Strict isolation: web token CANNOT authenticate MCP, and MCP token CANNOT authenticate web!
        let mcp = store
            .create_mcp_client(
                "claude-mcp",
                SessionRole::Tuner,
                SessionCapabilities::default(),
                vec!["fgaa.run".into()],
                None,
            )
            .unwrap();
        assert!(store
            .authenticate_mcp_token(&ephemeral.plaintext_token, Utc::now())
            .is_err());
        assert!(store
            .authenticate_web_or_peer_token(&mcp.plaintext_token, Utc::now())
            .is_err());
        assert!(store
            .authenticate_mcp_token(&mcp.plaintext_token, Utc::now())
            .is_ok());
    }

    // ------------------------------------------------------------------------
    // T12: Rate limiter, Host DNS-rebinding guard, Origin/CSRF check, Idempotency
    // ------------------------------------------------------------------------
    #[test]
    fn t12_rate_limiter_host_guard_csrf_and_idempotency() {
        let local_ips = vec![IpAddr::V4(Ipv4Addr::new(192, 168, 1, 23))];
        let allowed_hosts = vec!["my-fgaa.local".to_string()];

        // Loopback allows localhost/127.0.0.1 only, rejects LAN IP and evil.com.
        assert!(validate_host_header(
            Some("127.0.0.1:12702"),
            BindScope::Loopback,
            12702,
            &local_ips,
            &allowed_hosts
        )
        .is_ok());
        assert!(validate_host_header(
            Some("192.168.1.23:12702"),
            BindScope::Loopback,
            12702,
            &local_ips,
            &allowed_hosts
        )
        .is_err());
        assert!(validate_host_header(
            Some("evil.example.com:12702"),
            BindScope::Lan,
            12702,
            &local_ips,
            &allowed_hosts
        )
        .is_err());

        // LAN mode allows own private IP and explicitly allowlisted private hostname, rejects wrong port.
        assert!(validate_host_header(
            Some("192.168.1.23:12702"),
            BindScope::Lan,
            12702,
            &local_ips,
            &allowed_hosts
        )
        .is_ok());
        assert!(validate_host_header(
            Some("my-fgaa.local:12702"),
            BindScope::Lan,
            12702,
            &local_ips,
            &allowed_hosts
        )
        .is_ok());
        assert!(validate_host_header(
            Some("192.168.1.23:12701"),
            BindScope::Lan,
            12702,
            &local_ips,
            &allowed_hosts
        )
        .is_err());

        // Origin & CSRF validation.
        let csrf = generate_high_entropy_token().unwrap();
        let csrf_hash = sha256_bytes(csrf.as_bytes());
        assert!(validate_origin_and_csrf(
            Some("http://192.168.1.23:12702"),
            "192.168.1.23:12702",
            &csrf_hash,
            &csrf
        )
        .is_ok());
        assert_eq!(
            validate_origin_and_csrf(
                Some("http://evil.com"),
                "192.168.1.23:12702",
                &csrf_hash,
                &csrf
            )
            .unwrap_err()
            .http_status(),
            403
        );
        assert_eq!(
            validate_origin_and_csrf(
                Some("http://192.168.1.23:12702"),
                "192.168.1.23:12702",
                &csrf_hash,
                "wrong-csrf"
            )
            .unwrap_err()
            .http_status(),
            403
        );

        // Rate limiter enforces unauth cap and SSE concurrency cap.
        let limiter = RateLimiter::new(RateLimitConfig {
            unauth_per_minute: 2,
            read_per_minute: 3,
            write_per_minute: 2,
            max_concurrent_validations: 1,
            max_total_sse_streams: 2,
            max_sse_streams_per_session: 1,
        });
        assert!(limiter.check_unauth("192.168.1.50").is_ok());
        assert!(limiter.check_unauth("192.168.1.50").is_ok());
        assert_eq!(
            limiter.check_unauth("192.168.1.50").unwrap_err().http_status(),
            429
        );
        let _sse1 = limiter.try_acquire_sse("sess-a").unwrap();
        assert_eq!(
            limiter.try_acquire_sse("sess-a").unwrap_err().http_status(),
            429
        );
        drop(_sse1);
        assert!(limiter.try_acquire_sse("sess-a").is_ok());

        // Idempotency replay vs conflicting payload (T12).
        let arbiter = RunControlArbiter::new();
        arbiter.store_idempotency(
            "inst-1",
            "idem-1".into(),
            "hash-A".into(),
            202,
            serde_json::json!({"ok": true}),
        );
        assert!(matches!(
            arbiter.check_idempotency("inst-1", "idem-1", "hash-A"),
            Ok(IdempotencyLookup::Replay(_))
        ));
        assert_eq!(
            arbiter
                .check_idempotency("inst-1", "idem-1", "hash-B")
                .unwrap_err()
                .http_status(),
            409
        );
    }

    // ------------------------------------------------------------------------
    // T14, T15, T16, T17: Local takeover <100ms, strict own-session resume,
    // AI-6 / P4-5 exclusivity, single-writer & single-staged-patch
    // ------------------------------------------------------------------------
    #[test]
    fn t14_t15_t16_t17_arbiter_priority_resume_and_concurrency_matrix() {
        let dir = TempDir::new().unwrap();
        let rt = AgentConsoleRuntime::new(dir.path()).unwrap();
        rt.arbiter.on_run_started("inst-1", "run-1");

        // External sess-A pauses -> only sess-A can resume, sess-B gets 409!
        rt.arbiter
            .admit_external_control(
                "inst-1",
                "sess-A",
                Some(10),
                ExternalControlRequest::Pause,
                PreconditionExpectation {
                    expected_control_epoch: None,
                    expected_run_config_revision: None,
                    expected_connection_generation: None,
                },
            )
            .unwrap();
        assert_eq!(
            rt.arbiter
                .admit_external_control(
                    "inst-1",
                    "sess-B",
                    Some(10),
                    ExternalControlRequest::Resume,
                    PreconditionExpectation {
                        expected_control_epoch: None,
                        expected_run_config_revision: None,
                        expected_connection_generation: None,
                    },
                )
                .unwrap_err()
                .http_status(),
            409
        );
        rt.arbiter
            .admit_external_control(
                "inst-1",
                "sess-A",
                Some(10),
                ExternalControlRequest::Resume,
                PreconditionExpectation {
                    expected_control_epoch: None,
                    expected_run_config_revision: None,
                    expected_connection_generation: None,
                },
            )
            .unwrap();

        // Single-writer conflict: sess-A holds writer lease, sess-B gets 409 (T10).
        assert_eq!(
            rt.arbiter
                .admit_external_control(
                    "inst-1",
                    "sess-B",
                    Some(10),
                    ExternalControlRequest::FinishCurrentBattle,
                    PreconditionExpectation {
                        expected_control_epoch: None,
                        expected_run_config_revision: None,
                        expected_connection_generation: None,
                    },
                )
                .unwrap_err()
                .http_status(),
            409
        );

        // Single staged patch per run: second concurrent patch rejected 409 until first withdrawn.
        rt.arbiter
            .admit_external_control(
                "inst-1",
                "sess-A",
                Some(10),
                ExternalControlRequest::StagePatch {
                    patch_id: "p1".into(),
                    run_id: "run-1".into(),
                    candidate_sha256: "h1".into(),
                },
                PreconditionExpectation {
                    expected_control_epoch: None,
                    expected_run_config_revision: None,
                    expected_connection_generation: None,
                },
            )
            .unwrap();
        assert_eq!(
            rt.arbiter
                .admit_external_control(
                    "inst-1",
                    "sess-A",
                    Some(10),
                    ExternalControlRequest::StagePatch {
                        patch_id: "p2".into(),
                        run_id: "run-1".into(),
                        candidate_sha256: "h2".into(),
                    },
                    PreconditionExpectation {
                        expected_control_epoch: None,
                        expected_run_config_revision: None,
                        expected_connection_generation: None,
                    },
                )
                .unwrap_err()
                .http_status(),
            409
        );

        // T17: Local manual pause blocks external resume (409), allows WithdrawOwnPatch only.
        rt.arbiter.set_local_paused("inst-1", true);
        assert_eq!(
            rt.arbiter
                .admit_external_control(
                    "inst-1",
                    "sess-A",
                    Some(10),
                    ExternalControlRequest::Resume,
                    PreconditionExpectation {
                        expected_control_epoch: None,
                        expected_run_config_revision: None,
                        expected_connection_generation: None,
                    },
                )
                .unwrap_err()
                .error_code(),
            "LOCAL_PAUSE_CANNOT_BE_RESUMED_EXTERNALLY"
        );
        rt.arbiter
            .admit_external_control(
                "inst-1",
                "sess-A",
                Some(10),
                ExternalControlRequest::WithdrawOwnPatch {
                    patch_id: "p1".into(),
                },
                PreconditionExpectation {
                    expected_control_epoch: None,
                    expected_run_config_revision: None,
                    expected_connection_generation: None,
                },
            )
            .unwrap();

        // Safety pause also permanently blocks external resume (T17).
        rt.arbiter.set_safety_paused("inst-1", "foreground_guard");
        assert_eq!(
            rt.arbiter
                .admit_external_control(
                    "inst-1",
                    "sess-A",
                    Some(10),
                    ExternalControlRequest::Resume,
                    PreconditionExpectation {
                        expected_control_epoch: None,
                        expected_run_config_revision: None,
                        expected_connection_generation: None,
                    },
                )
                .unwrap_err()
                .error_code(),
            "SAFETY_PAUSE_CANNOT_BE_RESUMED_EXTERNALLY"
        );
        rt.arbiter.set_local_paused("inst-1", false);

        // T15: P4-5 remote approval freezes external writes (409).
        rt.arbiter.enter_p45_approval("inst-1", "appr-1");
        assert_eq!(
            rt.arbiter
                .admit_external_control(
                    "inst-1",
                    "sess-A",
                    Some(10),
                    ExternalControlRequest::Pause,
                    PreconditionExpectation {
                        expected_control_epoch: None,
                        expected_run_config_revision: None,
                        expected_connection_generation: None,
                    },
                )
                .unwrap_err()
                .error_code(),
            "P45_APPROVAL_ACTIVE"
        );
        rt.arbiter.leave_p45_approval("inst-1", "appr-1");

        // T16: AI-6 Smart Recovery holds exclusive control (409).
        rt.arbiter.enter_ai6_recovery("inst-1", "rec-1");
        assert_eq!(
            rt.arbiter
                .admit_external_control(
                    "inst-1",
                    "sess-A",
                    Some(10),
                    ExternalControlRequest::Pause,
                    PreconditionExpectation {
                        expected_control_epoch: None,
                        expected_run_config_revision: None,
                        expected_connection_generation: None,
                    },
                )
                .unwrap_err()
                .error_code(),
            "AI6_RECOVERY_EXCLUSIVE"
        );
        rt.arbiter.leave_ai6_recovery("inst-1", "rec-1");

        // T14: Local takeover revokes external writer & pending patch in < 100ms (100_000 us).
        rt.arbiter
            .admit_external_control(
                "inst-1",
                "sess-A",
                Some(10),
                ExternalControlRequest::StagePatch {
                    patch_id: "p3".into(),
                    run_id: "run-1".into(),
                    candidate_sha256: "h3".into(),
                },
                PreconditionExpectation {
                    expected_control_epoch: None,
                    expected_run_config_revision: None,
                    expected_connection_generation: None,
                },
            )
            .unwrap();
        let report = rt.local_takeover("inst-1");
        assert!(
            report.host_revocation_micros < 100_000,
            "Host revocation must be <100ms, got {}us",
            report.host_revocation_micros
        );
        assert_eq!(report.revoked_writer_session.as_deref(), Some("sess-A"));
        assert_eq!(report.cancelled_patch_id.as_deref(), Some("p3"));
    }

    // ------------------------------------------------------------------------
    // T25 + Snapshot honesty + Split-channel audit + Peer secrets isolation
    // ------------------------------------------------------------------------
    #[test]
    fn t25_local_storage_isolation_redaction_snapshot_honesty_and_split_audit() {
        let dir = TempDir::new().unwrap();
        let rt = AgentConsoleRuntime::new(dir.path()).unwrap();

        // All P4-7 local directories are strictly excluded from WebDAV sync.
        for path in [
            "data/fgaa/agent-console/settings.json",
            "agent-console/sessions.json",
            "agent-console/trusted-peers.json",
            "agent-console/audit.jsonl",
            "data/fgaa/agent-staged/p1.json",
            "data/fgaa/agent-drafts/d1.json",
        ] {
            assert!(is_strictly_local_non_sync_path(path), "Expected excluded: {path}");
        }
        assert!(!is_strictly_local_non_sync_path("data/fgaa/battle-library.json"));

        // Path traversal rejected for staged patches & drafts.
        assert!(rt.paths.staged_patch_path("../battle-library").is_err());
        assert!(rt.paths.draft_path("..\\evil").is_err());
        assert!(validate_device_slot("../escape").is_err());

        // Peer token secret round-trip + automatic log redaction.
        let secret_token = generate_high_entropy_token().unwrap();
        write_peer_token(dir.path(), "fgaa-dev-android1", &secret_token).unwrap();
        assert_eq!(
            read_peer_token(dir.path(), "fgaa-dev-android1").unwrap().as_deref(),
            Some(secret_token.as_str())
        );

        // Audit redacts registered secrets, URL tokens, and Bearer headers; split-channel keeps
        // security events safe from read-polling flood (T26).
        let sec_entry = rt.audit.record_security_event(
            "auth_fail",
            "denied",
            401,
            None,
            "anonymous",
            None,
            None,
            &format!(
                "GET /agent/s/{secret_token}/api/v1/status Authorization: Bearer {secret_token}"
            ),
        );
        assert!(!sec_entry.detail.contains(&secret_token));
        for _ in 0..200 {
            rt.audit.record_read_hit("sess-1", "/api/v1/status");
        }
        let flushed = rt.audit.flush_read_aggregates();
        assert_eq!(flushed.len(), 1);
        assert_eq!(flushed[0].detail, "readCount=200");
        assert_eq!(rt.audit.security_events_snapshot(10).len(), 1);
        let audit_disk = std::fs::read_to_string(rt.audit.audit_path()).unwrap();
        assert!(!audit_disk.contains(&secret_token));

        // Snapshot honest null semantics + incident sanitization + SSE replay.
        rt.snapshots.update_host_metadata(
            "inst-1",
            true,
            Some("prof-1".into()),
            Some("CN".into()),
        );
        let run_uuid = "12345678-1234-1234-1234-123456789abc";
        let ev1 = rt
            .observe_task_event_line(
                "inst-1",
                &serde_json::json!({
                    "protocol": 1,
                    "event": "started",
                    "runId": run_uuid,
                    "nativeTaskId": 77,
                    "sequence": 1,
                    "time": "2026-12-26T00:00:00Z",
                    "payload": { "taskId": "quest-1", "mode": "Battle" }
                })
                .to_string(),
            )
            .unwrap();
        // Non-protocol raw stdout is never emitted.
        assert!(rt
            .observe_task_event_line("inst-1", "RAW STDOUT SECRET LEAK")
            .is_none());

        let snap = rt.snapshots.get_snapshot("inst-1", Some(&rt.arbiter));
        assert_eq!(snap.current_ap.value, None);
        assert_eq!(snap.apple_inventory.value, None);
        assert_eq!(snap.current_wave.value, None);
        assert_eq!(snap.completed_runs.value, None);

        // BetweenRuns populates completed_runs and refills_consumed (NOT apple_inventory).
        rt.observe_task_event_line(
            "inst-1",
            &serde_json::json!({
                "protocol": 1,
                "event": "notify",
                "runId": run_uuid,
                "nativeTaskId": 77,
                "sequence": 2,
                "time": "2026-12-26T00:01:00Z",
                "payload": { "code": "BetweenRuns", "runs": 3, "refills": 1, "ceDrops": 0 }
            })
            .to_string(),
        )
        .unwrap();
        let snap2 = rt.snapshots.get_snapshot("inst-1", Some(&rt.arbiter));
        assert_eq!(snap2.completed_runs.value, Some(3));
        assert_eq!(snap2.refills_consumed.value, Some(1));
        assert_eq!(snap2.apple_inventory.value, None);

        // Finished with incident archives sanitized record (strips Windows paths & stack traces).
        rt.observe_task_event_line(
            "inst-1",
            &serde_json::json!({
                "protocol": 1,
                "event": "finished",
                "runId": run_uuid,
                "nativeTaskId": 77,
                "sequence": 3,
                "time": "2026-12-26T00:02:00Z",
                "payload": {
                    "status": "attention",
                    "reason": "support_stopped",
                    "details": {
                        "incident": {
                            "firstAnomalyCode": "support_stopped",
                            "firstAnomalyStep": "support",
                            "lastConfirmedStep": "run_start",
                            "observed": format!("error at C:\\Users\\secret\\file.kt token={secret_token}\n  at io.github.fgaa.Foo.bar(Foo.kt:10)")
                        }
                    }
                }
            })
            .to_string(),
        )
        .unwrap();

        let page = rt
            .snapshots
            .query_incidents(Some("prof-1"), Some("CN"), 0, 10);
        assert_eq!(page.total, 1);
        let obs = &page.items[0].observed_summary;
        assert!(!obs.contains(&secret_token));
        assert!(!obs.contains("C:\\Users\\secret"));
        assert!(!obs.contains("Foo.kt:10"));

        // SSE replay_since works from event 1.
        match rt.snapshots.replay_since(ev1.event_id) {
            SseReplayResult::Events(events) => assert_eq!(events.len(), 2),
            SseReplayResult::ResyncRequired { .. } => panic!("expected replay events"),
        }

        delete_peer_token(dir.path(), "fgaa-dev-android1").unwrap();
        assert!(read_peer_token(dir.path(), "fgaa-dev-android1")
            .unwrap()
            .is_none());
    }

    #[test]
    fn t27_peer_pairing_and_draft_staged_lifecycle() {
        let dir = TempDir::new().unwrap();
        let rt = AgentConsoleRuntime::new(dir.path()).unwrap();

        // Pair requests rejected when disabled.
        assert_eq!(
            rt.auth
                .create_pair_challenge(false, "dev-pc-1", "My-PC", "windows", SessionRole::Observer)
                .unwrap_err(),
            AuthError::PairRequestsDisabled
        );

        // Enable pairing -> 6-digit verify code -> wrong code rejected -> right code issues token.
        let ch = rt
            .auth
            .create_pair_challenge(true, "dev-pc-1", "My-PC", "windows", SessionRole::Tuner)
            .unwrap();
        assert_eq!(ch.verify_code.len(), 7);
        assert_eq!(
            rt.auth
                .approve_pair_challenge(
                    &ch.challenge_id,
                    "000-000",
                    SessionRole::Observer,
                    SessionCapabilities::default(),
                    Some("192.168.1.99".into()),
                    Some(12702),
                )
                .unwrap_err(),
            AuthError::PairVerifyCodeMismatch
        );
        let approved = rt
            .auth
            .approve_pair_challenge(
                &ch.challenge_id,
                &ch.verify_code,
                SessionRole::Tuner,
                SessionCapabilities::default(),
                Some("192.168.1.99".into()),
                Some(12702),
            )
            .unwrap();
        let authed = rt
            .auth
            .authenticate_web_or_peer_token(&approved.plaintext_peer_token, Utc::now())
            .unwrap();
        assert!(authed.is_trusted_peer);
        assert_eq!(authed.peer_device_id.as_deref(), Some("dev-pc-1"));

        // IP drift update & kick/revoke immediately drops peer access.
        assert!(rt
            .auth
            .update_trusted_peer_endpoint("dev-pc-1", "192.168.1.105".into(), 12702)
            .unwrap());
        assert!(rt.auth.revoke_trusted_peer("dev-pc-1").unwrap());
        assert_eq!(
            rt.auth
                .authenticate_web_or_peer_token(&approved.plaintext_peer_token, Utc::now())
                .unwrap_err(),
            AuthError::SessionRevoked
        );

        // Draft isolation & orphan staged patch cleanup.
        let draft = AgentDraftRecord {
            draft_id: "draft-001".into(),
            session_id: "sess-1".into(),
            title: "3T Castoria".into(),
            notes: Some("tuned wave 2".into()),
            base_preset_id: Some("preset-1".into()),
            base_library_revision: 1,
            validation_id: Some("val-1".into()),
            candidate_sha256: "abc".into(),
            candidate_battle_config: serde_json::json!({"autoskill_cmd": "a1,b2"}),
            diff_summary: vec!["autoskill_cmd changed".into()],
            created_at: Utc::now(),
            status: DraftStatus::PendingReview,
        };
        rt.paths.save_draft(&draft).unwrap();
        assert_eq!(rt.paths.list_drafts().unwrap().len(), 1);
        assert!(!dir.path().join("data/fgaa/battle-library.json").exists());
        assert!(rt.paths.delete_draft("draft-001").unwrap());

        rt.paths
            .write_staged_patch("patch-orphan", r#"{"autoskill_cmd":"a1"}"#)
            .unwrap();
        assert_eq!(rt.paths.cleanup_orphan_staged_patches().unwrap(), 1);
        assert_eq!(rt.paths.cleanup_orphan_staged_patches().unwrap(), 0);
    }

    // ------------------------------------------------------------------------
    // P4-7d T30: Always-on 10-run text BattleTrace ring buffer, PII strip & WebDAV exclusion
    // ------------------------------------------------------------------------
    #[test]
    fn t30_recent_traces_keeps_last_10_runs_strips_pii_and_persists_locally() {
        use super::traces::*;

        let dir = TempDir::new().unwrap();
        let rt = AgentConsoleRuntime::new(dir.path()).unwrap();

        // Storage boundary check: both new files are excluded from WebDAV sync.
        assert!(is_strictly_local_non_sync_path(
            "data/fgaa/agent-console/recent-traces.json"
        ));
        assert!(is_strictly_local_non_sync_path(
            "data/fgaa/agent-console/campaign-ledger.json"
        ));

        // Emit 12 battleTraceSummary events (non-debug mode, zero PNG I/O).
        for idx in 1..=12u32 {
            let run_uuid = format!("11111111-2222-3333-4444-{idx:012}");
            let line = serde_json::json!({
                "protocol": 1,
                "event": "battleTraceSummary",
                "runId": run_uuid,
                "nativeTaskId": 500 + i64::from(idx),
                "sequence": idx,
                "time": "2026-12-26T00:00:00Z",
                "payload": {
                    "runId": run_uuid,
                    "runIndex": idx,
                    "questId": "94000101",
                    "planId": "lb0-6skill",
                    "turnsActual": 3,
                    "outcome": "completed",
                    "support": {
                        "servantId": 504500,
                        "ceId": 940001,
                        "skillsMaxed": [true, true, true],
                        "source": "extended"
                    },
                    "skillsExecuted": [
                        { "wave": 1, "turn": 1, "actor": "slot1", "skill": "s1", "target": "slot2" },
                        { "wave": 1, "turn": 1, "actor": "slot2", "skill": "s3", "target": 1 }
                    ],
                    "orderChange": { "wave": 3, "turn": 3, "starting": 1, "backup": 4 },
                    "npAndStars": [
                        { "wave": 1, "turn": 1, "nps": ["np1"], "stars": 30 }
                    ],
                    "anomalies": [
                        "friendName=SecretMaster uid=123456789 at C:\\Users\\alice\\fgaa.log"
                    ],
                    "availableSnapshots": [
                        {
                            "snapshotId": format!("snap-{idx}"),
                            "kind": "debug_checkpoint",
                            "trigger": "turn1",
                            "capturedAt": "2026-12-26T00:00:00Z",
                            "fileName": format!("20261226_0001_snap_{idx}.png"),
                            "width": 1280,
                            "height": 720,
                            "available": true
                        }
                    ]
                }
            })
            .to_string();
            assert!(rt.observe_task_event_line("inst-1", &line).is_some());
        }

        let listed = rt.traces.list_traces(None);
        assert_eq!(listed.len(), MAX_RECENT_TRACES);
        assert_eq!(listed[0].run_index, 12);
        assert_eq!(listed[9].run_index, 3);
        assert_eq!(listed[0].skills_executed.len(), 2);
        assert_eq!(
            listed[0].skills_executed[0].target.as_deref(),
            Some("slot2")
        );
        assert_eq!(listed[0].skills_executed[1].target.as_deref(), Some("1"));

        // PII (friendName, UID, local Windows path) must be redacted on ingest.
        let anomaly = &listed[0].anomalies[0];
        assert!(!anomaly.contains("SecretMaster"));
        assert!(!anomaly.contains("123456789"));
        assert!(!anomaly.contains("C:\\Users\\alice"));

        // Reloading from disk recovers the exact 10-run ring buffer.
        let reloaded = RecentTracesStore::load_or_new(rt.paths.recent_traces_file.clone());
        assert_eq!(reloaded.list_traces(None).len(), 10);
        assert_eq!(reloaded.list_traces(None)[0].run_index, 12);
    }

    // ------------------------------------------------------------------------
    // P4-7d T31 (#121): On-demand BattleTrace snapshot gated by ScreenshotGate + redaction
    // ------------------------------------------------------------------------
    #[test]
    fn t31_trace_snapshot_enforces_screenshot_gate_redaction_and_path_containment() {
        use super::screenshot_gate::*;
        use super::traces::*;

        let dir = TempDir::new().unwrap();
        let rt = AgentConsoleRuntime::new(dir.path()).unwrap();
        let trace_dir = dir.path().join("data/fga/logs/battle-trace");
        let ss_dir = trace_dir.join("screenshots");
        std::fs::create_dir_all(&ss_dir).unwrap();

        // Create a valid 128x128 RGBA PNG with an injected tEXt EXIF-like chunk.
        let rgba = vec![200u8; 128 * 128 * 4];
        let clean_png = encode_clean_rgba_png(128, 128, &rgba).unwrap();
        let mut polluted_png = Vec::new();
        polluted_png.extend_from_slice(&clean_png[..clean_png.len() - 12]);
        let secret_text = b"Comment\0SecretMasterUID123456";
        polluted_png.extend_from_slice(&(secret_text.len() as u32).to_be_bytes());
        polluted_png.extend_from_slice(b"tEXt");
        polluted_png.extend_from_slice(secret_text);
        polluted_png.extend_from_slice(&0u32.to_be_bytes());
        polluted_png.extend_from_slice(&clean_png[clean_png.len() - 12..]);
        std::fs::write(ss_dir.join("20261226_0001_anomaly.png"), &polluted_png).unwrap();

        let run_id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        rt.traces.record_trace(BattleTraceSummary {
            run_id: run_id.into(),
            run_index: 1,
            instance_id: "inst-1".into(),
            quest_id: "94000101".into(),
            plan_id: "p1".into(),
            turns_actual: 2,
            outcome: "attention".into(),
            support: None,
            frontline_servants: vec![],
            skills_executed: vec![],
            order_change: None,
            np_and_stars: vec![],
            anomalies: vec!["modal_blocked".into()],
            available_snapshots: vec![
                TraceSnapshotHandle {
                    snapshot_id: "snap-ok".into(),
                    kind: "anomaly".into(),
                    trigger: "modal".into(),
                    captured_at: "2026-12-26T00:00:00Z".into(),
                    file_name: Some("20261226_0001_anomaly.png".into()),
                    width: Some(128),
                    height: Some(128),
                    available: true,
                },
                TraceSnapshotHandle {
                    snapshot_id: "snap-evil".into(),
                    kind: "anomaly".into(),
                    trigger: "traversal".into(),
                    captured_at: "2026-12-26T00:00:00Z".into(),
                    file_name: Some("../../settings.json".into()),
                    width: Some(128),
                    height: Some(128),
                    available: true,
                },
            ],
            recorded_at: Utc::now(),
        });

        let caps = SessionCapabilities {
            allow_sanitized_screenshot: true,
            max_screenshot_count: 1,
            max_screenshot_window_secs: 600,
            ..Default::default()
        };
        let sess = rt
            .auth
            .create_session("img", SessionRole::Observer, caps, SessionTtl::UntilAppExit)
            .unwrap();
        let authed = rt
            .auth
            .authenticate_web_or_peer_token(&sess.plaintext_token, Utc::now())
            .unwrap();

        // Fresh safety defaults: screenshot & fallback input ON, Saint Quartz refill OFF.
        assert!(rt.get_screenshot_settings().enabled);
        assert!(rt.is_fallback_input_enabled());
        assert!(!rt.get_sq_policy().allow_sq_refill);

        // When global screenshot switch is explicitly turned OFF -> 403!
        rt.set_screenshot_settings(ScreenshotGateSettings {
            enabled: false,
            ..Default::default()
        });
        let denied = rt
            .traces
            .load_trace_snapshot_redacted(
                run_id,
                "snap-ok",
                &rt.screenshot_gate,
                &rt.get_screenshot_settings(),
                &authed,
                &rt.auth,
                &sess.plaintext_token,
                Some(&trace_dir),
                Utc::now(),
            )
            .unwrap_err();
        assert_eq!(denied.http_status(), 403);

        // Enable global opt-in -> returns clean redacted PNG without tEXt secret!
        rt.set_screenshot_settings(ScreenshotGateSettings {
            enabled: true,
            ..Default::default()
        });
        let ok = rt
            .traces
            .load_trace_snapshot_redacted(
                run_id,
                "snap-ok",
                &rt.screenshot_gate,
                &rt.get_screenshot_settings(),
                &authed,
                &rt.auth,
                &sess.plaintext_token,
                Some(&trace_dir),
                Utc::now(),
            )
            .unwrap();
        assert_eq!(ok.mime_type, "image/png");
        assert_eq!(ok.width, 128);
        assert_eq!(ok.height, 128);
        assert_eq!(ok.gates_passed, 8);
        assert!(!ok.png_bytes.windows(4).any(|w| w == b"tEXt"));
        assert!(!ok
            .png_bytes
            .windows(12)
            .any(|w| w == b"SecretMaster"));

        // Consecutive 2nd & 3rd fetches MUST succeed (no artificial count/window budget cap)!
        for _ in 0..2 {
            let repeat_ok = rt
                .traces
                .load_trace_snapshot_redacted(
                    run_id,
                    "snap-ok",
                    &rt.screenshot_gate,
                    &rt.get_screenshot_settings(),
                    &authed,
                    &rt.auth,
                    &sess.plaintext_token,
                    Some(&trace_dir),
                    Utc::now(),
                )
                .unwrap();
            assert_eq!(repeat_ok.mime_type, "image/png");
            assert_eq!(repeat_ok.gates_passed, 8);
        }

        // Legacy persisted SessionCapabilities JSON with maxScreenshotCount/maxScreenshotWindowSecs
        // deserializes cleanly, while new serialized JSON omits both deprecated fields.
        let legacy_caps: SessionCapabilities = serde_json::from_str(
            r#"{"allowSanitizedScreenshot":true,"maxScreenshotCount":1,"maxScreenshotWindowSecs":60}"#,
        )
        .unwrap();
        assert!(legacy_caps.allow_sanitized_screenshot);
        assert!(!legacy_caps.allow_fallback_input);
        let serialized_caps = serde_json::to_string(&legacy_caps).unwrap();
        assert!(!serialized_caps.contains("maxScreenshotCount"));
        assert!(!serialized_caps.contains("maxScreenshotWindowSecs"));
        assert!(serialized_caps.contains("allowFallbackInput"));

        // Traversal filename was stripped on ingest -> NotFound (never escapes dir).
        assert!(read_safe_trace_screenshot_png(&trace_dir, "../secret.png").is_err());

        // MCP client with allow_sanitized_screenshot passes Gate 9 via authenticate_mcp_token
        // without ever mixing web and MCP token registries.
        let mcp_client = rt
            .auth
            .create_mcp_client(
                "mcp-snap",
                SessionRole::Observer,
                caps,
                vec!["fgaa.run".into()],
                None,
            )
            .unwrap();
        let mcp_authed = AuthenticatedSession {
            session_id: format!("mcp:{}", mcp_client.client_id),
            label: mcp_client.label.clone(),
            role: mcp_client.role,
            capabilities: mcp_client.capabilities,
            csrf_sha256: [0u8; 32],
            is_trusted_peer: false,
            peer_device_id: None,
        };
        // Web token passed with mcp: session MUST fail Gate 9 (401 RevokedBeforeSend, zero registry mixing)!
        let cross_err = rt
            .traces
            .load_trace_snapshot_redacted(
                run_id,
                "snap-ok",
                &rt.screenshot_gate,
                &rt.get_screenshot_settings(),
                &mcp_authed,
                &rt.auth,
                &sess.plaintext_token,
                Some(&trace_dir),
                Utc::now(),
            )
            .unwrap_err();
        assert_eq!(cross_err.http_status(), 401);
        // Real MCP token passes Gate 9 and returns clean redacted PNG.
        let mcp_ok = rt
            .traces
            .load_trace_snapshot_redacted(
                run_id,
                "snap-ok",
                &rt.screenshot_gate,
                &rt.get_screenshot_settings(),
                &mcp_authed,
                &rt.auth,
                &mcp_client.plaintext_token,
                Some(&trace_dir),
                Utc::now(),
            )
            .unwrap();
        assert_eq!(mcp_ok.mime_type, "image/png");
    }

    // ------------------------------------------------------------------------
    // P4-7d T32 & T33: Modal/Watchdog OCR reduction + sceneEpoch-bound enum recovery
    // ------------------------------------------------------------------------
    #[test]
    fn t32_t33_modal_watchdog_bumps_scene_epoch_and_rejects_stale_recovery() {
        let dir = TempDir::new().unwrap();
        let rt = AgentConsoleRuntime::new(dir.path()).unwrap();
        let run_uuid = "22222222-3333-4444-5555-666666666666";

        rt.observe_task_event_line(
            "inst-rec",
            &serde_json::json!({
                "protocol": 1, "event": "started", "runId": run_uuid,
                "nativeTaskId": 77, "sequence": 1, "time": "2026-12-26T00:00:00Z",
                "payload": { "taskId": "lb0", "mode": "Battle" }
            })
            .to_string(),
        );
        // Kotlin ModalStallWatchdog emits BOTH watchdogStall(sceneEpoch=1) and
        // modalBlocked(sceneEpoch=1) for a single stall event: Rust MUST sync to 1, NOT double-bump to 2!
        rt.observe_task_event_line(
            "inst-rec",
            &serde_json::json!({
                "protocol": 1, "event": "watchdogStall", "runId": run_uuid,
                "nativeTaskId": 77, "sequence": 2, "time": "2026-12-26T00:00:45Z",
                "payload": {
                    "reason": "no_progress",
                    "stallSeconds": 45,
                    "idlePolls": 90,
                    "lastScreen": "support",
                    "sceneEpoch": 1
                }
            })
            .to_string(),
        );
        rt.observe_task_event_line(
            "inst-rec",
            &serde_json::json!({
                "protocol": 1, "event": "modalBlocked", "runId": run_uuid,
                "nativeTaskId": 77, "sequence": 3, "time": "2026-12-26T00:00:45Z",
                "payload": {
                    "modalType": "support_missing",
                    "title": "提示",
                    "body": "该支援角色不存在。",
                    "buttons": [{ "index": 0, "label": "退出" }],
                    "sceneEpoch": 1,
                    "stallSeconds": 45
                }
            })
            .to_string(),
        );

        let snap = rt.snapshots.get_snapshot("inst-rec", Some(&rt.arbiter));
        let modal = snap.active_modal.expect("active modal should be populated");
        assert_eq!(modal.modal_type, "support_missing");
        assert_eq!(modal.buttons[0].label, "退出");
        assert_eq!(snap.epochs.scene_epoch, 1);
        assert_eq!(snap.watchdog_stall.as_ref().unwrap().scene_epoch, 1);
        assert_eq!(modal.scene_epoch, 1);

        // Stale sceneEpoch (0 or 2) -> 412 PreconditionFailed.
        for bad_epoch in [0u64, 2u64] {
            let stale = rt
                .arbiter
                .admit_recovery_action(
                    "inst-rec",
                    "sess-tuner",
                    Some(77),
                    RecoveryActionKind::DismissModal,
                    Some(0),
                    Some(snap.epochs.control_epoch),
                    bad_epoch,
                    Some(snap.epochs.connection_generation),
                )
                .unwrap_err();
            assert_eq!(stale.http_status(), 412);
        }

        // Matching sceneEpoch -> accepted!
        let receipt = rt
            .arbiter
            .admit_recovery_action(
                "inst-rec",
                "sess-tuner",
                Some(77),
                RecoveryActionKind::DismissModal,
                Some(0),
                Some(snap.epochs.control_epoch),
                snap.epochs.scene_epoch,
                Some(snap.epochs.connection_generation),
            )
            .unwrap();
        assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
        assert_eq!(receipt.action, "recovery:dismiss_modal");
    }

    // ------------------------------------------------------------------------
    // P4-7d T34: Pure-Rust offline quest mechanics parser
    // ------------------------------------------------------------------------
    #[test]
    fn t34_quest_mechanics_parser_extracts_waves_passives_field_ai_and_affinities() {
        use super::mechanics::parse_quest_phase_mechanics;

        let raw_phase = serde_json::json!({
            "name": "空想树决战 LB0",
            "consume": 40,
            "recommendLv": 90,
            "fieldAis": [
                { "id": 8801, "cond": "turn_1", "infoText": "空想别离特防下降" }
            ],
            "classRelationOverwrite": [
                { "attackerClass": "extra", "defenderClass": "beast", "multiplier": 2000 }
            ],
            "stages": [
                {
                    "enemies": [
                        {
                            "svtId": 9944100,
                            "name": "空想树",
                            "classId": 33,
                            "attribute": "star",
                            "hp": 1200000,
                            "traits": [{ "id": 2000, "name": "superLarge" }, "threatToHumanity"],
                            "skills": { "entry": [{ "id": 7701, "name": "开场睡眠" }] },
                            "aiId": 9901
                        }
                    ]
                }
            ]
        });

        let summary = parse_quest_phase_mechanics(94000101, 1, "cn", &raw_phase);
        assert_eq!(summary.quest_id, 94000101);
        assert_eq!(summary.ap_cost, Some(40));
        assert_eq!(summary.waves.len(), 1);
        assert_eq!(summary.waves[0].enemies[0].hp_bars, vec![1_200_000]);
        assert!(summary.waves[0].enemies[0]
            .traits
            .contains(&"superLarge".to_string()));
        assert!(summary.waves[0].enemies[0]
            .opening_passives
            .contains(&"[entry] 开场睡眠".to_string()));
        assert_eq!(summary.field_ai_triggers.len(), 1);
        assert_eq!(summary.class_affinity_overrides.len(), 1);
        assert!((summary.class_affinity_overrides[0].multiplier - 2.0).abs() < 1e-6);
    }

    // ------------------------------------------------------------------------
    // P4-7d T36 & T37: Declarative batch fresh disk validation & composite stop conditions
    // ------------------------------------------------------------------------
    #[test]
    fn t36_t37_declarative_batch_validation_and_composite_stop_conditions() {
        use super::batch::*;

        let dir = TempDir::new().unwrap();
        let rt = AgentConsoleRuntime::new(dir.path()).unwrap();
        let entry = serde_json::json!({
            "autoskill_cmd": "a1,b2,#,c3",
            "card_priority": "WB,WA,WQ"
        });
        let lib_dir = dir.path().join("data/fgaa");
        std::fs::create_dir_all(&lib_dir).unwrap();
        std::fs::write(
            lib_dir.join("battle-library.json"),
            serde_json::json!({
                "version": 1,
                "entries": [{ "id": "preset-lb0", "data": entry }]
            })
            .to_string(),
        )
        .unwrap();

        let hash = canonical_json_sha256_hex(&entry);
        rt.pre_verified_plans
            .write()
            .unwrap()
            .register(PreVerifiedPlanRecord {
                preset_id: "preset-lb0".into(),
                content_hash: hash,
                schema_version: 1,
                engine_compatibility: "fgaa-v1".into(),
                profile_id: "p1".into(),
                region: "CN".into(),
                quest_identity: "lb0".into(),
                formation_fingerprint: "fp1".into(),
                resource_policy: PreVerifiedResourcePolicy {
                    allowed_resources: vec![RefillResource::Bronze, RefillResource::Gold],
                    max_refills: 10,
                },
                verified_at: Utc::now(),
                verified_by: PlanVerifierOrigin::LocalTrustedUi,
            })
            .unwrap();

        let req = DeclarativeBatchRequest {
            instance_id: Some("inst-b".into()),
            preset_id: "preset-lb0".into(),
            profile_id: "p1".into(),
            region: "CN".into(),
            engine_compatibility: Some("fgaa-v1".into()),
            refill_priority_queue: vec![RefillResource::Bronze, RefillResource::Gold],
            resource_limits: Some(DeclarativeResourceLimits {
                max_refills: Some(5),
                ..Default::default()
            }),
            stop_conditions: CompositeStopConditions {
                max_runs: Some(3),
                bond_target: Some(BondTargetCondition {
                    servant_key: Some("party_bond_level_up".into()),
                    target_bond_delta: 2,
                }),
                material_target: Some(MaterialTargetCondition {
                    material_key: "bone".into(),
                    target_count: 5,
                }),
                deadline: None,
                raid_hp_threshold: Some(100_000),
            },
            auto_launch_game: false,
            launch_mode: server::LaunchGameMode::Auto,
            launch_package_name: None,
            ..Default::default()
        };

        let plan = validate_declarative_batch(
            dir.path(),
            "inst-b",
            &req,
            &rt.pre_verified_plans.read().unwrap(),
            rt.get_sq_policy(),
            rt.ledger.sq_consumed(),
            rt.known_sq_balance(),
            &rt.ledger.snapshot(),
        )
        .unwrap();
        assert_eq!(plan.effective_max_refills, 5);
        assert!(!plan.sq_allowed);

        // Evaluate raidHpThreshold stop trigger.
        let empty_snap = RunSnapshot::empty("inst-b");
        let empty_ledger = rt.ledger.snapshot();
        assert!(evaluate_stop_conditions(
            &plan.policy,
            &empty_snap,
            &empty_ledger,
            Some(500_000),
            Utc::now()
        )
        .is_none());
        let raid_hit = evaluate_stop_conditions(
            &plan.policy,
            &empty_snap,
            &empty_ledger,
            Some(50_000),
            Utc::now(),
        )
        .unwrap();
        assert_eq!(raid_hit.kind, "raid_hp_threshold");

        // Evaluate maxRuns trigger.
        rt.ledger.record_run_completed(Some("lb0"), 3, 0, None);
        let run_hit = evaluate_stop_conditions(
            &plan.policy,
            &empty_snap,
            &rt.ledger.snapshot(),
            None,
            Utc::now(),
        )
        .unwrap();
        assert_eq!(run_hit.kind, "max_runs");

        // Tampering battle-library.json on disk immediately fails pre-verified check (#24 / T09).
        std::fs::write(
            lib_dir.join("battle-library.json"),
            serde_json::json!({
                "version": 1,
                "entries": [{ "id": "preset-lb0", "data": { "autoskill_cmd": "e3" } }]
            })
            .to_string(),
        )
        .unwrap();
        let tampered = validate_declarative_batch(
            dir.path(),
            "inst-b",
            &req,
            &rt.pre_verified_plans.read().unwrap(),
            rt.get_sq_policy(),
            rt.ledger.sq_consumed(),
            rt.known_sq_balance(),
            &rt.ledger.snapshot(),
        )
        .unwrap_err();
        assert_eq!(tampered.code(), "PRE_VERIFIED_PLAN_TAMPERED");
    }

    // ------------------------------------------------------------------------
    // P4-7d T38: Cross-restart campaign ledger & honest-null device/resource snapshots
    // ------------------------------------------------------------------------
    #[test]
    fn t38_campaign_ledger_persists_across_restart_and_honest_null_snapshots() {
        use super::ledger::CampaignLedgerStore;

        let dir = TempDir::new().unwrap();
        let rt = AgentConsoleRuntime::new(dir.path()).unwrap();

        // Unobserved deviceHealth & accountResources MUST stay strictly null (never guessed 0).
        let initial = rt.snapshots.get_snapshot("inst-h", Some(&rt.arbiter));
        assert!(initial.device_health.value.is_none());
        assert_eq!(initial.device_health.freshness, Freshness::Unknown);
        assert!(initial.account_resources.value.is_none());
        assert_eq!(initial.account_resources.freshness, Freshness::Unknown);

        rt.ledger.record_run_completed(Some("lb0"), 12, 2, None);
        rt.ledger.record_refill_consumed(RefillResource::Gold, 3);
        rt.ledger.record_refill_consumed(RefillResource::Sq, 1);
        rt.ledger.record_bond_delta("saber_1001", 2);
        rt.ledger
            .record_intervention("modal_blocked", "inst-h", Some("run-1"), "support missing");

        // Simulate full app / Agent restart by reloading from disk.
        let reloaded = CampaignLedgerStore::load_or_new(rt.paths.campaign_ledger_file.clone());
        let snap = reloaded.snapshot();
        assert_eq!(snap.total_runs, 12);
        assert_eq!(snap.runs_by_quest.get("lb0"), Some(&12));
        assert_eq!(snap.apples_consumed.get("gold"), Some(&3));
        assert_eq!(snap.sq_consumed, 1);
        assert_eq!(snap.bond_deltas.get("saber_1001"), Some(&2));
        assert_eq!(snap.ce_drops, 2);
        assert_eq!(snap.interventions.len(), 1);
    }

    // ------------------------------------------------------------------------
    // P4-7d T39: Local-UI-only SQ switch (no cap/floor/unknown-balance block)
    // ------------------------------------------------------------------------
    #[test]
    fn t39_sq_local_ui_only_switch_allows_unrestricted_sq_when_enabled() {
        let dir = TempDir::new().unwrap();
        // Even if a legacy settings.json on disk still has maxSqPerCampaign/minSqFloor,
        // loading ignores those dead fields and keeps allowSqRefill intact.
        let paths = AgentConsolePaths::from_storage_root(dir.path());
        paths.ensure_dirs().unwrap();
        std::fs::write(
            &paths.settings_file,
            r#"{"sqRefillPolicy":{"allowSqRefill":true,"maxSqPerCampaign":200,"minSqFloor":100}}"#,
        )
        .unwrap();

        let rt = AgentConsoleRuntime::new(dir.path()).unwrap();
        assert!(rt.get_sq_policy().is_unlocked());
        assert_eq!(
            validate_external_sq_update(rt.get_sq_policy(), Some(true)),
            Err(BudgetError::SqPolicyLocalUiOnly)
        );
        assert_eq!(
            validate_external_sq_update(rt.get_sq_policy(), Some(false)),
            Err(BudgetError::SqPolicyLocalUiOnly)
        );
        assert!(validate_external_sq_update(rt.get_sq_policy(), None).is_ok());

        // Unlocked SQ allows refills unconditionally regardless of known_sq_balance == None.
        let mut budget_unlocked = TaskResourceBudget::new_for_task_with_sq_policy(
            "t1",
            "r1",
            true,
            vec![RefillResource::Gold, RefillResource::Sq],
            5,
            true,
            rt.get_sq_policy(),
            250,
            None,
        );
        let u1 = budget_unlocked.reserve_refill(RefillResource::Sq).unwrap();
        budget_unlocked.confirm_refill(&u1).unwrap();
        let u2 = budget_unlocked.reserve_refill(RefillResource::Sq).unwrap();
        budget_unlocked.confirm_refill(&u2).unwrap();
        assert_eq!(budget_unlocked.consumed(), 2);

        // Turning the local-UI switch OFF blocks SQ immediately.
        rt.update_local_sq_policy(SqRefillPolicy {
            allow_sq_refill: false,
        })
        .unwrap();
        assert!(!rt.get_sq_policy().is_unlocked());
        budget_unlocked.apply_local_sq_policy(rt.get_sq_policy());
        assert_eq!(
            budget_unlocked.reserve_refill(RefillResource::Sq),
            Err(BudgetError::SqPermanentlyForbidden)
        );
    }

    #[test]
    fn rc04_rc09_scene_epoch_resets_across_batches_modal_resolved_and_arbitration_paused_preserve_t17() {
        let dir = TempDir::new().unwrap();
        let rt = AgentConsoleRuntime::new(dir.path()).unwrap();
        let inst = "inst-rc04";
        let run1 = "11111111-2222-3333-4444-555555555551";
        let run2 = "11111111-2222-3333-4444-555555555552";

        // Batch 1 starts at sceneEpoch=0, hits modalBlocked(sceneEpoch=3), then finishes.
        rt.observe_task_event_line(
            inst,
            &serde_json::json!({
                "protocol": 1, "event": "started", "runId": run1, "nativeTaskId": 10, "sequence": 1,
                "payload": { "taskId": "b1", "mode": "Battle" }
            })
            .to_string(),
        );
        assert_eq!(rt.arbiter.epochs(inst).scene_epoch, 0);

        rt.observe_task_event_line(
            inst,
            &serde_json::json!({
                "protocol": 1, "event": "modalBlocked", "runId": run1, "nativeTaskId": 10, "sequence": 2,
                "payload": { "modalType": "unknown_dialog", "title": "Notice", "body": "Wait", "buttons": [{"index":0,"label":"OK"}], "sceneEpoch": 3, "stallSeconds": 45 }
            })
            .to_string(),
        );
        assert_eq!(rt.arbiter.epochs(inst).scene_epoch, 3);

        // modalResolved clears modal, syncs sceneEpoch=4, and flips Attention -> Running!
        rt.observe_task_event_line(
            inst,
            &serde_json::json!({
                "protocol": 1, "event": "modalResolved", "runId": run1, "nativeTaskId": 10, "sequence": 3,
                "payload": { "resolution": "auto_recovered", "modalType": "unknown_dialog", "sceneEpoch": 4, "recoveredScreen": "battle" }
            })
            .to_string(),
        );
        let snap1 = rt.snapshots.get_snapshot(inst, Some(&rt.arbiter));
        assert!(snap1.active_modal.is_none());
        assert!(snap1.watchdog_stall.is_none());
        assert_eq!(snap1.status, snapshot::RunLifecycleStatus::Running);
        assert_eq!(snap1.epochs.scene_epoch, 4);

        // Finish batch 1 (does NOT unsolicitedly bump sceneEpoch).
        rt.observe_task_event_line(
            inst,
            &serde_json::json!({
                "protocol": 1, "event": "finished", "runId": run1, "nativeTaskId": 10, "sequence": 4,
                "payload": { "status": "completed", "reason": "run_limit" }
            })
            .to_string(),
        );
        assert_eq!(rt.arbiter.epochs(inst).scene_epoch, 4);

        // Batch 2 starts -> sceneEpoch resets to 0; engine modalBlocked(sceneEpoch=1) syncs to 1 (NOT stuck at 4)!
        rt.observe_task_event_line(
            inst,
            &serde_json::json!({
                "protocol": 1, "event": "started", "runId": run2, "nativeTaskId": 11, "sequence": 1,
                "payload": { "taskId": "b2", "mode": "Battle" }
            })
            .to_string(),
        );
        assert_eq!(rt.arbiter.epochs(inst).scene_epoch, 0);

        rt.observe_task_event_line(
            inst,
            &serde_json::json!({
                "protocol": 1, "event": "modalBlocked", "runId": run2, "nativeTaskId": 11, "sequence": 2,
                "payload": { "modalType": "withdraw_prompt", "title": "Defeat", "body": "Withdraw?", "buttons": [], "sceneEpoch": 1, "stallSeconds": 10 }
            })
            .to_string(),
        );
        assert_eq!(rt.arbiter.epochs(inst).scene_epoch, 1);

        // PauseForArbitration via modalResolved(timeout_paused) transitions arbiter to ArbitrationPaused.
        rt.observe_task_event_line(
            inst,
            &serde_json::json!({
                "protocol": 1, "event": "modalResolved", "runId": run2, "nativeTaskId": 11, "sequence": 3,
                "payload": { "resolution": "timeout_paused", "modalType": "withdraw_prompt", "sceneEpoch": 2 }
            })
            .to_string(),
        );
        let snap2 = rt.snapshots.get_snapshot(inst, Some(&rt.arbiter));
        assert_eq!(snap2.status, snapshot::RunLifecycleStatus::Paused);
        assert!(matches!(
            snap2.control_state,
            arbiter::ControlState::ArbitrationPaused { .. }
        ));

        // External Resume is allowed from ArbitrationPaused!
        let resume_res = rt.arbiter.admit_external_control(
            inst,
            "sess-a",
            Some(11),
            arbiter::ExternalControlRequest::Resume,
            arbiter::PreconditionExpectation {
                expected_control_epoch: Some(snap2.epochs.control_epoch),
                expected_run_config_revision: None,
                expected_connection_generation: None,
            },
        );
        assert!(resume_res.is_ok(), "Resume must succeed from ArbitrationPaused");
        assert!(matches!(
            rt.arbiter.summary(inst).control_state,
            arbiter::ControlState::Normal
        ));

        // T17 invariant preserved: LocalPaused STILL rejects external Resume with 409!
        rt.arbiter.set_local_paused(inst, true);
        let local_err = rt
            .arbiter
            .admit_external_control(
                inst,
                "sess-a",
                Some(11),
                arbiter::ExternalControlRequest::Resume,
                arbiter::PreconditionExpectation {
                    expected_control_epoch: None,
                    expected_run_config_revision: None,
                    expected_connection_generation: None,
                },
            )
            .unwrap_err();
        assert_eq!(local_err.http_status(), 409);
        assert_eq!(local_err.error_code(), "LOCAL_PAUSE_CANNOT_BE_RESUMED_EXTERNALLY");
    }

    #[test]
    fn rc07_rc10_resource_consumption_sq_accounting_battle_progress_frontline_and_inventory_full_summary() {
        let dir = TempDir::new().unwrap();
        let rt = AgentConsoleRuntime::new(dir.path()).unwrap();
        let inst = "inst-rc07";
        let run_id = "22222222-3333-4444-5555-666666666661";

        rt.update_local_sq_policy(SqRefillPolicy {
            allow_sq_refill: true,
        })
        .unwrap();
        rt.set_known_sq_balance(Some(50));
        rt.register_task_budget(
            inst,
            TaskResourceBudget::new_for_task_with_sq_policy(
                "batch-1",
                run_id,
                true,
                vec![RefillResource::Sq],
                5,
                true,
                rt.get_sq_policy(),
                0,
                Some(50),
            ),
        );
        rt.register_batch_policy(batch::ActiveBatchPolicy {
            batch_id: "batch-1".into(),
            campaign_id: None,
            instance_id: inst.into(),
            preset_id: "p1".into(),
            content_hash: "h".into(),
            refill_priority_queue: vec![RefillResource::Sq],
            stop_conditions: batch::CompositeStopConditions {
                max_runs: Some(2),
                ..Default::default()
            },
            baseline_total_runs: 0,
            baseline_material_drops: Default::default(),
            baseline_bond_deltas: Default::default(),
            triggered_reason: None,
            started_at: Utc::now(),
        });

        rt.observe_task_event_line(
            inst,
            &serde_json::json!({
                "protocol": 1, "event": "started", "runId": run_id, "nativeTaskId": 20, "sequence": 1,
                "payload": { "taskId": "batch-1", "mode": "Battle" }
            })
            .to_string(),
        );

        // Live battleProgress updates wave, turn, and frontlineServants!
        rt.observe_task_event_line(
            inst,
            &serde_json::json!({
                "protocol": 1, "event": "battleProgress", "runId": run_id, "nativeTaskId": 20, "sequence": 2,
                "payload": {
                    "wave": 2, "turn": 3, "completedRuns": 0, "refillsConsumed": 0,
                    "frontlineServants": [
                        { "slot": 1, "servantId": 312, "entityId": "312", "baseIconId": "312_asc1", "isSupport": false, "confidence": 0.94, "source": "vision" }
                    ]
                }
            })
            .to_string(),
        );
        let snap_bp = rt.snapshots.get_snapshot(inst, Some(&rt.arbiter));
        assert_eq!(snap_bp.current_wave.value, Some(2));
        assert_eq!(snap_bp.current_turn.value, Some(3));
        assert_eq!(
            snap_bp.frontline_servants.value.as_ref().unwrap()[0].servant_id,
            Some(312)
        );

        // Live resourceConsumption with SQ updates snapshot, ledger.sq_consumed, AND budget.consumed/sq_consumed_in_campaign!
        rt.observe_task_event_line(
            inst,
            &serde_json::json!({
                "protocol": 1, "event": "resourceConsumption", "runId": run_id, "nativeTaskId": 20, "sequence": 3,
                "payload": {
                    "runId": run_id, "mode": "Battle", "server": "Cn",
                    "refills": 1, "sqRefills": 1, "lastRefillResource": "SQ",
                    "refillsByResource": { "SQ": 1, "Gold": 0 },
                    "completedRuns": 2, "materials": 3, "ceDrops": 1
                }
            })
            .to_string(),
        );

        let snap_rc = rt.snapshots.get_snapshot(inst, Some(&rt.arbiter));
        assert_eq!(snap_rc.completed_runs.value, Some(2));
        assert_eq!(snap_rc.refills_consumed.value, Some(1));
        assert_eq!(snap_rc.ce_drops.value, Some(1));

        let led = rt.ledger.snapshot();
        assert_eq!(led.sq_consumed, 1);
        assert!(
            !led.apples_consumed.contains_key("unclassified"),
            "SQ refill must NEVER be dumped into applesConsumed.unclassified"
        );
        assert_eq!(led.total_runs, 2);
        assert_eq!(led.ce_drops, 1);

        let budget_snap = rt.budgets.read().unwrap().get(inst).unwrap().snapshot();
        assert_eq!(budget_snap.consumed, 1);
        assert_eq!(budget_snap.sq_consumed_in_campaign, 1);
        assert_eq!(budget_snap.known_sq_balance, Some(49));

        // resourceConsumption also evaluated maxRuns=2 composite stop condition!
        let trigger = rt
            .take_pending_stop_trigger(inst)
            .expect("resourceConsumption must trigger maxRuns stop condition");
        assert_eq!(trigger.kind, "max_runs");

        // InventoryFullReport log + finished.details.inventoryFull + finished.details.battle (no double-count!).
        rt.observe_task_event_line(
            inst,
            &serde_json::json!({
                "protocol": 1, "event": "log", "runId": run_id, "nativeTaskId": 20, "sequence": 4,
                "payload": {
                    "code": "InventoryFullReport",
                    "report": {
                        "kind": "craft_essence",
                        "fullKind": "ce_full",
                        "action": "stop",
                        "configuredServantAction": "stop",
                        "configuredCeAction": "stop",
                        "outcome": "stopped",
                        "reason": "configured_stop"
                    }
                }
            })
            .to_string(),
        );
        rt.observe_task_event_line(
            inst,
            &serde_json::json!({
                "protocol": 1, "event": "finished", "runId": run_id, "nativeTaskId": 20, "sequence": 5,
                "payload": {
                    "status": "attention",
                    "reason": "inventory_full",
                    "details": {
                        "battle": { "runs": 2, "refills": 1, "sqRefills": 1, "refillsByResource": { "SQ": 1 }, "ceDrops": 1 },
                        "inventoryFull": {
                            "kind": "craft_essence",
                            "fullKind": "ce_full",
                            "action": "stop",
                            "configuredServantAction": "stop",
                            "configuredCeAction": "stop",
                            "outcome": "stopped",
                            "reason": "configured_stop"
                        }
                    }
                }
            })
            .to_string(),
        );

        // Still 1 SQ consumed (zero double-counting across resourceConsumption + finished).
        assert_eq!(rt.ledger.snapshot().sq_consumed, 1);
        assert_eq!(rt.budgets.read().unwrap().get(inst).unwrap().consumed(), 1);

        let incidents = rt.snapshots.query_incidents(None, None, 0, 10);
        assert_eq!(incidents.total, 1);
        assert_eq!(incidents.items[0].first_anomaly_code, "inventory_full");
        assert!(
            incidents.items[0].observed_summary.contains("ce_full"),
            "observedSummary must record ce_full: {}",
            incidents.items[0].observed_summary
        );
        assert!(incidents.items[0].observed_summary.contains("action=stop"));
    }

    #[test]
    fn r6_extra1_screenshot_gate_preserves_pixels_strips_metadata_and_accepts_legacy_settings() {
        let dir = TempDir::new().unwrap();
        let rt = AgentConsoleRuntime::new(dir.path()).unwrap();
        let now = Utc::now();

        // Backward-compatible legacy JSON containing deprecated redactTopBarPx/redactNameBands loads cleanly.
        let legacy: screenshot_gate::ScreenshotGateSettings = serde_json::from_str(
            r#"{"enabled":true,"redactTopBarPx":36,"redactNameBands":true,"maxFrameAgeMs":4000}"#,
        )
        .unwrap();
        assert!(legacy.enabled);
        assert_eq!(legacy.max_frame_age_ms, 4000);

        let sess = rt
            .auth
            .create_session(
                "op",
                auth::SessionRole::Operator,
                auth::SessionCapabilities {
                    allow_sanitized_screenshot: true,
                    ..Default::default()
                },
                auth::SessionTtl::UntilAppExit,
            )
            .unwrap();
        let authed = rt
            .auth
            .authenticate_web_or_peer_token(&sess.plaintext_token, now)
            .unwrap();

        // Build bright cyan 64x64 image (pixel [0,200,255,255], non-uniform at pixel 1).
        let mut rgba = vec![0u8; 64 * 64 * 4];
        for px in rgba.chunks_exact_mut(4) {
            px[0] = 10;
            px[1] = 200;
            px[2] = 250;
            px[3] = 255;
        }
        rgba[4] = 250;
        let clean_input = screenshot_gate::encode_clean_rgba_png(64, 64, &rgba).unwrap();
        // Inject a tEXt ancillary chunk before IEND to verify fast metadata stripping without re-encoding pixels.
        let mut png_with_text = clean_input[..clean_input.len() - 12].to_vec();
        let text_data = b"Comment\0SecretTag";
        png_with_text.extend_from_slice(&(text_data.len() as u32).to_be_bytes());
        png_with_text.extend_from_slice(b"tEXt");
        png_with_text.extend_from_slice(text_data);
        png_with_text.extend_from_slice(&[0u8; 4]);
        png_with_text.extend_from_slice(&clean_input[clean_input.len() - 12..]);

        let frame = screenshot_gate::RawCapturedFrame {
            instance_id: "inst-1".into(),
            run_id: None,
            connection_generation: rt.arbiter.epochs("inst-1").connection_generation,
            expected_display_id: Some(2),
            actual_display_id: Some(2),
            is_virtual_display: true,
            fell_back_to_main_display: false,
            window_exclusive_confirmed: true,
            screen_locked: false,
            foreground_guard_active: false,
            display_drifted: false,
            game_package_matched: true,
            captured_at: now,
            width: 64,
            height: 64,
            rgba_pixels: None,
            png_bytes: Some(png_with_text),
            frame_sequence: Some(777),
            frame_age_ms: None,
            capture_backend: Some("virtual_shizuku".into()),
        };

        let out = rt
            .screenshot_gate
            .evaluate_and_sanitize(
                &legacy,
                &authed,
                &rt.auth,
                &sess.plaintext_token,
                "inst-1",
                None,
                rt.arbiter.epochs("inst-1").connection_generation,
                true,
                frame,
                now,
            )
            .unwrap();

        // Ancillary tEXt chunk is stripped, while IDAT pixel payload is preserved byte-for-byte (ZERO gray bars!).
        assert!(!out.png_bytes.windows(4).any(|w| w == b"tEXt"));
        assert!(!out.png_bytes.windows(9).any(|w| w == b"SecretTag"));
        assert_eq!(
            out.png_bytes, clean_input,
            "Fast chunk strip must preserve PNG image bytes without painting gray bars"
        );
        assert_eq!(out.frame_sequence, Some(777));
        assert_eq!(out.display_id, Some(2));
        assert_eq!(out.capture_backend.as_deref(), Some("virtual_shizuku"));
    }

    #[test]
    fn r6_api03_account_resources_merge_optimistic_sq_decrement_and_recalibration() {
        let dir = TempDir::new().unwrap();
        let rt = AgentConsoleRuntime::new(dir.path()).unwrap();
        let inst = "inst-res";
        let run_id = "22222222-2222-4222-8222-222222222222";

        rt.observe_task_event_line(
            inst,
            &serde_json::json!({
                "protocol": 1, "event": "started", "runId": run_id, "nativeTaskId": 10, "sequence": 1,
                "payload": { "taskId": "b1", "mode": "Battle" }
            })
            .to_string(),
        );
        // 1. Partial AP observation.
        rt.observe_task_event_line(
            inst,
            &serde_json::json!({
                "protocol": 1, "event": "accountResources", "runId": run_id, "nativeTaskId": 10, "sequence": 2,
                "payload": { "currentAp": 140, "maxAp": 144 }
            })
            .to_string(),
        );
        // 2. Partial stamina dialog observation (SQ + apples) MUST preserve prior AP!
        rt.observe_task_event_line(
            inst,
            &serde_json::json!({
                "protocol": 1, "event": "accountResources", "runId": run_id, "nativeTaskId": 10, "sequence": 3,
                "payload": { "sqBalance": 250, "applesByType": { "Gold": 12, "Silver": 5 } }
            })
            .to_string(),
        );
        let snap1 = rt.snapshots.get_snapshot(inst, Some(&rt.arbiter));
        let acct1 = snap1.account_resources.value.unwrap();
        assert_eq!(acct1.current_ap, Some(140));
        assert_eq!(acct1.max_ap, Some(144));
        assert_eq!(acct1.sq_balance, Some(250));
        assert_eq!(
            acct1.field_meta.get("ap").map(|m| m.freshness),
            Some(snapshot::Freshness::Live)
        );
        assert_eq!(
            acct1.field_meta.get("sqBalance").map(|m| m.freshness),
            Some(snapshot::Freshness::Live)
        );
        assert_eq!(rt.known_sq_balance(), Some(250));

        // 3. SQ refill event optimistically decrements sqBalance to 249 and marks freshness = Estimated.
        rt.observe_task_event_line(
            inst,
            &serde_json::json!({
                "protocol": 1, "event": "resourceConsumption", "runId": run_id, "nativeTaskId": 10, "sequence": 4,
                "payload": { "completedRuns": 1, "refills": 1, "sqRefills": 1, "refillsByResource": { "SQ": 1 } }
            })
            .to_string(),
        );
        let snap2 = rt.snapshots.get_snapshot(inst, Some(&rt.arbiter));
        let acct2 = snap2.account_resources.value.unwrap();
        assert_eq!(acct2.sq_balance, Some(249));
        assert_eq!(
            acct2.field_meta.get("sqBalance").map(|m| m.freshness),
            Some(snapshot::Freshness::Estimated)
        );
        assert_eq!(rt.known_sq_balance(), Some(249));

        // 4. Fresh stamina dialog observation recalibrates sqBalance back to Live while preserving AP & apples!
        rt.observe_task_event_line(
            inst,
            &serde_json::json!({
                "protocol": 1, "event": "accountResources", "runId": run_id, "nativeTaskId": 10, "sequence": 5,
                "payload": { "sqBalance": 248 }
            })
            .to_string(),
        );
        let snap3 = rt.snapshots.get_snapshot(inst, Some(&rt.arbiter));
        let acct3 = snap3.account_resources.value.unwrap();
        assert_eq!(acct3.current_ap, Some(140));
        assert_eq!(acct3.sq_balance, Some(248));
        assert_eq!(
            acct3.field_meta.get("sqBalance").map(|m| m.freshness),
            Some(snapshot::Freshness::Live)
        );
    }

    #[test]
    fn r6_api05_ledger_v1_migration_multi_campaign_and_budget_adjust_quota() {
        let dir = TempDir::new().unwrap();
        let ledger_path = dir.path().join("campaign-ledger.json");

        // Write a legacy v1 single-campaign ledger file on disk.
        std::fs::write(
            &ledger_path,
            r#"{
                "schemaVersion": 1,
                "campaignId": "legacy-camp-1",
                "startedAt": "2026-12-27T01:00:00Z",
                "updatedAt": "2026-12-27T02:00:00Z",
                "totalRuns": 42,
                "applesConsumed": { "gold": 5 },
                "sqConsumed": 10
            }"#,
        )
        .unwrap();

        let store = ledger::CampaignLedgerStore::load_or_new(ledger_path.clone());
        let migrated = store.snapshot();
        assert_eq!(migrated.campaign_id, "legacy-camp-1");
        assert_eq!(migrated.total_runs, 42);
        assert_eq!(migrated.total_refills_by_resource.get("gold"), Some(&5));
        assert_eq!(migrated.total_refills_by_resource.get("sq"), Some(&10));

        // Attach a new named campaign and verify both campaigns persist across reload!
        store.attach_batch(Some("lb0-20261227"), "batch-a");
        store.record_refill_consumed(budget::RefillResource::Sq, 3);
        store.record_auto_burns(511);
        store.record_elapsed_secs(1800);

        let reloaded = ledger::CampaignLedgerStore::load_or_new(ledger_path);
        let lb0 = reloaded.snapshot_for_campaign("lb0-20261227").unwrap();
        assert_eq!(lb0.batch_ids, vec!["batch-a"]);
        assert_eq!(lb0.sq_consumed, 3);
        assert_eq!(lb0.total_refills_by_resource.get("sq"), Some(&3));
        assert_eq!(lb0.total_auto_burns, 511);
        assert_eq!(lb0.total_elapsed_secs, 1800);
        assert!(reloaded.snapshot_for_campaign("legacy-camp-1").is_some());
        assert!(reloaded.snapshot_for_campaign("does-not-exist").is_none());

        // TaskResourceBudget::adjust_active_batch_quota preserves consumed & enforces SQ hard lock.
        let unlocked = store::SqRefillPolicy { allow_sq_refill: true };
        let locked = store::SqRefillPolicy { allow_sq_refill: false };
        let mut sq_budget = budget::TaskResourceBudget::new_for_task_with_sq_policy(
            "t1",
            "r1",
            true,
            vec![budget::RefillResource::Sq],
            50,
            true,
            unlocked,
            0,
            Some(200),
        );
        sq_budget.record_observed_refill(Some(budget::RefillResource::Sq), 12);
        // If local SQ switch is turned off -> rejected with SqPolicyLocalUiOnly!
        assert_eq!(
            sq_budget.adjust_active_batch_quota(80, locked),
            Err(budget::BudgetError::SqPolicyLocalUiOnly)
        );
        // When unlocked -> extends cap to 80 while preserving consumed == 12!
        sq_budget.adjust_active_batch_quota(80, unlocked).unwrap();
        assert_eq!(sq_budget.effective_cap(), 80);
        assert_eq!(sq_budget.consumed(), 12);
        // Clamping below consumed never drops below consumed.
        sq_budget.adjust_active_batch_quota(5, unlocked).unwrap();
        assert_eq!(sq_budget.effective_cap(), 12);
        assert_eq!(sq_budget.consumed(), 12);
    }

    #[test]
    fn r6_api07_health_alert_thresholds_hysteresis_and_webhook_validation() {
        let dir = TempDir::new().unwrap();
        let rt = AgentConsoleRuntime::new(dir.path()).unwrap();
        let inst = "inst-health";

        // 44.2C triggers temperatureHigh once; 43.0C does NOT re-trigger or recover; 41.0C triggers temperatureRecovered.
        let e1 = rt.observe_device_health(
            inst,
            snapshot::DeviceHealthSnapshot {
                temperature_c: Some(44.2),
                battery_percent: Some(18),
                is_charging: Some(false),
                black_frame_detected: Some(true),
                consecutive_black_frames: Some(3),
                ..Default::default()
            },
        );
        let types1: Vec<&str> = e1.iter().map(|e| e.event_type.as_str()).collect();
        assert_eq!(types1, vec!["temperatureHigh", "blackFrameDetected", "batteryLow"]);

        // Repeat with same readings -> ZERO duplicate alerts!
        let e2 = rt.observe_device_health(
            inst,
            snapshot::DeviceHealthSnapshot {
                temperature_c: Some(43.0),
                battery_percent: Some(19),
                is_charging: Some(false),
                black_frame_detected: Some(true),
                ..Default::default()
            },
        );
        assert!(e2.is_empty());

        // Cool to 41.0C, clear black frame, plug in charger -> emits temperatureRecovered and resets flags!
        let e3 = rt.observe_device_health(
            inst,
            snapshot::DeviceHealthSnapshot {
                temperature_c: Some(41.0),
                battery_percent: Some(30),
                is_charging: Some(true),
                black_frame_detected: Some(false),
                ..Default::default()
            },
        );
        let types3: Vec<&str> = e3.iter().map(|e| e.event_type.as_str()).collect();
        assert_eq!(types3, vec!["temperatureRecovered"]);

        // Webhook URL validation rejects non-http schemes & control chars, accepts valid http/https and clears on empty.
        assert!(rt
            .update_local_webhook_url(Some("ftp://127.0.0.1/hook".into()))
            .is_err());
        assert!(rt
            .update_local_webhook_url(Some("http://127.0.0.1:8080/bad\nurl".into()))
            .is_err());
        let saved = rt
            .update_local_webhook_url(Some("http://127.0.0.1:9999/fgaa-hook".into()))
            .unwrap();
        assert_eq!(saved.as_deref(), Some("http://127.0.0.1:9999/fgaa-hook"));
        assert_eq!(
            rt.get_local_webhook_url().as_deref(),
            Some("http://127.0.0.1:9999/fgaa-hook")
        );
        assert_eq!(rt.update_local_webhook_url(Some("   ".into())).unwrap(), None);
        assert_eq!(rt.get_local_webhook_url(), None);
    }

    #[test]
    fn r6_api05_command_receipt_accepted_and_reason_fallback() {
        let dir = TempDir::new().unwrap();
        let rt = AgentConsoleRuntime::new(dir.path()).unwrap();
        let inst = "inst-receipt";
        let run_id = "55555555-5555-4555-8555-555555555555";
        rt.observe_task_event_line(
            inst,
            &serde_json::json!({
                "protocol": 1,
                "event": "started",
                "runId": run_id,
                "nativeTaskId": 77,
                "sequence": 1,
                "payload": { "taskId": "b1", "mode": "Battle" }
            })
            .to_string(),
        );
        let epochs = rt.arbiter.epochs(inst);
        let cmd1 = rt
            .arbiter
            .admit_external_control(
                inst,
                "sess-1",
                Some(77),
                ExternalControlRequest::Pause,
                PreconditionExpectation {
                    expected_control_epoch: Some(epochs.control_epoch),
                    expected_run_config_revision: None,
                    expected_connection_generation: None,
                },
            )
            .unwrap()
            .command_id;

        // 1. `"accepted"` keeps receipt in `Accepted` (never downgraded to `Unknown`), and reads `"reason"` fallback.
        rt.observe_task_event_line(
            inst,
            &serde_json::json!({
                "protocol": 1,
                "event": "commandReceipt",
                "runId": run_id,
                "nativeTaskId": 77,
                "sequence": 2,
                "payload": {
                    "commandId": cmd1,
                    "status": "accepted",
                    "reason": "queued_for_between_runs"
                }
            })
            .to_string(),
        );
        let r1 = rt.arbiter.get_receipt(inst, &cmd1).unwrap();
        assert_eq!(r1.status, arbiter::CommandReceiptStatus::Accepted);
        assert_eq!(r1.detail.as_deref(), Some("queued_for_between_runs"));

        // 2. `"staged"` maps to `Acknowledged`.
        rt.observe_task_event_line(
            inst,
            &serde_json::json!({
                "protocol": 1,
                "event": "commandReceipt",
                "runId": run_id,
                "nativeTaskId": 77,
                "sequence": 3,
                "payload": {
                    "commandId": cmd1,
                    "status": "staged",
                    "detail": "staged_next_boundary"
                }
            })
            .to_string(),
        );
        let r2 = rt.arbiter.get_receipt(inst, &cmd1).unwrap();
        assert_eq!(r2.status, arbiter::CommandReceiptStatus::Acknowledged);
        assert_eq!(r2.detail.as_deref(), Some("staged_next_boundary"));

        // 3. `"rejected"` with `"reason": "sq_refill_disabled"` populates `receipt.detail`.
        rt.observe_task_event_line(
            inst,
            &serde_json::json!({
                "protocol": 1,
                "event": "commandReceipt",
                "runId": run_id,
                "nativeTaskId": 77,
                "sequence": 4,
                "payload": {
                    "commandId": cmd1,
                    "status": "rejected",
                    "reason": "sq_refill_disabled"
                }
            })
            .to_string(),
        );
        let r3 = rt.arbiter.get_receipt(inst, &cmd1).unwrap();
        assert_eq!(r3.status, arbiter::CommandReceiptStatus::Rejected);
        assert_eq!(r3.detail.as_deref(), Some("sq_refill_disabled"));

        // 4. `"expired"` with `"reason": "sq_refill_disabled"` also maps to `Rejected` & populates `receipt.detail`.
        rt.observe_task_event_line(
            inst,
            &serde_json::json!({
                "protocol": 1,
                "event": "commandReceipt",
                "runId": run_id,
                "nativeTaskId": 77,
                "sequence": 5,
                "payload": {
                    "commandId": cmd1,
                    "status": "expired",
                    "reason": "sq_refill_disabled"
                }
            })
            .to_string(),
        );
        let r4 = rt.arbiter.get_receipt(inst, &cmd1).unwrap();
        assert_eq!(r4.status, arbiter::CommandReceiptStatus::Rejected);
        assert_eq!(r4.detail.as_deref(), Some("sq_refill_disabled"));
    }
}
