import { buildFormationRoster, type MemberInstance } from './actionRoster';
import type { Formation } from './formation';
import { MEDUSA_SABER_DECK } from './medusaFixture';
import type { PartyEditorConfig } from './partyEditorConfig';
import {
  CONDITIONAL_BATTLE_VERSION,
  evaluateConditionalTurn,
  type AtomicCondition,
  type BattleObservationSnapshot,
  type CardColor,
  type CardSlotRequirement,
  type ComparisonOp,
  type ConditionalBattlePlan,
  type ConditionalBranchCase,
  type ConditionalInstruction,
  type ConditionalTurnBlock,
  type ConditionalValidationIssue,
  type MemberRef,
  type ObservedCard,
  type PickedCardChoice,
  type TurnEvaluationResult,
  type UnknownBranchHandler,
} from './conditionalBattle';

export type P0Subject =
  | 'battle_progress'
  | 'ally_roster'
  | 'command_cards'
  | 'np'
  | 'execution_log';

export interface P0AttributeSpec {
  attribute: string;
  valueType: 'number' | 'boolean' | 'string';
  usesMember?: boolean;
  usesColor?: boolean;
  usesFrontSlot?: boolean;
  usesGroupId?: boolean;
  usesBranchId?: boolean;
  usesActionId?: boolean;
  defaultOp: ComparisonOp;
  defaultValue: number | boolean | string;
}

export const P0_SUBJECT_ATTRIBUTES: Record<P0Subject, readonly P0AttributeSpec[]> = {
  battle_progress: [
    { attribute: 'wave', valueType: 'number', defaultOp: 'eq', defaultValue: 1 },
    { attribute: 'totalTurn', valueType: 'number', defaultOp: 'eq', defaultValue: 1 },
    { attribute: 'waveTurn', valueType: 'number', defaultOp: 'eq', defaultValue: 1 },
    { attribute: 'justChangedWave', valueType: 'boolean', defaultOp: 'eq', defaultValue: true },
    { attribute: 'stillInPrevWave', valueType: 'boolean', defaultOp: 'eq', defaultValue: true },
    { attribute: 'followUpTurn', valueType: 'boolean', defaultOp: 'eq', defaultValue: true },
  ],
  ally_roster: [
    { attribute: 'memberOnFrontline', valueType: 'boolean', usesMember: true, defaultOp: 'eq', defaultValue: true },
    { attribute: 'slotOf', valueType: 'number', usesMember: true, defaultOp: 'eq', defaultValue: 1 },
    { attribute: 'isSupport', valueType: 'boolean', usesMember: true, defaultOp: 'eq', defaultValue: true },
    { attribute: 'memberAtSlot', valueType: 'string', usesFrontSlot: true, defaultOp: 'eq', defaultValue: 'slot-1' },
    { attribute: 'orderChanged', valueType: 'boolean', defaultOp: 'eq', defaultValue: true },
    { attribute: 'backlineAvailable', valueType: 'boolean', defaultOp: 'eq', defaultValue: true },
  ],
  command_cards: [
    { attribute: 'usable', valueType: 'number', usesMember: true, defaultOp: 'gte', defaultValue: 2 },
    { attribute: 'total', valueType: 'number', usesMember: true, defaultOp: 'gte', defaultValue: 2 },
    { attribute: 'buster', valueType: 'number', usesMember: true, defaultOp: 'gte', defaultValue: 1 },
    { attribute: 'arts', valueType: 'number', usesMember: true, defaultOp: 'gte', defaultValue: 1 },
    { attribute: 'quick', valueType: 'number', usesMember: true, defaultOp: 'gte', defaultValue: 1 },
    { attribute: 'nonColor', valueType: 'number', usesMember: true, usesColor: true, defaultOp: 'gte', defaultValue: 2 },
    { attribute: 'effective', valueType: 'number', usesMember: true, defaultOp: 'gte', defaultValue: 1 },
    { attribute: 'immobilized', valueType: 'number', usesMember: true, defaultOp: 'eq', defaultValue: 0 },
    { attribute: 'sameServantChain', valueType: 'boolean', usesMember: true, defaultOp: 'eq', defaultValue: true },
    { attribute: 'colorChain', valueType: 'boolean', usesColor: true, defaultOp: 'eq', defaultValue: true },
  ],
  np: [
    { attribute: 'memberNpUsable', valueType: 'boolean', usesMember: true, defaultOp: 'eq', defaultValue: true },
    { attribute: 'usableNpCount', valueType: 'number', defaultOp: 'gte', defaultValue: 1 },
    { attribute: 'canChainOrderedNp', valueType: 'boolean', defaultOp: 'eq', defaultValue: true },
  ],
  execution_log: [
    { attribute: 'groupExecuted', valueType: 'boolean', usesGroupId: true, defaultOp: 'eq', defaultValue: true },
    { attribute: 'lastBranchHit', valueType: 'string', usesBranchId: true, defaultOp: 'eq', defaultValue: '' },
    { attribute: 'skillConfirmed', valueType: 'boolean', usesActionId: true, defaultOp: 'eq', defaultValue: true },
    { attribute: 'followUpCount', valueType: 'number', defaultOp: 'gte', defaultValue: 1 },
  ],
};

export const P0_SUBJECTS: readonly P0Subject[] = [
  'command_cards',
  'battle_progress',
  'ally_roster',
  'np',
  'execution_log',
];

export const CORE_INSTRUCTION_TYPES: readonly ConditionalInstruction['type'][] = [
  'readState',
  'branch',
  'useSkill',
  'masterSkill',
  'orderChange',
  'pickCards',
  'selectBind',
  'assertOrPause',
  'shuffle',
  'switchTarget',
  'callGroup',
  'waitState',
  'waitNextTurn',
  'followUp',
];

export const COMPARISON_OPS: readonly ComparisonOp[] = [
  'eq',
  'neq',
  'gte',
  'gt',
  'lte',
  'lt',
  'between',
];

export type BranchSegment =
  | { kind: 'case'; instId: string; caseId: string }
  | { kind: 'else'; instId: string }
  | { kind: 'onUnknown'; instId: string };

export interface InstructionListPath {
  turnIndex: number;
  segments: BranchSegment[];
}

let idCounter = 1;
export function nextConditionalId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${(idCounter++).toString(36)}`;
}

export function createDefaultP0Condition(subject: P0Subject = 'command_cards'): AtomicCondition {
  const spec = P0_SUBJECT_ATTRIBUTES[subject][0];
  const cond: AtomicCondition = {
    kind: 'atomic',
    subject,
    attribute: spec.attribute,
    op: spec.defaultOp,
    value: spec.defaultValue,
  };
  if (spec.usesMember) cond.member = { kind: 'instance', instanceId: 'slot-1' };
  if (spec.usesColor) cond.color = 'quick';
  if (spec.usesFrontSlot) cond.frontSlot = 1;
  if (spec.usesGroupId) cond.groupId = 'group-1';
  if (spec.usesBranchId) cond.branchId = 'branch-1';
  if (spec.usesActionId) cond.actionId = 'skill-1';
  return cond;
}

export function createDefaultBranchCase(id?: string): ConditionalBranchCase {
  return {
    id: id ?? nextConditionalId('case'),
    label: '',
    condition: createDefaultP0Condition('command_cards'),
    actions: [],
  };
}

export function createDefaultInstruction(
  type: ConditionalInstruction['type'],
  id?: string,
): ConditionalInstruction {
  const instId = id ?? nextConditionalId(type);
  switch (type) {
    case 'readState':
      return { id: instId, type: 'readState', fields: ['command_cards', 'ally_roster'], beforeSkills: true };
    case 'branch':
      return {
        id: instId,
        type: 'branch',
        cases: [createDefaultBranchCase()],
        onUnknown: { policy: 'pause' },
      };
    case 'selectBind':
      return {
        id: instId,
        type: 'selectBind',
        bindKey: 'output',
        targetKind: 'ally',
        candidates: [{ kind: 'instance', instanceId: 'slot-4' }],
      };
    case 'useSkill':
      return {
        id: instId,
        type: 'useSkill',
        actor: { kind: 'frontSlot', slot: 1 },
        skillSlot: 1,
      };
    case 'masterSkill':
      return {
        id: instId,
        type: 'masterSkill',
        skillSlot: 1,
      };
    case 'switchTarget':
      return {
        id: instId,
        type: 'switchTarget',
        strategy: 'slot',
        enemySlot: 1,
      };
    case 'orderChange':
      return {
        id: instId,
        type: 'orderChange',
        starting: { kind: 'frontSlot', slot: 1 },
        sub: { kind: 'instance', instanceId: 'slot-4' },
      };
    case 'shuffle':
      return {
        id: instId,
        type: 'shuffle',
        skillSource: 'master',
        skillSlot: 3,
      };
    case 'pickCards':
      return {
        id: instId,
        type: 'pickCards',
        slots: [{ kind: 'auto' }, { kind: 'auto' }, { kind: 'np', member: { kind: 'frontSlot', slot: 1 } }],
        preferences: ['left_to_right'],
      };
    case 'callGroup':
      return {
        id: instId,
        type: 'callGroup',
        groupId: 'group-1',
        frequency: 'always',
      };
    case 'waitState':
      return {
        id: instId,
        type: 'waitState',
        targetState: 'cards_ready',
        maxRereads: 2,
      };
    case 'waitNextTurn':
      return {
        id: instId,
        type: 'waitNextTurn',
        maxTurns: 1,
        cardPolicy: 'normal_auto',
      };
    case 'followUp':
      return {
        id: instId,
        type: 'followUp',
        maxTurns: 1,
        actions: [],
        onLimitReached: 'pause',
      };
    case 'assertOrPause':
      return {
        id: instId,
        type: 'assertOrPause',
        reason: 'manual_pause',
        action: 'pause',
      };
  }
}

export function createEmptyConditionalPlan(): ConditionalBattlePlan {
  return {
    version: CONDITIONAL_BATTLE_VERSION,
    turns: [
      {
        id: nextConditionalId('turn'),
        wave: 1,
        turn: 1,
        actions: [
          createDefaultInstruction('readState'),
          createDefaultInstruction('branch'),
        ],
      },
    ],
  };
}

// ============================================================================
// Turn CRUD
// ============================================================================

export function addConditionalTurn(
  plan: ConditionalBattlePlan,
  opts?: { wave?: number; turn?: number; id?: string },
): ConditionalBattlePlan {
  const next = structuredClone(plan);
  const last = next.turns[next.turns.length - 1];
  const wave = opts?.wave ?? (last ? last.wave : 1);
  const turn = opts?.turn ?? (last ? last.turn + 1 : 1);
  next.turns.push({
    id: opts?.id ?? nextConditionalId(`w${wave}-t${turn}`),
    wave,
    turn,
    actions: [createDefaultInstruction('readState')],
  });
  return next;
}

export function updateConditionalTurn(
  plan: ConditionalBattlePlan,
  turnIndex: number,
  patch: Partial<Pick<ConditionalTurnBlock, 'wave' | 'turn' | 'id'>>,
): ConditionalBattlePlan {
  const next = structuredClone(plan);
  const target = next.turns[turnIndex];
  if (!target) return next;
  if (patch.wave !== undefined && Number.isSafeInteger(patch.wave) && patch.wave >= 1) {
    target.wave = patch.wave;
  }
  if (patch.turn !== undefined && Number.isSafeInteger(patch.turn) && patch.turn >= 1) {
    target.turn = patch.turn;
  }
  if (patch.id !== undefined && patch.id.trim().length > 0) {
    target.id = patch.id.trim();
  }
  return next;
}

export function removeConditionalTurn(
  plan: ConditionalBattlePlan,
  turnIndex: number,
): ConditionalBattlePlan {
  const next = structuredClone(plan);
  if (turnIndex < 0 || turnIndex >= next.turns.length) return next;
  next.turns.splice(turnIndex, 1);
  return next;
}

export function moveConditionalTurn(
  plan: ConditionalBattlePlan,
  fromIndex: number,
  toIndex: number,
): ConditionalBattlePlan {
  const next = structuredClone(plan);
  if (
    fromIndex < 0 ||
    fromIndex >= next.turns.length ||
    toIndex < 0 ||
    toIndex >= next.turns.length ||
    fromIndex === toIndex
  ) {
    return next;
  }
  const [moved] = next.turns.splice(fromIndex, 1);
  next.turns.splice(toIndex, 0, moved);
  return next;
}

// ============================================================================
// Instruction List Resolution & Tree CRUD
// ============================================================================

function resolveListAtSegments(
  root: ConditionalInstruction[],
  segments: BranchSegment[],
): ConditionalInstruction[] | null {
  let current: ConditionalInstruction[] = root;
  for (const seg of segments) {
    const branch = current.find((i) => i.id === seg.instId && i.type === 'branch');
    if (!branch || branch.type !== 'branch') return null;
    if (seg.kind === 'case') {
      const found = branch.cases.find((c) => c.id === seg.caseId);
      if (!found) return null;
      current = found.actions;
    } else if (seg.kind === 'else') {
      branch.elseActions ??= [];
      current = branch.elseActions;
    } else if (seg.kind === 'onUnknown') {
      branch.onUnknown ??= { policy: 'fallback', actions: [] };
      branch.onUnknown.actions ??= [];
      current = branch.onUnknown.actions;
    }
  }
  return current;
}

export function insertInstructionAtPath(
  plan: ConditionalBattlePlan,
  path: InstructionListPath,
  instruction: ConditionalInstruction,
  index?: number,
): ConditionalBattlePlan {
  const next = structuredClone(plan);
  const turn = next.turns[path.turnIndex];
  if (!turn) return next;
  const list = resolveListAtSegments(turn.actions, path.segments);
  if (!list) return next;
  const item = structuredClone(instruction);
  if (index === undefined || index < 0 || index >= list.length) {
    list.push(item);
  } else {
    list.splice(index, 0, item);
  }
  return next;
}

export function moveInstructionAtPath(
  plan: ConditionalBattlePlan,
  path: InstructionListPath,
  fromIndex: number,
  toIndex: number,
): ConditionalBattlePlan {
  const next = structuredClone(plan);
  const turn = next.turns[path.turnIndex];
  if (!turn) return next;
  const list = resolveListAtSegments(turn.actions, path.segments);
  if (
    !list ||
    fromIndex < 0 ||
    fromIndex >= list.length ||
    toIndex < 0 ||
    toIndex >= list.length ||
    fromIndex === toIndex
  ) {
    return next;
  }
  const [moved] = list.splice(fromIndex, 1);
  list.splice(toIndex, 0, moved);
  return next;
}

function mapInstructionTree(
  list: ConditionalInstruction[],
  targetId: string,
  fn: (inst: ConditionalInstruction) => ConditionalInstruction | null,
): ConditionalInstruction[] {
  const out: ConditionalInstruction[] = [];
  for (const inst of list) {
    if (inst.id === targetId) {
      const mapped = fn(inst);
      if (mapped !== null) out.push(mapped);
      continue;
    }
    if (inst.type === 'branch') {
      inst.cases = inst.cases.map((c) => ({
        ...c,
        actions: mapInstructionTree(c.actions, targetId, fn),
      }));
      if (inst.elseActions) {
        inst.elseActions = mapInstructionTree(inst.elseActions, targetId, fn);
      }
      if (inst.onUnknown?.actions) {
        inst.onUnknown.actions = mapInstructionTree(inst.onUnknown.actions, targetId, fn);
      }
    } else if (inst.type === 'selectBind' && inst.onEmpty) {
      inst.onEmpty = mapInstructionTree(inst.onEmpty, targetId, fn);
    } else if (inst.type === 'followUp') {
      inst.actions = mapInstructionTree(inst.actions, targetId, fn);
      if (inst.fallbackActions) {
        inst.fallbackActions = mapInstructionTree(inst.fallbackActions, targetId, fn);
      }
    }
    out.push(inst);
  }
  return out;
}

export function updateInstructionById(
  plan: ConditionalBattlePlan,
  turnIndex: number,
  instructionId: string,
  updater: (inst: ConditionalInstruction) => ConditionalInstruction,
): ConditionalBattlePlan {
  const next = structuredClone(plan);
  const turn = next.turns[turnIndex];
  if (!turn) return next;
  turn.actions = mapInstructionTree(turn.actions, instructionId, (inst) => updater(inst));
  return next;
}

export function removeInstructionById(
  plan: ConditionalBattlePlan,
  turnIndex: number,
  instructionId: string,
): ConditionalBattlePlan {
  const next = structuredClone(plan);
  const turn = next.turns[turnIndex];
  if (!turn) return next;
  turn.actions = mapInstructionTree(turn.actions, instructionId, () => null);
  return next;
}

export function addBranchCase(
  plan: ConditionalBattlePlan,
  turnIndex: number,
  branchId: string,
  newCase?: ConditionalBranchCase,
): ConditionalBattlePlan {
  return updateInstructionById(plan, turnIndex, branchId, (inst) => {
    if (inst.type !== 'branch') return inst;
    inst.cases.push(structuredClone(newCase ?? createDefaultBranchCase()));
    return inst;
  });
}

export function updateBranchCase(
  plan: ConditionalBattlePlan,
  turnIndex: number,
  branchId: string,
  caseId: string,
  updater: (branchCase: ConditionalBranchCase) => ConditionalBranchCase,
): ConditionalBattlePlan {
  return updateInstructionById(plan, turnIndex, branchId, (inst) => {
    if (inst.type !== 'branch') return inst;
    inst.cases = inst.cases.map((c) => (c.id === caseId ? updater(c) : c));
    return inst;
  });
}

export function removeBranchCase(
  plan: ConditionalBattlePlan,
  turnIndex: number,
  branchId: string,
  caseId: string,
): ConditionalBattlePlan {
  return updateInstructionById(plan, turnIndex, branchId, (inst) => {
    if (inst.type !== 'branch') return inst;
    inst.cases = inst.cases.filter((c) => c.id !== caseId);
    return inst;
  });
}

export function moveBranchCase(
  plan: ConditionalBattlePlan,
  turnIndex: number,
  branchId: string,
  fromIndex: number,
  toIndex: number,
): ConditionalBattlePlan {
  return updateInstructionById(plan, turnIndex, branchId, (inst) => {
    if (inst.type !== 'branch') return inst;
    if (
      fromIndex < 0 ||
      fromIndex >= inst.cases.length ||
      toIndex < 0 ||
      toIndex >= inst.cases.length ||
      fromIndex === toIndex
    ) {
      return inst;
    }
    const [moved] = inst.cases.splice(fromIndex, 1);
    inst.cases.splice(toIndex, 0, moved);
    return inst;
  });
}

export function updateBranchOnUnknown(
  plan: ConditionalBattlePlan,
  turnIndex: number,
  branchId: string,
  policy: UnknownBranchHandler['policy'],
  maxRereads?: number,
): ConditionalBattlePlan {
  return updateInstructionById(plan, turnIndex, branchId, (inst) => {
    if (inst.type !== 'branch') return inst;
    const prevActions = inst.onUnknown?.actions;
    if (policy === 'pause') {
      inst.onUnknown = { policy: 'pause' };
    } else if (policy === 'reread_then_pause') {
      inst.onUnknown = {
        policy: 'reread_then_pause',
        maxRereads: maxRereads ?? inst.onUnknown?.maxRereads ?? 2,
      };
    } else {
      inst.onUnknown = {
        policy: 'fallback',
        actions: prevActions ?? [],
      };
    }
    return inst;
  });
}

export function toggleBranchElse(
  plan: ConditionalBattlePlan,
  turnIndex: number,
  branchId: string,
  enabled: boolean,
): ConditionalBattlePlan {
  return updateInstructionById(plan, turnIndex, branchId, (inst) => {
    if (inst.type !== 'branch') return inst;
    if (enabled) {
      inst.elseActions ??= [createDefaultInstruction('assertOrPause')];
    } else {
      delete inst.elseActions;
    }
    return inst;
  });
}

export function indexIssuesByInstructionId(
  issues: ConditionalValidationIssue[],
): Record<string, ConditionalValidationIssue[]> {
  const map: Record<string, ConditionalValidationIssue[]> = {};
  for (const issue of issues) {
    if (!issue.instructionId) continue;
    (map[issue.instructionId] ??= []).push(issue);
  }
  return map;
}

// ============================================================================
// MemberRef Encoding Helpers for UI Selects
// ============================================================================

export function encodeMemberRef(ref: MemberRef | null | undefined): string {
  if (!ref) return '';
  switch (ref.kind) {
    case 'instance':
      return `instance:${ref.instanceId}`;
    case 'support':
      return 'support';
    case 'frontSlot':
      return `frontSlot:${ref.slot}`;
    case 'bound':
      return `bound:${ref.key}`;
  }
}

export function decodeMemberRef(encoded: string): MemberRef | null {
  if (!encoded) return null;
  if (encoded === 'support') return { kind: 'support' };
  if (encoded.startsWith('instance:')) {
    const id = encoded.slice('instance:'.length);
    return id ? { kind: 'instance', instanceId: id } : null;
  }
  if (encoded.startsWith('frontSlot:')) {
    const slot = Number(encoded.slice('frontSlot:'.length));
    if (slot === 1 || slot === 2 || slot === 3) return { kind: 'frontSlot', slot };
    return null;
  }
  if (encoded.startsWith('bound:')) {
    const key = encoded.slice('bound:'.length);
    return key ? { kind: 'bound', key } : null;
  }
  return null;
}

export function updateCardSlotRequirement(
  slots: [CardSlotRequirement, CardSlotRequirement, CardSlotRequirement],
  slotIdx: 0 | 1 | 2,
  patch: Partial<CardSlotRequirement>,
): [CardSlotRequirement, CardSlotRequirement, CardSlotRequirement] {
  const next = structuredClone(slots);
  const target = next[slotIdx];
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete target[k];
    else target[k] = v;
  }
  return next;
}

// ============================================================================
// Interactive 5-Card Hand Tester
// ============================================================================

export interface HandTesterCardInput {
  position: number;
  ownerInstanceId: string | null;
  color: CardColor;
  usable: boolean | null;
  effective?: boolean | null;
}

export interface HandTesterConfig {
  turnIndex: number;
  wave: number;
  turn: number;
  cards: HandTesterCardInput[];
  npUsable: Record<string, boolean | null>;
  /** Controls how swapped-out servant's cards remap on orderChange during simulation. */
  postSwapDeckMode: 'keep_colors' | 'medusa_3q1a1b';
  /** Optional explicit deck colors for swapped-in servant (used when postSwapDeckMode === 'medusa_3q1a1b' or custom). */
  swappedInCardColors?: readonly CardColor[];
}

export interface InteractiveHandTestResult {
  ok: boolean;
  error?: string;
  evaluation: TurnEvaluationResult | null;
  branchHits: { branchId: string; caseId: string }[];
  postSwapFrontline: (MemberInstance | null)[];
  outputSlot: number | null;
  outputMember: MemberInstance | null;
  pickedCards: PickedCardChoice[] | null;
  postSwapCards: ObservedCard[] | null;
}

export function createDefaultHandTesterConfig(
  formation: Formation,
  partyEditor: PartyEditorConfig,
  turnIndex = 0,
): HandTesterConfig {
  const roster = buildFormationRoster(formation, partyEditor.slots);
  const f0 = roster.frontline[0]?.instanceId ?? 'slot-1';
  const f1 = roster.frontline[1]?.instanceId ?? 'slot-2';
  const f2 = roster.frontline[2]?.instanceId ?? 'slot-3';
  const allMembers = [...roster.frontline, ...roster.backline].filter(
    (m): m is MemberInstance => m !== null,
  );
  const npUsable: Record<string, boolean | null> = {};
  for (const m of allMembers) {
    npUsable[m.instanceId] = true;
  }

  return {
    turnIndex,
    wave: 1,
    turn: 1,
    cards: [
      { position: 0, ownerInstanceId: f1, color: 'arts', usable: true },
      { position: 1, ownerInstanceId: f1, color: 'buster', usable: true },
      { position: 2, ownerInstanceId: f0, color: 'quick', usable: true },
      { position: 3, ownerInstanceId: f2, color: 'arts', usable: true },
      { position: 4, ownerInstanceId: f0, color: 'quick', usable: true },
    ],
    npUsable,
    postSwapDeckMode: 'keep_colors',
  };
}

/**
 * Generates deterministic 5-card presets (3 cards for dominant servant, 1 each for the other two)
 * so the target priority branch always fires cleanly with exact non-Quick card count (0, 1, or 2).
 */
export function createMedusaPresetHand(
  dominant: 'nero' | 'yamanami' | 'lanling',
  nonQuickCount: 0 | 1 | 2 = 2,
): HandTesterCardInput[] {
  const primary = dominant === 'nero' ? 'slot-2' : dominant === 'yamanami' ? 'slot-1' : 'slot-3';
  const others = (['slot-1', 'slot-2', 'slot-3'] as const).filter((id) => id !== primary);
  const primaryColors: [CardColor, CardColor, CardColor] =
    nonQuickCount === 2
      ? ['arts', 'buster', 'quick']
      : nonQuickCount === 1
        ? ['quick', 'arts', 'quick']
        : ['quick', 'quick', 'quick'];
  return [
    { position: 0, ownerInstanceId: primary, color: primaryColors[0], usable: true },
    { position: 1, ownerInstanceId: primary, color: primaryColors[1], usable: true },
    { position: 2, ownerInstanceId: primary, color: primaryColors[2], usable: true },
    { position: 3, ownerInstanceId: others[0], color: 'arts', usable: true },
    { position: 4, ownerInstanceId: others[1], color: 'buster', usable: true },
  ];
}

export function runInteractiveHandTest(
  plan: ConditionalBattlePlan,
  formation: Formation,
  partyEditor: PartyEditorConfig,
  config: HandTesterConfig,
): InteractiveHandTestResult {
  const turnBlock = plan.turns[config.turnIndex];
  if (!turnBlock) {
    return {
      ok: false,
      error: 'turn_not_found',
      evaluation: null,
      branchHits: [],
      postSwapFrontline: [],
      outputSlot: null,
      outputMember: null,
      pickedCards: null,
      postSwapCards: null,
    };
  }

  const initialRoster = buildFormationRoster(formation, partyEditor.slots);
  const initialCards: ObservedCard[] = config.cards.slice(0, 5).map((card, idx) => ({
    position: idx,
    ownerInstanceId: card.ownerInstanceId,
    color: card.color,
    usable: card.usable,
    effective: card.effective ?? null,
  }));

  let latestCards: ObservedCard[] | null = structuredClone(initialCards);

  const obs: BattleObservationSnapshot = {
    progress: {
      totalTurn: config.turn,
      waveTurn: config.turn,
      wave: config.wave,
      justChangedWave: config.wave > 1 && config.turn === 1,
      stillInPrevWave: false,
      followUpTurn: false,
    },
    roster: initialRoster,
    orderChanged: false,
    cards: initialCards,
    npUsable: { ...config.npUsable },
    executionLog: {
      executedGroups: {},
      lastBranchHit: {},
      confirmedSkills: {},
      followUpCount: 0,
      shuffleCountBattle: 0,
      shuffleCountWave: 0,
    },
    onAfterOrderChange: ({ swappedOut, swappedIn }) => {
      let swappedCardIdx = 0;
      const deckColors = config.swappedInCardColors ?? MEDUSA_SABER_DECK;
      const remapped: ObservedCard[] = initialCards.map((c) => {
        if (c.ownerInstanceId !== swappedOut.instanceId) {
          return { ...c };
        }
        const remappedColor =
          config.postSwapDeckMode === 'medusa_3q1a1b'
            ? (deckColors[swappedCardIdx % deckColors.length] ?? c.color)
            : c.color;
        swappedCardIdx++;
        return {
          ...c,
          ownerInstanceId: swappedIn.instanceId,
          color: remappedColor,
        };
      });
      latestCards = remapped;
      return {
        cards: remapped,
        npUsable: {
          [swappedIn.instanceId]: config.npUsable[swappedIn.instanceId] ?? true,
        },
      };
    },
  };

  const evaluation = evaluateConditionalTurn(plan, config.turnIndex, obs);
  const outputId = evaluation.finalBindings.output ?? null;
  let outputSlot: number | null = null;
  let outputMember: MemberInstance | null = null;
  if (outputId) {
    const idx = evaluation.finalRoster.frontline.findIndex((m) => m?.instanceId === outputId);
    if (idx >= 0) {
      outputSlot = idx + 1;
      outputMember = evaluation.finalRoster.frontline[idx];
    }
  } else {
    const npPick = evaluation.pickedCards?.find((p) => p.kind === 'np');
    if (npPick && npPick.kind === 'np') {
      outputSlot = npPick.frontSlot + 1;
      outputMember = npPick.member;
    }
  }

  return {
    ok: true,
    evaluation,
    branchHits: Object.entries(evaluation.branchHits).map(([branchId, caseId]) => ({
      branchId,
      caseId,
    })),
    postSwapFrontline: evaluation.finalRoster.frontline,
    outputSlot,
    outputMember,
    pickedCards: evaluation.pickedCards,
    postSwapCards: latestCards,
  };
}
