import { useEffect, useMemo, useState, type ComponentType } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import {
  AlertCircle,
  AlertTriangle,
  Blocks,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  CloudDownload,
  Cpu,
  ExternalLink,
  Globe,
  Languages,
  Layers,
  Loader2,
  RefreshCw,
  RotateCcw,
  ScanEye,
  Signal,
  SlidersHorizontal,
  Sparkles,
  Swords,
  Wifi,
  WifiOff,
} from 'lucide-react';
import clsx from 'clsx';
import { ModalDialog, ModalFooter, ModalHeader } from '@/components/ui/Modal';
import { SwitchButton } from '@/components/FormControls';
import { useAppStore } from '@/stores/appStore';
import { useShellNavigationStore } from '../shellNavigationStore';
import {
  summarizeBackgroundUpdates,
  useBackgroundUpdateStore,
} from './backgroundUpdateStore';
import {
  SUMMARY_PREFIX_ATLAS_MAP_COUNTS,
  SUMMARY_PREFIX_ATLAS_MAP_PENDING,
  SUMMARY_PREFIX_MODELS_CATALOG_COUNTS,
  SUMMARY_PREFIX_PENDING_FILES,
  SUMMARY_PREFIX_UGC_COLLECTIONS_APPLIED,
  SUMMARY_PREFIX_UGC_COLLECTIONS_PENDING,
  SUMMARY_PREFIX_UGC_SKILLS_APPLIED,
  SUMMARY_PREFIX_UGC_SKILLS_PENDING,
  SUMMARY_PREFIX_WIKI_LOC_APPLIED,
  SUMMARY_PREFIX_WIKI_LOC_PENDING,
  SUMMARY_PREFIX_WIKI_LOC_PENDING_REPOS,
} from './providers';
import {
  BACKGROUND_UPDATE_PROVIDER_GROUPS,
  BACKGROUND_UPDATE_PROVIDER_IDS,
  type BackgroundUpdateItemState,
  type BackgroundUpdateProviderId,
} from './types';

const PROVIDER_ICONS: Record<
  BackgroundUpdateProviderId,
  ComponentType<{ className?: string }>
> = {
  chaldea_data: BookOpen,
  atlas_map_data: Globe,
  automation_component: Cpu,
  avatar_vision: ScanEye,
  models_dev: Sparkles,
  ugc_collections: Swords,
  ugc_skills: Blocks,
  wiki_localization: Languages,
};

const CORE_PROVIDER_IDS = BACKGROUND_UPDATE_PROVIDER_IDS.filter(
  (id) => BACKGROUND_UPDATE_PROVIDER_GROUPS[id] === 'core',
);

const EXTENSION_PROVIDER_IDS = BACKGROUND_UPDATE_PROVIDER_IDS.filter(
  (id) => BACKGROUND_UPDATE_PROVIDER_GROUPS[id] === 'extension',
);

const KNOWN_REVIEW_REASON_CODES = new Set([
  'collection_conflicts',
  'skill_permission_reapproval',
  'wiki_loc_notify_only',
]);

const KNOWN_SUMMARY_CODES = new Set([
  'avatar_vision_model_and_index',
  'avatar_vision_index_only',
]);

function isActionableStatus(status: BackgroundUpdateItemState['status']): boolean {
  return (
    status === 'downloading' ||
    status === 'available' ||
    status === 'awaiting_confirm' ||
    status === 'requires_review' ||
    status === 'error'
  );
}

function isHighlightedInSummary(item: BackgroundUpdateItemState): boolean {
  return isActionableStatus(item.status) || Boolean(item.requiresRestart);
}

export function formatBackgroundUpdateSummary(
  summary: string | null | undefined,
  t: TFunction<'fgaa'>,
  opts?: { currentVersion?: string | null; availableVersion?: string | null },
): string | null {
  if (!summary) return null;
  const trimmed = summary.trim();
  if (!trimmed) return null;
  if (trimmed === opts?.currentVersion || trimmed === opts?.availableVersion) {
    return null;
  }
  if (KNOWN_SUMMARY_CODES.has(trimmed)) {
    return t(`updates.summary.${trimmed}`);
  }
  if (trimmed.startsWith(SUMMARY_PREFIX_PENDING_FILES)) {
    const count = Number(trimmed.slice(SUMMARY_PREFIX_PENDING_FILES.length));
    if (Number.isFinite(count) && count > 0) {
      return t('updates.summary.pendingFiles', { count });
    }
  }
  if (trimmed.startsWith(SUMMARY_PREFIX_ATLAS_MAP_PENDING)) {
    const [pendingRaw, totalRaw] = trimmed
      .slice(SUMMARY_PREFIX_ATLAS_MAP_PENDING.length)
      .split(':');
    const pending = Number(pendingRaw);
    const total = Number(totalRaw);
    if (Number.isFinite(pending) && Number.isFinite(total)) {
      return t('updates.summary.atlasMapPendingRegions', { pending, total });
    }
  }
  if (trimmed.startsWith(SUMMARY_PREFIX_ATLAS_MAP_COUNTS)) {
    const [region, warsRaw, questsRaw] = trimmed
      .slice(SUMMARY_PREFIX_ATLAS_MAP_COUNTS.length)
      .split(':');
    const wars = Number(warsRaw);
    const quests = Number(questsRaw);
    if (region && Number.isFinite(wars) && Number.isFinite(quests)) {
      return t('updates.summary.atlasMapCounts', { region, wars, quests });
    }
  }
  if (trimmed.startsWith(SUMMARY_PREFIX_MODELS_CATALOG_COUNTS)) {
    const [providers, models] = trimmed
      .slice(SUMMARY_PREFIX_MODELS_CATALOG_COUNTS.length)
      .split(':')
      .map(Number);
    if (Number.isFinite(providers) && Number.isFinite(models)) {
      return t('updates.summary.modelsCatalogCounts', { providers, models });
    }
  }
  if (trimmed.startsWith(SUMMARY_PREFIX_UGC_COLLECTIONS_PENDING)) {
    const [collections, changes] = trimmed
      .slice(SUMMARY_PREFIX_UGC_COLLECTIONS_PENDING.length)
      .split(':')
      .map(Number);
    if (Number.isFinite(collections) && Number.isFinite(changes)) {
      return t('updates.summary.collectionsPending', { collections, changes });
    }
  }
  if (trimmed.startsWith(SUMMARY_PREFIX_UGC_COLLECTIONS_APPLIED)) {
    const count = Number(trimmed.slice(SUMMARY_PREFIX_UGC_COLLECTIONS_APPLIED.length));
    if (Number.isFinite(count)) {
      return t('updates.summary.collectionsApplied', { count });
    }
  }
  if (trimmed.startsWith(SUMMARY_PREFIX_UGC_SKILLS_PENDING)) {
    const count = Number(trimmed.slice(SUMMARY_PREFIX_UGC_SKILLS_PENDING.length));
    if (Number.isFinite(count)) {
      return t('updates.summary.skillsPending', { count });
    }
  }
  if (trimmed.startsWith(SUMMARY_PREFIX_UGC_SKILLS_APPLIED)) {
    const count = Number(trimmed.slice(SUMMARY_PREFIX_UGC_SKILLS_APPLIED.length));
    if (Number.isFinite(count)) {
      return t('updates.summary.skillsApplied', { count });
    }
  }
  if (trimmed.startsWith(SUMMARY_PREFIX_WIKI_LOC_PENDING)) {
    const [repos, servants] = trimmed
      .slice(SUMMARY_PREFIX_WIKI_LOC_PENDING.length)
      .split(':')
      .map(Number);
    if (Number.isFinite(repos) && Number.isFinite(servants)) {
      return t('updates.summary.wikiLocPending', { repos, servants });
    }
  }
  if (trimmed.startsWith(SUMMARY_PREFIX_WIKI_LOC_PENDING_REPOS)) {
    const repos = Number(trimmed.slice(SUMMARY_PREFIX_WIKI_LOC_PENDING_REPOS.length));
    if (Number.isFinite(repos)) {
      return t('updates.summary.wikiLocPendingRepos', { repos });
    }
  }
  if (trimmed.startsWith(SUMMARY_PREFIX_WIKI_LOC_APPLIED)) {
    const count = Number(trimmed.slice(SUMMARY_PREFIX_WIKI_LOC_APPLIED.length));
    if (Number.isFinite(count)) {
      return t('updates.summary.wikiLocApplied', { count });
    }
  }
  // Defensive localization for any legacy/cached raw summaries
  const legacyFiles = /^(\d+)\s+files?$/i.exec(trimmed);
  if (legacyFiles) {
    return t('updates.summary.pendingFiles', { count: Number(legacyFiles[1]) });
  }
  const legacySlash = /^(\d+)\s*\/\s*(\d+)$/.exec(trimmed);
  if (legacySlash) {
    return t('updates.summary.modelsCatalogCounts', {
      providers: Number(legacySlash[1]),
      models: Number(legacySlash[2]),
    });
  }
  return trimmed;
}

function formatByteSize(bytes: number | null | undefined): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) {
    return null;
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatCheckedTime(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function BackgroundUpdateCenterModal({
  defaultModulesExpanded = false,
}: {
  defaultModulesExpanded?: boolean;
} = {}) {
  const { t } = useTranslation('fgaa');
  const modalOpen = useBackgroundUpdateStore((state) => state.modalOpen);
  const closeModal = useBackgroundUpdateStore((state) => state.closeModal);
  const items = useBackgroundUpdateStore((state) => state.items);
  const network = useBackgroundUpdateStore((state) => state.network);
  const preferences = useBackgroundUpdateStore((state) => state.preferences);
  const setPreferences = useBackgroundUpdateStore((state) => state.setPreferences);
  const lastCheckedAt = useBackgroundUpdateStore((state) => state.lastCheckedAt);
  const isCheckingAny = useBackgroundUpdateStore((state) => state.isCheckingAny);
  const checkAll = useBackgroundUpdateStore((state) => state.checkAll);
  const checkOne = useBackgroundUpdateStore((state) => state.checkOne);
  const downloadItem = useBackgroundUpdateStore((state) => state.downloadItem);
  const downloadAllPending = useBackgroundUpdateStore((state) => state.downloadAllPending);

  const [modulesExpanded, setModulesExpanded] = useState(defaultModulesExpanded);
  const [policyExpanded, setPolicyExpanded] = useState(false);

  useEffect(() => {
    if (modalOpen) {
      setModulesExpanded(defaultModulesExpanded);
      setPolicyExpanded(false);
    }
  }, [modalOpen, defaultModulesExpanded]);

  const summary = useMemo(() => summarizeBackgroundUpdates(items), [items]);

  const highlightedIds = useMemo(
    () =>
      BACKGROUND_UPDATE_PROVIDER_IDS.filter((id) => {
        const item = items[id];
        return Boolean(item && isHighlightedInSummary(item));
      }),
    [items],
  );

  const pendingEstimatedSize = useMemo(
    () => formatByteSize(summary.totalEstimatedBytes),
    [summary.totalEstimatedBytes],
  );

  const checkedTimeLabel = useMemo(() => formatCheckedTime(lastCheckedAt), [lastCheckedAt]);

  const policySummaryLabel = useMemo(() => {
    if (preferences.autoDownloadOnUnmetered && preferences.confirmOnMetered) {
      return t('updates.prefs.summaryAutoConfirm');
    }
    if (preferences.autoDownloadOnUnmetered && !preferences.confirmOnMetered) {
      return t('updates.prefs.summaryAutoNoConfirm');
    }
    if (!preferences.autoDownloadOnUnmetered && preferences.confirmOnMetered) {
      return t('updates.prefs.summaryManualConfirm');
    }
    return t('updates.prefs.summaryManualNoConfirm');
  }, [preferences.autoDownloadOnUnmetered, preferences.confirmOnMetered, t]);

  const handleNavigateForReview = (id: BackgroundUpdateProviderId) => {
    closeModal();
    const nav = useShellNavigationStore.getState();
    switch (id) {
      case 'chaldea_data':
      case 'atlas_map_data':
        nav.setPage('chaldea');
        break;
      case 'automation_component':
      case 'avatar_vision':
        useAppStore.getState().setSettingsTargetSection('maintenance');
        nav.setPage('settings');
        break;
      case 'models_dev':
        useAppStore.getState().setSettingsTargetSection('fgaa-ai');
        nav.setPage('settings');
        break;
      case 'ugc_collections':
        nav.setPage('battle');
        break;
      case 'ugc_skills':
        nav.setPage('assistant');
        nav.setAssistantSubTab('skills');
        break;
      case 'wiki_localization':
        useAppStore.getState().setSettingsTargetSection('fgaa-ugc');
        nav.setPage('settings');
        break;
    }
  };

  const renderStatusBadge = (item: BackgroundUpdateItemState) => {
    switch (item.status) {
      case 'up_to_date':
        return (
          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
            <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{t('updates.status.up_to_date')}</span>
          </span>
        );
      case 'completed':
        return (
          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
            <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{t('updates.status.completed')}</span>
          </span>
        );
      case 'available':
        return (
          <span className="inline-flex items-center rounded-full bg-accent/12 px-2 py-0.5 text-[11px] font-medium text-accent">
            {t('updates.status.available')}
          </span>
        );
      case 'awaiting_confirm':
        return (
          <span className="inline-flex items-center rounded-full bg-amber-500/12 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
            {t('updates.status.awaiting_confirm')}
          </span>
        );
      case 'requires_review':
        return (
          <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/12 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
            <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{t('updates.status.requires_review')}</span>
          </span>
        );
      case 'downloading':
        return (
          <span className="inline-flex items-center gap-1 rounded-full bg-accent/12 px-2 py-0.5 font-mono text-[11px] font-medium tabular-nums text-accent">
            <Loader2 className="h-3 w-3 shrink-0 animate-spin" aria-hidden="true" />
            <span>
              {typeof item.progress === 'number'
                ? t('updates.status.downloading', { progress: item.progress })
                : t('updates.status.downloadingIndeterminate')}
            </span>
          </span>
        );
      case 'checking':
        return (
          <span className="inline-flex items-center gap-1 rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] font-medium text-text-secondary">
            <Loader2 className="h-3 w-3 shrink-0 animate-spin text-accent" aria-hidden="true" />
            <span>{t('updates.status.checking')}</span>
          </span>
        );
      case 'error':
        return (
          <span className="inline-flex items-center gap-1 rounded-full bg-error/10 px-2 py-0.5 text-[11px] font-medium text-error">
            <AlertCircle className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{t('updates.status.error')}</span>
          </span>
        );
      default:
        return (
          <span className="inline-flex items-center rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] font-medium text-text-muted">
            {t('updates.status.idle')}
          </span>
        );
    }
  };

  const renderProviderCard = (id: BackgroundUpdateProviderId) => {
    const item = items[id];
    if (!item) return null;

    const isCore = BACKGROUND_UPDATE_PROVIDER_GROUPS[id] === 'core';
    const Icon = PROVIDER_ICONS[id];
    const sizeLabel = formatByteSize(item.estimatedBytes);
    const versionText =
      item.currentVersion && item.availableVersion
        ? t('updates.meta.versionChange', {
            current: item.currentVersion,
            available: item.availableVersion,
          })
        : item.availableVersion
          ? t('updates.meta.versionAvailable', { version: item.availableVersion })
          : item.currentVersion
            ? t('updates.meta.versionCurrent', { version: item.currentVersion })
            : null;
    const summaryText = formatBackgroundUpdateSummary(item.summary, t, {
      currentVersion: item.currentVersion,
      availableVersion: item.availableVersion,
    });

    const canCheckIndividually =
      item.status === 'idle' || item.status === 'up_to_date' || item.status === 'completed';

    return (
      <div
        key={id}
        role="listitem"
        data-testid={`bg-update-card-${id}`}
        className={clsx(
          'border border-border transition-colors',
          isCore
            ? 'rounded-2xl bg-bg-primary/85 p-3.5 space-y-2.5'
            : 'rounded-xl bg-bg-primary/70 px-3 py-2.5 space-y-2',
        )}
      >
        <div className="flex flex-wrap items-start justify-between gap-2.5">
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <span
              className={clsx(
                'inline-flex shrink-0 items-center justify-center',
                isCore ? 'h-9 w-9 rounded-xl' : 'h-8 w-8 rounded-lg',
                item.status === 'downloading' || item.status === 'available'
                  ? 'bg-accent/12 text-accent'
                  : item.status === 'awaiting_confirm' || item.status === 'requires_review'
                    ? 'bg-amber-500/12 text-amber-700 dark:text-amber-300'
                    : item.status === 'error'
                      ? 'bg-error/10 text-error'
                      : item.status === 'completed' || item.status === 'up_to_date'
                        ? 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
                        : 'bg-bg-tertiary text-text-secondary',
              )}
            >
              <Icon className={isCore ? 'h-[18px] w-[18px]' : 'h-4 w-4'} aria-hidden="true" />
            </span>

            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span
                  className={clsx(
                    'break-words text-sm text-text-primary',
                    isCore ? 'font-semibold' : 'font-medium',
                  )}
                >
                  {t(`updates.providers.${id}.title`)}
                </span>
                {renderStatusBadge(item)}
              </div>
              <p className="mt-0.5 break-words text-xs text-text-secondary">
                {t(`updates.providers.${id}.desc`)}
              </p>

              {(versionText ||
                (typeof item.itemCount === 'number' && item.itemCount > 0 && !summaryText) ||
                sizeLabel ||
                summaryText) && (
                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-text-muted">
                  {versionText && (
                    <span className="font-mono tabular-nums text-text-secondary">
                      {versionText}
                    </span>
                  )}
                  {typeof item.itemCount === 'number' && item.itemCount > 0 && !summaryText && (
                    <span>{t('updates.meta.itemCount', { count: item.itemCount })}</span>
                  )}
                  {sizeLabel && (
                    <span className="font-mono tabular-nums">
                      {t('updates.meta.size', { size: sizeLabel })}
                    </span>
                  )}
                  {summaryText && <span className="break-words">{summaryText}</span>}
                </div>
              )}
            </div>
          </div>

          {/* Per-item action */}
          <div className="flex shrink-0 items-center">
            {item.status === 'awaiting_confirm' && (
              <button
                type="button"
                data-testid={`bg-update-action-${id}`}
                onClick={() => void downloadItem(id)}
                className="inline-flex min-h-[40px] sm:min-h-[32px] items-center gap-1.5 rounded-lg accent-action px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <CloudDownload className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{t('updates.actions.confirmDownload')}</span>
              </button>
            )}

            {item.status === 'available' && (
              <button
                type="button"
                data-testid={`bg-update-action-${id}`}
                onClick={() => void downloadItem(id)}
                className="inline-flex min-h-[40px] sm:min-h-[32px] items-center gap-1.5 rounded-lg accent-action px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <CloudDownload className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{t('updates.actions.update')}</span>
              </button>
            )}

            {item.status === 'requires_review' && (
              <button
                type="button"
                data-testid={`bg-update-action-${id}`}
                onClick={() => handleNavigateForReview(id)}
                className="inline-flex min-h-[40px] sm:min-h-[32px] items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-1 text-xs font-medium text-amber-700 transition-colors hover:bg-amber-500/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent dark:text-amber-300"
              >
                <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{t('updates.actions.review')}</span>
              </button>
            )}

            {item.status === 'error' && (
              <button
                type="button"
                data-testid={`bg-update-action-${id}`}
                onClick={() => {
                  if (item.availableVersion) {
                    void downloadItem(id);
                  } else {
                    void checkOne(id);
                  }
                }}
                className="inline-flex min-h-[40px] sm:min-h-[32px] items-center gap-1.5 rounded-lg border border-error/40 bg-error/10 px-3 py-1 text-xs font-medium text-error transition-colors hover:bg-error/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <RefreshCw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{t('updates.actions.retry')}</span>
              </button>
            )}

            {canCheckIndividually && (
              <button
                type="button"
                disabled={isCheckingAny}
                data-testid={`bg-update-action-${id}`}
                onClick={() => void checkOne(id)}
                className="inline-flex min-h-[40px] sm:min-h-[30px] items-center gap-1 rounded-lg border border-border bg-bg-secondary/80 px-2.5 py-1 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50"
              >
                <RefreshCw className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>{t('updates.actions.check')}</span>
              </button>
            )}
          </div>
        </div>

        {/* Smooth Progress Bar */}
        {item.status === 'downloading' && (
          <div className="space-y-1" role="status">
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-bg-tertiary">
              <div
                data-testid={`bg-update-progress-${id}`}
                className="h-full rounded-full bg-accent transition-[width] duration-200"
                style={{
                  width: `${Math.max(4, Math.min(100, item.progress ?? 0))}%`,
                }}
              />
            </div>
            {item.progressDetail && (
              <p className="truncate text-[11px] text-text-muted">{item.progressDetail}</p>
            )}
          </div>
        )}

        {/* Requires Restart Notice */}
        {item.requiresRestart && (
          <div
            role="status"
            data-testid={`bg-update-restart-${id}`}
            className="flex items-center gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] font-medium text-amber-700 dark:text-amber-300"
          >
            <RotateCcw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="break-words">{t('updates.restart.notice')}</span>
          </div>
        )}

        {/* Manual Review Notice */}
        {item.status === 'requires_review' && (
          <div
            role="status"
            className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5 text-[11px] leading-relaxed text-amber-700 break-words dark:text-amber-300"
          >
            {item.reviewReason && KNOWN_REVIEW_REASON_CODES.has(item.reviewReason)
              ? t(`updates.review.${item.reviewReason}`)
              : item.reviewReason || t('updates.review.hint')}
          </div>
        )}

        {/* Error Message */}
        {item.status === 'error' && item.errorMessage && (
          <div
            role="alert"
            className="rounded-lg border border-error/25 bg-error/10 px-2.5 py-1.5 text-[11px] leading-relaxed text-error break-words"
          >
            {item.errorMessage}
          </div>
        )}
      </div>
    );
  };

  return (
    <ModalDialog
      open={modalOpen}
      onClose={closeModal}
      ariaLabel={t('updates.modal.title')}
      mobileVariant="sheet"
      panelClassName="max-w-xl"
      data-testid="bg-update-center-modal"
    >
      {/* Header */}
      <ModalHeader
        title={t('updates.modal.title')}
        subtitle={t('updates.modal.subtitle')}
        badge={
          !network.online ? (
            <span
              data-testid="bg-update-network-badge"
              className="inline-flex items-center gap-1 rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] font-medium text-text-secondary"
            >
              <WifiOff className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>{t('updates.network.offline')}</span>
            </span>
          ) : network.metered ? (
            <span
              data-testid="bg-update-network-badge"
              className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300"
            >
              <Signal className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>
                {preferences.confirmOnMetered
                  ? t('updates.network.meteredConfirm')
                  : t('updates.network.meteredAuto')}
              </span>
            </span>
          ) : (
            <span
              data-testid="bg-update-network-badge"
              className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400"
            >
              <Wifi className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>
                {preferences.autoDownloadOnUnmetered
                  ? t('updates.network.unmeteredAuto')
                  : t('updates.network.unmeteredManual')}
              </span>
            </span>
          )
        }
        rightSlot={
          <button
            type="button"
            disabled={isCheckingAny}
            onClick={() => void checkAll({ force: true })}
            aria-label={isCheckingAny ? t('updates.modal.checking') : t('updates.modal.checkAll')}
            data-testid="bg-update-check-all-btn"
            className="inline-flex min-h-[36px] shrink-0 items-center gap-1.5 rounded-xl border border-border bg-bg-primary px-3 py-1.5 text-xs font-medium text-text-primary transition-colors hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-60"
          >
            {isCheckingAny ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" aria-hidden="true" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span className="hidden sm:inline">
              {isCheckingAny ? t('updates.modal.checking') : t('updates.modal.checkAll')}
            </span>
          </button>
        }
        onClose={closeModal}
        closeLabel={t('updates.modal.close')}
      />

      {/* Scrollable Body */}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3.5 space-y-3">
        {/* Metered / Cellular confirmation warning banner */}
        {network.metered && summary.pendingCount > 0 && (
          <div
            role="alert"
            data-testid="bg-update-metered-banner"
            className="space-y-2.5 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-amber-700 dark:text-amber-300"
          >
            <div className="flex items-start gap-2.5">
              <Signal className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="text-xs font-semibold">{t('updates.metered.title')}</div>
                <p className="text-xs leading-relaxed opacity-90">
                  {pendingEstimatedSize
                    ? t('updates.metered.descWithSize', { size: pendingEstimatedSize })
                    : t('updates.metered.desc')}
                </p>
              </div>
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                data-testid="bg-update-confirm-metered-all-btn"
                onClick={() => void downloadAllPending()}
                className="inline-flex min-h-[40px] sm:min-h-[36px] items-center gap-1.5 rounded-lg accent-action px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <CloudDownload className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{t('updates.metered.confirmAll', { count: summary.pendingCount })}</span>
              </button>
            </div>
          </div>
        )}

        {/* Unmetered batch update bar when multiple items are available manually */}
        {!network.metered && summary.pendingCount > 1 && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-bg-primary/70 px-3 py-2">
            <span className="text-xs text-text-secondary">
              {t('updates.meta.itemCount', { count: summary.pendingCount })}
              {pendingEstimatedSize
                ? ` · ${t('updates.meta.size', { size: pendingEstimatedSize })}`
                : ''}
            </span>
            <button
              type="button"
              onClick={() => void downloadAllPending()}
              className="inline-flex min-h-[40px] sm:min-h-[32px] items-center gap-1.5 rounded-lg accent-action px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <CloudDownload className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{t('updates.actions.downloadAll', { count: summary.pendingCount })}</span>
            </button>
          </div>
        )}

        {/* Primary View: Actionable cards when pending, or compact "All up to date" summary card */}
        {highlightedIds.length > 0 ? (
          <section
            aria-labelledby="bg-update-actionable-heading"
            data-testid="bg-update-actionable-section"
            className="space-y-2.5"
          >
            <div className="flex items-center justify-between gap-2 px-0.5">
              <h4
                id="bg-update-actionable-heading"
                className="text-xs font-semibold uppercase tracking-wider text-text-secondary"
              >
                {t('updates.modal.actionableSectionTitle')}
              </h4>
              <span className="rounded-full bg-accent/12 px-2 py-0.5 font-mono text-[11px] font-semibold tabular-nums text-accent">
                {highlightedIds.length}
              </span>
            </div>
            <div
              role="list"
              aria-label={t('updates.modal.actionableSectionTitle')}
              className="space-y-2.5"
            >
              {highlightedIds.map((id) => renderProviderCard(id))}
            </div>
          </section>
        ) : (
          <div
            data-testid="bg-update-all-clear-card"
            className="flex flex-col gap-3 rounded-2xl border border-border bg-bg-primary/75 p-4 sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="flex min-w-0 items-start gap-3">
              <span
                className={clsx(
                  'inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl',
                  isCheckingAny
                    ? 'bg-accent/12 text-accent'
                    : 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400',
                )}
              >
                {isCheckingAny ? (
                  <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
                ) : (
                  <CheckCircle2 className="h-5 w-5" aria-hidden="true" />
                )}
              </span>
              <div className="min-w-0 space-y-0.5">
                <div className="text-sm font-semibold text-text-primary">
                  {isCheckingAny
                    ? t('updates.modal.checkingAllTitle')
                    : t('updates.modal.emptyActionableTitle')}
                </div>
                <p className="text-xs leading-relaxed text-text-secondary">
                  {isCheckingAny
                    ? t('updates.modal.checkingAllDesc')
                    : t('updates.modal.allClearSummary', {
                        count: BACKGROUND_UPDATE_PROVIDER_IDS.length,
                      })}
                </p>
                {!isCheckingAny && summary.completedCount > 0 && (
                  <p className="text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                    {t('updates.modal.allClearUpdatedNote', { count: summary.completedCount })}
                  </p>
                )}
              </div>
            </div>

            <button
              type="button"
              disabled={isCheckingAny}
              data-testid="bg-update-summary-check-all-btn"
              onClick={() => void checkAll({ force: true })}
              className="inline-flex min-h-[40px] sm:min-h-[36px] shrink-0 items-center justify-center gap-1.5 rounded-xl accent-action px-3.5 py-1.5 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-60"
            >
              {isCheckingAny ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>
                {isCheckingAny ? t('updates.modal.checking') : t('updates.modal.checkAllCta')}
              </span>
            </button>
          </div>
        )}

        {/* Collapsible All 8 Data Modules Disclosure (preserves per-module check & update) */}
        <div className="overflow-hidden rounded-xl border border-border bg-bg-tertiary/35">
          <button
            type="button"
            aria-expanded={modulesExpanded}
            aria-controls="bg-update-all-modules-panel"
            data-testid="bg-update-all-modules-toggle"
            onClick={() => setModulesExpanded((prev) => !prev)}
            className="flex min-h-[44px] sm:min-h-[40px] w-full items-center justify-between gap-2 px-3 py-2 text-left transition-colors hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
          >
            <span className="inline-flex min-w-0 items-center gap-2">
              <Layers
                className="h-3.5 w-3.5 shrink-0 text-text-secondary"
                aria-hidden="true"
              />
              <span className="truncate text-xs font-semibold text-text-primary">
                {modulesExpanded
                  ? t('updates.modal.hideAllModules')
                  : t('updates.modal.viewAllModules')}
              </span>
            </span>
            <span className="inline-flex shrink-0 items-center gap-2">
              <span className="rounded-full border border-border/70 bg-bg-secondary px-2 py-0.5 font-mono text-[11px] font-medium tabular-nums text-text-secondary">
                {t('updates.modal.modulesCount', { count: BACKGROUND_UPDATE_PROVIDER_IDS.length })}
              </span>
              <ChevronDown
                className={clsx(
                  'h-4 w-4 shrink-0 text-text-secondary transition-transform duration-150',
                  modulesExpanded && 'rotate-180',
                )}
                aria-hidden="true"
              />
            </span>
          </button>

          {modulesExpanded && (
            <div
              id="bg-update-all-modules-panel"
              data-testid="bg-update-all-modules-panel"
              className="space-y-4 border-t border-border/70 p-3"
            >
              <section
                aria-labelledby="bg-update-group-core-heading"
                data-testid="bg-update-group-core"
                className="space-y-2"
              >
                <div className="flex items-center justify-between gap-2 px-0.5">
                  <h4
                    id="bg-update-group-core-heading"
                    className="text-xs font-semibold uppercase tracking-wider text-text-secondary"
                  >
                    {t('updates.modal.groups.core')}
                  </h4>
                  <span className="rounded-full bg-bg-tertiary px-2 py-0.5 font-mono text-[11px] font-medium tabular-nums text-text-muted">
                    {CORE_PROVIDER_IDS.length}
                  </span>
                </div>
                <div
                  role="list"
                  aria-label={t('updates.modal.groups.core')}
                  className="space-y-2.5"
                >
                  {CORE_PROVIDER_IDS.map((id) => renderProviderCard(id))}
                </div>
              </section>

              <section
                aria-labelledby="bg-update-group-extension-heading"
                data-testid="bg-update-group-extension"
                className="space-y-2"
              >
                <div className="flex items-center justify-between gap-2 px-0.5">
                  <h4
                    id="bg-update-group-extension-heading"
                    className="text-xs font-semibold uppercase tracking-wider text-text-secondary"
                  >
                    {t('updates.modal.groups.extension')}
                  </h4>
                  <span className="rounded-full bg-bg-tertiary px-2 py-0.5 font-mono text-[11px] font-medium tabular-nums text-text-muted">
                    {EXTENSION_PROVIDER_IDS.length}
                  </span>
                </div>
                <div
                  role="list"
                  aria-label={t('updates.modal.groups.extension')}
                  className="space-y-2"
                >
                  {EXTENSION_PROVIDER_IDS.map((id) => renderProviderCard(id))}
                </div>
              </section>
            </div>
          )}
        </div>

        {/* Collapsible Download Policy Card (collapsed by default inside scrollable body) */}
        <div className="overflow-hidden rounded-xl border border-border bg-bg-tertiary/40">
          <button
            type="button"
            aria-expanded={policyExpanded}
            aria-controls="bg-update-policy-panel"
            data-testid="bg-update-policy-toggle"
            onClick={() => setPolicyExpanded((prev) => !prev)}
            className="flex min-h-[44px] sm:min-h-[40px] w-full items-center justify-between gap-2 px-3 py-2 text-left transition-colors hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
          >
            <span className="inline-flex min-w-0 items-center gap-2">
              <SlidersHorizontal
                className="h-3.5 w-3.5 shrink-0 text-text-secondary"
                aria-hidden="true"
              />
              <span className="truncate text-xs font-semibold text-text-primary">
                {t('updates.prefs.title')}
              </span>
            </span>
            <span className="inline-flex shrink-0 items-center gap-2">
              <span className="rounded-full border border-border/70 bg-bg-secondary px-2 py-0.5 text-[11px] font-medium text-text-secondary">
                {policySummaryLabel}
              </span>
              <ChevronDown
                className={clsx(
                  'h-4 w-4 shrink-0 text-text-secondary transition-transform duration-150',
                  policyExpanded && 'rotate-180',
                )}
                aria-hidden="true"
              />
            </span>
          </button>

          {policyExpanded && (
            <div
              id="bg-update-policy-panel"
              data-testid="bg-update-policy-body"
              className="space-y-2.5 border-t border-border/70 px-3 py-2.5"
            >
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium text-text-primary">
                    {t('updates.prefs.autoUnmetered')}
                  </div>
                  <p className="text-[11px] text-text-muted">
                    {t('updates.prefs.autoUnmeteredHint')}
                  </p>
                </div>
                <SwitchButton
                  value={preferences.autoDownloadOnUnmetered}
                  onChange={(value) => setPreferences({ autoDownloadOnUnmetered: value })}
                  aria-label={t('updates.prefs.autoUnmetered')}
                />
              </div>

              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium text-text-primary">
                    {t('updates.prefs.confirmMetered')}
                  </div>
                  <p className="text-[11px] text-text-muted">
                    {t('updates.prefs.confirmMeteredHint')}
                  </p>
                </div>
                <SwitchButton
                  value={preferences.confirmOnMetered}
                  onChange={(value) => setPreferences({ confirmOnMetered: value })}
                  aria-label={t('updates.prefs.confirmMetered')}
                />
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Compact Docked Footer */}
      <ModalFooter className="flex-wrap justify-between py-2.5">
        <span className="text-[11px] text-text-muted">
          {checkedTimeLabel
            ? t('updates.modal.lastChecked', { time: checkedTimeLabel })
            : t('updates.modal.neverChecked')}
        </span>
        <button
          type="button"
          onClick={closeModal}
          className="inline-flex min-h-[40px] sm:min-h-[36px] items-center justify-center rounded-xl accent-action px-4 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          {t('updates.modal.done')}
        </button>
      </ModalFooter>
    </ModalDialog>
  );
}
