//! Tauri IPC commands, concrete `HostAgentControlDispatcher` (Desktop + Android direct JNI),
//! server/discovery lifecycle manager, draft promotion, and PC Pi remote target proxy
//! for P4-7 LAN Agent Console.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::sync::{Arc, Mutex as StdMutex, OnceLock, RwLock};
use std::time::Duration;

use chrono::{DateTime, Duration as ChronoDuration, Utc};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, State};
#[cfg(target_os = "android")]
use tauri::Manager;
use tokio::sync::{oneshot, Mutex as AsyncMutex};
use uuid::Uuid;

use crate::commands::types::MaaState;
use crate::fgaa_storage::atomic_write;

use super::arbiter::{
    ArbiterInstanceSummary, ControlState, LocalRevocationReport, RecoveryActionKind,
};
use super::auth::{SessionCapabilities, SessionRole, SessionSummary, SessionTtl};
use super::batch::ValidatedBatchLaunchPlan;
use super::discovery::{
    current_local_ip_addrs, enumerate_local_interfaces, lan_interface_priority, preferred_lan_ipv4,
    scan_lan_peers, spawn_discovery_responder, AnonymousDiscoveryBeacon, DiscoveredLanPeer,
    DiscoveryResponderHandle, LocalInterfaceInfo, UDP_FALLBACK_PORT,
};
use super::l10n::{render_recommended_prompt, ConsoleLocale};
use super::ledger::CampaignLedger;
use super::peer_client::{
    AgentPeerClient, OutboundRemotePeerRecord, PairRequestInput, PairRequestOutcome,
    RemotePeerHttpResponse,
};
use super::screenshot_gate::{RawCapturedFrame, ScreenshotGateSettings};
use super::server::{
    start_agent_console_server, AgentConsoleServerHandle, AgentControlDispatcher,
    BatchStartOutcome, BoxFuture, DispatchError, LaunchGameOutcome, LaunchGameRequest,
    LiveInstanceSummary, QuestEntryInfo, ReleaseDisplayOutcome, ScreenDetectResult,
    SkipStoryOutcome, StagePatchDispatch, ValidatedFallbackInput,
};
#[cfg(any(not(target_os = "android"), test))]
use super::server::{FallbackInputKind, LaunchGameMode, SUPPORTED_FGO_PACKAGES};
#[cfg(not(target_os = "android"))]
use super::server::{canonical_fgo_package, fgo_packages_for_server, fgo_server_for_package};
use super::snapshot::{DeviceHealthSnapshot, RunSnapshot};
use super::store::{
    AgentConsoleSettings, AgentDraftRecord, AuditEntry, BindScope, DraftStatus, SqRefillPolicy,
};
use super::traces::BattleTraceSummary;
use super::validator::{Layer4ValidationResult, ValidationFieldError, HOST_VALIDATOR_VERSION};
use super::AgentConsoleRuntime;

static SHARED_HOST_STATE: OnceLock<Arc<AgentConsoleHostState>> = OnceLock::new();
#[cfg(not(target_os = "android"))]
static PROCESS_STARTED_AT: OnceLock<std::time::Instant> = OnceLock::new();
static PENDING_SIM_REQUESTS: OnceLock<
    StdMutex<HashMap<String, oneshot::Sender<Result<Value, String>>>>,
> = OnceLock::new();

fn pending_sim_requests(
) -> &'static StdMutex<HashMap<String, oneshot::Sender<Result<Value, String>>>> {
    PENDING_SIM_REQUESTS.get_or_init(|| StdMutex::new(HashMap::new()))
}

/// Immediately fails any in-flight WebView Laplace simulation requests when Android WebView is
/// reclaimed or destroyed so remote callers don't stall waiting for a dead WebView.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn fail_pending_sim_requests(reason: &str) -> usize {
    let drained: Vec<_> = {
        let mut map = pending_sim_requests()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.drain().collect()
    };
    let count = drained.len();
    for (_id, tx) in drained {
        let _ = tx.send(Err(format!("SIMULATOR_UNAVAILABLE: {reason}")));
    }
    count
}

async fn invoke_webview_laplace_simulation(
    app: &AppHandle,
    sim_payload: Value,
    timeout_secs: u64,
) -> Result<Value, String> {
    if !crate::commands::utils::is_webview_emit_ready() {
        return Err(
            "SIMULATOR_UNAVAILABLE: WebView is currently reclaimed or detached".into(),
        );
    }
    let request_id = format!("sim-{}", Uuid::new_v4().simple());
    let (tx, rx) = oneshot::channel();
    {
        let mut map = pending_sim_requests()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.insert(request_id.clone(), tx);
    }
    match crate::commands::utils::emit_to_webview_if_ready(
        app,
        "fgaa-agent-sim-request",
        json!({
            "requestId": request_id,
            "payload": sim_payload,
        }),
    ) {
        Ok(true) => {}
        Ok(false) => {
            let mut map = pending_sim_requests()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            map.remove(&request_id);
            return Err(
                "SIMULATOR_UNAVAILABLE: WebView is currently reclaimed or detached".into(),
            );
        }
        Err(err) => {
            let mut map = pending_sim_requests()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            map.remove(&request_id);
            return Err(format!(
                "SIMULATOR_UNAVAILABLE: WebView simulation bridge emit failed ({err})"
            ));
        }
    }

    match tokio::time::timeout(Duration::from_secs(timeout_secs.clamp(2, 20)), rx).await {
        Ok(Ok(Ok(result))) => Ok(result),
        Ok(Ok(Err(err))) if err.starts_with("SIMULATOR_UNAVAILABLE:") => Err(err),
        Ok(Ok(Err(err))) => Err(format!("SIMULATOR_EXECUTION_ERROR: {err}")),
        Ok(Err(_)) => Err("SIMULATOR_UNAVAILABLE: WebView simulation bridge closed".into()),
        Err(_) => {
            let mut map = pending_sim_requests()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            map.remove(&request_id);
            Err(
                "SIMULATOR_UNAVAILABLE: WebView Laplace simulation bridge did not respond in time"
                    .into(),
            )
        }
    }
}

/// Process-wide host controller managing the isolated P4-7 HTTP server, LAN discovery responder,
/// and outbound `AgentPeerClient` (survives Android `MainActivity` recreate via `OnceLock`).
pub struct AgentConsoleHostState {
    pub runtime: Arc<AgentConsoleRuntime>,
    pub peer_client: Arc<AgentPeerClient>,
    app_handle: RwLock<Option<AppHandle>>,
    active_server: AsyncMutex<Option<AgentConsoleServerHandle>>,
    active_discovery: AsyncMutex<Option<DiscoveryResponderHandle>>,
    denied_pair_challenges: RwLock<HashSet<String>>,
}

impl AgentConsoleHostState {
    pub fn init_shared(runtime: Arc<AgentConsoleRuntime>) -> Result<Arc<Self>, String> {
        if let Some(existing) = SHARED_HOST_STATE.get() {
            return Ok(Arc::clone(existing));
        }
        let peer_client = Arc::new(AgentPeerClient::load_or_new(runtime.paths.clone())?);
        let state = Arc::new(Self {
            runtime,
            peer_client,
            app_handle: RwLock::new(None),
            active_server: AsyncMutex::new(None),
            active_discovery: AsyncMutex::new(None),
            denied_pair_challenges: RwLock::new(HashSet::new()),
        });
        let _ = SHARED_HOST_STATE.set(Arc::clone(&state));
        Ok(SHARED_HOST_STATE.get().cloned().unwrap_or(state))
    }

    pub fn shared() -> Option<Arc<Self>> {
        SHARED_HOST_STATE.get().cloned()
    }

    pub fn attach_app(&self, app: AppHandle) {
        let mut guard = self.app_handle.write().unwrap_or_else(|e| e.into_inner());
        *guard = Some(app);
    }

    pub fn cached_app(&self) -> Option<AppHandle> {
        self.app_handle
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// Starts or restarts the isolated P4-7 HTTP server (+ LAN discovery responder when `scope == Lan`).
    pub async fn start_or_restart(
        &self,
        app: AppHandle,
        maa_state: Arc<MaaState>,
    ) -> Result<AgentConsoleStatusDto, String> {
        self.attach_app(app.clone());
        self.stop_inner().await;
        let _ = self.runtime.paths.cleanup_orphan_staged_patches();

        let settings = self.runtime.get_settings();
        if !settings.enabled {
            return Ok(self.status_snapshot("default"));
        }

        let local_ips = current_local_ip_addrs();
        let dispatcher: Arc<dyn AgentControlDispatcher> = Arc::new(HostAgentControlDispatcher {
            app: app.clone(),
            maa_state,
            runtime: Arc::clone(&self.runtime),
        });

        let handle = start_agent_console_server(
            Arc::clone(&self.runtime),
            dispatcher,
            local_ips,
            "default".to_string(),
        )
        .await?;
        let bound_port = handle.bound_port;

        {
            let mut slot = self.active_server.lock().await;
            *slot = Some(handle);
        }

        // Start dual-channel LAN discovery responder only when scope == Lan.
        if settings.scope == BindScope::Lan {
            let rt_beacon = Arc::clone(&self.runtime);
            let beacon_provider: Arc<dyn Fn() -> AnonymousDiscoveryBeacon + Send + Sync> =
                Arc::new(move || {
                    let s = rt_beacon.get_settings();
                    let active_port = rt_beacon.actual_port();
                    AnonymousDiscoveryBeacon::sanitized(
                        s.device_id,
                        s.device_name,
                        std::env::consts::OS,
                        if active_port > 0 { active_port } else { bound_port },
                        s.accepting_pair_requests,
                    )
                });
            let bind_addr =
                SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, UDP_FALLBACK_PORT));
            match spawn_discovery_responder(bind_addr, true, beacon_provider).await {
                Ok(disc_handle) => {
                    let mut dslot = self.active_discovery.lock().await;
                    *dslot = Some(disc_handle);
                }
                Err(err) => {
                    log::warn!("Agent Console LAN UDP discovery responder unavailable: {err}");
                }
            }
        }

        self.runtime.audit.record_security_event(
            "server_started",
            "ok",
            200,
            None,
            "local_host",
            None,
            None,
            &format!("scope={:?} port={bound_port}", settings.scope),
        );

        Ok(self.status_snapshot("default"))
    }

    pub async fn stop_inner(&self) {
        if let Some(handle) = self.active_server.lock().await.take() {
            handle.shutdown().await;
        }
        if let Some(disc) = self.active_discovery.lock().await.take() {
            disc.stop();
        }
        self.runtime.set_listener_state(false, 0);
    }

    pub fn status_snapshot(&self, instance_id: &str) -> AgentConsoleStatusDto {
        let settings = self.runtime.get_settings();
        let running = self.runtime.is_listener_running();
        let actual_port = self.runtime.actual_port();
        let interfaces = enumerate_local_interfaces();
        let urls = build_console_base_urls(&settings, running, actual_port, &interfaces);
        let active_session_count = self
            .runtime
            .auth
            .list_sessions()
            .into_iter()
            .filter(|s| !s.revoked)
            .count();
        let trusted_peer_count = self
            .runtime
            .auth
            .list_trusted_peers()
            .into_iter()
            .filter(|p| !p.revoked)
            .count();
        let remote_peer_count = self.peer_client.list_remote_peers().len();

        AgentConsoleStatusDto {
            enabled: settings.enabled,
            running,
            scope: settings.scope,
            configured_port: settings.port,
            actual_port,
            bind_interface_ip: settings.bind_interface_ip,
            urls,
            local_interfaces: interfaces,
            device_id: settings.device_id,
            device_name: settings.device_name,
            accepting_pair_requests: settings.accepting_pair_requests,
            active_session_count,
            trusted_peer_count,
            remote_peer_count,
            screenshot_settings: self.runtime.get_screenshot_settings(),
            sq_refill_policy: settings.sq_refill_policy,
            fallback_input_enabled: settings.fallback_input_enabled,
            local_webhook_url: settings.local_webhook_url,
            sq_consumed_in_campaign: self.runtime.ledger.sq_consumed(),
            known_sq_balance: self.runtime.known_sq_balance(),
            arbiter_summary: self.runtime.arbiter.summary(instance_id),
        }
    }
}

fn build_console_base_urls(
    settings: &AgentConsoleSettings,
    running: bool,
    actual_port: u16,
    interfaces: &[LocalInterfaceInfo],
) -> Vec<String> {
    if !running || actual_port == 0 {
        return Vec::new();
    }
    let mut urls = Vec::new();
    match settings.scope {
        BindScope::Loopback => {
            urls.push(format!("http://127.0.0.1:{actual_port}"));
        }
        BindScope::Lan => {
            if let Some(ref specific) = settings.bind_interface_ip {
                let trimmed = specific.trim();
                if !trimmed.is_empty() {
                    urls.push(format!("http://{trimmed}:{actual_port}"));
                    return urls;
                }
            }
            let mut lan_candidates: Vec<(u8, usize, String)> = Vec::new();
            let mut seen_ips: HashSet<String> = HashSet::new();
            for (idx, iface) in interfaces.iter().enumerate() {
                if iface.is_loopback || !iface.is_private {
                    continue;
                }
                let trimmed_ip = iface.ip.trim();
                if trimmed_ip.is_empty() || !seen_ips.insert(trimmed_ip.to_string()) {
                    continue;
                }
                let priority = trimmed_ip
                    .parse::<std::net::IpAddr>()
                    .map(|ip| {
                        let is_default_probe = iface.name.starts_with("default_");
                        lan_interface_priority(&iface.name, ip, is_default_probe)
                    })
                    .unwrap_or(80);
                lan_candidates.push((priority, idx, trimmed_ip.to_string()));
            }
            lan_candidates.sort_by_key(|(priority, idx, _)| (*priority, *idx));
            for (_, _, ip) in lan_candidates {
                urls.push(format!("http://{ip}:{actual_port}"));
            }
            if urls.is_empty() {
                if let Some(v4) = preferred_lan_ipv4() {
                    urls.push(format!("http://{v4}:{actual_port}"));
                }
            }
            urls.push(format!("http://127.0.0.1:{actual_port}"));
        }
    }
    urls
}

// ============================================================================
// Concrete HostAgentControlDispatcher (Desktop stdin + Android Direct JNI)
// ============================================================================

pub struct HostAgentControlDispatcher {
    pub app: AppHandle,
    pub maa_state: Arc<MaaState>,
    pub runtime: Arc<AgentConsoleRuntime>,
}

impl HostAgentControlDispatcher {
    fn current_app(&self) -> AppHandle {
        crate::commands::utils::active_app_handle(&self.app)
    }

    fn current_run_meta(&self, instance_id: &str) -> (String, u64) {
        let summary = self.runtime.arbiter.summary(instance_id);
        (
            summary.active_run_id.unwrap_or_default(),
            summary.epochs.control_epoch,
        )
    }
}

fn controller_kind_name(config: Option<&crate::commands::types::ControllerConfig>) -> Option<String> {
    use crate::commands::types::ControllerConfig;
    config.map(|cfg| {
        match cfg {
            ControllerConfig::AndroidNative { .. } => "android_native",
            ControllerConfig::Adb { .. } => "adb",
            ControllerConfig::HarmonyOS { .. } => "harmonyos",
            ControllerConfig::Browser { .. } => "browser",
            ControllerConfig::Win32Deferred { .. } => "win32_deferred",
            ControllerConfig::Win32ChildSession { .. } => "win32_child_session",
            ControllerConfig::Win32 { .. } => "win32",
            ControllerConfig::MacOS { .. } => "macos",
            ControllerConfig::Gamepad { .. } => "gamepad",
            ControllerConfig::Ios { .. } => "ios",
            ControllerConfig::PlayCover { .. } => "playcover",
            ControllerConfig::Custom { .. } => "custom",
            ControllerConfig::Linux { .. } => "linux",
        }
        .to_string()
    })
}

/// Resolves the best live `MaaState.instances` key dynamically so callers that omit `instanceId`
/// or pass `"default"` target the active frontend-generated instance instead of creating a
/// phantom `"default"` instance on cold start.
pub(crate) fn resolve_live_instance_id_from_state(
    maa_state: &MaaState,
    preferred_frontend_id: Option<&str>,
    requested: Option<&str>,
) -> String {
    let trimmed_req = requested.map(str::trim).filter(|s| !s.is_empty());
    let trimmed_pref = preferred_frontend_id
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let Ok(instances) = maa_state.instances.lock() else {
        return trimmed_req
            .filter(|&id| id != "default")
            .or(trimmed_pref)
            .unwrap_or("default")
            .to_string();
    };

    if let Some(id) = trimmed_req {
        if id != "default" {
            return id.to_string();
        }
    }

    // 1. Running instance (prefer `preferred_frontend_id` if tied, then non-"default").
    if let Some((best_running, _)) = instances
        .iter()
        .filter(|(_, inst)| inst.is_running())
        .min_by_key(|(id, _)| {
            (
                trimmed_pref.is_none_or(|p| id.as_str() != p),
                id.as_str() == "default",
                id.as_str(),
            )
        })
    {
        return best_running.clone();
    }

    // 2. Connected instance (prefer `preferred_frontend_id` if tied, then non-"default").
    if let Some((best_connected, _)) = instances
        .iter()
        .filter(|(_, inst)| inst.controller_connected())
        .min_by_key(|(id, _)| {
            (
                trimmed_pref.is_none_or(|p| id.as_str() != p),
                id.as_str() == "default",
                id.as_str(),
            )
        })
    {
        return best_connected.clone();
    }

    // 3. `preferred_frontend_id` (if non-empty) so cold-start `launch-game` binds directly onto
    //    the frontend's real `activeInstanceId` instead of a phantom `"default"` instance.
    if let Some(pref) = trimmed_pref {
        return pref.to_string();
    }

    // 4. Resource-loaded / non-"default" existing key.
    if let Some((best_id, _)) = instances.iter().min_by_key(|(id, inst)| {
        (
            !inst.resource.as_ref().is_some_and(|r| r.loaded()),
            id.as_str() == "default",
            id.as_str(),
        )
    }) {
        return best_id.clone();
    }

    // 5. Fallback `"default"` only if neither exists.
    "default".to_string()
}

/// Returns sorted live instance summaries directly from `MaaState.instances`.
pub(crate) fn inspect_live_instances_from_state(maa_state: &MaaState) -> Vec<LiveInstanceSummary> {
    let Ok(instances) = maa_state.instances.lock() else {
        return Vec::new();
    };
    let mut out: Vec<LiveInstanceSummary> = instances
        .iter()
        .map(|(id, inst)| LiveInstanceSummary {
            instance_id: id.clone(),
            connected: inst.controller_connected(),
            running: inst.is_running(),
            resource_loaded: inst.resource.as_ref().is_some_and(|r| r.loaded()),
            controller_kind: controller_kind_name(inst.controller_config.as_ref()),
        })
        .collect();
    out.sort_by(|a, b| a.instance_id.cmp(&b.instance_id));
    out
}

/// Cold-start Android native controller binder:
/// 1. Ensures MaaFramework is initialized AND `instance_id` exists in `MaaState.instances`.
/// 2. Resolves `session_id` (explicit if provided and >= 0, else queries `native_controller_config_direct()`).
/// 3. Plans bind via `plan_agent_launch_native_bind(...)`, ensures tasker idle if rebinding,
///    connects via `connect_controller_impl`, waits for `MaaStatus::SUCCEEDED`, and emits `"connected"`.
#[cfg(target_os = "android")]
async fn ensure_android_native_controller_bound(
    app: &AppHandle,
    maa_state: &Arc<MaaState>,
    instance_id: &str,
    expected_session: Option<i32>,
) -> Result<bool, String> {
    crate::commands::maa_core::ensure_maa_ready_and_instance(app, maa_state, instance_id).await?;

    let session_id = match expected_session.filter(|&s| s >= 0) {
        Some(s) => s,
        None => {
            let ready = tokio::task::spawn_blocking(
                crate::fgaa_android_host::native_controller_config_direct,
            )
            .await
            .map_err(|e| e.to_string())??;
            if ready.session < 0 {
                return Ok(false);
            }
            ready.session
        }
    };

    let _rebind_guard = crate::fgaa_android_host::android_native_rebind_lock()
        .lock()
        .await;

    let planned_config = {
        let instances = maa_state.instances.lock().map_err(|e| e.to_string())?;
        if let Some(instance) = instances.get(instance_id) {
            let has_controller = instance
                .controller
                .as_ref()
                .is_some_and(|c| c.connected());
            let native_capture_valid = instance.validate_native_capture().is_ok();
            let plan = crate::fgaa_android_runtime::plan_agent_launch_native_bind(
                instance.controller_config.as_ref(),
                has_controller,
                native_capture_valid,
                session_id,
            );
            if plan.is_some() {
                instance.ensure_tasker_idle()?;
            }
            plan
        } else {
            crate::fgaa_android_runtime::plan_agent_launch_native_bind(
                None,
                false,
                false,
                session_id,
            )
        }
    };

    let Some(new_config) = planned_config else {
        return Ok(true);
    };

    let app_config = app
        .state::<Arc<crate::commands::AppConfigState>>()
        .inner()
        .clone();
    let cb_app = app.clone();
    let cb_instance = instance_id.to_string();
    let conn_id = crate::commands::maa_core::connect_controller_impl(
        Arc::clone(maa_state),
        app_config,
        instance_id.to_string(),
        new_config,
        Arc::new(move |msg, detail| {
            crate::commands::utils::emit_callback_event(&cb_app, &cb_instance, msg, detail);
        }),
    )
    .await?;

    let controller = {
        let instances = maa_state.instances.lock().map_err(|e| e.to_string())?;
        instances
            .get(instance_id)
            .and_then(|instance| instance.controller.clone())
            .ok_or_else(|| "Controller not connected after auto-bind".to_string())?
    };
    let controller_for_cap = controller.clone();
    let status = tokio::task::spawn_blocking(move || controller.wait(conn_id))
        .await
        .map_err(|e| e.to_string())?;
    if status != maa_framework::MaaStatus::SUCCEEDED {
        return Err(format!(
            "Controller auto-bind wait failed with status {status:?}"
        ));
    }
    // Trigger one non-fatal initial screencap so `maa_get_cached_image(instance_id)`
    // already has a live frame immediately when the user opens Live Screenshot.
    let _ = tokio::task::spawn_blocking(move || {
        crate::fgaa_android_host::nudge_local_shizuku_preview(5_000);
        if let Ok(cap_id) = controller_for_cap.post_screencap() {
            let _ = controller_for_cap.wait(cap_id);
        }
    })
    .await;
    crate::commands::utils::emit_state_changed(app, instance_id, "connected");
    Ok(true)
}

/// RC-10: Loads effective FGA global settings for `server_str` from `<storage_root>/data/fgaa/global-settings.json`.
/// Reads `doc["values"]` (falling back to legacy `doc["globals"]`) as base and shallow-merges
/// `doc["serverOverrides"][norm_server]` (`Cn` | `Jp` | `En` | `Tw` | `Kr`, stripping ` BFGO`).
pub(crate) fn load_effective_globals_for_server(
    storage_root: &std::path::Path,
    server_str: &str,
) -> Value {
    let globals_path = storage_root
        .join("data")
        .join("fgaa")
        .join("global-settings.json");
    let Ok(raw) = fs::read_to_string(&globals_path) else {
        return json!({});
    };
    let Ok(doc) = serde_json::from_str::<Value>(&raw) else {
        return json!({});
    };

    let mut merged = doc
        .get("values")
        .or_else(|| doc.get("globals"))
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();

    let trimmed = server_str.trim();
    let stripped = trimmed
        .strip_suffix(" BFGO")
        .or_else(|| trimmed.strip_suffix(" bfgo"))
        .or_else(|| trimmed.strip_suffix(" Bfgo"))
        .unwrap_or(trimmed)
        .trim();
    let norm_server = match stripped.to_ascii_lowercase().as_str() {
        "cn" | "zh" | "zh-cn" => "Cn",
        "jp" | "ja" | "ja-jp" => "Jp",
        "en" | "na" | "us" | "en-us" => "En",
        "tw" | "zh-tw" => "Tw",
        "kr" | "ko" | "ko-kr" => "Kr",
        _ => stripped,
    };

    if let Some(overrides_map) = doc.get("serverOverrides").and_then(Value::as_object) {
        let server_override = overrides_map.get(norm_server).or_else(|| {
            overrides_map
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(norm_server))
                .map(|(_, v)| v)
        });
        if let Some(override_obj) = server_override.and_then(Value::as_object) {
            for (k, v) in override_obj {
                merged.insert(k.clone(), v.clone());
            }
        }
    }

    Value::Object(merged)
}

impl AgentControlDispatcher for HostAgentControlDispatcher {
    fn resolve_instance_id(&self, requested: Option<&str>) -> String {
        let preferred = self.runtime.get_active_frontend_instance_id();
        resolve_live_instance_id_from_state(&self.maa_state, preferred.as_deref(), requested)
    }

    fn inspect_live_instances(&self) -> Vec<LiveInstanceSummary> {
        inspect_live_instances_from_state(&self.maa_state)
    }

    fn inspect_device_health(&self, instance_id: &str) -> Option<DeviceHealthSnapshot> {
        #[cfg(target_os = "android")]
        {
            let _ = instance_id;
            crate::fgaa_android_runtime::device_health_direct().ok()
        }
        #[cfg(not(target_os = "android"))]
        {
            let instances = self.maa_state.instances.lock().ok()?;
            let inst = instances.get(instance_id)?;
            if !inst.controller_connected() {
                return None;
            }
            Some(DeviceHealthSnapshot {
                transport_kind: controller_kind_name(inst.controller_config.as_ref()),
                ..Default::default()
            })
        }
    }

    fn detect_screen(
        &self,
        instance_id: String,
    ) -> BoxFuture<'_, Result<ScreenDetectResult, DispatchError>> {
        let app = self.current_app();
        let maa_state = Arc::clone(&self.maa_state);
        let runtime = Arc::clone(&self.runtime);
        let health = self.inspect_device_health(&instance_id);
        Box::pin(async move {
            crate::commands::maa_core::ensure_maa_ready_and_instance(
                &app,
                &maa_state,
                &instance_id,
            )
            .await
            .map_err(DispatchError::Unavailable)?;

            #[cfg(target_os = "android")]
            {
                let needs_bind = {
                    let instances = maa_state
                        .instances
                        .lock()
                        .map_err(|e| DispatchError::Unavailable(e.to_string()))?;
                    instances.get(&instance_id).map_or(true, |inst| {
                        !inst.controller_connected() || inst.validate_native_capture().is_err()
                    })
                };
                if needs_bind {
                    ensure_android_native_controller_bound(&app, &maa_state, &instance_id, None)
                        .await
                        .map_err(DispatchError::Unavailable)?;
                }
            }

            let is_running_now = {
                let instances = maa_state
                    .instances
                    .lock()
                    .map_err(|e| DispatchError::Unavailable(e.to_string()))?;
                instances.get(&instance_id).is_some_and(|i| i.is_running())
            };
            if is_running_now {
                let snap = runtime
                    .snapshots
                    .get_snapshot(&instance_id, Some(&runtime.arbiter));
                return Ok(ScreenDetectResult {
                    instance_id,
                    connected: true,
                    running: true,
                    screen: snap
                        .last_detected_screen
                        .clone()
                        .unwrap_or_else(|| "running".to_string()),
                    detected_mode: snap.mode.clone(),
                    screen_kind: if snap.current_wave.value.is_some()
                        || snap.current_turn.value.is_some()
                    {
                        Some("battle".to_string())
                    } else {
                        None
                    },
                    skip_button_available: None,
                    quest_entries: Vec::new(),
                    source: "cached_running_snapshot".to_string(),
                    run_status: snap.status,
                    active_modal_type: snap.active_modal.as_ref().map(|m| m.modal_type.clone()),
                    current_wave: snap.current_wave.value,
                    current_turn: snap.current_turn.value,
                    device_health: health,
                    observed_at: Utc::now(),
                });
            }

            let mut rx = runtime.snapshots.subscribe();
            let snap_before = runtime
                .snapshots
                .get_snapshot(&instance_id, Some(&runtime.arbiter));
            let server_str = snap_before
                .region
                .clone()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "Cn".to_string());
            let globals_val =
                load_effective_globals_for_server(&runtime.paths.storage_root, &server_str);

            let inst_submit = instance_id.clone();
            let app_submit = app.clone();
            let maa_submit = Arc::clone(&maa_state);
            let detect_task_id = tokio::task::spawn_blocking(move || {
                crate::commands::maa_agent::auto_prewarm_resource_for_instance(
                    &app_submit,
                    &maa_submit,
                    &inst_submit,
                    None,
                )
                .map_err(DispatchError::Unavailable)?;

                let pipeline_override = json!({
                    "FGAA_Detect": {
                        "custom_action_param": {
                            "protocol": 1,
                            "taskId": "agent-screen-detect",
                            "mode": "Detect",
                            "server": server_str,
                            "globals": globals_val,
                            "launcher": {},
                            "battleConfig": {}
                        }
                    }
                })
                .to_string();

                crate::commands::maa_core::run_task_with_policy(
                    &app_submit,
                    &maa_submit,
                    &inst_submit,
                    "FGAA_Detect",
                    &pipeline_override,
                    None,
                    true,
                )
                .map_err(DispatchError::Unavailable)
            })
            .await
            .map_err(|e| DispatchError::Unavailable(e.to_string()))??;

            let deadline = tokio::time::Instant::now() + Duration::from_secs(8);
            let mut detected_mode: Option<String> = None;
            let mut screen_kind: Option<String> = None;
            let mut skip_button_available: Option<bool> = None;
            let mut quest_entries: Vec<QuestEntryInfo> = Vec::new();
            let mut timed_out = true;

            while tokio::time::Instant::now() < deadline {
                let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                match tokio::time::timeout(remaining.min(Duration::from_millis(400)), rx.recv())
                    .await
                {
                    Ok(Ok(evt)) => {
                        if evt.instance_id == instance_id
                            && evt.native_task_id == detect_task_id
                            && evt.event_type == "finished"
                        {
                            detected_mode = evt
                                .summary
                                .get("detectedMode")
                                .and_then(Value::as_str)
                                .map(String::from);
                            screen_kind = evt
                                .summary
                                .get("screenKind")
                                .and_then(Value::as_str)
                                .map(String::from);
                            skip_button_available = evt
                                .summary
                                .get("skipButtonAvailable")
                                .or_else(|| evt.summary.get("storySkipVisible"))
                                .and_then(Value::as_bool);
                            if let Some(arr) = evt.summary.get("questEntries") {
                                if let Ok(parsed) =
                                    serde_json::from_value::<Vec<QuestEntryInfo>>(arr.clone())
                                {
                                    quest_entries = parsed;
                                }
                            }
                            timed_out = false;
                            break;
                        }
                    }
                    Ok(Err(_)) => break,
                    Err(_) => {
                        let still_running = maa_state
                            .instances
                            .lock()
                            .ok()
                            .and_then(|m| m.get(&instance_id).map(|i| i.is_running()))
                            .unwrap_or(false);
                        if !still_running {
                            timed_out = false;
                            break;
                        }
                    }
                }
            }

            if timed_out {
                let app_cancel = app.clone();
                let maa_cancel = Arc::clone(&maa_state);
                let inst_cancel = instance_id.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    let _ = crate::commands::maa_core::stop_task_internal(
                        &app_cancel,
                        &maa_cancel,
                        &inst_cancel,
                        false,
                    );
                })
                .await;
            } else {
                // Allow `schedule_run_completion` (~10-40ms) to finish Tasker cache clear +
                // idle OCR eviction before checking standalone fallback cleanup below.
                let settle_deadline = tokio::time::Instant::now() + Duration::from_millis(400);
                while tokio::time::Instant::now() < settle_deadline {
                    let still_running = maa_state
                        .instances
                        .lock()
                        .ok()
                        .and_then(|m| m.get(&instance_id).map(|i| i.is_running()))
                        .unwrap_or(false);
                    if !still_running {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(15)).await;
                }
            }

            // P0-1 & P0-2 Trigger (b): Ensure full-frame FGAA_Detect PaddleOCR sessions are
            // evicted once idle (instant no-op if Trigger (a) already evicted them) and purge
            // Scudo native heap pages on Android.
            let maa_cleanup = Arc::clone(&maa_state);
            let inst_cleanup = instance_id.clone();
            let _ = tokio::task::spawn_blocking(move || {
                let outcome = crate::commands::utils::evict_idle_resource_ocr_sessions_standalone(
                    &maa_cleanup,
                    &inst_cleanup,
                );
                if outcome != crate::commands::utils::OcrEvictionOutcome::Evicted {
                    let _ = crate::commands::utils::purge_android_native_heap();
                }
            })
            .await;

            let snap_after = runtime
                .snapshots
                .get_snapshot(&instance_id, Some(&runtime.arbiter));
            let resolved_mode = detected_mode.or_else(|| snap_after.last_detected_screen.clone());
            let screen = screen_kind
                .clone()
                .or_else(|| resolved_mode.as_deref().map(|m| m.to_ascii_lowercase()))
                .unwrap_or_else(|| "unknown".to_string());

            Ok(ScreenDetectResult {
                instance_id,
                connected: true,
                running: false,
                screen,
                detected_mode: resolved_mode,
                screen_kind,
                skip_button_available,
                quest_entries,
                source: if timed_out {
                    "detect_timeout".to_string()
                } else {
                    "fgaa_detect".to_string()
                },
                run_status: snap_after.status,
                active_modal_type: snap_after.active_modal.as_ref().map(|m| m.modal_type.clone()),
                current_wave: snap_after.current_wave.value,
                current_turn: snap_after.current_turn.value,
                device_health: health,
                observed_at: Utc::now(),
            })
        })
    }

    fn dispatch_release_display(
        &self,
        instance_id: String,
    ) -> BoxFuture<'_, Result<ReleaseDisplayOutcome, DispatchError>> {
        let maa_state = Arc::clone(&self.maa_state);
        let runtime = Arc::clone(&self.runtime);
        Box::pin(async move {
            {
                let instances = maa_state.instances.lock().map_err(|e| {
                    DispatchError::Structured {
                        status: 503,
                        code: "RELEASE_DISPLAY_FAILED".into(),
                        message: e.to_string(),
                        missing_permissions: Vec::new(),
                    }
                })?;
                let any_running = instances
                    .get(&instance_id)
                    .is_some_and(|i| i.is_running());
                if any_running {
                    return Err(DispatchError::Structured {
                        status: 409,
                        code: "TASK_RUNNING".into(),
                        message: "Stop the running task before releasing the virtual display".into(),
                        missing_permissions: Vec::new(),
                    });
                }
            }

            #[cfg(target_os = "android")]
            {
                let resp = crate::fgaa_android_runtime::release_display_direct()
                    .await
                    .map_err(|e| DispatchError::Structured {
                        status: 503,
                        code: "RELEASE_DISPLAY_FAILED".into(),
                        message: e,
                        missing_permissions: Vec::new(),
                    })?;
                if let Some(err) = release_display_response_error(&resp) {
                    return Err(err);
                }
                let revoked_sessions =
                    crate::fgaa_android_runtime::clear_idle_android_native_bindings_in_state(
                        &maa_state,
                    );
                for session in revoked_sessions {
                    let _ = crate::fgaa_android_runtime::revoke_input(session);
                }
                runtime.arbiter.on_connection_generation_changed(&instance_id);
                Ok(ReleaseDisplayOutcome {
                    ok: resp.ok,
                    released: resp.released,
                    previous_display_id: resp.previous_display_id,
                    message: resp.message,
                })
            }
            #[cfg(not(target_os = "android"))]
            {
                let _ = (maa_state, runtime, instance_id);
                Ok(ReleaseDisplayOutcome {
                    ok: true,
                    released: false,
                    previous_display_id: None,
                    message: "Virtual display release is only applicable on Android".into(),
                })
            }
        })
    }

    fn dispatch_pause(
        &self,
        instance_id: String,
        native_task_id: i64,
        command_id: String,
    ) -> BoxFuture<'_, Result<(), DispatchError>> {
        let (run_id, control_epoch) = self.current_run_meta(&instance_id);
        let app = self.current_app();
        Box::pin(async move {
            #[cfg(target_os = "android")]
            {
                let _ = app;
                crate::fgaa_android_runtime::set_paused_direct(
                    &instance_id,
                    native_task_id,
                    true,
                    Some(&command_id),
                    Some(&run_id),
                    Some(control_epoch),
                )
                .await
                .map_err(DispatchError::Unavailable)?;
                Ok(())
            }
            #[cfg(not(target_os = "android"))]
            {
                tokio::task::spawn_blocking(move || {
                    crate::commands::maa_agent::send_fga_set_paused_v2(
                        &app,
                        &instance_id,
                        native_task_id,
                        &command_id,
                        &run_id,
                        control_epoch,
                        true,
                    )
                })
                .await
                .map_err(|e| DispatchError::Unavailable(e.to_string()))?
                .map_err(DispatchError::Unavailable)
            }
        })
    }

    fn dispatch_resume(
        &self,
        instance_id: String,
        native_task_id: i64,
        command_id: String,
    ) -> BoxFuture<'_, Result<(), DispatchError>> {
        let (run_id, control_epoch) = self.current_run_meta(&instance_id);
        let app = self.current_app();
        Box::pin(async move {
            #[cfg(target_os = "android")]
            {
                let _ = app;
                crate::fgaa_android_runtime::set_paused_direct(
                    &instance_id,
                    native_task_id,
                    false,
                    Some(&command_id),
                    Some(&run_id),
                    Some(control_epoch),
                )
                .await
                .map_err(DispatchError::Unavailable)?;
                Ok(())
            }
            #[cfg(not(target_os = "android"))]
            {
                tokio::task::spawn_blocking(move || {
                    crate::commands::maa_agent::send_fga_set_paused_v2(
                        &app,
                        &instance_id,
                        native_task_id,
                        &command_id,
                        &run_id,
                        control_epoch,
                        false,
                    )
                })
                .await
                .map_err(|e| DispatchError::Unavailable(e.to_string()))?
                .map_err(DispatchError::Unavailable)
            }
        })
    }

    fn dispatch_finish_current_battle(
        &self,
        instance_id: String,
        native_task_id: i64,
        command_id: String,
    ) -> BoxFuture<'_, Result<(), DispatchError>> {
        let (run_id, control_epoch) = self.current_run_meta(&instance_id);
        let app = self.current_app();
        Box::pin(async move {
            #[cfg(target_os = "android")]
            {
                let _ = app;
                crate::fgaa_android_runtime::set_stop_after_run_direct(
                    &instance_id,
                    native_task_id,
                    true,
                    Some(&command_id),
                    Some(&run_id),
                    Some(control_epoch),
                )
                .await
                .map_err(DispatchError::Unavailable)?;
                Ok(())
            }
            #[cfg(not(target_os = "android"))]
            {
                tokio::task::spawn_blocking(move || {
                    crate::commands::maa_agent::send_fga_set_stop_after_run_v2(
                        &app,
                        &instance_id,
                        native_task_id,
                        &command_id,
                        &run_id,
                        control_epoch,
                        true,
                    )
                })
                .await
                .map_err(|e| DispatchError::Unavailable(e.to_string()))?
                .map_err(DispatchError::Unavailable)
            }
        })
    }

    fn dispatch_stop_queue_after_battle(
        &self,
        instance_id: String,
        native_task_id: i64,
        command_id: String,
    ) -> BoxFuture<'_, Result<(), DispatchError>> {
        // Arm clean queue completion flag (does NOT reuse failure-propagating `abort()`).
        crate::fgaa_queue::arm_stop_queue_after_battle(&instance_id, Some(native_task_id));
        self.dispatch_finish_current_battle(instance_id, native_task_id, command_id)
    }

    fn dispatch_cancel_run(
        &self,
        instance_id: String,
        _command_id: String,
    ) -> BoxFuture<'_, Result<(), DispatchError>> {
        let app = self.current_app();
        let maa_state = Arc::clone(&self.maa_state);
        Box::pin(async move {
            tokio::task::spawn_blocking(move || {
                // RC-08: External cancel-run passes is_local_emergency=false so controlEpoch is not double-bumped
                // and native capture session stays connected via fence_native_input().
                crate::commands::maa_core::stop_task_internal(&app, &maa_state, &instance_id, false)?;
                crate::commands::utils::emit_state_changed(&app, &instance_id, "task-stopped");
                Ok::<(), String>(())
            })
            .await
            .map_err(|e| DispatchError::Unavailable(e.to_string()))?
            .map_err(DispatchError::Unavailable)
        })
    }

    fn dispatch_stage_patch(
        &self,
        instance_id: String,
        patch: StagePatchDispatch,
    ) -> BoxFuture<'_, Result<(), DispatchError>> {
        let app = self.current_app();
        Box::pin(async move {
            #[cfg(target_os = "android")]
            {
                let _ = app;
                let receipt = crate::fgaa_android_runtime::stage_battle_patch_direct(
                    &instance_id,
                    patch.native_task_id,
                    &patch.command_id,
                    &patch.run_id,
                    patch.control_epoch,
                    &patch.patch_id,
                    &patch.sha256,
                )
                .await
                .map_err(DispatchError::Unavailable)?;
                if receipt.accepted {
                    Ok(())
                } else {
                    Err(DispatchError::Rejected(
                        receipt
                            .reason
                            .unwrap_or_else(|| "Android engine rejected staged patch".into()),
                    ))
                }
            }
            #[cfg(not(target_os = "android"))]
            {
                tokio::task::spawn_blocking(move || {
                    crate::commands::maa_agent::send_fga_stage_battle_patch(
                        &app,
                        &instance_id,
                        patch.native_task_id,
                        &patch.command_id,
                        &patch.run_id,
                        patch.control_epoch,
                        &patch.patch_id,
                        &patch.sha256,
                    )
                })
                .await
                .map_err(|e| DispatchError::Unavailable(e.to_string()))?
                .map_err(DispatchError::Unavailable)
            }
        })
    }

    fn dispatch_cancel_patch(
        &self,
        instance_id: String,
        native_task_id: i64,
        patch_id: String,
        command_id: String,
    ) -> BoxFuture<'_, Result<(), DispatchError>> {
        let (run_id, control_epoch) = self.current_run_meta(&instance_id);
        let app = self.current_app();
        Box::pin(async move {
            #[cfg(target_os = "android")]
            {
                let _ = app;
                let _ = crate::fgaa_android_runtime::cancel_staged_patch_direct(
                    &instance_id,
                    native_task_id,
                    &command_id,
                    &run_id,
                    control_epoch,
                    Some(&patch_id),
                )
                .await
                .map_err(DispatchError::Unavailable)?;
                Ok(())
            }
            #[cfg(not(target_os = "android"))]
            {
                tokio::task::spawn_blocking(move || {
                    crate::commands::maa_agent::send_fga_cancel_staged_patch(
                        &app,
                        &instance_id,
                        native_task_id,
                        &command_id,
                        &run_id,
                        control_epoch,
                        &patch_id,
                    )
                })
                .await
                .map_err(|e| DispatchError::Unavailable(e.to_string()))?
                .map_err(DispatchError::Unavailable)
            }
        })
    }

    fn run_layer4_validator(
        &self,
        candidate_battle_config: Value,
    ) -> BoxFuture<'_, Result<Layer4ValidationResult, DispatchError>> {
        let changed_fields: Vec<String> = candidate_battle_config
            .as_object()
            .map(|m| m.keys().cloned().collect())
            .unwrap_or_default();

        Box::pin(async move {
            #[cfg(target_os = "android")]
            {
                let req = json!({
                    "configuration": candidate_battle_config,
                    "changedFields": changed_fields,
                });
                let raw = crate::fgaa_android_runtime::validate_battle_patch_direct(&req)
                    .await
                    .map_err(DispatchError::Unavailable)?;
                Ok(parse_engine_layer4_result(&raw))
            }
            #[cfg(desktop)]
            {
                let raw = tokio::task::spawn_blocking(move || {
                    crate::commands::maa_agent::invoke_jvm_validate_battle_patch(
                        &candidate_battle_config,
                        &changed_fields,
                    )
                })
                .await
                .map_err(|e| DispatchError::Unavailable(e.to_string()))?
                .map_err(|err| {
                    if err.starts_with("ENGINE_VALIDATOR_") {
                        DispatchError::Unavailable(err)
                    } else {
                        DispatchError::Rejected(err)
                    }
                })?;
                Ok(parse_engine_layer4_result(&raw))
            }
            #[cfg(all(not(desktop), not(target_os = "android")))]
            {
                let _ = (candidate_battle_config, changed_fields);
                Err(DispatchError::Unavailable(
                    "Engine validator unavailable on this platform".into(),
                ))
            }
        })
    }

    fn capture_sanitized_screenshot(
        &self,
        instance_id: String,
        fresh: bool,
    ) -> BoxFuture<'_, Result<RawCapturedFrame, DispatchError>> {
        #[cfg(target_os = "android")]
        let app = self.current_app();
        let maa_state = Arc::clone(&self.maa_state);
        let runtime = Arc::clone(&self.runtime);
        Box::pin(async move {
            // Cold-start Android auto-bind: if `instance_id` is absent or not yet bound while an
            // active Android native capture session exists, initialize MaaFramework + bind it first.
            #[cfg(target_os = "android")]
            {
                let needs_bind = {
                    let instances = maa_state
                        .instances
                        .lock()
                        .map_err(|e| DispatchError::Unavailable(e.to_string()))?;
                    instances.get(&instance_id).map_or(true, |inst| {
                        !inst.controller_connected() || inst.validate_native_capture().is_err()
                    })
                };
                if needs_bind {
                    ensure_android_native_controller_bound(&app, &maa_state, &instance_id, None)
                        .await
                        .map_err(DispatchError::Unavailable)?;
                }
            }

            // API-01: When `fresh == true` on Android, explicitly trigger on-demand frame refresh
            // (`acquireLatestOnDemand()` / `surfaceDirect` refresh) before `post_screencap()`.
            #[cfg(target_os = "android")]
            let android_fresh_meta = if fresh {
                crate::fgaa_android_runtime::acquire_fresh_frame_direct()
                    .await
                    .ok()
                    .filter(|m| m.ok)
            } else {
                None
            };
            #[cfg(not(target_os = "android"))]
            let android_fresh_meta: Option<crate::fgaa_android_runtime::AndroidFreshFrameMeta> =
                None;

            // Fail-closed live screencap: validate controller liveness & Android capture session
            // (never falling back from virtual display to main display), trigger a fresh
            // screencap when requested, then pull PNG bytes for safety gate verification + EXIF strip.
            let conn_gen = runtime.arbiter.epochs(&instance_id).connection_generation;
            let arb_summary = runtime.arbiter.summary(&instance_id);
            let run_id = match arb_summary.control_state {
                ControlState::Idle | ControlState::Finished => None,
                _ => arb_summary.active_run_id,
            };
            let live_health = self.inspect_device_health(&instance_id);
            let inst_clone = instance_id.clone();
            let (
                png_bytes,
                is_virtual_display,
                desktop_pkg_matched,
                desktop_win_exclusive,
                inferred_backend,
            ) = tokio::task::spawn_blocking(move || {
                let (controller, is_virtual, tasker_running, ctrl_cfg, android_backend) = {
                    let instances = maa_state.instances.lock().map_err(|e| e.to_string())?;
                    let instance = instances
                        .get(&inst_clone)
                        .ok_or_else(|| "Controller disconnected".to_string())?;
                    if !instance.controller_connected() {
                        return Err("Controller disconnected".to_string());
                    }
                    instance.validate_native_capture()?;
                    let is_vdisp = matches!(
                        instance.controller_config,
                        Some(crate::commands::types::ControllerConfig::AndroidNative { .. })
                    ) && instance
                        .android_native_backend
                        .as_deref()
                        .is_none_or(|b| b.eq_ignore_ascii_case("VIRTUAL_SHIZUKU"));
                    let tasker_running = instance.tasker.as_ref().is_some_and(|t| t.running());
                    let controller = instance
                        .controller
                        .as_ref()
                        .ok_or_else(|| "Controller unavailable".to_string())?
                        .clone();
                    (
                        controller,
                        is_vdisp,
                        tasker_running,
                        instance.controller_config.clone(),
                        instance.android_native_backend.clone(),
                    )
                };

                // API-01: When `fresh == true`, bypass cached_image() fast-path and force a live
                // screencap so modal/story transitions never return stale cached frames.
                let mut bytes = if tasker_running && !fresh {
                    match controller.cached_image() {
                        Ok(buffer) => buffer.to_vec().unwrap_or_default(),
                        Err(_) => Vec::new(),
                    }
                } else {
                    Vec::new()
                };

                if bytes.is_empty() {
                    #[cfg(target_os = "android")]
                    crate::fgaa_android_host::nudge_local_shizuku_preview(5_000);

                    if let Ok(job_id) = controller.post_screencap() {
                        let _ = controller.wait(job_id);
                    }

                    let buffer = controller.cached_image().map_err(|e| e.to_string())?;
                    bytes = buffer
                        .to_vec()
                        .ok_or_else(|| "Failed to convert image buffer".to_string())?;
                }
                if bytes.is_empty() {
                    return Err("No image data available".to_string());
                }

                let inferred_backend = android_backend
                    .as_deref()
                    .map(|b| b.trim().to_ascii_lowercase())
                    .filter(|s| !s.is_empty())
                    .or_else(|| controller_kind_name(ctrl_cfg.as_ref()));

                #[cfg(not(target_os = "android"))]
                let (pkg_ok, win_ok) = match ctrl_cfg {
                    Some(crate::commands::types::ControllerConfig::Adb { .. }) => (
                        detect_adb_foreground_fgo_package(&controller).is_some(),
                        true,
                    ),
                    Some(crate::commands::types::ControllerConfig::Win32 { handle, .. }) => {
                        #[cfg(windows)]
                        {
                            (true, verify_win32_target_foreground(handle.get()).is_ok())
                        }
                        #[cfg(not(windows))]
                        {
                            let _ = handle;
                            (true, true)
                        }
                    }
                    _ => (true, true),
                };
                #[cfg(target_os = "android")]
                let (pkg_ok, win_ok) = {
                    let _ = ctrl_cfg;
                    (true, true)
                };

                Ok::<(Vec<u8>, bool, bool, bool, Option<String>), String>((
                    bytes,
                    is_virtual,
                    pkg_ok,
                    win_ok,
                    inferred_backend,
                ))
            })
            .await
            .map_err(|e| DispatchError::Unavailable(e.to_string()))?
            .map_err(DispatchError::Unavailable)?;

            let (width, height) = read_png_dimensions(&png_bytes).unwrap_or((0, 0));

            // RC-03 / RC-11: Populate Gate 4 safety fields truthfully from live deviceHealth.
            let (
                final_is_virtual,
                expected_display_id,
                actual_display_id,
                screen_locked,
                foreground_guard_active,
                game_package_matched,
            ) = if let Some(ref h) = live_health {
                let transport_virtual = h
                    .transport_kind
                    .as_deref()
                    .is_some_and(|t| t.to_ascii_lowercase().contains("virtual"));
                let transport_local = h
                    .transport_kind
                    .as_deref()
                    .is_some_and(|t| t.to_ascii_lowercase().contains("local"));
                let is_virt = if transport_virtual {
                    true
                } else if transport_local {
                    false
                } else {
                    is_virtual_display && h.display_id.is_none_or(|d| d > 0)
                };
                let disp = h
                    .display_id
                    .or_else(|| android_fresh_meta.as_ref().and_then(|m| m.display_id))
                    .and_then(|d| u32::try_from(d).ok());
                let on_virtual_disp = is_virt && h.display_id.is_some_and(|d| d > 0);
                let locked = if on_virtual_disp {
                    false
                } else {
                    h.keyguard_locked.unwrap_or(false) || h.screen_on == Some(false)
                };
                let guard_active = h.capture_health_state.as_deref().is_some_and(|s| {
                    matches!(
                        s.to_ascii_lowercase().as_str(),
                        "foreground_blocked"
                            | "guard_active"
                            | "screen_locked"
                            | "stopped"
                            | "error"
                    )
                });
                let pkg_matched = h.game_process_alive.unwrap_or(desktop_pkg_matched);
                (is_virt, disp, disp, locked, guard_active, pkg_matched)
            } else {
                let disp = android_fresh_meta
                    .as_ref()
                    .and_then(|m| m.display_id)
                    .and_then(|d| u32::try_from(d).ok());
                (
                    is_virtual_display,
                    disp,
                    disp,
                    false,
                    false,
                    desktop_pkg_matched,
                )
            };

            #[cfg(any(target_os = "android", test))]
            let (native_seq, native_published_ms) = crate::fgaa_android_frames::native_snapshot()
                .map(|s| (Some(s.sequence), Some(s.published_at_ms)))
                .unwrap_or((None, None));
            #[cfg(not(any(target_os = "android", test)))]
            let (native_seq, native_published_ms): (Option<i64>, Option<i64>) = (None, None);

            let now = Utc::now();
            let now_ms = now.timestamp_millis();
            let frame_sequence = android_fresh_meta
                .as_ref()
                .and_then(|m| m.frame_sequence)
                .or(native_seq);
            let frame_age_ms = android_fresh_meta
                .as_ref()
                .and_then(|m| m.age_ms)
                .map(|age| age.max(0))
                .or_else(|| {
                    android_fresh_meta
                        .as_ref()
                        .and_then(|m| m.captured_at_ms)
                        .map(|ts| now_ms.saturating_sub(ts).max(0))
                })
                .or_else(|| native_published_ms.map(|ts| now_ms.saturating_sub(ts).max(0)))
                .or(Some(0));
            let capture_backend = android_fresh_meta
                .as_ref()
                .and_then(|m| m.capture_backend.clone())
                .or_else(|| {
                    live_health
                        .as_ref()
                        .and_then(|h| h.transport_kind.clone())
                        .map(|s| s.to_ascii_lowercase())
                })
                .or(inferred_backend);

            Ok(RawCapturedFrame {
                instance_id,
                run_id,
                connection_generation: conn_gen,
                expected_display_id,
                actual_display_id,
                is_virtual_display: final_is_virtual,
                fell_back_to_main_display: false,
                window_exclusive_confirmed: desktop_win_exclusive,
                screen_locked,
                foreground_guard_active,
                display_drifted: false,
                game_package_matched,
                captured_at: now,
                width,
                height,
                rgba_pixels: None,
                png_bytes: Some(png_bytes),
                frame_sequence,
                frame_age_ms,
                capture_backend,
            })
        })
    }

    fn dispatch_recovery_action(
        &self,
        instance_id: String,
        native_task_id: i64,
        command_id: String,
        expected_scene_epoch: u64,
        action: RecoveryActionKind,
        button_index: Option<u32>,
    ) -> BoxFuture<'_, Result<(), DispatchError>> {
        let (run_id, control_epoch) = self.current_run_meta(&instance_id);
        let app = self.current_app();
        let action_str = action.as_str().to_string();
        Box::pin(async move {
            #[cfg(target_os = "android")]
            {
                let _ = app;
                let receipt = crate::fgaa_android_runtime::dispatch_recovery_action_direct(
                    &instance_id,
                    native_task_id,
                    &command_id,
                    &run_id,
                    control_epoch,
                    expected_scene_epoch,
                    &action_str,
                    button_index,
                )
                .await
                .map_err(DispatchError::Unavailable)?;
                if receipt.accepted {
                    Ok(())
                } else {
                    Err(DispatchError::Rejected(
                        receipt
                            .reason
                            .unwrap_or_else(|| "Android engine rejected recovery action".into()),
                    ))
                }
            }
            #[cfg(not(target_os = "android"))]
            {
                tokio::task::spawn_blocking(move || {
                    crate::commands::maa_agent::send_fga_recovery_action(
                        &app,
                        &instance_id,
                        native_task_id,
                        &command_id,
                        &run_id,
                        control_epoch,
                        expected_scene_epoch,
                        &action_str,
                        button_index,
                    )
                })
                .await
                .map_err(|e| DispatchError::Unavailable(e.to_string()))?
                .map_err(DispatchError::Unavailable)
            }
        })
    }

    fn dispatch_fallback_input(
        &self,
        instance_id: String,
        _command_id: String,
        input: ValidatedFallbackInput,
    ) -> BoxFuture<'_, Result<Value, DispatchError>> {
        #[cfg(target_os = "android")]
        let app = self.current_app();
        let maa_state = Arc::clone(&self.maa_state);
        Box::pin(async move {
            #[cfg(target_os = "android")]
            {
                // RC-03: Auto-bind Android native controller if unbound so activeInputGeneration(session) > 0.
                let needs_bind = {
                    let instances = maa_state
                        .instances
                        .lock()
                        .map_err(|e| DispatchError::Unavailable(format!("DISPATCH_FAILED: {e}")))?;
                    instances.get(&instance_id).map_or(true, |inst| {
                        !inst.controller_connected() || inst.validate_native_capture().is_err()
                    })
                };
                if needs_bind {
                    ensure_android_native_controller_bound(&app, &maa_state, &instance_id, None)
                        .await
                        .map_err(|e| DispatchError::Unavailable(format!("DISPATCH_FAILED: {e}")))?;
                }
                let payload = input.to_android_payload();
                let resp = crate::fgaa_android_runtime::dispatch_fallback_input_direct(&payload)
                    .await
                    .map_err(|e| DispatchError::Unavailable(format!("DISPATCH_FAILED: {e}")))?;
                if resp.ok && resp.accepted && resp.code == "OK" {
                    return Ok(resp.raw);
                }
                match resp.code.as_str() {
                    "UNSAFE_INPUT_CONTEXT" => Err(DispatchError::Rejected(format!(
                        "UNSAFE_INPUT_CONTEXT: {}",
                        resp.message
                    ))),
                    "VIRTUAL_DISPLAY_UNAVAILABLE" => Err(DispatchError::Rejected(format!(
                        "VIRTUAL_DISPLAY_UNAVAILABLE: {}",
                        resp.message
                    ))),
                    "INVALID_INPUT" => Err(DispatchError::InvalidInput(resp.message)),
                    "DISPATCH_FAILED" => Err(DispatchError::Unavailable(format!(
                        "DISPATCH_FAILED: {}",
                        resp.message
                    ))),
                    other => Err(DispatchError::Unavailable(format!(
                        "DISPATCH_FAILED: {other}: {}",
                        resp.message
                    ))),
                }
            }
            #[cfg(not(target_os = "android"))]
            {
                tokio::task::spawn_blocking(move || {
                    dispatch_desktop_fallback_input(&maa_state, &instance_id, &input)
                })
                .await
                .map_err(|e| DispatchError::Unavailable(format!("DISPATCH_FAILED: {e}")))?
            }
        })
    }

    fn dispatch_launch_game(
        &self,
        instance_id: String,
        req: LaunchGameRequest,
    ) -> BoxFuture<'_, Result<LaunchGameOutcome, DispatchError>> {
        let app = self.current_app();
        let maa_state = Arc::clone(&self.maa_state);
        Box::pin(async move {
            #[cfg(target_os = "android")]
            {
                if req.force_recreate {
                    let has_running = {
                        let instances = maa_state.instances.lock().map_err(|e| {
                            DispatchError::Structured {
                                status: 503,
                                code: "LAUNCH_FAILED".into(),
                                message: e.to_string(),
                                missing_permissions: Vec::new(),
                            }
                        })?;
                        instances.values().any(|inst| {
                            matches!(
                                inst.controller_config,
                                Some(crate::commands::types::ControllerConfig::AndroidNative { .. })
                            ) && inst.is_running()
                        })
                    };
                    if has_running {
                        return Err(DispatchError::Structured {
                            status: 409,
                            code: "TASK_RUNNING".into(),
                            message: "Stop the running task before forceRecreate virtual display".into(),
                            missing_permissions: Vec::new(),
                        });
                    }
                    let cleared =
                        crate::fgaa_android_runtime::clear_idle_android_native_bindings_in_state(
                            &maa_state,
                        );
                    for session in cleared {
                        let _ = crate::fgaa_android_runtime::revoke_input(session);
                    }
                }
                let payload = crate::fgaa_android_runtime::build_launch_game_direct_payload(
                    req.mode.as_str(),
                    req.backend.as_deref(),
                    req.server.as_deref(),
                    req.package_name.as_deref(),
                    req.force_recreate,
                );
                let resp = crate::fgaa_android_runtime::launch_game_direct(&payload)
                    .await
                    .map_err(|e| DispatchError::Structured {
                        status: 503,
                        code: "LAUNCH_FAILED".into(),
                        message: e,
                        missing_permissions: Vec::new(),
                    })?;

                if !resp.ok {
                    let status = match resp.code.as_str() {
                        "INVALID_MODE" | "INVALID_BACKEND" | "INVALID_GAME_PACKAGE" => 422,
                        "TASK_RUNNING" => 409,
                        "MISSING_PERMISSIONS"
                        | "VIRTUAL_DISPLAY_UNAVAILABLE"
                        | "GAME_NOT_INSTALLED"
                        | "LAUNCH_FAILED" => 503,
                        _ => 503,
                    };
                    return Err(DispatchError::Structured {
                        status,
                        code: resp.code,
                        message: resp.message,
                        missing_permissions: resp.missing_permissions,
                    });
                }

                // Immediately ensure MaaFramework + instance exist and bind MAA native controller
                // on `maa_state.instances[instance_id]` to the returned `captureSession` so
                // `screenshot` & `start_batch` work immediately after `launch_game` even on cold start.
                let mut controller_bound = false;
                if let Some(session_id) = resp.capture_session.filter(|&s| s >= 0) {
                    controller_bound = ensure_android_native_controller_bound(
                        &app,
                        &maa_state,
                        &instance_id,
                        Some(session_id),
                    )
                    .await
                    .map_err(|error| {
                        if error.contains("Stop the running task") {
                            DispatchError::Structured {
                                status: 409,
                                code: "TASK_RUNNING".into(),
                                message: error,
                                missing_permissions: Vec::new(),
                            }
                        } else {
                            DispatchError::Structured {
                                status: 503,
                                code: "LAUNCH_FAILED".into(),
                                message: format!("Controller auto-bind failed: {error}"),
                                missing_permissions: Vec::new(),
                            }
                        }
                    })?;
                }

                Ok(LaunchGameOutcome {
                    ok: true,
                    code: resp.code,
                    message: resp.message,
                    requested_mode: req.mode,
                    effective_mode: resp
                        .effective_mode
                        .unwrap_or_else(|| req.mode.as_str().to_string()),
                    backend: resp.backend.unwrap_or_else(|| "android_native".into()),
                    reused: resp.reused,
                    overlay_shown: resp.overlay_shown,
                    package_name: resp.package_name.or(req.package_name),
                    server: resp.server.or(req.server),
                    display_id: resp.display_id,
                    capture_session: resp.capture_session,
                    width: resp.width,
                    height: resp.height,
                    controller_bound,
                    terminal_entry_status: None,
                    detected_screen: None,
                })
            }
            #[cfg(not(target_os = "android"))]
            {
                let _ = app;
                if req.mode == LaunchGameMode::Virtual {
                    return Err(DispatchError::Structured {
                        status: 422,
                        code: "UNSUPPORTED_MODE".into(),
                        message: "Background virtual display mode ('virtual') is only supported on Android".into(),
                        missing_permissions: Vec::new(),
                    });
                }
                tokio::task::spawn_blocking(move || {
                    dispatch_desktop_adb_launch_game(&maa_state, &instance_id, &req)
                })
                .await
                .map_err(|e| DispatchError::Structured {
                    status: 503,
                    code: "LAUNCH_FAILED".into(),
                    message: e.to_string(),
                    missing_permissions: Vec::new(),
                })?
            }
        })
    }

    fn dispatch_start_batch(
        &self,
        instance_id: String,
        plan: ValidatedBatchLaunchPlan,
    ) -> BoxFuture<'_, Result<BatchStartOutcome, DispatchError>> {
        let app = self.current_app();
        let maa_state = Arc::clone(&self.maa_state);
        let runtime = Arc::clone(&self.runtime);
        Box::pin(async move {
            // Cold-start readiness: ensure MaaFramework is initialized & instance exists BEFORE
            // resource prewarm or task submission.
            crate::commands::maa_core::ensure_maa_ready_and_instance(
                &app,
                &maa_state,
                &instance_id,
            )
            .await
            .map_err(DispatchError::Unavailable)?;

            // On Android, auto-bind an active native capture session if not bound yet.
            #[cfg(target_os = "android")]
            {
                let needs_bind = {
                    let instances = maa_state
                        .instances
                        .lock()
                        .map_err(|e| DispatchError::Unavailable(e.to_string()))?;
                    instances.get(&instance_id).map_or(true, |inst| {
                        !inst.controller_connected() || inst.validate_native_capture().is_err()
                    })
                };
                if needs_bind {
                    ensure_android_native_controller_bound(&app, &maa_state, &instance_id, None)
                        .await
                        .map_err(DispatchError::Unavailable)?;
                }
            }

            let inst_clone = instance_id.clone();
            let app_clone = app.clone();
            let maa_clone = Arc::clone(&maa_state);
            let sq_policy = runtime.get_sq_policy();
            let storage_root = runtime.paths.storage_root.clone();

            tokio::task::spawn_blocking(move || {
                // 1. Auto-prewarm resource bundle if unloaded (fixes Issue #23).
                let prewarmed = crate::commands::maa_agent::auto_prewarm_resource_for_instance(
                    &app_clone,
                    &maa_clone,
                    &inst_clone,
                    None,
                )
                .map_err(DispatchError::Unavailable)?;

                // 2. Resolve server BEFORE loading global-settings.json (RC-10: reads `"values"` + `serverOverrides`).
                let server_str = plan
                    .live_battle_entry
                    .get("battle_config_server")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Cn");
                let globals_val = load_effective_globals_for_server(&storage_root, server_str);

                let allowed_res_wire: Vec<&'static str> = plan
                    .effective_allowed_resources
                    .iter()
                    .map(|r| match r {
                        super::budget::RefillResource::Copper => "Copper",
                        super::budget::RefillResource::Bronze => "Bronze",
                        super::budget::RefillResource::Silver => "Silver",
                        super::budget::RefillResource::Gold => "Gold",
                        super::budget::RefillResource::Sq => "SQ",
                    })
                    .collect();
                let opts = &plan.launcher_options;

                let launcher = json!({
                    "battle_config": plan.policy.preset_id,
                    "refill_resource": opts.refill_resource,
                    "refill_count": opts.refill_count,
                    "wait_for_ap_regeneration": opts.wait_for_ap_regeneration,
                    "should_limit_runs": opts.should_limit_runs,
                    "limit_runs": opts.limit_runs,
                    "should_limit_mats": opts.should_limit_mats,
                    "limit_mats": opts.limit_mats,
                    "should_limit_ces": opts.should_limit_ces,
                    "limit_ces": opts.limit_ces,
                    "navigate_quest": opts.navigate_quest,
                });

                let pipeline_override = json!({
                    "FGAA_Battle": {
                        "custom_action_param": {
                            "protocol": 1,
                            "taskId": plan.policy.batch_id,
                            "mode": "Battle",
                            "server": server_str,
                            "launcher": launcher,
                            "battleConfig": plan.live_battle_entry,
                            "globals": globals_val,
                            "externalManaged": true,
                            "resourceBudget": {
                                "maxRefills": plan.effective_max_refills,
                                "allowedResources": allowed_res_wire,
                                "sqPolicy": {
                                    "allowSqRefill": sq_policy.allow_sq_refill,
                                }
                            }
                        }
                    }
                })
                .to_string();

                let native_task_id = crate::commands::maa_core::run_task_with_policy(
                    &app_clone,
                    &maa_clone,
                    &inst_clone,
                    "FGAA_Battle",
                    &pipeline_override,
                    None,
                    true,
                )
                .map_err(DispatchError::Unavailable)?;

                Ok(BatchStartOutcome {
                    batch_id: plan.policy.batch_id,
                    prewarmed_resource: prewarmed,
                    native_task_id,
                    run_id: None,
                })
            })
            .await
            .map_err(|e| DispatchError::Unavailable(e.to_string()))?
        })
    }

    fn dispatch_offline_simulation(
        &self,
        sim_payload: Value,
    ) -> BoxFuture<'_, Result<Value, DispatchError>> {
        let app = self.current_app();
        Box::pin(async move {
            // Path A (Desktop): try local headless `node` executing `laplace-worker.js` first.
            let payload_for_node = sim_payload.clone();
            let node_res = tokio::task::spawn_blocking(move || {
                crate::commands::maa_agent::invoke_node_laplace_simulation(&payload_for_node, 20)
            })
            .await
            .map_err(|e| format!("SIMULATOR_UNAVAILABLE: {e}"))
            .and_then(|r| r);

            match node_res {
                Ok(val) => return Ok(val),
                Err(err) if !err.starts_with("SIMULATOR_UNAVAILABLE:") => {
                    return Err(DispatchError::Rejected(err));
                }
                Err(_) => {}
            }

            // Path B (Desktop/Android fallback when UI WebView is active): emit `fgaa-agent-sim-request`.
            invoke_webview_laplace_simulation(&app, sim_payload, 10)
                .await
                .map_err(|err| {
                    if err.starts_with("SIMULATOR_EXECUTION_ERROR:") {
                        DispatchError::Rejected(err)
                    } else {
                        DispatchError::Unavailable(err)
                    }
                })
        })
    }

    fn inspect_runtime_diagnostics(
        &self,
        instance_id: String,
    ) -> BoxFuture<'_, Result<Value, DispatchError>> {
        let maa_state = Arc::clone(&self.maa_state);
        Box::pin(async move {
            #[cfg(target_os = "android")]
            {
                let _ = (maa_state, instance_id);
                crate::fgaa_android_runtime::runtime_diagnostics_direct()
                    .await
                    .map_err(DispatchError::Unavailable)
            }
            #[cfg(not(target_os = "android"))]
            {
                let uptime_secs = PROCESS_STARTED_AT
                    .get_or_init(std::time::Instant::now)
                    .elapsed()
                    .as_secs();
                let capture_backend = maa_state.instances.lock().ok().and_then(|instances| {
                    instances
                        .get(&instance_id)
                        .and_then(|inst| controller_kind_name(inst.controller_config.as_ref()))
                });
                let diag = tokio::task::spawn_blocking(move || {
                    let pid = sysinfo::Pid::from_u32(std::process::id());
                    let mut sys = sysinfo::System::new();
                    sys.refresh_processes_specifics(
                        sysinfo::ProcessesToUpdate::Some(&[pid]),
                        true,
                        sysinfo::ProcessRefreshKind::new().with_memory(),
                    );
                    let rss_mib = sys
                        .process(pid)
                        .map(|p| (p.memory() as f64) / 1_048_576.0);
                    let (user_secs, sys_secs) = query_desktop_process_cpu_secs();
                    json!({
                        "observedAt": Utc::now().to_rfc3339(),
                        "processUptimeSecs": uptime_secs,
                        "captureBackend": capture_backend,
                        "surfaceDirect": Value::Null,
                        "captureSize": Value::Null,
                        "displaySize": Value::Null,
                        "captureCounters": Value::Null,
                        "memoryMiB": {
                            "pssTotal": Value::Null,
                            "rssTotal": rss_mib,
                            "nativeHeapPss": Value::Null,
                            "dalvikHeapPss": Value::Null,
                            "graphicsPss": Value::Null,
                            "swapPss": Value::Null
                        },
                        "cpu": {
                            "processUserSecs": user_secs,
                            "processSysSecs": sys_secs,
                            "topThreads": []
                        },
                        "smapsTopBuckets": Value::Null,
                        "nativeAllocator": Value::Null,
                        "recentLogTail": []
                    })
                })
                .await
                .map_err(|e| DispatchError::Unavailable(e.to_string()))?;
                Ok(diag)
            }
        })
    }

    fn dispatch_adjust_batch_quota(
        &self,
        instance_id: String,
        native_task_id: i64,
        command_id: String,
        limit_runs: Option<u32>,
        refill_count: Option<u32>,
    ) -> BoxFuture<'_, Result<(), DispatchError>> {
        let (run_id, control_epoch) = self.current_run_meta(&instance_id);
        let app = self.current_app();
        Box::pin(async move {
            #[cfg(target_os = "android")]
            {
                let _ = app;
                let receipt = crate::fgaa_android_runtime::adjust_batch_quota_direct(
                    &instance_id,
                    native_task_id,
                    &command_id,
                    &run_id,
                    control_epoch,
                    limit_runs,
                    refill_count,
                )
                .await
                .map_err(DispatchError::Unavailable)?;
                if receipt.accepted {
                    Ok(())
                } else {
                    Err(DispatchError::Rejected(
                        receipt
                            .reason
                            .unwrap_or_else(|| "adjustBatchQuota rejected by engine".into()),
                    ))
                }
            }
            #[cfg(not(target_os = "android"))]
            {
                crate::commands::maa_agent::send_fga_adjust_batch_quota(
                    &app,
                    &instance_id,
                    native_task_id,
                    &command_id,
                    &run_id,
                    control_epoch,
                    limit_runs,
                    refill_count,
                )
                .map_err(DispatchError::Unavailable)
            }
        })
    }

    fn dispatch_screensaver(
        &self,
        _instance_id: String,
        enabled: bool,
    ) -> BoxFuture<'_, Result<Value, DispatchError>> {
        Box::pin(async move {
            #[cfg(target_os = "android")]
            {
                let resp = crate::fgaa_android_runtime::set_screensaver_direct(enabled)
                    .await
                    .map_err(|e| DispatchError::Structured {
                        status: 503,
                        code: "SCREENSAVER_UNAVAILABLE".into(),
                        message: e,
                        missing_permissions: Vec::new(),
                    })?;
                if resp.ok {
                    Ok(json!({
                        "ok": true,
                        "enabled": enabled,
                        "screensaverActive": resp.screensaver_active,
                        "canActivate": resp.can_activate,
                        "displayId": resp.display_id,
                        "lastExitReason": resp.last_exit_reason,
                        "message": resp.message,
                    }))
                } else {
                    let raw_code = resp
                        .code
                        .as_deref()
                        .unwrap_or("VIRTUAL_DISPLAY_NOT_ACTIVE");
                    let (status, norm_code) = match raw_code {
                        "VIRTUAL_DISPLAY_NOT_ACTIVE" | "VIRTUAL_DISPLAY_INACTIVE" => {
                            (409, "VIRTUAL_DISPLAY_NOT_ACTIVE")
                        }
                        "MAIN_ACTIVITY_NOT_VISIBLE" | "ACTIVE_FAULT" => (409, raw_code),
                        "INVALID_PAYLOAD" => (422, raw_code),
                        _ => (409, raw_code),
                    };
                    Err(DispatchError::Structured {
                        status,
                        code: norm_code.to_string(),
                        message: resp.message,
                        missing_permissions: Vec::new(),
                    })
                }
            }
            #[cfg(not(target_os = "android"))]
            {
                let _ = enabled;
                Err(DispatchError::Structured {
                    status: 422,
                    code: "UNSUPPORTED_PLATFORM".into(),
                    message: "In-app virtual display screensaver is only supported on Android"
                        .into(),
                    missing_permissions: Vec::new(),
                })
            }
        })
    }

    fn dispatch_skip_story(
        &self,
        instance_id: String,
    ) -> BoxFuture<'_, Result<SkipStoryOutcome, DispatchError>> {
        let app = self.current_app();
        let maa_state = Arc::clone(&self.maa_state);
        let runtime = Arc::clone(&self.runtime);
        Box::pin(async move {
            crate::commands::maa_core::ensure_maa_ready_and_instance(
                &app,
                &maa_state,
                &instance_id,
            )
            .await
            .map_err(DispatchError::Unavailable)?;

            #[cfg(target_os = "android")]
            {
                let needs_bind = {
                    let instances = maa_state
                        .instances
                        .lock()
                        .map_err(|e| DispatchError::Unavailable(e.to_string()))?;
                    instances.get(&instance_id).map_or(true, |inst| {
                        !inst.controller_connected() || inst.validate_native_capture().is_err()
                    })
                };
                if needs_bind {
                    ensure_android_native_controller_bound(&app, &maa_state, &instance_id, None)
                        .await
                        .map_err(DispatchError::Unavailable)?;
                }
            }

            let mut rx = runtime.snapshots.subscribe();
            let snap_before = runtime
                .snapshots
                .get_snapshot(&instance_id, Some(&runtime.arbiter));
            let server_str = snap_before
                .region
                .clone()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "Cn".to_string());
            let globals_val =
                load_effective_globals_for_server(&runtime.paths.storage_root, &server_str);

            let inst_submit = instance_id.clone();
            let app_submit = app.clone();
            let maa_submit = Arc::clone(&maa_state);
            let skip_task_id = tokio::task::spawn_blocking(move || {
                crate::commands::maa_agent::auto_prewarm_resource_for_instance(
                    &app_submit,
                    &maa_submit,
                    &inst_submit,
                    None,
                )
                .map_err(DispatchError::Unavailable)?;

                let pipeline_override = json!({
                    "FGAA_RUN": {
                        "custom_action_param": {
                            "protocol": 1,
                            "taskId": "agent-skip-story",
                            "mode": "SkipStory",
                            "server": server_str,
                            "globals": globals_val,
                            "launcher": {},
                            "battleConfig": {}
                        }
                    }
                })
                .to_string();

                crate::commands::maa_core::run_task_with_policy(
                    &app_submit,
                    &maa_submit,
                    &inst_submit,
                    "FGAA_RUN",
                    &pipeline_override,
                    None,
                    true,
                )
                .map_err(DispatchError::Unavailable)
            })
            .await
            .map_err(|e| DispatchError::Unavailable(e.to_string()))??;

            let deadline = tokio::time::Instant::now() + Duration::from_secs(12);
            let mut finished_summary: Option<Value> = None;
            let mut timed_out = true;

            while tokio::time::Instant::now() < deadline {
                let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                match tokio::time::timeout(remaining.min(Duration::from_millis(400)), rx.recv())
                    .await
                {
                    Ok(Ok(evt)) => {
                        if evt.instance_id == instance_id
                            && evt.native_task_id == skip_task_id
                            && evt.event_type == "finished"
                        {
                            finished_summary = Some(evt.summary);
                            timed_out = false;
                            break;
                        }
                    }
                    Ok(Err(_)) => break,
                    Err(_) => {
                        let still_running = maa_state
                            .instances
                            .lock()
                            .ok()
                            .and_then(|m| m.get(&instance_id).map(|i| i.is_running()))
                            .unwrap_or(false);
                        if !still_running {
                            timed_out = false;
                            break;
                        }
                    }
                }
            }

            if timed_out {
                let app_cancel = app.clone();
                let maa_cancel = Arc::clone(&maa_state);
                let inst_cancel = instance_id.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    let _ = crate::commands::maa_core::stop_task_internal(
                        &app_cancel,
                        &maa_cancel,
                        &inst_cancel,
                        false,
                    );
                })
                .await;
                return Err(DispatchError::Structured {
                    status: 503,
                    code: "SKIP_STORY_TIMEOUT".into(),
                    message: "SkipStory task timed out after 12s".into(),
                    missing_permissions: Vec::new(),
                });
            }

            let summary = finished_summary.unwrap_or_else(|| json!({}));
            let reason = summary
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or("");
            let skipped = summary
                .get("skipped")
                .and_then(Value::as_bool)
                .unwrap_or(reason == "story_skipped");

            if matches!(reason, "not_on_story_screen" | "skip_confirm_not_verified") || !skipped {
                return Err(DispatchError::Structured {
                    status: 409,
                    code: "SKIP_BUTTON_NOT_FOUND".into(),
                    message: if reason == "skip_confirm_not_verified" {
                        "Story skip confirmation dialog could not be verified; aborted without confirming"
                            .into()
                    } else {
                        "Verified top-right SKIP button not found on current screen; aborted with zero clicks"
                            .into()
                    },
                    missing_permissions: Vec::new(),
                });
            }

            let previous_screen_kind = summary
                .get("previousScreenKind")
                .and_then(Value::as_str)
                .map(String::from);
            let screen_kind = summary
                .get("screenKind")
                .and_then(Value::as_str)
                .map(String::from);
            let detected_mode = summary
                .get("detectedMode")
                .and_then(Value::as_str)
                .map(String::from);
            let quest_entries = summary
                .get("questEntries")
                .and_then(|v| serde_json::from_value::<Vec<QuestEntryInfo>>(v.clone()).ok())
                .unwrap_or_default();

            Ok(SkipStoryOutcome {
                ok: true,
                skipped: true,
                previous_screen_kind,
                screen_kind,
                detected_mode,
                quest_entries,
                observed_at: Utc::now(),
            })
        })
    }
}

#[cfg(all(not(target_os = "android"), windows))]
fn query_desktop_process_cpu_secs() -> (Option<f64>, Option<f64>) {
    use windows::Win32::Foundation::FILETIME;
    use windows::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes};

    let mut creation = FILETIME::default();
    let mut exit = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    let ok = unsafe {
        GetProcessTimes(
            GetCurrentProcess(),
            &mut creation,
            &mut exit,
            &mut kernel,
            &mut user,
        )
        .is_ok()
    };
    if !ok {
        return (None, None);
    }
    let to_secs = |ft: FILETIME| -> f64 {
        let ticks = ((ft.dwHighDateTime as u64) << 32) | (ft.dwLowDateTime as u64);
        (ticks as f64) / 10_000_000.0
    };
    (Some(to_secs(user)), Some(to_secs(kernel)))
}

#[cfg(all(not(target_os = "android"), not(windows)))]
fn query_desktop_process_cpu_secs() -> (Option<f64>, Option<f64>) {
    (None, None)
}

fn read_png_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 24 || &bytes[0..8] != b"\x89PNG\r\n\x1a\n" || &bytes[12..16] != b"IHDR" {
        return None;
    }
    let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    Some((w, h))
}

#[cfg(any(not(target_os = "android"), test))]
fn map_normalized_coord_to_pixel(norm: f64, dim: i32) -> i32 {
    let max_idx = (dim - 1).max(0);
    ((norm.clamp(0.0, 1.0) * f64::from(max_idx)).round() as i32).clamp(0, max_idx)
}

/// Extracts a supported FGO package from `dumpsys window windows` or `dumpsys activity activities`
/// output, inspecting ONLY active focus/resumed lines so background tasks never false-positive.
#[cfg(any(not(target_os = "android"), test))]
fn extract_foreground_fgo_package_from_dumpsys(output: &str) -> Option<&'static str> {
    for line in output.lines() {
        let trimmed = line.trim();
        let is_focus_line = trimmed.contains("mCurrentFocus")
            || trimmed.contains("mFocusedApp")
            || trimmed.contains("mResumedActivity")
            || trimmed.contains("topResumedActivity")
            || trimmed.contains("ResumedActivity");
        if !is_focus_line {
            continue;
        }
        // Extract `<package>/<activity>` tokens from the focused/resumed line.
        for token in trimmed.split(|c: char| {
            c.is_whitespace() || matches!(c, '{' | '}' | '(' | ')' | '[' | ']' | ',' | ';')
        }) {
            if let Some((pkg, _activity)) = token.split_once('/') {
                let candidate = pkg.trim();
                if let Some(&matched) = SUPPORTED_FGO_PACKAGES.iter().find(|&&p| p == candidate) {
                    return Some(matched);
                }
            }
        }
    }
    None
}

#[cfg(not(target_os = "android"))]
fn detect_adb_foreground_fgo_package(
    controller: &maa_framework::controller::Controller,
) -> Option<&'static str> {
    const QUERIES: &[&str] = &[
        "dumpsys window windows | grep -E 'mCurrentFocus|mFocusedApp'",
        "dumpsys activity activities | grep -E 'mResumedActivity|topResumedActivity|ResumedActivity'",
    ];
    for cmd in QUERIES {
        if let Ok(job_id) = controller.post_shell(cmd, 3_000) {
            let status = controller.wait(job_id);
            if status == maa_framework::MaaStatus::SUCCEEDED {
                if let Ok(output) = controller.shell_output() {
                    if let Some(pkg) = extract_foreground_fgo_package_from_dumpsys(&output) {
                        return Some(pkg);
                    }
                }
            }
        }
    }
    None
}

#[cfg(all(not(target_os = "android"), windows))]
fn verify_win32_target_foreground(handle_raw: u64) -> Result<(), String> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetAncestor, GetForegroundWindow, IsIconic, IsWindow, IsWindowVisible, GA_ROOT,
    };

    let hwnd = HWND(handle_raw as usize as *mut core::ffi::c_void);
    unsafe {
        if !IsWindow(Some(hwnd)).as_bool() {
            return Err("Target Win32 window handle is invalid".into());
        }
        if !IsWindowVisible(hwnd).as_bool() {
            return Err("Target Win32 window is not visible".into());
        }
        if IsIconic(hwnd).as_bool() {
            return Err("Target Win32 window is minimized".into());
        }
        let fg = GetForegroundWindow();
        if fg.0.is_null() {
            return Err("No active foreground Win32 window".into());
        }
        let target_root = GetAncestor(hwnd, GA_ROOT);
        let fg_root = GetAncestor(fg, GA_ROOT);
        let matches_foreground = fg == hwnd
            || (!target_root.0.is_null() && target_root == fg_root)
            || (!target_root.0.is_null() && target_root == fg)
            || (!fg_root.0.is_null() && fg_root == hwnd);
        if !matches_foreground {
            return Err("Target Win32 window is not in the foreground".into());
        }
    }
    Ok(())
}

#[cfg(not(target_os = "android"))]
fn resolve_desktop_controller_dimensions(
    controller: &maa_framework::controller::Controller,
) -> Result<(i32, i32), String> {
    // C6: Read buffer.width()/height() directly instead of buffer.to_vec() (which triggers a full
    // C++ PNG encode!). Prefer cached_image() dimensions because MaaControllerPostClick/Swipe
    // coordinates operate in cached_image's scaled space, falling back to controller.resolution().
    if let Ok(buffer) = controller.cached_image() {
        let (w, h) = (buffer.width(), buffer.height());
        if w > 0 && h > 0 {
            return Ok((w, h));
        }
    }
    if let Ok((w, h)) = controller.resolution() {
        if w > 0 && h > 0 {
            return Ok((w, h));
        }
    }
    if let Ok(cap_id) = controller.post_screencap() {
        let _ = controller.wait(cap_id);
    }
    if let Ok(buffer) = controller.cached_image() {
        let (w, h) = (buffer.width(), buffer.height());
        if w > 0 && h > 0 {
            return Ok((w, h));
        }
    }
    if let Ok((w, h)) = controller.resolution() {
        if w > 0 && h > 0 {
            return Ok((w, h));
        }
    }
    Err("Controller screen dimensions are unavailable".into())
}

#[cfg(any(not(target_os = "android"), test))]
fn parse_installed_fgo_packages_from_pm_list(output: &str) -> Vec<&'static str> {
    let mut found = Vec::new();
    for line in output.lines() {
        let trimmed = line.trim();
        let raw_pkg = trimmed.strip_prefix("package:").unwrap_or(trimmed).trim();
        if let Some(&matched) = SUPPORTED_FGO_PACKAGES.iter().find(|&&p| p == raw_pkg) {
            if !found.contains(&matched) {
                found.push(matched);
            }
        }
    }
    found
}

#[cfg(not(target_os = "android"))]
fn resolve_desktop_adb_fgo_package(
    controller: &maa_framework::controller::Controller,
    requested_package: Option<&str>,
    requested_server: Option<&str>,
) -> Result<&'static str, DispatchError> {
    let installed_output = controller
        .post_shell("pm list packages", 5_000)
        .ok()
        .filter(|&job_id| controller.wait(job_id) == maa_framework::MaaStatus::SUCCEEDED)
        .and_then(|_| controller.shell_output().ok());
    let installed_fgo: Vec<&'static str> = installed_output
        .as_deref()
        .map(parse_installed_fgo_packages_from_pm_list)
        .unwrap_or_default();
    let has_pm_listing = installed_output
        .as_deref()
        .is_some_and(|raw| !raw.trim().is_empty());

    if let Some(explicit) = requested_package.map(str::trim).filter(|s| !s.is_empty()) {
        let canonical = canonical_fgo_package(explicit).ok_or_else(|| {
            DispatchError::Structured {
                status: 422,
                code: "INVALID_GAME_PACKAGE".into(),
                message: format!(
                    "Package '{explicit}' is not in the supported 15-package FGO whitelist"
                ),
                missing_permissions: Vec::new(),
            }
        })?;
        if has_pm_listing && !installed_fgo.contains(&canonical) {
            return Err(DispatchError::Structured {
                status: 503,
                code: "GAME_NOT_INSTALLED".into(),
                message: format!("Requested FGO package '{canonical}' is not installed on ADB device"),
                missing_permissions: Vec::new(),
            });
        }
        return Ok(canonical);
    }

    if let Some(server) = requested_server.map(str::trim).filter(|s| !s.is_empty()) {
        let candidates = fgo_packages_for_server(server);
        if let Some(&matched) = candidates.iter().find(|&&pkg| installed_fgo.contains(&pkg)) {
            return Ok(matched);
        }
        return Err(DispatchError::Structured {
            status: 503,
            code: "GAME_NOT_INSTALLED".into(),
            message: format!("No installed FGO package matching server '{server}' found on ADB device"),
            missing_permissions: Vec::new(),
        });
    }

    installed_fgo.first().copied().ok_or_else(|| {
        DispatchError::Structured {
            status: 503,
            code: "GAME_NOT_INSTALLED".into(),
            message: "No supported FGO package is installed on the connected ADB device".into(),
            missing_permissions: Vec::new(),
        }
    })
}

#[cfg(not(target_os = "android"))]
fn dispatch_desktop_adb_launch_game(
    maa_state: &MaaState,
    instance_id: &str,
    req: &LaunchGameRequest,
) -> Result<LaunchGameOutcome, DispatchError> {
    let _ = crate::commands::maa_core::ensure_instance_exists(maa_state, instance_id);
    let controller = {
        let instances = maa_state.instances.lock().map_err(|e| {
            DispatchError::Structured {
                status: 503,
                code: "LAUNCH_FAILED".into(),
                message: e.to_string(),
                missing_permissions: Vec::new(),
            }
        })?;
        let instance = instances.get(instance_id).ok_or_else(|| {
            DispatchError::Structured {
                status: 503,
                code: "CONTROLLER_NOT_CONNECTED".into(),
                message: "No active controller instance found".into(),
                missing_permissions: Vec::new(),
            }
        })?;
        if !instance.controller_connected() {
            return Err(DispatchError::Structured {
                status: 503,
                code: "CONTROLLER_NOT_CONNECTED".into(),
                message: "An active ADB controller connection is required to launch FGO on desktop"
                    .into(),
                missing_permissions: Vec::new(),
            });
        }
        if !matches!(
            instance.controller_config,
            Some(crate::commands::types::ControllerConfig::Adb { .. })
        ) {
            return Err(DispatchError::Structured {
                status: 503,
                code: "CONTROLLER_NOT_CONNECTED".into(),
                message: "Connected desktop controller is not an ADB controller".into(),
                missing_permissions: Vec::new(),
            });
        }
        instance
            .controller
            .as_ref()
            .ok_or_else(|| DispatchError::Structured {
                status: 503,
                code: "CONTROLLER_NOT_CONNECTED".into(),
                message: "ADB controller handle unavailable".into(),
                missing_permissions: Vec::new(),
            })?
            .clone()
    };

    let target_pkg = resolve_desktop_adb_fgo_package(
        &controller,
        req.package_name.as_deref(),
        req.server.as_deref(),
    )?;
    let resolved_server = fgo_server_for_package(target_pkg)
        .map(String::from)
        .or_else(|| req.server.clone());

    if let Some(fg) = detect_adb_foreground_fgo_package(&controller) {
        if fg == target_pkg {
            return Ok(LaunchGameOutcome {
                ok: true,
                code: "OK".into(),
                message: format!("FGO ({target_pkg}) is already in the foreground"),
                requested_mode: req.mode,
                effective_mode: "adb".into(),
                backend: "desktop_adb".into(),
                reused: true,
                overlay_shown: false,
                package_name: Some(target_pkg.to_string()),
                server: resolved_server,
                display_id: Some(0),
                capture_session: None,
                width: None,
                height: None,
                controller_bound: true,
                terminal_entry_status: None,
                detected_screen: None,
            });
        }
    }

    // `target_pkg` is strictly matched against `&'static str` SUPPORTED_FGO_PACKAGES.
    let monkey_cmd = format!("monkey -p {target_pkg} -c android.intent.category.LAUNCHER 1");
    let monkey_ok = match controller.post_shell(&monkey_cmd, 10_000) {
        Ok(job_id) if controller.wait(job_id) == maa_framework::MaaStatus::SUCCEEDED => {
            let out = controller.shell_output().unwrap_or_default();
            !out.contains("No activities found") && !out.contains("Aborted")
        }
        _ => false,
    };

    if !monkey_ok {
        let start_ok = match controller.post_start_app(target_pkg) {
            Ok(job_id) => controller.wait(job_id) == maa_framework::MaaStatus::SUCCEEDED,
            Err(_) => false,
        };
        if !start_ok {
            return Err(DispatchError::Structured {
                status: 503,
                code: "LAUNCH_FAILED".into(),
                message: format!("Failed to launch FGO package '{target_pkg}' via ADB"),
                missing_permissions: Vec::new(),
            });
        }
    }

    Ok(LaunchGameOutcome {
        ok: true,
        code: "OK".into(),
        message: format!("Launched FGO ({target_pkg}) via ADB"),
        requested_mode: req.mode,
        effective_mode: "adb".into(),
        backend: "desktop_adb".into(),
        reused: false,
        overlay_shown: false,
        package_name: Some(target_pkg.to_string()),
        server: resolved_server,
        display_id: Some(0),
        capture_session: None,
        width: None,
        height: None,
        controller_bound: true,
        terminal_entry_status: None,
        detected_screen: None,
    })
}

#[cfg(not(target_os = "android"))]
fn dispatch_desktop_fallback_input(
    maa_state: &MaaState,
    instance_id: &str,
    input: &ValidatedFallbackInput,
) -> Result<Value, DispatchError> {
    let _ = crate::commands::maa_core::ensure_instance_exists(maa_state, instance_id);
    let (controller, controller_config) = {
        let instances = maa_state
            .instances
            .lock()
            .map_err(|e| DispatchError::Unavailable(format!("DISPATCH_FAILED: {e}")))?;
        let instance = instances.get(instance_id).ok_or_else(|| {
            DispatchError::Unavailable("DISPATCH_FAILED: Controller disconnected".into())
        })?;
        if !instance.controller_connected() {
            return Err(DispatchError::Unavailable(
                "DISPATCH_FAILED: Controller disconnected".into(),
            ));
        }
        instance
            .validate_native_capture()
            .map_err(|e| DispatchError::Rejected(format!("UNSAFE_INPUT_CONTEXT: {e}")))?;
        let controller = instance
            .controller
            .as_ref()
            .ok_or_else(|| {
                DispatchError::Unavailable("DISPATCH_FAILED: Controller unavailable".into())
            })?
            .clone();
        (controller, instance.controller_config.clone())
    };

    let (backend, back_keycode, foreground_package) = match controller_config {
        Some(crate::commands::types::ControllerConfig::Adb { .. }) => {
            let Some(pkg) = detect_adb_foreground_fgo_package(&controller) else {
                return Err(DispatchError::Rejected(
                    "UNSAFE_INPUT_CONTEXT: Foreground ADB app is not a supported FGO package"
                        .into(),
                ));
            };
            ("desktop_adb", 4i32, Some(pkg.to_string()))
        }
        Some(crate::commands::types::ControllerConfig::Win32 { handle, .. }) => {
            #[cfg(windows)]
            {
                verify_win32_target_foreground(handle.get())
                    .map_err(|e| DispatchError::Rejected(format!("UNSAFE_INPUT_CONTEXT: {e}")))?;
                ("desktop_win32", 0x1Bi32, None)
            }
            #[cfg(not(windows))]
            {
                let _ = handle;
                return Err(DispatchError::Rejected(
                    "UNSAFE_INPUT_CONTEXT: Win32 controller foreground verification requires Windows"
                        .into(),
                ));
            }
        }
        _ => {
            return Err(DispatchError::Rejected(
                "UNSAFE_INPUT_CONTEXT: Guarded fallback input is only supported on ADB, Win32, and AndroidNative controllers"
                    .into(),
            ));
        }
    };

    match input.kind {
        FallbackInputKind::Tap => {
            let (width, height) = resolve_desktop_controller_dimensions(&controller)
                .map_err(|e| DispatchError::Unavailable(format!("DISPATCH_FAILED: {e}")))?;
            let px = map_normalized_coord_to_pixel(input.x.unwrap_or(0.0), width);
            let py = map_normalized_coord_to_pixel(input.y.unwrap_or(0.0), height);
            let job_id = controller
                .post_click(px, py)
                .map_err(|e| DispatchError::Unavailable(format!("DISPATCH_FAILED: {e}")))?;
            let status = controller.wait(job_id);
            if status != maa_framework::MaaStatus::SUCCEEDED {
                return Err(DispatchError::Unavailable(format!(
                    "DISPATCH_FAILED: Controller click failed with status {status:?}"
                )));
            }
            let mut out = json!({
                "ok": true,
                "accepted": true,
                "code": "OK",
                "backend": backend,
                "pixelX": px,
                "pixelY": py,
                "width": width,
                "height": height,
            });
            if let (Some(pkg), Some(obj)) = (foreground_package, out.as_object_mut()) {
                obj.insert("foregroundPackage".into(), json!(pkg));
            }
            Ok(out)
        }
        FallbackInputKind::Swipe => {
            let (width, height) = resolve_desktop_controller_dimensions(&controller)
                .map_err(|e| DispatchError::Unavailable(format!("DISPATCH_FAILED: {e}")))?;
            let px1 = map_normalized_coord_to_pixel(input.x1.unwrap_or(0.0), width);
            let py1 = map_normalized_coord_to_pixel(input.y1.unwrap_or(0.0), height);
            let px2 = map_normalized_coord_to_pixel(input.x2.unwrap_or(0.0), width);
            let py2 = map_normalized_coord_to_pixel(input.y2.unwrap_or(0.0), height);
            let duration_ms = input.duration_ms.unwrap_or(300) as i32;
            let job_id = controller
                .post_swipe(px1, py1, px2, py2, duration_ms)
                .map_err(|e| DispatchError::Unavailable(format!("DISPATCH_FAILED: {e}")))?;
            let status = controller.wait(job_id);
            if status != maa_framework::MaaStatus::SUCCEEDED {
                return Err(DispatchError::Unavailable(format!(
                    "DISPATCH_FAILED: Controller swipe failed with status {status:?}"
                )));
            }
            let mut out = json!({
                "ok": true,
                "accepted": true,
                "code": "OK",
                "backend": backend,
                "pixelX1": px1,
                "pixelY1": py1,
                "pixelX2": px2,
                "pixelY2": py2,
                "durationMs": duration_ms,
                "width": width,
                "height": height,
            });
            if let (Some(pkg), Some(obj)) = (foreground_package, out.as_object_mut()) {
                obj.insert("foregroundPackage".into(), json!(pkg));
            }
            Ok(out)
        }
        FallbackInputKind::Back => {
            let job_id = controller
                .post_click_key(back_keycode)
                .map_err(|e| DispatchError::Unavailable(format!("DISPATCH_FAILED: {e}")))?;
            let status = controller.wait(job_id);
            if status != maa_framework::MaaStatus::SUCCEEDED {
                return Err(DispatchError::Unavailable(format!(
                    "DISPATCH_FAILED: Controller key press failed with status {status:?}"
                )));
            }
            let mut out = json!({
                "ok": true,
                "accepted": true,
                "code": "OK",
                "backend": backend,
                "keyCode": back_keycode,
            });
            if let (Some(pkg), Some(obj)) = (foreground_package, out.as_object_mut()) {
                obj.insert("foregroundPackage".into(), json!(pkg));
            }
            Ok(out)
        }
    }
}

fn parse_engine_layer4_result(raw: &Value) -> Layer4ValidationResult {
    let valid = raw.get("valid").and_then(Value::as_bool).unwrap_or(false);
    let errors = raw
        .get("errors")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .map(|item| ValidationFieldError {
                    pointer: item
                        .get("pointer")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    code: item
                        .get("code")
                        .and_then(Value::as_str)
                        .unwrap_or("ENGINE_VALIDATION_ERROR")
                        .to_string(),
                    message: item
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("Invalid battle configuration")
                        .to_string(),
                })
                .collect()
        })
        .unwrap_or_default();
    let warnings = raw
        .get("warnings")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    Layer4ValidationResult {
        valid,
        errors,
        warnings,
        validator_version: HOST_VALIDATOR_VERSION.to_string(),
    }
}

// ============================================================================
// Tauri IPC DTOs
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentConsoleStatusDto {
    pub enabled: bool,
    pub running: bool,
    pub scope: BindScope,
    pub configured_port: u16,
    pub actual_port: u16,
    pub bind_interface_ip: Option<String>,
    pub urls: Vec<String>,
    pub local_interfaces: Vec<LocalInterfaceInfo>,
    pub device_id: String,
    pub device_name: String,
    pub accepting_pair_requests: bool,
    pub active_session_count: usize,
    pub trusted_peer_count: usize,
    pub remote_peer_count: usize,
    pub screenshot_settings: ScreenshotGateSettings,
    pub sq_refill_policy: SqRefillPolicy,
    pub fallback_input_enabled: bool,
    pub local_webhook_url: Option<String>,
    pub sq_consumed_in_campaign: u64,
    pub known_sq_balance: Option<u32>,
    pub arbiter_summary: ArbiterInstanceSummary,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedSessionDto {
    pub summary: SessionSummary,
    pub token: String,
    pub csrf_token: String,
    pub session_url: String,
    pub manual_url: String,
    pub bearer_api_base_url: String,
    pub connect_url: String,
    pub short_base_url: String,
    pub recommended_prompt: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpClientSummaryDto {
    pub client_id: String,
    pub label: String,
    pub role: SessionRole,
    pub capabilities: SessionCapabilities,
    pub allowed_namespaces: Vec<String>,
    #[serde(default)]
    pub ttl: SessionTtl,
    #[serde(with = "super::rfc3339")]
    pub created_at: DateTime<Utc>,
    #[serde(default, with = "super::rfc3339_opt")]
    pub expires_at: Option<DateTime<Utc>>,
    pub revoked: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedMcpClientDto {
    pub client_id: String,
    pub label: String,
    pub role: SessionRole,
    pub capabilities: SessionCapabilities,
    pub allowed_namespaces: Vec<String>,
    pub ttl: SessionTtl,
    pub token: String,
    pub mcp_endpoint_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustedPeerSummaryDto {
    pub device_id: String,
    pub device_name: String,
    pub platform: String,
    pub role: SessionRole,
    pub capabilities: SessionCapabilities,
    pub last_known_ip: Option<String>,
    pub last_known_port: Option<u16>,
    #[serde(with = "super::rfc3339")]
    pub paired_at: DateTime<Utc>,
    #[serde(default, with = "super::rfc3339_opt")]
    pub last_seen_at: Option<DateTime<Utc>>,
    pub revoked: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditSummaryDto {
    pub audit_path: String,
    pub security_events: Vec<AuditEntry>,
    pub read_aggregates: Vec<AuditEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeSnapshotDto {
    pub snapshot: RunSnapshot,
    pub arbiter: ArbiterInstanceSummary,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromoteDraftResultDto {
    pub draft_id: String,
    pub entry_id: String,
    pub entry_name: String,
    pub library_revision: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PollRemotePairResultDto {
    pub approved: bool,
    pub peer: Option<OutboundRemotePeerRecord>,
}

fn primary_base_url(host: &AgentConsoleHostState) -> String {
    let status = host.status_snapshot("default");
    if let Some(first) = status.urls.first() {
        return first.clone();
    }
    let port = if status.actual_port > 0 {
        status.actual_port
    } else {
        status.configured_port
    };
    if status.scope == BindScope::Lan {
        if let Some(ref specific) = status.bind_interface_ip {
            let trimmed = specific.trim();
            if !trimmed.is_empty() {
                return format!("http://{trimmed}:{port}");
            }
        }
        if let Some(v4) = preferred_lan_ipv4() {
            return format!("http://{v4}:{port}");
        }
    }
    format!("http://127.0.0.1:{port}")
}

fn build_created_session_dto(
    host: &AgentConsoleHostState,
    created: super::auth::CreatedSession,
) -> CreatedSessionDto {
    let base = primary_base_url(host);
    let session_url = format!("{base}/agent/s/{}/", created.plaintext_token);
    let manual_url = format!("{base}/agent/s/{}/manual", created.plaintext_token);
    let bearer_api_base_url = format!("{base}/agent/api/v1");
    let connect_url = format!("{base}/agent/connect?token={}", created.plaintext_token);
    let short_base_url = format!("{base}/agent");
    let locale = host.runtime.get_locale();
    let recommended_prompt = render_recommended_prompt(
        locale,
        created.summary.role,
        &session_url,
        &manual_url,
    );
    CreatedSessionDto {
        summary: created.summary,
        token: created.plaintext_token,
        csrf_token: created.csrf_token,
        session_url,
        manual_url,
        bearer_api_base_url,
        connect_url,
        short_base_url,
        recommended_prompt,
    }
}

fn refresh_android_remote_badge(runtime: &AgentConsoleRuntime) {
    let active_peers: Vec<_> = runtime
        .auth
        .list_trusted_peers()
        .into_iter()
        .filter(|p| !p.revoked)
        .collect();
    if let Some(peer) = active_peers.first() {
        let role_str = match peer.role {
            SessionRole::Observer => "observer",
            SessionRole::Tuner => "tuner",
            SessionRole::Operator => "operator",
        };
        let _ = crate::fgaa_android_runtime::update_remote_session_badge_direct(
            true,
            Some(role_str),
            Some(&peer.device_name),
            Some(&format!("peer:{}", peer.device_id)),
            Some("default"),
        );
    } else {
        let _ = crate::fgaa_android_runtime::update_remote_session_badge_direct(
            false, None, None, None, None,
        );
    }
}

// ============================================================================
// Tauri Commands: Settings & Server Lifecycle
// ============================================================================

#[tauri::command]
pub async fn fgaa_agent_console_status(
    host: State<'_, Arc<AgentConsoleHostState>>,
    instance_id: Option<String>,
) -> Result<AgentConsoleStatusDto, String> {
    let preferred = host.runtime.get_active_frontend_instance_id();
    let inst = instance_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(preferred.as_deref())
        .unwrap_or("default");
    Ok(host.status_snapshot(inst))
}

#[tauri::command]
pub async fn fgaa_agent_console_set_active_instance(
    host: State<'_, Arc<AgentConsoleHostState>>,
    maa_state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<(), String> {
    let trimmed = instance_id.trim();
    if trimmed.is_empty() {
        return Err("instanceId must not be empty".into());
    }
    host.runtime.set_active_frontend_instance_id(trimmed);
    crate::commands::maa_core::ensure_instance_exists(&maa_state, trimmed)?;
    Ok(())
}

#[tauri::command]
pub async fn fgaa_agent_console_set_locale(
    host: State<'_, Arc<AgentConsoleHostState>>,
    locale: String,
) -> Result<String, String> {
    let resolved = ConsoleLocale::from_setting(&locale);
    host.runtime.set_locale(resolved);
    Ok(resolved.bcp47_tag().to_string())
}

#[tauri::command]
pub async fn fgaa_agent_console_get_settings(
    host: State<'_, Arc<AgentConsoleHostState>>,
) -> Result<AgentConsoleSettings, String> {
    Ok(host.runtime.get_settings())
}

#[tauri::command]
pub async fn fgaa_agent_console_update_settings(
    app: AppHandle,
    maa_state: State<'_, Arc<MaaState>>,
    host: State<'_, Arc<AgentConsoleHostState>>,
    settings: AgentConsoleSettings,
    screenshot_settings: Option<ScreenshotGateSettings>,
) -> Result<AgentConsoleStatusDto, String> {
    host.runtime.update_settings(settings)?;
    if let Some(sc) = screenshot_settings {
        host.runtime.set_screenshot_settings(sc);
    }
    host.start_or_restart(app, Arc::clone(&maa_state)).await
}

#[tauri::command]
pub async fn fgaa_agent_console_update_screenshot_settings(
    host: State<'_, Arc<AgentConsoleHostState>>,
    screenshot_settings: ScreenshotGateSettings,
) -> Result<ScreenshotGateSettings, String> {
    host.runtime.set_screenshot_settings(screenshot_settings.clone());
    host.runtime.audit.record_security_event(
        "screenshot_settings_updated",
        "ok",
        200,
        None,
        "local_user",
        None,
        None,
        &format!("enabled={}", screenshot_settings.enabled),
    );
    Ok(screenshot_settings)
}

/// LOCAL-UI-ONLY Tauri IPC command to enable/disable Saint Quartz refill (Decision #3 / T39).
/// Never exposed over HTTP, SSR, or MCP.
#[tauri::command]
pub async fn fgaa_agent_console_update_sq_policy(
    host: State<'_, Arc<AgentConsoleHostState>>,
    allow_sq_refill: bool,
) -> Result<SqRefillPolicy, String> {
    let policy = SqRefillPolicy { allow_sq_refill };
    let updated = host.runtime.update_local_sq_policy(policy)?;
    Ok(updated.sq_refill_policy)
}

/// LOCAL-UI-ONLY Tauri IPC command to enable/disable guarded fallback manual input (`tap` / `swipe` / `back`).
/// Never exposed over HTTP, SSR, or MCP.
#[tauri::command]
pub async fn fgaa_agent_console_update_fallback_input_policy(
    host: State<'_, Arc<AgentConsoleHostState>>,
    enabled: bool,
) -> Result<bool, String> {
    let updated = host.runtime.update_local_fallback_input_enabled(enabled)?;
    Ok(updated.fallback_input_enabled)
}

/// LOCAL-UI-ONLY Tauri IPC command to configure or clear the optional local webhook URL (API-07).
/// Never exposed over HTTP, SSR, or MCP.
#[tauri::command]
pub async fn fgaa_agent_console_update_local_webhook(
    host: State<'_, Arc<AgentConsoleHostState>>,
    url: Option<String>,
) -> Result<Option<String>, String> {
    host.runtime.update_local_webhook_url(url)
}

#[tauri::command]
pub async fn fgaa_agent_console_get_recent_traces(
    host: State<'_, Arc<AgentConsoleHostState>>,
    limit: Option<usize>,
) -> Result<Vec<BattleTraceSummary>, String> {
    Ok(host.runtime.traces.list_traces(limit))
}

#[tauri::command]
pub async fn fgaa_agent_console_get_campaign_ledger(
    host: State<'_, Arc<AgentConsoleHostState>>,
) -> Result<CampaignLedger, String> {
    Ok(host.runtime.ledger.snapshot())
}

#[tauri::command]
pub async fn fgaa_agent_console_reset_campaign_ledger(
    host: State<'_, Arc<AgentConsoleHostState>>,
    campaign_id: Option<String>,
) -> Result<CampaignLedger, String> {
    let reset = host.runtime.ledger.reset_campaign(campaign_id)?;
    host.runtime.audit.record_security_event(
        "campaign_ledger_reset",
        "ok",
        200,
        None,
        "local_user",
        None,
        None,
        &format!("campaignId={}", reset.campaign_id),
    );
    Ok(reset)
}

/// WebView callback resolving a pending `fgaa-agent-sim-request` event (P4-7d §5.5).
#[tauri::command]
pub async fn fgaa_agent_console_sim_reply(
    request_id: String,
    ok: bool,
    result: Option<Value>,
    error: Option<String>,
) -> Result<bool, String> {
    let tx = {
        let mut map = pending_sim_requests()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.remove(&request_id)
    };
    let Some(sender) = tx else {
        return Ok(false);
    };
    let outcome = if ok {
        Ok(result.unwrap_or(Value::Null))
    } else {
        Err(error.unwrap_or_else(|| "WebView simulation returned error".into()))
    };
    let _ = sender.send(outcome);
    Ok(true)
}

#[tauri::command]
pub async fn fgaa_agent_console_start(
    app: AppHandle,
    maa_state: State<'_, Arc<MaaState>>,
    host: State<'_, Arc<AgentConsoleHostState>>,
) -> Result<AgentConsoleStatusDto, String> {
    let mut settings = host.runtime.get_settings();
    if !settings.enabled {
        settings.enabled = true;
        host.runtime.update_settings(settings)?;
    }
    host.start_or_restart(app, Arc::clone(&maa_state)).await
}

#[tauri::command]
pub async fn fgaa_agent_console_stop(
    host: State<'_, Arc<AgentConsoleHostState>>,
) -> Result<AgentConsoleStatusDto, String> {
    let mut settings = host.runtime.get_settings();
    settings.enabled = false;
    host.runtime.update_settings(settings)?;
    host.stop_inner().await;
    Ok(host.status_snapshot("default"))
}

#[tauri::command]
pub async fn fgaa_agent_console_restart(
    app: AppHandle,
    maa_state: State<'_, Arc<MaaState>>,
    host: State<'_, Arc<AgentConsoleHostState>>,
) -> Result<AgentConsoleStatusDto, String> {
    host.start_or_restart(app, Arc::clone(&maa_state)).await
}

#[tauri::command]
pub async fn fgaa_agent_console_local_interfaces() -> Result<Vec<LocalInterfaceInfo>, String> {
    Ok(enumerate_local_interfaces())
}

// ============================================================================
// Tauri Commands: Sessions & Independent MCP Clients
// ============================================================================

#[tauri::command]
pub async fn fgaa_agent_console_list_sessions(
    host: State<'_, Arc<AgentConsoleHostState>>,
) -> Result<Vec<SessionSummary>, String> {
    Ok(host.runtime.auth.list_sessions())
}

#[tauri::command]
pub async fn fgaa_agent_console_create_session(
    host: State<'_, Arc<AgentConsoleHostState>>,
    label: String,
    role: Option<SessionRole>,
    capabilities: Option<SessionCapabilities>,
    ttl: Option<SessionTtl>,
    allow_declarative_batch_start: Option<bool>,
    allow_fallback_input: Option<bool>,
) -> Result<CreatedSessionDto, String> {
    let settings = host.runtime.get_settings();
    let effective_role = role.unwrap_or(settings.default_role);
    let mut effective_caps = capabilities.unwrap_or_default();
    if let Some(allow_batch) = allow_declarative_batch_start {
        effective_caps.allow_declarative_batch_start = allow_batch;
    }
    if let Some(allow_fb) = allow_fallback_input {
        effective_caps.allow_fallback_input = allow_fb;
    }
    let effective_ttl = ttl.unwrap_or(settings.default_ttl);
    let created = host
        .runtime
        .auth
        .create_session(label, effective_role, effective_caps, effective_ttl)?;
    host.runtime.audit.record_security_event(
        "session_created",
        "ok",
        200,
        Some(&created.summary.session_id),
        "local_user",
        None,
        None,
        &format!("role={effective_role:?} ttl={effective_ttl:?}"),
    );
    Ok(build_created_session_dto(&host, created))
}

#[tauri::command]
pub async fn fgaa_agent_console_rotate_session(
    host: State<'_, Arc<AgentConsoleHostState>>,
    session_id: String,
) -> Result<CreatedSessionDto, String> {
    let created = host.runtime.auth.rotate_session_token(&session_id)?;
    host.runtime.notify_session_revoked(&session_id);
    host.runtime.audit.record_security_event(
        "session_rotated",
        "ok",
        200,
        Some(&session_id),
        "local_user",
        None,
        None,
        "token rotated",
    );
    Ok(build_created_session_dto(&host, created))
}

#[tauri::command]
pub async fn fgaa_agent_console_revoke_session(
    host: State<'_, Arc<AgentConsoleHostState>>,
    session_id: String,
) -> Result<bool, String> {
    host.runtime.revoke_session_and_leases(&session_id)
}

#[tauri::command]
pub async fn fgaa_agent_console_revoke_all_sessions(
    host: State<'_, Arc<AgentConsoleHostState>>,
) -> Result<usize, String> {
    let sessions = host.runtime.auth.list_sessions();
    let count = host.runtime.auth.revoke_all_sessions()?;
    for s in sessions {
        host.runtime.arbiter.on_session_revoked(&s.session_id);
        host.runtime.notify_session_revoked(&s.session_id);
    }
    host.runtime.audit.record_security_event(
        "session_revoke_all",
        "revoked",
        200,
        None,
        "local_user",
        None,
        None,
        &format!("count={count}"),
    );
    Ok(count)
}

#[tauri::command]
pub async fn fgaa_agent_console_list_mcp_clients(
    host: State<'_, Arc<AgentConsoleHostState>>,
) -> Result<Vec<McpClientSummaryDto>, String> {
    Ok(host
        .runtime
        .auth
        .list_mcp_clients()
        .into_iter()
        .map(|r| McpClientSummaryDto {
            client_id: r.client_id,
            label: r.label,
            role: r.role,
            capabilities: r.capabilities,
            allowed_namespaces: r.allowed_namespaces,
            ttl: r.ttl,
            created_at: r.created_at,
            expires_at: r.expires_at,
            revoked: r.revoked,
        })
        .collect())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn fgaa_agent_console_create_mcp_client(
    host: State<'_, Arc<AgentConsoleHostState>>,
    label: String,
    role: Option<SessionRole>,
    capabilities: Option<SessionCapabilities>,
    allowed_namespaces: Option<Vec<String>>,
    ttl: Option<SessionTtl>,
    ttl_hours: Option<i64>,
    expires_in_hours: Option<i64>,
) -> Result<CreatedMcpClientDto, String> {
    let effective_role = role.unwrap_or(SessionRole::Observer);
    let effective_caps = capabilities.unwrap_or_default();
    let namespaces = allowed_namespaces.unwrap_or_else(|| vec!["fgaa.run".to_string()]);
    let raw_hours = ttl_hours.or(expires_in_hours).filter(|&h| h > 0);
    let (resolved_ttl, expires_at) = match ttl {
        Some(t) => (Some(t), t.compute_expiry(Utc::now())),
        None => match raw_hours {
            Some(h) => {
                let inferred = if h <= 36 {
                    SessionTtl::Hours24
                } else {
                    SessionTtl::Days7
                };
                (Some(inferred), Some(Utc::now() + ChronoDuration::hours(h)))
            }
            None => (Some(SessionTtl::Persistent), None),
        },
    };
    let created = host.runtime.auth.create_mcp_client_with_ttl(
        label,
        effective_role,
        effective_caps,
        namespaces,
        resolved_ttl,
        expires_at,
    )?;
    host.runtime.audit.record_security_event(
        "mcp_client_created",
        "ok",
        200,
        Some(&created.client_id),
        "local_user",
        None,
        None,
        &format!("role={effective_role:?} ttl={:?}", created.ttl),
    );
    let base = primary_base_url(&host);
    Ok(CreatedMcpClientDto {
        client_id: created.client_id,
        label: created.label,
        role: created.role,
        capabilities: created.capabilities,
        allowed_namespaces: created.allowed_namespaces,
        ttl: created.ttl,
        token: created.plaintext_token,
        mcp_endpoint_url: format!("{base}/agent/mcp"),
    })
}

#[tauri::command]
pub async fn fgaa_agent_console_revoke_mcp_client(
    host: State<'_, Arc<AgentConsoleHostState>>,
    client_id: String,
) -> Result<bool, String> {
    let revoked = host.runtime.auth.revoke_mcp_client(&client_id)?;
    if revoked {
        host.runtime.arbiter.on_session_revoked(&client_id);
        host.runtime.audit.record_security_event(
            "mcp_client_revoked",
            "revoked",
            200,
            Some(&client_id),
            "local_user",
            None,
            None,
            "manual MCP client revocation",
        );
    }
    Ok(revoked)
}

#[tauri::command]
pub async fn fgaa_agent_console_update_authorization(
    host: State<'_, Arc<AgentConsoleHostState>>,
    kind: String,
    id: String,
    label: Option<String>,
    ttl: Option<SessionTtl>,
) -> Result<(), String> {
    let normalized_kind = kind.trim();
    match normalized_kind {
        "session" => {
            host.runtime
                .auth
                .update_session_metadata(&id, label.clone(), ttl)?;
        }
        "mcp" => {
            host.runtime
                .auth
                .update_mcp_client_metadata(&id, label.clone(), ttl)?;
        }
        "peer" => {
            if let Some(ref name) = label {
                host.runtime
                    .auth
                    .update_trusted_peer_name(&id, name.clone())?;
                refresh_android_remote_badge(&host.runtime);
            } else {
                let exists = host
                    .runtime
                    .auth
                    .list_trusted_peers()
                    .iter()
                    .any(|p| p.device_id == id);
                if !exists {
                    return Err(format!("Trusted peer '{id}' not found"));
                }
            }
        }
        other => {
            return Err(format!("INVALID_AUTHORIZATION_KIND: '{other}'"));
        }
    }
    host.runtime.audit.record_security_event(
        "authorization_updated",
        "ok",
        200,
        Some(&id),
        "local_user",
        None,
        None,
        &format!(
            "kind={normalized_kind} labelUpdated={} ttl={ttl:?}",
            label.is_some()
        ),
    );
    Ok(())
}

// ============================================================================
// Tauri Commands: Local Control Priority & Runtime Snapshot
// ============================================================================

#[tauri::command]
pub async fn fgaa_agent_console_local_takeover(
    host: State<'_, Arc<AgentConsoleHostState>>,
    instance_id: Option<String>,
) -> Result<LocalRevocationReport, String> {
    let inst = instance_id.as_deref().unwrap_or("default");
    let report = host.runtime.local_takeover(inst);
    refresh_android_remote_badge(&host.runtime);
    Ok(report)
}

#[tauri::command]
pub async fn fgaa_agent_console_local_emergency_stop(
    app: AppHandle,
    maa_state: State<'_, Arc<MaaState>>,
    host: State<'_, Arc<AgentConsoleHostState>>,
    instance_id: Option<String>,
) -> Result<LocalRevocationReport, String> {
    let inst = instance_id.unwrap_or_else(|| "default".to_string());
    let report = host.runtime.local_emergency_stop(&inst);
    let state_arc = Arc::clone(&maa_state);
    let inst_clone = inst.clone();
    let app_clone = app.clone();
    let _ = tokio::task::spawn_blocking(move || {
        if crate::commands::maa_core::stop_task_impl(&app_clone, &state_arc, &inst_clone).is_ok() {
            crate::commands::utils::emit_state_changed(&app_clone, &inst_clone, "task-stopped");
        }
    })
    .await;
    Ok(report)
}

#[tauri::command]
pub async fn fgaa_agent_console_get_runtime_snapshot(
    host: State<'_, Arc<AgentConsoleHostState>>,
    instance_id: Option<String>,
) -> Result<RuntimeSnapshotDto, String> {
    let inst = instance_id.as_deref().unwrap_or("default");
    Ok(RuntimeSnapshotDto {
        snapshot: host
            .runtime
            .snapshots
            .get_snapshot(inst, Some(&host.runtime.arbiter)),
        arbiter: host.runtime.arbiter.summary(inst),
    })
}

// ============================================================================
// Tauri Commands: Draft Inbox & Atomic Promotion to `battle-library.json`
// ============================================================================

#[tauri::command]
pub async fn fgaa_agent_console_list_drafts(
    host: State<'_, Arc<AgentConsoleHostState>>,
) -> Result<Vec<AgentDraftRecord>, String> {
    host.runtime.paths.list_drafts()
}

#[tauri::command]
pub async fn fgaa_agent_console_get_draft(
    host: State<'_, Arc<AgentConsoleHostState>>,
    draft_id: String,
) -> Result<Option<AgentDraftRecord>, String> {
    host.runtime.paths.load_draft(&draft_id)
}

#[tauri::command]
pub async fn fgaa_agent_console_reject_draft(
    host: State<'_, Arc<AgentConsoleHostState>>,
    draft_id: String,
) -> Result<bool, String> {
    let removed = host.runtime.paths.delete_draft(&draft_id)?;
    if removed {
        host.runtime.audit.record_security_event(
            "draft_rejected",
            "deleted",
            200,
            None,
            "local_user",
            None,
            None,
            &format!("draftId={draft_id}"),
        );
    }
    Ok(removed)
}

/// Promotes an isolated agent draft from `agent-drafts/<draftId>.json` into formal
/// `battle-library.json` via atomic write + `.json.bak` backup (strict v1 schema, never
/// mutating `battle-library.json` during agent execution).
#[tauri::command]
pub async fn fgaa_agent_console_promote_draft(
    host: State<'_, Arc<AgentConsoleHostState>>,
    draft_id: String,
    entry_id: Option<String>,
    entry_name: Option<String>,
) -> Result<PromoteDraftResultDto, String> {
    let Some(mut draft) = host.runtime.paths.load_draft(&draft_id)? else {
        return Err(format!("Draft '{draft_id}' not found"));
    };
    let library_path = host.runtime.paths.fgaa_data_dir.join("battle-library.json");
    let mut doc: Value = if library_path.exists() {
        let raw = fs::read_to_string(&library_path).map_err(|e| e.to_string())?;
        let parsed: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
        if parsed.get("version").and_then(Value::as_u64) != Some(1) {
            return Err("Unsupported battle-library.json version".into());
        }
        atomic_write(&library_path.with_extension("json.bak"), &raw)?;
        parsed
    } else {
        json!({ "version": 1, "entries": [] })
    };

    let resolved_id = entry_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| draft.base_preset_id.clone())
        .unwrap_or_else(|| format!("agent-{}", &Uuid::new_v4().simple().to_string()[..12]));
    let resolved_name = entry_name
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| draft.title.clone());

    let mut data_obj = draft
        .candidate_battle_config
        .as_object()
        .cloned()
        .ok_or_else(|| "Draft candidateBattleConfig must be a JSON object".to_string())?;
    data_obj.insert("autoskill_name".into(), Value::String(resolved_name.clone()));

    let entries = doc
        .get_mut("entries")
        .and_then(Value::as_array_mut)
        .ok_or_else(|| "Corrupted battle-library.json: missing entries array".to_string())?;

    if let Some(existing) = entries
        .iter_mut()
        .find(|e| e.get("id").and_then(Value::as_str) == Some(resolved_id.as_str()))
    {
        existing["data"] = Value::Object(data_obj);
    } else {
        entries.push(json!({
            "id": resolved_id,
            "data": Value::Object(data_obj),
        }));
    }

    if let Some(parent) = library_path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let serialized = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?;
    atomic_write(&library_path, &serialized)?;

    draft.status = DraftStatus::Promoted;
    let _ = host.runtime.paths.save_draft(&draft);
    let library_revision = host.runtime.arbiter.bump_library_revision("default");

    host.runtime.audit.record_security_event(
        "draft_promoted",
        "ok",
        200,
        Some(&draft.session_id),
        "local_user",
        None,
        None,
        &format!("draftId={draft_id} entryId={resolved_id} libRev={library_revision}"),
    );

    Ok(PromoteDraftResultDto {
        draft_id,
        entry_id: resolved_id,
        entry_name: resolved_name,
        library_revision,
    })
}

// ============================================================================
// Tauri Commands: Audit Log
// ============================================================================

#[tauri::command]
pub async fn fgaa_agent_console_get_audit_summary(
    host: State<'_, Arc<AgentConsoleHostState>>,
    limit: Option<usize>,
) -> Result<AuditSummaryDto, String> {
    let cap = limit.unwrap_or(100).clamp(1, 500);
    let _ = host.runtime.audit.flush_read_aggregates();
    Ok(AuditSummaryDto {
        audit_path: host.runtime.audit.audit_path().to_string_lossy().to_string(),
        security_events: host.runtime.audit.security_events_snapshot(cap),
        read_aggregates: host.runtime.audit.read_aggregates_snapshot(cap),
    })
}

// ============================================================================
// Tauri Commands: LAN Discovery, 6-Digit Pairing & PC Pi Remote Target Proxy
// ============================================================================

#[tauri::command]
pub async fn fgaa_agent_console_scan_lan_peers(
    host: State<'_, Arc<AgentConsoleHostState>>,
    timeout_ms: Option<u64>,
) -> Result<Vec<DiscoveredLanPeer>, String> {
    let settings = host.runtime.get_settings();
    let dur = Duration::from_millis(timeout_ms.unwrap_or(1200).clamp(200, 5000));
    let peers = scan_lan_peers(dur, UDP_FALLBACK_PORT, Some(&settings.device_id)).await;
    Ok(peers)
}

#[tauri::command]
pub async fn fgaa_agent_console_list_inbound_trusted_peers(
    host: State<'_, Arc<AgentConsoleHostState>>,
) -> Result<Vec<TrustedPeerSummaryDto>, String> {
    Ok(host
        .runtime
        .auth
        .list_trusted_peers()
        .into_iter()
        .map(|p| TrustedPeerSummaryDto {
            device_id: p.device_id,
            device_name: p.device_name,
            platform: p.platform,
            role: p.role,
            capabilities: p.capabilities,
            last_known_ip: p.last_known_ip,
            last_known_port: p.last_known_port,
            paired_at: p.paired_at,
            last_seen_at: p.last_seen_at,
            revoked: p.revoked,
        })
        .collect())
}

#[tauri::command]
pub async fn fgaa_agent_console_approve_pair_challenge(
    host: State<'_, Arc<AgentConsoleHostState>>,
    challenge_id: String,
    verify_code: String,
    granted_role: Option<SessionRole>,
    granted_capabilities: Option<SessionCapabilities>,
    peer_ip: Option<String>,
    peer_port: Option<u16>,
) -> Result<TrustedPeerSummaryDto, String> {
    if host
        .denied_pair_challenges
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .contains(&challenge_id)
    {
        return Err("Pair challenge was already denied".into());
    }
    let approved = host
        .runtime
        .auth
        .approve_pair_challenge(
            &challenge_id,
            &verify_code,
            granted_role.unwrap_or(SessionRole::Observer),
            granted_capabilities.unwrap_or_default(),
            peer_ip,
            peer_port,
        )
        .map_err(|e| e.to_string())?;
    host.runtime
        .store_approved_pair_token(&challenge_id, approved.plaintext_peer_token);
    host.runtime.audit.record_security_event(
        "peer_pair_approved",
        "approved",
        200,
        Some(&format!("peer:{}", approved.peer.device_id)),
        "local_user",
        None,
        None,
        &format!(
            "deviceId={} role={:?}",
            approved.peer.device_id, approved.peer.role
        ),
    );
    refresh_android_remote_badge(&host.runtime);
    Ok(TrustedPeerSummaryDto {
        device_id: approved.peer.device_id,
        device_name: approved.peer.device_name,
        platform: approved.peer.platform,
        role: approved.peer.role,
        capabilities: approved.peer.capabilities,
        last_known_ip: approved.peer.last_known_ip,
        last_known_port: approved.peer.last_known_port,
        paired_at: approved.peer.paired_at,
        last_seen_at: approved.peer.last_seen_at,
        revoked: approved.peer.revoked,
    })
}

#[tauri::command]
pub async fn fgaa_agent_console_deny_pair_challenge(
    host: State<'_, Arc<AgentConsoleHostState>>,
    challenge_id: String,
) -> Result<bool, String> {
    host.denied_pair_challenges
        .write()
        .unwrap_or_else(|e| e.into_inner())
        .insert(challenge_id.clone());
    host.runtime.audit.record_security_event(
        "peer_pair_denied",
        "denied",
        403,
        None,
        "local_user",
        None,
        None,
        &format!("challengeId={challenge_id}"),
    );
    Ok(true)
}

#[tauri::command]
pub async fn fgaa_agent_console_revoke_inbound_peer(
    host: State<'_, Arc<AgentConsoleHostState>>,
    device_id: String,
) -> Result<bool, String> {
    let revoked = host.runtime.auth.revoke_trusted_peer(&device_id)?;
    if revoked {
        let peer_session_id = format!("peer:{device_id}");
        host.runtime.arbiter.on_session_revoked(&peer_session_id);
        host.runtime.notify_session_revoked(&peer_session_id);
        host.runtime.audit.record_security_event(
            "peer_revoked",
            "revoked",
            200,
            Some(&peer_session_id),
            "local_user",
            None,
            None,
            &format!("deviceId={device_id}"),
        );
        refresh_android_remote_badge(&host.runtime);
    }
    Ok(revoked)
}

#[tauri::command]
pub async fn fgaa_agent_console_list_remote_peers(
    host: State<'_, Arc<AgentConsoleHostState>>,
) -> Result<Vec<OutboundRemotePeerRecord>, String> {
    Ok(host.peer_client.list_remote_peers())
}

#[tauri::command]
pub async fn fgaa_agent_console_pair_remote_peer(
    host: State<'_, Arc<AgentConsoleHostState>>,
    ip: String,
    port: u16,
    requested_role: Option<SessionRole>,
) -> Result<PairRequestOutcome, String> {
    let settings = host.runtime.get_settings();
    host.peer_client
        .request_pair(
            &ip,
            port,
            &PairRequestInput {
                peer_id: settings.device_id,
                peer_name: settings.device_name,
                platform: std::env::consts::OS.to_string(),
                requested_role: requested_role.unwrap_or(SessionRole::Observer),
            },
        )
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn fgaa_agent_console_poll_remote_pair(
    host: State<'_, Arc<AgentConsoleHostState>>,
    ip: String,
    port: u16,
    challenge_id: String,
    device_id: String,
    device_name: String,
    platform: String,
    requested_role: Option<SessionRole>,
    expected_profile_id: Option<String>,
    expected_region: Option<String>,
) -> Result<PollRemotePairResultDto, String> {
    let polled = host
        .peer_client
        .poll_pair_status(&ip, port, &challenge_id)
        .await
        .map_err(|e| e.to_string())?;
    if !polled.approved {
        return Ok(PollRemotePairResultDto {
            approved: false,
            peer: None,
        });
    }
    let Some(peer_token) = polled.peer_token else {
        return Ok(PollRemotePairResultDto {
            approved: false,
            peer: None,
        });
    };
    let saved = host
        .peer_client
        .save_paired_remote_peer(
            polled.device_id.unwrap_or(device_id),
            polled.device_name.unwrap_or(device_name),
            polled.platform.unwrap_or(platform),
            ip,
            port,
            polled
                .granted_role
                .or(requested_role)
                .unwrap_or(SessionRole::Observer),
            polled.granted_capabilities.unwrap_or_default(),
            &peer_token,
            expected_profile_id,
            expected_region,
        )
        .map_err(|e| e.to_string())?;
    Ok(PollRemotePairResultDto {
        approved: true,
        peer: Some(saved),
    })
}

#[tauri::command]
pub async fn fgaa_agent_console_remove_remote_peer(
    host: State<'_, Arc<AgentConsoleHostState>>,
    device_id: String,
) -> Result<bool, String> {
    host.peer_client
        .remove_remote_peer(&device_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn fgaa_agent_console_remote_proxy_status(
    host: State<'_, Arc<AgentConsoleHostState>>,
    device_id: String,
) -> Result<RemotePeerHttpResponse, String> {
    host.peer_client
        .fetch_status(&device_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn fgaa_agent_console_remote_proxy_action(
    host: State<'_, Arc<AgentConsoleHostState>>,
    device_id: String,
    action: String,
    payload: Option<Value>,
    expected_profile_id: Option<String>,
    expected_region: Option<String>,
) -> Result<RemotePeerHttpResponse, String> {
    // Reject forbidden action names at the client boundary too.
    if !matches!(
        action.as_str(),
        "pause" | "resume" | "finish_current_battle" | "stop_queue_after_battle" | "cancel_run"
    ) {
        return Err(format!("Unsupported remote control action: '{action}'"));
    }
    if let (Some(prof), Some(reg)) = (expected_profile_id.as_deref(), expected_region.as_deref()) {
        host.peer_client
            .verify_remote_profile_alignment(&device_id, prof, reg)
            .await
            .map_err(|e| e.to_string())?;
    }
    let body = payload.unwrap_or_else(|| json!({}));
    host.peer_client
        .request_json(
            &device_id,
            Method::POST,
            &format!("/agent/api/v1/actions/{action}"),
            Some(&body),
            None,
        )
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn fgaa_agent_console_remote_proxy_validate_patch(
    host: State<'_, Arc<AgentConsoleHostState>>,
    device_id: String,
    patch_payload: Value,
    expected_profile_id: Option<String>,
    expected_region: Option<String>,
) -> Result<RemotePeerHttpResponse, String> {
    if let (Some(prof), Some(reg)) = (expected_profile_id.as_deref(), expected_region.as_deref()) {
        host.peer_client
            .verify_remote_profile_alignment(&device_id, prof, reg)
            .await
            .map_err(|e| e.to_string())?;
    }
    host.peer_client
        .request_json(
            &device_id,
            Method::POST,
            "/agent/api/v1/battle-config/validate",
            Some(&patch_payload),
            None,
        )
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn fgaa_agent_console_remote_proxy_stage_patch(
    host: State<'_, Arc<AgentConsoleHostState>>,
    device_id: String,
    stage_payload: Value,
    expected_profile_id: Option<String>,
    expected_region: Option<String>,
) -> Result<RemotePeerHttpResponse, String> {
    if let (Some(prof), Some(reg)) = (expected_profile_id.as_deref(), expected_region.as_deref()) {
        host.peer_client
            .verify_remote_profile_alignment(&device_id, prof, reg)
            .await
            .map_err(|e| e.to_string())?;
    }
    host.peer_client
        .request_json(
            &device_id,
            Method::POST,
            "/agent/api/v1/battle-config/stage",
            Some(&stage_payload),
            None,
        )
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn fgaa_agent_console_remote_proxy_save_draft(
    host: State<'_, Arc<AgentConsoleHostState>>,
    device_id: String,
    draft_payload: Value,
    expected_profile_id: Option<String>,
    expected_region: Option<String>,
) -> Result<RemotePeerHttpResponse, String> {
    if let (Some(prof), Some(reg)) = (expected_profile_id.as_deref(), expected_region.as_deref()) {
        host.peer_client
            .verify_remote_profile_alignment(&device_id, prof, reg)
            .await
            .map_err(|e| e.to_string())?;
    }
    host.peer_client
        .request_json(
            &device_id,
            Method::POST,
            "/agent/api/v1/drafts",
            Some(&draft_payload),
            None,
        )
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn fgaa_agent_console_remote_proxy_traces(
    host: State<'_, Arc<AgentConsoleHostState>>,
    device_id: String,
    limit: Option<usize>,
) -> Result<RemotePeerHttpResponse, String> {
    let path = match limit {
        Some(n) => format!("/agent/api/v1/traces?limit={}", n.clamp(1, 10)),
        None => "/agent/api/v1/traces".to_string(),
    };
    host.peer_client
        .request_json(&device_id, Method::GET, &path, None, None)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn fgaa_agent_console_remote_proxy_ledger(
    host: State<'_, Arc<AgentConsoleHostState>>,
    device_id: String,
) -> Result<RemotePeerHttpResponse, String> {
    host.peer_client
        .request_json(&device_id, Method::GET, "/agent/api/v1/ledger", None, None)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn fgaa_agent_console_remote_proxy_recovery(
    host: State<'_, Arc<AgentConsoleHostState>>,
    device_id: String,
    action: String,
    expected_scene_epoch: u64,
    control_epoch: Option<u64>,
    button_index: Option<u32>,
    expected_profile_id: Option<String>,
    expected_region: Option<String>,
) -> Result<RemotePeerHttpResponse, String> {
    let kind = RecoveryActionKind::parse(&action)
        .ok_or_else(|| format!("Unsupported remote recovery action: '{action}'"))?;
    if kind == RecoveryActionKind::DismissModal && button_index.is_none() {
        return Err("MISSING_BUTTON_INDEX: dismiss_modal requires buttonIndex".into());
    }
    if kind != RecoveryActionKind::DismissModal && button_index.is_some() {
        return Err(format!(
            "UNEXPECTED_BUTTON_INDEX: buttonIndex is only valid for dismiss_modal, not '{}'",
            kind.as_str()
        ));
    }
    if let (Some(prof), Some(reg)) = (expected_profile_id.as_deref(), expected_region.as_deref()) {
        host.peer_client
            .verify_remote_profile_alignment(&device_id, prof, reg)
            .await
            .map_err(|e| e.to_string())?;
    }
    let mut body = json!({
        "action": kind.as_str(),
        "expectedSceneEpoch": expected_scene_epoch,
    });
    if let Some(obj) = body.as_object_mut() {
        if let Some(ce) = control_epoch {
            obj.insert("expectedControlEpoch".into(), json!(ce));
        }
        if let Some(idx) = button_index {
            obj.insert("buttonIndex".into(), json!(idx));
        }
    }
    host.peer_client
        .request_json(
            &device_id,
            Method::POST,
            "/agent/api/v1/recovery",
            Some(&body),
            None,
        )
        .await
        .map_err(|e| e.to_string())
}

/// Drains any composite stop trigger latched by `AgentConsoleRuntime::observe_task_event_line`
/// (T37) and dispatches non-blocking `arm_stop_queue_after_battle` + `set_stop_after_run(true)`.
pub(crate) fn drain_and_dispatch_pending_stop_trigger(
    instance_id: &str,
    explicit_app: Option<&AppHandle>,
) {
    let Some(rt) = crate::agent_console::shared_runtime() else {
        return;
    };
    let Some(trigger) = rt.take_pending_stop_trigger(instance_id) else {
        return;
    };
    let snap = rt.snapshots.get_snapshot(instance_id, Some(&rt.arbiter));
    crate::fgaa_queue::arm_stop_queue_after_battle(instance_id, snap.native_task_id);
    rt.audit.record_security_event(
        "composite_stop_condition_dispatched",
        "armed",
        200,
        None,
        "local_host",
        Some(instance_id),
        snap.run_id.as_deref(),
        &format!("kind={} detail={}", trigger.kind, trigger.detail),
    );

    let Some(native_task_id) = snap.native_task_id else {
        return;
    };
    let inst = instance_id.to_string();
    let run_id = snap.run_id.unwrap_or_default();
    let control_epoch = snap.epochs.control_epoch;
    let command_id = format!("stopcond-{}", Uuid::new_v4().simple());

    #[cfg(target_os = "android")]
    {
        let _ = explicit_app;
        tauri::async_runtime::spawn(async move {
            if let Err(err) = crate::fgaa_android_runtime::set_stop_after_run_direct(
                &inst,
                native_task_id,
                true,
                Some(&command_id),
                Some(&run_id),
                Some(control_epoch),
            )
            .await
            {
                log::warn!("Failed to dispatch composite stop condition on Android: {err}");
            }
        });
    }

    #[cfg(not(target_os = "android"))]
    {
        let app_opt = explicit_app
            .cloned()
            .or_else(|| AgentConsoleHostState::shared().and_then(|h| h.cached_app()));
        if let Some(app_handle) = app_opt {
            tauri::async_runtime::spawn_blocking(move || {
                if let Err(err) = crate::commands::maa_agent::send_fga_set_stop_after_run_v2(
                    &app_handle,
                    &inst,
                    native_task_id,
                    &command_id,
                    &run_id,
                    control_epoch,
                    true,
                ) {
                    log::warn!("Failed to dispatch composite stop condition on desktop: {err}");
                }
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_console::arbiter::{ExternalControlRequest, PreconditionExpectation};
    use tempfile::TempDir;

    #[test]
    fn t14_local_emergency_stop_revokes_external_writer_under_100ms() {
        let dir = TempDir::new().unwrap();
        let rt = AgentConsoleRuntime::new(dir.path()).unwrap();
        let epochs = rt.arbiter.on_run_started("inst-stop", "run-stop");
        rt.arbiter
            .admit_external_control(
                "inst-stop",
                "sess-ext",
                Some(77),
                ExternalControlRequest::StagePatch {
                    patch_id: "p-stop".into(),
                    run_id: "run-stop".into(),
                    candidate_sha256: "deadbeef".into(),
                },
                PreconditionExpectation {
                    expected_control_epoch: Some(epochs.control_epoch),
                    expected_run_config_revision: Some(epochs.run_config_revision),
                    expected_connection_generation: Some(epochs.connection_generation),
                },
            )
            .unwrap();

        let report = rt.local_emergency_stop("inst-stop");
        assert_eq!(report.revoked_writer_session.as_deref(), Some("sess-ext"));
        assert_eq!(report.cancelled_patch_id.as_deref(), Some("p-stop"));
        assert!(
            report.host_revocation_micros < 100_000,
            "Host revocation must be <100ms, was {}us",
            report.host_revocation_micros
        );
    }

    #[test]
    fn t24_status_urls_reflect_scope_and_dynamic_interfaces() {
        // Default settings use BindScope::Lan with enabled=false.
        let defaults = AgentConsoleSettings::default();
        assert!(!defaults.enabled);
        assert_eq!(defaults.scope, BindScope::Lan);

        let settings = AgentConsoleSettings {
            enabled: true,
            port: 12702,
            ..Default::default()
        };
        assert_eq!(settings.scope, BindScope::Lan);

        // Even if link-local, VPN TUN, Tailscale, or loopback appear before the real Wi-Fi LAN IP,
        // `build_console_base_urls` MUST place the real LAN IPv4 URL FIRST and loopback LAST.
        let ifaces = vec![
            LocalInterfaceInfo {
                name: "loopback".into(),
                ip: "127.0.0.1".into(),
                is_loopback: true,
                is_private: true,
            },
            LocalInterfaceInfo {
                name: "apipa".into(),
                ip: "169.254.12.34".into(),
                is_loopback: false,
                is_private: true,
            },
            LocalInterfaceInfo {
                name: "tun0".into(),
                ip: "172.19.0.1".into(),
                is_loopback: false,
                is_private: true,
            },
            LocalInterfaceInfo {
                name: "default_lan".into(),
                ip: "192.168.1.23".into(),
                is_loopback: false,
                is_private: true,
            },
        ];
        let urls = build_console_base_urls(&settings, true, 12702, &ifaces);
        assert_eq!(
            urls,
            vec![
                "http://192.168.1.23:12702",
                "http://172.19.0.1:12702",
                "http://169.254.12.34:12702",
                "http://127.0.0.1:12702",
            ]
        );
        // Simulate NIC IP change -> immediately reflects new IP.
        let moved = vec![LocalInterfaceInfo {
            name: "default_lan".into(),
            ip: "192.168.50.99".into(),
            is_loopback: false,
            is_private: true,
        }];
        let moved_urls = build_console_base_urls(&settings, true, 12702, &moved);
        assert_eq!(
            moved_urls,
            vec!["http://192.168.50.99:12702", "http://127.0.0.1:12702"]
        );

        // Explicit bind_interface_ip overrides interface listing.
        let pinned = AgentConsoleSettings {
            enabled: true,
            scope: BindScope::Lan,
            port: 12702,
            bind_interface_ip: Some("100.88.1.5".into()),
            ..Default::default()
        };
        assert_eq!(
            build_console_base_urls(&pinned, true, 12702, &ifaces),
            vec!["http://100.88.1.5:12702"]
        );

        // Explicit Loopback scope exposes only 127.0.0.1.
        let loopback = AgentConsoleSettings {
            enabled: true,
            scope: BindScope::Loopback,
            port: 12702,
            ..Default::default()
        };
        assert_eq!(
            build_console_base_urls(&loopback, true, 12702, &ifaces),
            vec!["http://127.0.0.1:12702"]
        );
    }

    #[test]
    fn t16_ai6_recovery_state_blocks_external_writes_on_arbiter() {
        let dir = TempDir::new().unwrap();
        let rt = AgentConsoleRuntime::new(dir.path()).unwrap();
        rt.arbiter.on_run_started("inst-ai6", "run-1");
        let epochs = rt.arbiter.enter_ai6_recovery("inst-ai6", "grant-rec-1");
        let err = rt
            .arbiter
            .admit_external_control(
                "inst-ai6",
                "sess-1",
                Some(12),
                ExternalControlRequest::Pause,
                PreconditionExpectation {
                    expected_control_epoch: Some(epochs.control_epoch),
                    expected_run_config_revision: None,
                    expected_connection_generation: None,
                },
            )
            .unwrap_err();
        assert_eq!(err.http_status(), 409);

        rt.arbiter.leave_ai6_recovery("inst-ai6", "grant-rec-1");
        let after = rt.arbiter.epochs("inst-ai6");
        assert!(rt
            .arbiter
            .admit_external_control(
                "inst-ai6",
                "sess-1",
                Some(12),
                ExternalControlRequest::Pause,
                PreconditionExpectation {
                    expected_control_epoch: Some(after.control_epoch),
                    expected_run_config_revision: None,
                    expected_connection_generation: None,
                },
            )
            .is_ok());
    }

    #[test]
    fn desktop_adb_dumpsys_parser_matches_only_foreground_fgo_packages() {
        let fgo_focus = "\
  mCurrentFocus=Window{a1b2c3 u0 com.bilibili.fatego/jp.delightworks.Fgo.player.AndroidPlugin}
  mFocusedApp=ActivityRecord{d4e5f6 u0 com.bilibili.fatego/.MainActivity t42}";
        assert_eq!(
            extract_foreground_fgo_package_from_dumpsys(fgo_focus),
            Some("com.bilibili.fatego")
        );

        let fgo_resumed = "    topResumedActivity=ActivityRecord{1234 u0 com.aniplex.fategrandorder.en/jp.delightworks.Fgo.player.AndroidPlugin t9}";
        assert_eq!(
            extract_foreground_fgo_package_from_dumpsys(fgo_resumed),
            Some("com.aniplex.fategrandorder.en")
        );

        // Launcher or settings in foreground MUST fail closed even if FGO appears on a non-focus line.
        let launcher_focus = "\
  TaskRecord{999 com.bilibili.fatego/.MainActivity}
  mCurrentFocus=Window{abc u0 com.android.launcher3/.Launcher}";
        assert_eq!(
            extract_foreground_fgo_package_from_dumpsys(launcher_focus),
            None
        );

        // Normalized coordinate clamping matches Android FallbackInputGeometry.
        assert_eq!(map_normalized_coord_to_pixel(0.0, 1280), 0);
        assert_eq!(map_normalized_coord_to_pixel(0.5, 1281), 640);
        assert_eq!(map_normalized_coord_to_pixel(1.0, 1280), 1279);
    }

    #[test]
    fn desktop_adb_pm_list_parser_filters_strictly_to_15_fgo_packages() {
        assert_eq!(SUPPORTED_FGO_PACKAGES.len(), 15);
        let pm_output = "\
package:com.android.settings
package:com.bilibili.fatego
package:com.evil.launcher
package:com.aniplex.fategrandorder
package:com.bilibili.fatego
package:io.rayshift.betterfgo.en
";
        let installed = parse_installed_fgo_packages_from_pm_list(pm_output);
        assert_eq!(
            installed,
            vec![
                "com.bilibili.fatego",
                "com.aniplex.fategrandorder",
                "io.rayshift.betterfgo.en",
            ]
        );
        assert_eq!(
            crate::agent_console::server::fgo_server_for_package("com.bilibili.fatego"),
            Some("Cn")
        );
        assert_eq!(
            crate::agent_console::server::fgo_server_for_package("io.rayshift.betterfgo.en"),
            Some("En BFGO")
        );
        assert!(crate::agent_console::server::fgo_packages_for_server("CN")
            .contains(&"com.bilibili.fatego"));
        assert!(crate::agent_console::server::fgo_packages_for_server("NA")
            .contains(&"com.aniplex.fategrandorder.en"));
        assert_eq!(
            crate::agent_console::server::fgo_packages_for_server("Jp BFGO"),
            &["io.rayshift.betterfgo"]
        );
    }

    #[test]
    fn resolve_live_instance_id_picks_frontend_generated_instance_and_falls_back_cleanly_on_cold_start() {
        use crate::commands::types::{ControllerConfig, InstanceRuntime};

        // 1. True cold start with no preferred frontend ID: empty MaaState -> falls back to "default".
        let state = MaaState::default();
        assert_eq!(
            resolve_live_instance_id_from_state(&state, None, None),
            "default"
        );
        assert_eq!(
            resolve_live_instance_id_from_state(&state, None, Some("default")),
            "default"
        );
        assert!(inspect_live_instances_from_state(&state).is_empty());

        // 1b. Cold start WITH `preferred_frontend_id`: binds directly to frontend's activeInstanceId
        //     even before `MaaState.instances` has any entries (or if only idle "default" exists)!
        assert_eq!(
            resolve_live_instance_id_from_state(&state, Some("inst_abc123"), None),
            "inst_abc123"
        );
        assert_eq!(
            resolve_live_instance_id_from_state(&state, Some("inst_abc123"), Some("default")),
            "inst_abc123"
        );

        // 2. Frontend-generated random instance ID ONLY (no "default" key!):
        //    both `None` and `Some("default")` MUST resolve to `"inst_real_12345"`.
        let mut real_inst = InstanceRuntime::default();
        real_inst.controller_config = Some(ControllerConfig::AndroidNative {
            capture_session: 42,
            display_short_side: None,
        });
        state
            .instances
            .lock()
            .unwrap()
            .insert("inst_real_12345".into(), real_inst);

        assert_eq!(
            resolve_live_instance_id_from_state(&state, None, None),
            "inst_real_12345"
        );
        assert_eq!(
            resolve_live_instance_id_from_state(&state, None, Some("default")),
            "inst_real_12345"
        );
        assert_eq!(
            resolve_live_instance_id_from_state(&state, None, Some("inst_real_12345")),
            "inst_real_12345"
        );

        let inspected = inspect_live_instances_from_state(&state);
        assert_eq!(inspected.len(), 1);
        assert_eq!(inspected[0].instance_id, "inst_real_12345");
        assert_eq!(
            inspected[0].controller_kind.as_deref(),
            Some("android_native")
        );

        // 3. Even if a cold idle "default" key was also inserted, prefer the real generated
        //    instance (or preferred frontend ID) when "default" is not connected/running;
        //    explicit non-default ID stays exact.
        crate::commands::maa_core::ensure_instance_exists(&state, "default").unwrap();
        assert_eq!(
            resolve_live_instance_id_from_state(&state, None, None),
            "inst_real_12345"
        );
        assert_eq!(
            resolve_live_instance_id_from_state(&state, None, Some("default")),
            "inst_real_12345"
        );
        assert_eq!(
            resolve_live_instance_id_from_state(&state, Some("inst_abc123"), None),
            "inst_abc123"
        );
        assert_eq!(
            resolve_live_instance_id_from_state(&state, Some("inst_abc123"), Some("explicit-other")),
            "explicit-other"
        );
    }

    #[test]
    fn rc10_load_effective_globals_for_server_reads_values_and_merges_server_overrides() {
        let dir = tempfile::TempDir::new().unwrap();
        let fgaa_dir = dir.path().join("data").join("fgaa");
        std::fs::create_dir_all(&fgaa_dir).unwrap();
        std::fs::write(
            fgaa_dir.join("global-settings.json"),
            json!({
                "version": 1,
                "values": {
                    "withdraw_enabled": true,
                    "story_skip": true,
                    "wait_multiplier": 120
                },
                "serverOverrides": {
                    "Cn": {
                        "wait_multiplier": 150,
                        "cn_only_flag": true
                    },
                    "En": {
                        "story_skip": false
                    }
                }
            })
            .to_string(),
        )
        .unwrap();

        // Reads `"values"` + merges `"Cn"` override even with `"Cn BFGO"` suffix.
        let cn_globals = load_effective_globals_for_server(dir.path(), "Cn BFGO");
        assert_eq!(cn_globals["withdraw_enabled"], true);
        assert_eq!(cn_globals["story_skip"], true);
        assert_eq!(cn_globals["wait_multiplier"], 150);
        assert_eq!(cn_globals["cn_only_flag"], true);

        // Maps `"NA"` -> `"En"` and overrides base value without losing unrelated keys.
        let en_globals = load_effective_globals_for_server(dir.path(), "NA");
        assert_eq!(en_globals["withdraw_enabled"], true);
        assert_eq!(en_globals["story_skip"], false);
        assert_eq!(en_globals["wait_multiplier"], 120);
        assert!(en_globals.get("cn_only_flag").is_none());

        // Legacy `"globals"` fallback still works when `"values"` is absent.
        std::fs::write(
            fgaa_dir.join("global-settings.json"),
            json!({ "globals": { "withdraw_enabled": false } }).to_string(),
        )
        .unwrap();
        let legacy = load_effective_globals_for_server(dir.path(), "Jp");
        assert_eq!(legacy["withdraw_enabled"], false);
    }

    #[test]
    fn release_display_response_error_maps_non_ok_responses_before_cleanup() {
        use crate::fgaa_android_runtime::AndroidReleaseDisplayResponse;

        let ok_resp = AndroidReleaseDisplayResponse {
            ok: true,
            released: true,
            previous_display_id: Some(7),
            message: "Virtual display released".into(),
        };
        assert!(release_display_response_error(&ok_resp).is_none());

        let running_resp = AndroidReleaseDisplayResponse {
            ok: false,
            released: false,
            previous_display_id: Some(7),
            message: "An automation task is currently running; stop it before releasing the display"
                .into(),
        };
        match release_display_response_error(&running_resp) {
            Some(DispatchError::Structured {
                status,
                code,
                message,
                ..
            }) => {
                assert_eq!(status, 409);
                assert_eq!(code, "TASK_RUNNING");
                assert!(message.contains("currently running"));
            }
            other => panic!("expected 409 TASK_RUNNING, got {other:?}"),
        }

        let failed_resp = AndroidReleaseDisplayResponse {
            ok: false,
            released: false,
            previous_display_id: Some(7),
            message: "Binder died while disconnecting display".into(),
        };
        match release_display_response_error(&failed_resp) {
            Some(DispatchError::Structured {
                status,
                code,
                message,
                ..
            }) => {
                assert_eq!(status, 503);
                assert_eq!(code, "RELEASE_DISPLAY_FAILED");
                assert_eq!(message, "Binder died while disconnecting display");
            }
            other => panic!("expected 503 RELEASE_DISPLAY_FAILED, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn fail_pending_sim_requests_unblocks_waiters_immediately_on_webview_reclaim() {
        let (tx, rx) = oneshot::channel();
        {
            let mut map = pending_sim_requests()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            map.insert("sim-reclaim-test".into(), tx);
        }
        let failed = fail_pending_sim_requests("WebView reclaimed");
        assert!(failed >= 1);
        let outcome = rx.await.expect("oneshot must receive error instead of dropping");
        let err = outcome.expect_err("expected SIMULATOR_UNAVAILABLE error");
        assert!(err.starts_with("SIMULATOR_UNAVAILABLE:"));
        assert!(err.contains("WebView reclaimed"));
    }
}

#[cfg(any(target_os = "android", test))]
fn release_display_response_error(
    resp: &crate::fgaa_android_runtime::AndroidReleaseDisplayResponse,
) -> Option<DispatchError> {
    if resp.ok {
        return None;
    }
    let msg_lower = resp.message.to_ascii_lowercase();
    let is_running = msg_lower.contains("task_running")
        || msg_lower.contains("currently running")
        || msg_lower.contains("running task");
    let (status, code) = if is_running {
        (409, "TASK_RUNNING")
    } else {
        (503, "RELEASE_DISPLAY_FAILED")
    };
    Some(DispatchError::Structured {
        status,
        code: code.into(),
        message: resp.message.clone(),
        missing_permissions: Vec::new(),
    })
}
