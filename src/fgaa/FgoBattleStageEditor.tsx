import './fgoBattleStage.css';
import { type MouseEvent, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import {
  ArrowLeftRight,
  Check,
  ChevronDown,
  Crown,
  FastForward,
  GitBranch,
  GitMerge,
  Layers,
  Pencil,
  Play,
  Redo2,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Undo2,
  X,
  Zap,
} from 'lucide-react';
import { isTopMostModal, ModalPortal, useModalFocusTrap } from '@/components/ui/Modal';
import { CheckboxInput } from '@/components/FormControls';
import type { FgaConfig } from './battleLibrary';
import { BranchConvergeModal } from './BranchConvergeModal';
import { BranchRouterModal } from './BranchRouterModal';
import { CardPickEditorPanel } from './CardPickEditorPanel';
import { CardPickProgramModal } from './CardPickProgramModal';
import { buildMaxDamageCardPickForStage, cardTypeToColor } from './cardOrderOptimizer';
import { readChaldeaConfig, type ChaldeaRegion } from './chaldeaConfig';
import {
  CONDITIONAL_BATTLE_VERSION,
  type CardPickSelection,
  type CardSlotRequirement,
  type ConditionalBattlePlan,
  type ConditionalBranchInstruction,
  type ConditionalInstruction,
  type ConditionalTurnBlock,
  type MemberRef,
  type PickCardsInstruction,
  type ServantCombatMeta,
} from './conditionalBattle';
import {
  annotatePlanHandEffects,
  createSimplePickCardsInstruction,
  formatConditionReadable,
  formatInstructionReadable,
} from './conditionalBattleEditor';
import {
  summarizeConditionalBattle,
  updateConfigConditionalBattle,
  type ConditionalTurnMeta,
} from './conditionalBattleSummary';
import {
  collectTurnBranches,
  computeTurnWaveFlow,
  conditionalInstructionToStageAction,
  flattenTreePathToLinearActions,
  formatWaveList,
  getInstructionsAtTreePath,
  insertInstructionAtTreePath,
  promoteLinearTurnToConditional,
  removeInstructionAtTreePath,
  resolveEffectiveMaxWaves,
  stageActionToConditionalInstruction,
  updateBranchRouterAtTreePath,
  updateInstructionAtTreePath,
  type TreeBranchSegment,
} from './conditionalBattleTree';
import { readPartyEditorConfig } from './partyEditorConfig';
import {
  describeActionVisual,
  getClassAffinity,
  getTimelineSeparator,
  useBattleVisualContext,
  type BattleSkillVisual,
} from './battleVisualContext';
import { useEditorPreferences } from './editorPreferences';
import { CARD_META, FgoAssetImage } from './FgoAssetImage';
import {
  actionCommand,
  insertAction,
  insertAttack,
  parseCommand,
  planCommand,
  servantTargets,
  type Action,
} from './skillPlan';
import type { SimulationState } from './chaldeaSimulation';
import type { SimulationCard } from './simulationPlan';
import type { BattleEditorViewMode } from './laplace/types';

const servantAccentColors = ['#dc2626', '#2563eb', '#d97706'];

const actionChipColor = (action: Action) =>
  action.type === 'servantSkill'
    ? servantAccentColors[Math.floor('abcdefghi'.indexOf(action.skill) / 3)]
    : action.type === 'masterSkill'
      ? '#0f766e'
      : action.type === 'enemyTarget'
        ? '#16a34a'
        : action.type === 'commandSpell'
          ? '#be123c'
          : action.type === 'orderChange'
            ? '#b45309'
            : '#475569';

type SkillChoice = {
  type: 'servantSkill' | 'masterSkill' | 'commandSpell';
  skill: string;
  visual?: BattleSkillVisual;
  actorName?: string;
};

export interface LiveSimulationHookProps {
  active: boolean;
  busy: boolean;
  error: string;
  state: SimulationState | null;
  onStart(): void;
  onStop(): void;
  onStepSkill?(action: Action): Promise<void>;
  onStepAttack?(nps: string[], cards: SimulationCard[], beforeNP: number): Promise<SimulationState | null>;
}

function segmentsEqual(
  a: readonly TreeBranchSegment[],
  b: readonly TreeBranchSegment[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ai = a[i];
    const bi = b[i];
    if (ai.kind !== bi.kind) return false;
    if (ai.kind === 'merge' && bi.kind === 'merge') {
      if (ai.mergeId !== bi.mergeId) return false;
    } else if (ai.kind === 'branch' && bi.kind === 'branch') {
      if (ai.branchInstId !== bi.branchInstId || ai.branchId !== bi.branchId) return false;
    }
  }
  return true;
}

function buildSlotsFromStandardAttack(
  selectedNps: string[],
  beforeNp: number,
): [CardSlotRequirement, CardSlotRequirement, CardSlotRequirement] {
  const out: CardSlotRequirement[] = [];
  for (let i = 0; i < beforeNp && out.length < 3; i++) {
    out.push({ kind: 'auto' });
  }
  for (const code of selectedNps) {
    if (out.length >= 3) break;
    const slotNum = ('456'.indexOf(code) + 1) as 1 | 2 | 3;
    if (slotNum >= 1 && slotNum <= 3) {
      out.push({ kind: 'np', member: { kind: 'frontSlot', slot: slotNum } });
    }
  }
  while (out.length < 3) out.push({ kind: 'auto' });
  return [out[0], out[1], out[2]];
}

function buildDefaultPickProgram(
  selectedNps: string[] = [],
  beforeNp = 0,
): PickCardsInstruction {
  return createSimplePickCardsInstruction(buildSlotsFromStandardAttack(selectedNps, beforeNp));
}

export function FgoBattleStageEditor({
  command,
  name,
  onChanged,
  onClose,
  onUndo,
  onRedo,
  canUndo,
  canRedo,
  configuration,
  onUpdateConfig,
  initialConditionalWaveTurn,
  liveSim,
  onSwitchView,
  stageTheme,
}: {
  command: string;
  name: string;
  onChanged(command: string): void;
  onClose(): void;
  onUndo(): void;
  onRedo(): void;
  canUndo: boolean;
  canRedo: boolean;
  configuration?: FgaConfig;
  onUpdateConfig?: (changes: FgaConfig) => void;
  initialConditionalWaveTurn?: { wave: number; turn: number };
  liveSim?: LiveSimulationHookProps;
  onSwitchView?(mode: BattleEditorViewMode): void;
  stageTheme?: 'default' | 'classic';
}) {
  const { t } = useTranslation('fgaa');
  const [editorPrefs, updateEditorPrefs] = useEditorPreferences();

  const parsed = useMemo(() => {
    try {
      return { plan: parseCommand(command), error: false };
    } catch {
      return { plan: null, error: true };
    }
  }, [command]);

  const [waveIndex, setWave] = useState(0);
  const [turnIndex, setTurn] = useState(0);
  const [cursorIndex, setCursor] = useState<number | null>(null);
  const [attackOpen, setAttackOpen] = useState(false);
  const [masterDrawerOpen, setMasterDrawerOpen] = useState(false);
  const [swapOpen, setSwapOpen] = useState(false);
  const [confirmSkill, setConfirmSkill] = useState<SkillChoice | null>(null);
  const [choice, setChoice] = useState<SkillChoice | null>(null);
  const [nps, setNps] = useState<string[]>([]);
  const [cards, setCards] = useState(0);
  const [simSelectedCards, setSimSelectedCards] = useState<SimulationCard[]>([]);
  const [starting, setStarting] = useState('1');
  const [reserve, setReserve] = useState('1');
  const [resetting, setResetting] = useState(false);
  const [focusedCondTurn, setFocusedCondTurn] = useState<{ wave: number; turn: number } | null>(
    () => initialConditionalWaveTurn ?? null,
  );
  const [treeSegments, setTreeSegments] = useState<TreeBranchSegment[]>([]);
  const [treeCursor, setTreeCursor] = useState<number | null>(null);
  const [routerModal, setRouterModal] = useState<{
    open: boolean;
    segments: TreeBranchSegment[];
    branchIndex: number | null;
    insertCursor: number;
    initialBranch: ConditionalBranchInstruction | null;
  }>({
    open: false,
    segments: [],
    branchIndex: null,
    insertCursor: 0,
    initialBranch: null,
  });
  const [convergeModal, setConvergeModal] = useState<{
    editingMergeId: string | null;
  } | null>(null);
  const [attackAdvancedOpen, setAttackAdvancedOpen] = useState(false);
  const [attackPickProgram, setAttackPickProgram] = useState<PickCardsInstruction>(() =>
    buildDefaultPickProgram(),
  );
  const [cardPickModalOpen, setCardPickModalOpen] = useState(false);
  const [editingPickTarget, setEditingPickTarget] = useState<{
    segments: TreeBranchSegment[];
    index: number;
  } | null>(null);
  const [special, setSpecial] = useState<'two' | 'three' | 'other' | null>(null);
  const [editError, setEditError] = useState(false);
  const [multiple, setMultiple] = useState(false);
  const [targets, setTargets] = useState<string[]>([]);
  const root = useRef<HTMLDivElement>(null);

  const plan = parsed.plan ?? [[[]]];
  const wave = Math.min(waveIndex, plan.length - 1);
  const turn = Math.min(turnIndex, plan[wave].length - 1);
  const actions = plan[wave][turn];
  const cursor = cursorIndex === null ? actions.length : Math.min(cursorIndex, actions.length);

  const chaldeaState = useMemo(
    () => (configuration ? readChaldeaConfig(configuration) : ({ kind: 'absent' } as const)),
    [configuration],
  );
  const formation = chaldeaState.kind === 'ready' ? (chaldeaState.value.formation ?? null) : null;
  const hasGrandFormationSlot = useMemo(
    () => Boolean(formation?.slots.some((s) => s.grandSvt)),
    [formation],
  );
  const region: ChaldeaRegion =
    chaldeaState.kind === 'ready' && chaldeaState.value.region ? chaldeaState.value.region : 'cn';
  const partyState = useMemo(
    () => (configuration ? readPartyEditorConfig(configuration) : ({ kind: 'absent' } as const)),
    [configuration],
  );
  const slotMeta = partyState.kind === 'ready' ? (partyState.value.slots ?? null) : null;

  const condSummary = useMemo(
    () => summarizeConditionalBattle(configuration),
    [configuration],
  );
  const activeCondWave1 = focusedCondTurn?.wave ?? wave + 1;
  const activeCondTurn1 = focusedCondTurn?.turn ?? turn + 1;
  const currentTurnCond =
    condSummary.turnsByWaveTurn.get(`${activeCondWave1}:${activeCondTurn1}`) ?? null;
  const hasCondIssues =
    condSummary.errorCount > 0 ||
    condSummary.liveUnsupportedCount > 0 ||
    condSummary.state === 'invalid' ||
    condSummary.state === 'unsupported';
  const hasCondError =
    condSummary.errorCount > 0 ||
    condSummary.state === 'invalid' ||
    condSummary.state === 'unsupported';

  // Reset active tree branch selection whenever the active (wave, turn) changes.
  useEffect(() => {
    setTreeSegments([]);
    setTreeCursor(null);
  }, [activeCondWave1, activeCondTurn1]);

  const effectiveTreeSegments = useMemo<TreeBranchSegment[]>(() => {
    if (!currentTurnCond) return [];
    const list = getInstructionsAtTreePath(currentTurnCond.turn, treeSegments);
    return list !== null ? treeSegments : [];
  }, [currentTurnCond, treeSegments]);

  const activeTreeInstructions = useMemo<ConditionalInstruction[]>(() => {
    if (!currentTurnCond) return [];
    return (
      getInstructionsAtTreePath(currentTurnCond.turn, effectiveTreeSegments) ??
      currentTurnCond.turn.actions
    );
  }, [currentTurnCond, effectiveTreeSegments]);

  const effectiveTreeCursor =
    treeCursor === null
      ? activeTreeInstructions.length
      : Math.min(treeCursor, activeTreeInstructions.length);

  const trailingCondTurns = useMemo(() => {
    const result: ConditionalTurnMeta[] = [];
    for (const meta of condSummary.turnsByWaveTurn.values()) {
      const w0 = meta.turn.wave - 1;
      const tr0 = meta.turn.turn - 1;
      const inLinearBounds = w0 >= 0 && w0 < plan.length && tr0 >= 0 && tr0 < plan[w0].length;
      if (!inLinearBounds) {
        result.push(meta);
      }
    }
    return result;
  }, [condSummary.turnsByWaveTurn, plan]);

  const { visualPlan, visualCursor } = useMemo(() => {
    if (!currentTurnCond) {
      return { visualPlan: plan, visualCursor: cursor };
    }
    const flattened = flattenTreePathToLinearActions(
      currentTurnCond.turn,
      effectiveTreeSegments,
      effectiveTreeCursor,
    );
    const nextPlan = plan.map((waveArr, wIdx) =>
      wIdx === wave
        ? waveArr.map((turnArr, tIdx) => (tIdx === turn ? flattened : turnArr))
        : waveArr,
    );
    return { visualPlan: nextPlan, visualCursor: flattened.length };
  }, [currentTurnCond, effectiveTreeSegments, effectiveTreeCursor, plan, wave, turn, cursor]);

  const { snapshot, entries } = useBattleVisualContext({
    configuration,
    plan: visualPlan,
    wave,
    turn,
    cursor: visualCursor,
    simulationState: liveSim?.active ? liveSim.state : null,
  });

  // FGA clears enemy targeting at wave boundaries.
  const activeVisualTurnActions = visualPlan[wave]?.[turn] ?? [];
  const priorActions = visualPlan[wave]
    .slice(0, turn)
    .flat()
    .concat(activeVisualTurnActions.slice(0, visualCursor));
  const enemyTarget = [...priorActions].reverse().find((action) => action.type === 'enemyTarget');
  const activeEnemyIndex = enemyTarget?.type === 'enemyTarget' ? Number(enemyTarget.target) - 1 : 0;
  const activeEnemyClassId = snapshot.enemies[activeEnemyIndex]?.classId ?? null;

  const selectWaveTurn = (w: number, tr: number, nextCursor: number | null) => {
    setFocusedCondTurn(null);
    setWave(w);
    setTurn(tr);
    setCursor(nextCursor);
    setTreeSegments([]);
    setTreeCursor(null);
  };

  const buildServantCombatMetaMap = (): Record<string, ServantCombatMeta> | undefined => {
    const out: Record<string, ServantCombatMeta> = {};
    const allVisuals = [...snapshot.frontline, ...snapshot.backline];
    for (const svt of allVisuals) {
      if (!svt) continue;
      const isGrand = Boolean(formation?.slots[svt.initialSlot]?.grandSvt);
      const npColor =
        svt.npInfo?.card && svt.npInfo.card >= 1 && svt.npInfo.card <= 3
          ? cardTypeToColor(svt.npInfo.card)
          : undefined;
      const meta: ServantCombatMeta = {
        ...(svt.classId ? { classId: svt.classId } : {}),
        ...(npColor && npColor !== 'unknown' ? { npColor } : {}),
        ...(isGrand ? { isGrand: true } : {}),
      };
      if (Object.keys(meta).length > 0) {
        out[svt.instanceId] = meta;
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  };

  const commitConditionalPlan = (nextPlan: ConditionalBattlePlan | null) => {
    if (!onUpdateConfig) return;
    let enriched = nextPlan;
    if (enriched) {
      const servantMeta = buildServantCombatMetaMap();
      if (servantMeta) {
        enriched = { ...enriched, servantMeta };
      }
    }
    const annotated = enriched
      ? annotatePlanHandEffects(enriched, formation, entries, slotMeta)
      : null;
    const changes = updateConfigConditionalBattle(configuration ?? {}, annotated);
    if (Object.keys(changes).length > 0) {
      onUpdateConfig(changes);
    }
  };

  const mutateCurrentConditionalTurn = (
    mutator: (turnBlock: ConditionalTurnBlock, isNewlyPromoted: boolean) => ConditionalTurnBlock,
  ) => {
    const promoted = promoteLinearTurnToConditional(
      condSummary.plan,
      activeCondWave1,
      activeCondTurn1,
      focusedCondTurn ? [] : actions,
    );
    const isNew = !currentTurnCond;
    const targetTurn = promoted.plan.turns[promoted.turnIndex];
    promoted.plan.turns[promoted.turnIndex] = mutator(targetTurn, isNew);
    commitConditionalPlan(promoted.plan);
    if (isNew && promoted.skippedCommandSpells > 0) {
      toast.info(
        t('conditionalBattle.stage.importedSkippedToast', {
          count: promoted.skippedCommandSpells,
        }),
      );
    }
  };

  const effectiveMaxWaves = resolveEffectiveMaxWaves({
    questWaveCount: snapshot.questWaveCount,
    planTotalWaves: condSummary.plan?.totalWaves ?? null,
  });

  const forceGrandScore = Boolean(condSummary.plan?.forceGrandScore);

  const handleToggleForceGrandScore = () => {
    if (!onUpdateConfig) return;
    const nextVal = !forceGrandScore;
    const existing = condSummary.plan;
    if (!existing) {
      if (!nextVal) return;
      commitConditionalPlan({
        version: CONDITIONAL_BATTLE_VERSION,
        forceGrandScore: true,
        turns: [],
      });
      return;
    }
    const nextPlan = structuredClone(existing);
    if (nextVal) {
      nextPlan.forceGrandScore = true;
    } else {
      delete nextPlan.forceGrandScore;
    }
    if (
      !nextPlan.forceGrandScore &&
      (!nextPlan.totalWaves || nextPlan.totalWaves === 3) &&
      nextPlan.turns.length === 0
    ) {
      commitConditionalPlan(null);
      return;
    }
    commitConditionalPlan(nextPlan);
  };

  const handleChangeTotalWaves = (nextVal: number) => {
    if (!onUpdateConfig) return;
    const clamped = Math.max(1, Math.min(9, Math.trunc(nextVal)));
    const existing = condSummary.plan;
    if (!existing) {
      if (clamped === 3) return;
      commitConditionalPlan({
        version: CONDITIONAL_BATTLE_VERSION,
        totalWaves: clamped,
        turns: [],
      });
      return;
    }
    if (clamped === 3 && !existing.forceGrandScore && existing.turns.length === 0) {
      commitConditionalPlan(null);
      return;
    }
    const nextPlan = structuredClone(existing);
    nextPlan.totalWaves = clamped;
    commitConditionalPlan(nextPlan);
  };

  const turnBranchEndpoints = useMemo(
    () =>
      currentTurnCond
        ? collectTurnBranches(currentTurnCond.turn, { maxWaves: effectiveMaxWaves })
        : [],
    [currentTurnCond, effectiveMaxWaves],
  );
  const turnWaveFlow = useMemo(
    () =>
      currentTurnCond
        ? computeTurnWaveFlow(currentTurnCond.turn, { maxWaves: effectiveMaxWaves })
        : null,
    [currentTurnCond, effectiveMaxWaves],
  );
  const turnMerges = currentTurnCond?.turn.merges ?? [];

  const shouldShowExitWave = (
    exitWaves: readonly number[],
    endedByAttack: boolean,
    turnWave: number,
  ): boolean => {
    if (exitWaves.length === 0) return false;
    if (endedByAttack) return true;
    return exitWaves.length !== 1 || exitWaves[0] !== turnWave;
  };

  const formatForkSummary = (inst: ConditionalBranchInstruction): string => {
    const branchLabelById = new Map(
      inst.branches.map((b, idx) => [
        b.id,
        b.label?.trim() || t('conditionalBattle.router.branchDefaultName', { index: idx + 1 }),
      ]),
    );
    const parts: string[] = [];
    for (const route of inst.routes) {
      const condText = formatConditionReadable(route.when, { t });
      const targetName = branchLabelById.get(route.targetBranchId) ?? route.targetBranchId;
      parts.push(`${condText} → ${targetName}`);
    }
    if (inst.defaultBranchId) {
      const defaultName = branchLabelById.get(inst.defaultBranchId);
      if (defaultName) {
        parts.push(`${t('conditionalBattle.flow.elseLabel')} → ${defaultName}`);
      }
    }
    return parts.join(' · ');
  };

  const getMergeLabel = (mergeId: string): string | null => {
    const idx = turnMerges.findIndex((m) => m.id === mergeId);
    if (idx < 0) return null;
    return (
      turnMerges[idx].label?.trim() ||
      t('conditionalBattle.router.convergeDefaultName', { index: idx + 1 })
    );
  };

  const showMultiTurnNav =
    plan.length > 1 || (plan[0]?.length ?? 0) > 1 || trailingCondTurns.length > 0;

  const anyCondModalOpen = routerModal.open || convergeModal !== null || cardPickModalOpen;

  const back = () => {
    if (cardPickModalOpen) setCardPickModalOpen(false);
    else if (convergeModal) setConvergeModal(null);
    else if (routerModal.open) setRouterModal((prev) => ({ ...prev, open: false }));
    else if (resetting) setResetting(false);
    else if (confirmSkill) setConfirmSkill(null);
    else if (special) setSpecial(null);
    else if (choice) setChoice(null);
    else if (swapOpen) setSwapOpen(false);
    else if (attackOpen) {
      setAttackOpen(false);
      setEditingPickTarget(null);
    } else if (masterDrawerOpen) setMasterDrawerOpen(false);
    else onClose();
  };

  const { modalId } = useModalFocusTrap({ containerRef: root, onEscape: back, zIndex: 1300 });

  useEffect(() => {
    if (anyCondModalOpen) return;
    root.current
      ?.querySelector<HTMLElement>(resetting ? '[role=alertdialog] button' : '[data-stage-focus]')
      ?.focus();
  }, [attackOpen, swapOpen, choice, confirmSkill, resetting, masterDrawerOpen, anyCondModalOpen]);

  const commit = (edit: () => string, after: () => void) => {
    try {
      const next = edit();
      parseCommand(next);
      onChanged(next);
      setEditError(false);
      after();
    } catch {
      setEditError(true);
    }
  };

  const insert = (action: Action) => {
    if (currentTurnCond && onUpdateConfig) {
      const inst = stageActionToConditionalInstruction(action);
      if (inst) {
        const insertIdx = effectiveTreeCursor;
        mutateCurrentConditionalTurn((turnBlock) =>
          insertInstructionAtTreePath(turnBlock, effectiveTreeSegments, insertIdx, inst),
        );
        setTreeCursor(insertIdx + 1);
        setEditError(false);
        setConfirmSkill(null);
        setChoice(null);
        setSpecial(null);
        setSwapOpen(false);
        setMasterDrawerOpen(false);
        if (liveSim?.active && liveSim.onStepSkill) {
          void liveSim.onStepSkill(action);
        }
        return;
      }
    }
    const next = insertAction(plan, wave, turn, cursor, action);
    onChanged(planCommand(next));
    setEditError(false);
    setCursor(Math.min(cursor + 1, next[wave][turn].length));
    setConfirmSkill(null);
    setChoice(null);
    setSpecial(null);
    setSwapOpen(false);
    setMasterDrawerOpen(false);
    if (liveSim?.active && liveSim.onStepSkill) {
      void liveSim.onStepSkill(action);
    }
  };

  const openTargetSelector = (next: SkillChoice, initialSpecial: 'two' | 'three' | 'other' | null = null) => {
    setTargets([]);
    setSpecial(initialSpecial);
    setMultiple(false);
    setConfirmSkill(null);
    setMasterDrawerOpen(false);
    setChoice(next);
  };

  const executeSkillAfterConfirm = (next: SkillChoice) => {
    const mode = next.visual?.targetMode ?? 'unknown';
    if (mode === 'order_change' || next.visual?.isOrderChange) {
      setConfirmSkill(null);
      setMasterDrawerOpen(false);
      setSwapOpen(true);
      return;
    }
    // Bound formation with known non-targeted skill: instant cast like real FGO!
    if (snapshot.hasFormation && mode === 'none') {
      insert(
        next.type === 'servantSkill'
          ? { type: 'servantSkill', skill: next.skill, targets: [] }
          : { type: next.type, skill: next.skill, target: null },
      );
      return;
    }
    if (snapshot.hasFormation && mode === 'choice2') {
      openTargetSelector(next, 'two');
      return;
    }
    if (snapshot.hasFormation && mode === 'choice3') {
      openTargetSelector(next, 'three');
      return;
    }
    if (snapshot.hasFormation && (mode === 'np_type_change' || mode === 'transform')) {
      openTargetSelector(next, 'other');
      return;
    }
    openTargetSelector(next, null);
  };

  const handleSkillClick = (next: SkillChoice) => {
    if (next.type === 'commandSpell') {
      openTargetSelector(next, null);
      return;
    }
    if (editorPrefs.skillConfirm) {
      setMasterDrawerOpen(false);
      setConfirmSkill(next);
      return;
    }
    executeSkillAfterConfirm(next);
  };

  const applyTargets = (values: string[]) => {
    if (!choice) return;
    insert(
      choice.type === 'servantSkill'
        ? { ...choice, type: 'servantSkill', targets: values }
        : { ...choice, type: choice.type, target: values[0] ?? null },
    );
  };

  const isSimplePickProgram =
    (attackPickProgram.rules?.length ?? 0) === 0 && attackPickProgram.defaultPick.kind === 'pick';

  const handleSaveEditedPickCards = () => {
    if (!editingPickTarget || !currentTurnCond || !onUpdateConfig) return;
    const existingList = getInstructionsAtTreePath(currentTurnCond.turn, editingPickTarget.segments);
    const existingInst = existingList?.[editingPickTarget.index];
    const nextInst: ConditionalInstruction = attackAdvancedOpen
      ? {
          ...structuredClone(attackPickProgram),
          id: existingInst?.id ?? attackPickProgram.id,
          ...(existingInst?.type === 'pickCards' &&
          existingInst.expectedNextWave !== undefined &&
          attackPickProgram.expectedNextWave === undefined
            ? { expectedNextWave: existingInst.expectedNextWave }
            : {}),
        }
      : (stageActionToConditionalInstruction(
          { type: 'attack', nps, cardsBeforeNP: cards },
          {
            pickCardsSlots: buildSlotsFromStandardAttack(nps, cards),
            expectedNextWave:
              existingInst?.type === 'pickCards' ? existingInst.expectedNextWave : undefined,
          },
        ) as ConditionalInstruction);
    mutateCurrentConditionalTurn((turnBlock) =>
      updateInstructionAtTreePath(
        turnBlock,
        editingPickTarget.segments,
        editingPickTarget.index,
        nextInst,
      ),
    );
    setEditingPickTarget(null);
    setAttackOpen(false);
    setAttackAdvancedOpen(false);
  };

  const attack = (nextWave: boolean) => {
    if (editingPickTarget) {
      handleSaveEditedPickCards();
      return;
    }

    if (onUpdateConfig && (attackAdvancedOpen || currentTurnCond)) {
      const attackAction: Action = { type: 'attack', nps, cardsBeforeNP: cards };
      const pickInst = stageActionToConditionalInstruction(attackAction, {
        ...(attackAdvancedOpen ? { pickCardsProgram: attackPickProgram } : {}),
        expectedNextWave: nextWave,
      });
      if (pickInst) {
        const isInsideBranch = Boolean(currentTurnCond && effectiveTreeSegments.length > 0);
        const insertIdx = currentTurnCond ? effectiveTreeCursor : actions.length;
        mutateCurrentConditionalTurn((turnBlock, isNew) => {
          const targetIdx = isNew ? turnBlock.actions.length : insertIdx;
          return insertInstructionAtTreePath(turnBlock, effectiveTreeSegments, targetIdx, pickInst);
        });
        setNps([]);
        setCards(0);
        setSimSelectedCards([]);
        setAttackAdvancedOpen(false);
        setAttackOpen(false);

        if (isInsideBranch) {
          setTreeCursor(insertIdx + 1);
          return;
        }

        // On turn trunk: advance wave/turn cleanly (ensuring linear plan has the target slot).
        const nextWaveIdx = nextWave ? wave + 1 : wave;
        const nextTurnIdx = nextWave ? 0 : turn + 1;
        const hasLinearTarget =
          nextWaveIdx < plan.length && nextTurnIdx < plan[nextWaveIdx].length;
        if (!hasLinearTarget) {
          commit(
            () => planCommand(insertAttack(plan, wave, turn, actions.length, attackAction, nextWave)),
            () => {
              selectWaveTurn(nextWaveIdx, nextTurnIdx, 0);
            },
          );
        } else {
          selectWaveTurn(nextWaveIdx, nextTurnIdx, 0);
        }
        return;
      }
    }

    commit(
      () =>
        planCommand(
          insertAttack(
            plan,
            wave,
            turn,
            cursor,
            { type: 'attack', nps, cardsBeforeNP: cards },
            nextWave,
          ),
        ),
      () => {
        selectWaveTurn(nextWave ? wave + 1 : wave, nextWave ? 0 : turn + 1, 0);
        setNps([]);
        setCards(0);
        setSimSelectedCards([]);
        setAttackAdvancedOpen(false);
        setAttackOpen(false);
      },
    );
  };

  const executeLiveSimAttack = async () => {
    if (!liveSim?.active || !liveSim.onStepAttack) return;
    const prevWave = liveSim.state?.wave ?? wave + 1;
    const nextState = await liveSim.onStepAttack(nps, simSelectedCards, cards);
    if (!nextState) return;
    const nextWave = nextState.wave > prevWave;
    attack(nextWave);
  };

  const chainPreviewSlots = useMemo(() => {
    if (attackAdvancedOpen) {
      if (isSimplePickProgram && attackPickProgram.defaultPick.kind === 'pick') {
        return attackPickProgram.defaultPick.pick.slots.map((slot) => {
          if (slot.kind === 'auto') {
            return { kind: 'face' as const, label: t('conditionalBattle.card.auto') };
          }
          const memberLabel =
            slot.member?.kind === 'frontSlot'
              ? snapshot.frontline[slot.member.slot - 1]?.name || `#${slot.member.slot}`
              : slot.member?.kind === 'support'
                ? t('conditionalBattle.member.support')
                : '';
          if (slot.kind === 'np') {
            return {
              kind: 'np' as const,
              label: memberLabel
                ? `${memberLabel} ${t('conditionalBattle.card.np')}`
                : t('conditionalBattle.card.np'),
            };
          }
          const colorLabel =
            slot.colors && slot.colors.length > 0
              ? slot.colors.map((c) => t(`conditionalBattle.card.${c}`)).join('/')
              : t('conditionalBattle.card.face');
          return {
            kind: 'face' as const,
            label: memberLabel ? `${memberLabel} ${colorLabel}` : colorLabel,
          };
        });
      }
      return [
        {
          kind: 'np' as const,
          label: formatInstructionReadable(attackPickProgram, { t }),
        },
      ];
    }
    const slots: { kind: 'face' | 'np'; label: string }[] = [];
    for (let i = 0; i < cards; i++) {
      slots.push({ kind: 'face', label: t('skill.battleFaceCardAuto') });
    }
    for (const npCode of nps) {
      const idx = '456'.indexOf(npCode);
      const svt = snapshot.frontline[idx];
      slots.push({
        kind: 'np',
        label: svt?.npInfo?.name || svt?.name || t('skill.np', { number: idx + 1 }),
      });
    }
    while (slots.length < 3) {
      slots.push({ kind: 'face', label: t('skill.battleFaceCardAuto') });
    }
    return slots.slice(0, 3);
  }, [attackAdvancedOpen, attackPickProgram, isSimplePickProgram, cards, nps, snapshot.frontline, t]);

  const targetChoicesList =
    special === 'two'
      ? ['Ch2A', 'Ch2B']
      : special === 'three'
        ? ['Ch3A', 'Ch3B', 'Ch3C']
        : special === 'other'
          ? servantTargets.slice(3, 8)
          : servantTargets.slice(0, 3);

  const liveNormalCardsNeeded = Math.max(0, 3 - nps.length);

  const handleAutoMaxDamageCards = () => {
    const effectiveGrand = forceGrandScore || hasGrandFormationSlot;
    const modeTag = effectiveGrand
      ? t('conditionalBattle.attackAdvanced.autoMaxDamageGrandTag')
      : t('conditionalBattle.attackAdvanced.autoMaxDamageNormalTag');

    // In active live simulation, immediately select the highest-damage 3 cards from the current dealt hand too.
    if (liveSim?.active && liveSim.state) {
      const frontlineInput = ([0, 1, 2] as const).map((slotIndex) => {
        const svt = snapshot.frontline[slotIndex];
        if (!svt) return null;
        return {
          slotIndex,
          name: svt.name || t('skill.servant', { number: slotIndex + 1 }),
          classId: svt.classId,
          npCardType: svt.npInfo?.card ?? null,
          cards: svt.cards,
          isGrand: Boolean(formation?.slots[svt.initialSlot]?.grandSvt),
        };
      });
      const classAdvantageBySlot = ([0, 1, 2] as const).map((slotIndex) => {
        const svt = snapshot.frontline[slotIndex];
        const aff = getClassAffinity(svt?.classId, activeEnemyClassId);
        return aff === 'advantage' ? 2.0 : aff === 'disadvantage' ? 0.5 : 1.0;
      });
      const liveCards = liveSim.state.cards
        .filter((c): c is typeof c & { card: number } => c.card !== 'np')
        .slice(0, 5)
        .map((c) => ({
          actor: c.actor,
          card: c.card,
          cardType: c.cardType,
          available: c.available,
        }));
      const liveResult = buildMaxDamageCardPickForStage({
        frontline: frontlineInput,
        selectedNps: nps,
        forceGrandScore,
        liveCards,
        classAdvantageBySlot,
        instructionId: attackPickProgram.id,
        expectedNextWave: attackPickProgram.expectedNextWave,
      });
      setNps(liveResult.selectedNps);
      setCards(liveResult.cardsBeforeNp);
      if (liveResult.liveSelectedCards) {
        setSimSelectedCards(liveResult.liveSelectedCards);
      }
      toast.success(
        t('conditionalBattle.attackAdvanced.autoMaxDamageAppliedLive', {
          mode: modeTag,
          summary: liveResult.summaryLabel,
        }),
      );
      return;
    }

    // Standard editing: insert a RUNTIME `auto_max_damage` PickCards node!
    // At runtime, the engine reads the actual 5 dealt cards + usable NPs and computes the optimal 3-card order dynamically.
    const npRefs: MemberRef[] = [...new Set(nps)]
      .map((code) => '456'.indexOf(code))
      .filter((idx): idx is 0 | 1 | 2 => idx >= 0 && idx <= 2)
      .map((slotIdx) => ({ kind: 'frontSlot' as const, slot: (slotIdx + 1) as 1 | 2 | 3 }));

    const nextProgram: PickCardsInstruction = {
      id: attackPickProgram.id || `pick-auto-max-damage-${Date.now()}`,
      type: 'pickCards',
      rules: [],
      defaultPick: {
        kind: 'auto_max_damage',
        ...(npRefs.length > 0 ? { nps: npRefs } : {}),
        objective: 'max_min_damage',
      },
      ...(attackPickProgram.expectedNextWave !== undefined
        ? { expectedNextWave: attackPickProgram.expectedNextWave }
        : {}),
    };
    setAttackPickProgram(nextProgram);
    setAttackAdvancedOpen(true);
    toast.success(
      t('conditionalBattle.attackAdvanced.autoMaxDamageNodeInserted', { mode: modeTag }),
    );
  };

  return (
    <>
      <ModalPortal>
        <div
          ref={root}
          role="dialog"
          aria-modal="true"
          aria-label={t('skill.title')}
          className="fgo-stage"
          data-stage-theme={stageTheme ?? editorPrefs.stageTheme}
          data-native-insets={'__FGAA_ANDROID__' in window ? 'true' : undefined}
          onContextMenu={(event) => {
            if (event.defaultPrevented || !isTopMostModal(modalId)) return;
            event.preventDefault();
            event.stopPropagation();
            back();
          }}
        >
        <div className="fgo-stage-rotate-notice">
          <p className="text-sm text-text-secondary">{t('skill.landscapeHint')}</p>
          <button
            type="button"
            className="fgo-tool-btn fgo-tool-btn-primary px-5"
            aria-label={t('skill.done')}
            onClick={onClose}
          >
            {t('skill.back')}
          </button>
        </div>

        {!parsed.plan ? (
          <div className="fgo-stage-layer items-center justify-center">
            <p role="alert" className="p-4 text-center text-sm text-error">
              {t('skill.unsupported')}
            </p>
            <button
              type="button"
              className="fgo-tool-btn fgo-tool-btn-primary px-5"
              aria-label={t('skill.done')}
              onClick={onClose}
            >
              {t('skill.back')}
            </button>
          </div>
        ) : (
          <div className="fgo-stage-layer" inert={resetting || anyCondModalOpen}>
            {/* TOP HUD: Clean FGO Enemy Targets Left + Wave/Turn, Skill Confirm, Command Spell & Done Right */}
            <header className="fgo-top-hud">
              <div className="fgo-enemy-row" role="group" aria-label={t('skill.enemyTargets')}>
                {snapshot.enemies.map((enemy) => {
                  const target = enemy.targetCode;
                  const isTargeted =
                    enemyTarget?.type === 'enemyTarget' && enemyTarget.target === target;
                  const hasRealHp = enemy.hp !== null && enemy.maxHp && enemy.maxHp > 0;
                  const hpPct = hasRealHp
                    ? Math.max(0, Math.min(100, (enemy.hp! / enemy.maxHp!) * 100))
                    : 0;
                  return (
                    <button
                      key={target}
                      type="button"
                      className="fgo-enemy-card"
                      aria-label={t('skill.enemy', { number: target })}
                      aria-pressed={isTargeted}
                      onClick={() => insert({ type: 'enemyTarget', target })}
                    >
                      <div className="fgo-enemy-card-head">
                        {enemy.icon ? (
                          <FgoAssetImage src={enemy.icon} className="fgo-enemy-avatar" />
                        ) : (
                          <span className="fgo-enemy-badge">E{target}</span>
                        )}
                        <span className="fgo-enemy-name">
                          {enemy.name || t('skill.enemyLabel', { number: target })}
                        </span>
                        {isTargeted && (
                          <span className="fgo-enemy-target-tag" aria-hidden="true">
                            {t('skill.battleTargetLock')}
                          </span>
                        )}
                      </div>
                      {hasRealHp && (
                        <div className="fgo-enemy-hp-row">
                          <div className="fgo-enemy-hp-bar">
                            <div className="fgo-enemy-hp-fill" style={{ width: `${hpPct}%` }} />
                          </div>
                          <span className="fgo-enemy-hp-text">{enemy.hp!.toLocaleString()}</span>
                        </div>
                      )}
                    </button>
                  );
                })}
              </div>

              <div className="fgo-top-right">
                {onSwitchView && (
                  <button
                    type="button"
                    data-testid="stage-switch-to-laplace-btn"
                    className="fgo-tool-btn"
                    onClick={() => onSwitchView('laplace')}
                  >
                    <span>{t('laplace.view.laplace')}</span>
                  </button>
                )}
                {onUpdateConfig && (
                  <button
                    type="button"
                    data-testid="stage-global-force-grand-toggle"
                    className="fgo-attack-grand-toggle"
                    aria-pressed={forceGrandScore}
                    title={t('conditionalBattle.attackAdvanced.forceGrandScoreHint')}
                    onClick={handleToggleForceGrandScore}
                  >
                    <Crown size={13} className="shrink-0" />
                    <span>{t('conditionalBattle.attackAdvanced.forceGrandScore')}</span>
                  </button>
                )}
                <div
                  className="fgo-telemetry-pill"
                  title={
                    snapshot.questWaveCount !== null
                      ? t('conditionalBattle.router.totalWavesFromQuest', {
                          count: effectiveMaxWaves,
                        })
                      : snapshot.questName || name
                  }
                >
                  {snapshot.questWaveCount === null && onUpdateConfig ? (
                    <span className="inline-flex items-center gap-0.5">
                      <span>W{wave + 1}/</span>
                      <select
                        data-testid="stage-total-waves-select"
                        aria-label={t('conditionalBattle.router.totalWavesAriaLabel')}
                        value={Math.min(9, Math.max(1, effectiveMaxWaves))}
                        onChange={(e) => handleChangeTotalWaves(Number(e.target.value))}
                        className="cursor-pointer rounded bg-transparent px-0.5 text-xs font-semibold text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        {[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => (
                          <option
                            key={n}
                            value={n}
                            className="bg-bg-secondary text-text-primary"
                          >
                            {n}
                          </option>
                        ))}
                      </select>
                    </span>
                  ) : (
                    <span>
                      W{wave + 1}/{effectiveMaxWaves}
                    </span>
                  )}
                  <span className="fgo-telemetry-muted">·</span>
                  <span>T{turn + 1}</span>
                </div>

                <button
                  type="button"
                  className="fgo-confirm-toggle"
                  aria-pressed={editorPrefs.skillConfirm}
                  title={t('skill.confirmToggleHint')}
                  onClick={() => updateEditorPrefs({ skillConfirm: !editorPrefs.skillConfirm })}
                >
                  <span className="fgo-confirm-dot" aria-hidden="true" />
                  <span>{t('skill.confirmToggle')}</span>
                </button>

                {!attackOpen && (
                  <button
                    type="button"
                    className="fgo-cs-btn"
                    aria-label={t('skill.commandSpell')}
                    onClick={() => handleSkillClick({ type: 'commandSpell', skill: 'o' })}
                  >
                    <span>{t('skill.commandSpell')}</span>
                    <span className="fgo-cs-count">{snapshot.commandSpellsRemaining}/3</span>
                  </button>
                )}

                <button
                  type="button"
                  className="fgo-tool-btn fgo-tool-btn-primary"
                  aria-label={t('skill.done')}
                  onClick={onClose}
                >
                  <Check size={14} />
                  <span>{t('skill.finishLabel')}</span>
                </button>
              </div>
            </header>

            {editError && (
              <p role="alert" className="rounded-lg border border-error/30 bg-error/10 px-3 py-1 text-xs text-error">
                {t('skill.invalidEdit')}
              </p>
            )}
            {liveSim?.error && (
              <p role="alert" className="rounded-lg border border-error/30 bg-error/10 px-3 py-1 text-xs text-error">
                {t(`simulation.errors.${liveSim.error}`, { defaultValue: liveSim.error })}
              </p>
            )}

            {/* MAIN CONTENT: Either Attack Phase OR Timeline + Clean FGO Bottom Control Deck */}
            {attackOpen ? (
              <section
                className="fgo-attack-stage"
                data-advanced={attackAdvancedOpen ? 'true' : undefined}
                data-live-cards={
                  liveSim?.active && liveSim.state && liveNormalCardsNeeded > 0 ? 'true' : undefined
                }
                aria-label={t('skill.attack')}
              >
                <div className="fgo-attack-body">
                  {!attackAdvancedOpen && (
                    <div className="fgo-np-row">
                      {'456'.split('').map((npCode, i) => {
                        const svt = snapshot.frontline[i];
                        const orderIdx = nps.indexOf(npCode);
                        const selected = orderIdx >= 0;
                        const affinity = getClassAffinity(svt?.classId, activeEnemyClassId);
                        const npCardMeta = svt?.npInfo?.card ? CARD_META[svt.npInfo.card] : undefined;
                        return (
                          <button
                            key={npCode}
                            type="button"
                            data-stage-focus={i === 0 ? true : undefined}
                            className="fgo-np-card"
                            data-card={svt?.npInfo?.card ?? 0}
                            aria-label={t('skill.np', { number: i + 1 })}
                            aria-pressed={selected}
                            onClick={() =>
                              setNps(
                                selected
                                  ? nps.filter((v) => v !== npCode)
                                  : nps.length + cards < 3
                                    ? [...nps, npCode]
                                    : [...nps.slice(0, -1), npCode],
                              )
                            }
                          >
                            <div className="fgo-np-card-top">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span
                                  className="fgo-slot-badge"
                                  style={{ backgroundColor: servantAccentColors[i] }}
                                >
                                  {i + 1}
                                </span>
                                {npCardMeta && (
                                  <span
                                    className="fgo-np-card-type"
                                    style={{
                                      backgroundColor: `${npCardMeta.color}1a`,
                                      color: npCardMeta.color,
                                    }}
                                  >
                                    {npCardMeta.label}
                                  </span>
                                )}
                              </div>
                              <div className="flex items-center gap-1 shrink-0">
                                {affinity !== 'neutral' && (
                                  <span className="fgo-affinity-tag" data-affinity={affinity}>
                                    {t(
                                      affinity === 'advantage'
                                        ? 'skill.battleAdvantage'
                                        : 'skill.battleDisadvantage',
                                    )}
                                  </span>
                                )}
                                {selected && (
                                  <span className="fgo-np-order-medal" aria-hidden="true">
                                    {orderIdx + 1}st
                                  </span>
                                )}
                              </div>
                            </div>

                            <div className="fgo-np-visual">
                              <FgoAssetImage
                                src={svt?.commandIcon}
                                fallbackSrc={svt?.faceIcon}
                                alt={svt?.name || t('skill.servant', { number: i + 1 })}
                                className="fgo-np-command-img"
                                fallback={
                                  <span
                                    className="fgo-np-fallback-emblem"
                                    style={{
                                      borderColor: servantAccentColors[i],
                                      color: servantAccentColors[i],
                                    }}
                                  >
                                    NP{i + 1}
                                  </span>
                                }
                              />
                            </div>

                            <div className="fgo-np-footer">
                              <div className="fgo-np-name">
                                {svt?.npInfo?.name ||
                                  (svt?.name
                                    ? `${svt.name} · ${t('skill.npLabel')}`
                                    : `${t('skill.servant', { number: i + 1 })} ${t('skill.npLabel')}`)}
                              </div>
                              <div className="fgo-np-sub">
                                {svt?.name || t('skill.servant', { number: i + 1 })}
                              </div>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {!attackAdvancedOpen &&
                    liveSim?.active &&
                    liveSim.state &&
                    liveNormalCardsNeeded > 0 && (
                      <div className="space-y-1 text-center">
                        <p className="text-xs font-medium text-text-secondary">
                          {t('skill.battleLiveSimChooseCards', {
                            count: liveNormalCardsNeeded,
                            before: cards,
                          })}
                        </p>
                        <div className="fgo-command-cards-row">
                          {liveSim.state.cards
                            .filter((c) => c.card !== 'np')
                            .slice(0, 5)
                            .map((c) => {
                              const svt = snapshot.frontline[c.actor];
                              const pickIdx = simSelectedCards.findIndex(
                                (x) => x.actor === c.actor && x.card === c.card,
                              );
                              const isPicked = pickIdx >= 0;
                              const cardMeta = CARD_META[c.cardType];
                              return (
                                <button
                                  key={`${c.actor}:${c.card}`}
                                  type="button"
                                  className="fgo-command-card"
                                  data-card={c.cardType}
                                  disabled={
                                    !c.available ||
                                    (!isPicked && simSelectedCards.length >= liveNormalCardsNeeded)
                                  }
                                  aria-pressed={isPicked}
                                  onClick={() =>
                                    setSimSelectedCards((prev) =>
                                      isPicked
                                        ? prev.filter((_, idx) => idx !== pickIdx)
                                        : [...prev, { actor: c.actor, card: c.card, critical: false }],
                                    )
                                  }
                                >
                                  <FgoAssetImage
                                    src={svt?.commandIcon}
                                    fallbackSrc={svt?.faceIcon}
                                    alt={svt?.name || t('skill.servant', { number: c.actor + 1 })}
                                    className="fgo-command-card-img"
                                  />
                                  <span className="text-[11px] text-text-secondary truncate max-w-full">
                                    {svt?.name || t('skill.servant', { number: c.actor + 1 })}
                                  </span>
                                  <span
                                    className="text-xs font-bold"
                                    style={{ color: cardMeta?.color ?? 'var(--color-text-primary)' }}
                                  >
                                    {cardMeta?.labelZh ?? cardMeta?.short ?? String(c.cardType)}
                                  </span>
                                  {isPicked && (
                                    <span className="fgo-np-order-medal" aria-hidden="true">
                                      #{pickIdx + 1}
                                    </span>
                                  )}
                                </button>
                              );
                            })}
                        </div>
                      </div>
                    )}

                  <div className="fgo-attack-optimize-bar">
                    <div className="fgo-attack-optimize-actions">
                      <button
                        type="button"
                        data-testid="stage-auto-max-damage-btn"
                        aria-pressed={
                          attackAdvancedOpen && attackPickProgram.defaultPick.kind === 'auto_max_damage'
                        }
                        className="fgo-tool-btn accent-action fgo-attack-optimize-btn"
                        onClick={handleAutoMaxDamageCards}
                      >
                        <Zap size={13} className="shrink-0" />
                        <span>{t('conditionalBattle.attackAdvanced.autoMaxDamage')}</span>
                      </button>
                      {onUpdateConfig && (
                        <button
                          type="button"
                          data-testid="stage-force-grand-score-toggle"
                          className="fgo-attack-grand-toggle"
                          aria-pressed={forceGrandScore}
                          title={t('conditionalBattle.attackAdvanced.forceGrandScoreHint')}
                          onClick={handleToggleForceGrandScore}
                        >
                          <Crown size={13} className="shrink-0" />
                          <span>{t('conditionalBattle.attackAdvanced.forceGrandScore')}</span>
                        </button>
                      )}
                    </div>
                    <span className="fgo-attack-optimize-hint">
                      {t('conditionalBattle.attackAdvanced.autoMaxDamageRuntimeHint')}
                    </span>
                  </div>

                  <div className="fgo-attack-advanced-box">
                    <button
                      type="button"
                      data-testid="stage-attack-advanced-toggle"
                      className="fgo-attack-advanced-toggle"
                      aria-expanded={attackAdvancedOpen}
                      onClick={() => {
                        if (!attackAdvancedOpen && !editingPickTarget) {
                          setAttackPickProgram(buildDefaultPickProgram(nps, cards));
                        }
                        setAttackAdvancedOpen((prev) => !prev);
                      }}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Layers size={14} className="shrink-0 text-accent" />
                        <span className="truncate text-xs font-semibold text-text-primary">
                          {t('conditionalBattle.attackAdvanced.toggleTitle')}
                        </span>
                        {attackAdvancedOpen && (
                          <span className="fgo-attack-advanced-badge">
                            {(attackPickProgram.rules?.length ?? 0) > 0
                              ? t('conditionalBattle.cardPick.ruleCount', {
                                  count: attackPickProgram.rules!.length,
                                })
                              : t('conditionalBattle.attackAdvanced.enabledBadge')}
                          </span>
                        )}
                      </span>
                      <ChevronDown
                        size={14}
                        className={`shrink-0 text-text-secondary transition-transform ${attackAdvancedOpen ? 'rotate-180' : ''}`}
                      />
                    </button>
                    {attackAdvancedOpen && (
                      <div className="fgo-attack-advanced-body">
                        {isSimplePickProgram && attackPickProgram.defaultPick.kind === 'pick' ? (
                          <div className="space-y-2.5">
                            <CardPickEditorPanel
                              selection={attackPickProgram.defaultPick.pick}
                              onChange={(nextSel: CardPickSelection) =>
                                setAttackPickProgram((prev) => ({
                                  ...prev,
                                  defaultPick: { kind: 'pick', pick: nextSel },
                                }))
                              }
                              formation={formation}
                              slotMeta={slotMeta}
                              entries={entries}
                              region={region}
                              compact
                              onResetToStandard={() => {
                                setAttackAdvancedOpen(false);
                                setEditingPickTarget(null);
                              }}
                            />
                            <div className="fgo-attack-program-bar">
                              <span className="truncate text-[11px] text-text-secondary">
                                {t('conditionalBattle.cardPick.programSubtitle')}
                              </span>
                              <button
                                type="button"
                                data-testid="stage-card-pick-program-btn"
                                className="fgo-tool-btn fgo-tool-btn-cond"
                                onClick={() => setCardPickModalOpen(true)}
                              >
                                <SlidersHorizontal size={13} className="shrink-0" />
                                <span>{t('conditionalBattle.cardPick.editProgram')}</span>
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="fgo-attack-program-summary">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex min-w-0 items-center gap-2">
                                <span className="fgo-attack-advanced-badge">
                                  {t('conditionalBattle.cardPick.ruleCount', {
                                    count: attackPickProgram.rules?.length ?? 0,
                                  })}
                                </span>
                                <span className="truncate text-xs font-medium text-text-primary">
                                  {formatInstructionReadable(attackPickProgram, { t })}
                                </span>
                              </div>
                              <div className="flex shrink-0 items-center gap-1.5">
                                <button
                                  type="button"
                                  data-testid="stage-card-pick-program-btn"
                                  className="fgo-tool-btn fgo-tool-btn-primary"
                                  onClick={() => setCardPickModalOpen(true)}
                                >
                                  <SlidersHorizontal size={13} className="shrink-0" />
                                  <span>{t('conditionalBattle.cardPick.editProgram')}</span>
                                </button>
                                <button
                                  type="button"
                                  className="fgo-tool-btn"
                                  onClick={() => {
                                    setAttackPickProgram(buildDefaultPickProgram(nps, cards));
                                    setAttackAdvancedOpen(false);
                                    setEditingPickTarget(null);
                                  }}
                                >
                                  <RotateCcw size={13} className="shrink-0" />
                                  <span>{t('conditionalBattle.attackAdvanced.resetToStandard')}</span>
                                </button>
                              </div>
                            </div>
                            {(attackPickProgram.rules?.length ?? 0) > 0 && (
                              <ul className="fgo-attack-program-rules">
                                {attackPickProgram.rules!.slice(0, 4).map((rule, rIdx) => (
                                  <li key={rule.id} className="fgo-attack-program-rule-item">
                                    <span className="font-semibold text-text-primary shrink-0">
                                      {rule.label?.trim() ||
                                        t('conditionalBattle.cardPick.ruleDefaultName', {
                                          index: rIdx + 1,
                                        })}
                                    </span>
                                    <span className="truncate text-text-secondary">
                                      {rule.when
                                        ? formatConditionReadable(rule.when, { t })
                                        : t('conditionalBattle.cardPick.unconditionalRule')}
                                    </span>
                                  </li>
                                ))}
                              </ul>
                            )}
                              <div className="flex items-center gap-1.5 text-[11px] text-text-secondary">
                              <span className="font-semibold text-text-primary">
                                {t('conditionalBattle.cardPick.defaultPickHeading')}:
                              </span>
                              <span className="truncate">
                                {attackPickProgram.defaultPick.kind === 'standard_auto'
                                  ? t('conditionalBattle.cardPick.defaultPickStandardAuto')
                                  : attackPickProgram.defaultPick.kind === 'auto_max_damage'
                                    ? t('conditionalBattle.cardPick.defaultPickAutoMaxDamage')
                                    : attackPickProgram.defaultPick.kind === 'pause'
                                      ? t('conditionalBattle.cardPick.defaultPickPause')
                                      : t('conditionalBattle.cardPick.defaultPickCustom')}
                              </span>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                <div className="fgo-attack-controls-bar">
                  <div className="fgo-attack-controls-left">
                    {!attackAdvancedOpen && (
                      <div role="group" aria-label={t('skill.beforeNp')} className="flex items-center gap-1.5">
                        <span className="text-xs text-text-secondary whitespace-nowrap">{t('skill.beforeNp')}</span>
                        {[0, 1, 2].map((n) => (
                          <button
                            key={n}
                            type="button"
                            className="fgo-card-count-btn"
                            disabled={n + nps.length > 3}
                            aria-pressed={cards === n}
                            onClick={() => setCards(n)}
                          >
                            {n}
                          </button>
                        ))}
                      </div>
                    )}
                    <div className="fgo-chain-slots" aria-label={t('skill.battleChainPreview')}>
                      {chainPreviewSlots.map((slot, idx) => (
                        <span key={idx} className="fgo-chain-slot" data-kind={slot.kind}>
                          {idx + 1}. {slot.label}
                        </span>
                      ))}
                    </div>
                  </div>

                  <div className="fgo-attack-controls-right">
                    <button
                      type="button"
                      className="fgo-tool-btn"
                      onClick={() => {
                        setAttackOpen(false);
                        setEditingPickTarget(null);
                      }}
                    >
                      {t('skill.back')}
                    </button>
                    {editingPickTarget ? (
                      <button
                        type="button"
                        data-testid="stage-attack-save-pick-btn"
                        className="fgo-tool-btn fgo-tool-btn-primary"
                        onClick={handleSaveEditedPickCards}
                      >
                        <Check size={14} />
                        <span>{t('conditionalBattle.actions.done')}</span>
                      </button>
                    ) : liveSim?.active ? (
                      <button
                        type="button"
                        className="fgo-tool-btn fgo-tool-btn-primary"
                        disabled={liveSim.busy || simSelectedCards.length !== liveNormalCardsNeeded}
                        onClick={() => void executeLiveSimAttack()}
                      >
                        <Play size={14} />
                        {t('skill.battleLiveSimExecuteTurn')}
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="fgo-tool-btn"
                          aria-label={t('skill.nextTurn')}
                          onClick={() => attack(false)}
                        >
                          {t('skill.nextTurnLabel')}
                        </button>
                        <button
                          type="button"
                          className="fgo-tool-btn fgo-tool-btn-primary"
                          aria-label={t('skill.nextWave')}
                          onClick={() => attack(true)}
                        >
                          <FastForward size={14} />
                          {t('skill.nextWaveLabel')}
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </section>
            ) : (
              <>
                {/* Action Sequence Timeline (Linear OR Ultra-Compact Inline Chip-Tree) + Edit Bar */}
                <div className="fgo-timeline-dock">
                  {currentTurnCond ? (
                    <div className="fgo-compact-tree-wrap">
                      {/* Multi-turn switcher shown only when more than 1 turn exists */}
                      {showMultiTurnNav && (
                        <div className="fgo-turn-nav-strip fgaa-no-scrollbar" aria-label={t('skill.history')}>
                          {plan.flatMap((waveActions, w) =>
                            waveActions.map((_, tr) => {
                              const isCurrent = w === wave && tr === turn;
                              const meta = condSummary.turnsByWaveTurn.get(`${w + 1}:${tr + 1}`);
                              const label = t('conditionalBattle.turnTag', {
                                wave: w + 1,
                                turn: tr + 1,
                              });
                              return (
                                <button
                                  key={`nav-${w}-${tr}`}
                                  type="button"
                                  className={
                                    meta
                                      ? 'fgo-action-chip fgo-action-chip-cond'
                                      : 'fgo-action-chip fgo-action-chip-neutral'
                                  }
                                  aria-pressed={isCurrent}
                                  onClick={() => selectWaveTurn(w, tr, null)}
                                >
                                  {meta?.hasFlowControl ? (
                                    <GitBranch size={11} className="shrink-0" />
                                  ) : meta?.hasCardPick ? (
                                    <Layers size={11} className="shrink-0" />
                                  ) : null}
                                  <span>{label}</span>
                                </button>
                              );
                            }),
                          )}
                          {trailingCondTurns.map((meta) => (
                            <button
                              key={`nav-trailing-${meta.turn.wave}-${meta.turn.turn}`}
                              type="button"
                              data-testid={`stage-timeline-cond-${meta.turn.wave}-${meta.turn.turn}`}
                              className="fgo-action-chip fgo-action-chip-cond"
                              aria-pressed={
                                focusedCondTurn?.wave === meta.turn.wave &&
                                focusedCondTurn?.turn === meta.turn.turn
                              }
                              data-has-issue={meta.issueCount > 0}
                              onClick={() => {
                                setFocusedCondTurn({
                                  wave: meta.turn.wave,
                                  turn: meta.turn.turn,
                                });
                                setTreeSegments([]);
                                setTreeCursor(null);
                              }}
                            >
                              {meta.hasFlowControl ? (
                                <GitBranch size={11} className="shrink-0" />
                              ) : (
                                <Layers size={11} className="shrink-0" />
                              )}
                              <span>
                                {t('conditionalBattle.turnTag', {
                                  wave: meta.turn.wave,
                                  turn: meta.turn.turn,
                                })}
                              </span>
                            </button>
                          ))}
                        </div>
                      )}

                      {/* Ultra-Compact Inline Chip-Tree Graph */}
                      <div
                        className="fgo-tree-graph"
                        data-testid="stage-tree-timeline"
                        aria-label={t('skill.history')}
                      >
                        {(() => {
                          const renderInlineChip = (
                            inst: ConditionalInstruction,
                            idx: number,
                            segs: TreeBranchSegment[],
                            isActiveRow: boolean,
                          ) => {
                            const selected = isActiveRow && effectiveTreeCursor === idx + 1;
                            if (inst.type === 'pickCards') {
                              const readable = formatInstructionReadable(inst, { t });
                              const ruleCount = inst.rules?.length ?? 0;
                              return (
                                <button
                                  key={inst.id}
                                  type="button"
                                  data-testid={`tree-pickcards-chip-${inst.id}`}
                                  className="fgo-action-chip fgo-action-chip-cond fgo-ct-chip"
                                  title={readable}
                                  aria-label={readable}
                                  aria-pressed={selected}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setTreeSegments(segs);
                                    setTreeCursor(idx + 1);
                                    setEditingPickTarget({ segments: segs, index: idx });
                                    setAttackPickProgram(structuredClone(inst));
                                    setAttackAdvancedOpen(true);
                                    setMasterDrawerOpen(false);
                                    setAttackOpen(true);
                                  }}
                                >
                                  <Layers size={11} className="shrink-0" />
                                  <span>
                                    {t('conditionalBattle.attackAdvanced.cardPickChip')}
                                    {ruleCount > 0 ? ` · ${ruleCount}` : ''}
                                  </span>
                                </button>
                              );
                            }
                            const stageAction = conditionalInstructionToStageAction(inst);
                            if (stageAction) {
                              const cmdText = actionCommand(stageAction);
                              const vis = describeActionVisual(stageAction, snapshot, cmdText);
                              return (
                                <button
                                  key={inst.id}
                                  type="button"
                                  className="fgo-action-chip fgo-ct-chip"
                                  style={{ backgroundColor: actionChipColor(stageAction) }}
                                  title={vis.tooltip}
                                  aria-label={`${idx + 1}. ${cmdText}`}
                                  aria-pressed={selected}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setTreeSegments(segs);
                                    setTreeCursor(idx + 1);
                                  }}
                                >
                                  {vis.skillIcon && (
                                    <FgoAssetImage
                                      src={vis.skillIcon}
                                      className="fgo-chip-mini-img"
                                    />
                                  )}
                                  <span>{cmdText}</span>
                                </button>
                              );
                            }
                            const readable = formatInstructionReadable(inst, { t });
                            return (
                              <button
                                key={inst.id}
                                type="button"
                                className="fgo-action-chip fgo-action-chip-neutral fgo-ct-chip"
                                title={readable}
                                aria-label={readable}
                                aria-pressed={selected}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setTreeSegments(segs);
                                  setTreeCursor(idx + 1);
                                }}
                              >
                                <span className="max-w-[130px] truncate">{readable}</span>
                              </button>
                            );
                          };

                          const renderInlineTree = (
                            list: ConditionalInstruction[],
                            segs: TreeBranchSegment[],
                            depth: number,
                            opts?: {
                              rowTestId?: string;
                              leading?: ReactNode;
                              trailing?: ReactNode;
                            },
                          ): ReactNode => {
                            const isActiveRow = segmentsEqual(effectiveTreeSegments, segs);

                            // Split list by `branch` fork nodes so each fork's vertical rail drops straight from `[ 🔀 N ]`
                            const blocks: ReactNode[] = [];
                            let runStart = 0;
                            let isFirstRow = true;

                            const renderBranchChildren = (
                              forkInst: ConditionalBranchInstruction,
                              childDepth: number,
                            ) => (
                              <div
                                className="fgo-ct-children"
                                data-capped={childDepth >= 4}
                              >
                                {forkInst.branches.map((branchTarget, bIdx) => {
                                  const branchSegs: TreeBranchSegment[] = [
                                    ...segs,
                                    {
                                      kind: 'branch',
                                      branchInstId: forkInst.id,
                                      branchId: branchTarget.id,
                                    },
                                  ];
                                  const branchLabel =
                                    branchTarget.label?.trim() ||
                                    t('conditionalBattle.router.branchDefaultName', {
                                      index: bIdx + 1,
                                    });
                                  const targetMergeLabel = branchTarget.convergeTo
                                    ? getMergeLabel(branchTarget.convergeTo)
                                    : null;
                                  const waveInfo =
                                    turnWaveFlow?.byBranchKey[
                                      `${forkInst.id}:${branchTarget.id}`
                                    ];
                                  const showWaveExit =
                                    waveInfo &&
                                    shouldShowExitWave(
                                      waveInfo.exitWaves,
                                      waveInfo.endedByAttack,
                                      currentTurnCond.turn.wave,
                                    );

                                  const leading = (
                                    <span className="fgo-ct-label">
                                      <span>{branchLabel}</span>
                                    </span>
                                  );

                                  const trailing =
                                    showWaveExit ||
                                    (branchTarget.convergeTo && targetMergeLabel) ? (
                                      <span className="fgo-ct-trailing">
                                        {showWaveExit && (
                                          <span className="fgo-ct-micro-tag">
                                            {t('conditionalBattle.router.waveExitBadge', {
                                              waves: formatWaveList(waveInfo.exitWaves),
                                            })}
                                          </span>
                                        )}
                                        {branchTarget.convergeTo && targetMergeLabel && (
                                          <button
                                            type="button"
                                            data-testid={`tree-branch-converge-jump-${branchTarget.id}`}
                                            className="fgo-fork-converge-jump"
                                            title={targetMergeLabel}
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              const mergeId = branchTarget.convergeTo!;
                                              const targetM = turnMerges.find(
                                                (m) => m.id === mergeId,
                                              );
                                              setTreeSegments([{ kind: 'merge', mergeId }]);
                                              setTreeCursor(targetM?.actions.length ?? 0);
                                            }}
                                          >
                                            → {targetMergeLabel}
                                          </button>
                                        )}
                                      </span>
                                    ) : undefined;

                                  return (
                                    <div key={branchTarget.id} className="fgo-ct-child">
                                      {renderInlineTree(
                                        branchTarget.actions,
                                        branchSegs,
                                        childDepth + 1,
                                        {
                                          rowTestId: `tree-branch-row-${branchTarget.id}`,
                                          leading,
                                          trailing,
                                        },
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            );

                            const pushPlainRow = (
                              start: number,
                              end: number,
                              attachTrailing: boolean,
                            ) => {
                              const slice = list.slice(start, end);
                              const isContinuation = !isFirstRow;
                              const showStartCaret = isFirstRow && segs.length === 0;
                              const showInlineCaret =
                                isActiveRow &&
                                (slice.length === 0 ||
                                  (effectiveTreeCursor === start && !showStartCaret));

                              blocks.push(
                                <div
                                  key={`row-${depth}-${start}-end`}
                                  data-testid={isFirstRow ? opts?.rowTestId : undefined}
                                  className="fgo-ct-row"
                                  data-active={isActiveRow}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setTreeSegments(segs);
                                    setTreeCursor(end);
                                  }}
                                >
                                  {isFirstRow && opts?.leading}
                                  {isContinuation && (
                                    <span className="fgo-ct-micro-tag">
                                      {t('conditionalBattle.router.convergenceLabel')}
                                    </span>
                                  )}
                                  {showStartCaret && (
                                    <button
                                      type="button"
                                      className="fgo-action-chip fgo-action-chip-neutral fgo-ct-chip"
                                      aria-label={t('skill.start')}
                                      aria-pressed={isActiveRow && effectiveTreeCursor === 0}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setTreeSegments(segs);
                                        setTreeCursor(0);
                                      }}
                                    >
                                      &gt;
                                    </button>
                                  )}
                                  {slice.map((inst, offset) =>
                                    renderInlineChip(inst, start + offset, segs, isActiveRow),
                                  )}
                                  {slice.length === 0 && !showStartCaret && (
                                    showInlineCaret ? (
                                      <span className="fgo-ct-caret" aria-hidden="true">
                                        &gt;
                                      </span>
                                    ) : (
                                      <span className="fgo-ct-empty-dot" aria-hidden="true">
                                        ·
                                      </span>
                                    )
                                  )}
                                  {isActiveRow && slice.length > 0 && effectiveTreeCursor === end && (
                                    <span className="fgo-ct-caret" aria-hidden="true">
                                      &gt;
                                    </span>
                                  )}
                                  {attachTrailing && opts?.trailing}
                                </div>,
                              );
                              isFirstRow = false;
                            };

                            for (let idx = 0; idx < list.length; idx++) {
                              const inst = list[idx];
                              if (inst.type !== 'branch') continue;

                              const slice = list.slice(runStart, idx);
                              const isContinuation = !isFirstRow;
                              const showStartCaret = isFirstRow && segs.length === 0;
                              const hasMoreAfter = idx + 1 < list.length;
                              const hasPrefix =
                                (isFirstRow && Boolean(opts?.leading)) ||
                                isContinuation ||
                                showStartCaret ||
                                slice.length > 0;
                              const forkSummary = formatForkSummary(inst);
                              const openRouter = (e: MouseEvent) => {
                                e.stopPropagation();
                                setTreeSegments(segs);
                                setTreeCursor(idx + 1);
                                setRouterModal({
                                  open: true,
                                  segments: segs,
                                  branchIndex: idx,
                                  insertCursor: idx,
                                  initialBranch: inst,
                                });
                              };

                              blocks.push(
                                <div
                                  key={`fork-split-${inst.id}`}
                                  data-testid={isFirstRow ? opts?.rowTestId : undefined}
                                  className="fgo-ct-fork-split"
                                  data-active={isActiveRow}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setTreeSegments(segs);
                                    setTreeCursor(idx);
                                  }}
                                >
                                  {hasPrefix && (
                                    <div className="fgo-ct-fork-prefix">
                                      {isFirstRow && opts?.leading}
                                      {isContinuation && (
                                        <span className="fgo-ct-micro-tag">
                                          {t('conditionalBattle.router.convergenceLabel')}
                                        </span>
                                      )}
                                      {showStartCaret && (
                                        <button
                                          type="button"
                                          className="fgo-action-chip fgo-action-chip-neutral fgo-ct-chip"
                                          aria-label={t('skill.start')}
                                          aria-pressed={isActiveRow && effectiveTreeCursor === 0}
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            setTreeSegments(segs);
                                            setTreeCursor(0);
                                          }}
                                        >
                                          &gt;
                                        </button>
                                      )}
                                      {slice.map((item, offset) =>
                                        renderInlineChip(
                                          item,
                                          runStart + offset,
                                          segs,
                                          isActiveRow,
                                        ),
                                      )}
                                      {isActiveRow && effectiveTreeCursor === idx && (
                                        <span className="fgo-ct-caret" aria-hidden="true">
                                          &gt;
                                        </span>
                                      )}
                                    </div>
                                  )}

                                  <div className="fgo-ct-fork-subtree">
                                    <div className="fgo-ct-fork-head">
                                      <button
                                        type="button"
                                        data-testid="tree-fork-chip"
                                        className="fgo-ct-fork-chip"
                                        aria-label={t('conditionalBattle.router.editRouter')}
                                        title={t('conditionalBattle.router.editRouter')}
                                        aria-pressed={isActiveRow && effectiveTreeCursor === idx + 1}
                                        onClick={openRouter}
                                      >
                                        <GitBranch size={11} className="shrink-0" />
                                        <span>{inst.branches.length}</span>
                                      </button>
                                      {forkSummary && (
                                        <button
                                          type="button"
                                          data-testid="tree-fork-summary"
                                          className="fgo-ct-fork-summary"
                                          title={forkSummary}
                                          onClick={openRouter}
                                        >
                                          {forkSummary}
                                        </button>
                                      )}
                                      {!hasMoreAfter && opts?.trailing}
                                    </div>
                                    {renderBranchChildren(inst, depth)}
                                  </div>
                                </div>,
                              );

                              isFirstRow = false;
                              runStart = idx + 1;
                            }

                            if (runStart < list.length || isFirstRow) {
                              pushPlainRow(runStart, list.length, true);
                            }

                            return blocks;
                          };

                          return (
                            <>
                              {renderInlineTree(currentTurnCond.turn.actions, [], 0)}
                              {turnMerges.length > 0 && (
                                <div className="fgo-ct-merges-section">
                                  {turnMerges.map((mergeNode, mIdx) => {
                                    const mergeSegs: TreeBranchSegment[] = [
                                      { kind: 'merge', mergeId: mergeNode.id },
                                    ];
                                    const mergeLabel =
                                      mergeNode.label?.trim() ||
                                      t('conditionalBattle.router.convergeDefaultName', {
                                        index: mIdx + 1,
                                      });
                                    const sourceNames = turnBranchEndpoints
                                      .filter((ep) => ep.convergeTo === mergeNode.id)
                                      .map((ep) => ep.pathLabel)
                                      .join(' + ');
                                    const mergeWaveInfo = turnWaveFlow?.byMergeId[mergeNode.id];
                                    const mergeEndedByAttack = mergeNode.actions.some(
                                      (inst) => inst.type === 'pickCards',
                                    );
                                    const showMergeWaveExit =
                                      mergeWaveInfo &&
                                      shouldShowExitWave(
                                        mergeWaveInfo.exitWaves,
                                        mergeEndedByAttack || mergeWaveInfo.waveMismatch,
                                        currentTurnCond.turn.wave,
                                      );

                                    const leading = (
                                      <span className="fgo-ct-merge-head">
                                        <span
                                          className="fgo-ct-merge-chip"
                                          title={
                                            sourceNames
                                              ? t('conditionalBattle.router.convergeFromSources', {
                                                  sources: sourceNames,
                                                })
                                              : mergeLabel
                                          }
                                        >
                                          <GitMerge size={11} className="shrink-0" />
                                          <span>{mergeLabel}</span>
                                        </span>
                                        <button
                                          type="button"
                                          data-testid="tree-edit-merge-btn"
                                          className="fgo-ct-icon-btn"
                                          aria-label={t('conditionalBattle.router.editMerge')}
                                          title={t('conditionalBattle.router.editMerge')}
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            setConvergeModal({ editingMergeId: mergeNode.id });
                                          }}
                                        >
                                          <Pencil size={11} className="shrink-0" />
                                        </button>
                                      </span>
                                    );

                                    const trailing = showMergeWaveExit ? (
                                      <span className="fgo-ct-trailing">
                                        <span
                                          className={
                                            mergeWaveInfo.waveMismatch
                                              ? 'fgo-ct-default-tag'
                                              : 'fgo-ct-micro-tag'
                                          }
                                        >
                                          {t('conditionalBattle.router.waveExitBadge', {
                                            waves: formatWaveList(mergeWaveInfo.exitWaves),
                                          })}
                                        </span>
                                      </span>
                                    ) : undefined;

                                    return (
                                      <div key={mergeNode.id}>
                                        {renderInlineTree(mergeNode.actions, mergeSegs, 0, {
                                          rowTestId: `tree-merge-row-${mergeNode.id}`,
                                          leading,
                                          trailing,
                                        })}
                                      </div>
                                    );
                                  })}
                                </div>
                              )}
                            </>
                          );
                        })()}
                      </div>
                    </div>
                  ) : (
                    <div className="fgo-timeline-strip" aria-label={t('skill.history')}>
                      <button
                        type="button"
                        className="fgo-action-chip fgo-action-chip-neutral"
                        aria-label={t('skill.start')}
                        aria-pressed={wave === 0 && turn === 0 && cursor === 0}
                        onClick={() => selectWaveTurn(0, 0, 0)}
                      >
                        &gt;
                      </button>
                      {plan.flatMap((waveActions, w) =>
                        waveActions.flatMap((turnActions, tr) => {
                          const separator = getTimelineSeparator(waveActions, w, tr);
                          const turnCondMeta = condSummary.turnsByWaveTurn.get(`${w + 1}:${tr + 1}`);
                          return [
                            ...(separator
                              ? [
                                  <button
                                    key={`${w}-${tr}-sep`}
                                    type="button"
                                    className={
                                      separator.kind === 'wave'
                                        ? 'fgo-action-chip fgo-action-chip-neutral fgo-action-chip-wave'
                                        : 'fgo-action-chip fgo-action-chip-neutral'
                                    }
                                    title={
                                      separator.kind === 'wave'
                                        ? t('skill.wave', { number: separator.number })
                                        : t('skill.turn', { number: separator.number })
                                    }
                                    aria-label={
                                      separator.kind === 'wave'
                                        ? t('skill.wave', { number: separator.number })
                                        : t('skill.turn', { number: separator.number })
                                    }
                                    aria-pressed={wave === w && turn === tr && cursor === 0}
                                    onClick={() => selectWaveTurn(w, tr, 0)}
                                  >
                                    {separator.label}
                                  </button>,
                                ]
                              : []),
                            ...(turnCondMeta
                              ? [
                                  <button
                                    key={`${w}-${tr}-cond`}
                                    type="button"
                                    data-testid={`stage-timeline-cond-${w + 1}-${tr + 1}`}
                                    className="fgo-action-chip fgo-action-chip-cond"
                                    data-has-issue={turnCondMeta.issueCount > 0}
                                    onClick={() => selectWaveTurn(w, tr, turnActions.length)}
                                  >
                                    {turnCondMeta.hasFlowControl ? (
                                      <GitBranch size={11} className="shrink-0" />
                                    ) : (
                                      <Layers size={11} className="shrink-0" />
                                    )}
                                    <span>
                                      {t('conditionalBattle.turnTag', {
                                        wave: w + 1,
                                        turn: tr + 1,
                                      })}
                                      {turnCondMeta.hasFlowControl
                                        ? ` · ${turnCondMeta.branchCount}`
                                        : ` · ${t('conditionalBattle.attackAdvanced.cardPickChip')}`}
                                    </span>
                                  </button>,
                                ]
                              : []),
                            ...turnActions.map((action, i) => {
                              const cmdText = actionCommand(action);
                              const vis = describeActionVisual(action, snapshot, cmdText);
                              return (
                                <button
                                  key={`${w}-${tr}-${i}`}
                                  type="button"
                                  className="fgo-action-chip"
                                  style={{ backgroundColor: actionChipColor(action) }}
                                  title={vis.tooltip}
                                  aria-label={`${i + 1}. ${cmdText}`}
                                  aria-pressed={wave === w && turn === tr && cursor === i + 1}
                                  onClick={() => selectWaveTurn(w, tr, i + 1)}
                                >
                                  {vis.skillIcon && (
                                    <FgoAssetImage
                                      src={vis.skillIcon}
                                      className="fgo-chip-mini-img"
                                    />
                                  )}
                                  <span>{cmdText}</span>
                                </button>
                              );
                            }),
                          ];
                        }),
                      )}
                      {trailingCondTurns.map((meta) => (
                        <button
                          key={`trailing-${meta.turn.wave}-${meta.turn.turn}`}
                          type="button"
                          data-testid={`stage-timeline-cond-${meta.turn.wave}-${meta.turn.turn}`}
                          className="fgo-action-chip fgo-action-chip-cond"
                          aria-pressed={
                            focusedCondTurn?.wave === meta.turn.wave &&
                            focusedCondTurn?.turn === meta.turn.turn
                          }
                          data-has-issue={meta.issueCount > 0}
                          onClick={() => {
                            setFocusedCondTurn({
                              wave: meta.turn.wave,
                              turn: meta.turn.turn,
                            });
                            setTreeSegments([]);
                            setTreeCursor(null);
                          }}
                        >
                          {meta.hasFlowControl ? (
                            <GitBranch size={11} className="shrink-0" />
                          ) : (
                            <Layers size={11} className="shrink-0" />
                          )}
                          <span>
                            {t('conditionalBattle.turnTag', {
                              wave: meta.turn.wave,
                              turn: meta.turn.turn,
                            })}
                            {meta.hasFlowControl
                              ? ` · ${meta.branchCount}`
                              : ` · ${t('conditionalBattle.attackAdvanced.cardPickChip')}`}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}

                  <div className="fgo-toolbar-row">
                    <button
                      type="button"
                      className="fgo-tool-btn"
                      aria-label={t('skill.delete')}
                      disabled={
                        currentTurnCond && onUpdateConfig
                          ? effectiveTreeCursor === 0
                          : cursor === 0
                      }
                      onClick={() => {
                        if (currentTurnCond && onUpdateConfig) {
                          if (effectiveTreeCursor === 0) return;
                          const removeIdx = effectiveTreeCursor - 1;
                          mutateCurrentConditionalTurn((turnBlock) =>
                            removeInstructionAtTreePath(turnBlock, effectiveTreeSegments, removeIdx),
                          );
                          setTreeCursor(removeIdx);
                          return;
                        }
                        const next = structuredClone(plan);
                        next[wave][turn].splice(cursor - 1, 1);
                        commit(
                          () => planCommand(next),
                          () => setCursor(cursor - 1),
                        );
                      }}
                    >
                      <Trash2 size={14} />
                      <span>{t('skill.deleteLabel')}</span>
                    </button>
                    <button
                      type="button"
                      className="fgo-tool-btn"
                      aria-label={t('skill.undo')}
                      disabled={!canUndo}
                      onClick={onUndo}
                    >
                      <Undo2 size={14} />
                    </button>
                    <button
                      type="button"
                      className="fgo-tool-btn"
                      aria-label={t('skill.redo')}
                      disabled={!canRedo}
                      onClick={onRedo}
                    >
                      <Redo2 size={14} />
                    </button>
                    <button
                      type="button"
                      className="fgo-tool-btn"
                      disabled={!command}
                      onClick={() => setResetting(true)}
                    >
                      <RotateCcw size={14} />
                      <span>{t('skill.reset')}</span>
                    </button>
                    {configuration && onSwitchView && (
                      <button
                        type="button"
                        className="fgo-tool-btn"
                        onClick={() => onSwitchView('laplace')}
                      >
                        <Sparkles size={14} />
                        <span>{t('simulation.title')}</span>
                      </button>
                    )}
                    {liveSim && (
                      <button
                        type="button"
                        className="fgo-tool-btn fgo-tool-btn-sim"
                        aria-pressed={liveSim.active}
                        disabled={liveSim.busy}
                        onClick={() => (liveSim.active ? liveSim.onStop() : liveSim.onStart())}
                      >
                        <Play size={14} />
                        <span>
                          {liveSim.active ? t('skill.battleLiveSimStop') : t('skill.battleLiveSimToggle')}
                        </span>
                      </button>
                    )}
                    <button
                      type="button"
                      data-testid="stage-flow-control-btn"
                      className="fgo-tool-btn fgo-tool-btn-cond"
                      data-has-rules={condSummary.hasFlowControl}
                      data-active-turn={Boolean(currentTurnCond?.hasFlowControl)}
                      aria-label={t('conditionalBattle.buttons.addBranch')}
                      title={t('conditionalBattle.buttons.addBranch')}
                      onClick={() => {
                        setRouterModal({
                          open: true,
                          segments: effectiveTreeSegments,
                          branchIndex: null,
                          insertCursor: currentTurnCond ? effectiveTreeCursor : actions.length,
                          initialBranch: null,
                        });
                      }}
                    >
                      <GitBranch size={14} className="shrink-0" />
                      <span>{t('conditionalBattle.buttons.addBranch')}</span>
                      {condSummary.branchCount > 0 && (
                        <span className="fgo-cond-count">{condSummary.branchCount}</span>
                      )}
                      {hasCondIssues && (
                        <span
                          aria-hidden="true"
                          className="fgo-cond-issue-dot"
                          data-severity={hasCondError ? 'error' : 'warning'}
                        />
                      )}
                    </button>
                    <button
                      type="button"
                      data-testid="stage-converge-btn"
                      className="fgo-tool-btn fgo-tool-btn-cond"
                      data-has-rules={turnMerges.length > 0}
                      data-active-turn={effectiveTreeSegments[0]?.kind === 'merge'}
                      disabled={!currentTurnCond || turnBranchEndpoints.length < 2}
                      aria-label={t('conditionalBattle.buttons.convergeBranch')}
                      title={t('conditionalBattle.buttons.convergeBranch')}
                      onClick={() => {
                        if (!currentTurnCond || turnBranchEndpoints.length < 2) return;
                        setConvergeModal({ editingMergeId: null });
                      }}
                    >
                      <GitMerge size={14} className="shrink-0" />
                      <span>{t('conditionalBattle.buttons.convergeBranch')}</span>
                      {turnMerges.length > 0 && (
                        <span className="fgo-cond-count">{turnMerges.length}</span>
                      )}
                    </button>
                  </div>
                </div>

                {/* BOTTOM FGO CONTROL DECK: 3 Frontline Servants + Right Master/Attack Column */}
                <section className="fgo-bottom-hud" aria-label={t('skill.title')}>
                  <div className="fgo-servants-row">
                    {snapshot.frontline.map((svt, servantIdx) => {
                      const hasHp = svt.hp !== null && svt.maxHp && svt.maxHp > 0;
                      const hpPct = hasHp
                        ? Math.max(0, Math.min(100, (svt.hp! / svt.maxHp!) * 100))
                        : 100;
                      const npPercent = svt.np !== null ? Math.floor(svt.np / 100) : null;
                      const npFillPct = npPercent !== null ? Math.min(100, npPercent) : 0;
                      const showGauges = hasHp || npPercent !== null;

                      return (
                        <article key={servantIdx} className="fgo-servant-card">
                          <div className="fgo-servant-head">
                            {svt.faceIcon ? (
                              <FgoAssetImage src={svt.faceIcon} className="fgo-servant-avatar" />
                            ) : (
                              <span
                                className="fgo-slot-badge"
                                style={{ backgroundColor: servantAccentColors[servantIdx] }}
                              >
                                {servantIdx + 1}
                              </span>
                            )}
                            <div className="fgo-servant-title">
                              <span className="fgo-servant-name">
                                {svt.name || t('skill.servant', { number: servantIdx + 1 })}
                              </span>
                              {svt.lv !== null && (
                                <span className="fgo-servant-sub">Lv.{svt.lv}</span>
                              )}
                            </div>
                            {svt.isSupport && (
                              <span className="fgo-support-badge">
                                {svt.isStoryNpc ? t('skill.battleNpcBadge') : t('skill.battleSupportBadge')}
                              </span>
                            )}
                          </div>

                          <div className="fgo-skill-bar">
                            {svt.skills.map((sk, skIdx) => {
                              const onCd = sk.remainingCooldown > 0;
                              return (
                                <button
                                  key={sk.code}
                                  type="button"
                                  className="fgo-skill-btn"
                                  data-on-cd={onCd}
                                  style={
                                    !sk.icon
                                      ? { borderTopWidth: 3, borderTopColor: servantAccentColors[servantIdx] }
                                      : undefined
                                  }
                                  title={
                                    sk.name
                                      ? `${sk.name}${sk.baseCooldown ? ` (${t('skill.cooldownBase', { turns: sk.baseCooldown })})` : ''}`
                                      : t('skill.servantSkill', {
                                          servant: servantIdx + 1,
                                          skill: skIdx + 1,
                                        })
                                  }
                                  aria-label={t('skill.servantSkill', {
                                    servant: servantIdx + 1,
                                    skill: skIdx + 1,
                                  })}
                                  onClick={() =>
                                    handleSkillClick({
                                      type: 'servantSkill',
                                      skill: sk.code,
                                      visual: sk,
                                      actorName:
                                        svt.name || t('skill.servant', { number: servantIdx + 1 }),
                                    })
                                  }
                                >
                                  <span className="fgo-skill-slot-tag" aria-hidden="true">
                                    {skIdx + 1}
                                  </span>
                                  {sk.icon ? (
                                    <FgoAssetImage src={sk.icon} className="fgo-skill-icon-img" />
                                  ) : (
                                    <span className="fgo-skill-fallback-letter">{sk.code}</span>
                                  )}
                                  {onCd && (
                                    <span className="fgo-skill-cd-overlay">
                                      {t('skill.cooldownRemaining', { turns: sk.remainingCooldown })}
                                    </span>
                                  )}
                                </button>
                              );
                            })}
                          </div>

                          {showGauges && (
                            <div className="fgo-gauges">
                              {hasHp && (
                                <div className="fgo-gauge-row">
                                  <span className="fgo-gauge-label">{t('skill.battleHp')}</span>
                                  <div className="fgo-gauge-track">
                                    <div className="fgo-hp-fill" style={{ width: `${hpPct}%` }} />
                                  </div>
                                  <span className="fgo-gauge-num">{svt.hp!.toLocaleString()}</span>
                                </div>
                              )}
                              {npPercent !== null && (
                                <div className="fgo-gauge-row">
                                  <span className="fgo-gauge-label">{t('skill.battleNp')}</span>
                                  <div className="fgo-gauge-track">
                                    <div
                                      className="fgo-np-fill"
                                      data-ready={npPercent >= 100}
                                      style={{ width: `${npFillPct}%` }}
                                    />
                                  </div>
                                  <span className="fgo-gauge-num">{npPercent}%</span>
                                </div>
                              )}
                            </div>
                          )}
                        </article>
                      );
                    })}
                  </div>

                  {/* Right FGO Action Column: Master Skills + Attack */}
                  <div className="fgo-action-column">
                    <button
                      type="button"
                      className="fgo-master-btn"
                      aria-expanded={masterDrawerOpen}
                      aria-label={t('skill.masterSkills')}
                      onClick={() => setMasterDrawerOpen(true)}
                    >
                      <span>{t('skill.masterSkills')}</span>
                      {snapshot.mysticCode.name && (
                        <span className="fgo-master-btn-sub">{snapshot.mysticCode.name}</span>
                      )}
                    </button>

                    <button
                      type="button"
                      className="fgo-attack-btn"
                      aria-label={t('skill.attack')}
                      onClick={() => {
                        setNps([]);
                        setCards(0);
                        setSimSelectedCards([]);
                        setEditingPickTarget(null);
                        setAttackAdvancedOpen(false);
                        setAttackPickProgram(buildDefaultPickProgram());
                        setMasterDrawerOpen(false);
                        setAttackOpen(true);
                      }}
                    >
                      <span className="fgo-attack-btn-main">{t('skill.attack')}</span>
                      <span className="fgo-attack-btn-sub">{t('skill.nextWaveLabel')}</span>
                    </button>

                    {liveSim?.active && (
                      <div className="fgo-stars-badge">
                        <span>✦</span>
                        <span>
                          {t('skill.battleCritStars')} {Math.round(snapshot.stars)}
                        </span>
                      </div>
                    )}
                  </div>
                </section>
              </>
            )}

            {/* OVERLAY 0: Master Skills & Order Change (FGO-faithful horizontal 3-skill tray) */}
            {masterDrawerOpen && (
              <div
                className="fgo-overlay-backdrop fgo-overlay-backdrop-master"
                onClick={() => setMasterDrawerOpen(false)}
              >
                <section
                  className="mxu-overlay-surface fgo-overlay-panel fgo-overlay-panel-master"
                  role="dialog"
                  aria-modal="true"
                  aria-label={t('skill.masterSkills')}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="fgo-overlay-header">
                    <h2 className="fgo-overlay-title">
                      {snapshot.mysticCode.name || t('skill.masterSkills')}
                    </h2>
                    <button
                      type="button"
                      className="fgo-overlay-close"
                      aria-label={t('skill.cancel')}
                      onClick={() => setMasterDrawerOpen(false)}
                    >
                      <X size={15} />
                    </button>
                  </div>

                  <div className="fgo-master-skills-grid" role="group" aria-label={t('skill.masterSkills')}>
                    {'jkl'.split('').map((skillCode, i) => {
                      const mcSkill = snapshot.mysticCode.skills[i];
                      const onCd = (mcSkill?.remainingCooldown ?? 0) > 0;
                      return (
                        <button
                          key={skillCode}
                          type="button"
                          data-stage-focus={i === 0 ? true : undefined}
                          className="fgo-master-skill-card"
                          data-on-cd={onCd}
                          title={mcSkill?.name || t('skill.master', { number: i + 1 })}
                          aria-label={t('skill.master', { number: i + 1 })}
                          onClick={() =>
                            handleSkillClick({
                              type: 'masterSkill',
                              skill: skillCode,
                              visual: mcSkill,
                              actorName: snapshot.mysticCode.name || t('skill.masterSkills'),
                            })
                          }
                        >
                          {mcSkill?.icon ? (
                            <FgoAssetImage src={mcSkill.icon} className="fgo-skill-icon-img" />
                          ) : (
                            <span className="fgo-skill-fallback-letter">{skillCode}</span>
                          )}
                          <span className="text-[11px] font-medium text-text-secondary truncate max-w-full">
                            {mcSkill?.name || t('skill.master', { number: i + 1 })}
                          </span>
                          {onCd && (
                            <span className="fgo-skill-cd-overlay">
                              {t('skill.cooldownRemaining', { turns: mcSkill.remainingCooldown })}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>

                  <div className="flex items-center justify-between gap-2 pt-1.5 border-t border-border">
                    <button
                      type="button"
                      className="fgo-tool-btn fgo-tool-btn-primary"
                      onClick={() => {
                        setMasterDrawerOpen(false);
                        setSwapOpen(true);
                      }}
                    >
                      <ArrowLeftRight size={13} />
                      <span>{t('skill.swap')}</span>
                    </button>
                    <button
                      type="button"
                      className="fgo-tool-btn"
                      onClick={() => setMasterDrawerOpen(false)}
                    >
                      {t('skill.cancel')}
                    </button>
                  </div>
                </section>
              </div>
            )}

            {/* OVERLAY 1: Skill Confirmation Modal */}
            {confirmSkill && (
              <div className="fgo-overlay-backdrop" onClick={() => setConfirmSkill(null)}>
                <section
                  className="mxu-overlay-surface fgo-overlay-panel fgo-overlay-panel-confirm"
                  role="dialog"
                  aria-modal="true"
                  aria-label={t('skill.confirmUseTitle')}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="fgo-overlay-header">
                    <h2 className="fgo-overlay-title">{t('skill.confirmUseTitle')}</h2>
                    <button
                      type="button"
                      className="fgo-overlay-close"
                      aria-label={t('skill.cancel')}
                      onClick={() => setConfirmSkill(null)}
                    >
                      <X size={16} />
                    </button>
                  </div>
                  <div className="fgo-confirm-card-head">
                    <FgoAssetImage
                      src={confirmSkill.visual?.icon}
                      className="fgo-confirm-skill-icon"
                      fallback={
                        <div className="fgo-confirm-skill-icon grid place-items-center bg-bg-tertiary text-base font-bold text-text-primary">
                          {confirmSkill.skill}
                        </div>
                      }
                    />
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-bold text-text-primary">
                        {confirmSkill.visual?.name ||
                          t('skill.targetTitle', { skill: confirmSkill.skill })}
                      </div>
                      <div className="text-xs text-text-secondary">
                        {confirmSkill.actorName}
                        {confirmSkill.visual?.level ? ` · Lv.${confirmSkill.visual.level}` : ''}
                        {confirmSkill.visual?.baseCooldown
                          ? ` · ${t('skill.cooldownBase', { turns: confirmSkill.visual.baseCooldown })}`
                          : ''}
                      </div>
                    </div>
                  </div>
                  <div className="fgo-confirm-detail">
                    {confirmSkill.visual?.detail || t('skill.skillDetailEmpty')}
                  </div>
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <button
                      type="button"
                      className="fgo-tool-btn mr-auto"
                      onClick={() => openTargetSelector(confirmSkill, null)}
                    >
                      {t('skill.battleManualTarget')}
                    </button>
                    <button
                      type="button"
                      className="fgo-tool-btn"
                      onClick={() => setConfirmSkill(null)}
                    >
                      {t('skill.cancel')}
                    </button>
                    <button
                      type="button"
                      data-stage-focus
                      className="fgo-tool-btn fgo-tool-btn-primary"
                      onClick={() => executeSkillAfterConfirm(confirmSkill)}
                    >
                      {t('skill.confirmUseAction')}
                    </button>
                  </div>
                </section>
              </div>
            )}

            {/* OVERLAY 2: Ally Target / Special Choice / Command Spell Overlay */}
            {choice && (
              <div className="fgo-overlay-backdrop" onClick={() => setChoice(null)}>
                <section
                  className={`mxu-overlay-surface fgo-overlay-panel fgo-overlay-panel-wide ${choice.type === 'commandSpell' ? 'fgo-overlay-panel-crimson' : ''}`}
                  role="dialog"
                  aria-modal="true"
                  aria-label={t('skill.targetTitle', { skill: choice.skill })}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="fgo-overlay-header">
                    <h2 className="fgo-overlay-title">
                      {choice.type === 'commandSpell'
                        ? `${t('skill.commandSpell')} · ${t('skill.battleCommandSpellRemain', { count: snapshot.commandSpellsRemaining })}`
                        : choice.visual?.name
                          ? `${choice.visual.name} · ${t('skill.chooseTarget')}`
                          : t('skill.chooseTarget')}
                    </h2>
                    <button
                      type="button"
                      className="fgo-overlay-close"
                      aria-label={t('skill.back')}
                      onClick={() => setChoice(null)}
                    >
                      <X size={16} />
                    </button>
                  </div>

                  {choice.type === 'commandSpell' && (
                    <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-text-primary">
                      <strong className="text-rose-600 dark:text-rose-400">
                        {t('skill.battleCommandSpellNpTitle')}
                      </strong>
                      <span className="ml-2 text-text-secondary">
                        {t('skill.battleCommandSpellNpDesc')}
                      </span>
                    </div>
                  )}

                  {special === null ? (
                    <div className="fgo-target-grid">
                      {targetChoicesList.map((target, index) => {
                        const svt = snapshot.frontline[index];
                        return (
                          <button
                            key={target}
                            type="button"
                            data-stage-focus={target === '1' ? true : undefined}
                            className="fgo-target-card"
                            aria-label={t(`skill.targets.${target}`)}
                            style={{ borderTopColor: servantAccentColors[index % 3] }}
                            onClick={() =>
                              multiple
                                ? setTargets([...targets, target])
                                : applyTargets([target])
                            }
                          >
                            {svt?.faceIcon ? (
                              <FgoAssetImage src={svt.faceIcon} className="fgo-servant-avatar" />
                            ) : (
                              <span
                                className="fgo-slot-badge"
                                style={{ backgroundColor: servantAccentColors[index % 3] }}
                              >
                                {target}
                              </span>
                            )}
                            <span className="text-xs font-semibold text-text-primary truncate max-w-full">
                              {svt?.name || t('skill.servant', { number: target })}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="fgo-choice-grid">
                      {targetChoicesList.map((target, index) => {
                        const customOption = choice.visual?.choiceOptions?.[index];
                        return (
                          <button
                            key={target}
                            type="button"
                            data-stage-focus={index === 0 ? true : undefined}
                            className="fgo-choice-btn"
                            aria-label={t(`skill.targets.${target}`)}
                            onClick={() =>
                              multiple
                                ? setTargets([...targets, target])
                                : applyTargets([target])
                            }
                          >
                            <span>{t(`skill.targets.${target}`)}</span>
                            {customOption && (
                              <span className="text-xs font-normal text-text-secondary">
                                {customOption}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  <div className="fgo-target-footer">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        className="fgo-tool-btn"
                        onClick={() => applyTargets([])}
                      >
                        {t('skill.noTarget')}
                      </button>
                      <button
                        type="button"
                        className="fgo-tool-btn"
                        onClick={() => setChoice(null)}
                      >
                        {t('skill.cancel')}
                      </button>
                      {multiple && (
                        <button
                          type="button"
                          className="fgo-tool-btn fgo-tool-btn-primary"
                          disabled={!targets.length}
                          onClick={() => applyTargets(targets)}
                        >
                          {t('skill.apply')}
                        </button>
                      )}
                    </div>

                    {choice.type === 'servantSkill' && (
                      <div className="fgo-target-footer-options">
                        <label className="inline-flex items-center gap-1.5 text-xs text-text-secondary mr-1 whitespace-nowrap">
                          <CheckboxInput
                            checked={multiple}
                            onChange={(e) => {
                              setMultiple(e.target.checked);
                              setTargets([]);
                            }}
                          />
                          <span>{t('skill.multiTarget')}</span>
                        </label>
                        <button
                          type="button"
                          className="fgo-tool-btn"
                          aria-pressed={special === 'two'}
                          onClick={() => setSpecial(special === 'two' ? null : 'two')}
                        >
                          {t('skill.twoOptions')}
                        </button>
                        <button
                          type="button"
                          className="fgo-tool-btn"
                          aria-pressed={special === 'three'}
                          onClick={() => setSpecial(special === 'three' ? null : 'three')}
                        >
                          {t('skill.threeOptions')}
                        </button>
                        <button
                          type="button"
                          className="fgo-tool-btn"
                          aria-pressed={special === 'other'}
                          onClick={() => setSpecial(special === 'other' ? null : 'other')}
                        >
                          {t('skill.otherOptions')}
                        </button>
                      </div>
                    )}
                  </div>

                  {multiple && targets.length > 0 && (
                    <div
                      className="flex flex-wrap gap-1.5"
                      aria-label={t('skill.selectedTargets')}
                    >
                      {targets.map((target, i) => (
                        <button
                          key={i}
                          type="button"
                          className="fgo-tool-btn"
                          onClick={() => setTargets(targets.filter((_, index) => index !== i))}
                        >
                          {i + 1}. {t(`skill.targets.${target}`)} ×
                        </button>
                      ))}
                    </div>
                  )}
                </section>
              </div>
            )}

            {/* OVERLAY 3: 6-Servant Order Change Modal (FGO-faithful horizontal 6-in-a-row strip) */}
            {swapOpen && (
              <div className="fgo-overlay-backdrop" onClick={() => setSwapOpen(false)}>
                <section
                  className="mxu-overlay-surface fgo-overlay-panel fgo-overlay-panel-swap"
                  role="dialog"
                  aria-modal="true"
                  aria-label={t('skill.swap')}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="fgo-overlay-header">
                    <div className="min-w-0 flex-1">
                      <h2 className="fgo-overlay-title">{t('skill.swap')}</h2>
                      <p className="fgo-overlay-subtitle text-xs text-text-secondary">
                        {t('skill.battleSelectOrderChangeHint')}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        className="fgo-overlay-close"
                        aria-label={t('skill.back')}
                        onClick={() => setSwapOpen(false)}
                      >
                        <X size={15} />
                      </button>
                    </div>
                  </div>

                  <div className="fgo-swap-columns">
                    <div role="group" aria-label={t('skill.front')} className="space-y-1.5 min-w-0">
                      <h3 className="text-[11px] font-semibold text-text-secondary">{t('skill.front')}</h3>
                      <div className="fgo-swap-row">
                        {snapshot.frontline.map((svt, i) => {
                          const val = String(i + 1);
                          return (
                            <button
                              key={val}
                              type="button"
                              data-stage-focus={i === 0 ? true : undefined}
                              className="fgo-swap-card"
                              style={{ borderTopColor: servantAccentColors[i] }}
                              aria-label={t('skill.servant', { number: i + 1 })}
                              aria-pressed={starting === val}
                              onClick={() => setStarting(val)}
                            >
                              {svt.faceIcon ? (
                                <FgoAssetImage src={svt.faceIcon} className="fgo-swap-avatar" />
                              ) : (
                                <span
                                  className="fgo-slot-badge"
                                  style={{ backgroundColor: servantAccentColors[i] }}
                                >
                                  {i + 1}
                                </span>
                              )}
                              <div className="w-full min-w-0">
                                <div className="truncate text-[11px] font-semibold text-text-primary">
                                  {svt.name || t('skill.servant', { number: i + 1 })}
                                </div>
                                {svt.isSupport && (
                                  <span className="text-[10px] font-medium text-accent">
                                    {t('formation.support')}
                                  </span>
                                )}
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className="fgo-swap-divider" aria-hidden="true">
                      <span className="fgo-swap-divider-line" />
                      <span className="fgo-swap-divider-badge">
                        <ArrowLeftRight size={12} />
                      </span>
                      <span className="fgo-swap-divider-line" />
                    </div>

                    <div role="group" aria-label={t('skill.reserve')} className="space-y-1.5 min-w-0">
                      <h3 className="text-[11px] font-semibold text-text-secondary">{t('skill.reserve')}</h3>
                      <div className="fgo-swap-row">
                        {snapshot.backline.map((svt, i) => {
                          const val = String(i + 1);
                          return (
                            <button
                              key={val}
                              type="button"
                              className="fgo-swap-card"
                              aria-label={t('skill.servant', { number: i + 4 })}
                              aria-pressed={reserve === val}
                              onClick={() => setReserve(val)}
                            >
                              {svt.faceIcon ? (
                                <FgoAssetImage src={svt.faceIcon} className="fgo-swap-avatar" />
                              ) : (
                                <span className="fgo-enemy-badge">{i + 4}</span>
                              )}
                              <div className="w-full min-w-0">
                                <div className="truncate text-[11px] font-semibold text-text-primary">
                                  {svt.name || t('skill.servant', { number: i + 4 })}
                                </div>
                                {svt.isSupport && (
                                  <span className="text-[10px] font-medium text-accent">
                                    {t('formation.support')}
                                  </span>
                                )}
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-2 pt-2 border-t border-border">
                    <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-text-secondary">
                      <span className="truncate font-medium text-text-primary">
                        #{starting}{' '}
                        {snapshot.frontline[Number(starting) - 1]?.name ||
                          t('skill.servant', { number: starting })}
                      </span>
                      <ArrowLeftRight size={12} className="shrink-0 text-accent" />
                      <span className="truncate font-medium text-text-primary">
                        #{Number(reserve) + 3}{' '}
                        {snapshot.backline[Number(reserve) - 1]?.name ||
                          t('skill.servant', { number: Number(reserve) + 3 })}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        className="fgo-tool-btn"
                        onClick={() => setSwapOpen(false)}
                      >
                        {t('skill.cancel')}
                      </button>
                      <button
                        type="button"
                        className="fgo-tool-btn fgo-tool-btn-primary px-4"
                        onClick={() => insert({ type: 'orderChange', starting, sub: reserve })}
                      >
                        {t('skill.swap')}
                      </button>
                    </div>
                  </div>
                </section>
              </div>
            )}
          </div>
        )}

        {/* Hidden Command Preview preserved for E2E & assistive tech */}
        <footer inert={resetting || anyCondModalOpen} className="sr-only">
          <pre aria-label={t('command')}>{command || t('noCommand')}</pre>
        </footer>

        {resetting && (
          <div className="fgo-overlay-backdrop" onClick={() => setResetting(false)}>
            <section
              className="mxu-overlay-surface fgo-overlay-panel"
              style={{ width: 'min(400px, 92vw)' }}
              role="alertdialog"
              aria-modal="true"
              aria-label={t('skill.reset')}
              onClick={(e) => e.stopPropagation()}
            >
              <h2 className="fgo-overlay-title">{t('skill.resetQuestion')}</h2>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  className="fgo-tool-btn"
                  onClick={() => setResetting(false)}
                >
                  {t('skill.cancel')}
                </button>
                <button
                  type="button"
                  className="fgo-tool-btn fgo-tool-btn-primary"
                  onClick={() => {
                    onChanged('');
                    selectWaveTurn(0, 0, null);
                    setResetting(false);
                  }}
                >
                  {t('skill.reset')}
                </button>
              </div>
            </section>
          </div>
        )}
      </div>
    </ModalPortal>
      <BranchRouterModal
        open={routerModal.open}
        onClose={() => setRouterModal((prev) => ({ ...prev, open: false }))}
        initialBranch={routerModal.initialBranch}
        formation={formation}
        slotMeta={slotMeta}
        entries={entries}
        region={region}
        maxWaves={effectiveMaxWaves}
        questWaveCount={snapshot.questWaveCount}
        zIndexClass="z-[1320]"
        onConfirm={(nextBranch) => {
          const targetSegments = routerModal.segments;
          const editIdx = routerModal.branchIndex;
          const insertIdx = routerModal.insertCursor;
          if (editIdx !== null) {
            mutateCurrentConditionalTurn((turnBlock) =>
              updateBranchRouterAtTreePath(turnBlock, targetSegments, editIdx, {
                branches: nextBranch.branches,
                routes: nextBranch.routes,
                defaultBranchId: nextBranch.defaultBranchId ?? null,
                onUnknown: nextBranch.onUnknown,
              }),
            );
          } else {
            mutateCurrentConditionalTurn((turnBlock, isNew) => {
              const idx = isNew ? turnBlock.actions.length : insertIdx;
              return insertInstructionAtTreePath(turnBlock, targetSegments, idx, nextBranch);
            });
            const firstBranch = nextBranch.branches[0];
            if (firstBranch) {
              setTreeSegments([
                ...targetSegments,
                { kind: 'branch', branchInstId: nextBranch.id, branchId: firstBranch.id },
              ]);
              setTreeCursor(firstBranch.actions.length);
            }
          }
          setRouterModal((prev) => ({ ...prev, open: false }));
        }}
        onDeleteFork={
          routerModal.branchIndex !== null
            ? () => {
                const targetSegments = routerModal.segments;
                const removeIdx = routerModal.branchIndex!;
                mutateCurrentConditionalTurn((turnBlock) =>
                  removeInstructionAtTreePath(turnBlock, targetSegments, removeIdx),
                );
                setTreeSegments(targetSegments);
                setTreeCursor(removeIdx);
                setRouterModal((prev) => ({ ...prev, open: false }));
              }
            : undefined
        }
      />
      {convergeModal && currentTurnCond && (
        <BranchConvergeModal
          open
          onClose={() => setConvergeModal(null)}
          turn={currentTurnCond.turn}
          editingMergeId={convergeModal.editingMergeId}
          maxWaves={effectiveMaxWaves}
          questWaveCount={snapshot.questWaveCount}
          zIndexClass="z-[1320]"
          onConfirm={(nextTurn, mergeId) => {
            mutateCurrentConditionalTurn(() => nextTurn);
            const targetMerge = nextTurn.merges?.find((m) => m.id === mergeId);
            setTreeSegments([{ kind: 'merge', mergeId }]);
            setTreeCursor(targetMerge?.actions.length ?? 0);
            setConvergeModal(null);
          }}
          onRemoveMerge={(nextTurn) => {
            mutateCurrentConditionalTurn(() => nextTurn);
            setTreeSegments([]);
            setTreeCursor(nextTurn.actions.length);
            setConvergeModal(null);
          }}
        />
      )}
      <CardPickProgramModal
        open={cardPickModalOpen}
        onClose={() => setCardPickModalOpen(false)}
        initialProgram={attackPickProgram}
        formation={formation}
        slotMeta={slotMeta}
        entries={entries}
        region={region}
        maxWaves={effectiveMaxWaves}
        zIndexClass="z-[1330]"
        onConfirm={(nextProgram: PickCardsInstruction) => {
          setAttackPickProgram(structuredClone(nextProgram));
          setAttackAdvancedOpen(true);
          setCardPickModalOpen(false);
        }}
      />
    </>
  );
}
