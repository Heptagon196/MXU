import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, CloudDownload, Loader2, RefreshCw } from 'lucide-react';
import clsx from 'clsx';
import {
  summarizeBackgroundUpdates,
  useBackgroundUpdateStore,
} from './backgroundUpdateStore';

export function BackgroundUpdateTopBarButton({
  compact = false,
  alwaysVisible = false,
}: {
  compact?: boolean;
  alwaysVisible?: boolean;
}) {
  const { t } = useTranslation('fgaa');
  const items = useBackgroundUpdateStore((state) => state.items);
  const isCheckingAny = useBackgroundUpdateStore((state) => state.isCheckingAny);
  const openModal = useBackgroundUpdateStore((state) => state.openModal);

  const summary = useMemo(() => summarizeBackgroundUpdates(items), [items]);

  if (!summary.visible && !alwaysVisible) {
    return null;
  }

  if (!summary.visible) {
    const idleAriaLabel = t('updates.topbar.openCenter');
    return (
      <button
        type="button"
        data-testid="bg-update-topbar-btn"
        data-state="idle"
        onClick={openModal}
        aria-label={idleAriaLabel}
        title={compact ? undefined : idleAriaLabel}
        className={clsx(
          'inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-xl border border-border/80 bg-bg-primary/80 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
          compact ? 'h-10 w-10 min-h-[40px]' : 'min-h-[36px] gap-1.5 px-3 py-1.5',
        )}
      >
        <RefreshCw
          className={clsx(
            'shrink-0',
            compact ? 'h-4 w-4' : 'h-3.5 w-3.5',
            isCheckingAny && 'animate-spin text-accent',
          )}
          aria-hidden="true"
        />
        {!compact && (
          <span>
            {isCheckingAny ? t('updates.topbar.checkingLabel') : t('updates.topbar.idleLabel')}
          </span>
        )}
      </button>
    );
  }

  const isDownloading = summary.downloadingCount > 0;
  const hasPendingOrReview = summary.pendingCount > 0 || summary.reviewCount > 0;
  const isErrorOnly = !isDownloading && !hasPendingOrReview && summary.errorCount > 0;
  const badgeCount = summary.pendingCount + summary.reviewCount;
  const activeState = isDownloading
    ? 'downloading'
    : isErrorOnly
      ? 'error'
      : summary.pendingCount > 0
        ? 'pending'
        : 'review';

  const ariaLabel = isDownloading
    ? t('updates.topbar.downloadingAria', {
        count: summary.downloadingCount,
        progress: summary.averageProgress,
      })
    : isErrorOnly
      ? t('updates.topbar.errorAria', { count: summary.errorCount })
      : summary.pendingCount > 0
        ? t('updates.topbar.pendingAria', { count: badgeCount })
        : t('updates.topbar.reviewAria', { count: summary.reviewCount });

  return (
    <button
      type="button"
      data-testid="bg-update-topbar-btn"
      data-state={activeState}
      onClick={openModal}
      aria-label={ariaLabel}
      title={compact ? undefined : ariaLabel}
      className={clsx(
        'inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl border text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
        compact ? 'min-h-[40px] px-2.5 py-1.5' : 'min-h-[36px] px-3 py-1.5',
        isErrorOnly
          ? 'border-error/30 bg-error/10 text-error hover:bg-error/15'
          : 'border-accent/30 bg-accent/12 text-accent hover:bg-accent/18',
      )}
    >
      {isDownloading ? (
        <>
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
          <span className="font-mono tabular-nums">
            {compact
              ? t('updates.topbar.downloadingShort', { progress: summary.averageProgress })
              : t('updates.topbar.downloading', { progress: summary.averageProgress })}
          </span>
        </>
      ) : isErrorOnly ? (
        <>
          <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          {!compact && <span>{t('updates.topbar.errorLabel')}</span>}
          <span className="inline-flex min-w-[18px] items-center justify-center rounded-full border border-error/40 bg-error/15 px-1.5 py-0.5 font-mono text-[11px] font-semibold leading-none tabular-nums text-error">
            {summary.errorCount}
          </span>
        </>
      ) : (
        <>
          <CloudDownload className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          {!compact && (
            <span>
              {summary.pendingCount > 0
                ? t('updates.topbar.pendingLabel')
                : t('updates.topbar.reviewLabel')}
            </span>
          )}
          <span className="inline-flex min-w-[18px] items-center justify-center rounded-full accent-action px-1.5 py-0.5 font-mono text-[11px] font-semibold leading-none tabular-nums">
            {badgeCount}
          </span>
        </>
      )}
    </button>
  );
}
