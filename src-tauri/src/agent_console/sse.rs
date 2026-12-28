//! P4-7c Server-Sent Events (SSE) stream (`GET /api/v1/events`).
//!
//! Guarantees (Section 6.3 / T21 / T23):
//! - Sends initial `snapshot` frame immediately on connect.
//! - Supports `Last-Event-ID` bounded replay via `RunSnapshotStore::replay_since`.
//! - Automatically emits `resync_required` with full snapshot on replay gap or broadcast lag.
//! - Enforces SSE connection limits via `SseConnectionGuard` (auto-released on drop).
//! - Immediately closes stream when the session is revoked (`subscribe_revocations`) or expires!
//! - Pure `axum::response::sse` + `futures_util::stream::unfold` (ZERO new crates).

use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;

use axum::response::sse::{Event, KeepAlive, Sse};
use chrono::Utc;
use futures_util::stream::{self, Stream};
use tokio::sync::broadcast;

use super::auth::{AuthenticatedSession, SseConnectionGuard};
use super::snapshot::{SanitizedEvent, SseReplayResult};
use super::AgentConsoleRuntime;

const MAX_CONSECUTIVE_LAGS: u8 = 3;

struct SseStreamState {
    runtime: Arc<AgentConsoleRuntime>,
    session_id: String,
    token: String,
    instance_id: String,
    _guard: SseConnectionGuard,
    event_rx: broadcast::Receiver<SanitizedEvent>,
    revoke_rx: broadcast::Receiver<String>,
    pending: std::collections::VecDeque<Event>,
    consecutive_lags: u8,
}

/// Builds an isolated SSE stream bound to an authenticated session and instance.
pub fn build_sse_stream(
    runtime: Arc<AgentConsoleRuntime>,
    session: AuthenticatedSession,
    token: String,
    instance_id: String,
    last_event_id: Option<u64>,
    sse_guard: SseConnectionGuard,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let event_rx = runtime.snapshots.subscribe();
    let revoke_rx = runtime.subscribe_revocations();

    let mut pending = std::collections::VecDeque::new();

    // 1. Initial authoritative snapshot frame.
    let initial_snap = runtime
        .snapshots
        .get_snapshot(&instance_id, Some(&runtime.arbiter));
    if let Ok(json) = serde_json::to_string(&initial_snap) {
        pending.push_back(Event::default().event("snapshot").data(json));
    }

    // 2. Bounded `Last-Event-ID` replay or gap -> `resync_required`.
    if let Some(last_id) = last_event_id {
        match runtime.snapshots.replay_since(last_id) {
            SseReplayResult::Events(events) => {
                for ev in events {
                    if ev.instance_id == instance_id {
                        if let Ok(json) = serde_json::to_string(&ev) {
                            pending.push_back(
                                Event::default()
                                    .id(ev.event_id.to_string())
                                    .event("task_event")
                                    .data(json),
                            );
                        }
                    }
                }
            }
            SseReplayResult::ResyncRequired {
                oldest_available_id,
                latest_id,
            } => {
                let payload = serde_json::json!({
                    "reason": "replay_gap",
                    "requestedLastEventId": last_id,
                    "oldestAvailableId": oldest_available_id,
                    "latestId": latest_id,
                    "snapshot": initial_snap,
                });
                if let Ok(json) = serde_json::to_string(&payload) {
                    pending.push_back(Event::default().event("resync_required").data(json));
                }
            }
        }
    }

    let state = SseStreamState {
        runtime,
        session_id: session.session_id,
        token,
        instance_id,
        _guard: sse_guard,
        event_rx,
        revoke_rx,
        pending,
        consecutive_lags: 0,
    };

    let stream = stream::unfold(state, |mut st| async move {
        if let Some(ev) = st.pending.pop_front() {
            return Some((Ok(ev), st));
        }

        loop {
            // Re-verify session is still valid & not expired before emitting next live event.
            let still_valid = if st.token.is_empty() {
                st.runtime
                    .auth
                    .is_session_active(&st.session_id, Utc::now())
                    .is_some()
            } else {
                st.runtime
                    .auth
                    .authenticate_web_or_peer_token(&st.token, Utc::now())
                    .is_ok()
            };
            if !still_valid {
                return None;
            }

            let expiry_tick = tokio::time::sleep(Duration::from_secs(5));
            tokio::pin!(expiry_tick);

            tokio::select! {
                revoked = st.revoke_rx.recv() => {
                    match revoked {
                        Ok(revoked_id) if revoked_id == "*" || revoked_id == st.session_id => {
                            return None;
                        }
                        Ok(_) => continue,
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            // Re-check auth immediately on missed revocation notifications.
                            if st.runtime.auth.authenticate_web_or_peer_token(&st.token, Utc::now()).is_err() {
                                return None;
                            }
                        }
                        Err(broadcast::error::RecvError::Closed) => {
                            return None;
                        }
                    }
                }
                ev = st.event_rx.recv() => {
                    match ev {
                        Ok(task_event) => {
                            st.consecutive_lags = 0;
                            if task_event.instance_id != st.instance_id {
                                continue;
                            }
                            if let Ok(json) = serde_json::to_string(&task_event) {
                                let sse_ev = Event::default()
                                    .id(task_event.event_id.to_string())
                                    .event("task_event")
                                    .data(json);
                                return Some((Ok(sse_ev), st));
                            }
                        }
                        Err(broadcast::error::RecvError::Lagged(skipped)) => {
                            st.consecutive_lags += 1;
                            if st.consecutive_lags >= MAX_CONSECUTIVE_LAGS {
                                // Drop persistently slow client cleanly.
                                return None;
                            }
                            let snap = st.runtime.snapshots.get_snapshot(&st.instance_id, Some(&st.runtime.arbiter));
                            let payload = serde_json::json!({
                                "reason": "slow_consumer_lag",
                                "skippedEvents": skipped,
                                "snapshot": snap,
                            });
                            if let Ok(json) = serde_json::to_string(&payload) {
                                return Some((Ok(Event::default().event("resync_required").data(json)), st));
                            }
                        }
                        Err(broadcast::error::RecvError::Closed) => {
                            return None;
                        }
                    }
                }
                _ = &mut expiry_tick => {
                    // Periodic expiry check loop.
                    continue;
                }
            }
        }
    });

    Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("heartbeat"),
    )
}
