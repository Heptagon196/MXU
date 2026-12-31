import { useEffect, useMemo, useRef, useState, type ComponentType } from 'react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import {
  AlertCircle,
  BookOpen,
  Check,
  ChevronLeft,
  ChevronRight,
  CloudDownload,
  Compass,
  Crown,
  Flame,
  Layers,
  Loader2,
  MapPin,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import { ModalDialog, ModalFooter, ModalHeader } from '@/components/ui/Modal';
import type { ChaldeaRegion } from './chaldeaConfig';
import { useBackgroundUpdateStore } from './updates/backgroundUpdateStore';
import {
  getAtlasQuestWarDetail,
  listAtlasQuestWars,
  lookupAtlasQuests,
  searchAtlasQuests,
  type AtlasMainSubGroup,
  type AtlasQuestItem,
  type AtlasQuestLookupEntry,
  type AtlasQuestSearchHit,
  type AtlasSpotDetail,
  type AtlasWarCategory,
  type AtlasWarListItem,
} from './atlasQuestApi';

const CATEGORY_ORDER: readonly AtlasWarCategory[] = [
  'main',
  'chaldea_gate',
  'grand_duel',
  'event',
] as const;

const CATEGORY_ICONS: Record<AtlasWarCategory, ComponentType<{ className?: string }>> = {
  main: BookOpen,
  chaldea_gate: Compass,
  grand_duel: Crown,
  event: Sparkles,
};

const MAIN_SUBGROUP_ORDER: readonly AtlasMainSubGroup[] = [
  'part1',
  'part1_5',
  'part2',
  'ordeal_call',
  'main_interlude',
  '',
] as const;

export interface AtlasQuestPickerProps {
  region: ChaldeaRegion;
  selected: number[];
  multiple?: boolean;
  onClose(): void;
  onApply(ids: number[], dataVersion: number): void;
}

export function AtlasQuestPicker({
  region,
  selected,
  multiple = false,
  onClose,
  onApply,
}: AtlasQuestPickerProps) {
  const { t } = useTranslation('fgaa');
  const searchInputRef = useRef<HTMLInputElement>(null);
  const isAndroid = typeof window !== 'undefined' && '__FGAA_ANDROID__' in window;

  const [chosen, setChosen] = useState<number[]>(() => [...selected]);
  const [known, setKnown] = useState<Record<number, AtlasQuestLookupEntry>>({});

  // Catalog state
  const [source, setSource] = useState<'atlas' | 'chaldea' | 'empty'>('empty');
  const [dataVersion, setDataVersion] = useState(0);
  const [wars, setWars] = useState<AtlasWarListItem[]>([]);
  const [warsLoading, setWarsLoading] = useState(true);
  const [warsError, setWarsError] = useState('');
  const [retrySeq, setRetrySeq] = useState(0);

  // Navigation & filter state
  const [category, setCategory] = useState<AtlasWarCategory>('main');
  const [selectedWarId, setSelectedWarId] = useState<number | null>(null);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const [selectedSpotId, setSelectedSpotId] = useState<number | null>(null);
  const [freeOnly, setFreeOnly] = useState(false);
  const [regionOnly, setRegionOnly] = useState(false);

  // War detail state
  const [detailSpots, setDetailSpots] = useState<AtlasSpotDetail[]>([]);
  const [detailChildWars, setDetailChildWars] = useState<AtlasWarListItem[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState('');

  // Search state
  const [searchText, setSearchText] = useState('');
  const [searchResults, setSearchResults] = useState<AtlasQuestSearchHit[]>([]);
  const [searchTotal, setSearchTotal] = useState(0);
  const [searchBusy, setSearchBusy] = useState(false);

  const isSearching = searchText.trim().length > 0;
  const regionUpper = region.toUpperCase();

  // Load initial selected quest names & war auto-focus
  const initialSelectedRef = useRef(selected);
  useEffect(() => {
    let cancelled = false;
    const ids = initialSelectedRef.current;
    if (ids.length === 0) return;
    void lookupAtlasQuests(ids, region)
      .then((res) => {
        if (cancelled) return;
        setKnown((prev) => {
          const next = { ...prev };
          for (const e of res.entries) next[e.id] = e;
          return next;
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [region, retrySeq]);

  // Load war index (JP base + active region localization)
  useEffect(() => {
    let cancelled = false;
    setWarsLoading(true);
    setWarsError('');
    void listAtlasQuestWars(region)
      .then((res) => {
        if (cancelled) return;
        setSource(res.source);
        setDataVersion(res.dataVersion || 1);
        setWars(res.wars);
        setWarsLoading(false);

        // If user already has a selected quest, auto-focus its category & war!
        const firstSelectedId = initialSelectedRef.current[0];
        if (firstSelectedId) {
          void lookupAtlasQuests([firstSelectedId], region).then((lk) => {
            if (cancelled) return;
            const hit = lk.entries[0];
            if (hit) {
              setKnown((prev) => ({ ...prev, [hit.id]: hit }));
              const matchedWar = res.wars.find((w) => w.id === hit.warId);
              if (matchedWar) {
                setCategory(matchedWar.category);
                setSelectedWarId(matchedWar.id);
                return;
              }
            }
            const firstMain = res.wars.find((w) => w.category === 'main') ?? res.wars[0];
            if (firstMain) setSelectedWarId(firstMain.id);
          });
        } else {
          const firstMain = res.wars.find((w) => w.category === 'main') ?? res.wars[0];
          if (firstMain) setSelectedWarId(firstMain.id);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setWarsError(err instanceof Error ? err.message : String(err));
        setWarsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [region, retrySeq]);

  // Filter wars for the active category
  const visibleWars = useMemo(() => {
    return wars.filter((w) => {
      if (w.category !== category) return false;
      // Hide pure container parent war 8395 in Grand Duel list when its child class wars are already listed
      if (w.id === 8395 && w.questCount === 0) return false;
      if (regionOnly && !w.availableInRegion) return false;
      if (freeOnly && w.freeQuestCount === 0 && category !== 'chaldea_gate' && category !== 'grand_duel') {
        return false;
      }
      return true;
    });
  }, [wars, category, regionOnly, freeOnly]);

  // Keep selectedWarId valid when switching category/filters
  useEffect(() => {
    if (visibleWars.length === 0) {
      setSelectedWarId(null);
      return;
    }
    if (!visibleWars.some((w) => w.id === selectedWarId)) {
      setSelectedWarId(visibleWars[0].id);
      setSelectedSpotId(null);
    }
  }, [visibleWars, selectedWarId]);

  const activeWar = useMemo(
    () => wars.find((w) => w.id === selectedWarId) ?? null,
    [wars, selectedWarId],
  );

  // Load selected war's spots & quests
  useEffect(() => {
    if (!selectedWarId) {
      setDetailSpots([]);
      setDetailChildWars([]);
      setDetailLoading(false);
      setDetailError('');
      return;
    }
    let cancelled = false;
    setDetailLoading(true);
    setDetailError('');
    setSelectedSpotId(null);
    void getAtlasQuestWarDetail(selectedWarId, region)
      .then((res) => {
        if (cancelled) return;
        setDetailSpots(res.spots);
        setDetailChildWars(res.childWars);
        setDetailLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setDetailError(err instanceof Error ? err.message : String(err));
        setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedWarId, region, retrySeq]);

  // Debounced Rust-side search across all quests
  useEffect(() => {
    const trimmed = searchText.trim();
    if (!trimmed) {
      setSearchResults([]);
      setSearchTotal(0);
      setSearchBusy(false);
      return;
    }
    let cancelled = false;
    setSearchBusy(true);
    const timer = setTimeout(() => {
      void searchAtlasQuests({
        query: trimmed,
        region,
        freeOnly,
        regionOnly,
        limit: 80,
      })
        .then((res) => {
          if (cancelled) return;
          setSearchResults(res.results);
          setSearchTotal(res.total);
          setSearchBusy(false);
        })
        .catch(() => {
          if (cancelled) return;
          setSearchResults([]);
          setSearchTotal(0);
          setSearchBusy(false);
        });
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [searchText, region, freeOnly, regionOnly]);

  // Group main story wars by sub-group (Part 1 / 1.5 / 2 / Ordeal Call / Main Interlude)
  const groupedMainWars = useMemo(() => {
    if (category !== 'main') return null;
    const map = new Map<AtlasMainSubGroup, AtlasWarListItem[]>();
    for (const w of visibleWars) {
      const key = w.subGroup || '';
      const list = map.get(key) ?? [];
      list.push(w);
      map.set(key, list);
    }
    return MAIN_SUBGROUP_ORDER.filter((g) => (map.get(g)?.length ?? 0) > 0).map((g) => ({
      subGroup: g,
      items: map.get(g)!,
    }));
  }, [category, visibleWars]);

  // Filter spots/quests in active war
  const filteredSpots = useMemo(() => {
    return detailSpots
      .map((sp) => ({
        ...sp,
        quests: sp.quests.filter((q) => {
          if (freeOnly && q.type !== 'free') return false;
          if (regionOnly && !q.availableInRegion) return false;
          return true;
        }),
      }))
      .filter((sp) => sp.quests.length > 0);
  }, [detailSpots, freeOnly, regionOnly]);

  const namedSpots = useMemo(
    () => filteredSpots.filter((sp) => sp.name && sp.name !== '-'),
    [filteredSpots],
  );

  const displayedSpots = useMemo(() => {
    if (!selectedSpotId) return filteredSpots;
    return filteredSpots.filter((sp) => sp.id === selectedSpotId);
  }, [filteredSpots, selectedSpotId]);

  const categoryCounts = useMemo(() => {
    const counts: Record<AtlasWarCategory, number> = {
      main: 0,
      chaldea_gate: 0,
      grand_duel: 0,
      event: 0,
    };
    for (const w of wars) {
      if (w.id === 8395 && w.questCount === 0) continue;
      if (regionOnly && !w.availableInRegion) continue;
      counts[w.category] = (counts[w.category] ?? 0) + 1;
    }
    return counts;
  }, [wars, regionOnly]);

  const toggleQuest = (quest: AtlasQuestItem, warId: number, warName: string, spotId: number, spotName: string) => {
    setKnown((prev) => ({
      ...prev,
      [quest.id]: {
        id: quest.id,
        name: quest.name,
        jpName: quest.jpName,
        warId,
        warName,
        spotId,
        spotName,
        phases: quest.phases,
        consume: quest.consume,
        consumesStormPod: quest.consumesStormPod,
        recommendLv: quest.recommendLv,
        availableInRegion: quest.availableInRegion,
      },
    }));
    setChosen((prev) =>
      prev.includes(quest.id)
        ? prev.filter((id) => id !== quest.id)
        : multiple
          ? [...prev, quest.id]
          : [quest.id],
    );
  };

  const handleOpenUpdateCenter = () => {
    onClose();
    useBackgroundUpdateStore.getState().openModal();
  };

  const renderQuestTypeBadge = (questType: string) => {
    const labelKey =
      questType === 'free'
        ? 'questPicker.questType.free'
        : questType === 'main'
          ? 'questPicker.questType.main'
          : questType === 'event'
            ? 'questPicker.questType.event'
            : 'questPicker.questType.other';
    return (
      <span
        className={clsx(
          'inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium',
          questType === 'free'
            ? 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
            : questType === 'main'
              ? 'bg-accent/12 text-accent'
              : 'bg-bg-tertiary text-text-secondary',
        )}
      >
        {t(labelKey)}
      </span>
    );
  };

  const renderQuestRow = (
    quest: AtlasQuestItem,
    warId: number,
    warName: string,
    spotId: number,
    spotName: string,
    breadcrumb?: string,
  ) => {
    const isSelected = chosen.includes(quest.id);
    return (
      <button
        key={quest.id}
        type="button"
        data-testid={`atlas-quest-row-${quest.id}`}
        aria-pressed={isSelected}
        onClick={() => toggleQuest(quest, warId, warName, spotId, spotName)}
        className={clsx(
          'group flex w-full min-h-[48px] items-center justify-between gap-3 rounded-xl border px-3 py-2 text-left transition-colors active:scale-[0.998] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
          isSelected
            ? 'border-accent bg-accent/10'
            : 'border-border/80 bg-bg-secondary/90 hover:border-accent/50 hover:bg-bg-hover',
        )}
      >
        <div className="min-w-0 flex-1 space-y-1">
          {breadcrumb && (
            <div className="truncate text-[11px] text-text-muted">{breadcrumb}</div>
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="break-words text-sm font-medium text-text-primary">
              {quest.name}
            </span>
            {renderQuestTypeBadge(quest.type)}
            {!quest.availableInRegion && regionUpper !== 'JP' && (
              <span className="inline-flex items-center rounded-full bg-amber-500/12 px-1.5 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                {t('questPicker.jpOnlyBadge')}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-text-secondary">
            {quest.consume > 0 && (
              <span className="font-mono tabular-nums">AP {quest.consume}</span>
            )}
            {quest.consumesStormPod && (
              <span className="inline-flex items-center gap-0.5 text-amber-700 dark:text-amber-300">
                <Flame className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>{t('questPicker.stormPodBadge')}</span>
              </span>
            )}
            {quest.recommendLv && quest.recommendLv !== '0' && (
              <span className="font-mono tabular-nums">Lv.{quest.recommendLv}</span>
            )}
            {quest.phases.length > 1 && (
              <span className="inline-flex items-center gap-0.5 font-mono tabular-nums text-text-muted">
                <Layers className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>{t('questPicker.phasesCount', { count: quest.phases.length })}</span>
              </span>
            )}
            <span className="font-mono tabular-nums text-text-muted">#{quest.id}</span>
          </div>
        </div>

        <span
          className={clsx(
            'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full border transition-colors',
            isSelected
              ? 'border-transparent accent-action'
              : 'border-border bg-bg-primary text-transparent group-hover:border-accent/50',
          )}
          aria-hidden="true"
        >
          <Check className="h-3.5 w-3.5" strokeWidth={2.75} />
        </span>
      </button>
    );
  };

  const renderWarButton = (war: AtlasWarListItem) => {
    const active = war.id === selectedWarId;
    return (
      <button
        key={war.id}
        type="button"
        data-testid={`atlas-war-item-${war.id}`}
        aria-pressed={active}
        onClick={() => {
          setSelectedWarId(war.id);
          setMobileDetailOpen(true);
        }}
        className={clsx(
          'flex w-full min-h-[44px] items-center justify-between gap-2 rounded-xl px-3 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
          active
            ? 'accent-action font-semibold'
            : 'text-text-primary hover:bg-bg-hover',
        )}
      >
        <div className="min-w-0 flex-1">
          <div className="truncate text-xs leading-snug">{war.name}</div>
          <div
            className={clsx(
              'mt-0.5 flex items-center gap-1.5 text-[11px] font-mono tabular-nums',
              active ? 'opacity-85' : 'text-text-muted',
            )}
          >
            <span>{t('questPicker.questsCount', { count: war.questCount })}</span>
            {!war.availableInRegion && regionUpper !== 'JP' && (
              <span
                className={clsx(
                  'rounded px-1 text-[10px] font-sans font-medium',
                  active
                    ? 'bg-bg-primary/20'
                    : 'bg-amber-500/12 text-amber-700 dark:text-amber-300',
                )}
              >
                JP
              </span>
            )}
          </div>
        </div>
        <ChevronRight
          className={clsx('h-3.5 w-3.5 shrink-0', active ? 'opacity-90' : 'text-text-muted')}
          aria-hidden="true"
        />
      </button>
    );
  };

  const selectedSummary = useMemo(() => {
    if (chosen.length === 0) return null;
    if (chosen.length === 1) {
      const entry = known[chosen[0]];
      return entry
        ? `${entry.warName} · ${entry.name}`
        : t('catalog.unresolved', { id: chosen[0] });
    }
    return t('questPicker.selectedMultiple', { count: chosen.length });
  }, [chosen, known, t]);

  return (
    <ModalDialog
      open
      onClose={onClose}
      ariaLabel={t('questPicker.title')}
      mobileVariant="sheet"
      zIndexClass="z-[1300]"
      initialFocusRef={isAndroid ? undefined : searchInputRef}
      panelClassName="max-w-4xl h-[86vh] sm:h-[82vh] sm:max-h-[760px]"
      onPanelContextMenu={(event) => {
        event.preventDefault();
        onClose();
      }}
      data-testid="atlas-quest-picker-modal"
    >
      {/* Header */}
      <ModalHeader
        title={t('questPicker.title')}
        badge={
          <span className="inline-flex items-center rounded-full bg-bg-tertiary px-2 py-0.5 font-mono text-[11px] font-medium text-text-secondary">
            {source === 'atlas'
              ? t('questPicker.sourceAtlas', { region: regionUpper })
              : source === 'chaldea'
                ? t('questPicker.sourceChaldea', { region: regionUpper })
                : regionUpper}
          </span>
        }
        onClose={onClose}
        closeLabel={t('catalog.cancel')}
      />

      {/* Compact search + quick toggles + category pills toolbar (aligned with ChaldeaWikiPage) */}
      <div className="shrink-0 space-y-2 border-b border-border bg-bg-secondary/40 px-3 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-0 flex-1">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-text-muted"
              aria-hidden="true"
            />
            <input
              ref={searchInputRef}
              type="text"
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              placeholder={t('questPicker.searchPlaceholder')}
              aria-label={t('questPicker.searchPlaceholder')}
              data-testid="atlas-quest-search-input"
              className="h-9 w-full rounded-xl border border-border bg-bg-primary py-1.5 pl-9 pr-8 text-xs text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/25"
            />
            {searchText && (
              <button
                type="button"
                aria-label={t('catalog.clear')}
                onClick={() => setSearchText('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1 text-text-muted hover:bg-bg-hover hover:text-text-primary"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              aria-pressed={freeOnly}
              data-testid="atlas-quest-free-only-btn"
              onClick={() => setFreeOnly((v) => !v)}
              className={clsx(
                'inline-flex h-9 items-center rounded-xl border px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                freeOnly
                  ? 'border-transparent accent-action'
                  : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover hover:text-text-primary',
              )}
            >
              {t('questPicker.freeOnly')}
            </button>
            {regionUpper !== 'JP' && (
              <button
                type="button"
                aria-pressed={regionOnly}
                data-testid="atlas-quest-region-only-btn"
                onClick={() => setRegionOnly((v) => !v)}
                className={clsx(
                  'inline-flex h-9 items-center rounded-xl border px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                  regionOnly
                    ? 'border-transparent accent-action'
                    : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                )}
              >
                {t('questPicker.regionOnly', { region: regionUpper })}
              </button>
            )}
          </div>
        </div>

        {/* Category pill strip (hidden while searching so search results get max height) */}
        {!isSearching && (
          <div
            role="tablist"
            aria-label={t('questPicker.categoriesAria')}
            className="fgaa-no-scrollbar flex items-center gap-1.5 overflow-x-auto pb-0.5"
          >
            {CATEGORY_ORDER.map((cat) => {
              const Icon = CATEGORY_ICONS[cat];
              const active = category === cat;
              const count = categoryCounts[cat];
              return (
                <button
                  key={cat}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-testid={`atlas-quest-cat-${cat}`}
                  onClick={() => {
                    setCategory(cat);
                    setMobileDetailOpen(false);
                  }}
                  className={clsx(
                    'inline-flex min-h-[34px] shrink-0 items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                    active
                      ? 'accent-action'
                      : 'border border-border bg-bg-secondary text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                  )}
                >
                  <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>{t(`questPicker.categories.${cat}`)}</span>
                  <span
                    className={clsx(
                      'font-mono text-[11px] tabular-nums',
                      active ? 'opacity-85' : 'text-text-muted',
                    )}
                  >
                    {count}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Main Content Area (single vertical scroll per pane, zero double-scroll) */}
      <div className="min-h-0 flex-1 overflow-hidden flex flex-col">
        {/* Loading state */}
        {warsLoading && (
          <div
            role="status"
            className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-xs text-text-secondary"
          >
            <Loader2 className="h-5 w-5 animate-spin text-accent" aria-hidden="true" />
            <span>{t('catalog.loading')}</span>
          </div>
        )}

        {/* Error state */}
        {!warsLoading && warsError && (
          <div
            role="alert"
            className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center"
          >
            <AlertCircle className="h-6 w-6 text-error" aria-hidden="true" />
            <p className="max-w-md break-words text-xs text-error">{warsError}</p>
            <button
              type="button"
              onClick={() => setRetrySeq((n) => n + 1)}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-border bg-bg-secondary px-3.5 py-1.5 text-xs font-medium text-text-primary hover:bg-bg-hover"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t('catalog.retry')}</span>
            </button>
          </div>
        )}

        {/* Empty data state (neither Atlas nor Chaldea data synced yet) */}
        {!warsLoading && !warsError && wars.length === 0 && (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <span className="inline-flex h-11 w-11 items-center justify-center rounded-2xl bg-bg-tertiary text-text-secondary">
              <CloudDownload className="h-5 w-5" aria-hidden="true" />
            </span>
            <div className="space-y-1">
              <p className="text-sm font-semibold text-text-primary">
                {t('questPicker.emptyDataTitle')}
              </p>
              <p className="max-w-sm text-xs text-text-secondary">
                {t('questPicker.emptyDataDesc')}
              </p>
            </div>
            <button
              type="button"
              onClick={handleOpenUpdateCenter}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl accent-action px-4 py-2 text-xs font-semibold"
            >
              <CloudDownload className="h-4 w-4" aria-hidden="true" />
              <span>{t('questPicker.openUpdateCenter')}</span>
            </button>
          </div>
        )}

        {/* Search Results View */}
        {!warsLoading && !warsError && wars.length > 0 && isSearching && (
          <div className="min-h-0 flex-1 overflow-y-auto p-3 space-y-2">
            {searchBusy ? (
              <div
                role="status"
                className="flex items-center justify-center gap-2 py-10 text-xs text-text-secondary"
              >
                <Loader2 className="h-4 w-4 animate-spin text-accent" aria-hidden="true" />
                <span>{t('catalog.loading')}</span>
              </div>
            ) : searchResults.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-2 py-12 text-center">
                <Search className="h-5 w-5 text-text-muted" aria-hidden="true" />
                <p className="text-xs text-text-secondary">{t('catalog.empty')}</p>
              </div>
            ) : (
              <>
                <div className="flex items-center justify-between px-1 text-[11px] text-text-muted">
                  <span>
                    {t('questPicker.searchResultCount', {
                      shown: searchResults.length,
                      total: searchTotal,
                    })}
                  </span>
                </div>
                <div className="space-y-1.5">
                  {searchResults.map((hit) => {
                    const crumbParts = [
                      t(`questPicker.categories.${hit.category}`),
                      hit.warName,
                      hit.spotName && hit.spotName !== '-' ? hit.spotName : null,
                    ].filter(Boolean);
                    return renderQuestRow(
                      hit.quest,
                      hit.warId,
                      hit.warName,
                      hit.spotId,
                      hit.spotName,
                      crumbParts.join(' · '),
                    );
                  })}
                </div>
              </>
            )}
          </div>
        )}

        {/* Hierarchical Two-Pane Browse View (Desktop: Left War List + Right Spots/Quests; Mobile: Drill-down) */}
        {!warsLoading && !warsError && wars.length > 0 && !isSearching && (
          <div className="min-h-0 flex-1 flex overflow-hidden">
            {/* Left Pane: Chapter / Event list */}
            <aside
              aria-label={t('questPicker.warsListAria')}
              className={clsx(
                'min-h-0 overflow-y-auto border-border bg-bg-secondary/55 p-2 space-y-1',
                'md:w-64 md:shrink-0 md:border-r md:block',
                mobileDetailOpen ? 'hidden md:block' : 'flex-1 md:flex-none',
              )}
            >
              {visibleWars.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2 py-10 text-center">
                  <p className="text-xs text-text-secondary">{t('catalog.empty')}</p>
                  {(freeOnly || regionOnly) && (
                    <button
                      type="button"
                      onClick={() => {
                        setFreeOnly(false);
                        setRegionOnly(false);
                      }}
                      className="rounded-lg border border-border bg-bg-primary px-3 py-1.5 text-xs font-medium text-text-primary hover:bg-bg-hover"
                    >
                      {t('wiki.actions.resetFilters')}
                    </button>
                  )}
                </div>
              ) : groupedMainWars ? (
                <div className="space-y-3">
                  {groupedMainWars.map(({ subGroup, items }) => (
                    <div key={subGroup || 'other'} className="space-y-1">
                      <div className="px-2.5 pt-1 text-[11px] font-bold uppercase tracking-wider text-text-muted">
                        {t(`questPicker.subGroups.${subGroup || 'other'}`)}
                      </div>
                      <div className="space-y-0.5">{items.map(renderWarButton)}</div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="space-y-0.5">{visibleWars.map(renderWarButton)}</div>
              )}
            </aside>

            {/* Right Pane: Selected War's Spots & Quests */}
            <section
              aria-label={t('questPicker.questsListAria')}
              className={clsx(
                'min-h-0 min-w-0 flex-1 flex flex-col overflow-hidden bg-bg-primary/50',
                mobileDetailOpen ? 'flex' : 'hidden md:flex',
              )}
            >
              {/* Inline mobile back strip + War title + Spot quick filter pills */}
              {activeWar && (
                <div className="shrink-0 border-b border-border bg-bg-secondary/40 px-3 py-2 space-y-2">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setMobileDetailOpen(false)}
                      aria-label={t('questPicker.backToWars')}
                      className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border bg-bg-primary text-text-secondary hover:bg-bg-hover hover:text-text-primary md:hidden"
                    >
                      <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                    </button>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-semibold text-text-primary">
                        {activeWar.name}
                      </div>
                    </div>
                    {source === 'chaldea' && (
                      <button
                        type="button"
                        onClick={handleOpenUpdateCenter}
                        className="inline-flex shrink-0 items-center gap-1 rounded-full bg-accent/12 px-2.5 py-1 text-[11px] font-medium text-accent hover:bg-accent/20"
                      >
                        <CloudDownload className="h-3 w-3" aria-hidden="true" />
                        <span>{t('questPicker.syncAtlasHint')}</span>
                      </button>
                    )}
                  </div>

                  {/* Spot quick filter pills (only shown when war has 2+ named spots) */}
                  {!activeWar.listOnly && namedSpots.length >= 2 && (
                    <div className="fgaa-no-scrollbar flex items-center gap-1 overflow-x-auto pb-0.5">
                      <button
                        type="button"
                        aria-pressed={selectedSpotId === null}
                        onClick={() => setSelectedSpotId(null)}
                        className={clsx(
                          'shrink-0 rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors',
                          selectedSpotId === null
                            ? 'accent-action'
                            : 'border border-border bg-bg-primary text-text-secondary hover:bg-bg-hover',
                        )}
                      >
                        {t('questPicker.allSpots')}
                      </button>
                      {namedSpots.map((sp) => {
                        const active = selectedSpotId === sp.id;
                        return (
                          <button
                            key={sp.id}
                            type="button"
                            aria-pressed={active}
                            onClick={() => setSelectedSpotId(active ? null : sp.id)}
                            className={clsx(
                              'shrink-0 rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors',
                              active
                                ? 'accent-action'
                                : 'border border-border bg-bg-primary text-text-secondary hover:bg-bg-hover',
                            )}
                          >
                            {sp.name}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* Scrollable Quest Cards */}
              <div className="min-h-0 flex-1 overflow-y-auto p-3 space-y-3">
                {detailLoading ? (
                  <div
                    role="status"
                    className="flex items-center justify-center gap-2 py-12 text-xs text-text-secondary"
                  >
                    <Loader2 className="h-4 w-4 animate-spin text-accent" aria-hidden="true" />
                    <span>{t('catalog.loading')}</span>
                  </div>
                ) : detailError ? (
                  <div role="alert" className="py-8 text-center text-xs text-error">
                    {detailError}
                  </div>
                ) : detailChildWars.length > 0 && displayedSpots.length === 0 ? (
                  <div className="space-y-1.5">
                    {detailChildWars.map(renderWarButton)}
                  </div>
                ) : displayedSpots.length === 0 ? (
                  <div className="flex flex-col items-center justify-center gap-2 py-12 text-center">
                    <p className="text-xs text-text-secondary">{t('catalog.empty')}</p>
                  </div>
                ) : (
                  displayedSpots.map((sp) => (
                    <div key={sp.id} className="space-y-1.5">
                      {!activeWar?.listOnly && sp.name && sp.name !== '-' && (
                        <div className="flex items-center gap-1.5 px-1 pt-0.5 text-xs font-semibold text-text-secondary">
                          <MapPin className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
                          <span className="truncate">{sp.name}</span>
                        </div>
                      )}
                      <div className="space-y-1.5">
                        {sp.quests.map((q) =>
                          renderQuestRow(
                            q,
                            activeWar?.id ?? 0,
                            activeWar?.name ?? '',
                            sp.id,
                            sp.name,
                          ),
                        )}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </section>
          </div>
        )}
      </div>

      {/* Sticky Footer */}
      <ModalFooter align="between">
        <div className="min-w-0 flex-1 truncate text-xs text-text-secondary">
          {selectedSummary ? (
            <span className="font-medium text-text-primary">{selectedSummary}</span>
          ) : (
            <span>{t('questPicker.noSelection')}</span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            disabled={chosen.length === 0}
            onClick={() => setChosen([])}
            className="inline-flex min-h-[40px] sm:min-h-[34px] items-center rounded-xl border border-border bg-bg-primary px-3 py-1.5 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t('catalog.clear')}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="inline-flex min-h-[40px] sm:min-h-[34px] items-center rounded-xl border border-border bg-bg-primary px-3 py-1.5 text-xs font-medium text-text-primary transition-colors hover:bg-bg-hover"
          >
            {t('catalog.cancel')}
          </button>
          <button
            type="button"
            data-testid="atlas-quest-apply-btn"
            onClick={() => onApply(chosen, dataVersion || 1)}
            className="inline-flex min-h-[40px] sm:min-h-[34px] items-center gap-1.5 rounded-xl accent-action px-4 py-1.5 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <span>{t('catalog.apply')}</span>
            {chosen.length > 0 && (
              <span className="rounded-full bg-bg-primary/20 px-1.5 py-0.5 font-mono text-[11px] tabular-nums">
                {chosen.length}
              </span>
            )}
          </button>
        </div>
      </ModalFooter>
    </ModalDialog>
  );
}
