import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { Film, Loader2, Play, RefreshCw } from 'lucide-react';
import {
  SettingsSectionBlock,
  settingsSecondaryButtonClass,
} from '@/components/settings/SettingsPrimitives';

export type RecordingItem = { name: string; bytes: number; modifiedMs: number };

export function RecordingBrowser({
  revision,
  initialItemsForTest,
}: {
  revision: number;
  initialItemsForTest?: RecordingItem[];
}) {
  const { t, i18n } = useTranslation('fgaa');
  const [items, setItems] = useState<RecordingItem[]>(initialItemsForTest ?? []);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(initialItemsForTest === undefined);
  const [opening, setOpening] = useState<string | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    if (initialItemsForTest !== undefined) return;
    let current = true;
    setLoading(true);
    setError(false);
    invoke<RecordingItem[]>('fgaa_list_recordings')
      .then((value) => {
        if (current) setItems(value);
      })
      .catch(() => {
        if (current) setError(true);
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [revision, refresh, initialItemsForTest]);

  return (
    <section aria-label={t('recordings.title')} data-testid="recording-browser">
      <SettingsSectionBlock title={t('recordings.title')} description={t('recordings.description')}>
        <div className="space-y-3 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs text-text-secondary">
              <Film className="h-4 w-4 shrink-0 text-accent" />
              <span>
                {loading
                  ? t('recordings.loading')
                  : t('recordings.countSummary', { count: items.length })}
              </span>
            </div>
            <button
              type="button"
              className={settingsSecondaryButtonClass}
              disabled={loading}
              onClick={() => setRefresh((value) => value + 1)}
            >
              <RefreshCw className="h-4 w-4" />
              <span>{t('recordings.refresh')}</span>
            </button>
          </div>

          {error && (
            <p
              role="alert"
              className="rounded-xl border border-error/30 bg-error/10 px-3 py-2 text-xs text-error"
            >
              {t('recordings.error')}
            </p>
          )}

          {loading ? (
            <div role="status" className="flex items-center gap-2 text-xs text-text-secondary">
              <Loader2 className="h-4 w-4 shrink-0 animate-spin text-accent" />
              <span>{t('recordings.loading')}</span>
            </div>
          ) : (
            !error &&
            !items.length && <p className="text-xs text-text-secondary">{t('recordings.empty')}</p>
          )}

          {items.length > 0 && (
            <ul className="space-y-2">
              {items.map((item) => (
                <li
                  key={item.name}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-bg-primary p-3"
                >
                  <div className="min-w-0 flex-1">
                    <p className="break-all text-sm text-text-primary">{item.name}</p>
                    <p className="text-xs text-text-secondary">
                      {new Intl.DateTimeFormat(i18n.language, {
                        dateStyle: 'short',
                        timeStyle: 'short',
                      }).format(item.modifiedMs)}{' '}
                      ·{' '}
                      {new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 1 }).format(
                        item.bytes / 1048576,
                      )}{' '}
                      MB
                    </p>
                  </div>
                  <button
                    type="button"
                    className={`${settingsSecondaryButtonClass} shrink-0`}
                    aria-label={t('recordings.playName', { name: item.name })}
                    disabled={opening !== null}
                    onClick={async () => {
                      setOpening(item.name);
                      setError(false);
                      try {
                        await invoke('fgaa_open_recording', { name: item.name });
                      } catch {
                        setError(true);
                      } finally {
                        setOpening(null);
                      }
                    }}
                  >
                    <Play className="h-4 w-4" />
                    <span>{t('recordings.play')}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </SettingsSectionBlock>
    </section>
  );
}
