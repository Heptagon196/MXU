import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { FolderOpen, Smartphone, ShieldAlert } from 'lucide-react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import {
  SettingsCollapsibleCard,
  SettingsSectionBlock,
  SettingsSwitchRow,
  settingsInputClass,
  settingsPrimaryButtonClass,
  settingsSecondaryButtonClass,
} from '@/components/settings/SettingsPrimitives';
import { useAppStore } from '@/stores/appStore';
import { useFgaaRuntimeStore } from '@/stores/fgaaRuntimeStore';
import { useAndroidConnectionStore } from '@/fgaa/androidConnection';
import { useShellNavigationStore } from '@/fgaa/shellNavigationStore';
import { isTauri } from '@/utils/paths';
import { startVisibilityAwarePolling } from '@/utils/visibilityPolling';
import {
  checkAutomationResourceUpdate,
  exportAndroidDiagnostics,
  fetchAndroidComponentVersions,
  fetchScreensaverStatus,
  fetchVirtualCaptureDiagnostics,
  fetchWebViewReclaimStatus,
  repairAutomationResources,
  rollbackAutomationResources,
  setWebViewReclaimEnabled,
  startScreensaver,
  stopScreensaver,
} from './androidRuntimeBridge';
import {
  captureHealthStates,
  evaluateResourceRepairUiState,
  formatFrameAgeMs,
  type AndroidComponentVersions,
  type AndroidDiagnosticsSummary,
  type DecodedCaptureHealthState,
  type ResourceUpdateCheckViewModel,
  type ScreensaverViewModel,
  type VirtualCaptureDiagnosticsViewModel,
  type WebViewReclaimStatusViewModel,
} from './androidRuntimeDiagnostics';

type LocalInputFaultSnapshot = {
  enabled: boolean;
  heldContacts?: number;
  pending?: boolean;
  fault?: string;
};

const KNOWN_RECOVERY_ACTIONS = [
  'NONE',
  'REGRANT_PERMISSION',
  'RECONNECT_SERVICE',
  'RELAUNCH_GAME',
  'REBUILD_CAPTURE',
] as const;

export function formatCaptureHealthLabel(
  healthState: DecodedCaptureHealthState | string | null | undefined,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  const normalized =
    typeof healthState === 'string' &&
    (captureHealthStates as readonly string[]).includes(healthState)
      ? healthState
      : 'UNKNOWN';
  return t(`androidRuntimePanel.healthStates.${normalized}`);
}

export function formatRecoveryActionLabel(
  recoveryAction: string | null | undefined,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  const normalized =
    typeof recoveryAction === 'string' &&
    (KNOWN_RECOVERY_ACTIONS as readonly string[]).includes(recoveryAction)
      ? recoveryAction
      : 'NONE';
  return t(`androidRuntimePanel.recoveryActions.${normalized}`);
}

function openHomeConnectionWizard(): void {
  useShellNavigationStore.getState().setPage('automation');
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  let attempts = 0;
  const tryOpen = () => {
    const trigger = document.getElementById('fgaa-connection-capsule');
    if (trigger instanceof HTMLButtonElement) {
      trigger.click();
      return;
    }
    attempts += 1;
    if (attempts < 12) {
      window.setTimeout(tryOpen, 50);
    }
  };
  window.setTimeout(tryOpen, 40);
}

export function AndroidRuntimeStatusPanel({
  mode = 'all',
  diagnosticsExtra,
  defaultDiagnosticsOpen = false,
  defaultVersionDetailsOpen = false,
  defaultRepairOpen = false,
  initialCaptureForTest,
  initialInputFaultForTest,
  initialVersionsForTest,
}: {
  mode?: 'runtime' | 'maintenance' | 'all';
  diagnosticsExtra?: ReactNode;
  defaultDiagnosticsOpen?: boolean;
  defaultVersionDetailsOpen?: boolean;
  defaultRepairOpen?: boolean;
  initialCaptureForTest?: VirtualCaptureDiagnosticsViewModel | null;
  initialInputFaultForTest?: LocalInputFaultSnapshot | null;
  initialVersionsForTest?: AndroidComponentVersions | null;
}) {
  const { t } = useTranslation('fgaa');
  const instanceId = useAppStore((state) => state.activeInstanceId);
  const connectionOwnerId = useAndroidConnectionStore((state) => state.ownerId);
  const latestRun = useFgaaRuntimeStore((state) => {
    const runs = instanceId ? state.instances[instanceId] : undefined;
    return runs?.[runs.length - 1];
  });
  const taskRunning = latestRun?.status === 'running' || latestRun?.status === 'paused';

  const [capture, setCapture] = useState<VirtualCaptureDiagnosticsViewModel | null>(
    initialCaptureForTest ?? null,
  );
  const [inputFault, setInputFault] = useState<LocalInputFaultSnapshot | null>(
    initialInputFaultForTest ?? null,
  );
  const [releasingTouches, setReleasingTouches] = useState(false);
  const [touchReleaseError, setTouchReleaseError] = useState<string | null>(null);
  const [screensaver, setScreensaver] = useState<ScreensaverViewModel | null>(null);
  const [reclaimStatus, setReclaimStatus] = useState<WebViewReclaimStatusViewModel | null>(null);
  const [reclaimBusy, setReclaimBusy] = useState(false);
  const [reclaimError, setReclaimError] = useState<string | null>(null);
  const [versions, setVersions] = useState<AndroidComponentVersions | null>(
    initialVersionsForTest ?? null,
  );
  const [updateCheck, setUpdateCheck] = useState<ResourceUpdateCheckViewModel | null>(null);
  const [includeScreenshot, setIncludeScreenshot] = useState(false);
  const [diagnostics, setDiagnostics] = useState<AndroidDiagnosticsSummary | null>(null);
  const [diagnosticsError, setDiagnosticsError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [bundlePath, setBundlePath] = useState('');
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [confirmRollback, setConfirmRollback] = useState(false);
  const [busy, setBusy] = useState(false);
  const aliveRef = useRef(true);

  const showRuntime = mode === 'all' || mode === 'runtime';
  const showMaintenance = mode === 'all' || mode === 'maintenance';

  const refresh = useCallback(async () => {
    const errors: string[] = [];
    const captureErr = (err: unknown) => {
      errors.push(err instanceof Error ? err.message : String(err));
      return null;
    };
    const fetchInputFault = async (): Promise<LocalInputFaultSnapshot | null> => {
      if (!showRuntime || !isTauri()) return null;
      try {
        return await invoke<LocalInputFaultSnapshot>('fgaa_android_input_status');
      } catch {
        return null;
      }
    };
    const [cap, ss, ver, reclaim, inputSnap] = await Promise.all([
      fetchVirtualCaptureDiagnostics().catch(captureErr),
      fetchScreensaverStatus().catch(captureErr),
      fetchAndroidComponentVersions().catch(captureErr),
      fetchWebViewReclaimStatus().catch(() => null),
      fetchInputFault(),
    ]);
    if (!aliveRef.current) return;
    if (cap) setCapture(cap);
    if (ss) setScreensaver(ss);
    if (ver) setVersions(ver);
    if (reclaim) setReclaimStatus(reclaim);
    if (inputSnap) setInputFault(inputSnap);
    setLoadError(
      errors.length > 0
        ? t('androidRuntimePanel.loadStatusFailed', { error: errors[0] })
        : null,
    );
  }, [showRuntime, t]);

  useEffect(() => {
    aliveRef.current = true;
    void checkAutomationResourceUpdate({ manual: false })
      .then((res) => {
        if (aliveRef.current) setUpdateCheck(res);
      })
      .catch((err) => {
        if (aliveRef.current) {
          setLoadError(
            t('androidRuntimePanel.loadStatusFailed', {
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        }
      });
    const stopPolling = startVisibilityAwarePolling({
      intervalMs: 3000,
      onPoll: () => {
        void refresh();
      },
    });
    return () => {
      aliveRef.current = false;
      stopPolling();
    };
  }, [refresh, t]);

  const repairUi = evaluateResourceRepairUiState({
    isAndroid: true,
    taskRunning,
    hasPreviousGoodVersion: true,
  });

  const handleReleaseTouches = async () => {
    setReleasingTouches(true);
    setTouchReleaseError(null);
    try {
      await invoke('fgaa_android_release_touches');
      await refresh();
    } catch {
      if (aliveRef.current) {
        setTouchReleaseError(t('androidRuntimePanel.releaseTouchesFailed'));
      }
    } finally {
      if (aliveRef.current) setReleasingTouches(false);
    }
  };

  const handleScreensaver = async (enable: boolean) => {
    setBusy(true);
    setActionMessage(null);
    try {
      const next = enable ? await startScreensaver() : await stopScreensaver();
      if (aliveRef.current) setScreensaver(next);
    } catch (err) {
      if (aliveRef.current) {
        setActionMessage(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (aliveRef.current) setBusy(false);
    }
  };

  const handleToggleWebViewReclaim = async (enabled: boolean) => {
    const previous = reclaimStatus;
    setReclaimBusy(true);
    setReclaimError(null);
    setReclaimStatus((prev) =>
      prev
        ? { ...prev, enabled }
        : {
            available: true,
            enabled,
            blocked: false,
            reason: '',
            reclaimed: false,
            mode: 'none',
            reclaimCount: 0,
            restoredFromReclaim: false,
            delayMs: 60_000,
          },
    );
    try {
      const next = await setWebViewReclaimEnabled(enabled);
      if (aliveRef.current) {
        setReclaimStatus(next);
      }
    } catch (err) {
      if (aliveRef.current) {
        setReclaimStatus(previous);
        setReclaimError(
          t('androidRuntimePanel.webViewReclaimToggleFailed', {
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    } finally {
      if (aliveRef.current) setReclaimBusy(false);
    }
  };

  const handleExportDiagnostics = async () => {
    setBusy(true);
    setDiagnosticsError(null);
    setCopied(false);
    try {
      const result = await exportAndroidDiagnostics({
        includeScreenshot,
        resourceVersion: versions?.automationResourceVersion ?? '',
        taskPhase: latestRun?.status ?? 'idle',
        stopReason: latestRun?.reason ?? '',
      });
      if (!aliveRef.current) return;
      if (result.kind === 'ready') {
        setDiagnostics(result.value);
      } else {
        setDiagnostics(null);
        setDiagnosticsError(t('androidRuntimePanel.diagnosticsUnavailable'));
      }
    } catch (err) {
      if (aliveRef.current) {
        setDiagnosticsError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (aliveRef.current) setBusy(false);
    }
  };

  const handleManualUpdateCheck = async () => {
    setBusy(true);
    setActionMessage(null);
    try {
      const result = await checkAutomationResourceUpdate({
        manual: true,
        chaldeaDataVersion: versions?.chaldeaDataVersion ?? undefined,
        maaRuntimeVersion: versions?.maaRuntimeVersion ?? undefined,
      });
      if (aliveRef.current) setUpdateCheck(result);
    } catch (err) {
      if (aliveRef.current) {
        setActionMessage(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (aliveRef.current) setBusy(false);
    }
  };

  const handleBrowseRepairZip = async () => {
    if (!isTauri()) {
      setActionMessage(t('androidRuntimePanel.browseUnavailableHint'));
      return;
    }
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const selected = await open({
        multiple: false,
        title: t('androidRuntimePanel.browseZipDialogTitle'),
        filters: [
          { name: 'ZIP Archive', extensions: ['zip'] },
          { name: 'All Files', extensions: ['*'] },
        ],
      });
      if (typeof selected === 'string' && selected.trim()) {
        setBundlePath(selected);
        setActionMessage(null);
      }
    } catch (err) {
      if (aliveRef.current) {
        setActionMessage(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const handleRepair = async () => {
    if (!repairUi.canRepair || !bundlePath.trim()) return;
    setBusy(true);
    setActionMessage(null);
    try {
      const res = await repairAutomationResources(bundlePath.trim(), { taskRunning });
      if (aliveRef.current) {
        setActionMessage(
          res.ok
            ? t('androidRuntimePanel.repairSuccess')
            : res.blockedReason ?? t('androidRuntimePanel.repairFailed'),
        );
        await refresh();
      }
    } catch (err) {
      if (aliveRef.current) {
        setActionMessage(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (aliveRef.current) setBusy(false);
    }
  };

  const handleRollback = async () => {
    if (!repairUi.canRollback) return;
    setBusy(true);
    setActionMessage(null);
    try {
      const res = await rollbackAutomationResources({ taskRunning });
      if (aliveRef.current) {
        setActionMessage(
          res.ok
            ? t('androidRuntimePanel.rollbackSuccess')
            : res.blockedReason ?? t('androidRuntimePanel.rollbackFailed'),
        );
        await refresh();
      }
    } catch (err) {
      if (aliveRef.current) {
        setActionMessage(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (aliveRef.current) setBusy(false);
    }
  };

  const frameAgeText = formatFrameAgeMs(capture?.frameAgeMs ?? null);
  const captureHealthLabel = capture
    ? formatCaptureHealthLabel(capture.healthState, t)
    : t('androidRuntimePanel.healthUnknown');
  const recoveryActionLabel = formatRecoveryActionLabel(capture?.recoveryAction, t);
  const hasTouchFault = Boolean(inputFault?.fault) || (inputFault?.heldContacts ?? 0) > 0;
  const isConnected = Boolean(connectionOwnerId) || Boolean(capture?.active);

  const summaryBadgeClass = hasTouchFault
    ? 'bg-error/15 text-error'
    : capture?.isStaleOrDisconnected
      ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
      : isConnected
        ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
        : 'bg-bg-tertiary text-text-secondary';

  const summaryBadgeText = hasTouchFault
    ? t('androidInput.uncertain')
    : capture?.isStaleOrDisconnected
      ? captureHealthLabel
      : isConnected
        ? t('androidRuntimePanel.connectionSummaryConnected')
        : t('androidRuntimePanel.connectionSummaryDisconnected');

  return (
    <div className="space-y-4" aria-label={t('androidRuntimePanel.title')}>
      {loadError && (
        <div
          role="alert"
          className="rounded-xl border border-error/30 bg-error/10 px-3.5 py-2.5 text-xs text-error"
        >
          {loadError}
        </div>
      )}
      {showRuntime && (
        <>
          {/* 1. First-screen Connection Status Summary */}
          <SettingsSectionBlock title={t('androidRuntimePanel.connectionSummaryTitle')}>
            <div className="space-y-3 p-4" data-testid="android-runtime-connection-summary">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="inline-flex items-center gap-2 text-sm font-medium text-text-primary">
                  <Smartphone className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
                  <span>{t('androidRuntimePanel.connectionSummaryTitle')}</span>
                </div>
                <span
                  role="status"
                  className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${summaryBadgeClass}`}
                >
                  {summaryBadgeText}
                </span>
              </div>

              {capture?.available && (
                <div className="flex items-center justify-between gap-2 rounded-xl border border-border bg-bg-primary px-3 py-2 text-xs">
                  <span className="text-text-secondary">
                    {t('androidRuntimePanel.captureHealth')}
                  </span>
                  <span className="font-medium text-text-primary">{captureHealthLabel}</span>
                </div>
              )}

              {capture?.isStaleOrDisconnected && (
                <p
                  role="alert"
                  className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300"
                >
                  {t('androidRuntimePanel.recoveryPrompt', { action: recoveryActionLabel })}
                </p>
              )}

              {hasTouchFault && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-xl border border-error/30 bg-error/10 px-3 py-2 text-xs text-error"
                >
                  <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  <span className="min-w-0 break-words">
                    {t('androidRuntimePanel.touchFaultHint')}
                  </span>
                </div>
              )}

              {touchReleaseError && (
                <p role="alert" className="text-xs text-error">
                  {touchReleaseError}
                </p>
              )}

              <p className="text-xs text-text-secondary leading-relaxed">
                {t('androidRuntimePanel.connectionSummaryHint')}
              </p>

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  data-testid="open-connection-wizard-btn"
                  className={settingsPrimaryButtonClass}
                  onClick={openHomeConnectionWizard}
                >
                  {t('androidRuntimePanel.openConnectionWizard')}
                </button>
                {hasTouchFault && (
                  <button
                    type="button"
                    data-testid="runtime-summary-release-touches-btn"
                    className={settingsSecondaryButtonClass}
                    disabled={releasingTouches || inputFault?.pending}
                    onClick={() => void handleReleaseTouches()}
                  >
                    {t('androidInput.release')}
                  </button>
                )}
              </div>
            </div>
          </SettingsSectionBlock>

          {/* 2. In-app Black Screensaver */}
          <SettingsSectionBlock title={t('androidRuntimePanel.screensaverTitle')}>
            <div className="space-y-3 p-4">
              <p className="text-xs text-text-secondary leading-relaxed">
                {screensaver?.active
                  ? t('androidRuntimePanel.screensaverActive')
                  : screensaver?.canActivate
                    ? t('androidRuntimePanel.screensaverReady')
                    : t('androidRuntimePanel.screensaverUnavailable')}
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className={settingsPrimaryButtonClass}
                  disabled={busy || !screensaver?.canActivate || screensaver.active}
                  onClick={() => void handleScreensaver(true)}
                >
                  {t('androidRuntimePanel.screensaverStart')}
                </button>
                {screensaver?.active && (
                  <button
                    type="button"
                    className={settingsSecondaryButtonClass}
                    disabled={busy}
                    onClick={() => void handleScreensaver(false)}
                  >
                    {t('androidRuntimePanel.screensaverStop')}
                  </button>
                )}
              </div>
            </div>
          </SettingsSectionBlock>

          {/* 3. Long-farming WebView Memory Reclaim */}
          <SettingsSectionBlock title={t('androidRuntimePanel.memoryReclaimTitle')}>
            <SettingsSwitchRow
              name="webview_reclaim_enabled"
              title={t('androidRuntimePanel.webViewReclaimLabel')}
              subtitle={t('androidRuntimePanel.webViewReclaimDesc')}
              checked={reclaimStatus?.enabled ?? true}
              disabled={busy || reclaimBusy}
              onChange={(checked) => void handleToggleWebViewReclaim(checked)}
            />
            {(reclaimStatus?.blocked ||
              reclaimError ||
              (reclaimStatus && reclaimStatus.reclaimCount > 0)) && (
              <div className="space-y-1.5 px-4 py-2.5 text-xs">
                {reclaimStatus?.blocked && (
                  <p
                    role="status"
                    className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-amber-700 dark:text-amber-300"
                  >
                    {t('androidRuntimePanel.webViewReclaimGuardActive')}
                  </p>
                )}
                {reclaimStatus && reclaimStatus.reclaimCount > 0 && (
                  <p className="font-mono tabular-nums text-text-muted">
                    {t('androidRuntimePanel.webViewReclaimCount', {
                      count: reclaimStatus.reclaimCount,
                    })}
                  </p>
                )}
                {reclaimError && (
                  <p role="alert" className="text-error">
                    {reclaimError}
                  </p>
                )}
              </div>
            )}
          </SettingsSectionBlock>

          {/* 4. Default-collapsed Low-level Diagnostics & Manual Permission Controls */}
          <div data-testid="android-runtime-diagnostics-card">
            <SettingsCollapsibleCard
              title={t('androidRuntimePanel.diagnosticsCollapseTitle')}
              subtitle={t('androidRuntimePanel.diagnosticsCollapseSubtitle')}
              defaultOpen={defaultDiagnosticsOpen}
            >
              <div className="space-y-3 p-4">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm text-text-secondary">
                    {t('androidRuntimePanel.focusMode')}
                  </span>
                  <span className="rounded-full bg-bg-tertiary px-2.5 py-0.5 text-xs font-medium text-text-primary">
                    {capture
                      ? t(`androidRuntimePanel.focusModes.${capture.focusBadge.mode}`, {
                          defaultValue: capture.focusBadge.mode,
                        })
                      : t('androidRuntimePanel.checking')}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2" role="status">
                  <span className="text-sm text-text-secondary">
                    {t('androidRuntimePanel.captureHealth')}
                  </span>
                  <span className="text-xs font-medium text-text-primary">
                    {captureHealthLabel}
                    {frameAgeText
                      ? ` · ${t('androidRuntimePanel.frameAge', { age: frameAgeText })}`
                      : ''}
                  </span>
                </div>
                {capture?.isStaleOrDisconnected && (
                  <p
                    role="alert"
                    className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300"
                  >
                    {t('androidRuntimePanel.recoveryPrompt', { action: recoveryActionLabel })}
                  </p>
                )}
                {capture?.focusBadge.showCompatibleFirstTapHint && (
                  <details className="rounded-xl border border-border bg-bg-primary p-3 text-xs">
                    <summary className="cursor-pointer font-medium text-text-primary">
                      {t('androidRuntimePanel.compatibleHintTitle')}
                    </summary>
                    <p className="mt-1.5 text-text-secondary">
                      {t('androidRuntimePanel.compatibleHintBody')}
                    </p>
                  </details>
                )}
                <div>
                  <button
                    type="button"
                    className={settingsSecondaryButtonClass}
                    disabled={busy}
                    onClick={() => void refresh()}
                  >
                    {t('androidRuntimePanel.refresh')}
                  </button>
                </div>
              </div>
              {diagnosticsExtra}
            </SettingsCollapsibleCard>
          </div>
        </>
      )}

      {showMaintenance && (
        <>
          <SettingsSectionBlock title={t('androidRuntimePanel.versionsTitle')}>
            <div className="space-y-3 p-4">
              <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-2 text-xs">
                <div className="flex items-center justify-between gap-2 rounded-lg bg-bg-primary px-3 py-2">
                  <dt className="text-text-secondary">
                    {t('androidRuntimePanel.versions.apkVersion')}
                  </dt>
                  <dd className="max-w-[55%] truncate font-mono text-text-primary">
                    {versions?.apkVersion ?? '—'}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2 rounded-lg bg-bg-primary px-3 py-2">
                  <dt className="text-text-secondary">
                    {t('androidRuntimePanel.runtimeStateLabel')}
                  </dt>
                  <dd className="max-w-[55%] truncate font-medium text-text-primary">
                    {taskRunning
                      ? t('androidRuntimePanel.statusRunning')
                      : t('androidRuntimePanel.statusIdle')}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2 rounded-lg bg-bg-primary px-3 py-2 sm:col-span-2">
                  <dt className="text-text-secondary">
                    {t('androidRuntimePanel.versions.automationResourceVersion')}
                  </dt>
                  <dd className="max-w-[55%] truncate font-mono text-text-primary">
                    {versions?.automationResourceVersion ?? '—'}
                  </dd>
                </div>
              </dl>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className={settingsPrimaryButtonClass}
                  disabled={busy}
                  onClick={() => void handleManualUpdateCheck()}
                >
                  {t('androidRuntimePanel.checkUpdate')}
                </button>
              </div>
              {updateCheck?.showBanner && (
                <p
                  role="status"
                  className="rounded-xl border border-border bg-bg-primary p-3 text-xs text-text-secondary"
                >
                  {t(`androidRuntimePanel.updateStatuses.${updateCheck.status}`, {
                    defaultValue: updateCheck.status,
                    version: updateCheck.candidateVersion ?? '',
                  })}
                  {updateCheck.reason ? ` (${updateCheck.reason})` : ''}
                </p>
              )}
              <div data-testid="android-version-details-card">
                <SettingsCollapsibleCard
                  title={t('androidRuntimePanel.versionDetailsTitle')}
                  subtitle={t('androidRuntimePanel.versionDetailsSubtitle')}
                  defaultOpen={defaultVersionDetailsOpen}
                >
                  <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-2 p-3 text-xs">
                    {(
                      ['abi', 'signingFingerprint', 'maaRuntimeVersion', 'chaldeaDataVersion'] as const
                    ).map((key) => (
                      <div
                        key={key}
                        className="flex items-center justify-between gap-2 rounded-lg bg-bg-primary px-3 py-2"
                      >
                        <dt className="text-text-secondary">
                          {t(`androidRuntimePanel.versions.${key}`)}
                        </dt>
                        <dd className="max-w-[55%] truncate font-mono text-text-primary">
                          {versions?.[key] ?? '—'}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </SettingsCollapsibleCard>
              </div>
            </div>
          </SettingsSectionBlock>

          <SettingsCollapsibleCard title={t('androidRuntimePanel.diagnosticsTitle')}>
            <SettingsSwitchRow
              title={t('androidRuntimePanel.includeScreenshot')}
              checked={includeScreenshot}
              onChange={setIncludeScreenshot}
            />
            <div className="space-y-3 p-4">
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className={settingsPrimaryButtonClass}
                  disabled={busy}
                  onClick={() => void handleExportDiagnostics()}
                >
                  {t('androidRuntimePanel.exportDiagnostics')}
                </button>
                {diagnostics && (
                  <button
                    type="button"
                    className={settingsSecondaryButtonClass}
                    onClick={() => {
                      void navigator.clipboard
                        ?.writeText(JSON.stringify(diagnostics, null, 2))
                        .then(() => {
                          if (aliveRef.current) {
                            setCopied(true);
                            setDiagnosticsError(null);
                          }
                        })
                        .catch((err) => {
                          if (aliveRef.current) {
                            setDiagnosticsError(err instanceof Error ? err.message : String(err));
                          }
                        });
                    }}
                  >
                    {copied
                      ? t('androidRuntimePanel.copied')
                      : t('androidRuntimePanel.copyDiagnostics')}
                  </button>
                )}
              </div>
              {diagnosticsError && (
                <p role="alert" className="text-xs text-error">
                  {diagnosticsError}
                </p>
              )}
              {diagnostics && (
                <div className="space-y-2">
                  <p className="text-xs text-text-secondary">
                    {diagnostics.sanitizationVerified
                      ? t('androidRuntimePanel.sanitizedOk')
                      : t('androidRuntimePanel.sanitizedWarn')}
                  </p>
                  <pre className="max-h-48 overflow-auto rounded-xl border border-border bg-bg-primary p-3 text-xs select-text">
                    {JSON.stringify(diagnostics, null, 2)}
                  </pre>
                </div>
              )}
            </div>
          </SettingsCollapsibleCard>

          <SettingsCollapsibleCard
            title={t('androidRuntimePanel.repairResources')}
            defaultOpen={defaultRepairOpen}
          >
            <div className="space-y-3 p-4">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  data-testid="android-repair-browse-btn"
                  disabled={busy || !repairUi.canRepair}
                  onClick={() => void handleBrowseRepairZip()}
                  className={settingsSecondaryButtonClass}
                >
                  <FolderOpen className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{t('androidRuntimePanel.browseZipBtn')}</span>
                </button>
                <input
                  type="text"
                  data-testid="android-repair-path-input"
                  className={`${settingsInputClass} min-w-[200px] flex-1`}
                  value={bundlePath}
                  disabled={busy || !repairUi.canRepair}
                  placeholder={t('androidRuntimePanel.bundlePathPlaceholder')}
                  onChange={(e) => setBundlePath(e.target.value)}
                />
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className={settingsPrimaryButtonClass}
                  disabled={busy || !repairUi.canRepair || !bundlePath.trim()}
                  onClick={() => void handleRepair()}
                >
                  {t('androidRuntimePanel.repairResources')}
                </button>
                <button
                  type="button"
                  className={settingsSecondaryButtonClass}
                  disabled={busy || !repairUi.canRollback}
                  onClick={() => setConfirmRollback(true)}
                >
                  {t('androidRuntimePanel.rollbackResources')}
                </button>
              </div>
              {repairUi.blockReason === 'task_running_repair_blocked' && (
                <p role="alert" className="text-xs text-amber-700 dark:text-amber-300">
                  {t('androidRuntimePanel.taskRunningRepairBlocked')}
                </p>
              )}
              {actionMessage && (
                <p role="status" className="text-xs text-text-secondary">
                  {actionMessage}
                </p>
              )}
            </div>
          </SettingsCollapsibleCard>
        </>
      )}

      <ConfirmDialog
        open={confirmRollback}
        title={t('androidRuntimePanel.rollbackConfirmTitle')}
        message={t('androidRuntimePanel.rollbackConfirmDesc')}
        confirmText={t('androidRuntimePanel.rollbackResources')}
        cancelText={t('translation:common.cancel')}
        destructive
        onCancel={() => setConfirmRollback(false)}
        onConfirm={() => {
          setConfirmRollback(false);
          void handleRollback();
        }}
      />
    </div>
  );
}
