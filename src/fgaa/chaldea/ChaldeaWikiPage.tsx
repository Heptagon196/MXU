import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowDownUp,
  ChevronRight,
  CloudDownload,
  Filter,
  FlaskConical,
  Globe,
  Grid2x2,
  Layers,
  List,
  Loader2,
  Package,
  RefreshCw,
  Search,
  Shirt,
  Sparkles,
  Swords,
  UserRound,
  X,
} from 'lucide-react';
import { ModalDialog } from '@/components/ui/Modal';
import { settingsSelectClass } from '@/components/settings/SettingsPrimitives';
import { FgoAssetImage } from '../FgoAssetImage';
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
  MOONCELL_ATTRIBUTE_OPTIONS,
  MOONCELL_GENDER_OPTIONS,
  MOONCELL_OTHER_TRAIT_OPTIONS,
  MOONCELL_PERSONALITY_OPTIONS,
  MOONCELL_POLICY_OPTIONS,
  battleTraitOptionLabel,
  cardMeta,
  ceCategoryLabel,
  classFilterShortLabel,
  classNameDisplay,
  formatBytes,
  itemCategoryLabel,
  matchesLocalizedEntityQuery,
  npTypeLabel,
  pickLocalizedEntityName,
  rarityFrameClass,
  rarityTextClass,
} from './wikiHelpers';
import { useShellNavigationStore, type ChaldeaSubRoute } from '../shellNavigationStore';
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
const LazyWikiLocalizationDrawer = lazy(loadWikiLocalizationDrawer);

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
type SortKey = 'no' | 'rarity' | 'atk' | 'hp';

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
  const ensureSection = useChaldeaDataStore((s) => s.ensureSection);
  const wikiRegion = useChaldeaDataStore((s) => s.wikiRegion);
  const setWikiRegion = useChaldeaDataStore((s) => s.setWikiRegion);
  const syncData = useChaldeaDataStore((s) => s.syncData);
  const cancelSync = useChaldeaDataStore((s) => s.cancelSync);
  const refreshIndex = useChaldeaDataStore((s) => s.refreshIndex);

  const locMergedIndex = useWikiLocalizationStore((s) => s.mergedIndex);
  const locPendingUpdateCount = useWikiLocalizationStore((s) => s.pendingUpdateCount);
  const locSyncing = useWikiLocalizationStore((s) => s.syncing);
  const loadLocConfig = useWikiLocalizationStore((s) => s.loadConfig);
  const loadLocMergedIndex = useWikiLocalizationStore((s) => s.loadMergedIndex);
  const [locDrawerOpen, setLocDrawerOpen] = useState(false);
  const prevChaldeaDataVersionRef = useRef<number | null>(null);

  // Auto-load compiled Wiki index as soon as background/boot sync marks data ready.
  useEffect(() => {
    if (status.ready && !wikiIndex) {
      void refreshIndex();
    }
  }, [status.ready, wikiIndex, refreshIndex]);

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
  const [laplaceSubTab, setLaplaceSubTab] = useState<'search' | 'sandbox'>('search');
  const addBattleEntry = useBattleStore((s) => s.add);
  const [search, setSearch] = useState('');
  const [viewMode, setViewMode] = useState<'list' | 'grid'>('list');
  const [filterOpen, setFilterOpen] = useState(false);

  // Servant quick filters (Class icon bar + Rarity/Card bar)
  const [svtRarity, setSvtRarity] = useState<number | null>(null);
  const [svtClassId, setSvtClassId] = useState<number | null>(null);
  const [svtNpCard, setSvtNpCard] = useState<number | null>(null);
  const [svtNpType, setSvtNpType] = useState<string | null>(null);
  const [sortKey, setSortKey] = useState<SortKey>('no');
  const [sortDesc, setSortDesc] = useState(true);

  // Mooncell Battle-Trait Filter Modal states (non-overlapping with quick bars)
  const [selGenders, setSelGenders] = useState<number[]>([]);
  const [selPolicies, setSelPolicies] = useState<number[]>([]);
  const [selPersonalities, setSelPersonalities] = useState<number[]>([]);
  const [selAttributes, setSelAttributes] = useState<number[]>([]);
  const [selOtherTraits, setSelOtherTraits] = useState<number[]>([]);
  const [traitMatchAll, setTraitMatchAll] = useState(false);
  const [traitInvert, setTraitInvert] = useState(false);

  // CE & Item filters
  const [ceRarity, setCeRarity] = useState<number | null>(null);
  const [ceCategory, setCeCategory] = useState<string | null>(null);
  const [itemCategory, setItemCategory] = useState<string | null>('material');

  // Navigation stack for rich cross-linked details (Servant -> Material -> Servant -> Bond CE...)
  const [detailStack, setDetailStack] = useState<WikiDetailTarget[]>([]);
  const activeDetail = detailStack.length > 0 ? detailStack[detailStack.length - 1] : null;
  const hasDetailOpen = activeDetail !== null;

  useLayoutEffect(() => {
    if (!hasDetailOpen && listScrollRef.current) {
      listScrollRef.current.scrollTop = savedListScrollTopRef.current;
    }
  }, [hasDetailOpen]);
  const [detailRightAction, setDetailRightAction] = useState<
    { label: string; onClick: () => void; disabled?: boolean } | undefined
  >(undefined);
  const [detailTitleOverride, setDetailTitleOverride] = useState<string | undefined>(undefined);

  useEffect(() => {
    setDetailRightAction(undefined);
    setDetailTitleOverride(undefined);
  }, [activeDetail]);

  // Progressive rendering count
  const [visibleCount, setVisibleCount] = useState(PAGE_STEP);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const savedListScrollTopRef = useRef(0);

  // Sync external drawer navigation (`chaldeaRoute`) into local tab
  useEffect(() => {
    setTab(chaldeaRoute);
    if (!useShellNavigationStore.getState().pendingWikiTarget) {
      setDetailStack([]);
    }
  }, [chaldeaRoute]);

  // Consume deep-link jumps from AI Assistant or other pages (e.g. Servant/CE/Item detail or search)
  useEffect(() => {
    if (!pendingWikiTarget) return;
    if (pendingWikiTarget.route) {
      setTab(pendingWikiTarget.route);
    }
    if (pendingWikiTarget.search !== undefined) {
      setSearch(pendingWikiTarget.search);
      setVisibleCount(PAGE_STEP);
    }
    if (pendingWikiTarget.detail) {
      prewarmWikiDetailViews();
      setDetailStack([pendingWikiTarget.detail]);
    } else if (pendingWikiTarget.route || pendingWikiTarget.search !== undefined) {
      setDetailStack([]);
    }
    clearPendingWikiTarget();
  }, [pendingWikiTarget, clearPendingWikiTarget]);

  const activeTabSection = wikiSectionForTab(tab);
  // Lazily fetch domain section chunks (craftEssences / items / misc) on demand when switching tabs.
  useEffect(() => {
    if (!activeTabSection) return;
    if (!status.ready && !wikiIndex) return;
    if (loadedSections[activeTabSection]) return;
    void ensureSection(activeTabSection);
  }, [activeTabSection, status.ready, wikiIndex, loadedSections, ensureSection]);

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
    if (needed && !loadedSections[needed]) {
      void ensureSection(needed);
    }
  }, [activeDetail, status.ready, wikiIndex, loadedSections, ensureSection]);

  const handleSwitchTab = (next: WikiTab) => {
    setTab(next);
    setSearch('');
    setFilterOpen(false);
    setDetailStack([]);
    setVisibleCount(PAGE_STEP);
    setChaldeaRoute(next);
  };

  const openDetail = useCallback((target: WikiDetailTarget) => {
    setDetailStack((prev) => [...prev, target]);
  }, []);

  const popDetail = useCallback(() => {
    setDetailStack((prev) => prev.slice(0, -1));
  }, []);

  // Resolve active detail title for Mobile TopBar
  const activeDetailTitle = useMemo(() => {
    if (!activeDetail || !wikiIndex) return '';
    switch (activeDetail.kind) {
      case 'servant': {
        const s = wikiIndex.servants.find((x) => x.id === activeDetail.id);
        return (s && pickLocalizedEntityName(s, displayLang)) || t('wiki.detailTitle.servant', '从者详情');
      }
      case 'craftEssence': {
        const c = wikiIndex.craftEssences.find((x) => x.id === activeDetail.id);
        return (c && pickLocalizedEntityName(c, displayLang)) || t('wiki.detailTitle.craftEssence', '礼装详情');
      }
      case 'item': {
        const i = wikiIndex.items.find((x) => x.id === activeDetail.id);
        return (i && pickLocalizedEntityName(i, displayLang)) || t('wiki.detailTitle.item', '素材详情');
      }
      case 'mysticCode': {
        const m = wikiIndex.mysticCodes.find((x) => x.id === activeDetail.id);
        return (m && pickLocalizedEntityName(m, displayLang)) || t('wiki.detailTitle.mysticCode', '魔术礼装');
      }
      case 'commandCode': {
        const c = wikiIndex.commandCodes.find((x) => x.id === activeDetail.id);
        return (c && pickLocalizedEntityName(c, displayLang)) || t('wiki.detailTitle.commandCode', '指令纹章');
      }
      case 'traitFilter':
        return activeDetail.title
          ? t('wiki.detailTitle.traitWithTitle', {
              defaultValue: '特性 · {{title}}',
              title: activeDetail.title,
            })
          : t('wiki.detailTitle.traitFilter', '特性筛选');
    }
  }, [activeDetail, wikiIndex, displayLang, t]);

  // Register mobile sub-header for Android hardware Back & TopBar back button (+ right-side AI translate action)
  useEffect(() => {
    const headerId = 'chaldea-wiki-detail';
    if (android && active && activeDetail) {
      pushMobileSubHeader({
        id: headerId,
        depth: 10,
        title: detailTitleOverride || activeDetailTitle || t('wiki.detailTitle.fallback', '图鉴详情'),
        onBack: popDetail,
        rightAction: detailRightAction,
      });
      return () => removeMobileSubHeader(headerId);
    }
    removeMobileSubHeader(headerId);
    return undefined;
  }, [android, active, activeDetail, activeDetailTitle, detailTitleOverride, detailRightAction, popDetail, pushMobileSubHeader, removeMobileSubHeader, t]);

  // Reset pagination when filters/search/tab change
  useEffect(() => {
    setVisibleCount(PAGE_STEP);
  }, [
    tab,
    search,
    svtRarity,
    svtClassId,
    svtNpCard,
    svtNpType,
    selGenders,
    selPolicies,
    selPersonalities,
    selAttributes,
    selOtherTraits,
    traitMatchAll,
    traitInvert,
    sortKey,
    sortDesc,
    ceRarity,
    ceCategory,
    itemCategory,
  ]);

  // Resolve official class icons from playable servants for the dedicated Class Icon Bar
  const classIconBarItems = useMemo(() => {
    if (!wikiIndex) return [];
    const iconByClass = new Map<number, string>();
    for (const s of wikiIndex.servants) {
      if (s.collectionNo <= 0 || !s.classIcon) continue;
      // Prefer gold (4★/5★) icon when available so the class bar looks uniform & crisp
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
    const q = search.trim().toLowerCase();
    const activeClassEntry =
      svtClassId !== null
        ? MAIN_CLASS_FILTER_ORDER.find((c) => c.id === svtClassId)
        : undefined;
    const activeClassIds = activeClassEntry
      ? activeClassEntry.matchIds ?? [activeClassEntry.id]
      : svtClassId !== null
        ? [svtClassId]
        : null;

    const list = wikiIndex.servants.filter((s) => {
      // Hide unnumbered transformation/special forms (collectionNo === 0) and enemy-only records
      if (s.collectionNo <= 0 || s.svtType === 'enemyCollectionDetail') return false;
      if (svtRarity !== null && s.rarity !== svtRarity) return false;
      if (activeClassIds !== null && !activeClassIds.includes(s.classId)) return false;
      if (svtNpCard !== null && s.npCard !== svtNpCard) return false;
      if (svtNpType !== null && s.npType !== svtNpType) return false;

      const tIds = s.traitIds ?? [];
      const hasTrait = (tid: number): boolean => {
        if (tid === -2008) return !tIds.includes(2008); // EA不特攻
        if (tid === -303) {
          // 善/恶 其他（非善/中庸/恶，如狂、夏、花嫁等）
          return !tIds.includes(303) && !tIds.includes(304) && !tIds.includes(305);
        }
        return tIds.includes(tid);
      };

      if (selGenders.length > 0) {
        const gOk = selGenders.some((tid) => {
          if (tIds.length > 0) return hasTrait(tid);
          return (
            (tid === 1 && s.gender === 'male') ||
            (tid === 2 && s.gender === 'female') ||
            (tid === 3 && s.gender === 'unknown')
          );
        });
        if (!gOk) return false;
      }

      if (selPolicies.length > 0 && !selPolicies.some(hasTrait)) return false;
      if (selPersonalities.length > 0 && !selPersonalities.some(hasTrait)) return false;

      if (selAttributes.length > 0) {
        const aOk = selAttributes.some((tid) => {
          if (tIds.length > 0) return hasTrait(tid);
          return (
            (tid === 200 && s.attribute === 'sky') ||
            (tid === 201 && s.attribute === 'earth') ||
            (tid === 202 && s.attribute === 'human') ||
            (tid === 203 && s.attribute === 'star') ||
            (tid === 204 && s.attribute === 'beast')
          );
        });
        if (!aOk) return false;
      }

      if (selOtherTraits.length > 0) {
        const matched = traitMatchAll
          ? selOtherTraits.every(hasTrait)
          : selOtherTraits.some(hasTrait);
        if (traitInvert ? matched : !matched) return false;
      }

      if (!q) return true;
      const commName = locMergedIndex.servants[String(s.id)]?.nameCn?.toLowerCase() ?? '';
      return (
        matchesLocalizedEntityQuery(s, q) ||
        (commName.length > 0 && commName.includes(q)) ||
        String(s.collectionNo).includes(q) ||
        String(s.id).includes(q)
      );
    });
    const dir = sortDesc ? -1 : 1;
    return [...list].sort((a, b) => {
      let cmp = 0;
      if (sortKey === 'no') cmp = a.collectionNo - b.collectionNo;
      else if (sortKey === 'rarity') cmp = a.rarity - b.rarity || a.collectionNo - b.collectionNo;
      else if (sortKey === 'atk') cmp = a.atkMax - b.atkMax;
      else if (sortKey === 'hp') cmp = a.hpMax - b.hpMax;
      return cmp * dir;
    });
  }, [
    wikiIndex,
    search,
    svtRarity,
    svtClassId,
    svtNpCard,
    svtNpType,
    selGenders,
    selPolicies,
    selPersonalities,
    selAttributes,
    selOtherTraits,
    traitMatchAll,
    traitInvert,
    sortKey,
    sortDesc,
    locMergedIndex,
  ]);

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
      return (
        matchesLocalizedEntityQuery(i, q) ||
        String(i.id).includes(q)
      );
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
    return [...list].sort((a, b) => (sortDesc ? b.collectionNo - a.collectionNo : a.collectionNo - b.collectionNo));
  }, [wikiIndex, search, sortDesc]);

  // Record startup mark as soon as first visible Wiki rows paint, and quietly prewarm the
  // slim WikiDetailViews chunk during idle so touch users (Android, no hover) get zero JS parse
  // stutter on their very first Servant tap.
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

  const toggleIdInList = (list: number[], id: number): number[] =>
    list.includes(id) ? list.filter((x) => x !== id) : [...list, id];

  const clearBattleTraitFilters = () => {
    setSelGenders([]);
    setSelPolicies([]);
    setSelPersonalities([]);
    setSelAttributes([]);
    setSelOtherTraits([]);
    setTraitMatchAll(false);
    setTraitInvert(false);
    setSvtNpType(null);
  };

  // Badge count on the search-bar Filter button reflects ONLY modal filters (battle traits / NP type)
  const battleTraitFilterCount =
    selGenders.length +
    selPolicies.length +
    selPersonalities.length +
    selAttributes.length +
    selOtherTraits.length +
    (svtNpType !== null ? 1 : 0);

  const activeFilterCount =
    tab === 'servants'
      ? battleTraitFilterCount
      : tab === 'craftEssences'
        ? [ceRarity, ceCategory].filter((x) => x !== null).length
        : tab === 'items' && itemCategory !== null
          ? 1
          : 0;

  const hasAnyQuickSvtFilter = svtRarity !== null || svtClassId !== null || svtNpCard !== null;

  const clearFilters = () => {
    setSvtRarity(null);
    setSvtClassId(null);
    setSvtNpCard(null);
    clearBattleTraitFilters();
    setCeRarity(null);
    setCeCategory(null);
    setItemCategory(null);
  };

  const navItems: { id: WikiTab; label: string; shortLabel: string; icon: typeof UserRound }[] = [
    { id: 'servants', label: t('wiki.nav.servants', '从者图鉴'), shortLabel: t('wiki.nav.servantsShort', '从者'), icon: UserRound },
    { id: 'craftEssences', label: t('wiki.nav.craftEssences', '概念礼装'), shortLabel: t('wiki.nav.craftEssencesShort', '礼装'), icon: Layers },
    { id: 'items', label: t('wiki.nav.items', '素材道具'), shortLabel: t('wiki.nav.itemsShort', '素材'), icon: Package },
    { id: 'mysticCodes', label: t('wiki.nav.mysticCodes', '魔术礼装'), shortLabel: t('wiki.nav.mysticCodesShort', '御主礼装'), icon: Shirt },
    { id: 'commandCodes', label: t('wiki.nav.commandCodes', '指令纹章'), shortLabel: t('wiki.nav.commandCodesShort', '纹章'), icon: Sparkles },
    { id: 'laplace', label: t('wiki.nav.laplace', '战斗模拟'), shortLabel: t('wiki.nav.laplaceShort', '模拟'), icon: FlaskConical },
  ];

  // Offline / background-downloading / skipped state
  if (!wikiIndex && tab !== 'laplace') {
    const isSyncing = status.phase === 'downloading' || status.phase === 'compiling';
    const isLoadingIndex = status.ready;
    const pct = Math.max(2, Math.min(100, Math.round((status.progress || 0) * 100)));
    return (
      <div className="flex h-full flex-col items-center justify-center bg-bg-primary p-6 text-center">
        <div className="w-full max-w-sm space-y-4 rounded-2xl border border-border bg-bg-secondary p-6 shadow-xs">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-accent/12 text-accent">
            {isLoadingIndex ? (
              <RefreshCw size={24} className="animate-spin" />
            ) : (
              <CloudDownload size={24} />
            )}
          </div>
          <div className="space-y-1">
            <h2 className="text-base font-bold text-text-primary">
              {isLoadingIndex
                ? t('wiki.offline.loadingIndex', '正在载入本地图鉴索引…')
                : isSyncing
                  ? t('wiki.offline.downloading', '正在下载 FGO 图鉴数据…')
                  : t('wiki.offline.notDownloaded', '尚未下载 FGO 图鉴数据')}
            </h2>
            <p className="text-xs text-text-secondary">
              {t('wiki.offline.description', '下载一次（约 5 MB）即可离线毫秒级浏览全部从者、礼装、素材与御主礼装。')}
            </p>
          </div>
          {isSyncing && (
            <div className="space-y-1.5">
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-border">
                <div className="h-full rounded-full bg-accent transition-all" style={{ width: `${pct}%` }} />
              </div>
              <p className="text-[11px] text-text-secondary">
                {status.detail} ({pct}%)
              </p>
            </div>
          )}
          {!isSyncing && !isLoadingIndex && status.error && (
            <p className="text-xs text-error">{status.error}</p>
          )}
          {!isLoadingIndex && (
            <div className="flex flex-wrap justify-center gap-2">
              {isSyncing ? (
                <button
                  type="button"
                  onClick={() => void cancelSync()}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-border bg-bg-primary px-4 py-2 text-xs font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary"
                >
                  <X size={14} />
                  <span>{t('wiki.offline.cancelDownload', '取消下载')}</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void syncData({ force: false, mirrorCn: status.mirrorCn })}
                  className="inline-flex items-center gap-1.5 rounded-xl accent-action px-4 py-2 text-xs font-semibold hover:opacity-95"
                >
                  <CloudDownload size={14} />
                  <span>{t('wiki.offline.downloadNow', '立即下载图鉴数据')}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => void syncData({ force: false, mirrorCn: !status.mirrorCn })}
                className="inline-flex items-center gap-1.5 rounded-xl border border-border bg-bg-primary px-3 py-2 text-xs text-text-primary hover:bg-bg-hover"
              >
                <Globe size={13} className="text-accent" />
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

  const handleTraitJump = useCallback(
    (link: { expr: TraitExprNode; title: string }) => {
      openDetail({
        kind: 'traitFilter',
        expr: link.expr,
        title: link.title,
      });
    },
    [openDetail],
  );

  // Render the full detail stack mounted so returning from Material / CE / Servant preserves exact tab & scroll position
  const renderDetailEntry = (entry: WikiDetailTarget, isTop: boolean) => {
    const common = {
      onOpenDetail: openDetail,
      onBack: popDetail,
      showDesktopBack: !android,
      isActive: isTop,
      onHeaderActionChange: setDetailRightAction,
      onHeaderTitleChange: setDetailTitleOverride,
    };
    if (entry.kind === 'traitFilter') {
      return (
        <Suspense fallback={<WikiLazyFallback />}>
          <LazyWikiTraitFilterView
            initialExpr={entry.expr}
            initialTitle={entry.title}
            onOpenServant={(id) => openDetail({ kind: 'servant', id })}
            onBack={popDetail}
            showDesktopBack={!android}
            onHeaderTitleChange={isTop ? setDetailTitleOverride : undefined}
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
        <LazyWikiTraitJumpProvider onJump={handleTraitJump}>
          {detailNode}
        </LazyWikiTraitJumpProvider>
      </Suspense>
    );
  };

  return (
    <div
      data-allow-text-select="true"
      data-wiki-platform={android ? 'mobile' : 'desktop'}
      className="flex h-full w-full select-text overflow-hidden bg-bg-primary text-text-primary"
    >
      {/* Desktop Left Category Rail (Chaldea-style fast switching) */}
      {!android && (
        <aside className="flex w-52 shrink-0 flex-col border-r border-border bg-bg-secondary/60 p-3">
          <div className="px-2 pb-2 pt-1 text-[11px] font-bold uppercase tracking-wider text-text-muted">
            {t('wiki.brandTitle', 'FGO 图鉴 Wiki')}
          </div>
          {/* Game Server / Data Region switcher (display language follows global Settings) */}
          <div className="mb-3 rounded-xl border border-border/80 bg-bg-primary/70 p-2">
            <div className="mb-1 flex items-center justify-between text-[10px] font-semibold text-text-muted">
              <span>{t('wiki.serverDataRegion', '数据区服')}</span>
              <span className="font-mono uppercase text-accent">{wikiRegion}</span>
            </div>
            <div className="grid grid-cols-5 gap-1" role="group" aria-label={t('wiki.serverDataRegion', '数据区服')}>
              {ALL_WIKI_DATA_REGIONS.map((reg) => {
                const selected = wikiRegion === reg;
                return (
                  <button
                    key={reg}
                    type="button"
                    data-testid={`fgaa-wiki-region-btn-${reg}`}
                    onClick={() => setWikiRegion(reg)}
                    className={`rounded-md py-1 text-[10px] font-bold uppercase transition ${
                      selected
                        ? 'accent-action shadow-xs'
                        : 'bg-bg-secondary text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                    }`}
                  >
                    {reg}
                  </button>
                );
              })}
            </div>
          </div>
          <nav className="space-y-1">
            {navItems.map(({ id, label, icon: Icon }) => {
              const selected = tab === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => handleSwitchTab(id)}
                  className={`flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-xs font-medium transition ${
                    selected
                      ? 'accent-action shadow-xs'
                      : 'text-text-primary hover:bg-bg-hover'
                  }`}
                >
                  <Icon size={15} className="shrink-0" />
                  <span className="truncate">{label}</span>
                </button>
              );
            })}
          </nav>
          {wikiIndex && (
            <div className="mt-auto space-y-1 rounded-xl border border-border/80 bg-bg-primary/70 p-2.5 text-[10px] text-text-muted">
              <div className="flex items-center justify-between">
                <span>{t('wiki.localFastIndex', '本地索引')}</span>
                <button
                  type="button"
                  aria-label={t('wiki.checkDataUpdate', '检查图鉴数据更新')}
                  title={t('wiki.checkDataUpdate', '检查图鉴数据更新')}
                  onClick={() => void syncData({ force: false, background: true })}
                  className="text-accent hover:underline"
                >
                  <RefreshCw size={11} />
                </button>
              </div>
              <div className="font-mono">
                {t('wiki.indexStats', {
                  defaultValue: '从者 {{servants}} · 礼装 {{ces}}',
                  servants: status.servantCount || wikiIndex.servants.length,
                  ces: status.ceCount || wikiIndex.craftEssences.length,
                })}
              </div>
              {status.cacheSizeBytes > 0 && (
                <div className="font-mono">
                  {t('wiki.cacheSize', {
                    defaultValue: '缓存 {{size}}',
                    size: formatBytes(status.cacheSizeBytes),
                  })}
                </div>
              )}
            </div>
          )}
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
              {renderDetailEntry(entry, isTop)}
            </div>
          );
        })}

        <div className={hasDetailOpen ? 'hidden' : 'flex min-h-0 flex-1 flex-col overflow-hidden'}>
        {tab === 'laplace' ? (
          /* Native Headless Laplace Sandbox + Online Team Search Center (zero Flutter iframe!) */
          <div className="flex h-full min-h-0 flex-col overflow-hidden" data-testid="wiki-laplace-center">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-bg-secondary px-4 py-2 text-xs">
              <div className="flex items-center gap-1.5" role="tablist">
                <button
                  type="button"
                  role="tab"
                  data-testid="wiki-laplace-tab-search"
                  aria-selected={laplaceSubTab === 'search'}
                  onClick={() => setLaplaceSubTab('search')}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-semibold ${
                    laplaceSubTab === 'search'
                      ? 'accent-action'
                      : 'border border-border bg-bg-primary text-text-secondary hover:text-text-primary'
                  }`}
                >
                  <Search size={13} />
                  <span>{t('laplace.wiki.tabSearch')}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  data-testid="wiki-laplace-tab-sandbox"
                  aria-selected={laplaceSubTab === 'sandbox'}
                  onClick={() => setLaplaceSubTab('sandbox')}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-semibold ${
                    laplaceSubTab === 'sandbox'
                      ? 'accent-action'
                      : 'border border-border bg-bg-primary text-text-secondary hover:text-text-primary'
                  }`}
                >
                  <FlaskConical size={13} />
                  <span>{t('laplace.wiki.tabSandbox')}</span>
                </button>
              </div>
              <button
                type="button"
                onClick={() => setPage('battle')}
                className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-bg-primary px-3 py-1.5 font-medium text-text-primary hover:bg-bg-hover"
              >
                <Swords size={13} />
                <span>{t('wiki.laplace.openBattlePage', '前往战斗配置与模拟')}</span>
              </button>
            </div>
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
                    onSaveExtendedDraft={(draft) => {
                      addBattleEntry(draft);
                      setPage('battle');
                    }}
                  />
                )}
              </Suspense>
            </div>
          </div>
        ) : (
          <>
            {/* Mobile Horizontal Category Pill Strip + Data Server Region Selector */}
            {android && (
              <div className="fgaa-no-scrollbar flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border bg-bg-secondary/70 px-2.5 py-1.5">
                {navItems
                  .filter((n) => n.id !== 'laplace')
                  .map(({ id, shortLabel, icon: Icon }) => {
                    const selected = tab === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        onClick={() => handleSwitchTab(id)}
                        className={`inline-flex shrink-0 items-center gap-1 rounded-full px-3 py-1 text-xs font-semibold transition ${
                          selected
                            ? 'accent-action shadow-xs'
                            : 'bg-bg-primary/80 text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                        }`}
                      >
                        <Icon size={13} />
                        <span>{shortLabel}</span>
                      </button>
                    );
                  })}
                <select
                  data-testid="fgaa-wiki-region-select"
                  aria-label={t('wiki.serverDataRegion', '数据区服')}
                  value={wikiRegion}
                  onChange={(e) => setWikiRegion(e.target.value as WikiDataRegion)}
                  className={`${settingsSelectClass} ml-auto min-h-0 shrink-0 rounded-full px-2 py-1 text-[11px] font-bold uppercase text-accent`}
                >
                  {ALL_WIKI_DATA_REGIONS.map((reg) => (
                    <option key={reg} value={reg}>
                      {reg.toUpperCase()}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {/* Mooncell + Chaldea Search & Controls Toolbar */}
            <div className="shrink-0 space-y-2 border-b border-border bg-bg-secondary/40 px-3 py-2">
              <div className="flex items-center gap-2">
                <div className="relative flex-1">
                  <Search
                    size={15}
                    className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-text-muted"
                  />
                  <input
                    id="fgaa-wiki-search-input"
                    type="text"
                    inputMode="search"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder={
                      tab === 'servants'
                        ? t('wiki.search.servants', '搜索从者 / 昵称 / 编号…')
                        : tab === 'craftEssences'
                          ? t('wiki.search.craftEssences', '搜索礼装 / 效果 / 编号…')
                          : tab === 'items'
                            ? t('wiki.search.items', '搜索素材名称 / ID…')
                            : t('wiki.search.generic', '搜索名称…')
                    }
                    className="w-full rounded-xl border border-border bg-bg-primary py-2 pl-9 pr-8 text-xs text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  />
                  {search && (
                    <button
                      type="button"
                      aria-label={t('wiki.actions.clearSearch', '清空搜索')}
                      onClick={() => setSearch('')}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-text-muted hover:text-text-primary"
                    >
                      <X size={14} />
                    </button>
                  )}
                </div>

                {(tab === 'servants' || tab === 'craftEssences') && (
                  <button
                    type="button"
                    onClick={() => setFilterOpen((v) => !v)}
                    className={`relative inline-flex h-9 items-center gap-1 rounded-xl border px-2.5 text-xs font-medium transition ${
                      filterOpen || activeFilterCount > 0
                        ? 'border-accent bg-accent/12 text-accent'
                        : 'border-border bg-bg-primary text-text-primary hover:bg-bg-hover'
                    }`}
                  >
                    <Filter size={14} />
                    <span className="hidden sm:inline">{t('wiki.actions.filter', '筛选')}</span>
                    {activeFilterCount > 0 && (
                      <span className="rounded-full bg-accent px-1.5 text-[10px] font-bold text-on-accent">
                        {activeFilterCount}
                      </span>
                    )}
                  </button>
                )}

                {(tab === 'servants' || tab === 'craftEssences' || tab === 'commandCodes') && (
                  <button
                    type="button"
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
                    onClick={() => setSortDesc((v) => !v)}
                    className="inline-flex h-9 items-center gap-1 rounded-xl border border-border bg-bg-primary px-2.5 text-xs text-text-primary hover:bg-bg-hover"
                  >
                    <ArrowDownUp size={14} />
                  </button>
                )}

                {(tab === 'servants' || tab === 'craftEssences' || tab === 'items') && (
                  <button
                    type="button"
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
                    onClick={() => setViewMode((m) => (m === 'list' ? 'grid' : 'list'))}
                    className="inline-flex h-9 items-center justify-center rounded-xl border border-border bg-bg-primary px-2.5 text-text-primary hover:bg-bg-hover"
                  >
                    {viewMode === 'list' ? <Grid2x2 size={15} /> : <List size={15} />}
                  </button>
                )}

                <button
                  type="button"
                  data-testid="wiki-open-localization-drawer-btn"
                  onClick={() => setLocDrawerOpen(true)}
                  className={`relative inline-flex h-9 shrink-0 items-center gap-1 rounded-xl border px-2.5 text-xs font-medium transition ${
                    locPendingUpdateCount > 0
                      ? 'border-accent bg-accent/12 text-accent'
                      : 'border-border bg-bg-primary text-text-primary hover:bg-bg-hover'
                  }`}
                >
                  <Globe size={14} className={locSyncing ? 'animate-spin text-accent' : 'text-accent'} />
                  <span className="hidden sm:inline">{t('wikiLoc.toolbar.communityLoc')}</span>
                  {locPendingUpdateCount > 0 && (
                    <span
                      data-testid="wiki-loc-update-badge"
                      className="rounded-full bg-accent px-1.5 text-[10px] font-bold text-on-accent"
                    >
                      {locPendingUpdateCount}
                    </span>
                  )}
                </button>
              </div>

              {/* Row 1: Dedicated Official Class Icon Filter Strip for Servants */}
              {tab === 'servants' && classIconBarItems.length > 0 && (
                <div className="fgaa-no-scrollbar flex items-center gap-1.5 overflow-x-auto py-1">
                  <button
                    type="button"
                    onClick={() => setSvtClassId(null)}
                    className={`shrink-0 rounded-xl border px-2.5 py-1.5 text-[11px] font-semibold transition ${
                      svtClassId === null
                        ? 'border-accent accent-action shadow-xs'
                        : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover'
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
                        title={`${classFilterShortLabel(cls)} · ${cls.name}`}
                        aria-label={cls.name}
                        onClick={() => setSvtClassId(selected ? null : cls.id)}
                        className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border p-1.5 transition ${
                          selected
                            ? 'border-accent bg-accent/18 ring-1 ring-accent/50 shadow-xs'
                            : 'border-border/80 bg-bg-primary/90 hover:border-accent/40 hover:bg-bg-hover'
                        }`}
                      >
                        <FgoAssetImage
                          src={cls.icon!}
                          alt={cls.name}
                          className="h-6 w-6 object-contain"
                        />
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Row 2: Quick Rarity + NP Card Filter Strip (no total count, 5★~1★ & cards only) */}
              {tab === 'servants' && (
                <div className="fgaa-no-scrollbar flex items-center gap-1.5 overflow-x-auto py-0.5 text-[11px]">
                  {[5, 4, 3, 2, 1].map((r) => (
                    <button
                      key={r}
                      type="button"
                      onClick={() => setSvtRarity(svtRarity === r ? null : r)}
                      className={`shrink-0 rounded-full border px-2 py-0.5 font-semibold transition ${
                        svtRarity === r
                          ? 'border-amber-500 bg-amber-500/20 text-amber-600 dark:text-amber-300'
                          : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover'
                      }`}
                    >
                      {r}★
                    </button>
                  ))}
                  <span className="shrink-0 text-border">|</span>
                  {[
                    { id: 2, label: t('wiki.npCard.buster', '红宝具'), cls: 'border-red-500 bg-red-500/15 text-red-600 dark:text-red-400' },
                    { id: 1, label: t('wiki.npCard.arts', '蓝宝具'), cls: 'border-blue-500 bg-blue-500/15 text-blue-600 dark:text-blue-400' },
                    { id: 3, label: t('wiki.npCard.quick', '绿宝具'), cls: 'border-emerald-500 bg-emerald-500/15 text-emerald-600 dark:text-emerald-400' },
                  ].map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => setSvtNpCard(svtNpCard === c.id ? null : c.id)}
                      className={`shrink-0 rounded-full border px-2 py-0.5 font-medium transition ${
                        svtNpCard === c.id ? c.cls : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover'
                      }`}
                    >
                      {c.label}
                    </button>
                  ))}
                  {(hasAnyQuickSvtFilter || battleTraitFilterCount > 0) && (
                    <button
                      type="button"
                      onClick={clearFilters}
                      className="shrink-0 rounded-full bg-error/10 px-2 py-0.5 text-error hover:bg-error/20"
                    >
                      {t('wiki.actions.reset', '重置')}
                    </button>
                  )}
                </div>
              )}

              {/* Mooncell Battle-Trait Filter Modal for Servants (Zero duplication of Class/Rarity/Card) */}
              <ModalDialog
                open={filterOpen && tab === 'servants'}
                onClose={() => setFilterOpen(false)}
                ariaLabel={t('wiki.traitModal.title', '战斗特性筛选')}
                backdropClassName="items-end sm:items-center p-0 sm:p-4"
                panelClassName="rounded-t-2xl sm:rounded-2xl max-w-3xl max-h-[84vh] bg-bg-primary"
              >
                    {/* Modal Header */}
                    <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-bg-secondary px-4 py-3">
                      <div className="flex items-center gap-2">
                        <h3 className="text-sm font-bold text-text-primary">
                          {t('wiki.traitModal.title', '战斗特性筛选')}
                        </h3>
                        <span className="rounded-full bg-accent/12 px-2 py-0.5 font-mono text-[11px] font-semibold text-accent">
                          {t('wiki.traitModal.matchedCount', {
                            defaultValue: '匹配 {{count}} 骑',
                            count: filteredServants.length,
                          })}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 sm:gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            const clauses: TraitExprNode[] = [];
                            const makeOptNode = (
                              ids: number[],
                              opts: Array<{ key: string; label: string; traitId: number }>,
                              op: 'and' | 'or',
                              negateGroup = false,
                            ): TraitExprNode | null => {
                              const terms: TraitExprNode[] = [];
                              for (const id of ids) {
                                const opt = opts.find((o) => o.traitId === id);
                                if (!opt) continue;
                                if (id === -2008) {
                                  terms.push({
                                    kind: 'term',
                                    traitId: 2008,
                                    name: t('wiki.traits.eaWeak', '从者(EA特攻)'),
                                    negated: true,
                                  });
                                } else if (id === -303) {
                                  terms.push({
                                    kind: 'group',
                                    op: 'and',
                                    children: [
                                      { kind: 'term', traitId: 303, name: t('wiki.traits.good', '善'), negated: true },
                                      { kind: 'term', traitId: 304, name: t('wiki.traits.evil', '恶'), negated: true },
                                      { kind: 'term', traitId: 305, name: t('wiki.traits.balanced', '中庸'), negated: true },
                                    ],
                                  });
                                } else if (id > 0) {
                                  terms.push({
                                    kind: 'term',
                                    traitId: id,
                                    name: battleTraitOptionLabel(opt),
                                    negated: false,
                                  });
                                }
                              }
                              if (terms.length === 0) return null;
                              if (terms.length === 1 && !negateGroup) return terms[0];
                              return {
                                kind: 'group',
                                op,
                                negated: negateGroup,
                                children: terms,
                              };
                            };
                            const gNode = makeOptNode(selGenders, MOONCELL_GENDER_OPTIONS, 'or');
                            if (gNode) clauses.push(gNode);
                            const pNode = makeOptNode(selPolicies, MOONCELL_POLICY_OPTIONS, 'or');
                            if (pNode) clauses.push(pNode);
                            const psNode = makeOptNode(selPersonalities, MOONCELL_PERSONALITY_OPTIONS, 'or');
                            if (psNode) clauses.push(psNode);
                            const aNode = makeOptNode(selAttributes, MOONCELL_ATTRIBUTE_OPTIONS, 'or');
                            if (aNode) clauses.push(aNode);
                            const oNode = makeOptNode(
                              selOtherTraits,
                              MOONCELL_OTHER_TRAIT_OPTIONS,
                              traitMatchAll ? 'and' : 'or',
                              traitInvert,
                            );
                            if (oNode) clauses.push(oNode);
                            const initExpr: TraitExprNode | null =
                              clauses.length === 0
                                ? null
                                : clauses.length === 1
                                  ? clauses[0]
                                  : { kind: 'group', op: 'and', negated: false, children: clauses };
                            setFilterOpen(false);
                            openDetail({ kind: 'traitFilter', expr: initExpr });
                          }}
                          className="inline-flex items-center gap-1 rounded-lg border border-accent/45 bg-accent/10 px-2.5 py-1 text-xs font-semibold text-accent hover:bg-accent/20"
                        >
                          <Sparkles size={12} />
                          {t('wiki.traitModal.advancedFilter', '高级筛选')}
                        </button>
                        <button
                          type="button"
                          onClick={clearBattleTraitFilters}
                          className="rounded-lg border border-border bg-bg-primary px-2.5 py-1 text-xs font-medium text-error hover:bg-error/10"
                        >
                          {t('wiki.actions.clear', '清空')}
                        </button>
                        <button
                          type="button"
                          onClick={() => setFilterOpen(false)}
                          className="rounded-lg accent-action px-3 py-1 text-xs font-semibold hover:opacity-95"
                        >
                          {t('wiki.actions.confirm', '确定')}
                        </button>
                      </div>
                    </div>

                    {/* Modal Scrollable Body */}
                    <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto p-3.5 pb-8 text-xs">
                      {/* 1. Gender */}
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between">
                          <span className="font-bold text-text-secondary">{t('wiki.traitModal.gender', '性别')}</span>
                          <div className="flex items-center gap-1.5 text-[11px]">
                            <button
                              type="button"
                              onClick={() => setSelGenders(MOONCELL_GENDER_OPTIONS.map((o) => o.traitId))}
                              className="rounded border border-border bg-bg-secondary px-2 py-0.5 text-text-secondary hover:bg-bg-hover"
                            >
                              {t('wiki.actions.selectAll', '全选')}
                            </button>
                            <button
                              type="button"
                              onClick={() => setSelGenders([])}
                              className="rounded border border-border bg-bg-secondary px-2 py-0.5 text-text-secondary hover:bg-bg-hover"
                            >
                              {t('wiki.actions.clearSelection', '清除')}
                            </button>
                          </div>
                        </div>
                        <div className="grid grid-cols-3 gap-1.5">
                          {MOONCELL_GENDER_OPTIONS.map((opt) => {
                            const activeOpt = selGenders.includes(opt.traitId);
                            return (
                              <button
                                key={opt.key}
                                type="button"
                                onClick={() => setSelGenders((prev) => toggleIdInList(prev, opt.traitId))}
                                className={`rounded-lg border py-1.5 text-center text-xs font-medium transition ${
                                  activeOpt
                                    ? 'border-accent accent-action shadow-xs'
                                    : 'border-border bg-bg-secondary text-text-primary hover:bg-bg-hover'
                                }`}
                              >
                                {battleTraitOptionLabel(opt)}
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      {/* 2. Alignment & Attribute */}
                      <div className="space-y-2 border-t border-border/70 pt-3">
                        <span className="block font-bold text-text-secondary">{t('wiki.traitModal.attributeAndAlignment', '属性')}</span>

                        {/* Policy */}
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => setSelPolicies(MOONCELL_POLICY_OPTIONS.map((o) => o.traitId))}
                            className="shrink-0 rounded-md border border-border bg-bg-secondary px-2 py-1 text-[10px] text-text-secondary hover:bg-bg-hover"
                          >
                            {t('wiki.actions.selectAll', '全选')}
                          </button>
                          <button
                            type="button"
                            onClick={() => setSelPolicies([])}
                            className="shrink-0 rounded-md border border-border bg-bg-secondary px-2 py-1 text-[10px] text-text-secondary hover:bg-bg-hover"
                          >
                            {t('wiki.actions.clearSelection', '清除')}
                          </button>
                          <div className="grid flex-1 grid-cols-3 gap-1.5">
                            {MOONCELL_POLICY_OPTIONS.map((opt) => {
                              const activeOpt = selPolicies.includes(opt.traitId);
                              return (
                                <button
                                  key={opt.key}
                                  type="button"
                                  onClick={() => setSelPolicies((prev) => toggleIdInList(prev, opt.traitId))}
                                  className={`rounded-lg border py-1 text-center text-[11px] font-medium transition ${
                                    activeOpt
                                      ? 'border-accent accent-action shadow-xs'
                                      : 'border-border bg-bg-secondary text-text-primary hover:bg-bg-hover'
                                  }`}
                                >
                                  {battleTraitOptionLabel(opt)}
                                </button>
                              );
                            })}
                          </div>
                        </div>

                        {/* Personality */}
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => setSelPersonalities(MOONCELL_PERSONALITY_OPTIONS.map((o) => o.traitId))}
                            className="shrink-0 rounded-md border border-border bg-bg-secondary px-2 py-1 text-[10px] text-text-secondary hover:bg-bg-hover"
                          >
                            {t('wiki.actions.selectAll', '全选')}
                          </button>
                          <button
                            type="button"
                            onClick={() => setSelPersonalities([])}
                            className="shrink-0 rounded-md border border-border bg-bg-secondary px-2 py-1 text-[10px] text-text-secondary hover:bg-bg-hover"
                          >
                            {t('wiki.actions.clearSelection', '清除')}
                          </button>
                          <div className="grid flex-1 grid-cols-4 gap-1.5">
                            {MOONCELL_PERSONALITY_OPTIONS.map((opt) => {
                              const activeOpt = selPersonalities.includes(opt.traitId);
                              return (
                                <button
                                  key={opt.key}
                                  type="button"
                                  onClick={() => setSelPersonalities((prev) => toggleIdInList(prev, opt.traitId))}
                                  className={`rounded-lg border py-1 text-center text-[11px] font-medium transition ${
                                    activeOpt
                                      ? 'border-accent accent-action shadow-xs'
                                      : 'border-border bg-bg-secondary text-text-primary hover:bg-bg-hover'
                                  }`}
                                >
                                  {battleTraitOptionLabel(opt)}
                                </button>
                              );
                            })}
                          </div>
                        </div>

                        {/* Attribute */}
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => setSelAttributes(MOONCELL_ATTRIBUTE_OPTIONS.map((o) => o.traitId))}
                            className="shrink-0 rounded-md border border-border bg-bg-secondary px-2 py-1 text-[10px] text-text-secondary hover:bg-bg-hover"
                          >
                            {t('wiki.actions.selectAll', '全选')}
                          </button>
                          <button
                            type="button"
                            onClick={() => setSelAttributes([])}
                            className="shrink-0 rounded-md border border-border bg-bg-secondary px-2 py-1 text-[10px] text-text-secondary hover:bg-bg-hover"
                          >
                            {t('wiki.actions.clearSelection', '清除')}
                          </button>
                          <div className="grid flex-1 grid-cols-5 gap-1.5">
                            {MOONCELL_ATTRIBUTE_OPTIONS.map((opt) => {
                              const activeOpt = selAttributes.includes(opt.traitId);
                              return (
                                <button
                                  key={opt.key}
                                  type="button"
                                  onClick={() => setSelAttributes((prev) => toggleIdInList(prev, opt.traitId))}
                                  className={`rounded-lg border py-1 text-center text-[11px] font-medium transition ${
                                    activeOpt
                                      ? 'border-accent accent-action shadow-xs'
                                      : 'border-border bg-bg-secondary text-text-primary hover:bg-bg-hover'
                                  }`}
                                >
                                  {battleTraitOptionLabel(opt)}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      </div>

                      {/* 3. Other Traits */}
                      <div className="space-y-2 border-t border-border/70 pt-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-bold text-text-secondary">{t('wiki.traitModal.otherTraits', '其他特性')}</span>
                          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                            <button
                              type="button"
                              onClick={() => setTraitMatchAll((v) => !v)}
                              className={`rounded-md border px-2 py-0.5 font-medium transition ${
                                traitMatchAll
                                  ? 'border-accent bg-accent/15 text-accent'
                                  : 'border-border bg-bg-secondary text-text-secondary hover:bg-bg-hover'
                              }`}
                            >
                              {t('wiki.traitModal.matchAll', '同时满足')}
                            </button>
                            <button
                              type="button"
                              onClick={() => setTraitInvert((v) => !v)}
                              className={`rounded-md border px-2 py-0.5 font-medium transition ${
                                traitInvert
                                  ? 'border-amber-500 bg-amber-500/15 text-amber-600 dark:text-amber-300'
                                  : 'border-border bg-bg-secondary text-text-secondary hover:bg-bg-hover'
                              }`}
                            >
                              {t('wiki.traitModal.invert', '反向筛选')}
                            </button>
                            <button
                              type="button"
                              onClick={() => setSelOtherTraits(MOONCELL_OTHER_TRAIT_OPTIONS.map((o) => o.traitId))}
                              className="rounded-md border border-border bg-bg-secondary px-2 py-0.5 text-text-secondary hover:bg-bg-hover"
                            >
                              {t('wiki.actions.selectAll', '全选')}
                            </button>
                            <button
                              type="button"
                              onClick={() => setSelOtherTraits([])}
                              className="rounded-md border border-border bg-bg-secondary px-2 py-0.5 text-text-secondary hover:bg-bg-hover"
                            >
                              {t('wiki.actions.clearSelection', '清除')}
                            </button>
                          </div>
                        </div>
                        <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-6">
                          {MOONCELL_OTHER_TRAIT_OPTIONS.map((opt) => {
                            const activeOpt = selOtherTraits.includes(opt.traitId);
                            return (
                              <button
                                key={opt.key}
                                type="button"
                                onClick={() => setSelOtherTraits((prev) => toggleIdInList(prev, opt.traitId))}
                                className={`truncate rounded-lg border px-1.5 py-1.5 text-center text-[11px] font-medium transition ${
                                  activeOpt
                                    ? 'border-accent accent-action shadow-xs'
                                    : 'border-border bg-bg-secondary text-text-primary hover:bg-bg-hover'
                                }`}
                              >
                                {battleTraitOptionLabel(opt)}
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      {/* 4. NP Type & Sort */}
                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-3">
                        <div className="flex items-center gap-1.5">
                          <span className="text-[11px] font-bold text-text-secondary">
                            {t('wiki.traitModal.npType', '宝具类型')}
                          </span>
                          {[
                            { id: 'aoe', label: npTypeLabel('aoe') },
                            { id: 'st', label: npTypeLabel('st') },
                            { id: 'support', label: npTypeLabel('support') },
                          ].map((opt) => (
                            <button
                              key={opt.id}
                              type="button"
                              onClick={() => setSvtNpType(svtNpType === opt.id ? null : opt.id)}
                              className={`rounded-lg border px-2 py-0.5 text-[11px] font-medium ${
                                svtNpType === opt.id
                                  ? 'border-accent accent-action'
                                  : 'border-border bg-bg-secondary text-text-primary'
                              }`}
                            >
                              {opt.label}
                            </button>
                          ))}
                        </div>
                        <div className="flex items-center gap-1.5">
                          <span className="text-[11px] font-bold text-text-secondary">
                            {t('wiki.sort.label', '排序')}
                          </span>
                          {([
                            ['no', t('wiki.sort.no', '编号')],
                            ['rarity', t('wiki.sort.rarity', '星级')],
                            ['atk', 'ATK'],
                            ['hp', 'HP'],
                          ] as const).map(([k, lbl]) => (
                            <button
                              key={k}
                              type="button"
                              onClick={() => setSortKey(k)}
                              className={`rounded-lg border px-2 py-0.5 text-[11px] font-medium ${
                                sortKey === k
                                  ? 'border-accent accent-action'
                                  : 'border-border bg-bg-secondary text-text-primary'
                              }`}
                            >
                              {lbl}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
              </ModalDialog>

              {filterOpen && tab === 'craftEssences' && (
                <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-border bg-bg-primary p-2.5 text-[11px]">
                  {[5, 4, 3, 2, 1].map((r) => (
                    <button
                      key={r}
                      type="button"
                      onClick={() => setCeRarity(ceRarity === r ? null : r)}
                      className={`rounded-lg border px-2 py-0.5 ${
                        ceRarity === r ? 'border-accent accent-action' : 'border-border bg-bg-secondary'
                      }`}
                    >
                      {r}★
                    </button>
                  ))}
                  <span className="mx-1 text-border">|</span>
                  {['normal', 'bond', 'valentine', 'exp'].map((cat) => (
                    <button
                      key={cat}
                      type="button"
                      onClick={() => setCeCategory(ceCategory === cat ? null : cat)}
                      className={`rounded-lg border px-2 py-0.5 ${
                        ceCategory === cat ? 'border-accent accent-action' : 'border-border bg-bg-secondary'
                      }`}
                    >
                      {ceCategoryLabel(cat)}
                    </button>
                  ))}
                  {activeFilterCount > 0 && (
                    <button type="button" onClick={clearFilters} className="ml-auto text-error">
                      {t('wiki.actions.reset', '重置')}
                    </button>
                  )}
                </div>
              )}

              {tab === 'items' && (
                <div className="fgaa-no-scrollbar flex items-center gap-1.5 overflow-x-auto pb-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setItemCategory(null)}
                    className={`shrink-0 rounded-full border px-2.5 py-0.5 ${
                      itemCategory === null ? 'border-accent accent-action' : 'border-border bg-bg-primary text-text-secondary'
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
                      onClick={() => setItemCategory(cat)}
                      className={`shrink-0 rounded-full border px-2.5 py-0.5 ${
                        itemCategory === cat ? 'border-accent accent-action' : 'border-border bg-bg-primary text-text-secondary'
                      }`}
                    >
                      {itemCategoryLabel(cat)}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Scrollable Wiki List / Grid */}
            <div
              ref={listScrollRef}
              onScroll={(e) => {
                if (!hasDetailOpen) {
                  savedListScrollTopRef.current = e.currentTarget.scrollTop;
                }
              }}
              className="min-h-0 flex-1 overflow-y-auto px-2.5 py-2.5 sm:px-4"
            >
              {/* 1. Servants */}
              {tab === 'servants' &&
                (viewMode === 'list' ? (
                  <div className="space-y-1.5">
                    {filteredServants.slice(0, visibleCount).map((s) => {
                      const npCm = cardMeta(s.npCard);
                      const locEntry = locMergedIndex.servants[String(s.id)];
                      const missingOfficialCn =
                        displayLang.toLowerCase().startsWith('zh') &&
                        (!s.nameCn?.trim() || s.nameCn.trim() === s.nameJp.trim());
                      const displayName =
                        missingOfficialCn && locEntry?.nameCn?.trim()
                          ? locEntry.nameCn.trim()
                          : pickLocalizedEntityName(s, displayLang);
                      const showCommunityBadge = Boolean(locEntry && locEntry.modules.length > 0);
                      return (
                        <button
                          key={s.id}
                          type="button"
                          onPointerEnter={prewarmWikiDetailViews}
                          onClick={() => openDetail({ kind: 'servant', id: s.id })}
                          className="flex w-full items-center gap-3 rounded-2xl border border-border/80 bg-bg-secondary/90 px-3 py-2 text-left transition hover:border-accent/50 hover:bg-bg-hover active:scale-[0.995]"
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
                                alt={s.className}
                                className="absolute -bottom-1 -right-1 h-5 w-5 rounded-full bg-bg-primary/90 p-0.5 shadow-xs"
                              />
                            )}
                          </div>

                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate text-sm font-bold text-text-primary">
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
                              <span className={`shrink-0 text-[11px] font-bold ${rarityTextClass(s.rarity)}`}>
                                {s.rarity}★
                              </span>
                            </div>
                            <div className="mt-1 flex flex-wrap items-center gap-1.5">
                              <span
                                className={`rounded-md border px-1.5 py-0.2 text-[10px] font-bold ${npCm.bg} ${npCm.border} ${npCm.text}`}
                              >
                                {npCm.code}·{npTypeLabel(s.npType)}
                              </span>
                              <div className="flex items-center gap-0.5">
                                {s.cards.map((c, idx) => {
                                  const cm = cardMeta(c);
                                  return (
                                    <span
                                      key={idx}
                                      className={`inline-flex h-4 w-4 lg:h-5 lg:w-5 items-center justify-center rounded text-[9px] font-bold ${cm.bg} ${cm.text}`}
                                    >
                                      {cm.code}
                                    </span>
                                  );
                                })}
                              </div>
                              <span className="truncate text-[10px] text-text-muted">
                                {classNameDisplay(s.className)}
                              </span>
                            </div>
                          </div>

                          <div className="shrink-0 text-right font-mono">
                            <div className="text-[10px] text-text-muted">
                              No.{String(s.collectionNo).padStart(3, '0')}
                            </div>
                            <div className="text-[11px] font-semibold text-text-primary">
                              {s.atkMax.toLocaleString()}
                            </div>
                            <div className="text-[10px] text-text-secondary">
                              {s.hpMax.toLocaleString()}
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <div className="grid grid-cols-4 gap-2 sm:grid-cols-6 md:grid-cols-8">
                    {filteredServants.slice(0, visibleCount).map((s) => {
                      const locEntry = locMergedIndex.servants[String(s.id)];
                      const missingOfficialCn =
                        displayLang.toLowerCase().startsWith('zh') &&
                        (!s.nameCn?.trim() || s.nameCn.trim() === s.nameJp.trim());
                      const displayName =
                        missingOfficialCn && locEntry?.nameCn?.trim()
                          ? locEntry.nameCn.trim()
                          : pickLocalizedEntityName(s, displayLang);
                      const showCommunityBadge = Boolean(locEntry && locEntry.modules.length > 0);
                      return (
                      <button
                        key={s.id}
                        type="button"
                        onPointerEnter={prewarmWikiDetailViews}
                        onClick={() => openDetail({ kind: 'servant', id: s.id })}
                        className="flex flex-col items-center rounded-xl border border-border/80 bg-bg-secondary p-1.5 text-center transition hover:border-accent/60 active:scale-95"
                      >
                        <div className="relative w-full aspect-square">
                          {s.icon && (
                            <FgoAssetImage
                              src={s.icon}
                              alt={displayName}
                              className={`h-full w-full rounded-lg border-2 object-cover ${rarityFrameClass(s.rarity)}`}
                            />
                          )}
                          <span className="absolute left-0.5 top-0.5 rounded bg-black/65 px-1 text-[9px] font-bold text-amber-300">
                            {s.rarity}★
                          </span>
                          {showCommunityBadge && (
                            <span
                              title={t('wikiLoc.toolbar.communityBadgeTitle')}
                              className="absolute right-0.5 top-0.5 rounded bg-accent/90 px-1 text-[9px] font-bold text-on-accent"
                            >
                              {t('wikiLoc.toolbar.communityBadge')}
                            </span>
                          )}
                          {s.classIcon && (
                            <FgoAssetImage
                              src={s.classIcon}
                              alt=""
                              className="absolute bottom-0.5 right-0.5 h-4 w-4 rounded-full bg-black/55 p-0.5"
                            />
                          )}
                        </div>
                        <span className="mt-1 line-clamp-2 w-full text-[10px] font-medium leading-tight text-text-primary">
                          {displayName}
                        </span>
                      </button>
                      );
                    })}
                  </div>
                ))}

              {/* 2. Craft Essences */}
              {tab === 'craftEssences' &&
                (viewMode === 'list' ? (
                  <div className="space-y-1.5">
                    {filteredCes.slice(0, visibleCount).map((c) => {
                      const displayName = pickLocalizedEntityName(c, displayLang);
                      return (
                      <button
                        key={c.id}
                        type="button"
                        onPointerEnter={prewarmWikiDetailViews}
                        onClick={() => openDetail({ kind: 'craftEssence', id: c.id })}
                        className="flex w-full items-center gap-3 rounded-2xl border border-border/80 bg-bg-secondary/90 px-3 py-2 text-left transition hover:border-accent/50 hover:bg-bg-hover"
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
                            <span className="truncate text-sm font-bold text-text-primary">{displayName}</span>
                            <span className={`shrink-0 text-[11px] font-bold ${rarityTextClass(c.rarity)}`}>
                              {c.rarity}★
                            </span>
                          </div>
                          <p className="mt-0.5 line-clamp-1 text-[11px] text-text-secondary">
                            {c.skillBrief || ceCategoryLabel(c.category)}
                          </p>
                        </div>
                        <div className="shrink-0 text-right font-mono text-[10px] text-text-muted">
                          <div>No.{c.collectionNo}</div>
                          <div>COST {c.cost}</div>
                        </div>
                      </button>
                      );
                    })}
                  </div>
                ) : (
                  <div className="grid grid-cols-4 gap-2 sm:grid-cols-6 md:grid-cols-8">
                    {filteredCes.slice(0, visibleCount).map((c) => {
                      const displayName = pickLocalizedEntityName(c, displayLang);
                      return (
                      <button
                        key={c.id}
                        type="button"
                        onPointerEnter={prewarmWikiDetailViews}
                        onClick={() => openDetail({ kind: 'craftEssence', id: c.id })}
                        className="flex flex-col items-center rounded-xl border border-border/80 bg-bg-secondary p-1.5 text-center hover:border-accent/60"
                      >
                        {c.icon && (
                          <FgoAssetImage
                            src={c.icon}
                            alt={displayName}
                            className={`aspect-square w-full rounded-lg border-2 object-cover ${rarityFrameClass(c.rarity)}`}
                          />
                        )}
                        <span className="mt-1 line-clamp-2 w-full text-[10px] font-medium leading-tight text-text-primary">
                          {displayName}
                        </span>
                      </button>
                      );
                    })}
                  </div>
                ))}

              {/* 3. Items */}
              {tab === 'items' &&
                (viewMode === 'list' ? (
                  <div className="grid gap-1.5 sm:grid-cols-2">
                    {filteredItems.slice(0, visibleCount).map((i) => {
                      const displayName = pickLocalizedEntityName(i, displayLang);
                      return (
                      <button
                        key={i.id}
                        type="button"
                        onPointerEnter={prewarmWikiDetailViews}
                        onClick={() => openDetail({ kind: 'item', id: i.id })}
                        className="flex items-center gap-3 rounded-2xl border border-border/80 bg-bg-secondary/90 px-3 py-2 text-left transition hover:border-accent/50 hover:bg-bg-hover"
                      >
                        {i.icon && (
                          <FgoAssetImage
                            src={i.icon}
                            alt={displayName}
                            className={`h-11 w-11 shrink-0 rounded-xl border p-0.5 object-contain ${rarityFrameClass(i.rarity + 1)}`}
                          />
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-sm font-semibold text-text-primary">{displayName}</div>
                          <div className="truncate text-[11px] text-text-muted">
                            {itemCategoryLabel(i.category)} · ID {i.id}
                          </div>
                        </div>
                        <ChevronRight size={15} className="shrink-0 text-text-muted" />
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
                        onPointerEnter={prewarmWikiDetailViews}
                        onClick={() => openDetail({ kind: 'item', id: i.id })}
                        className="flex flex-col items-center rounded-xl border border-border/80 bg-bg-secondary p-2 text-center hover:border-accent/60"
                      >
                        {i.icon && (
                          <FgoAssetImage
                            src={i.icon}
                            alt={displayName}
                            className="h-11 w-11 object-contain"
                          />
                        )}
                        <span className="mt-1 line-clamp-2 w-full text-[10px] font-medium leading-tight text-text-primary">
                          {displayName}
                        </span>
                      </button>
                      );
                    })}
                  </div>
                ))}

              {/* 4. Mystic Codes */}
              {tab === 'mysticCodes' && (
                <div className="grid gap-2 sm:grid-cols-2">
                  {filteredMcs.slice(0, visibleCount).map((m) => {
                    const displayName = pickLocalizedEntityName(m, displayLang);
                    return (
                    <button
                      key={m.id}
                      type="button"
                      onPointerEnter={prewarmWikiDetailViews}
                      onClick={() => openDetail({ kind: 'mysticCode', id: m.id })}
                      className="flex items-center gap-3 rounded-2xl border border-border/80 bg-bg-secondary/90 p-3 text-left transition hover:border-accent/50 hover:bg-bg-hover"
                    >
                      {(m.masterFaceFemale || m.icon) && (
                        <FgoAssetImage
                          src={m.masterFaceFemale}
                          fallbackSrc={m.icon}
                          alt={displayName}
                          className="h-14 w-14 shrink-0 rounded-xl border border-border bg-bg-primary object-cover"
                        />
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-bold text-text-primary">{displayName}</div>
                        <div className="mt-1 flex flex-wrap gap-1">
                          {m.skillNames.map((sn, idx) => (
                            <span
                              key={idx}
                              className="rounded-md bg-bg-primary px-1.5 py-0.5 text-[10px] text-text-secondary"
                            >
                              {sn}
                            </span>
                          ))}
                        </div>
                      </div>
                      <ChevronRight size={15} className="shrink-0 text-text-muted" />
                    </button>
                    );
                  })}
                </div>
              )}

              {/* 5. Command Codes */}
              {tab === 'commandCodes' && (
                <div className="space-y-1.5">
                  {filteredCcs.slice(0, visibleCount).map((c) => {
                    const displayName = pickLocalizedEntityName(c, displayLang);
                    return (
                    <button
                      key={c.id}
                      type="button"
                      onPointerEnter={prewarmWikiDetailViews}
                      onClick={() => openDetail({ kind: 'commandCode', id: c.id })}
                      className="flex w-full items-center gap-3 rounded-2xl border border-border/80 bg-bg-secondary/90 px-3 py-2 text-left transition hover:border-accent/50 hover:bg-bg-hover"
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
                          <span className="truncate text-sm font-bold text-text-primary">{displayName}</span>
                          <span className={`shrink-0 text-[11px] font-bold ${rarityTextClass(c.rarity)}`}>{c.rarity}★</span>
                        </div>
                        <p className="mt-0.5 line-clamp-1 text-[11px] text-text-secondary">
                          {c.skillBrief || `No.${c.collectionNo}`}
                        </p>
                      </div>
                      <div className="shrink-0 text-right font-mono text-[10px] text-text-muted">
                        No.{c.collectionNo}
                      </div>
                    </button>
                    );
                  })}
                </div>
              )}

              {activeTotalCount === 0 &&
                (activeTabSection &&
                (loadingSections[activeTabSection] || !loadedSections[activeTabSection]) ? (
                  <div
                    role="status"
                    className="flex items-center justify-center py-12 text-text-secondary"
                  >
                    <Loader2 className="h-5 w-5 animate-spin text-accent" aria-hidden="true" />
                  </div>
                ) : (
                  <div className="py-12 text-center text-xs text-text-muted">
                    {t('wiki.emptySearch', '没有找到匹配的条目，试试放宽搜索或筛选条件')}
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
