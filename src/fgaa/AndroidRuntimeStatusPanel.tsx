import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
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
import {
  checkAutomationResourceUpdate,
  exportAndroidDiagnostics,
  fetchAndroidComponentVersions,
  fetchScreensaverStatus,
  fetchVirtualCaptureDiagnostics,
  repairAutomationResources,
  rollbackAutomationResources,
  startScreensaver,
  stopScreensaver,
} from './androidRuntimeBridge';
import {
  evaluateResourceRepairUiState,
  formatFrameAgeMs,
  type AndroidComponentVersions,
  type AndroidDiagnosticsSummary,
  type ResourceUpdateCheckViewModel,
  type ScreensaverViewModel,
  type VirtualCaptureDiagnosticsViewModel,
} from './androidRuntimeDiagnostics';

export function AndroidRuntimeStatusPanel({
  mode = 'all',
}: {
  mode?: 'runtime' | 'maintenance' | 'all';
}) {
  const { t } = useTranslation('fgaa');
  const instanceId = useAppStore((state) => state.activeInstanceId);
  const latestRun = useFgaaRuntimeStore((state) => {
    const runs = instanceId ? state.instances[instanceId] : undefined;
    return runs?.[runs.length - 1];
  });
  const taskRunning = latestRun?.status === 'running' || latestRun?.status === 'paused';

  const [capture, setCapture] = useState<VirtualCaptureDiagnosticsViewModel | null>(null);
  const [screensaver, setScreensaver] = useState<ScreensaverViewModel | null>(null);
  const [versions, setVersions] = useState<AndroidComponentVersions | null>(null);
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

  const refresh = useCallback(async () => {
    const errors: string[] = [];
    const captureErr = (err: unknown) => {
      errors.push(err instanceof Error ? err.message : String(err));
      return null;
    };
    const [cap, ss, ver] = await Promise.all([
      fetchVirtualCaptureDiagnostics().catch(captureErr),
      fetchScreensaverStatus().catch(captureErr),
      fetchAndroidComponentVersions().catch(captureErr),
    ]);
    if (!aliveRef.current) return;
    if (cap) setCapture(cap);
    if (ss) setScreensaver(ss);
    if (ver) setVersions(ver);
    setLoadError(
      errors.length > 0
        ? t('androidRuntimePanel.loadStatusFailed', { error: errors[0] })
        : null,
    );
  }, [t]);

  useEffect(() => {
    aliveRef.current = true;
    void refresh();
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
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, 3000);
    return () => {
      aliveRef.current = false;
      window.clearInterval(timer);
    };
  }, [refresh, t]);

  const repairUi = evaluateResourceRepairUiState({
    isAndroid: true,
    taskRunning,
    hasPreviousGoodVersion: true,
  });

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
  const showRuntime = mode === 'all' || mode === 'runtime';
  const showMaintenance = mode === 'all' || mode === 'maintenance';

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
          <SettingsSectionBlock title={t('androidRuntimePanel.title')}>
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
                <span className="text-xs font-mono text-text-primary">
                  {capture?.healthState ?? t('androidRuntimePanel.healthUnknown')}
                  {frameAgeText ? ` · ${t('androidRuntimePanel.frameAge', { age: frameAgeText })}` : ''}
                </span>
              </div>
              {capture?.isStaleOrDisconnected && (
                <p
                  role="alert"
                  className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300"
                >
                  {t('androidRuntimePanel.recoveryPrompt', { action: capture.recoveryAction })}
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
          </SettingsSectionBlock>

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
        </>
      )}

      {showMaintenance && (
        <>
          <SettingsSectionBlock title={t('androidRuntimePanel.versionsTitle')}>
            <div className="space-y-3 p-4">
              <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-2 text-xs">
                {(
                  [
                    'apkVersion',
                    'abi',
                    'signingFingerprint',
                    'maaRuntimeVersion',
                    'automationResourceVersion',
                    'chaldeaDataVersion',
                  ] as const
                ).map((key) => (
                  <div key={key} className="flex items-center justify-between gap-2 rounded-lg bg-bg-primary px-3 py-2">
                    <dt className="text-text-secondary">{t(`androidRuntimePanel.versions.${key}`)}</dt>
                    <dd className="max-w-[55%] truncate font-mono text-text-primary">
                      {versions?.[key] ?? '—'}
                    </dd>
                  </div>
                ))}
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
                <p role="status" className="rounded-xl border border-border bg-bg-primary p-3 text-xs text-text-secondary">
                  {t(`androidRuntimePanel.updateStatuses.${updateCheck.status}`, {
                    defaultValue: updateCheck.status,
                    version: updateCheck.candidateVersion ?? '',
                  })}
                  {updateCheck.reason ? ` (${updateCheck.reason})` : ''}
                </p>
              )}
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

          <SettingsCollapsibleCard title={t('androidRuntimePanel.repairResources')}>
            <div className="space-y-3 p-4">
              <input
                type="text"
                className={settingsInputClass}
                value={bundlePath}
                disabled={busy || !repairUi.canRepair}
                placeholder={t('androidRuntimePanel.bundlePathPlaceholder')}
                onChange={(e) => setBundlePath(e.target.value)}
              />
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
