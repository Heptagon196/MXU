import { useEffect, useMemo, useRef, useState } from 'react';
import { Command } from 'cmdk';
import { Filter, ImageOff, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ModalPortal, useModalFocusTrap } from '@/components/ui/Modal';
import { queryChaldeaCatalog, type CatalogEntry, type CatalogKind, type CatalogResult } from './chaldeaCatalog';
import type { ChaldeaRegion } from './chaldeaConfig';
import type {
  CatalogSortKey,
  CatalogSortSpec,
  CeAdvancedFilter,
  CeStatLeaning,
  NpColor,
  NpTargetScope,
  PersonalInventory,
  ServantAdvancedFilter,
  SortDirection,
} from './catalogAdvancedFilters';
import {
  applyCePickerView,
  applyServantPickerView,
  CATALOG_RARITIES,
  CATALOG_SORT_KEYS,
  CE_KINDS,
  CE_STAT_LEANINGS,
  createBrowserStoragePort,
  hasActiveCeAdvancedFilter,
  hasActiveServantAdvancedFilter,
  inventoryFiltersEnabled,
  loadCePickerPrefs,
  loadServantPickerPrefs,
  NP_COLORS,
  NP_TARGET_SCOPES,
  parseTraitIdsInput,
  resetCePickerState,
  resetServantPickerState,
  saveCePickerPrefs,
  saveServantPickerPrefs,
  SERVANT_ATTRIBUTES,
  SERVANT_GENDERS,
  toggleArrayValue,
  type EnrichedCatalogEntry,
} from './catalogPickerAdapter';
import './catalogPicker.css';

function CatalogImage({ entry }: { entry: CatalogEntry }) {
  const [failed, setFailed] = useState(false);
  return entry.icon && !failed
    ? <img src={entry.icon} alt="" loading="lazy" onError={() => setFailed(true)} />
    : <ImageOff aria-hidden="true" className="text-text-secondary" />;
}

function parseOptionalInt(raw: string, min: number, max: number): number | null {
  if (raw.trim() === '') return null;
  if (!/^\d+$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : null;
}

export function CatalogPicker({
  kind,
  region,
  selected,
  multiple = false,
  excludedIds = [],
  inventory = null,
  onClose,
  onApply,
}: {
  kind: CatalogKind;
  region: ChaldeaRegion;
  selected: number[];
  multiple?: boolean;
  excludedIds?: number[];
  inventory?: PersonalInventory | null;
  onClose(): void;
  onApply(ids: number[], dataVersion: number): void;
}) {
  const { t } = useTranslation('fgaa');
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  useModalFocusTrap({ containerRef: root, initialFocusRef: input, onEscape: onClose });
  const storage = useMemo(() => createBrowserStoragePort(), []);
  const isServant = kind === 'servant';
  const isCe = kind === 'craftEssence';
  const hasInventory = inventoryFiltersEnabled(inventory);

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

  // Independent persisted advanced filter + sort preferences (ephemeral search is never persisted).
  const [servantPrefs, setServantPrefs] = useState<{ filter: ServantAdvancedFilter; sort: CatalogSortSpec }>(() =>
    loadServantPickerPrefs(storage),
  );
  const [cePrefs, setCePrefs] = useState<{ filter: CeAdvancedFilter; sort: CatalogSortSpec }>(() =>
    loadCePickerPrefs(storage),
  );
  const [traitText, setTraitText] = useState(() => servantPrefs.filter.traits.ids.join(', '));
  const [ceSourceText, setCeSourceText] = useState(() => cePrefs.filter.sources.join(', '));
  // Pure Base / MLB effect preview toggle for Craft Essences — never mutates selection, filter, or inventory.
  const [previewMlb, setPreviewMlb] = useState(false);

  const initialIds = useRef(selected);

  useEffect(() => {
    if (isServant) {
      saveServantPickerPrefs(storage, servantPrefs);
    }
  }, [isServant, servantPrefs, storage]);

  useEffect(() => {
    if (isCe) {
      saveCePickerPrefs(storage, cePrefs);
    }
  }, [isCe, cePrefs, storage]);

  useEffect(() => {
    const controller = new AbortController();
    const resolve = async () => {
      for (let index = 0; index < initialIds.current.length; index += 100) {
        const value = await queryChaldeaCatalog(
          { kind, region, ids: initialIds.current.slice(index, index + 100), limit: 100 },
          controller.signal,
        );
        setKnown((previous) => ({ ...previous, ...Object.fromEntries(value.entries.map((e) => [e.id, e])) }));
      }
    };
    void resolve().catch(() => { /* Unresolved IDs stay visible and removable. The main query reports availability. */ });
    return () => controller.abort();
  }, [kind, region, retry]);

  useEffect(() => {
    const controller = new AbortController();
    setBusy(true);
    setError('');
    const timer = setTimeout(() => {
      queryChaldeaCatalog({ kind, region, search, filters, offset }, controller.signal)
        .then((value) => {
          if (controller.signal.aborted) return;
          setResult(value);
          setKnown((previous) => ({ ...previous, ...Object.fromEntries(value.entries.map((e) => [e.id, e])) }));
          setBusy(false);
        })
        .catch((reason) => {
          if (controller.signal.aborted) return;
          setError(reason instanceof Error ? reason.message : 'catalog_failed');
          setBusy(false);
        });
    }, 180);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [kind, region, search, filters, offset, retry]);

  const choose = (id: number) =>
    setChosen((previous) =>
      previous.includes(id) ? previous.filter((value) => value !== id) : multiple ? [...previous, id] : [id],
    );

  const servantRows = useMemo(() => {
    if (!isServant || !result) return null;
    return applyServantPickerView(result.entries as EnrichedCatalogEntry[], {
      search: '',
      filter: servantPrefs.filter,
      sort: servantPrefs.sort,
      excludedIds,
      inventory,
    });
  }, [isServant, result, servantPrefs, excludedIds, inventory]);

  const ceRows = useMemo(() => {
    if (!isCe || !result) return null;
    return applyCePickerView(result.entries as EnrichedCatalogEntry[], {
      search: '',
      filter: cePrefs.filter,
      sort: cePrefs.sort,
      previewMlb,
      excludedIds,
      inventory,
    });
  }, [isCe, result, cePrefs, previewMlb, excludedIds, inventory]);

  const activeAdvancedCount = isServant
    ? (hasActiveServantAdvancedFilter(servantPrefs.filter) ? 1 : 0)
    : isCe
      ? (hasActiveCeAdvancedFilter(cePrefs.filter) ? 1 : 0)
      : 0;

  const currentSort: CatalogSortSpec = isServant ? servantPrefs.sort : cePrefs.sort;
  const setSortKey = (key: CatalogSortKey) => {
    if (isServant) setServantPrefs((p) => ({ ...p, sort: { ...p.sort, key } }));
    else if (isCe) setCePrefs((p) => ({ ...p, sort: { ...p.sort, key } }));
  };
  const setSortDirection = (direction: SortDirection) => {
    if (isServant) setServantPrefs((p) => ({ ...p, sort: { ...p.sort, direction } }));
    else if (isCe) setCePrefs((p) => ({ ...p, sort: { ...p.sort, direction } }));
  };

  const handleResetFilters = () => {
    setFilters({});
    setOffset(0);
    if (isServant) {
      const reset = resetServantPickerState({
        filter: servantPrefs.filter,
        sort: servantPrefs.sort,
        search,
        excludedIds,
      });
      setServantPrefs({ filter: reset.filter, sort: reset.sort });
      setTraitText('');
    } else if (isCe) {
      const reset = resetCePickerState({
        filter: cePrefs.filter,
        sort: cePrefs.sort,
        search,
        excludedIds,
      });
      setCePrefs({ filter: reset.filter, sort: reset.sort });
      setCeSourceText('');
    }
  };

  const displayedCount = isServant
    ? (servantRows?.length ?? 0)
    : isCe
      ? (ceRows?.length ?? 0)
      : (result?.entries.length ?? 0);

  return (
    <ModalPortal>
      <div className="fgaa-catalog-backdrop">
        <div
          ref={root}
          role="dialog"
          aria-modal="true"
          aria-label={t(`catalog.kinds.${kind}`)}
          className="fgaa-catalog-dialog"
          onContextMenu={(event) => {
            event.preventDefault();
            onClose();
          }}
        >
          <Command shouldFilter={false} loop label={t('catalog.search')}>
            <header className="fgaa-catalog-header">
              <Command.Input
                ref={input}
                value={search}
                placeholder={t('catalog.search')}
                aria-label={t('catalog.search')}
                onValueChange={(value) => {
                  setSearch(value);
                  setOffset(0);
                }}
              />
              <button
                aria-label={t('catalog.filters')}
                aria-expanded={showFilters}
                data-active={activeAdvancedCount > 0 || Object.keys(filters).length > 0}
                onClick={() => setShowFilters((value) => !value)}
              >
                <Filter size={20} />
              </button>
              <button aria-label={t('catalog.cancel')} onClick={onClose}>
                <X size={20} />
              </button>
            </header>

            <div className="fgaa-catalog-actions">
              <span>{t('catalog.selected', { count: chosen.length })}</span>
              <button onClick={() => setChosen([])}>{t('catalog.clear')}</button>
              <button
                className="bg-accent text-white"
                disabled={busy || !!error || !result}
                onClick={() => result && onApply(chosen, result.dataVersion)}
              >
                {t('catalog.apply')}
              </button>
            </div>

            {isCe && (
              <div className="fgaa-catalog-preview-bar" role="group" aria-label={t('catalog.advanced.previewMode')}>
                <span>{t('catalog.advanced.previewMode')}:</span>
                <button
                  type="button"
                  className="fgaa-catalog-pill"
                  aria-pressed={!previewMlb}
                  onClick={() => setPreviewMlb(false)}
                >
                  {t('catalog.advanced.previewBase')}
                </button>
                <button
                  type="button"
                  className="fgaa-catalog-pill"
                  aria-pressed={previewMlb}
                  onClick={() => setPreviewMlb(true)}
                >
                  {t('catalog.advanced.previewMlb')}
                </button>
              </div>
            )}

            {chosen.length > 0 && (
              <div className="fgaa-catalog-chips" aria-label={t('catalog.selection')}>
                {chosen.map((id) => (
                  <button
                    key={id}
                    onClick={() => choose(id)}
                    aria-label={t('catalog.remove', { name: known[id]?.name ?? `ID ${id}` })}
                  >
                    {known[id]?.name ?? t('catalog.unresolved', { id })}
                    <X size={14} />
                  </button>
                ))}
              </div>
            )}

            {showFilters && (
              <div className="fgaa-catalog-filters" aria-label={t('catalog.advanced.title')}>
                {Object.entries(result?.facets ?? {}).map(([key, values]) => (
                  <label key={key}>
                    {t(`catalog.facets.${key}`, { defaultValue: key })}
                    <select
                      aria-label={t(`catalog.facets.${key}`, { defaultValue: key })}
                      value={filters[key] === undefined ? '' : String(filters[key])}
                      onChange={(event) => {
                        const picked = values.find((value) => String(value) === event.target.value);
                        setFilters((previous) => {
                          const next = { ...previous };
                          if (picked === undefined) delete next[key];
                          else next[key] = picked;
                          return next;
                        });
                        setOffset(0);
                      }}
                    >
                      <option value="">{t('catalog.any')}</option>
                      {values.map((value) => (
                        <option key={String(value)} value={String(value)}>
                          {value}
                        </option>
                      ))}
                    </select>
                  </label>
                ))}

                {(isServant || isCe) && (
                  <div className="fgaa-catalog-advanced">
                    <div className="fgaa-catalog-adv-row">
                      <label>
                        {t('catalog.advanced.sortBy')}
                        <select
                          aria-label={t('catalog.advanced.sortBy')}
                          value={currentSort.key}
                          onChange={(e) => setSortKey(e.target.value as CatalogSortKey)}
                        >
                          {CATALOG_SORT_KEYS.map((k) => (
                            <option key={k} value={k}>
                              {t(`catalog.advanced.sortKeys.${k}`)}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label>
                        {t('catalog.advanced.sortDirection')}
                        <select
                          aria-label={t('catalog.advanced.sortDirection')}
                          value={currentSort.direction}
                          onChange={(e) => setSortDirection(e.target.value as SortDirection)}
                        >
                          <option value="asc">{t('catalog.advanced.directions.asc')}</option>
                          <option value="desc">{t('catalog.advanced.directions.desc')}</option>
                        </select>
                      </label>
                      <div className="fgaa-catalog-pill-group" role="group" aria-label={t('catalog.advanced.rarity')}>
                        <span>{t('catalog.advanced.rarity')}:</span>
                        {CATALOG_RARITIES.map((rarity) => {
                          const active = isServant
                            ? servantPrefs.filter.rarities.includes(rarity)
                            : cePrefs.filter.rarities.includes(rarity);
                          return (
                            <button
                              key={rarity}
                              type="button"
                              className="fgaa-catalog-pill"
                              aria-pressed={active}
                              onClick={() => {
                                if (isServant) {
                                  setServantPrefs((p) => ({
                                    ...p,
                                    filter: {
                                      ...p.filter,
                                      rarities: toggleArrayValue(p.filter.rarities, rarity),
                                    },
                                  }));
                                } else {
                                  setCePrefs((p) => ({
                                    ...p,
                                    filter: {
                                      ...p.filter,
                                      rarities: toggleArrayValue(p.filter.rarities, rarity),
                                    },
                                  }));
                                }
                              }}
                            >
                              {rarity}★
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {isServant && (
                      <>
                        <div className="fgaa-catalog-adv-row">
                          <div className="fgaa-catalog-pill-group" role="group" aria-label={t('catalog.advanced.attribute')}>
                            <span>{t('catalog.advanced.attribute')}:</span>
                            {SERVANT_ATTRIBUTES.map((attr) => (
                              <button
                                key={attr}
                                type="button"
                                className="fgaa-catalog-pill"
                                aria-pressed={servantPrefs.filter.attributes.includes(attr)}
                                onClick={() =>
                                  setServantPrefs((p) => ({
                                    ...p,
                                    filter: {
                                      ...p.filter,
                                      attributes: toggleArrayValue(p.filter.attributes, attr),
                                    },
                                  }))
                                }
                              >
                                {t(`catalog.advanced.attributes.${attr}`)}
                              </button>
                            ))}
                          </div>
                          <div className="fgaa-catalog-pill-group" role="group" aria-label={t('catalog.advanced.gender')}>
                            <span>{t('catalog.advanced.gender')}:</span>
                            {SERVANT_GENDERS.map((g) => (
                              <button
                                key={g}
                                type="button"
                                className="fgaa-catalog-pill"
                                aria-pressed={servantPrefs.filter.genders.includes(g)}
                                onClick={() =>
                                  setServantPrefs((p) => ({
                                    ...p,
                                    filter: {
                                      ...p.filter,
                                      genders: toggleArrayValue(p.filter.genders, g),
                                    },
                                  }))
                                }
                              >
                                {t(`catalog.advanced.genders.${g}`)}
                              </button>
                            ))}
                          </div>
                        </div>

                        <div className="fgaa-catalog-adv-row">
                          <label>
                            {t('catalog.advanced.npColor')}
                            <select
                              aria-label={t('catalog.advanced.npColor')}
                              value={servantPrefs.filter.npMatch.color ?? ''}
                              onChange={(e) =>
                                setServantPrefs((p) => ({
                                  ...p,
                                  filter: {
                                    ...p.filter,
                                    npMatch: {
                                      ...p.filter.npMatch,
                                      color: e.target.value ? (e.target.value as NpColor) : null,
                                    },
                                  },
                                }))
                              }
                            >
                              <option value="">{t('catalog.any')}</option>
                              {NP_COLORS.map((c) => (
                                <option key={c} value={c}>
                                  {t(`catalog.advanced.npColors.${c}`)}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label>
                            {t('catalog.advanced.npTarget')}
                            <select
                              aria-label={t('catalog.advanced.npTarget')}
                              value={servantPrefs.filter.npMatch.target ?? ''}
                              onChange={(e) =>
                                setServantPrefs((p) => ({
                                  ...p,
                                  filter: {
                                    ...p.filter,
                                    npMatch: {
                                      ...p.filter.npMatch,
                                      target: e.target.value ? (e.target.value as NpTargetScope) : null,
                                    },
                                  },
                                }))
                              }
                            >
                              <option value="">{t('catalog.any')}</option>
                              {NP_TARGET_SCOPES.map((s) => (
                                <option key={s} value={s}>
                                  {t(`catalog.advanced.npTargets.${s}`)}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label>
                            {t('catalog.advanced.traits')}
                            <input
                              type="text"
                              value={traitText}
                              placeholder="e.g. 2000, 2001"
                              onChange={(e) => {
                                setTraitText(e.target.value);
                                const ids = parseTraitIdsInput(e.target.value);
                                setServantPrefs((p) => ({
                                  ...p,
                                  filter: { ...p.filter, traits: { ...p.filter.traits, ids } },
                                }));
                              }}
                            />
                          </label>
                          <label>
                            {t('catalog.advanced.traitsMode')}
                            <select
                              aria-label={t('catalog.advanced.traitsMode')}
                              value={servantPrefs.filter.traits.mode}
                              onChange={(e) =>
                                setServantPrefs((p) => ({
                                  ...p,
                                  filter: {
                                    ...p.filter,
                                    traits: { ...p.filter.traits, mode: e.target.value as 'all' | 'any' },
                                  },
                                }))
                              }
                            >
                              <option value="all">{t('catalog.advanced.modeAll')}</option>
                              <option value="any">{t('catalog.advanced.modeAny')}</option>
                            </select>
                          </label>
                        </div>

                        <div className="fgaa-catalog-adv-row">
                          <label className="fgaa-catalog-inline-check">
                            <input
                              type="checkbox"
                              disabled={!hasInventory}
                              checked={servantPrefs.filter.ownedOnly}
                              onChange={(e) =>
                                setServantPrefs((p) => ({
                                  ...p,
                                  filter: { ...p.filter, ownedOnly: e.target.checked },
                                }))
                              }
                            />
                            {t('catalog.advanced.ownedOnly')}
                          </label>
                          <label>
                            {t('catalog.advanced.bondMin')}
                            <input
                              type="number"
                              min={0}
                              max={15}
                              disabled={!hasInventory}
                              value={servantPrefs.filter.bondMin ?? ''}
                              onChange={(e) =>
                                setServantPrefs((p) => ({
                                  ...p,
                                  filter: { ...p.filter, bondMin: parseOptionalInt(e.target.value, 0, 15) },
                                }))
                              }
                            />
                          </label>
                          <label>
                            {t('catalog.advanced.bondMax')}
                            <input
                              type="number"
                              min={0}
                              max={15}
                              disabled={!hasInventory}
                              value={servantPrefs.filter.bondMax ?? ''}
                              onChange={(e) =>
                                setServantPrefs((p) => ({
                                  ...p,
                                  filter: { ...p.filter, bondMax: parseOptionalInt(e.target.value, 0, 15) },
                                }))
                              }
                            />
                          </label>
                        </div>
                        {!hasInventory && (
                          <p className="fgaa-catalog-hint">{t('catalog.advanced.inventoryDisabledHint')}</p>
                        )}
                      </>
                    )}

                    {isCe && (
                      <>
                        <div className="fgaa-catalog-adv-row">
                          <div className="fgaa-catalog-pill-group" role="group" aria-label={t('catalog.advanced.ceType')}>
                            <span>{t('catalog.advanced.ceType')}:</span>
                            {CE_KINDS.map((ceType) => (
                              <button
                                key={ceType}
                                type="button"
                                className="fgaa-catalog-pill"
                                aria-pressed={cePrefs.filter.ceTypes.includes(ceType)}
                                onClick={() =>
                                  setCePrefs((p) => ({
                                    ...p,
                                    filter: {
                                      ...p.filter,
                                      ceTypes: toggleArrayValue(p.filter.ceTypes, ceType),
                                    },
                                  }))
                                }
                              >
                                {t(`catalog.advanced.ceTypes.${ceType}`)}
                              </button>
                            ))}
                          </div>
                          <label>
                            {t('catalog.advanced.ceSource')}
                            <input
                              type="text"
                              value={ceSourceText}
                              placeholder="gacha, event..."
                              onChange={(e) => {
                                setCeSourceText(e.target.value);
                                const sources = e.target.value
                                  .split(/[\s,，;]+/)
                                  .map((s) => s.trim())
                                  .filter(Boolean);
                                setCePrefs((p) => ({
                                  ...p,
                                  filter: { ...p.filter, sources },
                                }));
                              }}
                            />
                          </label>
                          <label>
                            {t('catalog.advanced.statLeaning')}
                            <select
                              aria-label={t('catalog.advanced.statLeaning')}
                              value={cePrefs.filter.statLeaning ?? ''}
                              onChange={(e) =>
                                setCePrefs((p) => ({
                                  ...p,
                                  filter: {
                                    ...p.filter,
                                    statLeaning: e.target.value ? (e.target.value as CeStatLeaning) : null,
                                  },
                                }))
                              }
                            >
                              <option value="">{t('catalog.any')}</option>
                              {CE_STAT_LEANINGS.map((s) => (
                                <option key={s} value={s}>
                                  {t(`catalog.advanced.statLeanings.${s}`)}
                                </option>
                              ))}
                            </select>
                          </label>
                        </div>

                        <div className="fgaa-catalog-adv-row">
                          <label>
                            {t('catalog.advanced.costMin')}
                            <input
                              type="number"
                              min={0}
                              max={20}
                              value={cePrefs.filter.costMin ?? ''}
                              onChange={(e) =>
                                setCePrefs((p) => ({
                                  ...p,
                                  filter: { ...p.filter, costMin: parseOptionalInt(e.target.value, 0, 20) },
                                }))
                              }
                            />
                          </label>
                          <label>
                            {t('catalog.advanced.costMax')}
                            <input
                              type="number"
                              min={0}
                              max={20}
                              value={cePrefs.filter.costMax ?? ''}
                              onChange={(e) =>
                                setCePrefs((p) => ({
                                  ...p,
                                  filter: { ...p.filter, costMax: parseOptionalInt(e.target.value, 0, 20) },
                                }))
                              }
                            />
                          </label>
                          <label>
                            {t('catalog.advanced.startingNpMin')}
                            <input
                              type="number"
                              min={0}
                              max={100}
                              value={cePrefs.filter.startingNpMin ?? ''}
                              onChange={(e) =>
                                setCePrefs((p) => ({
                                  ...p,
                                  filter: { ...p.filter, startingNpMin: parseOptionalInt(e.target.value, 0, 100) },
                                }))
                              }
                            />
                          </label>
                          <label>
                            {t('catalog.advanced.startingNpMax')}
                            <input
                              type="number"
                              min={0}
                              max={100}
                              value={cePrefs.filter.startingNpMax ?? ''}
                              onChange={(e) =>
                                setCePrefs((p) => ({
                                  ...p,
                                  filter: { ...p.filter, startingNpMax: parseOptionalInt(e.target.value, 0, 100) },
                                }))
                              }
                            />
                          </label>
                        </div>

                        <div className="fgaa-catalog-adv-row">
                          <label className="fgaa-catalog-inline-check">
                            <input
                              type="checkbox"
                              checked={cePrefs.filter.includeConditionalNp}
                              onChange={(e) =>
                                setCePrefs((p) => ({
                                  ...p,
                                  filter: { ...p.filter, includeConditionalNp: e.target.checked },
                                }))
                              }
                            />
                            {t('catalog.advanced.includeConditionalNp')}
                          </label>
                          <label className="fgaa-catalog-inline-check">
                            <input
                              type="checkbox"
                              checked={cePrefs.filter.requireMlbFilter}
                              onChange={(e) =>
                                setCePrefs((p) => ({
                                  ...p,
                                  filter: { ...p.filter, requireMlbFilter: e.target.checked },
                                }))
                              }
                            />
                            {t('catalog.advanced.requireMlbFilter')}
                          </label>
                          <label className="fgaa-catalog-inline-check">
                            <input
                              type="checkbox"
                              checked={cePrefs.filter.eventBonusOnly}
                              onChange={(e) =>
                                setCePrefs((p) => ({
                                  ...p,
                                  filter: { ...p.filter, eventBonusOnly: e.target.checked },
                                }))
                              }
                            />
                            {t('catalog.advanced.eventBonusOnly')}
                          </label>
                          <label className="fgaa-catalog-inline-check">
                            <input
                              type="checkbox"
                              checked={cePrefs.filter.bondBonusOnly}
                              onChange={(e) =>
                                setCePrefs((p) => ({
                                  ...p,
                                  filter: { ...p.filter, bondBonusOnly: e.target.checked },
                                }))
                              }
                            />
                            {t('catalog.advanced.bondBonusOnly')}
                          </label>
                          <label className="fgaa-catalog-inline-check">
                            <input
                              type="checkbox"
                              disabled={!hasInventory}
                              checked={cePrefs.filter.ownedOnly}
                              onChange={(e) =>
                                setCePrefs((p) => ({
                                  ...p,
                                  filter: { ...p.filter, ownedOnly: e.target.checked },
                                }))
                              }
                            />
                            {t('catalog.advanced.ownedOnly')}
                          </label>
                          <label className="fgaa-catalog-inline-check">
                            <input
                              type="checkbox"
                              disabled={!hasInventory}
                              checked={cePrefs.filter.confirmedMlbOnly}
                              onChange={(e) =>
                                setCePrefs((p) => ({
                                  ...p,
                                  filter: { ...p.filter, confirmedMlbOnly: e.target.checked },
                                }))
                              }
                            />
                            {t('catalog.advanced.confirmedMlbOnly')}
                          </label>
                        </div>
                        {!hasInventory && (
                          <p className="fgaa-catalog-hint">{t('catalog.advanced.inventoryDisabledHint')}</p>
                        )}
                      </>
                    )}
                  </div>
                )}

                <button type="button" onClick={handleResetFilters}>
                  {isServant || isCe ? t('catalog.advanced.resetPreserveExclusions') : t('catalog.resetFilters')}
                </button>
              </div>
            )}

            {busy && <p role="status" className="p-4">{t('catalog.loading')}</p>}
            {error && (
              <div role="alert" className="p-4">
                <p>{t(error === 'data_unavailable' ? 'catalog.dataUnavailable' : 'catalog.failed')}</p>
                <button onClick={() => setRetry((value) => value + 1)}>{t('catalog.retry')}</button>
              </div>
            )}

            <Command.List className="fgaa-catalog-list" label={t(`catalog.kinds.${kind}`)} aria-busy={busy}>
              {!busy && !error && (
                <>
                  <Command.Empty>{t('catalog.empty')}</Command.Empty>
                  <div className="fgaa-catalog-grid">
                    {isServant &&
                      servantRows?.map(({ entry, match }) => (
                        <Command.Item
                          key={entry.id}
                          value={String(entry.id)}
                          onSelect={() => choose(entry.id)}
                          data-chosen={chosen.includes(entry.id)}
                        >
                          <CatalogImage key={entry.icon} entry={entry} />
                          <span>{entry.name}</span>
                          <small>
                            ID {entry.id}
                            {entry.rarity != null ? ` · ${entry.rarity}★` : ''}
                            {entry.cost != null ? ` · C${entry.cost}` : ''}
                            {chosen.includes(entry.id) ? ' ✓' : ''}
                          </small>
                          {match.partialFormMatch && (
                            <span className="fgaa-catalog-badge">
                              {t('catalog.advanced.partialFormMatch', {
                                forms: match.matchedFormLabels.join(', '),
                              })}
                            </span>
                          )}
                        </Command.Item>
                      ))}

                    {isCe &&
                      ceRows?.map(({ entry, preview }) => (
                        <Command.Item
                          key={entry.id}
                          value={String(entry.id)}
                          onSelect={() => choose(entry.id)}
                          data-chosen={chosen.includes(entry.id)}
                        >
                          <CatalogImage key={entry.icon} entry={entry} />
                          <span>{entry.name}</span>
                          <small>
                            ID {entry.id}
                            {entry.cost != null ? ` · C${entry.cost}` : ''}
                            {chosen.includes(entry.id) ? ' ✓' : ''}
                          </small>
                          {preview.unconditionalStartingNp !== null && (
                            <span className="fgaa-catalog-badge">
                              {t('catalog.advanced.previewStartNp', { value: preview.unconditionalStartingNp })}
                            </span>
                          )}
                          {preview.effectSummary && (
                            <span className="fgaa-catalog-preview-note">{preview.effectSummary}</span>
                          )}
                        </Command.Item>
                      ))}

                    {!isServant &&
                      !isCe &&
                      result?.entries.map((entry) => (
                        <Command.Item
                          key={entry.id}
                          value={String(entry.id)}
                          onSelect={() => choose(entry.id)}
                          data-chosen={chosen.includes(entry.id)}
                        >
                          <CatalogImage key={entry.icon} entry={entry} />
                          <span>{entry.name}</span>
                          <small>
                            ID {entry.id}
                            {chosen.includes(entry.id) ? ' ✓' : ''}
                          </small>
                        </Command.Item>
                      ))}
                  </div>
                </>
              )}
            </Command.List>

            {!busy && !error && result && (
              <div className="fgaa-catalog-paging">
                <button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 48))}>
                  {t('catalog.previous')}
                </button>
                <span>
                  {t('catalog.total', { count: result.total })}
                  {(isServant || isCe) && displayedCount !== result.entries.length
                    ? ` · ${t('catalog.advanced.filteredCount', {
                        shown: displayedCount,
                        total: result.entries.length,
                      })}`
                    : ''}
                </span>
                <button
                  disabled={result.nextOffset === null}
                  onClick={() => setOffset(result.nextOffset ?? offset)}
                >
                  {t('catalog.next')}
                </button>
              </div>
            )}
          </Command>
        </div>
      </div>
    </ModalPortal>
  );
}
