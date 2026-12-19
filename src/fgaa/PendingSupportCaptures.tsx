import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { formButtonClass } from '../components/FormControls';
import { SupportCaptureNamer } from './SupportCaptureNamer';

type Session = { session: string; count: number; completedAt: number };
export function PendingSupportCaptures({
  revision,
  onChanged,
}: {
  revision: number;
  onChanged: () => void;
}) {
  const { t, i18n } = useTranslation('fgaa');
  const [sessions, setSessions] = useState<Session[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(false);
    invoke<Session[]>('fgaa_pending_support_captures')
      .then((value) => {
        if (alive) setSessions(value);
      })
      .catch(() => {
        if (alive) setError(true);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [revision]);
  return (
    <div className="flex flex-col gap-3 border-t border-border p-4">
      <h3 className="font-medium">{t('globals.pendingCaptures')}</h3>
      {loading && <p role="status">{t('globals.loading')}</p>}
      {error && <p role="alert">{t('settings.supportReadFailed')}</p>}
      {!loading && !error && !sessions.length && (
        <p className="text-text-secondary">{t('globals.noPendingCaptures')}</p>
      )}
      {!loading &&
        !error &&
        sessions.map((entry, index) => (
          <button
            type="button"
            key={entry.session}
            className={formButtonClass}
            onClick={() => setSelected(entry.session)}
          >
            {t('globals.pendingCaptureLabel', {
              index: index + 1,
              date: new Date(entry.completedAt).toLocaleString(i18n.language),
              count: entry.count,
            })}
          </button>
        ))}
      {selected && (
        <SupportCaptureNamer
          key={selected}
          session={selected}
          onClosed={() => {
            setSelected(null);
            onChanged();
          }}
        />
      )}
    </div>
  );
}
