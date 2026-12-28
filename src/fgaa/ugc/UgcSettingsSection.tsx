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
import { ConfirmDialog } from '@/components/ConfirmDialog';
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
  settingsSelectClass,
} from '@/components/settings/SettingsPrimitives';
import {
  DEFAULT_OFFICIAL_UGC_SOURCE,
  createDefaultUgcSettings,
  ugcClearToken,
  ugcGetSettings,
  ugcSaveSettings,
  ugcSaveToken,
  ugcTestSource,
  ugcTokenStatus,
} from './ugcBridge';
import type { UgcDiscussionKind, UgcSettings, UgcSourceConfig, UgcTokenStatus } from './types';
import {
  createDefaultWikiLocalizationConfig,
  getWikiLocConfig,
  saveWikiLocConfig,
} from '../chaldea/localization/wikiLocBridge';
import type { WikiLocalizationConfigDocument } from '../chaldea/localization/types';

function formatTokenBackendLabel(
  backend: string,
  t: (key: string) => string,
): string {
  switch (backend) {
    case 'android_private_host_vault':
      return t('ugc.settings.backend.androidVault');
    case 'windows_credential_manager':
    case 'windows_dpapi':
      return t('ugc.settings.backend.windowsCred');
    case 'macos_keychain':
      return t('ugc.settings.backend.macosKeychain');
    case 'linux_secret_service':
      return t('ugc.settings.backend.linuxSecret');
    case 'none':
    case '':
      return t('ugc.settings.backend.localVault');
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
  const [locConfig, setLocConfig] = useState<WikiLocalizationConfigDocument>(() =>
    createDefaultWikiLocalizationConfig(),
  );
  const [locDirty, setLocDirty] = useState(false);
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
  const [confirmClearToken, setConfirmClearToken] = useState(false);
  const [pendingRemoveSource, setPendingRemoveSource] = useState<{
    id: string;
    name: string;
  } | null>(null);

  // Add source form state
  const [newName, setNewName] = useState('');
  const [newRepoUrl, setNewRepoUrl] = useState('');
  const [newPartyCat, setNewPartyCat] = useState('');
  const [newSkillCat, setNewSkillCat] = useState('');
  const [newLocCat, setNewLocCat] = useState('');
  const [newNavCat, setNewNavCat] = useState('');

  const refresh = async () => {
    try {
      const [loadedSettings, loadedToken, loadedLoc] = await Promise.all([
        ugcGetSettings(),
        ugcTokenStatus(),
        getWikiLocConfig().catch(() => createDefaultWikiLocalizationConfig()),
      ]);
      setSettings(loadedSettings);
      setTokenStatus(loadedToken);
      setLocConfig(loadedLoc);
      setDirty(false);
      setLocDirty(false);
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
      const [saved, savedLoc] = await Promise.all([
        ugcSaveSettings(target),
        locDirty ? saveWikiLocConfig(locConfig) : Promise.resolve(locConfig),
      ]);
      setSettings(saved);
      setLocConfig(savedLoc);
      setDirty(false);
      setLocDirty(false);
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
        text: t('ugc.settings.invalidRepoUrl'),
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
      partyCategory: newPartyCat.trim() || DEFAULT_OFFICIAL_UGC_SOURCE.partyCategory,
      skillCategory: newSkillCat.trim() || DEFAULT_OFFICIAL_UGC_SOURCE.skillCategory,
      localizationCategory: newLocCat.trim() || DEFAULT_OFFICIAL_UGC_SOURCE.localizationCategory,
      navigationCategory: newNavCat.trim() || DEFAULT_OFFICIAL_UGC_SOURCE.navigationCategory,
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

  const handleUpdateSourceCategory = (
    sourceId: string,
    field: 'partyCategory' | 'skillCategory' | 'localizationCategory' | 'navigationCategory',
    value: string,
  ) => {
    setSettings((prev) => ({
      ...prev,
      sources: prev.sources.map((s) => (s.id === sourceId ? { ...s, [field]: value } : s)),
    }));
    setDirty(true);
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
          dirty={dirty || locDirty}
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

      {/* 1. GitHub PAT section */}
      <SettingsSectionBlock
        title={t('ugc.settings.tokenSection')}
        description={t('ugc.settings.tokenHint')}
      >
        <div className="space-y-1.5 p-4 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-medium text-text-primary">
              <KeyRound className="h-4 w-4 shrink-0 text-accent" />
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
            <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
            <span>
              {t('ugc.settings.tokenBackend')}: {formatTokenBackendLabel(tokenStatus.backend, t)}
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
                className={`${settingsInputClass} min-w-[160px] flex-1`}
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
                  onClick={() => setConfirmClearToken(true)}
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
        <div className="space-y-3 p-4">
          <div className="space-y-2.5">
            {settings.sources.map((src) => {
              const partyKey = `${src.id}:party`;
              const skillKey = `${src.id}:skill`;
              const locKey = `${src.id}:localization`;
              const navKey = `${src.id}:navigation`;
              const partyTest = testResults[partyKey];
              const skillTest = testResults[skillKey];
              const locTest = testResults[locKey];
              const navTest = testResults[navKey];
              const effectiveLocCategory =
                src.localizationCategory || DEFAULT_OFFICIAL_UGC_SOURCE.localizationCategory;
              const effectiveNavCategory =
                src.navigationCategory || DEFAULT_OFFICIAL_UGC_SOURCE.navigationCategory;
              const displayName =
                src.id === 'official' ? t('ugc.settings.officialSourceName') : src.displayName;
              return (
                <div
                  key={src.id}
                  className="rounded-xl border border-border bg-bg-primary/60 p-3 space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <Globe className="h-4 w-4 shrink-0 text-accent" />
                        <span className="font-medium text-sm text-text-primary truncate">
                          {displayName}
                        </span>
                        {src.readonly && (
                          <span className="shrink-0 rounded-full bg-accent/15 px-2 py-0.5 text-[10px] font-medium text-accent">
                            {t('ugc.settings.sourceReadonly')}
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 text-xs text-text-secondary break-all">
                        {src.url} · {t('ugc.settings.sourcePartyCategory')}: {src.partyCategory} ·{' '}
                        {t('ugc.settings.sourceSkillCategory')}: {src.skillCategory} ·{' '}
                        {t('ugc.settings.sourceLocalizationCategory')}: {effectiveLocCategory} ·{' '}
                        {t('ugc.settings.sourceNavigationCategory')}: {effectiveNavCategory}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <div className="inline-flex items-center gap-2 text-xs text-text-secondary mr-1">
                        <SwitchButton
                          aria-label={displayName}
                          value={src.enabled}
                          onChange={(checked) => handleToggleSource(src.id, checked)}
                        />
                        <span>
                          {src.enabled ? t('preferences.enabled') : t('preferences.disabled')}
                        </span>
                      </div>
                      <button
                        type="button"
                        disabled={testingKey === partyKey}
                        onClick={() => void handleTestSource(src.id, 'party')}
                        className={settingsSecondaryButtonClass}
                      >
                        {testingKey === partyKey && <RefreshCw className="h-4 w-4 animate-spin" />}
                        <span>{t('ugc.settings.testParty')}</span>
                      </button>
                      <button
                        type="button"
                        disabled={testingKey === skillKey}
                        onClick={() => void handleTestSource(src.id, 'skill')}
                        className={settingsSecondaryButtonClass}
                      >
                        {testingKey === skillKey && <RefreshCw className="h-4 w-4 animate-spin" />}
                        <span>{t('ugc.settings.testSkill')}</span>
                      </button>
                      <button
                        type="button"
                        disabled={testingKey === locKey}
                        onClick={() => void handleTestSource(src.id, 'localization')}
                        className={settingsSecondaryButtonClass}
                      >
                        {testingKey === locKey && <RefreshCw className="h-4 w-4 animate-spin" />}
                        <span>{t('ugc.settings.testLocalization')}</span>
                      </button>
                      <button
                        type="button"
                        disabled={testingKey === navKey}
                        onClick={() => void handleTestSource(src.id, 'navigation')}
                        className={settingsSecondaryButtonClass}
                      >
                        {testingKey === navKey && <RefreshCw className="h-4 w-4 animate-spin" />}
                        <span>{t('ugc.settings.testNavigation')}</span>
                      </button>
                      {!src.readonly && (
                        <button
                          type="button"
                          aria-label={t('ugc.settings.removeSource')}
                          onClick={() => setPendingRemoveSource({ id: src.id, name: displayName })}
                          className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-error/30 text-error hover:bg-error/10 transition-colors"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <label className="text-text-secondary shrink-0">
                      {t('ugc.settings.sourceLocalizationCategory')}:
                    </label>
                    <input
                      type="text"
                      disabled={src.readonly}
                      value={effectiveLocCategory}
                      onChange={(e) =>
                        handleUpdateSourceCategory(src.id, 'localizationCategory', e.target.value)
                      }
                      placeholder={t('ugc.settings.localizationCategoryPlaceholder')}
                      data-testid={`ugc-source-loc-category-${src.id}`}
                      className={`${settingsInputClass} max-w-[220px] py-1 text-xs`}
                    />
                    <label className="text-text-secondary shrink-0">
                      {t('ugc.settings.sourceNavigationCategory')}:
                    </label>
                    <input
                      type="text"
                      disabled={src.readonly}
                      value={effectiveNavCategory}
                      onChange={(e) =>
                        handleUpdateSourceCategory(src.id, 'navigationCategory', e.target.value)
                      }
                      placeholder={t('ugc.settings.navigationCategoryPlaceholder')}
                      data-testid={`ugc-source-nav-category-${src.id}`}
                      className={`${settingsInputClass} max-w-[220px] py-1 text-xs`}
                    />
                  </div>
                  {(partyTest || skillTest || locTest || navTest) && (
                    <div className="flex flex-wrap gap-3 text-[11px]">
                      {partyTest && (
                        <span
                          className={`inline-flex items-center gap-1 ${
                            partyTest.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-error'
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
                            skillTest.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-error'
                          }`}
                        >
                          {skillTest.ok ? <CheckCircle2 size={12} /> : <XCircle size={12} />}
                          <span>
                            [{t('ugc.settings.sourceSkillCategory')}] {skillTest.message} (
                            {skillTest.mode})
                          </span>
                        </span>
                      )}
                      {locTest && (
                        <span
                          className={`inline-flex items-center gap-1 ${
                            locTest.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-error'
                          }`}
                        >
                          {locTest.ok ? <CheckCircle2 size={12} /> : <XCircle size={12} />}
                          <span>
                            [{t('ugc.settings.sourceLocalizationCategory')}] {locTest.message} (
                            {locTest.mode})
                          </span>
                        </span>
                      )}
                      {navTest && (
                        <span
                          className={`inline-flex items-center gap-1 ${
                            navTest.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-error'
                          }`}
                        >
                          {navTest.ok ? <CheckCircle2 size={12} /> : <XCircle size={12} />}
                          <span>
                            [{t('ugc.settings.sourceNavigationCategory')}] {navTest.message} (
                            {navTest.mode})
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
          <div className="rounded-xl border border-dashed border-border p-3 space-y-2">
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
                placeholder={t('ugc.settings.partyCategoryPlaceholder')}
                className={settingsInputClass}
              />
              <input
                type="text"
                value={newSkillCat}
                onChange={(e) => setNewSkillCat(e.target.value)}
                placeholder={t('ugc.settings.skillCategoryPlaceholder')}
                className={settingsInputClass}
              />
              <input
                type="text"
                value={newLocCat}
                onChange={(e) => setNewLocCat(e.target.value)}
                placeholder={t('ugc.settings.localizationCategoryPlaceholder')}
                className={settingsInputClass}
              />
              <input
                type="text"
                value={newNavCat}
                onChange={(e) => setNewNavCat(e.target.value)}
                placeholder={t('ugc.settings.navigationCategoryPlaceholder')}
                className={settingsInputClass}
              />
            </div>
            <button
              type="button"
              disabled={!newRepoUrl.trim()}
              onClick={handleAddSource}
              className={settingsSecondaryButtonClass}
            >
              <Plus className="h-4 w-4" />
              <span>{t('ugc.settings.addSource')}</span>
            </button>
          </div>
        </div>
      </SettingsSectionBlock>

      {/* 4. Wiki Localization Auto-Update & Default Priority (§8 #1) */}
      <SettingsSectionBlock
        title={t('wikiLoc.settings.sectionTitle')}
        description={t('wikiLoc.settings.sectionDesc')}
      >
        <SettingsSwitchRow
          title={t('wikiLoc.settings.globalEnabled')}
          checked={locConfig.globalAutoUpdate.enabled}
          onChange={(checked) => {
            setLocConfig((prev) => ({
              ...prev,
              globalAutoUpdate: { ...prev.globalAutoUpdate, enabled: checked },
            }));
            setLocDirty(true);
          }}
        />
        <SettingsSwitchRow
          title={t('wikiLoc.settings.checkOnStartup')}
          checked={locConfig.globalAutoUpdate.checkOnStartup}
          onChange={(checked) => {
            setLocConfig((prev) => ({
              ...prev,
              globalAutoUpdate: { ...prev.globalAutoUpdate, checkOnStartup: checked },
            }));
            setLocDirty(true);
          }}
        />
        <SettingsSwitchRow
          title={t('wikiLoc.settings.checkAfterChaldeaSync')}
          checked={locConfig.globalAutoUpdate.checkAfterChaldeaSync}
          onChange={(checked) => {
            setLocConfig((prev) => ({
              ...prev,
              globalAutoUpdate: { ...prev.globalAutoUpdate, checkAfterChaldeaSync: checked },
            }));
            setLocDirty(true);
          }}
        />
        <SettingsControlRow
          title={t('wikiLoc.settings.minIntervalHours')}
          control={
            <input
              type="number"
              min={1}
              max={168}
              value={locConfig.globalAutoUpdate.minIntervalHours}
              onChange={(e) => {
                const parsed = Math.max(1, Math.min(168, Number(e.target.value) || 6));
                setLocConfig((prev) => ({
                  ...prev,
                  globalAutoUpdate: { ...prev.globalAutoUpdate, minIntervalHours: parsed },
                }));
                setLocDirty(true);
              }}
              className={`${settingsInputClass} !w-24 text-right`}
            />
          }
        />
        <SettingsSwitchRow
          title={t('wikiLoc.settings.androidWifiOnly')}
          checked={locConfig.globalAutoUpdate.androidWifiOnly}
          onChange={(checked) => {
            setLocConfig((prev) => ({
              ...prev,
              globalAutoUpdate: { ...prev.globalAutoUpdate, androidWifiOnly: checked },
            }));
            setLocDirty(true);
          }}
        />
        <SettingsControlRow
          title={t('wikiLoc.settings.defaultTextPriority')}
          stacked
          control={
            <select
              value={locConfig.displayPreference.defaultTextPriority}
              onChange={(e) => {
                const val = e.target.value as 'community_first' | 'local_ai_first';
                setLocConfig((prev) => ({
                  ...prev,
                  displayPreference: { ...prev.displayPreference, defaultTextPriority: val },
                }));
                setLocDirty(true);
              }}
              className={`${settingsSelectClass} w-full`}
            >
              <option value="community_first">
                {t('wikiLoc.settings.textPriority.community_first')}
              </option>
              <option value="local_ai_first">
                {t('wikiLoc.settings.textPriority.local_ai_first')}
              </option>
            </select>
          }
        />
        <SettingsControlRow
          title={t('wikiLoc.settings.defaultVoiceJpPriority')}
          stacked
          control={
            <select
              value={locConfig.displayPreference.defaultVoiceJpPriority}
              onChange={(e) => {
                const val = e.target.value as 'community_proofread_first' | 'local_asr_first';
                setLocConfig((prev) => ({
                  ...prev,
                  displayPreference: { ...prev.displayPreference, defaultVoiceJpPriority: val },
                }));
                setLocDirty(true);
              }}
              className={`${settingsSelectClass} w-full`}
            >
              <option value="community_proofread_first">
                {t('wikiLoc.settings.voicePriority.community_proofread_first')}
              </option>
              <option value="local_asr_first">
                {t('wikiLoc.settings.voicePriority.local_asr_first')}
              </option>
            </select>
          }
        />
      </SettingsSectionBlock>

      <ConfirmDialog
        open={confirmClearToken}
        title={t('ugc.settings.clearTokenConfirmTitle')}
        message={t('ugc.settings.clearTokenConfirmDesc')}
        confirmText={t('ugc.settings.clearToken')}
        cancelText={t('translation:common.cancel')}
        destructive
        onCancel={() => setConfirmClearToken(false)}
        onConfirm={() => {
          setConfirmClearToken(false);
          void handleClearToken();
        }}
      />

      <ConfirmDialog
        open={pendingRemoveSource !== null}
        title={t('ugc.settings.removeSourceConfirmTitle')}
        message={
          pendingRemoveSource
            ? t('ugc.settings.removeSourceConfirmDesc', { name: pendingRemoveSource.name })
            : undefined
        }
        confirmText={t('ugc.settings.removeSource')}
        cancelText={t('translation:common.cancel')}
        destructive
        onCancel={() => setPendingRemoveSource(null)}
        onConfirm={() => {
          if (pendingRemoveSource) handleRemoveSource(pendingRemoveSource.id);
          setPendingRemoveSource(null);
        }}
      />
    </SettingsPaneLayout>
  );
}
