import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowLeft,
  Crown,
  GripVertical,
  Redo2,
  Swords,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import {
  isTopMostModal,
  ModalBody,
  ModalDialog,
  ModalFooter,
  ModalHeader,
  ModalPortal,
  useModalFocusTrap,
} from '@/components/ui/Modal';
import type { FgaConfig } from './battleLibrary';
import { FormationCustomPassives } from './FormationCustomPassives';
import { FormationAllowedSkills } from './FormationAllowedSkills';
import { FormationExtraPassives } from './FormationExtraPassives';
import { FormationClassBoards } from './FormationClassBoards';
import { FormationSupportFilter } from './FormationSupportFilter';
import { FormationChoicePills, FormationSliderControl } from './FormationTouchControls';
import { FormationTurnWorkspace } from './FormationTurnWorkspace';
import { FormationWorkspaceCheck } from './FormationWorkspaceCheck';
import { CatalogPicker } from './CatalogPicker';
import { SkillEditor } from './SkillEditor';
import { FgoAssetImage } from './FgoAssetImage';
import { queryChaldeaCatalog, type CatalogEntry, type CatalogKind } from './chaldeaCatalog';
import { chaldeaConfigKey, readChaldeaConfig, type ChaldeaRegion } from './chaldeaConfig';
import {
  emptyFormation,
  chooseFormationServantWithDefaults,
  chooseFormationCeWithDefaults,
  chooseExtraEquipWithDefaults,
  swapFormationSlots,
  servantStatRanges,
  type Formation,
} from './formation';
import { swapSlotMeta } from './actionRoster';
import { calculatePartyCost } from './partyCost';
import {
  buildWorkspaceCheckReport,
  swapPartyCraftEssences,
  swapPartyMembers,
  type WorkspaceCheckJump,
  type WorkspaceTab,
} from './partyWorkspace';
import {
  addSupportCeCandidate,
  defaultSlotMeta,
  emptyExtendedSupportCriteria,
  emptyPartyEditorConfig,
  partyEditorConfigKey,
  readPartyEditorConfig,
  setSupportCriteriaServant,
  type PartyEditorConfig,
} from './partyEditorConfig';
import {
  analyzeMysticCodeClear,
  applyFormSwitch,
  applyMysticCodeClear,
  applyRegionDefaultVersionsToSlot,
  buildFormDescriptorsFromCatalog,
  defaultNpFromCatalogEntry,
  defaultSkillsFromCatalogEntry,
  formatVersionChoiceLabel,
  previewFormSwitch,
  resolveDisplayedFormVersions,
} from './formationForms';
import { readConditionalBattlePlan, type ConditionalBattlePlan } from './conditionalBattle';
import { LaplaceVerticalEditor } from './laplace/LaplaceVerticalEditor';
import {
  useBattleSessionStore,
  type CounterexampleHighlight,
} from './laplace/useBattleSessionStore';
import { actionCommand, parseCommand, planCommand, type SkillPlan } from './skillPlan';
import { setWebViewReclaimBlockToken } from '@/utils/memoryTrim';
import './formationEditor.css';

interface EditorSnapshot {
  formation: Formation;
  partyEditor: PartyEditorConfig;
  skillCommand: string;
}

export type FormationMemberTab = 'servant' | 'equipment' | 'cardsAndBoards' | 'supportFilter' | 'other';
type MemberTab = FormationMemberTab;

const MEMBER_TABS: readonly MemberTab[] = [
  'servant',
  'equipment',
  'cardsAndBoards',
  'supportFilter',
  'other',
];

export function shouldShowFormAndVersions(
  slot: Formation['slots'][number],
  availableFormsCount: number,
  baseEntry: CatalogEntry | undefined,
  activeVersionEntry: CatalogEntry | undefined,
): boolean {
  if (slot.svtId === null) return false;
  const hasMultipleForms =
    availableFormsCount > 1 ||
    Boolean(baseEntry?.transformId) ||
    Boolean(slot.transformId && slot.transformId > 0);
  if (hasMultipleForms) return true;

  const hasMultipleSkillChoices = ([1, 2, 3] as const).some(
    (skillSlot) =>
      (activeVersionEntry?.skillChoices ?? []).filter((c) => c.slot === skillSlot).length > 1,
  );
  if (hasMultipleSkillChoices) return true;
  if ((activeVersionEntry?.npChoices ?? []).length > 1) return true;

  const defaultSkills = defaultSkillsFromCatalogEntry(activeVersionEntry);
  const defaultNp = defaultNpFromCatalogEntry(activeVersionEntry);
  const hasNonDefaultSkill = ([0, 1, 2] as const).some((idx) => {
    const currentId = slot.skillIds?.[idx] ?? null;
    return currentId !== null && currentId !== defaultSkills[idx];
  });
  const hasNonDefaultNp =
    slot.tdId !== null && slot.tdId !== undefined && slot.tdId !== defaultNp;
  return hasNonDefaultSkill || hasNonDefaultNp;
}

function normalizeMemberTab(tab?: string): MemberTab {
  if (tab === 'equipment') return 'equipment';
  if (tab === 'cards' || tab === 'cardsAndBoards') return 'cardsAndBoards';
  if (tab === 'supportFilter') return 'supportFilter';
  if (tab === 'advanced' || tab === 'other') return 'other';
  return 'servant';
}

export function FormationEditor({
  initial,
  initialPartyEditor,
  legacyConfig,
  region,
  initialOpenMember = null,
  onSave,
  onClose,
}: {
  initial: Formation | null;
  initialPartyEditor?: PartyEditorConfig | null;
  legacyConfig?: FgaConfig;
  region: ChaldeaRegion;
  initialOpenMember?: { slotIndex?: number; tab?: MemberTab } | null;
  onSave(
    value: Formation | null,
    dataVersion?: number,
    partyEditor?: PartyEditorConfig | null,
    nextSkillCommand?: string,
  ): void;
  onClose(): void;
}) {
  const { t } = useTranslation('fgaa');
  const root = useRef<HTMLDivElement>(null);
  const pendingAutoBoardsRef = useRef<Map<number, number>>(new Map());
  const pendingAutoVersionsRef = useRef<Map<number, number>>(new Map());
  const loadedRegionRef = useRef<ChaldeaRegion>(region);

  const [history, setHistory] = useState<EditorSnapshot[]>(() => {
    const formation = structuredClone(initial ?? emptyFormation());
    const partyEditor = structuredClone(
      initialPartyEditor ?? emptyPartyEditorConfig(formation.supportSlot),
    );
    const skillCommand = String(legacyConfig?.autoskill_cmd ?? '');
    return [{ formation, partyEditor, skillCommand }];
  });
  const [cursor, setCursor] = useState(0);
  const hasLocalUnsavedEdits = cursor > 0;
  useEffect(() => {
    setWebViewReclaimBlockToken('formation-editor', hasLocalUnsavedEdits, 'formation_editor_dirty');
    return () => setWebViewReclaimBlockToken('formation-editor', false);
  }, [hasLocalUnsavedEdits]);
  const [active, setActive] = useState(() => {
    const requested = initialOpenMember?.slotIndex;
    if (typeof requested === 'number' && requested >= 0 && requested < 6) return requested;
    return initialOpenMember ? (initial?.supportSlot ?? 2) : 0;
  });
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>('party');
  const [pointerDrag, setPointerDrag] = useState<{
    kind: 'member' | 'ce';
    from: number;
    over: number | null;
    x: number;
    y: number;
    label: string;
  } | null>(null);
  const dragSessionRef = useRef<{
    kind: 'member' | 'ce';
    from: number;
    pointerId: number;
    startX: number;
    startY: number;
    active: boolean;
    over: number | null;
    label: string;
  } | null>(null);
  const suppressClickRef = useRef(false);
  const [dragError, setDragError] = useState<string | null>(null);
  const [memberOpen, setMemberOpen] = useState(() => Boolean(initialOpenMember));
  const [memberTab, setMemberTab] = useState<MemberTab>(() =>
    initialOpenMember?.tab ? normalizeMemberTab(initialOpenMember.tab) : 'servant',
  );
  const [battleStageOpen, setBattleStageOpen] = useState(false);
  const [counterexampleReplayOpen, setCounterexampleReplayOpen] = useState(false);
  const [formSwitchTargetId, setFormSwitchTargetId] = useState<number | null>(null);
  const [mcClearOpen, setMcClearOpen] = useState(false);
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);

  const closePage = () => {
    if (counterexampleReplayOpen) { setCounterexampleReplayOpen(false); return; }
    if (battleStageOpen) { setBattleStageOpen(false); return; }
    if (clearConfirmOpen) { setClearConfirmOpen(false); return; }
    if (formSwitchTargetId !== null) { setFormSwitchTargetId(null); return; }
    if (mcClearOpen) { setMcClearOpen(false); return; }
    if (memberOpen) { setMemberOpen(false); return; }
    onClose();
  };
  const { modalId } = useModalFocusTrap({ containerRef: root, onEscape: closePage, zIndex: 1200 });

  const openMember = (index: number, tab = 'servant') => {
    setWorkspaceTab('party');
    setActive(index);
    setMemberTab(normalizeMemberTab(tab));
    setMemberOpen(true);
  };

  const [picker, setPicker] = useState<'servant' | 'craftEssence' | 'mysticCode' | 'commandCode' | null>(null);
  const [supportPicker, setSupportPicker] = useState<'servant' | 'normalCe' | 'extraCe' | null>(null);
  const [equipTarget, setEquipTarget] = useState<'normal' | 'bondEquip' | 'rewardEquip'>('normal');
  const [codeCard, setCodeCard] = useState(0);
  const [version, setVersion] = useState<number>();
  const [entries, setEntries] = useState<Record<string, CatalogEntry>>({});
  const snapshot = history[cursor];
  const draft = snapshot.formation;
  const partyEditor = snapshot.partyEditor;
  const slot = draft.slots[active];

  const supportCriteriaServantIds = [
    partyEditor.formationSupportCriteria?.servantId,
    partyEditor.customSupportCriteria?.servantId,
  ].filter((id): id is number => typeof id === 'number');
  const supportCriteriaCeIds = [
    ...(partyEditor.formationSupportCriteria?.normalCeCandidates ?? []),
    ...(partyEditor.formationSupportCriteria?.extraCeCandidates ?? []),
    ...(partyEditor.customSupportCriteria?.normalCeCandidates ?? []),
    ...(partyEditor.customSupportCriteria?.extraCeCandidates ?? []),
  ].map((c) => c.ceId);
  const signature = JSON.stringify([
    draft.slots.map(s => s.svtId),
    draft.slots.map(s => s.ceId),
    draft.mysticCode.id,
    draft.slots.map(s => s.commandCodeIds),
    draft.slots.map(s => s.transformId),
    draft.slots.map(s => [s.bondEquip?.id, s.rewardEquip?.id]),
    supportCriteriaServantIds,
    supportCriteriaCeIds,
  ]);
  useEffect(() => {
    const controller = new AbortController();
    if (loadedRegionRef.current !== region) {
      loadedRegionRef.current = region;
      setEntries({});
    }
    const ids: [CatalogKind, number[]][] = [
      ['servant', [...draft.slots.flatMap(s => [s.svtId, s.transformId].flatMap(id => id ? [id] : [])), ...supportCriteriaServantIds]],
      ['craftEssence', [...draft.slots.flatMap(s => [s.ceId, s.bondEquip?.id, s.rewardEquip?.id].flatMap(id => id ? [id] : [])), ...supportCriteriaCeIds]],
      ['mysticCode', draft.mysticCode.id ? [draft.mysticCode.id] : []],
      ['commandCode', draft.slots.flatMap(s => (s.commandCodeIds ?? []).flatMap(id => id ? [id] : []))],
    ];
    for (const [kind, values] of ids) if (values.length) {
      void queryChaldeaCatalog({ kind, region, ids: [...new Set(values)], limit: 100 }, controller.signal)
        .then(result => { if (!controller.signal.aborted) setEntries(previous => ({ ...previous,
          ...Object.fromEntries(result.entries.map(e => [`${kind}:${e.id}`, e])) })); })
        .catch(() => { /* IDs remain visible even while the data module is unavailable. */ });
    }
    return () => controller.abort();
    // The identity signature intentionally excludes growth edits.
  }, [signature, region]);

  // Auto-fill ordinary class score board to max once a newly selected servant's catalog metadata loads.
  useEffect(() => {
    if (pendingAutoBoardsRef.current.size === 0 && pendingAutoVersionsRef.current.size === 0) return;
    const readyBoardUpdates: { slotIdx: number; svtId: number; squares: number[] }[] = [];
    for (const [slotIdx, expectedSvtId] of [...pendingAutoBoardsRef.current.entries()]) {
      const entry = entries[`servant:${expectedSvtId}`];
      if (!entry || entry.classBoards === undefined) continue;
      pendingAutoBoardsRef.current.delete(slotIdx);
      const ordinaryBoard = entry.classBoards.find((b) => !b.grand);
      if (ordinaryBoard && ordinaryBoard.squares.length > 0) {
        readyBoardUpdates.push({
          slotIdx,
          svtId: expectedSvtId,
          squares: [...new Set(ordinaryBoard.squares.map((sq) => sq.id))],
        });
      }
    }
    const readyVersionUpdates: { slotIdx: number; svtId: number; entry: CatalogEntry }[] = [];
    for (const [slotIdx, expectedSvtId] of [...pendingAutoVersionsRef.current.entries()]) {
      const entry = entries[`servant:${expectedSvtId}`];
      if (!entry || (entry.skillChoices === undefined && entry.npChoices === undefined)) continue;
      pendingAutoVersionsRef.current.delete(slotIdx);
      if ((entry.skillChoices && entry.skillChoices.length > 0) || (entry.npChoices && entry.npChoices.length > 0)) {
        readyVersionUpdates.push({ slotIdx, svtId: expectedSvtId, entry });
      }
    }
    if (readyBoardUpdates.length === 0 && readyVersionUpdates.length === 0) return;
    setHistory((prev) => {
      const currentSnap = prev[cursor];
      if (!currentSnap) return prev;
      let changed = false;
      const nextSnap = structuredClone(currentSnap);
      for (const upd of readyBoardUpdates) {
        const target = nextSnap.formation.slots[upd.slotIdx];
        if (target && target.svtId === upd.svtId && (target.classBoardSquares?.length ?? 0) === 0) {
          target.classBoardSquares = upd.squares;
          changed = true;
        }
      }
      for (const upd of readyVersionUpdates) {
        const target = nextSnap.formation.slots[upd.slotIdx];
        if (target && target.svtId === upd.svtId && !target.transformId) {
          const applied = applyRegionDefaultVersionsToSlot(target, upd.entry, { onlyUnconfirmed: true });
          if (applied.changed) {
            nextSnap.formation.slots[upd.slotIdx] = applied.slot;
            changed = true;
          }
        }
      }
      if (!changed) return prev;
      const copy = [...prev];
      copy[cursor] = nextSnap;
      return copy;
    });
  }, [entries, cursor]);

  // Fetch transformed form metadata whenever a base servant entry exposes a transformId not yet loaded.
  const missingTransformIds = [...new Set(
    draft.slots
      .map((s) => (s.svtId ? entries[`servant:${s.svtId}`]?.transformId : undefined))
      .filter((tid): tid is number => typeof tid === 'number' && tid > 0 && !entries[`servant:${tid}`]),
  )];
  const missingTransformSig = missingTransformIds.join(',');
  useEffect(() => {
    if (!missingTransformSig) return;
    const controller = new AbortController();
    const ids = missingTransformSig.split(',').map(Number);
    void queryChaldeaCatalog({ kind: 'servant', region, ids, limit: 100 }, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) {
          setEntries((previous) => ({
            ...previous,
            ...Object.fromEntries(result.entries.map((e) => [`servant:${e.id}`, e])),
          }));
        }
      })
      .catch(() => { /* Offline/unavailable fallback keeps IDs visible. */ });
    return () => controller.abort();
  }, [missingTransformSig, region]);

  const commit = (change: (value: EditorSnapshot) => void) => {
    const next = structuredClone(snapshot);
    change(next);
    setHistory([...history.slice(0, cursor + 1), next]);
    setCursor(cursor + 1);
  };
  const edit = (change: (value: Formation) => void) => commit((s) => change(s.formation));
  const editParty = (change: (value: PartyEditorConfig) => void) => commit((s) => change(s.partyEditor));
  const name = (kind: CatalogKind, id: number | null) =>
    id === null
      ? t('formation.empty')
      : entries[`${kind}:${id}`]?.name ??
        t('formation.unresolvedEntry', { kind: t(`catalog.kinds.${kind}`) });

  const slotMetas = partyEditor.slots ?? defaultSlotMeta(draft.supportSlot);
  const effectiveLegacyConfig: FgaConfig = {
    ...(legacyConfig ?? {}),
    autoskill_cmd: snapshot.skillCommand,
  };
  const costSummary = calculatePartyCost(
    draft,
    entries,
    partyEditor.costLimit ?? null,
    slotMetas.map((m) => m.memberType),
  );
  const checkReport = buildWorkspaceCheckReport({
    formation: draft,
    partyEditor,
    legacyConfig: effectiveLegacyConfig,
    catalog: entries,
  });

  const parsedChaldeaForWorkspace = readChaldeaConfig(effectiveLegacyConfig);
  const resolvedQuestRef =
    parsedChaldeaForWorkspace.kind === 'ready' &&
    parsedChaldeaForWorkspace.value.quest?.id &&
    parsedChaldeaForWorkspace.value.quest?.phase
      ? {
          questId: parsedChaldeaForWorkspace.value.quest.id,
          phase: parsedChaldeaForWorkspace.value.quest.phase,
          enemyHash: parsedChaldeaForWorkspace.value.quest.enemyHash ?? null,
        }
      : null;
  const workspacePlanId = String(
    legacyConfig?.id ?? legacyConfig?.autoskill_name ?? 'formation-draft',
  );
  const chaldeaDataVersion =
    version ??
    (parsedChaldeaForWorkspace.kind === 'ready'
      ? parsedChaldeaForWorkspace.value.dataVersion
      : undefined) ??
    0;
  const nestedBattleConfiguration: FgaConfig = {
    ...effectiveLegacyConfig,
    [partyEditorConfigKey]: partyEditor,
    [chaldeaConfigKey]: {
      ...(typeof effectiveLegacyConfig[chaldeaConfigKey] === 'object' &&
      effectiveLegacyConfig[chaldeaConfigKey]
        ? (effectiveLegacyConfig[chaldeaConfigKey] as Record<string, unknown>)
        : {}),
      version: 1,
      region,
      formation: draft,
    },
  };
  const handleNestedConfigUpdate = (changes: FgaConfig) => {
    const nextCmd =
      typeof changes.autoskill_cmd === 'string' ? changes.autoskill_cmd : undefined;
    const parsedParty =
      partyEditorConfigKey in changes
        ? readPartyEditorConfig({ [partyEditorConfigKey]: changes[partyEditorConfigKey] })
        : null;
    const parsedChaldea =
      chaldeaConfigKey in changes
        ? readChaldeaConfig({ [chaldeaConfigKey]: changes[chaldeaConfigKey] })
        : null;
    const hasParty = parsedParty?.kind === 'ready';
    const hasFormation =
      parsedChaldea?.kind === 'ready' && Boolean(parsedChaldea.value.formation);
    if (nextCmd === undefined && !hasParty && !hasFormation) return;
    commit((s) => {
      if (nextCmd !== undefined) {
        s.skillCommand = nextCmd;
      }
      if (parsedParty?.kind === 'ready') {
        s.partyEditor = parsedParty.value;
      }
      if (parsedChaldea?.kind === 'ready' && parsedChaldea.value.formation) {
        s.formation = parsedChaldea.value.formation;
      }
    });
  };
  const handleReplayCounterexample = (highlight: CounterexampleHighlight) => {
    const fallbackQuest = resolvedQuestRef ?? { questId: 93000001, phase: 1 };
    void useBattleSessionStore.getState().replayCounterexample({
      highlight,
      configuration: nestedBattleConfiguration,
      region,
      formation: draft,
      questRef: fallbackQuest,
      skillCommand: snapshot.skillCommand,
    });
    setCounterexampleReplayOpen(true);
  };
  const handleApplyConditionalBattle = (nextPlan: ConditionalBattlePlan) => {
    commit((s) => {
      s.partyEditor.conditionalBattle = structuredClone(nextPlan);
    });
  };

  // Offline multi-form preview & explicit-import version resolution (read-only on open).
  const availableForms = buildFormDescriptorsFromCatalog(slot, entries, {
    baseLabel: t('formation.baseForm'),
    transformedLabel: t('formation.transformedForm'),
  });
  const displayedFormVersions = resolveDisplayedFormVersions(slot, availableForms[0] ?? null);
  const currentFormDescriptor =
    availableForms.find((f) => f.formId === (slot.transformId ?? 0)) ?? availableForms[0] ?? null;
  const targetFormDescriptor =
    formSwitchTargetId !== null
      ? (availableForms.find((f) => f.formId === formSwitchTargetId) ?? null)
      : null;
  const formSwitchPreview =
    targetFormDescriptor !== null
      ? previewFormSwitch(slot, currentFormDescriptor, targetFormDescriptor)
      : null;

  const parseDraftSkillPlan = (): SkillPlan => {
    try {
      return parseCommand(snapshot.skillCommand);
    } catch {
      return [[]];
    }
  };
  const readyConditionalPlan = (() => {
    const state = readConditionalBattlePlan(partyEditor.conditionalBattle);
    return state.kind === 'ready' ? state.value : null;
  })();
  const mcClearImpact = mcClearOpen
    ? analyzeMysticCodeClear({
        formation: draft,
        plan: parseDraftSkillPlan(),
        conditionalBattle: readyConditionalPlan,
        slotMeta: slotMetas,
      })
    : null;
  const handleConfirmMcClear = () => {
    const plan = parseDraftSkillPlan();
    const result = applyMysticCodeClear({
      formation: draft,
      plan,
      conditionalBattle: readyConditionalPlan,
      slotMeta: slotMetas,
    });
    const nextSkillCmd = snapshot.skillCommand ? planCommand(result.after.plan) : snapshot.skillCommand;
    commit((s) => {
      s.formation = result.after.formation;
      s.partyEditor.conditionalBattle = result.after.conditionalBattle;
      s.skillCommand = nextSkillCmd;
    });
    setMcClearOpen(false);
  };

  const performSlotSwap = (kind: 'member' | 'ce', from: number, to: number) => {
    if (from === to) return;
    const result =
      kind === 'member'
        ? swapPartyMembers(draft, partyEditor, from, to)
        : swapPartyCraftEssences(draft, partyEditor, from, to);
    if (!result.ok) {
      setDragError(result.reason);
      return;
    }
    setDragError(null);
    commit((s) => {
      s.formation = result.formation;
      s.partyEditor = result.partyEditor;
    });
  };

  const resolveSlotUnderPoint = (clientX: number, clientY: number): number | null => {
    const el = document.elementFromPoint(clientX, clientY);
    const card = el?.closest<HTMLElement>('[data-slot-index]');
    if (!card) return null;
    const idx = Number(card.dataset.slotIndex);
    return Number.isInteger(idx) && idx >= 0 && idx < 6 ? idx : null;
  };

  const startSlotPointerDown = (
    event: React.PointerEvent<HTMLButtonElement>,
    kind: 'member' | 'ce',
    index: number,
    label: string,
  ) => {
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    setDragError(null);
    dragSessionRef.current = {
      kind,
      from: index,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      active: false,
      over: null,
      label,
    };
  };

  const handleSlotPointerMove = (event: React.PointerEvent<HTMLButtonElement>) => {
    const sess = dragSessionRef.current;
    if (!sess || sess.pointerId !== event.pointerId) return;
    const dx = event.clientX - sess.startX;
    const dy = event.clientY - sess.startY;
    if (!sess.active) {
      if (Math.hypot(dx, dy) < 8) return;
      sess.active = true;
      suppressClickRef.current = true;
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic pointer events in tests may not support capture.
      }
    }
    const over = resolveSlotUnderPoint(event.clientX, event.clientY);
    sess.over = over;
    setPointerDrag({
      kind: sess.kind,
      from: sess.from,
      over,
      x: event.clientX,
      y: event.clientY,
      label: sess.label,
    });
  };

  const finishSlotPointer = (event: React.PointerEvent<HTMLButtonElement>, cancelled: boolean) => {
    const sess = dragSessionRef.current;
    if (!sess || sess.pointerId !== event.pointerId) return;
    dragSessionRef.current = null;
    if (sess.active) {
      try {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      } catch {
        // Ignore release errors on detached elements.
      }
      const target = cancelled ? null : resolveSlotUnderPoint(event.clientX, event.clientY) ?? sess.over;
      setPointerDrag(null);
      if (target !== null && target !== sess.from) {
        performSlotSwap(sess.kind, sess.from, target);
      }
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
    }
  };

  const handleOverviewCardTap = (kind: 'member' | 'ce', index: number) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    openMember(index, kind === 'ce' ? 'equipment' : 'servant');
  };

  const handleCheckJump = (jump: WorkspaceCheckJump) => {
    setWorkspaceTab(jump.tab);
    if (jump.slotIndex !== undefined) {
      openMember(jump.slotIndex, jump.memberTab ?? 'servant');
    } else {
      setMemberOpen(false);
    }
  };

  const activeSvtId = slot.transformId || slot.svtId;
  const activeSvtEntry = activeSvtId ? entries[`servant:${activeSvtId}`] : undefined;
  const baseSvtEntry = slot.svtId ? entries[`servant:${slot.svtId}`] : undefined;
  const showFormAndVersionsSection = shouldShowFormAndVersions(
    slot,
    availableForms.length,
    baseSvtEntry,
    activeSvtEntry,
  );
  const resolveSkillChoiceName = (
    skillId: number | null,
    slotIndex: 0 | 1 | 2,
    entry?: CatalogEntry,
  ): string => {
    if (skillId === null) return '—';
    const allEntries = [
      entry,
      activeSvtEntry,
      baseSvtEntry,
      targetFormDescriptor?.formId ? entries[`servant:${targetFormDescriptor.formId}`] : undefined,
    ];
    for (const candidate of allEntries) {
      const match = candidate?.skillChoices?.find(
        (c) => c.id === skillId && c.slot === slotIndex + 1,
      );
      if (match) return match.name;
    }
    return t('formation.unresolvedVersion');
  };
  const resolveNpChoiceName = (npId: number | null, entry?: CatalogEntry): string => {
    if (npId === null) return '—';
    const allEntries = [
      entry,
      activeSvtEntry,
      baseSvtEntry,
      targetFormDescriptor?.formId ? entries[`servant:${targetFormDescriptor.formId}`] : undefined,
    ];
    for (const candidate of allEntries) {
      const match = candidate?.npChoices?.find((c) => c.id === npId);
      if (match) return match.name;
    }
    return t('formation.unresolvedVersion');
  };
  const activeCeEntry = slot.ceId ? entries[`craftEssence:${slot.ceId}`] : undefined;
  const activeBondCeEntry = slot.bondEquip?.id ? entries[`craftEssence:${slot.bondEquip.id}`] : undefined;
  const activeRewardCeEntry = slot.rewardEquip?.id ? entries[`craftEssence:${slot.rewardEquip.id}`] : undefined;
  const activeIsSupport = draft.supportSlot === active;
  const activeIsStoryNpc = activeIsSupport && slotMetas[active]?.memberType === 'story_npc';
  const showGrandExtraSlotsInAnchor = Boolean(
    slot.grandSvt || slot.bondEquip?.id || slot.rewardEquip?.id,
  );
  const activeSkillSummary = slot.skillLvs.map((v) => (v == null ? '-' : String(v))).join('/');

  const openCePicker = (target: 'normal' | 'bondEquip' | 'rewardEquip') => {
    setEquipTarget(target);
    setMemberTab('equipment');
    setPicker('craftEssence');
  };

  return (
    <>
    <ModalPortal>
      <div
        ref={root}
        className="fgaa-formation"
        data-member-open={memberOpen}
        data-native-insets={'__FGAA_ANDROID__' in window ? 'true' : undefined}
        role="dialog"
        aria-modal="true"
        aria-label={t('formation.title')}
        onContextMenu={event => {
          if (event.defaultPrevented || !isTopMostModal(modalId)) return;
          if (!picker && !supportPicker && !clearConfirmOpen && formSwitchTargetId === null && !mcClearOpen && !battleStageOpen && !counterexampleReplayOpen) {
            event.preventDefault();
            closePage();
          }
        }}
      >
        <header className="fgaa-formation-header">
          <button
            type="button"
            className="formation-ghost-btn formation-back-btn"
            aria-label={t(memberOpen ? 'formation.backToTeam' : 'formation.cancel')}
            onClick={closePage}
          >
            <ArrowLeft size={16} />
            <span>{t(memberOpen ? 'formation.backToTeam' : 'formation.cancel')}</span>
          </button>

          <h1 className="formation-header-title">
            {memberOpen
              ? `${t('formation.position', { number: active + 1 })} · ${name('servant', slot.svtId)}`
              : t('formation.title')}
          </h1>

          {!memberOpen && (
            <nav className="formation-workspace-tabs" aria-label={t('formation.title')}>
              {(['party', 'turns', 'check'] as const).map((tab) => (
                <button
                  type="button"
                  key={tab}
                  aria-current={workspaceTab === tab ? 'page' : undefined}
                  onClick={() => {
                    setWorkspaceTab(tab);
                  }}
                >
                  {t(`formation.workspace.tabs.${tab}`)}
                  {tab === 'check' && checkReport.blocking.length > 0 && ` (${checkReport.blocking.length})`}
                </button>
              ))}
            </nav>
          )}

          <div className="formation-header-actions">
            <button
              type="button"
              className="formation-icon-btn"
              aria-label={t('formation.undo')}
              title={t('formation.undo')}
              disabled={cursor === 0}
              onClick={() => setCursor(cursor - 1)}
            >
              <Undo2 size={16} />
            </button>
            <button
              type="button"
              className="formation-icon-btn"
              aria-label={t('formation.redo')}
              title={t('formation.redo')}
              disabled={cursor === history.length - 1}
              onClick={() => setCursor(cursor + 1)}
            >
              <Redo2 size={16} />
            </button>
            {!memberOpen && (
              <button
                type="button"
                className="formation-icon-btn"
                data-testid="formation-clear-party-btn"
                aria-label={t('formation.remove')}
                title={t('formation.remove')}
                onClick={() => setClearConfirmOpen(true)}
              >
                <Trash2 size={15} />
              </button>
            )}
            <button
              type="button"
              className="confirm"
              onClick={() => onSave(draft, version, partyEditor, snapshot.skillCommand)}
            >
              {t('formation.save')}
            </button>
          </div>
        </header>

        {/* OVERVIEW / TURNS / CHECK WORKSPACE */}
        {!memberOpen && (
          <div className="fgaa-formation-scroll" data-workspace-tab={workspaceTab}>
            <div className="fgaa-formation-container">
              {workspaceTab === 'party' && (
                <>
                  {dragError && (
                    <p role="alert" className="formation-warning">
                      {t(`formation.workspace.dragErrors.${dragError}`, { defaultValue: dragError })}
                    </p>
                  )}

                  <div className="formation-team">
                    {draft.slots.map((member, index) => {
                      const slotSvtId = member.transformId || member.svtId;
                      const svtEntry = slotSvtId ? entries[`servant:${slotSvtId}`] : undefined;
                      const ceEntry = member.ceId ? entries[`craftEssence:${member.ceId}`] : undefined;
                      const isSupport = draft.supportSlot === index;
                      const isStoryNpc = isSupport && slotMetas[index]?.memberType === 'story_npc';
                      const skillText = member.skillLvs.map((v) => (v == null ? '-' : String(v))).join('/');
                      const svtCost = isSupport ? 0 : svtEntry?.cost ?? null;
                      const ceCost = isSupport ? 0 : ceEntry?.cost ?? null;
                      const deckCards = svtEntry?.cards && svtEntry.cards.length > 0 ? svtEntry.cards : [];
                      const extraCeCount = (member.bondEquip?.id ? 1 : 0) + (member.rewardEquip?.id ? 1 : 0);
                      const isDraggingSource = pointerDrag?.from === index;
                      const isMemberDropTarget =
                        pointerDrag?.kind === 'member' &&
                        pointerDrag.over === index &&
                        pointerDrag.from !== index;
                      const isCeDropTarget =
                        pointerDrag?.kind === 'ce' &&
                        pointerDrag.over === index &&
                        pointerDrag.from !== index;
                      return (
                        <article
                          key={index}
                          className="fgo-party-card"
                          data-slot-index={index}
                          data-rank={index < 3 ? 'front' : 'back'}
                          data-active={active === index}
                          data-support={isSupport}
                          data-grand={Boolean(member.grandSvt)}
                          data-dragging={isDraggingSource || undefined}
                          data-drop-target={isMemberDropTarget || undefined}
                        >
                          <button
                            type="button"
                            className="formation-position"
                            onPointerDown={(e) =>
                              startSlotPointerDown(
                                e,
                                'member',
                                index,
                                `${t('formation.position', { number: index + 1 })} · ${name('servant', member.svtId)}`,
                              )
                            }
                            onPointerMove={handleSlotPointerMove}
                            onPointerUp={(e) => finishSlotPointer(e, false)}
                            onPointerCancel={(e) => finishSlotPointer(e, true)}
                            onClick={() => handleOverviewCardTap('member', index)}
                            aria-pressed={active === index}
                          >
                            <span className="fgo-party-pos-left">
                              <GripVertical size={12} className="formation-drag-handle" aria-hidden="true" />
                              <span>{t('formation.position', { number: index + 1 })}</span>
                            </span>
                            <span className="fgo-party-pos-badges">
                              {member.grandSvt && (
                                <b className="fgo-party-grand-tag" title={t('formation.grandSvt')}>
                                  <Crown size={10} />
                                  <span>{t('formation.grandShort')}</span>
                                </b>
                              )}
                              {isSupport && (
                                <b className="fgo-party-card-support-tag">
                                  {isStoryNpc ? t('formation.storyNpc') : t('formation.support')}
                                </b>
                              )}
                            </span>
                          </button>

                          <button
                            type="button"
                            className="formation-portrait"
                            data-filled={member.svtId !== null}
                            data-drag-kind="member"
                            onPointerDown={(e) =>
                              startSlotPointerDown(
                                e,
                                'member',
                                index,
                                `${t('formation.position', { number: index + 1 })} · ${name('servant', member.svtId)}`,
                              )
                            }
                            onPointerMove={handleSlotPointerMove}
                            onPointerUp={(e) => finishSlotPointer(e, false)}
                            onPointerCancel={(e) => finishSlotPointer(e, true)}
                            onClick={() => handleOverviewCardTap('member', index)}
                            aria-label={t('formation.chooseServant', { number: index + 1 })}
                          >
                            {svtEntry?.classIcon && (
                              <FgoAssetImage src={svtEntry.classIcon} className="fgo-party-class-badge" />
                            )}
                            {typeof svtEntry?.rarity === 'number' && svtEntry.rarity > 0 && (
                              <span className="fgo-party-stars" aria-hidden="true">
                                {'★'.repeat(Math.min(svtEntry.rarity, 5))}
                              </span>
                            )}
                            {member.svtId !== null ? (
                              <FgoAssetImage
                                src={svtEntry?.narrowFigure}
                                fallbackSrc={svtEntry?.icon}
                                className="fgo-party-portrait-img"
                                fallback={<span className="fgo-party-empty-plus" aria-hidden="true">＋</span>}
                              />
                            ) : (
                              <span className="fgo-party-empty-plus" aria-hidden="true">＋</span>
                            )}
                            <div className="fgo-party-portrait-overlay">
                              {member.svtId !== null && (
                                <div className="fgo-party-skills-np">
                                  <span>{skillText}</span>
                                  {member.tdLv !== null && <span>NP{member.tdLv}</span>}
                                </div>
                              )}
                              <small>{name('servant', member.svtId)}</small>
                            </div>
                          </button>

                          <button
                            type="button"
                            className="formation-equip"
                            data-filled={member.ceId !== null}
                            data-drag-kind="ce"
                            data-drop-target={isCeDropTarget || undefined}
                            onPointerDown={(e) =>
                              startSlotPointerDown(
                                e,
                                'ce',
                                index,
                                name('craftEssence', member.ceId),
                              )
                            }
                            onPointerMove={handleSlotPointerMove}
                            onPointerUp={(e) => finishSlotPointer(e, false)}
                            onPointerCancel={(e) => finishSlotPointer(e, true)}
                            onClick={() => handleOverviewCardTap('ce', index)}
                            aria-label={t('formation.chooseCe', { number: index + 1 })}
                          >
                            {member.ceLimitBreak && <span className="fgo-party-mlb-star">MLB</span>}
                            {(member.grandSvt || extraCeCount > 0) && (
                              <span className="fgo-party-extra-ce-pill">
                                +{extraCeCount}
                              </span>
                            )}
                            {member.ceId !== null && (
                              <FgoAssetImage
                                src={ceEntry?.equipFace}
                                fallbackSrc={ceEntry?.icon}
                                fallback={<span aria-hidden="true">＋</span>}
                              />
                            )}
                            <span className="fgo-party-equip-row">
                              <GripVertical size={10} className="formation-drag-handle" aria-hidden="true" />
                              <small>
                                {member.ceId !== null
                                  ? name('craftEssence', member.ceId)
                                  : `+ ${t('catalog.kinds.craftEssence')}`}
                              </small>
                            </span>
                          </button>

                          <div className="fgo-party-stat-strip">
                            <span>{member.lv !== null ? `Lv.${member.lv}` : 'Lv.—'}</span>
                            {deckCards.length > 0 && (
                              <span className="fgo-party-deck-pips" aria-hidden="true">
                                {deckCards.slice(0, 5).map((card, ci) => (
                                  <span key={ci} className="fgo-deck-pip" data-card={card} />
                                ))}
                              </span>
                            )}
                            <span>
                              {isSupport
                                ? 'COST 0'
                                : svtCost !== null || ceCost !== null
                                  ? `${svtCost ?? '?'}+${ceCost ?? 0}`
                                  : '—'}
                            </span>
                          </div>
                        </article>
                      );
                    })}
                  </div>

                  {/* Compact Single-Row Bottom Dock: Cost Total + Mystic Code & Level Slider + Support + Battle Stage CTA */}
                  <div className="formation-overview-dock">
                    <span
                      className="formation-cost-pill"
                      data-over={costSummary.overLimit || undefined}
                      aria-label={t('formation.cost.title')}
                    >
                      COST <b>{costSummary.knownTotal}</b>
                    </span>

                    <div className="formation-dock-mc">
                      {draft.mysticCode.id && (
                        <FgoAssetImage
                          src={entries[`mysticCode:${draft.mysticCode.id}`]?.masterFace}
                          fallbackSrc={entries[`mysticCode:${draft.mysticCode.id}`]?.icon}
                          className="fgo-master-bar-avatar"
                        />
                      )}
                      <button
                        type="button"
                        className="formation-dock-mc-btn"
                        onClick={() => setPicker('mysticCode')}
                      >
                        {t('formation.master')}：{name('mysticCode', draft.mysticCode.id)}
                      </button>
                      {draft.mysticCode.id !== null && (
                        <button
                          type="button"
                          className="formation-icon-btn formation-dock-clear-mc"
                          aria-label={t('formation.mysticCodeClear.button')}
                          title={t('formation.mysticCodeClear.button')}
                          onClick={() => setMcClearOpen(true)}
                        >
                          <X size={13} />
                        </button>
                      )}
                      <FormationSliderControl
                        label={t('formation.masterLevel')}
                        value={draft.mysticCode.level ?? null}
                        min={1}
                        max={10}
                        step={1}
                        inline
                        compact
                        valuePrefix="Lv."
                        onChange={(n) => edit(v => { v.mysticCode.level = n; })}
                      />
                    </div>

                    <div className="formation-dock-right">
                      <button
                        type="button"
                        className="formation-mini-link-btn"
                        onClick={() => openMember(draft.supportSlot, 'supportFilter')}
                      >
                        {t('formation.tabs.supportFilter')}
                      </button>
                      <button
                        type="button"
                        className="confirm formation-battle-cta"
                        onClick={() => setBattleStageOpen(true)}
                      >
                        <Swords size={14} />
                        <span>{t('skill.battleOpenInParty')}</span>
                      </button>
                    </div>
                  </div>
                </>
              )}

              {workspaceTab === 'turns' && (
                <FormationTurnWorkspace
                  formation={draft}
                  partyEditor={partyEditor}
                  skillCommand={snapshot.skillCommand}
                  entries={entries}
                  report={checkReport}
                  onOpenBattleStage={() => setBattleStageOpen(true)}
                />
              )}

              {workspaceTab === 'check' && (
                <FormationWorkspaceCheck
                  report={checkReport}
                  onJump={handleCheckJump}
                  formation={draft}
                  partyEditor={partyEditor}
                  skillCommand={snapshot.skillCommand}
                  region={region}
                  questRef={resolvedQuestRef}
                  planId={workspacePlanId}
                  chaldeaDataVersion={chaldeaDataVersion}
                  onReplayCounterexample={handleReplayCounterexample}
                  onApplyConditionalBattle={handleApplyConditionalBattle}
                />
              )}
            </div>
          </div>
        )}

        {/* 3-COLUMN MEMBER DETAIL WORKSPACE */}
        {memberOpen && (
          <section className="formation-member-layout" aria-label={t('formation.details')}>
            {/* COLUMN 1: Narrow 6-Slot Quick Switch Rail */}
            <aside className="formation-slot-rail" aria-label={t('formation.slotRail')}>
              {draft.slots.map((m, idx) => {
                const mSvtId = m.transformId || m.svtId;
                const mEntry = mSvtId ? entries[`servant:${mSvtId}`] : undefined;
                const isSup = draft.supportSlot === idx;
                return (
                  <button
                    key={idx}
                    type="button"
                    className="formation-slot-rail-btn"
                    data-rank={idx < 3 ? 'front' : 'back'}
                    data-active={active === idx}
                    data-support={isSup}
                    data-grand={Boolean(m.grandSvt)}
                    aria-pressed={active === idx}
                    aria-label={t('formation.position', { number: idx + 1 })}
                    title={`${t('formation.position', { number: idx + 1 })} · ${name('servant', m.svtId)}`}
                    onClick={() => setActive(idx)}
                  >
                    <span className="formation-rail-num">{idx + 1}</span>
                    {m.svtId !== null && mEntry?.icon ? (
                      <FgoAssetImage
                        src={mEntry.icon}
                        className="formation-rail-avatar"
                        fallback={<span className="formation-rail-empty">＋</span>}
                      />
                    ) : (
                      <span className="formation-rail-empty">
                        {m.svtId !== null ? `${idx + 1}` : '＋'}
                      </span>
                    )}
                    {isSup && (
                      <span className="formation-rail-badge" aria-hidden="true">S</span>
                    )}
                    {m.grandSvt && (
                      <span className="formation-rail-grand" aria-hidden="true">
                        <Crown size={9} />
                      </span>
                    )}
                  </button>
                );
              })}
            </aside>

            {/* COLUMN 2: Servant & Craft Essence(s) Anchor Pane */}
            <aside className="formation-anchor-pane">
              <div className="formation-anchor-scroll">
                {/* Servant Visual Selector Card */}
                <button
                  type="button"
                  className="formation-member-choice formation-anchor-servant"
                  data-filled={slot.svtId !== null}
                  aria-label={t('formation.chooseServant', { number: active + 1 })}
                  onClick={() => {
                    setMemberTab('servant');
                    setPicker('servant');
                  }}
                >
                  <div className="formation-anchor-portrait">
                    {activeSvtEntry?.classIcon && (
                      <FgoAssetImage src={activeSvtEntry.classIcon} className="fgo-party-class-badge" />
                    )}
                    {typeof activeSvtEntry?.rarity === 'number' && activeSvtEntry.rarity > 0 && (
                      <span className="fgo-party-stars" aria-hidden="true">
                        {'★'.repeat(Math.min(activeSvtEntry.rarity, 5))}
                      </span>
                    )}
                    {slot.svtId !== null ? (
                      <FgoAssetImage
                        src={activeSvtEntry?.narrowFigure}
                        fallbackSrc={activeSvtEntry?.icon}
                        className="fgo-party-portrait-img"
                        fallback={<span className="fgo-party-empty-plus" aria-hidden="true">＋</span>}
                      />
                    ) : (
                      <span className="fgo-party-empty-plus" aria-hidden="true">＋</span>
                    )}
                    <div className="formation-anchor-servant-overlay">
                      <span className="formation-anchor-servant-name">
                        {name('servant', slot.svtId)}
                      </span>
                      <span className="formation-anchor-servant-meta">
                        {slot.svtId !== null
                          ? `${slot.lv !== null ? `Lv.${slot.lv}` : 'Lv.—'} · ${activeSkillSummary}${slot.tdLv !== null ? ` · NP${slot.tdLv}` : ''}`
                          : t('formation.chooseServant', { number: active + 1 })}
                      </span>
                    </div>
                  </div>
                </button>

                {/* Craft Essence Stack (Normal CE + Grand 3-CE Support) */}
                <div className="formation-anchor-ce-stack">
                  <div className="formation-anchor-ce-head">
                    <span className="formation-anchor-label">{t('catalog.kinds.craftEssence')}</span>
                    <button
                      type="button"
                      className="formation-grand-chip"
                      aria-pressed={Boolean(slot.grandSvt)}
                      onClick={() => edit(v => { v.slots[active].grandSvt = !v.slots[active].grandSvt; })}
                    >
                      <Crown size={11} />
                      <span>{t('formation.grandThreeCeTag')}</span>
                    </button>
                  </div>

                  {/* Normal CE Card */}
                  <button
                    type="button"
                    className="formation-anchor-ce-card"
                    data-filled={slot.ceId !== null}
                    aria-label={t('formation.chooseCe', { number: active + 1 })}
                    onClick={() => openCePicker('normal')}
                  >
                    <div className="formation-anchor-ce-thumb">
                      {slot.ceId !== null ? (
                        <FgoAssetImage
                          src={activeCeEntry?.equipFace}
                          fallbackSrc={activeCeEntry?.icon}
                          fallback={<span aria-hidden="true">＋</span>}
                        />
                      ) : (
                        <span className="formation-anchor-ce-plus" aria-hidden="true">＋</span>
                      )}
                      {slot.ceLimitBreak && <span className="fgo-party-mlb-star">MLB</span>}
                    </div>
                    <div className="formation-anchor-ce-info">
                      <span className="formation-anchor-ce-name">
                        {slot.ceId !== null ? name('craftEssence', slot.ceId) : `+ ${t('catalog.kinds.craftEssence')}`}
                      </span>
                      <span className="formation-anchor-ce-sub">
                        {slot.ceLv !== null ? `Lv.${slot.ceLv}` : t('formation.unconfirmed')}
                      </span>
                    </div>
                  </button>

                  {/* Grand Extra CEs (Bond Equip + Reward Equip) */}
                  {showGrandExtraSlotsInAnchor && (
                    <div className="formation-anchor-extra-ces" data-grand-active={Boolean(slot.grandSvt)}>
                      {(['bondEquip', 'rewardEquip'] as const).map((target) => {
                        const eq = slot[target];
                        const eqEntry = target === 'bondEquip' ? activeBondCeEntry : activeRewardCeEntry;
                        return (
                          <button
                            key={target}
                            type="button"
                            className="formation-anchor-mini-ce"
                            data-filled={Boolean(eq?.id)}
                            onClick={() => openCePicker(target)}
                          >
                            <span className="formation-anchor-mini-ce-kind">
                              {t(`formation.${target}`)}
                            </span>
                            <div className="formation-anchor-mini-ce-body">
                              {eq?.id ? (
                                <FgoAssetImage
                                  src={eqEntry?.icon}
                                  fallbackSrc={eqEntry?.equipFace}
                                  className="formation-anchor-mini-ce-icon"
                                  fallback={<span aria-hidden="true">＋</span>}
                                />
                              ) : (
                                <span className="formation-anchor-mini-ce-plus" aria-hidden="true">＋</span>
                              )}
                              <div className="formation-anchor-mini-ce-text">
                                <span className="formation-anchor-mini-ce-name">
                                  {eq?.id ? name('craftEssence', eq.id) : t('formation.empty')}
                                </span>
                                <span className="formation-anchor-mini-ce-lv">
                                  {eq?.level != null ? `Lv.${eq.level}` : '—'}
                                  {eq?.limitBreak ? ' · MLB' : ''}
                                </span>
                              </div>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>

              {/* Slot Quick Actions Footer */}
              <div className="formation-anchor-actions">
                <button
                  type="button"
                  className="formation-anchor-support-btn"
                  disabled={activeIsSupport}
                  onClick={() => commit(s => {
                    const previousSupport = s.formation.supportSlot;
                    s.formation.supportSlot = active;
                    const metas = structuredClone(s.partyEditor.slots ?? defaultSlotMeta(previousSupport));
                    const previousType = metas[previousSupport]?.memberType === 'story_npc' ? 'story_npc' : 'player_support';
                    for (let i = 0; i < 6; i++) {
                      if (i === active) metas[i].memberType = previousType;
                      else metas[i].memberType = 'own';
                    }
                    s.partyEditor.slots = metas;
                  })}
                >
                  {activeIsSupport
                    ? (activeIsStoryNpc ? t('formation.storyNpc') : t('formation.support'))
                    : t('formation.makeSupport')}
                </button>
                <label className="formation-anchor-swap">
                  <span>{t('formation.swap')}</span>
                  <select
                    aria-label={t('formation.swap')}
                    value=""
                    onChange={e => {
                      if (e.target.value === '') return;
                      const target = Number(e.target.value);
                      commit(s => {
                        Object.assign(s.formation, swapFormationSlots(s.formation, active, target));
                        const metas = s.partyEditor.slots ?? defaultSlotMeta(draft.supportSlot);
                        s.partyEditor.slots = swapSlotMeta(metas, active, target);
                      });
                      setActive(target);
                    }}
                  >
                    <option value="">—</option>
                    {draft.slots.map((_, i) => i !== active && (
                      <option key={i} value={i}>{i + 1}</option>
                    ))}
                  </select>
                </label>
              </div>
            </aside>

            {/* COLUMN 3: Single Top-Tabbed Configuration Pane */}
            <div className="formation-config-pane">
              <nav className="formation-member-tabs" role="tablist" aria-label={t('formation.details')}>
                {MEMBER_TABS.map((tab) => (
                  <button
                    type="button"
                    key={tab}
                    role="tab"
                    aria-selected={memberTab === tab}
                    aria-current={memberTab === tab ? 'page' : undefined}
                    onClick={() => setMemberTab(tab)}
                  >
                    {t(`formation.tabs.${tab}`)}
                  </button>
                ))}
              </nav>

              <div className="formation-config-scroll">
                {/* TAB 1: Servant (Attributes + Skills & Append + Form & Upgrade Versions) */}
                {memberTab === 'servant' && (
                  <div className="formation-tab-stack">
                    <div className="formation-section-card">
                      <h3 className="formation-section-title">{t('formation.sections.basicStats')}</h3>
                      <div className="formation-stats formation-stats-2col">
                        <FormationSliderControl
                          label={t('formation.stats.lv')}
                          value={slot.lv}
                          min={servantStatRanges.lv[0]}
                          max={servantStatRanges.lv[1]}
                          step={1}
                          showStepper
                          onChange={(n) => edit(v => { v.slots[active].lv = n; })}
                        />
                        <FormationSliderControl
                          label={t('formation.stats.tdLv')}
                          value={slot.tdLv}
                          min={servantStatRanges.tdLv[0]}
                          max={servantStatRanges.tdLv[1]}
                          step={1}
                          onChange={(n) => edit(v => { v.slots[active].tdLv = n; })}
                        />
                        <FormationSliderControl
                          label={t('formation.stats.limitCount')}
                          value={slot.limitCount}
                          min={servantStatRanges.limitCount[0]}
                          max={servantStatRanges.limitCount[1]}
                          step={1}
                          onChange={(n) => edit(v => { v.slots[active].limitCount = n; })}
                        />
                        <FormationSliderControl
                          label={t('formation.stats.bondLv')}
                          value={slot.bondLv ?? null}
                          min={servantStatRanges.bondLv[0]}
                          max={servantStatRanges.bondLv[1]}
                          step={1}
                          onChange={(n) => edit(v => { v.slots[active].bondLv = n; })}
                        />
                        <FormationSliderControl
                          label={t('formation.stats.atkFou')}
                          value={slot.atkFou}
                          min={servantStatRanges.atkFou[0]}
                          max={servantStatRanges.atkFou[1]}
                          step={10}
                          fineStep={100}
                          showStepper
                          onChange={(n) => edit(v => { v.slots[active].atkFou = n; })}
                        />
                        <FormationSliderControl
                          label={t('formation.stats.hpFou')}
                          value={slot.hpFou}
                          min={servantStatRanges.hpFou[0]}
                          max={servantStatRanges.hpFou[1]}
                          step={10}
                          fineStep={100}
                          showStepper
                          onChange={(n) => edit(v => { v.slots[active].hpFou = n; })}
                        />
                      </div>
                    </div>

                    <div className="formation-section-card">
                      <div className="formation-section-head">
                        <h3 className="formation-section-title">{t('formation.sections.skillsAndAppend')}</h3>
                        <div className="formation-quick-chips">
                          <button
                            type="button"
                            className="formation-preset-chip"
                            onClick={() => edit(v => { v.slots[active].skillLvs = [10, 10, 10]; })}
                          >
                            {t('formation.presets.skillsMax')}
                          </button>
                          <button
                            type="button"
                            className="formation-preset-chip"
                            onClick={() => edit(v => { v.slots[active].skillLvs = [9, 9, 9]; })}
                          >
                            {t('formation.presets.skillsNine')}
                          </button>
                          <button
                            type="button"
                            className="formation-preset-chip"
                            onClick={() => edit(v => { v.slots[active].appendLvs = [null, 10, null, null, 10]; })}
                          >
                            {t('formation.presets.appendDefault')}
                          </button>
                          <button
                            type="button"
                            className="formation-preset-chip"
                            onClick={() => edit(v => { v.slots[active].appendLvs = [10, 10, 10, 10, 10]; })}
                          >
                            {t('formation.presets.appendMax')}
                          </button>
                        </div>
                      </div>
                      <div className="formation-stats formation-stats-3col">
                        {slot.skillLvs.map((value, index) => (
                          <FormationSliderControl
                            key={`skillLvs:${index}`}
                            label={t('formation.stats.skillLvs', { number: index + 1 })}
                            value={value}
                            min={1}
                            max={10}
                            step={1}
                            compact
                            onChange={(n) => edit(v => { v.slots[active].skillLvs[index] = n; })}
                          />
                        ))}
                      </div>
                      <div className="formation-stats formation-stats-5col">
                        {slot.appendLvs.map((value, index) => (
                          <FormationSliderControl
                            key={`appendLvs:${index}`}
                            label={t('formation.stats.appendLvs', { number: index + 1 })}
                            value={value}
                            min={0}
                            max={10}
                            step={1}
                            compact
                            onChange={(n) => edit(v => { v.slots[active].appendLvs[index] = n; })}
                          />
                        ))}
                      </div>
                    </div>

                    {showFormAndVersionsSection && (
                      <details
                        className="formation-boards formation-form-versions"
                        data-testid="formation-form-versions-details"
                      >
                        <summary>
                          <span>{t('formation.sections.formAndVersions')}</span>
                          {displayedFormVersions.usedExplicitImport && (
                            <span className="ml-2 text-xs font-normal text-accent">
                              {t('formation.formAndVersionsSummaryCustomized')}
                            </span>
                          )}
                        </summary>
                        <div className="formation-section-head">
                          <div className="formation-quick-chips">
                            {slot.svtId !== null &&
                              activeSvtEntry &&
                              applyRegionDefaultVersionsToSlot(slot, activeSvtEntry, { onlyUnconfirmed: false }).changed && (
                                <button
                                  type="button"
                                  className="formation-preset-chip"
                                  onClick={() => {
                                    pendingAutoVersionsRef.current.delete(active);
                                    edit((v) => {
                                      const res = applyRegionDefaultVersionsToSlot(
                                        v.slots[active],
                                        activeSvtEntry,
                                        { onlyUnconfirmed: false },
                                      );
                                      if (res.changed) v.slots[active] = res.slot;
                                    });
                                  }}
                                >
                                  {t('formation.versionTags.applyRegionDefaults')}
                                </button>
                              )}
                            {availableForms.length > 1 && (
                              <button
                                type="button"
                                onClick={() => {
                                  const alt = availableForms.find((f) => f.formId !== (slot.transformId ?? 0)) ?? availableForms[0];
                                  setFormSwitchTargetId(alt.formId);
                                }}
                              >
                                {t('formation.formSwitch.openButton')}
                              </button>
                            )}
                          </div>
                        </div>
                        {displayedFormVersions.usedExplicitImport && (
                          <p className="formation-muted">{t('formation.formSwitch.explicitImportNote')}</p>
                        )}
                        <div className="formation-stats">
                          <label>
                            <span>{t('formation.form')}</span>
                            <select
                              aria-label={t('formation.form')}
                              value={slot.transformId ?? ''}
                              disabled={!slot.svtId}
                              onChange={e => {
                                pendingAutoVersionsRef.current.delete(active);
                                edit(v => {
                                  const value = e.target.value === '' ? null : Number(e.target.value);
                                  if (v.slots[active].transformId === value) return;
                                  v.slots[active].transformId = value;
                                  v.slots[active].skillIds = [null, null, null];
                                  v.slots[active].tdId = null;
                                });
                              }}
                            >
                              <option value="">{t('formation.unconfirmed')}</option>
                              <option value="0">{t('formation.baseForm')}</option>
                              {!!baseSvtEntry?.transformId && (
                                <option value={baseSvtEntry.transformId}>
                                  {entries[`servant:${baseSvtEntry.transformId}`]?.name ?? t('formation.transformedForm')}
                                </option>
                              )}
                              {!!slot.transformId && slot.transformId !== baseSvtEntry?.transformId && (
                                <option value={slot.transformId}>
                                  {entries[`servant:${slot.transformId}`]?.name ?? t('formation.transformedForm')}
                                </option>
                              )}
                            </select>
                          </label>

                          {([0, 1, 2, 'np'] as const).map(position => {
                            const np = position === 'np';
                            const id = np ? slot.tdId : slot.skillIds?.[position];
                            const entry = entries[`servant:${slot.transformId || slot.svtId}`];
                            const choices = np ? entry?.npChoices ?? [] : (entry?.skillChoices ?? []).filter(c => c.slot === position + 1);
                            const label = np ? t('formation.npVersion') : t('formation.skillVersion', { number: position + 1 });
                            return (
                              <label key={position}>
                                <span>{label}</span>
                                <select
                                  aria-label={label}
                                  value={id ?? ''}
                                  disabled={!slot.svtId}
                                  onChange={e => {
                                    pendingAutoVersionsRef.current.delete(active);
                                    edit(v => {
                                      const value = e.target.value === '' ? null : Number(e.target.value);
                                      if (np) v.slots[active].tdId = value;
                                      else {
                                        v.slots[active].skillIds ??= [null, null, null];
                                        v.slots[active].skillIds[position] = value;
                                      }
                                    });
                                  }}
                                >
                                  <option value="">{t('formation.unconfirmed')}</option>
                                  {id && !choices.some(c => c.id === id) && (
                                    <option value={id}>{t('formation.unresolvedVersion')}</option>
                                  )}
                                  {choices.map(c => (
                                    <option key={`${c.slot}:${c.id}`} value={c.id}>
                                      {formatVersionChoiceLabel(
                                        c,
                                        c.strengthStatus > 0
                                          ? t('formation.versionChoice', { name: c.name, status: c.strengthStatus })
                                          : t('formation.versionChoiceBase', { name: c.name }),
                                        {
                                          regionDefault: t('formation.versionTags.regionDefault'),
                                          unreleased: t('formation.versionTags.unreleased'),
                                        },
                                      )}
                                    </option>
                                  ))}
                                </select>
                              </label>
                            );
                          })}
                        </div>
                      </details>
                    )}
                  </div>
                )}

                {/* TAB 2: Craft Essences (Normal CE + Grand 3-CE Configuration) */}
                {memberTab === 'equipment' && (
                  <div className="formation-tab-stack">
                    <div className="formation-section-card">
                      <h3 className="formation-section-title">{t('formation.sections.normalEquip')}</h3>
                      <div className="formation-stats formation-stats-2col">
                        <button
                          type="button"
                          className="formation-equip-pick-btn"
                          onClick={() => { setEquipTarget('normal'); setPicker('craftEssence'); }}
                        >
                          {t('catalog.kinds.craftEssence')} · {name('craftEssence', slot.ceId)}
                        </button>
                        <FormationSliderControl
                          label={t('formation.stats.ceLv')}
                          value={slot.ceLv}
                          min={servantStatRanges.ceLv[0]}
                          max={servantStatRanges.ceLv[1]}
                          step={1}
                          showStepper
                          onChange={(n) => edit(v => { v.slots[active].ceLv = n; })}
                        />
                        <FormationChoicePills
                          label={t('formation.limitBreak')}
                          value={slot.ceLimitBreak === null ? '' : String(slot.ceLimitBreak)}
                          options={[
                            { value: '', label: t('formation.unconfirmed') },
                            { value: 'false', label: t('formation.no') },
                            { value: 'true', label: t('formation.yes') },
                          ]}
                          onChange={(val) => edit(v => {
                            v.slots[active].ceLimitBreak = val === '' ? null : val === 'true';
                          })}
                        />
                      </div>
                    </div>

                    <div
                      className="formation-section-card"
                      data-grand-active={Boolean(slot.grandSvt)}
                      data-testid="formation-grand-equip-section"
                    >
                      <h3 className="formation-section-title">
                        <Crown size={13} className="inline-block mr-1 align-text-bottom text-accent" />
                        {t('formation.sections.grandEquip')}
                      </h3>
                      <div className="formation-stats formation-stats-2col">
                        <FormationChoicePills
                          label={t('formation.grandToggleLabel')}
                          value={String(slot.grandSvt ?? false)}
                          options={[
                            { value: 'false', label: t('formation.no') },
                            { value: 'true', label: t('formation.yes') },
                          ]}
                          onChange={(val) => edit(v => { v.slots[active].grandSvt = val === 'true'; })}
                        />
                        {slot.grandSvt && (
                          <FormationChoicePills
                            label={t('formation.grandBondEquipSkillChange')}
                            value={String(slot.grandBondEquipSkillChange ?? false)}
                            options={[
                              { value: 'false', label: t('formation.no') },
                              { value: 'true', label: t('formation.yes') },
                            ]}
                            onChange={(val) => edit(v => { v.slots[active].grandBondEquipSkillChange = val === 'true'; })}
                          />
                        )}
                      </div>
                      {!slot.grandSvt && (slot.bondEquip?.id || slot.rewardEquip?.id) && (
                        <p className="formation-muted">{t('formation.grandSavedExtraPreserved')}</p>
                      )}

                      {slot.grandSvt && (
                        <>
                          <p className="formation-muted">{t('formation.extraEquipHint')}</p>
                          {(['bondEquip', 'rewardEquip'] as const).map(target => (
                            <div className="formation-stats formation-stats-2col formation-extra-equip-row" key={target}>
                              <button
                                type="button"
                                className="formation-equip-pick-btn"
                                onClick={() => { setEquipTarget(target); setPicker('craftEssence'); }}
                              >
                                {t(`formation.${target}`)}：{name('craftEssence', slot[target]?.id ?? null)}
                              </button>
                              <FormationSliderControl
                                label={t('formation.extraEquipLevel', { kind: t(`formation.${target}`) })}
                                value={slot[target]?.level ?? null}
                                min={1}
                                max={100}
                                step={1}
                                showStepper
                                disabled={!slot[target]?.id}
                                onChange={(n) => edit(v => {
                                  if (v.slots[active][target]) v.slots[active][target]!.level = n;
                                })}
                              />
                              <FormationChoicePills
                                label={t('formation.extraEquipMlb', { kind: t(`formation.${target}`) })}
                                value={slot[target]?.limitBreak == null ? '' : String(slot[target]?.limitBreak)}
                                disabled={!slot[target]?.id}
                                options={[
                                  { value: '', label: t('formation.unconfirmed') },
                                  { value: 'false', label: t('formation.no') },
                                  { value: 'true', label: t('formation.yes') },
                                ]}
                                onChange={(val) => edit(v => {
                                  if (v.slots[active][target]) {
                                    v.slots[active][target]!.limitBreak = val === '' ? null : val === 'true';
                                  }
                                })}
                              />
                            </div>
                          ))}
                        </>
                      )}
                    </div>
                  </div>
                )}

                {/* TAB 3: Command Codes + Card Strengthens + Class Boards */}
                {memberTab === 'cardsAndBoards' && (
                  <div className="formation-tab-stack">
                    <div className="formation-section-card">
                      <div className="formation-section-head">
                        <h3 className="formation-section-title">{t('catalog.kinds.commandCode')}</h3>
                        <button
                          type="button"
                          onClick={() => edit(v => { v.slots[active].commandCodeIds = [0, 0, 0, 0, 0]; })}
                        >
                          {t('formation.noCommandCodes')}
                        </button>
                      </div>
                      <div className="formation-stats formation-cc-grid">
                        {Array.from({ length: 5 }, (_, card) => {
                          const id = slot.commandCodeIds?.[card];
                          const ccEntry = id && id > 0 ? entries[`commandCode:${id}`] : undefined;
                          const cardColor = activeSvtEntry?.cards?.[card];
                          return (
                            <button
                              type="button"
                              key={card}
                              className="formation-cc-btn"
                              data-card={cardColor ?? undefined}
                              aria-label={t('formation.commandCodeCard', { number: card + 1 })}
                              onClick={() => { setCodeCard(card); setPicker('commandCode'); }}
                            >
                              {ccEntry?.icon && (
                                <FgoAssetImage src={ccEntry.icon} className="fgo-mini-avatar" />
                              )}
                              <span>
                                {t('formation.commandCodeCard', { number: card + 1 })}：
                                {id == null ? t('formation.unconfirmed') : id === 0 ? t('formation.noCode') : name('commandCode', id)}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className="formation-section-card">
                      <div className="formation-section-head">
                        <h3 className="formation-section-title">{t('formation.sections.cardStrengthens')}</h3>
                        <div className="formation-quick-chips">
                          <button
                            type="button"
                            className="formation-preset-chip"
                            onClick={() => edit(v => { v.slots[active].cardStrengthens = [500, 500, 500, 500, 500]; })}
                          >
                            {t('formation.presets.cardsMax')}
                          </button>
                          <button
                            type="button"
                            className="formation-preset-chip"
                            onClick={() => edit(v => { v.slots[active].cardStrengthens = [0, 0, 0, 0, 0]; })}
                          >
                            {t('formation.presets.cardsZero')}
                          </button>
                        </div>
                      </div>
                      <div className="formation-stats formation-stats-5col">
                        {slot.cardStrengthens.map((value, index) => (
                          <FormationSliderControl
                            key={`cardStrengthens:${index}`}
                            label={t('formation.stats.cardStrengthens', { number: index + 1 })}
                            value={value}
                            min={0}
                            max={500}
                            step={20}
                            showStepper
                            compact
                            onChange={(n) => edit(v => { v.slots[active].cardStrengthens[index] = n; })}
                          />
                        ))}
                      </div>
                    </div>

                    <FormationClassBoards
                      slot={slot}
                      entry={entries[`servant:${slot.transformId || slot.svtId}`]}
                      onChange={value => {
                        pendingAutoBoardsRef.current.delete(active);
                        edit(v => Object.assign(v.slots[active], value));
                      }}
                    />
                  </div>
                )}

                {/* TAB 4: Support Filter */}
                {memberTab === 'supportFilter' && (
                  <FormationSupportFilter
                    slotIndex={active}
                    formation={draft}
                    partyEditor={partyEditor}
                    legacyConfig={legacyConfig}
                    entries={entries}
                    region={region}
                    onCommit={commit}
                    onPickSupportServant={() => setSupportPicker('servant')}
                    onPickSupportCe={(slotKind) => setSupportPicker(slotKind === 'normal' ? 'normalCe' : 'extraCe')}
                  />
                )}

                {/* TAB 5: Other (Fixed ATK/HP Overrides + Custom Passives + Allowed Event Skills + Extra Passives) */}
                {memberTab === 'other' && (
                  <div className="formation-tab-stack">
                    <div className="formation-section-card">
                      <h3 className="formation-section-title">{t('formation.sections.fixedStats')}</h3>
                      <div className="formation-stats formation-stats-2col">
                        {(['fixedAtk', 'fixedHp'] as const).map(key => (
                          <FormationSliderControl
                            key={key}
                            label={t(`formation.${key}`)}
                            value={slot[key] ?? null}
                            min={0}
                            max={30000}
                            step={1}
                            fineStep={100}
                            showStepper
                            placeholder={t('formation.calculatedStat')}
                            onChange={(n) => edit(v => { v.slots[active][key] = n; })}
                          />
                        ))}
                      </div>
                      <p className="formation-muted">{t('formation.fixedStatHint')}</p>
                    </div>

                    <FormationCustomPassives
                      selected={slot.customPassives ?? []}
                      region={region}
                      onVersion={setVersion}
                      onChange={skills => edit(v => { v.slots[active].customPassives = skills; })}
                    />
                    <FormationAllowedSkills
                      selected={slot.allowedExtraSkillIds ?? []}
                      entry={entries[`servant:${slot.transformId || slot.svtId}`]}
                      onChange={ids => edit(v => { v.slots[active].allowedExtraSkillIds = ids; })}
                    />
                    <FormationExtraPassives
                      selected={slot.extraPassiveIds ?? []}
                      entry={entries[`servant:${slot.transformId || slot.svtId}`]}
                      onChange={ids => edit(v => { v.slots[active].extraPassiveIds = ids; })}
                    />
                  </div>
                )}
              </div>
            </div>
          </section>
        )}

        {/* NESTED BATTLE STAGE EDITOR */}
        {battleStageOpen && (
          <SkillEditor
            name={String(legacyConfig?.autoskill_name ?? t('formation.title'))}
            command={snapshot.skillCommand}
            configuration={nestedBattleConfiguration}
            onChanged={(nextCommand) => commit((s) => { s.skillCommand = nextCommand; })}
            onUpdateConfig={handleNestedConfigUpdate}
            onClose={() => setBattleStageOpen(false)}
            onUndo={() => setCursor((c) => Math.max(0, c - 1))}
            onRedo={() => setCursor((c) => Math.min(history.length - 1, c + 1))}
            canUndo={cursor > 0}
            canRedo={cursor < history.length - 1}
          />
        )}

        {/* COUNTEREXAMPLE REPLAY LAPLACE SIMULATOR */}
        {counterexampleReplayOpen && (
          <LaplaceVerticalEditor
            asModal
            name={String(legacyConfig?.autoskill_name ?? t('formation.title'))}
            configuration={nestedBattleConfiguration}
            onUpdateConfig={handleNestedConfigUpdate}
            onWriteBackCommand={(nextCommand) => commit((s) => { s.skillCommand = nextCommand; })}
            onSwitchView={(mode) => {
              if (mode === 'stage') {
                setCounterexampleReplayOpen(false);
                setBattleStageOpen(true);
              }
            }}
            onClose={() => setCounterexampleReplayOpen(false)}
          />
        )}

        {/* CATALOG PICKERS */}
        {picker && (
          <CatalogPicker
            kind={picker}
            region={region}
            selected={(() => {
              const id =
                picker === 'servant'
                  ? slot.svtId
                  : picker === 'craftEssence'
                    ? (equipTarget === 'normal' ? slot.ceId : slot[equipTarget]?.id)
                    : picker === 'commandCode'
                      ? slot.commandCodeIds?.[codeCard]
                      : draft.mysticCode.id;
              return id ? [id] : [];
            })()}
            onClose={() => setPicker(null)}
            onApply={(ids, dataVersion) => {
              const id = ids[0] ?? null;
              if (picker === 'servant') {
                const prevSvtId = slot.svtId;
                const cachedEntry = id ? entries[`servant:${id}`] : undefined;
                const ordinaryBoard = cachedEntry?.classBoards?.find((b) => !b.grand);
                const squareIds = ordinaryBoard?.squares.map((sq) => sq.id);
                const hasVersionMetadata = Boolean(
                  cachedEntry &&
                  ((cachedEntry.skillChoices && cachedEntry.skillChoices.length > 0) ||
                    (cachedEntry.npChoices && cachedEntry.npChoices.length > 0)),
                );
                const defaultVersions = hasVersionMetadata
                  ? {
                      skillIds: defaultSkillsFromCatalogEntry(cachedEntry),
                      tdId: defaultNpFromCatalogEntry(cachedEntry),
                    }
                  : undefined;
                if (id !== null && id !== prevSvtId && (!squareIds || squareIds.length === 0)) {
                  pendingAutoBoardsRef.current.set(active, id);
                } else {
                  pendingAutoBoardsRef.current.delete(active);
                }
                if (id !== null && id !== prevSvtId && !hasVersionMetadata) {
                  pendingAutoVersionsRef.current.set(active, id);
                } else {
                  pendingAutoVersionsRef.current.delete(active);
                }
                edit(v => {
                  v.slots[active] = chooseFormationServantWithDefaults(
                    v.slots[active],
                    id,
                    squareIds,
                    defaultVersions,
                  );
                });
              } else if (picker === 'craftEssence') {
                edit(v => {
                  if (equipTarget === 'normal') {
                    v.slots[active] = chooseFormationCeWithDefaults(v.slots[active], id);
                  } else {
                    v.slots[active][equipTarget] = chooseExtraEquipWithDefaults(v.slots[active][equipTarget], id);
                  }
                });
              } else if (picker === 'commandCode') {
                edit(v => {
                  v.slots[active].commandCodeIds ??= [null, null, null, null, null];
                  v.slots[active].commandCodeIds[codeCard] = id ?? 0;
                });
              } else {
                edit(v => {
                  if (v.mysticCode.id !== id) v.mysticCode = { ...v.mysticCode, id, level: null };
                });
              }
              setVersion(dataVersion);
              setPicker(null);
            }}
          />
        )}

        {supportPicker && (
          <CatalogPicker
            kind={supportPicker === 'servant' ? 'servant' : 'craftEssence'}
            region={region}
            selected={(() => {
              const source = partyEditor.supportSource ?? 'legacy';
              const activeCriteria =
                source === 'formation'
                  ? partyEditor.formationSupportCriteria
                  : source === 'custom'
                    ? partyEditor.customSupportCriteria
                    : null;
              if (!activeCriteria) return [];
              if (supportPicker === 'servant') {
                return activeCriteria.servantId ? [activeCriteria.servantId] : [];
              }
              const key = supportPicker === 'normalCe' ? 'normalCeCandidates' : 'extraCeCandidates';
              return activeCriteria[key].map((c) => c.ceId);
            })()}
            onClose={() => setSupportPicker(null)}
            onApply={(ids, dataVersion) => {
              const id = ids[0] ?? null;
              editParty((p) => {
                const source = p.supportSource ?? 'legacy';
                if (source === 'legacy') return;
                const field = source === 'formation' ? 'formationSupportCriteria' : 'customSupportCriteria';
                const current = structuredClone(p[field] ?? emptyExtendedSupportCriteria());
                if (supportPicker === 'servant') {
                  p[field] = setSupportCriteriaServant(current, id);
                } else if (id !== null) {
                  const targetKey = supportPicker === 'normalCe' ? 'normalCeCandidates' : 'extraCeCandidates';
                  if (!current[targetKey].some((c) => c.ceId === id) && current[targetKey].length < 3) {
                    current[targetKey] = addSupportCeCandidate(current[targetKey], {
                      ceId: id,
                      requireMlb: false,
                    });
                    p[field] = current;
                  }
                }
              });
              setVersion(dataVersion);
              setSupportPicker(null);
            }}
          />
        )}

        {/* FLOATING POINTER DRAG GHOST (FGO-style Touch & Mouse Swap) */}
        {pointerDrag && (
          <div
            className="formation-drag-ghost"
            aria-hidden="true"
            style={{ transform: `translate(${pointerDrag.x + 12}px, ${pointerDrag.y - 16}px)` }}
          >
            {pointerDrag.label}
          </div>
        )}
      </div>
    </ModalPortal>

    {/* FORM SWITCH PREVIEW SUBMODAL (independent ModalDialog at z-[1350] with own focus trap) */}
    <ModalDialog
      open={Boolean(formSwitchTargetId !== null && formSwitchPreview && targetFormDescriptor)}
      onClose={() => setFormSwitchTargetId(null)}
      ariaLabel={t('formation.formSwitch.title')}
      zIndexClass="z-[1350]"
      mobileVariant="sheet"
      size="xl"
    >
      {formSwitchTargetId !== null && formSwitchPreview && targetFormDescriptor && (
        <>
          <ModalHeader
            title={t('formation.formSwitch.title')}
            onClose={() => setFormSwitchTargetId(null)}
            closeLabel={t('formation.formSwitch.cancel')}
          />
          <ModalBody className="space-y-3 text-sm text-text-primary">
            <p className="formation-warning">{t('formation.formSwitch.offlineNotice')}</p>
            <label className="flex flex-col gap-1.5 text-xs font-medium text-text-secondary">
              <span>{t('formation.formSwitch.targetForm')}</span>
              <select
                aria-label={t('formation.formSwitch.targetForm')}
                value={formSwitchTargetId}
                onChange={(e) => setFormSwitchTargetId(Number(e.target.value))}
                className="min-h-[38px] w-full rounded-xl border border-border bg-bg-primary px-3 py-1.5 text-sm text-text-primary focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                {availableForms.map((f) => (
                  <option key={f.formId} value={f.formId}>
                    {f.formId === 0
                      ? f.label
                      : (entries[`servant:${f.formId}`]?.name ?? t('formation.transformedForm'))}
                  </option>
                ))}
              </select>
            </label>
            {!formSwitchPreview.hasAnyChange ? (
              <p className="formation-muted">{t('formation.formSwitch.noChange')}</p>
            ) : (
              <table className="formation-diff-table">
                <tbody>
                  <tr className={formSwitchPreview.portrait.changed ? 'formation-diff-changed' : undefined}>
                    <th>{t('formation.formSwitch.diffPortrait')}</th>
                    <td>
                      {formSwitchPreview.portrait.before ? (
                        <img className="formation-diff-portrait" src={formSwitchPreview.portrait.before} alt="" />
                      ) : '—'}
                    </td>
                    <td>
                      {formSwitchPreview.portrait.after ? (
                        <img className="formation-diff-portrait" src={formSwitchPreview.portrait.after} alt="" />
                      ) : '—'}
                    </td>
                  </tr>
                  <tr className={formSwitchPreview.rarity.changed ? 'formation-diff-changed' : undefined}>
                    <th>{t('formation.formSwitch.diffRarity')}</th>
                    <td>{formSwitchPreview.rarity.before ?? '—'}</td>
                    <td>{formSwitchPreview.rarity.after ?? '—'}</td>
                  </tr>
                  <tr className={formSwitchPreview.cost.changed ? 'formation-diff-changed' : undefined}>
                    <th>{t('formation.formSwitch.diffCost')}</th>
                    <td>{formSwitchPreview.cost.before ?? '—'}</td>
                    <td>{formSwitchPreview.cost.after ?? '—'}</td>
                  </tr>
                  <tr className={formSwitchPreview.limitCount.changed ? 'formation-diff-changed' : undefined}>
                    <th>{t('formation.formSwitch.diffLimitCount')}</th>
                    <td>{formSwitchPreview.limitCount.before ?? '—'}</td>
                    <td>{formSwitchPreview.limitCount.after ?? '—'}</td>
                  </tr>
                  {formSwitchPreview.skills.map((sk) => (
                    <tr key={sk.slotIndex} className={sk.changed ? 'formation-diff-changed' : undefined}>
                      <th>{t('formation.formSwitch.diffSkill', { number: sk.slotIndex + 1 })}</th>
                      <td>{resolveSkillChoiceName(sk.beforeId, sk.slotIndex, activeSvtEntry)}</td>
                      <td>
                        {resolveSkillChoiceName(
                          sk.afterId,
                          sk.slotIndex,
                          targetFormDescriptor.formId
                            ? entries[`servant:${targetFormDescriptor.formId}`]
                            : baseSvtEntry,
                        )}
                      </td>
                    </tr>
                  ))}
                  <tr className={formSwitchPreview.np.changed ? 'formation-diff-changed' : undefined}>
                    <th>{t('formation.formSwitch.diffNp')}</th>
                    <td>{resolveNpChoiceName(formSwitchPreview.np.before, activeSvtEntry)}</td>
                    <td>
                      {resolveNpChoiceName(
                        formSwitchPreview.np.after,
                        targetFormDescriptor.formId
                          ? entries[`servant:${targetFormDescriptor.formId}`]
                          : baseSvtEntry,
                      )}
                    </td>
                  </tr>
                </tbody>
              </table>
            )}
          </ModalBody>
          <ModalFooter>
            <button
              type="button"
              onClick={() => setFormSwitchTargetId(null)}
              className="inline-flex min-h-[38px] items-center justify-center rounded-xl border border-border bg-bg-primary/80 px-4 py-2 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              {t('formation.formSwitch.cancel')}
            </button>
            <button
              type="button"
              className="confirm inline-flex min-h-[38px] items-center justify-center rounded-xl accent-action px-4 py-2 text-xs font-semibold transition-opacity disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              disabled={!formSwitchPreview.hasAnyChange}
              onClick={() => {
                commit((s) => {
                  s.formation.slots[active] = applyFormSwitch(s.formation.slots[active], targetFormDescriptor);
                });
                setFormSwitchTargetId(null);
              }}
            >
              {t('formation.formSwitch.confirm')}
            </button>
          </ModalFooter>
        </>
      )}
    </ModalDialog>

    {/* MYSTIC CODE CLEAR IMPACT SUBMODAL (independent ModalDialog at z-[1350] with own focus trap) */}
    <ModalDialog
      open={Boolean(mcClearOpen && mcClearImpact)}
      onClose={() => setMcClearOpen(false)}
      role="alertdialog"
      ariaLabel={t('formation.mysticCodeClear.title')}
      zIndexClass="z-[1350]"
      mobileVariant="sheet"
      size="xl"
    >
      {mcClearOpen && mcClearImpact && (
        <>
          <ModalHeader
            title={t('formation.mysticCodeClear.title')}
            onClose={() => setMcClearOpen(false)}
            closeLabel={t('formation.mysticCodeClear.cancel')}
          />
          <ModalBody className="space-y-3 text-sm text-text-primary">
            <p role="alert" className="formation-warning">
              {t('formation.mysticCodeClear.simulationWarning')}
            </p>
            {mcClearImpact.totalAffectedCount === 0 ? (
              <p className="formation-muted">{t('formation.mysticCodeClear.noAffected')}</p>
            ) : (
              <>
                <p>{t('formation.mysticCodeClear.affectedSummary', { count: mcClearImpact.totalAffectedCount })}</p>
                <ul className="formation-diff-list">
                  {mcClearImpact.affectedMainActions.map((item, idx) => (
                    <li key={`main-${idx}`}>
                      {t('formation.mysticCodeClear.affectedMain', {
                        wave: item.wave + 1,
                        turn: item.turn + 1,
                        step: item.actionIndex + 1,
                        action: actionCommand(item.action),
                      })}
                    </li>
                  ))}
                  {mcClearImpact.affectedExtraActions.map((item, idx) => (
                    <li key={`extra-${idx}`}>
                      {t('formation.mysticCodeClear.affectedExtra', {
                        label: item.extraLabel ?? 'extra',
                        wave: item.wave + 1,
                        turn: item.turn + 1,
                        step: item.actionIndex + 1,
                        action: actionCommand(item.action),
                      })}
                    </li>
                  ))}
                  {mcClearImpact.affectedConditionalIds.length > 0 && (
                    <li>
                      {t('formation.mysticCodeClear.affectedConditional', {
                        ids: mcClearImpact.affectedConditionalIds.join(', '),
                      })}
                    </li>
                  )}
                </ul>
              </>
            )}
            {mcClearImpact.rosterConflictsAfterRemoval.length > 0 && (
              <p role="alert" className="formation-warning">
                {t('formation.mysticCodeClear.conflictsAfter', {
                  count: mcClearImpact.rosterConflictsAfterRemoval.length,
                })}
              </p>
            )}
          </ModalBody>
          <ModalFooter>
            <button
              type="button"
              onClick={() => setMcClearOpen(false)}
              className="inline-flex min-h-[38px] items-center justify-center rounded-xl border border-border bg-bg-primary/80 px-4 py-2 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              {t('formation.mysticCodeClear.cancel')}
            </button>
            <button
              type="button"
              className="confirm inline-flex min-h-[38px] items-center justify-center rounded-xl accent-action px-4 py-2 text-xs font-semibold transition-opacity focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              onClick={handleConfirmMcClear}
            >
              {t('formation.mysticCodeClear.confirm')}
            </button>
          </ModalFooter>
        </>
      )}
    </ModalDialog>
    {/* CLEAR ENTIRE PARTY CONFIRMATION (destructive ConfirmDialog at z-[1350]) */}
    <ConfirmDialog
      open={clearConfirmOpen}
      destructive
      zIndexClass="z-[1350]"
      title={t('formation.clearConfirm.title')}
      message={t('formation.clearConfirm.message')}
      confirmText={t('formation.clearConfirm.confirm')}
      cancelText={t('formation.cancel')}
      onConfirm={() => {
        setClearConfirmOpen(false);
        onSave(null);
      }}
      onCancel={() => setClearConfirmOpen(false)}
    />
    </>
  );
}
