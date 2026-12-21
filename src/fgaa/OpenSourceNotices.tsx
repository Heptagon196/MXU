import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Download, FileText, Loader2 } from 'lucide-react';
import {
  settingsInputClass,
  settingsSecondaryButtonClass,
} from '@/components/settings/SettingsPrimitives';

type NoticeProvenance = {
  action?: string;
  trimmed?: boolean;
  targetArch?: string;
  originalArtifactSha256?: string;
  deliveredArtifactSha256?: string;
};

type Notice = {
  name: string;
  version: string;
  source?: string;
  declaredLicense?: string;
  artifactSha256?: string;
  provenance?: NoticeProvenance;
  texts: { name: string; text: string; sha256?: string }[];
};

type NoticeCatalog = {
  schemaVersion: number;
  buildTarget?: string;
  entries: Notice[];
  audit?: Record<string, unknown>;
  pnpmLockSha256?: string;
};

async function fetchNoticeCatalog(signal: AbortSignal): Promise<NoticeCatalog> {
  const response = await fetch('notices/catalog.json', { signal });
  if (response.ok) {
    return (await response.json()) as NoticeCatalog;
  }
  const gzResponse = await fetch('notices/catalog.json.gz', { signal });
  if (!gzResponse.ok || typeof DecompressionStream === 'undefined' || !gzResponse.body) {
    throw new Error('Notice catalog unavailable');
  }
  const decompressed = gzResponse.body.pipeThrough(new DecompressionStream('gzip'));
  const text = await new Response(decompressed).text();
  return JSON.parse(text) as NoticeCatalog;
}

export function OpenSourceNotices() {
  const { t } = useTranslation('fgaa');
  const [open, setOpen] = useState(false);
  const [catalog, setCatalog] = useState<NoticeCatalog | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState('');
  const entries = catalog?.entries ?? null;

  useEffect(() => {
    if (!open || catalog) return;
    const controller = new AbortController();
    setError(false);
    fetchNoticeCatalog(controller.signal)
      .then((value) => {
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
        if (!controller.signal.aborted) setCatalog(value);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => controller.abort();
  }, [open, catalog, attempt]);

  const handleExportCatalog = () => {
    if (!catalog) return;
    const blob = new Blob([`${JSON.stringify(catalog, null, 2)}\n`], {
      type: 'application/json;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'fgaa-open-source-notices.json';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const visible = entries?.filter((entry) =>
    `${entry.name} ${entry.version}`.toLowerCase().includes(query.trim().toLowerCase()),
  );

  return (
    <div className="mt-4 space-y-3">
      <div className={`flex flex-wrap items-center gap-2 ${open ? '' : 'justify-center'}`}>
        <button
          type="button"
          className={settingsSecondaryButtonClass}
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          <FileText className="h-4 w-4 shrink-0" />
          <span>{t('notices.title')}</span>
        </button>
        {open && catalog && (
          <button
            type="button"
            className={settingsSecondaryButtonClass}
            onClick={handleExportCatalog}
          >
            <Download className="h-4 w-4 shrink-0" />
            <span>{t('notices.export')}</span>
          </button>
        )}
      </div>

      {open && (
        <section
          aria-label={t('notices.title')}
          className="min-w-0 space-y-3 rounded-2xl border border-border bg-bg-secondary p-4"
        >
          {error ? (
            <div
              role="alert"
              className="space-y-2 rounded-xl border border-error/30 bg-error/10 p-3 text-xs text-error"
            >
              <p>{t('notices.error')}</p>
              <button
                type="button"
                className={settingsSecondaryButtonClass}
                onClick={() => setAttempt((value) => value + 1)}
              >
                {t('notices.retry')}
              </button>
            </div>
          ) : !entries ? (
            <div role="status" className="flex items-center gap-2 text-xs text-text-secondary">
              <Loader2 className="h-4 w-4 shrink-0 animate-spin text-accent" />
              <span>{t('notices.loading')}</span>
            </div>
          ) : (
            <>
              <input
                className={`${settingsInputClass} min-w-0`}
                aria-label={t('notices.search')}
                placeholder={t('notices.search')}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
              {visible?.length === 0 && (
                <p className="text-xs text-text-secondary">{t('notices.empty')}</p>
              )}
              {visible?.map((entry) => (
                <details
                  key={`${entry.name}@${entry.version}`}
                  className="rounded-xl border border-border bg-bg-primary p-3"
                >
                  <summary className="cursor-pointer break-all text-sm font-medium text-text-primary">
                    {entry.name} {entry.version}
                  </summary>
                  {entry.declaredLicense && (
                    <p className="my-2 text-xs text-text-secondary">{entry.declaredLicense}</p>
                  )}
                  {entry.source && (
                    <p className="my-1 break-all text-xs text-text-secondary">{entry.source}</p>
                  )}
                  {entry.artifactSha256 && (
                    <p className="my-1 break-all font-mono text-xs text-text-secondary">
                      {t('noticesExtra.sha256Label', { hash: entry.artifactSha256 })}
                      {entry.provenance?.trimmed && entry.provenance.originalArtifactSha256
                        ? t('noticesExtra.upstreamSha256', {
                            hash: entry.provenance.originalArtifactSha256,
                          })
                        : ''}
                    </p>
                  )}
                  {!entry.texts.length && (
                    <p className="mt-2 text-xs text-text-secondary">{t('notices.noText')}</p>
                  )}
                  {entry.texts.map((text) => (
                    <div key={text.name} className="mt-3">
                      <h3 className="text-sm font-medium text-text-primary">{text.name}</h3>
                      <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap break-words text-xs text-text-secondary [overflow-wrap:anywhere]">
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
