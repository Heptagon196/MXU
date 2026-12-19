import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { formButtonClass } from '@/components/FormControls';

type Access = { available: boolean; supported: boolean; granted: boolean; requesting: boolean;
  canRequest: boolean; uid: number; outcome: string };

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
        if (mounted.current && token === generation.current) { setStatus(value); setError(false); }
      } catch {
        if (mounted.current && token === generation.current) { setStatus(null); setError(true); }
      }
    };
    void refresh();
    const timer = window.setInterval(refresh, 2000);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      mounted.current = false; generation.current++;
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);
  const request = async () => {
    if (operation.current) return;
    operation.current = true; setBusy(true);
    const token = ++generation.current;
    try {
      const value = await invoke<Access>('fgaa_android_shizuku_request');
      if (mounted.current && token === generation.current) { setStatus(value); setError(false); }
    } catch {
      if (mounted.current && token === generation.current) { setStatus(null); setError(true); }
    } finally { operation.current = false; if (mounted.current) setBusy(false); }
  };
  const state = error ? 'error' : !status ? 'checking' : !status.available ? 'unavailable'
    : !status.supported ? 'unsupported' : status.granted ? 'granted' : status.requesting ? 'requesting'
      : status.outcome === 'timeout' ? 'timeout' : status.outcome === 'denied' || !status.canRequest ? 'denied' : 'required';
  return <section className={compact ? 'space-y-2' : 'fga-config-card'} aria-label={t('androidPrivilege.title')}>
    <h3 className={compact ? 'text-sm font-medium text-text-primary' : 'fga-config-preference'}>{t('androidPrivilege.title')}</h3>
    <p className={compact ? 'text-xs text-text-secondary' : 'fga-config-preference'} role="status">{t(`androidPrivilege.${state}`)}</p>
    {!compact && <p className="fga-config-preference">{t('androidPrivilege.description')}</p>}
    <button type="button" className={compact ? formButtonClass : 'fga-config-preference'}
      disabled={busy || !status?.canRequest || status.requesting || status.granted}
      onClick={() => void request()}>{t('androidPrivilege.request')}</button>
  </section>;
}
