import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';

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

  const state = error ? 'error' : !status ? 'checking' : status.requesting ? 'requesting'
    : status.active ? (status.width > 0 && status.height > 0 ? 'active' : 'waitingFrame')
      : status.error ? 'ended' : 'inactive';
  return (
    <section className="fga-config-card" aria-label={t('androidCapture.title')}>
      <h3 className="fga-config-preference">{t('androidCapture.title')}</h3>
      <p className="fga-config-preference" role="status">{t(`androidCapture.${state}`)}</p>
      {status?.active && status.width > 0 && (
        <p className="fga-config-preference">{t('androidInput.display', status)}</p>
      )}
      <p className="fga-config-preference">{t('androidCapture.description')}</p>
      <button type="button" className="fga-config-preference"
        disabled={busy || !status || status.active || status.requesting}
        onClick={() => void changeCapture('start')}>{t('androidCapture.start')}</button>
      <button type="button" className="fga-config-preference" disabled={busy}
        onClick={() => void changeCapture('stop')}>{t('androidCapture.stop')}</button>
      <button type="button" className="fga-config-preference" disabled={busy}
        onClick={() => setRevision(value => value + 1)}>{t('androidCapture.refresh')}</button>
    </section>
  );
}
