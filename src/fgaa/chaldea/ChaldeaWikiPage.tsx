import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import {
  AlertTriangle,
  ArrowDownUp,
  Check,
  ChevronDown,
  ChevronRight,
  CloudDownload,
  Filter,
  FlaskConical,
  Globe,
  Grid2x2,
  Layers,
  List,
  Loader2,
  MapPin,
  MoreHorizontal,
  Package,
  RefreshCw,
  RotateCcw,
  Search,
  Shirt,
  Sparkles,
  Swords,
  UserRound,
  X,
} from 'lucide-react';
import type { FgaConfig } from '../battleLibrary';
import { queryChaldeaCatalog } from '../chaldeaCatalog';
import { chaldeaConfigKey, type ChaldeaRegion } from '../chaldeaConfig';
import { FgoAssetImage } from '../FgoAssetImage';
import { useBattleSessionStore } from '../laplace/useBattleSessionStore';
import type { BattleQuestRef } from '../laplace/types';
import {
  ALL_WIKI_DATA_REGIONS,
  useChaldeaDataStore,
  type TraitExprNode,
  type WikiCeSummary,
  type WikiCommandCodeSummary,
  type WikiDataRegion,
  type WikiIndexSection,
  type WikiItemSummary,
  type WikiMysticCodeSummary,
  type WikiServantSummary,
} from './chaldeaDataStore';
import type { WikiDetailTarget } from './WikiDetailViews';
import {
  MAIN_CLASS_FILTER_ORDER,
  cardMeta,
  ceCategoryLabel,
  classFilterShortLabel,
  classNameDisplay,
  formatBytes,
  formatNumericStat,
  itemCategoryLabel,
  matchesLocalizedEntityQuery,
  npCardShortLabel,
  npTypeLabel,
  pickLocalizedEntityName,
  rarityFrameClass,
  rarityTextClass,
} from './wikiHelpers';
import {
  EMPTY_SERVANT_PANEL_FILTERS,
  buildAppliedPanelSummary,
  clonePanelFilters,
  countActivePanelFilters,
  filterAndSortServants,
  hasAnyServantFilter,
  removePanelFilterChip,
  resolveServantDisplayMeta,
  type AppliedPanelChip,
  type ServantPanelFilters,
  type ServantQuickFilters,
  type ServantSortKey,
} from './servantListLogic';
import {
  ServantTraitFilterModal,
  type ServantTraitAdvancedSnapshot,
} from './ServantTraitFilterModal';
import { parseTraitExprCompact } from './wikiTraitExpr';
import { ServantDesktopTable } from './ServantDesktopTable';
import {
  useShellNavigationStore,
  type ChaldeaSubRoute,
  type MobileSubHeaderMenu,
  type MobileSubHeaderTocAction,
} from '../shellNavigationStore';
import { markStartup } from '../startupMetrics';
import { useBattleStore } from '../battleStore';
import { useWikiLocalizationStore } from './localization/useWikiLocalizationStore';
import {
  scheduleStartupLocalizationSync,
  triggerPostChaldeaSyncLocalizationCheck,
} from './localization/wikiLocBridge';

const loadWikiDetailViews = () => import('./WikiDetailViews');
const loadWikiTraitFilterView = () =>
  import('./WikiTraitFilterView').then((m) => ({ default: m.WikiTraitFilterView }));
const loadLaplaceVerticalEditor = () =>
  import('../laplace/LaplaceVerticalEditor').then((m) => ({ default: m.LaplaceVerticalEditor }));
const loadChaldeaTeamsSearchPage = () =>
  import('../laplace/ChaldeaTeamsSearchPage').then((m) => ({ default: m.ChaldeaTeamsSearchPage }));
const loadCatalogPicker = () =>
  import('../CatalogPicker').then((m) => ({ default: m.CatalogPicker }));
const loadWikiLocalizationDrawer = () =>
  import('./localization/WikiLocalizationDrawer').then((m) => ({
    default: m.WikiLocalizationDrawer,
  }));

let wikiDetailViewsPrewarmed = false;
function prewarmWikiDetailViews(): void {
  if (wikiDetailViewsPrewarmed) return;
  wikiDetailViewsPrewarmed = true;
  void loadWikiDetailViews().catch(() => {
    wikiDetailViewsPrewarmed = false;
  });
}

const LazyWikiTraitJumpProvider = lazy(() =>
  loadWikiDetailViews().then((m) => ({ default: m.WikiTraitJumpProvider })),
);
const LazyServantDetailView = lazy(() =>
  loadWikiDetailViews().then((m) => ({ default: m.ServantDetailView })),
);
const LazyCeDetailView = lazy(() =>
  loadWikiDetailViews().then((m) => ({ default: m.CeDetailView })),
);
const LazyItemDetailView = lazy(() =>
  loadWikiDetailViews().then((m) => ({ default: m.ItemDetailView })),
);
const LazyMysticCodeDetailView = lazy(() =>
  loadWikiDetailViews().then((m) => ({ default: m.MysticCodeDetailView })),
);
const LazyCommandCodeDetailView = lazy(() =>
  loadWikiDetailViews().then((m) => ({ default: m.CommandCodeDetailView })),
);
const LazyWikiTraitFilterView = lazy(loadWikiTraitFilterView);
const LazyLaplaceVerticalEditor = lazy(loadLaplaceVerticalEditor);
const LazyChaldeaTeamsSearchPage = lazy(loadChaldeaTeamsSearchPage);
const LazyCatalogPicker = lazy(loadCatalogPicker);
const LazyWikiLocalizationDrawer = lazy(loadWikiLocalizationDrawer);

export function hasPreparedLaplaceParty(session: {
  active?: boolean;
  snapshot?: unknown;
  formation?: { slots?: ReadonlyArray<{ svtId?: number | null } | null> } | null;
}): boolean {
  if (session.active || session.snapshot) return true;
  return Boolean(
    session.formation?.slots?.some((slot) => typeof slot?.svtId === 'number' && slot.svtId > 0),
  );
}

export function resolveInitialLaplaceSubTab(
  pendingTarget: { route?: ChaldeaSubRoute } | null | undefined,
  session: Parameters<typeof hasPreparedLaplaceParty>[0],
): 'search' | 'sandbox' {
  if (pendingTarget?.route === 'laplace' && hasPreparedLaplaceParty(session)) {
    return 'sandbox';
  }
  return 'search';
}

function WikiLazyFallback() {
  return (
    <div
      role="status"
      className="flex h-full min-h-[160px] items-center justify-center p-6 text-text-secondary"
    >
      <Loader2 className="h-5 w-5 animate-spin text-accent" aria-hidden="true" />
    </div>
  );
}

type WikiTab = ChaldeaSubRoute;
type DetailHeaderAction = { label: string; onClick: () => void; disabled?: boolean };
type ListDetailKind = 'servant' | 'craftEssence' | 'item' | 'mysticCode' | 'commandCode';

interface PendingFilterModalReturn {
  draft: ServantPanelFilters;
  traitSearch: string;
  scrollTop: number;
}

const PAGE_STEP = 48;

function wikiSectionForTab(tab: WikiTab): WikiIndexSection | null {
  switch (tab) {
    case 'servants':
      return 'core';
    case 'craftEssences':
      return 'craftEssences';
    case 'items':
      return 'items';
    case 'mysticCodes':
    case 'commandCodes':
      return 'misc';
    default:
      return null;
  }
}

function computeIsMobileLandscape(): boolean {
  if (typeof window === 'undefined') return false;
  return window.innerWidth > window.innerHeight && window.innerHeight <= 520;
}

function captureFirstVisibleItemKey(container: HTMLElement | null): string | null {
  if (!container) return null;
  const containerRect = container.getBoundingClientRect();
  if (containerRect.height <= 0) return null;
  const stickyHeader = container.querySelector<HTMLElement>(
    '[data-testid="servant-desktop-table-header"]',
  );
  const topThreshold =
    containerRect.top + (stickyHeader ? stickyHeader.getBoundingClientRect().height + 4 : 0);
  const items = container.querySelectorAll<HTMLElement>('[data-wiki-item-key]');
  for (const el of items) {
    const rect = el.getBoundingClientRect();
    if (rect.height <= 0) continue;
    if (rect.bottom > topThreshold + 4) {
      return el.dataset.wikiItemKey ?? null;
    }
  }
  return null;
}

function findItemByKey(container: HTMLElement | null, key: string): HTMLElement | null {
  if (!container || !key) return null;
  const items = container.querySelectorAll<HTMLElement>('[data-wiki-item-key]');
  for (const el of items) {
    if (el.dataset.wikiItemKey === key) return el;
  }
  return null;
}

function ServantSortMenu({
  sortKey,
  sortDesc,
  android,
  onSelectField,
  onSelectDirection,
  closeSignal,
}: {
  sortKey: ServantSortKey;
  sortDesc: boolean;
  android: boolean;
  onSelectField: (key: ServantSortKey) => void;
  onSelectDirection: (desc: boolean) => void;
  closeSignal: number;
}) {
  const { t } = useTranslation('fgaa');
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const fieldOptions: Array<{ key: ServantSortKey; label: string }> = useMemo(
    () => [
      { key: 'no', label: t('wiki.sort.no', '编号') },
      { key: 'rarity', label: t('wiki.sort.rarity', '星级') },
      { key: 'atk', label: t('wiki.sort.atk', 'ATK') },
      { key: 'hp', label: t('wiki.sort.hp', 'HP') },
    ],
    [t],
  );

  const activeFieldLabel =
    fieldOptions.find((f) => f.key === sortKey)?.label ?? t('wiki.sort.no', '编号');
  const dirArrow = sortDesc ? '↓' : '↑';
  const currentLabel = `${activeFieldLabel} ${dirArrow}`;

  useEffect(() => {
    setOpen(false);
  }, [closeSignal]);

  useEffect(() => {
    if (!open) return undefined;
    const handlePointerDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open]);

  const handleMenuKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = menuRef.current
      ? Array.from(
          menuRef.current.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]'),
        )
      : [];
    if (items.length === 0) return;
    const currentIndex = items.findIndex((el) => el === document.activeElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      items[(currentIndex + 1 + items.length) % items.length]?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      items[(currentIndex - 1 + items.length) % items.length]?.focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      items[0]?.focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      items[items.length - 1]?.focus();
    }
  };

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        ref={triggerRef}
        type="button"
        data-testid="wiki-sort-menu-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('wiki.sort.menuAria', {
          defaultValue: '排序方式：{{current}}',
          current: currentLabel,
        })}
        title={t('wiki.sort.menuAria', {
          defaultValue: '排序方式：{{current}}',
          current: currentLabel,
        })}
        onClick={() => setOpen((v) => !v)}
        className={`inline-flex ${android ? 'h-10 min-w-[40px] gap-0.5 px-2' : 'h-9 gap-1 px-2.5'} items-center rounded-xl border text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
          open
            ? 'border-accent/50 bg-accent/12 text-accent'
            : 'border-transparent bg-bg-tertiary/70 text-text-primary hover:bg-bg-hover'
        }`}
      >
        <ArrowDownUp size={14} aria-hidden="true" className="shrink-0 text-accent" />
        <span className="whitespace-nowrap font-mono tabular-nums">{currentLabel}</span>
        <ChevronDown
          size={12}
          aria-hidden="true"
          className={`shrink-0 text-text-muted transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>

      {open && (
        <div
          ref={menuRef}
          role="menu"
          aria-label={t('wiki.sort.label', '排序')}
          data-testid="wiki-sort-menu-popover"
          onKeyDown={handleMenuKeyDown}
          className="mxu-overlay-surface absolute right-0 top-full z-30 mt-1.5 w-44 rounded-xl border border-border bg-bg-secondary p-1.5 shadow-lg"
        >
          <div className="px-2 py-1 text-[11px] font-semibold text-text-muted">
            {t('wiki.sort.label', '排序')}
          </div>
          {fieldOptions.map((opt) => {
            const active = sortKey === opt.key;
            return (
              <button
                key={opt.key}
                type="button"
                role="menuitemradio"
                aria-checked={active}
                data-testid={`wiki-sort-field-${opt.key}`}
                onClick={() => {
                  onSelectField(opt.key);
                  setOpen(false);
                }}
                className={`flex w-full ${android ? 'min-h-[40px]' : 'min-h-[32px]'} items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                  active
                    ? 'bg-accent/12 font-semibold text-accent'
                    : 'text-text-primary hover:bg-bg-hover'
                }`}
              >
                <span className="truncate">{opt.label}</span>
                {active && (
                  <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[11px]">
                    <span>{dirArrow}</span>
                    <Check size={13} aria-hidden="true" />
                  </span>
                )}
              </button>
            );
          })}

          <div role="separator" className="my-1 border-t border-border/70" />

          <div className="px-2 py-1 text-[11px] font-semibold text-text-muted">
            {t('wiki.sort.direction', '排序方向')}
          </div>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={sortDesc}
            data-testid="wiki-sort-dir-desc"
            onClick={() => {
              onSelectDirection(true);
              setOpen(false);
            }}
            className={`flex w-full ${android ? 'min-h-[40px]' : 'min-h-[32px]'} items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
              sortDesc
                ? 'bg-accent/12 font-semibold text-accent'
                : 'text-text-primary hover:bg-bg-hover'
            }`}
          >
            <span>{t('wiki.sort.descShort', '降序')} ↓</span>
            {sortDesc && <Check size={13} aria-hidden="true" />}
          </button>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={!sortDesc}
            data-testid="wiki-sort-dir-asc"
            onClick={() => {
              onSelectDirection(false);
              setOpen(false);
            }}
            className={`flex w-full ${android ? 'min-h-[40px]' : 'min-h-[32px]'} items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
              !sortDesc
                ? 'bg-accent/12 font-semibold text-accent'
                : 'text-text-primary hover:bg-bg-hover'
            }`}
          >
            <span>{t('wiki.sort.ascShort', '升序')} ↑</span>
            {!sortDesc && <Check size={13} aria-hidden="true" />}
          </button>
        </div>
      )}
    </div>
  );
}

function LandscapeMoreMenu({
  showViewToggle,
  viewMode,
  onToggleViewMode,
  locPendingUpdateCount,
  locSyncing,
  onOpenLocDrawer,
  closeSignal,
}: {
  showViewToggle: boolean;
  viewMode: 'list' | 'grid';
  onToggleViewMode: () => void;
  locPendingUpdateCount: number;
  locSyncing: boolean;
  onOpenLocDrawer: () => void;
  closeSignal: number;
}) {
  const { t } = useTranslation('fgaa');
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    setOpen(false);
  }, [closeSignal]);

  useEffect(() => {
    if (!open) return undefined;
    const handlePointerDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        ref={triggerRef}
        type="button"
        data-testid="wiki-landscape-more-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('wiki.actions.moreActions', '更多操作')}
        title={t('wiki.actions.moreActions', '更多操作')}
        onClick={() => setOpen((v) => !v)}
        className={`relative inline-flex h-10 w-10 items-center justify-center rounded-xl border transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
          open || locPendingUpdateCount > 0
            ? 'border-accent/50 bg-accent/12 text-accent'
            : 'border-transparent bg-bg-tertiary/70 text-text-primary hover:bg-bg-hover'
        }`}
      >
        <MoreHorizontal size={16} aria-hidden="true" />
        {locPendingUpdateCount > 0 && (
          <span
            aria-hidden="true"
            className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-accent"
          />
        )}
      </button>

      {open && (
        <div
          role="menu"
          aria-label={t('wiki.actions.moreActions', '更多操作')}
          data-testid="wiki-landscape-more-menu"
          className="mxu-overlay-surface absolute right-0 top-full z-30 mt-1.5 w-48 rounded-xl border border-border bg-bg-secondary p-1.5 shadow-lg"
        >
          {showViewToggle && (
            <button
              type="button"
              role="menuitem"
              data-testid="wiki-view-toggle-btn"
              onClick={() => {
                onToggleViewMode();
                setOpen(false);
              }}
              className="flex min-h-[40px] w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-text-primary transition hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              {viewMode === 'list' ? (
                <Grid2x2 size={15} aria-hidden="true" className="shrink-0 text-text-secondary" />
              ) : (
                <List size={15} aria-hidden="true" className="shrink-0 text-text-secondary" />
              )}
              <span className="truncate">
                {viewMode === 'list'
                  ? t('wiki.view.switchToGrid', '切换网格视图')
                  : t('wiki.view.switchToList', '切换列表视图')}
              </span>
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            data-testid="wiki-open-localization-drawer-btn"
            onClick={() => {
              setOpen(false);
              onOpenLocDrawer();
            }}
            className="flex min-h-[40px] w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-text-primary transition hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <span className="flex min-w-0 items-center gap-2">
              <Globe
                size={15}
                aria-hidden="true"
                className={locSyncing ? 'shrink-0 animate-spin text-accent' : 'shrink-0 text-accent'}
              />
              <span className="truncate">{t('wikiLoc.toolbar.communityLoc')}</span>
            </span>
            {locPendingUpdateCount > 0 && (
              <span
                data-testid="wiki-loc-update-badge"
                className="shrink-0 rounded-full bg-accent px-1.5 text-[10px] font-bold text-on-accent"
              >
                {locPendingUpdateCount}
              </span>
            )}
          </button>
        </div>
      )}
    </div>
  );
}

export function ChaldeaWikiPage({
  active,
  onLaunchLaplace: _onLaunchLaplace,
}: {
  active: boolean;
  onLaunchLaplace?: () => void;
}) {
  const { t, i18n } = useTranslation('fgaa');
  const displayLang = i18n.language;
  const android = typeof window !== 'undefined' && '__FGAA_ANDROID__' in window;
  const chaldeaRoute = useShellNavigationStore((s) => s.chaldeaRoute);
  const setChaldeaRoute = useShellNavigationStore((s) => s.setChaldeaRoute);
  const pendingWikiTarget = useShellNavigationStore((s) => s.pendingWikiTarget);
  const clearPendingWikiTarget = useShellNavigationStore((s) => s.clearPendingWikiTarget);
  const setPage = useShellNavigationStore((s) => s.setPage);
  const pushMobileSubHeader = useShellNavigationStore((s) => s.pushMobileSubHeader);
  const removeMobileSubHeader = useShellNavigationStore((s) => s.removeMobileSubHeader);

  const status = useChaldeaDataStore((s) => s.status);
  const wikiIndex = useChaldeaDataStore((s) => s.wikiIndex);
  const loadedSections = useChaldeaDataStore((s) => s.loadedSections);
  const loadingSections = useChaldeaDataStore((s) => s.loadingSections);
  const sectionErrors = useChaldeaDataStore((s) => s.sectionErrors);
  const ensureSection = useChaldeaDataStore((s) => s.ensureSection);
  const wikiRegion = useChaldeaDataStore((s) => s.wikiRegion);
  const setWikiRegion = useChaldeaDataStore((s) => s.setWikiRegion);
  const syncData = useChaldeaDataStore((s) => s.syncData);
  const cancelSync = useChaldeaDataStore((s) => s.cancelSync);
  const refreshIndex = useChaldeaDataStore((s) => s.refreshIndex);

  const locMergedIndex = useWikiLocalizationStore((s) => s.mergedIndex);
  const communityServantEntries = useMemo<
    Record<string, { nameCn?: string; modules?: readonly unknown[] }>
  >(() => {
    const out: Record<string, { nameCn?: string; modules?: readonly unknown[] }> = {};
    for (const [key, entry] of Object.entries(locMergedIndex.servants)) {
      out[key] = {
        nameCn: entry.nameCn ?? undefined,
        modules: entry.modules,
      };
    }
    return out;
  }, [locMergedIndex.servants]);
  const locPendingUpdateCount = useWikiLocalizationStore((s) => s.pendingUpdateCount);
  const locSyncing = useWikiLocalizationStore((s) => s.syncing);
  const loadLocConfig = useWikiLocalizationStore((s) => s.loadConfig);
  const loadLocMergedIndex = useWikiLocalizationStore((s) => s.loadMergedIndex);
  const [locDrawerOpen, setLocDrawerOpen] = useState(false);
  const prevChaldeaDataVersionRef = useRef<number | null>(null);

  const [isMobileLandscape, setIsMobileLandscape] = useState<boolean>(() =>
    android ? computeIsMobileLandscape() : false,
  );

  // Auto-load compiled Wiki index as soon as background/boot sync marks data ready.
  useEffect(() => {
    if (status.ready && !wikiIndex && !loadingSections.core && !sectionErrors.core) {
      void refreshIndex();
    }
  }, [status.ready, wikiIndex, loadingSections.core, sectionErrors.core, refreshIndex]);

  // Load localization index & schedule 15s delayed startup check once Wiki index is ready (§4.3 #1).
  useEffect(() => {
    if (!wikiIndex) return;
    void Promise.all([loadLocConfig().catch(() => {}), loadLocMergedIndex().catch(() => {})]);
    scheduleStartupLocalizationSync({
      onCompleted: () => {
        void Promise.all([loadLocConfig().catch(() => {}), loadLocMergedIndex().catch(() => {})]);
      },
    });
  }, [wikiIndex, loadLocConfig, loadLocMergedIndex]);

  // Trigger post-Chaldea-sync localization check when Chaldea data version advances (§4.3 #2).
  useEffect(() => {
    if (!status.ready || !status.dataVersion) return;
    if (prevChaldeaDataVersionRef.current === null) {
      prevChaldeaDataVersionRef.current = status.dataVersion;
      return;
    }
    if (status.dataVersion !== prevChaldeaDataVersionRef.current) {
      prevChaldeaDataVersionRef.current = status.dataVersion;
      void triggerPostChaldeaSyncLocalizationCheck({
        onCompleted: () => {
          void Promise.all([loadLocConfig().catch(() => {}), loadLocMergedIndex().catch(() => {})]);
        },
      });
    }
  }, [status.ready, status.dataVersion, loadLocConfig, loadLocMergedIndex]);

  const [tab, setTab] = useState<WikiTab>(chaldeaRoute);
  const [laplaceSubTab, setLaplaceSubTab] = useState<'search' | 'sandbox'>(() =>
    resolveInitialLaplaceSubTab(
      useShellNavigationStore.getState().pendingWikiTarget,
      useBattleSessionStore.getState(),
    ),
  );
  const [laplaceQuestPickerOpen, setLaplaceQuestPickerOpen] = useState(false);
  const [laplaceQuestHandoffDismissed, setLaplaceQuestHandoffDismissed] = useState(false);
  const battleSessionActive = useBattleSessionStore((s) => s.active);
  const battleSessionFormation = useBattleSessionStore((s) => s.formation);
  const battleSessionQuestRef = useBattleSessionStore((s) => s.questRef);
  const battleSessionConfig = useBattleSessionStore((s) => s.configuration);
  const battleSessionRegion = useBattleSessionStore((s) => s.region);
  const addBattleEntry = useBattleStore((s) => s.add);

  // Keep per-tab search terms so switching categories never unexpectedly clears queries.
  const [searchByTab, setSearchByTab] = useState<Record<WikiTab, string>>({
    servants: '',
    craftEssences: '',
    items: '',
    mysticCodes: '',
    commandCodes: '',
    laplace: '',
  });
  const search = searchByTab[tab] ?? '';

  const [viewMode, setViewMode] = useState<'list' | 'grid'>('list');
  const [filterOpen, setFilterOpen] = useState(false);
  const [pendingFilterReturn, setPendingFilterReturn] = useState<PendingFilterModalReturn | null>(
    null,
  );

  // Servant quick filters (Class icon bar + Rarity/Card bar)
  const [svtRarity, setSvtRarity] = useState<number | null>(null);
  const [svtClassId, setSvtClassId] = useState<number | null>(null);
  const [svtNpCard, setSvtNpCard] = useState<number | null>(null);
  const [panelFilters, setPanelFilters] = useState<ServantPanelFilters>(() =>
    clonePanelFilters(EMPTY_SERVANT_PANEL_FILTERS),
  );
  const [sortKey, setSortKey] = useState<ServantSortKey>('no');
  const [sortDesc, setSortDesc] = useState(true);

  const quickFilters = useMemo<ServantQuickFilters>(
    () => ({ rarity: svtRarity, classId: svtClassId, npCard: svtNpCard }),
    [svtRarity, svtClassId, svtNpCard],
  );

  // CE & Item filters
  const [ceRarity, setCeRarity] = useState<number | null>(null);
  const [ceCategory, setCeCategory] = useState<string | null>(null);
  const [itemCategory, setItemCategory] = useState<string | null>('material');

  // Navigation stack for rich cross-linked details (Servant -> Material -> Servant -> Bond CE...)
  const [detailStack, setDetailStack] = useState<WikiDetailTarget[]>([]);
  const detailStackRef = useRef(detailStack);
  detailStackRef.current = detailStack;
  const activeDetail = detailStack.length > 0 ? detailStack[detailStack.length - 1] : null;
  const hasDetailOpen = activeDetail !== null;
  const hasDetailOpenRef = useRef(hasDetailOpen);
  hasDetailOpenRef.current = hasDetailOpen;
  const filterOpenRef = useRef(filterOpen);
  filterOpenRef.current = filterOpen;

  // Per-stack dynamic titles, actions, menus, and TOC triggers so layers never clobber each other
  const [detailTitleOverrides, setDetailTitleOverrides] = useState<Record<number, string>>({});
  const [detailRightActionByIdx, setDetailRightActionByIdx] = useState<
    Record<number, DetailHeaderAction | undefined>
  >({});
  const [detailRightMenuByIdx, setDetailRightMenuByIdx] = useState<
    Record<number, MobileSubHeaderMenu | undefined>
  >({});
  const [detailTocActionByIdx, setDetailTocActionByIdx] = useState<
    Record<number, MobileSubHeaderTocAction | undefined>
  >({});

  const clearDetailHeaderState = useCallback(() => {
    setDetailTitleOverrides({});
    setDetailRightActionByIdx({});
    setDetailRightMenuByIdx({});
    setDetailTocActionByIdx({});
  }, []);

  const updateStackTitleOverride = useCallback((idx: number, title: string | undefined) => {
    setDetailTitleOverrides((prev) => {
      const trimmed = title?.trim() || undefined;
      if (trimmed === undefined) {
        if (!(idx in prev)) return prev;
        const next = { ...prev };
        delete next[idx];
        return next;
      }
      if (prev[idx] === trimmed) return prev;
      return { ...prev, [idx]: trimmed };
    });
  }, []);

  const updateStackAction = useCallback((idx: number, action: DetailHeaderAction | undefined) => {
    setDetailRightActionByIdx((prev) => {
      if (action === undefined) {
        if (!(idx in prev)) return prev;
        const next = { ...prev };
        delete next[idx];
        return next;
      }
      if (prev[idx] === action) return prev;
      return { ...prev, [idx]: action };
    });
  }, []);

  const updateStackMenu = useCallback((idx: number, menu: MobileSubHeaderMenu | undefined) => {
    setDetailRightMenuByIdx((prev) => {
      if (menu === undefined) {
        if (!(idx in prev)) return prev;
        const next = { ...prev };
        delete next[idx];
        return next;
      }
      if (prev[idx] === menu) return prev;
      return { ...prev, [idx]: menu };
    });
  }, []);

  const updateStackTocAction = useCallback(
    (idx: number, tocAction: MobileSubHeaderTocAction | undefined) => {
      setDetailTocActionByIdx((prev) => {
        if (tocAction === undefined) {
          if (!(idx in prev)) return prev;
          const next = { ...prev };
          delete next[idx];
          return next;
        }
        if (prev[idx] === tocAction) return prev;
        return { ...prev, [idx]: tocAction };
      });
    },
    [],
  );

  // Referentially stable per-index callbacks to prevent child useEffect churn
  const stackTitleHandlersRef = useRef<Map<number, (title: string | undefined) => void>>(new Map());
  const getStackTitleHandler = useCallback(
    (idx: number) => {
      let fn = stackTitleHandlersRef.current.get(idx);
      if (!fn) {
        fn = (title: string | undefined) => updateStackTitleOverride(idx, title);
        stackTitleHandlersRef.current.set(idx, fn);
      }
      return fn;
    },
    [updateStackTitleOverride],
  );

  const stackActionHandlersRef = useRef<Map<number, (a: DetailHeaderAction | undefined) => void>>(
    new Map(),
  );
  const getStackActionHandler = useCallback(
    (idx: number) => {
      let fn = stackActionHandlersRef.current.get(idx);
      if (!fn) {
        fn = (action: DetailHeaderAction | undefined) => updateStackAction(idx, action);
        stackActionHandlersRef.current.set(idx, fn);
      }
      return fn;
    },
    [updateStackAction],
  );

  const stackMenuHandlersRef = useRef<Map<number, (m: MobileSubHeaderMenu | undefined) => void>>(
    new Map(),
  );
  const getStackMenuHandler = useCallback(
    (idx: number) => {
      let fn = stackMenuHandlersRef.current.get(idx);
      if (!fn) {
        fn = (menu: MobileSubHeaderMenu | undefined) => updateStackMenu(idx, menu);
        stackMenuHandlersRef.current.set(idx, fn);
      }
      return fn;
    },
    [updateStackMenu],
  );

  const stackTocHandlersRef = useRef<
    Map<number, (a: MobileSubHeaderTocAction | undefined) => void>
  >(new Map());
  const getStackTocHandler = useCallback(
    (idx: number) => {
      let fn = stackTocHandlersRef.current.get(idx);
      if (!fn) {
        fn = (tocAction: MobileSubHeaderTocAction | undefined) =>
          updateStackTocAction(idx, tocAction);
        stackTocHandlersRef.current.set(idx, fn);
      }
      return fn;
    },
    [updateStackTocAction],
  );

  // Progressive rendering, scroll restoration, anchor preservation & focus restoration
  const [visibleCount, setVisibleCount] = useState(PAGE_STEP);
  const [scrollResetSeq, setScrollResetSeq] = useState(0);
  const [anchorRestoreSeq, setAnchorRestoreSeq] = useState(0);
  const [menuCloseSignal, setMenuCloseSignal] = useState(0);

  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const classStripRef = useRef<HTMLDivElement | null>(null);
  const savedListScrollTopRef = useRef(0);
  const lastOpenedItemKeyRef = useRef<string | null>(null);
  const firstVisibleItemKeyRef = useRef<string | null>(null);
  const pendingAnchorKeyRef = useRef<string | null>(null);
  const prevHasDetailOpenRef = useRef(false);
  const scrollCaptureRafRef = useRef<number | null>(null);

  const triggerListReset = useCallback(() => {
    setVisibleCount(PAGE_STEP);
    savedListScrollTopRef.current = 0;
    firstVisibleItemKeyRef.current = null;
    pendingAnchorKeyRef.current = null;
    setScrollResetSeq((n) => n + 1);
  }, []);

  // Reset list scroll position to top strictly when query/filter/sort resets occur.
  useLayoutEffect(() => {
    if (scrollResetSeq === 0) return;
    if (listScrollRef.current) {
      listScrollRef.current.scrollTop = 0;
    }
  }, [scrollResetSeq]);

  // Restore exact scroll position & keyboard focus when returning from detail stack to list.
  useLayoutEffect(() => {
    const wasOpen = prevHasDetailOpenRef.current;
    prevHasDetailOpenRef.current = hasDetailOpen;
    if (wasOpen && !hasDetailOpen) {
      const container = listScrollRef.current;
      if (container) {
        container.scrollTop = savedListScrollTopRef.current;
      }
      if (!filterOpenRef.current && lastOpenedItemKeyRef.current && container) {
        const target = findItemByKey(container, lastOpenedItemKeyRef.current);
        if (target) {
          target.focus({ preventScroll: true });
        }
      }
    }
  }, [hasDetailOpen]);

  // Keep the first visible item anchored near top on viewMode toggle or orientation/viewport resize.
  useLayoutEffect(() => {
    if (hasDetailOpen || !pendingAnchorKeyRef.current) return;
    const container = listScrollRef.current;
    const key = pendingAnchorKeyRef.current;
    pendingAnchorKeyRef.current = null;
    if (!container || !key) return;
    const target = findItemByKey(container, key);
    if (!target) return;
    const containerRect = container.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const stickyHeader = container.querySelector<HTMLElement>(
      '[data-testid="servant-desktop-table-header"]',
    );
    const headerOffset = stickyHeader ? stickyHeader.getBoundingClientRect().height + 8 : 8;
    const nextTop = Math.max(
      0,
      targetRect.top - containerRect.top + container.scrollTop - headerOffset,
    );
    container.scrollTop = nextTop;
    savedListScrollTopRef.current = nextTop;
    firstVisibleItemKeyRef.current = key;
  }, [viewMode, isMobileLandscape, anchorRestoreSeq, hasDetailOpen]);

  // Track compact mobile landscape + viewport rotation/resize anchor preservation.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    let lastWidth = window.innerWidth;
    let lastHeight = window.innerHeight;
    const handleViewportChange = () => {
      const nextWidth = window.innerWidth;
      const nextHeight = window.innerHeight;
      const orientationFlipped = (lastWidth > lastHeight) !== (nextWidth > nextHeight);
      const significantWidthChange = Math.abs(nextWidth - lastWidth) >= 40;
      lastWidth = nextWidth;
      lastHeight = nextHeight;

      if (android) {
        setIsMobileLandscape(computeIsMobileLandscape());
      }
      if (
        (orientationFlipped || significantWidthChange) &&
        !hasDetailOpenRef.current &&
        (listScrollRef.current?.scrollTop ?? 0) > 0 &&
        firstVisibleItemKeyRef.current
      ) {
        pendingAnchorKeyRef.current = firstVisibleItemKeyRef.current;
        setAnchorRestoreSeq((n) => n + 1);
      }
    };
    window.addEventListener('resize', handleViewportChange);
    window.addEventListener('orientationchange', handleViewportChange);
    return () => {
      window.removeEventListener('resize', handleViewportChange);
      window.removeEventListener('orientationchange', handleViewportChange);
    };
  }, [android]);

  // Cleanup pending scroll rAF on unmount.
  useEffect(() => {
    return () => {
      if (scrollCaptureRafRef.current !== null) {
        cancelAnimationFrame(scrollCaptureRafRef.current);
      }
    };
  }, []);

  // Auto-scroll active class icon into view when class selection or layout changes.
  useEffect(() => {
    if (tab !== 'servants' || hasDetailOpen) return;
    const strip = classStripRef.current;
    if (!strip) return;
    const targetId = svtClassId === null ? 'all' : String(svtClassId);
    const btn = strip.querySelector<HTMLElement>(`[data-class-filter-id="${targetId}"]`);
    if (btn && typeof btn.scrollIntoView === 'function') {
      btn.scrollIntoView({ inline: 'nearest', block: 'nearest', behavior: 'auto' });
    }
  }, [tab, svtClassId, isMobileLandscape, hasDetailOpen]);

  // Close transient dropdown popovers when entering details, modal, or switching modes.
  useEffect(() => {
    setMenuCloseSignal((n) => n + 1);
  }, [tab, hasDetailOpen, filterOpen, isMobileLandscape]);

  // Sync external drawer navigation (`chaldeaRoute`) into local tab
  useEffect(() => {
    setTab(chaldeaRoute);
    if (!useShellNavigationStore.getState().pendingWikiTarget) {
      setDetailStack([]);
      clearDetailHeaderState();
      setPendingFilterReturn(null);
    }
  }, [chaldeaRoute, clearDetailHeaderState]);

  // Consume deep-link jumps from AI Assistant or other pages (e.g. Servant/CE/Item detail or search)
  useEffect(() => {
    if (!pendingWikiTarget) return;
    const targetTab: WikiTab = pendingWikiTarget.route ?? tab;
    if (pendingWikiTarget.route) {
      setTab(pendingWikiTarget.route);
    }
    if (pendingWikiTarget.search !== undefined) {
      setSearchByTab((prev) => ({ ...prev, [targetTab]: pendingWikiTarget.search ?? '' }));
      triggerListReset();
    }
    if (pendingWikiTarget.route === 'laplace') {
      const sessionState = useBattleSessionStore.getState();
      if (hasPreparedLaplaceParty(sessionState)) {
        setLaplaceSubTab('sandbox');
        setLaplaceQuestHandoffDismissed(false);
        setLaplaceQuestPickerOpen(!sessionState.questRef && !sessionState.active);
      }
    }
    if (pendingWikiTarget.traitFilter) {
      prewarmWikiDetailViews();
      clearDetailHeaderState();
      setPendingFilterReturn(null);
      const traitNameMap = new Map<number, string>();
      for (const entry of wikiIndex?.traitCatalog ?? []) {
        traitNameMap.set(entry.id, entry.name);
      }
      const parsedExpr = pendingWikiTarget.traitFilter.exprCompact
        ? parseTraitExprCompact(pendingWikiTarget.traitFilter.exprCompact, (id) =>
            traitNameMap.get(id),
          )
        : null;
      setDetailStack([
        {
          kind: 'traitFilter',
          expr: parsedExpr,
          ...(pendingWikiTarget.traitFilter.title
            ? { title: pendingWikiTarget.traitFilter.title }
            : {}),
        },
      ]);
    } else if (pendingWikiTarget.detail) {
      prewarmWikiDetailViews();
      clearDetailHeaderState();
      setPendingFilterReturn(null);
      setDetailStack([pendingWikiTarget.detail]);
    } else if (pendingWikiTarget.route || pendingWikiTarget.search !== undefined) {
      setDetailStack([]);
      clearDetailHeaderState();
      setPendingFilterReturn(null);
    }
    clearPendingWikiTarget();
  }, [
    pendingWikiTarget,
    clearPendingWikiTarget,
    tab,
    triggerListReset,
    clearDetailHeaderState,
    wikiIndex,
  ]);

  const activeTabSection = wikiSectionForTab(tab);
  // Lazily fetch domain section chunks (craftEssences / items / misc) on demand when switching tabs.
  useEffect(() => {
    if (!activeTabSection) return;
    if (!status.ready && !wikiIndex) return;
    if (
      loadedSections[activeTabSection] ||
      loadingSections[activeTabSection] ||
      sectionErrors[activeTabSection]
    ) {
      return;
    }
    void ensureSection(activeTabSection);
  }, [
    activeTabSection,
    status.ready,
    wikiIndex,
    loadedSections,
    loadingSections,
    sectionErrors,
    ensureSection,
  ]);

  // Ensure cross-linked detail jumps (e.g. Servant -> Bond CE / Material) hydrate their section for header titles.
  useEffect(() => {
    if (!activeDetail || (!status.ready && !wikiIndex)) return;
    const needed: WikiIndexSection | null =
      activeDetail.kind === 'craftEssence'
        ? 'craftEssences'
        : activeDetail.kind === 'item'
          ? 'items'
          : activeDetail.kind === 'mysticCode' || activeDetail.kind === 'commandCode'
            ? 'misc'
            : null;
    if (needed && !loadedSections[needed] && !loadingSections[needed] && !sectionErrors[needed]) {
      void ensureSection(needed);
    }
  }, [
    activeDetail,
    status.ready,
    wikiIndex,
    loadedSections,
    loadingSections,
    sectionErrors,
    ensureSection,
  ]);

  const handleSearchChange = useCallback(
    (nextValue: string) => {
      setSearchByTab((prev) => (prev[tab] === nextValue ? prev : { ...prev, [tab]: nextValue }));
      triggerListReset();
    },
    [tab, triggerListReset],
  );

  const handleSwitchTab = useCallback(
    (next: WikiTab) => {
      setTab(next);
      setFilterOpen(false);
      setPendingFilterReturn(null);
      setDetailStack([]);
      clearDetailHeaderState();
      triggerListReset();
      setChaldeaRoute(next);
    },
    [clearDetailHeaderState, triggerListReset, setChaldeaRoute],
  );

  const openDetail = useCallback((target: WikiDetailTarget) => {
    setDetailStack((prev) => [...prev, target]);
  }, []);

  const openDetailFromList = useCallback(
    (kind: ListDetailKind, id: number) => {
      lastOpenedItemKeyRef.current = `${kind}:${id}`;
      savedListScrollTopRef.current =
        listScrollRef.current?.scrollTop ?? savedListScrollTopRef.current;
      prewarmWikiDetailViews();
      openDetail({ kind, id });
    },
    [openDetail],
  );

  const popDetail = useCallback(() => {
    const current = detailStackRef.current;
    if (current.length === 0) return;
    const poppedIdx = current.length - 1;
    const popped = current[poppedIdx];
    setDetailStack(current.slice(0, -1));
    setDetailTitleOverrides((prev) => {
      if (!(poppedIdx in prev)) return prev;
      const next = { ...prev };
      delete next[poppedIdx];
      return next;
    });
    setDetailRightActionByIdx((prev) => {
      if (!(poppedIdx in prev)) return prev;
      const next = { ...prev };
      delete next[poppedIdx];
      return next;
    });
    setDetailRightMenuByIdx((prev) => {
      if (!(poppedIdx in prev)) return prev;
      const next = { ...prev };
      delete next[poppedIdx];
      return next;
    });
    setDetailTocActionByIdx((prev) => {
      if (!(poppedIdx in prev)) return prev;
      const next = { ...prev };
      delete next[poppedIdx];
      return next;
    });
    if (popped.kind === 'traitFilter' && popped.returnToFilterModal) {
      setFilterOpen(true);
    }
  }, []);

  const handleTraitJump = useCallback(
    (link: { expr: TraitExprNode; title: string }) => {
      openDetail({
        kind: 'traitFilter',
        expr: link.expr,
        title: link.title,
        initialEditorExpanded: false,
      });
    },
    [openDetail],
  );

  // Resolve display title for any detail stack entry (respecting dynamic overrides & community names)
  const resolveDetailEntryTitle = useCallback(
    (entry: WikiDetailTarget, idx: number): string => {
      const override = detailTitleOverrides[idx]?.trim();
      if (override) return override;
      switch (entry.kind) {
        case 'servant': {
          const s = wikiIndex?.servants.find((x) => x.id === entry.id);
          if (s) {
            return resolveServantDisplayMeta(s, displayLang, communityServantEntries).displayName;
          }
          return t('wiki.detailTitle.servant', '从者详情');
        }
        case 'craftEssence': {
          const c = wikiIndex?.craftEssences.find((x) => x.id === entry.id);
          return (
            (c && pickLocalizedEntityName(c, displayLang)) ||
            t('wiki.detailTitle.craftEssence', '礼装详情')
          );
        }
        case 'item': {
          const i = wikiIndex?.items.find((x) => x.id === entry.id);
          return (
            (i && pickLocalizedEntityName(i, displayLang)) ||
            t('wiki.detailTitle.item', '素材详情')
          );
        }
        case 'mysticCode': {
          const m = wikiIndex?.mysticCodes.find((x) => x.id === entry.id);
          return (
            (m && pickLocalizedEntityName(m, displayLang)) ||
            t('wiki.detailTitle.mysticCode', '魔术礼装')
          );
        }
        case 'commandCode': {
          const c = wikiIndex?.commandCodes.find((x) => x.id === entry.id);
          return (
            (c && pickLocalizedEntityName(c, displayLang)) ||
            t('wiki.detailTitle.commandCode', '指令纹章')
          );
        }
        case 'traitFilter':
          return entry.title
            ? t('wiki.detailTitle.traitWithTitle', {
                defaultValue: '特性 · {{title}}',
                title: entry.title,
              })
            : t('wiki.detailTitle.traitFilter', '特性筛选');
      }
    },
    [detailTitleOverrides, wikiIndex, displayLang, communityServantEntries, t],
  );

  const backLabelForIndex = useCallback(
    (idx: number): string => {
      if (idx <= 0) {
        return t('wiki.actions.backToList', '返回列表');
      }
      const prevEntry = detailStack[idx - 1];
      if (!prevEntry) {
        return t('wiki.actions.backToList', '返回列表');
      }
      return t('wiki.actions.backToTarget', {
        defaultValue: '返回{{target}}',
        target: resolveDetailEntryTitle(prevEntry, idx - 1),
      });
    },
    [detailStack, resolveDetailEntryTitle, t],
  );

  const topDetailIdx = detailStack.length - 1;
  const activeDetailTitle =
    activeDetail && topDetailIdx >= 0 ? resolveDetailEntryTitle(activeDetail, topDetailIdx) : '';
  const activeBackAriaLabel =
    activeDetail && topDetailIdx >= 0 ? backLabelForIndex(topDetailIdx) : undefined;
  const activeDetailRightMenu =
    topDetailIdx >= 0 ? detailRightMenuByIdx[topDetailIdx] : undefined;
  const activeDetailRightAction =
    topDetailIdx >= 0 ? detailRightActionByIdx[topDetailIdx] : undefined;
  const activeDetailTocAction =
    topDetailIdx >= 0 ? detailTocActionByIdx[topDetailIdx] : undefined;

  // Register mobile sub-header for Android hardware Back, contextual back aria-label, TOC icon & grouped actions menu
  useEffect(() => {
    const headerId = 'chaldea-wiki-detail';
    if (android && active && activeDetail) {
      pushMobileSubHeader({
        id: headerId,
        depth: 10,
        title: activeDetailTitle || t('wiki.detailTitle.fallback', '图鉴详情'),
        onBack: popDetail,
        backAriaLabel: activeBackAriaLabel,
        tocAction: activeDetailTocAction,
        rightAction: activeDetailRightMenu ? undefined : activeDetailRightAction,
        rightMenu: activeDetailRightMenu,
      });
      return () => removeMobileSubHeader(headerId);
    }
    removeMobileSubHeader(headerId);
    return undefined;
  }, [
    android,
    active,
    activeDetail,
    activeDetailTitle,
    activeBackAriaLabel,
    activeDetailTocAction,
    activeDetailRightAction,
    activeDetailRightMenu,
    popDetail,
    pushMobileSubHeader,
    removeMobileSubHeader,
    t,
  ]);

  // Resolve official class icons from playable servants for the dedicated Class Icon Bar
  const classIconBarItems = useMemo(() => {
    if (!wikiIndex) return [];
    const iconByClass = new Map<number, string>();
    for (const s of wikiIndex.servants) {
      if (s.collectionNo <= 0 || !s.classIcon) continue;
      if (!iconByClass.has(s.classId) || s.rarity >= 4) {
        iconByClass.set(s.classId, s.classIcon);
      }
    }
    return MAIN_CLASS_FILTER_ORDER.map((cls) => {
      const ids = cls.matchIds ?? [cls.id];
      let icon: string | null = null;
      for (const cid of ids) {
        const found = iconByClass.get(cid);
        if (found) {
          icon = found;
          break;
        }
      }
      return { ...cls, ids, icon };
    }).filter((c) => c.icon !== null);
  }, [wikiIndex]);

  // Filtered lists
  const filteredServants = useMemo<WikiServantSummary[]>(() => {
    if (!wikiIndex) return [];
    return filterAndSortServants(wikiIndex.servants, {
      search,
      quick: quickFilters,
      panel: panelFilters,
      communityNames: communityServantEntries,
      sortKey,
      sortDesc,
    });
  }, [wikiIndex, search, quickFilters, panelFilters, communityServantEntries, sortKey, sortDesc]);

  const filteredCes = useMemo<WikiCeSummary[]>(() => {
    if (!wikiIndex) return [];
    const q = search.trim().toLowerCase();
    const list = wikiIndex.craftEssences.filter((c) => {
      if (ceRarity !== null && c.rarity !== ceRarity) return false;
      if (ceCategory !== null && c.category !== ceCategory) return false;
      if (!q) return true;
      return (
        matchesLocalizedEntityQuery(c, q) ||
        c.skillBrief.toLowerCase().includes(q) ||
        String(c.collectionNo).includes(q) ||
        String(c.id).includes(q)
      );
    });
    const dir = sortDesc ? -1 : 1;
    return [...list].sort((a, b) => (a.collectionNo - b.collectionNo) * dir);
  }, [wikiIndex, search, ceRarity, ceCategory, sortDesc]);

  const filteredItems = useMemo<WikiItemSummary[]>(() => {
    if (!wikiIndex) return [];
    const q = search.trim().toLowerCase();
    return wikiIndex.items.filter((i) => {
      if (itemCategory !== null && i.category !== itemCategory) return false;
      if (!q) return true;
      return matchesLocalizedEntityQuery(i, q) || String(i.id).includes(q);
    });
  }, [wikiIndex, search, itemCategory]);

  const filteredMcs = useMemo<WikiMysticCodeSummary[]>(() => {
    if (!wikiIndex) return [];
    const q = search.trim().toLowerCase();
    if (!q) return wikiIndex.mysticCodes;
    return wikiIndex.mysticCodes.filter(
      (m) =>
        matchesLocalizedEntityQuery(m, q) ||
        m.skillNames.some((s) => s.toLowerCase().includes(q)),
    );
  }, [wikiIndex, search]);

  const filteredCcs = useMemo<WikiCommandCodeSummary[]>(() => {
    if (!wikiIndex) return [];
    const q = search.trim().toLowerCase();
    const list = !q
      ? wikiIndex.commandCodes
      : wikiIndex.commandCodes.filter(
          (c) =>
            matchesLocalizedEntityQuery(c, q) ||
            c.skillBrief.toLowerCase().includes(q) ||
            String(c.collectionNo).includes(q),
        );
    return [...list].sort((a, b) =>
      sortDesc ? b.collectionNo - a.collectionNo : a.collectionNo - b.collectionNo,
    );
  }, [wikiIndex, search, sortDesc]);

  // Record startup mark as soon as first visible Wiki rows paint, and quietly prewarm the
  // slim WikiDetailViews chunk during idle so touch users get zero JS parse stutter.
  useEffect(() => {
    if (!active || filteredServants.length === 0) return undefined;
    const frame = requestAnimationFrame(() => {
      markStartup('chaldea_first_visible_rows', {
        once: true,
        detail: { count: filteredServants.length, nativeReact: true },
      });
    });
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    let idleId: number | null = null;
    const timer = window.setTimeout(() => {
      if (typeof win.requestIdleCallback === 'function') {
        idleId = win.requestIdleCallback(
          () => {
            idleId = null;
            prewarmWikiDetailViews();
          },
          { timeout: 1200 },
        );
      } else {
        prewarmWikiDetailViews();
      }
    }, 350);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
      if (idleId !== null) win.cancelIdleCallback?.(idleId);
    };
  }, [active, filteredServants.length]);

  const activeTotalCount =
    tab === 'servants'
      ? filteredServants.length
      : tab === 'craftEssences'
        ? filteredCes.length
        : tab === 'items'
          ? filteredItems.length
          : tab === 'mysticCodes'
            ? filteredMcs.length
            : tab === 'commandCodes'
              ? filteredCcs.length
              : 0;

  // Infinite scroll sentinel
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || visibleCount >= activeTotalCount) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisibleCount((prev) => Math.min(activeTotalCount, prev + PAGE_STEP));
        }
      },
      { rootMargin: '320px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [visibleCount, activeTotalCount, tab]);

  // Servant filter / sort / modal callbacks
  const activePanelFilterCount = countActivePanelFilters(panelFilters);
  const hasServantFilters = hasAnyServantFilter(quickFilters, panelFilters);
  const appliedPanelSummary = useMemo(
    () => buildAppliedPanelSummary(panelFilters, t),
    [panelFilters, t],
  );

  const ceFilterCount = [ceRarity, ceCategory].filter((x) => x !== null).length;
  const activeFilterBadgeCount =
    tab === 'servants'
      ? activePanelFilterCount
      : tab === 'craftEssences'
        ? ceFilterCount
        : 0;

  const handleSelectSvtClass = useCallback(
    (classId: number | null) => {
      setSvtClassId((prev) => (prev === classId ? null : classId));
      triggerListReset();
    },
    [triggerListReset],
  );

  const handleClearSvtClass = useCallback(() => {
    setSvtClassId((prev) => {
      if (prev !== null) triggerListReset();
      return null;
    });
  }, [triggerListReset]);

  const handleToggleSvtRarity = useCallback(
    (rarity: number) => {
      setSvtRarity((prev) => (prev === rarity ? null : rarity));
      triggerListReset();
    },
    [triggerListReset],
  );

  const handleToggleSvtNpCard = useCallback(
    (cardId: number) => {
      setSvtNpCard((prev) => (prev === cardId ? null : cardId));
      triggerListReset();
    },
    [triggerListReset],
  );

  const handleApplyPanelFilters = useCallback(
    (next: ServantPanelFilters, changed: boolean) => {
      setFilterOpen(false);
      setPendingFilterReturn(null);
      if (changed) {
        setPanelFilters(clonePanelFilters(next));
        triggerListReset();
      }
    },
    [triggerListReset],
  );

  const handleCloseFilterModal = useCallback(() => {
    setFilterOpen(false);
    setPendingFilterReturn(null);
  }, []);

  const handleOpenAdvancedFromModal = useCallback(
    (snapshot: ServantTraitAdvancedSnapshot) => {
      setPendingFilterReturn({
        draft: clonePanelFilters(snapshot.draft),
        traitSearch: snapshot.traitSearch,
        scrollTop: snapshot.scrollTop,
      });
      setFilterOpen(false);
      savedListScrollTopRef.current =
        listScrollRef.current?.scrollTop ?? savedListScrollTopRef.current;
      lastOpenedItemKeyRef.current = null;
      openDetail({
        kind: 'traitFilter',
        expr: snapshot.expr,
        omittedFilters: snapshot.omitted,
        returnToFilterModal: true,
        initialEditorExpanded: snapshot.initialEditorExpanded,
      });
    },
    [openDetail],
  );

  const handleRemovePanelChip = useCallback(
    (chip: Pick<AppliedPanelChip, 'group' | 'value'>) => {
      setPanelFilters((prev) => removePanelFilterChip(prev, chip));
      triggerListReset();
    },
    [triggerListReset],
  );

  // Clears ONLY servant quick + panel filters — preserves search, sortKey, sortDesc & other tabs
  const resetServantFilters = useCallback(() => {
    setSvtRarity(null);
    setSvtClassId(null);
    setSvtNpCard(null);
    setPanelFilters(clonePanelFilters(EMPTY_SERVANT_PANEL_FILTERS));
    triggerListReset();
  }, [triggerListReset]);

  const resetCeFilters = useCallback(() => {
    setCeRarity(null);
    setCeCategory(null);
    triggerListReset();
  }, [triggerListReset]);

  const resetItemFilters = useCallback(() => {
    setItemCategory(null);
    triggerListReset();
  }, [triggerListReset]);

  const handleSortColumn = useCallback(
    (key: ServantSortKey) => {
      if (key === sortKey) {
        setSortDesc((prev) => !prev);
      } else {
        setSortKey(key);
        setSortDesc(true);
      }
      triggerListReset();
    },
    [sortKey, triggerListReset],
  );

  const handleSetSortDirection = useCallback(
    (desc: boolean) => {
      if (desc === sortDesc) return;
      setSortDesc(desc);
      triggerListReset();
    },
    [sortDesc, triggerListReset],
  );

  const handleToggleSimpleSortDesc = useCallback(() => {
    setSortDesc((prev) => !prev);
    triggerListReset();
  }, [triggerListReset]);

  const handleToggleViewMode = useCallback(() => {
    const container = listScrollRef.current;
    if (container && container.scrollTop > 0) {
      const anchor = captureFirstVisibleItemKey(container) ?? firstVisibleItemKeyRef.current;
      pendingAnchorKeyRef.current = anchor;
    } else {
      pendingAnchorKeyRef.current = null;
    }
    setViewMode((m) => (m === 'list' ? 'grid' : 'list'));
  }, []);

  const handleListScroll = useCallback(
    (e: React.UIEvent<HTMLDivElement>) => {
      if (hasDetailOpen) return;
      const el = e.currentTarget;
      savedListScrollTopRef.current = el.scrollTop;
      if (scrollCaptureRafRef.current !== null) return;
      scrollCaptureRafRef.current = requestAnimationFrame(() => {
        scrollCaptureRafRef.current = null;
        if (!hasDetailOpenRef.current && listScrollRef.current) {
          firstVisibleItemKeyRef.current = captureFirstVisibleItemKey(listScrollRef.current);
        }
      });
    },
    [hasDetailOpen],
  );

  const navItems: { id: WikiTab; label: string; shortLabel: string; icon: typeof UserRound }[] =
    useMemo(
      () => [
        {
          id: 'servants',
          label: t('wiki.nav.servants', '从者图鉴'),
          shortLabel: t('wiki.nav.servantsShort', '从者'),
          icon: UserRound,
        },
        {
          id: 'craftEssences',
          label: t('wiki.nav.craftEssences', '概念礼装'),
          shortLabel: t('wiki.nav.craftEssencesShort', '礼装'),
          icon: Layers,
        },
        {
          id: 'items',
          label: t('wiki.nav.items', '素材道具'),
          shortLabel: t('wiki.nav.itemsShort', '素材'),
          icon: Package,
        },
        {
          id: 'mysticCodes',
          label: t('wiki.nav.mysticCodes', '魔术礼装'),
          shortLabel: t('wiki.nav.mysticCodesShort', '御主礼装'),
          icon: Shirt,
        },
        {
          id: 'commandCodes',
          label: t('wiki.nav.commandCodes', '指令纹章'),
          shortLabel: t('wiki.nav.commandCodesShort', '纹章'),
          icon: Sparkles,
        },
        {
          id: 'laplace',
          label: t('wiki.nav.laplace', '战斗模拟'),
          shortLabel: t('wiki.nav.laplaceShort', '模拟'),
          icon: FlaskConical,
        },
      ],
      [t],
    );

  const activeNavLabel = useMemo(
    () => navItems.find((item) => item.id === tab)?.label ?? '',
    [navItems, tab],
  );

  const npCardOptions = useMemo(
    () => [
      {
        id: 2,
        label: t('wiki.npCard.buster', '红宝具'),
        activeCls: 'border-red-500 bg-red-500/15 text-red-600 dark:text-red-400',
      },
      {
        id: 1,
        label: t('wiki.npCard.arts', '蓝宝具'),
        activeCls: 'border-blue-500 bg-blue-500/15 text-blue-600 dark:text-blue-400',
      },
      {
        id: 3,
        label: t('wiki.npCard.quick', '绿宝具'),
        activeCls: 'border-emerald-500 bg-emerald-500/15 text-emerald-600 dark:text-emerald-400',
      },
    ],
    [t],
  );

  // Offline / background-downloading / core-index-error state
  if (!wikiIndex && tab !== 'laplace') {
    const isSyncing = status.phase === 'downloading' || status.phase === 'compiling';
    const hasCoreError = Boolean(sectionErrors.core) && !loadingSections.core && !isSyncing;
    const isLoadingIndex = (status.ready || loadingSections.core) && !hasCoreError;
    const pct = Math.max(2, Math.min(100, Math.round((status.progress || 0) * 100)));
    return (
      <div className="flex h-full flex-col items-center justify-center bg-bg-primary p-6 text-center">
        <div
          role={hasCoreError ? 'alert' : isLoadingIndex ? 'status' : undefined}
          data-testid={hasCoreError ? 'wiki-core-load-error' : undefined}
          className="w-full max-w-sm space-y-4 rounded-2xl border border-border bg-bg-secondary p-6 shadow-xs"
        >
          <div
            className={`mx-auto flex h-12 w-12 items-center justify-center rounded-2xl ${
              hasCoreError ? 'bg-error/12 text-error' : 'bg-accent/12 text-accent'
            }`}
          >
            {hasCoreError ? (
              <AlertTriangle size={24} aria-hidden="true" />
            ) : isLoadingIndex ? (
              <RefreshCw size={24} aria-hidden="true" className="animate-spin" />
            ) : (
              <CloudDownload size={24} aria-hidden="true" />
            )}
          </div>
          <div className="space-y-1">
            <h2 className="text-base font-bold text-text-primary">
              {hasCoreError
                ? t('wiki.state.loadFailed', '读取本地图鉴索引失败')
                : isLoadingIndex
                  ? t('wiki.offline.loadingIndex', '正在载入本地图鉴索引…')
                  : isSyncing
                    ? t('wiki.offline.downloading', '正在下载 FGO 图鉴数据…')
                    : t('wiki.offline.notDownloaded', '尚未下载 FGO 图鉴数据')}
            </h2>
            <p className="text-xs text-text-secondary">
              {hasCoreError
                ? t('wiki.state.loadFailedDetail', {
                    defaultValue: '读取本地图鉴索引失败：{{error}}',
                    error: sectionErrors.core,
                  })
                : t(
                    'wiki.offline.description',
                    '下载一次（约 5 MB）即可离线毫秒级浏览全部从者、礼装、素材与御主礼装。',
                  )}
            </p>
          </div>
          {isSyncing && (
            <div className="space-y-1.5">
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-border">
                <div
                  className="h-full rounded-full bg-accent transition-all"
                  style={{ width: `${pct}%` }}
                />
              </div>
              <p className="text-[11px] text-text-secondary">
                {status.detail} ({pct}%)
              </p>
            </div>
          )}
          {hasCoreError && (
            <div className="flex flex-wrap justify-center gap-2">
              <button
                type="button"
                data-testid="wiki-retry-section-btn"
                onClick={() => void refreshIndex()}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl accent-action px-4 py-2 text-xs font-semibold hover:opacity-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <RefreshCw size={14} aria-hidden="true" />
                <span>{t('wiki.actions.retry', '重试')}</span>
              </button>
            </div>
          )}
          {!isSyncing && !isLoadingIndex && !hasCoreError && status.error && (
            <p className="text-xs text-error">{status.error}</p>
          )}
          {!isLoadingIndex && !hasCoreError && (
            <div className="flex flex-wrap justify-center gap-2">
              {isSyncing ? (
                <button
                  type="button"
                  onClick={() => void cancelSync()}
                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-border bg-bg-primary px-4 py-2 text-xs font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <X size={14} aria-hidden="true" />
                  <span>{t('wiki.offline.cancelDownload', '取消下载')}</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void syncData({ force: false, mirrorCn: status.mirrorCn })}
                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl accent-action px-4 py-2 text-xs font-semibold hover:opacity-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <CloudDownload size={14} aria-hidden="true" />
                  <span>{t('wiki.offline.downloadNow', '立即下载图鉴数据')}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => void syncData({ force: false, mirrorCn: !status.mirrorCn })}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-border bg-bg-primary px-3 py-2 text-xs text-text-primary hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <Globe size={13} aria-hidden="true" className="text-accent" />
                <span>
                  {status.mirrorCn
                    ? t('wiki.offline.switchGlobalSource', '切换国际源')
                    : t('wiki.offline.switchCnMirror', '切换国内镜像')}
                </span>
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  // Render the full detail stack mounted so returning from Material / CE / Servant preserves exact tab & scroll position
  const renderDetailEntry = (entry: WikiDetailTarget, idx: number, isTop: boolean) => {
    const backLabel = backLabelForIndex(idx);
    const common = {
      onOpenDetail: openDetail,
      onBack: popDetail,
      backLabel,
      showDesktopBack: !android,
      isActive: isTop,
      onHeaderActionChange: isTop ? getStackActionHandler(idx) : undefined,
      onHeaderMenuChange: isTop ? getStackMenuHandler(idx) : undefined,
      onHeaderTocActionChange: isTop ? getStackTocHandler(idx) : undefined,
      onHeaderTitleChange: getStackTitleHandler(idx),
    };
    if (entry.kind === 'traitFilter') {
      return (
        <Suspense fallback={<WikiLazyFallback />}>
          <LazyWikiTraitFilterView
            initialExpr={entry.expr}
            initialTitle={entry.title}
            initialEditorExpanded={entry.initialEditorExpanded}
            backLabel={backLabel}
            omittedFilters={entry.omittedFilters}
            onOpenServant={(id) => openDetail({ kind: 'servant', id })}
            onBack={popDetail}
            showDesktopBack={!android}
            onHeaderTitleChange={getStackTitleHandler(idx)}
          />
        </Suspense>
      );
    }
    let detailNode: React.ReactNode;
    switch (entry.kind) {
      case 'servant':
        detailNode = <LazyServantDetailView id={entry.id} {...common} />;
        break;
      case 'craftEssence':
        detailNode = <LazyCeDetailView id={entry.id} {...common} />;
        break;
      case 'item':
        detailNode = <LazyItemDetailView id={entry.id} {...common} />;
        break;
      case 'mysticCode':
        detailNode = <LazyMysticCodeDetailView id={entry.id} {...common} />;
        break;
      case 'commandCode':
        detailNode = <LazyCommandCodeDetailView id={entry.id} {...common} />;
        break;
    }
    return (
      <Suspense fallback={<WikiLazyFallback />}>
        <LazyWikiTraitJumpProvider onJump={handleTraitJump}>{detailNode}</LazyWikiTraitJumpProvider>
      </Suspense>
    );
  };

  const searchPlaceholder =
    tab === 'servants'
      ? t('wiki.search.servants', '搜索从者 / 昵称 / 编号…')
      : tab === 'craftEssences'
        ? t('wiki.search.craftEssences', '搜索礼装 / 效果 / 编号…')
        : tab === 'items'
          ? t('wiki.search.items', '搜索素材名称 / ID…')
          : t('wiki.search.generic', '搜索名称…');

  const simpleSortLabel = `${t('wiki.sort.no', '编号')} ${sortDesc ? '↓' : '↑'}`;

  const renderFilterButton = (compactIconOnly: boolean) => {
    if (tab !== 'servants' && tab !== 'craftEssences') return null;
    const isActive = filterOpen || activeFilterBadgeCount > 0;
    return (
      <button
        type="button"
        data-testid="wiki-filter-btn"
        aria-label={t('wiki.actions.filter', '筛选')}
        title={t('wiki.actions.filter', '筛选')}
        aria-pressed={filterOpen}
        onClick={() => {
          if (tab === 'servants') {
            setPendingFilterReturn(null);
            setFilterOpen(true);
          } else {
            setFilterOpen((v) => !v);
          }
        }}
        className={`relative inline-flex ${android ? 'h-10 min-w-[40px]' : 'h-9'} ${compactIconOnly ? 'px-2' : 'px-2.5'} shrink-0 items-center justify-center gap-1 rounded-xl border text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
          isActive
            ? 'border-accent/50 bg-accent/12 text-accent'
            : 'border-transparent bg-bg-tertiary/70 text-text-primary hover:bg-bg-hover'
        }`}
      >
        <Filter size={14} aria-hidden="true" />
        {!compactIconOnly && (
          <span className="hidden sm:inline">{t('wiki.actions.filter', '筛选')}</span>
        )}
        {activeFilterBadgeCount > 0 && (
          <span
            data-testid="wiki-filter-badge"
            className="rounded-full bg-accent px-1.5 text-[10px] font-bold text-on-accent"
          >
            {activeFilterBadgeCount}
          </span>
        )}
      </button>
    );
  };

  const renderSortControl = () => {
    if (tab === 'servants') {
      return (
        <ServantSortMenu
          sortKey={sortKey}
          sortDesc={sortDesc}
          android={android}
          onSelectField={handleSortColumn}
          onSelectDirection={handleSetSortDirection}
          closeSignal={menuCloseSignal}
        />
      );
    }
    if (tab === 'craftEssences' || tab === 'commandCodes') {
      return (
        <button
          type="button"
          data-testid="wiki-sort-direction-btn"
          aria-label={
            sortDesc
              ? t('wiki.sort.descTooltip', '当前降序（点击切换升序）')
              : t('wiki.sort.ascTooltip', '当前升序（点击切换降序）')
          }
          title={
            sortDesc
              ? t('wiki.sort.descTooltip', '当前降序（点击切换升序）')
              : t('wiki.sort.ascTooltip', '当前升序（点击切换降序）')
          }
          onClick={handleToggleSimpleSortDesc}
          className={`inline-flex ${android ? 'h-10 min-w-[40px] gap-0.5 px-2' : 'h-9 gap-1 px-2.5'} shrink-0 items-center rounded-xl border border-transparent bg-bg-tertiary/70 text-xs font-medium text-text-primary transition hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent`}
        >
          <ArrowDownUp size={14} aria-hidden="true" className="shrink-0 text-accent" />
          <span className="whitespace-nowrap font-mono tabular-nums">{simpleSortLabel}</span>
        </button>
      );
    }
    return null;
  };

  const renderResetServantButton = (compact = false) => {
    if (tab !== 'servants' || !hasServantFilters) return null;
    return (
      <button
        type="button"
        data-testid="wiki-servant-reset-filters-btn"
        onClick={resetServantFilters}
        className={`inline-flex ${android ? 'h-10' : 'h-9'} shrink-0 items-center gap-1 rounded-xl border border-error/25 bg-error/10 ${compact ? 'px-2.5' : 'px-2.5'} text-xs font-medium text-error transition hover:bg-error/18 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent`}
      >
        <RotateCcw size={13} aria-hidden="true" className="shrink-0" />
        <span className="whitespace-nowrap">{t('wiki.actions.resetFilters', '重置筛选')}</span>
      </button>
    );
  };

  const renderClassIconButtons = (mode: 'desktop' | 'mobileGrid' | 'mobileStrip') => {
    const isGrid = mode === 'mobileGrid';
    const isStrip = mode === 'mobileStrip';
    return (
      <>
        <button
          type="button"
          data-testid="wiki-class-filter-all"
          data-class-filter-id="all"
          aria-pressed={svtClassId === null}
          onClick={handleClearSvtClass}
          className={`inline-flex items-center justify-center font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
            isGrid
              ? 'h-10 w-full rounded-xl text-[11px]'
              : isStrip
                ? 'h-10 min-w-[44px] shrink-0 rounded-xl px-2.5 text-xs'
                : 'h-8 shrink-0 rounded-lg px-2.5 text-[11px]'
          } ${
            svtClassId === null
              ? 'accent-action shadow-xs'
              : 'bg-bg-primary/70 text-text-secondary hover:bg-bg-hover hover:text-text-primary'
          }`}
        >
          {t('wiki.common.all', '全部')}
        </button>
        {classIconBarItems.map((cls) => {
          const selected = svtClassId === cls.id;
          return (
            <button
              key={cls.id}
              type="button"
              data-testid={`wiki-class-filter-${cls.id}`}
              data-class-filter-id={String(cls.id)}
              aria-pressed={selected}
              title={`${classFilterShortLabel(cls)} · ${cls.name}`}
              aria-label={cls.name}
              onClick={() => handleSelectSvtClass(cls.id)}
              className={`flex items-center justify-center transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                isGrid
                  ? 'h-10 w-full rounded-xl p-1'
                  : isStrip
                    ? 'h-10 w-10 shrink-0 rounded-xl p-1.5'
                    : 'h-8 w-8 shrink-0 rounded-lg p-1'
              } ${
                selected
                  ? 'bg-bg-primary ring-2 ring-accent/80 shadow-xs'
                  : 'bg-transparent hover:bg-bg-hover/90'
              }`}
            >
              <FgoAssetImage
                src={cls.icon!}
                alt={cls.name}
                className={
                  isGrid
                    ? 'h-[26px] w-[26px] object-contain'
                    : isStrip
                      ? 'h-6 w-6 object-contain'
                      : 'h-[22px] w-[22px] object-contain'
                }
              />
            </button>
          );
        })}
      </>
    );
  };

  const renderRarityAndCardSegmented = (mode: 'desktop' | 'mobilePortrait' | 'mobileLandscape') => {
    const isDesktop = mode === 'desktop';
    const isPortrait = mode === 'mobilePortrait';
    return (
      <>
        <div
          role="group"
          aria-label={t('wiki.sort.rarity', '星级')}
          className={`items-center gap-0.5 rounded-xl bg-bg-tertiary/65 p-0.5 ${
            isPortrait ? 'grid min-w-0 flex-1 grid-cols-5' : 'inline-flex shrink-0'
          }`}
        >
          {[5, 4, 3, 2, 1].map((r) => {
            const selected = svtRarity === r;
            return (
              <button
                key={r}
                type="button"
                data-testid={`wiki-rarity-filter-${r}`}
                aria-pressed={selected}
                onClick={() => handleToggleSvtRarity(r)}
                className={`inline-flex items-center justify-center rounded-[10px] font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                  isDesktop
                    ? 'h-8 px-2 text-[11px]'
                    : isPortrait
                      ? 'h-10 w-full px-0.5 text-[11px]'
                      : 'h-10 min-w-[36px] px-1.5 text-[11px]'
                } ${
                  selected
                    ? 'bg-amber-500/20 text-amber-600 shadow-xs ring-1 ring-amber-500/50 dark:text-amber-300'
                    : 'text-text-secondary hover:bg-bg-hover/80 hover:text-text-primary'
                }`}
              >
                {r}★
              </button>
            );
          })}
        </div>

        <div
          role="group"
          aria-label={t('wiki.table.colNp', '宝具')}
          className={`items-center gap-0.5 rounded-xl bg-bg-tertiary/65 p-0.5 ${
            isPortrait ? 'grid shrink-0 grid-cols-3' : 'inline-flex shrink-0'
          }`}
        >
          {npCardOptions.map((c) => {
            const selected = svtNpCard === c.id;
            return (
              <button
                key={c.id}
                type="button"
                data-testid={`wiki-np-card-filter-${c.id}`}
                aria-pressed={selected}
                onClick={() => handleToggleSvtNpCard(c.id)}
                className={`inline-flex items-center justify-center whitespace-nowrap rounded-[10px] font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                  isDesktop
                    ? 'h-8 px-2.5 text-[11px]'
                    : isPortrait
                      ? 'h-10 px-2 text-[11px]'
                      : 'h-10 px-2 text-[11px]'
                } ${
                  selected
                    ? `border shadow-xs ${c.activeCls}`
                    : 'border border-transparent text-text-secondary hover:bg-bg-hover/80 hover:text-text-primary'
                }`}
              >
                {c.label}
              </button>
            );
          })}
        </div>
      </>
    );
  };

  const renderSecondaryFilterRow = () => (
    <>
      {filterOpen && tab === 'craftEssences' && (
        <div className="flex flex-wrap items-center gap-1.5 rounded-xl bg-bg-tertiary/55 p-1.5 text-[11px]">
          <div className="inline-flex items-center gap-0.5 rounded-lg bg-bg-primary/65 p-0.5">
            {[5, 4, 3, 2, 1].map((r) => (
              <button
                key={r}
                type="button"
                aria-pressed={ceRarity === r}
                onClick={() => {
                  setCeRarity((prev) => (prev === r ? null : r));
                  triggerListReset();
                }}
                className={`rounded-md px-2 font-semibold transition ${android ? 'min-h-[40px] min-w-[36px]' : 'h-7'} focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                  ceRarity === r
                    ? 'accent-action shadow-xs'
                    : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                }`}
              >
                {r}★
              </button>
            ))}
          </div>
          <div className="inline-flex flex-wrap items-center gap-0.5 rounded-lg bg-bg-primary/65 p-0.5">
            {['normal', 'bond', 'valentine', 'exp'].map((cat) => (
              <button
                key={cat}
                type="button"
                aria-pressed={ceCategory === cat}
                onClick={() => {
                  setCeCategory((prev) => (prev === cat ? null : cat));
                  triggerListReset();
                }}
                className={`rounded-md px-2.5 font-medium transition ${android ? 'min-h-[40px]' : 'h-7'} focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                  ceCategory === cat
                    ? 'accent-action shadow-xs'
                    : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                }`}
              >
                {ceCategoryLabel(cat)}
              </button>
            ))}
          </div>
          {ceFilterCount > 0 && (
            <button
              type="button"
              onClick={resetCeFilters}
              className={`ml-auto rounded-lg px-2.5 font-medium text-error hover:bg-error/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${android ? 'min-h-[40px]' : 'h-7'}`}
            >
              {t('wiki.actions.resetFilters', '重置筛选')}
            </button>
          )}
        </div>
      )}

      {tab === 'items' && (
        <div className="fgaa-no-scrollbar flex items-center gap-1 overflow-x-auto pb-0.5 text-[11px]">
          <button
            type="button"
            aria-pressed={itemCategory === null}
            onClick={resetItemFilters}
            className={`shrink-0 rounded-xl px-2.5 font-medium transition ${android ? 'min-h-[40px]' : 'h-7'} focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
              itemCategory === null
                ? 'accent-action shadow-xs'
                : 'bg-bg-tertiary/65 text-text-secondary hover:bg-bg-hover hover:text-text-primary'
            }`}
          >
            {t('wiki.common.allWithCount', {
              defaultValue: '全部 ({{count}})',
              count: wikiIndex?.items.length ?? 0,
            })}
          </button>
          {['material', 'gem', 'piece', 'special', 'currency', 'event'].map((cat) => (
            <button
              key={cat}
              type="button"
              aria-pressed={itemCategory === cat}
              onClick={() => {
                setItemCategory(cat);
                triggerListReset();
              }}
              className={`shrink-0 rounded-xl px-2.5 font-medium transition ${android ? 'min-h-[40px]' : 'h-7'} focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                itemCategory === cat
                  ? 'accent-action shadow-xs'
                  : 'bg-bg-tertiary/65 text-text-secondary hover:bg-bg-hover hover:text-text-primary'
              }`}
            >
              {itemCategoryLabel(cat)}
            </button>
          ))}
        </div>
      )}
    </>
  );

  const navCountForTab = (id: WikiTab): number | null => {
    if (!wikiIndex) return null;
    switch (id) {
      case 'servants':
        return status.servantCount || wikiIndex.servants.length || null;
      case 'craftEssences':
        return status.ceCount || wikiIndex.craftEssences.length || null;
      case 'items':
        return wikiIndex.items.length || null;
      case 'mysticCodes':
        return wikiIndex.mysticCodes.length || null;
      case 'commandCodes':
        return wikiIndex.commandCodes.length || null;
      default:
        return null;
    }
  };

  const activeSectionError = activeTabSection ? sectionErrors[activeTabSection] : null;
  const activeSectionLoading = Boolean(
    activeTabSection &&
      (loadingSections[activeTabSection] ||
        (!loadedSections[activeTabSection] && !activeSectionError)),
  );

  return (
    <div
      data-allow-text-select="true"
      data-wiki-platform={android ? 'mobile' : 'desktop'}
      className="flex h-full w-full select-text overflow-hidden bg-bg-primary text-text-primary"
    >
      {/* Desktop Left Category Rail (Primary navigation first, compact server & index dock below) */}
      {!android && (
        <aside className="flex w-52 shrink-0 flex-col border-r border-border/80 bg-bg-secondary/55 p-3">
          <div className="mb-2 flex items-center justify-between px-2 pt-0.5">
            <span className="text-[11px] font-bold uppercase tracking-wider text-text-muted">
              {t('wiki.brandTitle', 'FGO 图鉴 Wiki')}
            </span>
          </div>

          <nav className="flex flex-col gap-0.5">
            <div className="px-2 pb-1 pt-0.5 text-[10px] font-semibold uppercase tracking-wider text-text-muted/90">
              {t('wiki.nav.groupEncyclopedia', '图鉴百科')}
            </div>
            {navItems
              .filter((item) => item.id !== 'laplace')
              .map(({ id, label, icon: Icon }) => {
                const selected = tab === id;
                const count = navCountForTab(id);
                return (
                  <button
                    key={id}
                    type="button"
                    aria-current={selected ? 'page' : undefined}
                    onClick={() => handleSwitchTab(id)}
                    className={`flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                      selected
                        ? 'accent-action shadow-xs'
                        : 'text-text-primary hover:bg-bg-hover/90'
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-2.5">
                      <Icon
                        size={15}
                        aria-hidden="true"
                        className={`shrink-0 ${selected ? '' : 'text-text-secondary'}`}
                      />
                      <span className="truncate">{label}</span>
                    </span>
                    {count !== null && (
                      <span
                        className={`shrink-0 font-mono text-[10px] tabular-nums ${
                          selected ? 'opacity-85' : 'text-text-muted'
                        }`}
                      >
                        {count}
                      </span>
                    )}
                  </button>
                );
              })}

            <div className="my-2 border-t border-border/60" />

            <div className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-text-muted/90">
              {t('wiki.nav.groupTools', '配队工具')}
            </div>
            {navItems
              .filter((item) => item.id === 'laplace')
              .map(({ id, label, icon: Icon }) => {
                const selected = tab === id;
                return (
                  <button
                    key={id}
                    type="button"
                    aria-current={selected ? 'page' : undefined}
                    onClick={() => handleSwitchTab(id)}
                    className={`flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                      selected
                        ? 'accent-action shadow-xs'
                        : 'text-text-primary hover:bg-bg-hover/90'
                    }`}
                  >
                    <Icon
                      size={15}
                      aria-hidden="true"
                      className={`shrink-0 ${selected ? '' : 'text-text-secondary'}`}
                    />
                    <span className="truncate">{label}</span>
                  </button>
                );
              })}
          </nav>

          {/* Bottom Utility Dock: Data Region Switcher + Local Index Summary */}
          <div className="mt-auto space-y-2 pt-3">
            <div className="rounded-xl bg-bg-tertiary/60 p-1.5">
              <div className="mb-1 flex items-center justify-between px-1 text-[10px] font-semibold text-text-muted">
                <span>{t('wiki.serverDataRegion', '数据区服')}</span>
                <span className="font-mono uppercase text-accent">{wikiRegion}</span>
              </div>
              <div
                className="grid grid-cols-5 gap-0.5"
                role="group"
                aria-label={t('wiki.serverDataRegion', '数据区服')}
              >
                {ALL_WIKI_DATA_REGIONS.map((reg) => {
                  const selected = wikiRegion === reg;
                  return (
                    <button
                      key={reg}
                      type="button"
                      aria-pressed={selected}
                      data-testid={`fgaa-wiki-region-btn-${reg}`}
                      onClick={() => setWikiRegion(reg)}
                      className={`rounded-lg py-1 text-[10px] font-bold uppercase transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                        selected
                          ? 'accent-action shadow-xs'
                          : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                      }`}
                    >
                      {reg}
                    </button>
                  );
                })}
              </div>
            </div>

            {wikiIndex && (
              <div className="space-y-0.5 rounded-xl border border-border/65 bg-bg-primary/65 px-2.5 py-2 text-[10px] text-text-muted">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-text-secondary">
                    {t('wiki.localFastIndex', '本地索引')}
                  </span>
                  <button
                    type="button"
                    aria-label={t('wiki.checkDataUpdate', '检查图鉴数据更新')}
                    title={t('wiki.checkDataUpdate', '检查图鉴数据更新')}
                    onClick={() => void syncData({ force: false, background: true })}
                    className="rounded-md p-0.5 text-accent transition hover:bg-accent/12 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    <RefreshCw size={12} aria-hidden="true" />
                  </button>
                </div>
                <div className="font-mono tabular-nums">
                  {t('wiki.indexStats', {
                    defaultValue: '从者 {{servants}} · 礼装 {{ces}}',
                    servants: status.servantCount || wikiIndex.servants.length,
                    ces: status.ceCount || wikiIndex.craftEssences.length,
                  })}
                </div>
                {status.cacheSizeBytes > 0 && (
                  <div className="font-mono tabular-nums opacity-85">
                    {t('wiki.cacheSize', {
                      defaultValue: '缓存 {{size}}',
                      size: formatBytes(status.cacheSizeBytes),
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        </aside>
      )}

      {/* Main Content Area */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {detailStack.map((entry, idx) => {
          const isTop = idx === detailStack.length - 1;
          const entryKey =
            entry.kind === 'traitFilter'
              ? `traitFilter:${entry.title ?? ''}:${idx}`
              : `${entry.kind}:${entry.id}:${idx}`;
          return (
            <div
              key={entryKey}
              className={isTop ? 'flex min-h-0 flex-1 flex-col overflow-hidden' : 'hidden'}
            >
              {renderDetailEntry(entry, idx, isTop)}
            </div>
          );
        })}

        <div
          className={
            hasDetailOpen ? 'hidden' : 'flex min-h-0 flex-1 flex-col overflow-hidden'
          }
        >
          {tab === 'laplace' ? (
            /* Native Headless Laplace Sandbox + Online Team Search Center */
            <div
              className="flex h-full min-h-0 flex-col overflow-hidden"
              data-testid="wiki-laplace-center"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-bg-secondary px-4 py-2 text-xs">
                <div className="flex items-center gap-1.5" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    data-testid="wiki-laplace-tab-search"
                    aria-selected={laplaceSubTab === 'search'}
                    onClick={() => setLaplaceSubTab('search')}
                    className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                      laplaceSubTab === 'search'
                        ? 'accent-action'
                        : 'border border-border bg-bg-primary text-text-secondary hover:text-text-primary'
                    }`}
                  >
                    <Search size={13} aria-hidden="true" />
                    <span>{t('laplace.wiki.tabSearch')}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    data-testid="wiki-laplace-tab-sandbox"
                    aria-selected={laplaceSubTab === 'sandbox'}
                    onClick={() => setLaplaceSubTab('sandbox')}
                    className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                      laplaceSubTab === 'sandbox'
                        ? 'accent-action'
                        : 'border border-border bg-bg-primary text-text-secondary hover:text-text-primary'
                    }`}
                  >
                    <FlaskConical size={13} aria-hidden="true" />
                    <span>{t('laplace.wiki.tabSandbox')}</span>
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => setPage('battle')}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-bg-primary px-3 py-1.5 font-medium text-text-primary hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <Swords size={13} aria-hidden="true" />
                  <span>{t('wiki.laplace.openBattlePage', '前往战斗配置与模拟')}</span>
                </button>
              </div>
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                {laplaceSubTab === 'sandbox' &&
                  !battleSessionActive &&
                  !battleSessionQuestRef &&
                  !laplaceQuestHandoffDismissed &&
                  hasPreparedLaplaceParty({ formation: battleSessionFormation }) && (
                    <div
                      role="status"
                      data-testid="wiki-laplace-handoff-quest-banner"
                      className="flex flex-wrap items-center justify-between gap-2 border-b border-accent/30 bg-accent/10 px-4 py-2 text-xs text-text-primary"
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        <MapPin size={14} className="shrink-0 text-accent" aria-hidden="true" />
                        <span className="truncate">
                          {t('laplace.wiki.handoffNeedQuest', {
                            name:
                              (typeof battleSessionConfig?.autoskill_name === 'string' &&
                                battleSessionConfig.autoskill_name.trim()) ||
                              t('laplace.empty.untitledConfig'),
                            count:
                              battleSessionFormation?.slots.filter(
                                (slot) => typeof slot?.svtId === 'number' && slot.svtId > 0,
                              ).length ?? 0,
                          })}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          data-testid="wiki-laplace-handoff-pick-quest-btn"
                          onClick={() => setLaplaceQuestPickerOpen(true)}
                          className="accent-action inline-flex min-h-[34px] items-center gap-1.5 rounded-lg px-3 py-1 text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                        >
                          <MapPin size={13} aria-hidden="true" />
                          <span>{t('laplace.wiki.handoffPickQuest')}</span>
                        </button>
                        <button
                          type="button"
                          aria-label={t('laplace.common.close')}
                          onClick={() => setLaplaceQuestHandoffDismissed(true)}
                          className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-text-secondary hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                        >
                          <X size={14} aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  )}
                <div className="min-h-0 flex-1 overflow-hidden">
                  <Suspense fallback={<WikiLazyFallback />}>
                    {laplaceSubTab === 'search' ? (
                      <LazyChaldeaTeamsSearchPage
                        region={wikiRegion}
                        onReplayTeamInVerticalEditor={() => setLaplaceSubTab('sandbox')}
                        onImportDraftToLibrary={(draft) => {
                          addBattleEntry(draft);
                        }}
                      />
                    ) : (
                      <LazyLaplaceVerticalEditor
                        name={
                          typeof battleSessionConfig?.autoskill_name === 'string' &&
                          battleSessionConfig.autoskill_name.trim()
                            ? battleSessionConfig.autoskill_name.trim()
                            : undefined
                        }
                        region={
                          hasPreparedLaplaceParty({ formation: battleSessionFormation })
                            ? battleSessionRegion
                            : wikiRegion
                        }
                        onOpenTeamSearch={() => setLaplaceSubTab('search')}
                        onSaveExtendedDraft={(draft) => {
                          addBattleEntry(draft);
                          setPage('battle');
                        }}
                      />
                    )}
                  </Suspense>
                </div>
                {laplaceQuestPickerOpen && (
                  <Suspense fallback={null}>
                    <LazyCatalogPicker
                      kind="quest"
                      region={
                        (hasPreparedLaplaceParty({ formation: battleSessionFormation })
                          ? battleSessionRegion
                          : wikiRegion) as ChaldeaRegion
                      }
                      selected={battleSessionQuestRef ? [battleSessionQuestRef.questId] : []}
                      multiple={false}
                      onClose={() => setLaplaceQuestPickerOpen(false)}
                      onApply={(ids) => {
                        setLaplaceQuestPickerOpen(false);
                        const questId = ids[0];
                        if (!questId) return;
                        const activeRegion: ChaldeaRegion = hasPreparedLaplaceParty({
                          formation: battleSessionFormation,
                        })
                          ? battleSessionRegion
                          : (wikiRegion as ChaldeaRegion);
                        const commitQuest = (nextQuestRef: BattleQuestRef) => {
                          const cur = useBattleSessionStore.getState();
                          let nextConfig: FgaConfig | null = cur.configuration;
                          if (cur.configuration) {
                            const prevChaldea: Record<string, unknown> =
                              cur.configuration[chaldeaConfigKey] &&
                              typeof cur.configuration[chaldeaConfigKey] === 'object'
                                ? {
                                    ...(cur.configuration[chaldeaConfigKey] as Record<
                                      string,
                                      unknown
                                    >),
                                  }
                                : { version: 1, region: activeRegion };
                            prevChaldea.quest = { id: nextQuestRef.questId, phase: nextQuestRef.phase };
                            nextConfig = {
                              ...cur.configuration,
                              [chaldeaConfigKey]: prevChaldea as FgaConfig[string],
                            };
                          }
                          useBattleSessionStore.setState({
                            questRef: nextQuestRef,
                            configuration: nextConfig,
                          });
                          toast.success(
                            t('laplace.wiki.handoffQuestReadyToast', {
                              quest: nextQuestRef.questName || `#${nextQuestRef.questId}`,
                              phase: nextQuestRef.phase,
                            }),
                          );
                        };
                        void queryChaldeaCatalog({
                          kind: 'quest',
                          region: activeRegion,
                          ids: [questId],
                          limit: 1,
                        })
                          .then((res) => {
                            const entry = res.entries[0];
                            const phases =
                              entry?.phasesWithEnemies && entry.phasesWithEnemies.length > 0
                                ? entry.phasesWithEnemies
                                : (entry?.phases ?? [1]);
                            const phase = phases[phases.length - 1] ?? 1;
                            commitQuest({
                              questId,
                              phase,
                              enemyHash: null,
                              ...(entry?.name ? { questName: entry.name } : {}),
                            });
                          })
                          .catch(() => {
                            commitQuest({
                              questId,
                              phase: 1,
                              enemyHash: null,
                            });
                          });
                      }}
                    />
                  </Suspense>
                )}
              </div>
            </div>
          ) : (
            <>
              {/* 1. Android Landscape Compact 2-Row Toolbar (844×390 budget <= 104px) */}
              {android && isMobileLandscape ? (
                <div
                  data-testid="wiki-landscape-toolbar"
                  className="relative z-20 shrink-0 space-y-1 border-b border-border/75 bg-bg-secondary/55 px-2.5 py-1.5"
                >
                  {/* Row 1: Category Select + Region Select + Search + Filter + Sort + Reset + Overflow Menu */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    <select
                      data-testid="wiki-landscape-category-select"
                      aria-label={t('wiki.nav.categorySelectAria', '切换图鉴分类')}
                      value={tab}
                      onChange={(e) => handleSwitchTab(e.target.value as WikiTab)}
                      className="h-10 max-w-[116px] shrink-0 rounded-xl border border-transparent bg-bg-tertiary/70 px-2 text-xs font-semibold text-text-primary transition hover:bg-bg-hover focus:border-accent focus:bg-bg-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      {navItems
                        .filter((n) => n.id !== 'laplace')
                        .map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.shortLabel}
                          </option>
                        ))}
                    </select>

                    <select
                      data-testid="fgaa-wiki-region-select"
                      aria-label={t('wiki.serverDataRegion', '数据区服')}
                      value={wikiRegion}
                      onChange={(e) => setWikiRegion(e.target.value as WikiDataRegion)}
                      className="h-10 shrink-0 rounded-xl border border-transparent bg-bg-tertiary/70 px-2 text-xs font-bold uppercase text-accent transition hover:bg-bg-hover focus:border-accent focus:bg-bg-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      {ALL_WIKI_DATA_REGIONS.map((reg) => (
                        <option key={reg} value={reg}>
                          {reg.toUpperCase()}
                        </option>
                      ))}
                    </select>

                    <div className="relative min-w-[110px] flex-1">
                      <Search
                        size={14}
                        aria-hidden="true"
                        className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-text-muted"
                      />
                      <input
                        id="fgaa-wiki-search-input"
                        type="text"
                        inputMode="search"
                        value={search}
                        onChange={(e) => handleSearchChange(e.target.value)}
                        placeholder={searchPlaceholder}
                        aria-label={searchPlaceholder}
                        className="h-10 w-full rounded-xl border border-transparent bg-bg-tertiary/70 pl-8 pr-8 text-xs text-text-primary placeholder:text-text-muted transition focus:border-accent/60 focus:bg-bg-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                      />
                      {search && (
                        <button
                          type="button"
                          aria-label={t('wiki.actions.clearSearch', '清空搜索')}
                          onClick={() => handleSearchChange('')}
                          className="absolute right-0.5 top-1/2 inline-flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-lg text-text-muted hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                        >
                          <X size={14} aria-hidden="true" />
                        </button>
                      )}
                    </div>

                    {renderFilterButton(true)}
                    {renderSortControl()}
                    {renderResetServantButton(true)}

                    <LandscapeMoreMenu
                      showViewToggle={
                        tab === 'servants' || tab === 'craftEssences' || tab === 'items'
                      }
                      viewMode={viewMode}
                      onToggleViewMode={handleToggleViewMode}
                      locPendingUpdateCount={locPendingUpdateCount}
                      locSyncing={locSyncing}
                      onOpenLocDrawer={() => setLocDrawerOpen(true)}
                      closeSignal={menuCloseSignal}
                    />
                  </div>

                  {/* Row 2 (Servants): Left horizontally scrollable Class Icons + Right segmented Rarity & NP Card */}
                  {tab === 'servants' && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {classIconBarItems.length > 0 && (
                        <div
                          ref={classStripRef}
                          className="fgaa-no-scrollbar flex min-w-[160px] flex-1 items-center gap-0.5 overflow-x-auto rounded-xl bg-bg-tertiary/55 p-0.5"
                        >
                          {renderClassIconButtons('mobileStrip')}
                        </div>
                      )}
                      <div className="flex shrink-0 flex-wrap items-center gap-1 text-[11px]">
                        {renderRarityAndCardSegmented('mobileLandscape')}
                      </div>
                    </div>
                  )}

                  {renderSecondaryFilterRow()}
                </div>
              ) : (
                <>
                  {/* 2. Android Portrait Sleek Underline Category Bar + Pinned Right Region Select */}
                  {android && (
                    <div className="flex h-11 shrink-0 items-center gap-1.5 border-b border-border/70 bg-bg-secondary/50 px-2">
                      <div className="fgaa-no-scrollbar flex h-full min-w-0 flex-1 items-stretch gap-0.5 overflow-x-auto">
                        {navItems
                          .filter((n) => n.id !== 'laplace')
                          .map(({ id, shortLabel }) => {
                            const selected = tab === id;
                            return (
                              <button
                                key={id}
                                type="button"
                                aria-pressed={selected}
                                onClick={() => {
                                  if (selected) {
                                    listScrollRef.current?.scrollTo({
                                      top: 0,
                                      behavior: 'smooth',
                                    });
                                  } else {
                                    handleSwitchTab(id);
                                  }
                                }}
                                className={`relative inline-flex h-full min-h-[40px] shrink-0 items-center justify-center whitespace-nowrap px-2.5 text-xs transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent ${
                                  selected
                                    ? 'font-bold text-accent'
                                    : 'font-medium text-text-secondary hover:text-text-primary'
                                }`}
                              >
                                <span>{shortLabel}</span>
                                {selected && (
                                  <span
                                    aria-hidden="true"
                                    className="absolute inset-x-2 bottom-0 h-[2.5px] rounded-full bg-accent"
                                  />
                                )}
                              </button>
                            );
                          })}
                      </div>
                      <span aria-hidden="true" className="h-4 w-px shrink-0 bg-border/80" />
                      <select
                        data-testid="fgaa-wiki-region-select"
                        aria-label={t('wiki.serverDataRegion', '数据区服')}
                        value={wikiRegion}
                        onChange={(e) => setWikiRegion(e.target.value as WikiDataRegion)}
                        className="h-10 shrink-0 rounded-lg bg-transparent px-2 text-xs font-bold uppercase text-accent transition hover:bg-bg-hover focus:bg-bg-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        {ALL_WIKI_DATA_REGIONS.map((reg) => (
                          <option key={reg} value={reg}>
                            {reg.toUpperCase()}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  {/* 3. Desktop & Android Portrait Search + Controls Toolbar */}
                  <div
                    className={`relative z-20 shrink-0 border-b border-border/70 ${
                      android
                        ? 'space-y-1.5 bg-bg-primary/95 px-2.5 py-1.5'
                        : 'space-y-2 bg-bg-secondary/35 px-4 py-2.5'
                    }`}
                  >
                    <div className={`flex flex-wrap items-center ${android ? 'gap-1' : 'gap-2'}`}>
                      <div className={`relative flex-1 ${android ? 'min-w-[96px]' : 'min-w-[180px]'}`}>
                        <Search
                          size={15}
                          aria-hidden="true"
                          className={`pointer-events-none absolute ${android ? 'left-2.5' : 'left-3'} top-1/2 -translate-y-1/2 text-text-muted`}
                        />
                        <input
                          id="fgaa-wiki-search-input"
                          type="text"
                          inputMode="search"
                          value={search}
                          onChange={(e) => handleSearchChange(e.target.value)}
                          placeholder={searchPlaceholder}
                          aria-label={searchPlaceholder}
                          className={`w-full rounded-xl border border-transparent bg-bg-tertiary/70 text-xs text-text-primary placeholder:text-text-muted transition focus:border-accent/55 focus:bg-bg-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                            android ? 'h-10 pl-8 pr-8' : 'h-9 pl-9 pr-9'
                          }`}
                        />
                        {search && (
                          <button
                            type="button"
                            aria-label={t('wiki.actions.clearSearch', '清空搜索')}
                            onClick={() => handleSearchChange('')}
                            className="absolute right-0.5 top-1/2 inline-flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-lg text-text-muted hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                          >
                            <X size={14} aria-hidden="true" />
                          </button>
                        )}
                      </div>

                      {renderFilterButton(android)}
                      {renderSortControl()}

                      {(tab === 'servants' || tab === 'craftEssences' || tab === 'items') && (
                        <button
                          type="button"
                          data-testid="wiki-view-toggle-btn"
                          aria-label={
                            viewMode === 'list'
                              ? t('wiki.view.switchToGrid', '切换网格视图')
                              : t('wiki.view.switchToList', '切换列表视图')
                          }
                          title={
                            viewMode === 'list'
                              ? t('wiki.view.switchToGrid', '切换网格视图')
                              : t('wiki.view.switchToList', '切换列表视图')
                          }
                          onClick={handleToggleViewMode}
                          className={`inline-flex ${android ? 'h-10 w-10' : 'h-9 px-2.5'} shrink-0 items-center justify-center rounded-xl border border-transparent bg-bg-tertiary/70 text-text-primary transition hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent`}
                        >
                          {viewMode === 'list' ? (
                            <Grid2x2 size={15} aria-hidden="true" />
                          ) : (
                            <List size={15} aria-hidden="true" />
                          )}
                        </button>
                      )}

                      <button
                        type="button"
                        data-testid="wiki-open-localization-drawer-btn"
                        aria-label={t('wikiLoc.toolbar.communityLoc')}
                        title={t('wikiLoc.toolbar.communityLoc')}
                        onClick={() => setLocDrawerOpen(true)}
                        className={`relative inline-flex ${android ? 'h-10 min-w-[40px] px-2' : 'h-9 px-2.5'} shrink-0 items-center justify-center gap-1 rounded-xl border text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                          locPendingUpdateCount > 0
                            ? 'border-accent/50 bg-accent/12 text-accent'
                            : 'border-transparent bg-bg-tertiary/70 text-text-primary hover:bg-bg-hover'
                        }`}
                      >
                        <Globe
                          size={14}
                          aria-hidden="true"
                          className={locSyncing ? 'animate-spin text-accent' : 'text-accent'}
                        />
                        {!android && (
                          <span className="hidden sm:inline">
                            {t('wikiLoc.toolbar.communityLoc')}
                          </span>
                        )}
                        {locPendingUpdateCount > 0 && (
                          <span
                            data-testid="wiki-loc-update-badge"
                            className="rounded-full bg-accent px-1.5 text-[10px] font-bold text-on-accent"
                          >
                            {locPendingUpdateCount}
                          </span>
                        )}
                      </button>

                      {/* Desktop non-scrolling Reset Filter button */}
                      {!android && renderResetServantButton(false)}
                    </div>

                    {/* Desktop Quick Filters: 3 cohesive soft trays (Class Strip + Rarity + NP Card) */}
                    {!android && tab === 'servants' && (
                      <div className="flex flex-wrap items-center gap-2">
                        {classIconBarItems.length > 0 && (
                          <div
                            ref={classStripRef}
                            className="fgaa-no-scrollbar flex min-w-0 flex-1 basis-[440px] items-center gap-0.5 overflow-x-auto rounded-xl bg-bg-tertiary/55 p-1"
                          >
                            {renderClassIconButtons('desktop')}
                          </div>
                        )}
                        <div className="flex shrink-0 flex-wrap items-center gap-1.5 text-[11px]">
                          {renderRarityAndCardSegmented('desktop')}
                        </div>
                      </div>
                    )}

                    {renderSecondaryFilterRow()}
                  </div>
                </>
              )}

              {/* Battle-Trait Filter Modal (Desktop Dialog / Mobile Bottom Sheet) */}
              <ServantTraitFilterModal
                open={filterOpen && tab === 'servants'}
                mobileVariant="sheet"
                appliedFilters={panelFilters}
                initialDraft={pendingFilterReturn?.draft ?? null}
                initialTraitSearch={pendingFilterReturn?.traitSearch}
                initialScrollTop={pendingFilterReturn?.scrollTop}
                allServants={wikiIndex?.servants ?? []}
                search={search}
                quickFilters={quickFilters}
                communityNames={communityServantEntries}
                onApply={handleApplyPanelFilters}
                onClose={handleCloseFilterModal}
                onOpenAdvanced={handleOpenAdvancedFromModal}
              />

              {/* Scrollable Wiki List / Grid (single vertical scroll container) */}
              <div
                ref={listScrollRef}
                onScroll={handleListScroll}
                className={`min-h-0 flex-1 overflow-y-auto ${
                  android && isMobileLandscape
                    ? 'px-2.5 py-2'
                    : android
                      ? 'px-2.5 py-2'
                      : 'px-4 py-3'
                }`}
              >
                {/* Android Portrait Scroll-Away Quick Filter Card: 2x8 full Class Grid (no horizontal scroll) + Rarity & NP Card */}
                {android && !isMobileLandscape && tab === 'servants' && (
                  <div
                    data-testid="wiki-mobile-quick-filter-card"
                    className="mb-2.5 rounded-2xl border border-border/65 bg-bg-secondary/85 p-2 shadow-[0_1px_2px_rgba(0,0,0,0.03)]"
                  >
                    {classIconBarItems.length > 0 && (
                      <div
                        data-testid="wiki-mobile-class-grid"
                        className="grid grid-cols-8 gap-1"
                      >
                        {renderClassIconButtons('mobileGrid')}
                      </div>
                    )}

                    <div
                      className={`${
                        classIconBarItems.length > 0
                          ? 'mt-1.5 border-t border-border/50 pt-1.5'
                          : ''
                      } flex items-center gap-1.5 text-[11px]`}
                    >
                      {renderRarityAndCardSegmented('mobilePortrait')}
                    </div>

                    {hasServantFilters && (
                      <div className="mt-1.5 flex items-center justify-between gap-2 border-t border-border/50 pt-1.5">
                        <span className="px-1 text-[11px] font-medium tabular-nums text-text-secondary">
                          {t('wiki.resultCount', {
                            defaultValue: '共 {{count}} 项',
                            count: filteredServants.length,
                          })}
                        </span>
                        {renderResetServantButton(true)}
                      </div>
                    )}
                  </div>
                )}
                {/* Applied Panel Condition Summary Bar (Servants) */}
                {tab === 'servants' && appliedPanelSummary.totalCount > 0 && (
                  <div
                    role="region"
                    aria-label={t('wiki.traitSummary.regionLabel', '已应用筛选条件')}
                    data-testid="wiki-servant-applied-filters"
                    className="mb-2 flex flex-wrap items-center gap-1.5 rounded-xl border border-border/80 bg-bg-secondary/70 px-2.5 py-1.5"
                  >
                    {appliedPanelSummary.chips.map((chip) => (
                      <button
                        key={chip.id}
                        type="button"
                        data-testid={`wiki-applied-chip-${chip.id}`}
                        aria-label={t('wiki.actions.removeFilter', {
                          defaultValue: '移除 {{label}}',
                          label: chip.label,
                        })}
                        onClick={() => handleRemovePanelChip(chip)}
                        className={`inline-flex ${android ? 'min-h-[40px]' : 'min-h-[28px]'} items-center gap-1 rounded-full border border-accent/35 bg-accent/10 px-2.5 py-0.5 text-[11px] font-medium text-accent transition-colors hover:bg-accent/18 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent`}
                      >
                        <span>{chip.label}</span>
                        <X size={12} aria-hidden="true" />
                      </button>
                    ))}

                    {appliedPanelSummary.otherTraitsGroup && (
                      <div
                        data-testid="wiki-applied-other-traits-group"
                        className={`inline-flex flex-wrap items-center gap-1 rounded-xl border px-2 py-0.5 ${
                          appliedPanelSummary.otherTraitsGroup.inverted
                            ? 'border-amber-500/35 bg-amber-500/10'
                            : 'border-border/80 bg-bg-primary/70'
                        }`}
                      >
                        <span
                          data-testid="wiki-applied-other-traits-mode"
                          className={`text-[11px] font-semibold ${
                            appliedPanelSummary.otherTraitsGroup.inverted
                              ? 'text-amber-700 dark:text-amber-300'
                              : 'text-text-secondary'
                          }`}
                        >
                          {appliedPanelSummary.otherTraitsGroup.modeLabel}
                        </span>
                        {appliedPanelSummary.otherTraitsGroup.items.map((chip) => (
                          <button
                            key={chip.id}
                            type="button"
                            data-testid={`wiki-applied-chip-${chip.id}`}
                            aria-label={t('wiki.actions.removeFilter', {
                              defaultValue: '移除 {{label}}',
                              label: chip.label,
                            })}
                            onClick={() => handleRemovePanelChip(chip)}
                            className={`inline-flex ${android ? 'min-h-[40px]' : 'min-h-[26px]'} items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                              appliedPanelSummary.otherTraitsGroup?.inverted
                                ? 'border-amber-500/40 bg-amber-500/15 text-amber-800 hover:bg-amber-500/25 dark:text-amber-200'
                                : 'border-accent/35 bg-accent/10 text-accent hover:bg-accent/18'
                            }`}
                          >
                            <span>{chip.label}</span>
                            <X size={12} aria-hidden="true" />
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* 1. Servants */}
                {tab === 'servants' &&
                  filteredServants.length > 0 &&
                  (viewMode === 'list' ? (
                    !android ? (
                      <ServantDesktopTable
                        servants={filteredServants.slice(0, visibleCount)}
                        displayLang={displayLang}
                        communityEntries={communityServantEntries}
                        sortKey={sortKey}
                        sortDesc={sortDesc}
                        onSortColumn={handleSortColumn}
                        onOpenServant={(id) => openDetailFromList('servant', id)}
                        onPrewarmDetail={prewarmWikiDetailViews}
                      />
                    ) : (
                      <div className="space-y-1.5">
                        {filteredServants.slice(0, visibleCount).map((s) => {
                          const hasKnownCard =
                            s.npCard === 1 || s.npCard === 2 || s.npCard === 3;
                          const npCm = cardMeta(s.npCard);
                          const npTypeText = npTypeLabel(s.npType);
                          const { displayName, showCommunityBadge } = resolveServantDisplayMeta(
                            s,
                            displayLang,
                            communityServantEntries,
                          );
                          return (
                            <button
                              key={s.id}
                              type="button"
                              data-wiki-item-key={`servant:${s.id}`}
                              data-testid={`wiki-servant-card-${s.id}`}
                              onPointerEnter={prewarmWikiDetailViews}
                              onClick={() => openDetailFromList('servant', s.id)}
                              className="flex w-full min-w-0 items-center gap-2.5 rounded-2xl border border-border/60 bg-bg-secondary/90 px-2.5 py-2 text-left shadow-[0_1px_2px_rgba(0,0,0,0.03)] transition hover:border-accent/45 hover:bg-bg-hover active:scale-[0.995] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                            >
                              <div className="relative h-12 w-12 shrink-0">
                                <FgoAssetImage
                                  src={s.icon}
                                  alt={displayName}
                                  className={`h-12 w-12 rounded-xl border-2 object-cover ${rarityFrameClass(s.rarity)}`}
                                  fallback={
                                    <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-border bg-bg-primary text-xs font-bold">
                                      {s.collectionNo}
                                    </div>
                                  }
                                />
                                {s.classIcon && (
                                  <FgoAssetImage
                                    src={s.classIcon}
                                    alt={classNameDisplay(s.className)}
                                    className="absolute -bottom-1 -right-1 h-5 w-5 rounded-full bg-bg-primary/95 p-0.5 shadow-xs"
                                  />
                                )}
                              </div>

                              <div className="min-w-0 flex-1">
                                <div className="flex min-w-0 items-center gap-1.5">
                                  <span className="truncate text-sm font-bold leading-tight text-text-primary">
                                    {displayName}
                                  </span>
                                  {showCommunityBadge && (
                                    <span
                                      data-testid={`wiki-servant-community-badge-${s.id}`}
                                      title={t('wikiLoc.toolbar.communityBadgeTitle')}
                                      className="shrink-0 rounded bg-accent/15 px-1 py-0.2 text-[10px] font-semibold text-accent"
                                    >
                                      {t('wikiLoc.toolbar.communityBadge')}
                                    </span>
                                  )}
                                  <span
                                    className={`shrink-0 text-[11px] font-bold ${rarityTextClass(s.rarity)}`}
                                  >
                                    {s.rarity}★
                                  </span>
                                </div>
                                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                                  {hasKnownCard ? (
                                    <span
                                      className={`rounded-md border px-1.5 py-0.2 text-[10px] font-bold ${npCm.bg} ${npCm.border} ${npCm.text}`}
                                    >
                                      {npCardShortLabel(s.npCard, displayLang)} · {npTypeText}
                                    </span>
                                  ) : (
                                    <span className="rounded-md bg-bg-tertiary/80 px-1.5 py-0.2 text-[10px] font-medium text-text-muted">
                                      {npTypeText}
                                    </span>
                                  )}
                                  <div className="flex items-center gap-0.5">
                                    {s.cards.map((c, idx) => {
                                      const cm = cardMeta(c);
                                      return (
                                        <span
                                          key={idx}
                                          className={`inline-flex h-4 w-4 items-center justify-center rounded-[4px] text-[9px] font-bold ${cm.bg} ${cm.text}`}
                                        >
                                          {cm.code}
                                        </span>
                                      );
                                    })}
                                  </div>
                                  <span className="truncate text-[10px] font-medium text-text-muted">
                                    {classNameDisplay(s.className)}
                                  </span>
                                </div>
                              </div>

                              <div className="shrink-0 text-right font-mono tabular-nums">
                                <div className="text-[10px] text-text-muted">
                                  No.{String(s.collectionNo).padStart(3, '0')}
                                </div>
                                <div className="text-[11px] font-semibold text-text-primary">
                                  {formatNumericStat(s.atkMax)}
                                </div>
                                <div className="text-[10px] text-text-secondary">
                                  {formatNumericStat(s.hpMax)}
                                </div>
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    )
                  ) : (
                    <div className="grid grid-cols-3 gap-2 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-7">
                      {filteredServants.slice(0, visibleCount).map((s) => {
                        const hasKnownCard = s.npCard === 1 || s.npCard === 2 || s.npCard === 3;
                        const npCm = cardMeta(s.npCard);
                        const { displayName, showCommunityBadge } = resolveServantDisplayMeta(
                          s,
                          displayLang,
                          communityServantEntries,
                        );
                        return (
                          <button
                            key={s.id}
                            type="button"
                            data-wiki-item-key={`servant:${s.id}`}
                            data-testid={`wiki-servant-grid-card-${s.id}`}
                            onPointerEnter={prewarmWikiDetailViews}
                            onClick={() => openDetailFromList('servant', s.id)}
                            className="group flex flex-col overflow-hidden rounded-2xl border border-border/70 bg-bg-secondary/95 p-2 text-left transition hover:border-accent/55 hover:bg-bg-hover/70 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                          >
                            <div className="relative aspect-square w-full overflow-hidden rounded-xl">
                              {s.icon && (
                                <FgoAssetImage
                                  src={s.icon}
                                  alt={displayName}
                                  className={`h-full w-full rounded-xl border-2 object-cover transition-transform duration-150 group-hover:scale-[1.03] ${rarityFrameClass(s.rarity)}`}
                                />
                              )}
                              <span
                                className={`absolute left-1 top-1 rounded-md bg-bg-primary/90 px-1.5 py-0.5 font-mono text-[9px] font-bold shadow-xs backdrop-blur-xs ${rarityTextClass(s.rarity)}`}
                              >
                                {s.rarity}★
                              </span>
                              {showCommunityBadge && (
                                <span
                                  data-testid={`wiki-servant-community-badge-${s.id}`}
                                  title={t('wikiLoc.toolbar.communityBadgeTitle')}
                                  className="absolute right-1 top-1 rounded-md bg-accent/90 px-1 py-0.5 text-[9px] font-bold text-on-accent shadow-xs"
                                >
                                  {t('wikiLoc.toolbar.communityBadge')}
                                </span>
                              )}
                              {s.classIcon && (
                                <FgoAssetImage
                                  src={s.classIcon}
                                  alt={classNameDisplay(s.className)}
                                  className="absolute bottom-1 right-1 h-5 w-5 rounded-full bg-bg-primary/95 p-0.5 shadow-xs"
                                />
                              )}
                            </div>
                            <div className="mt-1.5 flex items-center justify-between gap-1">
                              <span className="font-mono text-[9px] tabular-nums text-text-muted">
                                No.{String(s.collectionNo).padStart(3, '0')}
                              </span>
                              {hasKnownCard && (
                                <span
                                  className={`rounded px-1 text-[9px] font-bold ${npCm.bg} ${npCm.text}`}
                                >
                                  {npCardShortLabel(s.npCard, displayLang)}
                                </span>
                              )}
                            </div>
                            <span className="mt-0.5 line-clamp-2 w-full text-[11px] font-semibold leading-snug text-text-primary transition-colors group-hover:text-accent">
                              {displayName}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  ))}

                {/* 2. Craft Essences */}
                {tab === 'craftEssences' &&
                  filteredCes.length > 0 &&
                  (viewMode === 'list' ? (
                    <div className="grid gap-2 lg:grid-cols-2">
                      {filteredCes.slice(0, visibleCount).map((c) => {
                        const displayName = pickLocalizedEntityName(c, displayLang);
                        return (
                          <button
                            key={c.id}
                            type="button"
                            data-wiki-item-key={`craftEssence:${c.id}`}
                            onPointerEnter={prewarmWikiDetailViews}
                            onClick={() => openDetailFromList('craftEssence', c.id)}
                            className="group flex w-full min-w-0 items-center gap-3 rounded-2xl border border-border/70 bg-bg-secondary/95 px-3 py-2.5 text-left transition hover:border-accent/50 hover:bg-bg-hover/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                          >
                            {c.icon && (
                              <FgoAssetImage
                                src={c.icon}
                                alt={displayName}
                                className={`h-12 w-12 shrink-0 rounded-xl border-2 object-cover ${rarityFrameClass(c.rarity)}`}
                              />
                            )}
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <span className="truncate text-sm font-bold text-text-primary transition-colors group-hover:text-accent">
                                  {displayName}
                                </span>
                                <span
                                  className={`shrink-0 text-[11px] font-bold ${rarityTextClass(c.rarity)}`}
                                >
                                  {c.rarity}★
                                </span>
                              </div>
                              <p className="mt-0.5 line-clamp-1 text-[11px] text-text-secondary">
                                {c.skillBrief || ceCategoryLabel(c.category)}
                              </p>
                            </div>
                            <div className="shrink-0 text-right font-mono text-[10px] tabular-nums text-text-muted">
                              <div>No.{c.collectionNo}</div>
                              <div>COST {formatNumericStat(c.cost)}</div>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="grid grid-cols-3 gap-2 sm:grid-cols-5 md:grid-cols-6 lg:grid-cols-7">
                      {filteredCes.slice(0, visibleCount).map((c) => {
                        const displayName = pickLocalizedEntityName(c, displayLang);
                        return (
                          <button
                            key={c.id}
                            type="button"
                            data-wiki-item-key={`craftEssence:${c.id}`}
                            onPointerEnter={prewarmWikiDetailViews}
                            onClick={() => openDetailFromList('craftEssence', c.id)}
                            className="group flex flex-col items-center rounded-2xl border border-border/70 bg-bg-secondary/95 p-2 text-center transition hover:border-accent/55 hover:bg-bg-hover/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                          >
                            {c.icon && (
                              <FgoAssetImage
                                src={c.icon}
                                alt={displayName}
                                className={`aspect-square w-full rounded-xl border-2 object-cover ${rarityFrameClass(c.rarity)}`}
                              />
                            )}
                            <span className="mt-1.5 line-clamp-2 w-full text-[11px] font-semibold leading-snug text-text-primary group-hover:text-accent">
                              {displayName}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  ))}

                {/* 3. Items */}
                {tab === 'items' &&
                  filteredItems.length > 0 &&
                  (viewMode === 'list' ? (
                    <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
                      {filteredItems.slice(0, visibleCount).map((i) => {
                        const displayName = pickLocalizedEntityName(i, displayLang);
                        return (
                          <button
                            key={i.id}
                            type="button"
                            data-wiki-item-key={`item:${i.id}`}
                            onPointerEnter={prewarmWikiDetailViews}
                            onClick={() => openDetailFromList('item', i.id)}
                            className="group flex items-center gap-3 rounded-2xl border border-border/70 bg-bg-secondary/95 px-3 py-2 text-left transition hover:border-accent/50 hover:bg-bg-hover/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                          >
                            {i.icon && (
                              <FgoAssetImage
                                src={i.icon}
                                alt={displayName}
                                className={`h-11 w-11 shrink-0 rounded-xl border object-contain p-0.5 ${rarityFrameClass(i.rarity + 1)}`}
                              />
                            )}
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-sm font-semibold text-text-primary transition-colors group-hover:text-accent">
                                {displayName}
                              </div>
                              <div className="truncate text-[11px] text-text-muted">
                                {itemCategoryLabel(i.category)} · ID {i.id}
                              </div>
                            </div>
                            <ChevronRight
                              size={15}
                              aria-hidden="true"
                              className="shrink-0 text-text-muted transition-transform group-hover:translate-x-0.5"
                            />
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="grid grid-cols-4 gap-2 sm:grid-cols-6 md:grid-cols-8">
                      {filteredItems.slice(0, visibleCount).map((i) => {
                        const displayName = pickLocalizedEntityName(i, displayLang);
                        return (
                          <button
                            key={i.id}
                            type="button"
                            data-wiki-item-key={`item:${i.id}`}
                            onPointerEnter={prewarmWikiDetailViews}
                            onClick={() => openDetailFromList('item', i.id)}
                            className="group flex flex-col items-center rounded-2xl border border-border/70 bg-bg-secondary/95 p-2 text-center transition hover:border-accent/55 hover:bg-bg-hover/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                          >
                            {i.icon && (
                              <FgoAssetImage
                                src={i.icon}
                                alt={displayName}
                                className="h-11 w-11 object-contain"
                              />
                            )}
                            <span className="mt-1 line-clamp-2 w-full text-[10px] font-medium leading-tight text-text-primary group-hover:text-accent">
                              {displayName}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  ))}

                {/* 4. Mystic Codes */}
                {tab === 'mysticCodes' && filteredMcs.length > 0 && (
                  <div className="grid gap-2 sm:grid-cols-2">
                    {filteredMcs.slice(0, visibleCount).map((m) => {
                      const displayName = pickLocalizedEntityName(m, displayLang);
                      return (
                        <button
                          key={m.id}
                          type="button"
                          data-wiki-item-key={`mysticCode:${m.id}`}
                          onPointerEnter={prewarmWikiDetailViews}
                          onClick={() => openDetailFromList('mysticCode', m.id)}
                          className="group flex items-center gap-3 rounded-2xl border border-border/70 bg-bg-secondary/95 p-3 text-left transition hover:border-accent/50 hover:bg-bg-hover/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                        >
                          {(m.masterFaceFemale || m.icon) && (
                            <FgoAssetImage
                              src={m.masterFaceFemale}
                              fallbackSrc={m.icon}
                              alt={displayName}
                              className="h-14 w-14 shrink-0 rounded-xl border border-border/80 bg-bg-primary object-cover"
                            />
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-sm font-bold text-text-primary transition-colors group-hover:text-accent">
                              {displayName}
                            </div>
                            <div className="mt-1.5 flex flex-wrap gap-1">
                              {m.skillNames.map((sn, idx) => (
                                <span
                                  key={idx}
                                  className="rounded-md bg-bg-tertiary/75 px-1.5 py-0.5 text-[10px] text-text-secondary"
                                >
                                  {sn}
                                </span>
                              ))}
                            </div>
                          </div>
                          <ChevronRight
                            size={15}
                            aria-hidden="true"
                            className="shrink-0 text-text-muted transition-transform group-hover:translate-x-0.5"
                          />
                        </button>
                      );
                    })}
                  </div>
                )}

                {/* 5. Command Codes */}
                {tab === 'commandCodes' && filteredCcs.length > 0 && (
                  <div className="grid gap-2 lg:grid-cols-2">
                    {filteredCcs.slice(0, visibleCount).map((c) => {
                      const displayName = pickLocalizedEntityName(c, displayLang);
                      return (
                        <button
                          key={c.id}
                          type="button"
                          data-wiki-item-key={`commandCode:${c.id}`}
                          onPointerEnter={prewarmWikiDetailViews}
                          onClick={() => openDetailFromList('commandCode', c.id)}
                          className="group flex w-full min-w-0 items-center gap-3 rounded-2xl border border-border/70 bg-bg-secondary/95 px-3 py-2.5 text-left transition hover:border-accent/50 hover:bg-bg-hover/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                        >
                          {c.icon && (
                            <FgoAssetImage
                              src={c.icon}
                              alt={displayName}
                              className={`h-11 w-11 shrink-0 rounded-xl border-2 object-cover ${rarityFrameClass(c.rarity)}`}
                            />
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate text-sm font-bold text-text-primary transition-colors group-hover:text-accent">
                                {displayName}
                              </span>
                              <span
                                className={`shrink-0 text-[11px] font-bold ${rarityTextClass(c.rarity)}`}
                              >
                                {c.rarity}★
                              </span>
                            </div>
                            <p className="mt-0.5 line-clamp-1 text-[11px] text-text-secondary">
                              {c.skillBrief || `No.${c.collectionNo}`}
                            </p>
                          </div>
                          <div className="shrink-0 text-right font-mono text-[10px] tabular-nums text-text-muted">
                            No.{c.collectionNo}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}

                {/* Loading / Error+Retry / Contextual Zero-Match States */}
                {activeTotalCount === 0 &&
                  (activeSectionLoading ? (
                    <div
                      role="status"
                      data-testid="wiki-section-loading"
                      className="flex flex-col items-center justify-center gap-2 py-12 text-xs text-text-secondary"
                    >
                      <Loader2 className="h-5 w-5 animate-spin text-accent" aria-hidden="true" />
                      <span>
                        {t('wiki.state.loadingSection', {
                          defaultValue: '正在载入{{section}}索引…',
                          section: activeNavLabel,
                        })}
                      </span>
                    </div>
                  ) : activeSectionError && activeTabSection ? (
                    <div
                      role="alert"
                      data-testid="wiki-section-error"
                      className="mx-auto my-8 max-w-md rounded-2xl border border-error/30 bg-error/10 p-4 text-center"
                    >
                      <div className="mx-auto mb-2 flex h-10 w-10 items-center justify-center rounded-xl bg-error/15 text-error">
                        <AlertTriangle size={18} aria-hidden="true" />
                      </div>
                      <p className="text-xs font-semibold text-text-primary">
                        {t('wiki.state.loadFailed', '读取本地图鉴索引失败')}
                      </p>
                      <p className="mt-1 break-words text-[11px] text-text-secondary">
                        {t('wiki.state.loadFailedDetail', {
                          defaultValue: '读取本地图鉴索引失败：{{error}}',
                          error: activeSectionError,
                        })}
                      </p>
                      <button
                        type="button"
                        data-testid="wiki-retry-section-btn"
                        onClick={() => {
                          if (activeTabSection === 'core') {
                            void refreshIndex();
                          } else {
                            void ensureSection(activeTabSection);
                          }
                        }}
                        className="mt-3 inline-flex min-h-[40px] items-center gap-1.5 rounded-xl accent-action px-4 py-2 text-xs font-semibold hover:opacity-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        <RefreshCw size={14} aria-hidden="true" />
                        <span>{t('wiki.actions.retry', '重试')}</span>
                      </button>
                    </div>
                  ) : (
                    <div
                      data-testid="wiki-empty-state"
                      className="mx-auto my-8 max-w-md rounded-2xl border border-border/80 bg-bg-secondary/60 px-4 py-8 text-center"
                    >
                      <div className="mx-auto mb-2.5 flex h-10 w-10 items-center justify-center rounded-xl bg-bg-tertiary text-text-muted">
                        <Search size={18} aria-hidden="true" />
                      </div>
                      <p className="text-xs font-medium text-text-secondary">
                        {tab === 'servants'
                          ? t('wiki.state.emptyServants', '当前条件下没有匹配的从者')
                          : t('wiki.state.emptyWithQuery', '当前搜索或筛选条件下没有匹配的条目')}
                      </p>
                      {(search.trim().length > 0 ||
                        (tab === 'servants' && hasServantFilters) ||
                        (tab === 'craftEssences' && ceFilterCount > 0) ||
                        (tab === 'items' && itemCategory !== null)) && (
                        <div className="mt-3.5 flex flex-wrap items-center justify-center gap-2">
                          {search.trim().length > 0 && (
                            <button
                              type="button"
                              data-testid="wiki-empty-clear-search-btn"
                              onClick={() => handleSearchChange('')}
                              className={`inline-flex ${android ? 'min-h-[40px]' : 'min-h-[34px]'} items-center gap-1.5 rounded-xl border border-border bg-bg-primary px-3.5 py-1.5 text-xs font-medium text-text-primary transition hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent`}
                            >
                              <X size={13} aria-hidden="true" />
                              <span>{t('wiki.actions.clearSearch', '清空搜索')}</span>
                            </button>
                          )}
                          {tab === 'servants' && hasServantFilters && (
                            <button
                              type="button"
                              data-testid="wiki-empty-reset-filters-btn"
                              onClick={resetServantFilters}
                              className={`inline-flex ${android ? 'min-h-[40px]' : 'min-h-[34px]'} items-center gap-1.5 rounded-xl accent-action px-3.5 py-1.5 text-xs font-semibold hover:opacity-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent`}
                            >
                              <RotateCcw size={13} aria-hidden="true" />
                              <span>{t('wiki.actions.resetFilters', '重置筛选')}</span>
                            </button>
                          )}
                          {tab === 'craftEssences' && ceFilterCount > 0 && (
                            <button
                              type="button"
                              data-testid="wiki-empty-reset-filters-btn"
                              onClick={resetCeFilters}
                              className={`inline-flex ${android ? 'min-h-[40px]' : 'min-h-[34px]'} items-center gap-1.5 rounded-xl accent-action px-3.5 py-1.5 text-xs font-semibold hover:opacity-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent`}
                            >
                              <RotateCcw size={13} aria-hidden="true" />
                              <span>{t('wiki.actions.resetFilters', '重置筛选')}</span>
                            </button>
                          )}
                          {tab === 'items' && itemCategory !== null && (
                            <button
                              type="button"
                              data-testid="wiki-empty-reset-filters-btn"
                              onClick={resetItemFilters}
                              className={`inline-flex ${android ? 'min-h-[40px]' : 'min-h-[34px]'} items-center gap-1.5 rounded-xl accent-action px-3.5 py-1.5 text-xs font-semibold hover:opacity-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent`}
                            >
                              <RotateCcw size={13} aria-hidden="true" />
                              <span>{t('wiki.actions.resetFilters', '重置筛选')}</span>
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  ))}

                {visibleCount < activeTotalCount && (
                  <div ref={sentinelRef} className="py-4 text-center text-xs text-text-muted">
                    {t('wiki.loadMoreProgress', {
                      defaultValue: '已显示 {{shown}} / {{total}}，下滑继续加载…',
                      shown: visibleCount,
                      total: activeTotalCount,
                    })}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
      {locDrawerOpen && (
        <Suspense fallback={null}>
          <LazyWikiLocalizationDrawer
            open={locDrawerOpen}
            onClose={() => setLocDrawerOpen(false)}
          />
        </Suspense>
      )}
    </div>
  );
}
