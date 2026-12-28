import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  CheckCircle2,
  CloudOff,
  Compass,
  FileArchive,
  Globe,
  Layers,
  Loader2,
  MapPin,
  RefreshCw,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { SwitchButton } from '@/components/FormControls';
import { SelectInput } from '@/components/ui/SelectInput';
import {
  SettingsPaneLayout,
  SettingsSectionBlock,
  settingsInputClass,
  settingsPrimaryButtonClass,
  settingsSecondaryButtonClass,
} from '@/components/settings/SettingsPrimitives';
import { isTauri } from '@/utils/paths';
import { NavigationPackPreviewModal } from './navigation/NavigationPackPreviewModal';
import { NavigationVerificationBadge } from './navigation/NavigationVerificationBadge';
import { useNavigationCatalogStore } from './navigation/navigationCatalogStore';
import type { NavPackPreviewResult, NavPackSummary } from './navigation/types';
import type { GitHubRepoRef } from './ugc/types';

const LazyNavigationAuthoringModal = lazy(() =>
  import('./navigation/NavigationAuthoringModal').then((m) => ({
    default: m.NavigationAuthoringModal,
  })),
);
const LazyUgcPlazaModal = lazy(() =>
  import('./ugc/UgcPlazaModal').then((m) => ({ default: m.UgcPlazaModal })),
);
const LazyCollectionRepoSubscribeModal = lazy(() =>
  import('./ugc/CollectionRepoSubscribeModal').then((m) => ({
    default: m.CollectionRepoSubscribeModal,
  })),
);

export interface NavigationOtaStatus {
  activeVersion: string | null;
  previousVersion: string | null;
  activeRoot: string | null;
  manifestUrl: string | null;
  pinnedRuns: number;
  canRollback: boolean;
  lastError: string | null;
}

export interface NavigationOtaCheckResult {
  status: 'installed' | 'up_to_date' | 'rejected';
  activeVersion: string | null;
  previousVersion: string | null;
  reason: string | null;
  message: string;
}

export interface NavigationOtaRollbackResult {
  ok: boolean;
  activeVersion: string | null;
  previousVersion: string | null;
  reason: string | null;
  message: string;
}

export type NavigationOtaInvoker = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

export async function fetchNavigationOtaStatus(
  invokeFn: NavigationOtaInvoker = invoke,
): Promise<NavigationOtaStatus> {
  return await invokeFn<NavigationOtaStatus>('navigation_ota_status');
}

export async function checkAndInstallNavigationOta(
  manifestUrl: string,
  invokeFn: NavigationOtaInvoker = invoke,
): Promise<NavigationOtaCheckResult> {
  const trimmed = manifestUrl.trim();
  if (!trimmed) {
    return {
      status: 'rejected',
      activeVersion: null,
      previousVersion: null,
      reason: 'EMPTY_MANIFEST_URL',
      message: 'Manifest URL is required',
    };
  }
  return await invokeFn<NavigationOtaCheckResult>('navigation_ota_check_and_install', {
    manifestUrl: trimmed,
  });
}

export async function rollbackNavigationOta(
  invokeFn: NavigationOtaInvoker = invoke,
): Promise<NavigationOtaRollbackResult> {
  return await invokeFn<NavigationOtaRollbackResult>('navigation_ota_rollback');
}

export function NavigationOtaSettingsSection({
  invokeFn = invoke,
}: {
  invokeFn?: NavigationOtaInvoker;
}) {
  const { t } = useTranslation('fgaa');
  const [status, setStatus] = useState<NavigationOtaStatus | null>(null);
  const [manifestUrl, setManifestUrl] = useState('');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [confirmRollback, setConfirmRollback] = useState(false);
  const [confirmCatalogRollback, setConfirmCatalogRollback] = useState(false);

  // Unified Navigation Packs & Catalog Store
  const catalog = useNavigationCatalogStore((s) => s.snapshot);
  const catalogLoading = useNavigationCatalogStore((s) => s.loading);
  const catalogBusy = useNavigationCatalogStore((s) => s.busy);
  const refreshCatalog = useNavigationCatalogStore((s) => s.refresh);
  const previewFile = useNavigationCatalogStore((s) => s.previewFile);
  const installFile = useNavigationCatalogStore((s) => s.installFile);
  const setPackEnabled = useNavigationCatalogStore((s) => s.setPackEnabled);
  const removePack = useNavigationCatalogStore((s) => s.removePack);
  const selectSource = useNavigationCatalogStore((s) => s.selectSource);
  const rollbackCatalog = useNavigationCatalogStore((s) => s.rollback);

  const [localFilePath, setLocalFilePath] = useState('');
  const [previewResult, setPreviewResult] = useState<NavPackPreviewResult | null>(null);
  const [pendingRemovePack, setPendingRemovePack] = useState<NavPackSummary | null>(null);
  const [plazaOpen, setPlazaOpen] = useState(false);
  const [authoringOpen, setAuthoringOpen] = useState(false);
  const [navCollectionRepo, setNavCollectionRepo] = useState<{
    url: string;
    discussionUrl?: string;
  } | null>(null);

  const loadStatus = useCallback(async () => {
    void refreshCatalog();
    if (!isTauri() && invokeFn === invoke) return;
    setLoading(true);
    try {
      const next = await fetchNavigationOtaStatus(invokeFn);
      setStatus(next);
      if (next.manifestUrl && !manifestUrl) {
        setManifestUrl(next.manifestUrl);
      }
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setLoading(false);
    }
  }, [invokeFn, manifestUrl, refreshCatalog]);

  useEffect(() => {
    void loadStatus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleCheckAndInstall = async () => {
    const trimmed = manifestUrl.trim();
    if (!trimmed) {
      setFeedback({ kind: 'error', text: t('navOta.urlRequired') });
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      const res = await checkAndInstallNavigationOta(trimmed, invokeFn);
      setFeedback({
        kind: res.status === 'rejected' ? 'error' : 'ok',
        text:
          res.message ||
          (res.status === 'installed'
            ? t('navOta.installedSuccess', { version: res.activeVersion ?? '-' })
            : res.status === 'up_to_date'
              ? t('navOta.upToDate', { version: res.activeVersion ?? '-' })
              : t('navOta.installRejected')),
      });
      await loadStatus();
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  };

  const handleRollback = async () => {
    setConfirmRollback(false);
    setBusy(true);
    setFeedback(null);
    try {
      const res = await rollbackNavigationOta(invokeFn);
      setFeedback({
        kind: res.ok ? 'ok' : 'error',
        text:
          res.message ||
          (res.ok
            ? t('navOta.rollbackSuccess', { version: res.activeVersion ?? '-' })
            : t('navOta.rollbackFailed')),
      });
      await loadStatus();
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  };

  const handlePreviewLocalPack = async () => {
    const trimmed = localFilePath.trim();
    if (!trimmed) {
      setFeedback({ kind: 'error', text: t('nav.settings.filePathRequired') });
      return;
    }
    setFeedback(null);
    try {
      const res = await previewFile(trimmed);
      setPreviewResult(res);
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleConfirmInstallPack = async () => {
    const trimmed = localFilePath.trim();
    if (!trimmed) return;
    setFeedback(null);
    try {
      const res = await installFile(trimmed, true);
      if (res.status === 'rejected') {
        setFeedback({ kind: 'error', text: res.message || t('nav.settings.installRejected') });
      } else {
        setPreviewResult(null);
        setLocalFilePath('');
        const msg = t('nav.settings.installSuccessToast', { pack: res.packId ?? trimmed });
        setFeedback({ kind: 'ok', text: msg });
        toast.success(msg);
      }
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleTogglePack = async (pack: NavPackSummary, enabled: boolean) => {
    try {
      await setPackEnabled(pack.packId, pack.sha256, enabled);
      toast.success(
        enabled
          ? t('nav.settings.packEnabledToast', { pack: pack.displayName || pack.packId })
          : t('nav.settings.packDisabledToast', { pack: pack.displayName || pack.packId }),
      );
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleConfirmRemovePack = async () => {
    if (!pendingRemovePack) return;
    const target = pendingRemovePack;
    setPendingRemovePack(null);
    try {
      await removePack(target.packId, target.sha256);
      toast.success(
        t('nav.settings.packRemovedToast', { pack: target.displayName || target.packId }),
      );
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleConfirmCatalogRollback = async () => {
    setConfirmCatalogRollback(false);
    try {
      await rollbackCatalog();
      toast.success(t('nav.settings.rollbackSuccess'));
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const installedPacks = catalog?.packs ?? [];
  const conflicts = catalog?.conflicts ?? [];

  return (
    <div data-testid="fgaa-navigation-ota-section" className="space-y-4">
      {/* 1. Unified Navigation Packs & Catalog Management */}
      <SettingsSectionBlock
        title={t('nav.settings.sectionTitle')}
        description={t('nav.settings.sectionDesc')}
      >
        <div className="space-y-4 p-4">
          {/* Mandatory WebDAV Local-Only Notice (§3.1) */}
          <div
            role="status"
            data-testid="nav-settings-webdav-notice"
            className="flex items-start gap-2 rounded-xl border border-border bg-bg-primary px-3 py-2.5 text-xs text-text-secondary"
          >
            <CloudOff className="mt-0.5 h-4 w-4 shrink-0 text-text-muted" aria-hidden="true" />
            <span className="min-w-0 break-words">{t('nav.webdavLocalOnlyNotice')}</span>
          </div>

          {/* Runtime Catalog Summary */}
          <dl className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
            <div className="rounded-xl border border-border bg-bg-primary px-3 py-2">
              <dt className="text-[11px] text-text-muted">{t('nav.settings.catalogRev')}</dt>
              <dd
                data-testid="nav-settings-catalog-rev"
                className="mt-0.5 font-mono text-sm font-semibold text-text-primary"
              >
                rev-{catalog?.catalogRev ?? 0}
              </dd>
            </div>
            <div className="rounded-xl border border-border bg-bg-primary px-3 py-2">
              <dt className="text-[11px] text-text-muted">{t('nav.settings.readyRoutes')}</dt>
              <dd className="mt-0.5 font-mono text-sm font-semibold text-text-primary">
                {catalog?.coverageSummary.readyToLocateCount ?? 0}
                {(catalog?.coverageSummary.partialStartOnlyCount ?? 0) > 0
                  ? ` (+${catalog?.coverageSummary.partialStartOnlyCount})`
                  : ''}
              </dd>
            </div>
            <div className="rounded-xl border border-border bg-bg-primary px-3 py-2">
              <dt className="text-[11px] text-text-muted">{t('nav.settings.installedPacks')}</dt>
              <dd className="mt-0.5 font-mono text-sm font-semibold text-text-primary">
                {installedPacks.length}
              </dd>
            </div>
            <div className="rounded-xl border border-border bg-bg-primary px-3 py-2">
              <dt className="text-[11px] text-text-muted">{t('nav.settings.activeLeases')}</dt>
              <dd className="mt-0.5 font-mono text-sm font-semibold text-text-primary">
                {catalog?.activeLeases.length ?? status?.pinnedRuns ?? 0}
              </dd>
            </div>
          </dl>

          {/* Local .fgaanav Import & Quick Actions */}
          <div className="space-y-2 rounded-xl border border-border bg-bg-primary p-3">
            <label
              htmlFor="fgaa-nav-pack-local-path"
              className="block text-xs font-medium text-text-primary"
            >
              {t('nav.settings.localImportTitle')}
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <input
                id="fgaa-nav-pack-local-path"
                data-testid="nav-settings-local-path-input"
                type="text"
                value={localFilePath}
                onChange={(e) => setLocalFilePath(e.target.value)}
                placeholder={t('nav.settings.localFilePathPlaceholder')}
                className={`${settingsInputClass} min-w-[200px] flex-1`}
              />
              <button
                type="button"
                data-testid="nav-settings-preview-local-btn"
                disabled={catalogBusy || !localFilePath.trim()}
                onClick={() => void handlePreviewLocalPack()}
                className={settingsPrimaryButtonClass}
              >
                {catalogBusy ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <FileArchive className="h-4 w-4" aria-hidden="true" />
                )}
                <span>{t('nav.settings.previewPack')}</span>
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <button
                type="button"
                data-testid="nav-settings-open-plaza-btn"
                onClick={() => setPlazaOpen(true)}
                className={settingsSecondaryButtonClass}
              >
                <Globe className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t('nav.settings.openNavPlaza')}</span>
              </button>
              <button
                type="button"
                data-testid="nav-settings-open-authoring-btn"
                onClick={() => setAuthoringOpen(true)}
                className={settingsSecondaryButtonClass}
              >
                <Layers className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t('nav.authoring.entryChapterBatch')}</span>
              </button>
              <button
                type="button"
                data-testid="nav-settings-rollback-catalog-btn"
                disabled={catalogBusy || !catalog?.canRollback}
                onClick={() => setConfirmCatalogRollback(true)}
                className={settingsSecondaryButtonClass}
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t('nav.settings.rollbackCatalog')}</span>
              </button>
              <button
                type="button"
                disabled={catalogLoading || catalogBusy}
                onClick={() => void refreshCatalog()}
                className={settingsSecondaryButtonClass}
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${catalogLoading ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                <span>{t('navOta.refreshStatus')}</span>
              </button>
            </div>
          </div>

          {/* Installed .fgaanav Packs List */}
          <div className="space-y-2" data-testid="nav-settings-packs-list">
            <div className="flex items-center justify-between gap-2 text-xs font-semibold text-text-primary">
              <span>{t('nav.settings.installedPacksTitle', { count: installedPacks.length })}</span>
            </div>
            {installedPacks.length === 0 ? (
              <div className="rounded-xl border border-border bg-bg-primary p-4 text-center text-xs text-text-muted">
                {t('nav.settings.noInstalledPacks')}
              </div>
            ) : (
              <div className="space-y-2">
                {installedPacks.map((pack) => (
                  <div
                    key={`${pack.packId}:${pack.sha256}`}
                    data-testid={`nav-pack-row-${pack.packId}`}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-bg-primary p-3 text-xs"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Compass className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
                        <span className="font-semibold text-text-primary truncate">
                          {pack.displayName || pack.packId}
                        </span>
                        <span className="rounded-full bg-bg-tertiary px-2 py-0.5 font-mono text-[10px] text-text-secondary">
                          v{pack.packVersion} · {String(pack.region).toUpperCase()}
                        </span>
                        <NavigationVerificationBadge
                          badgeKind={
                            !pack.compatible
                              ? 'incompatible'
                              : pack.verificationTier === 'local_device_verified'
                                ? 'local_device_verified'
                                : pack.verificationTier === 'author_reported_device'
                                  ? 'author_reported_device'
                                  : 'rules_replayed'
                          }
                          compact
                        />
                      </div>
                      <div className="font-mono text-[11px] text-text-muted break-all">
                        {pack.packId} · {pack.questKeys.join(', ') || '—'}
                      </div>
                      {pack.incompatibilityReason && (
                        <div className="text-[11px] text-error break-words">
                          {pack.incompatibilityReason}
                        </div>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <SwitchButton
                        aria-label={t('nav.settings.togglePackAria', {
                          pack: pack.displayName || pack.packId,
                        })}
                        value={pack.enabled}
                        disabled={catalogBusy || !pack.compatible}
                        onChange={(checked) => void handleTogglePack(pack, checked)}
                      />
                      <button
                        type="button"
                        data-testid={`nav-pack-remove-${pack.packId}`}
                        aria-label={t('nav.settings.removePack')}
                        disabled={catalogBusy}
                        onClick={() => setPendingRemovePack(pack)}
                        className="inline-flex h-10 w-10 items-center justify-center rounded-xl border border-error/30 text-error hover:bg-error/10 transition-colors disabled:opacity-50"
                      >
                        <Trash2 className="h-4 w-4" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Per-Target Source Conflict Resolution */}
          {conflicts.length > 0 && (
            <div
              data-testid="nav-settings-conflicts-section"
              className="space-y-2 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs"
            >
              <div className="flex items-center gap-1.5 font-semibold text-amber-700 dark:text-amber-300">
                <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{t('nav.settings.conflictsTitle', { count: conflicts.length })}</span>
              </div>
              <div className="space-y-2">
                {conflicts.map((conflict) => (
                  <div
                    key={conflict.questKey}
                    data-testid={`nav-conflict-row-${conflict.questKey}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-bg-secondary px-3 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="font-mono font-semibold text-text-primary">
                        {conflict.questKey}
                      </div>
                      {conflict.questName && (
                        <div className="text-[11px] text-text-secondary truncate">
                          {conflict.questName}
                        </div>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <SelectInput
                        aria-label={t('nav.settings.selectSourceAria', {
                          questKey: conflict.questKey,
                        })}
                        data-testid={`nav-conflict-select-${conflict.questKey}`}
                        value={conflict.userPinnedPackId ?? conflict.winningPackId}
                        onValueChange={(nextPackId) => {
                          void selectSource(conflict.questKey, nextPackId || null).then(() => {
                            toast.success(
                              t('nav.settings.sourceSelectedToast', {
                                questKey: conflict.questKey,
                                packId: nextPackId,
                              }),
                            );
                          });
                        }}
                      >
                        {conflict.candidatePackIds.map((pid) => (
                          <option key={pid} value={pid}>
                            {pid}
                          </option>
                        ))}
                      </SelectInput>
                      {conflict.userPinnedPackId && (
                        <button
                          type="button"
                          onClick={() => void selectSource(conflict.questKey, null)}
                          className={settingsSecondaryButtonClass}
                        >
                          {t('nav.settings.clearPin')}
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </SettingsSectionBlock>

      {/* 2. Official Base Layer Navigation OTA */}
      <SettingsSectionBlock
        title={t('navOta.sectionTitle')}
        description={t('navOta.sectionDesc')}
      >
        <div className="space-y-3 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex items-center gap-1.5 text-sm font-medium text-text-primary">
              <MapPin className="h-4 w-4 text-accent" />
              <span>{t('navOta.resourceTitle')}</span>
            </div>
            <span className="shrink-0 whitespace-nowrap rounded-full bg-accent/10 px-2.5 py-0.5 font-mono text-xs font-medium text-accent">
              {status?.activeVersion ?? catalog?.otaVersion ?? t('navOta.bundledDefault')}
            </span>
          </div>

          <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
            <div className="flex items-center justify-between gap-2 rounded-lg bg-bg-primary px-3 py-2">
              <dt className="shrink-0 text-text-secondary">{t('navOta.activeVersion')}</dt>
              <dd className="min-w-0 truncate font-mono text-text-primary">
                {status?.activeVersion ?? catalog?.otaVersion ?? t('navOta.bundledDefault')}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-2 rounded-lg bg-bg-primary px-3 py-2">
              <dt className="shrink-0 text-text-secondary">{t('navOta.previousVersion')}</dt>
              <dd className="min-w-0 truncate font-mono text-text-primary">
                {status?.previousVersion ?? '—'}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-2 rounded-lg bg-bg-primary px-3 py-2">
              <dt className="shrink-0 text-text-secondary">{t('navOta.pinnedRuns')}</dt>
              <dd className="min-w-0 truncate font-mono text-text-primary">
                {status?.pinnedRuns ?? catalog?.activeLeases.length ?? 0}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-2 rounded-lg bg-bg-primary px-3 py-2">
              <dt className="shrink-0 text-text-secondary">{t('navOta.activeRoot')}</dt>
              <dd className="min-w-0 truncate font-mono text-text-primary" title={status?.activeRoot ?? ''}>
                {status?.activeRoot ?? '—'}
              </dd>
            </div>
          </dl>

          <div className="space-y-1.5">
            <label htmlFor="fgaa-nav-ota-manifest-url" className="block text-xs font-medium text-text-primary">
              {t('navOta.manifestUrlLabel')}
            </label>
            <input
              id="fgaa-nav-ota-manifest-url"
              type="url"
              value={manifestUrl}
              onChange={(e) => setManifestUrl(e.target.value)}
              placeholder={t('navOta.manifestUrlPlaceholder')}
              className={`${settingsInputClass} w-full`}
            />
            <p className="text-[11px] text-text-secondary">{t('navOta.manifestUrlHint')}</p>
          </div>

          {(feedback || status?.lastError) && (
            <div
              role={feedback?.kind === 'error' || (!feedback && status?.lastError) ? 'alert' : 'status'}
              className={`flex items-start gap-2 rounded-xl border px-3 py-2 text-xs ${
                feedback?.kind === 'error' || (!feedback && status?.lastError)
                  ? 'border-error/30 bg-error/10 text-error'
                  : 'border-accent/30 bg-accent/10 text-accent'
              }`}
            >
              {feedback?.kind === 'error' || (!feedback && status?.lastError) ? (
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              ) : (
                <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              )}
              <span className="min-w-0 break-words">
                {feedback?.text ?? status?.lastError}
              </span>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              disabled={busy || loading}
              onClick={() => void handleCheckAndInstall()}
              className={settingsPrimaryButtonClass}
            >
              {busy ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <RefreshCw className="h-4 w-4" />
              )}
              <span>{t('navOta.checkAndInstall')}</span>
            </button>

            <button
              type="button"
              disabled={busy || loading || !status?.canRollback}
              onClick={() => setConfirmRollback(true)}
              className={settingsSecondaryButtonClass}
            >
              <RotateCcw className="h-4 w-4" />
              <span>{t('navOta.rollback')}</span>
            </button>

            <button
              type="button"
              disabled={busy || loading}
              onClick={() => void loadStatus()}
              className={settingsSecondaryButtonClass}
            >
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
              <span>{t('navOta.refreshStatus')}</span>
            </button>
          </div>
        </div>
      </SettingsSectionBlock>

      <NavigationPackPreviewModal
        open={Boolean(previewResult)}
        preview={previewResult}
        filePath={localFilePath}
        installing={catalogBusy}
        onConfirmInstall={() => void handleConfirmInstallPack()}
        onClose={() => setPreviewResult(null)}
      />

      <ConfirmDialog
        open={confirmRollback}
        title={t('navOta.rollbackConfirmTitle')}
        message={t('navOta.rollbackConfirmDesc', {
          version: status?.previousVersion ?? '—',
        })}
        confirmText={t('navOta.rollback')}
        cancelText={t('ai.chat.cancel')}
        onConfirm={() => void handleRollback()}
        onCancel={() => setConfirmRollback(false)}
      />

      <ConfirmDialog
        open={confirmCatalogRollback}
        title={t('nav.settings.rollbackCatalogTitle')}
        message={t('nav.settings.rollbackCatalogDesc', {
          rev: catalog?.previousCatalogRev ?? 0,
        })}
        confirmText={t('nav.settings.rollbackCatalog')}
        cancelText={t('skill.cancel')}
        onConfirm={() => void handleConfirmCatalogRollback()}
        onCancel={() => setConfirmCatalogRollback(false)}
      />

      <ConfirmDialog
        open={Boolean(pendingRemovePack)}
        title={t('nav.settings.removePackConfirmTitle')}
        message={
          pendingRemovePack
            ? t('nav.settings.removePackConfirmDesc', {
                pack: pendingRemovePack.displayName || pendingRemovePack.packId,
              })
            : undefined
        }
        confirmText={t('nav.settings.removePack')}
        cancelText={t('skill.cancel')}
        destructive
        onConfirm={() => void handleConfirmRemovePack()}
        onCancel={() => setPendingRemovePack(null)}
      />

      {plazaOpen && (
        <Suspense fallback={null}>
          <LazyUgcPlazaModal
            kind="navigation"
            onClose={() => setPlazaOpen(false)}
            onSubscribeNavigationRepo={(repoRef: GitHubRepoRef, discussionUrl: string) => {
              setNavCollectionRepo({ url: repoRef.canonicalUrl, discussionUrl });
            }}
          />
        </Suspense>
      )}

      {authoringOpen && (
        <Suspense fallback={null}>
          <LazyNavigationAuthoringModal
            open={authoringOpen}
            initialEntryMode="chapter_batch"
            onClose={() => setAuthoringOpen(false)}
          />
        </Suspense>
      )}

      {navCollectionRepo && (
        <Suspense fallback={null}>
          <LazyCollectionRepoSubscribeModal
            mode="subscribe"
            kind="navigation_pack_collection"
            initialUrl={navCollectionRepo.url}
            discussionUrl={navCollectionRepo.discussionUrl ?? null}
            onClose={() => setNavCollectionRepo(null)}
          />
        </Suspense>
      )}
    </div>
  );
}

export function NavigationPacksSettingsPage() {
  return (
    <SettingsPaneLayout>
      <NavigationOtaSettingsSection />
    </SettingsPaneLayout>
  );
}
