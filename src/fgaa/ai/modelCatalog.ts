import { useSyncExternalStore } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { isTauri } from '@/utils/paths';
import catalogJson from './modelsDevPresets.generated.json';
import type { AiProviderConfig } from './types';

export type AiPresetRegion = 'cn' | 'global' | 'local';
export type AiPresetGroup = 'cloud' | 'local';

export function getProviderPresetGroup(preset: Pick<AiProviderPreset, 'region'>): AiPresetGroup {
  return preset.region === 'local' ? 'local' : 'cloud';
}

export type AiBrandIconKey =
  | 'openai'
  | 'deepseek'
  | 'claude'
  | 'gemini'
  | 'openrouter'
  | 'moonshot'
  | 'kimi'
  | 'qwen'
  | 'zhipu'
  | 'siliconcloud'
  | 'volcengine'
  | 'doubao'
  | 'minimax'
  | 'grok'
  | 'groq'
  | 'mistral'
  | 'ollama'
  | 'lmstudio'
  | 'nvidia'
  | 'fireworks'
  | 'together'
  | 'meta'
  | 'perplexity'
  | 'custom';

export interface AiPresetModel {
  id: string;
  name: string;
  contextWindow: number | null;
  maxOutput: number | null;
  vision: boolean;
  reasoning: boolean;
  toolCall: boolean;
  costInput?: number;
  costOutput?: number;
}

export interface AiProviderPreset {
  id: string;
  name: string;
  icon: AiBrandIconKey;
  region: AiPresetRegion;
  baseUrl: string;
  docUrl: string | null;
  requiresApiKey: boolean;
  defaultModel: string;
  models: AiPresetModel[];
}

export interface AiModelsDevCatalog {
  source: string;
  sourceUrl: string;
  generatedAt: string;
  providers: AiProviderPreset[];
}

export const CUSTOM_PROVIDER_PRESET_ID = 'custom';

export const MODELS_DEV_CATALOG: AiModelsDevCatalog = catalogJson as AiModelsDevCatalog;

export const AI_PROVIDER_PRESETS: readonly AiProviderPreset[] = MODELS_DEV_CATALOG.providers;

let runtimeCatalog: AiModelsDevCatalog = MODELS_DEV_CATALOG;
let presetById = new Map<string, AiProviderPreset>();
let exactModelIndex = new Map<string, AiPresetModel>();
let normalizedModelIndex = new Map<string, AiPresetModel>();
const catalogListeners = new Set<() => void>();

function normalizeModelLookupKey(raw: string): string {
  const lower = raw.trim().toLowerCase();
  const slashIdx = lower.lastIndexOf('/');
  const tail = slashIdx >= 0 ? lower.slice(slashIdx + 1) : lower;
  return tail.replace(/:free$|:beta$|:extended$/, '');
}

function rebuildCatalogIndexes(catalog: AiModelsDevCatalog): void {
  const nextPresetById = new Map<string, AiProviderPreset>();
  const nextExact = new Map<string, AiPresetModel>();
  const nextNormalized = new Map<string, AiPresetModel>();

  for (const preset of catalog.providers) {
    if (!preset || typeof preset.id !== 'string' || !preset.id) continue;
    nextPresetById.set(preset.id, preset);
    if (!Array.isArray(preset.models)) continue;
    for (const model of preset.models) {
      if (!model || typeof model.id !== 'string' || !model.id) continue;
      const exactKey = model.id.toLowerCase();
      if (!nextExact.has(exactKey)) {
        nextExact.set(exactKey, model);
      }
      const normKey = normalizeModelLookupKey(model.id);
      if (!nextNormalized.has(normKey)) {
        nextNormalized.set(normKey, model);
      }
    }
  }

  presetById = nextPresetById;
  exactModelIndex = nextExact;
  normalizedModelIndex = nextNormalized;
}

rebuildCatalogIndexes(runtimeCatalog);

function isValidModelsDevCatalog(value: unknown): value is AiModelsDevCatalog {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<AiModelsDevCatalog>;
  if (!Array.isArray(candidate.providers) || candidate.providers.length === 0) {
    return false;
  }
  return candidate.providers.every(
    (p) =>
      Boolean(p) &&
      typeof p === 'object' &&
      typeof p.id === 'string' &&
      p.id.length > 0 &&
      typeof p.name === 'string' &&
      typeof p.baseUrl === 'string' &&
      Array.isArray(p.models),
  );
}

function emitCatalogChange(): void {
  for (const listener of catalogListeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors.
    }
  }
}

export function getModelsDevCatalog(): AiModelsDevCatalog {
  return runtimeCatalog;
}

export function getAiProviderPresets(): readonly AiProviderPreset[] {
  return runtimeCatalog.providers;
}

export function subscribeModelsDevCatalog(listener: () => void): () => void {
  catalogListeners.add(listener);
  return () => {
    catalogListeners.delete(listener);
  };
}

export function useModelsDevCatalog(): AiModelsDevCatalog {
  return useSyncExternalStore(
    subscribeModelsDevCatalog,
    getModelsDevCatalog,
    getModelsDevCatalog,
  );
}

export function applyRuntimeModelsDevCatalog(catalog: AiModelsDevCatalog): void {
  if (!isValidModelsDevCatalog(catalog)) return;
  runtimeCatalog = catalog;
  rebuildCatalogIndexes(runtimeCatalog);
  emitCatalogChange();
}

export function resetRuntimeModelsDevCatalogForTests(): void {
  runtimeCatalog = MODELS_DEV_CATALOG;
  rebuildCatalogIndexes(runtimeCatalog);
  emitCatalogChange();
}

interface ModelsCatalogCachePayload {
  catalog?: unknown;
  etag?: string | null;
  checkedAt?: string | null;
}

export async function hydrateModelsDevCatalogFromHost(options?: {
  invokeFn?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}): Promise<AiModelsDevCatalog> {
  const shouldInvoke = Boolean(options?.invokeFn) || isTauri();
  if (!shouldInvoke) {
    return runtimeCatalog;
  }
  try {
    const invokeFn = options?.invokeFn ?? invoke;
    const payload = await invokeFn<ModelsCatalogCachePayload>('fgaa_ai_load_models_catalog_cache');
    if (payload && isValidModelsDevCatalog(payload.catalog)) {
      applyRuntimeModelsDevCatalog(payload.catalog);
    }
  } catch {
    // Silently fall back to bundled snapshot if host cache is unavailable or corrupted.
  }
  return runtimeCatalog;
}

export function getProviderPreset(presetId?: string | null): AiProviderPreset | null {
  if (!presetId) return null;
  return presetById.get(presetId) ?? null;
}

const HOST_PRESET_MATCHERS: ReadonlyArray<{ pattern: RegExp; presetId: string }> = [
  { pattern: /api\.deepseek\.com/i, presetId: 'deepseek' },
  { pattern: /dashscope\.aliyuncs\.com/i, presetId: 'alibaba-cn' },
  { pattern: /api\.moonshot\.(cn|ai)/i, presetId: 'moonshotai-cn' },
  { pattern: /open\.bigmodel\.cn/i, presetId: 'zhipuai' },
  { pattern: /api\.siliconflow\.(cn|com)/i, presetId: 'siliconflow-cn' },
  { pattern: /volces\.com/i, presetId: 'volcengine' },
  { pattern: /api\.minimax(i)?\.(com|io|cn)/i, presetId: 'minimax-cn' },
  { pattern: /api\.openai\.com/i, presetId: 'openai' },
  { pattern: /openrouter\.ai/i, presetId: 'openrouter' },
  { pattern: /generativelanguage\.googleapis\.com/i, presetId: 'google' },
  { pattern: /api\.anthropic\.com/i, presetId: 'anthropic' },
  { pattern: /api\.x\.ai/i, presetId: 'xai' },
  { pattern: /api\.groq\.com/i, presetId: 'groq' },
  { pattern: /api\.mistral\.ai/i, presetId: 'mistral' },
  { pattern: /integrate\.api\.nvidia\.com/i, presetId: 'nvidia' },
  { pattern: /api\.together\.xyz/i, presetId: 'togetherai' },
  { pattern: /api\.fireworks\.ai/i, presetId: 'fireworks-ai' },
  { pattern: /(localhost|127\.0\.0\.1):11434/i, presetId: 'ollama' },
  { pattern: /(localhost|127\.0\.0\.1):1234/i, presetId: 'lmstudio' },
];

export function inferProviderPreset(
  provider: Pick<AiProviderConfig, 'presetId' | 'baseUrl' | 'name' | 'model'>,
): AiProviderPreset | null {
  if (provider.presetId === CUSTOM_PROVIDER_PRESET_ID) {
    return null;
  }
  const direct = getProviderPreset(provider.presetId);
  if (direct) return direct;

  const url = provider.baseUrl?.trim() ?? '';
  if (url) {
    for (const matcher of HOST_PRESET_MATCHERS) {
      if (matcher.pattern.test(url)) {
        return getProviderPreset(matcher.presetId);
      }
    }
  }
  return null;
}

export function inferProviderIconKey(
  provider: Pick<AiProviderConfig, 'presetId' | 'baseUrl' | 'name' | 'model'>,
): AiBrandIconKey {
  const preset = inferProviderPreset(provider);
  if (preset) return preset.icon;
  return inferModelBrandIconKey(provider.model, 'custom');
}

export function inferModelBrandIconKey(
  modelId?: string | null,
  fallback: AiBrandIconKey = 'custom',
): AiBrandIconKey {
  const s = (modelId ?? '').trim().toLowerCase();
  if (!s) return fallback;
  if (/(^|[/:_-])(gpt|o1|o3|o4|chatgpt|openai)/.test(s)) return 'openai';
  if (/(^|[/:_-])(claude|anthropic)/.test(s)) return 'claude';
  if (/(^|[/:_-])(gemini|gemma|google)/.test(s)) return 'gemini';
  if (/(^|[/:_-])deepseek/.test(s)) return 'deepseek';
  if (/(^|[/:_-])(qwen|qwq|qvq|alibaba)/.test(s)) return 'qwen';
  if (/(^|[/:_-])(kimi|moonshot)/.test(s)) return 'kimi';
  if (/(^|[/:_-])(glm|chatglm|zhipu)/.test(s)) return 'zhipu';
  if (/(^|[/:_-])(doubao|seed-|skylark)/.test(s)) return 'doubao';
  if (/(^|[/:_-])(minimax|abab)/.test(s)) return 'minimax';
  if (/(^|[/:_-])(grok|x-ai|xai)/.test(s)) return 'grok';
  if (/(^|[/:_-])(mistral|mixtral|codestral|pixtral|ministral)/.test(s)) return 'mistral';
  if (/(^|[/:_-])(llama|meta)/.test(s)) return 'meta';
  if (/(^|[/:_-])(sonar|perplexity)/.test(s)) return 'perplexity';
  if (/(^|[/:_-])(nemotron|nvidia)/.test(s)) return 'nvidia';
  return fallback;
}

export function lookupModelMetadata(
  modelId: string,
  presetId?: string | null,
): AiPresetModel | null {
  const trimmed = modelId.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  const norm = normalizeModelLookupKey(trimmed);

  const preset = getProviderPreset(presetId);
  if (preset) {
    const exactInPreset = preset.models.find((m) => m.id.toLowerCase() === lower);
    if (exactInPreset) return exactInPreset;
    const normInPreset = preset.models.find((m) => normalizeModelLookupKey(m.id) === norm);
    if (normInPreset) return normInPreset;
  }

  const exactGlobal = exactModelIndex.get(lower);
  if (exactGlobal) return exactGlobal;

  const normGlobal = normalizedModelIndex.get(norm);
  if (normGlobal) return normGlobal;

  // Strip trailing date snapshot suffix like -20250514 or -2025-04-14
  const strippedDate = norm.replace(/-(?:20\d{2}-?\d{2}-?\d{2}|latest|preview)$/, '');
  if (strippedDate && strippedDate !== norm) {
    const byStripped = normalizedModelIndex.get(strippedDate);
    if (byStripped) return byStripped;
  }

  return null;
}

export function formatContextWindow(tokens?: number | null): string | null {
  if (!tokens || !Number.isFinite(tokens) || tokens <= 0) return null;
  if (tokens >= 950_000) {
    const m = Math.round((tokens / 1_000_000) * 10) / 10;
    return `${Number.isInteger(m) ? m.toFixed(0) : m.toFixed(1)}M`;
  }
  if (tokens >= 1000) {
    const k = Math.round(tokens / 1024);
    const decimalK = Math.round(tokens / 1000);
    // Prefer crisp standard values like 128K / 200K / 256K / 64K / 32K
    const chosen =
      tokens % 1024 === 0 ? k : tokens % 1000 === 0 ? decimalK : Math.round(tokens / 1000);
    return `${chosen}K`;
  }
  return `${tokens}`;
}

function hasOpenAiCompatVersionSuffix(clean: string): boolean {
  const lower = clean.toLowerCase();
  if (lower.endsWith('/openai') || lower.endsWith('/v1beta')) {
    return true;
  }
  const last = lower.split('/').pop() ?? '';
  return /^v\d+$/.test(last);
}

/**
 * Mirrors Rust `build_chat_completions_url` in `fgaa_ai.rs` so the UI endpoint preview
 * always matches the exact outbound HTTP target.
 */
export function resolveChatCompletionsUrl(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (clean.endsWith('/chat/completions')) {
    return clean;
  }
  if (hasOpenAiCompatVersionSuffix(clean)) {
    return `${clean}/chat/completions`;
  }
  return `${clean}/v1/chat/completions`;
}

/**
 * Mirrors Rust `build_models_url` in `fgaa_ai.rs`.
 */
export function resolveModelsListUrl(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  if (!clean) return '';
  const stripped = clean.endsWith('/chat/completions')
    ? clean.slice(0, -'/chat/completions'.length)
    : clean;
  if (stripped.endsWith('/models')) {
    return stripped;
  }
  if (hasOpenAiCompatVersionSuffix(stripped)) {
    return `${stripped}/models`;
  }
  return `${stripped}/v1/models`;
}

export function getProviderEnabledModels(provider: Pick<AiProviderConfig, 'model' | 'models'>): string[] {
  const seen = new Set<string>();
  const list: string[] = [];
  const primary = provider.model.trim();
  for (const item of provider.models ?? []) {
    const trimmed = item.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      list.push(trimmed);
    }
  }
  if (primary && !seen.has(primary)) {
    list.unshift(primary);
  }
  return list;
}

export function createProviderFromPreset(
  preset: AiProviderPreset | null,
  index: number,
  customFallbackName: string,
): AiProviderConfig {
  const id = `provider_${Date.now()}_${index}`;
  if (!preset) {
    return {
      id,
      name: customFallbackName,
      presetId: CUSTOM_PROVIDER_PRESET_ID,
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      models: ['gpt-4o-mini'],
      allowAccountSummary: true,
      supportsTools: null,
      supportsVision: null,
      contextWindowTokens: null,
      hasApiKey: false,
      apiKeyHint: null,
    };
  }

  const defaultModel = preset.defaultModel || preset.models[0]?.id || '';
  const starterModels: string[] = [];
  if (defaultModel) starterModels.push(defaultModel);
  for (const m of preset.models) {
    if (starterModels.length >= 3) break;
    if (!starterModels.includes(m.id)) {
      starterModels.push(m.id);
    }
  }
  const defaultMeta = preset.models.find((m) => m.id === defaultModel) ?? preset.models[0] ?? null;

  return {
    id,
    name: preset.name,
    presetId: preset.id,
    baseUrl: preset.baseUrl,
    model: defaultModel,
    models: starterModels,
    allowAccountSummary: true,
    supportsTools: defaultMeta ? defaultMeta.toolCall : null,
    supportsVision: defaultMeta ? defaultMeta.vision : null,
    contextWindowTokens: defaultMeta?.contextWindow ?? null,
    hasApiKey: false,
    apiKeyHint: null,
  };
}
