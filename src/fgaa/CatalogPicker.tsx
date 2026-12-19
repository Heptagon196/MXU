import { useEffect, useRef, useState } from 'react';
import { Command } from 'cmdk';
import { Filter, ImageOff, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ModalPortal, useModalFocusTrap } from '@/components/ui/Modal';
import { queryChaldeaCatalog, type CatalogEntry, type CatalogKind, type CatalogResult } from './chaldeaCatalog';
import type { ChaldeaRegion } from './chaldeaConfig';
import './catalogPicker.css';

function CatalogImage({ entry }: { entry: CatalogEntry }) {
  const [failed, setFailed] = useState(false);
  return entry.icon && !failed
    ? <img src={entry.icon} alt="" loading="lazy" onError={() => setFailed(true)} />
    : <ImageOff aria-hidden="true" className="text-text-secondary" />;
}

export function CatalogPicker({ kind, region, selected, multiple = false, onClose, onApply }: {
  kind: CatalogKind;
  region: ChaldeaRegion;
  selected: number[];
  multiple?: boolean;
  onClose(): void;
  onApply(ids: number[], dataVersion: number): void;
}) {
  const { t } = useTranslation('fgaa');
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  useModalFocusTrap({ containerRef: root, initialFocusRef: input, onEscape: onClose });
  const [chosen, setChosen] = useState(() => [...selected]);
  const [known, setKnown] = useState<Record<number, CatalogEntry>>({});
  const [search, setSearch] = useState('');
  const [filters, setFilters] = useState<Record<string, string | number>>({});
  const [showFilters, setShowFilters] = useState(false);
  const [offset, setOffset] = useState(0);
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<CatalogResult | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const initialIds = useRef(selected);
  useEffect(() => {
    const controller = new AbortController();
    const resolve = async () => {
      for (let index = 0; index < initialIds.current.length; index += 100) {
        const value = await queryChaldeaCatalog({ kind, region, ids: initialIds.current.slice(index, index + 100), limit: 100 }, controller.signal);
        setKnown(previous => ({ ...previous, ...Object.fromEntries(value.entries.map(e => [e.id, e])) }));
      }
    };
    void resolve().catch(() => { /* Unresolved IDs stay visible and removable. The main query reports availability. */ });
    return () => controller.abort();
  }, [kind, region, retry]);
  useEffect(() => {
    const controller = new AbortController();
    setBusy(true); setError('');
    const timer = setTimeout(() => {
      queryChaldeaCatalog({ kind, region, search, filters, offset }, controller.signal)
        .then(value => {
          if (controller.signal.aborted) return;
          setResult(value);
          setKnown(previous => ({ ...previous, ...Object.fromEntries(value.entries.map(e => [e.id, e])) }));
          setBusy(false);
        }).catch(reason => {
          if (controller.signal.aborted) return;
          setError(reason instanceof Error ? reason.message : 'catalog_failed'); setBusy(false);
        });
    }, 180);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [kind, region, search, filters, offset, retry]);
  const choose = (id: number) => setChosen(previous => previous.includes(id)
    ? previous.filter(value => value !== id) : multiple ? [...previous, id] : [id]);
  return <ModalPortal><div className="fgaa-catalog-backdrop">
    <div ref={root} role="dialog" aria-modal="true" aria-label={t(`catalog.kinds.${kind}`)}
      className="fgaa-catalog-dialog" onContextMenu={event => { event.preventDefault(); onClose(); }}>
      <Command shouldFilter={false} loop label={t('catalog.search')}>
        <header className="fgaa-catalog-header">
          <Command.Input ref={input} value={search} placeholder={t('catalog.search')}
            aria-label={t('catalog.search')} onValueChange={value => { setSearch(value); setOffset(0); }} />
          <button aria-label={t('catalog.filters')} aria-expanded={showFilters}
            onClick={() => setShowFilters(value => !value)}><Filter size={20} /></button>
          <button aria-label={t('catalog.cancel')} onClick={onClose}><X size={20} /></button>
        </header>
        <div className="fgaa-catalog-actions">
          <span>{t('catalog.selected', { count: chosen.length })}</span>
          <button onClick={() => setChosen([])}>{t('catalog.clear')}</button>
          <button className="bg-accent text-white" disabled={busy || !!error || !result}
            onClick={() => result && onApply(chosen, result.dataVersion)}>{t('catalog.apply')}</button>
        </div>
        {chosen.length > 0 && <div className="fgaa-catalog-chips" aria-label={t('catalog.selection')}>
          {chosen.map(id => <button key={id} onClick={() => choose(id)}
            aria-label={t('catalog.remove', { name: known[id]?.name ?? `ID ${id}` })}>
            {known[id]?.name ?? t('catalog.unresolved', { id })}<X size={14} />
          </button>)}
        </div>}
        {showFilters && <div className="fgaa-catalog-filters">
          {Object.entries(result?.facets ?? {}).map(([key, values]) => <label key={key}>
            {t(`catalog.facets.${key}`)}
            <select aria-label={t(`catalog.facets.${key}`)} value={filters[key] === undefined ? '' : String(filters[key])} onChange={event => {
              const chosen = values.find(value => String(value) === event.target.value);
              setFilters(previous => { const next = { ...previous }; if (chosen === undefined) delete next[key]; else next[key] = chosen; return next; });
              setOffset(0);
            }}><option value="">{t('catalog.any')}</option>
              {values.map(value => <option key={String(value)} value={String(value)}>{value}</option>)}
            </select>
          </label>)}
          <button onClick={() => { setFilters({}); setOffset(0); }}>{t('catalog.resetFilters')}</button>
        </div>}
        {busy && <p role="status" className="p-4">{t('catalog.loading')}</p>}
        {error && <div role="alert" className="p-4">
          <p>{t(error === 'data_unavailable' ? 'catalog.dataUnavailable' : 'catalog.failed')}</p>
          <button onClick={() => setRetry(value => value + 1)}>{t('catalog.retry')}</button>
        </div>}
        <Command.List className="fgaa-catalog-list" label={t(`catalog.kinds.${kind}`)} aria-busy={busy}>
          {!busy && !error && <>
            <Command.Empty>{t('catalog.empty')}</Command.Empty>
            <div className="fgaa-catalog-grid">
              {result?.entries.map(entry => <Command.Item key={entry.id} value={String(entry.id)}
                onSelect={() => choose(entry.id)} data-chosen={chosen.includes(entry.id)}>
                <CatalogImage key={entry.icon} entry={entry} />
                <span>{entry.name}</span><small>ID {entry.id}{chosen.includes(entry.id) ? ' ✓' : ''}</small>
              </Command.Item>)}
            </div>
          </>}
        </Command.List>
        {!busy && !error && result && <div className="fgaa-catalog-paging">
          <button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 48))}>{t('catalog.previous')}</button>
          <span>{t('catalog.total', { count: result.total })}</span>
          <button disabled={result.nextOffset === null} onClick={() => setOffset(result.nextOffset ?? offset)}>{t('catalog.next')}</button>
        </div>}
      </Command>
    </div>
  </div></ModalPortal>;
}
