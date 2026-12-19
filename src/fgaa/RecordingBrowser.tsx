import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { Film, Play, RefreshCw } from 'lucide-react';
import { formButtonClass } from '@/components/FormControls';

type Recording = { name: string; bytes: number; modifiedMs: number };
export function RecordingBrowser({ revision }: { revision: number }) {
  const { t, i18n } = useTranslation('fgaa');
  const [items, setItems] = useState<Recording[]>([]);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [opening, setOpening] = useState<string | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    let current = true;
    setLoading(true); setError(false);
    invoke<Recording[]>('fgaa_list_recordings').then(value => { if (current) setItems(value); })
      .catch(() => { if (current) setError(true); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [revision, refresh]);
  return <section className="border-t border-border p-4" aria-label={t('recordings.title')}>
    <div className="mb-3 flex items-center justify-between gap-3">
      <h3 className="flex items-center gap-2 font-medium"><Film size={20} />{t('recordings.title')}</h3>
      <button type="button" className={formButtonClass} disabled={loading} onClick={() => setRefresh(value => value + 1)}>
        <RefreshCw size={16} />{t('recordings.refresh')}
      </button>
    </div>
    <p className="mb-3 text-sm text-text-secondary">{t('recordings.description')}</p>
    {error && <p role="alert" className="mb-3 text-sm text-red-500">{t('recordings.error')}</p>}
    {loading ? <p role="status">{t('recordings.loading')}</p> : !error && !items.length && <p>{t('recordings.empty')}</p>}
    <ul className="space-y-2">
      {items.map(item => <li key={item.name} className="flex items-center gap-3 rounded-lg bg-bg-secondary p-3">
        <div className="min-w-0 flex-1">
          <p className="break-all text-sm">{item.name}</p>
          <p className="text-xs text-text-secondary">{new Intl.DateTimeFormat(i18n.language, { dateStyle: 'short', timeStyle: 'short' }).format(item.modifiedMs)} · {new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 1 }).format(item.bytes / 1048576)} MB</p>
        </div>
        <button type="button" className={formButtonClass} aria-label={t('recordings.playName', { name: item.name })} disabled={opening !== null} onClick={async () => {
          setOpening(item.name); setError(false);
          try { await invoke('fgaa_open_recording', { name: item.name }); }
          catch { setError(true); }
          finally { setOpening(null); }
        }}><Play size={16} />{t('recordings.play')}</button>
      </li>)}
    </ul>
  </section>;
}
