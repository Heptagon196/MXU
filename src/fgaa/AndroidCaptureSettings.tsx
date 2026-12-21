import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import {
  settingsPrimaryButtonClass,
  settingsSecondaryButtonClass,
  SettingsSectionBlock,
} from '@/components/settings/SettingsPrimitives';

type CaptureStatus = {
  active: boolean;
  requesting: boolean;
  width: number;
  height: number;
  error: string;
};

export function AndroidCaptureSettings() {
  const { t } = useTranslation('fgaa');
  const [status, setStatus] = useState<CaptureStatus | null>(null);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const generation = useRef(0);
  const operation = useRef(false);

  useEffect(() => {
    let alive = true;
    const refresh = async () => {
      if (operation.current || document.visibilityState !== 'visible') return;
      const token = ++generation.current;
      try {
        const result = await invoke<CaptureStatus>('fgaa_android_capture_status');
        if (alive && token === generation.current) {
          setStatus(result);
          setError(false);
        }
      } catch {
        if (alive && token === generation.current) {
          setStatus(null);
          setError(true);
        }
      }
    };
    void refresh();
    const timer = window.setInterval(refresh, 2000);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      alive = false;
      generation.current++;
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [revision]);

  const changeCapture = async (action: 'start' | 'stop') => {
    if (operation.current) return;
    operation.current = true;
    setBusy(true);
    const token = ++generation.current;
    try {
      const result = await invoke<CaptureStatus>(`fgaa_android_capture_${action}`);
      if (token === generation.current) {
        setStatus(result);
        setError(false);
      }
    } catch {
      if (token === generation.current) {
        setStatus(null);
        setError(true);
      }
    } finally {
      operation.current = false;
      setBusy(false);
    }
  };

  const state = error
    ? 'error'
    : !status
      ? 'checking'
      : status.requesting
        ? 'requesting'
        : status.active
          ? status.width > 0 && status.height > 0
            ? 'active'
            : 'waitingFrame'
          : status.error
            ? 'ended'
            : 'inactive';

  return (
    <SettingsSectionBlock title={t('androidCapture.title')}>
      <div role="region" className="space-y-3 p-4" aria-label={t('androidCapture.title')}>
        <div className="flex items-center justify-between gap-2">
          <span className="text-sm font-medium text-text-primary">{t('androidCapture.title')}</span>
          <span
            role="status"
            className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
              state === 'active'
                ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                : state === 'error' || state === 'ended'
                  ? 'bg-error/15 text-error'
                  : 'bg-bg-tertiary text-text-secondary'
            }`}
          >
            {t(`androidCapture.${state}`)}
          </span>
        </div>
        {status?.active && status.width > 0 && (
          <p className="text-xs text-text-secondary">{t('androidInput.display', status)}</p>
        )}
        <p className="text-xs text-text-secondary leading-relaxed">
          {t('androidCapture.description')}
        </p>
        <div className="flex flex-wrap gap-2 pt-1">
          <button
            type="button"
            className={settingsPrimaryButtonClass}
            disabled={busy || !status || status.active || status.requesting}
            onClick={() => void changeCapture('start')}
          >
            {t('androidCapture.start')}
          </button>
          <button
            type="button"
            className={settingsSecondaryButtonClass}
            disabled={busy}
            onClick={() => void changeCapture('stop')}
          >
            {t('androidCapture.stop')}
          </button>
          <button
            type="button"
            className={settingsSecondaryButtonClass}
            disabled={busy}
            onClick={() => setRevision((value) => value + 1)}
          >
            {t('androidCapture.refresh')}
          </button>
        </div>
      </div>
    </SettingsSectionBlock>
  );
}
