import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formButtonClass, formInputClass } from '@/components/FormControls';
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

export function AndroidRuntimeStatusPanel() {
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
  const [busy, setBusy] = useState(false);
  const aliveRef = useRef(true);

  const refresh = useCallback(async () => {
    const [cap, ss, ver] = await Promise.all([
      fetchVirtualCaptureDiagnostics().catch(() => null),
      fetchScreensaverStatus().catch(() => null),
      fetchAndroidComponentVersions().catch(() => null),
    ]);
    if (!aliveRef.current) return;
    if (cap) setCapture(cap);
    if (ss) setScreensaver(ss);
    if (ver) setVersions(ver);
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    void refresh();
    // Startup check stays silent when unconfigured_silent (showBanner === false).
    void checkAutomationResourceUpdate({ manual: false })
      .then((res) => {
        if (aliveRef.current) setUpdateCheck(res);
      })
      .catch(() => {});
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, 3000);
    return () => {
      aliveRef.current = false;
      window.clearInterval(timer);
    };
  }, [refresh]);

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

  return (
    <section
      className="fga-config-card space-y-3"
      aria-label={t('androidRuntimePanel.title')}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{t('androidRuntimePanel.title')}</h3>
        <button
          type="button"
          className={formButtonClass}
          disabled={busy}
          onClick={() => void refresh()}
        >
          {t('androidRuntimePanel.refresh')}
        </button>
      </div>

      {/* M1 Focus Mode & Capture Health */}
      <div className="space-y-1 text-xs">
        <p className="fga-config-preference">
          <span>{t('androidRuntimePanel.focusMode')}</span>
          <strong>
            {capture
              ? t(`androidRuntimePanel.focusModes.${capture.focusBadge.mode}`, {
                  defaultValue: capture.focusBadge.mode,
                })
              : t('androidRuntimePanel.checking')}
          </strong>
        </p>
        {capture?.focusBadge.showCompatibleFirstTapHint && (
          <details className="rounded-lg border border-border bg-bg-tertiary p-2 text-xs">
            <summary className="cursor-pointer font-medium">
              {t('androidRuntimePanel.compatibleHintTitle')}
            </summary>
            <p className="mt-1 text-text-secondary">
              {t('androidRuntimePanel.compatibleHintBody')}
            </p>
          </details>
        )}
        <p className="fga-config-preference" role="status">
          <span>{t('androidRuntimePanel.captureHealth')}</span>
          <span>
            {capture?.healthState ?? 'UNKNOWN'}
            {frameAgeText ? ` · ${t('androidRuntimePanel.frameAge', { age: frameAgeText })}` : ''}
          </span>
        </p>
        {capture?.isStaleOrDisconnected && (
          <p role="alert" className="text-amber-600">
            {t('androidRuntimePanel.recoveryPrompt', { action: capture.recoveryAction })}
          </p>
        )}
      </div>

      {/* M2 In-App Screensaver */}
      <div className="space-y-2 border-t border-border pt-2">
        <h4 className="text-xs font-medium">{t('androidRuntimePanel.screensaverTitle')}</h4>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={formButtonClass}
            disabled={busy || !screensaver?.canActivate || screensaver.active}
            onClick={() => void handleScreensaver(true)}
          >
            {t('androidRuntimePanel.screensaverStart')}
          </button>
          {screensaver?.active && (
            <button
              type="button"
              className={formButtonClass}
              disabled={busy}
              onClick={() => void handleScreensaver(false)}
            >
              {t('androidRuntimePanel.screensaverStop')}
            </button>
          )}
        </div>
        <p className="text-xs text-text-secondary">
          {screensaver?.active
            ? t('androidRuntimePanel.screensaverActive')
            : screensaver?.canActivate
              ? t('androidRuntimePanel.screensaverReady')
              : t('androidRuntimePanel.screensaverUnavailable')}
        </p>
      </div>

      {/* M2 Sanitized Diagnostics Export */}
      <div className="space-y-2 border-t border-border pt-2">
        <h4 className="text-xs font-medium">{t('androidRuntimePanel.diagnosticsTitle')}</h4>
        <label className="flex items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={includeScreenshot}
            onChange={(e) => setIncludeScreenshot(e.target.checked)}
          />
          <span>{t('androidRuntimePanel.includeScreenshot')}</span>
        </label>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={formButtonClass}
            disabled={busy}
            onClick={() => void handleExportDiagnostics()}
          >
            {t('androidRuntimePanel.exportDiagnostics')}
          </button>
          {diagnostics && (
            <button
              type="button"
              className={formButtonClass}
              onClick={() => {
                void navigator.clipboard
                  ?.writeText(JSON.stringify(diagnostics, null, 2))
                  .then(() => setCopied(true))
                  .catch(() => {});
              }}
            >
              {copied ? t('androidRuntimePanel.copied') : t('androidRuntimePanel.copyDiagnostics')}
            </button>
          )}
        </div>
        {diagnosticsError && (
          <p role="alert" className="text-xs text-red-600">
            {diagnosticsError}
          </p>
        )}
        {diagnostics && (
          <div className="space-y-1">
            <p className="text-xs text-text-secondary">
              {diagnostics.sanitizationVerified
                ? t('androidRuntimePanel.sanitizedOk')
                : t('androidRuntimePanel.sanitizedWarn')}
            </p>
            <pre className="max-h-40 overflow-auto rounded-lg border border-border bg-bg-tertiary p-2 text-xs select-text">
              {JSON.stringify(diagnostics, null, 2)}
            </pre>
          </div>
        )}
      </div>

      {/* M5 Component Versions, Update Check & Resource Repair */}
      <div className="space-y-2 border-t border-border pt-2">
        <h4 className="text-xs font-medium">{t('androidRuntimePanel.versionsTitle')}</h4>
        <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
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
            <div key={key} className="contents">
              <dt className="text-text-secondary">{t(`androidRuntimePanel.versions.${key}`)}</dt>
              <dd className="truncate font-mono">{versions?.[key] ?? '—'}</dd>
            </div>
          ))}
        </dl>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className={formButtonClass}
            disabled={busy}
            onClick={() => void handleManualUpdateCheck()}
          >
            {t('androidRuntimePanel.checkUpdate')}
          </button>
        </div>

        {updateCheck?.showBanner && (
          <p role="status" className="rounded-lg border border-border bg-bg-tertiary p-2 text-xs">
            {t(`androidRuntimePanel.updateStatuses.${updateCheck.status}`, {
              defaultValue: updateCheck.status,
              version: updateCheck.candidateVersion ?? '',
            })}
            {updateCheck.reason ? ` (${updateCheck.reason})` : ''}
          </p>
        )}

        <div className="space-y-2">
          <input
            type="text"
            className={formInputClass}
            value={bundlePath}
            disabled={busy || !repairUi.canRepair}
            placeholder={t('androidRuntimePanel.bundlePathPlaceholder')}
            onChange={(e) => setBundlePath(e.target.value)}
          />
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={formButtonClass}
              disabled={busy || !repairUi.canRepair || !bundlePath.trim()}
              onClick={() => void handleRepair()}
            >
              {t('androidRuntimePanel.repairResources')}
            </button>
            <button
              type="button"
              className={formButtonClass}
              disabled={busy || !repairUi.canRollback}
              onClick={() => void handleRollback()}
            >
              {t('androidRuntimePanel.rollbackResources')}
            </button>
          </div>
          {repairUi.blockReason === 'task_running_repair_blocked' && (
            <p role="alert" className="text-xs text-amber-600">
              {t('androidRuntimePanel.taskRunningRepairBlocked')}
            </p>
          )}
          {actionMessage && (
            <p role="status" className="text-xs text-text-secondary">
              {actionMessage}
            </p>
          )}
        </div>
      </div>
    </section>
  );
}
