import './laplace.css';
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import { toast } from 'sonner';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowLeftRight,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  FolderOpen,
  History,
  Loader2,
  MapPin,
  MoreVertical,
  Play,
  RotateCcw,
  Save,
  Search,
  Shield,
  Sliders,
  Sparkles,
  Swords,
  Undo2,
  UploadCloud,
  Users,
  X,
} from 'lucide-react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { CheckboxInput, SwitchInput } from '@/components/FormControls';
import { settingsSelectClass } from '@/components/settings/SettingsPrimitives';
import {
  ModalBody,
  ModalDialog,
  ModalFooter,
  ModalHeader,
  ModalPortal,
  useModalFocusTrap,
} from '@/components/ui/Modal';
import {
  buildLaplaceShortfallPrompt,
  detectLaplaceShortfalls,
} from '../ai/aiContextPrompts';
import type { FgaConfig } from '../battleLibrary';
import { useBattleStore } from '../battleStore';
import { queryChaldeaCatalog } from '../chaldeaCatalog';
import { chaldeaConfigKey, readChaldeaConfig, type ChaldeaRegion } from '../chaldeaConfig';
import { CARD_META, FgoAssetImage } from '../FgoAssetImage';
import type { Formation } from '../formation';
import { partyEditorConfigKey } from '../partyEditorConfig';
import { useShellNavigationStore } from '../shellNavigationStore';
import {
  buildChaldeaShareDeepLink,
  convertBattleTraceToDraft,
  copyShareText,
  evaluateUploadGate,
  openInChaldeaApp,
  replayLinearFgaCommandIntoSession,
  type BattleDraftConversionResult,
} from './battleDraftBridge';
import { ChaldeaAccountSyncModal } from './ChaldeaAccountSyncModal';
import {
  chaldeaAccountStatus,
  chaldeaDeleteOwnTeam,
  chaldeaUploadTeam,
} from './laplaceWorkerClient';
import {
  DEFAULT_BATTLE_ENVIRONMENT,
  useBattleSessionStore,
} from './useBattleSessionStore';
import type {
  BattleAllyUnit,
  BattleCardOption,
  BattleEditorViewMode,
  BattleEnemyUnit,
  BattleEnvironmentConfig,
  BattleQuestRef,
  BattleSkillSlot,
  ChaldeaAccountStatus,
} from './types';

const LazyCatalogPicker = lazy(() =>
  import('../CatalogPicker').then((m) => ({ default: m.CatalogPicker })),
);
const LazyFormationEditor = lazy(() =>
  import('../FormationEditor').then((m) => ({ default: m.FormationEditor })),
);
const LazyChaldeaTeamsSearchPage = lazy(() =>
  import('./ChaldeaTeamsSearchPage').then((m) => ({ default: m.ChaldeaTeamsSearchPage })),
);

export interface LaplaceVerticalEditorProps {
  /** If true, renders inside a full-screen ModalPortal (e.g. opened from SkillEditor). */
  asModal?: boolean;
  name?: string;
  region?: ChaldeaRegion;
  configuration?: FgaConfig;
  onUpdateConfig?: (changes: FgaConfig) => void;
  onClose?: () => void;
  onSwitchView?: (mode: BattleEditorViewMode) => void;
  onWriteBackCommand?: (command: string) => void;
  onSaveExtendedDraft?: (draft: FgaConfig) => void;
  onOpenAccountSync?: () => void;
  /** Optional callback (e.g. from ChaldeaWikiPage) to switch directly to the Online Teams tab. */
  onOpenTeamSearch?: () => void;
}

export interface SessionStartReadiness {
  ready: boolean;
  servantCount: number;
  formation: Formation | null;
  questRef: BattleQuestRef | null;
  questIdWithoutPhase: number | null;
  region: ChaldeaRegion;
  missingFormation: boolean;
  missingQuest: boolean;
  missingPhase: boolean;
}

export function countFormationServants(formation: Formation | null | undefined): number {
  if (!formation || !Array.isArray(formation.slots)) return 0;
  return formation.slots.filter((slot) => typeof slot?.svtId === 'number' && slot.svtId > 0).length;
}

export function evaluateSessionStartReadiness(params: {
  configuration?: FgaConfig | null;
  formation?: Formation | null;
  questRef?: BattleQuestRef | null;
  questDraft?: { id: number; phase: number | null; name?: string; enemyHash?: string | null } | null;
  region?: ChaldeaRegion;
}): SessionStartReadiness {
  const parsed = params.configuration ? readChaldeaConfig(params.configuration) : null;
  const chaldeaCfg = parsed?.kind === 'ready' ? parsed.value : null;

  const resolvedRegion: ChaldeaRegion =
    params.region ?? chaldeaCfg?.region ?? 'cn';
  const resolvedFormation: Formation | null =
    params.formation ?? chaldeaCfg?.formation ?? null;
  const servantCount = countFormationServants(resolvedFormation);

  let resolvedQuestRef: BattleQuestRef | null = null;
  let questIdWithoutPhase: number | null = null;

  if (params.questDraft && params.questDraft.id > 0) {
    if (params.questDraft.phase && params.questDraft.phase > 0) {
      resolvedQuestRef = {
        questId: params.questDraft.id,
        phase: params.questDraft.phase,
        enemyHash: params.questDraft.enemyHash ?? null,
        ...(params.questDraft.name ? { questName: params.questDraft.name } : {}),
      };
    } else {
      questIdWithoutPhase = params.questDraft.id;
    }
  } else if (params.questRef && params.questRef.questId > 0 && params.questRef.phase > 0) {
    resolvedQuestRef = params.questRef;
  } else if (chaldeaCfg?.quest && chaldeaCfg.quest.id > 0) {
    if (chaldeaCfg.quest.phase && chaldeaCfg.quest.phase > 0) {
      resolvedQuestRef = {
        questId: chaldeaCfg.quest.id,
        phase: chaldeaCfg.quest.phase,
        enemyHash: chaldeaCfg.quest.enemyHash ?? null,
      };
    } else {
      questIdWithoutPhase = chaldeaCfg.quest.id;
    }
  }

  const missingFormation = servantCount === 0;
  const missingQuest = !resolvedQuestRef && questIdWithoutPhase === null;
  const missingPhase = !resolvedQuestRef && questIdWithoutPhase !== null;

  return {
    ready: !missingFormation && !missingQuest && !missingPhase,
    servantCount,
    formation: resolvedFormation,
    questRef: resolvedQuestRef,
    questIdWithoutPhase,
    region: resolvedRegion,
    missingFormation,
    missingQuest,
    missingPhase,
  };
}

export function buildBasicCompatibleDraft(
  conversion: Pick<BattleDraftConversionResult, 'autoskillCmd' | 'extendedDraft'>,
): FgaConfig {
  const basicDraft = structuredClone(conversion.extendedDraft);
  basicDraft.autoskill_cmd = conversion.autoskillCmd ?? '';
  delete basicDraft.fgaa_laplace_meta;
  if (
    partyEditorConfigKey in basicDraft &&
    basicDraft[partyEditorConfigKey] &&
    typeof basicDraft[partyEditorConfigKey] === 'object'
  ) {
    const party = structuredClone(basicDraft[partyEditorConfigKey] as FgaConfig);
    party.conditionalBattle = null;
    party.runtimeUnsupported = false;
    basicDraft[partyEditorConfigKey] = party;
  }
  return basicDraft;
}

interface PendingSkillCast {
  kind: 'servant' | 'master';
  actor: number; // 0..2 for servant, -1 for master
  skillIndex: number; // 0..2
  skill: BattleSkillSlot;
  actorName: string;
}

interface SelectedAttackCard {
  actor: number;
  card: number | 'np';
  cardType: number;
  critical: boolean;
}

function formatNp2(npRaw: number): string {
  return `${(npRaw / 100).toFixed(2)}%`;
}

/** Converts internal Laplace integer damage roll (900..1100) to player-facing 0.90..1.10 scale. */
export function randomRawToScale(raw: number): number {
  const clamped = Math.max(900, Math.min(1100, Number.isFinite(raw) ? raw : 900));
  return Math.round(clamped) / 1000;
}

/** Converts player-facing 0.90..1.10 damage roll scale back to Laplace integer 900..1100. */
export function randomScaleToRaw(scale: number): number {
  if (!Number.isFinite(scale)) return DEFAULT_BATTLE_ENVIRONMENT.random;
  const clamped = Math.max(0.9, Math.min(1.1, scale));
  return Math.round(clamped * 1000);
}

/** Converts internal Laplace probability threshold (0..1000) to 0..100 percentage scale. */
export function thresholdRawToPercent(raw: number): number {
  const clamped = Math.max(0, Math.min(1000, Number.isFinite(raw) ? raw : 1000));
  return Math.round(clamped / 10);
}

/** Converts player-facing 0..100 percentage threshold back to Laplace integer 0..1000. */
export function thresholdPercentToRaw(pct: number): number {
  if (!Number.isFinite(pct)) return DEFAULT_BATTLE_ENVIRONMENT.threshold;
  const clamped = Math.max(0, Math.min(100, pct));
  return Math.round(clamped * 10);
}

/**
 * Returns a compact badge string for the footer Environment pill when any simulation
 * environment setting differs from default (e.g. `"1.00"` for average RNG, or `"•"`).
 */
export function getLaplaceEnvBadge(
  env: BattleEnvironmentConfig,
  currentCommandSpells?: number,
): string | null {
  if (env.random !== DEFAULT_BATTLE_ENVIRONMENT.random) {
    return randomRawToScale(env.random).toFixed(2);
  }
  const hasNonDefaultToggle =
    env.autoTarget !== DEFAULT_BATTLE_ENVIRONMENT.autoTarget ||
    env.simulateEnemy !== DEFAULT_BATTLE_ENVIRONMENT.simulateEnemy ||
    env.simulateAi !== DEFAULT_BATTLE_ENVIRONMENT.simulateAi ||
    env.disableEvent !== DEFAULT_BATTLE_ENVIRONMENT.disableEvent ||
    env.threshold !== DEFAULT_BATTLE_ENVIRONMENT.threshold ||
    (typeof currentCommandSpells === 'number' &&
      currentCommandSpells < DEFAULT_BATTLE_ENVIRONMENT.commandSpells);
  return hasNonDefaultToggle ? '•' : null;
}

export function LaplaceVerticalEditor({
  asModal = false,
  name,
  region: propRegion,
  configuration,
  onUpdateConfig,
  onClose,
  onSwitchView,
  onWriteBackCommand,
  onSaveExtendedDraft,
  onOpenAccountSync,
  onOpenTeamSearch,
}: LaplaceVerticalEditorProps) {
  const { t, i18n } = useTranslation('fgaa');
  const lang = i18n.language;

  const store = useBattleSessionStore();
  const { snapshot, environment, trace, active, busy, error, counterexampleHighlight } = store;
  const battleEntries = useBattleStore((s) => s.library.entries);

  const modalContainerRef = useRef<HTMLDivElement>(null);
  const overflowContainerRef = useRef<HTMLDivElement>(null);
  const isReplayingRef = useRef(false);
  const lastSyncedTraceKeyRef = useRef<string | null>(null);

  const [backlineExpanded, setBacklineExpanded] = useState(false);
  const [overflowOpen, setOverflowOpen] = useState(false);
  const [attackModalOpen, setAttackModalOpen] = useState(false);
  const [selectedAttackCards, setSelectedAttackCards] = useState<SelectedAttackCard[]>([]);
  const [swapModalOpen, setSwapModalOpen] = useState(false);
  const [swapFront, setSwapFront] = useState(0);
  const [swapBack, setSwapBack] = useState(0);
  const [pendingSkill, setPendingSkill] = useState<PendingSkillCast | null>(null);
  const [detailUnit, setDetailUnit] = useState<{ title: string; unit: BattleAllyUnit | BattleEnemyUnit } | null>(null);
  const [fieldDrawerOpen, setFieldDrawerOpen] = useState(false);
  const [questDrawerOpen, setQuestDrawerOpen] = useState(false);
  const [uploadModalOpen, setUploadModalOpen] = useState(false);
  const [customSkillOpen, setCustomSkillOpen] = useState(false);
  const [customSkillPickerOpen, setCustomSkillPickerOpen] = useState(false);
  const [customSkillId, setCustomSkillId] = useState('');
  const [customSkillName, setCustomSkillName] = useState<string | null>(null);
  const [customSkillLv, setCustomSkillLv] = useState('10');
  const [envModalOpen, setEnvModalOpen] = useState(false);
  const [accountSyncOpen, setAccountSyncOpen] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [accountStatus, setAccountStatus] = useState<ChaldeaAccountStatus>({ loggedIn: false });
  const [uploading, setUploading] = useState(false);
  const [uploadedTeamId, setUploadedTeamId] = useState<string | number | null>(null);
  const [pendingDeleteTeamId, setPendingDeleteTeamId] = useState<string | number | null>(null);
  const [deletingTeam, setDeletingTeam] = useState(false);
  const [uploadNotes, setUploadNotes] = useState('');
  const [uploadError, setUploadError] = useState<string | null>(null);

  // Empty-state onboarding & temporary sandbox draft state
  const [draftConfig, setDraftConfig] = useState<FgaConfig | null>(null);
  const [draftName, setDraftName] = useState<string | null>(null);
  const [tempFormation, setTempFormation] = useState<Formation | null>(null);
  const [tempQuest, setTempQuest] = useState<{
    id: number;
    phase: number | null;
    name?: string;
    phases?: number[];
    enemyHash?: string | null;
  } | null>(null);
  const [selectedLibraryId, setSelectedLibraryId] = useState<string>('');
  const [startGuideError, setStartGuideError] = useState<string | null>(null);
  const [questPickerOpen, setQuestPickerOpen] = useState(false);
  const [formationEditorOpen, setFormationEditorOpen] = useState(false);
  const [teamSearchModalOpen, setTeamSearchModalOpen] = useState(false);
  const [saveReviewOpen, setSaveReviewOpen] = useState(false);

  const librarySummaries = useMemo(
    () =>
      battleEntries.map((entry) => {
        const readiness = evaluateSessionStartReadiness({
          configuration: entry.data,
          region: propRegion ?? store.region,
        });
        const label =
          typeof entry.data.autoskill_name === 'string' && entry.data.autoskill_name.trim()
            ? entry.data.autoskill_name.trim()
            : t('laplace.empty.untitledConfig');
        return { entry, readiness, label };
      }),
    [battleEntries, propRegion, store.region, t],
  );

  const effectiveSelectedLibraryId = useMemo(() => {
    if (
      selectedLibraryId &&
      librarySummaries.some((item) => item.entry.id === selectedLibraryId)
    ) {
      return selectedLibraryId;
    }
    return (
      (librarySummaries.find((item) => item.readiness.ready) ?? librarySummaries[0])?.entry.id ?? ''
    );
  }, [librarySummaries, selectedLibraryId]);

  const overlayChildOpen = formationEditorOpen || questPickerOpen || customSkillPickerOpen;

  useModalFocusTrap({
    active: asModal && !overlayChildOpen,
    containerRef: modalContainerRef,
    zIndex: overlayChildOpen ? 1100 : 1300,
    onEscape: () => {
      if (overflowOpen) {
        setOverflowOpen(false);
        return;
      }
      onClose?.();
    },
  });

  useEffect(() => {
    if (!overflowOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (!overflowContainerRef.current?.contains(event.target as Node)) {
        setOverflowOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOverflowOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [overflowOpen]);

  useEffect(() => {
    let alive = true;
    void chaldeaAccountStatus()
      .then((res) => {
        if (alive) setAccountStatus(res);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const baseConfig = configuration ?? draftConfig ?? store.configuration ?? undefined;
  const effectiveRegion: ChaldeaRegion = useMemo(() => {
    const parsed = baseConfig ? readChaldeaConfig(baseConfig) : null;
    if (parsed?.kind === 'ready' && parsed.value.region) {
      return parsed.value.region;
    }
    return propRegion ?? store.region ?? 'cn';
  }, [baseConfig, propRegion, store.region]);

  const startReadiness = useMemo(
    () =>
      evaluateSessionStartReadiness({
        configuration: baseConfig,
        formation: tempFormation ?? store.formation,
        questRef: store.questRef,
        questDraft: tempQuest,
        region: effectiveRegion,
      }),
    [baseConfig, tempFormation, store.formation, store.questRef, tempQuest, effectiveRegion],
  );

  const effectiveConfig = useMemo<FgaConfig | undefined>(() => {
    if (onUpdateConfig) {
      return baseConfig;
    }
    const baseChaldeaState = baseConfig
      ? readChaldeaConfig(baseConfig)
      : ({ kind: 'absent' } as const);
    const needsStoreFormation =
      Boolean(store.formation) &&
      (baseChaldeaState.kind !== 'ready' || !baseChaldeaState.value.formation);

    if (!needsStoreFormation) {
      return baseConfig;
    }

    const next: FgaConfig = baseConfig ? { ...baseConfig } : {};
    if (needsStoreFormation && store.formation) {
      next[chaldeaConfigKey] =
        baseChaldeaState.kind === 'ready'
          ? { ...baseChaldeaState.value, formation: store.formation }
          : {
              version: 1,
              region: store.region,
              ...(store.questRef
                ? {
                    quest: {
                      id: store.questRef.questId,
                      phase: store.questRef.phase,
                      ...(store.questRef.enemyHash ? { enemyHash: store.questRef.enemyHash } : {}),
                    },
                  }
                : {}),
              formation: store.formation,
            };
    }
    return next;
  }, [
    baseConfig,
    onUpdateConfig,
    store.formation,
    store.questRef,
    store.region,
  ]);

  const conversion = useMemo(
    () =>
      convertBattleTraceToDraft({
        trace,
        baseConfig: effectiveConfig,
        formation: store.formation,
        questRef: store.questRef,
        region: store.region,
        name: name || snapshot?.questName,
        shareDataV2: store.exportData?.dataV2,
        lang,
      }),
    [
      trace,
      effectiveConfig,
      store.formation,
      store.questRef,
      store.region,
      name,
      snapshot?.questName,
      store.exportData?.dataV2,
      lang,
    ],
  );

  const uploadGate = useMemo(
    () =>
      evaluateUploadGate({
        loggedIn: accountStatus.loggedIn,
        uploadEligible: Boolean(snapshot?.uploadEligible || store.exportData?.uploadEligible),
        ineligibleReasons: snapshot?.ineligibleReasons ?? store.exportData?.ineligibleReasons ?? [],
        lang,
      }),
    [accountStatus.loggedIn, snapshot?.uploadEligible, snapshot?.ineligibleReasons, store.exportData, lang],
  );

  // Enemy slots (up to 6, padded to 3 or 6 for clean 3-column right-to-left layout)
  const enemySlots = useMemo(() => {
    const raw = snapshot?.enemies ?? [];
    const targetLen = raw.length > 3 ? 6 : 3;
    return Array.from({ length: targetLen }, (_, idx) => raw[idx] ?? null);
  }, [snapshot?.enemies]);

  const frontlineSlots = useMemo(() => {
    const raw = snapshot?.frontline ?? [];
    return [raw[0] ?? null, raw[1] ?? null, raw[2] ?? null];
  }, [snapshot?.frontline]);

  const backlineSlots = useMemo(() => {
    const raw = snapshot?.backline ?? [];
    return [raw[0] ?? null, raw[1] ?? null, raw[2] ?? null];
  }, [snapshot?.backline]);

  const isUnifiedFgaaEditing = Boolean(onUpdateConfig || onWriteBackCommand);

  const syncTraceToUnifiedFgaa = (nextTrace: typeof trace) => {
    if (!isUnifiedFgaaEditing) return;
    if (nextTrace.length === 0) {
      onWriteBackCommand?.('');
      if (onUpdateConfig && effectiveConfig?.[partyEditorConfigKey]) {
        const nextParty = structuredClone(
          effectiveConfig[partyEditorConfigKey] as FgaConfig,
        );
        if (nextParty.conditionalBattle != null) {
          nextParty.conditionalBattle = null;
          onUpdateConfig({ [partyEditorConfigKey]: nextParty });
        }
      }
      return;
    }
    const nextConversion = convertBattleTraceToDraft({
      trace: nextTrace,
      baseConfig: effectiveConfig,
      formation: store.formation,
      questRef: store.questRef,
      region: store.region,
      name: name || snapshot?.questName,
      shareDataV2: store.exportData?.dataV2,
      lang,
    });
    if (nextConversion.autoskillCmd !== null) {
      onWriteBackCommand?.(nextConversion.autoskillCmd);
    }
    if (onUpdateConfig) {
      const changes: FgaConfig = {};
      if (nextConversion.extendedDraft[chaldeaConfigKey]) {
        changes[chaldeaConfigKey] = nextConversion.extendedDraft[chaldeaConfigKey];
      }
      if (nextConversion.extendedDraft[partyEditorConfigKey]) {
        changes[partyEditorConfigKey] = nextConversion.extendedDraft[partyEditorConfigKey];
      }
      if (Object.keys(changes).length > 0) {
        onUpdateConfig(changes);
      }
    }
  };

  // Automatically sync every Chaldea simulator edit straight into unified FGAA storage
  // so no manual "Write back to FGAA" button or duplicate storage is ever needed.
  useEffect(() => {
    if (!isUnifiedFgaaEditing || !active || isReplayingRef.current) return;
    const key = JSON.stringify(trace);
    if (lastSyncedTraceKeyRef.current === null) {
      lastSyncedTraceKeyRef.current = key;
      return;
    }
    if (key === lastSyncedTraceKeyRef.current) return;
    lastSyncedTraceKeyRef.current = key;
    syncTraceToUnifiedFgaa(trace);
  }, [trace, active, isUnifiedFgaaEditing]);

  const handleStartSession = async (override?: {
    configuration?: FgaConfig;
    formation?: Formation | null;
    questRef?: BattleQuestRef | null;
    questDraft?: {
      id: number;
      phase: number | null;
      name?: string;
      enemyHash?: string | null;
    } | null;
    region?: ChaldeaRegion;
  }) => {
    const cfg = override?.configuration ?? baseConfig;
    const readiness = evaluateSessionStartReadiness({
      configuration: cfg,
      formation: override?.formation !== undefined ? override.formation : (tempFormation ?? store.formation),
      questRef: override?.questRef !== undefined ? override.questRef : store.questRef,
      questDraft: override?.questDraft !== undefined ? override.questDraft : tempQuest,
      region: override?.region ?? effectiveRegion,
    });

    if (!readiness.ready) {
      let message: string;
      if (readiness.missingFormation && readiness.missingQuest) {
        message = t('laplace.empty.missingBoth');
      } else if (readiness.missingFormation) {
        message = t('laplace.empty.missingFormation');
      } else if (readiness.missingPhase) {
        const questLabel =
          tempQuest?.name ||
          t('laplace.header.questFallback', {
            id: readiness.questIdWithoutPhase ?? tempQuest?.id ?? '—',
          });
        message = t('laplace.empty.missingPhase', { quest: questLabel });
      } else {
        message = t('laplace.empty.missingQuest');
      }
      setStartGuideError(message);
      toast.info(message);
      return;
    }

    setStartGuideError(null);
    isReplayingRef.current = true;
    try {
      const started = await store.startSession({
        configuration: cfg,
        formation: readiness.formation ?? undefined,
        questRef: readiness.questRef ?? undefined,
        region: readiness.region,
      });
      const linearCmd =
        typeof cfg?.autoskill_cmd === 'string' ? cfg.autoskill_cmd.trim() : '';
      if (started && linearCmd) {
        await replayLinearFgaCommandIntoSession({
          command: linearCmd,
          getSnapshot: () => useBattleSessionStore.getState().snapshot,
          step: (action) => useBattleSessionStore.getState().step(action),
        });
      }
      lastSyncedTraceKeyRef.current = JSON.stringify(useBattleSessionStore.getState().trace);
    } finally {
      isReplayingRef.current = false;
    }
  };

  const handleLoadFromLibrary = async () => {
    const picked = librarySummaries.find((item) => item.entry.id === effectiveSelectedLibraryId);
    if (!picked) return;

    const entryData = picked.entry.data;
    const parsed = readChaldeaConfig(entryData);
    const chaldeaCfg = parsed.kind === 'ready' ? parsed.value : null;
    const entryRegion: ChaldeaRegion = chaldeaCfg?.region ?? effectiveRegion;
    const nextFormation = chaldeaCfg?.formation ?? null;
    const nextQuestDraft = chaldeaCfg?.quest
      ? {
          id: chaldeaCfg.quest.id,
          phase: chaldeaCfg.quest.phase ?? null,
          enemyHash: chaldeaCfg.quest.enemyHash ?? null,
        }
      : null;

    setDraftConfig(entryData);
    setDraftName(picked.label);
    setTempFormation(nextFormation);
    setTempQuest(nextQuestDraft);

    if (nextQuestDraft) {
      void queryChaldeaCatalog({
        kind: 'quest',
        region: entryRegion,
        ids: [nextQuestDraft.id],
        limit: 1,
      })
        .then((res) => {
          const q = res.entries[0];
          if (!q) return;
          setTempQuest((prev) =>
            prev && prev.id === nextQuestDraft.id
              ? {
                  ...prev,
                  name: q.name,
                  phases: q.phases ?? q.phasesWithEnemies ?? [],
                }
              : prev,
          );
        })
        .catch(() => {});
    }

    const nextReadiness = evaluateSessionStartReadiness({
      configuration: entryData,
      formation: nextFormation,
      questDraft: nextQuestDraft,
      region: entryRegion,
    });

    if (nextReadiness.ready) {
      await handleStartSession({
        configuration: entryData,
        formation: nextFormation,
        questRef: nextReadiness.questRef,
        questDraft: nextQuestDraft,
        region: entryRegion,
      });
    } else {
      const msg = t('laplace.empty.step2LoadedPartial', { name: picked.label });
      setStartGuideError(msg);
      toast.info(msg);
    }
  };

  const handleQuestPicked = (ids: number[]) => {
    setQuestPickerOpen(false);
    const questId = ids[0];
    if (!questId) return;
    setStartGuideError(null);
    setTempQuest({ id: questId, phase: 1 });
    void queryChaldeaCatalog({
      kind: 'quest',
      region: effectiveRegion,
      ids: [questId],
      limit: 1,
    })
      .then((res) => {
        const entry = res.entries[0];
        if (!entry) return;
        const phases =
          entry.phasesWithEnemies && entry.phasesWithEnemies.length > 0
            ? entry.phasesWithEnemies
            : (entry.phases ?? [1]);
        const defaultPhase = phases[phases.length - 1] ?? 1;
        setTempQuest({
          id: questId,
          phase: defaultPhase,
          name: entry.name,
          phases: entry.phases && entry.phases.length > 0 ? entry.phases : phases,
          enemyHash: null,
        });
      })
      .catch(() => {});
  };

  const handleCustomSkillPicked = (ids: number[]) => {
    setCustomSkillPickerOpen(false);
    setCustomSkillOpen(true);
    const id = ids[0];
    if (!id) return;
    setCustomSkillId(String(id));
    setCustomSkillName(null);
    void queryChaldeaCatalog({ kind: 'skill', region: effectiveRegion, ids: [id], limit: 1 })
      .then((res) => {
        const entry = res.entries[0];
        if (entry?.name) {
          setCustomSkillName(entry.name);
        }
      })
      .catch(() => {});
  };

  const handleTriggerSaveStandalone = () => {
    if (!onSaveExtendedDraft || trace.length === 0) return;
    if (conversion.nonEquivalentItems.length === 0) {
      onSaveExtendedDraft(conversion.extendedDraft);
      return;
    }
    setSaveReviewOpen(true);
  };

  const handleSwitchToStage = () => {
    if (isUnifiedFgaaEditing && active && trace.length > 0) {
      const key = JSON.stringify(trace);
      if (key !== lastSyncedTraceKeyRef.current) {
        lastSyncedTraceKeyRef.current = key;
        syncTraceToUnifiedFgaa(trace);
      }
    }
    onSwitchView?.('stage');
  };

  const handleServantSkillClick = (actorIdx: number, skillIdx: number, unit: BattleAllyUnit) => {
    const sk = unit.skills[skillIdx];
    if (!sk || !sk.available || busy) return;
    if (sk.targetMode === 'none') {
      void store.step({ kind: 'skill', actor: actorIdx, skill: skillIdx });
      return;
    }
    if (sk.targetMode === 'ally' && store.targetSelectionMode === 'preset') {
      void store.step({
        kind: 'skill',
        actor: actorIdx,
        skill: skillIdx,
        ally: store.presetAllySlot,
      });
      return;
    }
    setPendingSkill({
      kind: 'servant',
      actor: actorIdx,
      skillIndex: skillIdx,
      skill: sk,
      actorName: unit.name,
    });
  };

  const handleMasterSkillClick = (skillIdx: number) => {
    const sk = snapshot?.mysticCode?.skills?.[skillIdx];
    if (!sk || !sk.available || busy) return;
    if (sk.isOrderChange || sk.targetMode === 'order_change') {
      setSwapFront(0);
      setSwapBack(0);
      setSwapModalOpen(true);
      return;
    }
    if (sk.targetMode === 'none') {
      void store.step({ kind: 'masterSkill', skill: skillIdx });
      return;
    }
    if (sk.targetMode === 'ally' && store.targetSelectionMode === 'preset') {
      void store.step({
        kind: 'masterSkill',
        skill: skillIdx,
        ally: store.presetAllySlot,
      });
      return;
    }
    setPendingSkill({
      kind: 'master',
      actor: -1,
      skillIndex: skillIdx,
      skill: sk,
      actorName: snapshot?.mysticCode?.name ?? t('laplace.footer.masterSkills'),
    });
  };

  const confirmPendingSkill = (opts: { ally?: number; choice?: string }) => {
    if (!pendingSkill) return;
    const cast = pendingSkill;
    setPendingSkill(null);
    if (cast.kind === 'master') {
      void store.step({
        kind: 'masterSkill',
        skill: cast.skillIndex,
        ...(opts.ally !== undefined ? { ally: opts.ally } : {}),
      });
    } else {
      void store.step({
        kind: 'skill',
        actor: cast.actor,
        skill: cast.skillIndex,
        ...(opts.ally !== undefined ? { ally: opts.ally } : {}),
        ...(opts.choice !== undefined ? { choice: opts.choice } : {}),
      });
    }
  };

  const handleOpenInChaldea = async () => {
    const exported = store.exportData ?? (await store.exportShareData());
    const deepLink =
      exported?.deepLinkUri ||
      (exported?.dataV2
        ? buildChaldeaShareDeepLink(exported.dataV2, snapshot?.questId, snapshot?.phase)
        : '');
    if (!deepLink) return;
    const outcome = await openInChaldeaApp(deepLink);
    if (outcome === 'copied') {
      toast.success(t('laplace.toast.copiedDeepLink'));
    } else {
      toast.info(t('laplace.toast.openedChaldeaApp'));
    }
  };

  const handleCopyShareCode = async () => {
    setOverflowOpen(false);
    const exported = store.exportData ?? (await store.exportShareData());
    if (exported?.dataV2) {
      await copyShareText(exported.dataV2);
      toast.success(t('laplace.toast.copiedShareCode'));
    }
  };

  const handleCopyDeepLink = async () => {
    setOverflowOpen(false);
    const exported = store.exportData ?? (await store.exportShareData());
    const uri =
      exported?.deepLinkUri ||
      (exported?.dataV2
        ? buildChaldeaShareDeepLink(exported.dataV2, snapshot?.questId, snapshot?.phase)
        : '');
    if (uri) {
      await copyShareText(uri);
      toast.success(t('laplace.toast.copiedDeepLink'));
    }
  };

  const handleConfirmDeleteUploadedTeam = async () => {
    if (pendingDeleteTeamId === null || deletingTeam) return;
    setDeletingTeam(true);
    setUploadError(null);
    try {
      await chaldeaDeleteOwnTeam(pendingDeleteTeamId);
      setUploadedTeamId(null);
      setPendingDeleteTeamId(null);
    } catch (reason) {
      const msg = reason instanceof Error ? reason.message : String(reason);
      setUploadError(msg);
      toast.error(msg);
    } finally {
      setDeletingTeam(false);
    }
  };

  const handleConfirmUpload = async () => {
    if (!uploadGate.allowed || !snapshot) return;
    setUploading(true);
    setUploadError(null);
    try {
      const exported = store.exportData ?? (await store.exportShareData());
      if (!exported || !exported.uploadEligible) {
        setUploadError(exported?.ineligibleReasons?.join('; ') || 'upload_not_eligible');
        return;
      }
      const res = await chaldeaUploadTeam({
        questId: snapshot.questId ?? store.questRef?.questId ?? 0,
        phase: snapshot.phase ?? store.questRef?.phase ?? 1,
        enemyHash: store.questRef?.enemyHash ?? null,
        dataV2: exported.dataV2,
        uploadEligible: exported.uploadEligible,
        ineligibleReasons: exported.ineligibleReasons,
        notes: uploadNotes.trim() || undefined,
      });
      setUploadedTeamId(res.teamId);
    } catch (reason) {
      setUploadError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setUploading(false);
    }
  };

  const toggleAttackCard = (opt: BattleCardOption) => {
    if (!opt.available) return;
    setSelectedAttackCards((prev) => {
      const idx = prev.findIndex((c) => c.actor === opt.actor && c.card === opt.cardIndex);
      if (idx >= 0) {
        return prev.filter((_, i) => i !== idx);
      }
      if (prev.length >= 3) return prev;
      return [
        ...prev,
        {
          actor: opt.actor,
          card: opt.cardIndex,
          cardType: opt.cardType,
          critical: false,
        },
      ];
    });
  };

  const toggleCardCrit = (actor: number, card: number | 'np') => {
    if (card === 'np') return;
    setSelectedAttackCards((prev) =>
      prev.map((c) => (c.actor === actor && c.card === card ? { ...c, critical: !c.critical } : c)),
    );
  };

  const openAttackModal = () => {
    setSelectedAttackCards([]);
    setAttackModalOpen(true);
  };

  const executeAttack = async () => {
    if (selectedAttackCards.length !== 3) return;
    const cards = selectedAttackCards.map(({ actor, card, critical }) => ({ actor, card, critical }));
    setAttackModalOpen(false);
    setSelectedAttackCards([]);
    await store.step({ kind: 'attack', cards, enemy: store.selectedEnemySlot });
  };

  const npCards = useMemo(
    () => (snapshot?.cards ?? []).filter((c) => c.cardIndex === 'np'),
    [snapshot?.cards],
  );
  const faceCards = useMemo(
    () => (snapshot?.cards ?? []).filter((c) => c.cardIndex !== 'np'),
    [snapshot?.cards],
  );

  const hasCritInTrace = trace.some(
    (entry) => entry.action.kind === 'attack' && entry.action.cards.some((c) => c.critical),
  );
  const shortfall = useMemo(
    () => detectLaplaceShortfalls(snapshot, trace),
    [snapshot, trace],
  );
  const hasShortfallOrError = shortfall.hasShortfall || Boolean(error);
  const handleAskAi = (focus: 'general' | 'shortfall') => {
    const prompt = buildLaplaceShortfallPrompt({
      snapshot,
      formation: store.formation,
      questRef: store.questRef,
      region: store.region,
      environment,
      trace,
      configName: name,
      errorMessage: error,
      focus,
    });
    if (asModal) {
      onClose?.();
    }
    useShellNavigationStore.getState().openAiWithPrompt(prompt, { autoSend: true });
  };
  const subModalZIndex = asModal ? 'z-[1320]' : 'z-50';
  const envBadge = getLaplaceEnvBadge(
    environment,
    snapshot?.commandSpells ?? environment.commandSpells,
  );

  const content = (
    <div
      ref={asModal ? modalContainerRef : undefined}
      role={asModal ? 'dialog' : undefined}
      aria-modal={asModal ? true : undefined}
      aria-label={asModal ? snapshot?.questName || name || t('laplace.view.laplace') : undefined}
      className={
        asModal
          ? `laplace-editor-shell mxu-overlay-surface fixed inset-0 ${
              overlayChildOpen ? 'z-[1100]' : 'z-[1300]'
            }`
          : 'laplace-editor-shell'
      }
      data-testid="laplace-vertical-editor"
    >
      {/* 1. STICKY HEADER */}
      <header className="laplace-sticky-header">
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label={t('laplace.writeback.close')}
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-border bg-bg-primary text-text-secondary hover:bg-bg-hover hover:text-text-primary"
          >
            <ArrowLeft size={16} />
          </button>
        )}

        <button
          type="button"
          onClick={() => setQuestDrawerOpen(true)}
          className="min-w-0 flex-1 text-left rounded-lg px-2 py-1 hover:bg-bg-hover"
          title={t('laplace.header.questDetail')}
        >
          <div className="truncate text-sm font-bold text-text-primary">
            {snapshot?.questName ||
              name ||
              draftName ||
              tempQuest?.name ||
              (store.questRef?.questId
                ? t('laplace.header.questFallback', { id: store.questRef.questId })
                : t('laplace.wiki.tabSandbox'))}
            {snapshot?.phase ? ` · P${snapshot.phase}` : ''}
          </div>
          {snapshot && (
            <div className="text-[11px] font-medium text-accent" data-testid="laplace-wave-turn-badge">
              {t('laplace.header.waveTurnRemain', {
                wave: snapshot.wave,
                totalWaves: snapshot.totalWaves,
                turn: snapshot.turn,
                remain: snapshot.enemyRemaining,
              })}
            </div>
          )}
        </button>

        {/* View Toggle Pill (Vertical Chaldea <-> FGAA Stage) */}
        {onSwitchView && (
          <div
            className="inline-flex rounded-full border border-border bg-bg-primary p-0.5 text-xs"
            role="group"
            aria-label={t('laplace.view.modeAria')}
          >
            <button
              type="button"
              data-testid="laplace-view-pill-laplace"
              aria-pressed="true"
              className="rounded-full accent-action px-2.5 py-1 font-semibold"
              onClick={() => onSwitchView('laplace')}
            >
              {t('laplace.view.laplace')}
            </button>
            <button
              type="button"
              data-testid="laplace-view-pill-stage"
              aria-pressed="false"
              className="rounded-full px-2.5 py-1 font-medium text-text-secondary hover:text-text-primary"
              onClick={handleSwitchToStage}
            >
              {t('laplace.view.stage')}
            </button>
          </div>
        )}

        {/* Standalone replay only (no bound FGAA battle config): save directly or review when advanced actions exist */}
        {!isUnifiedFgaaEditing && onSaveExtendedDraft && (
          <button
            type="button"
            data-testid="laplace-save-to-library-btn"
            disabled={trace.length === 0}
            onClick={handleTriggerSaveStandalone}
            className="inline-flex items-center gap-1.5 rounded-lg accent-action px-3 py-1.5 text-xs font-semibold disabled:opacity-40"
          >
            <Save size={14} />
            <span>{t('laplace.writeback.savePhase3')}</span>
          </button>
        )}

        {/* Ask AI to fix gap / optimize current Laplace simulation (single unified entry) */}
        <button
          type="button"
          data-testid="laplace-toolbar-ask-ai-btn"
          disabled={!active && !snapshot && !store.formation}
          aria-label={t('laplace.ai.askOptimize')}
          title={t('laplace.ai.askOptimizeTooltip')}
          onClick={() => handleAskAi(hasShortfallOrError ? 'shortfall' : 'general')}
          className={clsx(
            'inline-flex min-h-[40px] sm:min-h-[32px] min-w-[40px] sm:min-w-0 items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
            hasShortfallOrError
              ? 'accent-action shadow-xs'
              : 'border border-accent/40 bg-accent/12 text-accent hover:bg-accent/20',
          )}
        >
          <Sparkles size={14} className="shrink-0" />
          <span className="hidden sm:inline">{t('laplace.ai.askOptimize')}</span>
        </button>

        {/* Overflow Menu */}
        <div className="relative" ref={overflowContainerRef}>
          <button
            type="button"
            data-testid="laplace-overflow-btn"
            aria-label={t('laplace.header.more')}
            aria-expanded={overflowOpen}
            onClick={() => setOverflowOpen((v) => !v)}
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-border bg-bg-primary text-text-secondary hover:bg-bg-hover hover:text-text-primary"
          >
            <MoreVertical size={16} />
          </button>
          {overflowOpen && (
            <div
              className="mxu-overlay-surface absolute right-0 top-10 z-30 max-h-[calc(100dvh-96px)] w-60 overflow-y-auto rounded-xl border border-border bg-bg-secondary p-1.5 text-xs shadow-lg"
              role="menu"
            >
              <div className="px-2 py-1 text-[11px] font-semibold uppercase text-text-muted">
                {t('laplace.menu.commandSpell')}
              </div>
              <button
                type="button"
                role="menuitem"
                disabled={!active || (snapshot?.commandSpells ?? 0) <= 0}
                onClick={() => {
                  setOverflowOpen(false);
                  void store.step({ kind: 'commandSpell', effect: 'np', ally: store.presetAllySlot });
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-bg-hover disabled:opacity-40"
              >
                <Sparkles size={13} className="text-rose-500" />
                <span>{t('laplace.menu.csReleaseNp')}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={!active || (snapshot?.commandSpells ?? 0) <= 0}
                onClick={() => {
                  setOverflowOpen(false);
                  void store.step({ kind: 'commandSpell', effect: 'hp', ally: store.presetAllySlot });
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-bg-hover disabled:opacity-40"
              >
                <Shield size={13} className="text-emerald-500" />
                <span>{t('laplace.menu.csRepairHp')}</span>
              </button>

              <div className="my-1 border-t border-border" />
              <div className="px-2 py-1 text-[11px] font-semibold uppercase text-text-muted">
                {t('laplace.menu.customSkill')}
              </div>
              <button
                type="button"
                role="menuitem"
                disabled={!active}
                onClick={() => {
                  setOverflowOpen(false);
                  void store.step({ kind: 'resetCd' });
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-bg-hover disabled:opacity-40"
              >
                <RotateCcw size={13} />
                <span>{t('laplace.menu.resetSkillCd')}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={!active}
                onClick={() => {
                  setOverflowOpen(false);
                  setCustomSkillOpen(true);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-bg-hover disabled:opacity-40"
              >
                <Sliders size={13} />
                <span>{t('laplace.menu.activateCustomSkill')}</span>
              </button>

              <div className="my-1 border-t border-border" />
              <div className="px-2 py-1 text-[11px] font-semibold uppercase text-text-muted">
                {t('laplace.menu.shareAndCommunity')}
              </div>
              <button
                type="button"
                role="menuitem"
                data-testid="laplace-open-chaldea-app-btn"
                disabled={!active}
                onClick={() => {
                  setOverflowOpen(false);
                  void handleOpenInChaldea();
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-bg-hover disabled:opacity-40"
              >
                <ExternalLink size={13} />
                <span>{t('laplace.header.openInChaldea')}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={!active}
                onClick={() => void handleCopyShareCode()}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-bg-hover disabled:opacity-40"
              >
                <Copy size={13} />
                <span>{t('laplace.menu.copyShareCode')}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={!active}
                onClick={() => void handleCopyDeepLink()}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-bg-hover disabled:opacity-40"
              >
                <ExternalLink size={13} />
                <span>{t('laplace.menu.copyDeepLink')}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                data-testid="laplace-upload-menu-item"
                onClick={() => {
                  setOverflowOpen(false);
                  setUploadedTeamId(null);
                  setUploadError(null);
                  setUploadModalOpen(true);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-bg-hover"
              >
                <UploadCloud size={13} className={uploadGate.allowed ? 'text-accent' : 'text-text-muted'} />
                <span>{t('laplace.menu.uploadToChaldea')}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setOverflowOpen(false);
                  setEnvModalOpen(true);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-bg-hover"
              >
                <Sliders size={13} />
                <span>{t('laplace.menu.envSettings')}</span>
              </button>
            </div>
          )}
        </div>
      </header>

      {/* Banners */}
      {error && (
        <div
          role="alert"
          className="mx-3 mt-2 flex items-center justify-between gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-1.5 text-xs text-rose-600 dark:text-rose-300"
        >
          <span>{error}</span>
          <button
            type="button"
            onClick={store.clearError}
            aria-label={t('laplace.common.close')}
            className="rounded p-0.5 hover:bg-rose-500/15"
          >
            <X size={13} />
          </button>
        </div>
      )}
      {snapshot && snapshot.isLaplaceSharable === false && (
        <div className="mx-3 mt-2 flex items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-700 dark:text-amber-300">
          <AlertTriangle size={14} className="shrink-0" />
          <span>{t('laplace.header.complexAiBanner')}</span>
        </div>
      )}
      {counterexampleHighlight && (
        <div
          role="alert"
          data-testid="laplace-counterexample-banner"
          className="mx-3 mt-2 flex items-start justify-between gap-2.5 rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning"
        >
          <div className="flex min-w-0 items-start gap-2">
            <AlertTriangle size={15} className="mt-0.5 shrink-0" aria-hidden="true" />
            <div className="min-w-0 space-y-0.5">
              <div className="font-semibold">
                {t('stressTest.replay.bannerTitle', {
                  wave: counterexampleHighlight.wave,
                  turn: counterexampleHighlight.turn,
                })}
              </div>
              <div className="font-mono tabular-nums break-words text-[11px]">
                {t('stressTest.replay.bannerBody', {
                  category: t(`stressTest.categories.${counterexampleHighlight.category}`, {
                    defaultValue: counterexampleHighlight.category,
                  }),
                  deficit: t(`stressTest.deficits.${counterexampleHighlight.deficitMetric}`, {
                    value:
                      counterexampleHighlight.deficitMetric === 'np'
                        ? counterexampleHighlight.deficitValue.toFixed(1)
                        : Math.round(counterexampleHighlight.deficitValue).toLocaleString(),
                  }),
                  rng:
                    counterexampleHighlight.rngMode === 'min_0.9'
                      ? t('stressTest.replay.rngMin')
                      : t('stressTest.replay.rngSampled'),
                  seed: counterexampleHighlight.seedHash,
                })}
              </div>
              {counterexampleHighlight.suggestedRemedyHint && (
                <div className="text-[11px] opacity-90 break-words">
                  {counterexampleHighlight.suggestedRemedyHint}
                </div>
              )}
            </div>
          </div>
          <button
            type="button"
            data-testid="laplace-counterexample-dismiss"
            onClick={store.clearCounterexampleHighlight}
            aria-label={t('stressTest.replay.clear')}
            title={t('stressTest.replay.clear')}
            className="inline-flex h-10 w-10 sm:h-7 sm:w-7 shrink-0 items-center justify-center rounded-lg hover:bg-warning/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      )}

      {/* MAIN SCROLL BODY */}
      <main className="laplace-body">
        {!snapshot ? (
          <div
            data-testid="laplace-empty-onboarding"
            className="mx-auto my-auto w-full max-w-2xl space-y-3.5 py-2"
          >
            {/* Hero Title */}
            <div className="flex items-start gap-3 rounded-2xl border border-border bg-bg-secondary p-4">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-accent/12 text-accent">
                <Swords size={20} aria-hidden="true" />
              </div>
              <div className="min-w-0 flex-1 space-y-1">
                <h2 className="text-sm font-semibold text-text-primary">
                  {t('laplace.empty.title')}
                </h2>
                <p className="text-xs leading-relaxed text-text-secondary">
                  {t('laplace.empty.subtitle')}
                </p>
              </div>
            </div>

            {/* Inline actionable guidance alert when something is missing */}
            {startGuideError && (
              <div
                role="alert"
                data-testid="laplace-empty-guidance-alert"
                className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-800 dark:text-amber-200"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <AlertTriangle size={15} className="shrink-0" aria-hidden="true" />
                  <span className="break-words">{startGuideError}</span>
                </div>
                <div className="flex shrink-0 flex-wrap gap-1.5">
                  {startReadiness.missingFormation && (
                    <button
                      type="button"
                      data-testid="laplace-quickfix-formation-btn"
                      onClick={() => setFormationEditorOpen(true)}
                      className="min-h-[34px] rounded-lg border border-amber-500/40 bg-bg-primary px-2.5 py-1 text-xs font-semibold text-text-primary hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      {t('laplace.empty.quickFixFormation')}
                    </button>
                  )}
                  {(startReadiness.missingQuest || startReadiness.missingPhase) && (
                    <button
                      type="button"
                      data-testid="laplace-quickfix-quest-btn"
                      onClick={() => setQuestPickerOpen(true)}
                      className="min-h-[34px] rounded-lg border border-amber-500/40 bg-bg-primary px-2.5 py-1 text-xs font-semibold text-text-primary hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      {t('laplace.empty.quickFixQuest')}
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Ready-to-start bar when formation & quest are already loaded */}
            {startReadiness.ready && (
              <div
                data-testid="laplace-empty-ready-card"
                className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-accent/40 bg-accent/10 p-4"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="text-xs font-semibold text-accent">
                    {t('laplace.empty.readyTitle')}
                  </div>
                  <div className="truncate text-xs text-text-primary">
                    {t('laplace.empty.readySummary', {
                      servants: startReadiness.servantCount,
                      quest:
                        startReadiness.questRef?.questName ||
                        tempQuest?.name ||
                        t('laplace.header.questFallback', {
                          id: startReadiness.questRef?.questId ?? '—',
                        }),
                      phase: startReadiness.questRef?.phase ?? 1,
                    })}
                  </div>
                </div>
                <button
                  type="button"
                  data-testid="laplace-start-session-btn"
                  disabled={busy}
                  onClick={() => void handleStartSession()}
                  className="inline-flex min-h-[40px] shrink-0 items-center gap-1.5 rounded-xl accent-action px-4 py-2 text-xs font-semibold disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  {busy ? (
                    <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                  ) : (
                    <Play size={14} aria-hidden="true" />
                  )}
                  <span>{t('laplace.footer.startSession')}</span>
                </button>
              </div>
            )}

            {/* 3 Direct Actionable Entry Cards */}
            <div className="space-y-3">
              {/* Step 1: Replay from Online Teams */}
              <section
                data-testid="laplace-empty-from-teams"
                className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border bg-bg-secondary p-4"
              >
                <div className="flex min-w-0 flex-1 items-start gap-3">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent/12 text-accent">
                    <Search size={17} aria-hidden="true" />
                  </div>
                  <div className="min-w-0 space-y-0.5">
                    <h3 className="text-xs font-semibold text-text-primary">
                      {t('laplace.empty.step1Title')}
                    </h3>
                    <p className="text-xs text-text-secondary">{t('laplace.empty.step1Desc')}</p>
                  </div>
                </div>
                <button
                  type="button"
                  data-testid="laplace-empty-open-teams-btn"
                  onClick={() => {
                    if (onOpenTeamSearch) {
                      onOpenTeamSearch();
                    } else {
                      setTeamSearchModalOpen(true);
                    }
                  }}
                  className={clsx(
                    'inline-flex min-h-[40px] shrink-0 items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                    !startReadiness.ready
                      ? 'accent-action'
                      : 'border border-border bg-bg-primary text-text-primary hover:bg-bg-hover',
                  )}
                >
                  <Search size={14} aria-hidden="true" />
                  <span>{t('laplace.empty.step1Action')}</span>
                </button>
              </section>

              {/* Step 2: Load from My Battle Library */}
              <section
                data-testid="laplace-empty-from-library"
                className="space-y-3 rounded-2xl border border-border bg-bg-secondary p-4"
              >
                <div className="flex items-start gap-3">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-bg-tertiary text-text-primary">
                    <FolderOpen size={17} aria-hidden="true" />
                  </div>
                  <div className="min-w-0 space-y-0.5">
                    <h3 className="text-xs font-semibold text-text-primary">
                      {t('laplace.empty.step2Title')}
                    </h3>
                    <p className="text-xs text-text-secondary">{t('laplace.empty.step2Desc')}</p>
                  </div>
                </div>
                {librarySummaries.length > 0 ? (
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                    <select
                      data-testid="laplace-empty-library-select"
                      aria-label={t('laplace.empty.step2SelectLabel')}
                      value={effectiveSelectedLibraryId}
                      onChange={(e) => setSelectedLibraryId(e.target.value)}
                      className={clsx(
                        settingsSelectClass,
                        'min-h-[40px] min-w-0 flex-1 rounded-xl px-3 py-2 text-xs',
                      )}
                    >
                      {librarySummaries.map(({ entry, readiness, label }) => {
                        const statusTag = readiness.ready
                          ? t('laplace.empty.step2TagReady')
                          : readiness.missingFormation && readiness.missingQuest
                            ? t('laplace.empty.step2TagNeedBoth')
                            : readiness.missingFormation
                              ? t('laplace.empty.step2TagNeedFormation')
                              : readiness.missingPhase
                                ? t('laplace.empty.step2TagNeedPhase')
                                : t('laplace.empty.step2TagNeedQuest');
                        return (
                          <option key={entry.id} value={entry.id}>
                            {`${label} (${statusTag})`}
                          </option>
                        );
                      })}
                    </select>
                    <button
                      type="button"
                      data-testid="laplace-empty-load-library-btn"
                      disabled={busy || !effectiveSelectedLibraryId}
                      onClick={() => void handleLoadFromLibrary()}
                      className="inline-flex min-h-[40px] shrink-0 items-center justify-center gap-1.5 rounded-xl border border-border bg-bg-primary px-3.5 py-2 text-xs font-semibold text-text-primary hover:bg-bg-hover disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      <Play size={14} aria-hidden="true" />
                      <span>{t('laplace.empty.step2Action')}</span>
                    </button>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-border bg-bg-primary/60 px-3 py-2.5 text-xs text-text-secondary">
                    <span>{t('laplace.empty.step2Empty')}</span>
                    <button
                      type="button"
                      onClick={() => useShellNavigationStore.getState().setPage('battle')}
                      className="min-h-[34px] shrink-0 rounded-lg border border-border bg-bg-secondary px-2.5 py-1 text-xs font-medium text-accent hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      {t('laplace.empty.step2GoLibrary')}
                    </button>
                  </div>
                )}
              </section>

              {/* Step 3: Temporary Party & Quest Quick Run */}
              <section
                data-testid="laplace-empty-temp-setup"
                className="space-y-3 rounded-2xl border border-border bg-bg-secondary p-4"
              >
                <div className="flex items-start gap-3">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-bg-tertiary text-text-primary">
                    <Sliders size={17} aria-hidden="true" />
                  </div>
                  <div className="min-w-0 space-y-0.5">
                    <h3 className="text-xs font-semibold text-text-primary">
                      {t('laplace.empty.step3Title')}
                    </h3>
                    <p className="text-xs text-text-secondary">{t('laplace.empty.step3Desc')}</p>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  {/* Temporary Formation */}
                  <div className="flex items-center justify-between gap-2 rounded-xl border border-border bg-bg-primary p-3">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-1.5 text-[11px] font-semibold text-text-secondary">
                        <Users size={13} aria-hidden="true" />
                        <span>{t('laplace.empty.step3FormationLabel')}</span>
                      </div>
                      <div className="truncate text-xs font-medium text-text-primary">
                        {startReadiness.servantCount > 0
                          ? t('laplace.empty.step3FormationReady', {
                              count: startReadiness.servantCount,
                            })
                          : t('laplace.empty.step3FormationEmpty')}
                      </div>
                    </div>
                    <button
                      type="button"
                      data-testid="laplace-empty-pick-formation-btn"
                      onClick={() => setFormationEditorOpen(true)}
                      className="min-h-[40px] shrink-0 rounded-xl border border-border bg-bg-secondary px-3 py-1.5 text-xs font-medium text-text-primary hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      {startReadiness.servantCount > 0
                        ? t('laplace.empty.step3EditFormation')
                        : t('laplace.empty.step3PickFormation')}
                    </button>
                  </div>

                  {/* Target Quest & Phase */}
                  <div className="flex flex-col gap-2 rounded-xl border border-border bg-bg-primary p-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-1.5 text-[11px] font-semibold text-text-secondary">
                          <MapPin size={13} aria-hidden="true" />
                          <span>{t('laplace.empty.step3QuestLabel')}</span>
                        </div>
                        <div className="truncate text-xs font-medium text-text-primary">
                          {startReadiness.questRef
                            ? `${
                                startReadiness.questRef.questName ||
                                tempQuest?.name ||
                                t('laplace.header.questFallback', {
                                  id: startReadiness.questRef.questId,
                                })
                              } · P${startReadiness.questRef.phase}`
                            : startReadiness.questIdWithoutPhase
                              ? tempQuest?.name ||
                                t('laplace.header.questFallback', {
                                  id: startReadiness.questIdWithoutPhase,
                                })
                              : t('laplace.empty.step3QuestEmpty')}
                        </div>
                      </div>
                      <button
                        type="button"
                        data-testid="laplace-empty-pick-quest-btn"
                        onClick={() => setQuestPickerOpen(true)}
                        className="min-h-[40px] shrink-0 rounded-xl border border-border bg-bg-secondary px-3 py-1.5 text-xs font-medium text-text-primary hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        {startReadiness.questRef || startReadiness.questIdWithoutPhase
                          ? t('laplace.empty.step3ChangeQuest')
                          : t('laplace.empty.step3PickQuest')}
                      </button>
                    </div>
                    {tempQuest && (tempQuest.phases?.length ?? 0) > 1 && (
                      <label className="flex items-center justify-between gap-2 border-t border-border/60 pt-2 text-[11px] text-text-secondary">
                        <span>{t('laplace.empty.step3PhaseLabel')}</span>
                        <select
                          data-testid="laplace-empty-phase-select"
                          aria-label={t('laplace.empty.step3PhaseLabel')}
                          value={tempQuest.phase ?? ''}
                          onChange={(e) => {
                            const nextPhase = Number(e.target.value);
                            setTempQuest((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    phase: Number.isFinite(nextPhase) && nextPhase > 0 ? nextPhase : null,
                                  }
                                : prev,
                            );
                            setStartGuideError(null);
                          }}
                          className={clsx(
                            settingsSelectClass,
                            'min-h-[34px] rounded-lg px-2 py-1 text-xs',
                          )}
                        >
                          {(tempQuest.phases ?? []).map((ph) => (
                            <option key={ph} value={ph}>
                              {t('laplace.empty.step3PhaseOption', { phase: ph })}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                  </div>
                </div>

                <div className="flex justify-end">
                  <button
                    type="button"
                    data-testid="laplace-empty-start-temp-btn"
                    disabled={busy}
                    onClick={() => void handleStartSession()}
                    className={clsx(
                      'inline-flex min-h-[40px] items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold transition disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                      startReadiness.ready
                        ? 'accent-action'
                        : 'border border-border bg-bg-primary text-text-primary hover:bg-bg-hover',
                    )}
                  >
                    {busy ? (
                      <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                    ) : (
                      <Play size={14} aria-hidden="true" />
                    )}
                    <span>{t('laplace.empty.step3StartBtn')}</span>
                  </button>
                </div>
              </section>
            </div>
          </div>
        ) : (
          <>
            {/* 2. ENEMY & ALLY ARENA ("楚河 汉界") */}
            <div className="laplace-arena-grid">
              {/* Enemy Zone (3-col right-to-left, up to 6) */}
              <section className="space-y-2" aria-label={t('laplace.zone.enemies')}>
                <div className="flex items-center justify-between text-xs font-semibold text-text-secondary">
                  <span>{t('laplace.zone.enemies')}</span>
                  <span className="font-mono text-[11px]">
                    W{snapshot.wave}/{snapshot.totalWaves} · {snapshot.enemyRemaining}
                  </span>
                </div>
                <div className="relative">
                  <div className="laplace-enemy-grid" data-testid="laplace-enemy-grid">
                    {enemySlots.map((enemy, idx) => {
                      if (!enemy) {
                        return (
                          <div
                            key={`empty-enemy-${idx}`}
                            className="laplace-unit-card min-h-[110px] items-center justify-center text-[11px] text-text-muted opacity-50"
                          >
                            E{idx + 1} —
                          </div>
                        );
                      }
                      const hpPct =
                        enemy.maxHp > 0 ? Math.max(0, Math.min(100, (enemy.hp / enemy.maxHp) * 100)) : 0;
                      const isDead = enemy.hp <= 0 || enemy.alive === false;
                      const isTargeted = enemy.targeted || store.selectedEnemySlot === enemy.slot;
                      return (
                        <article
                          key={`enemy-${enemy.slot}`}
                          className="laplace-unit-card"
                          data-targeted={isTargeted}
                          data-dead={isDead}
                          data-testid={`laplace-enemy-card-${enemy.slot}`}
                        >
                          <div className="flex items-center justify-between gap-1">
                            <label className="inline-flex items-center gap-1 text-[11px] font-semibold cursor-pointer">
                              <input
                                type="radio"
                                name="laplace-enemy-target"
                                checked={isTargeted}
                                disabled={isDead || busy}
                                onChange={() => {
                                  store.setSelectedEnemySlot(enemy.slot);
                                  void store.step({ kind: 'target', enemy: enemy.slot });
                                }}
                              />
                              <span>E{enemy.slot + 1}</span>
                            </label>
                            <span className="text-[11px] text-text-muted">Lv.{enemy.lv}</span>
                          </div>

                          <div className="flex items-center gap-2 min-w-0">
                            {enemy.icon ? (
                              <FgoAssetImage src={enemy.icon} className="h-9 w-9 shrink-0 rounded-lg object-cover" />
                            ) : (
                              <div className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-bg-tertiary text-xs font-bold">
                                E{enemy.slot + 1}
                              </div>
                            )}
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-xs font-semibold text-text-primary">
                                {enemy.name}
                              </div>
                              <div className="flex items-center gap-1 text-[11px] text-text-secondary">
                                <span>
                                  {t('laplace.zone.charge', { current: enemy.charge, max: enemy.maxCharge })}
                                </span>
                                {enemy.hpBars > 1 && (
                                  <span className="rounded bg-amber-500/15 px-1 text-amber-600 dark:text-amber-300">
                                    {t('laplace.zone.bars', { current: enemy.currentBar, total: enemy.hpBars })}
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>

                          {/* Exact HP */}
                          <div className="space-y-0.5">
                            <div className="flex justify-between font-mono text-[11px]">
                              <span className="text-text-muted">HP</span>
                              <span className="font-semibold">
                                {enemy.hp.toLocaleString()} / {enemy.maxHp.toLocaleString()}
                              </span>
                            </div>
                            <div className="laplace-progress-track">
                              <div className="laplace-enemy-hp-fill" style={{ width: `${hpPct}%` }} />
                            </div>
                          </div>

                          {/* Buffs / Traits trigger */}
                          <button
                            type="button"
                            onClick={() => setDetailUnit({ title: enemy.name, unit: enemy })}
                            className="flex flex-wrap items-center gap-1 rounded-md bg-bg-primary/70 px-1.5 py-1 text-left text-[11px] text-text-secondary hover:bg-bg-hover"
                          >
                            <span>{t('laplace.zone.buffCount', { count: enemy.buffs.length })}</span>
                            <span>·</span>
                            <span>{t('laplace.zone.traitCount', { count: enemy.traits.length })}</span>
                          </button>
                        </article>
                      );
                    })}
                  </div>

                  {snapshot.won && (
                    <div className="laplace-win-overlay" data-testid="laplace-battle-win">
                      <span className="text-2xl font-black tracking-wide text-amber-500 drop-shadow-xs">
                        {t('laplace.zone.battleWin')}
                      </span>
                    </div>
                  )}
                </div>
              </section>

              {/* Ally Zone (3 Frontline + Expandable 3 Backline) */}
              <section className="space-y-2" aria-label={t('laplace.zone.alliesFront')}>
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-semibold text-text-secondary">
                    {t('laplace.zone.alliesFront')}
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() =>
                        store.setTargetSelectionMode(
                          store.targetSelectionMode === 'manual' ? 'preset' : 'manual',
                        )
                      }
                      className="rounded-md border border-border bg-bg-primary px-2 py-0.5 text-[11px] font-medium text-text-secondary hover:bg-bg-hover"
                    >
                      {store.targetSelectionMode === 'manual'
                        ? t('laplace.zone.targetModeManual')
                        : t('laplace.zone.targetModePreset')}
                    </button>
                    <button
                      type="button"
                      data-testid="laplace-toggle-backline-btn"
                      aria-expanded={backlineExpanded}
                      onClick={() => setBacklineExpanded((v) => !v)}
                      className="inline-flex items-center gap-1 rounded-md border border-border bg-bg-primary px-2 py-0.5 text-[11px] font-medium text-text-secondary hover:bg-bg-hover"
                    >
                      {backlineExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                      <span>
                        {backlineExpanded
                          ? t('laplace.zone.collapseBackline')
                          : t('laplace.zone.expandBackline')}
                      </span>
                    </button>
                  </div>
                </div>

                <div className="laplace-ally-grid" data-testid="laplace-frontline-grid">
                  {frontlineSlots.map((ally, idx) => {
                    if (!ally) {
                      return (
                        <div
                          key={`empty-ally-${idx}`}
                          className="laplace-unit-card min-h-[150px] items-center justify-center text-[11px] text-text-muted opacity-50"
                        >
                          #{idx + 1} —
                        </div>
                      );
                    }
                    const hpPct =
                      ally.maxHp > 0 ? Math.max(0, Math.min(100, (ally.hp / ally.maxHp) * 100)) : 100;
                    const npPct = Math.max(0, Math.min(100, ally.np / 100));
                    const isTargeted =
                      store.targetSelectionMode === 'preset'
                        ? store.presetAllySlot === idx
                        : ally.targeted;

                    return (
                      <article
                        key={ally.instanceId || `ally-${idx}`}
                        className="laplace-unit-card"
                        data-targeted={isTargeted}
                        data-testid={`laplace-ally-card-${idx}`}
                      >
                        <div className="flex items-center justify-between gap-1">
                          <label className="inline-flex items-center gap-1 text-[11px] font-semibold cursor-pointer">
                            <input
                              type="radio"
                              name="laplace-ally-target"
                              checked={store.presetAllySlot === idx}
                              onChange={() => store.setPresetAllySlot(idx)}
                            />
                            <span>#{idx + 1}</span>
                          </label>
                          {ally.isSupport && (
                            <span className="rounded bg-accent/15 px-1.5 py-0.5 text-[11px] font-semibold text-accent">
                              {ally.isStoryNpc
                                ? t('laplace.zone.npc')
                                : t('laplace.zone.support')}
                            </span>
                          )}
                        </div>

                        <div className="flex items-center gap-2 min-w-0">
                          {ally.icon ? (
                            <FgoAssetImage src={ally.icon} className="h-9 w-9 shrink-0 rounded-lg object-cover" />
                          ) : (
                            <div className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-bg-tertiary text-xs font-bold">
                              S{idx + 1}
                            </div>
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-xs font-semibold text-text-primary">
                              {ally.name}
                            </div>
                            <div className="text-[11px] text-text-muted">
                              {ally.lv ? `Lv.${ally.lv}` : ally.instanceId}
                            </div>
                          </div>
                        </div>

                        {/* Exact HP + 2-decimal NP */}
                        <div className="space-y-1">
                          <div className="space-y-0.5">
                            <div className="flex justify-between font-mono text-[11px]">
                              <span className="text-text-muted">HP</span>
                              <span>
                                {ally.hp.toLocaleString()}/{ally.maxHp.toLocaleString()}
                              </span>
                            </div>
                            <div className="laplace-progress-track">
                              <div className="laplace-hp-fill" style={{ width: `${hpPct}%` }} />
                            </div>
                          </div>
                          <div className="space-y-0.5">
                            <div className="flex justify-between font-mono text-[11px]">
                              <span className="text-text-muted">NP</span>
                              <span
                                className="font-bold text-text-primary"
                                data-testid={`laplace-ally-np-${idx}`}
                              >
                                {formatNp2(ally.np)}
                              </span>
                            </div>
                            <div className="laplace-progress-track">
                              <div
                                className="laplace-np-fill"
                                data-ready={ally.np >= 10000}
                                style={{ width: `${npPct}%` }}
                              />
                            </div>
                          </div>
                        </div>

                        {/* 3 Active Skills */}
                        <div className="grid grid-cols-3 gap-1">
                          {ally.skills.slice(0, 3).map((sk, skIdx) => (
                            <button
                              key={`${ally.instanceId}-sk-${skIdx}`}
                              type="button"
                              data-testid={`laplace-ally-${idx}-skill-${skIdx}`}
                              disabled={!sk.available || busy}
                              title={`${sk.name}${sk.cd > 0 ? ` (CD ${sk.cd})` : ''}`}
                              onClick={() => handleServantSkillClick(idx, skIdx, ally)}
                              className="relative flex flex-col items-center justify-center rounded-lg border border-border bg-bg-primary p-1 text-[11px] hover:border-accent disabled:opacity-45"
                            >
                              {sk.icon ? (
                                <FgoAssetImage src={sk.icon} className="h-6 w-6 rounded" />
                              ) : (
                                <span className="font-bold">S{skIdx + 1}</span>
                              )}
                              <span className="max-w-full truncate text-[11px] text-text-secondary">
                                {sk.cd > 0 ? `CD ${sk.cd}` : `S${skIdx + 1}`}
                              </span>
                            </button>
                          ))}
                        </div>

                        {/* Buffs drawer trigger */}
                        <button
                          type="button"
                          onClick={() => setDetailUnit({ title: ally.name, unit: ally })}
                          className="flex items-center justify-between rounded-md bg-bg-primary/70 px-1.5 py-1 text-[11px] text-text-secondary hover:bg-bg-hover"
                        >
                          <span>{t('laplace.zone.buffCount', { count: ally.buffs.length })}</span>
                          <span className="truncate font-mono">
                            {CARD_META[ally.npInfo.cardType]?.short ?? 'NP'}
                          </span>
                        </button>
                      </article>
                    );
                  })}
                </div>

                {/* Expandable Backline (3) */}
                {backlineExpanded && (
                  <div
                    className="laplace-ally-grid rounded-xl border border-dashed border-border bg-bg-secondary/40 p-2"
                    data-testid="laplace-backline-grid"
                  >
                    {backlineSlots.map((sub, idx) => (
                      <div
                        key={sub?.instanceId ?? `back-${idx}`}
                        className="rounded-lg border border-border bg-bg-primary p-2 text-xs"
                      >
                        <div className="flex items-center justify-between text-[11px] text-text-muted">
                          <span>#{idx + 4}</span>
                          {sub?.isSupport && <span className="text-accent">{t('laplace.zone.support')}</span>}
                        </div>
                        <div className="truncate font-semibold text-text-primary">
                          {sub ? sub.name : '—'}
                        </div>
                        {sub && (
                          <div className="mt-1 font-mono text-[11px] text-text-secondary">
                            HP {sub.hp.toLocaleString()} · NP {formatNp2(sub.np)}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>

            {/* 3. FIELD INFO BAR */}
            <button
              type="button"
              data-testid="laplace-field-bar"
              onClick={() => setFieldDrawerOpen(true)}
              className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-bg-secondary px-3 py-2 text-left text-xs hover:bg-bg-hover"
            >
              <span className="font-semibold text-text-secondary">{t('laplace.zone.fieldInfo')}</span>
              {snapshot.fieldTraits.length === 0 && snapshot.fieldBuffs.length === 0 ? (
                <span className="text-text-muted">{t('laplace.zone.noFieldEffects')}</span>
              ) : (
                <>
                  {snapshot.fieldTraits.map((tr) => (
                    <span
                      key={tr.id}
                      className="rounded-full border border-border bg-bg-primary px-2 py-0.5 text-[11px]"
                    >
                      {tr.name}
                    </span>
                  ))}
                  {snapshot.fieldBuffs.map((bf, i) => (
                    <span
                      key={`${bf.name}-${i}`}
                      className="rounded-full bg-accent/15 px-2 py-0.5 text-[11px] font-medium text-accent"
                    >
                      {bf.name}
                    </span>
                  ))}
                </>
              )}
            </button>

            {/* 4. STRUCTURED RECORDER & TIMELINE (BattleRecorderPanel) */}
            <section
              className="rounded-xl border border-border bg-bg-secondary p-3 space-y-2"
              aria-label={t('laplace.recorder.title')}
              data-testid="laplace-recorder-panel"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="flex items-center gap-1.5 text-xs font-bold text-text-primary">
                  <History size={14} className="text-accent" />
                  <span>{t('laplace.recorder.title')}</span>
                </h3>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[11px] text-text-muted">
                    {t('laplace.recorder.stepCount', { count: store.traceLength })}
                  </span>
                </div>
              </div>

              {hasShortfallOrError && (
                <div
                  data-testid="laplace-shortfall-ai-banner"
                  role="status"
                  className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-xs"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-1.5 font-semibold text-amber-800 dark:text-amber-200">
                      <AlertTriangle size={14} className="shrink-0" />
                      <span>{t('laplace.ai.shortfallTitle')}</span>
                    </div>
                    <div className="flex flex-wrap gap-x-2.5 gap-y-0.5 text-[11px] text-text-secondary">
                      {shortfall.failed && <span>{t('laplace.ai.shortfallFailed')}</span>}
                      {shortfall.survivingEnemies.length > 0 && (
                        <span>
                          {t('laplace.ai.shortfallRemainHp', {
                            hp: shortfall.totalRemainingHp.toLocaleString(),
                            count: shortfall.survivingEnemies.length,
                          })}
                        </span>
                      )}
                      {shortfall.npShortfalls.map((npItem) => (
                        <span key={`np-gap-${npItem.slot}`}>
                          {t('laplace.ai.shortfallNp', {
                            name: npItem.name,
                            np: npItem.npPercent.toFixed(2),
                            deficit: npItem.deficitPercent.toFixed(2),
                          })}
                        </span>
                      ))}
                      {shortfall.overWaveTurn && (
                        <span>
                          {t('laplace.ai.shortfallOverTurn', {
                            wave: snapshot.wave,
                            totalWaves: snapshot.totalWaves,
                            turn: snapshot.turn,
                          })}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {snapshot.recorder.length === 0 ? (
                <p className="text-xs text-text-muted">{t('laplace.recorder.empty')}</p>
              ) : (
                <div className="space-y-2">
                  {snapshot.recorder.map((group) => {
                    const gKey = `w${group.wave}-t${group.turn}`;
                    const collapsed = Boolean(collapsedGroups[gKey]);
                    return (
                      <div key={gKey} className="rounded-lg border border-border bg-bg-primary">
                        <button
                          type="button"
                          aria-expanded={!collapsed}
                          onClick={() =>
                            setCollapsedGroups((prev) => ({ ...prev, [gKey]: !prev[gKey] }))
                          }
                          className="flex w-full items-center justify-between px-3 py-1.5 text-xs font-semibold"
                        >
                          <span>
                            {t('laplace.recorder.waveTurnGroup', {
                              wave: group.wave,
                              turn: group.turn,
                              count: group.entries.length,
                            })}
                          </span>
                          {collapsed ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
                        </button>
                        {!collapsed && (
                          <ol className="divide-y divide-border/70 border-t border-border/70 text-xs">
                            {group.entries.map((entry) => (
                              <li
                                key={`${gKey}-${entry.stepIndex}`}
                                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                              >
                                <div className="min-w-0 flex-1 space-y-0.5">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="rounded bg-bg-secondary px-1.5 py-0.5 font-mono text-[11px] text-text-muted">
                                      #{entry.stepIndex + 1}
                                    </span>
                                    <span className="font-medium text-text-primary">{entry.label}</span>
                                    {entry.detail && (
                                      <span className="text-[11px] text-text-secondary">
                                        {entry.detail}
                                      </span>
                                    )}
                                  </div>
                                  {entry.cards && entry.cards.length > 0 && (
                                    <div className="flex flex-wrap gap-1">
                                      {entry.cards.map((c, ci) => (
                                        <span
                                          key={ci}
                                          className="laplace-card-chip rounded border px-1.5 py-0.5 text-[11px] font-medium"
                                          data-card-type={c.cardType}
                                        >
                                          {c.cardIndex === 'np' ? `S${c.actor + 1} NP` : `S${c.actor + 1} C${Number(c.cardIndex) + 1}`}
                                          {c.critical ? ` ★${t('laplace.attack.critToggle')}` : ''}
                                        </span>
                                      ))}
                                    </div>
                                  )}
                                  {(entry.lowDamage !== undefined || entry.npGain !== undefined || entry.starsGain !== undefined) && (
                                    <div className="flex flex-wrap gap-2 font-mono text-[11px] text-text-secondary">
                                      {entry.lowDamage !== undefined && (
                                        <span>
                                          {t('laplace.recorder.damageRange', {
                                            low: entry.lowDamage.toLocaleString(),
                                            avg: (entry.avgDamage ?? entry.lowDamage).toLocaleString(),
                                            high: (entry.highDamage ?? entry.lowDamage).toLocaleString(),
                                          })}
                                        </span>
                                      )}
                                      {entry.overkillHits !== undefined && entry.overkillHits > 0 && (
                                        <span className="text-amber-600 dark:text-amber-300">
                                          {t('laplace.recorder.overkill', { hits: entry.overkillHits })}
                                        </span>
                                      )}
                                      {entry.npGain !== undefined && entry.npGain > 0 && (
                                        <span className="text-sky-600 dark:text-sky-300">
                                          {t('laplace.recorder.npGain', { np: entry.npGain.toFixed(2) })}
                                        </span>
                                      )}
                                      {entry.starsGain !== undefined && entry.starsGain > 0 && (
                                        <span className="text-emerald-600 dark:text-emerald-300">
                                          {t('laplace.recorder.starsGain', { stars: entry.starsGain })}
                                        </span>
                                      )}
                                    </div>
                                  )}
                                </div>
                                <button
                                  type="button"
                                  data-testid={`laplace-rewind-step-${entry.stepIndex}`}
                                  disabled={busy}
                                  onClick={() => void store.rewind(entry.stepIndex)}
                                  className="shrink-0 rounded-md border border-border bg-bg-secondary px-2 py-1 text-[11px] text-text-secondary hover:bg-bg-hover hover:text-text-primary disabled:opacity-40"
                                >
                                  {t('laplace.recorder.rewindHere')}
                                </button>
                              </li>
                            ))}
                          </ol>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </>
        )}
      </main>

      {/* 5. STICKY FOOTER (Safe-Area Aware, Streamlined to Stars + M1-M3 + Env Pill + Undo/Reset + Attack) */}
      <footer className="laplace-sticky-footer">
        {/* Compact Aux Row: Stars + M1/M2/M3 + unified Environment Pill */}
        <div className="laplace-footer-aux flex flex-wrap items-center gap-2 text-xs">
          <span className="rounded-lg border border-border bg-bg-primary px-2 py-1 font-mono">
            ✦ {t('laplace.footer.stars')} {snapshot ? Math.round(snapshot.stars) : 0}
          </span>

          {/* Master Skills 1/2/3 */}
          <div className="flex items-center gap-1" role="group" aria-label={t('laplace.footer.masterSkills')}>
            {[0, 1, 2].map((idx) => {
              const sk = snapshot?.mysticCode?.skills?.[idx];
              return (
                <button
                  key={`mc-sk-${idx}`}
                  type="button"
                  data-testid={`laplace-master-skill-${idx}`}
                  disabled={!active || busy || (sk ? !sk.available : false)}
                  onClick={() => handleMasterSkillClick(idx)}
                  className="inline-flex min-h-[34px] sm:min-h-0 items-center gap-1 rounded-lg border border-border bg-bg-primary px-2 py-1 text-[11px] font-medium hover:border-accent disabled:opacity-40"
                >
                  {sk?.isOrderChange && <ArrowLeftRight size={11} />}
                  <span>
                    {sk?.isOrderChange
                      ? t('laplace.footer.orderChange')
                      : `M${idx + 1}${sk && sk.cd > 0 ? ` (${sk.cd})` : ''}`}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Unified Environment & Command Spells Pill */}
          <button
            type="button"
            data-testid="laplace-env-pill-btn"
            aria-label={t('laplace.footer.envPillAria')}
            onClick={() => setEnvModalOpen(true)}
            className={clsx(
              'ml-auto inline-flex min-h-[34px] sm:min-h-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
              envBadge
                ? 'border-accent/50 bg-accent/12 text-accent'
                : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover hover:text-text-primary',
            )}
          >
            <Sliders size={12} aria-hidden="true" />
            <span>{t('laplace.footer.envPill')}</span>
            {envBadge && (
              <span
                data-testid="laplace-env-pill-badge"
                className="rounded-full bg-accent/20 px-1.5 py-0.2 font-mono text-[10px] font-semibold text-accent"
              >
                {envBadge}
              </span>
            )}
          </button>
        </div>

        {/* Primary Action Row */}
        <div className="laplace-footer-actions flex items-center gap-2">
          <button
            type="button"
            data-testid="laplace-undo-btn"
            disabled={!active || busy || store.traceLength === 0}
            onClick={() => void store.undo()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-border bg-bg-primary px-3 py-2 text-xs font-medium hover:bg-bg-hover disabled:opacity-40"
          >
            <Undo2 size={14} />
            <span>{t('laplace.footer.undo')}</span>
          </button>
          <button
            type="button"
            data-testid="laplace-reset-btn"
            disabled={!active || busy}
            onClick={() => void store.reset()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-border bg-bg-primary px-3 py-2 text-xs font-medium hover:bg-bg-hover disabled:opacity-40"
          >
            <RotateCcw size={14} />
            <span>{t('laplace.footer.reset')}</span>
          </button>
          <button
            type="button"
            data-testid="laplace-attack-btn"
            disabled={!active || busy || Boolean(snapshot?.finished)}
            onClick={openAttackModal}
            className="ml-auto inline-flex items-center gap-2 rounded-xl accent-action px-5 py-2 text-xs font-bold shadow-xs disabled:opacity-40"
          >
            <Swords size={15} />
            <span>{t('laplace.footer.attack')}</span>
          </button>
        </div>
      </footer>

      {/* MODAL 1: Attack / Card Picker (3 NPs + 5 Face Cards + Crit Toggles + Advanced Card Selection) */}
      <ModalDialog
        open={attackModalOpen && Boolean(snapshot)}
        onClose={() => setAttackModalOpen(false)}
        ariaLabel={t('laplace.attack.title')}
        zIndexClass={subModalZIndex}
        backdropClassName="laplace-modal-backdrop laplace-modal-backdrop-full items-end sm:items-center p-3 bg-black/55"
        panelClassName="laplace-modal-panel laplace-modal-panel-full max-w-2xl"
        data-testid="laplace-attack-modal"
      >
        {snapshot && (
          <>
            <div className="laplace-modal-header flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
              <h2 className="text-sm font-bold">{t('laplace.attack.title')}</h2>
              <button
                type="button"
                onClick={() => setAttackModalOpen(false)}
                aria-label={t('laplace.common.close')}
                className="rounded-lg p-1 text-text-secondary hover:bg-bg-hover"
              >
                <X size={16} />
              </button>
            </div>

            <div className="laplace-modal-body laplace-attack-modal-body min-h-0 flex-1 overflow-y-auto p-4 space-y-3">
              {/* Top 3 Noble Phantasms */}
              <div className="space-y-1.5">
                <div className="text-[11px] font-semibold text-text-secondary">
                  {t('laplace.attack.npSection')}
                </div>
                <div className="grid grid-cols-3 gap-2">
                  {npCards.map((opt) => {
                    const ally = snapshot.frontline[opt.actor];
                    const orderIdx = selectedAttackCards.findIndex(
                      (c) => c.actor === opt.actor && c.card === 'np',
                    );
                    return (
                      <button
                        key={`np-${opt.actor}`}
                        type="button"
                        data-testid={`laplace-card-np-${opt.actor}`}
                        disabled={!opt.available}
                        aria-pressed={orderIdx >= 0}
                        onClick={() => toggleAttackCard(opt)}
                        className={`laplace-card-chip laplace-attack-np-btn flex flex-col items-start gap-1 rounded-xl border p-2.5 text-left text-xs disabled:opacity-40 ${
                          orderIdx >= 0 ? 'ring-2 ring-accent' : ''
                        }`}
                        data-card-type={opt.cardType}
                      >
                        <div className="flex w-full items-center justify-between gap-1">
                          <span className="font-bold truncate">{ally?.name ?? `S${opt.actor + 1}`} NP</span>
                          {orderIdx >= 0 && (
                            <span className="rounded-full bg-accent text-on-accent px-1.5 text-[11px] font-bold">
                              #{orderIdx + 1}
                            </span>
                          )}
                        </div>
                        <span className="text-[11px] text-text-secondary">
                          {CARD_META[opt.cardType]?.label ?? 'NP'} · {ally ? formatNp2(ally.np) : ''}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 5 Face Cards with individual Crit toggles */}
              <div className="space-y-1.5">
                <div className="text-[11px] font-semibold text-text-secondary">
                  {t('laplace.attack.faceSection')}
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                  {faceCards.slice(0, 5).map((opt) => {
                    const ally = snapshot.frontline[opt.actor];
                    const orderIdx = selectedAttackCards.findIndex(
                      (c) => c.actor === opt.actor && c.card === opt.cardIndex,
                    );
                    const chosen = orderIdx >= 0 ? selectedAttackCards[orderIdx] : null;
                    return (
                      <div
                        key={`face-${opt.actor}-${opt.cardIndex}`}
                        className={`laplace-card-chip laplace-attack-face-card flex flex-col gap-1.5 rounded-xl border p-2 text-xs ${
                          chosen ? 'ring-2 ring-accent' : ''
                        }`}
                        data-card-type={opt.cardType}
                      >
                        <button
                          type="button"
                          data-testid={`laplace-card-face-${opt.actor}-${opt.cardIndex}`}
                          disabled={!opt.available}
                          aria-pressed={Boolean(chosen)}
                          onClick={() => toggleAttackCard(opt)}
                          className="flex flex-col items-start gap-0.5 text-left disabled:opacity-40"
                        >
                          <div className="flex w-full items-center justify-between gap-1">
                            <span className="truncate font-semibold">{ally?.name ?? `S${opt.actor + 1}`}</span>
                            {chosen && (
                              <span className="rounded-full bg-accent text-on-accent px-1.5 text-[11px] font-bold">
                                #{orderIdx + 1}
                              </span>
                            )}
                          </div>
                          <span className="text-[11px] font-bold">
                            {CARD_META[opt.cardType]?.label ?? `#${opt.cardType}`}
                          </span>
                          {opt.expectedDamageRange && (
                            <span className="font-mono text-[11px] text-text-secondary">
                              {t('laplace.attack.expectedRange', {
                                low: opt.expectedDamageRange[0].toLocaleString(),
                                high: opt.expectedDamageRange[1].toLocaleString(),
                              })}
                            </span>
                          )}
                        </button>
                        <label className="mt-auto flex items-center gap-1.5 border-t border-border/50 pt-1 text-[11px] cursor-pointer">
                          <CheckboxInput
                            disabled={!chosen}
                            checked={Boolean(chosen?.critical)}
                            onChange={() => toggleCardCrit(opt.actor, opt.cardIndex)}
                          />
                          <span>{t('laplace.attack.critToggle')}</span>
                          {typeof opt.critRate === 'number' && (
                            <span className="ml-auto font-mono text-[11px] text-text-muted">
                              {opt.critRate}%
                            </span>
                          )}
                        </label>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>

            <div className="laplace-modal-footer flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-3">
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                <span className="text-text-secondary">{t('laplace.attack.selectedOrder')}:</span>
                {selectedAttackCards.map((c, idx) => (
                  <span
                    key={`${c.actor}-${c.card}-${idx}`}
                    className="rounded-md bg-bg-primary px-2 py-0.5 font-mono text-[11px]"
                  >
                    {idx + 1}. {c.card === 'np' ? `S${c.actor + 1} NP` : `S${c.actor + 1} C${Number(c.card) + 1}`}
                    {c.critical ? ' ★' : ''}
                  </span>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => setAttackModalOpen(false)}
                  className="rounded-lg border border-border bg-bg-primary px-3 py-1.5 text-xs"
                >
                  {t('laplace.attack.cancel')}
                </button>
                <button
                  type="button"
                  data-testid="laplace-attack-confirm-btn"
                  disabled={selectedAttackCards.length !== 3 || busy}
                  onClick={() => void executeAttack()}
                  className="rounded-lg accent-action px-4 py-1.5 text-xs font-bold disabled:opacity-40"
                >
                  {t('laplace.attack.execute')}
                </button>
              </div>
            </div>
          </>
        )}
      </ModalDialog>

      {/* MODAL 2: Skill Target / Choice Picker */}
      <ModalDialog
        open={Boolean(pendingSkill && snapshot)}
        onClose={() => setPendingSkill(null)}
        ariaLabel={t('laplace.target.title')}
        zIndexClass={subModalZIndex}
        backdropClassName="laplace-modal-backdrop p-3 bg-black/55"
        panelClassName="laplace-modal-panel max-w-md"
      >
        {pendingSkill && snapshot && (
          <>
            <div className="laplace-modal-header flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
              <h2 className="min-w-0 truncate text-sm font-bold">
                {pendingSkill.actorName} · {pendingSkill.skill.name}
              </h2>
              <button
                type="button"
                onClick={() => setPendingSkill(null)}
                aria-label={t('laplace.common.close')}
                className="rounded-lg p-1 text-text-secondary hover:bg-bg-hover"
              >
                <X size={16} />
              </button>
            </div>
            <div className="laplace-modal-body min-h-0 flex-1 overflow-y-auto p-4 space-y-3">
              {pendingSkill.skill.choiceOptions && pendingSkill.skill.choiceOptions.length > 0 ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {pendingSkill.skill.choiceOptions.map((opt, idx) => (
                    <button
                      key={opt}
                      type="button"
                      onClick={() => confirmPendingSkill({ choice: String(idx) })}
                      className="rounded-xl border border-border bg-bg-primary px-3 py-2 text-left text-xs font-medium hover:border-accent"
                    >
                      {idx + 1}. {opt}
                    </button>
                  ))}
                </div>
              ) : (
                <div className="grid grid-cols-3 gap-2">
                  {frontlineSlots.map((ally, idx) => (
                    <button
                      key={`pick-ally-${idx}`}
                      type="button"
                      disabled={!ally}
                      onClick={() => confirmPendingSkill({ ally: idx })}
                      className="rounded-xl border border-border bg-bg-primary p-2.5 text-center text-xs font-semibold hover:border-accent disabled:opacity-40"
                    >
                      <div>#{idx + 1}</div>
                      <div className="truncate">{ally?.name ?? '—'}</div>
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div className="laplace-modal-footer flex shrink-0 justify-end gap-2 border-t border-border px-4 py-3">
              <button
                type="button"
                onClick={() => confirmPendingSkill({})}
                className="rounded-lg border border-border bg-bg-primary px-3 py-1.5 text-xs"
              >
                {t('laplace.target.noTarget')}
              </button>
            </div>
          </>
        )}
      </ModalDialog>

      {/* MODAL 3: Order Change 6-Servant Swap (FGO-faithful horizontal 6-in-a-row strip) */}
      <ModalDialog
        open={swapModalOpen && Boolean(snapshot)}
        onClose={() => setSwapModalOpen(false)}
        ariaLabel={t('laplace.swap.title')}
        zIndexClass={subModalZIndex}
        backdropClassName="laplace-modal-backdrop p-3 bg-black/55"
        panelClassName="laplace-modal-panel laplace-modal-panel-swap max-w-3xl"
      >
        {snapshot && (
          <>
            <div className="laplace-modal-header flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
              <h2 className="text-[13px] font-bold">{t('laplace.swap.title')}</h2>
              <button
                type="button"
                onClick={() => setSwapModalOpen(false)}
                aria-label={t('laplace.common.close')}
                className="rounded-lg p-1 text-text-secondary hover:bg-bg-hover"
              >
                <X size={16} />
              </button>
            </div>
            <div className="laplace-modal-body min-h-0 flex-1 overflow-y-auto p-4">
              <div className="laplace-swap-grid">
                <div className="space-y-1.5 min-w-0">
                  <div className="text-[11px] font-semibold text-text-secondary">{t('laplace.swap.front')}</div>
                  <div className="grid grid-cols-3 gap-1.5">
                    {frontlineSlots.map((ally, idx) => (
                      <button
                        key={`swap-f-${idx}`}
                        type="button"
                        aria-pressed={swapFront === idx}
                        onClick={() => setSwapFront(idx)}
                        className={`flex min-h-[72px] flex-col items-center justify-center gap-1 rounded-xl border px-1.5 py-2 text-center text-[11px] transition-colors ${
                          swapFront === idx
                            ? 'border-accent bg-accent/12 font-semibold text-text-primary ring-1 ring-accent'
                            : 'border-border bg-bg-primary text-text-primary hover:bg-bg-hover'
                        }`}
                      >
                        <span className="inline-flex h-5 w-5 items-center justify-center rounded-md bg-bg-tertiary font-mono text-[10px] font-bold text-text-secondary">
                          {idx + 1}
                        </span>
                        <span className="w-full truncate">{ally?.name ?? '—'}</span>
                      </button>
                    ))}
                  </div>
                </div>
                <div className="laplace-swap-bridge" aria-hidden="true">
                  <ArrowLeftRight size={14} />
                </div>
                <div className="space-y-1.5 min-w-0">
                  <div className="text-[11px] font-semibold text-text-secondary">{t('laplace.swap.back')}</div>
                  <div className="grid grid-cols-3 gap-1.5">
                    {backlineSlots.map((sub, idx) => (
                      <button
                        key={`swap-b-${idx}`}
                        type="button"
                        aria-pressed={swapBack === idx}
                        onClick={() => setSwapBack(idx)}
                        className={`flex min-h-[72px] flex-col items-center justify-center gap-1 rounded-xl border px-1.5 py-2 text-center text-[11px] transition-colors ${
                          swapBack === idx
                            ? 'border-accent bg-accent/12 font-semibold text-text-primary ring-1 ring-accent'
                            : 'border-border bg-bg-primary text-text-primary hover:bg-bg-hover'
                        }`}
                      >
                        <span className="inline-flex h-5 w-5 items-center justify-center rounded-md bg-bg-tertiary font-mono text-[10px] font-bold text-text-secondary">
                          {idx + 4}
                        </span>
                        <span className="w-full truncate">{sub?.name ?? '—'}</span>
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </div>
            <div className="laplace-modal-footer flex shrink-0 justify-end gap-2 border-t border-border px-4 py-3">
              <button
                type="button"
                onClick={() => setSwapModalOpen(false)}
                className="rounded-lg border border-border bg-bg-primary px-3 py-1.5 text-xs"
              >
                {t('laplace.attack.cancel')}
              </button>
              <button
                type="button"
                data-testid="laplace-swap-confirm-btn"
                onClick={() => {
                  setSwapModalOpen(false);
                  void store.step({ kind: 'orderChange', starting: swapFront, backup: swapBack });
                }}
                className="rounded-lg accent-action px-4 py-1.5 text-xs font-bold"
              >
                {t('laplace.swap.confirm')}
              </button>
            </div>
          </>
        )}
      </ModalDialog>

      {/* MODAL 4: Unit Buffs & Traits */}
      <ModalDialog
        open={Boolean(detailUnit)}
        onClose={() => setDetailUnit(null)}
        ariaLabel={t('laplace.drawer.unitDetail')}
        zIndexClass={subModalZIndex}
        backdropClassName="laplace-modal-backdrop laplace-modal-backdrop-full items-end sm:items-center p-3 bg-black/55"
        panelClassName="laplace-modal-panel laplace-modal-panel-full max-w-lg"
      >
        {detailUnit && (
          <>
            <div className="laplace-modal-header flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
              <h2 className="min-w-0 truncate text-sm font-bold">{detailUnit.title}</h2>
              <button
                type="button"
                onClick={() => setDetailUnit(null)}
                aria-label={t('laplace.common.close')}
                className="rounded-lg p-1 text-text-secondary hover:bg-bg-hover"
              >
                <X size={16} />
              </button>
            </div>
            <div className="laplace-modal-body min-h-0 flex-1 overflow-y-auto p-4">
              <div className="laplace-modal-two-col">
                <div className="space-y-1.5">
                  <h3 className="text-xs font-semibold text-text-secondary">{t('laplace.drawer.buffs')}</h3>
                  {detailUnit.unit.buffs.length === 0 ? (
                    <p className="text-xs text-text-muted">{t('laplace.drawer.noBuffs')}</p>
                  ) : (
                    <ul className="space-y-1 text-xs">
                      {detailUnit.unit.buffs.map((b, i) => (
                        <li
                          key={`${b.name}-${i}`}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-bg-primary px-2.5 py-1.5"
                        >
                          <span className="font-medium">{b.name}</span>
                          <span className="font-mono text-[11px] text-text-secondary">
                            {b.value !== undefined && b.value !== null ? String(b.value) : ''}
                            {b.turns ? ` · ${t('laplace.drawer.turns', { turns: b.turns })}` : ''}
                            {b.times ? ` · ${t('laplace.drawer.times', { times: b.times })}` : ''}
                            {b.unremovable ? ` · ${t('laplace.drawer.unremovable')}` : ''}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
                {detailUnit.unit.traits && detailUnit.unit.traits.length > 0 && (
                  <div className="space-y-1.5">
                    <h3 className="text-xs font-semibold text-text-secondary">{t('laplace.drawer.traits')}</h3>
                    <div className="flex flex-wrap gap-1.5">
                      {detailUnit.unit.traits.map((tr) => (
                        <span
                          key={tr.id}
                          className="rounded-full border border-border bg-bg-primary px-2 py-0.5 text-[11px]"
                        >
                          {tr.name} (#{tr.id})
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </>
        )}
      </ModalDialog>

      {/* MODAL 5: Field Buff & Trait Detail */}
      <ModalDialog
        open={fieldDrawerOpen && Boolean(snapshot)}
        onClose={() => setFieldDrawerOpen(false)}
        ariaLabel={t('laplace.drawer.fieldDetail')}
        zIndexClass={subModalZIndex}
        backdropClassName="laplace-modal-backdrop p-3 bg-black/55"
        panelClassName="laplace-modal-panel max-w-md"
      >
        {snapshot && (
          <>
            <div className="laplace-modal-header flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
              <h2 className="text-sm font-bold">{t('laplace.drawer.fieldDetail')}</h2>
              <button
                type="button"
                onClick={() => setFieldDrawerOpen(false)}
                aria-label={t('laplace.common.close')}
                className="rounded-lg p-1 text-text-secondary hover:bg-bg-hover"
              >
                <X size={16} />
              </button>
            </div>
            <div className="laplace-modal-body min-h-0 flex-1 overflow-y-auto p-4">
              <div className="laplace-modal-two-col">
                <div className="space-y-1">
                  <div className="text-xs font-semibold text-text-secondary">{t('laplace.zone.fieldTraits')}</div>
                  <div className="flex flex-wrap gap-1.5">
                    {snapshot.fieldTraits.length === 0 ? (
                      <span className="text-xs text-text-muted">—</span>
                    ) : (
                      snapshot.fieldTraits.map((tr) => (
                        <span key={tr.id} className="rounded-full border border-border bg-bg-primary px-2 py-0.5 text-xs">
                          {tr.name}
                        </span>
                      ))
                    )}
                  </div>
                </div>
                <div className="space-y-1">
                  <div className="text-xs font-semibold text-text-secondary">{t('laplace.zone.fieldBuffs')}</div>
                  {snapshot.fieldBuffs.length === 0 ? (
                    <span className="text-xs text-text-muted">{t('laplace.drawer.noBuffs')}</span>
                  ) : (
                    <ul className="space-y-1 text-xs">
                      {snapshot.fieldBuffs.map((bf, i) => (
                        <li key={`${bf.name}-${i}`} className="rounded-lg border border-border bg-bg-primary px-2.5 py-1.5">
                          <div className="font-medium">{bf.name}</div>
                          {bf.detail && <div className="text-[11px] text-text-secondary">{bf.detail}</div>}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            </div>
          </>
        )}
      </ModalDialog>

      {/* MODAL 6: Quest Full-Wave Detail */}
      <ModalDialog
        open={questDrawerOpen && Boolean(snapshot)}
        onClose={() => setQuestDrawerOpen(false)}
        ariaLabel={t('laplace.drawer.questWaves')}
        zIndexClass={subModalZIndex}
        backdropClassName="laplace-modal-backdrop p-3 bg-black/55"
        panelClassName="laplace-modal-panel max-w-md"
      >
        {snapshot && (
          <>
            <div className="laplace-modal-header flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
              <h2 className="min-w-0 truncate text-sm font-bold">
                {snapshot.questName || t('laplace.drawer.questWaves')}
              </h2>
              <button
                type="button"
                onClick={() => setQuestDrawerOpen(false)}
                aria-label={t('laplace.common.close')}
                className="rounded-lg p-1 text-text-secondary hover:bg-bg-hover"
              >
                <X size={16} />
              </button>
            </div>
            <div className="laplace-modal-body min-h-0 flex-1 overflow-y-auto p-4 space-y-3">
              <div className="text-xs text-text-secondary">
                {t('laplace.drawer.questMeta', {
                  questId: snapshot.questId ?? store.questRef?.questId ?? '—',
                  phase: snapshot.phase ?? store.questRef?.phase ?? 1,
                  waves: snapshot.totalWaves,
                })}
              </div>
              <ul className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-xs">
                {snapshot.enemies
                  .filter((e): e is BattleEnemyUnit => e !== null)
                  .map((e) => (
                    <li
                      key={e.slot}
                      className="flex items-center justify-between rounded-lg border border-border bg-bg-primary px-2.5 py-1.5"
                    >
                      <span>
                        E{e.slot + 1} · {e.name} (Lv.{e.lv})
                      </span>
                      <span className="font-mono">{e.maxHp.toLocaleString()} HP</span>
                    </li>
                  ))}
              </ul>
            </div>
          </>
        )}
      </ModalDialog>

      {/* MODAL 8: Gated Upload to Chaldea Community */}
      <ModalDialog
        open={uploadModalOpen}
        onClose={() => setUploadModalOpen(false)}
        ariaLabel={t('laplace.upload.title')}
        zIndexClass={subModalZIndex}
        backdropClassName="laplace-modal-backdrop p-3 bg-black/55"
        panelClassName="laplace-modal-panel max-w-md"
        data-testid="laplace-upload-modal"
      >
        <div className="laplace-modal-header flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
          <h2 className="text-sm font-bold">{t('laplace.upload.title')}</h2>
          <button
            type="button"
            onClick={() => setUploadModalOpen(false)}
            aria-label={t('laplace.common.close')}
            className="rounded-lg p-1 text-text-secondary hover:bg-bg-hover"
          >
            <X size={16} />
          </button>
        </div>

        <div className="laplace-modal-body min-h-0 flex-1 overflow-y-auto p-4 space-y-3">
          {!uploadGate.allowed ? (
            <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 space-y-1.5 text-xs">
              <div className="font-bold text-rose-600 dark:text-rose-300">
                {t('laplace.upload.blocked')}
              </div>
              <ul className="list-disc pl-5 space-y-0.5">
                {uploadGate.reasons.map((r, i) => (
                  <li key={i}>{r}</li>
                ))}
              </ul>
              {!accountStatus.loggedIn && (
                <button
                  type="button"
                  onClick={() => {
                    setUploadModalOpen(false);
                    if (onOpenAccountSync) {
                      onOpenAccountSync();
                    } else {
                      setAccountSyncOpen(true);
                    }
                  }}
                  className="mt-2 rounded-lg accent-action px-3 py-1.5 text-xs font-semibold"
                >
                  {t('laplace.teams.connectAccount')}
                </button>
              )}
            </div>
          ) : (
            <div className="laplace-modal-two-col text-xs">
              <div className="rounded-xl border border-border bg-bg-primary p-3 space-y-1">
                <div>
                  <strong>{t('laplace.upload.quest')}:</strong>{' '}
                  {snapshot?.questName || `#${snapshot?.questId}`} (P{snapshot?.phase ?? 1})
                </div>
                <div>
                  <strong>{t('laplace.upload.turns')}:</strong> {snapshot?.turn ?? 0}T
                </div>
                <div>
                  <strong>{t('laplace.upload.hasCrit')}:</strong>{' '}
                  {hasCritInTrace ? t('laplace.upload.yes') : t('laplace.upload.no')}
                </div>
              </div>
              <textarea
                rows={3}
                value={uploadNotes}
                onChange={(e) => setUploadNotes(e.target.value)}
                placeholder={t('laplace.upload.notesPlaceholder')}
                className="w-full rounded-lg border border-border bg-bg-primary p-2 text-xs text-text-primary focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              />
            </div>
          )}

          {uploadError && (
            <p role="alert" className="text-xs text-error">
              {uploadError}
            </p>
          )}
          {uploadedTeamId && (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-2.5 text-xs text-emerald-700 dark:text-emerald-300">
              <span>{t('laplace.upload.success', { teamId: String(uploadedTeamId) })}</span>
              <button
                type="button"
                disabled={deletingTeam}
                onClick={() => setPendingDeleteTeamId(uploadedTeamId)}
                className="shrink-0 underline text-error disabled:opacity-50"
              >
                {t('laplace.upload.deleteMine')}
              </button>
            </div>
          )}
        </div>

        <div className="laplace-modal-footer flex shrink-0 justify-end gap-2 border-t border-border px-4 py-3">
          <button
            type="button"
            onClick={() => setUploadModalOpen(false)}
            className="rounded-lg border border-border bg-bg-primary px-3 py-1.5 text-xs"
          >
            {t('laplace.writeback.close')}
          </button>
          <button
            type="button"
            data-testid="laplace-upload-confirm-btn"
            disabled={!uploadGate.allowed || uploading}
            onClick={() => void handleConfirmUpload()}
            className="rounded-lg accent-action px-4 py-1.5 text-xs font-bold disabled:opacity-40"
          >
            {t('laplace.upload.confirmBtn')}
          </button>
        </div>
      </ModalDialog>

      {/* MODAL 9: Custom Skill (CatalogPicker by name + optional direct ID fallback) */}
      <ModalDialog
        open={customSkillOpen}
        onClose={() => setCustomSkillOpen(false)}
        ariaLabel={t('laplace.menu.activateCustomSkill')}
        zIndexClass={subModalZIndex}
        mobileVariant="sheet"
        panelClassName="max-w-md text-xs"
        data-testid="laplace-custom-skill-modal"
      >
        <ModalHeader
          title={t('laplace.menu.activateCustomSkill')}
          onClose={() => setCustomSkillOpen(false)}
          closeLabel={t('laplace.common.close')}
        />
        <ModalBody className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-bg-primary p-3">
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="font-medium text-text-primary truncate">
                {customSkillName
                  ? t('laplace.customSkill.selectedLabel', { name: customSkillName })
                  : customSkillId
                    ? `#${customSkillId}`
                    : t('laplace.customSkill.pickByName')}
              </div>
              {customSkillName && customSkillId && (
                <div className="font-mono text-[11px] text-text-muted">#{customSkillId}</div>
              )}
            </div>
            <button
              type="button"
              data-testid="laplace-custom-skill-picker-btn"
              onClick={() => {
                setCustomSkillOpen(false);
                setCustomSkillPickerOpen(true);
              }}
              className="inline-flex min-h-[38px] sm:min-h-[32px] shrink-0 items-center gap-1.5 rounded-xl accent-action px-3 py-1.5 text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <Search size={13} aria-hidden="true" />
              <span>
                {customSkillName
                  ? t('laplace.customSkill.changeSkill')
                  : t('laplace.customSkill.pickByName')}
              </span>
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <label className="space-y-1">
              <span className="block text-[11px] text-text-secondary">
                {t('laplace.customSkill.idFallbackLabel')}
              </span>
              <input
                type="number"
                data-testid="laplace-custom-skill-id-input"
                value={customSkillId}
                onChange={(e) => {
                  setCustomSkillId(e.target.value);
                  setCustomSkillName(null);
                }}
                placeholder={t('laplace.customSkill.skillIdPlaceholder')}
                className="w-full min-h-[38px] sm:min-h-0 rounded-lg border border-border bg-bg-primary px-2.5 py-1.5 text-xs text-text-primary focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              />
            </label>
            <label className="space-y-1">
              <span className="block text-[11px] text-text-secondary">
                {t('laplace.customSkill.levelLabel')}
              </span>
              <input
                type="number"
                min={1}
                max={10}
                data-testid="laplace-custom-skill-lv-input"
                value={customSkillLv}
                onChange={(e) => setCustomSkillLv(e.target.value)}
                placeholder={t('laplace.customSkill.levelPlaceholder')}
                className="w-full min-h-[38px] sm:min-h-0 rounded-lg border border-border bg-bg-primary px-2.5 py-1.5 text-xs text-text-primary focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              />
            </label>
          </div>
        </ModalBody>
        <ModalFooter>
          <button
            type="button"
            onClick={() => setCustomSkillOpen(false)}
            className="min-h-[38px] sm:min-h-0 rounded-lg border border-border bg-bg-primary px-3 py-1.5 text-xs text-text-secondary hover:bg-bg-hover"
          >
            {t('laplace.attack.cancel')}
          </button>
          <button
            type="button"
            disabled={!Number(customSkillId)}
            onClick={() => {
              const id = Number(customSkillId);
              const lv = Math.max(1, Math.min(10, Number(customSkillLv) || 10));
              setCustomSkillOpen(false);
              void store.step({ kind: 'customSkill', skillId: id, level: lv });
            }}
            className="min-h-[38px] sm:min-h-0 rounded-lg accent-action px-4 py-1.5 text-xs font-bold disabled:opacity-40"
          >
            {t('laplace.target.confirm')}
          </button>
        </ModalFooter>
      </ModalDialog>

      {/* MODAL 10: Unified Environment & Command Spells Sheet (0.90~1.10 & 0%~100% scales) */}
      <ModalDialog
        open={envModalOpen}
        onClose={() => setEnvModalOpen(false)}
        ariaLabel={t('laplace.menu.envSettings')}
        zIndexClass={subModalZIndex}
        mobileVariant="sheet"
        panelClassName="max-w-md text-xs"
        data-testid="laplace-env-modal"
      >
        <ModalHeader
          title={t('laplace.menu.envSettings')}
          onClose={() => setEnvModalOpen(false)}
          closeLabel={t('laplace.common.close')}
        />
        <ModalBody className="space-y-3">
          {/* Damage Roll Presets + Unified 0.90 ~ 1.10 Decimal Scale */}
          <div className="rounded-xl border border-border bg-bg-primary p-3 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-text-primary">
                {t('laplace.env.rngPresetLabel')}
              </span>
              <div className="inline-flex rounded-lg border border-border bg-bg-secondary p-0.5 text-[11px]">
                {(
                  [
                    [900, 'laplace.footer.rngLow'],
                    [1000, 'laplace.footer.rngAvg'],
                    [1100, 'laplace.footer.rngHigh'],
                  ] as const
                ).map(([val, key]) => (
                  <button
                    key={val}
                    type="button"
                    aria-pressed={environment.random === val}
                    onClick={() => void store.setEnvironment({ random: val })}
                    className={`rounded-md px-2 py-1 font-medium transition-colors ${
                      environment.random === val
                        ? 'accent-action'
                        : 'text-text-secondary hover:text-text-primary'
                    }`}
                  >
                    {t(key)}
                  </button>
                ))}
              </div>
            </div>
            <label className="flex items-center justify-between gap-2 pt-1 border-t border-border/60">
              <span className="text-text-secondary">{t('laplace.env.rngLabel')}</span>
              <input
                type="number"
                data-testid="laplace-env-rng-input"
                min={0.9}
                max={1.1}
                step={0.01}
                value={randomRawToScale(environment.random).toFixed(2)}
                onChange={(e) => {
                  const parsed = Number.parseFloat(e.target.value);
                  if (Number.isFinite(parsed)) {
                    void store.setEnvironment({ random: randomScaleToRaw(parsed) });
                  }
                }}
                className="w-24 rounded-lg border border-border bg-bg-secondary px-2 py-1 font-mono text-xs text-text-primary focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              />
            </label>
          </div>

          {/* Probability Trigger Threshold (0% ~ 100%) */}
          <div className="rounded-xl border border-border bg-bg-primary p-3 space-y-1.5">
            <label className="flex items-center justify-between gap-2">
              <span className="font-medium text-text-primary">
                {t('laplace.env.thresholdLabel')}
              </span>
              <div className="inline-flex items-center gap-1">
                <input
                  type="number"
                  data-testid="laplace-env-threshold-input"
                  min={0}
                  max={100}
                  step={1}
                  value={thresholdRawToPercent(environment.threshold)}
                  onChange={(e) => {
                    const parsed = Number.parseFloat(e.target.value);
                    if (Number.isFinite(parsed)) {
                      void store.setEnvironment({ threshold: thresholdPercentToRaw(parsed) });
                    }
                  }}
                  className="w-20 rounded-lg border border-border bg-bg-secondary px-2 py-1 font-mono text-xs text-text-primary focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                />
                <span className="font-mono text-text-secondary">%</span>
              </div>
            </label>
            <p className="text-[11px] leading-relaxed text-text-secondary">
              {t('laplace.env.thresholdHint')}
            </p>
          </div>

          {/* Battle Simulation Switches */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <label className="flex min-h-[42px] items-center justify-between gap-2 rounded-xl border border-border bg-bg-primary px-3 py-2 cursor-pointer">
              <span>{t('laplace.footer.autoTarget')}</span>
              <SwitchInput
                checked={environment.autoTarget}
                onChange={(e) => void store.setEnvironment({ autoTarget: e.target.checked })}
              />
            </label>
            <label className="flex min-h-[42px] items-center justify-between gap-2 rounded-xl border border-border bg-bg-primary px-3 py-2 cursor-pointer">
              <span>{t('laplace.footer.simulateEnemy')}</span>
              <SwitchInput
                checked={environment.simulateEnemy}
                onChange={(e) => void store.setEnvironment({ simulateEnemy: e.target.checked })}
              />
            </label>
            <label className="flex min-h-[42px] items-center justify-between gap-2 rounded-xl border border-border bg-bg-primary px-3 py-2 cursor-pointer">
              <span>{t('laplace.env.simulateAi')}</span>
              <SwitchInput
                checked={environment.simulateAi}
                onChange={(e) => void store.setEnvironment({ simulateAi: e.target.checked })}
              />
            </label>
            <label className="flex min-h-[42px] items-center justify-between gap-2 rounded-xl border border-border bg-bg-primary px-3 py-2 cursor-pointer">
              <span>{t('laplace.env.disableEventBonus')}</span>
              <SwitchInput
                checked={environment.disableEvent}
                onChange={(e) => void store.setEnvironment({ disableEvent: e.target.checked })}
              />
            </label>
          </div>

          {/* Command Spells inside Environment Sheet */}
          <div className="rounded-xl border border-border bg-bg-primary p-3 space-y-2">
            <div className="font-medium text-text-primary">
              {t('laplace.env.commandSpellsSection', {
                remain: snapshot?.commandSpells ?? environment.commandSpells,
              })}
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={!active || (snapshot?.commandSpells ?? 0) <= 0}
                onClick={() => {
                  setEnvModalOpen(false);
                  void store.step({ kind: 'commandSpell', effect: 'np', ally: store.presetAllySlot });
                }}
                className="inline-flex min-h-[38px] sm:min-h-0 flex-1 items-center justify-center gap-1.5 rounded-lg border border-border bg-bg-secondary px-3 py-1.5 text-xs font-medium text-text-primary hover:bg-bg-hover disabled:opacity-40"
              >
                <Sparkles size={13} className="text-rose-500" aria-hidden="true" />
                <span>{t('laplace.menu.csReleaseNp')}</span>
              </button>
              <button
                type="button"
                disabled={!active || (snapshot?.commandSpells ?? 0) <= 0}
                onClick={() => {
                  setEnvModalOpen(false);
                  void store.step({ kind: 'commandSpell', effect: 'hp', ally: store.presetAllySlot });
                }}
                className="inline-flex min-h-[38px] sm:min-h-0 flex-1 items-center justify-center gap-1.5 rounded-lg border border-border bg-bg-secondary px-3 py-1.5 text-xs font-medium text-text-primary hover:bg-bg-hover disabled:opacity-40"
              >
                <Shield size={13} className="text-emerald-500" aria-hidden="true" />
                <span>{t('laplace.menu.csRepairHp')}</span>
              </button>
            </div>
          </div>
        </ModalBody>
        <ModalFooter align="between">
          <button
            type="button"
            onClick={() =>
              void store.setEnvironment({
                random: DEFAULT_BATTLE_ENVIRONMENT.random,
                threshold: DEFAULT_BATTLE_ENVIRONMENT.threshold,
                autoTarget: DEFAULT_BATTLE_ENVIRONMENT.autoTarget,
                simulateEnemy: DEFAULT_BATTLE_ENVIRONMENT.simulateEnemy,
                simulateAi: DEFAULT_BATTLE_ENVIRONMENT.simulateAi,
                disableEvent: DEFAULT_BATTLE_ENVIRONMENT.disableEvent,
              })
            }
            className="min-h-[38px] sm:min-h-0 rounded-lg border border-border bg-bg-primary px-3 py-1.5 text-xs text-text-secondary hover:bg-bg-hover hover:text-text-primary"
          >
            {t('laplace.env.resetDefaults')}
          </button>
          <button
            type="button"
            onClick={() => setEnvModalOpen(false)}
            className="min-h-[38px] sm:min-h-0 rounded-lg accent-action px-4 py-1.5 text-xs font-semibold"
          >
            {t('laplace.common.close')}
          </button>
        </ModalFooter>
      </ModalDialog>

      {/* Standalone Save Review Modal (when advanced actions exceed basic skill commands) */}
      <ModalDialog
        open={saveReviewOpen && Boolean(onSaveExtendedDraft)}
        onClose={() => setSaveReviewOpen(false)}
        ariaLabel={t('laplace.writeback.title')}
        zIndexClass={subModalZIndex}
        mobileVariant="sheet"
        panelClassName="max-w-lg text-xs"
        data-testid="laplace-save-review-modal"
      >
        <ModalHeader
          title={t('laplace.writeback.title')}
          onClose={() => setSaveReviewOpen(false)}
          closeLabel={t('laplace.common.close')}
        />
        <ModalBody className="space-y-3">
          {conversion.nonEquivalentItems.length > 0 && (
            <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 space-y-1.5">
              <div className="font-bold text-amber-700 dark:text-amber-300">
                {t('laplace.writeback.nonEquivTitle', {
                  count: conversion.nonEquivalentItems.length,
                })}
              </div>
              <p className="text-[11px] leading-relaxed text-text-secondary">
                {t('laplace.writeback.nonEquivHint')}
              </p>
              <ul className="list-disc pl-5 space-y-0.5">
                {conversion.nonEquivalentItems.map((it, idx) => (
                  <li key={`${it.code}-${idx}`}>{it.message}</li>
                ))}
              </ul>
            </div>
          )}

          <div className="space-y-1">
            <div className="font-semibold text-text-secondary">
              {t('laplace.writeback.generatedCmd')}
            </div>
            <pre className="overflow-x-auto rounded-lg border border-border bg-bg-primary p-2 font-mono">
              {conversion.autoskillCmd || t('laplace.writeback.cmdBlocked')}
            </pre>
          </div>

          {conversion.autoskillCmd && (
            <details
              data-testid="laplace-save-advanced-options"
              className="overflow-hidden rounded-xl border border-border bg-bg-primary"
            >
              <summary className="cursor-pointer px-3 py-2 text-xs font-medium text-text-secondary hover:bg-bg-hover/70 hover:text-text-primary">
                {t('laplace.writeback.advancedOptions')}
              </summary>
              <div className="space-y-2 border-t border-border/70 p-3">
                <p className="text-[11px] leading-relaxed text-text-secondary">
                  {t('laplace.writeback.basicCmdHint')}
                </p>
                <button
                  type="button"
                  data-testid="laplace-save-basic-cmd-btn"
                  onClick={() => {
                    setSaveReviewOpen(false);
                    onSaveExtendedDraft?.(buildBasicCompatibleDraft(conversion));
                  }}
                  className="inline-flex min-h-[36px] items-center rounded-xl border border-border bg-bg-secondary px-3 py-1.5 text-xs font-medium text-text-primary transition-colors hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  {t('laplace.writeback.applyCmd')}
                </button>
              </div>
            </details>
          )}
        </ModalBody>
        <ModalFooter>
          <button
            type="button"
            onClick={() => setSaveReviewOpen(false)}
            className="inline-flex min-h-[36px] items-center rounded-xl border border-border bg-bg-primary px-3.5 py-1.5 text-xs font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            {t('laplace.writeback.close')}
          </button>
          <button
            type="button"
            data-testid="laplace-save-full-plan-btn"
            onClick={() => {
              setSaveReviewOpen(false);
              onSaveExtendedDraft?.(conversion.extendedDraft);
            }}
            className="inline-flex min-h-[36px] items-center rounded-xl accent-action px-4 py-1.5 text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            {t('laplace.writeback.saveFullPlan')}
          </button>
        </ModalFooter>
      </ModalDialog>

      {/* Fallback Online Teams Search Modal (when mounted outside ChaldeaWikiPage) */}
      <ModalDialog
        open={teamSearchModalOpen}
        onClose={() => setTeamSearchModalOpen(false)}
        ariaLabel={t('laplace.teams.title')}
        zIndexClass={subModalZIndex}
        mobileVariant="sheet"
        size="5xl"
        panelClassName="h-[85dvh] text-text-primary"
        data-testid="laplace-empty-teams-modal"
      >
        <Suspense
          fallback={
            <div role="status" className="flex flex-1 items-center justify-center p-8 text-text-secondary">
              <Loader2 size={18} className="animate-spin text-accent" aria-hidden="true" />
            </div>
          }
        >
          <LazyChaldeaTeamsSearchPage
            region={effectiveRegion}
            zIndexClass={subModalZIndex}
            onReplayTeamInVerticalEditor={() => setTeamSearchModalOpen(false)}
            onClose={() => setTeamSearchModalOpen(false)}
          />
        </Suspense>
      </ModalDialog>

      {/* Custom Skill Picker (CatalogPicker kind="skill") */}
      {customSkillPickerOpen && (
        <Suspense fallback={null}>
          <LazyCatalogPicker
            kind="skill"
            region={effectiveRegion}
            selected={Number(customSkillId) > 0 ? [Number(customSkillId)] : []}
            multiple={false}
            onClose={() => {
              setCustomSkillPickerOpen(false);
              setCustomSkillOpen(true);
            }}
            onApply={(ids) => handleCustomSkillPicked(ids)}
          />
        </Suspense>
      )}

      {/* Temporary Quest Picker */}
      {questPickerOpen && (
        <Suspense fallback={null}>
          <LazyCatalogPicker
            kind="quest"
            region={effectiveRegion}
            selected={tempQuest ? [tempQuest.id] : []}
            multiple={false}
            onClose={() => setQuestPickerOpen(false)}
            onApply={(ids) => handleQuestPicked(ids)}
          />
        </Suspense>
      )}

      {/* Temporary Formation Editor */}
      {formationEditorOpen && (
        <Suspense fallback={null}>
          <LazyFormationEditor
            initial={startReadiness.formation}
            region={effectiveRegion}
            onClose={() => setFormationEditorOpen(false)}
            onSave={(value) => {
              setTempFormation(value);
              setStartGuideError(null);
              setFormationEditorOpen(false);
            }}
          />
        </Suspense>
      )}

      {/* Account Sync Modal (elevated to z-[1320] when editor runs asModal at z-[1300]) */}
      {accountSyncOpen && (
        <ChaldeaAccountSyncModal
          region={effectiveRegion}
          zIndexClass={subModalZIndex}
          onStatusChanged={setAccountStatus}
          onClose={() => setAccountSyncOpen(false)}
        />
      )}

      {/* Destructive Delete Confirmation for Uploaded Community Team */}
      <ConfirmDialog
        open={pendingDeleteTeamId !== null}
        destructive
        zIndexClass={subModalZIndex}
        title={t('laplace.upload.deleteConfirmTitle')}
        message={t('laplace.upload.deleteConfirmDesc', {
          teamId: String(pendingDeleteTeamId ?? ''),
        })}
        confirmText={t('laplace.common.delete')}
        cancelText={t('laplace.attack.cancel')}
        confirmDisabled={deletingTeam}
        onConfirm={() => void handleConfirmDeleteUploadedTeam()}
        onCancel={() => {
          if (!deletingTeam) setPendingDeleteTeamId(null);
        }}
      />
    </div>
  );

  return asModal ? <ModalPortal>{content}</ModalPortal> : content;
}
