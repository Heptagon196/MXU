import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  Compass,
  FileArchive,
  Globe,
  Loader2,
  MapPin,
  Navigation,
  Play,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react';
import { toast } from 'sonner';
import { SelectInput } from '@/components/ui/SelectInput';
import {
  settingsInputClass,
  settingsPrimaryButtonClass,
  settingsSecondaryButtonClass,
} from '@/components/settings/SettingsPrimitives';
import { useAppStore } from '@/stores/appStore';
import { useFgaaRuntimeStore } from '@/stores/fgaaRuntimeStore';
import type { FgaConfig } from '../battleLibrary';
import { readChaldeaConfig, type ChaldeaRegion } from '../chaldeaConfig';
import { useShellNavigationStore } from '../shellNavigationStore';
import { taskOptionKey } from '../taskInterface';
import { NavigationPackPreviewModal } from './NavigationPackPreviewModal';
import { NavigationVerificationBadge } from './NavigationVerificationBadge';
import { useNavigationCatalogStore } from './navigationCatalogStore';
import {
  formatQuestKey,
  isEntryNavigable,
  type NavPackPreviewResult,
  type NavRegion,
} from './types';

export interface PartyNavigationPanelProps {
  entryId: string;
  data: FgaConfig;
  onSearchPlaza(questKey: string, region: NavRegion): void;
  onOpenAuthoring(params: {
    entryMode: 'current_party' | 'chapter_batch';
    questKey?: string;
    region: NavRegion;
    questId?: number;
    phase?: number;
  }): void;
}

export function PartyNavigationPanel({
  entryId,
  data,
  onSearchPlaza,
  onOpenAuthoring,
}: PartyNavigationPanelProps) {
  const { t } = useTranslation('fgaa');
  const snapshot = useNavigationCatalogStore((s) => s.snapshot);
  const initialized = useNavigationCatalogStore((s) => s.initialized);
  const loading = useNavigationCatalogStore((s) => s.loading);
  const busy = useNavigationCatalogStore((s) => s.busy);
  const hydrate = useNavigationCatalogStore((s) => s.hydrate);
  const previewFile = useNavigationCatalogStore((s) => s.previewFile);
  const installFile = useNavigationCatalogStore((s) => s.installFile);
  const selectSource = useNavigationCatalogStore((s) => s.selectSource);

  const activeInstanceId = useAppStore((s) => s.activeInstanceId);
  const instances = useAppStore((s) => s.instances);
  const addTaskToInstance = useAppStore((s) => s.addTaskToInstance);
  const setTaskOptionValue = useAppStore((s) => s.setTaskOptionValue);
  const setShellPage = useShellNavigationStore((s) => s.setPage);

  const latestRun = useFgaaRuntimeStore((s) => {
    const runs = activeInstanceId ? s.instances[activeInstanceId] : undefined;
    return runs?.[runs.length - 1] ?? null;
  });

  const [localImportOpen, setLocalImportOpen] = useState(false);
  const [localFilePath, setLocalFilePath] = useState('');
  const [previewResult, setPreviewResult] = useState<NavPackPreviewResult | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [showConflictSwitcher, setShowConflictSwitcher] = useState(false);

  useEffect(() => {
    if (!initialized && !loading) {
      void hydrate();
    }
  }, [initialized, loading, hydrate]);

  const chaldeaState = useMemo(() => readChaldeaConfig(data), [data]);
  const chaldea = chaldeaState.kind === 'ready' ? chaldeaState.value : null;
  const region: ChaldeaRegion | null = chaldea?.region ?? null;
  const questId = chaldea?.quest?.id ?? null;
  const phase = chaldea?.quest?.phase ?? null;

  const questKey = useMemo(() => {
    if (!region || !questId || !phase) return null;
    return formatQuestKey(region, questId, phase);
  }, [region, questId, phase]);

  const catalogEntry = useMemo(() => {
    if (!questKey || !snapshot) return null;
    return (
      snapshot.entries.find((e) => e.questKey.toUpperCase() === questKey.toUpperCase()) ?? null
    );
  }, [questKey, snapshot]);

  const conflict = useMemo(() => {
    if (!questKey || !snapshot) return null;
    return (
      snapshot.conflicts.find((c) => c.questKey.toUpperCase() === questKey.toUpperCase()) ?? null
    );
  }, [questKey, snapshot]);

  const navigable = isEntryNavigable(catalogEntry);

  // Detect if locate-only navigation for this quest just finished cleanly -> offer "直接开始刷本" shortcut
  const locateJustCompleted = useMemo(() => {
    if (!latestRun || latestRun.mode !== 'Navigate' || latestRun.status !== 'completed') {
      return false;
    }
    if (!questId) return true;
    const runQuestId = typeof latestRun.details?.questId === 'number' ? latestRun.details.questId : null;
    return runQuestId === null || runQuestId === questId;
  }, [latestRun, questId]);

  const handleLocateQuest = () => {
    if (!chaldea || !region || !questId || !phase || !navigable) return;
    const targetInstId = activeInstanceId || instances[0]?.id;
    if (!targetInstId) {
      toast.error(t('nav.party.noInstance'));
      return;
    }
    const questPayload = JSON.stringify({
      version: 1,
      region,
      ...(chaldea.dataVersion ? { dataVersion: chaldea.dataVersion } : {}),
      quest: {
        id: questId,
        phase,
        ...(chaldea.quest?.enemyHash ? { enemyHash: chaldea.quest.enemyHash } : {}),
      },
      ...(catalogEntry?.winningSource?.packId
        ? { recommendedNavPack: { packId: catalogEntry.winningSource.packId } }
        : {}),
    });
    const inst = useAppStore.getState().instances.find((i) => i.id === targetInstId);
    const existingNavTask = inst?.selectedTasks.find((tk) => tk.taskName === 'FGAA.Navigate');
    let navTaskId = existingNavTask?.id;
    if (!navTaskId) {
      const taskDef = useAppStore
        .getState()
        .projectInterface?.task.find((item) => item.name === 'FGAA.Navigate');
      const added = addTaskToInstance(targetInstId, taskDef ?? { name: 'FGAA.Navigate' });
      navTaskId = added?.id;
    }
    if (navTaskId) {
      setTaskOptionValue(targetInstId, navTaskId, taskOptionKey('Navigate', 'quest_config'), {
        type: 'input',
        values: { value: questPayload },
      });
    }
    toast.success(
      t('nav.party.locateQueuedToast', {
        target: catalogEntry?.name || questKey || '',
      }),
    );
    setShellPage('automation');
  };

  const handleStartFarmingDirectly = () => {
    const targetInstId = activeInstanceId || instances[0]?.id;
    if (!targetInstId) {
      toast.error(t('nav.party.noInstance'));
      return;
    }
    const inst = useAppStore.getState().instances.find((i) => i.id === targetInstId);
    const existingBattle = inst?.selectedTasks.find((tk) => tk.taskName === 'FGAA.Battle');
    let battleTaskId = existingBattle?.id;
    if (!battleTaskId) {
      const taskDef = useAppStore
        .getState()
        .projectInterface?.task.find((item) => item.name === 'FGAA.Battle');
      const added = addTaskToInstance(targetInstId, taskDef ?? { name: 'FGAA.Battle' });
      battleTaskId = added?.id;
    }
    if (battleTaskId) {
      setTaskOptionValue(targetInstId, battleTaskId, taskOptionKey('Battle', 'battle_config'), {
        type: 'select',
        caseName: entryId,
      });
      // Post-locate shortcut explicitly disables re-navigation (navigate_quest = false) per §1
      setTaskOptionValue(targetInstId, battleTaskId, taskOptionKey('Battle', 'navigate_quest'), {
        type: 'switch',
        value: false,
      });
    }
    toast.success(t('nav.party.startFarmingReadyToast'));
    setShellPage('automation');
  };

  const handlePreviewLocalFile = async () => {
    const trimmed = localFilePath.trim();
    if (!trimmed) {
      setImportError(t('nav.settings.filePathRequired'));
      return;
    }
    setImportError(null);
    try {
      const preview = await previewFile(trimmed);
      setPreviewResult(preview);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleConfirmInstallLocal = async () => {
    const trimmed = localFilePath.trim();
    if (!trimmed) return;
    setImportError(null);
    try {
      const res = await installFile(trimmed, true);
      if (res.status === 'rejected') {
        setImportError(res.message || t('nav.settings.installRejected'));
      } else {
        setPreviewResult(null);
        setLocalImportOpen(false);
        setLocalFilePath('');
        toast.success(
          t('nav.settings.installSuccessToast', {
            pack: res.packId ?? trimmed,
          }),
        );
      }
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <section
      data-testid="party-navigation-panel"
      data-quest-key={questKey ?? ''}
      aria-label={t('nav.party.sectionTitle')}
      className="rounded-2xl border border-border bg-bg-secondary p-4 space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-accent/12 text-accent">
            <Navigation className="h-4 w-4" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-text-primary">
              {t('nav.party.sectionTitle')}
            </h3>
            {questKey ? (
              <div className="flex flex-wrap items-center gap-1.5 text-xs text-text-secondary">
                <span className="font-mono">{questKey}</span>
                {catalogEntry?.name && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="truncate">{catalogEntry.name}</span>
                  </>
                )}
              </div>
            ) : (
              <p className="text-xs text-text-muted">{t('nav.party.selectQuestFirst')}</p>
            )}
          </div>
        </div>
        {questKey && (
          <NavigationVerificationBadge
            entry={catalogEntry}
            data-testid="party-nav-verification-badge"
          />
        )}
      </div>

      {!questKey ? (
        <div className="rounded-xl border border-border bg-bg-primary px-3 py-2.5 text-xs text-text-secondary">
          {t('nav.party.selectQuestAndPhaseHint')}
        </div>
      ) : navigable && catalogEntry ? (
        <div className="space-y-3">
          {/* Structured capability metadata */}
          <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-3">
            <div className="rounded-xl border border-border bg-bg-primary px-3 py-2 space-y-1">
              <div className="text-[11px] text-text-muted">{t('nav.common.supportedStarts')}</div>
              <div className="flex flex-wrap gap-1" data-testid="party-nav-verified-starts">
                {catalogEntry.verifiedStarts.map((st) => (
                  <span
                    key={st}
                    className="inline-flex items-center gap-1 rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] font-medium text-text-primary"
                  >
                    <Compass className="h-3 w-3 text-accent" aria-hidden="true" />
                    <span>{t(`nav.starts.${st}`, { defaultValue: st })}</span>
                  </span>
                ))}
              </div>
            </div>

            <div className="rounded-xl border border-border bg-bg-primary px-3 py-2 space-y-1">
              <div className="text-[11px] text-text-muted">{t('nav.party.estimatedActions')}</div>
              <div className="font-mono text-text-primary">
                {Object.entries(catalogEntry.estimatedActionsByStart).length > 0
                  ? Object.entries(catalogEntry.estimatedActionsByStart)
                      .map(
                        ([st, count]) =>
                          `${t(`nav.starts.${st}`, { defaultValue: st })} ${count}`,
                      )
                      .join(' · ')
                  : '—'}
              </div>
            </div>

            <div className="rounded-xl border border-border bg-bg-primary px-3 py-2 space-y-1">
              <div className="text-[11px] text-text-muted">{t('nav.party.winningSource')}</div>
              <div className="flex min-w-0 items-center justify-between gap-1.5">
                <span className="truncate font-mono text-text-primary" title={catalogEntry.winningSource.packId}>
                  {catalogEntry.winningSource.packId}
                </span>
                <span className="shrink-0 rounded-full bg-bg-tertiary px-2 py-0.5 text-[10px] text-text-secondary">
                  {t(`nav.priority.${catalogEntry.winningSource.priorityTier}`, {
                    defaultValue: catalogEntry.winningSource.priorityTier,
                  })}
                </span>
              </div>
            </div>
          </div>

          {/* Partial-start honest notice */}
          {catalogEntry.status === 'partial_start_only' && (
            <div
              role="status"
              className="flex items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>
                {t('nav.party.partialStartNotice', {
                  starts: catalogEntry.verifiedStarts
                    .map((s) => t(`nav.starts.${s}`, { defaultValue: s }))
                    .join(' / '),
                })}
              </span>
            </div>
          )}

          {/* Conflict quick switcher */}
          {conflict && (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-2.5 space-y-2 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-amber-700 dark:text-amber-300">
                  {t('nav.party.conflictDetected', { count: conflict.candidatePackIds.length })}
                </span>
                <button
                  type="button"
                  onClick={() => setShowConflictSwitcher((v) => !v)}
                  className={settingsSecondaryButtonClass}
                >
                  <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t('nav.party.switchSource')}</span>
                </button>
              </div>
              {showConflictSwitcher && (
                <SelectInput
                  aria-label={t('nav.party.switchSource')}
                  value={conflict.userPinnedPackId ?? conflict.winningPackId}
                  onValueChange={(nextPackId) => {
                    void selectSource(questKey, nextPackId || null);
                  }}
                >
                  {conflict.candidatePackIds.map((pid) => (
                    <option key={pid} value={pid}>
                      {pid}
                    </option>
                  ))}
                </SelectInput>
              )}
            </div>
          )}

          {/* Action bar */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="party-nav-auto-locate-btn"
              onClick={handleLocateQuest}
              className={settingsPrimaryButtonClass}
            >
              <MapPin className="h-4 w-4" aria-hidden="true" />
              <span>{t('nav.party.autoLocate')}</span>
            </button>
            <button
              type="button"
              data-testid="party-nav-author-current-btn"
              onClick={() =>
                onOpenAuthoring({
                  entryMode: 'current_party',
                  questKey,
                  region: region as NavRegion,
                  questId: questId ?? undefined,
                  phase: phase ?? undefined,
                })
              }
              className={settingsSecondaryButtonClass}
            >
              <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t('nav.party.authorCurrentParty')}</span>
            </button>
            <button
              type="button"
              onClick={() => onSearchPlaza(questKey, region as NavRegion)}
              className={settingsSecondaryButtonClass}
            >
              <Globe className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t('nav.party.searchPlazaByQuestKey')}</span>
            </button>
          </div>
        </div>
      ) : (
        <div className="space-y-3" data-testid="party-nav-missing-state">
          <div
            role="status"
            className="flex items-start gap-2 rounded-xl border border-border bg-bg-primary px-3 py-2.5 text-xs text-text-secondary"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
            <div className="min-w-0 space-y-0.5">
              <div className="font-medium text-text-primary">
                {catalogEntry?.status === 'expired'
                  ? t('nav.party.expiredTitle')
                  : catalogEntry?.status === 'incompatible'
                    ? t('nav.party.incompatibleTitle')
                    : catalogEntry?.status === 'candidate_only'
                      ? t('nav.party.candidateOnlyTitle')
                      : t('nav.party.missingAdapterTitle')}
              </div>
              <p className="text-text-secondary break-words">
                {catalogEntry?.incompatibilityReason ||
                  t('nav.party.missingAdapterDesc', { questKey })}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="party-nav-search-plaza-btn"
              onClick={() => onSearchPlaza(questKey, region as NavRegion)}
              className={settingsPrimaryButtonClass}
            >
              <Globe className="h-4 w-4" aria-hidden="true" />
              <span>{t('nav.party.searchPlazaByQuestKey')}</span>
            </button>
            <button
              type="button"
              data-testid="party-nav-local-import-toggle"
              onClick={() => setLocalImportOpen((v) => !v)}
              className={settingsSecondaryButtonClass}
            >
              <FileArchive className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t('nav.party.importLocalPack')}</span>
            </button>
            <button
              type="button"
              data-testid="party-nav-author-current-btn"
              onClick={() =>
                onOpenAuthoring({
                  entryMode: 'current_party',
                  questKey,
                  region: region as NavRegion,
                  questId: questId ?? undefined,
                  phase: phase ?? undefined,
                })
              }
              className={settingsSecondaryButtonClass}
            >
              <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t('nav.party.authorCurrentParty')}</span>
            </button>
          </div>

          {localImportOpen && (
            <div className="rounded-xl border border-border bg-bg-primary p-3 space-y-2 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  aria-label={t('nav.settings.localFilePathLabel')}
                  value={localFilePath}
                  onChange={(e) => setLocalFilePath(e.target.value)}
                  placeholder={t('nav.settings.localFilePathPlaceholder')}
                  className={`${settingsInputClass} min-w-[180px] flex-1`}
                />
                <button
                  type="button"
                  disabled={busy || !localFilePath.trim()}
                  onClick={() => void handlePreviewLocalFile()}
                  className={settingsPrimaryButtonClass}
                >
                  {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                  <span>{t('nav.settings.previewPack')}</span>
                </button>
              </div>
              {importError && (
                <p role="alert" className="text-error break-words">
                  {importError}
                </p>
              )}
            </div>
          )}
        </div>
      )}

      {/* Post-locate "直接开始刷本" shortcut (§1 User Story 1) */}
      {locateJustCompleted && (
        <div
          role="status"
          data-testid="party-nav-post-locate-shortcut"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/12 px-3 py-2 text-xs"
        >
          <span className="font-medium text-emerald-600 dark:text-emerald-400">
            {t('nav.party.locateCompletedHint')}
          </span>
          <button
            type="button"
            data-testid="party-nav-start-farming-btn"
            onClick={handleStartFarmingDirectly}
            className={settingsPrimaryButtonClass}
          >
            <Play className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t('nav.party.startFarmingDirectly')}</span>
          </button>
        </div>
      )}

      <NavigationPackPreviewModal
        open={Boolean(previewResult)}
        preview={previewResult}
        filePath={localFilePath}
        installing={busy}
        onConfirmInstall={() => void handleConfirmInstallLocal()}
        onClose={() => setPreviewResult(null)}
      />
    </section>
  );
}
