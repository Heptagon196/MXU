import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  SettingsSectionBlock,
  settingsSecondaryButtonClass,
} from '@/components/settings/SettingsPrimitives';
import { SupportCaptureNamer } from './SupportCaptureNamer';

type Session = { session: string; count: number; completedAt: number };

export function PendingSupportCaptures({
  revision,
  server = null,
  onChanged,
}: {
  revision: number;
  server?: string | null;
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
    <SettingsSectionBlock title={t('globals.pendingCaptures')}>
      <div className="space-y-3 p-4">
        {loading && (
          <div role="status" className="flex items-center gap-2 text-xs text-text-secondary">
            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-accent" />
            <span>{t('globals.loading')}</span>
          </div>
        )}
        {error && (
          <p
            role="alert"
            className="rounded-xl border border-error/30 bg-error/10 px-3 py-2 text-xs text-error"
          >
            {t('settings.supportReadFailed')}
          </p>
        )}
        {!loading && !error && !sessions.length && (
          <p className="text-xs text-text-secondary">{t('globals.noPendingCaptures')}</p>
        )}
        {!loading && !error && sessions.length > 0 && (
          <div className="flex flex-col gap-2">
            {sessions.map((entry, index) => (
              <button
                type="button"
                key={entry.session}
                className={`${settingsSecondaryButtonClass} w-full justify-start`}
                onClick={() => setSelected(entry.session)}
              >
                {t('globals.pendingCaptureLabel', {
                  index: index + 1,
                  date: new Date(entry.completedAt).toLocaleString(i18n.language),
                  count: entry.count,
                })}
              </button>
            ))}
          </div>
        )}
        {selected && (
          <SupportCaptureNamer
            key={selected}
            session={selected}
            server={server}
            onClosed={() => {
              setSelected(null);
              onChanged();
            }}
          />
        )}
      </div>
    </SettingsSectionBlock>
  );
}
