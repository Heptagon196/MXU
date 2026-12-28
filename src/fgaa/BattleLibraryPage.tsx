import { createPortal } from 'react-dom';
import { CheckboxInput, formButtonClass, formInputClass, primaryButtonClass } from '@/components/FormControls';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Fragment, lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowDown,
  ArrowUp,
  BarChart3,
  Copy,
  Download,
  FlaskConical,
  FolderPlus,
  GitBranch,
  Globe,
  Layers,
  Package,
  Plus,
  Redo2,
  RefreshCw,
  Save,
  Share2,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Undo2,
  Upload,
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
import { BattleIdentity } from './BattleIdentity';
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
import { PartyNavigationPanel } from './navigation/PartyNavigationPanel';
import type { NavRegion } from './navigation/types';
import { ModalDialog } from '@/components/ui/Modal';

const LazyNavigationAuthoringModal = lazy(() =>
  import('./navigation/NavigationAuthoringModal').then((m) => ({
    default: m.NavigationAuthoringModal,
  })),
);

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

export function BattleLibraryPage({ active: _active = true }: { active?: boolean }) {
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
    kind?: 'party_collection' | 'navigation_pack_collection';
    initialUrl?: string;
    initialQuestKeyFilter?: string | null;
    discussionUrl?: string | null;
    collectionId?: string;
  } | null>(null);
  const [plazaState, setPlazaState] = useState<{
    kind: 'party' | 'navigation';
    tab: 'browse' | 'publish';
    sharePartyId?: string;
    shareCollectionId?: string;
    initialQuery?: string;
    initialQuestKey?: string | null;
    initialRegion?: UgcRegion | null;
    initialPublishNavFilePath?: string | null;
  } | null>(null);
  const [navAuthoringState, setNavAuthoringState] = useState<{
    entryMode: 'current_party' | 'chapter_batch';
    questKey?: string;
    region: NavRegion;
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
  const visibleEntries = sortedEntries.filter(
    (entry) => activeServer === null || serverOf(entry) === activeServer,
  );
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
    if (android) {
      closeGlobalDrawer();
    }
    openModal();
  };

  const managementActions = <>
        <button
          type="button"
          className={button}
          disabled={state.blocked}
          onClick={() => {
            state.add(createDefaultBattleConfig());
            if (android) {
              setShellPage('battle');
              closeGlobalDrawer();
            }
          }}
        >
          <Plus size={15} />
          {t('new')}
        </button>
        <button
          type="button"
          className={button}
          disabled={state.blocked || importing}
          onClick={() => {
            if (android) {
              setShellPage('battle');
              closeGlobalDrawer();
            }
            fileInput.current?.click();
          }}
        >
          <Upload size={15} />
          {t('import')}
        </button>
        <button
          type="button"
          data-testid="battle-library-search-chaldea-teams-btn"
          className={button}
          onClick={() => closeDrawerThenOpen(() => setChaldeaTeamsOpen(true))}
        >
          <FlaskConical size={15} />
          <span>{t('laplace.teams.title')}</span>
        </button>
        <button
          type="button"
          data-testid="battle-library-pareto-btn"
          className={button}
          onClick={() => closeDrawerThenOpen(() => setParetoOpen(true))}
        >
          <BarChart3 size={15} />
          <span>{t('telemetry.pareto.buttonLabel')}</span>
        </button>
  </>;
  const navigation = (
        <aside className={android ? "p-2" : "max-h-48 sm:max-h-none sm:w-64 shrink-0 overflow-y-auto border-b sm:border-b-0 sm:border-r border-border p-2"}>
          <div className={android ? "mb-2 grid grid-cols-2 gap-1.5" : "mb-2 flex flex-wrap gap-2"}>
            {android && managementActions}
            <button
              type="button"
              className={button}
              disabled={
                exporting ||
                state.blocked ||
                !(selecting ? checkedEntries.length : state.library.entries.length)
              }
              onClick={exportBatch}
            >
              <Download size={15} />
              {t(selecting ? 'exportSelectedBattles' : 'exportAllBattles')}
            </button>
            <button
              type="button"
              className={button}
              disabled={!state.library.entries.length}
              aria-pressed={selecting}
              onClick={() => {
                setSelecting(!selecting);
                setCheckedIds([]);
              }}
            >
              {t(selecting ? 'finishBattleSelection' : 'selectBattles')}
            </button>
            {selecting && (
              <>
                <button
                  type="button"
                  className={button}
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
                  className={button}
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
                  {t('deleteSelectedBattles', { count: checkedEntries.length })}
                </button>
              </>
            )}
          </div>
          {/* Phase 3: UGC Collections & Plaza Strip */}
          <div className="mb-2 space-y-1.5 border-b border-border pb-2">
            <div className={android ? "grid grid-cols-2 gap-1.5" : "flex flex-wrap gap-1"}>
              <button
                type="button"
                className={`${button} text-xs ${android ? 'justify-center' : ''}`}
                onClick={() =>
                  closeDrawerThenOpen(() => {
                    setNewCollectionName('');
                    setNewCollectionDesc('');
                    setShowCreateCollection(true);
                  })
                }
              >
                <FolderPlus size={13} />
                <span>
                  {selecting && checkedIds.length > 0
                    ? t('ugc.collections.createFromSelected', { count: checkedIds.length })
                    : t('ugc.collections.newCollection')}
                </span>
              </button>
              <button
                type="button"
                className={`${button} text-xs ${android ? 'justify-center' : ''}`}
                onClick={() => closeDrawerThenOpen(() => setRepoModalState({ mode: 'subscribe' }))}
              >
                <GitBranch size={13} />
                <span>{t('ugc.collections.subscribeRepo')}</span>
              </button>
              <button
                type="button"
                className={`${button} text-xs ${android ? 'col-span-2 justify-center' : ''}`}
                onClick={() =>
                  closeDrawerThenOpen(() => setPlazaState({ kind: 'party', tab: 'browse' }))
                }
              >
                <Globe size={13} />
                <span>{t('ugc.collections.communityPlaza')}</span>
              </button>
            </div>
            {(localCollections.length > 0 || subscribedCollections.length > 0) && (
              <div
                role="group"
                aria-label={t('battleLibrary.collectionFilterAria')}
                className="flex flex-wrap items-center gap-1"
              >
                <button
                  type="button"
                  aria-pressed={activeCollection === null}
                  onClick={() => collectionsState.setActiveCollectionId(null)}
                  className={`${button} text-xs ${activeCollection === null ? 'bg-bg-active text-accent' : ''}`}
                >
                  {t('ugc.collections.allBattles')} ({state.library.entries.length})
                </button>
                {localCollections.map((col) => (
                  <button
                    key={col.id}
                    type="button"
                    aria-pressed={activeCollection?.id === col.id}
                    onClick={() => collectionsState.setActiveCollectionId(col.id)}
                    className={`${button} text-xs ${activeCollection?.id === col.id ? 'bg-bg-active text-accent' : ''}`}
                  >
                    <span className="max-w-[110px] truncate">{col.name}</span>
                    <span className="text-[10px] opacity-70">({col.entryIds.length})</span>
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
                      className={`${button} text-xs ${activeCollection?.id === col.id ? 'bg-bg-active text-accent' : ''}`}
                    >
                      <GitBranch size={11} className="shrink-0 text-accent" />
                      <span className="max-w-[110px] truncate">{col.name}</span>
                      <span className="text-[10px] opacity-70">({col.entryIds.length})</span>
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
                    className={`${button} text-xs`}
                    onClick={() => void collectionsState.checkAllSubscriptionUpdates()}
                    aria-label={t('ugc.collections.checkAllUpdates')}
                    title={t('ugc.collections.checkAllUpdates')}
                  >
                    <RefreshCw size={11} />
                  </button>
                )}
              </div>
            )}
          </div>
          {servers.some(Boolean) && (
            <div
              role="group"
              aria-label={t('battleServerFilter')}
              className="mb-2 flex gap-1 overflow-x-auto pb-1"
            >
              {[null, ...servers.filter(Boolean)].map((server) => (
                <button
                  type="button"
                  key={server ?? 'all'}
                  className={`${button} shrink-0 ${activeServer === server ? 'bg-bg-active text-accent' : ''}`}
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
            const subtitleText = hasCommand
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
            return (
              <Fragment key={entry.id}>
                {activeServer === null &&
                  servers.length > 1 &&
                  (index === 0 || serverOf(visibleEntries[index - 1]) !== serverOf(entry)) && (
                    <h2 className="sticky top-0 z-10 bg-bg-secondary px-3 py-2 text-xs font-semibold text-text-secondary">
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
                    aria-pressed={
                      selecting ? checkedIds.includes(entry.id) : entry.id === state.selectedId
                    }
                    className={`mb-1 min-w-0 flex-1 w-full rounded-md px-3 py-3 text-left text-sm ${(selecting ? checkedIds.includes(entry.id) : entry.id === state.selectedId) ? 'bg-bg-active text-accent' : 'hover:bg-bg-hover'}`}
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
                      className={`mt-1 block truncate text-text-muted ${hasCommand ? 'font-mono text-[10px]' : 'text-[11px]'}`}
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
        <header className="flex flex-wrap items-center gap-2 border-b border-border bg-bg-secondary/60 px-4 py-2.5">
          <h1 className="mr-auto text-base font-semibold">{t('battle')}</h1>
          <span className="text-xs text-text-muted" role="status">
            {t(
              state.loading
                ? 'globals.loading'
                : state.dirty || state.recoveryDraft
                  ? 'unsaved'
                  : 'saved',
            )}
          </span>
          {managementActions}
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
        <div className="mx-4 mt-2 rounded-xl border border-border bg-bg-secondary px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex flex-wrap items-center gap-1.5 font-semibold text-text-primary">
              {activeCollection.kind === 'github_repo_subscription' && (
                <GitBranch size={13} className="text-accent shrink-0" />
              )}
              <span>{activeCollection.name}</span>
              <span className="rounded bg-bg-tertiary px-1.5 py-0.5 text-[10px] font-normal text-text-secondary">
                {t('battleLibrary.partyCount', { count: activeCollection.entryIds.length })}
              </span>
            </div>
            {activeCollection.description && (
              <div className="text-text-secondary truncate">{activeCollection.description}</div>
            )}
            {activeCollection.originUrl && (
              <div className="text-[11px] text-text-muted truncate">
                {t('ugc.collections.originReadonly')}：{activeCollection.originUrl}
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {activeCollection.kind === 'github_repo_subscription' && (
              <button
                type="button"
                disabled={Boolean(collectionsState.checkingIds[activeCollection.id])}
                onClick={() => void handleCheckSubscriptionUpdate(activeCollection.id)}
                className={primaryButtonClass}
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
              className={button}
              onClick={() => setManagingCollectionId(activeCollection.id)}
            >
              <SlidersHorizontal size={13} />
              <span>{t('ugc.collections.manageMembers')}</span>
            </button>
            <button
              type="button"
              className={button}
              onClick={() => void exportCollectionArchiveFile(activeCollection)}
            >
              <Download size={13} />
              <span>{t('ugc.collections.exportArchive')}</span>
            </button>
            <button
              type="button"
              className={button}
              onClick={() => void exportCollectionRepoBundle(activeCollection)}
            >
              <Package size={13} />
              <span>{t('ugc.collections.exportRepoBundle')}</span>
            </button>
            <button
              type="button"
              className={button}
              onClick={() =>
                setPlazaState({ kind: 'party', tab: 'publish', shareCollectionId: activeCollection.id })
              }
            >
              <Share2 size={13} />
              <span>{t('ugc.collections.shareCollection')}</span>
            </button>
            <button
              type="button"
              className="inline-flex min-h-[40px] sm:min-h-0 items-center gap-1 rounded-lg border border-error/30 px-2.5 py-1 text-xs text-error hover:bg-error/10"
              onClick={() => setDeletingCollection(activeCollection)}
            >
              <Trash2 size={13} />
              <span>{t('ugc.collections.deleteCollection')}</span>
            </button>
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
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-border bg-bg-secondary px-3 py-2">
                <div className="min-w-0 flex-1 pl-1">
                  <div className="truncate text-sm font-semibold text-text-primary">
                    {field('autoskill_name') || t('newName')}
                  </div>
                  {android && !state.dirty && !state.recoveryDraft && (
                    <div className="text-[11px] text-text-muted" role="status">
                      {t(state.loading ? 'globals.loading' : 'saved')}
                    </div>
                  )}
                </div>
                <div className="flex flex-wrap shrink-0 items-center gap-1">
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
                  <button
                    type="button"
                    aria-label={t('copy')}
                    title={t('copy')}
                    className="inline-flex h-10 w-10 sm:h-8 sm:w-auto sm:px-2.5 items-center justify-center gap-1.5 rounded-xl border border-transparent text-xs font-medium text-text-secondary transition-colors enabled:hover:bg-bg-hover enabled:hover:text-text-primary"
                    onClick={() =>
                      state.add({
                        ...data,
                        autoskill_name: `${field('autoskill_name')} (${t('copy')})`,
                      })
                    }
                  >
                    <Copy size={15} />
                    <span className="hidden sm:inline">{t('copy')}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={t('ugc.collections.shareParty')}
                    title={t('ugc.collections.shareParty')}
                    className="inline-flex h-10 w-10 sm:h-8 sm:w-auto sm:px-2.5 items-center justify-center gap-1.5 rounded-xl border border-transparent text-xs font-medium text-text-secondary transition-colors enabled:hover:bg-bg-hover enabled:hover:text-text-primary"
                    onClick={() =>
                      setPlazaState({ kind: 'party', tab: 'publish', sharePartyId: selected!.id })
                    }
                  >
                    <Share2 size={15} />
                    <span className="hidden sm:inline">{t('ugc.collections.shareParty')}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={t('export')}
                    title={t('export')}
                    className="inline-flex h-10 w-10 sm:h-8 sm:w-auto sm:px-2.5 items-center justify-center gap-1.5 rounded-xl border border-transparent text-xs font-medium text-text-secondary transition-colors enabled:hover:bg-bg-hover enabled:hover:text-text-primary disabled:opacity-35"
                    disabled={exporting}
                    onClick={exportSelected}
                  >
                    <Download size={15} />
                    <span className="hidden sm:inline">{t('export')}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={t('deleteBattle')}
                    title={t('deleteBattle')}
                    className="inline-flex h-10 w-10 sm:h-8 sm:w-auto sm:px-2.5 items-center justify-center gap-1.5 rounded-xl border border-transparent text-xs font-medium text-error transition-colors enabled:hover:bg-error/10 disabled:opacity-35"
                    disabled={state.blocked || state.loading || state.saving}
                    onClick={() =>
                      setDeleting({
                        ids: [selected!.id],
                        name: field('autoskill_name') || t('newName'),
                      })
                    }
                  >
                    <Trash2 size={15} />
                    <span className="hidden sm:inline">{t('deleteBattle')}</span>
                  </button>
                </div>
              </div>
              <BattleIdentity
                key={selected!.id}
                data={data}
                onChanged={state.update}
                onOpenSkills={openEditor}
              />
              <PartyNavigationPanel
                key={`nav-${selected!.id}`}
                entryId={selected!.id}
                data={data}
                onSearchPlaza={(qk, reg) =>
                  setPlazaState({
                    kind: 'navigation',
                    tab: 'browse',
                    initialQuery: qk,
                    initialQuestKey: qk,
                    initialRegion: reg,
                  })
                }
                onOpenAuthoring={(params) =>
                  setNavAuthoringState({
                    entryMode: params.entryMode,
                    questKey: params.questKey,
                    region: params.region,
                  })
                }
              />
              <div className="space-y-4">
                <BattleSettings key={selected!.id} data={data} onChanged={state.update} />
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
            kind={repoModalState.kind ?? 'party_collection'}
            initialUrl={repoModalState.initialUrl}
            initialQuestKeyFilter={repoModalState.initialQuestKeyFilter}
            discussionUrl={repoModalState.discussionUrl}
            collectionId={repoModalState.collectionId}
            updatePreview={
              repoModalState.collectionId
                ? collectionsState.updatePreviews[repoModalState.collectionId] ?? null
                : null
            }
            onClose={() => setRepoModalState(null)}
            onCompleted={(colId) => {
              if ((repoModalState.kind ?? 'party_collection') === 'party_collection') {
                collectionsState.setActiveCollectionId(colId);
                setUgcStatusMessage(
                  repoModalState.mode === 'subscribe'
                    ? t('battleLibrary.repoSubscribed')
                    : t('battleLibrary.repoUpdated'),
                );
              }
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
            initialQuestKey={plazaState.initialQuestKey}
            initialRegion={plazaState.initialRegion}
            initialPublishNavFilePath={plazaState.initialPublishNavFilePath}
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
                kind: 'party_collection',
                initialUrl: repoRef.canonicalUrl,
                discussionUrl,
              });
            }}
            onSubscribeNavigationRepo={(repoRef: GitHubRepoRef, discussionUrl: string) => {
              setRepoModalState({
                mode: 'subscribe',
                kind: 'navigation_pack_collection',
                initialUrl: repoRef.canonicalUrl,
                initialQuestKeyFilter: plazaState.initialQuestKey ?? null,
                discussionUrl,
              });
            }}
            onInstalledNavigationPack={() => {
              // User Story 1: close plaza and return immediately to the SAME party ready to auto-locate!
              setPlazaState(null);
            }}
          />
        </Suspense>
      )}

      {navAuthoringState && (
        <Suspense fallback={null}>
          <LazyNavigationAuthoringModal
            open={Boolean(navAuthoringState)}
            initialEntryMode={navAuthoringState.entryMode}
            initialRegion={navAuthoringState.region}
            initialQuestKey={navAuthoringState.questKey ?? null}
            onClose={() => setNavAuthoringState(null)}
            onPublishExportedPack={(exported) => {
              setNavAuthoringState(null);
              setPlazaState({
                kind: 'navigation',
                tab: 'publish',
                initialPublishNavFilePath: exported.outputZipPath,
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
