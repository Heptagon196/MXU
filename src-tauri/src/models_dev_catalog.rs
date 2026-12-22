//! Runtime `models.dev` catalog updater and local cache for FGAA's Unified Background Update Center.
//!
//! Fetches curated OpenAI-compatible LLM provider/model metadata from `https://models.dev/api.json`,
//! filters and compacts the exact 19 curated providers matching `tools/sync-models-dev.mjs`, and
//! atomically persists the cached catalog to `<storage_root>/data/fgaa/models-dev-catalog-cache.json`.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use chrono::{DateTime, NaiveDate, Utc};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::fgaa_storage::{atomic_write, storage_root};

pub const MODELS_DEV_API_URL: &str = "https://models.dev/api.json";
const USER_AGENT: &str = "FGAA-ModelsDev-Sync/1.0";
const REQUEST_TIMEOUT_SECS: u64 = 15;
const MAX_CATALOG_RESPONSE_BYTES: usize = 32 * 1024 * 1024; // 32 MiB
const CACHE_FILENAME: &str = "models-dev-catalog-cache.json";

static CACHE_LOCK: Mutex<()> = Mutex::new(());
static NON_CHAT_RE: OnceLock<Regex> = OnceLock::new();
static VISION_ID_RE: OnceLock<Regex> = OnceLock::new();

fn non_chat_regex() -> &'static Regex {
    NON_CHAT_RE.get_or_init(|| {
        Regex::new(
            r"(?i)(?:^|[/:-])(embed|embedding|rerank|whisper|tts|audio|speech|dall-e|imagen|veo|sora|moderation|transcribe|realtime|omni-moderation|bge-|text-embedding|flux|sdxl|stable-diffusion)",
        )
        .expect("valid NON_CHAT_RE")
    })
}

fn vision_id_regex() -> &'static Regex {
    VISION_ID_RE.get_or_init(|| {
        Regex::new(r"(?i)vl|vision|4o|gemini|claude|gpt-5|gpt-4\.1|grok-4")
            .expect("valid VISION_ID_RE")
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactModelEntry {
    pub id: String,
    pub name: String,
    pub context_window: Option<i64>,
    pub max_output: Option<i64>,
    pub vision: bool,
    pub reasoning: bool,
    pub tool_call: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_input: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_output: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactProviderEntry {
    pub id: String,
    pub name: String,
    pub icon: String,
    pub region: String,
    pub base_url: String,
    pub doc_url: Option<String>,
    pub requires_api_key: bool,
    pub default_model: String,
    pub models: Vec<CompactModelEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactModelsCatalog {
    pub source: String,
    pub source_url: String,
    pub generated_at: String,
    pub providers: Vec<CompactProviderEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedModelsCatalogCache {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    etag: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    checked_at: Option<String>,
    catalog: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelsCatalogCachePayload {
    pub catalog: Option<Value>,
    pub etag: Option<String>,
    pub checked_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelsCatalogCheckResult {
    pub ok: bool,
    pub has_update: bool,
    pub status_code: Option<u16>,
    pub local_etag: Option<String>,
    pub remote_etag: Option<String>,
    pub estimated_bytes: Option<u64>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelsCatalogUpdateResult {
    pub ok: bool,
    pub updated: bool,
    pub etag: Option<String>,
    pub provider_count: usize,
    pub model_count: usize,
    pub catalog: Option<Value>,
    pub message: String,
}

struct StaticModelSpec {
    id: &'static str,
    name: &'static str,
    context_window: i64,
    max_output: i64,
    vision: bool,
    reasoning: bool,
    tool_call: bool,
}

struct ProviderSpec {
    id: &'static str,
    models_dev_id: Option<&'static str>,
    name: &'static str,
    icon: &'static str,
    region: &'static str,
    base_url: &'static str,
    doc_url: &'static str,
    requires_api_key: bool,
    preferred_default: &'static [&'static str],
    max_models: usize,
    priority_prefixes: &'static [&'static str],
    static_models: &'static [StaticModelSpec],
}

const OLLAMA_STATIC_MODELS: &[StaticModelSpec] = &[
    StaticModelSpec {
        id: "qwen3:8b",
        name: "Qwen 3 8B",
        context_window: 40960,
        max_output: 8192,
        vision: false,
        reasoning: true,
        tool_call: true,
    },
    StaticModelSpec {
        id: "qwen3:14b",
        name: "Qwen 3 14B",
        context_window: 40960,
        max_output: 8192,
        vision: false,
        reasoning: true,
        tool_call: true,
    },
    StaticModelSpec {
        id: "qwen2.5:7b",
        name: "Qwen 2.5 7B",
        context_window: 32768,
        max_output: 8192,
        vision: false,
        reasoning: false,
        tool_call: true,
    },
    StaticModelSpec {
        id: "deepseek-r1:8b",
        name: "DeepSeek R1 8B",
        context_window: 65536,
        max_output: 8192,
        vision: false,
        reasoning: true,
        tool_call: false,
    },
    StaticModelSpec {
        id: "llama3.3:70b",
        name: "Llama 3.3 70B",
        context_window: 131072,
        max_output: 8192,
        vision: false,
        reasoning: false,
        tool_call: true,
    },
    StaticModelSpec {
        id: "gemma3:12b",
        name: "Gemma 3 12B",
        context_window: 131072,
        max_output: 8192,
        vision: true,
        reasoning: false,
        tool_call: false,
    },
];

const PROVIDER_SPECS: &[ProviderSpec] = &[
    // --- CN / Domestic ---
    ProviderSpec {
        id: "deepseek",
        models_dev_id: Some("deepseek"),
        name: "DeepSeek",
        icon: "deepseek",
        region: "cn",
        base_url: "https://api.deepseek.com/v1",
        doc_url: "https://api-docs.deepseek.com",
        requires_api_key: true,
        preferred_default: &["deepseek-chat", "deepseek-reasoner"],
        max_models: 16,
        priority_prefixes: &[],
        static_models: &[],
    },
    ProviderSpec {
        id: "alibaba-cn",
        models_dev_id: Some("alibaba-cn"),
        name: "Alibaba DashScope (Qwen)",
        icon: "qwen",
        region: "cn",
        base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        doc_url: "https://help.aliyun.com/zh/model-studio/models",
        requires_api_key: true,
        preferred_default: &["qwen-plus", "qwen-max", "qwen3-max", "qwen-turbo"],
        max_models: 24,
        priority_prefixes: &[],
        static_models: &[],
    },
    ProviderSpec {
        id: "moonshotai-cn",
        models_dev_id: Some("moonshotai-cn"),
        name: "Moonshot AI (Kimi)",
        icon: "moonshot",
        region: "cn",
        base_url: "https://api.moonshot.cn/v1",
        doc_url: "https://platform.moonshot.cn/docs",
        requires_api_key: true,
        preferred_default: &[
            "kimi-k2.5",
            "kimi-k2-0905-preview",
            "kimi-k2-turbo-preview",
            "moonshot-v1-128k",
        ],
        max_models: 16,
        priority_prefixes: &[],
        static_models: &[],
    },
    ProviderSpec {
        id: "zhipuai",
        models_dev_id: Some("zhipuai"),
        name: "Zhipu AI (GLM)",
        icon: "zhipu",
        region: "cn",
        base_url: "https://open.bigmodel.cn/api/paas/v4",
        doc_url: "https://docs.bigmodel.cn",
        requires_api_key: true,
        preferred_default: &["glm-4.7", "glm-4.6", "glm-4.5", "glm-4-plus"],
        max_models: 20,
        priority_prefixes: &[],
        static_models: &[],
    },
    ProviderSpec {
        id: "siliconflow-cn",
        models_dev_id: Some("siliconflow-cn"),
        name: "SiliconFlow (硅基流动)",
        icon: "siliconcloud",
        region: "cn",
        base_url: "https://api.siliconflow.cn/v1",
        doc_url: "https://cloud.siliconflow.cn/models",
        requires_api_key: true,
        preferred_default: &[
            "deepseek-ai/DeepSeek-V3",
            "deepseek-ai/DeepSeek-R1",
            "Qwen/Qwen3-32B",
        ],
        max_models: 24,
        priority_prefixes: &[],
        static_models: &[],
    },
    ProviderSpec {
        id: "volcengine",
        models_dev_id: Some("volcengine"),
        name: "Volcengine Ark (火山方舟)",
        icon: "volcengine",
        region: "cn",
        base_url: "https://ark.cn-beijing.volces.com/api/v3",
        doc_url: "https://www.volcengine.com/docs/82379/1330310",
        requires_api_key: true,
        preferred_default: &["doubao-seed-1-6-250615", "deepseek-v3-250324"],
        max_models: 20,
        priority_prefixes: &[],
        static_models: &[],
    },
    ProviderSpec {
        id: "minimax-cn",
        models_dev_id: Some("minimax-cn"),
        name: "MiniMax",
        icon: "minimax",
        region: "cn",
        base_url: "https://api.minimaxi.com/v1",
        doc_url: "https://platform.minimaxi.com/docs",
        requires_api_key: true,
        preferred_default: &["MiniMax-M2.5", "MiniMax-M2", "MiniMax-Text-01"],
        max_models: 12,
        priority_prefixes: &[],
        static_models: &[],
    },
    // --- Global ---
    ProviderSpec {
        id: "openai",
        models_dev_id: Some("openai"),
        name: "OpenAI",
        icon: "openai",
        region: "global",
        base_url: "https://api.openai.com/v1",
        doc_url: "https://platform.openai.com/docs/models",
        requires_api_key: true,
        preferred_default: &[
            "gpt-4.1-mini",
            "gpt-4o-mini",
            "gpt-4.1",
            "gpt-5-mini",
            "gpt-4o",
        ],
        max_models: 24,
        priority_prefixes: &[],
        static_models: &[],
    },
    ProviderSpec {
        id: "openrouter",
        models_dev_id: Some("openrouter"),
        name: "OpenRouter",
        icon: "openrouter",
        region: "global",
        base_url: "https://openrouter.ai/api/v1",
        doc_url: "https://openrouter.ai/models",
        requires_api_key: true,
        preferred_default: &[
            "openai/gpt-4.1-mini",
            "anthropic/claude-sonnet-4.5",
            "google/gemini-2.5-flash",
            "deepseek/deepseek-chat",
        ],
        max_models: 36,
        priority_prefixes: &[
            "openai/",
            "anthropic/",
            "google/",
            "deepseek/",
            "x-ai/",
            "qwen/",
            "moonshotai/",
        ],
        static_models: &[],
    },
    ProviderSpec {
        id: "google",
        models_dev_id: Some("google"),
        name: "Google Gemini (OpenAI Compat)",
        icon: "gemini",
        region: "global",
        base_url: "https://generativelanguage.googleapis.com/v1beta/openai",
        doc_url: "https://ai.google.dev/gemini-api/docs/openai",
        requires_api_key: true,
        preferred_default: &["gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.0-flash"],
        max_models: 20,
        priority_prefixes: &[],
        static_models: &[],
    },
    ProviderSpec {
        id: "anthropic",
        models_dev_id: Some("anthropic"),
        name: "Anthropic (OpenAI Compat / Proxy)",
        icon: "claude",
        region: "global",
        base_url: "https://api.anthropic.com/v1",
        doc_url: "https://docs.anthropic.com/en/docs/about-claude/models",
        requires_api_key: true,
        preferred_default: &[
            "claude-sonnet-4-5",
            "claude-sonnet-4-20250514",
            "claude-3-7-sonnet-latest",
        ],
        max_models: 18,
        priority_prefixes: &[],
        static_models: &[],
    },
    ProviderSpec {
        id: "xai",
        models_dev_id: Some("xai"),
        name: "xAI (Grok)",
        icon: "grok",
        region: "global",
        base_url: "https://api.x.ai/v1",
        doc_url: "https://docs.x.ai/docs/models",
        requires_api_key: true,
        preferred_default: &["grok-4", "grok-3-mini", "grok-3"],
        max_models: 16,
        priority_prefixes: &[],
        static_models: &[],
    },
    ProviderSpec {
        id: "groq",
        models_dev_id: Some("groq"),
        name: "Groq",
        icon: "groq",
        region: "global",
        base_url: "https://api.groq.com/openai/v1",
        doc_url: "https://console.groq.com/docs/models",
        requires_api_key: true,
        preferred_default: &["llama-3.3-70b-versatile", "qwen/qwen3-32b"],
        max_models: 16,
        priority_prefixes: &[],
        static_models: &[],
    },
    ProviderSpec {
        id: "mistral",
        models_dev_id: Some("mistral"),
        name: "Mistral AI",
        icon: "mistral",
        region: "global",
        base_url: "https://api.mistral.ai/v1",
        doc_url: "https://docs.mistral.ai/getting-started/models/",
        requires_api_key: true,
        preferred_default: &[
            "mistral-medium-latest",
            "mistral-small-latest",
            "mistral-large-latest",
        ],
        max_models: 18,
        priority_prefixes: &[],
        static_models: &[],
    },
    ProviderSpec {
        id: "nvidia",
        models_dev_id: Some("nvidia"),
        name: "NVIDIA NIM",
        icon: "nvidia",
        region: "global",
        base_url: "https://integrate.api.nvidia.com/v1",
        doc_url: "https://docs.api.nvidia.com/nim/",
        requires_api_key: true,
        preferred_default: &["deepseek-ai/deepseek-r1", "meta/llama-3.3-70b-instruct"],
        max_models: 18,
        priority_prefixes: &[],
        static_models: &[],
    },
    ProviderSpec {
        id: "togetherai",
        models_dev_id: Some("togetherai"),
        name: "Together AI",
        icon: "together",
        region: "global",
        base_url: "https://api.together.xyz/v1",
        doc_url: "https://docs.together.ai/docs/serverless-models",
        requires_api_key: true,
        preferred_default: &[
            "deepseek-ai/DeepSeek-V3",
            "meta-llama/Llama-3.3-70B-Instruct-Turbo",
        ],
        max_models: 18,
        priority_prefixes: &[],
        static_models: &[],
    },
    ProviderSpec {
        id: "fireworks-ai",
        models_dev_id: Some("fireworks-ai"),
        name: "Fireworks AI",
        icon: "fireworks",
        region: "global",
        base_url: "https://api.fireworks.ai/inference/v1",
        doc_url: "https://fireworks.ai/models",
        requires_api_key: true,
        preferred_default: &[
            "accounts/fireworks/models/deepseek-v3",
            "accounts/fireworks/models/qwen3-235b-a22b",
        ],
        max_models: 18,
        priority_prefixes: &[],
        static_models: &[],
    },
    // --- Local ---
    ProviderSpec {
        id: "ollama",
        models_dev_id: None,
        name: "Ollama (Local)",
        icon: "ollama",
        region: "local",
        base_url: "http://127.0.0.1:11434/v1",
        doc_url: "https://ollama.com/library",
        requires_api_key: false,
        preferred_default: &["qwen3:8b"],
        max_models: 12,
        priority_prefixes: &[],
        static_models: OLLAMA_STATIC_MODELS,
    },
    ProviderSpec {
        id: "lmstudio",
        models_dev_id: Some("lmstudio"),
        name: "LM Studio (Local)",
        icon: "lmstudio",
        region: "local",
        base_url: "http://127.0.0.1:1234/v1",
        doc_url: "https://lmstudio.ai/models",
        requires_api_key: false,
        preferred_default: &["qwen/qwen3-8b"],
        max_models: 12,
        priority_prefixes: &[],
        static_models: &[],
    },
];

fn cache_file_path(root: &Path) -> PathBuf {
    root.join("data").join("fgaa").join(CACHE_FILENAME)
}

fn is_json_truthy(val: Option<&Value>) -> bool {
    match val {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|x| x != 0.0 && !x.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_)) | Some(Value::Object(_)) => true,
    }
}

fn is_eligible_chat_model(model: &Value) -> bool {
    let Some(obj) = model.as_object() else {
        return false;
    };
    let Some(id) = obj.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) else {
        return false;
    };
    if non_chat_regex().is_match(id) {
        return false;
    }
    if let Some(input_mods) = obj
        .get("modalities")
        .and_then(|m| m.get("input"))
        .and_then(|v| v.as_array())
    {
        if !input_mods.iter().any(|v| v.as_str() == Some("text")) {
            return false;
        }
    }
    if let Some(output_mods) = obj
        .get("modalities")
        .and_then(|m| m.get("output"))
        .and_then(|v| v.as_array())
    {
        if !output_mods.iter().any(|v| v.as_str() == Some("text")) {
            return false;
        }
    }
    true
}

fn to_compact_model(raw: &Value) -> CompactModelEntry {
    let id = raw
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let name = raw
        .get("name")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| id.clone());

    let context_window = raw
        .get("limit")
        .and_then(|l| l.get("context"))
        .and_then(|v| v.as_f64())
        .filter(|&n| n.is_finite() && n > 0.0)
        .map(|n| n.round() as i64);

    let max_output = raw
        .get("limit")
        .and_then(|l| l.get("output"))
        .and_then(|v| v.as_f64())
        .filter(|&n| n.is_finite() && n > 0.0)
        .map(|n| n.round() as i64);

    let has_image_input = raw
        .get("modalities")
        .and_then(|m| m.get("input"))
        .and_then(|v| v.as_array())
        .is_some_and(|arr| arr.iter().any(|v| v.as_str() == Some("image")));

    let vision = has_image_input
        || (is_json_truthy(raw.get("attachment")) && vision_id_regex().is_match(&id));

    let reasoning = is_json_truthy(raw.get("reasoning"));
    let tool_call = match raw.get("tool_call") {
        Some(v) => is_json_truthy(Some(v)),
        None => true,
    };

    let (cost_input, cost_output) = match (
        raw.get("cost")
            .and_then(|c| c.get("input"))
            .and_then(|v| v.as_f64())
            .filter(|n| n.is_finite()),
        raw.get("cost")
            .and_then(|c| c.get("output"))
            .and_then(|v| v.as_f64())
            .filter(|n| n.is_finite()),
    ) {
        (Some(inp), Some(out)) => (Some(inp), Some(out)),
        _ => (None, None),
    };

    CompactModelEntry {
        id,
        name,
        context_window,
        max_output,
        vision,
        reasoning,
        tool_call,
        cost_input,
        cost_output,
    }
}

fn score_date(raw: &Value) -> i64 {
    let raw_str = raw
        .get("last_updated")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            raw.get("release_date")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
        })
        .unwrap_or("1970-01-01")
        .trim();

    if let Ok(dt) = DateTime::parse_from_rfc3339(raw_str) {
        return dt.timestamp_millis();
    }
    if let Ok(date) = NaiveDate::parse_from_str(raw_str, "%Y-%m-%d") {
        if let Some(dt) = date.and_hms_opt(0, 0, 0) {
            return dt.and_utc().timestamp_millis();
        }
    }
    if raw_str.len() == 7 {
        let padded = format!("{raw_str}-01");
        if let Ok(date) = NaiveDate::parse_from_str(&padded, "%Y-%m-%d") {
            if let Some(dt) = date.and_hms_opt(0, 0, 0) {
                return dt.and_utc().timestamp_millis();
            }
        }
    }
    0
}

/// Filter and compact a raw `models.dev/api.json` payload into FGAA's deterministic catalog shape.
pub fn build_compact_catalog(raw_catalog: &Value) -> Result<CompactModelsCatalog, String> {
    let Some(root_obj) = raw_catalog.as_object() else {
        return Err("models.dev response must be a JSON object".to_string());
    };

    let mut providers = Vec::with_capacity(PROVIDER_SPECS.len());
    let mut matched_remote_providers: usize = 0;
    let mut matched_remote_models: usize = 0;

    for spec in PROVIDER_SPECS {
        let Some(models_dev_id) = spec.models_dev_id else {
            let static_models: Vec<CompactModelEntry> = spec
                .static_models
                .iter()
                .map(|m| CompactModelEntry {
                    id: m.id.to_string(),
                    name: m.name.to_string(),
                    context_window: Some(m.context_window),
                    max_output: Some(m.max_output),
                    vision: m.vision,
                    reasoning: m.reasoning,
                    tool_call: m.tool_call,
                    cost_input: None,
                    cost_output: None,
                })
                .collect();
            let default_model = spec
                .preferred_default
                .first()
                .copied()
                .or_else(|| static_models.first().map(|m| m.id.as_str()))
                .unwrap_or("")
                .to_string();

            providers.push(CompactProviderEntry {
                id: spec.id.to_string(),
                name: spec.name.to_string(),
                icon: spec.icon.to_string(),
                region: spec.region.to_string(),
                base_url: spec.base_url.to_string(),
                doc_url: Some(spec.doc_url.to_string()),
                requires_api_key: spec.requires_api_key,
                default_model,
                models: static_models,
            });
            continue;
        };

        let Some(remote_provider) = root_obj.get(models_dev_id).and_then(|v| v.as_object()) else {
            continue;
        };
        let Some(models_map) = remote_provider.get("models").and_then(|v| v.as_object()) else {
            continue;
        };

        let all_raw: Vec<&Value> = models_map
            .values()
            .filter(|m| is_eligible_chat_model(m))
            .collect();
        let active_raw: Vec<&Value> = all_raw
            .iter()
            .copied()
            .filter(|m| m.get("status").and_then(|v| v.as_str()) != Some("deprecated"))
            .collect();
        let mut pool = if !active_raw.is_empty() {
            active_raw
        } else {
            all_raw
        };

        let preferred_set: HashSet<&str> = spec.preferred_default.iter().copied().collect();
        let priority_prefixes = spec.priority_prefixes;

        pool.sort_by(|a, b| {
            let a_id = a.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let b_id = b.get("id").and_then(|v| v.as_str()).unwrap_or("");

            let a_pref = i32::from(preferred_set.contains(a_id));
            let b_pref = i32::from(preferred_set.contains(b_id));
            if a_pref != b_pref {
                return b_pref.cmp(&a_pref);
            }

            if !priority_prefixes.is_empty() {
                let a_pri = i32::from(priority_prefixes.iter().any(|p| a_id.starts_with(p)));
                let b_pri = i32::from(priority_prefixes.iter().any(|p| b_id.starts_with(p)));
                if a_pri != b_pri {
                    return b_pri.cmp(&a_pri);
                }
            }

            let a_tool = i32::from(is_json_truthy(a.get("tool_call")));
            let b_tool = i32::from(is_json_truthy(b.get("tool_call")));
            if a_tool != b_tool {
                return b_tool.cmp(&a_tool);
            }

            let date_ord = score_date(b).cmp(&score_date(a));
            if date_ord != std::cmp::Ordering::Equal {
                return date_ord;
            }

            a_id.cmp(b_id)
        });

        let selected: Vec<CompactModelEntry> = pool
            .into_iter()
            .take(spec.max_models)
            .map(to_compact_model)
            .collect();

        if !selected.is_empty() {
            matched_remote_providers += 1;
            matched_remote_models += selected.len();
        }

        let default_model = spec
            .preferred_default
            .iter()
            .copied()
            .find(|pref| selected.iter().any(|m| m.id == *pref))
            .map(str::to_string)
            .or_else(|| selected.first().map(|m| m.id.clone()))
            .unwrap_or_default();

        let doc_url = if !spec.doc_url.is_empty() {
            Some(spec.doc_url.to_string())
        } else {
            remote_provider
                .get("doc")
                .and_then(|v| v.as_str())
                .map(str::to_string)
        };

        providers.push(CompactProviderEntry {
            id: spec.id.to_string(),
            name: spec.name.to_string(),
            icon: spec.icon.to_string(),
            region: spec.region.to_string(),
            base_url: spec.base_url.to_string(),
            doc_url,
            requires_api_key: spec.requires_api_key,
            default_model,
            models: selected,
        });
    }

    if matched_remote_providers == 0 || matched_remote_models == 0 {
        return Err("models.dev payload contained no recognized curated chat models".to_string());
    }

    Ok(CompactModelsCatalog {
        source: "models.dev".to_string(),
        source_url: "https://models.dev".to_string(),
        generated_at: Utc::now().format("%Y-%m-%d").to_string(),
        providers,
    })
}

fn count_catalog_stats(catalog: &Value) -> (usize, usize) {
    let Some(providers) = catalog.get("providers").and_then(|v| v.as_array()) else {
        return (0, 0);
    };
    let model_count: usize = providers
        .iter()
        .filter_map(|p| p.get("models").and_then(|m| m.as_array()).map(|a| a.len()))
        .sum();
    (providers.len(), model_count)
}

fn is_valid_cached_catalog(catalog: &Value) -> bool {
    let Some(providers) = catalog.get("providers").and_then(|v| v.as_array()) else {
        return false;
    };
    !providers.is_empty()
}

fn load_cache_in_dir(root: &Path) -> ModelsCatalogCachePayload {
    let _guard = CACHE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let path = cache_file_path(root);
    let Ok(raw) = fs::read_to_string(&path) else {
        return ModelsCatalogCachePayload {
            catalog: None,
            etag: None,
            checked_at: None,
        };
    };
    let Ok(parsed) = serde_json::from_str::<PersistedModelsCatalogCache>(&raw) else {
        log::warn!(
            "Ignoring corrupted models.dev catalog cache at {}",
            path.display()
        );
        return ModelsCatalogCachePayload {
            catalog: None,
            etag: None,
            checked_at: None,
        };
    };
    if !is_valid_cached_catalog(&parsed.catalog) {
        return ModelsCatalogCachePayload {
            catalog: None,
            etag: None,
            checked_at: None,
        };
    }
    ModelsCatalogCachePayload {
        catalog: Some(parsed.catalog),
        etag: parsed.etag,
        checked_at: parsed.checked_at,
    }
}

fn save_cache_in_dir(
    root: &Path,
    etag: Option<String>,
    checked_at: Option<String>,
    catalog: &Value,
) -> Result<(), String> {
    let _guard = CACHE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let path = cache_file_path(root);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create models catalog cache dir: {e}"))?;
    }
    let record = PersistedModelsCatalogCache {
        etag,
        checked_at,
        catalog: catalog.clone(),
    };
    let serialized = serde_json::to_string_pretty(&record)
        .map_err(|e| format!("Failed to serialize models catalog cache: {e}"))?;
    atomic_write(&path, &serialized)
}

fn normalize_etag_for_compare(etag: &str) -> &str {
    let trimmed = etag.trim();
    trimmed
        .strip_prefix("W/")
        .or_else(|| trimmed.strip_prefix("w/"))
        .unwrap_or(trimmed)
        .trim()
}

fn etags_match(local: Option<&str>, remote: Option<&str>) -> bool {
    match (local, remote) {
        (Some(l), Some(r)) => {
            let nl = normalize_etag_for_compare(l);
            let nr = normalize_etag_for_compare(r);
            !nl.is_empty() && nl == nr
        }
        _ => false,
    }
}

fn header_string(headers: &reqwest::header::HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn header_content_length(headers: &reqwest::header::HeaderMap) -> Option<u64> {
    headers
        .get(reqwest::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
}

fn build_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS))
        .user_agent(USER_AGENT)
        .redirect(reqwest::redirect::Policy::limited(5))
        .build()
        .map_err(|e| format!("Failed to initialize HTTP client: {e}"))
}

async fn read_bounded_bytes(
    mut resp: reqwest::Response,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("Failed reading models.dev response body: {e}"))?
    {
        if out.len() + chunk.len() > max_bytes {
            return Err(format!(
                "models.dev response exceeded size limit of {max_bytes} bytes"
            ));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

pub async fn check_models_catalog_in_dir(
    root: &Path,
    api_url: &str,
) -> ModelsCatalogCheckResult {
    let cached = load_cache_in_dir(root);
    let local_etag = cached.etag.clone();

    let client = match build_http_client() {
        Ok(c) => c,
        Err(msg) => {
            return ModelsCatalogCheckResult {
                ok: false,
                has_update: false,
                status_code: None,
                local_etag,
                remote_etag: None,
                estimated_bytes: None,
                message: msg,
            };
        }
    };

    // 1. Lightweight HTTP HEAD request first.
    let mut head_req = client.head(api_url);
    if let Some(ref etag) = local_etag {
        head_req = head_req.header(reqwest::header::IF_NONE_MATCH, etag.as_str());
    }

    let head_outcome = head_req.send().await;
    if let Ok(resp) = head_outcome {
        let status = resp.status();
        let status_code = Some(status.as_u16());
        let remote_etag = header_string(resp.headers(), "etag");
        let estimated_bytes = header_content_length(resp.headers());

        if status == reqwest::StatusCode::NOT_MODIFIED {
            return ModelsCatalogCheckResult {
                ok: true,
                has_update: false,
                status_code,
                local_etag: local_etag.clone(),
                remote_etag: remote_etag.or(local_etag),
                estimated_bytes: None,
                message: "models.dev catalog is up to date (HTTP 304)".to_string(),
            };
        }

        if status.is_success() && (remote_etag.is_some() || estimated_bytes.is_some()) {
            let has_update = if cached.catalog.is_some()
                && etags_match(local_etag.as_deref(), remote_etag.as_deref())
            {
                false
            } else {
                true
            };
            let message = if has_update {
                "models.dev catalog update available".to_string()
            } else {
                "models.dev catalog is up to date".to_string()
            };
            return ModelsCatalogCheckResult {
                ok: true,
                has_update,
                status_code,
                local_etag,
                remote_etag,
                estimated_bytes,
                message,
            };
        }
    }

    // 2. Fallback to GET with If-None-Match (only inspecting status/headers).
    let mut get_req = client.get(api_url);
    if let Some(ref etag) = local_etag {
        get_req = get_req.header(reqwest::header::IF_NONE_MATCH, etag.as_str());
    }

    match get_req.send().await {
        Ok(resp) => {
            let status = resp.status();
            let status_code = Some(status.as_u16());
            let remote_etag = header_string(resp.headers(), "etag");
            let estimated_bytes = header_content_length(resp.headers());

            if status == reqwest::StatusCode::NOT_MODIFIED {
                return ModelsCatalogCheckResult {
                    ok: true,
                    has_update: false,
                    status_code,
                    local_etag: local_etag.clone(),
                    remote_etag: remote_etag.or(local_etag),
                    estimated_bytes: None,
                    message: "models.dev catalog is up to date (HTTP 304)".to_string(),
                };
            }

            if !status.is_success() {
                return ModelsCatalogCheckResult {
                    ok: false,
                    has_update: false,
                    status_code,
                    local_etag,
                    remote_etag,
                    estimated_bytes,
                    message: format!("models.dev check failed with HTTP {}", status.as_u16()),
                };
            }

            let has_update = !(cached.catalog.is_some()
                && etags_match(local_etag.as_deref(), remote_etag.as_deref()));
            let message = if has_update {
                "models.dev catalog update available".to_string()
            } else {
                "models.dev catalog is up to date".to_string()
            };
            ModelsCatalogCheckResult {
                ok: true,
                has_update,
                status_code,
                local_etag,
                remote_etag,
                estimated_bytes,
                message,
            }
        }
        Err(err) => ModelsCatalogCheckResult {
            ok: false,
            has_update: false,
            status_code: None,
            local_etag,
            remote_etag: None,
            estimated_bytes: None,
            message: format!("Failed to reach models.dev: {err}"),
        },
    }
}

pub async fn update_models_catalog_in_dir(
    root: &Path,
    api_url: &str,
) -> ModelsCatalogUpdateResult {
    let cached = load_cache_in_dir(root);
    let local_etag = cached.etag.clone();
    let existing_catalog = cached.catalog.clone();
    let (existing_providers, existing_models) = existing_catalog
        .as_ref()
        .map(count_catalog_stats)
        .unwrap_or((0, 0));

    let client = match build_http_client() {
        Ok(c) => c,
        Err(msg) => {
            return ModelsCatalogUpdateResult {
                ok: false,
                updated: false,
                etag: local_etag,
                provider_count: existing_providers,
                model_count: existing_models,
                catalog: existing_catalog,
                message: msg,
            };
        }
    };

    let mut req = client.get(api_url);
    if let Some(ref etag) = local_etag {
        req = req.header(reqwest::header::IF_NONE_MATCH, etag.as_str());
    }

    let resp = match req.send().await {
        Ok(r) => r,
        Err(err) => {
            return ModelsCatalogUpdateResult {
                ok: false,
                updated: false,
                etag: local_etag,
                provider_count: existing_providers,
                model_count: existing_models,
                catalog: existing_catalog,
                message: format!("Failed to fetch models.dev catalog: {err}"),
            };
        }
    };

    let status = resp.status();
    let remote_etag = header_string(resp.headers(), "etag");
    let now_iso = Utc::now().to_rfc3339();

    if status == reqwest::StatusCode::NOT_MODIFIED {
        let final_etag = remote_etag.or(local_etag);
        if let Some(ref cat) = existing_catalog {
            let _ = save_cache_in_dir(root, final_etag.clone(), Some(now_iso), cat);
        }
        return ModelsCatalogUpdateResult {
            ok: true,
            updated: false,
            etag: final_etag,
            provider_count: existing_providers,
            model_count: existing_models,
            catalog: existing_catalog,
            message: "models.dev catalog is already up to date (HTTP 304)".to_string(),
        };
    }

    if !status.is_success() {
        return ModelsCatalogUpdateResult {
            ok: false,
            updated: false,
            etag: local_etag,
            provider_count: existing_providers,
            model_count: existing_models,
            catalog: existing_catalog,
            message: format!("Failed to fetch models.dev catalog: HTTP {}", status.as_u16()),
        };
    }

    let body_bytes = match read_bounded_bytes(resp, MAX_CATALOG_RESPONSE_BYTES).await {
        Ok(b) => b,
        Err(msg) => {
            return ModelsCatalogUpdateResult {
                ok: false,
                updated: false,
                etag: local_etag,
                provider_count: existing_providers,
                model_count: existing_models,
                catalog: existing_catalog,
                message: msg,
            };
        }
    };

    let raw_json: Value = match serde_json::from_slice(&body_bytes) {
        Ok(v) => v,
        Err(err) => {
            return ModelsCatalogUpdateResult {
                ok: false,
                updated: false,
                etag: local_etag,
                provider_count: existing_providers,
                model_count: existing_models,
                catalog: existing_catalog,
                message: format!("Invalid models.dev JSON payload: {err}"),
            };
        }
    };

    let compact = match build_compact_catalog(&raw_json) {
        Ok(c) => c,
        Err(msg) => {
            return ModelsCatalogUpdateResult {
                ok: false,
                updated: false,
                etag: local_etag,
                provider_count: existing_providers,
                model_count: existing_models,
                catalog: existing_catalog,
                message: msg,
            };
        }
    };

    let provider_count = compact.providers.len();
    let model_count: usize = compact.providers.iter().map(|p| p.models.len()).sum();

    let catalog_value = match serde_json::to_value(&compact) {
        Ok(v) => v,
        Err(err) => {
            return ModelsCatalogUpdateResult {
                ok: false,
                updated: false,
                etag: local_etag,
                provider_count: existing_providers,
                model_count: existing_models,
                catalog: existing_catalog,
                message: format!("Failed to encode compact models catalog: {err}"),
            };
        }
    };

    let final_etag = remote_etag.or(local_etag);
    if let Err(err) = save_cache_in_dir(root, final_etag.clone(), Some(now_iso), &catalog_value) {
        return ModelsCatalogUpdateResult {
            ok: false,
            updated: false,
            etag: final_etag,
            provider_count: existing_providers,
            model_count: existing_models,
            catalog: existing_catalog,
            message: err,
        };
    }

    ModelsCatalogUpdateResult {
        ok: true,
        updated: true,
        etag: final_etag,
        provider_count,
        model_count,
        catalog: Some(catalog_value),
        message: format!(
            "Updated models.dev catalog ({provider_count} providers, {model_count} models)"
        ),
    }
}

// ============================================================================
// Tauri Commands
// ============================================================================

#[tauri::command]
pub async fn fgaa_ai_load_models_catalog_cache() -> Result<ModelsCatalogCachePayload, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let root = storage_root()?;
        Ok(load_cache_in_dir(&root))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fgaa_ai_check_models_catalog() -> Result<ModelsCatalogCheckResult, String> {
    let root = tauri::async_runtime::spawn_blocking(storage_root)
        .await
        .map_err(|e| e.to_string())??;
    Ok(check_models_catalog_in_dir(&root, MODELS_DEV_API_URL).await)
}

#[tauri::command]
pub async fn fgaa_ai_update_models_catalog() -> Result<ModelsCatalogUpdateResult, String> {
    let root = tauri::async_runtime::spawn_blocking(storage_root)
        .await
        .map_err(|e| e.to_string())??;
    Ok(update_models_catalog_in_dir(&root, MODELS_DEV_API_URL).await)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::{header, HeaderMap, StatusCode};
    use axum::response::IntoResponse;
    use axum::{routing::get, Router};
    use serde_json::json;
    use std::sync::Arc;
    use tokio::sync::Mutex as AsyncMutex;

    fn sample_models_dev_payload() -> Value {
        json!({
            "deepseek": {
                "id": "deepseek",
                "doc": "https://api-docs.deepseek.com",
                "models": {
                    "deepseek-chat": {
                        "id": "deepseek-chat",
                        "name": "DeepSeek Chat",
                        "limit": { "context": 128000, "output": 8192 },
                        "modalities": { "input": ["text"], "output": ["text"] },
                        "reasoning": false,
                        "tool_call": true,
                        "cost": { "input": 0.27, "output": 1.1 },
                        "last_updated": "2026-06-01"
                    },
                    "deepseek-reasoner": {
                        "id": "deepseek-reasoner",
                        "name": "DeepSeek Reasoner",
                        "limit": { "context": 128000, "output": 16384 },
                        "modalities": { "input": ["text"], "output": ["text"] },
                        "reasoning": true,
                        "tool_call": true,
                        "cost": { "input": 0.55, "output": 2.19 },
                        "last_updated": "2026-06-15"
                    },
                    "text-embedding-3": {
                        "id": "text-embedding-3",
                        "name": "Should Be Filtered",
                        "limit": { "context": 8192, "output": 0 },
                        "modalities": { "input": ["text"], "output": ["text"] }
                    },
                    "old-deprecated": {
                        "id": "old-deprecated",
                        "name": "Old Deprecated",
                        "status": "deprecated",
                        "limit": { "context": 32768, "output": 4096 },
                        "modalities": { "input": ["text"], "output": ["text"] }
                    }
                }
            },
            "openai": {
                "id": "openai",
                "models": {
                    "gpt-4.1-mini": {
                        "id": "gpt-4.1-mini",
                        "name": "GPT-4.1 Mini",
                        "limit": { "context": 1047576, "output": 32768 },
                        "modalities": { "input": ["text", "image"], "output": ["text"] },
                        "reasoning": false,
                        "tool_call": true,
                        "cost": { "input": 0.4, "output": 1.6 },
                        "last_updated": "2026-05-01"
                    },
                    "dall-e-3": {
                        "id": "dall-e-3",
                        "name": "DALL-E 3",
                        "modalities": { "input": ["text"], "output": ["image"] }
                    }
                }
            },
            "unlisted-provider": {
                "id": "unlisted-provider",
                "models": {
                    "foo-1": {
                        "id": "foo-1",
                        "name": "Foo 1",
                        "modalities": { "input": ["text"], "output": ["text"] }
                    }
                }
            }
        })
    }

    #[test]
    fn provider_specs_cover_all_19_curated_providers() {
        assert_eq!(PROVIDER_SPECS.len(), 19);
        let ids: Vec<&str> = PROVIDER_SPECS.iter().map(|s| s.id).collect();
        assert_eq!(
            ids,
            vec![
                "deepseek",
                "alibaba-cn",
                "moonshotai-cn",
                "zhipuai",
                "siliconflow-cn",
                "volcengine",
                "minimax-cn",
                "openai",
                "openrouter",
                "google",
                "anthropic",
                "xai",
                "groq",
                "mistral",
                "nvidia",
                "togetherai",
                "fireworks-ai",
                "ollama",
                "lmstudio",
            ]
        );
    }

    #[tokio::test]
    async fn fetch_filter_cache_roundtrip_etag_304_and_invalid_payload_resilience() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();

        struct MockState {
            etag: String,
            body: String,
            status: StatusCode,
        }

        let state = Arc::new(AsyncMutex::new(MockState {
            etag: "\"v1-etag\"".to_string(),
            body: sample_models_dev_payload().to_string(),
            status: StatusCode::OK,
        }));

        let head_state = state.clone();
        let get_state = state.clone();

        let app = Router::new().route(
            "/api.json",
            get(move |headers: HeaderMap| {
                let st = get_state.clone();
                async move {
                    let guard = st.lock().await;
                    if guard.status != StatusCode::OK {
                        return (guard.status, HeaderMap::new(), guard.body.clone())
                            .into_response();
                    }
                    let req_etag = headers
                        .get(header::IF_NONE_MATCH)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    let mut out_headers = HeaderMap::new();
                    out_headers.insert(header::ETAG, guard.etag.parse().unwrap());
                    out_headers.insert(
                        header::CONTENT_LENGTH,
                        guard.body.len().to_string().parse().unwrap(),
                    );
                    if req_etag == guard.etag {
                        return (StatusCode::NOT_MODIFIED, out_headers, String::new())
                            .into_response();
                    }
                    (StatusCode::OK, out_headers, guard.body.clone()).into_response()
                }
            })
            .head(move |headers: HeaderMap| {
                let st = head_state.clone();
                async move {
                    let guard = st.lock().await;
                    if guard.status != StatusCode::OK {
                        return (guard.status, HeaderMap::new()).into_response();
                    }
                    let req_etag = headers
                        .get(header::IF_NONE_MATCH)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    let mut out_headers = HeaderMap::new();
                    out_headers.insert(header::ETAG, guard.etag.parse().unwrap());
                    out_headers.insert(
                        header::CONTENT_LENGTH,
                        guard.body.len().to_string().parse().unwrap(),
                    );
                    if req_etag == guard.etag {
                        return (StatusCode::NOT_MODIFIED, out_headers).into_response();
                    }
                    (StatusCode::OK, out_headers).into_response()
                }
            }),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let url = format!("http://127.0.0.1:{}/api.json", addr.port());

        // 1. Empty cache initially
        let initial_cache = load_cache_in_dir(root);
        assert!(initial_cache.catalog.is_none());
        assert!(initial_cache.etag.is_none());

        // 2. Check reports update available before first download
        let check1 = check_models_catalog_in_dir(root, &url).await;
        assert!(check1.ok);
        assert!(check1.has_update);
        assert_eq!(check1.status_code, Some(200));
        assert_eq!(check1.remote_etag.as_deref(), Some("\"v1-etag\""));
        assert!(check1.estimated_bytes.unwrap_or(0) > 0);

        // 3. Update fetches, filters curated providers, strips non-chat & deprecated models, and caches atomically
        let upd1 = update_models_catalog_in_dir(root, &url).await;
        assert!(upd1.ok);
        assert!(upd1.updated);
        assert_eq!(upd1.etag.as_deref(), Some("\"v1-etag\""));
        // deepseek + openai + ollama (static) = 3 providers
        assert_eq!(upd1.provider_count, 3);
        // deepseek (2) + openai (1) + ollama (6) = 9 models
        assert_eq!(upd1.model_count, 9);

        let cat = upd1.catalog.as_ref().unwrap();
        assert_eq!(cat["source"], "models.dev");
        assert_eq!(cat["sourceUrl"], "https://models.dev");
        assert_eq!(cat["generatedAt"].as_str().unwrap().len(), 10);

        let providers = cat["providers"].as_array().unwrap();
        assert_eq!(providers[0]["id"], "deepseek");
        assert_eq!(providers[0]["defaultModel"], "deepseek-chat");
        let ds_models = providers[0]["models"].as_array().unwrap();
        assert_eq!(ds_models.len(), 2);
        assert!(ds_models.iter().all(|m| m["id"] != "text-embedding-3" && m["id"] != "old-deprecated"));

        assert_eq!(providers[1]["id"], "openai");
        assert_eq!(providers[1]["models"][0]["id"], "gpt-4.1-mini");
        assert_eq!(providers[1]["models"][0]["vision"], true);

        assert_eq!(providers[2]["id"], "ollama");
        assert_eq!(providers[2]["models"].as_array().unwrap().len(), 6);

        // Cache file exists on disk and round-trips cleanly
        let loaded = load_cache_in_dir(root);
        assert_eq!(loaded.etag.as_deref(), Some("\"v1-etag\""));
        assert!(loaded.checked_at.is_some());
        assert_eq!(loaded.catalog.as_ref().unwrap()["source"], "models.dev");

        // 4. ETag 304 no-op on both check and update
        let check2 = check_models_catalog_in_dir(root, &url).await;
        assert!(check2.ok);
        assert!(!check2.has_update);
        assert_eq!(check2.status_code, Some(304));

        let upd2 = update_models_catalog_in_dir(root, &url).await;
        assert!(upd2.ok);
        assert!(!upd2.updated);
        assert_eq!(upd2.etag.as_deref(), Some("\"v1-etag\""));
        assert_eq!(upd2.provider_count, 3);
        assert_eq!(upd2.model_count, 9);

        // 5. Invalid payload with a new ETag must fail cleanly WITHOUT overwriting existing cache!
        {
            let mut guard = state.lock().await;
            guard.etag = "\"v2-broken\"".to_string();
            guard.body = "not valid json {{{".to_string();
        }
        let upd_bad_json = update_models_catalog_in_dir(root, &url).await;
        assert!(!upd_bad_json.ok);
        assert!(!upd_bad_json.updated);

        // Also test valid JSON that contains no curated providers
        {
            let mut guard = state.lock().await;
            guard.etag = "\"v3-empty\"".to_string();
            guard.body = r#"{"unrelated":{"models":{}}}"#.to_string();
        }
        let upd_empty = update_models_catalog_in_dir(root, &url).await;
        assert!(!upd_empty.ok);
        assert!(!upd_empty.updated);

        // Verify the previously committed v1 cache is completely intact!
        let still_valid = load_cache_in_dir(root);
        assert_eq!(still_valid.etag.as_deref(), Some("\"v1-etag\""));
        assert_eq!(
            still_valid.catalog.as_ref().unwrap()["providers"]
                .as_array()
                .unwrap()
                .len(),
            3
        );
    }
}
