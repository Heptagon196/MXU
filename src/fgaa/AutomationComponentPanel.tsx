import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FolderInput,
  FolderOpen,
  Globe,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import {
  SettingsCollapsibleCard,
  SettingsSectionBlock,
  settingsInputClass,
  settingsPrimaryButtonClass,
  settingsSecondaryButtonClass,
} from '@/components/settings/SettingsPrimitives';
import { isTauri } from '@/utils/paths';
import {
  DEFAULT_ACCELERATOR_CONFIG,
  formatBytesMiB,
  formatSpeed,
  useAutomationComponentStore,
  validateCustomProxyUrl,
  type AcceleratorMode,
  type AutomationComponentStatus,
  type GitHubAcceleratorConfig,
  type ProxyProvider,
} from './automationComponent';

function statusBadgeMeta(
  state: string,
  t: (key: string) => string,
): { label: string; className: string } {
  switch (state) {
    case 'ready':
      return {
        label: t('automationComponent.status.ready'),
        className: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400',
      };
    case 'installed':
      return {
        label: t('automationComponent.status.installed'),
        className: 'bg-sky-500/15 text-sky-600 dark:text-sky-400',
      };
    case 'downloading':
      return {
        label: t('automationComponent.status.downloading'),
        className: 'bg-accent/15 text-accent',
      };
    case 'verifying':
    case 'loading':
      return {
        label: t('automationComponent.status.verifying'),
        className: 'bg-accent/15 text-accent',
      };
    case 'needs_repair':
      return {
        label: t('automationComponent.status.needsRepair'),
        className: 'bg-amber-500/15 text-amber-600 dark:text-amber-400',
      };
    case 'error':
      return {
        label: t('automationComponent.status.error'),
        className: 'bg-error/15 text-error',
      };
    default:
      return {
        label: t('automationComponent.status.missing'),
        className: 'bg-bg-tertiary text-text-secondary',
      };
  }
}

export function AutomationComponentPanel({
  defaultAdvancedOpen,
  statusOverrideForTest,
}: {
  defaultAdvancedOpen?: boolean;
  statusOverrideForTest?: AutomationComponentStatus | null;
} = {}) {
  const { t } = useTranslation('fgaa');
  const {
    status: storeStatus,
    progress,
    busy,
    lastMessage,
    testReport,
    testingAccelerator,
    refreshStatus,
    startInstall,
    cancelInstall,
    importOffline,
    verifyComponent,
    rollbackComponent,
    saveAccelerator,
    testAccelerator,
  } = useAutomationComponentStore();
  const status = statusOverrideForTest !== undefined ? statusOverrideForTest : storeStatus;

  const [accelDraft, setAccelDraft] = useState<GitHubAcceleratorConfig>(DEFAULT_ACCELERATOR_CONFIG);
  const [accelError, setAccelError] = useState<string | null>(null);
  const [accelSavedHint, setAccelSavedHint] = useState<string | null>(null);
  const [maaZipPath, setMaaZipPath] = useState('');
  const [ocrDirPath, setOcrDirPath] = useState('');
  const [confirmRollback, setConfirmRollback] = useState(false);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  useEffect(() => {
    if (status?.accelerator) {
      setAccelDraft(status.accelerator);
    }
  }, [status?.accelerator]);

  const badge = statusBadgeMeta(status?.state ?? 'missing', t);
  const pct =
    progress && progress.totalBytes > 0
      ? Math.min(100, Math.round((progress.downloadedBytes / progress.totalBytes) * 100))
      : 0;

  const isReadyAndHealthy =
    status?.state === 'ready' && status.failures.length === 0 && !accelError;
  const shouldAutoExpand =
    defaultAdvancedOpen ??
    (Boolean(accelError) ||
      Boolean(status && (status.state !== 'ready' || status.failures.length > 0)));

  const handleSaveAccelerator = async (next: GitHubAcceleratorConfig) => {
    setAccelError(null);
    setAccelSavedHint(null);
    if (next.mode === 'proxy' && next.proxyProvider === 'custom') {
      const check = validateCustomProxyUrl(next.customUrl);
      if (!check.ok) {
        setAccelError(check.error);
        return;
      }
      next = { ...next, customUrl: check.normalized };
    } else if (next.customUrl.trim()) {
      const check = validateCustomProxyUrl(next.customUrl);
      if (!check.ok) {
        setAccelError(check.error);
        return;
      }
      next = { ...next, customUrl: check.normalized };
    }
    try {
      const saved = await saveAccelerator(next);
      setAccelDraft(saved);
      setAccelSavedHint(t('automationComponent.accelSaved'));
    } catch (error) {
      setAccelError(error instanceof Error ? error.message : String(error));
    }
  };

  const handleModeChange = (mode: AcceleratorMode) => {
    const next: GitHubAcceleratorConfig = { ...accelDraft, mode };
    setAccelDraft(next);
    if (mode !== 'proxy' || next.proxyProvider === 'gh_proxy') {
      void handleSaveAccelerator(next);
    }
  };

  const handleProviderChange = (proxyProvider: ProxyProvider) => {
    const next: GitHubAcceleratorConfig = { ...accelDraft, mode: 'proxy', proxyProvider };
    setAccelDraft(next);
    if (proxyProvider === 'gh_proxy') {
      void handleSaveAccelerator(next);
    }
  };

  const handleTestAccelerator = async () => {
    setAccelError(null);
    let target = accelDraft;
    if (target.mode === 'proxy' && target.proxyProvider === 'custom') {
      const check = validateCustomProxyUrl(target.customUrl);
      if (!check.ok) {
        setAccelError(check.error);
        return;
      }
      target = { ...target, customUrl: check.normalized };
      setAccelDraft(target);
    }
    try {
      await testAccelerator(target);
    } catch (error) {
      setAccelError(error instanceof Error ? error.message : String(error));
    }
  };

  const handleBrowseMaaZip = async () => {
    if (!isTauri()) return;
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const selected = await open({
        multiple: false,
        filters: [
          { name: 'ZIP Archive', extensions: ['zip'] },
          { name: 'All Files', extensions: ['*'] },
        ],
      });
      if (typeof selected === 'string' && selected.trim()) {
        setMaaZipPath(selected);
      }
    } catch {
      // keep manual paste fallback
    }
  };

  const handleBrowseOcrDir = async () => {
    if (!isTauri()) return;
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const selected = await open({
        multiple: false,
        directory: true,
      });
      if (typeof selected === 'string' && selected.trim()) {
        setOcrDirPath(selected);
      }
    } catch {
      // keep manual paste fallback
    }
  };

  const handleOfflineImport = async () => {
    if (!maaZipPath.trim() || !ocrDirPath.trim()) return;
    await importOffline(maaZipPath.trim(), ocrDirPath.trim());
  };

  return (
    <div className="space-y-4" data-testid="automation-component-panel">
      {/* Main Compact Summary Row + Primary Action */}
      <SettingsSectionBlock title={t('automationComponent.sectionTitle')}>
        <div className="space-y-3 p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium text-text-primary">
                  {t('automationComponent.componentSummary', {
                    version: status?.maaVersion ?? 'v6.1.0-rc.1',
                  })}
                </span>
                <span
                  role="status"
                  className={`shrink-0 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-medium ${badge.className}`}
                >
                  {badge.label}
                </span>
              </div>
              <p className="text-xs text-text-secondary leading-relaxed">
                {isReadyAndHealthy
                  ? t('automationComponent.readySummaryLine')
                  : t('automationComponent.liteDesc')}
              </p>
            </div>

            <div className="shrink-0">
              {!busy ? (
                <button
                  type="button"
                  className={
                    isReadyAndHealthy ? settingsSecondaryButtonClass : settingsPrimaryButtonClass
                  }
                  onClick={() => void startInstall()}
                >
                  <Download className="h-4 w-4 shrink-0" />
                  <span>
                    {status?.state === 'ready' || status?.state === 'installed'
                      ? t('automationComponent.reinstallOrRepair')
                      : status?.hasResumableCache
                        ? t('automationComponent.resumeInstall')
                        : t('automationComponent.downloadInstall')}
                  </span>
                </button>
              ) : (
                <button
                  type="button"
                  className={settingsSecondaryButtonClass}
                  onClick={() => void cancelInstall()}
                >
                  <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                  <span>{t('automationComponent.cancelKeepChunks')}</span>
                </button>
              )}
            </div>
          </div>

          {status?.requiresRestart && (
            <p
              role="status"
              className="rounded-lg bg-amber-500/10 px-3 py-2 text-xs text-amber-600 dark:text-amber-400"
            >
              {t('automationComponent.restartRequired')}
            </p>
          )}

          {busy && progress && (
            <div className="space-y-1.5 rounded-xl border border-border bg-bg-primary p-3">
              <div className="flex items-center justify-between text-xs">
                <span className="truncate font-medium text-text-primary">
                  {progress.currentFileLabel ??
                    progress.message ??
                    t('automationComponent.processing')}
                </span>
                <span className="shrink-0 font-mono text-text-secondary">
                  {pct}% {formatSpeed(progress.speedBytesPerSec)}
                </span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-bg-tertiary">
                <div
                  className="h-full rounded-full bg-accent transition-all duration-150"
                  style={{ width: `${pct}%` }}
                />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-text-muted">
                <span>
                  {formatBytesMiB(progress.downloadedBytes)} / {formatBytesMiB(progress.totalBytes)}{' '}
                  ({progress.completedFiles}/{progress.totalFiles})
                </span>
                {progress.currentRoute && (
                  <span>
                    {t('automationComponent.routeProgress', {
                      route: progress.currentRoute,
                      suffix: progress.currentRouteThirdParty
                        ? t('automationComponent.thirdPartyService')
                        : '',
                    })}
                  </span>
                )}
              </div>
            </div>
          )}

          {lastMessage && (
            <p
              role="status"
              className="max-h-28 overflow-y-auto rounded-lg bg-bg-primary px-3 py-2 text-xs text-text-secondary [overflow-wrap:anywhere]"
            >
              {lastMessage}
            </p>
          )}

          {status && status.failures.length > 0 && (
            <div
              role="alert"
              className="max-h-40 overflow-y-auto space-y-1.5 rounded-xl border border-error/30 bg-error/5 p-3 text-xs"
            >
              <div className="flex items-center gap-1.5 font-medium text-error">
                <AlertTriangle className="h-4 w-4" />
                <span>{t('automationComponent.downloadFailuresHint')}</span>
              </div>
              <ul className="space-y-1 pl-4 text-text-secondary list-disc">
                {status.failures.map((item) => (
                  <li key={item.fileId}>
                    <span className="font-medium text-text-primary">{item.label}</span>:{' '}
                    {item.reason}
                    <div className="truncate font-mono text-[11px] text-text-muted">
                      {item.upstreamUrl}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </SettingsSectionBlock>

      {/* Collapsible Details, Integrity/Rollback, Offline Import & GitHub Download Accelerator */}
      <div data-testid="automation-component-advanced-card">
        <SettingsCollapsibleCard
          key={shouldAutoExpand ? 'auto-open' : 'ready-closed'}
          title={t('automationComponent.advancedDetailsTitle')}
          subtitle={t('automationComponent.advancedDetailsSubtitle')}
          defaultOpen={shouldAutoExpand}
        >
          {/* 4-cell Architecture / Size / Route Metrics + Maintenance Actions */}
          <div className="space-y-3 p-4">
            <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
              <div className="flex items-center justify-between gap-2 rounded-lg bg-bg-primary px-3 py-2">
                <dt className="shrink-0 text-text-secondary">
                  {t('automationComponent.platformArch')}
                </dt>
                <dd className="min-w-0 truncate font-mono text-text-primary">
                  {status ? `${status.platform}/${status.arch}` : '—'}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-2 rounded-lg bg-bg-primary px-3 py-2">
                <dt className="shrink-0 text-text-secondary">
                  {t('automationComponent.firstDownloadSize')}
                </dt>
                <dd className="min-w-0 truncate font-mono text-text-primary">
                  {status ? formatBytesMiB(status.downloadTotalBytes) : '—'}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-2 rounded-lg bg-bg-primary px-3 py-2">
                <dt className="shrink-0 text-text-secondary">
                  {t('automationComponent.localDiskUsage')}
                </dt>
                <dd className="min-w-0 truncate font-mono text-text-primary">
                  {status?.installedDiskBytes
                    ? formatBytesMiB(status.installedDiskBytes)
                    : t('automationComponent.status.missing')}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-2 rounded-lg bg-bg-primary px-3 py-2">
                <dt className="shrink-0 text-text-secondary">
                  {t('automationComponent.activeRoute')}
                </dt>
                <dd className="min-w-0 truncate font-mono text-text-primary">
                  {progress?.currentRoute ??
                    status?.activeRouteLabel ??
                    t('automationComponent.routeAutoSelect')}
                </dd>
              </div>
            </dl>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className={settingsSecondaryButtonClass}
                disabled={busy}
                onClick={() => void verifyComponent()}
              >
                <ShieldCheck className="h-4 w-4 shrink-0" />
                <span>{t('automationComponent.verifyIntegrity')}</span>
              </button>

              <button
                type="button"
                className={settingsSecondaryButtonClass}
                disabled={busy || !status?.canRollback}
                onClick={() => setConfirmRollback(true)}
              >
                <RotateCcw className="h-4 w-4 shrink-0" />
                <span>{t('automationComponent.rollbackPrevious')}</span>
              </button>

              <button
                type="button"
                className={settingsSecondaryButtonClass}
                disabled={busy}
                onClick={() => void refreshStatus()}
              >
                <RefreshCw className="h-4 w-4 shrink-0" />
                <span>{t('automationComponent.refreshStatus')}</span>
              </button>
            </div>
          </div>

          {/* GitHub Download Accelerator & Release/Raw Probe */}
          <div className="space-y-3 p-4">
            <div>
              <div className="text-xs font-semibold text-text-primary">
                {t('automationComponent.githubAccelSectionTitle')}
              </div>
              <p className="mt-1 text-xs text-text-secondary leading-relaxed">
                {t('automationComponent.githubAccelDesc')}
              </p>
            </div>

            <div
              className="grid grid-cols-1 gap-2 sm:grid-cols-3"
              role="radiogroup"
              aria-label={t('automationComponent.githubAccelAria')}
            >
              {(
                [
                  {
                    id: 'auto',
                    title: t('automationComponent.modeAutoTitle'),
                    desc: t('automationComponent.modeAutoDesc'),
                  },
                  {
                    id: 'direct',
                    title: t('automationComponent.modeDirectTitle'),
                    desc: t('automationComponent.modeDirectDesc'),
                  },
                  {
                    id: 'proxy',
                    title: t('automationComponent.modeProxyTitle'),
                    desc: t('automationComponent.modeProxyDesc'),
                  },
                ] as const
              ).map((opt) => {
                const selected = accelDraft.mode === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => handleModeChange(opt.id)}
                    className={`rounded-xl border p-3 text-left transition-colors ${
                      selected
                        ? 'border-accent bg-accent/10 text-text-primary'
                        : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover'
                    }`}
                  >
                    <div className="text-xs font-semibold text-text-primary">{opt.title}</div>
                    <div className="mt-0.5 text-[11px] text-text-secondary">{opt.desc}</div>
                  </button>
                );
              })}
            </div>

            {accelDraft.mode === 'proxy' && (
              <div className="space-y-2.5 rounded-xl border border-border bg-bg-primary p-3">
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    aria-pressed={accelDraft.proxyProvider === 'gh_proxy'}
                    onClick={() => handleProviderChange('gh_proxy')}
                    className={
                      accelDraft.proxyProvider === 'gh_proxy'
                        ? settingsPrimaryButtonClass
                        : settingsSecondaryButtonClass
                    }
                  >
                    {t('automationComponent.providerGhProxy')}
                  </button>
                  <button
                    type="button"
                    aria-pressed={accelDraft.proxyProvider === 'custom'}
                    onClick={() => handleProviderChange('custom')}
                    className={
                      accelDraft.proxyProvider === 'custom'
                        ? settingsPrimaryButtonClass
                        : settingsSecondaryButtonClass
                    }
                  >
                    {t('automationComponent.providerCustom')}
                  </button>
                </div>

                {accelDraft.proxyProvider === 'custom' && (
                  <div className="space-y-2">
                    <label
                      className="block text-xs text-text-secondary"
                      htmlFor="github-custom-proxy-input"
                    >
                      {t('automationComponent.customProxyLabel')}
                    </label>
                    <div className="flex flex-col gap-2 sm:flex-row">
                      <input
                        id="github-custom-proxy-input"
                        type="url"
                        value={accelDraft.customUrl}
                        onChange={(e) => {
                          setAccelDraft({ ...accelDraft, customUrl: e.target.value });
                          setAccelError(null);
                          setAccelSavedHint(null);
                        }}
                        placeholder="https://gh-proxy.com/"
                        className={`${settingsInputClass} min-w-0 flex-1`}
                      />
                      <button
                        type="button"
                        className={`${settingsPrimaryButtonClass} shrink-0`}
                        onClick={() => void handleSaveAccelerator(accelDraft)}
                      >
                        {t('save')}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className={settingsSecondaryButtonClass}
                disabled={testingAccelerator}
                onClick={() => void handleTestAccelerator()}
              >
                {testingAccelerator ? (
                  <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                ) : (
                  <Globe className="h-4 w-4 shrink-0" />
                )}
                <span>{t('automationComponent.testConnection')}</span>
              </button>
              {accelSavedHint && (
                <span role="status" className="text-xs text-emerald-600 dark:text-emerald-400">
                  {accelSavedHint}
                </span>
              )}
            </div>

            {accelError && (
              <p role="alert" className="rounded-lg bg-error/10 px-3 py-2 text-xs text-error">
                {accelError}
              </p>
            )}

            {testReport && (
              <div className="space-y-2 rounded-xl border border-border bg-bg-primary p-3 text-xs">
                <div className="font-medium text-text-primary">
                  {t('automationComponent.testedRoute', { route: testReport.routeLabel })}
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {[
                    { title: t('automationComponent.endpointRelease'), res: testReport.release },
                    { title: t('automationComponent.endpointRaw'), res: testReport.raw },
                  ].map(({ title, res }) => (
                    <div
                      key={title}
                      className="flex items-start gap-2 rounded-lg border border-border/60 bg-bg-secondary p-2.5"
                    >
                      {res.ok ? (
                        <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                      ) : (
                        <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-error" />
                      )}
                      <div className="min-w-0">
                        <div className="font-medium text-text-primary">{title}</div>
                        <div className="text-[11px] text-text-secondary">
                          {res.ok
                            ? t('automationComponent.probeOk', {
                                status: res.statusCode ?? 200,
                                latency: res.latencyMs,
                              })
                            : t('automationComponent.probeFailed', {
                                error: res.error ?? t('automationComponent.requestFailed'),
                                latency: res.latencyMs,
                              })}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Offline ZIP & OCR Directory Import */}
          <div className="space-y-2.5 p-4">
            <div>
              <div className="text-xs font-semibold text-text-primary">
                {t('automationComponent.offlineImportTitle')}
              </div>
              <p className="mt-0.5 text-[11px] text-text-secondary">
                {t('automationComponent.offlineImportSubtitle')}
              </p>
            </div>
            <div className="space-y-1">
              <label className="block text-xs text-text-secondary">
                {t('automationComponent.maaZipPathLabel')}
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleBrowseMaaZip()}
                  className={settingsSecondaryButtonClass}
                >
                  <FolderOpen className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{t('automationComponent.browseZipBtn')}</span>
                </button>
                <input
                  type="text"
                  value={maaZipPath}
                  onChange={(e) => setMaaZipPath(e.target.value)}
                  placeholder={t('automationComponent.maaZipPathPlaceholder')}
                  className={`${settingsInputClass} min-w-[200px] flex-1`}
                />
              </div>
            </div>
            <div className="space-y-1">
              <label className="block text-xs text-text-secondary">
                {t('automationComponent.ocrDirPathLabel')}
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleBrowseOcrDir()}
                  className={settingsSecondaryButtonClass}
                >
                  <FolderOpen className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{t('automationComponent.browseFolderBtn')}</span>
                </button>
                <input
                  type="text"
                  value={ocrDirPath}
                  onChange={(e) => setOcrDirPath(e.target.value)}
                  placeholder={t('automationComponent.ocrDirPathPlaceholder')}
                  className={`${settingsInputClass} min-w-[200px] flex-1`}
                />
              </div>
            </div>
            <button
              type="button"
              className={settingsPrimaryButtonClass}
              disabled={busy || !maaZipPath.trim() || !ocrDirPath.trim()}
              onClick={() => void handleOfflineImport()}
            >
              <FolderInput className="h-4 w-4 shrink-0" />
              <span>{t('automationComponent.verifyAndImportOffline')}</span>
            </button>
          </div>
        </SettingsCollapsibleCard>
      </div>

      <ConfirmDialog
        open={confirmRollback}
        title={t('automationComponent.rollbackConfirmTitle')}
        message={t('automationComponent.rollbackConfirmDesc')}
        confirmText={t('automationComponent.rollbackPrevious')}
        cancelText={t('translation:common.cancel')}
        destructive
        onCancel={() => setConfirmRollback(false)}
        onConfirm={() => {
          setConfirmRollback(false);
          void rollbackComponent();
        }}
      />
    </div>
  );
}
