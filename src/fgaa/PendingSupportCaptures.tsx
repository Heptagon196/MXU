import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ImagePlus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  SettingsSectionBlock,
  settingsSecondaryButtonClass,
} from '@/components/settings/SettingsPrimitives';
import { SupportCaptureNamer } from './SupportCaptureNamer';

export type PendingSupportSession = { session: string; count: number; completedAt: number };

export function PendingSupportCaptures({
  revision,
  server = null,
  onChanged,
  initialSessionsForTest,
  initialErrorForTest,
}: {
  revision: number;
  server?: string | null;
  onChanged: () => void;
  initialSessionsForTest?: PendingSupportSession[];
  initialErrorForTest?: boolean;
}) {
  const { t, i18n } = useTranslation('fgaa');
  const [sessions, setSessions] = useState<PendingSupportSession[]>(
    initialSessionsForTest ?? [],
  );
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState(Boolean(initialErrorForTest));
  const [loading, setLoading] = useState(
    initialSessionsForTest === undefined && initialErrorForTest === undefined,
  );

  useEffect(() => {
    if (initialSessionsForTest !== undefined || initialErrorForTest !== undefined) {
      return;
    }
    let alive = true;
    setLoading(true);
    setError(false);
    invoke<PendingSupportSession[]>('fgaa_pending_support_captures')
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
  }, [revision, initialSessionsForTest, initialErrorForTest]);

  // Hide completely while idle with no pending batches and no error so it never occupies a full empty card.
  if ((loading || sessions.length === 0) && !error) {
    return null;
  }

  return (
    <div data-testid="pending-support-captures">
      <SettingsSectionBlock
        title={t('globals.pendingCaptures')}
        description={
          sessions.length > 0
            ? t('globals.pendingCapturesAlertDesc', { count: sessions.length })
            : undefined
        }
      >
        <div className="space-y-3 p-4">
          {error && (
            <p
              role="alert"
              className="rounded-xl border border-error/30 bg-error/10 px-3 py-2 text-xs text-error"
            >
              {t('settings.supportReadFailed')}
            </p>
          )}
          {!error && sessions.length > 0 && (
            <div className="flex flex-col gap-2">
              {sessions.map((entry, index) => (
                <button
                  type="button"
                  key={entry.session}
                  className={`${settingsSecondaryButtonClass} w-full justify-start border-amber-500/40 bg-amber-500/10 text-text-primary hover:bg-amber-500/15`}
                  onClick={() => setSelected(entry.session)}
                >
                  <ImagePlus className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                  <span className="truncate">
                    {t('globals.pendingCaptureLabel', {
                      index: index + 1,
                      date: new Date(entry.completedAt).toLocaleString(i18n.language),
                      count: entry.count,
                    })}
                  </span>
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
    </div>
  );
}
