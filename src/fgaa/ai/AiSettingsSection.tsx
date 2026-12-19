import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Plus,
  Trash2,
  KeyRound,
  CheckCircle2,
  AlertCircle,
  Cpu,
  SlidersHorizontal,
} from 'lucide-react';
import {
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

type AiSubView = 'root' | 'models' | 'advanced';

export function AiSettingsSection({ embedded = false }: { embedded?: boolean }) {
  const { t } = useTranslation('fgaa');
  const android = typeof window !== 'undefined' && '__FGAA_ANDROID__' in window;
  const [subView, setSubView] = useState<AiSubView>('root');
  const [config, setConfig] = useState<AiHostConfig>(DEFAULT_AI_HOST_CONFIG);
  const [caps, setCaps] = useState<AiRuntimeCapabilities | null>(null);
  const [secretInputs, setSecretInputs] = useState<Record<string, string>>({});
  const [testResults, setTestResults] = useState<Record<string, AiConnectionTestResult>>({});
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [statusError, setStatusError] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void loadAiHostConfig().then(setConfig).catch(() => {});
    void getAiRuntimeCapabilities().then(setCaps).catch(() => {});
  }, []);

  useEffect(() => {
    if (!statusMessage || statusError || dirty) return;
    const timer = window.setTimeout(() => setStatusMessage(null), 2500);
    return () => window.clearTimeout(timer);
  }, [statusMessage, statusError, dirty]);

  const patchConfig = (updater: (prev: AiHostConfig) => AiHostConfig) => {
    setConfig(updater);
    setDirty(true);
    setStatusMessage(null);
    setStatusError(false);
  };

  const updateProvider = (id: string, patch: Partial<AiProviderConfig>) => {
    patchConfig((prev) => ({
      ...prev,
      providers: prev.providers.map((p) => (p.id === id ? { ...p, ...patch } : p)),
      plannerModel:
        patch.model !== undefined && prev.plannerModel?.providerId === id
          ? { ...prev.plannerModel, model: patch.model }
          : prev.plannerModel,
      executorModel:
        patch.model !== undefined && prev.executorModel?.providerId === id
          ? { ...prev.executorModel, model: patch.model }
          : prev.executorModel,
    }));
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

  if (subView === 'models') {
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
            请先返回上一页添加至少一个 API 服务。
          </p>
        ) : (
          <SettingsSectionBlock
            title={android ? undefined : t('ai.settings.dualModel')}
            description="分别为规划思考与具体执行步骤指定默认模型"
          >
            <SettingsControlRow
              stacked
              title={t('ai.settings.plannerModel')}
              control={
                <select
                  className={`${settingsSelectClass} w-full`}
                  value={config.plannerModel?.providerId ?? config.providers[0]?.id ?? ''}
                  onChange={(e) => {
                    const p = config.providers.find((x) => x.id === e.target.value);
                    if (!p) return;
                    patchConfig((prev) => ({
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
              }
            />
            <SettingsControlRow
              stacked
              title={t('ai.settings.executorModel')}
              control={
                <select
                  className={`${settingsSelectClass} w-full`}
                  value={config.executorModel?.providerId ?? '__follow__'}
                  onChange={(e) => {
                    if (e.target.value === '__follow__') {
                      patchConfig((prev) => ({ ...prev, executorModel: null }));
                      return;
                    }
                    const p = config.providers.find((x) => x.id === e.target.value);
                    if (!p) return;
                    patchConfig((prev) => ({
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
              }
            />
          </SettingsSectionBlock>
        )}
      </SettingsPaneLayout>
    );
  }

  if (subView === 'advanced') {
    return (
      <SettingsPaneLayout footer={saveBar}>
        <SettingsSubpageHeader
          headerId="settings:ai-sub"
          depth={2}
          title="高级设置与运行能力"
          backLabel={t('globals.ai')}
          onBack={() => setSubView('root')}
        />
        <SettingsSectionBlock title="自动上下文压缩">
          <SettingsSwitchRow
            title="启用自动上下文压缩"
            subtitle="默认开启；本地原文完整保留，优先本地缩减发送内容。"
            checked={config.autoCompactionEnabled !== false}
            onChange={(checked) =>
              patchConfig((prev) => ({ ...prev, autoCompactionEnabled: checked }))
            }
          />
          <SettingsControlRow
            title="保守上下文窗口上限 (tokens)"
            subtitle="服务商未声明上下文窗口时采用此安全上限。"
            control={
              <input
                type="number"
                min={2048}
                max={1000000}
                step={1024}
                className={`${settingsInputClass} !w-28 text-right`}
                value={config.defaultContextWindowTokens ?? 16384}
                onChange={(e) =>
                  patchConfig((prev) => ({
                    ...prev,
                    defaultContextWindowTokens: Math.max(2048, Number(e.target.value) || 16384),
                  }))
                }
              />
            }
          />
        </SettingsSectionBlock>

        {caps && (
          <SettingsSectionBlock title={t('ai.settings.capabilities')}>
            <div className="space-y-2 p-4 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="text-text-secondary">运行平台</span>
                <span className="font-mono text-text-primary">{caps.platform}</span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-text-secondary">核心引擎</span>
                <span className="font-mono text-text-primary">Pi Core {caps.piCoreVersion}</span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-text-secondary">凭据存储</span>
                <span className="font-mono text-text-primary">{caps.credentialBackend}</span>
              </div>
              <p
                className={`pt-1 ${
                  caps.backgroundHeadlessPiReady ? 'text-emerald-500' : 'text-amber-500'
                }`}
              >
                {caps.backgroundHeadlessPiReady
                  ? t('ai.settings.bgReady')
                  : t('ai.settings.bgUnavailable')}
              </p>
            </div>
          </SettingsSectionBlock>
        )}
      </SettingsPaneLayout>
    );
  }

  return (
    <SettingsPaneLayout footer={saveBar}>
      <div className={embedded ? 'space-y-4' : 'space-y-4 max-w-3xl'}>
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
        <div className="flex items-center justify-between px-1">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-text-secondary">
            {t('ai.settings.providers')}
          </h3>
          <button
            type="button"
            onClick={() =>
              patchConfig((prev) => {
                const created = makeNewProvider(prev.providers.length);
                const firstProvider = prev.providers.length === 0;
                return {
                  ...prev,
                  enabled: firstProvider ? true : prev.enabled,
                  providers: [...prev.providers, created],
                  plannerModel: prev.plannerModel ?? { providerId: created.id, model: created.model },
                };
              })
            }
            className={settingsPrimaryButtonClass}
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{t('ai.settings.addProvider')}</span>
          </button>
        </div>

        {config.providers.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-border bg-bg-secondary/60 p-5 text-center text-xs text-text-secondary">
            尚未添加服务商。点击上方「{t('ai.settings.addProvider')}」接入 OpenAI 兼容接口。
          </div>
        ) : (
          <div className="space-y-3">
            {config.providers.map((provider) => {
              const testRes = testResults[provider.id];
              return (
                <div
                  key={provider.id}
                  className="overflow-hidden rounded-2xl border border-border bg-bg-secondary divide-y divide-border/70"
                >
                  <div className="flex items-center justify-between gap-2 px-4 py-3">
                    <span className="truncate text-sm font-semibold text-text-primary">
                      {provider.name || '未命名服务'}
                    </span>
                    <div className="flex items-center gap-2">
                      <span
                        className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                          provider.hasApiKey
                            ? 'bg-emerald-500/15 text-emerald-500'
                            : 'bg-bg-tertiary text-text-secondary'
                        }`}
                      >
                        {provider.hasApiKey
                          ? provider.apiKeyHint ?? t('ai.settings.apiKeySaved')
                          : t('ai.settings.apiKeyMissing')}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          patchConfig((prev) => ({
                            ...prev,
                            providers: prev.providers.filter((p) => p.id !== provider.id),
                          }))
                        }
                        aria-label="删除服务"
                        className="rounded-lg p-1.5 text-error hover:bg-error/10 transition-colors"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3 p-4">
                    <label className="space-y-1 text-xs">
                      <span className="text-text-secondary">{t('ai.settings.providerName')}</span>
                      <input
                        className={settingsInputClass}
                        value={provider.name}
                        onChange={(e) => updateProvider(provider.id, { name: e.target.value })}
                      />
                    </label>
                    <label className="space-y-1 text-xs">
                      <span className="text-text-secondary">{t('ai.settings.baseUrl')}</span>
                      <input
                        className={settingsInputClass}
                        value={provider.baseUrl}
                        onChange={(e) => updateProvider(provider.id, { baseUrl: e.target.value })}
                      />
                    </label>
                    <label className="space-y-1 text-xs">
                      <span className="text-text-secondary">{t('ai.settings.model')}</span>
                      <input
                        className={settingsInputClass}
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

                  <div className="space-y-2.5 p-4">
                    <label className="block space-y-1 text-xs">
                      <span className="flex items-center gap-1 text-text-secondary">
                        <KeyRound className="h-3.5 w-3.5" />
                        {t('ai.settings.apiKey')}
                      </span>
                      <input
                        type="password"
                        autoComplete="off"
                        placeholder="sk-..."
                        className={settingsInputClass}
                        value={secretInputs[provider.id] ?? ''}
                        onChange={(e) =>
                          setSecretInputs((prev) => ({ ...prev, [provider.id]: e.target.value }))
                        }
                      />
                    </label>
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
                          onClick={() => void handleClearKey(provider.id)}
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
                        className={`flex items-center gap-1.5 text-xs ${
                          testRes.ok ? 'text-emerald-500' : 'text-error'
                        }`}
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

                  <SettingsSwitchRow
                    title={t('ai.settings.allowAccountSummary')}
                    checked={provider.allowAccountSummary}
                    onChange={(checked) =>
                      updateProvider(provider.id, { allowAccountSummary: checked })
                    }
                  />
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Drill-down subpages for secondary/advanced AI settings */}
      <SettingsSectionBlock title="更多选项">
        <SettingsNavRow
          icon={Cpu}
          iconTone="accent"
          title={t('ai.settings.dualModel')}
          subtitle="分别指定规划模型与执行模型"
          badge={config.executorModel ? '双模型' : '单模型'}
          onClick={() => setSubView('models')}
        />
        <SettingsNavRow
          icon={SlidersHorizontal}
          iconTone="slate"
          title="高级设置与运行能力"
          subtitle="上下文自动压缩、窗口上限与宿主凭据库状态"
          badge={config.autoCompactionEnabled !== false ? '压缩开启' : '已关闭'}
          onClick={() => setSubView('advanced')}
        />
      </SettingsSectionBlock>
      </div>
    </SettingsPaneLayout>
  );
}
