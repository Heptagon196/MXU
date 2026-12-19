import type { JsonValue } from './battleLibrary';
import type { Formation } from './formation';
import {
  buildFormationRoster,
  type MemberInstance,
  type RosterSnapshot,
} from './actionRoster';
import type { PartySlotMeta } from './partyEditorConfig';

type JsonObject = { [key: string]: JsonValue };

export const CONDITIONAL_BATTLE_VERSION = 1;

export type TriBool = 'true' | 'false' | 'unknown';
export type ConditionCapabilityScope = 'live' | 'simulation' | 'manual_sample';
export type ConditionPriority = 'P0' | 'P1' | 'P2';
export type CardColor = 'buster' | 'arts' | 'quick' | 'unknown';

export type ComparisonOp =
  | 'eq'
  | 'neq'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'between'
  | 'in'
  | 'not_in';

export type MemberRef =
  | { kind: 'instance'; instanceId: string }
  | { kind: 'support' }
  | { kind: 'frontSlot'; slot: 1 | 2 | 3 }
  | { kind: 'bound'; key: string };

export interface ConditionCapabilityMeta {
  priority: ConditionPriority;
  supportedIn: readonly ConditionCapabilityScope[];
}

export const CONDITION_CAPABILITIES: Record<string, ConditionCapabilityMeta> = {
  // P0
  'battle_progress.totalTurn': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'battle_progress.waveTurn': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'battle_progress.wave': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'battle_progress.justChangedWave': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'battle_progress.stillInPrevWave': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'battle_progress.followUpTurn': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'ally_roster.memberOnFrontline': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'ally_roster.slotOf': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'ally_roster.isSupport': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'ally_roster.memberAtSlot': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'ally_roster.orderChanged': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'ally_roster.backlineAvailable': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'command_cards.total': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'command_cards.usable': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'command_cards.buster': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'command_cards.arts': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'command_cards.quick': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'command_cards.nonColor': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'command_cards.effective': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'command_cards.immobilized': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'command_cards.sameServantChain': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'command_cards.colorChain': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'np.memberNpUsable': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'np.usableNpCount': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'np.canChainOrderedNp': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'execution_log.groupExecuted': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'execution_log.lastBranchHit': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'execution_log.skillConfirmed': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'execution_log.followUpCount': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  // P1 (partially live or simulation/manual until OCR/evidence verified)
  'skill.ready': { priority: 'P1', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'skill.cooldown': { priority: 'P1', supportedIn: ['simulation', 'manual_sample'] },
  'ally_resource.np': { priority: 'P1', supportedIn: ['simulation', 'manual_sample'] },
  'ally_resource.hpPercent': { priority: 'P1', supportedIn: ['simulation', 'manual_sample'] },
  'ally_resource.stars': { priority: 'P1', supportedIn: ['simulation', 'manual_sample'] },
  'enemy_roster.visibleCount': { priority: 'P1', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'enemy_roster.hasDanger': { priority: 'P1', supportedIn: ['live', 'simulation', 'manual_sample'] },
  // P2 (simulation / manual sample only; never fabricated in live mode)
  'enemy_resource.hp': { priority: 'P2', supportedIn: ['simulation', 'manual_sample'] },
  'enemy_resource.breakOccurred': { priority: 'P2', supportedIn: ['simulation', 'manual_sample'] },
  'status_crit.buffPresent': { priority: 'P2', supportedIn: ['simulation', 'manual_sample'] },
  'status_crit.cardCritRate': { priority: 'P2', supportedIn: ['simulation', 'manual_sample'] },
  'simulation_only.damageEstimate': { priority: 'P2', supportedIn: ['simulation', 'manual_sample'] },
};

export type ConditionSubject =
  | 'battle_progress'
  | 'ally_roster'
  | 'command_cards'
  | 'np'
  | 'execution_log'
  | 'skill'
  | 'ally_resource'
  | 'enemy_roster'
  | 'enemy_resource'
  | 'status_crit'
  | 'simulation_only';

export type AtomicCondition = JsonObject & {
  kind: 'atomic';
  subject: ConditionSubject;
  attribute: string;
  op: ComparisonOp;
  value?: JsonValue;
  /** Optional upper bound for closed-interval 'between' comparisons. */
  valueMax?: number;
  /** Optional same-unit attribute comparison target on the same subject. */
  compareAttribute?: string;
  member?: MemberRef;
  members?: MemberRef[];
  frontSlot?: 1 | 2 | 3;
  color?: 'buster' | 'arts' | 'quick';
  includeNp?: boolean;
  /** When true, only counts clickable/usable cards (default true for combo/usable checks). */
  usableOnly?: boolean;
  actionId?: string;
  groupId?: string;
  branchId?: string;
};

export type QuantifierCondition = JsonObject & {
  kind: 'quantifier';
  mode: 'exists' | 'forAll' | 'count';
  candidates: MemberRef[];
  /** Required explicitly when mode === 'forAll' so empty candidate sets never silently default. */
  emptySetPolicy?: TriBool;
  /** Placeholder bind key exposed inside predicate (default '$candidate'). */
  bindAs?: string;
  predicate: ConditionExpr;
  /** Required when mode === 'count'. */
  op?: ComparisonOp;
  value?: number;
  valueMax?: number;
};

export type ConditionExpr =
  | AtomicCondition
  | QuantifierCondition
  | (JsonObject & { kind: 'all'; items: ConditionExpr[] })
  | (JsonObject & { kind: 'any'; items: ConditionExpr[] })
  | (JsonObject & { kind: 'not'; item: ConditionExpr });

export type CardSlotRequirement = JsonObject & {
  kind: 'np' | 'face' | 'auto';
  member?: MemberRef;
  /** Allowed colors for 'face' cards. */
  colors?: ('buster' | 'arts' | 'quick')[];
  /** Excluded color for 'face' cards (e.g. 'quick' -> Arts or Buster only; unknown color never matches!). */
  excludeColor?: 'buster' | 'arts' | 'quick';
  requireEffective?: boolean;
};

export type CardPreference =
  | 'buster'
  | 'arts'
  | 'quick'
  | 'effective'
  | 'crit'
  | 'left_to_right';

export type ConditionalBranchCase = JsonObject & {
  id: string;
  label?: string;
  condition: ConditionExpr;
  actions: ConditionalInstruction[];
};

export type UnknownBranchHandler = JsonObject & {
  policy: 'pause' | 'reread_then_pause' | 'fallback';
  maxRereads?: number;
  actions?: ConditionalInstruction[];
};

export type ConditionalInstruction =
  | (JsonObject & {
      id: string;
      type: 'readState';
      fields: ('battle_progress' | 'ally_roster' | 'command_cards' | 'np' | 'execution_log')[];
      beforeSkills?: boolean;
    })
  | (JsonObject & {
      id: string;
      type: 'branch';
      cases: ConditionalBranchCase[];
      elseActions?: ConditionalInstruction[];
      onUnknown?: UnknownBranchHandler;
    })
  | (JsonObject & {
      id: string;
      type: 'selectBind';
      bindKey: string;
      targetKind: 'ally' | 'enemy';
      candidates?: MemberRef[];
      filter?: ConditionExpr;
      sortBy?: { metric: 'usable_buster' | 'usable_arts' | 'usable_quick' | 'usable_total' | 'slot'; order: 'asc' | 'desc' };
      tieBreakInstanceIds?: string[];
      onEmpty?: ConditionalInstruction[];
    })
  | (JsonObject & {
      id: string;
      type: 'useSkill';
      actor: MemberRef;
      skillSlot: 1 | 2 | 3;
      target?: MemberRef | null;
      choice?: string | null;
      onUnavailable?: 'require' | 'skip_if_confirmed_unavailable';
    })
  | (JsonObject & {
      id: string;
      type: 'masterSkill';
      skillSlot: 1 | 2 | 3;
      target?: MemberRef | null;
      onUnavailable?: 'require' | 'skip_if_confirmed_unavailable';
    })
  | (JsonObject & {
      id: string;
      type: 'switchTarget';
      strategy: 'slot' | 'highest_hp' | 'closest_full_charge' | 'danger';
      enemySlot?: 1 | 2 | 3;
    })
  | (JsonObject & {
      id: string;
      type: 'orderChange';
      starting: MemberRef;
      sub: MemberRef;
    })
  | (JsonObject & {
      id: string;
      type: 'shuffle';
      skillSource: 'master' | 'servant';
      actor?: MemberRef;
      skillSlot: 1 | 2 | 3;
      maxPerBattle?: number | null;
      maxPerWave?: number | null;
    })
  | (JsonObject & {
      id: string;
      type: 'pickCards';
      slots: [CardSlotRequirement, CardSlotRequirement, CardSlotRequirement];
      preferences?: CardPreference[];
      allowAutoFillEmptySlots?: boolean;
    })
  | (JsonObject & {
      id: string;
      type: 'callGroup';
      groupId: string;
      frequency?: 'always' | 'once_per_battle' | 'once_per_wave';
    })
  | (JsonObject & {
      id: string;
      type: 'waitState';
      targetState: string;
      maxRereads: number;
    })
  | (JsonObject & {
      id: string;
      type: 'waitNextTurn';
      maxTurns: number;
      cardPolicy: 'normal_auto' | 'pickCards';
      pickCards?: {
        slots: [CardSlotRequirement, CardSlotRequirement, CardSlotRequirement];
        preferences?: CardPreference[];
      };
    })
  | (JsonObject & {
      id: string;
      type: 'followUp';
      maxTurns: number;
      actions: ConditionalInstruction[];
      onLimitReached?: 'pause' | 'fallback';
      fallbackActions?: ConditionalInstruction[];
    })
  | (JsonObject & {
      id: string;
      type: 'assertOrPause';
      condition?: ConditionExpr;
      reason: string;
      action: 'pause' | 'stop_task';
    });

export type ConditionalActionGroup = JsonObject & {
  id: string;
  label?: string;
  actions: ConditionalInstruction[];
};

export type ConditionalTurnBlock = JsonObject & {
  id: string;
  wave: number;
  turn: number;
  actions: ConditionalInstruction[];
};

export type ConditionalBattlePlan = JsonObject & {
  version: 1;
  groups?: Record<string, ConditionalActionGroup>;
  turns: ConditionalTurnBlock[];
  maxTotalTurns?: number | null;
};

export type ConditionalBattlePlanState =
  | { kind: 'absent' }
  | { kind: 'ready'; value: ConditionalBattlePlan }
  | { kind: 'unsupported'; raw: JsonValue }
  | { kind: 'invalid'; field: string; raw: JsonValue };

export interface ObservedCard {
  /** Card screen position 0..4 (left to right). */
  position: number;
  /** Resolved owner instanceId, or null if ownership is unknown. */
  ownerInstanceId: string | null;
  color: CardColor;
  /** Clickable/usable state; null = unknown. */
  usable: boolean | null;
  effective?: boolean | null;
  immobilized?: boolean | null;
  critRate?: number | null;
}

export interface BattleProgressObservation {
  totalTurn: number | null;
  waveTurn: number | null;
  wave: number | null;
  justChangedWave: boolean | null;
  stillInPrevWave: boolean | null;
  followUpTurn: boolean | null;
}

export interface ExecutionLogObservation {
  executedGroups: Record<string, 'confirmed' | 'failed' | 'unknown'>;
  lastBranchHit: Record<string, string | null>;
  confirmedSkills: Record<string, 'confirmed' | 'failed' | 'unknown'>;
  followUpCount: number;
  shuffleCountBattle: number;
  shuffleCountWave: number;
}

export interface BattleObservationSnapshot {
  progress: BattleProgressObservation;
  roster: RosterSnapshot;
  orderChanged: boolean | null;
  /** Null when hand cards have not been read or cannot be observed. */
  cards: ObservedCard[] | null;
  /** Map of member instanceId -> NP clickable boolean (or null if unknown). */
  npUsable: Record<string, boolean | null>;
  executionLog: ExecutionLogObservation;
  bindings?: Record<string, string>;
  /** Optional hook called when an orderChange occurs during evaluation to update cards/npUsable (e.g. post-swap hand re-read). */
  onAfterOrderChange?: (state: {
    startingFrontSlot: number;
    subBackSlot: number;
    swappedOut: MemberInstance;
    swappedIn: MemberInstance;
    rosterAfter: RosterSnapshot;
  }) => { cards?: ObservedCard[] | null; npUsable?: Record<string, boolean | null> } | void;
}

export interface ConditionalValidationIssue {
  severity: 'error' | 'warning';
  code: string;
  instructionId?: string;
  path: string;
  detail?: string;
}

export interface CapabilityCheckResult {
  scope: ConditionCapabilityScope;
  supported: boolean;
  unsupportedConditions: {
    path: string;
    capabilityKey: string;
    priority: ConditionPriority | 'unknown';
    supportedIn: readonly ConditionCapabilityScope[];
  }[];
}

export type PickedCardChoice =
  | { kind: 'face'; position: number; card: ObservedCard }
  | { kind: 'np'; frontSlot: number; member: MemberInstance }
  | { kind: 'auto' };

export interface CardPickResult {
  ok: boolean;
  picks: PickedCardChoice[];
  reason?: string;
}

export interface ExecutedConditionalStep {
  instructionId: string;
  type: ConditionalInstruction['type'];
  detail?: Record<string, unknown>;
}

export interface TurnEvaluationResult {
  status: 'completed' | 'paused_unknown' | 'paused_error' | 'stopped';
  pauseReason?: string;
  branchHits: Record<string, string>;
  executedSteps: ExecutedConditionalStep[];
  pickedCards: PickedCardChoice[] | null;
  finalRoster: RosterSnapshot;
  finalBindings: Record<string, string>;
  executionLog: ExecutionLogObservation;
}

// ============================================================================
// Kleene Three-Valued Logic
// ============================================================================

export function triNot(value: TriBool): TriBool {
  if (value === 'true') return 'false';
  if (value === 'false') return 'true';
  return 'unknown';
}

export function triAnd(values: TriBool[]): TriBool {
  let sawUnknown = false;
  for (const v of values) {
    if (v === 'false') return 'false';
    if (v === 'unknown') sawUnknown = true;
  }
  return sawUnknown ? 'unknown' : 'true';
}

export function triOr(values: TriBool[]): TriBool {
  let sawUnknown = false;
  for (const v of values) {
    if (v === 'true') return 'true';
    if (v === 'unknown') sawUnknown = true;
  }
  return sawUnknown ? 'unknown' : 'false';
}

export function triFromBool(value: boolean | null | undefined): TriBool {
  if (value === true) return 'true';
  if (value === false) return 'false';
  return 'unknown';
}

// ============================================================================
// Schema Reader
// ============================================================================

const isObject = (v: unknown): v is JsonObject =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const isPosInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

const KNOWN_INSTRUCTION_TYPES = new Set([
  'readState',
  'branch',
  'selectBind',
  'useSkill',
  'masterSkill',
  'switchTarget',
  'orderChange',
  'shuffle',
  'pickCards',
  'callGroup',
  'waitState',
  'waitNextTurn',
  'followUp',
  'assertOrPause',
]);

function validateMemberRefShape(value: unknown): boolean {
  if (!isObject(value) || typeof value.kind !== 'string') return false;
  switch (value.kind) {
    case 'instance':
      return typeof value.instanceId === 'string' && value.instanceId.length > 0;
    case 'support':
      return true;
    case 'frontSlot':
      return value.slot === 1 || value.slot === 2 || value.slot === 3;
    case 'bound':
      return typeof value.key === 'string' && value.key.length > 0;
    default:
      return false;
  }
}

function validateCardSlotsShape(value: unknown, path: string): string | null {
  if (!Array.isArray(value) || value.length !== 3) return path;
  for (let i = 0; i < 3; i++) {
    const s = value[i];
    if (!isObject(s) || typeof s.kind !== 'string') return `${path}.${i}`;
    if ('member' in s && s.member !== undefined && !validateMemberRefShape(s.member)) {
      return `${path}.${i}.member`;
    }
    if ('colors' in s && s.colors !== undefined && (!Array.isArray(s.colors) || !s.colors.every((c) => typeof c === 'string'))) {
      return `${path}.${i}.colors`;
    }
  }
  return null;
}

function validateConditionShape(value: unknown, path: string): string | null {
  if (!isObject(value) || typeof value.kind !== 'string') return path;
  if (value.kind === 'atomic') {
    if (typeof value.subject !== 'string' || typeof value.attribute !== 'string' || typeof value.op !== 'string') {
      return path;
    }
    if ('member' in value && value.member !== undefined && !validateMemberRefShape(value.member)) {
      return `${path}.member`;
    }
    if ('members' in value && value.members !== undefined) {
      if (!Array.isArray(value.members) || !value.members.every(validateMemberRefShape)) {
        return `${path}.members`;
      }
    }
    return null;
  }
  if (value.kind === 'all' || value.kind === 'any') {
    if (!Array.isArray(value.items)) return `${path}.items`;
    for (let i = 0; i < value.items.length; i++) {
      const err = validateConditionShape(value.items[i], `${path}.items.${i}`);
      if (err) return err;
    }
    return null;
  }
  if (value.kind === 'not') {
    return validateConditionShape(value.item, `${path}.item`);
  }
  if (value.kind === 'quantifier') {
    if (
      !Array.isArray(value.candidates) ||
      !value.candidates.every(validateMemberRefShape) ||
      typeof value.mode !== 'string'
    ) {
      return path;
    }
    return validateConditionShape(value.predicate, `${path}.predicate`);
  }
  return path;
}

function validateInstructionListShape(list: unknown, path: string): string | null {
  if (!Array.isArray(list)) return path;
  for (let i = 0; i < list.length; i++) {
    const inst = list[i];
    const p = `${path}.${i}`;
    if (!isObject(inst) || typeof inst.id !== 'string' || !inst.id || typeof inst.type !== 'string' || !KNOWN_INSTRUCTION_TYPES.has(inst.type)) {
      return p;
    }
    if (inst.type === 'readState') {
      if (!Array.isArray(inst.fields) || !inst.fields.every((f) => typeof f === 'string')) {
        return `${p}.fields`;
      }
    } else if (inst.type === 'branch') {
      if (!Array.isArray(inst.cases)) return `${p}.cases`;
      for (let ci = 0; ci < inst.cases.length; ci++) {
        const c = inst.cases[ci];
        if (!isObject(c) || typeof c.id !== 'string' || !c.id) return `${p}.cases.${ci}`;
        const condErr = validateConditionShape(c.condition, `${p}.cases.${ci}.condition`);
        if (condErr) return condErr;
        const actErr = validateInstructionListShape(c.actions, `${p}.cases.${ci}.actions`);
        if (actErr) return actErr;
      }
      if ('elseActions' in inst && inst.elseActions !== undefined) {
        const err = validateInstructionListShape(inst.elseActions, `${p}.elseActions`);
        if (err) return err;
      }
      if ('onUnknown' in inst && inst.onUnknown !== undefined) {
        if (!isObject(inst.onUnknown)) return `${p}.onUnknown`;
        if ('actions' in inst.onUnknown && inst.onUnknown.actions !== undefined) {
          const err = validateInstructionListShape(inst.onUnknown.actions, `${p}.onUnknown.actions`);
          if (err) return err;
        }
      }
    } else if (inst.type === 'selectBind') {
      if (typeof inst.bindKey !== 'string' || !inst.bindKey) return `${p}.bindKey`;
      if ('candidates' in inst && inst.candidates !== undefined) {
        if (!Array.isArray(inst.candidates) || !inst.candidates.every(validateMemberRefShape)) {
          return `${p}.candidates`;
        }
      }
      if ('filter' in inst && inst.filter !== undefined) {
        const condErr = validateConditionShape(inst.filter, `${p}.filter`);
        if (condErr) return condErr;
      }
      if ('onEmpty' in inst && inst.onEmpty !== undefined) {
        const err = validateInstructionListShape(inst.onEmpty, `${p}.onEmpty`);
        if (err) return err;
      }
    } else if (inst.type === 'useSkill') {
      if (!validateMemberRefShape(inst.actor)) return `${p}.actor`;
      if (inst.skillSlot !== 1 && inst.skillSlot !== 2 && inst.skillSlot !== 3) return `${p}.skillSlot`;
      if ('target' in inst && inst.target !== null && inst.target !== undefined && !validateMemberRefShape(inst.target)) {
        return `${p}.target`;
      }
    } else if (inst.type === 'masterSkill') {
      if (inst.skillSlot !== 1 && inst.skillSlot !== 2 && inst.skillSlot !== 3) return `${p}.skillSlot`;
      if ('target' in inst && inst.target !== null && inst.target !== undefined && !validateMemberRefShape(inst.target)) {
        return `${p}.target`;
      }
    } else if (inst.type === 'orderChange') {
      if (!validateMemberRefShape(inst.starting)) return `${p}.starting`;
      if (!validateMemberRefShape(inst.sub)) return `${p}.sub`;
    } else if (inst.type === 'shuffle') {
      if ('actor' in inst && inst.actor !== undefined && !validateMemberRefShape(inst.actor)) {
        return `${p}.actor`;
      }
    } else if (inst.type === 'pickCards') {
      const slotsErr = validateCardSlotsShape(inst.slots, `${p}.slots`);
      if (slotsErr) return slotsErr;
    } else if (inst.type === 'callGroup') {
      if (typeof inst.groupId !== 'string' || !inst.groupId) return `${p}.groupId`;
    } else if (inst.type === 'waitNextTurn') {
      if ('pickCards' in inst && inst.pickCards !== undefined) {
        if (!isObject(inst.pickCards)) return `${p}.pickCards`;
        const slotsErr = validateCardSlotsShape(inst.pickCards.slots, `${p}.pickCards.slots`);
        if (slotsErr) return slotsErr;
      }
    } else if (inst.type === 'followUp') {
      const actErr = validateInstructionListShape(inst.actions, `${p}.actions`);
      if (actErr) return actErr;
      if ('fallbackActions' in inst && inst.fallbackActions !== undefined) {
        const err = validateInstructionListShape(inst.fallbackActions, `${p}.fallbackActions`);
        if (err) return err;
      }
    } else if (inst.type === 'assertOrPause') {
      if (typeof inst.reason !== 'string') return `${p}.reason`;
      if (inst.action !== 'pause' && inst.action !== 'stop_task') return `${p}.action`;
      if ('condition' in inst && inst.condition !== undefined) {
        const condErr = validateConditionShape(inst.condition, `${p}.condition`);
        if (condErr) return condErr;
      }
    }
  }
  return null;
}

export function readConditionalBattlePlan(raw: JsonValue | null | undefined): ConditionalBattlePlanState {
  if (raw === null || raw === undefined) return { kind: 'absent' };
  const cloned = structuredClone(raw);
  const invalid = (field: string): ConditionalBattlePlanState => ({ kind: 'invalid', field, raw: cloned });
  if (!isObject(cloned)) return invalid('conditionalBattle');
  if (!isPosInt(cloned.version)) return invalid('version');
  if (cloned.version !== CONDITIONAL_BATTLE_VERSION) return { kind: 'unsupported', raw: cloned };
  if (!Array.isArray(cloned.turns)) return invalid('turns');
  for (let i = 0; i < cloned.turns.length; i++) {
    const turn = cloned.turns[i];
    if (!isObject(turn) || typeof turn.id !== 'string' || !turn.id || !isPosInt(turn.wave) || !isPosInt(turn.turn)) {
      return invalid(`turns.${i}`);
    }
    const actErr = validateInstructionListShape(turn.actions, `turns.${i}.actions`);
    if (actErr) return invalid(actErr);
  }
  if ('groups' in cloned && cloned.groups !== undefined) {
    if (!isObject(cloned.groups)) return invalid('groups');
    for (const [k, g] of Object.entries(cloned.groups)) {
      if (!isObject(g) || typeof g.id !== 'string') {
        return invalid(`groups.${k}`);
      }
      const actErr = validateInstructionListShape(g.actions, `groups.${k}.actions`);
      if (actErr) return invalid(actErr);
    }
  }
  if ('maxTotalTurns' in cloned && cloned.maxTotalTurns !== null && !isPosInt(cloned.maxTotalTurns)) {
    return invalid('maxTotalTurns');
  }
  return { kind: 'ready', value: cloned as ConditionalBattlePlan };
}

// ============================================================================
// Reference & Condition Evaluation
// ============================================================================

function resolveMemberRefInstanceId(
  ref: MemberRef,
  roster: RosterSnapshot,
  bindings: Record<string, string>,
): string | null {
  switch (ref.kind) {
    case 'instance':
      return ref.instanceId;
    case 'support': {
      const all = [...roster.frontline, ...roster.backline, ...roster.retreated];
      return all.find((m) => m?.isSupport)?.instanceId ?? null;
    }
    case 'frontSlot':
      return roster.frontline[ref.slot - 1]?.instanceId ?? null;
    case 'bound':
      return bindings[ref.key] ?? null;
  }
}

function findMemberByInstanceId(roster: RosterSnapshot, instanceId: string): MemberInstance | null {
  for (const m of roster.frontline) if (m?.instanceId === instanceId) return m;
  for (const m of roster.backline) if (m?.instanceId === instanceId) return m;
  for (const m of roster.retreated) if (m.instanceId === instanceId) return m;
  return null;
}

function compareScalar(
  lhs: number | string | boolean | null | undefined,
  op: ComparisonOp,
  rhs: JsonValue | undefined,
  rhsMax?: number,
): TriBool {
  if (lhs === null || lhs === undefined) return 'unknown';
  if (op === 'in' || op === 'not_in') {
    if (!Array.isArray(rhs)) return 'unknown';
    const member = rhs.includes(lhs as JsonValue);
    return op === 'in' ? (member ? 'true' : 'false') : member ? 'false' : 'true';
  }
  if (op === 'eq') return lhs === rhs ? 'true' : 'false';
  if (op === 'neq') return lhs !== rhs ? 'true' : 'false';
  if (typeof lhs !== 'number' || typeof rhs !== 'number') return 'unknown';
  switch (op) {
    case 'gt': return lhs > rhs ? 'true' : 'false';
    case 'gte': return lhs >= rhs ? 'true' : 'false';
    case 'lt': return lhs < rhs ? 'true' : 'false';
    case 'lte': return lhs <= rhs ? 'true' : 'false';
    case 'between':
      if (typeof rhsMax !== 'number') return 'unknown';
      return lhs >= rhs && lhs <= rhsMax ? 'true' : 'false';
  }
}

function countCardsForCondition(
  cards: ObservedCard[] | null,
  ownerId: string | null,
  filterOwner: boolean,
  attr: string,
  colorArg?: 'buster' | 'arts' | 'quick',
  usableOnly = true,
): { count: number | null; hasUnknown: boolean } {
  if (!cards) return { count: null, hasUnknown: true };
  if (filterOwner && !ownerId) return { count: null, hasUnknown: true };

  let count = 0;
  let hasUnknown = false;

  for (const card of cards) {
    if (filterOwner) {
      if (card.ownerInstanceId === null) {
        hasUnknown = true;
        continue;
      }
      if (card.ownerInstanceId !== ownerId) continue;
    }

    if (attr === 'total') {
      count++;
      continue;
    }
    if (attr === 'usable') {
      if (card.usable === null) hasUnknown = true;
      else if (card.usable) count++;
      continue;
    }
    if (attr === 'immobilized') {
      if (card.immobilized === null || card.immobilized === undefined) hasUnknown = true;
      else if (card.immobilized) count++;
      continue;
    }

    if (usableOnly) {
      if (card.usable === null) {
        hasUnknown = true;
        continue;
      }
      if (!card.usable) continue;
    }

    if (attr === 'effective') {
      if (card.effective === null || card.effective === undefined) hasUnknown = true;
      else if (card.effective) count++;
      continue;
    }

    if (attr === 'buster' || attr === 'arts' || attr === 'quick') {
      if (card.color === 'unknown') hasUnknown = true;
      else if (card.color === attr) count++;
      continue;
    }

    if (attr === 'nonColor' && colorArg) {
      if (card.color === 'unknown') hasUnknown = true;
      else if (card.color !== colorArg) count++;
      continue;
    }
  }
  return { count, hasUnknown };
}

function evaluateCountBounds(
  definiteCount: number,
  unknownCount: number,
  op: ComparisonOp,
  rhs: JsonValue | undefined,
  rhsMax?: number,
): TriBool {
  if (unknownCount === 0) return compareScalar(definiteCount, op, rhs, rhsMax);
  if (typeof rhs !== 'number') return 'unknown';
  const minPossible = definiteCount;
  const maxPossible = definiteCount + unknownCount;
  switch (op) {
    case 'gte':
      if (minPossible >= rhs) return 'true';
      if (maxPossible < rhs) return 'false';
      return 'unknown';
    case 'gt':
      if (minPossible > rhs) return 'true';
      if (maxPossible <= rhs) return 'false';
      return 'unknown';
    case 'lte':
      if (maxPossible <= rhs) return 'true';
      if (minPossible > rhs) return 'false';
      return 'unknown';
    case 'lt':
      if (maxPossible < rhs) return 'true';
      if (minPossible >= rhs) return 'false';
      return 'unknown';
    case 'eq':
      if (rhs < minPossible || rhs > maxPossible) return 'false';
      return 'unknown';
    case 'neq':
      if (rhs < minPossible || rhs > maxPossible) return 'true';
      return 'unknown';
    case 'between':
      if (typeof rhsMax !== 'number') return 'unknown';
      if (minPossible >= rhs && maxPossible <= rhsMax) return 'true';
      if (maxPossible < rhs || minPossible > rhsMax) return 'false';
      return 'unknown';
    default:
      return 'unknown';
  }
}

function countCardsDetailed(
  cards: ObservedCard[] | null,
  ownerId: string | null,
  filterOwner: boolean,
  attr: string,
  colorArg?: 'buster' | 'arts' | 'quick',
  usableOnly = true,
): { definite: number; unknown: number } | null {
  if (!cards) return null;
  if (filterOwner && !ownerId) return null;
  let definite = 0;
  let unknown = 0;
  for (const card of cards) {
    let ownerState: TriBool = 'true';
    if (filterOwner) {
      if (card.ownerInstanceId === null) ownerState = 'unknown';
      else ownerState = card.ownerInstanceId === ownerId ? 'true' : 'false';
    }
    if (ownerState === 'false') continue;

    let matchState: TriBool = 'true';
    if (attr === 'total') {
      matchState = 'true';
    } else if (attr === 'usable') {
      matchState = triFromBool(card.usable);
    } else if (attr === 'immobilized') {
      matchState = triFromBool(card.immobilized);
    } else {
      const usableState: TriBool = usableOnly ? triFromBool(card.usable) : 'true';
      if (usableState === 'false') continue;
      let attrState: TriBool = 'unknown';
      if (attr === 'effective') attrState = triFromBool(card.effective);
      else if (attr === 'buster' || attr === 'arts' || attr === 'quick') {
        attrState = card.color === 'unknown' ? 'unknown' : card.color === attr ? 'true' : 'false';
      } else if (attr === 'nonColor' && colorArg) {
        attrState = card.color === 'unknown' ? 'unknown' : card.color !== colorArg ? 'true' : 'false';
      }
      matchState = triAnd([usableState, attrState]);
    }
    const combined = triAnd([ownerState, matchState]);
    if (combined === 'true') definite++;
    else if (combined === 'unknown') unknown++;
  }
  return { definite, unknown };
}

function readAtomicValue(
  cond: AtomicCondition,
  obs: BattleObservationSnapshot,
  bindings: Record<string, string>,
  attrOverride?: string,
): number | string | boolean | null {
  const attr = attrOverride ?? cond.attribute;
  switch (cond.subject) {
    case 'battle_progress': {
      const p = obs.progress;
      switch (attr) {
        case 'totalTurn': return p.totalTurn;
        case 'waveTurn': return p.waveTurn;
        case 'wave': return p.wave;
        case 'justChangedWave': return p.justChangedWave;
        case 'stillInPrevWave': return p.stillInPrevWave;
        case 'followUpTurn': return p.followUpTurn;
        default: return null;
      }
    }
    case 'ally_roster': {
      switch (attr) {
        case 'orderChanged': return obs.orderChanged;
        case 'backlineAvailable':
          return obs.roster.backline.some((m) => m !== null && m.isOccupied);
        case 'memberAtSlot': {
          const slot = cond.frontSlot;
          if (!slot) return null;
          return obs.roster.frontline[slot - 1]?.instanceId ?? null;
        }
        case 'memberOnFrontline': {
          if (!cond.member) return null;
          const id = resolveMemberRefInstanceId(cond.member, obs.roster, bindings);
          if (!id) return null;
          return obs.roster.frontline.some((m) => m?.instanceId === id);
        }
        case 'slotOf': {
          if (!cond.member) return null;
          const id = resolveMemberRefInstanceId(cond.member, obs.roster, bindings);
          if (!id) return null;
          const idx = obs.roster.frontline.findIndex((m) => m?.instanceId === id);
          return idx >= 0 ? idx + 1 : null;
        }
        case 'isSupport': {
          if (!cond.member) return null;
          const id = resolveMemberRefInstanceId(cond.member, obs.roster, bindings);
          if (!id) return null;
          const member = findMemberByInstanceId(obs.roster, id);
          return member ? member.isSupport : null;
        }
        default: return null;
      }
    }
    case 'np': {
      switch (attr) {
        case 'memberNpUsable': {
          if (!cond.member) return null;
          const id = resolveMemberRefInstanceId(cond.member, obs.roster, bindings);
          if (!id) return null;
          if (!(id in obs.npUsable)) return null;
          return obs.npUsable[id];
        }
        case 'usableNpCount': {
          let count = 0;
          for (const member of obs.roster.frontline) {
            if (!member || !member.isOccupied) continue;
            const state = obs.npUsable[member.instanceId];
            if (state === null || state === undefined) return null;
            if (state) count++;
          }
          return count;
        }
        case 'canChainOrderedNp': {
          if (!cond.members || cond.members.length === 0) return false;
          const seen = new Set<string>();
          let sawUnknown = false;
          for (const ref of cond.members) {
            const id = resolveMemberRefInstanceId(ref, obs.roster, bindings);
            if (!id || seen.has(id)) return false;
            seen.add(id);
            const onFront = obs.roster.frontline.some((m) => m?.instanceId === id);
            if (!onFront) return false;
            const usable = obs.npUsable[id];
            if (usable === false) return false;
            if (usable === null || usable === undefined) sawUnknown = true;
          }
          return sawUnknown ? null : true;
        }
        default: return null;
      }
    }
    case 'execution_log': {
      const log = obs.executionLog;
      switch (attr) {
        case 'groupExecuted': {
          if (!cond.groupId) return null;
          const status = log.executedGroups[cond.groupId];
          if (status === 'unknown') return null;
          return status === 'confirmed';
        }
        case 'lastBranchHit': {
          if (!cond.branchId) return null;
          return log.lastBranchHit[cond.branchId] ?? null;
        }
        case 'skillConfirmed': {
          if (!cond.actionId) return null;
          const status = log.confirmedSkills[cond.actionId];
          if (status === 'unknown') return null;
          return status === 'confirmed';
        }
        case 'followUpCount':
          return log.followUpCount;
        default:
          return null;
      }
    }
    default:
      return null;
  }
}

export function evaluateCondition(
  expr: ConditionExpr,
  obs: BattleObservationSnapshot,
  bindings: Record<string, string> = {},
): TriBool {
  switch (expr.kind) {
    case 'all':
      return triAnd(expr.items.map((item) => evaluateCondition(item, obs, bindings)));
    case 'any':
      return triOr(expr.items.map((item) => evaluateCondition(item, obs, bindings)));
    case 'not':
      return triNot(evaluateCondition(expr.item, obs, bindings));
    case 'quantifier': {
      const candidates = expr.candidates;
      if (candidates.length === 0) {
        if (expr.mode === 'exists') return 'false';
        if (expr.mode === 'forAll') return expr.emptySetPolicy ?? 'unknown';
        return compareScalar(0, expr.op ?? 'eq', expr.value, expr.valueMax);
      }
      const bindAs = expr.bindAs ?? '$candidate';
      const results = candidates.map((candidate) => {
        const id = resolveMemberRefInstanceId(candidate, obs.roster, bindings);
        if (!id) return 'unknown' as TriBool;
        return evaluateCondition(expr.predicate, obs, { ...bindings, [bindAs]: id });
      });
      if (expr.mode === 'exists') return triOr(results);
      if (expr.mode === 'forAll') return triAnd(results);
      const definite = results.filter((r) => r === 'true').length;
      const unknown = results.filter((r) => r === 'unknown').length;
      return evaluateCountBounds(definite, unknown, expr.op ?? 'gte', expr.value, expr.valueMax);
    }
    case 'atomic': {
      if (expr.subject === 'command_cards') {
        if (!obs.cards) return 'unknown';
        const usableOnly = expr.usableOnly ?? true;
        if (expr.attribute === 'sameServantChain') {
          const ownerId = expr.member
            ? resolveMemberRefInstanceId(expr.member, obs.roster, bindings)
            : null;
          if (!ownerId) return 'unknown';
          const detail = countCardsDetailed(obs.cards, ownerId, true, 'usable', undefined, true);
          if (!detail) return 'unknown';
          const tri = evaluateCountBounds(detail.definite, detail.unknown, 'gte', 3);
          return expr.op === 'eq' && expr.value === false ? triNot(tri) : tri;
        }
        if (expr.attribute === 'colorChain') {
          if (!expr.color) return 'unknown';
          const ownerId = expr.member
            ? resolveMemberRefInstanceId(expr.member, obs.roster, bindings)
            : null;
          const detail = countCardsDetailed(obs.cards, ownerId, Boolean(expr.member), expr.color, undefined, usableOnly);
          if (!detail) return 'unknown';
          const tri = evaluateCountBounds(detail.definite, detail.unknown, 'gte', 3);
          return expr.op === 'eq' && expr.value === false ? triNot(tri) : tri;
        }
        const ownerId = expr.member
          ? resolveMemberRefInstanceId(expr.member, obs.roster, bindings)
          : null;
        if (expr.compareAttribute) {
          const left = countCardsForCondition(obs.cards, ownerId, Boolean(expr.member), expr.attribute, expr.color, usableOnly);
          const right = countCardsForCondition(obs.cards, ownerId, Boolean(expr.member), expr.compareAttribute, expr.color, usableOnly);
          if (left.hasUnknown || right.hasUnknown || left.count === null || right.count === null) {
            return 'unknown';
          }
          return compareScalar(left.count, expr.op, right.count);
        }
        const detail = countCardsDetailed(
          obs.cards,
          ownerId,
          Boolean(expr.member),
          expr.attribute,
          expr.color,
          usableOnly,
        );
        if (!detail) return 'unknown';
        return evaluateCountBounds(detail.definite, detail.unknown, expr.op, expr.value, expr.valueMax);
      }

      const lhs = readAtomicValue(expr, obs, bindings);
      if (expr.compareAttribute) {
        const rhs = readAtomicValue(expr, obs, bindings, expr.compareAttribute);
        if (rhs === null) return 'unknown';
        return compareScalar(lhs, expr.op, rhs);
      }
      return compareScalar(lhs, expr.op, expr.value, expr.valueMax);
    }
  }
}

// ============================================================================
// Exact 3-Card Assignment Solver (No Partial Clicks, Distinct Positions)
// ============================================================================

function preferenceScore(card: ObservedCard, preferences: CardPreference[]): number {
  let score = 0;
  const weightBase = preferences.length + 1;
  for (let i = 0; i < preferences.length; i++) {
    const pref = preferences[i];
    const weight = Math.pow(10, weightBase - i);
    if (pref === 'buster' && card.color === 'buster') score += weight;
    else if (pref === 'arts' && card.color === 'arts') score += weight;
    else if (pref === 'quick' && card.color === 'quick') score += weight;
    else if (pref === 'effective' && card.effective === true) score += weight;
    else if (pref === 'crit' && typeof card.critRate === 'number') score += (card.critRate / 100) * weight;
  }
  // Stable left-to-right tiebreaker (lower position = higher score).
  return score - card.position * 0.001;
}

export function solveCardPick(
  slots: [CardSlotRequirement, CardSlotRequirement, CardSlotRequirement],
  obs: BattleObservationSnapshot,
  bindings: Record<string, string>,
  preferences: CardPreference[] = ['left_to_right'],
): CardPickResult {
  const needsFaceCards = slots.some((s) => s.kind === 'face');
  if (needsFaceCards && !obs.cards) {
    return { ok: false, picks: [], reason: 'cards_unobserved' };
  }

  // Build candidate list for each of the 3 card slots.
  const candidatesPerSlot: PickedCardChoice[][] = [];
  for (let i = 0; i < 3; i++) {
    const req = slots[i];
    if (req.kind === 'auto') {
      candidatesPerSlot.push([{ kind: 'auto' }]);
      continue;
    }
    if (req.kind === 'np') {
      if (!req.member) return { ok: false, picks: [], reason: `slot_${i + 1}_missing_np_member` };
      const id = resolveMemberRefInstanceId(req.member, obs.roster, bindings);
      if (!id) return { ok: false, picks: [], reason: `slot_${i + 1}_unresolved_np_member` };
      const frontSlot = obs.roster.frontline.findIndex((m) => m?.instanceId === id);
      if (frontSlot < 0) return { ok: false, picks: [], reason: `slot_${i + 1}_np_member_not_on_frontline` };
      const member = obs.roster.frontline[frontSlot]!;
      if (member.isSupport && !member.identityKnown) {
        return { ok: false, picks: [], reason: 'unspecified_support_np' };
      }
      const npReady = obs.npUsable[id];
      if (npReady !== true) {
        return { ok: false, picks: [], reason: npReady === false ? 'np_not_usable' : 'np_usability_unknown' };
      }
      candidatesPerSlot.push([{ kind: 'np', frontSlot, member }]);
      continue;
    }

    // Face card requirement: strict distinct position matching, never treat unknown color/owner/usable as matching!
    const requiredOwnerId = req.member
      ? resolveMemberRefInstanceId(req.member, obs.roster, bindings)
      : null;
    if (req.member && !requiredOwnerId) {
      return { ok: false, picks: [], reason: `slot_${i + 1}_unresolved_card_member` };
    }
    if (requiredOwnerId) {
      const member = findMemberByInstanceId(obs.roster, requiredOwnerId);
      if (member?.isSupport && !member.identityKnown) {
        return { ok: false, picks: [], reason: 'unspecified_support_card' };
      }
    }
    const matching = (obs.cards ?? [])
      .filter((card) => {
        if (card.usable !== true) return false;
        if (requiredOwnerId && card.ownerInstanceId !== requiredOwnerId) return false;
        if (req.colors && req.colors.length > 0) {
          if (card.color === 'unknown' || !req.colors.includes(card.color)) return false;
        }
        if (req.excludeColor) {
          // Unknown color can NEVER count as non-Quick / non-X!
          if (card.color === 'unknown' || card.color === req.excludeColor) return false;
        }
        if (req.requireEffective && card.effective !== true) return false;
        return true;
      })
      .sort((a, b) => preferenceScore(b, preferences) - preferenceScore(a, preferences))
      .map((card): PickedCardChoice => ({ kind: 'face', position: card.position, card }));

    if (matching.length === 0) {
      return { ok: false, picks: [], reason: `slot_${i + 1}_no_matching_card` };
    }
    candidatesPerSlot.push(matching);
  }

  // Global backtracking search across 3 slots enforcing distinct face positions and distinct NP members.
  let bestPicks: PickedCardChoice[] | null = null;
  let bestScore = -Infinity;

  const pickKey = (choice: PickedCardChoice): string | null =>
    choice.kind === 'face'
      ? `face:${choice.position}`
      : choice.kind === 'np'
        ? `np:${choice.member.instanceId}`
        : null;

  const used = new Set<string>();
  const current: PickedCardChoice[] = [];

  const search = (depth: number, scoreAcc: number) => {
    if (depth === 3) {
      if (scoreAcc > bestScore) {
        bestScore = scoreAcc;
        bestPicks = [...current];
      }
      return;
    }
    for (const candidate of candidatesPerSlot[depth]) {
      const key = pickKey(candidate);
      if (key && used.has(key)) continue;
      if (key) used.add(key);
      current.push(candidate);
      const delta = candidate.kind === 'face' ? preferenceScore(candidate.card, preferences) : 0;
      search(depth + 1, scoreAcc + delta);
      current.pop();
      if (key) used.delete(key);
    }
  };

  search(0, 0);
  if (!bestPicks) {
    return { ok: false, picks: [], reason: 'no_distinct_card_assignment' };
  }
  return { ok: true, picks: bestPicks };
}

// ============================================================================
// Capability Checker & Static / Path-Convergence Validator
// ============================================================================

function collectConditionCapabilities(
  expr: ConditionExpr,
  path: string,
  out: { path: string; capabilityKey: string }[],
): void {
  switch (expr.kind) {
    case 'all':
    case 'any':
      expr.items.forEach((item, i) => collectConditionCapabilities(item, `${path}.${expr.kind}.${i}`, out));
      break;
    case 'not':
      collectConditionCapabilities(expr.item, `${path}.not`, out);
      break;
    case 'quantifier':
      collectConditionCapabilities(expr.predicate, `${path}.predicate`, out);
      break;
    case 'atomic':
      out.push({ path, capabilityKey: `${expr.subject}.${expr.attribute}` });
      if (expr.compareAttribute) {
        out.push({ path: `${path}.compareAttribute`, capabilityKey: `${expr.subject}.${expr.compareAttribute}` });
      }
      break;
  }
}

function walkInstructionsForConditions(
  instructions: ConditionalInstruction[],
  path: string,
  out: { path: string; capabilityKey: string }[],
): void {
  instructions.forEach((inst, i) => {
    const p = `${path}.${i}(${inst.id})`;
    if (inst.type === 'branch') {
      inst.cases.forEach((c, ci) => {
        collectConditionCapabilities(c.condition, `${p}.cases.${ci}`, out);
        walkInstructionsForConditions(c.actions, `${p}.cases.${ci}.actions`, out);
      });
      if (inst.elseActions) walkInstructionsForConditions(inst.elseActions, `${p}.else`, out);
      if (inst.onUnknown?.actions) walkInstructionsForConditions(inst.onUnknown.actions, `${p}.onUnknown`, out);
    } else if (inst.type === 'selectBind') {
      if (inst.filter) collectConditionCapabilities(inst.filter, `${p}.filter`, out);
      if (inst.onEmpty) walkInstructionsForConditions(inst.onEmpty, `${p}.onEmpty`, out);
    } else if (inst.type === 'followUp') {
      walkInstructionsForConditions(inst.actions, `${p}.actions`, out);
      if (inst.fallbackActions) walkInstructionsForConditions(inst.fallbackActions, `${p}.fallback`, out);
    } else if (inst.type === 'assertOrPause' && inst.condition) {
      collectConditionCapabilities(inst.condition, `${p}.condition`, out);
    }
  });
}

export function checkConditionalPlanCapabilities(
  plan: ConditionalBattlePlan,
  scope: ConditionCapabilityScope,
): CapabilityCheckResult {
  const used: { path: string; capabilityKey: string }[] = [];
  plan.turns.forEach((turn, i) =>
    walkInstructionsForConditions(turn.actions, `turns.${i}`, used),
  );
  if (plan.groups) {
    for (const [id, group] of Object.entries(plan.groups)) {
      walkInstructionsForConditions(group.actions, `groups.${id}`, used);
    }
  }
  const unsupportedConditions: CapabilityCheckResult['unsupportedConditions'] = [];
  for (const item of used) {
    const meta = CONDITION_CAPABILITIES[item.capabilityKey];
    if (!meta) {
      unsupportedConditions.push({
        path: item.path,
        capabilityKey: item.capabilityKey,
        priority: 'unknown',
        supportedIn: [],
      });
    } else if (!meta.supportedIn.includes(scope)) {
      unsupportedConditions.push({
        path: item.path,
        capabilityKey: item.capabilityKey,
        priority: meta.priority,
        supportedIn: meta.supportedIn,
      });
    }
  }
  return {
    scope,
    supported: unsupportedConditions.length === 0,
    unsupportedConditions,
  };
}

interface SymbolicPathState {
  endedByPickCards: boolean;
  boundKeys: Set<string>;
  frontlineIds: Set<string> | null;
}

function clonePath(p: SymbolicPathState): SymbolicPathState {
  return {
    endedByPickCards: p.endedByPickCards,
    boundKeys: new Set(p.boundKeys),
    frontlineIds: p.frontlineIds ? new Set(p.frontlineIds) : null,
  };
}

function validateConditionExpr(
  expr: ConditionExpr,
  path: string,
  instructionId: string,
  issues: ConditionalValidationIssue[],
): void {
  switch (expr.kind) {
    case 'all':
    case 'any':
      expr.items.forEach((item, i) => validateConditionExpr(item, `${path}.${expr.kind}.${i}`, instructionId, issues));
      break;
    case 'not':
      validateConditionExpr(expr.item, `${path}.not`, instructionId, issues);
      break;
    case 'quantifier':
      if (expr.mode === 'forAll' && !expr.emptySetPolicy) {
        issues.push({
          severity: 'error',
          code: 'forall_missing_empty_set_policy',
          instructionId,
          path,
        });
      }
      validateConditionExpr(expr.predicate, `${path}.predicate`, instructionId, issues);
      break;
    case 'atomic':
      break;
  }
}

function collectReferencedBoundKeys(expr: ConditionExpr | undefined, keys: Set<string>): void {
  if (!expr) return;
  switch (expr.kind) {
    case 'all':
    case 'any':
      expr.items.forEach((i) => collectReferencedBoundKeys(i, keys));
      break;
    case 'not':
      collectReferencedBoundKeys(expr.item, keys);
      break;
    case 'quantifier':
      expr.candidates.forEach((c) => { if (c.kind === 'bound') keys.add(c.key); });
      collectReferencedBoundKeys(expr.predicate, keys);
      if (expr.bindAs) keys.delete(expr.bindAs);
      else keys.delete('$candidate');
      break;
    case 'atomic':
      if (expr.member?.kind === 'bound') keys.add(expr.member.key);
      expr.members?.forEach((m) => { if (m.kind === 'bound') keys.add(m.key); });
      break;
  }
}

function referencedRefsForInstruction(inst: ConditionalInstruction): MemberRef[] {
  switch (inst.type) {
    case 'useSkill':
      return [inst.actor, ...(inst.target ? [inst.target] : [])];
    case 'masterSkill':
      return inst.target ? [inst.target] : [];
    case 'orderChange':
      return [inst.starting, inst.sub];
    case 'pickCards':
      return inst.slots.flatMap((s) => (s.member ? [s.member] : []));
    case 'shuffle':
      return inst.actor ? [inst.actor] : [];
    default:
      return [];
  }
}

export function validateConditionalBattlePlan(
  plan: ConditionalBattlePlan,
  formation?: Formation | null,
  slotMeta?: PartySlotMeta[] | null,
): ConditionalValidationIssue[] {
  const issues: ConditionalValidationIssue[] = [];
  const groups = plan.groups ?? {};
  const initialRoster = formation ? buildFormationRoster(formation, slotMeta) : null;
  const initialFrontIds = initialRoster
    ? new Set(initialRoster.frontline.filter((m): m is MemberInstance => !!m && m.isOccupied).map((m) => m.instanceId))
    : null;

  // 1. Static cycle detection in groups.
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const checkGroupCycles = (groupId: string, stack: string[]) => {
    if (visiting.has(groupId)) {
      issues.push({
        severity: 'error',
        code: 'recursive_group_call',
        path: `groups.${groupId}`,
        detail: [...stack, groupId].join(' -> '),
      });
      return;
    }
    if (visited.has(groupId)) return;
    const group = groups[groupId];
    if (!group) return;
    visiting.add(groupId);
    const scanCalls = (list: ConditionalInstruction[]) => {
      for (const inst of list) {
        if (inst.type === 'callGroup') {
          if (!groups[inst.groupId]) {
            issues.push({
              severity: 'error',
              code: 'missing_group',
              instructionId: inst.id,
              path: `groups.${groupId}.${inst.id}`,
              detail: inst.groupId,
            });
          } else {
            checkGroupCycles(inst.groupId, [...stack, groupId]);
          }
        } else if (inst.type === 'branch') {
          inst.cases.forEach((c) => scanCalls(c.actions));
          if (inst.elseActions) scanCalls(inst.elseActions);
          if (inst.onUnknown?.actions) scanCalls(inst.onUnknown.actions);
        } else if (inst.type === 'selectBind' && inst.onEmpty) {
          scanCalls(inst.onEmpty);
        } else if (inst.type === 'followUp') {
          scanCalls(inst.actions);
          if (inst.fallbackActions) scanCalls(inst.fallbackActions);
        }
      }
    };
    scanCalls(group.actions);
    visiting.delete(groupId);
    visited.add(groupId);
  };
  for (const groupId of Object.keys(groups)) checkGroupCycles(groupId, []);

  // 2. Per-turn symbolic path-convergence & reachability check.
  const validateList = (
    instructions: ConditionalInstruction[],
    paths: SymbolicPathState[],
    basePath: string,
    callStack: Set<string>,
  ): SymbolicPathState[] => {
    let activePaths = paths.map(clonePath);

    for (let i = 0; i < instructions.length; i++) {
      const inst = instructions[i];
      const p = `${basePath}.${i}(${inst.id})`;

      // Any step executed when ALL active paths have already ended by pickCards is unreachable!
      const surviving = activePaths.filter((st) => !st.endedByPickCards);
      if (surviving.length === 0) {
        issues.push({
          severity: 'error',
          code: 'unreachable_after_pick_cards',
          instructionId: inst.id,
          path: p,
        });
        continue;
      }

      // Check bound key references across all surviving paths at merge points.
      const neededBoundKeys = new Set<string>();
      for (const ref of referencedRefsForInstruction(inst)) {
        if (ref.kind === 'bound') neededBoundKeys.add(ref.key);
      }
      if (inst.type === 'branch') {
        inst.cases.forEach((c) => collectReferencedBoundKeys(c.condition, neededBoundKeys));
      } else if (inst.type === 'assertOrPause') {
        collectReferencedBoundKeys(inst.condition, neededBoundKeys);
      }
      for (const key of neededBoundKeys) {
        if (surviving.some((st) => !st.boundKeys.has(key))) {
          issues.push({
            severity: 'error',
            code: 'unbound_ref_on_merge_path',
            instructionId: inst.id,
            path: p,
            detail: key,
          });
        }
      }

      // Check frontline presence across surviving merge paths for direct instance actors/cards.
      const frontlineRequiredIds: string[] = [];
      if (inst.type === 'useSkill' && inst.actor.kind === 'instance') {
        frontlineRequiredIds.push(inst.actor.instanceId);
      } else if (inst.type === 'pickCards') {
        for (const s of inst.slots) {
          if (s.kind !== 'auto' && s.member?.kind === 'instance') {
            frontlineRequiredIds.push(s.member.instanceId);
          }
        }
      }
      for (const instanceId of frontlineRequiredIds) {
        if (surviving.some((st) => st.frontlineIds !== null && !st.frontlineIds.has(instanceId))) {
          issues.push({
            severity: 'error',
            code: 'member_not_on_frontline_on_merge_path',
            instructionId: inst.id,
            path: p,
            detail: instanceId,
          });
        }
      }

      switch (inst.type) {
        case 'waitState':
          if (!isPosInt(inst.maxRereads)) {
            issues.push({ severity: 'error', code: 'invalid_wait_limit', instructionId: inst.id, path: p });
          }
          break;
        case 'waitNextTurn':
          if (!isPosInt(inst.maxTurns)) {
            issues.push({ severity: 'error', code: 'invalid_wait_limit', instructionId: inst.id, path: p });
          }
          if (inst.cardPolicy !== 'normal_auto' && inst.cardPolicy !== 'pickCards') {
            issues.push({ severity: 'error', code: 'missing_wait_card_policy', instructionId: inst.id, path: p });
          }
          break;
        case 'followUp':
          if (!isPosInt(inst.maxTurns)) {
            issues.push({ severity: 'error', code: 'invalid_followup_limit', instructionId: inst.id, path: p });
          }
          validateList(inst.actions, surviving, `${p}.actions`, callStack);
          if (inst.fallbackActions) {
            validateList(inst.fallbackActions, surviving, `${p}.fallback`, callStack);
          }
          break;
        case 'selectBind': {
          if (inst.filter) validateConditionExpr(inst.filter, `${p}.filter`, inst.id, issues);
          const nextPaths: SymbolicPathState[] = [];
          // Bound path
          for (const st of surviving) {
            const bound = clonePath(st);
            bound.boundKeys.add(inst.bindKey);
            nextPaths.push(bound);
          }
          // Empty fallback path (if provided)
          if (inst.onEmpty && inst.onEmpty.length > 0) {
            nextPaths.push(...validateList(inst.onEmpty, surviving, `${p}.onEmpty`, callStack));
          }
          activePaths = [...activePaths.filter((st) => st.endedByPickCards), ...nextPaths];
          break;
        }
        case 'orderChange': {
          for (const st of surviving) {
            if (st.frontlineIds) {
              if (inst.starting.kind === 'instance') st.frontlineIds.delete(inst.starting.instanceId);
              if (inst.sub.kind === 'instance') st.frontlineIds.add(inst.sub.instanceId);
            }
          }
          break;
        }
        case 'pickCards': {
          for (const st of surviving) st.endedByPickCards = true;
          break;
        }
        case 'callGroup': {
          if (!groups[inst.groupId]) {
            issues.push({ severity: 'error', code: 'missing_group', instructionId: inst.id, path: p, detail: inst.groupId });
          } else if (callStack.has(inst.groupId)) {
            issues.push({ severity: 'error', code: 'recursive_group_call', instructionId: inst.id, path: p, detail: inst.groupId });
          } else {
            const nextStack = new Set(callStack);
            nextStack.add(inst.groupId);
            const afterGroup = validateList(groups[inst.groupId].actions, surviving, `${p}->group(${inst.groupId})`, nextStack);
            activePaths = [...activePaths.filter((st) => st.endedByPickCards), ...afterGroup];
          }
          break;
        }
        case 'branch': {
          const merged: SymbolicPathState[] = [...activePaths.filter((st) => st.endedByPickCards)];
          inst.cases.forEach((c, ci) => {
            validateConditionExpr(c.condition, `${p}.cases.${ci}`, inst.id, issues);
            merged.push(...validateList(c.actions, surviving, `${p}.cases.${ci}.actions`, callStack));
          });
          if (inst.elseActions) {
            merged.push(...validateList(inst.elseActions, surviving, `${p}.else`, callStack));
          } else {
            // Fallthrough path when no case matched and no elseActions provided.
            merged.push(...surviving.map(clonePath));
          }
          if (inst.onUnknown?.policy === 'fallback' && inst.onUnknown.actions) {
            merged.push(...validateList(inst.onUnknown.actions, surviving, `${p}.onUnknown`, callStack));
          }
          activePaths = merged;
          break;
        }
        case 'assertOrPause':
          if (inst.condition) validateConditionExpr(inst.condition, `${p}.condition`, inst.id, issues);
          break;
        default:
          break;
      }
    }
    return activePaths;
  };

  plan.turns.forEach((turn, idx) => {
    validateList(
      turn.actions,
      [{ endedByPickCards: false, boundKeys: new Set(), frontlineIds: initialFrontIds ? new Set(initialFrontIds) : null }],
      `turns.${idx}(${turn.id})`,
      new Set(),
    );
  });

  return issues;
}

// ============================================================================
// Deterministic Single-Turn Evaluator
// ============================================================================

export function evaluateConditionalTurn(
  plan: ConditionalBattlePlan,
  turnIndex: number,
  initialObs: BattleObservationSnapshot,
): TurnEvaluationResult {
  const turn = plan.turns[turnIndex];
  const obs: BattleObservationSnapshot = {
    ...initialObs,
    progress: { ...initialObs.progress },
    roster: {
      frontline: initialObs.roster.frontline.map((m) => (m ? { ...m } : null)),
      backline: initialObs.roster.backline.map((m) => (m ? { ...m } : null)),
      retreated: initialObs.roster.retreated.map((m) => ({ ...m })),
    },
    cards: initialObs.cards ? initialObs.cards.map((c) => ({ ...c })) : null,
    npUsable: { ...initialObs.npUsable },
    executionLog: {
      executedGroups: { ...initialObs.executionLog.executedGroups },
      lastBranchHit: { ...initialObs.executionLog.lastBranchHit },
      confirmedSkills: { ...initialObs.executionLog.confirmedSkills },
      followUpCount: initialObs.executionLog.followUpCount,
      shuffleCountBattle: initialObs.executionLog.shuffleCountBattle,
      shuffleCountWave: initialObs.executionLog.shuffleCountWave,
    },
  };
  const bindings: Record<string, string> = { ...(initialObs.bindings ?? {}) };
  const branchHits: Record<string, string> = {};
  const executedSteps: ExecutedConditionalStep[] = [];
  let pickedCards: PickedCardChoice[] | null = null;
  let status: TurnEvaluationResult['status'] = 'completed';
  let pauseReason: string | undefined;
  let turnEnded = false;

  if (!turn) {
    return {
      status: 'paused_error',
      pauseReason: 'missing_turn_block',
      branchHits,
      executedSteps,
      pickedCards,
      finalRoster: obs.roster,
      finalBindings: bindings,
      executionLog: obs.executionLog,
    };
  }

  const runList = (instructions: ConditionalInstruction[]): void => {
    for (const inst of instructions) {
      if (status !== 'completed' || turnEnded) return;
      switch (inst.type) {
        case 'readState': {
          executedSteps.push({ instructionId: inst.id, type: 'readState', detail: { fields: inst.fields } });
          break;
        }
        case 'branch': {
          let handled = false;
          for (const c of inst.cases) {
            const tri = evaluateCondition(c.condition, obs, bindings);
            if (tri === 'true') {
              branchHits[inst.id] = c.id;
              obs.executionLog.lastBranchHit[inst.id] = c.id;
              executedSteps.push({ instructionId: inst.id, type: 'branch', detail: { hit: c.id } });
              runList(c.actions);
              handled = true;
              break;
            }
            if (tri === 'unknown') {
              branchHits[inst.id] = 'onUnknown';
              obs.executionLog.lastBranchHit[inst.id] = 'onUnknown';
              executedSteps.push({ instructionId: inst.id, type: 'branch', detail: { hit: 'onUnknown', unknownCase: c.id } });
              const handler = inst.onUnknown ?? { policy: 'pause' as const };
              if (handler.policy === 'fallback' && handler.actions) {
                runList(handler.actions);
              } else {
                status = 'paused_unknown';
                pauseReason = `branch_${inst.id}_case_${c.id}_unknown`;
              }
              handled = true;
              break;
            }
          }
          if (!handled) {
            branchHits[inst.id] = 'else';
            obs.executionLog.lastBranchHit[inst.id] = 'else';
            executedSteps.push({ instructionId: inst.id, type: 'branch', detail: { hit: 'else' } });
            if (inst.elseActions) runList(inst.elseActions);
          }
          break;
        }
        case 'selectBind': {
          const pool = inst.candidates ?? obs.roster.frontline
            .filter((m): m is MemberInstance => !!m && m.isOccupied)
            .map((m): MemberRef => ({ kind: 'instance', instanceId: m.instanceId }));
          const matchingIds: string[] = [];
          for (const ref of pool) {
            const id = resolveMemberRefInstanceId(ref, obs.roster, bindings);
            if (!id) continue;
            if (inst.filter) {
              const tri = evaluateCondition(inst.filter, obs, { ...bindings, $candidate: id });
              if (tri === 'unknown') {
                status = 'paused_unknown';
                pauseReason = `selectBind_${inst.id}_filter_unknown`;
                return;
              }
              if (tri !== 'true') continue;
            }
            matchingIds.push(id);
          }
          if (matchingIds.length === 0) {
            if (inst.onEmpty) runList(inst.onEmpty);
            else {
              status = 'paused_error';
              pauseReason = `selectBind_${inst.id}_empty`;
            }
          } else {
            let chosen = matchingIds[0];
            if (inst.sortBy) {
              const metricVal = (id: string): number => {
                if (inst.sortBy!.metric === 'slot') {
                  const idx = obs.roster.frontline.findIndex((m) => m?.instanceId === id);
                  return idx >= 0 ? idx + 1 : 99;
                }
                const colorMap = {
                  usable_buster: 'buster',
                  usable_arts: 'arts',
                  usable_quick: 'quick',
                  usable_total: 'usable',
                } as const;
                const attr = colorMap[inst.sortBy!.metric];
                const d = countCardsDetailed(obs.cards, id, true, attr, undefined, true);
                return d?.definite ?? -1;
              };
              const dir = inst.sortBy.order === 'desc' ? -1 : 1;
              matchingIds.sort((a, b) => {
                const diff = (metricVal(a) - metricVal(b)) * dir;
                if (diff !== 0) return diff;
                if (inst.tieBreakInstanceIds) {
                  const ia = inst.tieBreakInstanceIds.indexOf(a);
                  const ib = inst.tieBreakInstanceIds.indexOf(b);
                  return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
                }
                return 0;
              });
              chosen = matchingIds[0];
            }
            bindings[inst.bindKey] = chosen;
            executedSteps.push({ instructionId: inst.id, type: 'selectBind', detail: { bindKey: inst.bindKey, instanceId: chosen } });
          }
          break;
        }
        case 'orderChange': {
          const startId = resolveMemberRefInstanceId(inst.starting, obs.roster, bindings);
          const subId = resolveMemberRefInstanceId(inst.sub, obs.roster, bindings);
          const frontIdx = startId ? obs.roster.frontline.findIndex((m) => m?.instanceId === startId) : -1;
          const backIdx = subId ? obs.roster.backline.findIndex((m) => m?.instanceId === subId) : -1;
          if (frontIdx < 0 || backIdx < 0) {
            status = 'paused_error';
            pauseReason = `orderChange_${inst.id}_invalid_members`;
            return;
          }
          const swappedOut = obs.roster.frontline[frontIdx]!;
          const swappedIn = obs.roster.backline[backIdx]!;
          obs.roster.frontline[frontIdx] = swappedIn;
          obs.roster.backline[backIdx] = swappedOut;
          obs.orderChanged = true;
          executedSteps.push({
            instructionId: inst.id,
            type: 'orderChange',
            detail: { startingFrontSlot: frontIdx + 1, subBackSlot: backIdx + 1, swappedOut: swappedOut.instanceId, swappedIn: swappedIn.instanceId },
          });
          const postSwap = obs.onAfterOrderChange?.({
            startingFrontSlot: frontIdx,
            subBackSlot: backIdx,
            swappedOut,
            swappedIn,
            rosterAfter: obs.roster,
          });
          if (postSwap && 'cards' in postSwap) obs.cards = postSwap.cards ?? null;
          if (postSwap && postSwap.npUsable) obs.npUsable = { ...obs.npUsable, ...postSwap.npUsable };
          break;
        }
        case 'useSkill': {
          const actorId = resolveMemberRefInstanceId(inst.actor, obs.roster, bindings);
          const frontIdx = actorId ? obs.roster.frontline.findIndex((m) => m?.instanceId === actorId) : -1;
          if (frontIdx < 0) {
            status = 'paused_error';
            pauseReason = `useSkill_${inst.id}_actor_not_on_frontline`;
            return;
          }
          const targetId = inst.target ? resolveMemberRefInstanceId(inst.target, obs.roster, bindings) : null;
          obs.executionLog.confirmedSkills[inst.id] = 'confirmed';
          executedSteps.push({
            instructionId: inst.id,
            type: 'useSkill',
            detail: { actorInstanceId: actorId, frontSlot: frontIdx + 1, skillSlot: inst.skillSlot, targetInstanceId: targetId },
          });
          break;
        }
        case 'masterSkill': {
          const targetId = inst.target ? resolveMemberRefInstanceId(inst.target, obs.roster, bindings) : null;
          obs.executionLog.confirmedSkills[inst.id] = 'confirmed';
          executedSteps.push({
            instructionId: inst.id,
            type: 'masterSkill',
            detail: { skillSlot: inst.skillSlot, targetInstanceId: targetId },
          });
          break;
        }
        case 'switchTarget': {
          executedSteps.push({ instructionId: inst.id, type: 'switchTarget', detail: { strategy: inst.strategy, enemySlot: inst.enemySlot } });
          break;
        }
        case 'shuffle': {
          if (inst.maxPerBattle != null && obs.executionLog.shuffleCountBattle >= inst.maxPerBattle) {
            status = 'paused_error';
            pauseReason = `shuffle_${inst.id}_battle_limit_reached`;
            return;
          }
          if (inst.maxPerWave != null && obs.executionLog.shuffleCountWave >= inst.maxPerWave) {
            status = 'paused_error';
            pauseReason = `shuffle_${inst.id}_wave_limit_reached`;
            return;
          }
          obs.executionLog.shuffleCountBattle++;
          obs.executionLog.shuffleCountWave++;
          executedSteps.push({ instructionId: inst.id, type: 'shuffle' });
          break;
        }
        case 'pickCards': {
          const result = solveCardPick(inst.slots, obs, bindings, inst.preferences ?? ['left_to_right']);
          if (!result.ok) {
            status = 'paused_error';
            pauseReason = result.reason ?? `pickCards_${inst.id}_failed`;
            return;
          }
          pickedCards = result.picks;
          turnEnded = true;
          executedSteps.push({ instructionId: inst.id, type: 'pickCards', detail: { picks: result.picks } });
          break;
        }
        case 'callGroup': {
          const group = plan.groups?.[inst.groupId];
          if (!group) {
            status = 'paused_error';
            pauseReason = `missing_group_${inst.groupId}`;
            return;
          }
          if (inst.frequency === 'once_per_battle' && obs.executionLog.executedGroups[inst.groupId] === 'confirmed') {
            break;
          }
          runList(group.actions);
          if (status === 'completed') {
            obs.executionLog.executedGroups[inst.groupId] = 'confirmed';
          }
          break;
        }
        case 'assertOrPause': {
          if (!inst.condition) {
            status = inst.action === 'stop_task' ? 'stopped' : 'paused_error';
            pauseReason = inst.reason;
            return;
          }
          const tri = evaluateCondition(inst.condition, obs, bindings);
          if (tri !== 'true') {
            status = tri === 'unknown' ? 'paused_unknown' : inst.action === 'stop_task' ? 'stopped' : 'paused_error';
            pauseReason = inst.reason;
            return;
          }
          executedSteps.push({ instructionId: inst.id, type: 'assertOrPause', detail: { passed: true } });
          break;
        }
        case 'waitState':
        case 'waitNextTurn':
        case 'followUp':
          executedSteps.push({ instructionId: inst.id, type: inst.type });
          break;
      }
    }
  };

  runList(turn.actions);

  return {
    status,
    pauseReason,
    branchHits,
    executedSteps,
    pickedCards,
    finalRoster: obs.roster,
    finalBindings: bindings,
    executionLog: obs.executionLog,
  };
}
