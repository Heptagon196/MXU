import { createPortal } from 'react-dom';
import { CheckboxInput, formButtonClass, formInputClass, primaryButtonClass } from '@/components/FormControls';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Fragment, lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowDown,
  ArrowUp,
  BarChart3,
  CheckSquare,
  ChevronDown,
  Copy,
  Download,
  FlaskConical,
  FolderPlus,
  GitBranch,
  Globe,
  Layers,
  MoreHorizontal,
  Package,
  Plus,
  Redo2,
  RefreshCw,
  Save,
  Search,
  Share2,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Undo2,
  Upload,
  X,
} from 'lucide-react';
import { SettingsStickySaveBar } from '@/components/settings/SettingsPrimitives';
import { useAppStore } from '@/stores/appStore';
import { buildBattleConfigDiagnosisPrompt } from './ai/aiContextPrompts';
import { resolveActiveProfileScope } from './ai/profileScopeResolver';
import { useChaldeaDataStore } from './chaldea/chaldeaDataStore';
import { pickLocalizedEntityName } from './chaldea/wikiHelpers';
import type { ChaldeaRegion } from './chaldeaConfig';
import { summarizeConditionalBattle } from './conditionalBattleSummary';
import { useShellNavigationStore } from './shellNavigationStore';
import { formatSkillCommandSummary } from './BattleIdentity';
import { exportFga, importFga } from './battleLibrary';
import { useBattleStore } from './battleStore';
import { enterSkillDisplay } from './skillDisplay';
import { BattleSettings } from './BattleSettings';
import { exportBattleFile, exportBattleFiles, type BatchExportResult } from './exportBattle';
import { ConfigSubpage } from './ConfigSubpage';
import { useBattleCollectionsStore } from './ugc/battleCollectionsStore';
import {
  buildPartyCollectionArchive,
  parsePartyCollectionArchive,
  sanitizePartyForSharing,
} from './ugc/partySanitizer';
import { ugcExportCollectionRepoBundle } from './ugc/ugcBridge';
import type { BattleCollectionRecord, GitHubRepoRef, UgcRegion } from './ugc/types';
import { ModalDialog } from '@/components/ui/Modal';

const LazySkillEditor = lazy(() =>
  import('./SkillEditor').then((m) => ({ default: m.SkillEditor })),
);
const LazyCollectionRepoSubscribeModal = lazy(() =>
  import('./ugc/CollectionRepoSubscribeModal').then((m) => ({
    default: m.CollectionRepoSubscribeModal,
  })),
);
const LazyUgcPlazaModal = lazy(() =>
  import('./ugc/UgcPlazaModal').then((m) => ({ default: m.UgcPlazaModal })),
);
const LazyChaldeaTeamsSearchPage = lazy(() =>
  import('./laplace/ChaldeaTeamsSearchPage').then((m) => ({
    default: m.ChaldeaTeamsSearchPage,
  })),
);
const LazyLaplaceVerticalEditor = lazy(() =>
  import('./laplace/LaplaceVerticalEditor').then((m) => ({
    default: m.LaplaceVerticalEditor,
  })),
);
const LazyParetoComparisonModal = lazy(() =>
  import('./telemetry/ParetoComparisonModal').then((m) => ({
    default: m.ParetoComparisonModal,
  })),
);

const button = formButtonClass;
const serverOrder = ['', 'En', 'En BFGO', 'Jp', 'Jp BFGO', 'Cn', 'Tw', 'Kr'];

export type BattleLibraryOpenMenu =
  | 'acquire'
  | 'listMore'
  | 'detailMore'
  | 'collectionMore'
  | null;

const menuPanelClass =
  'mxu-overlay-surface absolute right-0 top-full z-30 mt-1.5 rounded-xl border border-border bg-bg-secondary p-1.5 shadow-lg';

const menuItemClass =
  'flex min-h-[40px] w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-text-primary transition-colors enabled:hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-45';

const destructiveMenuItemClass =
  'flex min-h-[40px] w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-error transition-colors enabled:hover:bg-error/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-45';

export function BattleLibraryPage({
  active: _active = true,
  initialOpenMenu = null,
}: {
  active?: boolean;
  initialOpenMenu?: BattleLibraryOpenMenu;
}) {
  const { t, i18n } = useTranslation('fgaa');
  const wikiIndex = useChaldeaDataStore((s) => s.wikiIndex);
  const [chaldeaTeamsOpen, setChaldeaTeamsOpen] = useState(false);
  const [laplaceReplayOpen, setLaplaceReplayOpen] = useState(false);
  const [paretoOpen, setParetoOpen] = useState(false);
  const state = useBattleStore();
  const android = '__FGAA_ANDROID__' in window;
  const battleDrawerSlot = useShellNavigationStore((s) => s.battleDrawerSlot);
  const drawerOpen = useShellNavigationStore((s) => s.drawerOpen);
  const setShellPage = useShellNavigationStore((s) => s.setPage);
  const setDrawerOpen = useShellNavigationStore((s) => s.setDrawerOpen);
  const closeGlobalDrawer = useShellNavigationStore((s) => s.closeDrawer);
  const instances = useAppStore((s) => s.instances);
  const activeInstanceId = useAppStore((s) => s.activeInstanceId);
  const defaultNewRegion = (
    resolveActiveProfileScope({ instances, activeInstanceId }).detectedRegion.toLowerCase() || 'cn'
  ) as ChaldeaRegion;
  const createDefaultBattleConfig = () => ({
    autoskill_name: t('newName'),
    autoskill_cmd: '',
    fgaa_chaldea: { version: 1, region: defaultNewRegion },
  });
  const fileInput = useRef<HTMLInputElement>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportStatus, setExportStatus] = useState<'saved' | 'failed' | null>(null);
  const [batchExportResult, setBatchExportResult] = useState<BatchExportResult | null>(null);
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState<{ ids: string[]; name: string } | null>(null);
  const [selecting, setSelecting] = useState(false);
  const [checkedIds, setCheckedIds] = useState<string[]>([]);
  const [serverFilter, setServerFilter] = useState<string | null>(null);
  const [listSearch, setListSearch] = useState('');
  const [openMenu, setOpenMenu] = useState<BattleLibraryOpenMenu>(initialOpenMenu);
  const listMenuBarRef = useRef<HTMLDivElement>(null);
  const detailMoreRef = useRef<HTMLDivElement>(null);
  const collectionMoreRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!openMenu) return;
    const activeContainer =
      openMenu === 'acquire' || openMenu === 'listMore'
        ? listMenuBarRef.current
        : openMenu === 'detailMore'
          ? detailMoreRef.current
          : collectionMoreRef.current;
    const handlePointerDown = (event: PointerEvent) => {
      if (activeContainer && event.target instanceof Node && activeContainer.contains(event.target)) {
        return;
      }
      setOpenMenu(null);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setOpenMenu(null);
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [openMenu]);

  useEffect(() => {
    if (android && !drawerOpen) {
      setOpenMenu((current) =>
        current === 'acquire' || current === 'listMore' ? null : current,
      );
    }
  }, [android, drawerOpen]);

  // Phase 3 UGC collections, repo subscriptions, and plaza states
  const collectionsState = useBattleCollectionsStore();
  const [ugcStatusMessage, setUgcStatusMessage] = useState<string | null>(null);
  const [ugcErrorMessage, setUgcErrorMessage] = useState<string | null>(null);
  const [showCreateCollection, setShowCreateCollection] = useState(false);
  const [newCollectionName, setNewCollectionName] = useState('');
  const [newCollectionDesc, setNewCollectionDesc] = useState('');
  const [managingCollectionId, setManagingCollectionId] = useState<string | null>(null);
  const [deletingCollection, setDeletingCollection] = useState<BattleCollectionRecord | null>(null);
  const [repoModalState, setRepoModalState] = useState<{
    mode: 'subscribe' | 'update';
    initialUrl?: string;
    discussionUrl?: string | null;
    collectionId?: string;
  } | null>(null);
  const [plazaState, setPlazaState] = useState<{
    kind: 'party';
    tab: 'browse' | 'publish';
    sharePartyId?: string;
    shareCollectionId?: string;
    initialQuery?: string;
    initialRegion?: UgcRegion | null;
  } | null>(null);

  useEffect(() => {
    if (!collectionsState.loaded && !collectionsState.loading) {
      void collectionsState.load();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const activeCollection =
    collectionsState.collections.find((c) => c.id === collectionsState.activeCollectionId) ?? null;
  const subscribedCollections = collectionsState.collections.filter(
    (c) => c.kind === 'github_repo_subscription',
  );
  const localCollections = collectionsState.collections.filter((c) => c.kind === 'local');

  const serverOf = (entry: (typeof state.library.entries)[number]) =>
    String(entry.data.battle_config_server ?? '');
  const rank = (server: string) =>
    serverOrder.includes(server) ? serverOrder.indexOf(server) : serverOrder.length;
  const collectionScopedEntries = (() => {
    if (!activeCollection) return state.library.entries;
    const byId = new Map(state.library.entries.map((e) => [e.id, e]));
    return activeCollection.entryIds
      .map((id) => byId.get(id))
      .filter((e): e is (typeof state.library.entries)[number] => Boolean(e));
  })();
  const sortedEntries = activeCollection
    ? collectionScopedEntries
    : [...collectionScopedEntries].sort(
        (a, b) =>
          rank(serverOf(a)) - rank(serverOf(b)) ||
          serverOf(a).localeCompare(serverOf(b)) ||
          String(a.data.autoskill_name ?? '').localeCompare(
            String(b.data.autoskill_name ?? ''),
            undefined,
            { sensitivity: 'base' },
          ),
      );
  const servers = [...new Set(sortedEntries.map(serverOf))];
  const activeServer =
    serverFilter !== null && servers.includes(serverFilter) ? serverFilter : null;
  const trimmedListSearch = listSearch.trim().toLowerCase();
  const visibleEntries = sortedEntries.filter((entry) => {
    if (activeServer !== null && serverOf(entry) !== activeServer) return false;
    if (!trimmedListSearch) return true;
    const nameText = String(entry.data.autoskill_name ?? '').toLowerCase();
    const notesText = String(entry.data.autoskill_notes ?? '').toLowerCase();
    const cmdText = String(entry.data.autoskill_cmd ?? '').toLowerCase();
    return (
      nameText.includes(trimmedListSearch) ||
      notesText.includes(trimmedListSearch) ||
      cmdText.includes(trimmedListSearch)
    );
  });
  const allVisibleChecked =
    visibleEntries.length > 0 && visibleEntries.every((entry) => checkedIds.includes(entry.id));
  const serverLabel = (server: string) =>
    t(`settings.options.${server || 'Any'}`, { defaultValue: server });
  const checkedEntries = state.library.entries.filter((entry) => checkedIds.includes(entry.id));
  const hiddenCheckedCount = checkedEntries.filter(
    (entry) => !visibleEntries.some((visible) => visible.id === entry.id),
  ).length;
  const displaySession = useRef<Promise<() => Promise<void>> | null>(null);
  const openEditor = () => {
    displaySession.current = enterSkillDisplay();
    setEditing(true);
  };
  const closeEditor = () => {
    setEditing(false);
    const pending = displaySession.current;
    displaySession.current = null;
    void pending?.then((release) => release());
  };
  useEffect(
    () => () => {
      void displaySession.current?.then((release) => release());
    },
    [],
  );
  const selected = state.library.entries.find((entry) => entry.id === state.selectedId);
  const data = selected?.data;
  const field = (key: string) => String(data?.[key] ?? '');
  const handleAskAiDiagnose = () => {
    if (!selected || !data) return;
    const lang = i18n.language;
    const servantNameById = new Map<number, string>();
    const ceNameById = new Map<number, string>();
    const mcNameById = new Map<number, string>();
    if (wikiIndex) {
      for (const svt of wikiIndex.servants) {
        servantNameById.set(svt.id, pickLocalizedEntityName(svt, lang));
      }
      for (const ce of wikiIndex.craftEssences) {
        ceNameById.set(ce.id, pickLocalizedEntityName(ce, lang));
      }
      for (const mc of wikiIndex.mysticCodes) {
        mcNameById.set(mc.id, pickLocalizedEntityName(mc, lang));
      }
    }
    const prompt = buildBattleConfigDiagnosisPrompt({
      configId: selected.id,
      name: field('autoskill_name') || t('newName'),
      data,
      regionFallback: defaultNewRegion,
      servantNameById,
      ceNameById,
      mcNameById,
    });
    useShellNavigationStore.getState().openAiWithPrompt(prompt, { autoSend: true });
  };
  const exportSelected = async () => {
    if (!data || exporting) return;
    setExporting(true);
    setExportStatus(null);
    setBatchExportResult(null);
    try {
      const result = await exportBattleFile(field('autoskill_name'), exportFga(data));
      if (result === 'saved') setExportStatus('saved');
    } catch {
      setExportStatus('failed');
    } finally {
      setExporting(false);
    }
  };
  const exportBatch = async () => {
    const entries = selecting ? checkedEntries : state.library.entries;
    if (exporting || !entries.length) return;
    const files = entries.map((entry) => ({
      name: String(entry.data.autoskill_name || t('newName')),
      content: exportFga(entry.data),
    }));
    setExporting(true);
    setExportStatus(null);
    setBatchExportResult(null);
    try {
      const result = await exportBattleFiles(files);
      if (!result.cancelled) setBatchExportResult(result);
    } catch {
      setExportStatus('failed');
    } finally {
      setExporting(false);
    }
  };
  const exportCollectionArchiveFile = async (col: BattleCollectionRecord) => {
    const byId = new Map(state.library.entries.map((e) => [e.id, e]));
    const members = col.entryIds
      .map((id) => byId.get(id))
      .filter((e): e is (typeof state.library.entries)[number] => Boolean(e));
    if (members.length === 0) return;
    setUgcErrorMessage(null);
    setUgcStatusMessage(null);
    try {
      const { archive } = buildPartyCollectionArchive(col, members, {
        clearFriendNames: true,
        stripLocalPaths: true,
      });
      const blob = new Blob([JSON.stringify(archive, null, 2)], {
        type: 'application/json;charset=utf-8',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${col.name.replace(/[\\/:*?"<>|]/g, '_') || 'collection'}.fgaa-collection.json`;
      a.click();
      URL.revokeObjectURL(url);
      setUgcStatusMessage(
        t('battleLibrary.exportedArchive', { count: members.length }),
      );
    } catch (err) {
      setUgcErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const exportCollectionRepoBundle = async (col: BattleCollectionRecord) => {
    const byId = new Map(state.library.entries.map((e) => [e.id, e]));
    const members = col.entryIds
      .map((id) => byId.get(id))
      .filter((e): e is (typeof state.library.entries)[number] => Boolean(e));
    if (members.length === 0) return;
    setUgcErrorMessage(null);
    setUgcStatusMessage(null);
    try {
      const res = await ugcExportCollectionRepoBundle({
        collectionId: col.id,
        entries: members.map((e) => ({
          id: e.id,
          title: String(e.data.autoskill_name || ''),
          notes: String(e.data.autoskill_notes || ''),
          tags: col.tags,
          data: sanitizePartyForSharing(e.data, { clearFriendNames: true, stripLocalPaths: true })
            .sanitized,
        })),
      });
      setUgcStatusMessage(
        t('battleLibrary.exportedRepoBundle', {
          count: res.fileCount,
          path: res.outputPath,
        }),
      );
    } catch (err) {
      setUgcErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCheckSubscriptionUpdate = async (colId: string) => {
    setUgcErrorMessage(null);
    setUgcStatusMessage(null);
    try {
      const result = await collectionsState.checkCollectionUpdate(colId);
      if (result.hasUpdates) {
        setRepoModalState({ mode: 'update', collectionId: colId });
      } else {
        setUgcStatusMessage(t('ugc.collections.noUpdatesFound'));
      }
    } catch (err) {
      setUgcErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const closeDrawerThenOpen = (openModal: () => void) => {
    setOpenMenu(null);
    if (android) {
      closeGlobalDrawer();
    }
    openModal();
  };

  const navigation = (
        <aside
          className={
            android
              ? 'p-2'
              : 'max-h-48 shrink-0 overflow-y-auto border-b border-border/80 bg-bg-secondary/50 p-2.5 sm:max-h-none sm:w-72 sm:border-b-0 sm:border-r'
          }
        >
          {/* Converged List Top Action Bar: 2 primary entries (New + Import/Get) + compact More (...) menu */}
          <div
            ref={listMenuBarRef}
            data-testid="battle-library-list-actions"
            className="relative mb-2 flex items-center gap-1.5"
          >
            <button
              type="button"
              data-testid="battle-library-new-btn"
              className="accent-action inline-flex min-h-[40px] sm:min-h-[36px] shrink-0 items-center justify-center gap-1.5 rounded-xl border border-transparent px-3 py-1.5 text-xs font-semibold shadow-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-bg-primary disabled:cursor-not-allowed disabled:opacity-60"
              disabled={state.blocked}
              onClick={() => {
                setOpenMenu(null);
                state.add(createDefaultBattleConfig());
                if (android) {
                  setShellPage('battle');
                  closeGlobalDrawer();
                }
              }}
            >
              <Plus size={15} className="shrink-0" aria-hidden="true" />
              <span className="truncate">{t('new')}</span>
            </button>
            <button
              type="button"
              data-testid="battle-library-acquire-btn"
              aria-haspopup="menu"
              aria-expanded={openMenu === 'acquire'}
              aria-label={t('battleLibraryMenu.importAndGetAria')}
              className={`inline-flex min-h-[40px] sm:min-h-[36px] min-w-0 flex-1 items-center justify-center gap-1 rounded-xl border px-2.5 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                openMenu === 'acquire'
                  ? 'border-accent/50 bg-accent/12 text-accent'
                  : 'border-transparent bg-bg-tertiary/75 text-text-primary hover:bg-bg-hover'
              }`}
              onClick={() => setOpenMenu((m) => (m === 'acquire' ? null : 'acquire'))}
            >
              <Upload size={14} className="shrink-0" aria-hidden="true" />
              <span className="truncate">{t('battleLibraryMenu.importAndGet')}</span>
              <ChevronDown size={13} className="shrink-0 opacity-70" aria-hidden="true" />
            </button>
            <button
              type="button"
              data-testid="battle-library-list-more-btn"
              aria-haspopup="menu"
              aria-expanded={openMenu === 'listMore'}
              aria-label={t('battleLibraryMenu.listMoreAria')}
              title={t('battleLibraryMenu.listMoreAria')}
              className={`inline-flex h-10 w-10 sm:h-9 sm:w-9 shrink-0 items-center justify-center rounded-xl border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                openMenu === 'listMore' || selecting
                  ? 'border-accent/50 bg-accent/12 text-accent'
                  : 'border-transparent bg-bg-tertiary/75 text-text-secondary hover:bg-bg-hover hover:text-text-primary'
              }`}
              onClick={() => setOpenMenu((m) => (m === 'listMore' ? null : 'listMore'))}
            >
              <MoreHorizontal size={16} aria-hidden="true" />
            </button>

            {openMenu === 'acquire' && (
              <div
                role="menu"
                aria-label={t('battleLibraryMenu.importAndGetAria')}
                data-testid="battle-library-acquire-menu"
                className="mxu-overlay-surface absolute inset-x-0 top-full z-30 mt-1.5 rounded-xl border border-border bg-bg-secondary p-1.5 shadow-lg"
              >
                <button
                  type="button"
                  role="menuitem"
                  data-testid="battle-library-import-local-btn"
                  disabled={state.blocked || importing}
                  className={menuItemClass}
                  onClick={() => {
                    setOpenMenu(null);
                    if (android) {
                      setShellPage('battle');
                      closeGlobalDrawer();
                    }
                    fileInput.current?.click();
                  }}
                >
                  <Upload size={15} className="shrink-0 text-text-secondary" aria-hidden="true" />
                  <span className="truncate">{t('battleLibraryMenu.importLocal')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-testid="battle-library-plaza-btn"
                  className={menuItemClass}
                  onClick={() =>
                    closeDrawerThenOpen(() => setPlazaState({ kind: 'party', tab: 'browse' }))
                  }
                >
                  <Globe size={15} className="shrink-0 text-accent" aria-hidden="true" />
                  <span className="truncate">{t('ugc.collections.communityPlaza')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-testid="battle-library-search-chaldea-teams-btn"
                  className={menuItemClass}
                  onClick={() => closeDrawerThenOpen(() => setChaldeaTeamsOpen(true))}
                >
                  <FlaskConical size={15} className="shrink-0 text-accent" aria-hidden="true" />
                  <span className="truncate">{t('laplace.teams.title')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-testid="battle-library-subscribe-repo-btn"
                  className={menuItemClass}
                  onClick={() => closeDrawerThenOpen(() => setRepoModalState({ mode: 'subscribe' }))}
                >
                  <GitBranch size={15} className="shrink-0 text-text-secondary" aria-hidden="true" />
                  <span className="truncate">{t('ugc.collections.subscribeRepo')}</span>
                </button>
              </div>
            )}

            {openMenu === 'listMore' && (
              <div
                role="menu"
                aria-label={t('battleLibraryMenu.listMoreAria')}
                data-testid="battle-library-list-more-menu"
                className="mxu-overlay-surface absolute inset-x-0 top-full z-30 mt-1.5 rounded-xl border border-border bg-bg-secondary p-1.5 shadow-lg"
              >
                <button
                  type="button"
                  role="menuitem"
                  data-testid="battle-library-select-mode-btn"
                  disabled={!state.library.entries.length}
                  className={menuItemClass}
                  onClick={() => {
                    setOpenMenu(null);
                    setSelecting(!selecting);
                    setCheckedIds([]);
                  }}
                >
                  <CheckSquare size={15} className="shrink-0 text-text-secondary" aria-hidden="true" />
                  <span className="truncate">
                    {t(selecting ? 'finishBattleSelection' : 'selectBattles')}
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-testid="battle-library-export-all-btn"
                  disabled={
                    exporting ||
                    state.blocked ||
                    !(selecting ? checkedEntries.length : state.library.entries.length)
                  }
                  className={menuItemClass}
                  onClick={() => {
                    setOpenMenu(null);
                    void exportBatch();
                  }}
                >
                  <Download size={15} className="shrink-0 text-text-secondary" aria-hidden="true" />
                  <span className="truncate">
                    {t(selecting ? 'exportSelectedBattles' : 'exportAllBattles')}
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-testid="battle-library-new-collection-btn"
                  className={menuItemClass}
                  onClick={() =>
                    closeDrawerThenOpen(() => {
                      setNewCollectionName('');
                      setNewCollectionDesc('');
                      setShowCreateCollection(true);
                    })
                  }
                >
                  <FolderPlus size={15} className="shrink-0 text-text-secondary" aria-hidden="true" />
                  <span className="truncate">
                    {selecting && checkedIds.length > 0
                      ? t('ugc.collections.createFromSelected', { count: checkedIds.length })
                      : t('ugc.collections.newCollection')}
                  </span>
                </button>
                {activeCollection && (
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="battle-library-manage-collection-btn"
                    className={menuItemClass}
                    onClick={() =>
                      closeDrawerThenOpen(() => setManagingCollectionId(activeCollection.id))
                    }
                  >
                    <SlidersHorizontal
                      size={15}
                      className="shrink-0 text-text-secondary"
                      aria-hidden="true"
                    />
                    <span className="truncate">{t('ugc.collections.manageMembers')}</span>
                  </button>
                )}
                {subscribedCollections.length > 0 && (
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="battle-library-check-updates-btn"
                    className={menuItemClass}
                    onClick={() => {
                      setOpenMenu(null);
                      void collectionsState.checkAllSubscriptionUpdates();
                    }}
                  >
                    <RefreshCw size={15} className="shrink-0 text-text-secondary" aria-hidden="true" />
                    <span className="truncate">{t('ugc.collections.checkAllUpdates')}</span>
                  </button>
                )}
                <div className="my-1 border-t border-border" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  data-testid="battle-library-pareto-btn"
                  className={menuItemClass}
                  onClick={() => closeDrawerThenOpen(() => setParetoOpen(true))}
                >
                  <BarChart3 size={15} className="shrink-0 text-accent" aria-hidden="true" />
                  <span className="truncate">{t('telemetry.pareto.buttonLabel')}</span>
                </button>
              </div>
            )}
          </div>

          {selecting && (
            <div
              data-testid="battle-library-batch-bar"
              className="mb-2 space-y-1.5 rounded-xl border border-accent/35 bg-accent/8 p-2 text-xs"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-text-primary">
                  {t('battleLibraryMenu.batchModeTitle', { count: checkedEntries.length })}
                </span>
                <button
                  type="button"
                  className="inline-flex min-h-[32px] items-center rounded-lg px-2 text-xs font-medium text-accent hover:bg-bg-hover"
                  onClick={() => {
                    setSelecting(false);
                    setCheckedIds([]);
                  }}
                >
                  {t('finishBattleSelection')}
                </button>
              </div>
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  className={`${button} min-h-[36px] px-2.5 py-1 text-xs`}
                  onClick={() =>
                    setCheckedIds((ids) =>
                      allVisibleChecked
                        ? ids.filter((id) => !visibleEntries.some((entry) => entry.id === id))
                        : [...new Set([...ids, ...visibleEntries.map((entry) => entry.id)])],
                    )
                  }
                >
                  {t(
                    activeServer !== null
                      ? allVisibleChecked
                        ? 'clearVisibleBattleSelection'
                        : 'selectVisibleBattles'
                      : allVisibleChecked
                        ? 'clearBattleSelection'
                        : 'selectAllBattles',
                  )}
                </button>
                <button
                  type="button"
                  className={`${button} min-h-[36px] px-2.5 py-1 text-xs`}
                  disabled={exporting || state.blocked || !checkedEntries.length}
                  onClick={exportBatch}
                >
                  <Download size={13} aria-hidden="true" />
                  {t('exportSelectedBattles')}
                </button>
                {checkedIds.length > 0 && (
                  <button
                    type="button"
                    className={`${button} min-h-[36px] px-2.5 py-1 text-xs`}
                    onClick={() =>
                      closeDrawerThenOpen(() => {
                        setNewCollectionName('');
                        setNewCollectionDesc('');
                        setShowCreateCollection(true);
                      })
                    }
                  >
                    <FolderPlus size={13} aria-hidden="true" />
                    {t('ugc.collections.createFromSelected', { count: checkedIds.length })}
                  </button>
                )}
                <button
                  type="button"
                  className="inline-flex min-h-[36px] items-center gap-1 rounded-lg border border-error/30 bg-bg-secondary px-2.5 py-1 text-xs font-medium text-error transition-colors enabled:hover:bg-error/10 disabled:cursor-not-allowed disabled:opacity-50"
                  disabled={
                    !checkedEntries.length || state.blocked || state.loading || state.saving
                  }
                  onClick={() =>
                    closeDrawerThenOpen(() =>
                      setDeleting({
                        ids: checkedEntries.map((entry) => entry.id),
                        name: checkedEntries
                          .map((entry) => String(entry.data.autoskill_name || t('newName')))
                          .join('、'),
                      }),
                    )
                  }
                >
                  <Trash2 size={13} aria-hidden="true" />
                  {t('deleteSelectedBattles', { count: checkedEntries.length })}
                </button>
              </div>
            </div>
          )}

          {/* In-List Quick Search (shown when 2+ configs exist) */}
          {state.library.entries.length >= 2 && (
            <div className="relative mb-2">
              <Search
                size={13}
                aria-hidden="true"
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-text-muted"
              />
              <input
                type="text"
                inputMode="search"
                data-testid="battle-library-search-input"
                value={listSearch}
                onChange={(e) => setListSearch(e.target.value)}
                placeholder={t('battleDetail.searchConfigsPlaceholder')}
                aria-label={t('battleDetail.searchConfigsPlaceholder')}
                className="h-9 w-full rounded-xl border border-transparent bg-bg-tertiary/70 pl-8 pr-7 text-xs text-text-primary placeholder:text-text-muted transition focus:border-accent/55 focus:bg-bg-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              />
              {listSearch && (
                <button
                  type="button"
                  aria-label={t('wiki.actions.clearSearch', '清空搜索')}
                  onClick={() => setListSearch('')}
                  className="absolute right-1 top-1/2 inline-flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-lg text-text-muted hover:text-text-primary"
                >
                  <X size={13} aria-hidden="true" />
                </button>
              )}
            </div>
          )}

          {/* Collection Filter Strip (only shown when collections exist, keeping drawer首屏 focused on the list) */}
          {(localCollections.length > 0 || subscribedCollections.length > 0) && (
            <div className="mb-2 border-b border-border/65 pb-2">
              <div
                role="group"
                aria-label={t('battleLibrary.collectionFilterAria')}
                className="flex flex-wrap items-center gap-1"
              >
                <button
                  type="button"
                  aria-pressed={activeCollection === null}
                  onClick={() => collectionsState.setActiveCollectionId(null)}
                  className={`inline-flex min-h-[28px] items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium transition-colors ${
                    activeCollection === null
                      ? 'accent-action shadow-xs'
                      : 'bg-bg-tertiary/65 text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                  }`}
                >
                  {t('ugc.collections.allBattles')} ({state.library.entries.length})
                </button>
                {localCollections.map((col) => (
                  <button
                    key={col.id}
                    type="button"
                    aria-pressed={activeCollection?.id === col.id}
                    onClick={() => collectionsState.setActiveCollectionId(col.id)}
                    className={`inline-flex min-h-[28px] items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium transition-colors ${
                      activeCollection?.id === col.id
                        ? 'accent-action shadow-xs'
                        : 'bg-bg-tertiary/65 text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                    }`}
                  >
                    <span className="max-w-[110px] truncate">{col.name}</span>
                    <span className="text-[10px] opacity-75">({col.entryIds.length})</span>
                  </button>
                ))}
                {subscribedCollections.map((col) => {
                  const hasUpd = Boolean(collectionsState.updatePreviews[col.id]?.hasUpdates);
                  return (
                    <button
                      key={col.id}
                      type="button"
                      aria-pressed={activeCollection?.id === col.id}
                      onClick={() => collectionsState.setActiveCollectionId(col.id)}
                      className={`inline-flex min-h-[28px] items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium transition-colors ${
                        activeCollection?.id === col.id
                          ? 'accent-action shadow-xs'
                          : 'bg-bg-tertiary/65 text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                      }`}
                    >
                      <GitBranch
                        size={11}
                        className={activeCollection?.id === col.id ? 'shrink-0' : 'shrink-0 text-accent'}
                      />
                      <span className="max-w-[110px] truncate">{col.name}</span>
                      <span className="text-[10px] opacity-75">({col.entryIds.length})</span>
                      {hasUpd && (
                        <span
                          aria-label={t('ugc.collections.hasUpdates')}
                          className="h-2 w-2 rounded-full bg-amber-500"
                        />
                      )}
                    </button>
                  );
                })}
                {subscribedCollections.length > 0 && (
                  <button
                    type="button"
                    className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-bg-tertiary/65 text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary"
                    onClick={() => void collectionsState.checkAllSubscriptionUpdates()}
                    aria-label={t('ugc.collections.checkAllUpdates')}
                    title={t('ugc.collections.checkAllUpdates')}
                  >
                    <RefreshCw size={11} />
                  </button>
                )}
              </div>
            </div>
          )}
          {servers.some(Boolean) && (
            <div
              role="group"
              aria-label={t('battleServerFilter')}
              className="fgaa-no-scrollbar mb-2 flex gap-1 overflow-x-auto pb-0.5"
            >
              {[null, ...servers.filter(Boolean)].map((server) => (
                <button
                  type="button"
                  key={server ?? 'all'}
                  className={`shrink-0 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                    activeServer === server
                      ? 'accent-action shadow-xs'
                      : 'bg-bg-tertiary/65 text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                  }`}
                  aria-pressed={activeServer === server}
                  onClick={() => setServerFilter(server)}
                >
                  {server === null ? t('allBattleServers') : serverLabel(server)}
                </button>
              ))}
            </div>
          )}
          {selecting && hiddenCheckedCount > 0 && (
            <p className="mb-2 text-xs text-text-secondary">
              {t('hiddenBattleSelection', { count: hiddenCheckedCount })}
            </p>
          )}
          {visibleEntries.map((entry, index) => {
            const cond = summarizeConditionalBattle(entry.data);
            const hasCondTurns = cond.state === 'ready' && cond.turnCount > 0;
            const hasCondIssues = cond.errorCount > 0 || cond.liveUnsupportedCount > 0;
            const rawCommand = String(entry.data.autoskill_cmd ?? '');
            const hasCommand = rawCommand.trim().length > 0;
            const readableCmdSummary = hasCommand ? formatSkillCommandSummary(rawCommand, t) : null;
            const subtitleText = readableCmdSummary
              ? readableCmdSummary
              : hasCommand
                ? rawCommand
                : hasCondTurns
                  ? cond.hasFlowControl
                    ? t('conditionalBattle.badgeSummary', {
                        turns: cond.turnCount,
                        branches: cond.branchCount,
                      })
                    : cond.hasCardPick
                      ? `${t('conditionalBattle.badgeTurns', { count: cond.turnCount })} · ${t('conditionalBattle.library.cardPickBadge', { count: cond.totalCardPicks })}`
                      : t('conditionalBattle.library.unifiedSummary')
                  : t('noCommand');
            const CondBadgeIcon = !cond.hasFlowControl && cond.hasCardPick ? Layers : GitBranch;
            const isActiveItem = selecting
              ? checkedIds.includes(entry.id)
              : entry.id === state.selectedId;
            return (
              <Fragment key={entry.id}>
                {activeServer === null &&
                  servers.length > 1 &&
                  (index === 0 || serverOf(visibleEntries[index - 1]) !== serverOf(entry)) && (
                    <h2 className="sticky top-0 z-10 bg-bg-secondary/95 px-2.5 py-1.5 text-[11px] font-semibold text-text-muted backdrop-blur-xs">
                      {serverLabel(serverOf(entry))}
                    </h2>
                  )}
                <div className="flex min-w-0 items-center gap-2">
                  {selecting && (
                    <CheckboxInput
                      aria-label={t('selectBattleNamed', {
                        name: String(entry.data.autoskill_name || t('newName')),
                      })}
                      checked={checkedIds.includes(entry.id)}
                      onChange={(event) =>
                        setCheckedIds((ids) =>
                          event.target.checked
                            ? [...ids, entry.id]
                            : ids.filter((id) => id !== entry.id),
                        )
                      }
                    />
                  )}
                  <button
                    type="button"
                    onClick={() =>
                      selecting
                        ? setCheckedIds((ids) =>
                            ids.includes(entry.id)
                              ? ids.filter((id) => id !== entry.id)
                              : [...ids, entry.id],
                          )
                        : (state.select(entry.id), android && setShellPage('battle'), closeGlobalDrawer())
                    }
                    aria-pressed={isActiveItem}
                    className={`mb-1 min-w-0 flex-1 w-full rounded-xl px-3 py-2.5 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                      isActiveItem
                        ? 'bg-accent/12 font-semibold text-accent ring-1 ring-accent/35'
                        : 'text-text-primary hover:bg-bg-hover/80'
                    }`}
                  >
                    <span className="flex min-w-0 items-center justify-between gap-1.5">
                      <span className="min-w-0 truncate">
                        {String(entry.data.autoskill_name || t('newName'))}
                      </span>
                      {hasCondTurns && (
                        <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-accent/30 bg-accent/10 px-1.5 py-0.5 text-[11px] font-medium leading-none text-accent">
                          <CondBadgeIcon size={11} className="shrink-0" aria-hidden="true" />
                          <span>{t('conditionalBattle.badgeTurns', { count: cond.turnCount })}</span>
                          {hasCondIssues && (
                            <span
                              className={`h-1.5 w-1.5 shrink-0 rounded-full ${cond.errorCount > 0 ? 'bg-error' : 'bg-warning'}`}
                              aria-hidden="true"
                            />
                          )}
                        </span>
                      )}
                    </span>
                    <span
                      className={`mt-1 block truncate text-text-muted ${
                        !readableCmdSummary && hasCommand ? 'font-mono text-[10px]' : 'text-[11px]'
                      }`}
                    >
                      {subtitleText}
                    </span>
                  </button>
                </div>
              </Fragment>
            );
          })}
        </aside>
  );
  return (
    <div className="h-full min-h-0 flex flex-col text-text-primary">
      <ConfirmDialog
        open={Boolean(deleting)}
        title={t('deleteBattle')}
        message={deleting ? t('deleteBattleMessage', { name: deleting.name }) : undefined}
        confirmText={t('confirmDeleteBattle')}
        cancelText={t('skill.cancel')}
        destructive
        confirmDisabled={state.blocked || state.loading || state.saving}
        onCancel={() => setDeleting(null)}
        onConfirm={() => {
          if (!deleting) return;
          state.removeMany(deleting.ids);
          setCheckedIds((ids) => ids.filter((id) => !deleting.ids.includes(id)));
          setDeleting(null);
        }}
      />
      {editing && selected && (
        <Suspense fallback={null}>
          <LazySkillEditor
            key={selected.id}
            name={field('autoskill_name')}
            command={field('autoskill_cmd')}
            configuration={selected.data}
            onChanged={(value) => state.update({ autoskill_cmd: value })}
            onUpdateConfig={state.update}
            onClose={closeEditor}
            onUndo={state.undo}
            onRedo={state.redo}
            canUndo={Boolean(state.undoStacks[selected.id]?.length)}
            canRedo={Boolean(state.redoStacks[selected.id]?.length)}
          />
        </Suspense>
      )}
      {!android && (
        <header
          data-testid="battle-library-desktop-header"
          className="flex flex-wrap items-center gap-2 border-b border-border/75 bg-bg-secondary/45 px-4 py-2"
        >
          <div className="mr-auto flex items-center gap-2">
            <h1 className="text-sm font-semibold text-text-primary">{t('battle')}</h1>
            <span className="rounded-full bg-bg-tertiary px-2 py-0.5 font-mono text-[11px] font-medium text-text-secondary tabular-nums">
              {state.library.entries.length}
            </span>
          </div>
          <span className="text-xs text-text-muted" role="status">
            {t(
              state.loading
                ? 'globals.loading'
                : state.dirty || state.recoveryDraft
                  ? 'unsaved'
                  : 'saved',
            )}
          </span>
          <button
            type="button"
            className={primaryButtonClass}
            disabled={state.blocked || state.saving || !state.dirty}
            onClick={state.save}
          >
            <Save size={15} />
            {t('save')}
          </button>
        </header>
      )}
      <input
        ref={fileInput}
        type="file"
        multiple
        disabled={state.blocked || importing}
        accept={
          '__FGAA_ANDROID__' in window
            ? 'application/json,application/octet-stream'
            : '.fga,.json'
        }
        className="hidden"
        aria-label={t('import')}
        onChange={async (event) => {
          const files = Array.from(event.target.files ?? []);
          event.target.value = '';
          if (!files.length || importing) return;
          setImporting(true);
          setImportError(null);
          const failures: string[] = [];
          try {
            for (const file of files) {
              try {
                if (file.size > 10 * 1024 * 1024) throw new Error('fileTooLarge');
                const text = await file.text();
                let importedAsArchive = false;
                try {
                  const parsed = JSON.parse(text) as { kind?: string };
                  if (parsed?.kind === 'fgaa.partyCollectionArchive') {
                    const archive = parsePartyCollectionArchive(text);
                    if (useBattleStore.getState().blocked) throw new Error('storageUnavailable');
                    const { collection } = await collectionsState.importCollectionArchive(archive);
                    setUgcStatusMessage(
                      t('battleLibrary.importedLocalCollection', {
                        name: collection.name,
                        count: collection.entryIds.length,
                      }),
                    );
                    importedAsArchive = true;
                  }
                } catch {
                  // Fall back to standard single .fga import
                }
                if (!importedAsArchive) {
                  if (file.size > 2 * 1024 * 1024) throw new Error('fileTooLarge');
                  const config = importFga(text);
                  if (useBattleStore.getState().blocked) throw new Error('storageUnavailable');
                  state.add(config);
                }
              } catch {
                failures.push(file.name);
              }
            }
            if (failures.length) {
              setImportError(
                t('importBatchFailure', {
                  imported: files.length - failures.length,
                  failed: failures.length,
                  files: failures.join('、'),
                }),
              );
            }
          } finally {
            setImporting(false);
          }
        }}
      />
      {ugcStatusMessage && (
        <div
          role="status"
          className="mx-4 mt-2 flex items-center justify-between gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300"
        >
          <span>{ugcStatusMessage}</span>
          <button type="button" onClick={() => setUgcStatusMessage(null)} className="underline">
            {t('battleLibrary.close')}
          </button>
        </div>
      )}
      {ugcErrorMessage && (
        <div
          role="alert"
          className="mx-4 mt-2 flex items-center justify-between gap-2 rounded-lg border border-error/40 bg-error/10 px-3 py-2 text-xs text-error"
        >
          <span>{ugcErrorMessage}</span>
          <button type="button" onClick={() => setUgcErrorMessage(null)} className="underline">
            {t('battleLibrary.close')}
          </button>
        </div>
      )}
      {activeCollection && (
        <div
          data-testid="battle-library-collection-banner"
          className="mx-4 mt-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-bg-secondary px-3.5 py-2.5 text-xs"
        >
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex flex-wrap items-center gap-1.5 font-semibold text-text-primary">
              {activeCollection.kind === 'github_repo_subscription' && (
                <GitBranch size={13} className="shrink-0 text-accent" />
              )}
              <span>{activeCollection.name}</span>
              <span className="rounded bg-bg-tertiary px-1.5 py-0.5 text-[10px] font-normal text-text-secondary">
                {t('battleLibrary.partyCount', { count: activeCollection.entryIds.length })}
              </span>
            </div>
            {activeCollection.description && (
              <div className="truncate text-text-secondary">{activeCollection.description}</div>
            )}
            {activeCollection.originUrl && (
              <div className="truncate text-[11px] text-text-muted">
                {t('ugc.collections.originReadonly')}：{activeCollection.originUrl}
              </div>
            )}
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {activeCollection.kind === 'github_repo_subscription' && (
              <button
                type="button"
                disabled={Boolean(collectionsState.checkingIds[activeCollection.id])}
                onClick={() => void handleCheckSubscriptionUpdate(activeCollection.id)}
                className="accent-action inline-flex min-h-[40px] sm:min-h-[34px] items-center justify-center gap-1.5 rounded-xl border border-transparent px-3 py-1.5 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-60"
              >
                <RefreshCw
                  size={13}
                  className={
                    collectionsState.checkingIds[activeCollection.id] ? 'animate-spin' : undefined
                  }
                />
                <span>{t('ugc.collections.checkUpdate')}</span>
              </button>
            )}
            <button
              type="button"
              className="inline-flex min-h-[40px] sm:min-h-[34px] items-center justify-center gap-1.5 rounded-xl border border-border bg-bg-primary px-3 py-1.5 text-xs font-medium text-text-primary transition-colors hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              onClick={() => setManagingCollectionId(activeCollection.id)}
            >
              <SlidersHorizontal size={13} aria-hidden="true" />
              <span>{t('ugc.collections.manageMembers')}</span>
            </button>
            <div ref={collectionMoreRef} className="relative">
              <button
                type="button"
                data-testid="battle-library-collection-more-btn"
                aria-haspopup="menu"
                aria-expanded={openMenu === 'collectionMore'}
                aria-label={t('battleLibraryMenu.collectionMoreAria')}
                title={t('battleLibraryMenu.collectionMoreAria')}
                className={`inline-flex h-10 w-10 sm:h-[34px] sm:w-[34px] items-center justify-center rounded-xl border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                  openMenu === 'collectionMore'
                    ? 'border-accent bg-accent/12 text-accent'
                    : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                }`}
                onClick={() =>
                  setOpenMenu((m) => (m === 'collectionMore' ? null : 'collectionMore'))
                }
              >
                <MoreHorizontal size={16} aria-hidden="true" />
              </button>
              {openMenu === 'collectionMore' && (
                <div
                  role="menu"
                  aria-label={t('battleLibraryMenu.collectionMoreAria')}
                  data-testid="battle-library-collection-more-menu"
                  className={`${menuPanelClass} w-52`}
                >
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="battle-library-collection-share-btn"
                    className={menuItemClass}
                    onClick={() => {
                      setOpenMenu(null);
                      setPlazaState({
                        kind: 'party',
                        tab: 'publish',
                        shareCollectionId: activeCollection.id,
                      });
                    }}
                  >
                    <Share2 size={14} className="shrink-0 text-text-secondary" aria-hidden="true" />
                    <span className="truncate">{t('ugc.collections.shareCollection')}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="battle-library-collection-export-archive-btn"
                    className={menuItemClass}
                    onClick={() => {
                      setOpenMenu(null);
                      void exportCollectionArchiveFile(activeCollection);
                    }}
                  >
                    <Download size={14} className="shrink-0 text-text-secondary" aria-hidden="true" />
                    <span className="truncate">{t('ugc.collections.exportArchive')}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="battle-library-collection-export-repo-btn"
                    className={menuItemClass}
                    onClick={() => {
                      setOpenMenu(null);
                      void exportCollectionRepoBundle(activeCollection);
                    }}
                  >
                    <Package size={14} className="shrink-0 text-text-secondary" aria-hidden="true" />
                    <span className="truncate">{t('ugc.collections.exportRepoBundle')}</span>
                  </button>
                  <div className="my-1 border-t border-border" role="separator" />
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="battle-library-collection-delete-btn"
                    className={destructiveMenuItemClass}
                    onClick={() => {
                      setOpenMenu(null);
                      setDeletingCollection(activeCollection);
                    }}
                  >
                    <Trash2 size={14} className="shrink-0" aria-hidden="true" />
                    <span className="truncate">{t('ugc.collections.deleteCollection')}</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
      {batchExportResult && (
        <p
          role={batchExportResult.failed.length ? 'alert' : 'status'}
          className="mx-4 mt-3 text-sm"
        >
          {t('exportBatchResult', {
            saved: batchExportResult.saved,
            failed: batchExportResult.failed.length,
          })}
          {batchExportResult.failed.length > 0 && ` ${batchExportResult.failed.join('、')}`}
        </p>
      )}
      {exportStatus && (
        <p role={exportStatus === 'failed' ? 'alert' : 'status'} className="mx-4 mt-3 text-sm">
          {t(exportStatus === 'saved' ? 'exportSaved' : 'exportFailed')}
        </p>
      )}
      {(state.error || importError) && (
        <div
          role="alert"
          className="m-4 rounded-md border border-border bg-bg-secondary p-3 text-sm"
        >
          {state.blocked ? t('loadFailed') : state.error && t('saveFailed')}
          {importError && t('importFailed', { message: importError })}
          {state.error && (
            <button
              type="button"
              className={`${button} ml-3`}
              disabled={state.loading || state.saving}
              onClick={state.retry}
            >
              {t('retry')}
            </button>
          )}
        </div>
      )}
      {state.recoveryDraft && (
        <div className="m-4 rounded-xl border border-border bg-bg-secondary p-4 text-sm">
          <p>{t('recoveryHint')}</p>
          <button
            type="button"
            className={`${button} mt-2`}
            disabled={state.blocked || state.loading}
            onClick={state.restoreDraft}
          >
            {t('restoreDraft')}
          </button>
        </div>
      )}
      <div className="flex-1 min-h-0 flex flex-col sm:flex-row">
        {android
          ? battleDrawerSlot && createPortal(navigation, battleDrawerSlot)
          : navigation}

        <main className="flex-1 min-w-0 overflow-y-auto p-3.5 sm:p-6 fga-config-surface">
          {!data ? (
            <div className="mx-auto max-w-md rounded-2xl border border-border bg-bg-secondary p-8 text-center space-y-4">
              <p className="text-sm text-text-secondary">{t('empty')}</p>
              {android && !drawerOpen && (
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <button
                    type="button"
                    className={primaryButtonClass}
                    disabled={state.blocked}
                    onClick={() => state.add(createDefaultBattleConfig())}
                  >
                    <Plus size={15} />
                    {t('new')}
                  </button>
                  <button
                    type="button"
                    className={button}
                    disabled={state.blocked || importing}
                    onClick={() => fileInput.current?.click()}
                  >
                    <Upload size={15} />
                    {t('import')}
                  </button>
                  <button
                    type="button"
                    className={button}
                    onClick={() => setPlazaState({ kind: 'party', tab: 'browse' })}
                  >
                    <Globe size={15} />
                    {t('ugc.collections.communityPlaza')}
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="mx-auto max-w-3xl space-y-4">
              <div
                data-testid="battle-library-detail-topbar"
                className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-border/80 bg-bg-secondary/95 px-3 py-2 shadow-[0_1px_2px_rgba(0,0,0,0.03)]"
              >
                {android ? (
                  <button
                    type="button"
                    data-testid="battle-library-mobile-switcher-btn"
                    aria-label={t('battleDetail.switchConfigAria')}
                    onClick={() => setDrawerOpen(true)}
                    className="flex min-h-[40px] min-w-0 flex-1 items-center gap-1.5 rounded-xl px-2 py-1 text-left transition-colors hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span className="truncate text-sm font-semibold text-text-primary">
                          {field('autoskill_name') || t('newName')}
                        </span>
                        <span className="shrink-0 rounded-full bg-bg-tertiary px-1.5 py-0.2 font-mono text-[10px] font-medium text-text-secondary">
                          {state.library.entries.length}
                        </span>
                        <ChevronDown
                          size={14}
                          className="shrink-0 text-text-muted"
                          aria-hidden="true"
                        />
                      </span>
                      {!state.dirty && !state.recoveryDraft && (
                        <span className="block text-[11px] text-text-muted" role="status">
                          {t(state.loading ? 'globals.loading' : 'saved')}
                        </span>
                      )}
                    </span>
                  </button>
                ) : (
                  <div className="min-w-0 flex-1 pl-1">
                    <div className="truncate text-sm font-semibold text-text-primary">
                      {field('autoskill_name') || t('newName')}
                    </div>
                  </div>
                )}
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    data-testid="battle-library-ai-diagnose-btn"
                    aria-label={t('battleAi.diagnoseButton')}
                    title={t('battleAi.diagnoseTooltip')}
                    className="inline-flex min-h-[40px] sm:min-h-[32px] items-center justify-center gap-1.5 rounded-xl border border-accent/35 bg-accent/10 px-2.5 py-1 text-xs font-semibold text-accent transition-colors hover:bg-accent/18 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    onClick={handleAskAiDiagnose}
                  >
                    <Sparkles size={14} className="shrink-0" />
                    <span>{t('battleAi.diagnoseButton')}</span>
                  </button>
                  <span className="mx-0.5 hidden h-4 w-px bg-border sm:inline-block" aria-hidden="true" />
                  <button
                    type="button"
                    aria-label={t('skill.undo')}
                    title={t('skill.undo')}
                    className="inline-flex h-10 w-10 sm:h-8 sm:w-8 items-center justify-center rounded-xl border border-transparent text-text-secondary transition-colors enabled:hover:bg-bg-hover enabled:hover:text-text-primary disabled:opacity-35"
                    disabled={!state.undoStacks[selected!.id]?.length}
                    onClick={state.undo}
                  >
                    <Undo2 size={16} />
                  </button>
                  <button
                    type="button"
                    aria-label={t('skill.redo')}
                    title={t('skill.redo')}
                    className="inline-flex h-10 w-10 sm:h-8 sm:w-8 items-center justify-center rounded-xl border border-transparent text-text-secondary transition-colors enabled:hover:bg-bg-hover enabled:hover:text-text-primary disabled:opacity-35"
                    disabled={!state.redoStacks[selected!.id]?.length}
                    onClick={state.redo}
                  >
                    <Redo2 size={16} />
                  </button>
                  <span className="mx-0.5 h-4 w-px bg-border" aria-hidden="true" />
                  <div ref={detailMoreRef} className="relative">
                    <button
                      type="button"
                      data-testid="battle-library-detail-more-btn"
                      aria-haspopup="menu"
                      aria-expanded={openMenu === 'detailMore'}
                      aria-label={t('battleLibraryMenu.detailMoreAria')}
                      title={t('battleLibraryMenu.detailMoreAria')}
                      className={`inline-flex h-10 w-10 sm:h-8 sm:w-8 items-center justify-center rounded-xl border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                        openMenu === 'detailMore'
                          ? 'border-accent bg-accent/12 text-accent'
                          : 'border-transparent text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                      }`}
                      onClick={() => setOpenMenu((m) => (m === 'detailMore' ? null : 'detailMore'))}
                    >
                      <MoreHorizontal size={16} aria-hidden="true" />
                    </button>
                    {openMenu === 'detailMore' && (
                      <div
                        role="menu"
                        aria-label={t('battleLibraryMenu.detailMoreAria')}
                        data-testid="battle-library-detail-more-menu"
                        className={`${menuPanelClass} w-48`}
                      >
                        <button
                          type="button"
                          role="menuitem"
                          data-testid="battle-library-detail-copy-btn"
                          className={menuItemClass}
                          onClick={() => {
                            setOpenMenu(null);
                            state.add({
                              ...data,
                              autoskill_name: `${field('autoskill_name')} (${t('copy')})`,
                            });
                          }}
                        >
                          <Copy size={15} className="shrink-0 text-text-secondary" aria-hidden="true" />
                          <span className="truncate">{t('copy')}</span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          data-testid="battle-library-detail-share-btn"
                          className={menuItemClass}
                          onClick={() => {
                            setOpenMenu(null);
                            setPlazaState({ kind: 'party', tab: 'publish', sharePartyId: selected!.id });
                          }}
                        >
                          <Share2 size={15} className="shrink-0 text-text-secondary" aria-hidden="true" />
                          <span className="truncate">{t('ugc.collections.shareParty')}</span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          data-testid="battle-library-detail-export-btn"
                          disabled={exporting}
                          className={menuItemClass}
                          onClick={() => {
                            setOpenMenu(null);
                            void exportSelected();
                          }}
                        >
                          <Download size={15} className="shrink-0 text-text-secondary" aria-hidden="true" />
                          <span className="truncate">{t('export')}</span>
                        </button>
                        <div className="my-1 border-t border-border" role="separator" />
                        <button
                          type="button"
                          role="menuitem"
                          data-testid="battle-library-detail-delete-btn"
                          disabled={state.blocked || state.loading || state.saving}
                          className={destructiveMenuItemClass}
                          onClick={() => {
                            setOpenMenu(null);
                            setDeleting({
                              ids: [selected!.id],
                              name: field('autoskill_name') || t('newName'),
                            });
                          }}
                        >
                          <Trash2 size={15} className="shrink-0" aria-hidden="true" />
                          <span className="truncate">{t('deleteBattle')}</span>
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </div>
              <div className="flex flex-col gap-4">
                <BattleSettings
                  key={`settings-${selected!.id}`}
                  data={data}
                  onChanged={state.update}
                  onOpenSkills={openEditor}
                  includeIdentityBasics
                />
              </div>
              <p className="px-1 pb-2 text-xs text-text-muted">{t('localStorage')}</p>
            </div>
          )}
        </main>
      </div>
      {/* Phase 3 UGC Modals */}
      {showCreateCollection && (
        <ConfigSubpage
          compact
          title={t('ugc.collections.newCollection')}
          onClose={() => setShowCreateCollection(false)}
          footer={
            <>
              <button
                type="button"
                className={button}
                onClick={() => setShowCreateCollection(false)}
              >
                {t('skill.cancel')}
              </button>
              <button
                type="button"
                className={primaryButtonClass}
                disabled={!newCollectionName.trim()}
                onClick={async () => {
                  const created = await collectionsState.createLocalCollection({
                    name: newCollectionName,
                    description: newCollectionDesc,
                    entryIds: selecting && checkedIds.length > 0 ? checkedIds : [],
                  });
                  collectionsState.setActiveCollectionId(created.id);
                  setShowCreateCollection(false);
                  if (selecting) {
                    setSelecting(false);
                    setCheckedIds([]);
                  }
                }}
              >
                {t('preferences.confirm')}
              </button>
            </>
          }
        >
          <div className="p-4 space-y-3 text-xs">
            <div className="space-y-1">
              <label className="block text-text-secondary">
                {t('battleLibrary.collectionNameLabel')}
              </label>
              <input
                type="text"
                value={newCollectionName}
                onChange={(e) => setNewCollectionName(e.target.value)}
                placeholder={t('battleLibrary.collectionNamePlaceholder')}
                className={`${formInputClass} w-full rounded-lg bg-bg-primary py-2`}
              />
            </div>
            <div className="space-y-1">
              <label className="block text-text-secondary">
                {t('battleLibrary.collectionDescLabel')}
              </label>
              <textarea
                rows={2}
                value={newCollectionDesc}
                onChange={(e) => setNewCollectionDesc(e.target.value)}
                className={`${formInputClass} w-full rounded-lg bg-bg-primary py-2`}
              />
            </div>
            {selecting && checkedIds.length > 0 && (
              <p className="text-text-muted">
                {t('battleLibrary.collectionAutoInclude', { count: checkedIds.length })}
              </p>
            )}
          </div>
        </ConfigSubpage>
      )}

      {managingCollectionId && (() => {
        const col = collectionsState.collections.find((c) => c.id === managingCollectionId);
        if (!col) return null;
        const memberSet = new Set(col.entryIds);
        const byId = new Map(state.library.entries.map((e) => [e.id, e]));
        const nonMembers = state.library.entries.filter((e) => !memberSet.has(e.id));
        return (
          <ConfigSubpage
            title={`${t('ugc.collections.manageMembers')} · ${col.name}`}
            onClose={() => setManagingCollectionId(null)}
            footer={
              <>
                <button
                  type="button"
                  className={button}
                  onClick={async () => {
                    const dup = await collectionsState.duplicateCollectionAsLocal(col.id);
                    if (dup) collectionsState.setActiveCollectionId(dup.id);
                    setManagingCollectionId(null);
                  }}
                >
                  <Copy size={13} />
                  <span>{t('ugc.collections.duplicateLocal')}</span>
                </button>
                <button
                  type="button"
                  className={primaryButtonClass}
                  onClick={() => setManagingCollectionId(null)}
                >
                  {t('catalog.done')}
                </button>
              </>
            }
          >
            <div className="p-4 max-w-2xl mx-auto space-y-4 text-xs">
              <div className="space-y-2">
                <div className="font-semibold text-text-primary">
                  {t('battleLibrary.collectionMembersHeading', { count: col.entryIds.length })}
                </div>
                {col.entryIds.map((eid, idx) => {
                  const entry = byId.get(eid);
                  if (!entry) return null;
                  return (
                    <div
                      key={eid}
                      className="flex items-center justify-between gap-2 rounded-lg border border-border bg-bg-secondary px-3 py-2"
                    >
                      <span className="truncate font-medium">
                        {String(entry.data.autoskill_name || t('newName'))}
                      </span>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={idx === 0}
                          aria-label={t('formation.workspace.turns.moveUp')}
                          title={t('formation.workspace.turns.moveUp')}
                          onClick={() => void collectionsState.reorderCollectionEntry(col.id, eid, 'up')}
                          className={button}
                        >
                          <ArrowUp size={12} />
                        </button>
                        <button
                          type="button"
                          disabled={idx === col.entryIds.length - 1}
                          aria-label={t('formation.workspace.turns.moveDown')}
                          title={t('formation.workspace.turns.moveDown')}
                          onClick={() =>
                            void collectionsState.reorderCollectionEntry(col.id, eid, 'down')
                          }
                          className={button}
                        >
                          <ArrowDown size={12} />
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            void collectionsState.removeEntriesFromCollection(col.id, [eid], false)
                          }
                          className={button}
                        >
                          {t('battleLibrary.removeFromCollection')}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
              {nonMembers.length > 0 && (
                <div className="space-y-2">
                  <div className="font-semibold text-text-primary">
                    {t('battleLibrary.addExistingToCollection')}
                  </div>
                  <div className="max-h-48 overflow-y-auto space-y-1">
                    {nonMembers.map((entry) => (
                      <div
                        key={entry.id}
                        className="flex items-center justify-between gap-2 rounded-lg border border-border bg-bg-primary px-3 py-1.5"
                      >
                        <span className="truncate">
                          {String(entry.data.autoskill_name || t('newName'))}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            void collectionsState.addEntriesToCollection(col.id, [entry.id])
                          }
                          className={button}
                        >
                          <Plus size={12} />
                          <span>{t('battleLibrary.add')}</span>
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </ConfigSubpage>
        );
      })()}

      <ConfirmDialog
        open={Boolean(deletingCollection)}
        title={t('ugc.collections.deleteCollection')}
        message={
          deletingCollection
            ? t('battleLibrary.deleteCollectionPrompt', { name: deletingCollection.name })
            : undefined
        }
        cancelText={t('skill.cancel')}
        secondaryConfirmText={t('ugc.collections.deleteDissolveOnly')}
        confirmText={t('ugc.collections.deleteWithExclusive')}
        destructive
        onCancel={() => setDeletingCollection(null)}
        onSecondaryConfirm={() => {
          if (!deletingCollection) return;
          void collectionsState.deleteCollection(deletingCollection.id, 'dissolve_only');
          setDeletingCollection(null);
        }}
        onConfirm={() => {
          if (!deletingCollection) return;
          void collectionsState.deleteCollection(
            deletingCollection.id,
            'delete_exclusive_entries',
          );
          setDeletingCollection(null);
        }}
      />

      {repoModalState && (
        <Suspense fallback={null}>
          <LazyCollectionRepoSubscribeModal
            mode={repoModalState.mode}
            initialUrl={repoModalState.initialUrl}
            discussionUrl={repoModalState.discussionUrl}
            collectionId={repoModalState.collectionId}
            updatePreview={
              repoModalState.collectionId
                ? collectionsState.updatePreviews[repoModalState.collectionId] ?? null
                : null
            }
            onClose={() => setRepoModalState(null)}
            onCompleted={(colId) => {
              collectionsState.setActiveCollectionId(colId);
              setUgcStatusMessage(
                repoModalState.mode === 'subscribe'
                  ? t('battleLibrary.repoSubscribed')
                  : t('battleLibrary.repoUpdated'),
              );
            }}
          />
        </Suspense>
      )}

      {plazaState && (
        <Suspense fallback={null}>
          <LazyUgcPlazaModal
            kind={plazaState.kind}
            initialTab={plazaState.tab}
            initialQuery={plazaState.initialQuery}
            initialRegion={plazaState.initialRegion}
            initialShareParty={
              plazaState.sharePartyId
                ? state.library.entries.find((e) => e.id === plazaState.sharePartyId) ?? null
                : null
            }
            initialShareCollection={
              plazaState.shareCollectionId
                ? collectionsState.collections.find((c) => c.id === plazaState.shareCollectionId) ??
                  null
                : null
            }
            onClose={() => setPlazaState(null)}
            onSubscribePartyRepo={(repoRef: GitHubRepoRef, discussionUrl: string) => {
              setRepoModalState({
                mode: 'subscribe',
                initialUrl: repoRef.canonicalUrl,
                discussionUrl,
              });
            }}
          />
        </Suspense>
      )}

      {android && (
        <SettingsStickySaveBar
          dirty={state.dirty}
          saving={state.saving}
          isError={Boolean(state.error)}
          statusText={
            state.dirty || state.recoveryDraft
              ? t('unsaved')
              : state.error
                ? t('saveFailed')
                : undefined
          }
          saveLabel={t('save')}
          onSave={state.save}
        />
      )}

      {chaldeaTeamsOpen && (
        <ModalDialog
          open={chaldeaTeamsOpen}
          onClose={() => setChaldeaTeamsOpen(false)}
          ariaLabel={t('laplace.teams.title')}
          zIndexClass="z-50"
          mobileVariant="sheet"
          panelClassName="h-[92dvh] max-h-[92dvh] max-w-6xl bg-bg-primary sm:h-[90vh] sm:max-h-[90vh]"
        >
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <Suspense fallback={null}>
              <LazyChaldeaTeamsSearchPage
                region={defaultNewRegion}
                onClose={() => setChaldeaTeamsOpen(false)}
                onReplayTeamInVerticalEditor={() => {
                  setChaldeaTeamsOpen(false);
                  setLaplaceReplayOpen(true);
                }}
                onImportDraftToLibrary={(draft) => {
                  state.add(draft);
                  setChaldeaTeamsOpen(false);
                }}
              />
            </Suspense>
          </div>
        </ModalDialog>
      )}

      {laplaceReplayOpen && (
        <Suspense fallback={null}>
          <LazyLaplaceVerticalEditor
            asModal
            onClose={() => setLaplaceReplayOpen(false)}
            onSaveExtendedDraft={(draft) => {
              state.add(draft);
              setLaplaceReplayOpen(false);
            }}
          />
        </Suspense>
      )}

      {paretoOpen && (
        <Suspense fallback={null}>
          <LazyParetoComparisonModal
            open={paretoOpen}
            onClose={() => setParetoOpen(false)}
            entries={state.library.entries}
          />
        </Suspense>
      )}
    </div>
  );
}
