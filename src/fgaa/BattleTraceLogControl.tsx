import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, RefreshCw, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import {
  SettingsControlRow,
  settingsSecondaryButtonClass,
} from '@/components/settings/SettingsPrimitives';
import {
  clearBattleTraceLogs,
  formatBattleTraceBytes,
  getBattleTraceStats,
  isBattleTraceNativeAvailable,
  type BattleTraceStats,
} from './battleTraceLogs';

export function BattleTraceLogControl() {
  const { t } = useTranslation('fgaa');
  const native = isBattleTraceNativeAvailable();
  const [stats, setStats] = useState<BattleTraceStats | null>(null);
  const [loading, setLoading] = useState(native);
  const [clearing, setClearing] = useState(false);
  const [error, setError] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const requestSeqRef = useRef(0);

  const refreshStats = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    if (!isBattleTraceNativeAvailable()) {
      setStats(null);
      setLoading(false);
      setError(false);
      return;
    }
    setLoading(true);
    setError(false);
    try {
      const next = await getBattleTraceStats();
      if (seq !== requestSeqRef.current) return;
      setStats(next);
    } catch {
      if (seq !== requestSeqRef.current) return;
      setError(true);
    } finally {
      if (seq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void refreshStats();
    return () => {
      requestSeqRef.current += 1;
    };
  }, [refreshStats]);

  const handleConfirmClear = async () => {
    setConfirmOpen(false);
    setClearing(true);
    requestSeqRef.current += 1;
    try {
      const result = await clearBattleTraceLogs();
      toast.success(
        t('globals.battleTrace.clearedToast', {
          count: result.deletedFiles,
          size: formatBattleTraceBytes(result.freedBytes),
        }),
      );
      await refreshStats();
    } catch {
      toast.error(t('globals.battleTrace.clearFailedToast'));
    } finally {
      setClearing(false);
    }
  };

  const hasData = Boolean(
    stats && (stats.traceFileCount > 0 || stats.screenshotCount > 0 || stats.totalBytes > 0),
  );
  const formattedSize = formatBattleTraceBytes(stats?.totalBytes ?? 0);

  return (
    <>
      <SettingsControlRow
        stacked
        title={t('globals.battleTrace.title')}
        subtitle={t('globals.battleTrace.hint')}
        control={
          <div
            className="flex flex-wrap items-center justify-between gap-2.5 pt-1"
            data-testid="battle-trace-log-control"
          >
            <div className="min-w-0 flex-1">
              {!native ? (
                <p className="text-xs text-text-muted">{t('globals.battleTrace.nativeOnly')}</p>
              ) : loading ? (
                <div role="status" className="inline-flex items-center gap-1.5 text-xs text-text-secondary">
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" />
                  <span>{t('globals.battleTrace.loading')}</span>
                </div>
              ) : error ? (
                <div role="alert" className="flex flex-wrap items-center gap-2 text-xs text-error">
                  <span>{t('globals.battleTrace.loadError')}</span>
                  <button
                    type="button"
                    onClick={() => void refreshStats()}
                    data-testid="battle-trace-retry-btn"
                    className="inline-flex min-h-10 items-center rounded-lg px-2 font-medium underline hover:bg-error/10 hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    {t('globals.battleTrace.retry')}
                  </button>
                </div>
              ) : hasData && stats ? (
                <p
                  className="text-xs font-mono tabular-nums text-text-secondary break-words"
                  title={stats.directory || undefined}
                  data-testid="battle-trace-stats"
                >
                  {t('globals.battleTrace.statsSummary', {
                    files: stats.traceFileCount,
                    screenshots: stats.screenshotCount,
                    size: formattedSize,
                  })}
                </p>
              ) : (
                <p className="text-xs text-text-muted" data-testid="battle-trace-stats">
                  {t('globals.battleTrace.empty')}
                </p>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-2">
              {native && (
                <button
                  type="button"
                  aria-label={t('globals.battleTrace.refreshAria')}
                  title={t('globals.battleTrace.refreshAria')}
                  disabled={loading || clearing}
                  onClick={() => void refreshStats()}
                  data-testid="battle-trace-refresh-btn"
                  className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border bg-bg-primary text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
                </button>
              )}
              <button
                type="button"
                disabled={!native || loading || clearing || error || !hasData}
                onClick={() => setConfirmOpen(true)}
                data-testid="battle-trace-clear-btn"
                className={`${settingsSecondaryButtonClass} ${
                  hasData && native && !error
                    ? 'border-error/30 text-error hover:bg-error/10'
                    : ''
                }`}
              >
                {clearing ? (
                  <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                ) : (
                  <Trash2 className="h-4 w-4 shrink-0" />
                )}
                <span>
                  {clearing ? t('globals.battleTrace.clearing') : t('globals.battleTrace.clearButton')}
                </span>
              </button>
            </div>
          </div>
        }
      />

      <ConfirmDialog
        open={confirmOpen}
        destructive
        title={t('globals.battleTrace.clearConfirmTitle')}
        message={t('globals.battleTrace.clearConfirmDesc', {
          files: stats?.traceFileCount ?? 0,
          screenshots: stats?.screenshotCount ?? 0,
          size: formattedSize,
        })}
        confirmText={t('globals.battleTrace.clearConfirmAction')}
        cancelText={t('globals.battleTrace.clearCancel')}
        onConfirm={() => void handleConfirmClear()}
        onCancel={() => setConfirmOpen(false)}
      />
    </>
  );
}
