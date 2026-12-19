import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';

type InputStatus = { enabled: boolean; displayId: number; width: number; height: number;
  heldContacts?: number; pending?: boolean; fault?: string };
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
  return (
    <section className="fga-config-card" aria-label={t('androidInput.title')}>
      <h3 className="fga-config-preference">{t('androidInput.title')}</h3>
      <p className="fga-config-preference" role="status">
        {error
          ? t('androidInput.error')
          : status
            ? t(status.fault ? 'androidInput.uncertain' : status.enabled ? 'androidInput.enabled' : 'androidInput.disabled')
            : t('androidInput.checking')}
      </p>
      {status?.enabled && (
        <p className="fga-config-preference">{t('androidInput.display', status)}</p>
      )}
      <p className="fga-config-preference">{t('androidInput.description')}</p>
      {!!status?.heldContacts && (
        <button type="button" className="fga-config-preference" disabled={opening || status.pending}
          onClick={async () => {
            setOpening(true);
            try { await invoke('fgaa_android_release_touches'); setRevision(value => value + 1); }
            catch { setError(true); }
            finally { setOpening(false); }
          }}>{t('androidInput.release')}</button>
      )}
      <button
        type="button"
        className="fga-config-preference"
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
      <button
        type="button"
        className="fga-config-preference"
        onClick={() => setRevision((value) => value + 1)}
      >
        {t('androidInput.refresh')}
      </button>
    </section>
  );
}
