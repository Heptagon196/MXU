import { useCallback, useEffect, useRef, useState } from 'react';
import { FolderOpen, Loader2, RefreshCw, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import {
  SettingsControlRow,
  settingsSecondaryButtonClass,
} from '@/components/settings/SettingsPrimitives';
import {
  chooseBattleTraceDirectory,
  clearBattleTraceLogs,
  formatBattleTraceBytes,
  getBattleTraceStats,
  isBattleTraceNativeAvailable,
  type BattleTraceStats,
} from './battleTraceLogs';

interface BattleTraceLogControlProps {
  android?: boolean;
  debugMode?: boolean;
  debugEnableNonce?: number;
  forceNativeForTest?: boolean;
  initialStatsForTest?: BattleTraceStats | null;
  initialErrorForTest?: boolean;
}

export function BattleTraceLogControl({
  android = false,
  debugMode = false,
  debugEnableNonce = 0,
  forceNativeForTest,
  initialStatsForTest,
  initialErrorForTest = false,
}: BattleTraceLogControlProps) {
  const { t } = useTranslation('fgaa');
  const native = forceNativeForTest ?? isBattleTraceNativeAvailable();
  const [stats, setStats] = useState<BattleTraceStats | null>(initialStatsForTest ?? null);
  const [loading, setLoading] = useState(
    initialStatsForTest === undefined && !initialErrorForTest && native,
  );
  const [clearing, setClearing] = useState(false);
  const [choosingDir, setChoosingDir] = useState(false);
  const [error, setError] = useState(initialErrorForTest);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [promptDirOpen, setPromptDirOpen] = useState(false);
  const requestSeqRef = useRef(0);
  const lastPromptNonceRef = useRef(0);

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
    if (initialStatsForTest !== undefined || initialErrorForTest) return;
    void refreshStats();
    return () => {
      requestSeqRef.current += 1;
    };
  }, [refreshStats, initialStatsForTest, initialErrorForTest]);

  // When enabling debug_mode on Android while still using app-private storage, offer to pick
  // a shared FGA folder (e.g. Download/FGAA) via Android SAF so Release builds can view logs.
  useEffect(() => {
    if (!native || !android) return;
    if (debugEnableNonce <= 0 || debugEnableNonce === lastPromptNonceRef.current) return;
    if (loading || stats === null) return;
    lastPromptNonceRef.current = debugEnableNonce;
    if (!stats.usingCustomDirectory) {
      setPromptDirOpen(true);
    }
  }, [android, debugEnableNonce, loading, native, stats]);

  const handleChooseDirectory = async () => {
    setPromptDirOpen(false);
    setChoosingDir(true);
    try {
      const changed = await chooseBattleTraceDirectory(false);
      if (changed) {
        toast.success(t('globals.battleTrace.dirSelectedToast'));
        await refreshStats();
      }
    } catch {
      toast.error(t('globals.battleTrace.dirSelectFailedToast'));
    } finally {
      setChoosingDir(false);
    }
  };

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
  const busy = loading || clearing || choosingDir;
  const showFullControls = debugMode || hasData || error;

  return (
    <>
      {!showFullControls ? (
        <div
          data-testid="battle-trace-compact-row"
          className="flex min-h-[44px] flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs"
        >
          <span className="font-medium text-text-secondary">{t('globals.battleTrace.title')}</span>
          {loading ? (
            <span role="status" className="inline-flex items-center gap-1.5 text-text-muted">
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" aria-hidden="true" />
              <span>{t('globals.battleTrace.loading')}</span>
            </span>
          ) : (
            <span data-testid="battle-trace-compact-hint" className="text-text-muted">
              {native ? t('globals.battleTrace.compactIdleHint') : t('globals.battleTrace.nativeOnly')}
            </span>
          )}
        </div>
      ) : (
        <SettingsControlRow
          stacked
          title={t('globals.battleTrace.title')}
          subtitle={t('globals.battleTrace.hint')}
          control={
            <div
              className="flex flex-wrap items-center justify-between gap-2.5 pt-1"
              data-testid="battle-trace-log-control"
            >
              <div className="min-w-0 flex-1 space-y-1">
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
                {native && !loading && !error && stats?.directory && (
                  <p
                    className="text-[11px] font-mono text-text-muted break-all"
                    data-testid="battle-trace-dir"
                  >
                    {t('globals.battleTrace.directoryLabel', { path: stats.directory })}
                  </p>
                )}
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {native && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleChooseDirectory()}
                    data-testid="battle-trace-choose-dir-btn"
                    className={settingsSecondaryButtonClass}
                  >
                    {choosingDir ? (
                      <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                    ) : (
                      <FolderOpen className="h-4 w-4 shrink-0" />
                    )}
                    <span>{t('globals.battleTrace.chooseDirectoryButton')}</span>
                  </button>
                )}
                {native && (
                  <button
                    type="button"
                    aria-label={t('globals.battleTrace.refreshAria')}
                    title={t('globals.battleTrace.refreshAria')}
                    disabled={busy}
                    onClick={() => void refreshStats()}
                    data-testid="battle-trace-refresh-btn"
                    className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border bg-bg-primary text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
                  </button>
                )}
                <button
                  type="button"
                  disabled={!native || busy || error || !hasData}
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
      )}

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

      <ConfirmDialog
        open={promptDirOpen}
        title={t('globals.battleTrace.dirPromptTitle')}
        message={t('globals.battleTrace.dirPromptDesc')}
        confirmText={t('globals.battleTrace.dirPromptConfirm')}
        cancelText={t('globals.battleTrace.dirPromptLater')}
        onConfirm={() => void handleChooseDirectory()}
        onCancel={() => setPromptDirOpen(false)}
      />
    </>
  );
}
