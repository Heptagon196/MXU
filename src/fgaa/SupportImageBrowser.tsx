import { useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import clsx from 'clsx';
import { Image as ImageIcon, Loader2, Search, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  SettingsSectionBlock,
  settingsSecondaryButtonClass,
} from '@/components/settings/SettingsPrimitives';
import { supportName } from './supportNames';

const PAGE_SIZE = 24;
const IMAGE_KINDS = ['servant', 'ce', 'friend'] as const;

function fieldForKind(kind: string): string {
  if (kind === 'servant') return 'support_pref_servant_list';
  if (kind === 'ce') return 'support_pref_ce_list';
  return 'support_friend_names_list';
}

export function splitSupportImageDisplay(filePath: string): {
  group: string | null;
  stem: string;
} {
  const slashIdx = filePath.indexOf('/');
  const group = slashIdx >= 0 ? filePath.slice(0, slashIdx) : null;
  const base = slashIdx >= 0 ? filePath.slice(slashIdx + 1) : filePath;
  const stem = base.replace(/\.png$/i, '');
  return { group, stem };
}

export function filterSupportImageFiles(
  files: readonly string[],
  kind: string,
  query: string,
  language: string,
): string[] {
  const q = query.trim().toLocaleLowerCase();
  if (!q) return [...files];
  const field = fieldForKind(kind);
  return files.filter((filePath) => {
    const { group, stem } = splitSupportImageDisplay(filePath);
    const refKey = group ?? stem;
    const localized = supportName(field, refKey, language);
    return `${filePath} ${localized}`.toLocaleLowerCase().includes(q);
  });
}

export function SupportImageBrowser({
  revision,
  server = null,
  initialFiles,
}: {
  revision: number;
  server?: string | null;
  initialFiles?: string[];
}) {
  const { t, i18n } = useTranslation('fgaa');
  const [kind, setKind] = useState<(typeof IMAGE_KINDS)[number]>('servant');
  const [files, setFiles] = useState<string[]>(() => initialFiles ?? []);
  const [query, setQuery] = useState('');
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [selected, setSelected] = useState('');
  const [thumbs, setThumbs] = useState<Record<string, string | 'error'>>({});
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(false);
  const inFlightRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (initialFiles !== undefined) {
      setFiles(initialFiles);
      return;
    }
    let alive = true;
    setFiles([]);
    setSelected('');
    setVisibleCount(PAGE_SIZE);
    setError(false);
    setLoading(true);
    invoke<string[]>('fgaa_list_support_image_files', server ? { kind, server } : { kind })
      .then((names) => {
        if (alive) setFiles(names);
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
  }, [kind, revision, server, initialFiles]);

  const filteredFiles = useMemo(
    () => filterSupportImageFiles(files, kind, query, i18n.language),
    [files, kind, query, i18n.language],
  );
  const visibleFiles = useMemo(
    () => filteredFiles.slice(0, visibleCount),
    [filteredFiles, visibleCount],
  );

  // Lazily fetch thumbnail data URLs for visible grid cards (cached by server/kind/revision/name)
  useEffect(() => {
    if (visibleFiles.length === 0) return;
    let alive = true;
    const queue = visibleFiles.filter((name) => {
      const cacheKey = `${revision}:${server ?? ''}:${kind}:${name}`;
      return !(cacheKey in thumbs) && !inFlightRef.current.has(cacheKey);
    });
    if (queue.length === 0) return;

    const concurrency = 4;
    let cursor = 0;

    const worker = async () => {
      while (alive && cursor < queue.length) {
        const name = queue[cursor++];
        const cacheKey = `${revision}:${server ?? ''}:${kind}:${name}`;
        inFlightRef.current.add(cacheKey);
        try {
          const dataUrl = await invoke<string>(
            'fgaa_preview_support_image',
            server ? { kind, name, server } : { kind, name },
          );
          if (alive) {
            setThumbs((prev) => ({ ...prev, [cacheKey]: dataUrl }));
          }
        } catch {
          if (alive) {
            setThumbs((prev) => ({ ...prev, [cacheKey]: 'error' }));
          }
        } finally {
          inFlightRef.current.delete(cacheKey);
        }
      }
    };

    void Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
    return () => {
      alive = false;
    };
  }, [visibleFiles, kind, revision, server, thumbs]);

  const selectedCacheKey = selected ? `${revision}:${server ?? ''}:${kind}:${selected}` : '';
  const selectedPreview = selectedCacheKey ? thumbs[selectedCacheKey] : undefined;
  const field = fieldForKind(kind);

  return (
    <SettingsSectionBlock
      title={t('globals.browseImages')}
      description={t('supportLegacy.positioningNotice')}
    >
      <div className="space-y-3 p-4">
        {/* Kind Segmented Switcher */}
        <div
          className="flex flex-wrap items-center justify-between gap-2"
          role="group"
          aria-label={t('globals.browseImageKind')}
        >
          <div className="inline-flex flex-wrap items-center gap-1 rounded-xl border border-border bg-bg-primary p-1">
            {IMAGE_KINDS.map((value) => {
              const active = kind === value;
              return (
                <button
                  key={value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    setKind(value);
                    setSelected('');
                    setQuery('');
                    setVisibleCount(PAGE_SIZE);
                  }}
                  className={clsx(
                    'min-h-[34px] rounded-lg px-3 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                    active
                      ? 'accent-action'
                      : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                  )}
                >
                  {t(`globals.imageKinds.${value}`)}
                </button>
              );
            })}
          </div>
          {!loading && files.length > 0 && (
            <span className="text-xs font-mono text-text-muted">
              {t('supportLegacy.browserMatchCount', {
                shown: filteredFiles.length,
                total: files.length,
              })}
            </span>
          )}
        </div>

        {/* Search Input */}
        <div className="relative">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-muted"
            aria-hidden="true"
          />
          <input
            type="search"
            data-testid="support-image-browser-search"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setVisibleCount(PAGE_SIZE);
            }}
            placeholder={t('supportLegacy.browserSearchPlaceholder')}
            aria-label={t('supportLegacy.browserSearchPlaceholder')}
            className="w-full min-h-[38px] rounded-xl border border-border bg-bg-primary py-2 pl-9 pr-9 text-xs text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          />
          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery('');
                setVisibleCount(PAGE_SIZE);
              }}
              aria-label={t('supportLegacy.browserSearchClear')}
              title={t('supportLegacy.browserSearchClear')}
              className="absolute right-2 top-1/2 inline-flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-text-muted hover:bg-bg-hover hover:text-text-primary"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
        </div>

        {loading && (
          <div role="status" className="flex items-center gap-2 py-4 text-xs text-text-secondary">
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

        {!loading && !error && files.length === 0 && (
          <div className="rounded-xl border border-dashed border-border bg-bg-primary/60 p-6 text-center text-xs text-text-muted">
            {t('globals.noImages')}
          </div>
        )}

        {!loading && !error && files.length > 0 && filteredFiles.length === 0 && (
          <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border bg-bg-primary/60 p-6 text-center text-xs text-text-muted">
            <span>{t('supportLegacy.browserNoMatches')}</span>
            <button
              type="button"
              onClick={() => setQuery('')}
              className={settingsSecondaryButtonClass}
            >
              {t('supportLegacy.browserSearchClear')}
            </button>
          </div>
        )}

        {/* Thumbnail Grid */}
        {!loading && visibleFiles.length > 0 && (
          <div className="space-y-2.5">
            <div
              data-testid="support-image-browser-grid"
              className="grid max-h-[360px] grid-cols-2 gap-2 overflow-y-auto pr-0.5 sm:grid-cols-3 md:grid-cols-4"
            >
              {visibleFiles.map((filePath) => {
                const cacheKey = `${revision}:${server ?? ''}:${kind}:${filePath}`;
                const thumb = thumbs[cacheKey];
                const isSelected = selected === filePath;
                const { group, stem } = splitSupportImageDisplay(filePath);
                const localized = supportName(field, group ?? stem, i18n.language);
                const titleText = localized !== (group ?? stem) ? localized : stem;
                return (
                  <button
                    key={filePath}
                    type="button"
                    aria-pressed={isSelected}
                    title={filePath}
                    onClick={() => setSelected(isSelected ? '' : filePath)}
                    className={clsx(
                      'flex min-w-0 flex-col gap-1.5 rounded-xl border p-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                      isSelected
                        ? 'border-accent bg-accent/12 ring-1 ring-accent/30'
                        : 'border-border bg-bg-primary hover:border-accent/45 hover:bg-bg-hover/60',
                    )}
                  >
                    <div className="flex h-16 w-full items-center justify-center overflow-hidden rounded-lg border border-border/60 bg-bg-secondary/70">
                      {thumb && thumb !== 'error' ? (
                        <img
                          src={thumb}
                          alt={filePath}
                          loading="lazy"
                          className="h-full w-full object-contain"
                        />
                      ) : (
                        <ImageIcon className="h-5 w-5 text-text-muted" aria-hidden="true" />
                      )}
                    </div>
                    <div className="min-w-0 space-y-0.5">
                      {group && (
                        <span className="inline-block max-w-full truncate rounded-full bg-bg-tertiary px-1.5 py-0.5 text-[10px] font-medium text-text-secondary">
                          {group}
                        </span>
                      )}
                      <div className="truncate text-xs font-medium text-text-primary">
                        {titleText}
                      </div>
                      {titleText !== stem && (
                        <div className="truncate font-mono text-[10px] text-text-muted">{stem}</div>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>

            {filteredFiles.length > visibleCount && (
              <div className="flex justify-center">
                <button
                  type="button"
                  onClick={() => setVisibleCount((c) => c + PAGE_SIZE)}
                  className={settingsSecondaryButtonClass}
                >
                  {t('supportLegacy.browserLoadMore', {
                    count: filteredFiles.length - visibleCount,
                  })}
                </button>
              </div>
            )}
          </div>
        )}

        {/* Selected Larger Preview */}
        {selected && selectedPreview && selectedPreview !== 'error' && (
          <div
            data-testid="support-image-browser-preview"
            className="flex flex-col gap-2 rounded-xl border border-border bg-bg-primary p-3"
          >
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-text-primary">
                {t('supportLegacy.browserSelectedPreview')}
              </span>
              <span className="truncate font-mono text-text-secondary" title={selected}>
                {selected}
              </span>
            </div>
            <img
              src={selectedPreview}
              alt={selected}
              className="max-h-56 max-w-full self-start rounded-lg border border-border object-contain"
            />
          </div>
        )}
      </div>
    </SettingsSectionBlock>
  );
}
