import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  CheckCircle2,
  ChevronDown,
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
  SettingsCollapsibleCard,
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

export type UgcSourceCategoryTestResult = { ok: boolean; message: string; mode: string };

const UGC_DISCUSSION_KINDS: readonly UgcDiscussionKind[] = [
  'party',
  'skill',
  'localization',
];

const KIND_LABEL_KEYS: Record<UgcDiscussionKind, string> = {
  party: 'ugc.settings.sourcePartyCategory',
  skill: 'ugc.settings.sourceSkillCategory',
  localization: 'ugc.settings.sourceLocalizationCategory',
};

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

function parseGitHubOwnerRepo(
  url: string,
): { owner: string; repo: string; normalizedUrl: string } | null {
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

export function UgcSettingsSection({
  embedded = false,
  initialSettingsForTest,
  initialLocConfigForTest,
  initialTokenStatusForTest,
  initialTestResultsForTest,
  defaultLocScheduleOpenForTest = false,
  defaultPatOpenForTest = false,
  defaultSourcesOpenForTest = false,
  defaultProxyOpenForTest = false,
  defaultAddSourceOpenForTest = false,
  defaultConnectivityExpandedForTest = false,
}: {
  embedded?: boolean;
  initialSettingsForTest?: UgcSettings;
  initialLocConfigForTest?: WikiLocalizationConfigDocument;
  initialTokenStatusForTest?: UgcTokenStatus;
  initialTestResultsForTest?: Record<string, UgcSourceCategoryTestResult>;
  defaultLocScheduleOpenForTest?: boolean;
  defaultPatOpenForTest?: boolean;
  defaultSourcesOpenForTest?: boolean;
  defaultProxyOpenForTest?: boolean;
  defaultAddSourceOpenForTest?: boolean;
  defaultConnectivityExpandedForTest?: boolean;
}) {
  const { t } = useTranslation('fgaa');
  const [settings, setSettings] = useState<UgcSettings>(
    () => initialSettingsForTest ?? createDefaultUgcSettings(),
  );
  const [locConfig, setLocConfig] = useState<WikiLocalizationConfigDocument>(
    () => initialLocConfigForTest ?? createDefaultWikiLocalizationConfig(),
  );
  const [locDirty, setLocDirty] = useState(false);
  const [tokenStatus, setTokenStatus] = useState<UgcTokenStatus>(
    () =>
      initialTokenStatusForTest ?? {
        configured: false,
        enabled: false,
        login: null,
        tokenHint: null,
        backend: 'unknown',
      },
  );
  const [tokenDraft, setTokenDraft] = useState('');
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [tokenBusy, setTokenBusy] = useState(false);
  const [testingSourceId, setTestingSourceId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, UgcSourceCategoryTestResult>>(
    () => initialTestResultsForTest ?? {},
  );
  const [expandedResults, setExpandedResults] = useState<Record<string, boolean>>({});
  const [showAddSourceForm, setShowAddSourceForm] = useState(defaultAddSourceOpenForTest);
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
    if (initialSettingsForTest || initialLocConfigForTest || initialTokenStatusForTest) return;
    void refresh();
  }, [initialSettingsForTest, initialLocConfigForTest, initialTokenStatusForTest]);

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

  const handleTestConnectivity = async (sourceId: string) => {
    setTestingSourceId(sourceId);
    try {
      const entries = await Promise.all(
        UGC_DISCUSSION_KINDS.map(async (categoryKind) => {
          const key = `${sourceId}:${categoryKind}`;
          try {
            const res = await ugcTestSource({ sourceId, categoryKind });
            return [key, { ok: res.ok, message: res.message, mode: res.mode }] as const;
          } catch (error) {
            return [
              key,
              {
                ok: false,
                message: error instanceof Error ? error.message : String(error),
                mode: 'error',
              },
            ] as const;
          }
        }),
      );
      setTestResults((prev) => ({
        ...prev,
        ...Object.fromEntries(entries),
      }));
    } finally {
      setTestingSourceId(null);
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
    setNewPartyCat('');
    setNewSkillCat('');
    setNewLocCat('');
    setShowAddSourceForm(false);
    setNotice(null);
  };

  const handleUpdateSourceCategory = (
    sourceId: string,
    field: 'partyCategory' | 'skillCategory' | 'localizationCategory',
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

  const enabledSourceCount = settings.sources.filter((s) => s.enabled).length;
  const patCardSubtitle = tokenStatus.configured
    ? tokenStatus.login
      ? t('ugcSettingsUi.patCardSubtitleSignedIn', { login: tokenStatus.login })
      : t('ugcSettingsUi.patCardSubtitleConfigured')
    : t('ugcSettingsUi.patCardSubtitleEmpty');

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
          <p className="text-xs text-text-secondary">{t('ugcSettingsUi.subtitle')}</p>
        </div>
      )}

      {/* 1. Primary (First Screen): Wiki Localization Auto-Update + Default Text/Voice Priority */}
      <div data-testid="ugc-primary-localization-section">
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
          <SettingsControlRow
            title={t('wikiLoc.settings.defaultTextPriority')}
            stacked
            control={
              <select
                aria-label={t('wikiLoc.settings.defaultTextPriority')}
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
            title={t('ugcSettingsUi.defaultVoiceJpPriority')}
            stacked
            control={
              <select
                aria-label={t('ugcSettingsUi.defaultVoiceJpPriority')}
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
                  {t('ugcSettingsUi.voicePriorityLocalAsrFirst')}
                </option>
              </select>
            }
          />
        </SettingsSectionBlock>
      </div>

      {/* 2. Collapsed: Localization Check Interval, Startup Delay & Wi-Fi Policy */}
      <div data-testid="ugc-loc-schedule-card">
        <SettingsCollapsibleCard
          title={t('ugcSettingsUi.locScheduleCardTitle')}
          subtitle={t('ugcSettingsUi.locScheduleCardSubtitle', {
            hours: locConfig.globalAutoUpdate.minIntervalHours,
          })}
          defaultOpen={defaultLocScheduleOpenForTest}
        >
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
                aria-label={t('wikiLoc.settings.minIntervalHours')}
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
        </SettingsCollapsibleCard>
      </div>

      {/* 3. Collapsed: Publishing Account (GitHub PAT) */}
      <div data-testid="ugc-pat-card">
        <SettingsCollapsibleCard
          title={t('ugcSettingsUi.patCardTitle')}
          subtitle={patCardSubtitle}
          defaultOpen={defaultPatOpenForTest}
        >
          <div className="space-y-1.5 p-4 text-xs">
            <p className="text-text-secondary leading-relaxed">{t('ugc.settings.tokenHint')}</p>
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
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
            <div className="inline-flex items-center gap-1 text-[11px] text-text-muted">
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
              <div className="flex w-full flex-wrap items-center gap-2">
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
        </SettingsCollapsibleCard>
      </div>

      {/* 4. Collapsed: Custom Community Sources & Unified Connectivity Test */}
      <div data-testid="ugc-sources-card">
        <SettingsCollapsibleCard
          title={t('ugcSettingsUi.sourcesCardTitle')}
          subtitle={t('ugcSettingsUi.sourcesCardSubtitle', {
            enabled: enabledSourceCount,
            total: settings.sources.length,
          })}
          defaultOpen={defaultSourcesOpenForTest}
        >
          <div className="space-y-3 p-4">
            <p className="text-xs text-text-secondary">{t('ugc.settings.sourcesHint')}</p>
            <div className="space-y-2.5">
              {settings.sources.map((src) => {
                const effectiveLocCategory =
                  src.localizationCategory || DEFAULT_OFFICIAL_UGC_SOURCE.localizationCategory;
                const displayName =
                  src.id === 'official' ? t('ugc.settings.officialSourceName') : src.displayName;
                const kindEntries = UGC_DISCUSSION_KINDS.map((kind) => ({
                  kind,
                  result: testResults[`${src.id}:${kind}`],
                })).filter((item) => Boolean(item.result));
                const okCount = kindEntries.filter((item) => item.result?.ok).length;
                const detailsExpanded =
                  expandedResults[src.id] ?? defaultConnectivityExpandedForTest;

                return (
                  <div
                    key={src.id}
                    data-testid={`ugc-source-item-${src.id}`}
                    className="space-y-2 rounded-xl border border-border bg-bg-primary/60 p-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <Globe className="h-4 w-4 shrink-0 text-accent" />
                          <span className="truncate text-sm font-medium text-text-primary">
                            {displayName}
                          </span>
                          {src.readonly && (
                            <span className="shrink-0 rounded-full bg-accent/15 px-2 py-0.5 text-[10px] font-medium text-accent">
                              {t('ugc.settings.sourceReadonly')}
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 break-all text-xs text-text-secondary">
                          {src.url} · {t('ugc.settings.sourcePartyCategory')}: {src.partyCategory} ·{' '}
                          {t('ugc.settings.sourceSkillCategory')}: {src.skillCategory} ·{' '}
                          {t('ugc.settings.sourceLocalizationCategory')}: {effectiveLocCategory}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <div className="mr-1 inline-flex items-center gap-2 text-xs text-text-secondary">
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
                          disabled={testingSourceId === src.id}
                          data-testid={`ugc-test-connectivity-${src.id}`}
                          onClick={() => void handleTestConnectivity(src.id)}
                          className={settingsSecondaryButtonClass}
                        >
                          <RefreshCw
                            className={`h-4 w-4 ${testingSourceId === src.id ? 'animate-spin' : ''}`}
                          />
                          <span>
                            {testingSourceId === src.id
                              ? t('ugcSettingsUi.testingConnectivity')
                              : t('ugcSettingsUi.testConnectivity')}
                          </span>
                        </button>
                        {!src.readonly && (
                          <button
                            type="button"
                            aria-label={t('ugc.settings.removeSource')}
                            onClick={() =>
                              setPendingRemoveSource({ id: src.id, name: displayName })
                            }
                            className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-error/30 text-error transition-colors hover:bg-error/10"
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Editable category overrides only for custom (non-readonly) sources */}
                    {!src.readonly && (
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <label className="shrink-0 text-text-secondary">
                          {t('ugc.settings.sourceLocalizationCategory')}:
                        </label>
                        <input
                          type="text"
                          value={effectiveLocCategory}
                          onChange={(e) =>
                            handleUpdateSourceCategory(
                              src.id,
                              'localizationCategory',
                              e.target.value,
                            )
                          }
                          placeholder={t('ugc.settings.localizationCategoryPlaceholder')}
                          data-testid={`ugc-source-loc-category-${src.id}`}
                          className={`${settingsInputClass} max-w-[220px] py-1 text-xs`}
                        />
                      </div>
                    )}

                    {/* Unified connectivity result summary + expandable 4-category details */}
                    {kindEntries.length > 0 && (
                      <div
                        className="space-y-1.5 rounded-xl border border-border/80 bg-bg-secondary/60 px-3 py-2"
                        data-testid={`ugc-connectivity-summary-${src.id}`}
                      >
                        <button
                          type="button"
                          aria-expanded={detailsExpanded}
                          onClick={() =>
                            setExpandedResults((prev) => ({
                              ...prev,
                              [src.id]: !detailsExpanded,
                            }))
                          }
                          className="flex w-full items-center justify-between gap-2 text-left text-xs"
                        >
                          <span
                            className={`inline-flex items-center gap-1.5 font-medium ${
                              okCount === kindEntries.length
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : 'text-amber-600 dark:text-amber-400'
                            }`}
                          >
                            {okCount === kindEntries.length ? (
                              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                            ) : (
                              <XCircle className="h-3.5 w-3.5 shrink-0" />
                            )}
                            <span>
                              {t('ugcSettingsUi.connectivitySummary', {
                                ok: okCount,
                                total: kindEntries.length,
                              })}
                            </span>
                          </span>
                          <span className="inline-flex items-center gap-1 text-[11px] text-text-secondary">
                            <span>{t('ugcSettingsUi.connectivityDetailsToggle')}</span>
                            <ChevronDown
                              className={`h-3.5 w-3.5 transition-transform ${
                                detailsExpanded ? 'rotate-180' : ''
                              }`}
                            />
                          </span>
                        </button>
                        {detailsExpanded && (
                          <div
                            className="flex flex-wrap gap-3 border-t border-border/60 pt-1.5 text-[11px]"
                            data-testid={`ugc-connectivity-details-${src.id}`}
                          >
                            {kindEntries.map(({ kind, result }) => (
                              <span
                                key={kind}
                                className={`inline-flex items-center gap-1 ${
                                  result!.ok
                                    ? 'text-emerald-600 dark:text-emerald-400'
                                    : 'text-error'
                                }`}
                              >
                                {result!.ok ? (
                                  <CheckCircle2 className="h-3 w-3 shrink-0" />
                                ) : (
                                  <XCircle className="h-3 w-3 shrink-0" />
                                )}
                                <span>
                                  [{t(KIND_LABEL_KEYS[kind])}] {result!.message} ({result!.mode})
                                </span>
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {/* On-demand custom GitHub Discussions source form */}
            {!showAddSourceForm ? (
              <div>
                <button
                  type="button"
                  data-testid="ugc-toggle-add-source-btn"
                  onClick={() => setShowAddSourceForm(true)}
                  className={settingsSecondaryButtonClass}
                >
                  <Plus className="h-4 w-4" />
                  <span>{t('ugc.settings.addSource')}</span>
                </button>
              </div>
            ) : (
              <div
                className="space-y-2 rounded-xl border border-dashed border-border p-3"
                data-testid="ugc-add-source-form"
              >
                <div className="text-xs font-medium text-text-primary">
                  {t('ugc.settings.addSource')}
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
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
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={!newRepoUrl.trim()}
                    onClick={handleAddSource}
                    className={settingsPrimaryButtonClass}
                  >
                    <Plus className="h-4 w-4" />
                    <span>{t('ugc.settings.addSource')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowAddSourceForm(false)}
                    className={settingsSecondaryButtonClass}
                  >
                    {t('translation:common.cancel')}
                  </button>
                </div>
              </div>
            )}
          </div>
        </SettingsCollapsibleCard>
      </div>

      {/* 5. Collapsed: Community Request Proxy Override */}
      <div data-testid="ugc-proxy-card">
        <SettingsCollapsibleCard
          title={t('ugc.settings.proxySection')}
          subtitle={`${t('ugc.settings.effectiveProxyLabel')}：${
            settings.effectiveProxy || t('ugc.settings.effectiveProxyDirect')
          }`}
          defaultOpen={defaultProxyOpenForTest}
        >
          <SettingsControlRow
            title={t('ugc.settings.proxyOverrideLabel')}
            subtitle={`${t('ugc.settings.effectiveProxyLabel')}：${
              settings.effectiveProxy || t('ugc.settings.effectiveProxyDirect')
            }`}
            stacked
            control={
              <input
                type="text"
                aria-label={t('ugc.settings.proxyOverrideLabel')}
                value={settings.proxyOverride ?? ''}
                onChange={(e) => {
                  const val = e.target.value.trim();
                  setSettings((prev) => ({ ...prev, proxyOverride: val || null }));
                  setDirty(true);
                }}
                placeholder={t('ugcSettingsUi.proxyOverridePlaceholder')}
                className={`${settingsInputClass} w-full`}
              />
            }
          />
        </SettingsCollapsibleCard>
      </div>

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
