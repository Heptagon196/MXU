import { createPortal } from 'react-dom';
import { primaryButtonClass } from '@/components/FormControls';
import { formButtonClass } from '@/components/FormControls';
import { Fragment, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowDown,
  ArrowUp,
  Copy,
  Download,
  FolderPlus,
  GitBranch,
  Globe,
  Package,
  Plus,
  Redo2,
  RefreshCw,
  Save,
  Share2,
  SlidersHorizontal,
  Trash2,
  Undo2,
  Upload,
} from 'lucide-react';
import { SettingsStickySaveBar } from '@/components/settings/SettingsPrimitives';
import { useAppStore } from '@/stores/appStore';
import { resolveActiveProfileScope } from './ai/profileScopeResolver';
import type { ChaldeaRegion } from './chaldeaConfig';
import { useShellNavigationStore } from './shellNavigationStore';
import { BattleIdentity } from './BattleIdentity';
import { exportFga, importFga } from './battleLibrary';
import { useBattleStore } from './battleStore';
import { SkillEditor } from './SkillEditor';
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
import { CollectionRepoSubscribeModal } from './ugc/CollectionRepoSubscribeModal';
import { UgcPlazaModal } from './ugc/UgcPlazaModal';
import type { BattleCollectionRecord, GitHubRepoRef } from './ugc/types';

const button = formButtonClass;
const serverOrder = ['', 'En', 'En BFGO', 'Jp', 'Jp BFGO', 'Cn', 'Tw', 'Kr'];

export function BattleLibraryPage({ active: _active = true }: { active?: boolean }) {
  const { t } = useTranslation('fgaa');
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
    initialUrl?: string;
    discussionUrl?: string | null;
    collectionId?: string;
  } | null>(null);
  const [plazaState, setPlazaState] = useState<{
    tab: 'browse' | 'publish';
    sharePartyId?: string;
    shareCollectionId?: string;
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
      setUgcStatusMessage(`已导出脱敏合集归档（共 ${members.length} 队）`);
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
      setUgcStatusMessage(`已导出 GitHub 仓库包（${res.fileCount} 个文件）：${res.outputPath}`);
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

  const managementActions = <>
        <button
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
                    setDeleting({
                      ids: checkedEntries.map((entry) => entry.id),
                      name: checkedEntries
                        .map((entry) => String(entry.data.autoskill_name || t('newName')))
                        .join('、'),
                    })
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
                onClick={() => {
                  setNewCollectionName('');
                  setNewCollectionDesc('');
                  setShowCreateCollection(true);
                }}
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
                onClick={() => setRepoModalState({ mode: 'subscribe' })}
              >
                <GitBranch size={13} />
                <span>{t('ugc.collections.subscribeRepo')}</span>
              </button>
              <button
                type="button"
                className={`${button} text-xs ${android ? 'col-span-2 justify-center' : ''}`}
                onClick={() => setPlazaState({ tab: 'browse' })}
              >
                <Globe size={13} />
                <span>{t('ugc.collections.communityPlaza')}</span>
              </button>
            </div>
            {(localCollections.length > 0 || subscribedCollections.length > 0) && (
              <div
                role="group"
                aria-label="合集筛选"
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
          {visibleEntries.map((entry, index) => (
            <Fragment key={entry.id}>
              {activeServer === null &&
                servers.length > 1 &&
                (index === 0 || serverOf(visibleEntries[index - 1]) !== serverOf(entry)) && (
                  <h2 className="sticky top-0 z-10 bg-bg-secondary px-3 py-2 text-xs font-semibold text-text-secondary">
                    {serverLabel(serverOf(entry))}
                  </h2>
                )}
              <div key={entry.id} className="flex items-center gap-2">
                {selecting && (
                  <input
                    type="checkbox"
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
                  key={entry.id}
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
                  className={`mb-1 w-full rounded-md px-3 py-3 text-left text-sm ${(selecting ? checkedIds.includes(entry.id) : entry.id === state.selectedId) ? 'bg-bg-active text-accent' : 'hover:bg-bg-hover'}`}
                >
                  <span className="block truncate">
                    {String(entry.data.autoskill_name || t('newName'))}
                  </span>
                  <span className="mt-1 block truncate font-mono text-[10px] text-text-muted">
                    {String(entry.data.autoskill_cmd || t('noCommand'))}
                  </span>
                </button>
              </div>
            </Fragment>
          ))}
        </aside>
  );
  return (
    <div className="h-full min-h-0 flex flex-col text-text-primary">
      {deleting && (
        <ConfigSubpage
          compact
          title={t('deleteBattle')}
          onClose={() => setDeleting(null)}
          footer={
            <>
              <button type="button" className={button} onClick={() => setDeleting(null)}>
                {t('skill.cancel')}
              </button>
              <button
                type="button"
                className={primaryButtonClass}
                disabled={state.blocked || state.loading || state.saving}
                onClick={() => {
                  state.removeMany(deleting.ids);
                  setCheckedIds((ids) => ids.filter((id) => !deleting.ids.includes(id)));
                  setDeleting(null);
                }}
              >
                {t('confirmDeleteBattle')}
              </button>
            </>
          }
        >
          <p className="p-4">{t('deleteBattleMessage', { name: deleting.name })}</p>
        </ConfigSubpage>
      )}
      {editing && selected && (
        <SkillEditor
          key={selected.id}
          name={field('autoskill_name')}
          command={field('autoskill_cmd')}
          configuration={selected.data}
          onImportSimulation={(value)=>{closeEditor();state.add(value);}}
          onChanged={(value) => state.update({ autoskill_cmd: value })}
          onClose={closeEditor}
          onUndo={state.undo}
          onRedo={state.redo}
          canUndo={Boolean(state.undoStacks[selected.id]?.length)}
          canRedo={Boolean(state.redoStacks[selected.id]?.length)}
        />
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
                      `已导入本地合集「${collection.name}」（共 ${collection.entryIds.length} 队；一次性导入，无订阅轮询）`,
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
            关闭
          </button>
        </div>
      )}
      {ugcErrorMessage && (
        <div
          role="alert"
          className="mx-4 mt-2 flex items-center justify-between gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-300"
        >
          <span>{ugcErrorMessage}</span>
          <button type="button" onClick={() => setUgcErrorMessage(null)} className="underline">
            关闭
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
                {activeCollection.entryIds.length} 队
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
                setPlazaState({ tab: 'publish', shareCollectionId: activeCollection.id })
              }
            >
              <Share2 size={13} />
              <span>{t('ugc.collections.shareCollection')}</span>
            </button>
            <button
              type="button"
              className="inline-flex items-center gap-1 rounded-lg border border-rose-500/30 px-2 py-1 text-xs text-rose-500 hover:bg-rose-500/10"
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
                    onClick={() => setPlazaState({ tab: 'browse' })}
                  >
                    <Globe size={15} />
                    {t('ugc.collections.communityPlaza')}
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="mx-auto max-w-3xl space-y-4">
              <div className="flex items-center justify-between gap-2 rounded-2xl border border-border bg-bg-secondary px-3 py-2">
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
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    aria-label={t('skill.undo')}
                    title={t('skill.undo')}
                    className="inline-flex h-8 w-8 items-center justify-center rounded-xl border border-transparent text-text-secondary transition-colors enabled:hover:bg-bg-hover enabled:hover:text-text-primary disabled:opacity-35"
                    disabled={!state.undoStacks[selected!.id]?.length}
                    onClick={state.undo}
                  >
                    <Undo2 size={16} />
                  </button>
                  <button
                    type="button"
                    aria-label={t('skill.redo')}
                    title={t('skill.redo')}
                    className="inline-flex h-8 w-8 items-center justify-center rounded-xl border border-transparent text-text-secondary transition-colors enabled:hover:bg-bg-hover enabled:hover:text-text-primary disabled:opacity-35"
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
                    className="inline-flex h-8 w-8 sm:w-auto sm:px-2.5 items-center justify-center gap-1.5 rounded-xl border border-transparent text-xs font-medium text-text-secondary transition-colors enabled:hover:bg-bg-hover enabled:hover:text-text-primary"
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
                    className="inline-flex h-8 w-8 sm:w-auto sm:px-2.5 items-center justify-center gap-1.5 rounded-xl border border-transparent text-xs font-medium text-text-secondary transition-colors enabled:hover:bg-bg-hover enabled:hover:text-text-primary"
                    onClick={() =>
                      setPlazaState({ tab: 'publish', sharePartyId: selected!.id })
                    }
                  >
                    <Share2 size={15} />
                    <span className="hidden sm:inline">{t('ugc.collections.shareParty')}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={t('export')}
                    title={t('export')}
                    className="inline-flex h-8 w-8 sm:w-auto sm:px-2.5 items-center justify-center gap-1.5 rounded-xl border border-transparent text-xs font-medium text-text-secondary transition-colors enabled:hover:bg-bg-hover enabled:hover:text-text-primary disabled:opacity-35"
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
                    className="inline-flex h-8 w-8 sm:w-auto sm:px-2.5 items-center justify-center gap-1.5 rounded-xl border border-transparent text-xs font-medium text-rose-500 transition-colors enabled:hover:bg-rose-500/10 disabled:opacity-35"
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
              <label className="block text-text-secondary">合集名称</label>
              <input
                type="text"
                value={newCollectionName}
                onChange={(e) => setNewCollectionName(e.target.value)}
                placeholder="例如：国服 2026 无限池 90++"
                className="w-full rounded-lg border border-border bg-bg-primary px-3 py-2"
              />
            </div>
            <div className="space-y-1">
              <label className="block text-text-secondary">合集描述（可选）</label>
              <textarea
                rows={2}
                value={newCollectionDesc}
                onChange={(e) => setNewCollectionDesc(e.target.value)}
                className="w-full rounded-lg border border-border bg-bg-primary px-3 py-2"
              />
            </div>
            {selecting && checkedIds.length > 0 && (
              <p className="text-text-muted">将自动包含当前已勾选的 {checkedIds.length} 个配队。</p>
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
                  完成
                </button>
              </>
            }
          >
            <div className="p-4 max-w-2xl mx-auto space-y-4 text-xs">
              <div className="space-y-2">
                <div className="font-semibold text-text-primary">
                  合集内成员（{col.entryIds.length}）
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
                          onClick={() => void collectionsState.reorderCollectionEntry(col.id, eid, 'up')}
                          className={button}
                        >
                          <ArrowUp size={12} />
                        </button>
                        <button
                          type="button"
                          disabled={idx === col.entryIds.length - 1}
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
                          移出合集
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
              {nonMembers.length > 0 && (
                <div className="space-y-2">
                  <div className="font-semibold text-text-primary">添加现有配队到合集</div>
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
                          <span>添加</span>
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

      {deletingCollection && (
        <ConfigSubpage
          compact
          title={t('ugc.collections.deleteCollection')}
          onClose={() => setDeletingCollection(null)}
        >
          <div className="p-4 space-y-3 text-xs">
            <p className="text-text-secondary">
              请选择删除合集「{deletingCollection.name}」的方式：
            </p>
            <div className="flex flex-col gap-2">
              <button
                type="button"
                className={button}
                onClick={async () => {
                  await collectionsState.deleteCollection(deletingCollection.id, 'dissolve_only');
                  setDeletingCollection(null);
                }}
              >
                {t('ugc.collections.deleteDissolveOnly')}
              </button>
              <button
                type="button"
                className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-left font-medium text-rose-600 dark:text-rose-300 hover:bg-rose-500/15"
                onClick={async () => {
                  await collectionsState.deleteCollection(
                    deletingCollection.id,
                    'delete_exclusive_entries',
                  );
                  setDeletingCollection(null);
                }}
              >
                {t('ugc.collections.deleteWithExclusive')}
              </button>
            </div>
          </div>
        </ConfigSubpage>
      )}

      {repoModalState && (
        <CollectionRepoSubscribeModal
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
              repoModalState.mode === 'subscribe' ? '已成功订阅 GitHub 仓库合集' : '合集更新已同步应用',
            );
          }}
        />
      )}

      {plazaState && (
        <UgcPlazaModal
          kind="party"
          initialTab={plazaState.tab}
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
    </div>
  );
}
