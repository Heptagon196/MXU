import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import {
  settingsPrimaryButtonClass,
  SettingsSectionBlock,
} from '@/components/settings/SettingsPrimitives';

type Access = {
  available: boolean;
  supported: boolean;
  granted: boolean;
  requesting: boolean;
  canRequest: boolean;
  uid: number;
  outcome: string;
};

export function AndroidPrivilegeSettings({ compact = false }: { compact?: boolean }) {
  const { t } = useTranslation('fgaa');
  const [status, setStatus] = useState<Access | null>(null);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const operation = useRef(false);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    const refresh = async () => {
      if (operation.current || document.visibilityState !== 'visible') return;
      const token = ++generation.current;
      try {
        const value = await invoke<Access>('fgaa_android_shizuku_status');
        if (mounted.current && token === generation.current) {
          setStatus(value);
          setError(false);
        }
      } catch {
        if (mounted.current && token === generation.current) {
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
      mounted.current = false;
      generation.current++;
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);

  const request = async () => {
    if (operation.current) return;
    operation.current = true;
    setBusy(true);
    const token = ++generation.current;
    try {
      const value = await invoke<Access>('fgaa_android_shizuku_request');
      if (mounted.current && token === generation.current) {
        setStatus(value);
        setError(false);
      }
    } catch {
      if (mounted.current && token === generation.current) {
        setStatus(null);
        setError(true);
      }
    } finally {
      operation.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const state = error
    ? 'error'
    : !status
      ? 'checking'
      : !status.available
        ? 'unavailable'
        : !status.supported
          ? 'unsupported'
          : status.granted
            ? 'granted'
            : status.requesting
              ? 'requesting'
              : status.outcome === 'timeout'
                ? 'timeout'
                : status.outcome === 'denied' || !status.canRequest
                  ? 'denied'
                  : 'required';

  const badgeTone =
    state === 'granted'
      ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
      : state === 'error' || state === 'denied' || state === 'unavailable'
        ? 'bg-error/15 text-error'
        : 'bg-bg-tertiary text-text-secondary';

  if (compact) {
    return (
      <section className="space-y-2" aria-label={t('androidPrivilege.title')}>
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-medium text-text-primary">{t('androidPrivilege.title')}</h3>
          <span role="status" className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${badgeTone}`}>
            {t(`androidPrivilege.${state}`)}
          </span>
        </div>
        <button
          type="button"
          className={settingsPrimaryButtonClass}
          disabled={busy || !status?.canRequest || status.requesting || status.granted}
          onClick={() => void request()}
        >
          {t('androidPrivilege.request')}
        </button>
      </section>
    );
  }

  return (
    <SettingsSectionBlock title={t('androidPrivilege.title')}>
      <div role="region" className="space-y-3 p-4" aria-label={t('androidPrivilege.title')}>
        <div className="flex items-center justify-between gap-2">
          <span className="text-sm font-medium text-text-primary">
            {t('androidPrivilege.title')}
          </span>
          <span role="status" className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${badgeTone}`}>
            {t(`androidPrivilege.${state}`)}
          </span>
        </div>
        <p className="text-xs text-text-secondary leading-relaxed">
          {t('androidPrivilege.description')}
        </p>
        <div>
          <button
            type="button"
            className={settingsPrimaryButtonClass}
            disabled={busy || !status?.canRequest || status.requesting || status.granted}
            onClick={() => void request()}
          >
            {t('androidPrivilege.request')}
          </button>
        </div>
      </div>
    </SettingsSectionBlock>
  );
}
