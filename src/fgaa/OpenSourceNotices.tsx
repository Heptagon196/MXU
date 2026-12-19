import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FileText } from 'lucide-react';
import { formButtonClass, formInputClass } from '@/components/FormControls';

type Notice = {
  name: string;
  version: string;
  declaredLicense?: string;
  texts: { name: string; text: string }[];
};

export function OpenSourceNotices() {
  const { t } = useTranslation('fgaa');
  const [open, setOpen] = useState(false);
  const [entries, setEntries] = useState<Notice[] | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState('');
  useEffect(() => {
    if (!open || entries) return;
    const controller = new AbortController();
    setError(false);
    fetch('notices/catalog.json', { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error('Notice catalog unavailable');
        const value = await response.json();
        if (
          value.schemaVersion !== 1 ||
          !Array.isArray(value.entries) ||
          !value.entries.every(
            (entry: Notice) =>
              typeof entry.name === 'string' &&
              typeof entry.version === 'string' &&
              (entry.declaredLicense === undefined || typeof entry.declaredLicense === 'string') &&
              Array.isArray(entry.texts) &&
              entry.texts.every(
                (text) => typeof text.name === 'string' && typeof text.text === 'string',
              ),
          )
        )
          throw new Error('Invalid notice catalog');
        if (!controller.signal.aborted) setEntries(value.entries);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => controller.abort();
  }, [open, entries, attempt]);
  const visible = entries?.filter((entry) =>
    `${entry.name} ${entry.version}`.toLowerCase().includes(query.trim().toLowerCase()),
  );
  return (
    <div className="mt-4 space-y-3">
      <button
        type="button"
        className={formButtonClass}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <FileText size={18} />
        {t('notices.title')}
      </button>
      {open && (
        <section aria-label={t('notices.title')} className="min-w-0 space-y-3">
          {error ? (
            <div role="alert">
              <p>{t('notices.error')}</p>
              <button
                type="button"
                className={formButtonClass}
                onClick={() => setAttempt((value) => value + 1)}
              >
                {t('notices.retry')}
              </button>
            </div>
          ) : !entries ? (
            <p role="status">{t('notices.loading')}</p>
          ) : (
            <>
              <input
                className={`${formInputClass} w-full min-w-0`}
                aria-label={t('notices.search')}
                placeholder={t('notices.search')}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
              {visible?.length === 0 && <p>{t('notices.empty')}</p>}
              {visible?.map((entry) => (
                <details
                  key={`${entry.name}@${entry.version}`}
                  className="rounded-lg border border-border p-3"
                >
                  <summary className="cursor-pointer break-all text-sm font-medium">
                    {entry.name} {entry.version}
                  </summary>
                  {entry.declaredLicense && (
                    <p className="my-2 text-sm text-text-secondary">{entry.declaredLicense}</p>
                  )}
                  {!entry.texts.length && (
                    <p className="mt-2 text-sm text-text-secondary">{t('notices.noText')}</p>
                  )}
                  {entry.texts.map((text) => (
                    <div key={text.name} className="mt-3">
                      <h3 className="text-sm font-medium">{text.name}</h3>
                      <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap break-words text-xs [overflow-wrap:anywhere]">
                        {text.text}
                      </pre>
                    </div>
                  ))}
                </details>
              ))}
            </>
          )}
        </section>
      )}
    </div>
  );
}
