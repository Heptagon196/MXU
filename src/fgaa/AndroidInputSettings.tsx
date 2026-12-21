import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import {
  settingsPrimaryButtonClass,
  settingsSecondaryButtonClass,
  SettingsSectionBlock,
} from '@/components/settings/SettingsPrimitives';

type InputStatus = {
  enabled: boolean;
  displayId: number;
  width: number;
  height: number;
  heldContacts?: number;
  pending?: boolean;
  fault?: string;
};

export function AndroidInputSettings() {
  const { t } = useTranslation('fgaa');
  const [status, setStatus] = useState<InputStatus | null>(null);
  const [error, setError] = useState(false);
  const [opening, setOpening] = useState(false);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let alive = true;
    let generation = 0;
    const refresh = async () => {
      const token = ++generation;
      try {
        const result = await invoke<InputStatus>('fgaa_android_input_status');
        if (alive && token === generation) {
          setStatus(result);
          setError(false);
        }
      } catch {
        if (alive && token === generation) {
          setStatus(null);
          setError(true);
        }
      }
    };
    const visible = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    void refresh();
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', visible);
    return () => {
      alive = false;
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [revision]);

  const statusLabel = error
    ? t('androidInput.error')
    : status
      ? t(
          status.fault
            ? 'androidInput.uncertain'
            : status.enabled
              ? 'androidInput.enabled'
              : 'androidInput.disabled',
        )
      : t('androidInput.checking');

  return (
    <SettingsSectionBlock title={t('androidInput.title')}>
      <div role="region" className="space-y-3 p-4" aria-label={t('androidInput.title')}>
        <div className="flex items-center justify-between gap-2">
          <span className="text-sm font-medium text-text-primary">{t('androidInput.title')}</span>
          <span
            role="status"
            className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
              status?.enabled && !status.fault
                ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                : error || status?.fault
                  ? 'bg-error/15 text-error'
                  : 'bg-bg-tertiary text-text-secondary'
            }`}
          >
            {statusLabel}
          </span>
        </div>
        {status?.enabled && (
          <p className="text-xs text-text-secondary">{t('androidInput.display', status)}</p>
        )}
        <p className="text-xs text-text-secondary leading-relaxed">
          {t('androidInput.description')}
        </p>
        <div className="flex flex-wrap gap-2 pt-1">
          <button
            type="button"
            className={settingsPrimaryButtonClass}
            disabled={opening}
            onClick={async () => {
              setOpening(true);
              try {
                await invoke('fgaa_android_input_settings');
              } catch {
                setError(true);
              } finally {
                setOpening(false);
              }
            }}
          >
            {t('androidInput.open')}
          </button>
          {!!status?.heldContacts && (
            <button
              type="button"
              className={settingsSecondaryButtonClass}
              disabled={opening || status.pending}
              onClick={async () => {
                setOpening(true);
                try {
                  await invoke('fgaa_android_release_touches');
                  setRevision((value) => value + 1);
                } catch {
                  setError(true);
                } finally {
                  setOpening(false);
                }
              }}
            >
              {t('androidInput.release')}
            </button>
          )}
          <button
            type="button"
            className={settingsSecondaryButtonClass}
            onClick={() => setRevision((value) => value + 1)}
          >
            {t('androidInput.refresh')}
          </button>
        </div>
      </div>
    </SettingsSectionBlock>
  );
}
