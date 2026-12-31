import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import {
  AlertCircle,
  Brain,
  CheckCircle2,
  ChevronRight,
  Cpu,
  Eye,
  EyeOff,
  KeyRound,
  Layers,
  Loader2,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Star,
  Trash2,
  Wrench,
} from 'lucide-react';
import clsx from 'clsx';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { useSettingsNestedSubpage } from '@/components/SettingsPage';
import {
  SettingsCollapsibleCard,
  SettingsControlRow,
  SettingsNavRow,
  SettingsPaneLayout,
  SettingsSectionBlock,
  SettingsStickySaveBar,
  SettingsSubpageHeader,
  SettingsSwitchRow,
  settingsInputClass,
  settingsPrimaryButtonClass,
  settingsSecondaryButtonClass,
  settingsSelectClass,
} from '@/components/settings/SettingsPrimitives';
import { AiModelBadgeIcon, AiProviderBadgeIcon } from './AiBrandIcon';
import { AiModelPickerModal } from './AiModelPickerModal';
import { AiProviderPresetModal } from './AiProviderPresetModal';
import {
  applyConnectionTestResultToConfig,
  deleteAiProviderSecret,
  getAiRuntimeCapabilities,
  listAiProviderModels,
  loadAiHostConfig,
  saveAiHostConfig,
  setAiProviderSecret,
  testAiConnection,
} from './aiHostBridge';
import { setWebViewReclaimBlockToken } from '@/utils/memoryTrim';
import {
  CUSTOM_PROVIDER_PRESET_ID,
  createProviderFromPreset,
  formatContextWindow,
  getProviderEnabledModels,
  inferProviderIconKey,
  inferProviderPreset,
  lookupModelMetadata,
  resolveChatCompletionsUrl,
  useModelsDevCatalog,
  type AiPresetModel,
  type AiProviderPreset,
} from './modelCatalog';
import {
  DEFAULT_AI_HOST_CONFIG,
  type AiConnectionTestResult,
  type AiHostConfig,
  type AiListModelsResult,
  type AiModelSelection,
  type AiProviderConfig,
  type AiRuntimeCapabilities,
} from './types';

type AiSubView = 'root' | 'provider' | 'models' | 'advanced';
type PendingAiConfirm =
  | { kind: 'deleteProvider'; providerId: string; name: string }
  | { kind: 'clearKey'; providerId: string; name: string };

const SELECTION_SEP = '\u0000';

function encodeModelSelection(sel: AiModelSelection | null): string {
  if (!sel) return '';
  return `${sel.providerId}${SELECTION_SEP}${sel.model}`;
}

function decodeModelSelection(raw: string): AiModelSelection | null {
  const idx = raw.indexOf(SELECTION_SEP);
  if (idx <= 0) return null;
  const providerId = raw.slice(0, idx);
  const model = raw.slice(idx + SELECTION_SEP.length);
  if (!providerId || !model) return null;
  return { providerId, model };
}

const KNOWN_CREDENTIAL_BACKENDS = new Set([
  'windows_credential_manager',
  'android_private_host_vault',
  'host_private_vault',
  'none',
]);

export function formatCredentialBackendLabel(backend: string, t: TFunction<'fgaa'>): string {
  const key = backend.trim().toLowerCase();
  if (KNOWN_CREDENTIAL_BACKENDS.has(key)) {
    return t(`aiSettingsExtra.credentialBackends.${key}`);
  }
  return t('aiSettingsExtra.credentialBackends.unknown');
}

export function formatAiRuntimePlatformLabel(platform: string, t: TFunction<'fgaa'>): string {
  const normalized = platform.trim().toLowerCase();
  if (normalized.includes('win')) return t('aiSettingsExtra.platforms.windows');
  if (normalized.includes('android')) return t('aiSettingsExtra.platforms.android');
  if (normalized.includes('mac') || normalized.includes('darwin')) {
    return t('aiSettingsExtra.platforms.macos');
  }
  if (normalized.includes('linux')) return t('aiSettingsExtra.platforms.linux');
  if (normalized.includes('browser') || normalized.includes('web')) {
    return t('aiSettingsExtra.platforms.browser');
  }
  return platform;
}

export function shouldExpandProviderAdvancedApi(
  provider: Pick<AiProviderConfig, 'presetId' | 'baseUrl' | 'contextWindowTokens'>,
  preset: AiProviderPreset | null,
  defaultMeta: AiPresetModel | null,
): {
  isBuiltinPreset: boolean;
  hasBaseUrlOverride: boolean;
  hasContextWindowOverride: boolean;
  shouldExpand: boolean;
} {
  const isBuiltinPreset = Boolean(preset && provider.presetId !== CUSTOM_PROVIDER_PRESET_ID);
  const hasBaseUrlOverride = Boolean(
    isBuiltinPreset && preset && provider.baseUrl.trim() !== preset.baseUrl.trim(),
  );
  const defaultPresetContext = defaultMeta?.contextWindow ?? null;
  const hasContextWindowOverride = Boolean(
    provider.contextWindowTokens != null && provider.contextWindowTokens !== defaultPresetContext,
  );
  return {
    isBuiltinPreset,
    hasBaseUrlOverride,
    hasContextWindowOverride,
    shouldExpand: !isBuiltinPreset || hasBaseUrlOverride || hasContextWindowOverride,
  };
}

export interface AiSettingsSectionProps {
  embedded?: boolean;
  initialConfigForTest?: AiHostConfig;
  initialCapsForTest?: AiRuntimeCapabilities | null;
  initialSubViewForTest?: AiSubView;
  initialSelectedProviderIdForTest?: string | null;
  defaultAdvancedApiOpenForTest?: boolean;
  defaultDiagnosticsOpenForTest?: boolean;
}

export function AiSettingsSection({
  embedded: _embedded = false,
  initialConfigForTest,
  initialCapsForTest,
  initialSubViewForTest,
  initialSelectedProviderIdForTest,
  defaultAdvancedApiOpenForTest,
  defaultDiagnosticsOpenForTest,
}: AiSettingsSectionProps) {
  void _embedded;
  const { t } = useTranslation('fgaa');
  useModelsDevCatalog();
  const android = typeof window !== 'undefined' && '__FGAA_ANDROID__' in window;
  const [subView, setSubView] = useState<AiSubView>(initialSubViewForTest ?? 'root');
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(
    initialSelectedProviderIdForTest ?? null,
  );
  useSettingsNestedSubpage(subView !== 'root');

  const [config, setConfig] = useState<AiHostConfig>(initialConfigForTest ?? DEFAULT_AI_HOST_CONFIG);
  const [caps, setCaps] = useState<AiRuntimeCapabilities | null>(initialCapsForTest ?? null);
  const [secretInputs, setSecretInputs] = useState<Record<string, string>>({});
  const [revealSecret, setRevealSecret] = useState<Record<string, boolean>>({});
  const [testResults, setTestResults] = useState<Record<string, AiConnectionTestResult>>({});
  const [remoteModelsByProvider, setRemoteModelsByProvider] = useState<
    Record<string, AiListModelsResult>
  >({});
  const [fetchingModelsFor, setFetchingModelsFor] = useState<string | null>(null);

  const [presetModalMode, setPresetModalMode] = useState<'add' | 'switch' | null>(null);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);

  const [loading, setLoading] = useState(initialConfigForTest === undefined);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [statusError, setStatusError] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<PendingAiConfirm | null>(null);

  useEffect(() => {
    if (initialConfigForTest !== undefined) return;
    let alive = true;
    setLoading(true);
    setLoadError(null);
    Promise.all([loadAiHostConfig(), getAiRuntimeCapabilities()])
      .then(([loadedConfig, loadedCaps]) => {
        if (!alive) return;
        setConfig(loadedConfig);
        setCaps(loadedCaps);
      })
      .catch((error) => {
        if (!alive) return;
        setLoadError(
          t('ai.settings.loadFailed', {
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [t, initialConfigForTest]);

  useEffect(() => {
    setWebViewReclaimBlockToken('ai-settings', dirty, 'ai_settings_dirty');
    return () => setWebViewReclaimBlockToken('ai-settings', false);
  }, [dirty]);

  useEffect(() => {
    if (!statusMessage || statusError || dirty) return;
    const timer = window.setTimeout(() => setStatusMessage(null), 2500);
    return () => window.clearTimeout(timer);
  }, [statusMessage, statusError, dirty]);

  const activeProvider = useMemo(
    () => config.providers.find((p) => p.id === selectedProviderId) ?? null,
    [config.providers, selectedProviderId],
  );

  useEffect(() => {
    if (subView === 'provider' && !activeProvider) {
      setSubView('root');
      setModelPickerOpen(false);
    }
  }, [subView, activeProvider]);

  const patchConfig = (updater: (prev: AiHostConfig) => AiHostConfig) => {
    setConfig(updater);
    setDirty(true);
    setStatusMessage(null);
    setStatusError(false);
  };

  const updateProvider = (id: string, patch: Partial<AiProviderConfig>) => {
    patchConfig((prev) => {
      const target = prev.providers.find((p) => p.id === id);
      const prevDefaultModel = target?.model ?? '';
      const nextProviders = prev.providers.map((p) => (p.id === id ? { ...p, ...patch } : p));
      const updated = nextProviders.find((p) => p.id === id);
      const updatedEnabled = updated ? getProviderEnabledModels(updated) : [];

      const reconcileSelection = (sel: AiModelSelection | null): AiModelSelection | null => {
        if (!sel || sel.providerId !== id) return sel;
        if (patch.model !== undefined && sel.model === prevDefaultModel) {
          return { ...sel, model: patch.model };
        }
        if (updatedEnabled.length > 0 && !updatedEnabled.includes(sel.model)) {
          return { ...sel, model: updated?.model ?? updatedEnabled[0] };
        }
        return sel;
      };

      return {
        ...prev,
        providers: nextProviders,
        plannerModel: reconcileSelection(prev.plannerModel),
        executorModel: reconcileSelection(prev.executorModel),
      };
    });
  };

  const applyDefaultModel = (provider: AiProviderConfig, modelId: string) => {
    const trimmed = modelId.trim();
    if (!trimmed) return;
    const currentList = getProviderEnabledModels(provider);
    const nextModels = currentList.includes(trimmed) ? currentList : [trimmed, ...currentList];
    const meta = lookupModelMetadata(trimmed, provider.presetId);
    updateProvider(provider.id, {
      model: trimmed,
      models: nextModels,
      ...(meta
        ? {
            contextWindowTokens: meta.contextWindow ?? provider.contextWindowTokens ?? null,
            supportsVision: meta.vision,
            supportsTools: meta.toolCall,
          }
        : {}),
    });
  };

  const toggleEnabledModel = (provider: AiProviderConfig, modelId: string) => {
    const trimmed = modelId.trim();
    if (!trimmed) return;
    const current = getProviderEnabledModels(provider);
    if (current.includes(trimmed)) {
      if (current.length <= 1) return; // Always keep at least 1 enabled model
      const remaining = current.filter((m) => m !== trimmed);
      if (provider.model.trim() === trimmed) {
        const nextPrimary = remaining[0];
        const meta = lookupModelMetadata(nextPrimary, provider.presetId);
        updateProvider(provider.id, {
          model: nextPrimary,
          models: remaining,
          ...(meta?.contextWindow ? { contextWindowTokens: meta.contextWindow } : {}),
        });
      } else {
        updateProvider(provider.id, { models: remaining });
      }
    } else {
      updateProvider(provider.id, { models: [...current, trimmed] });
    }
  };

  const handleSelectPreset = (preset: AiProviderPreset | null) => {
    const mode = presetModalMode;
    setPresetModalMode(null);
    if (mode === 'switch' && activeProvider) {
      if (!preset) {
        updateProvider(activeProvider.id, { presetId: CUSTOM_PROVIDER_PRESET_ID });
        return;
      }
      const template = createProviderFromPreset(preset, 0, activeProvider.name);
      updateProvider(activeProvider.id, {
        presetId: preset.id,
        name: preset.name,
        baseUrl: preset.baseUrl,
        model: template.model,
        models: template.models,
        contextWindowTokens: template.contextWindowTokens,
        supportsVision: template.supportsVision,
        supportsTools: template.supportsTools,
      });
      return;
    }

    const created = createProviderFromPreset(
      preset,
      config.providers.length,
      t('ai.settings.defaultProviderName', { index: config.providers.length + 1 }),
    );
    patchConfig((prev) => {
      const firstProvider = prev.providers.length === 0;
      return {
        ...prev,
        enabled: firstProvider ? true : prev.enabled,
        providers: [...prev.providers, created],
        plannerModel: prev.plannerModel ?? { providerId: created.id, model: created.model },
      };
    });
    setSelectedProviderId(created.id);
    setSubView('provider');
  };

  const handleSave = async () => {
    setBusy(true);
    setStatusMessage(null);
    setStatusError(false);
    try {
      const saved = await saveAiHostConfig(config);
      setConfig(saved);
      setDirty(false);
      setStatusMessage(t('ai.settings.saved'));
    } catch (error) {
      setStatusError(true);
      setStatusMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveKey = async (providerId: string) => {
    const key = secretInputs[providerId]?.trim() ?? '';
    if (!key) return;
    setBusy(true);
    setStatusError(false);
    try {
      const nextConfig: AiHostConfig =
        !config.enabled && config.providers.length > 0 ? { ...config, enabled: true } : config;
      const saved = await saveAiHostConfig(nextConfig);
      const updated = await setAiProviderSecret(providerId, key);
      setConfig({ ...saved, providers: updated.providers });
      setSecretInputs((prev) => ({ ...prev, [providerId]: '' }));
      setDirty(false);
      setStatusMessage(t('ai.settings.apiKeySaved'));
    } catch (error) {
      setStatusError(true);
      setStatusMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const handleClearKey = async (providerId: string) => {
    setBusy(true);
    setStatusMessage(null);
    setStatusError(false);
    try {
      const updated = await deleteAiProviderSecret(providerId);
      setConfig(updated);
    } catch (error) {
      setStatusError(true);
      setStatusMessage(
        t('ai.settings.clearKeyFailed', {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleTest = async (provider: AiProviderConfig) => {
    setBusy(true);
    setStatusMessage(null);
    setStatusError(false);
    try {
      const res = await testAiConnection({
        providerId: provider.id,
        baseUrl: provider.baseUrl,
        model: provider.model,
        ephemeralApiKey: secretInputs[provider.id]?.trim() || undefined,
      });
      setTestResults((prev) => ({ ...prev, [provider.id]: res }));
      const { nextConfig, changed } = applyConnectionTestResultToConfig(config, provider.id, res);
      if (changed) {
        if (!dirty) {
          const saved = await saveAiHostConfig(nextConfig);
          setConfig(saved);
        } else {
          setConfig(nextConfig);
        }
      }
    } catch (error) {
      setStatusError(true);
      setStatusMessage(
        t('ai.settings.testFailed', {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleFetchRemoteModels = async (provider: AiProviderConfig) => {
    setFetchingModelsFor(provider.id);
    try {
      const res = await listAiProviderModels({
        providerId: provider.id,
        baseUrl: provider.baseUrl,
        ephemeralApiKey: secretInputs[provider.id]?.trim() || undefined,
      });
      setRemoteModelsByProvider((prev) => ({ ...prev, [provider.id]: res }));
    } catch (error) {
      setRemoteModelsByProvider((prev) => ({
        ...prev,
        [provider.id]: {
          ok: false,
          statusCode: 0,
          durationMs: 0,
          models: [],
          errorCode: 'FETCH_ERROR',
          message: error instanceof Error ? error.message : String(error),
        },
      }));
    } finally {
      setFetchingModelsFor(null);
    }
  };

  const saveBar = (
    <SettingsStickySaveBar
      dirty={dirty}
      saving={busy}
      isError={statusError}
      statusText={statusMessage ?? (dirty ? t('unsaved') : undefined)}
      saveLabel={t('ai.settings.save')}
      onSave={() => void handleSave()}
    />
  );

  const confirmDialog = (
    <ConfirmDialog
      open={pendingConfirm !== null}
      title={
        pendingConfirm?.kind === 'deleteProvider'
          ? t('ai.settings.deleteProviderConfirmTitle')
          : pendingConfirm?.kind === 'clearKey'
            ? t('ai.settings.clearKeyConfirmTitle')
            : ''
      }
      message={
        pendingConfirm?.kind === 'deleteProvider'
          ? t('ai.settings.deleteProviderConfirmDesc', { name: pendingConfirm.name })
          : pendingConfirm?.kind === 'clearKey'
            ? t('ai.settings.clearKeyConfirmDesc', { name: pendingConfirm.name })
            : undefined
      }
      confirmText={
        pendingConfirm?.kind === 'deleteProvider'
          ? t('ai.settings.deleteProvider')
          : t('ai.settings.clearKey')
      }
      cancelText={t('translation:common.cancel')}
      destructive
      onCancel={() => setPendingConfirm(null)}
      onConfirm={() => {
        const action = pendingConfirm;
        setPendingConfirm(null);
        if (!action) return;
        if (action.kind === 'deleteProvider') {
          patchConfig((prev) => {
            const remaining = prev.providers.filter((p) => p.id !== action.providerId);
            const fallback = remaining[0] ?? null;
            return {
              ...prev,
              providers: remaining,
              plannerModel:
                prev.plannerModel?.providerId === action.providerId
                  ? fallback
                    ? { providerId: fallback.id, model: fallback.model }
                    : null
                  : prev.plannerModel,
              executorModel:
                prev.executorModel?.providerId === action.providerId ? null : prev.executorModel,
            };
          });
          if (selectedProviderId === action.providerId) {
            setSelectedProviderId(null);
            setSubView('root');
          }
        } else if (action.kind === 'clearKey') {
          void handleClearKey(action.providerId);
        }
      }}
    />
  );

  // ---------- Subview: Provider Detail Editor ----------
  if (subView === 'provider' && activeProvider) {
    const provider = activeProvider;
    const providerDisplayName = provider.name || t('ai.settings.unnamedProvider');
    const preset = inferProviderPreset(provider);
    const providerIcon = inferProviderIconKey(provider);
    const enabledModels = getProviderEnabledModels(provider);
    const resolvedEndpoint = resolveChatCompletionsUrl(provider.baseUrl);
    const testRes = testResults[provider.id];
    const remoteRes = remoteModelsByProvider[provider.id] ?? null;
    const isFetching = fetchingModelsFor === provider.id;
    const keyVisible = Boolean(revealSecret[provider.id]);
    const defaultMeta = lookupModelMetadata(provider.model, preset?.id ?? provider.presetId);
    const effectiveCtx = provider.contextWindowTokens ?? defaultMeta?.contextWindow ?? null;
    const advancedApiState = shouldExpandProviderAdvancedApi(provider, preset, defaultMeta);
    const hasCustomApiOverride =
      advancedApiState.hasBaseUrlOverride || advancedApiState.hasContextWindowOverride;

    return (
      <SettingsPaneLayout footer={saveBar}>
        <SettingsSubpageHeader
          headerId="settings:ai-provider"
          depth={2}
          title={providerDisplayName}
          backLabel={t('globals.ai')}
          onBack={() => {
            setModelPickerOpen(false);
            setSubView('root');
          }}
        />

        {/* Identity */}
        <SettingsSectionBlock title={t('ai.settings.providerBasicSection')}>
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <div className="flex min-w-0 items-center gap-3">
              <AiProviderBadgeIcon provider={provider} size="md" />
              <div className="min-w-0">
                <div className="truncate text-sm font-semibold text-text-primary">
                  {providerDisplayName}
                </div>
                <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-text-secondary">
                  <span>
                    {preset
                      ? t('ai.settings.presetSourceLabel', { name: preset.name })
                      : t('ai.settings.customProviderTitle')}
                  </span>
                  {preset && !preset.requiresApiKey && (
                    <span className="rounded-full bg-emerald-500/12 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                      {t('ai.settings.localNoKeyTag')}
                    </span>
                  )}
                </div>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={() => setPresetModalMode('switch')}
                className={settingsSecondaryButtonClass}
              >
                <Sparkles className="h-3.5 w-3.5" />
                <span>{t('ai.settings.switchPreset')}</span>
              </button>
              <button
                type="button"
                onClick={() =>
                  setPendingConfirm({
                    kind: 'deleteProvider',
                    providerId: provider.id,
                    name: providerDisplayName,
                  })
                }
                aria-label={t('ai.settings.deleteProvider')}
                className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border text-error hover:bg-error/10 transition-colors"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            </div>
          </div>

          <div className="p-4">
            <label className="block space-y-1 text-xs">
              <span className="text-text-secondary">{t('ai.settings.providerName')}</span>
              <input
                className={settingsInputClass}
                value={provider.name}
                onChange={(e) => updateProvider(provider.id, { name: e.target.value })}
              />
            </label>
          </div>
        </SettingsSectionBlock>

        {/* Advanced Endpoint & Context Window Overrides (collapsed for built-in presets unless overridden) */}
        <div data-testid="ai-provider-advanced-api-card">
          <SettingsCollapsibleCard
            key={`adv-api:${provider.id}`}
            title={t('aiSettingsExtra.advancedApiTitle')}
            subtitle={
              hasCustomApiOverride
                ? t('aiSettingsExtra.advancedApiSubtitleCustomized')
                : t('aiSettingsExtra.advancedApiSubtitle')
            }
            defaultOpen={advancedApiState.shouldExpand || Boolean(defaultAdvancedApiOpenForTest)}
          >
            <div className="p-4">
              <label className="block space-y-1 text-xs">
                <span className="text-text-secondary">{t('ai.settings.baseUrl')}</span>
                <input
                  data-testid="ai-provider-base-url-input"
                  className={`${settingsInputClass} font-mono text-xs`}
                  value={provider.baseUrl}
                  placeholder="https://api.openai.com/v1"
                  onChange={(e) => updateProvider(provider.id, { baseUrl: e.target.value })}
                />
                {resolvedEndpoint && (
                  <span
                    data-testid="ai-provider-resolved-endpoint"
                    className="block truncate font-mono text-[11px] text-text-muted"
                  >
                    POST {resolvedEndpoint}
                  </span>
                )}
              </label>
            </div>
            <SettingsControlRow
              title={t('aiSettingsExtra.contextWindowOverrideTitle')}
              subtitle={t('aiSettingsExtra.contextWindowOverrideHint')}
              control={
                <input
                  type="number"
                  data-testid="ai-provider-context-window-input"
                  min={0}
                  max={2000000}
                  step={1024}
                  placeholder={String(defaultMeta?.contextWindow ?? config.defaultContextWindowTokens ?? 65536)}
                  className={`${settingsInputClass} !w-32 text-right font-mono`}
                  value={provider.contextWindowTokens ?? ''}
                  onChange={(e) => {
                    const raw = e.target.value.trim();
                    const parsed = raw ? Math.max(1024, Number(raw) || 0) : null;
                    updateProvider(provider.id, { contextWindowTokens: parsed });
                  }}
                />
              }
            />
          </SettingsCollapsibleCard>
        </div>

        {/* API Key & Connection Test */}
        <SettingsSectionBlock title={t('ai.settings.credentialSection')}>
          <div className="space-y-3 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-xs text-text-secondary">
                <KeyRound className="h-3.5 w-3.5" />
                <span>{t('ai.settings.apiKey')}</span>
              </span>
              <span
                className={clsx(
                  'rounded-full px-2 py-0.5 text-[11px] font-medium',
                  provider.hasApiKey
                    ? 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
                    : preset && !preset.requiresApiKey
                      ? 'bg-bg-tertiary text-text-secondary'
                      : 'bg-amber-500/12 text-amber-700 dark:text-amber-300',
                )}
              >
                {provider.hasApiKey
                  ? provider.apiKeyHint ?? t('ai.settings.apiKeySaved')
                  : preset && !preset.requiresApiKey
                    ? t('ai.settings.apiKeyOptional')
                    : t('ai.settings.apiKeyMissing')}
              </span>
            </div>

            <div className="relative">
              <input
                type={keyVisible ? 'text' : 'password'}
                autoComplete="off"
                placeholder={preset && !preset.requiresApiKey ? t('ai.settings.apiKeyOptionalPlaceholder') : 'sk-...'}
                className={`${settingsInputClass} pr-11 font-mono text-xs`}
                value={secretInputs[provider.id] ?? ''}
                onChange={(e) =>
                  setSecretInputs((prev) => ({ ...prev, [provider.id]: e.target.value }))
                }
              />
              <button
                type="button"
                onClick={() =>
                  setRevealSecret((prev) => ({ ...prev, [provider.id]: !prev[provider.id] }))
                }
                aria-label={keyVisible ? t('ai.settings.hideApiKey') : t('ai.settings.showApiKey')}
                className="absolute right-1.5 top-1/2 inline-flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-lg text-text-secondary hover:bg-bg-hover hover:text-text-primary transition-colors"
              >
                {keyVisible ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={busy || !secretInputs[provider.id]?.trim()}
                onClick={() => void handleSaveKey(provider.id)}
                className={settingsPrimaryButtonClass}
              >
                {t('ai.settings.saveKey')}
              </button>
              {provider.hasApiKey && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    setPendingConfirm({
                      kind: 'clearKey',
                      providerId: provider.id,
                      name: providerDisplayName,
                    })
                  }
                  className={settingsSecondaryButtonClass}
                >
                  {t('ai.settings.clearKey')}
                </button>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleTest(provider)}
                className={settingsSecondaryButtonClass}
              >
                {t('ai.settings.testConnection')}
              </button>
            </div>

            {testRes && (
              <div
                role={testRes.ok ? 'status' : 'alert'}
                className={clsx(
                  'flex items-center gap-1.5 rounded-xl border px-3 py-2 text-xs',
                  testRes.ok
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                    : 'border-error/30 bg-error/10 text-error',
                )}
              >
                {testRes.ok ? (
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                ) : (
                  <AlertCircle className="h-4 w-4 shrink-0" />
                )}
                <span className="min-w-0 break-words">
                  {testRes.message} ({testRes.durationMs}ms)
                  {testRes.ok &&
                  testRes.supportsVision !== null &&
                  testRes.supportsVision !== undefined
                    ? ` · ${
                        testRes.supportsVision
                          ? t('ai.settings.visionSupported')
                          : t('ai.settings.visionUnsupported')
                      }`
                    : ''}
                </span>
              </div>
            )}
          </div>
        </SettingsSectionBlock>

        {/* Models Management */}
        <SettingsSectionBlock
          title={t('ai.settings.modelsSectionTitle')}
          description={t('ai.settings.modelsSectionDesc')}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
            <div className="min-w-0">
              <div className="text-sm font-medium text-text-primary">
                {t('ai.settings.enabledModelCount', { count: enabledModels.length })}
              </div>
              <p className="mt-0.5 text-xs text-text-secondary">
                {t('ai.settings.defaultModelSummary', { model: provider.model || '-' })}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={isFetching}
                onClick={() => {
                  setModelPickerOpen(true);
                  void handleFetchRemoteModels(provider);
                }}
                className={settingsSecondaryButtonClass}
              >
                {isFetching ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" />
                )}
                <span>{t('ai.settings.fetchModels')}</span>
              </button>
              <button
                type="button"
                onClick={() => setModelPickerOpen(true)}
                className={settingsPrimaryButtonClass}
                data-testid="ai-open-model-picker"
              >
                <Layers className="h-3.5 w-3.5" />
                <span>{t('ai.settings.manageModelsAction')}</span>
              </button>
            </div>
          </div>

          {/* Enabled Models List */}
          <div className="divide-y divide-border/60">
            {enabledModels.map((modelId) => {
              const isDefault = provider.model.trim() === modelId;
              const meta = lookupModelMetadata(modelId, preset?.id ?? provider.presetId);
              const ctxBadge = formatContextWindow(
                isDefault ? effectiveCtx : meta?.contextWindow ?? null,
              );
              const showVision = isDefault
                ? (provider.supportsVision ?? meta?.vision ?? false)
                : Boolean(meta?.vision);
              const showTools = isDefault
                ? (provider.supportsTools ?? meta?.toolCall ?? false)
                : Boolean(meta?.toolCall);
              return (
                <div
                  key={modelId}
                  className="flex min-h-[54px] items-center gap-2.5 px-4 py-2.5"
                >
                  <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-bg-tertiary/70">
                    <AiModelBadgeIcon modelId={modelId} fallbackIcon={providerIcon} size={16} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-sm font-medium text-text-primary">
                        {meta?.name ?? modelId}
                      </span>
                      {ctxBadge && (
                        <span className="rounded-full bg-bg-tertiary px-1.5 py-0.5 font-mono text-[11px] font-medium text-text-secondary">
                          {ctxBadge}
                        </span>
                      )}
                      {showVision && (
                        <span className="inline-flex items-center gap-0.5 rounded-full bg-accent/12 px-1.5 py-0.5 text-[11px] font-medium text-accent">
                          <Eye className="h-3 w-3" />
                          <span className="hidden sm:inline">{t('ai.settings.capVision')}</span>
                        </span>
                      )}
                      {meta?.reasoning && (
                        <span className="inline-flex items-center gap-0.5 rounded-full bg-amber-500/12 px-1.5 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                          <Brain className="h-3 w-3" />
                          <span className="hidden sm:inline">{t('ai.settings.capReasoning')}</span>
                        </span>
                      )}
                      {showTools && (
                        <span className="inline-flex items-center gap-0.5 rounded-full bg-emerald-500/12 px-1.5 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                          <Wrench className="h-3 w-3" />
                          <span className="hidden sm:inline">{t('ai.settings.capTools')}</span>
                        </span>
                      )}
                    </div>
                    {meta && meta.name !== modelId && (
                      <p className="mt-0.5 truncate font-mono text-[11px] text-text-muted">
                        {modelId}
                      </p>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => applyDefaultModel(provider, modelId)}
                      aria-pressed={isDefault}
                      className={clsx(
                        'inline-flex min-h-[34px] items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors',
                        isDefault
                          ? 'accent-action'
                          : 'border border-border bg-bg-primary text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                      )}
                    >
                      <Star className={clsx('h-3.5 w-3.5', isDefault && 'fill-current')} />
                      <span>
                        {isDefault ? t('ai.settings.defaultBadge') : t('ai.settings.setDefaultShort')}
                      </span>
                    </button>
                    {enabledModels.length > 1 && (
                      <button
                        type="button"
                        onClick={() => toggleEnabledModel(provider, modelId)}
                        aria-label={t('ai.settings.removeModelAria', { model: modelId })}
                        className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-text-muted hover:bg-error/10 hover:text-error transition-colors"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </SettingsSectionBlock>

        {/* Privacy */}
        <SettingsSectionBlock title={t('ai.settings.privacySection')}>
          <SettingsSwitchRow
            title={t('ai.settings.allowAccountSummary')}
            checked={provider.allowAccountSummary}
            onChange={(checked) =>
              updateProvider(provider.id, { allowAccountSummary: checked })
            }
          />
        </SettingsSectionBlock>

        <AiProviderPresetModal
          open={presetModalMode !== null}
          mode={presetModalMode ?? 'switch'}
          currentPresetId={preset?.id ?? provider.presetId}
          onClose={() => setPresetModalMode(null)}
          onSelectPreset={handleSelectPreset}
        />

        <AiModelPickerModal
          open={modelPickerOpen}
          provider={provider}
          remoteResult={remoteRes}
          fetchingRemote={isFetching}
          onFetchRemote={() => void handleFetchRemoteModels(provider)}
          onToggleModel={(modelId) => toggleEnabledModel(provider, modelId)}
          onSetDefaultModel={(modelId) => applyDefaultModel(provider, modelId)}
          onAddCustomModel={(modelId) => applyDefaultModel(provider, modelId)}
          onClose={() => setModelPickerOpen(false)}
        />

        {confirmDialog}
      </SettingsPaneLayout>
    );
  }

  // ---------- Subview: Dual-Model Routing ----------
  if (subView === 'models') {
    const defaultSelection: AiModelSelection | null =
      config.plannerModel ??
      (config.providers[0]
        ? { providerId: config.providers[0].id, model: config.providers[0].model }
        : null);

    return (
      <SettingsPaneLayout footer={saveBar}>
        <SettingsSubpageHeader
          headerId="settings:ai-sub"
          depth={2}
          title={t('ai.settings.dualModel')}
          backLabel={t('globals.ai')}
          onBack={() => setSubView('root')}
        />
        {config.providers.length === 0 ? (
          <p className="rounded-2xl border border-dashed border-border bg-bg-secondary p-4 text-xs text-text-secondary">
            {t('ai.settings.addProviderFirst')}
          </p>
        ) : (
          <SettingsSectionBlock
            title={android ? undefined : t('ai.settings.dualModel')}
            description={t('ai.settings.dualModelDesc')}
          >
            <SettingsControlRow
              stacked
              title={t('ai.settings.plannerModel')}
              control={
                <select
                  aria-label={t('ai.settings.plannerModel')}
                  className={`${settingsSelectClass} w-full`}
                  value={encodeModelSelection(defaultSelection)}
                  onChange={(e) => {
                    const decoded = decodeModelSelection(e.target.value);
                    if (!decoded) return;
                    patchConfig((prev) => ({
                      ...prev,
                      plannerModel: decoded,
                    }));
                  }}
                >
                  {config.providers.map((p) => (
                    <optgroup key={p.id} label={p.name || t('ai.settings.unnamedProvider')}>
                      {getProviderEnabledModels(p).map((m) => (
                        <option key={`${p.id}:${m}`} value={encodeModelSelection({ providerId: p.id, model: m })}>
                          {p.name || t('ai.settings.unnamedProvider')} · {m}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
              }
            />
            <SettingsControlRow
              stacked
              title={t('ai.settings.executorModel')}
              control={
                <select
                  aria-label={t('ai.settings.executorModel')}
                  className={`${settingsSelectClass} w-full`}
                  value={config.executorModel ? encodeModelSelection(config.executorModel) : '__follow__'}
                  onChange={(e) => {
                    if (e.target.value === '__follow__') {
                      patchConfig((prev) => ({ ...prev, executorModel: null }));
                      return;
                    }
                    const decoded = decodeModelSelection(e.target.value);
                    if (!decoded) return;
                    patchConfig((prev) => ({
                      ...prev,
                      executorModel: decoded,
                    }));
                  }}
                >
                  <option value="__follow__">{t('ai.settings.followPlanner')}</option>
                  {config.providers.map((p) => (
                    <optgroup key={p.id} label={p.name || t('ai.settings.unnamedProvider')}>
                      {getProviderEnabledModels(p).map((m) => (
                        <option key={`${p.id}:${m}`} value={encodeModelSelection({ providerId: p.id, model: m })}>
                          {p.name || t('ai.settings.unnamedProvider')} · {m}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
              }
            />
          </SettingsSectionBlock>
        )}
      </SettingsPaneLayout>
    );
  }

  // ---------- Subview: Advanced & Capabilities ----------
  if (subView === 'advanced') {
    return (
      <SettingsPaneLayout footer={saveBar}>
        <SettingsSubpageHeader
          headerId="settings:ai-sub"
          depth={2}
          title={t('ai.settings.advancedTitle')}
          backLabel={t('globals.ai')}
          onBack={() => setSubView('root')}
        />
        <SettingsSectionBlock title={t('ai.settings.compactionSection')}>
          <SettingsSwitchRow
            title={t('ai.settings.compactionEnable')}
            subtitle={t('ai.settings.compactionEnableHint')}
            checked={config.autoCompactionEnabled !== false}
            onChange={(checked) =>
              patchConfig((prev) => ({ ...prev, autoCompactionEnabled: checked }))
            }
          />
          <SettingsControlRow
            title={t('aiSettingsExtra.defaultContextWindowTitle')}
            subtitle={t('aiSettingsExtra.defaultContextWindowHint')}
            control={
              <input
                type="number"
                min={2048}
                max={2000000}
                step={1024}
                className={`${settingsInputClass} !w-28 text-right font-mono`}
                value={config.defaultContextWindowTokens ?? 65536}
                onChange={(e) =>
                  patchConfig((prev) => ({
                    ...prev,
                    defaultContextWindowTokens: Math.max(2048, Number(e.target.value) || 65536),
                  }))
                }
              />
            }
          />
        </SettingsSectionBlock>

        {caps && (
          <>
            <SettingsSectionBlock title={t('aiSettingsExtra.runtimeStatusTitle')}>
              <div className="space-y-2.5 p-4 text-xs" data-testid="ai-runtime-status-summary">
                <div className="flex items-center justify-between gap-2">
                  <span className="shrink-0 text-text-secondary">
                    {t('ai.settings.credentialStoreLabel')}
                  </span>
                  <span
                    data-testid="ai-credential-backend-label"
                    className="min-w-0 truncate text-right font-medium text-text-primary"
                  >
                    {formatCredentialBackendLabel(caps.credentialBackend, t)}
                  </span>
                </div>
                <p
                  data-testid="ai-background-status-text"
                  className={clsx(
                    'leading-relaxed',
                    caps.backgroundHeadlessPiReady
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-amber-700 dark:text-amber-300',
                  )}
                >
                  {caps.backgroundHeadlessPiReady
                    ? t('aiSettingsExtra.bgStatusReady')
                    : t('aiSettingsExtra.bgStatusForegroundOnly')}
                </p>
              </div>
            </SettingsSectionBlock>

            <div data-testid="ai-runtime-diagnostics-card">
              <SettingsCollapsibleCard
                title={t('aiSettingsExtra.diagnosticsTitle')}
                subtitle={t('aiSettingsExtra.diagnosticsSubtitle')}
                defaultOpen={Boolean(defaultDiagnosticsOpenForTest)}
              >
                <div className="space-y-2 p-4 text-xs" data-testid="ai-runtime-diagnostics-panel">
                  <div className="flex items-center justify-between gap-2">
                    <span className="shrink-0 text-text-secondary">
                      {t('ai.settings.platformLabel')}
                    </span>
                    <span className="min-w-0 truncate text-right text-text-primary">
                      {formatAiRuntimePlatformLabel(caps.platform, t)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="shrink-0 text-text-secondary">
                      {t('ai.settings.engineLabel')}
                    </span>
                    <span className="min-w-0 truncate text-right font-mono text-text-primary">
                      {t('ai.settings.engineVersion', { version: caps.piCoreVersion })}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="shrink-0 text-text-secondary">
                      {t('aiSettingsExtra.credentialBackendCodeLabel')}
                    </span>
                    <span className="min-w-0 truncate text-right font-mono text-text-muted">
                      {caps.credentialBackend}
                    </span>
                  </div>
                </div>
              </SettingsCollapsibleCard>
            </div>
          </>
        )}
      </SettingsPaneLayout>
    );
  }

  // ---------- Root View ----------
  return (
    <SettingsPaneLayout footer={saveBar}>
      {loading && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-2xl border border-border bg-bg-secondary p-4 text-xs text-text-secondary"
        >
          <Loader2 className="h-4 w-4 shrink-0 animate-spin text-accent" />
          <span>{t('ai.settings.loading')}</span>
        </div>
      )}

      {loadError && (
        <div
          role="alert"
          className="rounded-2xl border border-error/30 bg-error/10 p-4 text-xs text-error"
        >
          {loadError}
        </div>
      )}

      {/* Core Enable Toggle */}
      <SettingsSectionBlock title={t('ai.settings.title')}>
        <SettingsSwitchRow
          title={t('ai.settings.enable')}
          subtitle={t('ai.settings.enableHint')}
          checked={config.enabled}
          onChange={(checked) => patchConfig((prev) => ({ ...prev, enabled: checked }))}
        />
      </SettingsSectionBlock>

      {/* Providers List */}
      <section className="space-y-2.5">
        <div className="flex items-center justify-between gap-2 px-1">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-text-secondary">
            {t('ai.settings.providers')}
          </h3>
          <button
            type="button"
            onClick={() => setPresetModalMode('add')}
            className={settingsPrimaryButtonClass}
            data-testid="ai-add-provider-btn"
          >
            <Plus className="h-4 w-4" />
            <span>{t('ai.settings.addProvider')}</span>
          </button>
        </div>

        {config.providers.length === 0 ? (
          <div className="flex flex-col items-center gap-3 rounded-2xl border border-dashed border-border bg-bg-secondary/60 px-5 py-7 text-center">
            <span className="inline-flex h-11 w-11 items-center justify-center rounded-2xl bg-accent/12 text-accent">
              <Sparkles className="h-5 w-5" />
            </span>
            <p className="max-w-md text-xs text-text-secondary">
              {t('ai.settings.noProvidersHint', { action: t('ai.settings.addProvider') })}
            </p>
            <button
              type="button"
              onClick={() => setPresetModalMode('add')}
              className={settingsSecondaryButtonClass}
            >
              <Plus className="h-4 w-4" />
              <span>{t('ai.settings.addProviderFromPreset')}</span>
            </button>
          </div>
        ) : (
          <div className="overflow-hidden rounded-2xl border border-border bg-bg-secondary divide-y divide-border/70">
            {config.providers.map((provider) => {
              const preset = inferProviderPreset(provider);
              const providerDisplayName = provider.name || t('ai.settings.unnamedProvider');
              const enabledModels = getProviderEnabledModels(provider);
              const meta = lookupModelMetadata(provider.model, preset?.id ?? provider.presetId);
              const ctxBadge = formatContextWindow(
                provider.contextWindowTokens ?? meta?.contextWindow ?? null,
              );
              const visionOk = provider.supportsVision ?? meta?.vision ?? null;

              return (
                <button
                  key={provider.id}
                  type="button"
                  onClick={() => {
                    setSelectedProviderId(provider.id);
                    setSubView('provider');
                  }}
                  className="flex min-h-[68px] w-full items-center gap-3 px-4 py-3 text-left hover:bg-bg-hover/70 active:bg-bg-active/60 transition-colors"
                >
                  <AiProviderBadgeIcon provider={provider} size="md" />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-sm font-semibold text-text-primary">
                        {providerDisplayName}
                      </span>
                      <span
                        className={clsx(
                          'rounded-full px-2 py-0.5 text-[11px] font-medium',
                          provider.hasApiKey
                            ? 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
                            : preset && !preset.requiresApiKey
                              ? 'bg-bg-tertiary text-text-secondary'
                              : 'bg-amber-500/12 text-amber-700 dark:text-amber-300',
                        )}
                      >
                        {provider.hasApiKey
                          ? provider.apiKeyHint ?? t('ai.settings.apiKeySaved')
                          : preset && !preset.requiresApiKey
                            ? t('ai.settings.localNoKeyTag')
                            : t('ai.settings.apiKeyMissing')}
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-text-secondary">
                      <span className="max-w-[220px] truncate font-mono text-text-primary/90">
                        {provider.model || '-'}
                      </span>
                      {enabledModels.length > 1 && (
                        <span className="rounded-full bg-bg-tertiary px-1.5 py-0.5 text-[11px] font-medium text-text-secondary">
                          +{enabledModels.length - 1}
                        </span>
                      )}
                      {ctxBadge && (
                        <span className="rounded-full bg-bg-tertiary px-1.5 py-0.5 font-mono text-[11px] font-medium text-text-secondary">
                          {ctxBadge}
                        </span>
                      )}
                      {visionOk !== null && (
                        <span
                          className={clsx(
                            'inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[11px] font-medium',
                            visionOk
                              ? 'bg-accent/12 text-accent'
                              : 'bg-bg-tertiary text-text-secondary',
                          )}
                        >
                          {visionOk ? <Eye className="h-3 w-3" /> : <EyeOff className="h-3 w-3" />}
                          <span className="hidden sm:inline">
                            {visionOk
                              ? t('ai.settings.visionSupported')
                              : t('ai.settings.visionUnsupported')}
                          </span>
                        </span>
                      )}
                    </div>
                  </div>
                  <ChevronRight className="h-4 w-4 shrink-0 text-text-muted" />
                </button>
              );
            })}
          </div>
        )}
      </section>

      {/* Drill-down subpages for secondary/advanced AI settings */}
      <SettingsSectionBlock title={t('ai.settings.moreOptions')}>
        <SettingsNavRow
          icon={Cpu}
          iconTone="accent"
          title={t('ai.settings.dualModel')}
          subtitle={t('ai.settings.dualModelSubtitle')}
          badge={
            config.executorModel ? t('ai.settings.dualModelBadge') : t('ai.settings.singleModelBadge')
          }
          onClick={() => setSubView('models')}
        />
        <SettingsNavRow
          icon={SlidersHorizontal}
          iconTone="slate"
          title={t('ai.settings.advancedTitle')}
          subtitle={t('ai.settings.advancedSubtitle')}
          badge={
            config.autoCompactionEnabled !== false
              ? t('ai.settings.compactionOnBadge')
              : t('ai.settings.compactionOffBadge')
          }
          onClick={() => setSubView('advanced')}
        />
      </SettingsSectionBlock>

      <AiProviderPresetModal
        open={presetModalMode !== null}
        mode={presetModalMode ?? 'add'}
        onClose={() => setPresetModalMode(null)}
        onSelectPreset={handleSelectPreset}
      />

      {confirmDialog}
    </SettingsPaneLayout>
  );
}
