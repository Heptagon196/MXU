import { createPortal } from 'react-dom';
import { primaryButtonClass } from '@/components/FormControls';
import { formButtonClass } from '@/components/FormControls';
import { Fragment, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Copy, Download, Plus, Redo2, Save, Trash2, Undo2, Upload } from 'lucide-react';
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
  const serverOf = (entry: (typeof state.library.entries)[number]) =>
    String(entry.data.battle_config_server ?? '');
  const rank = (server: string) =>
    serverOrder.includes(server) ? serverOrder.indexOf(server) : serverOrder.length;
  const sortedEntries = [...state.library.entries].sort(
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
          <div className="mb-2 flex flex-wrap gap-2">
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
                if (file.size > 2 * 1024 * 1024) throw new Error('fileTooLarge');
                const config = importFga(await file.text());
                if (useBattleStore.getState().blocked) throw new Error('storageUnavailable');
                state.add(config);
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
            <div className="mx-auto max-w-md rounded-2xl border border-border bg-bg-secondary p-8 text-center space-y-3">
              <p className="text-sm text-text-secondary">{t('empty')}</p>
              {android && !drawerOpen && (
                <button
                  type="button"
                  className={primaryButtonClass}
                  disabled={state.blocked}
                  onClick={() => state.add(createDefaultBattleConfig())}
                >
                  <Plus size={15} />
                  {t('new')}
                </button>
              )}
            </div>
          ) : (
            <div className="mx-auto max-w-3xl space-y-4">
              <div className="flex items-center justify-between gap-2 rounded-2xl border border-border bg-bg-secondary px-3 py-2">
                <div className="min-w-0 flex-1 pl-1">
                  <div className="truncate text-sm font-semibold text-text-primary">
                    {field('autoskill_name') || t('newName')}
                  </div>
                  {android && (
                    <div className="text-[11px] text-text-muted" role="status">
                      {t(
                        state.loading
                          ? 'globals.loading'
                          : state.dirty || state.recoveryDraft
                            ? 'unsaved'
                            : 'saved',
                      )}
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
