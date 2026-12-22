import { useCallback, useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  MapPin,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import {
  SettingsSectionBlock,
  settingsInputClass,
  settingsPrimaryButtonClass,
  settingsSecondaryButtonClass,
} from '@/components/settings/SettingsPrimitives';
import { isTauri } from '@/utils/paths';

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

  const loadStatus = useCallback(async () => {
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
  }, [invokeFn, manifestUrl]);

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

  return (
    <div data-testid="fgaa-navigation-ota-section">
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
              {status?.activeVersion ?? t('navOta.bundledDefault')}
            </span>
          </div>

          <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
            <div className="flex items-center justify-between gap-2 rounded-lg bg-bg-primary px-3 py-2">
              <dt className="shrink-0 text-text-secondary">{t('navOta.activeVersion')}</dt>
              <dd className="min-w-0 truncate font-mono text-text-primary">
                {status?.activeVersion ?? t('navOta.bundledDefault')}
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
                {status?.pinnedRuns ?? 0}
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
    </div>
  );
}
