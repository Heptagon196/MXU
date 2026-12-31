import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Command } from 'cmdk';
import { Check, Filter, ImageOff, Plus, RefreshCw, Search, SlidersHorizontal, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { CheckboxInput, formInputClass } from '@/components/FormControls';
import { ModalPortal, useModalFocusTrap } from '@/components/ui/Modal';
import { AtlasQuestPicker } from './AtlasQuestPicker';
import { useChaldeaDataStore } from './chaldea/chaldeaDataStore';
import { TraitPickerModal } from './chaldea/TraitPickerModal';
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

const LazyChaldeaAccountSyncModal = lazy(() =>
  import('./laplace/ChaldeaAccountSyncModal').then((m) => ({
    default: m.ChaldeaAccountSyncModal,
  })),
);

/** Player-facing sort keys (omits internal raw `id` since `collectionNo` is already provided). */
export const VISIBLE_CATALOG_SORT_KEYS: readonly CatalogSortKey[] = CATALOG_SORT_KEYS.filter(
  (key) => key !== 'id',
);

function CatalogImage({ entry }: { entry: CatalogEntry }) {
  const [failed, setFailed] = useState(false);
  return entry.icon && !failed ? (
    <img src={entry.icon} alt="" loading="lazy" onError={() => setFailed(true)} />
  ) : (
    <ImageOff aria-hidden="true" className="text-text-muted" />
  );
}

function parseOptionalInt(raw: string, min: number, max: number): number | null {
  if (raw.trim() === '') return null;
  if (!/^\d+$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : null;
}

export interface CatalogPickerProps {
  kind: CatalogKind;
  region: ChaldeaRegion;
  selected: number[];
  multiple?: boolean;
  excludedIds?: number[];
  inventory?: PersonalInventory | null;
  onOpenBoxSync?: () => void;
  onClose(): void;
  onApply(ids: number[], dataVersion: number): void;
}

export function CatalogPicker(props: CatalogPickerProps) {
  if (props.kind === 'quest') {
    return (
      <AtlasQuestPicker
        region={props.region}
        selected={props.selected}
        multiple={props.multiple}
        onClose={props.onClose}
        onApply={props.onApply}
      />
    );
  }
  return <CatalogPickerInner {...props} />;
}

function CatalogPickerInner({
  kind,
  region,
  selected,
  multiple = false,
  excludedIds = [],
  inventory = null,
  onOpenBoxSync,
  onClose,
  onApply,
}: CatalogPickerProps) {
  const { t } = useTranslation('fgaa');
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const isAndroid = typeof window !== 'undefined' && '__FGAA_ANDROID__' in window;
  const [traitPickerOpen, setTraitPickerOpen] = useState(false);
  const [boxSyncOpen, setBoxSyncOpen] = useState(false);
  useModalFocusTrap({
    active: !traitPickerOpen && !boxSyncOpen,
    containerRef: root,
    initialFocusRef: isAndroid ? root : input,
    onEscape: onClose,
    zIndex: 1300,
  });
  const storage = useMemo(() => createBrowserStoragePort(), []);
  const wikiIndex = useChaldeaDataStore((s) => s.wikiIndex);
  const traitCatalog = useMemo(() => wikiIndex?.traitCatalog ?? [], [wikiIndex]);
  const traitNameById = useMemo(() => {
    const map = new Map<number, string>();
    for (const entry of traitCatalog) {
      map.set(entry.id, entry.name);
    }
    return map;
  }, [traitCatalog]);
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
  const [pickedTraitNames, setPickedTraitNames] = useState<Record<number, string>>({});
  const [ceSourceText, setCeSourceText] = useState(() => cePrefs.filter.sources.join(', '));
  // Pure Base / MLB effect preview toggle for Craft Essences — never mutates selection, filter, or inventory.
  const [previewMlb, setPreviewMlb] = useState(false);

  const initialIds = useRef(selected);

  useEffect(() => {
    if (!isServant || !showFilters || traitCatalog.length > 0) return;
    void useChaldeaDataStore.getState().ensureSection('core').catch(() => {});
  }, [isServant, showFilters, traitCatalog.length]);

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
    void resolve().catch(() => {
      /* Unresolved IDs stay visible and removable. The main query reports availability. */
    });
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
    }, 140);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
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
    ? hasActiveServantAdvancedFilter(servantPrefs.filter)
      ? 1
      : 0
    : isCe
      ? hasActiveCeAdvancedFilter(cePrefs.filter)
        ? 1
        : 0
      : 0;
  const activeFilterCount = activeAdvancedCount + Object.keys(filters).length;

  const currentSort: CatalogSortSpec = isServant ? servantPrefs.sort : cePrefs.sort;
  const setSortKey = (key: CatalogSortKey) => {
    if (isServant) setServantPrefs((p) => ({ ...p, sort: { ...p.sort, key } }));
    else if (isCe) setCePrefs((p) => ({ ...p, sort: { ...p.sort, key } }));
  };
  const setSortDirection = (direction: SortDirection) => {
    if (isServant) setServantPrefs((p) => ({ ...p, sort: { ...p.sort, direction } }));
    else if (isCe) setCePrefs((p) => ({ ...p, sort: { ...p.sort, direction } }));
  };

  const toggleRarity = (rarity: number) => {
    if (isServant) {
      setServantPrefs((p) => ({
        ...p,
        filter: {
          ...p.filter,
          rarities: toggleArrayValue(p.filter.rarities, rarity),
        },
      }));
    } else if (isCe) {
      setCePrefs((p) => ({
        ...p,
        filter: {
          ...p.filter,
          rarities: toggleArrayValue(p.filter.rarities, rarity),
        },
      }));
    }
  };

  const toggleFacetQuick = (facetKey: string, value: string | number) => {
    setFilters((previous) => {
      const next = { ...previous };
      if (String(next[facetKey]) === String(value)) delete next[facetKey];
      else next[facetKey] = value;
      return next;
    });
    setOffset(0);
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
      setPickedTraitNames({});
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

  const handleOpenBoxSync = () => {
    if (onOpenBoxSync) {
      onOpenBoxSync();
    } else {
      setBoxSyncOpen(true);
    }
  };

  const handleAddTraits = (items: Array<{ id: number; name: string }>) => {
    if (items.length === 0) return;
    setPickedTraitNames((prev) => {
      const next = { ...prev };
      for (const item of items) next[item.id] = item.name;
      return next;
    });
    setServantPrefs((p) => {
      const existing = new Set(p.filter.traits.ids);
      for (const item of items) existing.add(item.id);
      return {
        ...p,
        filter: {
          ...p.filter,
          traits: { ...p.filter.traits, ids: [...existing] },
        },
      };
    });
  };

  const handleRemoveTrait = (id: number) => {
    setServantPrefs((p) => ({
      ...p,
      filter: {
        ...p.filter,
        traits: { ...p.filter.traits, ids: p.filter.traits.ids.filter((x) => x !== id) },
      },
    }));
  };

  const displayedCount = isServant
    ? (servantRows?.length ?? 0)
    : isCe
      ? (ceRows?.length ?? 0)
      : (result?.entries.length ?? 0);

  // Pick the first facet for direct quick-filter pills on non-servant/non-CE pickers (Items, Quests, Command Codes, etc.)
  const primaryFacetEntry = useMemo(() => {
    const entries = Object.entries(result?.facets ?? {});
    if (isServant) return entries.find(([k]) => /class/i.test(k)) ?? null;
    if (isCe) return null;
    return entries[0] ?? null;
  }, [result?.facets, isServant, isCe]);

  const quickRarities = [5, 4, 3, 2, 1] as const;

  return (
    <ModalPortal>
      <div
        className="fgaa-catalog-backdrop"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        <div
          ref={root}
          tabIndex={-1}
          role="dialog"
          aria-modal="true"
          aria-label={t(`catalog.kinds.${kind}`)}
          className="mxu-overlay-surface fgaa-catalog-dialog"
          onMouseDown={(event) => event.stopPropagation()}
          onContextMenu={(event) => {
            event.preventDefault();
            onClose();
          }}
        >
          <Command shouldFilter={false} loop label={t('catalog.search')}>
            {/* Compact single-row landscape-friendly header: short search left, direct quick-filters middle, filter modal + apply + close right */}
            <header className="fgaa-catalog-header">
              <div className="fgaa-catalog-search-box">
                <Search size={14} className="fgaa-catalog-search-icon" aria-hidden="true" />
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
                {search && (
                  <button
                    type="button"
                    className="fgaa-catalog-search-clear"
                    aria-label={t('catalog.clear')}
                    onClick={() => {
                      setSearch('');
                      setOffset(0);
                    }}
                  >
                    <X size={13} />
                  </button>
                )}
              </div>

              {/* Direct one-tap quick filters right in the top bar */}
              <div className="fgaa-catalog-quickbar" aria-label={t('catalog.quickFilters')}>
                {isServant && (
                  <>
                    {quickRarities.map((rarity) => (
                      <button
                        key={`r-${rarity}`}
                        type="button"
                        className="fgaa-catalog-qpill"
                        aria-pressed={servantPrefs.filter.rarities.includes(rarity)}
                        onClick={() => toggleRarity(rarity)}
                      >
                        {rarity}★
                      </button>
                    ))}
                    <span className="fgaa-catalog-qdiv" aria-hidden="true" />
                    {NP_COLORS.map((c) => (
                      <button
                        key={`np-${c}`}
                        type="button"
                        className="fgaa-catalog-qpill"
                        data-np-color={c}
                        aria-pressed={servantPrefs.filter.npMatch.color === c}
                        onClick={() =>
                          setServantPrefs((p) => ({
                            ...p,
                            filter: {
                              ...p.filter,
                              npMatch: {
                                ...p.filter.npMatch,
                                color: p.filter.npMatch.color === c ? null : c,
                              },
                            },
                          }))
                        }
                      >
                        {t(`catalog.advanced.npColors.${c}`)}
                      </button>
                    ))}
                    {primaryFacetEntry && (
                      <>
                        <span className="fgaa-catalog-qdiv" aria-hidden="true" />
                        {primaryFacetEntry[1].slice(0, 12).map((val) => {
                          const label = t(`catalog.classShort.${String(val)}`, {
                            defaultValue: String(val),
                          });
                          return (
                            <button
                              key={`f-${String(val)}`}
                              type="button"
                              className="fgaa-catalog-qpill"
                              aria-pressed={String(filters[primaryFacetEntry[0]]) === String(val)}
                              onClick={() => toggleFacetQuick(primaryFacetEntry[0], val)}
                            >
                              {label}
                            </button>
                          );
                        })}
                      </>
                    )}
                  </>
                )}

                {isCe && (
                  <>
                    {([5, 4, 3] as const).map((rarity) => (
                      <button
                        key={`r-${rarity}`}
                        type="button"
                        className="fgaa-catalog-qpill"
                        aria-pressed={cePrefs.filter.rarities.includes(rarity)}
                        onClick={() => toggleRarity(rarity)}
                      >
                        {rarity}★
                      </button>
                    ))}
                    <span className="fgaa-catalog-qdiv" aria-hidden="true" />
                    <button
                      type="button"
                      className="fgaa-catalog-qpill"
                      aria-pressed={previewMlb}
                      onClick={() => setPreviewMlb((v) => !v)}
                    >
                      {previewMlb ? t('catalog.advanced.previewMlb') : t('catalog.advanced.previewBase')}
                    </button>
                    <button
                      type="button"
                      className="fgaa-catalog-qpill"
                      aria-pressed={cePrefs.filter.eventBonusOnly}
                      onClick={() =>
                        setCePrefs((p) => ({
                          ...p,
                          filter: { ...p.filter, eventBonusOnly: !p.filter.eventBonusOnly },
                        }))
                      }
                    >
                      {t('catalog.advanced.eventBonusOnly')}
                    </button>
                    <button
                      type="button"
                      className="fgaa-catalog-qpill"
                      aria-pressed={cePrefs.filter.bondBonusOnly}
                      onClick={() =>
                        setCePrefs((p) => ({
                          ...p,
                          filter: { ...p.filter, bondBonusOnly: !p.filter.bondBonusOnly },
                        }))
                      }
                    >
                      {t('catalog.advanced.bondBonusOnly')}
                    </button>
                  </>
                )}

                {!isServant && !isCe && primaryFacetEntry && (
                  <>
                    {primaryFacetEntry[1].slice(0, 12).map((val) => (
                      <button
                        key={`f-${String(val)}`}
                        type="button"
                        className="fgaa-catalog-qpill"
                        aria-pressed={String(filters[primaryFacetEntry[0]]) === String(val)}
                        onClick={() => toggleFacetQuick(primaryFacetEntry[0], val)}
                      >
                        {String(val)}
                      </button>
                    ))}
                  </>
                )}
              </div>

              {/* Right action cluster: Advanced Filter popup trigger, Clear, Confirm, Close */}
              <div className="fgaa-catalog-head-actions">
                <button
                  type="button"
                  className="fgaa-catalog-icon-btn"
                  aria-label={t('catalog.filters')}
                  aria-expanded={showFilters}
                  data-active={activeFilterCount > 0}
                  onClick={() => setShowFilters((value) => !value)}
                  title={t('catalog.filters')}
                >
                  <Filter size={16} />
                  {activeFilterCount > 0 && (
                    <span className="fgaa-catalog-filter-dot" aria-hidden="true" />
                  )}
                </button>
                <button
                  type="button"
                  className="fgaa-catalog-clear-btn"
                  onClick={() => setChosen([])}
                  disabled={chosen.length === 0}
                >
                  {t('catalog.clear')}
                </button>
                <button
                  type="button"
                  className="fgaa-catalog-apply-btn"
                  aria-label={t('catalog.apply')}
                  disabled={busy || !!error || !result}
                  onClick={() => result && onApply(chosen, result.dataVersion)}
                >
                  <span>{t('catalog.apply')}</span>
                  {chosen.length > 0 && (
                    <span className="fgaa-catalog-count-pill" aria-hidden="true">
                      {chosen.length}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  className="fgaa-catalog-icon-btn"
                  aria-label={t('catalog.cancel')}
                  onClick={onClose}
                  title={t('catalog.cancel')}
                >
                  <X size={17} />
                </button>
              </div>
            </header>

            {/* Compact selected chips strip (only shown when items are selected) */}
            {chosen.length > 0 && (
              <div className="fgaa-catalog-chips" aria-label={t('catalog.selection')}>
                {chosen.map((id) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => choose(id)}
                    aria-label={t('catalog.remove', { name: known[id]?.name ?? `ID ${id}` })}
                  >
                    <span className="truncate max-w-[140px]">
                      {known[id]?.name ?? t('catalog.unresolved', { id })}
                    </span>
                    <X size={12} aria-hidden="true" />
                  </button>
                ))}
              </div>
            )}

            {/* Main body wrapper so Advanced Filter floats cleanly as a popup modal without squishing the grid */}
            <div className="fgaa-catalog-body">
              {busy && (
                <p role="status" className="p-4 text-center text-xs text-text-secondary">
                  {t('catalog.loading')}
                </p>
              )}
              {error && (
                <div role="alert" className="p-4 text-center space-y-2 text-xs text-error">
                  <p>{t(error === 'data_unavailable' ? 'catalog.dataUnavailable' : 'catalog.failed')}</p>
                  <button
                    type="button"
                    className="rounded-lg border border-border bg-bg-secondary px-3 py-1.5 text-text-primary"
                    onClick={() => setRetry((value) => value + 1)}
                  >
                    {t('catalog.retry')}
                  </button>
                </div>
              )}

              <Command.List className="fgaa-catalog-list" label={t(`catalog.kinds.${kind}`)} aria-busy={busy}>
                {!busy && !error && (
                  <>
                    <Command.Empty>{t('catalog.empty')}</Command.Empty>
                    <div className="fgaa-catalog-grid">
                      {isServant &&
                        servantRows?.map(({ entry, match }) => {
                          const isSelected = chosen.includes(entry.id);
                          return (
                            <Command.Item
                              key={entry.id}
                              value={String(entry.id)}
                              onSelect={() => choose(entry.id)}
                              data-chosen={isSelected}
                              title={`${entry.name} (ID ${entry.id})`}
                            >
                              <div className="fgaa-catalog-thumb">
                                <CatalogImage key={entry.icon} entry={entry} />
                                {isSelected && (
                                  <span className="fgaa-catalog-check" aria-hidden="true">
                                    <Check size={11} strokeWidth={3} />
                                  </span>
                                )}
                                {match.partialFormMatch && (
                                  <span
                                    className="fgaa-catalog-corner-tag"
                                    title={t('catalog.advanced.partialFormMatch', {
                                      forms: match.matchedFormLabels.join(', '),
                                    })}
                                  >
                                    {t('catalog.formTag')}
                                  </span>
                                )}
                              </div>
                              <span className="fgaa-catalog-name">{entry.name}</span>
                            </Command.Item>
                          );
                        })}

                      {isCe &&
                        ceRows?.map(({ entry, preview }) => {
                          const isSelected = chosen.includes(entry.id);
                          return (
                            <Command.Item
                              key={entry.id}
                              value={String(entry.id)}
                              onSelect={() => choose(entry.id)}
                              data-chosen={isSelected}
                              title={
                                preview.effectSummary
                                  ? `${entry.name} · ${preview.effectSummary}`
                                  : `${entry.name} (ID ${entry.id})`
                              }
                            >
                              <div className="fgaa-catalog-thumb">
                                <CatalogImage key={entry.icon} entry={entry} />
                                {isSelected && (
                                  <span className="fgaa-catalog-check" aria-hidden="true">
                                    <Check size={11} strokeWidth={3} />
                                  </span>
                                )}
                                {preview.unconditionalStartingNp !== null &&
                                  preview.unconditionalStartingNp > 0 && (
                                    <span className="fgaa-catalog-corner-tag">
                                      NP{preview.unconditionalStartingNp}%
                                    </span>
                                  )}
                              </div>
                              <span className="fgaa-catalog-name">{entry.name}</span>
                            </Command.Item>
                          );
                        })}

                      {!isServant &&
                        !isCe &&
                        result?.entries.map((entry) => {
                          const isSelected = chosen.includes(entry.id);
                          return (
                            <Command.Item
                              key={entry.id}
                              value={String(entry.id)}
                              onSelect={() => choose(entry.id)}
                              data-chosen={isSelected}
                              title={`${entry.name} (ID ${entry.id})`}
                            >
                              <div className="fgaa-catalog-thumb">
                                <CatalogImage key={entry.icon} entry={entry} />
                                {isSelected && (
                                  <span className="fgaa-catalog-check" aria-hidden="true">
                                    <Check size={11} strokeWidth={3} />
                                  </span>
                                )}
                              </div>
                              <span className="fgaa-catalog-name">{entry.name}</span>
                            </Command.Item>
                          );
                        })}
                    </div>
                  </>
                )}
              </Command.List>

              {/* Floating Popup Modal for Advanced Filters — NEVER crushes the item grid! */}
              {showFilters && (
                <div
                  role="dialog"
                  aria-modal="true"
                  className="mxu-overlay-surface fgaa-catalog-filter-popover"
                  aria-label={t('catalog.advanced.title')}
                >
                  <div className="fgaa-catalog-filter-head">
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-text-primary">
                      <SlidersHorizontal size={14} className="text-accent" aria-hidden="true" />
                      {t('catalog.advanced.title')}
                    </span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        className="fgaa-catalog-filter-reset"
                        onClick={handleResetFilters}
                      >
                        {t('wiki.actions.resetFilters')}
                      </button>
                      <button
                        type="button"
                        className="fgaa-catalog-filter-done"
                        onClick={() => setShowFilters(false)}
                      >
                        {t('catalog.done')}
                      </button>
                    </div>
                  </div>

                  <div className="fgaa-catalog-filter-scroll">
                    {Object.keys(result?.facets ?? {}).length > 0 && (
                      <div className="fgaa-catalog-adv-row">
                        {Object.entries(result?.facets ?? {}).map(([key, values]) => (
                          <label key={key}>
                            {t(`catalog.facets.${key}`, { defaultValue: key })}
                            <select
                              className={formInputClass}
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
                      </div>
                    )}

                    {(isServant || isCe) && (
                      <div className="fgaa-catalog-advanced">
                        <div className="fgaa-catalog-adv-row">
                          <label>
                            {t('catalog.advanced.sortBy')}
                            <select
                              className={formInputClass}
                              aria-label={t('catalog.advanced.sortBy')}
                              value={
                                currentSort.key === 'id' ? 'collectionNo' : currentSort.key
                              }
                              onChange={(e) => setSortKey(e.target.value as CatalogSortKey)}
                            >
                              {VISIBLE_CATALOG_SORT_KEYS.map((k) => (
                                <option key={k} value={k}>
                                  {t(`catalog.advanced.sortKeys.${k}`)}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label>
                            {t('catalog.advanced.sortDirection')}
                            <select
                              className={formInputClass}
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
                                  onClick={() => toggleRarity(rarity)}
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
                                {t('wiki.picker.npColor')}
                                <select
                                  className={formInputClass}
                                  aria-label={t('wiki.picker.npColor')}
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
                                {t('wiki.picker.npTarget')}
                                <select
                                  className={formInputClass}
                                  aria-label={t('wiki.picker.npTarget')}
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
                                {t('catalog.advanced.traitsMode')}
                                <select
                                  className={formInputClass}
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

                            {/* Localized Trait Multi-Select Pills powered by TraitPickerModal */}
                            <div
                              className="fgaa-catalog-adv-row"
                              data-testid="catalog-trait-pills"
                            >
                              <div className="flex flex-wrap items-center gap-1.5 w-full">
                                <span className="text-xs font-medium text-text-secondary">
                                  {t('wiki.picker.traitsLabel')}:
                                </span>
                                {servantPrefs.filter.traits.ids.length === 0 ? (
                                  <span className="text-xs text-text-muted">
                                    {t('wiki.picker.noTraitsSelected')}
                                  </span>
                                ) : (
                                  servantPrefs.filter.traits.ids.map((traitId) => {
                                    const traitLabel =
                                      traitNameById.get(traitId) ??
                                      pickedTraitNames[traitId] ??
                                      t('wiki.picker.traitFallback', { id: traitId });
                                    return (
                                      <button
                                        key={`trait-chip-${traitId}`}
                                        type="button"
                                        aria-label={t('wiki.picker.removeTraitAria', {
                                          name: traitLabel,
                                        })}
                                        onClick={() => handleRemoveTrait(traitId)}
                                        className="inline-flex items-center gap-1 rounded-full border border-accent/40 bg-accent/12 px-2.5 py-0.5 text-xs font-medium text-accent hover:bg-accent/20"
                                      >
                                        <span>{traitLabel}</span>
                                        <X size={11} aria-hidden="true" />
                                      </button>
                                    );
                                  })
                                )}
                                <button
                                  type="button"
                                  data-testid="catalog-open-trait-picker-btn"
                                  onClick={() => {
                                    if (traitCatalog.length === 0) {
                                      void useChaldeaDataStore
                                        .getState()
                                        .ensureSection('core')
                                        .catch(() => {});
                                    }
                                    setTraitPickerOpen(true);
                                  }}
                                  className="inline-flex min-h-[32px] items-center gap-1 rounded-full border border-border bg-bg-primary px-2.5 py-0.5 text-xs font-medium text-text-primary hover:border-accent/60 hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                                >
                                  <Plus size={12} aria-hidden="true" />
                                  <span>
                                    {servantPrefs.filter.traits.ids.length > 0
                                      ? t('wiki.picker.addMoreTraitsBtn')
                                      : t('wiki.picker.pickTraitsBtn')}
                                  </span>
                                </button>
                              </div>
                            </div>

                            {hasInventory ? (
                              <div className="fgaa-catalog-adv-row">
                                <label className="fgaa-catalog-inline-check">
                                  <CheckboxInput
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
                                    className={formInputClass}
                                    min={0}
                                    max={15}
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
                                    className={formInputClass}
                                    min={0}
                                    max={15}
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
                            ) : (
                              <div
                                data-testid="catalog-no-box-prompt"
                                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-bg-primary/70 px-3 py-2 text-xs text-text-secondary"
                              >
                                <span className="min-w-0 flex-1">{t('wiki.picker.noBoxHint')}</span>
                                <button
                                  type="button"
                                  data-testid="catalog-go-sync-box-btn"
                                  onClick={handleOpenBoxSync}
                                  className="inline-flex min-h-[32px] shrink-0 items-center gap-1 rounded-lg border border-accent/40 bg-accent/12 px-2.5 py-1 text-xs font-medium text-accent hover:bg-accent/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                                >
                                  <RefreshCw size={12} aria-hidden="true" />
                                  <span>{t('wiki.picker.goSyncBox')}</span>
                                </button>
                              </div>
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
                            </div>

                            <div className="fgaa-catalog-adv-row">
                              <label>
                                {t('catalog.advanced.ceSource')}
                                <input
                                  type="text"
                                  className={formInputClass}
                                  value={ceSourceText}
                                  placeholder={t('catalog.ceSourcePlaceholder')}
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
                                  className={formInputClass}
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
                                  className={formInputClass}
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
                                  className={formInputClass}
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
                                  className={formInputClass}
                                  min={0}
                                  max={100}
                                  value={cePrefs.filter.startingNpMin ?? ''}
                                  onChange={(e) =>
                                    setCePrefs((p) => ({
                                      ...p,
                                      filter: {
                                        ...p.filter,
                                        startingNpMin: parseOptionalInt(e.target.value, 0, 100),
                                      },
                                    }))
                                  }
                                />
                              </label>
                              <label>
                                {t('catalog.advanced.startingNpMax')}
                                <input
                                  type="number"
                                  className={formInputClass}
                                  min={0}
                                  max={100}
                                  value={cePrefs.filter.startingNpMax ?? ''}
                                  onChange={(e) =>
                                    setCePrefs((p) => ({
                                      ...p,
                                      filter: {
                                        ...p.filter,
                                        startingNpMax: parseOptionalInt(e.target.value, 0, 100),
                                      },
                                    }))
                                  }
                                />
                              </label>
                            </div>

                            <div className="fgaa-catalog-adv-row">
                              <label className="fgaa-catalog-inline-check">
                                <CheckboxInput
                                  checked={cePrefs.filter.includeConditionalNp}
                                  onChange={(e) =>
                                    setCePrefs((p) => ({
                                      ...p,
                                      filter: { ...p.filter, includeConditionalNp: e.target.checked },
                                    }))
                                  }
                                />
                                {t('wiki.picker.includeConditionalNp')}
                              </label>
                              <label className="fgaa-catalog-inline-check">
                                <CheckboxInput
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
                                <CheckboxInput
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
                                <CheckboxInput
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
                              {hasInventory && (
                                <>
                                  <label className="fgaa-catalog-inline-check">
                                    <CheckboxInput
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
                                    <CheckboxInput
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
                                </>
                              )}
                            </div>
                            {!hasInventory && (
                              <div
                                data-testid="catalog-no-box-prompt"
                                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-bg-primary/70 px-3 py-2 text-xs text-text-secondary"
                              >
                                <span className="min-w-0 flex-1">{t('wiki.picker.noBoxHint')}</span>
                                <button
                                  type="button"
                                  data-testid="catalog-go-sync-box-btn"
                                  onClick={handleOpenBoxSync}
                                  className="inline-flex min-h-[32px] shrink-0 items-center gap-1 rounded-lg border border-accent/40 bg-accent/12 px-2.5 py-1 text-xs font-medium text-accent hover:bg-accent/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                                >
                                  <RefreshCw size={12} aria-hidden="true" />
                                  <span>{t('wiki.picker.goSyncBox')}</span>
                                </button>
                              </div>
                            )}
                          </>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>

            {!busy && !error && result && (
              <div className="fgaa-catalog-paging">
                <button
                  type="button"
                  disabled={offset === 0}
                  onClick={() => setOffset(Math.max(0, offset - 48))}
                >
                  {t('catalog.previous')}
                </button>
                <span className="text-center text-xs text-text-secondary">
                  {t('catalog.total', { count: result.total })}
                  {(isServant || isCe) && displayedCount !== result.entries.length
                    ? ` · ${t('catalog.advanced.filteredCount', {
                        shown: displayedCount,
                        total: result.entries.length,
                      })}`
                    : ''}
                </span>
                <button
                  type="button"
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

      {traitPickerOpen && (
        <TraitPickerModal
          catalog={traitCatalog}
          existingTraitIds={new Set(servantPrefs.filter.traits.ids)}
          zIndexClass="z-[1320]"
          onConfirmTraits={handleAddTraits}
          onClose={() => setTraitPickerOpen(false)}
        />
      )}

      {boxSyncOpen && (
        <Suspense fallback={null}>
          <LazyChaldeaAccountSyncModal
            region={region}
            zIndexClass="z-[1320]"
            onClose={() => setBoxSyncOpen(false)}
          />
        </Suspense>
      )}
    </ModalPortal>
  );
}
