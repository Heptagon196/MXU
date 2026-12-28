//! PC -> Android (FGAA <-> FGAA) LAN HTTP/SSE client with 6-digit pairing, isolated peer
//! credential storage (`secrets.rs`), and `deviceId`-based IP-drift auto-reconnect
//! (Sections 7.2, 7.3, P4-7a/b1/c, T27, T28, T29).

use std::collections::HashMap;
use std::fs;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use chrono::{DateTime, Utc};
use futures_util::StreamExt;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use tokio::sync::watch;

use crate::fgaa_storage::atomic_write;

use super::auth::{SessionCapabilities, SessionRole};
use super::discovery::{find_peer_by_device_id, DiscoveredLanPeer, UDP_FALLBACK_PORT};
use super::secrets::{
    delete_peer_token, make_token_hint, read_peer_token, write_peer_token, ZeroizingToken,
};
use super::store::AgentConsolePaths;

/// Metadata for an outbound paired remote FGAA peer (stored strictly locally in
/// `data/fgaa/agent-console/remote-peers.json`; the plaintext `peerToken` lives ONLY in
/// `secrets.rs` Windows Credential Manager / `0o600` vault).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboundRemotePeerRecord {
    pub device_id: String,
    pub device_name: String,
    pub platform: String,
    pub ip: String,
    pub port: u16,
    pub granted_role: SessionRole,
    pub granted_capabilities: SessionCapabilities,
    pub token_hint: Option<String>,
    pub expected_profile_id: Option<String>,
    pub expected_region: Option<String>,
    #[serde(with = "super::rfc3339")]
    pub paired_at: DateTime<Utc>,
    #[serde(default, with = "super::rfc3339_opt")]
    pub last_connected_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairRequestInput {
    #[serde(alias = "peerDeviceId")]
    pub peer_id: String,
    #[serde(alias = "peerDeviceName")]
    pub peer_name: String,
    #[serde(alias = "peerPlatform")]
    pub platform: String,
    pub requested_role: SessionRole,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairRequestOutcome {
    pub challenge_id: String,
    pub verify_code: String,
    pub expires_at: String,
    #[serde(default = "default_pair_pending_status")]
    pub status: String,
}

fn default_pair_pending_status() -> String {
    "pending".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairPollOutcome {
    #[serde(default)]
    pub challenge_id: Option<String>,
    #[serde(default)]
    pub approved: bool,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub peer_token: Option<String>,
    #[serde(default)]
    pub granted_role: Option<SessionRole>,
    #[serde(default)]
    pub granted_capabilities: Option<SessionCapabilities>,
    #[serde(default)]
    pub device_id: Option<String>,
    #[serde(default)]
    pub device_name: Option<String>,
    #[serde(default)]
    pub platform: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerSseEvent {
    pub id: Option<String>,
    pub event: Option<String>,
    pub data: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PeerEndpoint {
    pub ip: String,
    pub port: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemotePeerHttpResponse {
    pub status: u16,
    pub body: serde_json::Value,
    pub endpoint_ip: String,
    pub endpoint_port: u16,
    pub rediscovered_via_ip_drift: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PeerClientError {
    PeerNotFound(String),
    MissingToken(String),
    RevokedOrUnauthorized { status: u16, detail: String },
    ProfileScopeMismatch {
        expected_profile: String,
        expected_region: String,
        actual_profile: Option<String>,
        actual_region: Option<String>,
    },
    Transport(String),
    RemoteHttp { status: u16, body: String },
    Storage(String),
}

impl std::fmt::Display for PeerClientError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PeerClientError::PeerNotFound(id) => write!(f, "REMOTE_PEER_NOT_FOUND: {id}"),
            PeerClientError::MissingToken(id) => write!(f, "REMOTE_PEER_TOKEN_MISSING: {id}"),
            PeerClientError::RevokedOrUnauthorized { status, detail } => {
                write!(f, "REMOTE_PEER_REVOKED_OR_UNAUTHORIZED ({status}): {detail}")
            }
            PeerClientError::ProfileScopeMismatch {
                expected_profile,
                expected_region,
                actual_profile,
                actual_region,
            } => write!(
                f,
                "REMOTE_PEER_PROFILE_MISMATCH: expected ({expected_profile}, {expected_region}), actual ({actual_profile:?}, {actual_region:?})"
            ),
            PeerClientError::Transport(e) => write!(f, "REMOTE_PEER_TRANSPORT_ERROR: {e}"),
            PeerClientError::RemoteHttp { status, body } => {
                write!(f, "REMOTE_PEER_HTTP_ERROR ({status}): {body}")
            }
            PeerClientError::Storage(e) => write!(f, "REMOTE_PEER_STORAGE_ERROR: {e}"),
        }
    }
}

impl std::error::Error for PeerClientError {}

/// Pluggable resolver for locating a peer's new LAN IP/port by immutable `deviceId` (IP-drift).
pub type DeviceEndpointResolver = Arc<
    dyn Fn(String) -> Pin<Box<dyn Future<Output = Option<DiscoveredLanPeer>> + Send>>
        + Send
        + Sync,
>;

fn default_device_resolver(udp_port: u16, timeout: Duration) -> DeviceEndpointResolver {
    Arc::new(move |device_id: String| {
        Box::pin(async move { find_peer_by_device_id(&device_id, timeout, udp_port).await })
    })
}

/// Manages outbound paired FGAA LAN peers, isolated vault tokens, HTTP proxy calls,
/// and `deviceId`-driven IP-drift automatic reconnect.
pub struct AgentPeerClient {
    paths: AgentConsolePaths,
    remote_peers_file: PathBuf,
    peers: RwLock<HashMap<String, OutboundRemotePeerRecord>>,
    http: reqwest::Client,
    resolver: DeviceEndpointResolver,
}

impl AgentPeerClient {
    pub fn load_or_new(paths: AgentConsolePaths) -> Result<Self, String> {
        Self::load_or_new_with_resolver(
            paths,
            default_device_resolver(UDP_FALLBACK_PORT, Duration::from_millis(1200)),
        )
    }

    pub fn load_or_new_with_resolver(
        paths: AgentConsolePaths,
        resolver: DeviceEndpointResolver,
    ) -> Result<Self, String> {
        let remote_peers_file = paths.console_dir.join("remote-peers.json");
        let mut peers = HashMap::new();
        if remote_peers_file.exists() {
            if let Ok(raw) = fs::read_to_string(&remote_peers_file) {
                if let Ok(list) = serde_json::from_str::<Vec<OutboundRemotePeerRecord>>(&raw) {
                    for rec in list {
                        peers.insert(rec.device_id.clone(), rec);
                    }
                }
            }
        }
        let http = reqwest::Client::builder()
            .no_proxy()
            .connect_timeout(Duration::from_secs(4))
            .timeout(Duration::from_secs(15))
            .build()
            .map_err(|e| format!("Failed to build peer HTTP client: {e}"))?;

        Ok(Self {
            paths,
            remote_peers_file,
            peers: RwLock::new(peers),
            http,
            resolver,
        })
    }

    pub fn list_remote_peers(&self) -> Vec<OutboundRemotePeerRecord> {
        let guard = self.peers.read().unwrap_or_else(|e| e.into_inner());
        let mut list: Vec<_> = guard.values().cloned().collect();
        list.sort_by(|a, b| b.paired_at.cmp(&a.paired_at));
        list
    }

    pub fn get_remote_peer(&self, device_id: &str) -> Option<OutboundRemotePeerRecord> {
        let guard = self.peers.read().unwrap_or_else(|e| e.into_inner());
        guard.get(device_id).cloned()
    }

    /// Saves a paired remote device's metadata locally and writes its `peerToken` strictly into
    /// `secrets.rs` (Windows Credential Manager / `0o600` vault) — zero plaintext token in JSON!
    #[allow(clippy::too_many_arguments)]
    pub fn save_paired_remote_peer(
        &self,
        device_id: impl Into<String>,
        device_name: impl Into<String>,
        platform: impl Into<String>,
        ip: impl Into<String>,
        port: u16,
        granted_role: SessionRole,
        granted_capabilities: SessionCapabilities,
        plaintext_peer_token: &str,
        expected_profile_id: Option<String>,
        expected_region: Option<String>,
    ) -> Result<OutboundRemotePeerRecord, PeerClientError> {
        let device_id = device_id.into();
        write_peer_token(&self.paths.storage_root, &device_id, plaintext_peer_token)
            .map_err(PeerClientError::Storage)?;
        let now = Utc::now();
        let record = OutboundRemotePeerRecord {
            device_id: device_id.clone(),
            device_name: device_name.into(),
            platform: platform.into(),
            ip: ip.into(),
            port,
            granted_role,
            granted_capabilities,
            token_hint: make_token_hint(plaintext_peer_token),
            expected_profile_id,
            expected_region,
            paired_at: now,
            last_connected_at: Some(now),
        };
        let mut guard = self.peers.write().unwrap_or_else(|e| e.into_inner());
        guard.insert(device_id, record.clone());
        self.persist_locked(&guard).map_err(PeerClientError::Storage)?;
        Ok(record)
    }

    /// Removes a remote peer and deletes its token from the OS/host credential vault.
    pub fn remove_remote_peer(&self, device_id: &str) -> Result<bool, PeerClientError> {
        let _ = delete_peer_token(&self.paths.storage_root, device_id);
        let mut guard = self.peers.write().unwrap_or_else(|e| e.into_inner());
        let removed = guard.remove(device_id).is_some();
        self.persist_locked(&guard).map_err(PeerClientError::Storage)?;
        Ok(removed)
    }

    /// Updates a paired remote peer's IP/port (e.g. after IP-drift rediscovery, T28).
    pub fn update_remote_peer_endpoint(
        &self,
        device_id: &str,
        new_ip: String,
        new_port: u16,
    ) -> Result<OutboundRemotePeerRecord, PeerClientError> {
        let mut guard = self.peers.write().unwrap_or_else(|e| e.into_inner());
        let peer = guard
            .get_mut(device_id)
            .ok_or_else(|| PeerClientError::PeerNotFound(device_id.to_string()))?;
        peer.ip = new_ip;
        peer.port = new_port;
        peer.last_connected_at = Some(Utc::now());
        let cloned = peer.clone();
        self.persist_locked(&guard).map_err(PeerClientError::Storage)?;
        Ok(cloned)
    }

    /// Step 1 of 1-click pairing: sends `POST /agent/peer/pair-request` to a discovered LAN peer.
    pub async fn request_pair(
        &self,
        ip: &str,
        port: u16,
        input: &PairRequestInput,
    ) -> Result<PairRequestOutcome, PeerClientError> {
        let url = format!("http://{}:{}/agent/peer/pair-request", format_host_for_url(ip), port);
        let resp = self
            .http
            .post(&url)
            .json(input)
            .send()
            .await
            .map_err(|e| PeerClientError::Transport(e.to_string()))?;
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        if !(200..300).contains(&status) {
            return Err(PeerClientError::RemoteHttp { status, body: text });
        }
        serde_json::from_str::<PairRequestOutcome>(&text)
            .map_err(|e| PeerClientError::Transport(format!("Invalid pair-request response: {e}")))
    }

    /// Step 2 of 1-click pairing: polls `GET /agent/peer/pair-status/{challengeId}` until the
    /// remote Android user confirms the 6-digit code and returns a one-time `peerToken`.
    pub async fn poll_pair_status(
        &self,
        ip: &str,
        port: u16,
        challenge_id: &str,
    ) -> Result<PairPollOutcome, PeerClientError> {
        let url = format!(
            "http://{}:{}/agent/peer/pair-status/{}",
            format_host_for_url(ip),
            port,
            urlencoding::encode(challenge_id)
        );
        let resp = self
            .http
            .get(&url)
            .send()
            .await
            .map_err(|e| PeerClientError::Transport(e.to_string()))?;
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        if !(200..300).contains(&status) {
            return Err(PeerClientError::RemoteHttp { status, body: text });
        }
        serde_json::from_str::<PairPollOutcome>(&text)
            .map_err(|e| PeerClientError::Transport(format!("Invalid pair-status response: {e}")))
    }

    /// Issues an authenticated Bearer JSON request to a paired peer with automatic `deviceId`
    /// IP-drift rediscovery and one seamless retry on transport failure (T28).
    /// Immediately surfaces `RevokedOrUnauthorized` on 401/403 without masking revocation.
    pub async fn request_json(
        &self,
        device_id: &str,
        method: Method,
        api_path: &str,
        json_body: Option<&serde_json::Value>,
        extra_headers: Option<&[(&str, &str)]>,
    ) -> Result<RemotePeerHttpResponse, PeerClientError> {
        let peer = self
            .get_remote_peer(device_id)
            .ok_or_else(|| PeerClientError::PeerNotFound(device_id.to_string()))?;
        let token_raw = read_peer_token(&self.paths.storage_root, device_id)
            .map_err(PeerClientError::Storage)?
            .ok_or_else(|| PeerClientError::MissingToken(device_id.to_string()))?;
        let token = ZeroizingToken::new(token_raw);

        let normalized_path = if api_path.starts_with('/') {
            api_path.to_string()
        } else {
            format!("/{api_path}")
        };

        let first_attempt = self
            .send_once(
                &peer.ip,
                peer.port,
                method.clone(),
                &normalized_path,
                token.as_str(),
                json_body,
                extra_headers,
            )
            .await;

        match first_attempt {
            Ok((status, body)) => {
                let _ = self.touch_connected(device_id);
                Ok(RemotePeerHttpResponse {
                    status,
                    body,
                    endpoint_ip: peer.ip,
                    endpoint_port: peer.port,
                    rediscovered_via_ip_drift: false,
                })
            }
            Err(PeerClientError::Transport(first_err)) => {
                // Attempt IP-drift auto-discovery by immutable deviceId (T28).
                let Some(discovered) = (self.resolver)(device_id.to_string()).await else {
                    return Err(PeerClientError::Transport(first_err));
                };
                if discovered.ip == peer.ip && discovered.port == peer.port {
                    return Err(PeerClientError::Transport(first_err));
                }
                let updated = self.update_remote_peer_endpoint(
                    device_id,
                    discovered.ip.clone(),
                    discovered.port,
                )?;
                let (status, body) = self
                    .send_once(
                        &updated.ip,
                        updated.port,
                        method,
                        &normalized_path,
                        token.as_str(),
                        json_body,
                        extra_headers,
                    )
                    .await?;
                Ok(RemotePeerHttpResponse {
                    status,
                    body,
                    endpoint_ip: updated.ip,
                    endpoint_port: updated.port,
                    rediscovered_via_ip_drift: true,
                })
            }
            Err(other) => Err(other),
        }
    }

    pub async fn fetch_status(&self, device_id: &str) -> Result<RemotePeerHttpResponse, PeerClientError> {
        self.request_json(device_id, Method::GET, "/agent/api/v1/status", None, None)
            .await
    }

    pub async fn fetch_incidents(
        &self,
        device_id: &str,
        profile_id: Option<&str>,
        region: Option<&str>,
        offset: usize,
        limit: usize,
    ) -> Result<RemotePeerHttpResponse, PeerClientError> {
        let mut qs = format!("offset={offset}&limit={limit}");
        if let Some(p) = profile_id {
            qs.push_str(&format!("&profileId={}", urlencoding::encode(p)));
        }
        if let Some(r) = region {
            qs.push_str(&format!("&region={}", urlencoding::encode(r)));
        }
        self.request_json(
            device_id,
            Method::GET,
            &format!("/agent/api/v1/incidents?{qs}"),
            None,
            None,
        )
        .await
    }

    /// Enforces `(profileId, region)` account alignment before pushing any remote write/patch (T29).
    pub async fn verify_remote_profile_alignment(
        &self,
        device_id: &str,
        expected_profile_id: &str,
        expected_region: &str,
    ) -> Result<RemotePeerHttpResponse, PeerClientError> {
        let resp = self.fetch_status(device_id).await?;
        let actual_profile = extract_snapshot_str(&resp.body, "profileId");
        let actual_region = extract_snapshot_str(&resp.body, "region");
        let profile_ok = actual_profile
            .as_deref()
            .is_some_and(|p| p.eq_ignore_ascii_case(expected_profile_id));
        let region_ok = actual_region
            .as_deref()
            .is_some_and(|r| r.eq_ignore_ascii_case(expected_region));
        if !profile_ok || !region_ok {
            return Err(PeerClientError::ProfileScopeMismatch {
                expected_profile: expected_profile_id.to_string(),
                expected_region: expected_region.to_string(),
                actual_profile,
                actual_region,
            });
        }
        Ok(resp)
    }

    /// Subscribes to `/agent/api/v1/events` SSE stream with `Last-Event-ID` support and automatic
    /// IP-drift endpoint rediscovery on disconnect (stops immediately on 401/403 or shutdown).
    pub async fn stream_sse_with_reconnect<F>(
        &self,
        device_id: &str,
        initial_last_event_id: Option<String>,
        mut shutdown_rx: watch::Receiver<bool>,
        mut on_event: F,
    ) -> Result<(), PeerClientError>
    where
        F: FnMut(PeerSseEvent),
    {
        let mut last_event_id = initial_last_event_id;
        let sse_client = reqwest::Client::builder()
            .no_proxy()
            .connect_timeout(Duration::from_secs(4))
            .build()
            .map_err(|e| PeerClientError::Transport(e.to_string()))?;

        loop {
            if *shutdown_rx.borrow() {
                return Ok(());
            }
            let peer = self
                .get_remote_peer(device_id)
                .ok_or_else(|| PeerClientError::PeerNotFound(device_id.to_string()))?;
            let token_raw = read_peer_token(&self.paths.storage_root, device_id)
                .map_err(PeerClientError::Storage)?
                .ok_or_else(|| PeerClientError::MissingToken(device_id.to_string()))?;
            let token = ZeroizingToken::new(token_raw);

            let url = format!(
                "http://{}:{}/agent/api/v1/events",
                format_host_for_url(&peer.ip),
                peer.port
            );
            let mut req = sse_client
                .get(&url)
                .header(reqwest::header::AUTHORIZATION, format!("Bearer {}", token.as_str()))
                .header(reqwest::header::ACCEPT, "text/event-stream");
            if let Some(ref id) = last_event_id {
                req = req.header("Last-Event-ID", id);
            }

            let resp = match req.send().await {
                Ok(r) => r,
                Err(_) => {
                    // Try IP-drift discovery before backing off.
                    if let Some(discovered) = (self.resolver)(device_id.to_string()).await {
                        let _ = self.update_remote_peer_endpoint(
                            device_id,
                            discovered.ip,
                            discovered.port,
                        );
                    }
                    tokio::select! {
                        _ = shutdown_rx.changed() => return Ok(()),
                        _ = tokio::time::sleep(Duration::from_millis(500)) => continue,
                    }
                }
            };

            let status = resp.status().as_u16();
            if status == 401 || status == 403 {
                let body = resp.text().await.unwrap_or_default();
                return Err(PeerClientError::RevokedOrUnauthorized {
                    status,
                    detail: body,
                });
            }
            if !(200..300).contains(&status) {
                tokio::select! {
                    _ = shutdown_rx.changed() => return Ok(()),
                    _ = tokio::time::sleep(Duration::from_secs(1)) => continue,
                }
            }

            let _ = self.touch_connected(device_id);
            let mut stream = resp.bytes_stream();
            let mut line_buf = String::new();
            let mut cur_id: Option<String> = None;
            let mut cur_event: Option<String> = None;
            let mut cur_data: Vec<String> = Vec::new();

            loop {
                tokio::select! {
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() {
                            return Ok(());
                        }
                    }
                    chunk = stream.next() => {
                        match chunk {
                            Some(Ok(bytes)) => {
                                line_buf.push_str(&String::from_utf8_lossy(&bytes));
                                while let Some(idx) = line_buf.find('\n') {
                                    let line = line_buf[..idx].trim_end_matches('\r').to_string();
                                    line_buf.drain(..=idx);
                                    if line.is_empty() {
                                        if !cur_data.is_empty() {
                                            if let Some(ref id) = cur_id {
                                                last_event_id = Some(id.clone());
                                            }
                                            on_event(PeerSseEvent {
                                                id: cur_id.take(),
                                                event: cur_event.take(),
                                                data: cur_data.join("\n"),
                                            });
                                            cur_data.clear();
                                        }
                                    } else if line.starts_with(':') {
                                        // SSE heartbeat comment
                                    } else if let Some(v) = line.strip_prefix("id:") {
                                        cur_id = Some(v.trim().to_string());
                                    } else if let Some(v) = line.strip_prefix("event:") {
                                        cur_event = Some(v.trim().to_string());
                                    } else if let Some(v) = line.strip_prefix("data:") {
                                        cur_data.push(v.trim_start().to_string());
                                    }
                                }
                            }
                            Some(Err(_)) | None => {
                                // Stream closed; loop around and rediscover if IP drifted.
                                break;
                            }
                        }
                    }
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn send_once(
        &self,
        ip: &str,
        port: u16,
        method: Method,
        path: &str,
        bearer_token: &str,
        json_body: Option<&serde_json::Value>,
        extra_headers: Option<&[(&str, &str)]>,
    ) -> Result<(u16, serde_json::Value), PeerClientError> {
        let url = format!("http://{}:{}{}", format_host_for_url(ip), port, path);
        let mut req = self
            .http
            .request(method, &url)
            .header(reqwest::header::AUTHORIZATION, format!("Bearer {bearer_token}"))
            .header(reqwest::header::ACCEPT, "application/json");
        if let Some(headers) = extra_headers {
            for &(k, v) in headers {
                req = req.header(k, v);
            }
        }
        if let Some(body) = json_body {
            req = req.json(body);
        }
        let resp = req
            .send()
            .await
            .map_err(|e| PeerClientError::Transport(e.to_string()))?;
        let status = resp.status().as_u16();
        let raw = resp.text().await.unwrap_or_default();
        if status == 401 || status == 403 {
            return Err(PeerClientError::RevokedOrUnauthorized {
                status,
                detail: raw,
            });
        }
        let parsed = serde_json::from_str::<serde_json::Value>(&raw)
            .unwrap_or_else(|_| serde_json::json!({ "raw": raw }));
        Ok((status, parsed))
    }

    fn touch_connected(&self, device_id: &str) -> Result<(), String> {
        let mut guard = self.peers.write().unwrap_or_else(|e| e.into_inner());
        if let Some(peer) = guard.get_mut(device_id) {
            peer.last_connected_at = Some(Utc::now());
            self.persist_locked(&guard)?;
        }
        Ok(())
    }

    fn persist_locked(&self, guard: &HashMap<String, OutboundRemotePeerRecord>) -> Result<(), String> {
        self.paths.ensure_dirs()?;
        let list: Vec<&OutboundRemotePeerRecord> = guard.values().collect();
        let payload = serde_json::to_string_pretty(&list).map_err(|e| e.to_string())?;
        atomic_write(&self.remote_peers_file, &payload)
    }
}

fn format_host_for_url(ip: &str) -> String {
    if ip.contains(':') && !ip.starts_with('[') {
        format!("[{ip}]")
    } else {
        ip.to_string()
    }
}

fn extract_snapshot_str(body: &serde_json::Value, key: &str) -> Option<String> {
    if let Some(v) = body.get(key).and_then(|v| v.as_str()) {
        return Some(v.to_string());
    }
    if let Some(v) = body
        .get("snapshot")
        .and_then(|s| s.get(key))
        .and_then(|v| v.as_str())
    {
        return Some(v.to_string());
    }
    if let Some(arr) = body.get("instances").and_then(|v| v.as_array()) {
        for item in arr {
            if let Some(v) = item.get(key).and_then(|v| v.as_str()) {
                return Some(v.to_string());
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        extract::State,
        http::{HeaderMap, StatusCode},
        routing::{get, post},
        Json, Router,
    };
    use std::sync::atomic::{AtomicBool, Ordering};
    use tempfile::TempDir;

    #[derive(Clone)]
    struct MockPeerState {
        expected_token: String,
        revoked: Arc<AtomicBool>,
        profile_id: String,
        region: String,
    }

    async fn mock_status(
        State(state): State<MockPeerState>,
        headers: HeaderMap,
    ) -> (StatusCode, Json<serde_json::Value>) {
        if state.revoked.load(Ordering::SeqCst) {
            return (
                StatusCode::UNAUTHORIZED,
                Json(serde_json::json!({ "error": "revoked" })),
            );
        }
        let auth = headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if auth != format!("Bearer {}", state.expected_token) {
            return (
                StatusCode::UNAUTHORIZED,
                Json(serde_json::json!({ "error": "unauthorized" })),
            );
        }
        (
            StatusCode::OK,
            Json(serde_json::json!({
                "ok": true,
                "snapshot": {
                    "profileId": state.profile_id,
                    "region": state.region,
                    "status": "running"
                }
            })),
        )
    }

    async fn mock_pair_request() -> Json<serde_json::Value> {
        Json(serde_json::json!({
            "challengeId": "pair-123",
            "verifyCode": "482-917",
            "expiresAt": "2030-01-01T00:00:00Z",
            "status": "pending"
        }))
    }

    async fn mock_pair_status() -> Json<serde_json::Value> {
        Json(serde_json::json!({
            "challengeId": "pair-123",
            "approved": true,
            "peerToken": "secret-peer-tok-xyz1234567890"
        }))
    }

    #[tokio::test]
    async fn t27_t28_t29_pairing_vault_ip_drift_reconnect_and_profile_guard() {
        let dir = TempDir::new().unwrap();
        let paths = AgentConsolePaths::from_storage_root(dir.path());

        let revoked = Arc::new(AtomicBool::new(false));
        let mock_state = MockPeerState {
            expected_token: "secret-peer-tok-xyz1234567890".into(),
            revoked: Arc::clone(&revoked),
            profile_id: "acct-cn-main".into(),
            region: "CN".into(),
        };
        let app = Router::new()
            .route("/agent/peer/pair-request", post(mock_pair_request))
            .route("/agent/peer/pair-status/:id", get(mock_pair_status))
            .route("/agent/api/v1/status", get(mock_status))
            .with_state(mock_state);

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let live_port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        // Resolver simulates IP-drift rediscovery returning the live mock port for `fgaa-dev-redmi`.
        let resolver: DeviceEndpointResolver = Arc::new(move |device_id: String| {
            Box::pin(async move {
                if device_id == "fgaa-dev-redmi" {
                    Some(DiscoveredLanPeer {
                        device_id,
                        device_name: "REDMI K80".into(),
                        platform: "android".into(),
                        ip: "127.0.0.1".into(),
                        port: live_port,
                        protocol_version: 1,
                        accepting_pair_requests: false,
                        transport: "udp_probe".into(),
                        discovered_at: Utc::now(),
                    })
                } else {
                    None
                }
            })
        });

        let client = AgentPeerClient::load_or_new_with_resolver(paths.clone(), resolver).unwrap();

        // 1. T27: Pair request + poll + save into secret vault (zero plaintext in remote-peers.json!).
        let req = client
            .request_pair(
                "127.0.0.1",
                live_port,
                &PairRequestInput {
                    peer_id: "pc-01".into(),
                    peer_name: "Desktop PC".into(),
                    platform: "windows".into(),
                    requested_role: SessionRole::Tuner,
                },
            )
            .await
            .unwrap();
        assert_eq!(req.verify_code, "482-917");

        let polled = client
            .poll_pair_status("127.0.0.1", live_port, &req.challenge_id)
            .await
            .unwrap();
        assert!(polled.approved);
        let peer_token = polled.peer_token.unwrap();

        // Save peer initially pointing at a DEAD/old port to simulate DHCP IP/port drift!
        let dead_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let dead_port = dead_listener.local_addr().unwrap().port();
        drop(dead_listener);

        client
            .save_paired_remote_peer(
                "fgaa-dev-redmi",
                "REDMI K80",
                "android",
                "127.0.0.1",
                dead_port,
                SessionRole::Tuner,
                SessionCapabilities::default(),
                &peer_token,
                Some("acct-cn-main".into()),
                Some("CN".into()),
            )
            .unwrap();

        // Confirm zero plaintext token in remote-peers.json!
        let meta_raw = fs::read_to_string(paths.console_dir.join("remote-peers.json")).unwrap();
        assert!(!meta_raw.contains(&peer_token));

        // 2. T28: Calling fetch_status against dead_port auto-discovers live_port by deviceId!
        let status = client.fetch_status("fgaa-dev-redmi").await.unwrap();
        assert_eq!(status.status, 200);
        assert!(status.rediscovered_via_ip_drift);
        assert_eq!(status.endpoint_port, live_port);
        assert_eq!(
            client.get_remote_peer("fgaa-dev-redmi").unwrap().port,
            live_port
        );

        // 3. T29: Profile/region alignment passes for matching scope and blocks mismatched scope!
        assert!(client
            .verify_remote_profile_alignment("fgaa-dev-redmi", "acct-cn-main", "CN")
            .await
            .is_ok());
        assert!(matches!(
            client
                .verify_remote_profile_alignment("fgaa-dev-redmi", "acct-jp-alt", "JP")
                .await,
            Err(PeerClientError::ProfileScopeMismatch { .. })
        ));

        // 4. T28: When Android kicks/revokes PC, client immediately fails with RevokedOrUnauthorized.
        revoked.store(true, Ordering::SeqCst);
        assert!(matches!(
            client.fetch_status("fgaa-dev-redmi").await,
            Err(PeerClientError::RevokedOrUnauthorized { status: 401, .. })
        ));
    }
}
