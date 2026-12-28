//! Authentication, session lifecycle, independent MCP client registry, trusted peer pairing,
//! Host DNS-rebinding protection, Origin/CSRF verification, and non-blocking rate limiting.
//!
//! Security invariants (Sections 3.4, 4.1, 5.1, 6.3, 7.2 / T10 / T12 / T24 / T27):
//! - High-entropy CSPRNG tokens generated via `ring::rand::SystemRandom` (256-bit -> URL-safe b64).
//! - ONLY SHA-256 hashes are persisted on disk (`sessions.json`, `mcp-clients.json`,
//!   `trusted-peers.json`); plaintext tokens are returned once at creation and registered with
//!   `commands::log_secrets::register`.
//! - Constant-time token digest comparison via `constant_time_eq_bytes`.
//! - Web/API sessions and MCP clients are strictly separate registries (no silent grant inheritance).
//! - Rate limiting is isolated from the local emergency stop path.

use std::collections::{HashMap, VecDeque};
use std::fs;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::Semaphore;
use uuid::Uuid;

use crate::fgaa_storage::atomic_write;

use super::budget::hex_lower;
use super::secrets::register_secret_for_redaction;
use super::store::{
    AgentConsolePaths, BindScope, PersistedMcpClientRecord, PersistedSessionRecord,
    TrustedPeerRecord,
};

/// Maximum JSON request body size accepted by external Agent APIs (256 KiB).
pub const MAX_EXTERNAL_JSON_BYTES: usize = 256 * 1024;
/// Maximum JSON nesting depth allowed in external config patch payloads.
pub const MAX_EXTERNAL_JSON_DEPTH: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SessionRole {
    #[default]
    Observer,
    Tuner,
    Operator,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SessionTtl {
    /// Default for overnight farming: valid until app exit or manual revocation (memory-only).
    #[default]
    UntilAppExit,
    Hours24,
    Days7,
    /// Survives app restart until manually revoked (SHA-256 hash persisted).
    Persistent,
}

impl SessionTtl {
    pub fn is_persisted(self) -> bool {
        !matches!(self, SessionTtl::UntilAppExit)
    }

    pub fn compute_expiry(self, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
        match self {
            SessionTtl::UntilAppExit | SessionTtl::Persistent => None,
            SessionTtl::Hours24 => Some(now + ChronoDuration::hours(24)),
            SessionTtl::Days7 => Some(now + ChronoDuration::days(7)),
        }
    }

    /// Infers a persisted MCP client's `SessionTtl` for legacy records lacking an explicit `ttl` field.
    pub fn infer_legacy_persisted(
        created_at: DateTime<Utc>,
        expires_at: Option<DateTime<Utc>>,
    ) -> Self {
        let Some(exp) = expires_at else {
            return SessionTtl::Persistent;
        };
        let duration_hours = (exp - created_at).num_hours();
        if duration_hours <= 36 {
            SessionTtl::Hours24
        } else {
            SessionTtl::Days7
        }
    }
}

fn validate_authorization_label(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let count = trimmed.chars().count();
    if count == 0 || count > 64 {
        return Err("INVALID_LABEL: label must be 1..=64 non-whitespace characters".into());
    }
    if trimmed.chars().any(char::is_control) {
        return Err("INVALID_LABEL: label must not contain control characters".into());
    }
    Ok(trimmed.to_string())
}

/// Independent high-impact opt-in capability switches (all default `false`, Section 5.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SessionCapabilities {
    /// Operator-only: toggle or tighten pre-authorized non-SQ apples within original task cap.
    #[serde(default)]
    pub allow_apple_toggle: bool,
    /// Operator-only: switch to an immutable local pre-verified backup plan.
    #[serde(default)]
    pub allow_pre_verified_plan_switch: bool,
    /// Operator-only (P4-7d, default off): start pre-verified declarative farming batches.
    #[serde(default)]
    pub allow_declarative_batch_start: bool,
    /// Any role (opt-in, default off): read sanitized screenshots (requires P4-7c 8-gate check).
    #[serde(default)]
    pub allow_sanitized_screenshot: bool,
    /// Tuner/Operator (opt-in, default off): guarded fallback manual input (`tap` / `swipe` / `back`)
    /// when local-UI switch is enabled and run is paused or blocked on a modal/stall.
    #[serde(default)]
    pub allow_fallback_input: bool,
    /// Deprecated legacy screenshot count budget (accepted on deserialize for backward compatibility,
    /// omitted on serialize, and ignored at runtime).
    #[serde(default, skip_serializing)]
    pub max_screenshot_count: u32,
    /// Deprecated legacy screenshot observation window (accepted on deserialize for backward
    /// compatibility, omitted on serialize, and ignored at runtime).
    #[serde(default, skip_serializing)]
    pub max_screenshot_window_secs: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ActionPermission {
    ReadStatus,
    ReadEvents,
    ReadIncidents,
    ReadConfig,
    ReadTraces,
    ReadTraceSnapshot,
    ReadMechanics,
    RunOfflineSim,
    ReadLedger,
    Pause,
    ResumeOwn,
    FinishCurrentBattle,
    StopQueueAfterBattle,
    ValidateAndDraft,
    StageBattlePatch,
    RecoveryAction,
    LaunchGame,
    CancelRun,
    ControlDisplay,
    SkipStory,
    TogglePreAuthorizedApple,
    SwitchPreVerifiedPlan,
    StartDeclarativeBatch,
    ReadSanitizedScreenshot,
    FallbackManualInput,
    // Permanently forbidden actions (hard-denied across all roles):
    ModifyTaskBudgetCap,
    UseSqRefill,
    RawClick,
    ReadCredentials,
    RunShellOrAdb,
    InheritAi6Recovery,
}

impl ActionPermission {
    pub fn is_permanently_forbidden(self) -> bool {
        matches!(
            self,
            ActionPermission::ModifyTaskBudgetCap
                | ActionPermission::UseSqRefill
                | ActionPermission::RawClick
                | ActionPermission::ReadCredentials
                | ActionPermission::RunShellOrAdb
                | ActionPermission::InheritAi6Recovery
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthError {
    MissingToken,
    InvalidOrExpiredToken,
    SessionRevoked,
    ForbiddenRole {
        required: &'static str,
    },
    ForbiddenCapability {
        capability: &'static str,
    },
    PermanentlyForbidden(&'static str),
    InvalidHostHeader(String),
    InvalidOriginHeader(String),
    InvalidCsrfToken,
    RateLimited {
        retry_after_secs: u64,
    },
    PairRequestsDisabled,
    PairChallengeNotFoundOrExpired,
    PairVerifyCodeMismatch,
}

impl AuthError {
    pub fn http_status(&self) -> u16 {
        match self {
            AuthError::MissingToken
            | AuthError::InvalidOrExpiredToken
            | AuthError::SessionRevoked => 401,
            AuthError::ForbiddenRole { .. }
            | AuthError::ForbiddenCapability { .. }
            | AuthError::PermanentlyForbidden(_)
            | AuthError::InvalidHostHeader(_)
            | AuthError::InvalidOriginHeader(_)
            | AuthError::InvalidCsrfToken
            | AuthError::PairRequestsDisabled
            | AuthError::PairVerifyCodeMismatch => 403,
            AuthError::PairChallengeNotFoundOrExpired => 404,
            AuthError::RateLimited { .. } => 429,
        }
    }
}

impl std::fmt::Display for AuthError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for AuthError {}

/// Checks whether `(role, capabilities)` permits `action`.
pub fn check_permission(
    role: SessionRole,
    caps: SessionCapabilities,
    action: ActionPermission,
) -> Result<(), AuthError> {
    if action.is_permanently_forbidden() {
        return Err(AuthError::PermanentlyForbidden(
            "Action is permanently forbidden at the host/executor layer",
        ));
    }
    match action {
        ActionPermission::ReadStatus
        | ActionPermission::ReadEvents
        | ActionPermission::ReadIncidents
        | ActionPermission::ReadConfig
        | ActionPermission::ReadTraces
        | ActionPermission::ReadMechanics
        | ActionPermission::RunOfflineSim
        | ActionPermission::ReadLedger => Ok(()),
        ActionPermission::Pause
        | ActionPermission::ResumeOwn
        | ActionPermission::FinishCurrentBattle
        | ActionPermission::StopQueueAfterBattle
        | ActionPermission::ValidateAndDraft
        | ActionPermission::StageBattlePatch
        | ActionPermission::RecoveryAction
        | ActionPermission::LaunchGame => match role {
            SessionRole::Tuner | SessionRole::Operator => Ok(()),
            SessionRole::Observer => Err(AuthError::ForbiddenRole { required: "tuner" }),
        },
        ActionPermission::CancelRun
        | ActionPermission::ControlDisplay
        | ActionPermission::SkipStory => match role {
            SessionRole::Operator => Ok(()),
            SessionRole::Observer | SessionRole::Tuner => {
                Err(AuthError::ForbiddenRole { required: "operator" })
            }
        },
        ActionPermission::TogglePreAuthorizedApple => {
            if role != SessionRole::Operator {
                return Err(AuthError::ForbiddenRole { required: "operator" });
            }
            if !caps.allow_apple_toggle {
                return Err(AuthError::ForbiddenCapability {
                    capability: "allowAppleToggle",
                });
            }
            Ok(())
        }
        ActionPermission::SwitchPreVerifiedPlan => {
            if role != SessionRole::Operator {
                return Err(AuthError::ForbiddenRole { required: "operator" });
            }
            if !caps.allow_pre_verified_plan_switch {
                return Err(AuthError::ForbiddenCapability {
                    capability: "allowPreVerifiedPlanSwitch",
                });
            }
            Ok(())
        }
        ActionPermission::StartDeclarativeBatch => {
            if role != SessionRole::Operator {
                return Err(AuthError::ForbiddenRole { required: "operator" });
            }
            if !caps.allow_declarative_batch_start {
                return Err(AuthError::ForbiddenCapability {
                    capability: "allowDeclarativeBatchStart",
                });
            }
            Ok(())
        }
        ActionPermission::ReadSanitizedScreenshot | ActionPermission::ReadTraceSnapshot => {
            if !caps.allow_sanitized_screenshot {
                return Err(AuthError::ForbiddenCapability {
                    capability: "allowSanitizedScreenshot",
                });
            }
            Ok(())
        }
        ActionPermission::FallbackManualInput => {
            if !matches!(role, SessionRole::Tuner | SessionRole::Operator) {
                return Err(AuthError::ForbiddenRole { required: "tuner" });
            }
            if !caps.allow_fallback_input {
                return Err(AuthError::ForbiddenCapability {
                    capability: "allowFallbackInput",
                });
            }
            Ok(())
        }
        ActionPermission::ModifyTaskBudgetCap
        | ActionPermission::UseSqRefill
        | ActionPermission::RawClick
        | ActionPermission::ReadCredentials
        | ActionPermission::RunShellOrAdb
        | ActionPermission::InheritAi6Recovery => {
            Err(AuthError::PermanentlyForbidden("Permanently forbidden"))
        }
    }
}

// ============================================================================
// Cryptographic Token Generation & Constant-Time Verification
// ============================================================================

/// Generates a 256-bit CSPRNG URL-safe token (`43` chars) and registers it for log redaction.
pub fn generate_high_entropy_token() -> Result<String, String> {
    let rng = SystemRandom::new();
    let mut bytes = [0u8; 32];
    rng.fill(&mut bytes)
        .map_err(|_| "CSPRNG failure while generating session token".to_string())?;
    let token = URL_SAFE_NO_PAD.encode(bytes);
    register_secret_for_redaction(&token);
    Ok(token)
}

/// Generates a 6-digit human-verifiable pairing code formatted as `XXX-XXX`.
pub fn generate_pair_verify_code() -> Result<String, String> {
    let rng = SystemRandom::new();
    let mut bytes = [0u8; 4];
    rng.fill(&mut bytes)
        .map_err(|_| "CSPRNG failure while generating pairing code".to_string())?;
    let num = u32::from_be_bytes(bytes) % 1_000_000;
    Ok(format!("{:03}-{:03}", num / 1000, num % 1000))
}

pub fn sha256_bytes(input: &[u8]) -> [u8; 32] {
    let digest = Sha256::digest(input);
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

pub fn sha256_hex(input: &[u8]) -> String {
    hex_lower(&sha256_bytes(input))
}

pub fn decode_sha256_hex(hex: &str) -> Option<[u8; 32]> {
    if hex.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for (idx, chunk) in hex.as_bytes().chunks_exact(2).enumerate() {
        let hi = from_hex_nibble(chunk[0])?;
        let lo = from_hex_nibble(chunk[1])?;
        out[idx] = (hi << 4) | lo;
    }
    Some(out)
}

fn from_hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Constant-time byte-slice equality without short-circuiting.
pub fn constant_time_eq_bytes(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= std::hint::black_box(x ^ y);
    }
    std::hint::black_box(diff) == 0
}

/// Constant-time SHA-256 verification against a stored 32-byte digest.
pub fn constant_time_token_matches(expected_sha256: &[u8; 32], candidate_token: &str) -> bool {
    if candidate_token.is_empty() {
        return false;
    }
    let candidate_digest = sha256_bytes(candidate_token.as_bytes());
    constant_time_eq_bytes(expected_sha256, &candidate_digest)
}

// ============================================================================
// Session, Independent MCP Client, and Trusted Peer Store
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub session_id: String,
    pub label: String,
    pub role: SessionRole,
    pub capabilities: SessionCapabilities,
    pub ttl: SessionTtl,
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

#[derive(Debug, Clone)]
pub struct CreatedSession {
    pub summary: SessionSummary,
    /// Returned ONCE at creation/rotation; never persisted in plaintext.
    pub plaintext_token: String,
    /// Bound to this session for native HTML form CSRF validation.
    pub csrf_token: String,
}

#[derive(Debug, Clone)]
pub struct AuthenticatedSession {
    pub session_id: String,
    pub label: String,
    pub role: SessionRole,
    pub capabilities: SessionCapabilities,
    pub csrf_sha256: [u8; 32],
    pub is_trusted_peer: bool,
    pub peer_device_id: Option<String>,
}

impl AuthenticatedSession {
    pub fn require(&self, action: ActionPermission) -> Result<(), AuthError> {
        check_permission(self.role, self.capabilities, action)
    }
}

#[derive(Debug, Clone)]
pub struct CreatedMcpClient {
    pub client_id: String,
    pub label: String,
    pub role: SessionRole,
    pub capabilities: SessionCapabilities,
    pub allowed_namespaces: Vec<String>,
    pub ttl: SessionTtl,
    pub plaintext_token: String,
}

#[derive(Debug, Clone)]
pub struct AuthenticatedMcpClient {
    pub client_id: String,
    pub label: String,
    pub role: SessionRole,
    pub capabilities: SessionCapabilities,
    pub allowed_namespaces: Vec<String>,
}

impl AuthenticatedMcpClient {
    pub fn require(&self, action: ActionPermission) -> Result<(), AuthError> {
        check_permission(self.role, self.capabilities, action)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingPairChallenge {
    pub challenge_id: String,
    pub peer_device_id: String,
    pub peer_device_name: String,
    pub peer_platform: String,
    pub requested_role: SessionRole,
    pub verify_code: String,
    #[serde(with = "super::rfc3339")]
    pub created_at: DateTime<Utc>,
    #[serde(with = "super::rfc3339")]
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
pub struct ApprovedPairResult {
    pub peer: TrustedPeerRecord,
    pub plaintext_peer_token: String,
}

struct LiveSession {
    summary: SessionSummary,
    token_sha256: [u8; 32],
    csrf_sha256: [u8; 32],
}

struct LiveMcpClient {
    record: PersistedMcpClientRecord,
    token_sha256: [u8; 32],
}

struct LivePeer {
    record: TrustedPeerRecord,
    token_sha256: [u8; 32],
}

struct AuthStoreInner {
    sessions: HashMap<String, LiveSession>,
    mcp_clients: HashMap<String, LiveMcpClient>,
    trusted_peers: HashMap<String, LivePeer>,
    pending_pairs: HashMap<String, PendingPairChallenge>,
}

/// Manages web/API sessions, strictly separate MCP clients, and paired LAN peers.
pub struct SessionStore {
    paths: AgentConsolePaths,
    inner: RwLock<AuthStoreInner>,
}

impl SessionStore {
    pub fn load_or_new(paths: AgentConsolePaths) -> Result<Self, String> {
        let mut sessions = HashMap::new();
        if paths.sessions_file.exists() {
            if let Ok(raw) = fs::read_to_string(&paths.sessions_file) {
                if let Ok(records) = serde_json::from_str::<Vec<PersistedSessionRecord>>(&raw) {
                    for rec in records {
                        if let (Some(tok), Some(csrf)) = (
                            decode_sha256_hex(&rec.token_sha256_hex),
                            decode_sha256_hex(&rec.csrf_sha256_hex),
                        ) {
                            let summary = SessionSummary {
                                session_id: rec.session_id.clone(),
                                label: rec.label,
                                role: rec.role,
                                capabilities: rec.capabilities,
                                ttl: rec.ttl,
                                created_at: rec.created_at,
                                expires_at: rec.expires_at,
                                revoked: rec.revoked,
                                revoked_at: rec.revoked_at,
                                last_seen_at: rec.last_seen_at,
                                bound_client_ip: rec.bound_client_ip,
                                bound_network_fingerprint: rec.bound_network_fingerprint,
                                bound_network_label: rec.bound_network_label,
                            };
                            sessions.insert(
                                rec.session_id,
                                LiveSession {
                                    summary,
                                    token_sha256: tok,
                                    csrf_sha256: csrf,
                                },
                            );
                        }
                    }
                }
            }
        }

        let mut mcp_clients = HashMap::new();
        if paths.mcp_clients_file.exists() {
            if let Ok(raw) = fs::read_to_string(&paths.mcp_clients_file) {
                if let Ok(records) = serde_json::from_str::<Vec<PersistedMcpClientRecord>>(&raw) {
                    for mut rec in records {
                        if let Some(tok) = decode_sha256_hex(&rec.token_sha256_hex) {
                            // `UntilAppExit` clients are never persisted on disk; encountering it on
                            // load indicates a legacy record written before `ttl` existed.
                            if !rec.ttl.is_persisted() {
                                rec.ttl = SessionTtl::infer_legacy_persisted(
                                    rec.created_at,
                                    rec.expires_at,
                                );
                            }
                            mcp_clients.insert(
                                rec.client_id.clone(),
                                LiveMcpClient {
                                    record: rec,
                                    token_sha256: tok,
                                },
                            );
                        }
                    }
                }
            }
        }

        let mut trusted_peers = HashMap::new();
        if paths.trusted_peers_file.exists() {
            if let Ok(raw) = fs::read_to_string(&paths.trusted_peers_file) {
                if let Ok(records) = serde_json::from_str::<Vec<TrustedPeerRecord>>(&raw) {
                    for rec in records {
                        if let Some(tok) = decode_sha256_hex(&rec.token_sha256_hex) {
                            trusted_peers.insert(
                                rec.device_id.clone(),
                                LivePeer {
                                    record: rec,
                                    token_sha256: tok,
                                },
                            );
                        }
                    }
                }
            }
        }

        Ok(Self {
            paths,
            inner: RwLock::new(AuthStoreInner {
                sessions,
                mcp_clients,
                trusted_peers,
                pending_pairs: HashMap::new(),
            }),
        })
    }

    pub fn create_session(
        &self,
        label: impl Into<String>,
        role: SessionRole,
        capabilities: SessionCapabilities,
        ttl: SessionTtl,
    ) -> Result<CreatedSession, String> {
        let now = Utc::now();
        let session_id = format!("sess-{}", Uuid::new_v4().simple());
        let plaintext_token = generate_high_entropy_token()?;
        let csrf_token = generate_high_entropy_token()?;
        let token_sha256 = sha256_bytes(plaintext_token.as_bytes());
        let csrf_sha256 = sha256_bytes(csrf_token.as_bytes());
        let summary = SessionSummary {
            session_id: session_id.clone(),
            label: label.into(),
            role,
            capabilities,
            ttl,
            created_at: now,
            expires_at: ttl.compute_expiry(now),
            revoked: false,
            revoked_at: None,
            last_seen_at: None,
            bound_client_ip: None,
            bound_network_fingerprint: None,
            bound_network_label: None,
        };
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        guard.sessions.insert(
            session_id,
            LiveSession {
                summary: summary.clone(),
                token_sha256,
                csrf_sha256,
            },
        );
        self.persist_sessions_locked(&guard)?;
        Ok(CreatedSession {
            summary,
            plaintext_token,
            csrf_token,
        })
    }

    pub fn rotate_session_token(&self, session_id: &str) -> Result<CreatedSession, String> {
        let plaintext_token = generate_high_entropy_token()?;
        let csrf_token = generate_high_entropy_token()?;
        let token_sha256 = sha256_bytes(plaintext_token.as_bytes());
        let csrf_sha256 = sha256_bytes(csrf_token.as_bytes());
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let session = guard
            .sessions
            .get_mut(session_id)
            .ok_or_else(|| format!("Session '{session_id}' not found"))?;
        if session.summary.revoked {
            return Err("Cannot rotate a revoked session".into());
        }
        session.token_sha256 = token_sha256;
        session.csrf_sha256 = csrf_sha256;
        let summary = session.summary.clone();
        self.persist_sessions_locked(&guard)?;
        Ok(CreatedSession {
            summary,
            plaintext_token,
            csrf_token,
        })
    }

    pub fn revoke_session(&self, session_id: &str) -> Result<bool, String> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let Some(session) = guard.sessions.get_mut(session_id) else {
            return Ok(false);
        };
        session.summary.revoked = true;
        session.summary.revoked_at = Some(Utc::now());
        session.summary.bound_client_ip = None;
        session.summary.bound_network_fingerprint = None;
        session.summary.bound_network_label = None;
        self.persist_sessions_locked(&guard)?;
        Ok(true)
    }

    pub fn revoke_all_sessions(&self) -> Result<usize, String> {
        let now = Utc::now();
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let mut count = 0usize;
        for session in guard.sessions.values_mut() {
            if !session.summary.revoked {
                session.summary.revoked = true;
                session.summary.revoked_at = Some(now);
                count += 1;
            }
            session.summary.bound_client_ip = None;
            session.summary.bound_network_fingerprint = None;
            session.summary.bound_network_label = None;
        }
        self.persist_sessions_locked(&guard)?;
        Ok(count)
    }

    pub fn update_session_metadata(
        &self,
        session_id: &str,
        label: Option<String>,
        ttl: Option<SessionTtl>,
    ) -> Result<(), String> {
        let validated_label = match label {
            Some(raw) => Some(validate_authorization_label(&raw)?),
            None => None,
        };
        let now = Utc::now();
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let session = guard
            .sessions
            .get_mut(session_id)
            .ok_or_else(|| format!("Session '{session_id}' not found"))?;
        if let Some(next_label) = validated_label {
            session.summary.label = next_label;
        }
        if let Some(next_ttl) = ttl {
            session.summary.ttl = next_ttl;
            session.summary.expires_at = next_ttl.compute_expiry(now);
        }
        self.persist_sessions_locked(&guard)?;
        Ok(())
    }

    /// Binds a non-revoked session to `(client_ip, network_fingerprint, network_label)`.
    /// Fail-closed: refuses empty IP or empty network fingerprint.
    pub fn bind_session_client_ip(
        &self,
        session_id: &str,
        client_ip: &str,
        network_fingerprint: &str,
        network_label: Option<String>,
    ) -> Result<bool, String> {
        let ip = client_ip.trim();
        let fp = network_fingerprint.trim();
        if ip.is_empty() || fp.is_empty() {
            return Ok(false);
        }
        let now = Utc::now();
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let Some(target) = guard.sessions.get(session_id) else {
            return Ok(false);
        };
        if target.summary.revoked {
            return Ok(false);
        }
        if let Some(exp) = target.summary.expires_at {
            if now >= exp {
                return Ok(false);
            }
        }
        // Clear any stale binding for the same (ip, fp) on older sessions so a fresh
        // `/agent/connect?token=...` deterministically switches the client to the new session.
        let mut other_persisted_changed = false;
        for (other_id, sess) in guard.sessions.iter_mut() {
            if other_id != session_id
                && sess.summary.bound_client_ip.as_deref() == Some(ip)
                && sess.summary.bound_network_fingerprint.as_deref() == Some(fp)
            {
                sess.summary.bound_client_ip = None;
                sess.summary.bound_network_fingerprint = None;
                sess.summary.bound_network_label = None;
                if sess.summary.ttl.is_persisted() {
                    other_persisted_changed = true;
                }
            }
        }
        let session = guard.sessions.get_mut(session_id).unwrap();
        let clean_label = network_label
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        session.summary.bound_client_ip = Some(ip.to_string());
        session.summary.bound_network_fingerprint = Some(fp.to_string());
        session.summary.bound_network_label = clean_label;
        session.summary.last_seen_at = Some(now);
        let should_persist = session.summary.ttl.is_persisted() || other_persisted_changed;
        if should_persist {
            self.persist_sessions_locked(&guard)?;
        }
        Ok(true)
    }

    /// Returns whether `session_id` already has a non-empty `(bound_client_ip, bound_network_fingerprint)`.
    pub fn session_has_ip_binding(&self, session_id: &str) -> bool {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        guard.sessions.get(session_id).is_some_and(|s| {
            s.summary.bound_client_ip.as_deref().is_some_and(|v| !v.is_empty())
                && s.summary
                    .bound_network_fingerprint
                    .as_deref()
                    .is_some_and(|v| !v.is_empty())
        })
    }

    /// Authenticates a short-URL request strictly by bound `(client_ip, current_network_fingerprint)`.
    /// Fail-closed if `client_ip` or `current_network_fingerprint` is empty, revoked, expired,
    /// or if the device switched to a different Wi-Fi/network.
    pub fn authenticate_bound_ip(
        &self,
        client_ip: &str,
        current_network_fingerprint: &str,
        now: DateTime<Utc>,
    ) -> Option<AuthenticatedSession> {
        let ip = client_ip.trim();
        let fp = current_network_fingerprint.trim();
        if ip.is_empty() || fp.is_empty() {
            return None;
        }
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let matched_id = guard
            .sessions
            .iter()
            .filter(|(_, s)| {
                !s.summary.revoked
                    && s.summary.expires_at.is_none_or(|exp| now < exp)
                    && s.summary.bound_client_ip.as_deref() == Some(ip)
                    && s.summary.bound_network_fingerprint.as_deref() == Some(fp)
            })
            .max_by_key(|(_, s)| (s.summary.last_seen_at.unwrap_or(s.summary.created_at), s.summary.created_at))
            .map(|(id, _)| id.clone())?;
        let sess = guard.sessions.get_mut(&matched_id)?;
        sess.summary.last_seen_at = Some(now);
        Some(AuthenticatedSession {
            session_id: sess.summary.session_id.clone(),
            label: sess.summary.label.clone(),
            role: sess.summary.role,
            capabilities: sess.summary.capabilities,
            csrf_sha256: sess.csrf_sha256,
            is_trusted_peer: false,
            peer_device_id: None,
        })
    }

    /// Re-verifies an already-authenticated session by ID (used by SSE & screenshot Gate 8 when
    /// a session authenticated via bound IP + network fingerprint rather than carrying a raw token).
    pub fn is_session_active(
        &self,
        session_id: &str,
        now: DateTime<Utc>,
    ) -> Option<AuthenticatedSession> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let sess = guard.sessions.get(session_id)?;
        if sess.summary.revoked {
            return None;
        }
        if let Some(exp) = sess.summary.expires_at {
            if now >= exp {
                return None;
            }
        }
        Some(AuthenticatedSession {
            session_id: sess.summary.session_id.clone(),
            label: sess.summary.label.clone(),
            role: sess.summary.role,
            capabilities: sess.summary.capabilities,
            csrf_sha256: sess.csrf_sha256,
            is_trusted_peer: false,
            peer_device_id: None,
        })
    }

    pub fn list_sessions(&self) -> Vec<SessionSummary> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let mut list: Vec<_> = guard.sessions.values().map(|s| s.summary.clone()).collect();
        list.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        list
    }

    /// Authenticates a Web/API session token OR paired FGAA peer token using constant-time SHA-256
    /// matching. NEVER accepts MCP client tokens!
    pub fn authenticate_web_or_peer_token(
        &self,
        token: &str,
        now: DateTime<Utc>,
    ) -> Result<AuthenticatedSession, AuthError> {
        if token.trim().is_empty() {
            return Err(AuthError::MissingToken);
        }
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());

        // Scan all sessions in constant time (no early exit on mismatch before checking all).
        let mut matched_session_id: Option<String> = None;
        for (id, sess) in &guard.sessions {
            if constant_time_token_matches(&sess.token_sha256, token) {
                matched_session_id = Some(id.clone());
            }
        }
        if let Some(id) = matched_session_id {
            let sess = guard.sessions.get_mut(&id).unwrap();
            if sess.summary.revoked {
                return Err(AuthError::SessionRevoked);
            }
            if let Some(exp) = sess.summary.expires_at {
                if now >= exp {
                    return Err(AuthError::InvalidOrExpiredToken);
                }
            }
            sess.summary.last_seen_at = Some(now);
            return Ok(AuthenticatedSession {
                session_id: sess.summary.session_id.clone(),
                label: sess.summary.label.clone(),
                role: sess.summary.role,
                capabilities: sess.summary.capabilities,
                csrf_sha256: sess.csrf_sha256,
                is_trusted_peer: false,
                peer_device_id: None,
            });
        }

        // Also check trusted FGAA<->FGAA peers (dedicated peerToken).
        let mut matched_peer_id: Option<String> = None;
        for (id, peer) in &guard.trusted_peers {
            if constant_time_token_matches(&peer.token_sha256, token) {
                matched_peer_id = Some(id.clone());
            }
        }
        if let Some(device_id) = matched_peer_id {
            let peer = guard.trusted_peers.get_mut(&device_id).unwrap();
            if peer.record.revoked {
                return Err(AuthError::SessionRevoked);
            }
            peer.record.last_seen_at = Some(now);
            return Ok(AuthenticatedSession {
                session_id: format!("peer:{device_id}"),
                label: peer.record.device_name.clone(),
                role: peer.record.role,
                capabilities: peer.record.capabilities,
                csrf_sha256: peer.token_sha256,
                is_trusted_peer: true,
                peer_device_id: Some(device_id),
            });
        }

        Err(AuthError::InvalidOrExpiredToken)
    }

    // ---- Independent MCP Client Registry (P4-7c; strictly isolated from Web sessions) ----

    pub fn create_mcp_client(
        &self,
        label: impl Into<String>,
        role: SessionRole,
        capabilities: SessionCapabilities,
        allowed_namespaces: Vec<String>,
        expires_at: Option<DateTime<Utc>>,
    ) -> Result<CreatedMcpClient, String> {
        let inferred_ttl = SessionTtl::infer_legacy_persisted(Utc::now(), expires_at);
        self.create_mcp_client_with_ttl(
            label,
            role,
            capabilities,
            allowed_namespaces,
            Some(inferred_ttl),
            expires_at,
        )
    }

    pub fn create_mcp_client_with_ttl(
        &self,
        label: impl Into<String>,
        role: SessionRole,
        capabilities: SessionCapabilities,
        allowed_namespaces: Vec<String>,
        ttl: Option<SessionTtl>,
        expires_at: Option<DateTime<Utc>>,
    ) -> Result<CreatedMcpClient, String> {
        let now = Utc::now();
        let effective_ttl = ttl.unwrap_or_else(|| SessionTtl::infer_legacy_persisted(now, expires_at));
        let effective_expires = match ttl {
            Some(t) => t.compute_expiry(now),
            None => expires_at,
        };
        let client_id = format!("mcp-{}", Uuid::new_v4().simple());
        let plaintext_token = generate_high_entropy_token()?;
        let token_sha256 = sha256_bytes(plaintext_token.as_bytes());
        let record = PersistedMcpClientRecord {
            client_id: client_id.clone(),
            label: label.into(),
            role,
            capabilities,
            allowed_namespaces: allowed_namespaces.clone(),
            ttl: effective_ttl,
            token_sha256_hex: hex_lower(&token_sha256),
            created_at: now,
            expires_at: effective_expires,
            revoked: false,
            revoked_at: None,
        };
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        guard.mcp_clients.insert(
            client_id.clone(),
            LiveMcpClient {
                record: record.clone(),
                token_sha256,
            },
        );
        self.persist_mcp_clients_locked(&guard)?;
        Ok(CreatedMcpClient {
            client_id,
            label: record.label,
            role,
            capabilities,
            allowed_namespaces,
            ttl: effective_ttl,
            plaintext_token,
        })
    }

    pub fn list_mcp_clients(&self) -> Vec<PersistedMcpClientRecord> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let mut list: Vec<_> = guard
            .mcp_clients
            .values()
            .map(|c| c.record.clone())
            .collect();
        list.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        list
    }

    pub fn update_mcp_client_metadata(
        &self,
        client_id: &str,
        label: Option<String>,
        ttl: Option<SessionTtl>,
    ) -> Result<(), String> {
        let validated_label = match label {
            Some(raw) => Some(validate_authorization_label(&raw)?),
            None => None,
        };
        let now = Utc::now();
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let client = guard
            .mcp_clients
            .get_mut(client_id)
            .ok_or_else(|| format!("MCP client '{client_id}' not found"))?;
        if let Some(next_label) = validated_label {
            client.record.label = next_label;
        }
        if let Some(next_ttl) = ttl {
            client.record.ttl = next_ttl;
            client.record.expires_at = next_ttl.compute_expiry(now);
        }
        self.persist_mcp_clients_locked(&guard)?;
        Ok(())
    }

    pub fn revoke_mcp_client(&self, client_id: &str) -> Result<bool, String> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let Some(client) = guard.mcp_clients.get_mut(client_id) else {
            return Ok(false);
        };
        client.record.revoked = true;
        client.record.revoked_at = Some(Utc::now());
        self.persist_mcp_clients_locked(&guard)?;
        Ok(true)
    }

    /// Authenticates an MCP Bearer token. NEVER accepts web/API session tokens!
    pub fn authenticate_mcp_token(
        &self,
        token: &str,
        now: DateTime<Utc>,
    ) -> Result<AuthenticatedMcpClient, AuthError> {
        if token.trim().is_empty() {
            return Err(AuthError::MissingToken);
        }
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let mut matched_id: Option<String> = None;
        for (id, client) in &guard.mcp_clients {
            if constant_time_token_matches(&client.token_sha256, token) {
                matched_id = Some(id.clone());
            }
        }
        let Some(id) = matched_id else {
            return Err(AuthError::InvalidOrExpiredToken);
        };
        let client = &guard.mcp_clients[&id];
        if client.record.revoked {
            return Err(AuthError::SessionRevoked);
        }
        if let Some(exp) = client.record.expires_at {
            if now >= exp {
                return Err(AuthError::InvalidOrExpiredToken);
            }
        }
        Ok(AuthenticatedMcpClient {
            client_id: client.record.client_id.clone(),
            label: client.record.label.clone(),
            role: client.record.role,
            capabilities: client.record.capabilities,
            allowed_namespaces: client.record.allowed_namespaces.clone(),
        })
    }

    // ---- FGAA <-> FGAA LAN Pairing & Trusted Peers (Section 7.2 / T27 / T28) ----

    pub fn create_pair_challenge(
        &self,
        accepting_pair_requests: bool,
        peer_device_id: impl Into<String>,
        peer_device_name: impl Into<String>,
        peer_platform: impl Into<String>,
        requested_role: SessionRole,
    ) -> Result<PendingPairChallenge, AuthError> {
        if !accepting_pair_requests {
            return Err(AuthError::PairRequestsDisabled);
        }
        let now = Utc::now();
        let challenge = PendingPairChallenge {
            challenge_id: format!("pair-{}", Uuid::new_v4().simple()),
            peer_device_id: peer_device_id.into(),
            peer_device_name: peer_device_name.into(),
            peer_platform: peer_platform.into(),
            requested_role,
            verify_code: generate_pair_verify_code()
                .map_err(|_| AuthError::InvalidOrExpiredToken)?,
            created_at: now,
            expires_at: now + ChronoDuration::minutes(3),
        };
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        guard
            .pending_pairs
            .retain(|_, c| c.expires_at > now);
        guard
            .pending_pairs
            .insert(challenge.challenge_id.clone(), challenge.clone());
        Ok(challenge)
    }

    pub fn approve_pair_challenge(
        &self,
        challenge_id: &str,
        verify_code: &str,
        granted_role: SessionRole,
        granted_caps: SessionCapabilities,
        peer_ip: Option<String>,
        peer_port: Option<u16>,
    ) -> Result<ApprovedPairResult, AuthError> {
        let now = Utc::now();
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let Some(challenge) = guard.pending_pairs.get(challenge_id).cloned() else {
            return Err(AuthError::PairChallengeNotFoundOrExpired);
        };
        if now >= challenge.expires_at {
            guard.pending_pairs.remove(challenge_id);
            return Err(AuthError::PairChallengeNotFoundOrExpired);
        }
        if !constant_time_eq_bytes(
            challenge.verify_code.as_bytes(),
            verify_code.trim().as_bytes(),
        ) {
            return Err(AuthError::PairVerifyCodeMismatch);
        }
        guard.pending_pairs.remove(challenge_id);

        let plaintext_peer_token =
            generate_high_entropy_token().map_err(|_| AuthError::InvalidOrExpiredToken)?;
        let token_sha256 = sha256_bytes(plaintext_peer_token.as_bytes());
        let record = TrustedPeerRecord {
            device_id: challenge.peer_device_id.clone(),
            device_name: challenge.peer_device_name,
            platform: challenge.peer_platform,
            role: granted_role,
            capabilities: granted_caps,
            token_sha256_hex: hex_lower(&token_sha256),
            last_known_ip: peer_ip,
            last_known_port: peer_port,
            paired_at: now,
            last_seen_at: Some(now),
            revoked: false,
        };
        guard.trusted_peers.insert(
            record.device_id.clone(),
            LivePeer {
                record: record.clone(),
                token_sha256,
            },
        );
        let _ = self.persist_peers_locked(&guard);
        Ok(ApprovedPairResult {
            peer: record,
            plaintext_peer_token,
        })
    }

    pub fn revoke_trusted_peer(&self, device_id: &str) -> Result<bool, String> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let Some(peer) = guard.trusted_peers.get_mut(device_id) else {
            return Ok(false);
        };
        peer.record.revoked = true;
        self.persist_peers_locked(&guard)?;
        Ok(true)
    }

    pub fn update_trusted_peer_endpoint(
        &self,
        device_id: &str,
        ip: String,
        port: u16,
    ) -> Result<bool, String> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let Some(peer) = guard.trusted_peers.get_mut(device_id) else {
            return Ok(false);
        };
        peer.record.last_known_ip = Some(ip);
        peer.record.last_known_port = Some(port);
        peer.record.last_seen_at = Some(Utc::now());
        self.persist_peers_locked(&guard)?;
        Ok(true)
    }

    pub fn update_trusted_peer_name(
        &self,
        device_id: &str,
        device_name: String,
    ) -> Result<(), String> {
        let validated = validate_authorization_label(&device_name)?;
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let peer = guard
            .trusted_peers
            .get_mut(device_id)
            .ok_or_else(|| format!("Trusted peer '{device_id}' not found"))?;
        peer.record.device_name = validated;
        self.persist_peers_locked(&guard)?;
        Ok(())
    }

    pub fn list_trusted_peers(&self) -> Vec<TrustedPeerRecord> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        guard
            .trusted_peers
            .values()
            .map(|p| p.record.clone())
            .collect()
    }

    fn persist_sessions_locked(&self, guard: &AuthStoreInner) -> Result<(), String> {
        self.paths.ensure_dirs()?;
        let persisted: Vec<PersistedSessionRecord> = guard
            .sessions
            .values()
            .filter(|s| s.summary.ttl.is_persisted())
            .map(|s| PersistedSessionRecord {
                session_id: s.summary.session_id.clone(),
                label: s.summary.label.clone(),
                role: s.summary.role,
                capabilities: s.summary.capabilities,
                ttl: s.summary.ttl,
                token_sha256_hex: hex_lower(&s.token_sha256),
                csrf_sha256_hex: hex_lower(&s.csrf_sha256),
                created_at: s.summary.created_at,
                expires_at: s.summary.expires_at,
                revoked: s.summary.revoked,
                revoked_at: s.summary.revoked_at,
                last_seen_at: s.summary.last_seen_at,
                bound_client_ip: s.summary.bound_client_ip.clone(),
                bound_network_fingerprint: s.summary.bound_network_fingerprint.clone(),
                bound_network_label: s.summary.bound_network_label.clone(),
            })
            .collect();
        let payload = serde_json::to_string_pretty(&persisted).map_err(|e| e.to_string())?;
        atomic_write(&self.paths.sessions_file, &payload)
    }

    fn persist_mcp_clients_locked(&self, guard: &AuthStoreInner) -> Result<(), String> {
        self.paths.ensure_dirs()?;
        let persisted: Vec<&PersistedMcpClientRecord> = guard
            .mcp_clients
            .values()
            .filter(|c| c.record.ttl.is_persisted())
            .map(|c| &c.record)
            .collect();
        let payload = serde_json::to_string_pretty(&persisted).map_err(|e| e.to_string())?;
        atomic_write(&self.paths.mcp_clients_file, &payload)
    }

    fn persist_peers_locked(&self, guard: &AuthStoreInner) -> Result<(), String> {
        self.paths.ensure_dirs()?;
        let persisted: Vec<&TrustedPeerRecord> =
            guard.trusted_peers.values().map(|p| &p.record).collect();
        let payload = serde_json::to_string_pretty(&persisted).map_err(|e| e.to_string())?;
        atomic_write(&self.paths.trusted_peers_file, &payload)
    }
}

// ============================================================================
// Host DNS-Rebinding Guard, Origin & CSRF Validation
// ============================================================================

/// Returns true if `ip` is loopback, RFC1918 private, CGNAT/Tailscale (`100.64.0.0/10`),
/// link-local, or IPv6 ULA (`fc00::/7`).
pub fn is_private_or_loopback_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_private_or_loopback_v4(v4),
        IpAddr::V6(v6) => is_private_or_loopback_v6(v6),
    }
}

fn is_private_or_loopback_v4(v4: Ipv4Addr) -> bool {
    let o = v4.octets();
    v4.is_loopback()
        || v4.is_private()
        || v4.is_link_local()
        // RFC 6598 CGNAT / Tailscale 100.64.0.0/10
        || (o[0] == 100 && (o[1] & 0b1100_0000) == 64)
}

fn is_private_or_loopback_v6(v6: Ipv6Addr) -> bool {
    let segs = v6.segments();
    v6.is_loopback()
        // Unique Local Address fc00::/7
        || (segs[0] & 0xfe00) == 0xfc00
        // Link-local fe80::/10
        || (segs[0] & 0xffc0) == 0xfe80
}

fn parse_host_and_port(raw_host: &str) -> Option<(String, Option<u16>)> {
    let trimmed = raw_host.trim();
    if trimmed.is_empty() || trimmed.contains('/') || trimmed.contains('@') || trimmed.contains(' ') {
        return None;
    }
    if let Some(rest) = trimmed.strip_prefix('[') {
        let close = rest.find(']')?;
        let host = rest[..close].to_string();
        let after = &rest[close + 1..];
        if after.is_empty() {
            return Some((host, None));
        }
        let port = after.strip_prefix(':')?.parse::<u16>().ok()?;
        return Some((host, Some(port)));
    }
    if let Some((h, p)) = trimmed.rsplit_once(':') {
        if !h.contains(':') {
            let port = p.parse::<u16>().ok()?;
            return Some((h.to_string(), Some(port)));
        }
    }
    Some((trimmed.to_string(), None))
}

/// Validates HTTP `Host` header against DNS-rebinding attacks (Section 3.4 / T24).
pub fn validate_host_header(
    host_header: Option<&str>,
    scope: BindScope,
    bound_port: u16,
    local_ips: &[IpAddr],
    allowed_private_hostnames: &[String],
) -> Result<(), AuthError> {
    let raw = host_header
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AuthError::InvalidHostHeader("Missing Host header".into()))?;

    let (host, port) = parse_host_and_port(raw)
        .ok_or_else(|| AuthError::InvalidHostHeader(format!("Malformed Host header: {raw}")))?;

    if let Some(p) = port {
        if p != bound_port {
            return Err(AuthError::InvalidHostHeader(format!(
                "Host port {p} does not match listener port {bound_port}"
            )));
        }
    }

    let lower = host.to_ascii_lowercase();
    if lower == "localhost" {
        return Ok(());
    }

    if let Ok(ip) = host.parse::<IpAddr>() {
        if ip.is_loopback() {
            return Ok(());
        }
        if scope == BindScope::Lan && is_private_or_loopback_ip(ip) {
            if local_ips.is_empty() || local_ips.contains(&ip) {
                return Ok(());
            }
        }
        return Err(AuthError::InvalidHostHeader(format!(
            "IP host '{host}' is not allowed under scope {scope:?}"
        )));
    }

    if allowed_private_hostnames
        .iter()
        .any(|allowed| allowed.trim().eq_ignore_ascii_case(&lower))
    {
        return Ok(());
    }

    Err(AuthError::InvalidHostHeader(format!(
        "Host '{host}' rejected by DNS-rebinding guard"
    )))
}

/// Validates `Origin` (when sent by browsers) and session-bound CSRF token on HTML form POSTs.
pub fn validate_origin_and_csrf(
    origin_header: Option<&str>,
    host_header: &str,
    expected_csrf_sha256: &[u8; 32],
    submitted_csrf: &str,
) -> Result<(), AuthError> {
    if let Some(origin) = origin_header {
        let parsed = url::Url::parse(origin)
            .map_err(|_| AuthError::InvalidOriginHeader(origin.to_string()))?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err(AuthError::InvalidOriginHeader(origin.to_string()));
        }
        let origin_host = parsed
            .host_str()
            .ok_or_else(|| AuthError::InvalidOriginHeader(origin.to_string()))?;
        let origin_authority = match parsed.port() {
            Some(p) => format!("{origin_host}:{p}"),
            None => origin_host.to_string(),
        };
        if !origin_authority.eq_ignore_ascii_case(host_header.trim()) {
            return Err(AuthError::InvalidOriginHeader(format!(
                "Origin '{origin_authority}' does not match Host '{host_header}'"
            )));
        }
    }
    if !constant_time_token_matches(expected_csrf_sha256, submitted_csrf) {
        return Err(AuthError::InvalidCsrfToken);
    }
    Ok(())
}

// ============================================================================
// Non-Blocking Multi-Dimensional Rate Limiter (T12 / T26)
// ============================================================================

#[derive(Debug, Clone, Copy)]
pub struct RateLimitConfig {
    pub unauth_per_minute: usize,
    pub read_per_minute: usize,
    pub write_per_minute: usize,
    pub max_concurrent_validations: usize,
    pub max_total_sse_streams: usize,
    pub max_sse_streams_per_session: usize,
}

impl Default for RateLimitConfig {
    fn default() -> Self {
        Self {
            unauth_per_minute: 30,
            read_per_minute: 120,
            write_per_minute: 20,
            max_concurrent_validations: 2,
            max_total_sse_streams: 8,
            max_sse_streams_per_session: 2,
        }
    }
}

struct SlidingBuckets {
    unauth_by_ip: HashMap<String, VecDeque<Instant>>,
    read_by_session: HashMap<String, VecDeque<Instant>>,
    write_by_session: HashMap<String, VecDeque<Instant>>,
    diagnostics_by_session: HashMap<String, Instant>,
    active_sse_total: usize,
    active_sse_by_session: HashMap<String, usize>,
    active_poll_by_session: HashMap<String, usize>,
}

/// Guard that decrements active long-poll counts when dropped (API-07).
pub struct PollConnectionGuard {
    limiter: Arc<RateLimiter>,
    session_id: String,
}

impl std::fmt::Debug for PollConnectionGuard {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PollConnectionGuard")
            .field("session_id", &self.session_id)
            .finish()
    }
}

impl Drop for PollConnectionGuard {
    fn drop(&mut self) {
        let mut guard = self.limiter.buckets.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(count) = guard.active_poll_by_session.get_mut(&self.session_id) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                guard.active_poll_by_session.remove(&self.session_id);
            }
        }
    }
}

/// Guard that decrements active SSE connection counts when dropped.
pub struct SseConnectionGuard {
    limiter: Arc<RateLimiter>,
    session_id: String,
}

impl std::fmt::Debug for SseConnectionGuard {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SseConnectionGuard")
            .field("session_id", &self.session_id)
            .finish()
    }
}

impl Drop for SseConnectionGuard {
    fn drop(&mut self) {
        let mut guard = self.limiter.buckets.lock().unwrap_or_else(|e| e.into_inner());
        guard.active_sse_total = guard.active_sse_total.saturating_sub(1);
        if let Some(count) = guard.active_sse_by_session.get_mut(&self.session_id) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                guard.active_sse_by_session.remove(&self.session_id);
            }
        }
    }
}

pub struct RateLimiter {
    config: RateLimitConfig,
    buckets: Mutex<SlidingBuckets>,
    validation_semaphore: Arc<Semaphore>,
}

impl RateLimiter {
    pub fn new(config: RateLimitConfig) -> Arc<Self> {
        Arc::new(Self {
            validation_semaphore: Arc::new(Semaphore::new(config.max_concurrent_validations)),
            config,
            buckets: Mutex::new(SlidingBuckets {
                unauth_by_ip: HashMap::new(),
                read_by_session: HashMap::new(),
                write_by_session: HashMap::new(),
                diagnostics_by_session: HashMap::new(),
                active_sse_total: 0,
                active_sse_by_session: HashMap::new(),
                active_poll_by_session: HashMap::new(),
            }),
        })
    }

    pub fn check_unauth(&self, client_ip: &str) -> Result<(), AuthError> {
        self.check_window(
            |b| &mut b.unauth_by_ip,
            client_ip,
            self.config.unauth_per_minute,
        )
    }

    pub fn check_read(&self, session_id: &str) -> Result<(), AuthError> {
        self.check_window(
            |b| &mut b.read_by_session,
            session_id,
            self.config.read_per_minute,
        )
    }

    pub fn check_write(&self, session_id: &str) -> Result<(), AuthError> {
        self.check_window(
            |b| &mut b.write_by_session,
            session_id,
            self.config.write_per_minute,
        )
    }

    /// API-02: Enforces 1 diagnostics snapshot request per 5 seconds per session.
    pub fn check_diagnostics(&self, session_id: &str) -> Result<(), AuthError> {
        let now = Instant::now();
        let min_interval = Duration::from_secs(5);
        let mut guard = self.buckets.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(&last) = guard.diagnostics_by_session.get(session_id) {
            let elapsed = now.duration_since(last);
            if elapsed < min_interval {
                let remaining = min_interval.saturating_sub(elapsed);
                let retry_after_secs = remaining.as_secs().saturating_add(u64::from(remaining.subsec_nanos() > 0)).max(1);
                return Err(AuthError::RateLimited { retry_after_secs });
            }
        }
        guard
            .diagnostics_by_session
            .insert(session_id.to_string(), now);
        Ok(())
    }

    /// API-07: Bounds concurrent `/events/poll` requests per session (max 4).
    pub fn try_acquire_poll(
        self: &Arc<Self>,
        session_id: &str,
    ) -> Result<PollConnectionGuard, AuthError> {
        const MAX_POLL_STREAMS_PER_SESSION: usize = 4;
        let mut guard = self.buckets.lock().unwrap_or_else(|e| e.into_inner());
        let per_session = guard
            .active_poll_by_session
            .get(session_id)
            .copied()
            .unwrap_or(0);
        if per_session >= MAX_POLL_STREAMS_PER_SESSION {
            return Err(AuthError::RateLimited {
                retry_after_secs: 5,
            });
        }
        *guard
            .active_poll_by_session
            .entry(session_id.to_string())
            .or_insert(0) += 1;
        Ok(PollConnectionGuard {
            limiter: Arc::clone(self),
            session_id: session_id.to_string(),
        })
    }

    pub fn try_acquire_sse(
        self: &Arc<Self>,
        session_id: &str,
    ) -> Result<SseConnectionGuard, AuthError> {
        let mut guard = self.buckets.lock().unwrap_or_else(|e| e.into_inner());
        let per_session = guard
            .active_sse_by_session
            .get(session_id)
            .copied()
            .unwrap_or(0);
        if guard.active_sse_total >= self.config.max_total_sse_streams
            || per_session >= self.config.max_sse_streams_per_session
        {
            return Err(AuthError::RateLimited {
                retry_after_secs: 5,
            });
        }
        guard.active_sse_total += 1;
        *guard
            .active_sse_by_session
            .entry(session_id.to_string())
            .or_insert(0) += 1;
        Ok(SseConnectionGuard {
            limiter: Arc::clone(self),
            session_id: session_id.to_string(),
        })
    }

    pub fn validation_semaphore(&self) -> Arc<Semaphore> {
        Arc::clone(&self.validation_semaphore)
    }

    fn check_window(
        &self,
        select: impl FnOnce(&mut SlidingBuckets) -> &mut HashMap<String, VecDeque<Instant>>,
        key: &str,
        limit: usize,
    ) -> Result<(), AuthError> {
        let now = Instant::now();
        let window = Duration::from_secs(60);
        let mut guard = self.buckets.lock().unwrap_or_else(|e| e.into_inner());
        let map = select(&mut guard);
        let deque = map.entry(key.to_string()).or_default();
        while let Some(&front) = deque.front() {
            if now.duration_since(front) >= window {
                deque.pop_front();
            } else {
                break;
            }
        }
        if deque.len() >= limit {
            let retry_after = deque
                .front()
                .map(|&oldest| window.saturating_sub(now.duration_since(oldest)).as_secs().max(1))
                .unwrap_or(1);
            return Err(AuthError::RateLimited {
                retry_after_secs: retry_after,
            });
        }
        deque.push_back(now);
        Ok(())
    }
}
