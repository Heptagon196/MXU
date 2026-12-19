import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, Trash2, KeyRound, CheckCircle2, AlertCircle } from 'lucide-react';
import {
  deleteAiProviderSecret,
  getAiRuntimeCapabilities,
  loadAiHostConfig,
  saveAiHostConfig,
  setAiProviderSecret,
  testAiConnection,
} from './aiHostBridge';
import {
  DEFAULT_AI_HOST_CONFIG,
  type AiConnectionTestResult,
  type AiHostConfig,
  type AiProviderConfig,
  type AiRuntimeCapabilities,
} from './types';

function makeNewProvider(index: number): AiProviderConfig {
  return {
    id: `provider_${Date.now()}_${index}`,
    name: `OpenAI 兼容服务 ${index + 1}`,
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    models: ['gpt-4o-mini'],
    allowAccountSummary: false,
    supportsTools: null,
    supportsVision: null,
    hasApiKey: false,
    apiKeyHint: null,
  };
}

export function AiSettingsSection({ embedded = false }: { embedded?: boolean }) {
  const { t } = useTranslation('fgaa');
  const [config, setConfig] = useState<AiHostConfig>(DEFAULT_AI_HOST_CONFIG);
  const [caps, setCaps] = useState<AiRuntimeCapabilities | null>(null);
  const [secretInputs, setSecretInputs] = useState<Record<string, string>>({});
  const [testResults, setTestResults] = useState<Record<string, AiConnectionTestResult>>({});
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void loadAiHostConfig().then(setConfig).catch(() => {});
    void getAiRuntimeCapabilities().then(setCaps).catch(() => {});
  }, []);

  const updateProvider = (id: string, patch: Partial<AiProviderConfig>) => {
    setConfig((prev) => ({
      ...prev,
      providers: prev.providers.map((p) => (p.id === id ? { ...p, ...patch } : p)),
    }));
  };

  const handleSave = async () => {
    setBusy(true);
    setStatusMessage(null);
    try {
      const saved = await saveAiHostConfig(config);
      setConfig(saved);
      setStatusMessage(t('ai.settings.saved'));
    } catch (error) {
      setStatusMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveKey = async (providerId: string) => {
    const key = secretInputs[providerId]?.trim() ?? '';
    if (!key) return;
    setBusy(true);
    try {
      const saved = await saveAiHostConfig(config);
      const updated = await setAiProviderSecret(providerId, key);
      setConfig({ ...saved, providers: updated.providers });
      setSecretInputs((prev) => ({ ...prev, [providerId]: '' }));
      setStatusMessage(t('ai.settings.apiKeySaved'));
    } catch (error) {
      setStatusMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const handleClearKey = async (providerId: string) => {
    setBusy(true);
    try {
      const updated = await deleteAiProviderSecret(providerId);
      setConfig(updated);
    } finally {
      setBusy(false);
    }
  };

  const handleTest = async (provider: AiProviderConfig) => {
    setBusy(true);
    try {
      const res = await testAiConnection({
        providerId: provider.id,
        baseUrl: provider.baseUrl,
        model: provider.model,
        ephemeralApiKey: secretInputs[provider.id]?.trim() || undefined,
      });
      setTestResults((prev) => ({ ...prev, [provider.id]: res }));
      if (res.ok && res.supportsTools !== null) {
        updateProvider(provider.id, { supportsTools: res.supportsTools });
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={embedded ? 'space-y-4' : 'p-4 space-y-4 max-w-3xl'}>
      <div className="flex items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold text-text-primary">{t('ai.settings.title')}</h2>
          <p className="text-xs text-text-secondary mt-0.5">{t('ai.settings.enableHint')}</p>
        </div>
        <label className="inline-flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={config.enabled}
            onChange={(e) => setConfig((prev) => ({ ...prev, enabled: e.target.checked }))}
          />
          <span>{t('ai.settings.enable')}</span>
        </label>
      </div>

      {caps && (
        <div className="rounded border border-border bg-bg-secondary p-3 text-xs space-y-1">
          <div className="font-medium text-text-primary">{t('ai.settings.capabilities')}</div>
          <div className="text-text-secondary">
            平台：{caps.platform} · Pi Core {caps.piCoreVersion} · 凭据库：{caps.credentialBackend}
          </div>
          <div className={caps.backgroundHeadlessPiReady ? 'text-emerald-500' : 'text-amber-500'}>
            {caps.backgroundHeadlessPiReady ? t('ai.settings.bgReady') : t('ai.settings.bgUnavailable')}
          </div>
        </div>
      )}

      {/* Providers list */}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-medium text-text-primary">{t('ai.settings.providers')}</h3>
          <button
            type="button"
            onClick={() =>
              setConfig((prev) => ({
                ...prev,
                providers: [...prev.providers, makeNewProvider(prev.providers.length)],
              }))
            }
            className="inline-flex items-center gap-1 rounded border border-border px-2.5 py-1 text-xs hover:bg-bg-tertiary"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{t('ai.settings.addProvider')}</span>
          </button>
        </div>

        {config.providers.map((provider) => {
          const testRes = testResults[provider.id];
          return (
            <div key={provider.id} className="rounded-lg border border-border bg-bg-secondary p-3 space-y-2.5">
              <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
                <label className="text-xs space-y-1">
                  <span className="text-text-secondary">{t('ai.settings.providerName')}</span>
                  <input
                    className="w-full rounded border border-border bg-bg-primary px-2 py-1 text-sm"
                    value={provider.name}
                    onChange={(e) => updateProvider(provider.id, { name: e.target.value })}
                  />
                </label>
                <label className="text-xs space-y-1">
                  <span className="text-text-secondary">{t('ai.settings.baseUrl')}</span>
                  <input
                    className="w-full rounded border border-border bg-bg-primary px-2 py-1 text-sm"
                    value={provider.baseUrl}
                    onChange={(e) => updateProvider(provider.id, { baseUrl: e.target.value })}
                  />
                </label>
                <label className="text-xs space-y-1">
                  <span className="text-text-secondary">{t('ai.settings.model')}</span>
                  <input
                    className="w-full rounded border border-border bg-bg-primary px-2 py-1 text-sm"
                    value={provider.model}
                    onChange={(e) =>
                      updateProvider(provider.id, {
                        model: e.target.value,
                        models: e.target.value.trim() ? [e.target.value.trim()] : [],
                      })
                    }
                  />
                </label>
              </div>

              <div className="flex flex-wrap items-end gap-2">
                <label className="flex-1 min-w-[200px] text-xs space-y-1">
                  <span className="text-text-secondary flex items-center gap-1">
                    <KeyRound className="h-3.5 w-3.5" />
                    {t('ai.settings.apiKey')} ({provider.hasApiKey ? provider.apiKeyHint ?? t('ai.settings.apiKeySaved') : t('ai.settings.apiKeyMissing')})
                  </span>
                  <input
                    type="password"
                    autoComplete="off"
                    placeholder="sk-..."
                    className="w-full rounded border border-border bg-bg-primary px-2 py-1 text-sm"
                    value={secretInputs[provider.id] ?? ''}
                    onChange={(e) =>
                      setSecretInputs((prev) => ({ ...prev, [provider.id]: e.target.value }))
                    }
                  />
                </label>
                <button
                  type="button"
                  disabled={busy || !secretInputs[provider.id]?.trim()}
                  onClick={() => void handleSaveKey(provider.id)}
                  className="rounded border border-border px-2.5 py-1.5 text-xs hover:bg-bg-tertiary disabled:opacity-50"
                >
                  {t('ai.settings.saveKey')}
                </button>
                {provider.hasApiKey && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleClearKey(provider.id)}
                    className="rounded border border-border px-2.5 py-1.5 text-xs hover:bg-bg-tertiary"
                  >
                    {t('ai.settings.clearKey')}
                  </button>
                )}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleTest(provider)}
                  className="rounded border border-border px-2.5 py-1.5 text-xs hover:bg-bg-tertiary"
                >
                  {t('ai.settings.testConnection')}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setConfig((prev) => ({
                      ...prev,
                      providers: prev.providers.filter((p) => p.id !== provider.id),
                    }))
                  }
                  aria-label="删除服务"
                  className="rounded border border-border p-1.5 text-xs text-red-500 hover:bg-bg-tertiary"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>

              <label className="inline-flex items-center gap-2 text-xs text-text-secondary">
                <input
                  type="checkbox"
                  checked={provider.allowAccountSummary}
                  onChange={(e) =>
                    updateProvider(provider.id, { allowAccountSummary: e.target.checked })
                  }
                />
                <span>{t('ai.settings.allowAccountSummary')}</span>
              </label>

              {testRes && (
                <div
                  className={`flex items-center gap-1.5 text-xs ${testRes.ok ? 'text-emerald-500' : 'text-red-500'}`}
                >
                  {testRes.ok ? (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                  )}
                  <span>
                    {testRes.message} ({testRes.durationMs}ms)
                  </span>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Dual model role mapping (only two selectors per spec) */}
      {config.providers.length > 0 && (
        <div className="rounded-lg border border-border bg-bg-secondary p-3 space-y-2">
          <h3 className="text-sm font-medium text-text-primary">{t('ai.settings.dualModel')}</h3>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <label className="text-xs space-y-1">
              <span className="text-text-secondary">{t('ai.settings.plannerModel')}</span>
              <select
                className="w-full rounded border border-border bg-bg-primary px-2 py-1.5 text-sm"
                value={config.plannerModel?.providerId ?? config.providers[0]?.id ?? ''}
                onChange={(e) => {
                  const p = config.providers.find((x) => x.id === e.target.value);
                  if (!p) return;
                  setConfig((prev) => ({
                    ...prev,
                    plannerModel: { providerId: p.id, model: p.model },
                  }));
                }}
              >
                {config.providers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.model})
                  </option>
                ))}
              </select>
            </label>
            <label className="text-xs space-y-1">
              <span className="text-text-secondary">{t('ai.settings.executorModel')}</span>
              <select
                className="w-full rounded border border-border bg-bg-primary px-2 py-1.5 text-sm"
                value={config.executorModel?.providerId ?? '__follow__'}
                onChange={(e) => {
                  if (e.target.value === '__follow__') {
                    setConfig((prev) => ({ ...prev, executorModel: null }));
                    return;
                  }
                  const p = config.providers.find((x) => x.id === e.target.value);
                  if (!p) return;
                  setConfig((prev) => ({
                    ...prev,
                    executorModel: { providerId: p.id, model: p.model },
                  }));
                }}
              >
                <option value="__follow__">{t('ai.settings.followPlanner')}</option>
                {config.providers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.model})
                  </option>
                ))}
              </select>
            </label>
          </div>
        </div>
      )}

      <div className="rounded-lg border border-border bg-bg-secondary p-3 space-y-2">
        <h3 className="text-sm font-medium text-text-primary">自动上下文压缩</h3>
        <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
          <label className="inline-flex items-center gap-2 text-text-secondary">
            <input
              type="checkbox"
              checked={config.autoCompactionEnabled !== false}
              onChange={(e) =>
                setConfig((prev) => ({ ...prev, autoCompactionEnabled: e.target.checked }))
              }
            />
            <span>启用自动上下文压缩（默认开启；本地原文完整保留，优先本地缩减）</span>
          </label>
          <label className="inline-flex items-center gap-2 text-text-secondary">
            <span>未声明窗口时的保守上限 (tokens)</span>
            <input
              type="number"
              min={2048}
              max={1000000}
              step={1024}
              className="w-28 rounded border border-border bg-bg-primary px-2 py-1 text-xs"
              value={config.defaultContextWindowTokens ?? 16384}
              onChange={(e) =>
                setConfig((prev) => ({
                  ...prev,
                  defaultContextWindowTokens: Math.max(2048, Number(e.target.value) || 16384),
                }))
              }
            />
          </label>
        </div>
      </div>

      <div className="flex items-center gap-3">
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleSave()}
          className="rounded bg-accent px-3 py-1.5 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50"
        >
          {t('ai.settings.save')}
        </button>
        {statusMessage && <span className="text-xs text-text-secondary">{statusMessage}</span>}
      </div>
    </div>
  );
}
