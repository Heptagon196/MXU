import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  CheckCircle2,
  Globe,
  KeyRound,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  XCircle,
} from 'lucide-react';
import { SwitchButton } from '@/components/FormControls';
import {
  SettingsControlRow,
  SettingsPaneLayout,
  SettingsSectionBlock,
  SettingsStickySaveBar,
  SettingsSwitchRow,
  settingsInputClass,
  settingsPrimaryButtonClass,
  settingsSecondaryButtonClass,
} from '@/components/settings/SettingsPrimitives';
import {
  createDefaultUgcSettings,
  ugcClearToken,
  ugcGetSettings,
  ugcSaveSettings,
  ugcSaveToken,
  ugcTestSource,
  ugcTokenStatus,
} from './ugcBridge';
import type { UgcDiscussionKind, UgcSettings, UgcSourceConfig, UgcTokenStatus } from './types';

function formatTokenBackendLabel(backend: string): string {
  switch (backend) {
    case 'android_private_host_vault':
      return 'Android 本地安全保管库';
    case 'windows_credential_manager':
    case 'windows_dpapi':
      return 'Windows 凭据安全存储';
    case 'macos_keychain':
      return 'macOS 钥匙串';
    case 'linux_secret_service':
      return '系统密钥环';
    case 'none':
    case '':
      return '本地安全存储';
    default:
      return backend;
  }
}

function parseGitHubOwnerRepo(url: string): { owner: string; repo: string; normalizedUrl: string } | null {
  const trimmed = url.trim().replace(/\.git$/i, '').replace(/\/+$/, '');
  const match = /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)(?:\/.*)?$/i.exec(
    trimmed,
  );
  if (!match) return null;
  return {
    owner: match[1],
    repo: match[2],
    normalizedUrl: `https://github.com/${match[1]}/${match[2]}`,
  };
}

export function UgcSettingsSection({ embedded = false }: { embedded?: boolean }) {
  const { t } = useTranslation('fgaa');
  const [settings, setSettings] = useState<UgcSettings>(() => createDefaultUgcSettings());
  const [tokenStatus, setTokenStatus] = useState<UgcTokenStatus>({
    configured: false,
    enabled: false,
    login: null,
    tokenHint: null,
    backend: 'unknown',
  });
  const [tokenDraft, setTokenDraft] = useState('');
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [tokenBusy, setTokenBusy] = useState(false);
  const [testingKey, setTestingKey] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<
    Record<string, { ok: boolean; message: string; mode: string }>
  >({});
  const [notice, setNotice] = useState<{ text: string; isError: boolean } | null>(null);

  // Add source form state
  const [newName, setNewName] = useState('');
  const [newRepoUrl, setNewRepoUrl] = useState('');
  const [newPartyCat, setNewPartyCat] = useState('配队');
  const [newSkillCat, setNewSkillCat] = useState('AI 技能');

  const refresh = async () => {
    try {
      const [loadedSettings, loadedToken] = await Promise.all([
        ugcGetSettings(),
        ugcTokenStatus(),
      ]);
      setSettings(loadedSettings);
      setTokenStatus(loadedToken);
      setDirty(false);
    } catch (error) {
      setNotice({
        text: error instanceof Error ? error.message : String(error),
        isError: true,
      });
    }
  };

  useEffect(() => {
    void refresh();
  }, []);

  const handleSaveSettings = async (override?: UgcSettings) => {
    const target = override ?? settings;
    setBusy(true);
    setNotice(null);
    try {
      const saved = await ugcSaveSettings(target);
      setSettings(saved);
      setDirty(false);
      setNotice({ text: t('ugc.settings.saved'), isError: false });
      const status = await ugcTokenStatus().catch(() => null);
      if (status) setTokenStatus(status);
    } catch (error) {
      setNotice({
        text: error instanceof Error ? error.message : String(error),
        isError: true,
      });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveToken = async () => {
    const raw = tokenDraft.trim();
    if (!raw || tokenBusy) return;
    setTokenBusy(true);
    setNotice(null);
    try {
      const status = await ugcSaveToken(raw);
      // Immediately clear plaintext input after handing off to host vault
      setTokenDraft('');
      setTokenStatus(status);
      setNotice({ text: t('ugc.settings.tokenSaved'), isError: false });
    } catch (error) {
      setNotice({
        text: error instanceof Error ? error.message : String(error),
        isError: true,
      });
    } finally {
      setTokenBusy(false);
    }
  };

  const handleClearToken = async () => {
    if (tokenBusy) return;
    setTokenBusy(true);
    setNotice(null);
    try {
      const status = await ugcClearToken();
      setTokenDraft('');
      setTokenStatus(status);
      setNotice({ text: t('ugc.settings.tokenCleared'), isError: false });
    } catch (error) {
      setNotice({
        text: error instanceof Error ? error.message : String(error),
        isError: true,
      });
    } finally {
      setTokenBusy(false);
    }
  };

  const handleTestSource = async (sourceId: string, categoryKind: UgcDiscussionKind) => {
    const key = `${sourceId}:${categoryKind}`;
    setTestingKey(key);
    try {
      const res = await ugcTestSource({ sourceId, categoryKind });
      setTestResults((prev) => ({
        ...prev,
        [key]: { ok: res.ok, message: res.message, mode: res.mode },
      }));
    } catch (error) {
      setTestResults((prev) => ({
        ...prev,
        [key]: {
          ok: false,
          message: error instanceof Error ? error.message : String(error),
          mode: 'error',
        },
      }));
    } finally {
      setTestingKey(null);
    }
  };

  const handleAddSource = () => {
    const parsed = parseGitHubOwnerRepo(newRepoUrl);
    if (!parsed) {
      setNotice({
        text: '请输入有效的 https://github.com/owner/repo 仓库地址',
        isError: true,
      });
      return;
    }
    const id = `custom_${parsed.owner.toLowerCase()}_${parsed.repo.toLowerCase()}_${Date.now().toString(36)}`;
    const nextSource: UgcSourceConfig = {
      id,
      displayName: newName.trim() || `${parsed.owner}/${parsed.repo}`,
      url: parsed.normalizedUrl,
      owner: parsed.owner,
      repo: parsed.repo,
      partyCategory: newPartyCat.trim() || '配队',
      skillCategory: newSkillCat.trim() || 'AI 技能',
      enabled: true,
      readonly: false,
    };
    const next: UgcSettings = {
      ...settings,
      sources: [...settings.sources, nextSource],
    };
    setSettings(next);
    setDirty(true);
    setNewName('');
    setNewRepoUrl('');
    setNotice(null);
  };

  const handleToggleSource = (sourceId: string, enabled: boolean) => {
    setSettings((prev) => ({
      ...prev,
      sources: prev.sources.map((s) => (s.id === sourceId ? { ...s, enabled } : s)),
    }));
    setDirty(true);
  };

  const handleRemoveSource = (sourceId: string) => {
    setSettings((prev) => ({
      ...prev,
      sources: prev.sources.filter((s) => s.readonly || s.id !== sourceId),
    }));
    setDirty(true);
  };

  return (
    <SettingsPaneLayout
      footer={
        <SettingsStickySaveBar
          dirty={dirty}
          saving={busy}
          isError={Boolean(notice?.isError)}
          statusText={notice?.text}
          saveLabel={t('ugc.settings.saveSettings')}
          onSave={() => void handleSaveSettings()}
        />
      }
    >
      {!embedded && (
        <div className="space-y-0.5">
          <h2 className="text-base font-semibold text-text-primary">{t('ugc.settings.title')}</h2>
          <p className="text-xs text-text-secondary">{t('ugc.settings.subtitle')}</p>
        </div>
      )}
      {notice && (
        <div
          role={notice.isError ? 'alert' : 'status'}
          className={`rounded-xl border px-3.5 py-2.5 text-xs ${
            notice.isError
              ? 'border-rose-500/40 bg-rose-500/10 text-rose-600 dark:text-rose-300'
              : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
          }`}
        >
          {notice.text}
        </div>
      )}

      {/* 1. GitHub PAT section */}
      <SettingsSectionBlock
        title={t('ugc.settings.tokenSection')}
        description={t('ugc.settings.tokenHint')}
      >
        <div className="rounded-xl border border-border bg-bg-primary/60 p-3 text-xs space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-medium text-text-primary">
              <KeyRound size={14} className="text-accent" />
              <span>
                {tokenStatus.configured
                  ? t('ugc.settings.tokenStatusConfigured')
                  : t('ugc.settings.tokenStatusEmpty')}
              </span>
            </span>
            {tokenStatus.tokenHint && (
              <span className="rounded bg-bg-tertiary px-2 py-0.5 font-mono text-[11px] text-text-secondary">
                {tokenStatus.tokenHint}
              </span>
            )}
          </div>
          {tokenStatus.login && (
            <div className="text-text-secondary">
              {t('ugc.settings.tokenAccount')}：
              <span className="font-medium text-text-primary">@{tokenStatus.login}</span>
            </div>
          )}
          <div className="text-[11px] text-text-muted inline-flex items-center gap-1">
            <ShieldCheck size={12} className="shrink-0" />
            <span>
              {t('ugc.settings.tokenBackend')}：{formatTokenBackendLabel(tokenStatus.backend)}
            </span>
          </div>
        </div>

        <SettingsSwitchRow
          title={t('ugc.settings.useToken')}
          checked={settings.useToken}
          onChange={(checked) => {
            setSettings((prev) => ({ ...prev, useToken: checked }));
            setDirty(true);
          }}
        />

        <SettingsControlRow
          title={t('ugc.settings.tokenInputLabel')}
          stacked
          control={
            <div className="flex flex-wrap items-center gap-2 w-full">
              <input
                type="password"
                autoComplete="off"
                value={tokenDraft}
                onChange={(e) => setTokenDraft(e.target.value)}
                placeholder={t('ugc.settings.tokenInputPlaceholder')}
                className={`${settingsInputClass} min-w-[220px] flex-1`}
              />
              <button
                type="button"
                disabled={tokenBusy || !tokenDraft.trim()}
                onClick={() => void handleSaveToken()}
                className={settingsPrimaryButtonClass}
              >
                {t('ugc.settings.saveToken')}
              </button>
              {tokenStatus.configured && (
                <button
                  type="button"
                  disabled={tokenBusy}
                  onClick={() => void handleClearToken()}
                  className={settingsSecondaryButtonClass}
                >
                  {t('ugc.settings.clearToken')}
                </button>
              )}
            </div>
          }
        />
      </SettingsSectionBlock>

      {/* 2. Network & Proxy section */}
      <SettingsSectionBlock title={t('ugc.settings.proxySection')}>
        <SettingsControlRow
          title={t('ugc.settings.proxyOverrideLabel')}
          subtitle={`${t('ugc.settings.effectiveProxyLabel')}：${
            settings.effectiveProxy || t('ugc.settings.effectiveProxyDirect')
          }`}
          stacked
          control={
            <input
              type="text"
              value={settings.proxyOverride ?? ''}
              onChange={(e) => {
                const val = e.target.value.trim();
                setSettings((prev) => ({ ...prev, proxyOverride: val || null }));
                setDirty(true);
              }}
              placeholder={t('ugc.settings.proxyOverridePlaceholder')}
              className={`${settingsInputClass} w-full`}
            />
          }
        />
      </SettingsSectionBlock>

      {/* 3. Community Sources section */}
      <SettingsSectionBlock
        title={t('ugc.settings.sourcesSection')}
        description={t('ugc.settings.sourcesHint')}
      >
        <div className="space-y-2.5">
          {settings.sources.map((src) => {
            const partyKey = `${src.id}:party`;
            const skillKey = `${src.id}:skill`;
            const partyTest = testResults[partyKey];
            const skillTest = testResults[skillKey];
            return (
              <div
                key={src.id}
                className="rounded-xl border border-border bg-bg-primary/60 p-3 space-y-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <Globe size={14} className="text-accent shrink-0" />
                      <span className="font-medium text-sm text-text-primary truncate">
                        {src.displayName}
                      </span>
                      {src.readonly && (
                        <span className="rounded-full bg-accent/15 px-2 py-0.5 text-[10px] font-medium text-accent">
                          {t('ugc.settings.sourceReadonly')}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 text-xs text-text-secondary break-all">
                      {src.url} · {t('ugc.settings.sourcePartyCategory')}: {src.partyCategory} ·{' '}
                      {t('ugc.settings.sourceSkillCategory')}: {src.skillCategory}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="inline-flex items-center gap-2 text-xs text-text-secondary mr-1">
                      <SwitchButton
                        value={src.enabled}
                        onChange={(checked) => handleToggleSource(src.id, checked)}
                      />
                      <span>{src.enabled ? t('preferences.enabled') : t('preferences.disabled')}</span>
                    </div>
                    <button
                      type="button"
                      disabled={testingKey === partyKey}
                      onClick={() => void handleTestSource(src.id, 'party')}
                      className={settingsSecondaryButtonClass}
                    >
                      {testingKey === partyKey && <RefreshCw size={12} className="animate-spin" />}
                      <span>{t('ugc.settings.testParty')}</span>
                    </button>
                    <button
                      type="button"
                      disabled={testingKey === skillKey}
                      onClick={() => void handleTestSource(src.id, 'skill')}
                      className={settingsSecondaryButtonClass}
                    >
                      {testingKey === skillKey && <RefreshCw size={12} className="animate-spin" />}
                      <span>{t('ugc.settings.testSkill')}</span>
                    </button>
                    {!src.readonly && (
                      <button
                        type="button"
                        aria-label={t('ugc.settings.removeSource')}
                        onClick={() => handleRemoveSource(src.id)}
                        className="inline-flex items-center gap-1 rounded-lg border border-rose-500/30 px-2 py-1 text-xs text-rose-500 hover:bg-rose-500/10"
                      >
                        <Trash2 size={12} />
                      </button>
                    )}
                  </div>
                </div>
                {(partyTest || skillTest) && (
                  <div className="flex flex-wrap gap-3 text-[11px]">
                    {partyTest && (
                      <span
                        className={`inline-flex items-center gap-1 ${
                          partyTest.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-500'
                        }`}
                      >
                        {partyTest.ok ? <CheckCircle2 size={12} /> : <XCircle size={12} />}
                        <span>
                          [{t('ugc.settings.sourcePartyCategory')}] {partyTest.message} (
                          {partyTest.mode})
                        </span>
                      </span>
                    )}
                    {skillTest && (
                      <span
                        className={`inline-flex items-center gap-1 ${
                          skillTest.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-500'
                        }`}
                      >
                        {skillTest.ok ? <CheckCircle2 size={12} /> : <XCircle size={12} />}
                        <span>
                          [{t('ugc.settings.sourceSkillCategory')}] {skillTest.message} (
                          {skillTest.mode})
                        </span>
                      </span>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Add new custom GitHub Discussions source */}
        <div className="mt-3 rounded-xl border border-dashed border-border p-3 space-y-2">
          <div className="text-xs font-medium text-text-primary">{t('ugc.settings.addSource')}</div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <input
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder={t('ugc.settings.sourceName')}
              className={settingsInputClass}
            />
            <input
              type="text"
              value={newRepoUrl}
              onChange={(e) => setNewRepoUrl(e.target.value)}
              placeholder="https://github.com/owner/repo"
              className={settingsInputClass}
            />
            <input
              type="text"
              value={newPartyCat}
              onChange={(e) => setNewPartyCat(e.target.value)}
              placeholder={t('ugc.settings.sourcePartyCategory')}
              className={settingsInputClass}
            />
            <input
              type="text"
              value={newSkillCat}
              onChange={(e) => setNewSkillCat(e.target.value)}
              placeholder={t('ugc.settings.sourceSkillCategory')}
              className={settingsInputClass}
            />
          </div>
          <button
            type="button"
            disabled={!newRepoUrl.trim()}
            onClick={handleAddSource}
            className={settingsSecondaryButtonClass}
          >
            <Plus size={13} />
            <span>{t('ugc.settings.addSource')}</span>
          </button>
        </div>
      </SettingsSectionBlock>
    </SettingsPaneLayout>
  );
}
