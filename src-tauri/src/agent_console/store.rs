//! Strictly device-local storage, settings, draft/staged isolation, and split-channel audit log
//! for P4-7 LAN Agent Console.
//!
//! Storage boundary invariant (Section 9.2 / T25):
//! ALL paths under `data/fgaa/agent-console/`, `data/fgaa/agent-staged/`, and
//! `data/fgaa/agent-drafts/` are strictly local to the device and MUST NEVER enter WebDAV sync
//! packages or AI-6 diagnostic bundles.

use std::collections::{HashMap, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

use chrono::{DateTime, Utc};
use regex::Regex;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::fgaa_storage::atomic_write;

use super::auth::{SessionCapabilities, SessionRole, SessionTtl};

/// Default port for the isolated P4-7 Agent Console HTTP listener.
pub const DEFAULT_AGENT_CONSOLE_PORT: u16 = 12702;
/// Maximum sequential port attempts when default port is occupied (`12702..=12711`).
pub const MAX_AGENT_CONSOLE_PORT_ATTEMPTS: u16 = 10;

/// Maximum retained security/control/denial audit events in the rolling window.
pub const MAX_SECURITY_AUDIT_EVENTS: usize = 5_000;
/// Maximum retained read-aggregate windows in memory.
pub const MAX_READ_AGGREGATE_EVENTS: usize = 1_000;
/// Maximum draft/staged JSON document size (1 MiB).
pub const MAX_LOCAL_JSON_DOC_BYTES: usize = 1024 * 1024;

static URL_TOKEN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"/agent/s/[A-Za-z0-9_-]{8,}/?").unwrap());
static BEARER_TOKEN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)bearer\s+[A-Za-z0-9._~+/=-]{8,}").unwrap());

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum BindScope {
    Loopback,
    #[default]
    Lan,
}

/// Local-UI-only Saint Quartz refill protection switch (Section 5.2 / 5.5 / T39).
///
/// Security invariants:
/// - Default hard-forbidden (`allow_sq_refill = false`).
/// - Unlocked when `allow_sq_refill == true` (no campaign cap, no balance floor, no unknown-balance block).
/// - Strictly immutable / non-expandable from external Agent HTTP/SSR/API/MCP endpoints.
/// - Serde naturally ignores any legacy `maxSqPerCampaign` / `minSqFloor` keys in older `settings.json`
///   and rewrites a clean `{ "allowSqRefill": true/false }` object on save.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SqRefillPolicy {
    #[serde(default)]
    pub allow_sq_refill: bool,
}

impl SqRefillPolicy {
    pub fn is_unlocked(&self) -> bool {
        self.allow_sq_refill
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentConsoleSettings {
    /// Disabled by default (`agentConsoleEnabled = false`).
    #[serde(default)]
    pub enabled: bool,
    /// Bind scope: `lan` (default) or `loopback`.
    #[serde(default)]
    pub scope: BindScope,
    /// Listener port (default `12702`).
    #[serde(default = "default_port")]
    pub port: u16,
    /// Optional specific interface IP (e.g. Tailscale / WireGuard virtual NIC).
    #[serde(default)]
    pub bind_interface_ip: Option<String>,
    /// Explicitly allowlisted private hostnames for `Host` header DNS-rebinding check.
    #[serde(default)]
    pub allowed_private_hostnames: Vec<String>,
    /// Default role for newly minted sessions (defaults to `observer`).
    #[serde(default)]
    pub default_role: SessionRole,
    /// Default session lifetime (defaults to `until_app_exit`).
    #[serde(default)]
    pub default_ttl: SessionTtl,
    /// Random persistent anonymous device identifier (zero PII).
    #[serde(default = "generate_anonymous_device_id")]
    pub device_id: String,
    /// Human-readable device label broadcast over LAN discovery (no account/UID).
    #[serde(default = "default_device_name")]
    pub device_name: String,
    /// Whether this device currently accepts incoming FGAA<->FGAA pair requests.
    #[serde(default)]
    pub accepting_pair_requests: bool,
    /// Local-UI-only Saint Quartz refill dual-hard-lock (default hard-forbidden).
    #[serde(default)]
    pub sq_refill_policy: SqRefillPolicy,
    /// Local-UI-only switch enabling guarded fallback manual input (`tap` / `swipe` / `back`).
    /// Enabled by default (`true`), still gated by session role/capability + paused/stalled arbiter
    /// check, and immutable from external HTTP/SSR/API/MCP endpoints.
    #[serde(default = "default_true")]
    pub fallback_input_enabled: bool,
    /// API-07: Optional local-UI-only webhook URL (`http://` or `https://`) that receives
    /// fire-and-forget JSON notifications on high-priority abnormal/health/completion events.
    /// Strictly immutable from external HTTP/SSR/API/MCP endpoints.
    #[serde(default)]
    pub local_webhook_url: Option<String>,
}

/// Validates and normalizes an optional local-UI-only webhook URL (API-07).
pub fn validate_local_webhook_url(raw: Option<String>) -> Result<Option<String>, String> {
    let Some(text) = raw else {
        return Ok(None);
    };
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.len() > 512 {
        return Err("INVALID_WEBHOOK_URL: must be <= 512 characters".into());
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err("INVALID_WEBHOOK_URL: contains control characters".into());
    }
    let parsed = url::Url::parse(trimmed)
        .map_err(|e| format!("INVALID_WEBHOOK_URL: {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("INVALID_WEBHOOK_URL: only http:// and https:// schemes are allowed".into());
    }
    if parsed.host_str().is_none() {
        return Err("INVALID_WEBHOOK_URL: missing host".into());
    }
    Ok(Some(trimmed.to_string()))
}

fn default_true() -> bool {
    true
}

fn default_port() -> u16 {
    DEFAULT_AGENT_CONSOLE_PORT
}

fn generate_anonymous_device_id() -> String {
    format!("fgaa-dev-{}", Uuid::new_v4().simple())
}

fn default_device_name() -> String {
    format!("FGAA-{}", std::env::consts::OS)
}

impl Default for AgentConsoleSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            scope: BindScope::Lan,
            port: DEFAULT_AGENT_CONSOLE_PORT,
            bind_interface_ip: None,
            allowed_private_hostnames: Vec::new(),
            default_role: SessionRole::Observer,
            default_ttl: SessionTtl::UntilAppExit,
            device_id: generate_anonymous_device_id(),
            device_name: default_device_name(),
            accepting_pair_requests: false,
            sq_refill_policy: SqRefillPolicy::default(),
            fallback_input_enabled: true,
            local_webhook_url: None,
        }
    }
}

/// Strictly device-local paths owned by P4-7 under `<storage_root>/data/fgaa/`.
#[derive(Debug, Clone)]
pub struct AgentConsolePaths {
    pub storage_root: PathBuf,
    pub fgaa_data_dir: PathBuf,
    pub console_dir: PathBuf,
    pub settings_file: PathBuf,
    pub sessions_file: PathBuf,
    pub mcp_clients_file: PathBuf,
    pub trusted_peers_file: PathBuf,
    pub audit_file: PathBuf,
    pub recent_traces_file: PathBuf,
    pub campaign_ledger_file: PathBuf,
    pub staged_dir: PathBuf,
    pub drafts_dir: PathBuf,
}

impl AgentConsolePaths {
    pub fn from_storage_root(storage_root: impl Into<PathBuf>) -> Self {
        let storage_root = storage_root.into();
        let fgaa_data_dir = storage_root.join("data").join("fgaa");
        let console_dir = fgaa_data_dir.join("agent-console");
        Self {
            settings_file: console_dir.join("settings.json"),
            sessions_file: console_dir.join("sessions.json"),
            mcp_clients_file: console_dir.join("mcp-clients.json"),
            trusted_peers_file: console_dir.join("trusted-peers.json"),
            audit_file: console_dir.join("audit.jsonl"),
            recent_traces_file: console_dir.join("recent-traces.json"),
            campaign_ledger_file: console_dir.join("campaign-ledger.json"),
            staged_dir: fgaa_data_dir.join("agent-staged"),
            drafts_dir: fgaa_data_dir.join("agent-drafts"),
            console_dir,
            fgaa_data_dir,
            storage_root,
        }
    }

    pub fn ensure_dirs(&self) -> Result<(), String> {
        fs::create_dir_all(&self.console_dir).map_err(|e| e.to_string())?;
        fs::create_dir_all(&self.staged_dir).map_err(|e| e.to_string())?;
        fs::create_dir_all(&self.drafts_dir).map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Resolves a strictly validated staged patch path inside `data/fgaa/agent-staged/`.
    pub fn staged_patch_path(&self, patch_id: &str) -> Result<PathBuf, String> {
        let id = validate_artifact_id(patch_id, "patchId")?;
        Ok(self.staged_dir.join(format!("{id}.json")))
    }

    /// Resolves a strictly validated draft path inside `data/fgaa/agent-drafts/`.
    pub fn draft_path(&self, draft_id: &str) -> Result<PathBuf, String> {
        let id = validate_artifact_id(draft_id, "draftId")?;
        Ok(self.drafts_dir.join(format!("{id}.json")))
    }

    /// Loads `agent-console/settings.json` (returning secure defaults if absent).
    pub fn load_settings(&self) -> Result<AgentConsoleSettings, String> {
        if !self.settings_file.exists() {
            return Ok(AgentConsoleSettings::default());
        }
        let raw = fs::read_to_string(&self.settings_file).map_err(|e| e.to_string())?;
        let mut settings: AgentConsoleSettings =
            serde_json::from_str(&raw).map_err(|e| format!("Invalid agent console settings: {e}"))?;
        if settings.port == 0 {
            settings.port = DEFAULT_AGENT_CONSOLE_PORT;
        }
        if settings.device_id.trim().is_empty() {
            settings.device_id = generate_anonymous_device_id();
        }
        Ok(settings)
    }

    /// Persists `agent-console/settings.json` atomically.
    pub fn save_settings(&self, settings: &AgentConsoleSettings) -> Result<(), String> {
        self.ensure_dirs()?;
        let payload = serde_json::to_string_pretty(settings).map_err(|e| e.to_string())?;
        atomic_write(&self.settings_file, &payload)
    }

    /// Atomically writes a normalized staged battle patch into `agent-staged/<patchId>.json`.
    pub fn write_staged_patch(&self, patch_id: &str, json_body: &str) -> Result<PathBuf, String> {
        if json_body.len() > MAX_LOCAL_JSON_DOC_BYTES {
            return Err("STAGED_PATCH_TOO_LARGE".into());
        }
        self.ensure_dirs()?;
        let target = self.staged_patch_path(patch_id)?;
        atomic_write(&target, json_body)?;
        Ok(target)
    }

    /// Removes a specific staged patch file if present.
    pub fn remove_staged_patch(&self, patch_id: &str) -> Result<bool, String> {
        let target = self.staged_patch_path(patch_id)?;
        if target.exists() {
            fs::remove_file(&target).map_err(|e| e.to_string())?;
            Ok(true)
        } else {
            Ok(false)
        }
    }

    /// Cleans up orphaned staged patch files on startup or after run teardown.
    pub fn cleanup_orphan_staged_patches(&self) -> Result<usize, String> {
        if !self.staged_dir.exists() {
            return Ok(0);
        }
        let mut removed = 0usize;
        for entry in fs::read_dir(&self.staged_dir).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let path = entry.path();
            if path.is_file() {
                fs::remove_file(&path).map_err(|e| e.to_string())?;
                removed += 1;
            }
        }
        Ok(removed)
    }

    /// Saves an isolated agent-authored draft into `agent-drafts/<draftId>.json`.
    /// Never mutates `battle-library.json`.
    pub fn save_draft(&self, draft: &AgentDraftRecord) -> Result<PathBuf, String> {
        self.ensure_dirs()?;
        let target = self.draft_path(&draft.draft_id)?;
        let payload = serde_json::to_string_pretty(draft).map_err(|e| e.to_string())?;
        if payload.len() > MAX_LOCAL_JSON_DOC_BYTES {
            return Err("AGENT_DRAFT_TOO_LARGE".into());
        }
        atomic_write(&target, &payload)?;
        Ok(target)
    }

    pub fn load_draft(&self, draft_id: &str) -> Result<Option<AgentDraftRecord>, String> {
        let target = self.draft_path(draft_id)?;
        if !target.exists() {
            return Ok(None);
        }
        let raw = fs::read_to_string(&target).map_err(|e| e.to_string())?;
        let draft: AgentDraftRecord =
            serde_json::from_str(&raw).map_err(|e| format!("Corrupted draft {draft_id}: {e}"))?;
        Ok(Some(draft))
    }

    pub fn list_drafts(&self) -> Result<Vec<AgentDraftRecord>, String> {
        if !self.drafts_dir.exists() {
            return Ok(Vec::new());
        }
        let mut out = Vec::new();
        for entry in fs::read_dir(&self.drafts_dir).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            if let Ok(raw) = fs::read_to_string(&path) {
                if let Ok(draft) = serde_json::from_str::<AgentDraftRecord>(&raw) {
                    out.push(draft);
                }
            }
        }
        out.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        Ok(out)
    }

    pub fn delete_draft(&self, draft_id: &str) -> Result<bool, String> {
        let target = self.draft_path(draft_id)?;
        if target.exists() {
            fs::remove_file(&target).map_err(|e| e.to_string())?;
            Ok(true)
        } else {
            Ok(false)
        }
    }
}

/// Validates IDs used for `agent-staged/<id>.json` and `agent-drafts/<id>.json`.
pub fn validate_artifact_id<'a>(id: &'a str, field: &str) -> Result<&'a str, String> {
    let trimmed = id.trim();
    if trimmed.is_empty() || trimmed.len() > 80 {
        return Err(format!("INVALID_{}: must be 1..=80 characters", field.to_uppercase()));
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        return Err(format!(
            "INVALID_{}: contains forbidden path characters",
            field.to_uppercase()
        ));
    }
    Ok(trimmed)
}

/// Returns `true` if a relative path under `data/fgaa/` belongs to P4-7 strictly local directories
/// that MUST NEVER be exported into WebDAV sync packages or AI-6 diagnostic bundles (T25).
pub fn is_strictly_local_non_sync_path(relative_path: &str) -> bool {
    let normalized = relative_path
        .replace('\\', "/")
        .trim_start_matches("./")
        .trim_start_matches('/')
        .to_ascii_lowercase();
    let trimmed = normalized
        .strip_prefix("data/fgaa/")
        .unwrap_or(&normalized);
    trimmed == "agent-console"
        || trimmed.starts_with("agent-console/")
        || trimmed == "agent-staged"
        || trimmed.starts_with("agent-staged/")
        || trimmed == "agent-drafts"
        || trimmed.starts_with("agent-drafts/")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentDraftRecord {
    pub draft_id: String,
    pub session_id: String,
    pub title: String,
    pub notes: Option<String>,
    pub base_preset_id: Option<String>,
    pub base_library_revision: u64,
    pub validation_id: Option<String>,
    pub candidate_sha256: String,
    pub candidate_battle_config: serde_json::Value,
    pub diff_summary: Vec<String>,
    #[serde(with = "super::rfc3339")]
    pub created_at: DateTime<Utc>,
    pub status: DraftStatus,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DraftStatus {
    PendingReview,
    Promoted,
    Discarded,
}

/// Persisted session metadata on disk (`sessions.json`). Plaintext tokens are NEVER stored.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedSessionRecord {
    pub session_id: String,
    pub label: String,
    pub role: SessionRole,
    pub capabilities: SessionCapabilities,
    pub ttl: SessionTtl,
    pub token_sha256_hex: String,
    pub csrf_sha256_hex: String,
    #[serde(with = "super::rfc3339")]
    pub created_at: DateTime<Utc>,
    #[serde(default, with = "super::rfc3339_opt")]
    pub expires_at: Option<DateTime<Utc>>,
    pub revoked: bool,
    #[serde(default, with = "super::rfc3339_opt")]
    pub revoked_at: Option<DateTime<Utc>>,
    #[serde(default, with = "super::rfc3339_opt")]
    pub last_seen_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bound_client_ip: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bound_network_fingerprint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bound_network_label: Option<String>,
}

/// Persisted independent MCP client authorization (`mcp-clients.json`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedMcpClientRecord {
    pub client_id: String,
    pub label: String,
    pub role: SessionRole,
    pub capabilities: SessionCapabilities,
    pub allowed_namespaces: Vec<String>,
    #[serde(default)]
    pub ttl: SessionTtl,
    pub token_sha256_hex: String,
    #[serde(with = "super::rfc3339")]
    pub created_at: DateTime<Utc>,
    #[serde(default, with = "super::rfc3339_opt")]
    pub expires_at: Option<DateTime<Utc>>,
    pub revoked: bool,
    #[serde(default, with = "super::rfc3339_opt")]
    pub revoked_at: Option<DateTime<Utc>>,
}

/// Persisted trusted FGAA <-> FGAA peer metadata (`trusted-peers.json`).
/// The remote host holds only `token_sha256_hex`; the client stores its `peerToken` in `secrets.rs`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustedPeerRecord {
    pub device_id: String,
    pub device_name: String,
    pub platform: String,
    pub role: SessionRole,
    pub capabilities: SessionCapabilities,
    pub token_sha256_hex: String,
    pub last_known_ip: Option<String>,
    pub last_known_port: Option<u16>,
    #[serde(with = "super::rfc3339")]
    pub paired_at: DateTime<Utc>,
    #[serde(default, with = "super::rfc3339_opt")]
    pub last_seen_at: Option<DateTime<Utc>>,
    pub revoked: bool,
}

// ============================================================================
// Split-Channel Append-Only Redacted Audit Logger
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuditChannel {
    /// Authorization, control actions, patch transitions, denials, revocations, pairing.
    SecurityControl,
    /// Aggregated high-frequency read counts (never evicts SecurityControl events).
    ReadAggregate,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditEntry {
    pub seq: u64,
    #[serde(with = "super::rfc3339")]
    pub timestamp: DateTime<Utc>,
    pub channel: AuditChannel,
    pub action: String,
    pub outcome: String,
    pub status_code: u16,
    pub session_id: Option<String>,
    pub actor_kind: String,
    pub instance_id: Option<String>,
    pub run_id: Option<String>,
    pub detail: String,
}

/// Strips secrets, bearer tokens, session URL tokens, and control characters before writing audit.
pub fn redact_audit_text(input: &str) -> String {
    let step1 = crate::commands::log_secrets::redact(input);
    let step2 = URL_TOKEN_RE.replace_all(&step1, "/agent/s/[REDACTED]/");
    let step3 = BEARER_TOKEN_RE.replace_all(&step2, "Bearer [REDACTED]");
    let cleaned: String = step3
        .chars()
        .map(|c| {
            if c.is_control() && c != ' ' {
                ' '
            } else {
                c
            }
        })
        .take(512)
        .collect();
    cleaned.trim().to_string()
}

#[derive(Default)]
struct ReadAggregateBucket {
    count: u64,
    first_at: Option<DateTime<Utc>>,
    last_at: Option<DateTime<Utc>>,
}

struct AuditState {
    next_seq: u64,
    security_events: VecDeque<AuditEntry>,
    read_aggregates: VecDeque<AuditEntry>,
    pending_read_buckets: HashMap<(String, String), ReadAggregateBucket>,
}

/// Split-channel redacted append-only audit logger backed by `agent-console/audit.jsonl`.
pub struct AuditLogger {
    audit_path: PathBuf,
    state: Mutex<AuditState>,
}

impl AuditLogger {
    pub fn new(audit_path: PathBuf) -> Self {
        Self {
            audit_path,
            state: Mutex::new(AuditState {
                next_seq: 1,
                security_events: VecDeque::with_capacity(256),
                read_aggregates: VecDeque::with_capacity(128),
                pending_read_buckets: HashMap::new(),
            }),
        }
    }

    /// Records a high-priority security/control/denial event. Never evicted by read polling.
    #[allow(clippy::too_many_arguments)]
    pub fn record_security_event(
        &self,
        action: &str,
        outcome: &str,
        status_code: u16,
        session_id: Option<&str>,
        actor_kind: &str,
        instance_id: Option<&str>,
        run_id: Option<&str>,
        detail: &str,
    ) -> AuditEntry {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let seq = guard.next_seq;
        guard.next_seq += 1;
        let entry = AuditEntry {
            seq,
            timestamp: Utc::now(),
            channel: AuditChannel::SecurityControl,
            action: redact_audit_text(action),
            outcome: redact_audit_text(outcome),
            status_code,
            session_id: session_id.map(redact_audit_text),
            actor_kind: redact_audit_text(actor_kind),
            instance_id: instance_id.map(redact_audit_text),
            run_id: run_id.map(redact_audit_text),
            detail: redact_audit_text(detail),
        };
        if guard.security_events.len() >= MAX_SECURITY_AUDIT_EVENTS {
            guard.security_events.pop_front();
        }
        guard.security_events.push_back(entry.clone());
        drop(guard);
        self.append_line(&entry);
        entry
    }

    /// Aggregates a read-only request into per-(session, endpoint) counters so 60 req/min polling
    /// never pushes security/control events out of the rolling 5,000-entry window (T26).
    pub fn record_read_hit(&self, session_id: &str, endpoint: &str) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let now = Utc::now();
        let key = (redact_audit_text(session_id), redact_audit_text(endpoint));
        let bucket = guard.pending_read_buckets.entry(key).or_default();
        bucket.count += 1;
        if bucket.first_at.is_none() {
            bucket.first_at = Some(now);
        }
        bucket.last_at = Some(now);
    }

    /// Flushes accumulated read-count aggregates into the read-aggregate channel & JSONL log.
    pub fn flush_read_aggregates(&self) -> Vec<AuditEntry> {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let drained: Vec<_> = guard.pending_read_buckets.drain().collect();
        let mut flushed = Vec::with_capacity(drained.len());
        for ((session_id, endpoint), bucket) in drained {
            if bucket.count == 0 {
                continue;
            }
            let seq = guard.next_seq;
            guard.next_seq += 1;
            let entry = AuditEntry {
                seq,
                timestamp: bucket.last_at.unwrap_or_else(Utc::now),
                channel: AuditChannel::ReadAggregate,
                action: endpoint,
                outcome: "aggregated".into(),
                status_code: 200,
                session_id: Some(session_id),
                actor_kind: "external_session".into(),
                instance_id: None,
                run_id: None,
                detail: format!("readCount={}", bucket.count),
            };
            if guard.read_aggregates.len() >= MAX_READ_AGGREGATE_EVENTS {
                guard.read_aggregates.pop_front();
            }
            guard.read_aggregates.push_back(entry.clone());
            flushed.push(entry);
        }
        drop(guard);
        for entry in &flushed {
            self.append_line(entry);
        }
        flushed
    }

    pub fn security_events_snapshot(&self, limit: usize) -> Vec<AuditEntry> {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let skip = guard.security_events.len().saturating_sub(limit);
        guard.security_events.iter().skip(skip).cloned().collect()
    }

    pub fn read_aggregates_snapshot(&self, limit: usize) -> Vec<AuditEntry> {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let skip = guard.read_aggregates.len().saturating_sub(limit);
        guard.read_aggregates.iter().skip(skip).cloned().collect()
    }

    pub fn audit_path(&self) -> &Path {
        &self.audit_path
    }

    fn append_line(&self, entry: &AuditEntry) {
        if let Some(parent) = self.audit_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(line) = serde_json::to_string(entry) {
            let redacted_line = redact_audit_text(&line);
            if let Ok(mut file) = OpenOptions::new()
                .create(true)
                .append(true)
                .open(&self.audit_path)
            {
                let _ = writeln!(file, "{redacted_line}");
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = fs::set_permissions(&self.audit_path, fs::Permissions::from_mode(0o600));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn default_settings_use_lan_scope_and_stay_disabled_by_default() {
        assert_eq!(BindScope::default(), BindScope::Lan);

        let defaults = AgentConsoleSettings::default();
        assert!(!defaults.enabled);
        assert_eq!(defaults.scope, BindScope::Lan);
        assert_eq!(defaults.port, DEFAULT_AGENT_CONSOLE_PORT);

        let dir = TempDir::new().unwrap();
        let paths = AgentConsolePaths::from_storage_root(dir.path());
        let loaded = paths.load_settings().unwrap();
        assert!(!loaded.enabled);
        assert_eq!(loaded.scope, BindScope::Lan);

        // Missing `scope` field in JSON falls back to `lan`.
        let partial: AgentConsoleSettings = serde_json::from_str(r#"{"enabled": true}"#).unwrap();
        assert!(partial.enabled);
        assert_eq!(partial.scope, BindScope::Lan);

        // Explicit `"scope": "loopback"` is preserved.
        let loopback: AgentConsoleSettings =
            serde_json::from_str(r#"{"enabled": true, "scope": "loopback"}"#).unwrap();
        assert!(loopback.enabled);
        assert_eq!(loopback.scope, BindScope::Loopback);
    }

    #[test]
    fn legacy_settings_json_with_sq_cap_and_floor_loads_cleanly_and_drops_dead_fields_on_save() {
        let dir = TempDir::new().unwrap();
        let paths = AgentConsolePaths::from_storage_root(dir.path());
        paths.ensure_dirs().unwrap();
        fs::write(
            &paths.settings_file,
            r#"{
                "enabled": true,
                "sqRefillPolicy": {
                    "allowSqRefill": true,
                    "maxSqPerCampaign": 200,
                    "minSqFloor": 100
                }
            }"#,
        )
        .unwrap();

        let loaded = paths.load_settings().unwrap();
        assert!(loaded.sq_refill_policy.allow_sq_refill);
        assert!(loaded.sq_refill_policy.is_unlocked());

        paths.save_settings(&loaded).unwrap();
        let saved_raw = fs::read_to_string(&paths.settings_file).unwrap();
        let saved_val: serde_json::Value = serde_json::from_str(&saved_raw).unwrap();
        assert_eq!(
            saved_val["sqRefillPolicy"],
            serde_json::json!({ "allowSqRefill": true })
        );
    }
}
