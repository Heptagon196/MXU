import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Database,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import {
  SettingsControlRow,
  SettingsPaneLayout,
  SettingsSectionBlock,
  settingsSecondaryButtonClass,
} from '@/components/settings/SettingsPrimitives';
import { sharedTelemetryStore, type TelemetryStore } from './telemetryStore';
import type { TelemetryClearScope, TelemetryStorageStats } from './types';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function DataPrivacySettingsSection({
  store = sharedTelemetryStore,
}: {
  store?: TelemetryStore;
}) {
  const { t, i18n } = useTranslation('fgaa');
  const [stats, setStats] = useState<TelemetryStorageStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmScope, setConfirmScope] = useState<TelemetryClearScope | null>(null);

  const loadStats = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      await store.hydrate(true);
      const next = await store.getStorageStats();
      setStats(next);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, [store]);

  useEffect(() => {
    void loadStats();
    const unsub = store.subscribe(() => {
      setStats(store.getCachedStorageStats());
    });
    return unsub;
  }, [loadStats, store]);

  const handleConfirmClear = async () => {
    if (!confirmScope || busy) return;
    const scope = confirmScope;
    setConfirmScope(null);
    setBusy(true);
    try {
      const next = await store.clear(scope);
      setStats(next);
      if (scope === 'runs') {
        toast.success(t('telemetry.privacy.clearedRunsToast'));
      } else if (scope === 'liquidity') {
        toast.success(t('telemetry.privacy.clearedLiquidityToast'));
      } else {
        toast.success(t('telemetry.privacy.clearedAllToast'));
      }
    } catch {
      toast.error(t('telemetry.privacy.clearFailedToast'));
    } finally {
      setBusy(false);
    }
  };

  const totalBytes = (stats?.runsBytes ?? 0) + (stats?.liquidityBytes ?? 0);
  const formattedUpdated = stats?.lastUpdatedAt
    ? new Intl.DateTimeFormat(i18n.language, {
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(new Date(stats.lastUpdatedAt))
    : t('telemetry.privacy.neverUpdated');

  const confirmDialogCopy = (() => {
    if (!confirmScope) return null;
    if (confirmScope === 'runs') {
      return {
        title: t('telemetry.privacy.confirmRunsTitle'),
        message: t('telemetry.privacy.confirmRunsMessage', {
          runs: stats?.runCount ?? 0,
          rollups: stats?.rollupCount ?? 0,
        }),
      };
    }
    if (confirmScope === 'liquidity') {
      return {
        title: t('telemetry.privacy.confirmLiquidityTitle'),
        message: t('telemetry.privacy.confirmLiquidityMessage', {
          draws: stats?.independentDrawCount ?? 0,
        }),
      };
    }
    return {
      title: t('telemetry.privacy.confirmAllTitle'),
      message: t('telemetry.privacy.confirmAllMessage', {
        runs: stats?.runCount ?? 0,
        rollups: stats?.rollupCount ?? 0,
        draws: stats?.independentDrawCount ?? 0,
        size: formatBytes(totalBytes),
      }),
    };
  })();

  const hasRuns = (stats?.runCount ?? 0) > 0 || (stats?.rollupCount ?? 0) > 0;
  const hasLiquidity = (stats?.independentDrawCount ?? 0) > 0 || (stats?.liquidityBytes ?? 0) > 0;
  const hasAny = hasRuns || hasLiquidity;

  return (
    <SettingsPaneLayout>
      <div data-testid="fgaa-data-privacy-settings" className="space-y-4">
        {/* Privacy Guarantee & Overview */}
        <SettingsSectionBlock
          title={t('telemetry.privacy.sectionTitle')}
          description={t('telemetry.privacy.sectionDesc')}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-success/30 bg-success/12 px-2.5 py-1 text-xs font-medium text-success">
              <ShieldCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{t('telemetry.privacy.guaranteeBadge')}</span>
            </span>
            <button
              type="button"
              aria-label={t('telemetry.privacy.refreshAria')}
              title={t('telemetry.privacy.refreshAria')}
              disabled={loading || busy}
              onClick={() => void loadStats()}
              className="inline-flex h-10 w-10 items-center justify-center rounded-xl border border-border bg-bg-primary text-text-secondary hover:bg-bg-hover hover:text-text-primary disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>

          {loading && !stats ? (
            <div role="status" className="flex items-center gap-2 px-4 py-3 text-xs text-text-secondary">
              <Loader2 className="h-4 w-4 animate-spin text-accent" />
              <span>{t('telemetry.privacy.loading')}</span>
            </div>
          ) : error ? (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs text-error"
            >
              <span>{t('telemetry.privacy.loadError')}</span>
              <button
                type="button"
                onClick={() => void loadStats()}
                className={settingsSecondaryButtonClass}
              >
                {t('telemetry.privacy.retry')}
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-3 p-4 sm:grid-cols-4">
              <div className="rounded-xl border border-border bg-bg-primary p-3 space-y-1">
                <div className="text-[11px] text-text-secondary">
                  {t('telemetry.privacy.runCountLabel')}
                </div>
                <div
                  data-testid="privacy-stat-runs"
                  className="text-base font-semibold font-mono tabular-nums text-text-primary"
                >
                  {stats?.runCount ?? 0}
                </div>
              </div>
              <div className="rounded-xl border border-border bg-bg-primary p-3 space-y-1">
                <div className="text-[11px] text-text-secondary">
                  {t('telemetry.privacy.rollupCountLabel')}
                </div>
                <div
                  data-testid="privacy-stat-rollups"
                  className="text-base font-semibold font-mono tabular-nums text-text-primary"
                >
                  {stats?.rollupCount ?? 0}
                </div>
              </div>
              <div className="rounded-xl border border-border bg-bg-primary p-3 space-y-1">
                <div className="text-[11px] text-text-secondary">
                  {t('telemetry.privacy.drawCountLabel')}
                </div>
                <div
                  data-testid="privacy-stat-draws"
                  className="text-base font-semibold font-mono tabular-nums text-text-primary"
                >
                  {stats?.independentDrawCount ?? 0}
                </div>
              </div>
              <div className="rounded-xl border border-border bg-bg-primary p-3 space-y-1">
                <div className="text-[11px] text-text-secondary">
                  {t('telemetry.privacy.storageSizeLabel')}
                </div>
                <div
                  data-testid="privacy-stat-bytes"
                  className="text-base font-semibold font-mono tabular-nums text-text-primary"
                >
                  {formatBytes(totalBytes)}
                </div>
              </div>
            </div>
          )}

          <div className="flex items-center justify-between gap-2 px-4 py-2.5 text-xs text-text-secondary">
            <span className="flex items-center gap-1.5">
              <Database className="h-3.5 w-3.5 shrink-0 text-text-muted" aria-hidden="true" />
              <span>{t('telemetry.privacy.lastUpdatedLabel')}</span>
            </span>
            <span className="font-mono tabular-nums text-text-primary">{formattedUpdated}</span>
          </div>
        </SettingsSectionBlock>

        {/* One-click Clear Controls */}
        <SettingsSectionBlock
          title={t('telemetry.privacy.clearSectionTitle')}
          description={t('telemetry.privacy.clearSectionDesc')}
        >
          <SettingsControlRow
            title={t('telemetry.privacy.clearRunsBtn')}
            subtitle={t('telemetry.privacy.clearRunsDesc')}
            control={
              <button
                type="button"
                data-testid="privacy-clear-runs-btn"
                disabled={busy || !hasRuns}
                onClick={() => setConfirmScope('runs')}
                className={settingsSecondaryButtonClass}
              >
                <Trash2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{t('telemetry.privacy.clearRunsBtn')}</span>
              </button>
            }
          />
          <SettingsControlRow
            title={t('telemetry.privacy.clearLiquidityBtn')}
            subtitle={t('telemetry.privacy.clearLiquidityDesc')}
            control={
              <button
                type="button"
                data-testid="privacy-clear-liquidity-btn"
                disabled={busy || !hasLiquidity}
                onClick={() => setConfirmScope('liquidity')}
                className={settingsSecondaryButtonClass}
              >
                <Trash2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{t('telemetry.privacy.clearLiquidityBtn')}</span>
              </button>
            }
          />
          <SettingsControlRow
            title={t('telemetry.privacy.clearAllBtn')}
            subtitle={t('telemetry.privacy.clearAllDesc')}
            control={
              <button
                type="button"
                data-testid="privacy-clear-all-btn"
                disabled={busy || !hasAny}
                onClick={() => setConfirmScope('all')}
                className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl border border-error/40 bg-error/10 px-3.5 py-2 text-xs font-semibold text-error transition-colors hover:bg-error/15 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <Trash2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{t('telemetry.privacy.clearAllBtn')}</span>
              </button>
            }
          />
        </SettingsSectionBlock>
      </div>

      <ConfirmDialog
        open={Boolean(confirmScope && confirmDialogCopy)}
        title={confirmDialogCopy?.title ?? ''}
        message={confirmDialogCopy?.message}
        confirmText={t('telemetry.privacy.confirmAction')}
        cancelText={t('telemetry.privacy.cancel')}
        destructive
        confirmDisabled={busy}
        zIndexClass="z-50"
        onCancel={() => setConfirmScope(null)}
        onConfirm={() => void handleConfirmClear()}
      />
    </SettingsPaneLayout>
  );
}
