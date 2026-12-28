use crate::fgaa_storage::{atomic_write, storage_root};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex, OnceLock,
};
use std::time::{Duration, Instant};

const AI_CONFIG_VERSION: u32 = 1;
const MAX_CONFIG_BYTES: usize = 2 * 1024 * 1024;
#[cfg(all(windows, not(test)))]
const CREDENTIAL_PREFIX: &str = "io.github.heptagon196.fgaa:ai:";

static CONFIG_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static IN_FLIGHT: OnceLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = OnceLock::new();
static USAGE_STATS: OnceLock<Mutex<AiUsageAccumulator>> = OnceLock::new();

fn config_lock() -> &'static Mutex<()> {
    CONFIG_LOCK.get_or_init(|| Mutex::new(()))
}

fn in_flight_map() -> &'static Mutex<HashMap<String, Arc<AtomicBool>>> {
    IN_FLIGHT.get_or_init(|| Mutex::new(HashMap::new()))
}

fn usage_accumulator() -> &'static Mutex<AiUsageAccumulator> {
    USAGE_STATS.get_or_init(|| Mutex::new(AiUsageAccumulator::default()))
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiUsageBucket {
    pub requests: u64,
    pub succeeded: u64,
    pub failed: u64,
    pub cancelled: u64,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub total_tokens: u64,
    pub unknown_usage_requests: u64,
    pub total_duration_ms: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiUsageAccumulator {
    pub total: AiUsageBucket,
    pub by_provider: HashMap<String, AiUsageBucket>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiModelSelection {
    pub provider_id: String,
    pub model: String,
}

fn default_allow_account_summary() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiProviderConfig {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub preset_id: Option<String>,
    pub base_url: String,
    pub model: String,
    #[serde(default)]
    pub models: Vec<String>,
    #[serde(default = "default_allow_account_summary")]
    pub allow_account_summary: bool,
    #[serde(default)]
    pub supports_tools: Option<bool>,
    #[serde(default)]
    pub supports_vision: Option<bool>,
    #[serde(default)]
    pub context_window_tokens: Option<u32>,
    #[serde(default)]
    pub has_api_key: bool,
    #[serde(default)]
    pub api_key_hint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiHostConfig {
    pub version: u32,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub providers: Vec<AiProviderConfig>,
    #[serde(default)]
    pub planner_model: Option<AiModelSelection>,
    #[serde(default)]
    pub executor_model: Option<AiModelSelection>,
    #[serde(default = "default_max_tool_rounds")]
    pub max_tool_rounds: u32,
    #[serde(default = "default_max_simulations")]
    pub max_simulations_per_request: u32,
    #[serde(default = "default_auto_compaction")]
    pub auto_compaction_enabled: bool,
    #[serde(default = "default_context_window_tokens")]
    pub default_context_window_tokens: u32,
    #[serde(default)]
    pub enable_external_mcp: bool,
}

fn default_max_tool_rounds() -> u32 {
    20
}

fn default_max_simulations() -> u32 {
    320
}

fn default_auto_compaction() -> bool {
    true
}

fn default_context_window_tokens() -> u32 {
    65536
}

impl Default for AiHostConfig {
    fn default() -> Self {
        Self {
            version: AI_CONFIG_VERSION,
            enabled: false,
            providers: Vec::new(),
            planner_model: None,
            executor_model: None,
            max_tool_rounds: default_max_tool_rounds(),
            max_simulations_per_request: default_max_simulations(),
            auto_compaction_enabled: default_auto_compaction(),
            default_context_window_tokens: default_context_window_tokens(),
            enable_external_mcp: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProxyChatRequest {
    pub request_id: String,
    pub provider_id: String,
    pub model: Option<String>,
    pub messages: Vec<Value>,
    #[serde(default)]
    pub tools: Option<Vec<Value>>,
    #[serde(default)]
    pub tool_choice: Option<Value>,
    #[serde(default)]
    pub temperature: Option<f64>,
    #[serde(default)]
    pub max_tokens: Option<u32>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub stream: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProxyStreamEvent {
    pub request_id: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stage_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finish_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProxyToolCall {
    pub id: String,
    pub name: String,
    pub arguments: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProxyUsage {
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub total_tokens: u64,
    pub known: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProxyChatResponse {
    pub request_id: String,
    pub provider_id: String,
    pub model: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_content: Option<String>,
    pub tool_calls: Vec<AiProxyToolCall>,
    pub finish_reason: String,
    pub usage: AiProxyUsage,
    pub duration_ms: u64,
    pub status_code: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiConnectionTestResult {
    pub ok: bool,
    pub status_code: u16,
    pub duration_ms: u64,
    pub supports_tools: Option<bool>,
    pub supports_vision: Option<bool>,
    pub model_echo: Option<String>,
    pub error_code: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiRemoteModelInfo {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owned_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiListModelsResult {
    pub ok: bool,
    pub status_code: u16,
    pub duration_ms: u64,
    pub models: Vec<AiRemoteModelInfo>,
    pub error_code: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiRuntimeCapabilities {
    pub platform: String,
    pub pi_core_version: String,
    pub credential_backend: String,
    pub foreground_pi_ready: bool,
    pub background_headless_pi_ready: bool,
    pub background_status_reason: String,
    pub host_proxy_transport: bool,
}

fn validate_provider_id(id: &str) -> Result<(), String> {
    if id.is_empty()
        || id.len() > 64
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("Invalid AI provider id".into());
    }
    Ok(())
}

fn validate_base_url(url: &str) -> Result<String, String> {
    let trimmed = url.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("AI provider baseUrl cannot be empty".into());
    }
    let parsed = reqwest::Url::parse(trimmed).map_err(|_| "Invalid AI provider baseUrl".to_string())?;
    let scheme = parsed.scheme();
    let host = parsed.host_str().unwrap_or_default();
    let is_loopback = host == "localhost" || host == "127.0.0.1" || host == "::1";
    if scheme != "https" && !(scheme == "http" && is_loopback) {
        return Err("AI provider baseUrl must use https:// (or http:// for localhost)".into());
    }
    Ok(trimmed.to_string())
}

fn has_openai_compat_version_suffix(clean: &str) -> bool {
    let lower = clean.to_ascii_lowercase();
    if lower.ends_with("/openai") || lower.ends_with("/v1beta") {
        return true;
    }
    if let Some(last) = lower.rsplit('/').next() {
        let mut chars = last.chars();
        if chars.next() == Some('v') {
            let rest: String = chars.collect();
            if !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit()) {
                return true;
            }
        }
    }
    false
}

fn build_chat_completions_url(base_url: &str) -> String {
    let clean = base_url.trim().trim_end_matches('/');
    if clean.ends_with("/chat/completions") {
        clean.to_string()
    } else if has_openai_compat_version_suffix(clean) {
        format!("{clean}/chat/completions")
    } else {
        format!("{clean}/v1/chat/completions")
    }
}

fn build_models_url(base_url: &str) -> String {
    let clean = base_url.trim().trim_end_matches('/');
    let stripped = clean.strip_suffix("/chat/completions").unwrap_or(clean);
    if stripped.ends_with("/models") {
        stripped.to_string()
    } else if has_openai_compat_version_suffix(stripped) {
        format!("{stripped}/models")
    } else {
        format!("{stripped}/v1/models")
    }
}

pub fn make_secret_hint(secret: &str) -> Option<String> {
    let trimmed = secret.trim();
    if trimmed.is_empty() {
        return None;
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 4 {
        return Some("****".into());
    }
    let suffix: String = chars[chars.len() - 4..].iter().collect();
    Some(format!("****{suffix}"))
}

pub fn redact_secret_from_text(text: &str, secret: Option<&str>) -> String {
    let mut output = text.to_string();
    if let Some(key) = secret {
        let trimmed = key.trim();
        if trimmed.len() >= 4 {
            output = output.replace(trimmed, "[REDACTED_API_KEY]");
        }
    }
    output
}

fn config_path(root: &Path) -> PathBuf {
    root.join("data").join("fgaa").join("ai-config.json")
}

#[cfg(any(not(windows), test))]
fn vault_path(root: &Path) -> PathBuf {
    root.join("data").join("fgaa").join("ai-secrets.vault")
}

// ---------- Secret Storage (OS Credential Store on Windows, restricted host file fallback) ----------

#[cfg(all(windows, not(test)))]
mod secret_store {
    use super::CREDENTIAL_PREFIX;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use std::ptr;

    const CRED_TYPE_GENERIC: u32 = 1;
    const CRED_PERSIST_LOCAL_MACHINE: u32 = 2;

    #[repr(C)]
    struct CredentialW {
        flags: u32,
        cred_type: u32,
        target_name: *mut u16,
        comment: *mut u16,
        last_written_low: u32,
        last_written_high: u32,
        credential_blob_size: u32,
        credential_blob: *mut u8,
        persist: u32,
        attribute_count: u32,
        attributes: *mut std::ffi::c_void,
        target_alias: *mut u16,
        user_name: *mut u16,
    }

    #[link(name = "advapi32")]
    extern "system" {
        fn CredWriteW(credential: *const CredentialW, flags: u32) -> i32;
        fn CredReadW(
            target_name: *const u16,
            cred_type: u32,
            flags: u32,
            credential: *mut *mut CredentialW,
        ) -> i32;
        fn CredDeleteW(target_name: *const u16, cred_type: u32, flags: u32) -> i32;
        fn CredFree(buffer: *mut std::ffi::c_void);
    }

    fn to_wide(value: &str) -> Vec<u16> {
        OsStr::new(value)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    pub fn backend_name() -> &'static str {
        "windows_credential_manager"
    }

    pub fn write_secret(_root: &Path, provider_id: &str, secret: &str) -> Result<(), String> {
        let mut target = to_wide(&format!("{CREDENTIAL_PREFIX}{provider_id}"));
        let mut user = to_wide("fgaa-ai-provider");
        let mut bytes = secret.as_bytes().to_vec();
        let cred = CredentialW {
            flags: 0,
            cred_type: CRED_TYPE_GENERIC,
            target_name: target.as_mut_ptr(),
            comment: ptr::null_mut(),
            last_written_low: 0,
            last_written_high: 0,
            credential_blob_size: bytes.len() as u32,
            credential_blob: bytes.as_mut_ptr(),
            persist: CRED_PERSIST_LOCAL_MACHINE,
            attribute_count: 0,
            attributes: ptr::null_mut(),
            target_alias: ptr::null_mut(),
            user_name: user.as_mut_ptr(),
        };
        let ok = unsafe { CredWriteW(&cred, 0) };
        if ok == 0 {
            return Err("Failed to write AI credential to Windows Credential Manager".into());
        }
        Ok(())
    }

    pub fn read_secret(_root: &Path, provider_id: &str) -> Result<Option<String>, String> {
        let target = to_wide(&format!("{CREDENTIAL_PREFIX}{provider_id}"));
        let mut out: *mut CredentialW = ptr::null_mut();
        let ok = unsafe { CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut out) };
        if ok == 0 || out.is_null() {
            return Ok(None);
        }
        let result = unsafe {
            let cred = &*out;
            if cred.credential_blob.is_null() || cred.credential_blob_size == 0 {
                Ok(None)
            } else {
                let slice =
                    std::slice::from_raw_parts(cred.credential_blob, cred.credential_blob_size as usize);
                String::from_utf8(slice.to_vec())
                    .map(Some)
                    .map_err(|_| "Corrupted credential encoding".to_string())
            }
        };
        unsafe { CredFree(out as *mut std::ffi::c_void) };
        result
    }

    pub fn delete_secret(_root: &Path, provider_id: &str) -> Result<(), String> {
        let target = to_wide(&format!("{CREDENTIAL_PREFIX}{provider_id}"));
        unsafe {
            let _ = CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0);
        }
        Ok(())
    }
}

#[cfg(any(not(windows), test))]
mod secret_store {
    use super::vault_path;
    use crate::fgaa_storage::atomic_write;
    use std::collections::HashMap;
    use std::fs;
    use std::path::Path;

    pub fn backend_name() -> &'static str {
        #[cfg(target_os = "android")]
        {
            "android_private_host_vault"
        }
        #[cfg(not(target_os = "android"))]
        {
            "host_private_vault"
        }
    }

    fn load_map(root: &Path) -> Result<HashMap<String, String>, String> {
        let path = vault_path(root);
        if !path.exists() {
            return Ok(HashMap::new());
        }
        let raw = fs::read_to_string(&path).map_err(|e| e.to_string())?;
        serde_json::from_str(&raw).map_err(|_| "Corrupted AI secret vault".to_string())
    }

    fn save_map(root: &Path, map: &HashMap<String, String>) -> Result<(), String> {
        let path = vault_path(root);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let payload = serde_json::to_string(map).map_err(|e| e.to_string())?;
        atomic_write(&path, &payload)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
        }
        Ok(())
    }

    pub fn write_secret(root: &Path, provider_id: &str, secret: &str) -> Result<(), String> {
        let mut map = load_map(root)?;
        map.insert(provider_id.to_string(), secret.to_string());
        save_map(root, &map)
    }

    pub fn read_secret(root: &Path, provider_id: &str) -> Result<Option<String>, String> {
        let map = load_map(root)?;
        Ok(map.get(provider_id).cloned())
    }

    pub fn delete_secret(root: &Path, provider_id: &str) -> Result<(), String> {
        let mut map = load_map(root)?;
        map.remove(provider_id);
        save_map(root, &map)
    }
}

fn load_config_from(root: &Path) -> Result<AiHostConfig, String> {
    let path = config_path(root);
    let mut cfg = if path.exists() {
        let meta = fs::metadata(&path).map_err(|e| e.to_string())?;
        if meta.len() > MAX_CONFIG_BYTES as u64 {
            return Err("AI config too large".into());
        }
        let raw = fs::read_to_string(&path).map_err(|e| e.to_string())?;
        let parsed: AiHostConfig = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
        if parsed.version != AI_CONFIG_VERSION {
            return Err(format!("Unsupported AI config version: {}", parsed.version));
        }
        parsed
    } else {
        AiHostConfig::default()
    };

    for provider in &mut cfg.providers {
        let secret = secret_store::read_secret(root, &provider.id)?;
        provider.has_api_key = secret.as_deref().is_some_and(|s| !s.trim().is_empty());
        provider.api_key_hint = secret.as_deref().and_then(make_secret_hint);
    }
    Ok(cfg)
}

fn save_config_to(root: &Path, mut cfg: AiHostConfig) -> Result<AiHostConfig, String> {
    if cfg.version == 0 {
        cfg.version = AI_CONFIG_VERSION;
    }
    if cfg.version != AI_CONFIG_VERSION {
        return Err(format!("Unsupported AI config version: {}", cfg.version));
    }
    cfg.max_tool_rounds = cfg.max_tool_rounds.clamp(1, 64);
    cfg.max_simulations_per_request = cfg.max_simulations_per_request.clamp(1, 2000);

    let mut seen = std::collections::HashSet::new();
    for provider in &mut cfg.providers {
        validate_provider_id(&provider.id)?;
        if !seen.insert(provider.id.clone()) {
            return Err(format!("Duplicate AI provider id: {}", provider.id));
        }
        provider.base_url = validate_base_url(&provider.base_url)?;
        provider.name = provider.name.trim().to_string();
        provider.preset_id = provider
            .preset_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string());
        provider.model = provider.model.trim().to_string();
        let mut dedup_models: Vec<String> = Vec::new();
        let mut seen_models = std::collections::HashSet::new();
        for item in &provider.models {
            let trimmed = item.trim();
            if !trimmed.is_empty() && seen_models.insert(trimmed.to_string()) {
                dedup_models.push(trimmed.to_string());
            }
        }
        if !provider.model.is_empty() && seen_models.insert(provider.model.clone()) {
            dedup_models.insert(0, provider.model.clone());
        }
        provider.models = dedup_models;
        // Never persist secret material or stale key flags into JSON config.
        provider.has_api_key = false;
        provider.api_key_hint = None;
    }

    let path = config_path(root);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let encoded = serde_json::to_string_pretty(&cfg).map_err(|e| e.to_string())?;
    atomic_write(&path, &encoded)?;
    load_config_from(root)
}

fn record_usage(
    provider_id: &str,
    succeeded: bool,
    cancelled: bool,
    usage: Option<&AiProxyUsage>,
    duration_ms: u64,
) {
    if let Ok(mut guard) = usage_accumulator().lock() {
        let update = |bucket: &mut AiUsageBucket| {
            bucket.requests += 1;
            bucket.total_duration_ms += duration_ms;
            if cancelled {
                bucket.cancelled += 1;
            } else if succeeded {
                bucket.succeeded += 1;
            } else {
                bucket.failed += 1;
            }
            if let Some(u) = usage {
                if u.known {
                    bucket.prompt_tokens += u.prompt_tokens;
                    bucket.completion_tokens += u.completion_tokens;
                    bucket.total_tokens += u.total_tokens;
                } else {
                    bucket.unknown_usage_requests += 1;
                }
            }
        };
        update(&mut guard.total);
        let entry = guard
            .by_provider
            .entry(provider_id.to_string())
            .or_default();
        update(entry);
    }
}

fn classify_http_error(status: u16, body: &str, secret: Option<&str>) -> String {
    let safe_body = redact_secret_from_text(body, secret);
    let snippet: String = safe_body.chars().take(240).collect();
    match status {
        401 | 403 => format!("AI_AUTH_ERROR ({status}): API key rejected or unauthorized. {snippet}"),
        429 => format!("AI_RATE_LIMIT ({status}): Rate limit or quota exceeded. {snippet}"),
        408 | 504 => format!("AI_TIMEOUT ({status}): Upstream model timed out. {snippet}"),
        500..=599 => format!("AI_UPSTREAM_ERROR ({status}): Upstream service error. {snippet}"),
        _ => format!("AI_HTTP_ERROR ({status}): {snippet}"),
    }
}

struct InFlightGuard {
    request_id: String,
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        if let Ok(mut inflight) = in_flight_map().lock() {
            inflight.remove(&self.request_id);
        }
    }
}

fn register_in_flight(request_id: &str) -> (Arc<AtomicBool>, InFlightGuard) {
    let cancel_flag = Arc::new(AtomicBool::new(false));
    {
        let mut inflight = in_flight_map().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(prev) = inflight.insert(request_id.to_owned(), cancel_flag.clone()) {
            prev.store(true, Ordering::SeqCst);
        }
    }
    (
        cancel_flag,
        InFlightGuard {
            request_id: request_id.to_owned(),
        },
    )
}

pub async fn execute_proxy_chat_stream<F>(
    root: &Path,
    request: AiProxyChatRequest,
    mut on_event: F,
) -> Result<AiProxyChatResponse, String>
where
    F: FnMut(AiProxyStreamEvent),
{
    if request.request_id.trim().is_empty() {
        return Err("requestId cannot be empty".into());
    }
    validate_provider_id(&request.provider_id)?;

    let (provider, secret) = {
        let _guard = config_lock().lock().unwrap_or_else(|e| e.into_inner());
        let cfg = load_config_from(root)?;
        let provider = cfg
            .providers
            .into_iter()
            .find(|p| p.id == request.provider_id)
            .ok_or_else(|| format!("AI provider not found: {}", request.provider_id))?;
        let secret = secret_store::read_secret(root, &provider.id)?;
        (provider, secret)
    };

    let model = request
        .model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&provider.model)
        .to_string();
    if model.is_empty() {
        return Err("AI model cannot be empty".into());
    }

    let (cancel_flag, _guard) = register_in_flight(&request.request_id);
    let started = Instant::now();
    let timeout = Duration::from_millis(request.timeout_ms.unwrap_or(90_000).clamp(1_000, 300_000));
    let client = reqwest::Client::builder()
        .timeout(timeout)
        .build()
        .map_err(|e| format!("AI_NETWORK_ERROR: {e}"))?;

    let want_stream = request.stream.unwrap_or(true);
    let outbound_messages = normalize_outbound_messages(&request.messages);
    let mut body = json!({
        "model": model,
        "messages": outbound_messages,
        "stream": want_stream,
    });
    if want_stream {
        body["stream_options"] = json!({ "include_usage": true });
    }
    if let Some(tools) = &request.tools {
        if !tools.is_empty() {
            body["tools"] = Value::Array(tools.clone());
            if let Some(choice) = &request.tool_choice {
                body["tool_choice"] = choice.clone();
            }
        }
    }
    if let Some(temp) = request.temperature {
        body["temperature"] = json!(temp);
    }
    if let Some(max_tokens) = request.max_tokens {
        body["max_tokens"] = json!(max_tokens);
    }

    let lang = crate::app_lang::current_app_lang();
    on_event(AiProxyStreamEvent {
        request_id: request.request_id.clone(),
        kind: "stage".into(),
        text: None,
        stage_label: Some(
            lang.pick(
                "正在连接模型服务…",
                "正在連線模型服務…",
                "Connecting to model service…",
                "モデルサービスに接続中…",
                "모델 서비스에 연결 중…",
            )
            .into(),
        ),
        finish_reason: None,
        error_message: None,
    });

    let endpoint = build_chat_completions_url(&provider.base_url);
    let mut builder = client
        .post(&endpoint)
        .header("Content-Type", "application/json");
    if want_stream {
        builder = builder.header("Accept", "text/event-stream");
    }
    if let Some(key) = secret.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        builder = builder.header("Authorization", format!("Bearer {key}"));
    }

    let send_future = builder.json(&body).send();
    let cancel_check = cancel_flag.clone();
    let response_result = tokio::select! {
        res = send_future => res,
        _ = async {
            loop {
                if cancel_check.load(Ordering::SeqCst) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        } => {
            let elapsed = started.elapsed().as_millis() as u64;
            record_usage(&request.provider_id, false, true, None, elapsed);
            return Err("AI_CANCELLED: Request cancelled by user".into());
        }
    };

    let response = match response_result {
        Ok(resp) => resp,
        Err(err) => {
            let elapsed = started.elapsed().as_millis() as u64;
            record_usage(&request.provider_id, false, false, None, elapsed);
            let safe = redact_secret_from_text(&err.to_string(), secret.as_deref());
            return Err(format!("AI_NETWORK_ERROR: {safe}"));
        }
    };

    let status_code = response.status().as_u16();
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();

    if !(200..300).contains(&status_code) {
        let text = response.text().await.unwrap_or_default();
        let duration_ms = started.elapsed().as_millis() as u64;
        record_usage(&request.provider_id, false, false, None, duration_ms);
        return Err(classify_http_error(status_code, &text, secret.as_deref()));
    }

    if !want_stream || !content_type.contains("text/event-stream") {
        on_event(AiProxyStreamEvent {
            request_id: request.request_id.clone(),
            kind: "stage".into(),
            text: None,
            stage_label: Some(
                lang.pick(
                    "模型已返回完整回复",
                    "模型已傳回完整回覆",
                    "Model returned complete response",
                    "モデルから完全な応答を受信しました",
                    "모델이 전체 응답을 반환했습니다",
                )
                .into(),
            ),
            finish_reason: None,
            error_message: None,
        });
        let cancel_body = cancel_flag.clone();
        let text_res = tokio::select! {
            res = response.text() => res,
            _ = async {
                loop {
                    if cancel_body.load(Ordering::SeqCst) {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            } => {
                let elapsed = started.elapsed().as_millis() as u64;
                record_usage(&request.provider_id, false, true, None, elapsed);
                return Err("AI_CANCELLED: Request cancelled by user".into());
            }
        };
        let text = match text_res {
            Ok(t) => t,
            Err(err) => {
                let elapsed = started.elapsed().as_millis() as u64;
                record_usage(&request.provider_id, false, false, None, elapsed);
                let safe = redact_secret_from_text(&err.to_string(), secret.as_deref());
                return Err(format!("AI_NETWORK_ERROR: {safe}"));
            }
        };
        let duration_ms = started.elapsed().as_millis() as u64;
        let parsed: Value = serde_json::from_str(&text).map_err(|_| {
            record_usage(&request.provider_id, false, false, None, duration_ms);
            "AI_PARSE_ERROR: Invalid JSON response from model endpoint".to_string()
        })?;
        let resp = parse_full_chat_json(&request, &model, status_code, duration_ms, &parsed)?;
        if !resp.content.is_empty() {
            on_event(AiProxyStreamEvent {
                request_id: request.request_id.clone(),
                kind: "text_delta".into(),
                text: Some(resp.content.clone()),
                stage_label: None,
                finish_reason: None,
                error_message: None,
            });
        }
        on_event(AiProxyStreamEvent {
            request_id: request.request_id.clone(),
            kind: "done".into(),
            text: None,
            stage_label: None,
            finish_reason: Some(resp.finish_reason.clone()),
            error_message: None,
        });
        return Ok(resp);
    }

    let mut byte_stream = response.bytes_stream();
    let mut line_buf: Vec<u8> = Vec::new();
    let mut acc_content = String::new();
    let mut acc_reasoning = String::new();
    let mut acc_model = model.clone();
    let mut finish_reason: Option<String> = None;
    let mut usage = AiProxyUsage {
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
        known: false,
    };
    let mut tool_acc: BTreeMap<usize, (String, String, String)> = BTreeMap::new();

    loop {
        if cancel_flag.load(Ordering::SeqCst) {
            let elapsed = started.elapsed().as_millis() as u64;
            record_usage(&request.provider_id, false, true, None, elapsed);
            return Err("AI_CANCELLED: Request cancelled by user".into());
        }

        let cancel_chunk = cancel_flag.clone();
        let next_chunk = tokio::select! {
            chunk = byte_stream.next() => chunk,
            _ = async {
                loop {
                    if cancel_chunk.load(Ordering::SeqCst) {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            } => {
                let elapsed = started.elapsed().as_millis() as u64;
                record_usage(&request.provider_id, false, true, None, elapsed);
                return Err("AI_CANCELLED: Request cancelled by user".into());
            }
        };

        let Some(chunk_res) = next_chunk else {
            if let Some(raw_line) = flush_sse_remaining_line(&mut line_buf) {
                let trimmed = raw_line.trim();
                if let Some(data_part) = trimmed.strip_prefix("data:") {
                    let payload = data_part.trim();
                    if payload != "[DONE]" {
                        if let Ok(chunk_json) = serde_json::from_str::<Value>(payload) {
                            if let Some(choice) = chunk_json
                                .get("choices")
                                .and_then(|v| v.as_array())
                                .and_then(|arr| arr.first())
                            {
                                if let Some(reasoning) = choice
                                    .get("delta")
                                    .and_then(|d| {
                                        d.get("reasoning_content")
                                            .or_else(|| d.get("reasoning"))
                                    })
                                    .and_then(|v| v.as_str())
                                {
                                    if !reasoning.is_empty() {
                                        acc_reasoning.push_str(reasoning);
                                        on_event(AiProxyStreamEvent {
                                            request_id: request.request_id.clone(),
                                            kind: "reasoning_delta".into(),
                                            text: Some(reasoning.to_string()),
                                            stage_label: None,
                                            finish_reason: None,
                                            error_message: None,
                                        });
                                    }
                                }
                                if let Some(text) = choice
                                    .get("delta")
                                    .and_then(|d| d.get("content"))
                                    .and_then(|v| v.as_str())
                                {
                                    if !text.is_empty() {
                                        acc_content.push_str(text);
                                        on_event(AiProxyStreamEvent {
                                            request_id: request.request_id.clone(),
                                            kind: "text_delta".into(),
                                            text: Some(text.to_string()),
                                            stage_label: None,
                                            finish_reason: None,
                                            error_message: None,
                                        });
                                    }
                                }
                            }
                        }
                    }
                }
            }
            break;
        };
        let bytes = match chunk_res {
            Ok(b) => b,
            Err(err) => {
                let elapsed = started.elapsed().as_millis() as u64;
                record_usage(&request.provider_id, false, false, None, elapsed);
                let safe = redact_secret_from_text(&err.to_string(), secret.as_deref());
                return Err(format!("AI_NETWORK_ERROR: {safe}"));
            }
        };

        for raw_line in push_sse_bytes_and_drain_lines(&mut line_buf, &bytes) {

            let trimmed = raw_line.trim();
            if trimmed.is_empty() || trimmed.starts_with(':') {
                continue;
            }
            let Some(data_part) = trimmed.strip_prefix("data:") else {
                continue;
            };
            let payload = data_part.trim();
            if payload == "[DONE]" {
                break;
            }
            let Ok(chunk_json) = serde_json::from_str::<Value>(payload) else {
                continue;
            };
            if let Some(m) = chunk_json.get("model").and_then(|v| v.as_str()) {
                if !m.is_empty() {
                    acc_model = m.to_string();
                }
            }
            if let Some(u) = chunk_json.get("usage").filter(|v| v.is_object()) {
                let p = u.get("prompt_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
                let c = u.get("completion_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
                let t = u.get("total_tokens").and_then(|v| v.as_u64()).unwrap_or(p + c);
                usage = AiProxyUsage {
                    prompt_tokens: p,
                    completion_tokens: c,
                    total_tokens: t,
                    known: true,
                };
            }
            if let Some(choice) = chunk_json
                .get("choices")
                .and_then(|v| v.as_array())
                .and_then(|arr| arr.first())
            {
                if let Some(fr) = choice.get("finish_reason").and_then(|v| v.as_str()) {
                    if !fr.is_empty() {
                        finish_reason = Some(fr.to_string());
                    }
                }
                if let Some(delta) = choice.get("delta") {
                    if let Some(reasoning) = delta
                        .get("reasoning_content")
                        .or_else(|| delta.get("reasoning"))
                        .and_then(|v| v.as_str())
                    {
                        if !reasoning.is_empty() {
                            acc_reasoning.push_str(reasoning);
                            on_event(AiProxyStreamEvent {
                                request_id: request.request_id.clone(),
                                kind: "reasoning_delta".into(),
                                text: Some(reasoning.to_string()),
                                stage_label: None,
                                finish_reason: None,
                                error_message: None,
                            });
                        }
                    }
                    if let Some(text) = delta.get("content").and_then(|v| v.as_str()) {
                        if !text.is_empty() {
                            acc_content.push_str(text);
                            on_event(AiProxyStreamEvent {
                                request_id: request.request_id.clone(),
                                kind: "text_delta".into(),
                                text: Some(text.to_string()),
                                stage_label: None,
                                finish_reason: None,
                                error_message: None,
                            });
                        }
                    }
                    if let Some(tc_arr) = delta.get("tool_calls").and_then(|v| v.as_array()) {
                        for tc in tc_arr {
                            let idx = tc.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                            let entry = tool_acc.entry(idx).or_insert_with(|| {
                                (format!("call_{idx}"), String::new(), String::new())
                            });
                            if let Some(id) = tc.get("id").and_then(|v| v.as_str()) {
                                if !id.is_empty() {
                                    entry.0 = id.to_string();
                                }
                            }
                            if let Some(func) = tc.get("function") {
                                if let Some(name) = func.get("name").and_then(|v| v.as_str()) {
                                    entry.1.push_str(name);
                                }
                                if let Some(args) = func.get("arguments").and_then(|v| v.as_str()) {
                                    entry.2.push_str(args);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    let duration_ms = started.elapsed().as_millis() as u64;
    let tool_calls: Vec<AiProxyToolCall> = tool_acc
        .into_values()
        .filter(|(_, name, _)| !name.is_empty())
        .map(|(id, name, args)| AiProxyToolCall {
            id,
            name,
            arguments: if args.is_empty() { "{}".to_string() } else { args },
        })
        .collect();
    let final_finish = finish_reason.unwrap_or_else(|| {
        if tool_calls.is_empty() {
            "stop".to_string()
        } else {
            "tool_calls".to_string()
        }
    });
    record_usage(
        &request.provider_id,
        true,
        false,
        usage.known.then_some(&usage),
        duration_ms,
    );
    on_event(AiProxyStreamEvent {
        request_id: request.request_id.clone(),
        kind: "done".into(),
        text: None,
        stage_label: None,
        finish_reason: Some(final_finish.clone()),
        error_message: None,
    });
    Ok(AiProxyChatResponse {
        request_id: request.request_id,
        provider_id: request.provider_id,
        model: acc_model,
        content: acc_content,
        reasoning_content: (!acc_reasoning.is_empty()).then_some(acc_reasoning),
        tool_calls,
        finish_reason: final_finish,
        usage,
        duration_ms,
        status_code,
    })
}

fn parse_full_chat_json(
    request: &AiProxyChatRequest,
    model: &str,
    status_code: u16,
    duration_ms: u64,
    parsed: &Value,
) -> Result<AiProxyChatResponse, String> {
    let choice = parsed
        .get("choices")
        .and_then(|c| c.as_array())
        .and_then(|arr| arr.first())
        .ok_or_else(|| {
            record_usage(&request.provider_id, false, false, None, duration_ms);
            "AI_PARSE_ERROR: Missing choices[0] in model response".to_string()
        })?;

    let message = choice.get("message").unwrap_or(&Value::Null);
    let content = match message.get("content") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .filter_map(|p| p.get("text").and_then(|t| t.as_str()))
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    };
    let reasoning_content = message
        .get("reasoning_content")
        .or_else(|| message.get("reasoning"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let mut tool_calls = Vec::new();
    if let Some(calls) = message.get("tool_calls").and_then(|v| v.as_array()) {
        for (idx, call) in calls.iter().enumerate() {
            let id = call
                .get("id")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
                .unwrap_or_else(|| format!("call_{idx}"));
            let func = call.get("function").unwrap_or(&Value::Null);
            let name = func
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let arguments = match func.get("arguments") {
                Some(Value::String(s)) => s.clone(),
                Some(other) => other.to_string(),
                None => "{}".to_string(),
            };
            if !name.is_empty() {
                tool_calls.push(AiProxyToolCall {
                    id,
                    name,
                    arguments,
                });
            }
        }
    }

    let finish_reason = choice
        .get("finish_reason")
        .and_then(|v| v.as_str())
        .unwrap_or(if tool_calls.is_empty() {
            "stop"
        } else {
            "tool_calls"
        })
        .to_string();

    let usage = if let Some(u) = parsed.get("usage").filter(|v| v.is_object()) {
        let prompt = u.get("prompt_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
        let completion = u
            .get("completion_tokens")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let total = u
            .get("total_tokens")
            .and_then(|v| v.as_u64())
            .unwrap_or(prompt + completion);
        AiProxyUsage {
            prompt_tokens: prompt,
            completion_tokens: completion,
            total_tokens: total,
            known: true,
        }
    } else {
        AiProxyUsage {
            prompt_tokens: 0,
            completion_tokens: 0,
            total_tokens: 0,
            known: false,
        }
    };

    record_usage(&request.provider_id, true, false, Some(&usage), duration_ms);

    let echoed_model = parsed
        .get("model")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| model.to_string());

    Ok(AiProxyChatResponse {
        request_id: request.request_id.clone(),
        provider_id: request.provider_id.clone(),
        model: echoed_model,
        content,
        reasoning_content,
        tool_calls,
        finish_reason,
        usage,
        duration_ms,
        status_code,
    })
}

async fn execute_proxy_chat(
    root: &Path,
    mut request: AiProxyChatRequest,
) -> Result<AiProxyChatResponse, String> {
    request.stream = Some(false);
    execute_proxy_chat_stream(root, request, |_| {}).await
}

/// Valid 1x1 RGB PNG (67 bytes) used strictly for lightweight OpenAI-compatible vision capability detection.
const VISION_PROBE_1X1_PNG_BASE64: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

async fn probe_vision_capability(
    client: &reqwest::Client,
    endpoint: &str,
    model: &str,
    api_key: Option<&str>,
) -> Option<bool> {
    let vision_body = json!({
        "model": model.trim(),
        "messages": [{
            "role": "user",
            "content": [
                { "type": "text", "text": "ping" },
                {
                    "type": "image_url",
                    "image_url": {
                        "url": format!("data:image/png;base64,{VISION_PROBE_1X1_PNG_BASE64}")
                    }
                }
            ]
        }],
        "max_tokens": 8,
        "stream": false
    });
    let mut req = client
        .post(endpoint)
        .timeout(Duration::from_secs(12))
        .header("Content-Type", "application/json");
    if let Some(key) = api_key.map(str::trim).filter(|s| !s.is_empty()) {
        req = req.header("Authorization", format!("Bearer {key}"));
    }
    match req.json(&vision_body).send().await {
        Ok(resp) => {
            let status = resp.status().as_u16();
            if (200..300).contains(&status) {
                Some(true)
            } else if status == 400 || status == 422 {
                Some(false)
            } else {
                None
            }
        }
        Err(_) => None,
    }
}

async fn execute_test_connection(
    base_url: &str,
    model: &str,
    api_key: Option<&str>,
) -> AiConnectionTestResult {
    let started = Instant::now();
    let validated_url = match validate_base_url(base_url) {
        Ok(u) => u,
        Err(msg) => {
            return AiConnectionTestResult {
                ok: false,
                status_code: 0,
                duration_ms: 0,
                supports_tools: None,
                supports_vision: None,
                model_echo: None,
                error_code: Some("INVALID_URL".into()),
                message: msg,
            };
        }
    };
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return AiConnectionTestResult {
                ok: false,
                status_code: 0,
                duration_ms: started.elapsed().as_millis() as u64,
                supports_tools: None,
                supports_vision: None,
                model_echo: None,
                error_code: Some("NETWORK_ERROR".into()),
                message: e.to_string(),
            };
        }
    };

    let endpoint = build_chat_completions_url(&validated_url);
    let probe_body = json!({
        "model": model.trim(),
        "messages": [{"role": "user", "content": "ping"}],
        "tools": [{
            "type": "function",
            "function": {
                "name": "fgaa_capability_probe",
                "description": "Capability check probe",
                "parameters": {
                    "type": "object",
                    "properties": {},
                    "additionalProperties": false
                }
            }
        }],
        "max_tokens": 16,
        "stream": false
    });

    let mut req = client
        .post(&endpoint)
        .header("Content-Type", "application/json");
    if let Some(key) = api_key.map(str::trim).filter(|s| !s.is_empty()) {
        req = req.header("Authorization", format!("Bearer {key}"));
    }

    match req.json(&probe_body).send().await {
        Ok(resp) => {
            let status = resp.status().as_u16();
            let text = resp.text().await.unwrap_or_default();
            if (200..300).contains(&status) {
                let parsed: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
                let model_echo = parsed
                    .get("model")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                let supports_vision =
                    probe_vision_capability(&client, &endpoint, model, api_key).await;
                let elapsed = started.elapsed().as_millis() as u64;
                let message = match supports_vision {
                    Some(true) => "Connected (tools & vision supported)".into(),
                    Some(false) => "Connected (tools supported; vision unsupported)".into(),
                    None => "Connected (tools supported)".into(),
                };
                return AiConnectionTestResult {
                    ok: true,
                    status_code: status,
                    duration_ms: elapsed,
                    supports_tools: Some(true),
                    supports_vision,
                    model_echo,
                    error_code: None,
                    message,
                };
            }
            let elapsed = started.elapsed().as_millis() as u64;
            // Retry without tools when provider rejects tool schema (400/422)
            if status == 400 || status == 422 {
                let plain_body = json!({
                    "model": model.trim(),
                    "messages": [{"role": "user", "content": "ping"}],
                    "max_tokens": 16,
                    "stream": false
                });
                let mut retry = client
                    .post(&endpoint)
                    .header("Content-Type", "application/json");
                if let Some(key) = api_key.map(str::trim).filter(|s| !s.is_empty()) {
                    retry = retry.header("Authorization", format!("Bearer {key}"));
                }
                if let Ok(r2) = retry.json(&plain_body).send().await {
                    let s2 = r2.status().as_u16();
                    let t2 = r2.text().await.unwrap_or_default();
                    if (200..300).contains(&s2) {
                        let parsed: Value = serde_json::from_str(&t2).unwrap_or(Value::Null);
                        let supports_vision =
                            probe_vision_capability(&client, &endpoint, model, api_key).await;
                        let e2 = started.elapsed().as_millis() as u64;
                        let message = match supports_vision {
                            Some(true) => {
                                "Connected (vision supported; tool calling unsupported)".into()
                            }
                            _ => "Connected (text-only; tool calling unsupported)".into(),
                        };
                        return AiConnectionTestResult {
                            ok: true,
                            status_code: s2,
                            duration_ms: e2,
                            supports_tools: Some(false),
                            supports_vision,
                            model_echo: parsed
                                .get("model")
                                .and_then(|v| v.as_str())
                                .map(|s| s.to_string()),
                            error_code: None,
                            message,
                        };
                    }
                }
            }
            AiConnectionTestResult {
                ok: false,
                status_code: status,
                duration_ms: elapsed,
                supports_tools: None,
                supports_vision: None,
                model_echo: None,
                error_code: Some(if status == 401 || status == 403 {
                    "AUTH_ERROR".into()
                } else if status == 429 {
                    "RATE_LIMIT".into()
                } else {
                    format!("HTTP_{status}")
                }),
                message: classify_http_error(status, &text, api_key),
            }
        }
        Err(err) => AiConnectionTestResult {
            ok: false,
            status_code: 0,
            duration_ms: started.elapsed().as_millis() as u64,
            supports_tools: None,
            supports_vision: None,
            model_echo: None,
            error_code: Some("NETWORK_ERROR".into()),
            message: redact_secret_from_text(&err.to_string(), api_key),
        },
    }
}

fn parse_remote_models_payload(parsed: &Value) -> Vec<AiRemoteModelInfo> {
    let items: Option<&Vec<Value>> = parsed
        .get("data")
        .and_then(|v| v.as_array())
        .or_else(|| parsed.get("models").and_then(|v| v.as_array()))
        .or_else(|| parsed.as_array());

    let Some(arr) = items else {
        return Vec::new();
    };

    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for item in arr {
        let id = item
            .get("id")
            .or_else(|| item.get("name"))
            .and_then(|v| v.as_str())
            .or_else(|| item.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let Some(id) = id else {
            continue;
        };
        if !seen.insert(id.to_string()) {
            continue;
        }
        let owned_by = item
            .get("owned_by")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string());
        let created = item.get("created").and_then(|v| v.as_u64());
        out.push(AiRemoteModelInfo {
            id: id.to_string(),
            owned_by,
            created,
        });
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}

pub async fn execute_list_models(base_url: &str, api_key: Option<&str>) -> AiListModelsResult {
    let started = Instant::now();
    let validated_url = match validate_base_url(base_url) {
        Ok(u) => u,
        Err(msg) => {
            return AiListModelsResult {
                ok: false,
                status_code: 0,
                duration_ms: 0,
                models: Vec::new(),
                error_code: Some("INVALID_URL".into()),
                message: msg,
            };
        }
    };

    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return AiListModelsResult {
                ok: false,
                status_code: 0,
                duration_ms: started.elapsed().as_millis() as u64,
                models: Vec::new(),
                error_code: Some("NETWORK_ERROR".into()),
                message: e.to_string(),
            };
        }
    };

    let endpoint = build_models_url(&validated_url);
    let mut req = client.get(&endpoint).header("Accept", "application/json");
    if let Some(key) = api_key.map(str::trim).filter(|s| !s.is_empty()) {
        req = req.header("Authorization", format!("Bearer {key}"));
    }

    match req.send().await {
        Ok(resp) => {
            let status = resp.status().as_u16();
            let elapsed = started.elapsed().as_millis() as u64;
            let text = resp.text().await.unwrap_or_default();
            if (200..300).contains(&status) {
                match serde_json::from_str::<Value>(&text) {
                    Ok(parsed) => {
                        let models = parse_remote_models_payload(&parsed);
                        let count = models.len();
                        AiListModelsResult {
                            ok: true,
                            status_code: status,
                            duration_ms: elapsed,
                            models,
                            error_code: None,
                            message: format!("Fetched {count} models"),
                        }
                    }
                    Err(_) => AiListModelsResult {
                        ok: false,
                        status_code: status,
                        duration_ms: elapsed,
                        models: Vec::new(),
                        error_code: Some("PARSE_ERROR".into()),
                        message: "Invalid JSON response from /models endpoint".into(),
                    },
                }
            } else {
                AiListModelsResult {
                    ok: false,
                    status_code: status,
                    duration_ms: elapsed,
                    models: Vec::new(),
                    error_code: Some(if status == 401 || status == 403 {
                        "AUTH_ERROR".into()
                    } else if status == 404 {
                        "NOT_FOUND".into()
                    } else if status == 429 {
                        "RATE_LIMIT".into()
                    } else {
                        format!("HTTP_{status}")
                    }),
                    message: classify_http_error(status, &text, api_key),
                }
            }
        }
        Err(err) => AiListModelsResult {
            ok: false,
            status_code: 0,
            duration_ms: started.elapsed().as_millis() as u64,
            models: Vec::new(),
            error_code: Some("NETWORK_ERROR".into()),
            message: redact_secret_from_text(&err.to_string(), api_key),
        },
    }
}

// ---------- Tauri Commands ----------

#[tauri::command]
pub async fn fgaa_ai_load_config() -> Result<AiHostConfig, String> {
    tokio::task::spawn_blocking(|| {
        let _guard = config_lock().lock().unwrap_or_else(|e| e.into_inner());
        let root = storage_root()?;
        load_config_from(&root)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_ai_save_config(config: AiHostConfig) -> Result<AiHostConfig, String> {
    tokio::task::spawn_blocking(move || {
        let _guard = config_lock().lock().unwrap_or_else(|e| e.into_inner());
        let root = storage_root()?;
        save_config_to(&root, config)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_ai_set_provider_secret(
    provider_id: String,
    api_key: String,
) -> Result<AiHostConfig, String> {
    tokio::task::spawn_blocking(move || {
        validate_provider_id(&provider_id)?;
        let _guard = config_lock().lock().unwrap_or_else(|e| e.into_inner());
        let root = storage_root()?;
        if api_key.trim().is_empty() {
            secret_store::delete_secret(&root, &provider_id)?;
        } else {
            secret_store::write_secret(&root, &provider_id, api_key.trim())?;
        }
        load_config_from(&root)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_ai_delete_provider_secret(provider_id: String) -> Result<AiHostConfig, String> {
    tokio::task::spawn_blocking(move || {
        validate_provider_id(&provider_id)?;
        let _guard = config_lock().lock().unwrap_or_else(|e| e.into_inner());
        let root = storage_root()?;
        secret_store::delete_secret(&root, &provider_id)?;
        load_config_from(&root)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_ai_test_connection(
    provider_id: Option<String>,
    base_url: String,
    model: String,
    ephemeral_api_key: Option<String>,
) -> Result<AiConnectionTestResult, String> {
    let secret = if let Some(key) = ephemeral_api_key.filter(|s| !s.trim().is_empty()) {
        Some(key)
    } else if let Some(pid) = provider_id.filter(|s| !s.trim().is_empty()) {
        validate_provider_id(&pid)?;
        tokio::task::spawn_blocking(move || {
            let root = storage_root()?;
            secret_store::read_secret(&root, &pid)
        })
        .await
        .map_err(|e| e.to_string())??
    } else {
        None
    };

    Ok(execute_test_connection(&base_url, &model, secret.as_deref()).await)
}

#[tauri::command]
pub async fn fgaa_ai_list_models(
    provider_id: Option<String>,
    base_url: String,
    ephemeral_api_key: Option<String>,
) -> Result<AiListModelsResult, String> {
    let secret = if let Some(key) = ephemeral_api_key.filter(|s| !s.trim().is_empty()) {
        Some(key)
    } else if let Some(pid) = provider_id.filter(|s| !s.trim().is_empty()) {
        validate_provider_id(&pid)?;
        tokio::task::spawn_blocking(move || {
            let root = storage_root()?;
            secret_store::read_secret(&root, &pid)
        })
        .await
        .map_err(|e| e.to_string())??
    } else {
        None
    };

    Ok(execute_list_models(&base_url, secret.as_deref()).await)
}

#[tauri::command]
pub async fn fgaa_ai_proxy_chat(request: AiProxyChatRequest) -> Result<AiProxyChatResponse, String> {
    let root = tokio::task::spawn_blocking(storage_root)
        .await
        .map_err(|e| e.to_string())??;
    execute_proxy_chat(&root, request).await
}

#[tauri::command]
pub async fn fgaa_ai_proxy_chat_stream(
    app: tauri::AppHandle,
    mut request: AiProxyChatRequest,
) -> Result<AiProxyChatResponse, String> {
    let root = tokio::task::spawn_blocking(storage_root)
        .await
        .map_err(|e| e.to_string())??;
    if request.stream.is_none() {
        request.stream = Some(true);
    }
    execute_proxy_chat_stream(&root, request, |evt| {
        let _ = crate::commands::utils::emit_to_webview_if_ready(&app, "fgaa:ai:stream", evt);
    })
    .await
}

pub(crate) fn cancel_in_flight_request(request_id: &str) -> bool {
    let map = in_flight_map().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(flag) = map.get(request_id) {
        flag.store(true, Ordering::SeqCst);
        true
    } else {
        false
    }
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) async fn execute_headless_proxy_chat(
    request: AiProxyChatRequest,
) -> Result<AiProxyChatResponse, String> {
    let root = tokio::task::spawn_blocking(storage_root)
        .await
        .map_err(|e| e.to_string())??;
    execute_proxy_chat(&root, request).await
}

#[cfg_attr(not(any(target_os = "android", test)), allow(dead_code))]
pub(crate) fn manage_loopback_verification_provider_at(
    root: &Path,
    action: &str,
    provider_id: &str,
    base_url: Option<&str>,
    model: Option<&str>,
    api_key: Option<&str>,
) -> Result<Value, String> {
    validate_provider_id(provider_id)?;
    if !provider_id.starts_with("local-verify-") {
        return Err("Verification provider id must start with 'local-verify-'".into());
    }
    let _guard = config_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut cfg = load_config_from(root)?;
    match action {
        "remove" => {
            cfg.providers.retain(|p| p.id != provider_id);
            let _ = secret_store::delete_secret(root, provider_id);
            save_config_to(root, cfg)?;
            Ok(json!({ "ok": true, "action": "remove", "providerId": provider_id }))
        }
        "register" => {
            let raw_url = base_url.unwrap_or_default().trim();
            let parsed = reqwest::Url::parse(raw_url)
                .map_err(|_| "Loopback verification baseUrl is invalid".to_string())?;
            let host = parsed.host_str().unwrap_or_default();
            let is_loopback = host == "127.0.0.1" || host == "localhost" || host == "::1";
            if parsed.scheme() != "http" || !is_loopback {
                return Err("Verification provider only permits http://127.0.0.1 or http://localhost".into());
            }
            let validated_url = validate_base_url(raw_url)?;
            let resolved_model = model
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("mock-pi-recovery")
                .to_string();
            let entry = AiProviderConfig {
                id: provider_id.to_string(),
                name: format!("Local Verify ({provider_id})"),
                preset_id: None,
                base_url: validated_url,
                model: resolved_model.clone(),
                models: vec![resolved_model.clone()],
                allow_account_summary: false,
                supports_tools: Some(true),
                supports_vision: Some(false),
                context_window_tokens: Some(16384),
                has_api_key: false,
                api_key_hint: None,
            };
            if let Some(existing) = cfg.providers.iter_mut().find(|p| p.id == provider_id) {
                *existing = entry;
            } else {
                cfg.providers.push(entry);
            }
            save_config_to(root, cfg)?;
            if let Some(key) = api_key.map(str::trim).filter(|s| !s.is_empty()) {
                secret_store::write_secret(root, provider_id, key)?;
            }
            Ok(json!({
                "ok": true,
                "action": "register",
                "providerId": provider_id,
                "model": resolved_model,
            }))
        }
        other => Err(format!("Unsupported verification provider action: {other}")),
    }
}

#[cfg(all(target_os = "android", debug_assertions))]
pub(crate) fn manage_loopback_verification_provider(
    action: &str,
    provider_id: &str,
    base_url: Option<&str>,
    model: Option<&str>,
    api_key: Option<&str>,
) -> Result<Value, String> {
    let root = storage_root()?;
    manage_loopback_verification_provider_at(&root, action, provider_id, base_url, model, api_key)
}

#[cfg(any(target_os = "android", test))]
fn parse_android_headless_pi_capabilities_json(raw: &str) -> (bool, String, String) {
    let Ok(val) = serde_json::from_str::<Value>(raw) else {
        return (
            false,
            "android_javascriptengine_invalid_probe_payload".to_string(),
            "1.10.0".to_string(),
        );
    };
    let ready = val
        .get("ready")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let reason = val
        .get("reason")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            if ready {
                "android_javascriptengine_v8_ready".to_string()
            } else {
                "android_javascriptengine_unavailable".to_string()
            }
        });
    let pi_core_version = val
        .get("piCoreVersion")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| "1.10.0".to_string());
    (ready, reason, pi_core_version)
}

#[tauri::command]
pub async fn fgaa_ai_proxy_cancel(request_id: String) -> Result<bool, String> {
    Ok(cancel_in_flight_request(&request_id))
}

#[tauri::command]
pub async fn fgaa_ai_usage_stats() -> Result<AiUsageAccumulator, String> {
    let guard = usage_accumulator().lock().unwrap_or_else(|e| e.into_inner());
    Ok(guard.clone())
}

/// Notifies the shared P4-7 `RunControlArbiter` when AI-6 Smart Recovery acquires exclusive
/// instance control (blocking all external P4-7 writes/resumes, T16).
pub fn notify_ai6_recovery_acquired(instance_id: &str, grant_id: &str) {
    if let Some(rt) = crate::agent_console::shared_runtime() {
        let epochs = rt.arbiter.enter_ai6_recovery(instance_id, grant_id);
        rt.audit.record_security_event(
            "ai6_recovery_acquired",
            "locked",
            200,
            None,
            "ai6_recovery",
            Some(instance_id),
            None,
            &format!("grantId={grant_id} epoch={}", epochs.control_epoch),
        );
    }
}

/// Notifies the shared P4-7 `RunControlArbiter` when AI-6 Smart Recovery releases exclusive
/// instance control (T16).
pub fn notify_ai6_recovery_released(instance_id: &str, grant_id: &str) {
    if let Some(rt) = crate::agent_console::shared_runtime() {
        let epochs = rt.arbiter.leave_ai6_recovery(instance_id, grant_id);
        rt.audit.record_security_event(
            "ai6_recovery_released",
            "unlocked",
            200,
            None,
            "ai6_recovery",
            Some(instance_id),
            None,
            &format!("grantId={grant_id} epoch={}", epochs.control_epoch),
        );
    }
}

/// Tauri command invoked by `smartRecoveryController.ts` on acquire/release so the host-side
/// `RunControlArbiter` enforces AI-6 exclusivity immediately.
#[tauri::command]
pub async fn fgaa_ai_notify_recovery_state(
    instance_id: String,
    grant_id: String,
    active: bool,
) -> Result<(), String> {
    if active {
        notify_ai6_recovery_acquired(&instance_id, &grant_id);
    } else {
        notify_ai6_recovery_released(&instance_id, &grant_id);
    }
    Ok(())
}

#[tauri::command]
pub async fn fgaa_ai_runtime_capabilities() -> Result<AiRuntimeCapabilities, String> {
    #[cfg(target_os = "android")]
    let (platform, bg_ready, bg_reason, pi_core_version) = {
        let probe = tokio::task::spawn_blocking(crate::fgaa_android_host::probe_headless_pi_capabilities)
            .await
            .map_err(|e| e.to_string())?;
        match probe {
            Ok(raw) => {
                let (ready, reason, version) = parse_android_headless_pi_capabilities_json(&raw);
                ("android".to_string(), ready, reason, version)
            }
            Err(err) => (
                "android".to_string(),
                false,
                format!("android_javascriptengine_bridge_unavailable:{err}"),
                "1.10.0".to_string(),
            ),
        }
    };
    #[cfg(target_os = "windows")]
    let (platform, bg_ready, bg_reason, pi_core_version) = (
        "windows".to_string(),
        true,
        "desktop_host_proxy_ready".to_string(),
        "1.10.0".to_string(),
    );
    #[cfg(not(any(target_os = "android", target_os = "windows")))]
    let (platform, bg_ready, bg_reason, pi_core_version) = (
        std::env::consts::OS.to_string(),
        true,
        "desktop_host_proxy_ready".to_string(),
        "1.10.0".to_string(),
    );

    Ok(AiRuntimeCapabilities {
        platform,
        pi_core_version,
        credential_backend: secret_store::backend_name().to_string(),
        foreground_pi_ready: true,
        background_headless_pi_ready: bg_ready,
        background_status_reason: bg_reason,
        host_proxy_transport: true,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        extract::State,
        http::{HeaderMap, StatusCode},
        routing::post,
        Json, Router,
    };
    use tempfile::tempdir;

    #[test]
    fn provider_allow_account_summary_defaults_true_and_preserves_explicit_false() {
        let omitted: AiProviderConfig = serde_json::from_str(
            r#"{
                "id": "p-default",
                "name": "Default Provider",
                "baseUrl": "https://api.example.com/v1",
                "model": "gpt-4o-mini"
            }"#,
        )
        .unwrap();
        assert!(
            omitted.allow_account_summary,
            "allowAccountSummary must default to true when omitted"
        );

        let explicit_false: AiProviderConfig = serde_json::from_str(
            r#"{
                "id": "p-off",
                "name": "Opt-Out Provider",
                "baseUrl": "https://api.example.com/v1",
                "model": "gpt-4o-mini",
                "allowAccountSummary": false
            }"#,
        )
        .unwrap();
        assert!(
            !explicit_false.allow_account_summary,
            "explicit allowAccountSummary=false must be preserved"
        );
    }

    #[test]
    fn config_never_persists_or_returns_plaintext_api_key() {
        let dir = tempdir().unwrap();
        let cfg = AiHostConfig {
            version: 1,
            enabled: true,
            providers: vec![AiProviderConfig {
                id: "openai-main".into(),
                name: "OpenAI Compatible".into(),
                preset_id: Some("openai".into()),
                base_url: "https://api.example.com/v1".into(),
                model: "gpt-4o-mini".into(),
                models: vec!["gpt-4o-mini".into()],
                allow_account_summary: false,
                supports_tools: Some(true),
                supports_vision: Some(false),
                context_window_tokens: None,
                has_api_key: false,
                api_key_hint: None,
            }],
            planner_model: Some(AiModelSelection {
                provider_id: "openai-main".into(),
                model: "gpt-4o-mini".into(),
            }),
            executor_model: None,
            max_tool_rounds: 10,
            max_simulations_per_request: 200,
            auto_compaction_enabled: true,
            default_context_window_tokens: 16384,
            enable_external_mcp: false,
        };
        let saved = save_config_to(dir.path(), cfg).unwrap();
        assert!(!saved.providers[0].has_api_key);

        let raw_secret = "sk-test-secret-token-9876";
        secret_store::write_secret(dir.path(), "openai-main", raw_secret).unwrap();

        let loaded = load_config_from(dir.path()).unwrap();
        assert!(loaded.providers[0].has_api_key);
        assert_eq!(loaded.providers[0].api_key_hint.as_deref(), Some("****9876"));

        let on_disk = fs::read_to_string(config_path(dir.path())).unwrap();
        assert!(!on_disk.contains(raw_secret));
        let serialized_for_ui = serde_json::to_string(&loaded).unwrap();
        assert!(!serialized_for_ui.contains(raw_secret));
    }

    #[test]
    fn redact_removes_secret_from_error_messages() {
        let msg = redact_secret_from_text(
            "failed with Bearer sk-secret-123456 on upstream",
            Some("sk-secret-123456"),
        );
        assert!(!msg.contains("sk-secret-123456"));
        assert!(msg.contains("[REDACTED_API_KEY]"));
    }

    #[tokio::test]
    async fn host_proxy_handles_success_auth_failure_rate_limit_and_cancellation() {
        let dir = tempdir().unwrap();

        #[derive(Clone)]
        struct MockState {
            expected_key: String,
        }

        async fn handler(
            State(state): State<MockState>,
            headers: HeaderMap,
            Json(body): Json<Value>,
        ) -> (StatusCode, Json<Value>) {
            let auth = headers
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            if auth != format!("Bearer {}", state.expected_key) {
                return (
                    StatusCode::UNAUTHORIZED,
                    Json(json!({ "error": { "message": format!("bad key {auth}") } })),
                );
            }
            let prompt = body["messages"][0]["content"].as_str().unwrap_or("");
            if prompt == "trigger-429" {
                return (
                    StatusCode::TOO_MANY_REQUESTS,
                    Json(json!({ "error": { "message": "quota exceeded" } })),
                );
            }
            if prompt == "trigger-slow" {
                tokio::time::sleep(Duration::from_secs(3)).await;
            }
            (
                StatusCode::OK,
                Json(json!({
                    "model": body["model"],
                    "choices": [{
                        "index": 0,
                        "finish_reason": "tool_calls",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [{
                                "id": "call_1",
                                "type": "function",
                                "function": {
                                    "name": "battle.validate",
                                    "arguments": "{\"draftId\":\"d1\"}"
                                }
                            }]
                        }
                    }],
                    "usage": {
                        "prompt_tokens": 42,
                        "completion_tokens": 18,
                        "total_tokens": 60
                    }
                })),
            )
        }

        let app = Router::new()
            .route("/v1/chat/completions", post(handler))
            .with_state(MockState {
                expected_key: "sk-valid-key-4321".into(),
            });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let cfg = AiHostConfig {
            version: 1,
            enabled: true,
            providers: vec![AiProviderConfig {
                id: "mock-local".into(),
                name: "Mock Local".into(),
                preset_id: None,
                base_url: format!("http://127.0.0.1:{}", addr.port()),
                model: "mock-gpt".into(),
                models: vec!["mock-gpt".into()],
                allow_account_summary: false,
                supports_tools: None,
                supports_vision: None,
                context_window_tokens: None,
                has_api_key: false,
                api_key_hint: None,
            }],
            ..AiHostConfig::default()
        };
        save_config_to(dir.path(), cfg).unwrap();

        // 1. Invalid key -> 401 without leaking key
        secret_store::write_secret(dir.path(), "mock-local", "sk-wrong-key-0000").unwrap();
        let err = execute_proxy_chat(
            dir.path(),
            AiProxyChatRequest {
                request_id: "req-401".into(),
                provider_id: "mock-local".into(),
                model: None,
                messages: vec![json!({"role":"user","content":"hello"})],
                tools: None,
                tool_choice: None,
                temperature: None,
                max_tokens: None,
                timeout_ms: Some(5000),
                stream: Some(false),
            },
        )
        .await
        .unwrap_err();
        assert!(err.starts_with("AI_AUTH_ERROR"));
        assert!(!err.contains("sk-wrong-key-0000"));

        // 2. Valid key -> tool call + usage parsed
        secret_store::write_secret(dir.path(), "mock-local", "sk-valid-key-4321").unwrap();
        let ok = execute_proxy_chat(
            dir.path(),
            AiProxyChatRequest {
                request_id: "req-ok".into(),
                provider_id: "mock-local".into(),
                model: None,
                messages: vec![json!({"role":"user","content":"verify"})],
                tools: Some(vec![json!({
                    "type":"function",
                    "function":{"name":"battle.validate","parameters":{"type":"object"}}
                })]),
                tool_choice: None,
                temperature: None,
                max_tokens: None,
                timeout_ms: Some(5000),
                stream: Some(false),
            },
        )
        .await
        .unwrap();
        assert_eq!(ok.tool_calls.len(), 1);
        assert_eq!(ok.tool_calls[0].name, "battle.validate");
        assert!(ok.usage.known);
        assert_eq!(ok.usage.total_tokens, 60);

        // 3. Rate limit -> 429
        let err429 = execute_proxy_chat(
            dir.path(),
            AiProxyChatRequest {
                request_id: "req-429".into(),
                provider_id: "mock-local".into(),
                model: None,
                messages: vec![json!({"role":"user","content":"trigger-429"})],
                tools: None,
                tool_choice: None,
                temperature: None,
                max_tokens: None,
                timeout_ms: Some(5000),
                stream: Some(false),
            },
        )
        .await
        .unwrap_err();
        assert!(err429.starts_with("AI_RATE_LIMIT"));

        // 4. Cancellation while in-flight
        let root_clone = dir.path().to_path_buf();
        let handle = tokio::spawn(async move {
            execute_proxy_chat(
                &root_clone,
                AiProxyChatRequest {
                    request_id: "req-cancel".into(),
                    provider_id: "mock-local".into(),
                    model: None,
                    messages: vec![json!({"role":"user","content":"trigger-slow"})],
                    tools: None,
                    tool_choice: None,
                    temperature: None,
                    max_tokens: None,
                    timeout_ms: Some(10_000),
                    stream: Some(false),
                },
            )
            .await
        });
        tokio::time::sleep(Duration::from_millis(80)).await;
        let cancelled = fgaa_ai_proxy_cancel("req-cancel".into()).await.unwrap();
        assert!(cancelled);
        let cancel_err = handle.await.unwrap().unwrap_err();
        assert!(cancel_err.starts_with("AI_CANCELLED"));
    }

    #[test]
    fn android_headless_pi_capability_probe_parsing_and_loopback_provider_guard() {
        let (ready, reason, ver) = parse_android_headless_pi_capabilities_json(
            r#"{"ready":true,"reason":"android_javascriptengine_v8_ready","piCoreVersion":"1.10.0"}"#,
        );
        assert!(ready);
        assert_eq!(reason, "android_javascriptengine_v8_ready");
        assert_eq!(ver, "1.10.0");

        let (not_ready, missing_reason, _) = parse_android_headless_pi_capabilities_json(
            r#"{"ready":false,"reason":"android_headless_pi_bundle_missing"}"#,
        );
        assert!(!not_ready);
        assert_eq!(missing_reason, "android_headless_pi_bundle_missing");

        let (bad_ready, bad_reason, _) = parse_android_headless_pi_capabilities_json("not-json");
        assert!(!bad_ready);
        assert_eq!(bad_reason, "android_javascriptengine_invalid_probe_payload");

        let dir = tempdir().unwrap();
        // Non-verification provider IDs MUST be rejected to prevent overwriting real user providers.
        assert!(manage_loopback_verification_provider_at(
            dir.path(),
            "register",
            "openai-prod",
            Some("http://127.0.0.1:18991/v1"),
            Some("mock-model"),
            Some("sk-secret-1234"),
        )
        .is_err());
        assert!(manage_loopback_verification_provider_at(
            dir.path(),
            "remove",
            "openai-prod",
            None,
            None,
            None,
        )
        .is_err());

        // External HTTPS/HTTP hosts MUST be rejected by verification provider helper.
        assert!(manage_loopback_verification_provider_at(
            dir.path(),
            "register",
            "local-verify-ext",
            Some("https://api.example.com/v1"),
            Some("mock-model"),
            Some("sk-secret-1234"),
        )
        .is_err());

        // Loopback registration stores key ONLY in secret_store, never in ai-config.json.
        let reg = manage_loopback_verification_provider_at(
            dir.path(),
            "register",
            "local-verify-mock",
            Some("http://127.0.0.1:18991/v1"),
            Some("mock-model"),
            Some("sk-loopback-secret-9999"),
        )
        .unwrap();
        assert_eq!(reg["ok"], true);
        let on_disk = fs::read_to_string(config_path(dir.path())).unwrap();
        assert!(!on_disk.contains("sk-loopback-secret-9999"));
        assert_eq!(
            secret_store::read_secret(dir.path(), "local-verify-mock")
                .unwrap()
                .as_deref(),
            Some("sk-loopback-secret-9999")
        );

        let rem = manage_loopback_verification_provider_at(
            dir.path(),
            "remove",
            "local-verify-mock",
            None,
            None,
            None,
        )
        .unwrap();
        assert_eq!(rem["ok"], true);
        assert!(secret_store::read_secret(dir.path(), "local-verify-mock")
            .unwrap()
            .is_none());
    }

    #[test]
    fn sse_byte_buffer_decodes_split_multibyte_chinese_chunks_without_replacement_char() {
        let sse_payload = concat!(
            "data: {\"choices\":[{\"delta\":{\"content\":\"没有回传我们期待的结果，在原文中确实存在活动排期。\"}}]}\r\n",
            "\r\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"在当前活动中美杜莎〔Saber〕表现优秀🎉\"}}]}\n",
            "data: [DONE]\n"
        );
        let raw_bytes = sse_payload.as_bytes();

        // 1. Worst-case split: 1 byte per TCP chunk (splits every 3-byte CJK & 4-byte emoji char!)
        let mut buf = Vec::new();
        let mut decoded_lines = Vec::new();
        for b in raw_bytes {
            decoded_lines.extend(push_sse_bytes_and_drain_lines(&mut buf, &[*b]));
        }
        if let Some(tail) = flush_sse_remaining_line(&mut buf) {
            decoded_lines.push(tail);
        }

        let mut combined = String::new();
        for line in &decoded_lines {
            assert!(
                !line.contains('\u{FFFD}'),
                "split UTF-8 SSE chunk must never produce U+FFFD: {line}"
            );
            if let Some(data) = line.trim().strip_prefix("data:") {
                let payload = data.trim();
                if payload == "[DONE]" {
                    break;
                }
                let val: Value = serde_json::from_str(payload).unwrap();
                if let Some(text) = val["choices"][0]["delta"]["content"].as_str() {
                    combined.push_str(text);
                }
            }
        }
        assert_eq!(
            combined,
            "没有回传我们期待的结果，在原文中确实存在活动排期。在当前活动中美杜莎〔Saber〕表现优秀🎉"
        );

        // 2. Arbitrary 5-byte chunks (misaligned with 3-byte UTF-8 CJK sequences)
        let mut buf2 = Vec::new();
        let mut lines2 = Vec::new();
        for chunk in raw_bytes.chunks(5) {
            lines2.extend(push_sse_bytes_and_drain_lines(&mut buf2, chunk));
        }
        assert_eq!(lines2, decoded_lines);
    }

    #[tokio::test]
    async fn reasoning_content_passthrough_streaming_non_streaming_and_multi_turn_wire() {
        use axum::{
            extract::State,
            http::header,
            response::IntoResponse,
            routing::post,
            Json, Router,
        };
        use std::sync::Arc;

        let dir = tempdir().unwrap();
        let captured_wire = Arc::new(Mutex::new(Vec::<Value>::new()));

        async fn handler(
            State(captured): State<Arc<Mutex<Vec<Value>>>>,
            Json(body): Json<Value>,
        ) -> impl IntoResponse {
            captured.lock().unwrap().push(body.clone());
            let want_stream = body.get("stream").and_then(|v| v.as_bool()).unwrap_or(false);
            if want_stream {
                let sse = concat!(
                    "data: {\"model\":\"deepseek-reasoner\",\"choices\":[{\"delta\":{\"reasoning_content\":\"先检查技能组\"}}]}\n\n",
                    "data: {\"model\":\"deepseek-reasoner\",\"choices\":[{\"delta\":{\"reasoning_content\":\"与宝具倍率\"}}]}\n\n",
                    "data: {\"model\":\"deepseek-reasoner\",\"choices\":[{\"delta\":{\"content\":\"最终结论：推荐蓝卡队\"}}]}\n\n",
                    "data: [DONE]\n\n"
                );
                (
                    [(header::CONTENT_TYPE, "text/event-stream; charset=utf-8")],
                    sse,
                )
                    .into_response()
            } else {
                Json(json!({
                    "model": "deepseek-reasoner",
                    "choices": [{
                        "finish_reason": "tool_calls",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "reasoning_content": "先调用 catalog.resolve 确认 ID",
                            "tool_calls": [{
                                "id": "call_r1",
                                "type": "function",
                                "function": {"name": "catalog__resolve", "arguments": "{\"query\":\"美杜莎\"}"}
                            }]
                        }
                    }],
                    "usage": {"prompt_tokens": 12, "completion_tokens": 20, "total_tokens": 32}
                }))
                .into_response()
            }
        }

        let app = Router::new()
            .route("/v1/chat/completions", post(handler))
            .with_state(captured_wire.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        save_config_to(
            dir.path(),
            AiHostConfig {
                version: 1,
                enabled: true,
                providers: vec![AiProviderConfig {
                    id: "mock-reasoner".into(),
                    name: "Mock Reasoner".into(),
                    preset_id: Some("deepseek".into()),
                    base_url: format!("http://127.0.0.1:{}", addr.port()),
                    model: "deepseek-reasoner".into(),
                    models: vec!["deepseek-reasoner".into()],
                    allow_account_summary: false,
                    supports_tools: Some(true),
                    supports_vision: None,
                    context_window_tokens: None,
                    has_api_key: false,
                    api_key_hint: None,
                }],
                ..AiHostConfig::default()
            },
        )
        .unwrap();
        secret_store::write_secret(dir.path(), "mock-reasoner", "sk-reasoner-1234").unwrap();

        // 1. Non-streaming preserves message.reasoning_content
        let non_stream = execute_proxy_chat(
            dir.path(),
            AiProxyChatRequest {
                request_id: "req-r-1".into(),
                provider_id: "mock-reasoner".into(),
                model: None,
                messages: vec![json!({"role":"user","content":"查美杜莎"})],
                tools: None,
                tool_choice: None,
                temperature: None,
                max_tokens: None,
                timeout_ms: Some(5000),
                stream: Some(false),
            },
        )
        .await
        .unwrap();
        assert_eq!(
            non_stream.reasoning_content.as_deref(),
            Some("先调用 catalog.resolve 确认 ID")
        );

        // 2. Streaming emits reasoning_delta + accumulates reasoning_content AND forwards assistant reasoningContent -> reasoning_content
        let mut events = Vec::new();
        let streamed = execute_proxy_chat_stream(
            dir.path(),
            AiProxyChatRequest {
                request_id: "req-r-2".into(),
                provider_id: "mock-reasoner".into(),
                model: None,
                messages: vec![
                    json!({"role":"user","content":"查美杜莎"}),
                    json!({
                        "role":"assistant",
                        "content":"",
                        "reasoningContent":"先调用 catalog.resolve 确认 ID",
                        "tool_calls":[{"id":"call_r1","type":"function","function":{"name":"catalog__resolve","arguments":"{}"}}]
                    }),
                    json!({"role":"tool","tool_call_id":"call_r1","content":"{\"id\":105600}"}),
                ],
                tools: None,
                tool_choice: None,
                temperature: None,
                max_tokens: None,
                timeout_ms: Some(5000),
                stream: Some(true),
            },
            |ev| events.push(ev),
        )
        .await
        .unwrap();

        let reasoning_events: Vec<&str> = events
            .iter()
            .filter(|e| e.kind == "reasoning_delta")
            .filter_map(|e| e.text.as_deref())
            .collect();
        assert_eq!(reasoning_events, vec!["先检查技能组", "与宝具倍率"]);
        assert_eq!(
            streamed.reasoning_content.as_deref(),
            Some("先检查技能组与宝具倍率")
        );
        assert_eq!(streamed.content, "最终结论：推荐蓝卡队");

        // Verify outbound multi-turn assistant message mapped camelCase reasoningContent -> snake_case reasoning_content
        let sent = captured_wire.lock().unwrap();
        let second_msgs = sent[1]["messages"].as_array().unwrap();
        assert_eq!(
            second_msgs[1].get("reasoning_content").and_then(|v| v.as_str()),
            Some("先调用 catalog.resolve 确认 ID")
        );
        assert!(second_msgs[1].get("reasoningContent").is_none());
    }

    #[tokio::test]
    async fn test_connection_probes_vision_capability_and_proxy_forwards_multimodal_image_url() {
        let captured = Arc::new(Mutex::new(Vec::<Value>::new()));
        let captured_clone = captured.clone();

        let app = Router::new().route(
            "/v1/chat/completions",
            post(move |Json(body): Json<Value>| {
                let captured = captured_clone.clone();
                async move {
                    captured.lock().unwrap().push(body.clone());
                    let model = body["model"].as_str().unwrap_or("");
                    let has_image = body["messages"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .any(|m| {
                            m.get("content")
                                .and_then(|c| c.as_array())
                                .into_iter()
                                .flatten()
                                .any(|p| p.get("type").and_then(|t| t.as_str()) == Some("image_url"))
                        });
                    if has_image && model == "text-only-model" {
                        return (
                            StatusCode::BAD_REQUEST,
                            Json(json!({ "error": { "message": "image_url not supported" } })),
                        );
                    }
                    if has_image && model == "transient-503-vision" {
                        return (
                            StatusCode::SERVICE_UNAVAILABLE,
                            Json(json!({ "error": { "message": "temporary upstream overload" } })),
                        );
                    }
                    (
                        StatusCode::OK,
                        Json(json!({
                            "id": "chatcmpl-mm",
                            "model": model,
                            "choices": [{
                                "index": 0,
                                "message": {
                                    "role": "assistant",
                                    "content": if has_image { "saw-image" } else { "pong" }
                                },
                                "finish_reason": "stop"
                            }]
                        })),
                    )
                }
            }),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let base_url = format!("http://127.0.0.1:{}/v1", addr.port());

        // 1. Vision-capable model -> ok: true, supports_vision: Some(true)
        let res_vision = execute_test_connection(&base_url, "vision-model", None).await;
        assert!(res_vision.ok);
        assert_eq!(res_vision.supports_tools, Some(true));
        assert_eq!(res_vision.supports_vision, Some(true));

        // 2. Text-only model rejecting image_url with 400 -> ok: true, supports_vision: Some(false)
        let res_text = execute_test_connection(&base_url, "text-only-model", None).await;
        assert!(res_text.ok);
        assert_eq!(res_text.supports_tools, Some(true));
        assert_eq!(res_text.supports_vision, Some(false));

        // 3. Transient 503 on vision probe -> ok: true, supports_vision: None
        let res_transient = execute_test_connection(&base_url, "transient-503-vision", None).await;
        assert!(res_transient.ok);
        assert_eq!(res_transient.supports_tools, Some(true));
        assert_eq!(res_transient.supports_vision, None);

        // 4. Both execute_proxy_chat and execute_proxy_chat_stream forward multimodal image_url intact
        let dir = tempdir().unwrap();
        let cfg = AiHostConfig {
            version: 1,
            enabled: true,
            providers: vec![AiProviderConfig {
                id: "mock-mm".into(),
                name: "Mock Multimodal".into(),
                preset_id: None,
                base_url: base_url.clone(),
                model: "vision-model".into(),
                models: vec!["vision-model".into()],
                allow_account_summary: false,
                supports_tools: Some(true),
                supports_vision: Some(true),
                context_window_tokens: Some(16384),
                has_api_key: false,
                api_key_hint: None,
            }],
            planner_model: None,
            executor_model: None,
            max_tool_rounds: 6,
            max_simulations_per_request: 100,
            auto_compaction_enabled: true,
            default_context_window_tokens: 16384,
            enable_external_mcp: false,
        };
        save_config_to(dir.path(), cfg).unwrap();

        let data_url = format!("data:image/png;base64,{VISION_PROBE_1X1_PNG_BASE64}");
        let mm_messages = vec![
            json!({"role": "user", "content": "看下当前游戏界面"}),
            json!({
                "role": "assistant",
                "content": "",
                "tool_calls": [{"id": "call_cap1", "type": "function", "function": {"name": "game__capture", "arguments": "{}"}}]
            }),
            json!({"role": "tool", "tool_call_id": "call_cap1", "content": "{\"ok\":true,\"note\":\"image attached below\"}"}),
            json!({
                "role": "user",
                "content": [
                    { "type": "text", "text": "[Tool screenshot attachment from game.capture]" },
                    { "type": "image_url", "image_url": { "url": data_url } }
                ]
            }),
        ];

        let non_stream = execute_proxy_chat(
            dir.path(),
            AiProxyChatRequest {
                request_id: "req-mm-1".into(),
                provider_id: "mock-mm".into(),
                model: None,
                messages: mm_messages.clone(),
                tools: None,
                tool_choice: None,
                temperature: None,
                max_tokens: Some(32),
                timeout_ms: Some(5000),
                stream: Some(false),
            },
        )
        .await
        .unwrap();
        assert_eq!(non_stream.content, "saw-image");

        let streamed = execute_proxy_chat_stream(
            dir.path(),
            AiProxyChatRequest {
                request_id: "req-mm-2".into(),
                provider_id: "mock-mm".into(),
                model: None,
                messages: mm_messages,
                tools: None,
                tool_choice: None,
                temperature: None,
                max_tokens: Some(32),
                timeout_ms: Some(5000),
                stream: Some(true),
            },
            |_| {},
        )
        .await
        .unwrap();
        assert_eq!(streamed.content, "saw-image");

        // Verify the last 2 captured requests preserved exact multimodal content parts & image_url
        let sent = captured.lock().unwrap();
        let len = sent.len();
        for req_body in &sent[len - 2..] {
            let msgs = req_body["messages"].as_array().unwrap();
            assert_eq!(msgs.len(), 4);
            let parts = msgs[3]["content"].as_array().unwrap();
            assert_eq!(parts.len(), 2);
            assert_eq!(parts[0]["type"].as_str(), Some("text"));
            assert_eq!(parts[1]["type"].as_str(), Some("image_url"));
            assert_eq!(
                parts[1]["image_url"]["url"].as_str(),
                Some(data_url.as_str())
            );
        }
    }

    #[test]
    fn url_builders_handle_versioned_and_openai_compat_paths() {
        assert_eq!(
            build_chat_completions_url("https://api.openai.com/v1"),
            "https://api.openai.com/v1/chat/completions"
        );
        assert_eq!(
            build_chat_completions_url("https://api.deepseek.com"),
            "https://api.deepseek.com/v1/chat/completions"
        );
        assert_eq!(
            build_chat_completions_url("https://open.bigmodel.cn/api/paas/v4"),
            "https://open.bigmodel.cn/api/paas/v4/chat/completions"
        );
        assert_eq!(
            build_chat_completions_url("https://ark.cn-beijing.volces.com/api/v3"),
            "https://ark.cn-beijing.volces.com/api/v3/chat/completions"
        );
        assert_eq!(
            build_chat_completions_url("https://generativelanguage.googleapis.com/v1beta/openai"),
            "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"
        );
        assert_eq!(
            build_models_url("https://api.openai.com/v1"),
            "https://api.openai.com/v1/models"
        );
        assert_eq!(
            build_models_url("https://api.deepseek.com"),
            "https://api.deepseek.com/v1/models"
        );
        assert_eq!(
            build_models_url("https://open.bigmodel.cn/api/paas/v4/chat/completions"),
            "https://open.bigmodel.cn/api/paas/v4/models"
        );
        assert_eq!(
            build_models_url("https://generativelanguage.googleapis.com/v1beta/openai"),
            "https://generativelanguage.googleapis.com/v1beta/openai/models"
        );
    }

    #[tokio::test]
    async fn execute_list_models_fetches_deduplicates_and_handles_auth() {
        use axum::routing::get;

        async fn models_handler(headers: HeaderMap) -> (StatusCode, Json<Value>) {
            let auth = headers
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            if auth != "Bearer sk-list-ok" {
                return (
                    StatusCode::UNAUTHORIZED,
                    Json(json!({ "error": { "message": format!("bad key {auth}") } })),
                );
            }
            (
                StatusCode::OK,
                Json(json!({
                    "object": "list",
                    "data": [
                        { "id": "gpt-4o-mini", "owned_by": "openai", "created": 1720000000 },
                        { "id": "deepseek-chat", "owned_by": "deepseek" },
                        { "id": "gpt-4o-mini", "owned_by": "openai" }
                    ]
                })),
            )
        }

        let app = Router::new().route("/v1/models", get(models_handler));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let base_url = format!("http://127.0.0.1:{}", addr.port());
        let bad = execute_list_models(&base_url, Some("sk-wrong-key-9999")).await;
        assert!(!bad.ok);
        assert_eq!(bad.status_code, 401);
        assert!(!bad.message.contains("sk-wrong-key-9999"));

        let ok = execute_list_models(&base_url, Some("sk-list-ok")).await;
        assert!(ok.ok);
        assert_eq!(ok.status_code, 200);
        let ids: Vec<&str> = ok.models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, vec!["deepseek-chat", "gpt-4o-mini"]);
    }
}

/// Normalize outbound OpenAI-compatible messages so camelCase `reasoningContent` passed
/// from frontend assistant turns is forwarded as wire-standard `reasoning_content`
/// (required by `deepseek-reasoner` and similar thinking models during multi-turn tool loops).
fn normalize_outbound_messages(messages: &[Value]) -> Vec<Value> {
    messages
        .iter()
        .map(|msg| {
            let Some(obj) = msg.as_object() else {
                return msg.clone();
            };
            let is_assistant = obj
                .get("role")
                .and_then(|v| v.as_str())
                .is_some_and(|r| r == "assistant");
            if !is_assistant {
                return msg.clone();
            }
            let mut next = obj.clone();
            if let Some(camel_val) = next.remove("reasoningContent") {
                if !next.contains_key("reasoning_content") && !camel_val.is_null() {
                    next.insert("reasoning_content".to_string(), camel_val);
                }
            }
            Value::Object(next)
        })
        .collect()
}

/// Append raw TCP/HTTP bytes to `buf` and extract all complete `\n`-delimited lines,
/// decoding UTF-8 ONLY after splitting on `b'\n'` so multi-byte characters split across
/// chunk boundaries never corrupt into `\u{FFFD}`.
fn push_sse_bytes_and_drain_lines(buf: &mut Vec<u8>, chunk: &[u8]) -> Vec<String> {
    buf.extend_from_slice(chunk);
    let mut lines = Vec::new();
    while let Some(pos) = buf.iter().position(|&b| b == b'\n') {
        let mut line_bytes: Vec<u8> = buf.drain(..=pos).collect();
        if line_bytes.last() == Some(&b'\n') {
            line_bytes.pop();
        }
        if line_bytes.last() == Some(&b'\r') {
            line_bytes.pop();
        }
        let line = String::from_utf8(line_bytes)
            .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned());
        lines.push(line);
    }
    lines
}

fn flush_sse_remaining_line(buf: &mut Vec<u8>) -> Option<String> {
    if buf.is_empty() {
        return None;
    }
    let mut line_bytes = std::mem::take(buf);
    if line_bytes.last() == Some(&b'\r') {
        line_bytes.pop();
    }
    Some(
        String::from_utf8(line_bytes)
            .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()),
    )
}
