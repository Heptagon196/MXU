import type { JsonValue } from './battleLibrary';
import type { Formation } from './formation';
import {
  buildFormationRoster,
  type MemberInstance,
  type RosterSnapshot,
} from './actionRoster';
import { solveAutoMaxDamageFromObservation } from './cardOrderOptimizer';
import type { PartySlotMeta } from './partyEditorConfig';

type JsonObject = { [key: string]: JsonValue };

export const CONDITIONAL_BATTLE_VERSION = 1;

export type TriBool = 'true' | 'false' | 'unknown';
export type ConditionCapabilityScope = 'live' | 'simulation' | 'manual_sample';
export type ConditionPriority = 'P0' | 'P1' | 'P2';
export type CardColor = 'buster' | 'arts' | 'quick' | 'unknown';

export const HAND_CARD_ASPECTS = ['owners', 'colors', 'usable', 'crit_rates', 'np_usable'] as const;
export type HandCardAspect = (typeof HAND_CARD_ASPECTS)[number];
const HAND_CARD_ASPECT_SET = new Set<string>(HAND_CARD_ASPECTS);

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
  | { kind: 'frontSlot'; slot: 1 | 2 | 3 };

export interface ConditionCapabilityMeta {
  priority: ConditionPriority;
  supportedIn: readonly ConditionCapabilityScope[];
}

export const CONDITION_CAPABILITIES: Record<string, ConditionCapabilityMeta> = {
  // P0
  'battle_progress.totalTurn': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'battle_progress.waveTurn': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'battle_progress.wave': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'battle_progress.totalWaves': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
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
  'command_cards.critCards': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'command_cards.canBraveChain': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'command_cards.canColorChain': { priority: 'P0', supportedIn: ['live', 'simulation', 'manual_sample'] },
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
  'enemy_roster.remainingCount': { priority: 'P1', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'enemy_roster.visibleCount': { priority: 'P1', supportedIn: ['live', 'simulation', 'manual_sample'] },
  'enemy_roster.unspawnedCount': { priority: 'P1', supportedIn: ['live', 'simulation', 'manual_sample'] },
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
  /** Minimum crit rate 0..100 for `command_cards.critCards` (default 80). */
  minCritRate?: number;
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
  /** Allowed colors for 'face' cards (multi-select: e.g. ['buster', 'arts'] = non-quick; empty/omitted = any color). */
  colors?: ('buster' | 'arts' | 'quick')[];
  /** Minimum crit rate 0..100 for 'face' cards (unknown critRate == null NEVER matches). */
  minCritRate?: number;
  requireEffective?: boolean;
  /** Rejects resisted cards (`resist === true`). */
  avoidResist?: boolean;
};

export type CardPreference =
  | 'buster'
  | 'arts'
  | 'quick'
  | 'effective'
  | 'crit'
  | 'left_to_right';

export type CardChainGoal = 'none' | 'brave_chain' | 'color_chain' | 'mighty_chain';

export const DEFAULT_CARD_PREFERENCES: readonly CardPreference[] = [
  'crit',
  'effective',
  'left_to_right',
];

export type CardPickSelection = JsonObject & {
  slots: [CardSlotRequirement, CardSlotRequirement, CardSlotRequirement];
  preferences?: CardPreference[];
  chainGoal?: CardChainGoal;
};

export type CardPickRule = JsonObject & {
  id: string;
  label?: string;
  /** Optional condition; omitted means unconditional attempt. */
  when?: ConditionExpr;
  pick: CardPickSelection;
  /** Behavior when `pick` cannot find a valid 3-card assignment (default 'fallthrough'). */
  onUnmatched?: 'fallthrough' | 'pause';
};

export type CardPickDefault =
  | (JsonObject & { kind: 'pick'; pick: CardPickSelection })
  | (JsonObject & { kind: 'standard_auto' })
  | (JsonObject & {
      kind: 'auto_max_damage';
      /** Optional explicit NPs to include; omitted/empty means auto-use usable NPs (or face cards). */
      nps?: MemberRef[];
      /** Optional optimization target (default 'max_min_damage'). */
      objective?: 'max_min_damage' | 'max_avg_damage';
    })
  | (JsonObject & { kind: 'pause'; reason?: string });

export type PickCardsInstruction = JsonObject & {
  id: string;
  type: 'pickCards';
  /** Ordered conditional card-pick rules evaluated top-to-bottom. */
  rules?: CardPickRule[];
  /** Fallback action when no rule matches or succeeds. */
  defaultPick: CardPickDefault;
  onUnknown?: UnknownBranchHandler;
  /** Optional static editor hint indicating whether this attack is expected to advance to the next wave. */
  expectedNextWave?: boolean;
};

export type ConditionalBranchTarget = JsonObject & {
  id: string;
  label?: string;
  actions: ConditionalInstruction[];
  /** Optional convergence target ID in the enclosing `turn.merges`. */
  convergeTo?: string | null;
};

export type ConditionalBranchMerge = JsonObject & {
  id: string;
  label?: string;
  actions: ConditionalInstruction[];
  /** Optional forward-only convergence chain to a LATER merge in `turn.merges`. */
  convergeTo?: string | null;
};

export type ConditionalBranchRoute = JsonObject & {
  id: string;
  when: ConditionExpr;
  targetBranchId: string;
};

export type UnknownBranchHandler = JsonObject & {
  policy: 'pause' | 'reread_then_pause' | 'fallback';
  maxRereads?: number;
  actions?: ConditionalInstruction[];
};

export type ConditionalBranchInstruction = JsonObject & {
  id: string;
  type: 'branch';
  /** Unique branch definitions; each branch owns its action list once. */
  branches: ConditionalBranchTarget[];
  /** Ordered if / else-if routing rules returning a `targetBranchId` from `branches`. */
  routes: ConditionalBranchRoute[];
  /** Fallback branch ID when all routes evaluate false (`null` => no fallback actions). */
  defaultBranchId?: string | null;
  onUnknown?: UnknownBranchHandler;
};

export type ConditionalInstruction =
  | ConditionalBranchInstruction
  | (JsonObject & {
      id: string;
      type: 'useSkill';
      actor: MemberRef;
      skillSlot: 1 | 2 | 3;
      target?: MemberRef | null;
      choice?: string | null;
      onUnavailable?: 'require' | 'skip_if_confirmed_unavailable';
      /** Known hand-card aspects mutated by this skill (`[]` = none; omitted/null = unknown -> conservative invalidation). */
      handEffects?: HandCardAspect[] | null;
    })
  | (JsonObject & {
      id: string;
      type: 'masterSkill';
      skillSlot: 1 | 2 | 3;
      target?: MemberRef | null;
      onUnavailable?: 'require' | 'skip_if_confirmed_unavailable';
      /** Known hand-card aspects mutated by this skill (`[]` = none; omitted/null = unknown -> conservative invalidation). */
      handEffects?: HandCardAspect[] | null;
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
  | PickCardsInstruction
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
      pickCards?: CardPickSelection;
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
  /** Optional turn-level forward-only acyclic DAG convergence targets shared by 2+ branches across any forks in this turn. */
  merges?: ConditionalBranchMerge[];
};

export type ServantCombatMeta = JsonObject & {
  classId?: number | null;
  npColor?: CardColor;
  isGrand?: boolean;
};

export type ConditionalBattlePlan = JsonObject & {
  version: 1;
  groups?: Record<string, ConditionalActionGroup>;
  turns: ConditionalTurnBlock[];
  maxTotalTurns?: number | null;
  /** Optional user-configured total wave count (1..15) used when no Chaldea quest wave count is bound. */
  totalWaves?: number | null;
  /** Battle-wide global option: force Grand Class Score (冠位星图) calculation even without a configured battle map. */
  forceGrandScore?: boolean;
  /** Optional per-member combat metadata (keyed by instanceId, e.g. 'slot-1'..'slot-6') for runtime auto_max_damage solver. */
  servantMeta?: Record<string, ServantCombatMeta>;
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
  resist?: boolean | null;
  immobilized?: boolean | null;
  critRate?: number | null;
}

export interface BattleProgressObservation {
  totalTurn: number | null;
  waveTurn: number | null;
  wave: number | null;
  totalWaves?: number | null;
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

export interface EnemyRosterObservation {
  remainingCount?: number | null;
  visibleCount?: number | null;
}

export interface BattleObservationSnapshot {
  progress: BattleProgressObservation;
  /** Optional convenience mirror of `progress.totalWaves` (quest wave count or `plan.totalWaves`). */
  totalWaves?: number | null;
  enemyRoster?: EnemyRosterObservation;
  roster: RosterSnapshot;
  orderChanged: boolean | null;
  /** Null when hand cards have not been read or cannot be observed. */
  cards: ObservedCard[] | null;
  /** Preserved initial turn hand cards snapshot across mid-turn skill/swap/shuffle invalidation. */
  initialTurnHandCards?: ObservedCard[] | null;
  /** False once any skill/masterSkill/orderChange/shuffle mutates battle state until a fresh hand read occurs. */
  handCardsValidForClicking?: boolean;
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
  /** Optional hook called on demand when a hand-dependent branch/pickCards runs after hand invalidation. */
  onRefreshHand?: (state: {
    reason: 'branch' | 'pickCards';
    instructionId: string;
    roster: RosterSnapshot;
    executionLog: ExecutionLogObservation;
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
  /** Preserved initial turn hand cards snapshot (never erased by skill/swap/shuffle invalidation). */
  initialTurnHandCards: ObservedCard[] | null;
  /** Remaining un-invalidated hand-card aspects after evaluating the turn. */
  freshHandAspects: HandCardAspect[];
  /** True only when all hand-card aspects are still fresh (no unrefreshed skill/swap/shuffle invalidation). */
  handCardsValidForClicking: boolean;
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
  'branch',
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

const KNOWN_CARD_COLORS = new Set(['buster', 'arts', 'quick']);
const KNOWN_CARD_PREFERENCES = new Set(['buster', 'arts', 'quick', 'effective', 'crit', 'left_to_right']);
const KNOWN_CHAIN_GOALS = new Set(['none', 'brave_chain', 'color_chain', 'mighty_chain']);

function validateMemberRefShape(value: unknown): boolean {
  if (!isObject(value) || typeof value.kind !== 'string') return false;
  switch (value.kind) {
    case 'instance':
      return typeof value.instanceId === 'string' && value.instanceId.length > 0;
    case 'support':
      return true;
    case 'frontSlot':
      return value.slot === 1 || value.slot === 2 || value.slot === 3;
    default:
      return false;
  }
}

function validateCardSlotsShape(value: unknown, path: string): string | null {
  if (!Array.isArray(value) || value.length !== 3) return path;
  for (let i = 0; i < 3; i++) {
    const s = value[i];
    if (!isObject(s) || (s.kind !== 'np' && s.kind !== 'face' && s.kind !== 'auto')) {
      return `${path}.${i}`;
    }
    if ('excludeColor' in s && s.excludeColor !== undefined) {
      return `${path}.${i}.excludeColor`;
    }
    if ('member' in s && s.member !== undefined && !validateMemberRefShape(s.member)) {
      return `${path}.${i}.member`;
    }
    if ('colors' in s && s.colors !== undefined) {
      if (!Array.isArray(s.colors) || !s.colors.every((c) => typeof c === 'string' && KNOWN_CARD_COLORS.has(c))) {
        return `${path}.${i}.colors`;
      }
    }
    if ('minCritRate' in s && s.minCritRate !== undefined) {
      if (typeof s.minCritRate !== 'number' || !Number.isFinite(s.minCritRate) || s.minCritRate < 0 || s.minCritRate > 100) {
        return `${path}.${i}.minCritRate`;
      }
    }
    if ('requireEffective' in s && s.requireEffective !== undefined && typeof s.requireEffective !== 'boolean') {
      return `${path}.${i}.requireEffective`;
    }
    if ('avoidResist' in s && s.avoidResist !== undefined && typeof s.avoidResist !== 'boolean') {
      return `${path}.${i}.avoidResist`;
    }
  }
  return null;
}

function validateCardPickSelectionShape(value: unknown, path: string): string | null {
  if (!isObject(value)) return path;
  const slotsErr = validateCardSlotsShape(value.slots, `${path}.slots`);
  if (slotsErr) return slotsErr;
  if ('preferences' in value && value.preferences !== undefined) {
    if (
      !Array.isArray(value.preferences) ||
      !value.preferences.every((p) => typeof p === 'string' && KNOWN_CARD_PREFERENCES.has(p))
    ) {
      return `${path}.preferences`;
    }
  }
  if ('chainGoal' in value && value.chainGoal !== undefined) {
    if (typeof value.chainGoal !== 'string' || !KNOWN_CHAIN_GOALS.has(value.chainGoal)) {
      return `${path}.chainGoal`;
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
    if ('minCritRate' in value && value.minCritRate !== undefined) {
      if (typeof value.minCritRate !== 'number' || !Number.isFinite(value.minCritRate) || value.minCritRate < 0 || value.minCritRate > 100) {
        return `${path}.minCritRate`;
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

function validateInstructionListShape(
  list: unknown,
  path: string,
  turnMergeIndexById?: Map<string, number>,
  minMergeIndex = -1,
): string | null {
  if (!Array.isArray(list)) return path;
  for (let i = 0; i < list.length; i++) {
    const inst = list[i];
    const p = `${path}.${i}`;
    if (!isObject(inst) || typeof inst.id !== 'string' || !inst.id || typeof inst.type !== 'string' || !KNOWN_INSTRUCTION_TYPES.has(inst.type)) {
      return p;
    }
    if (inst.type === 'branch') {
      if ('merges' in inst && inst.merges !== undefined) {
        return `${p}.merges`;
      }
      if (!Array.isArray(inst.branches) || inst.branches.length === 0) return `${p}.branches`;
      const branchIds = new Set<string>();
      for (let bi = 0; bi < inst.branches.length; bi++) {
        const b = inst.branches[bi];
        if (!isObject(b) || typeof b.id !== 'string' || !b.id.trim() || branchIds.has(b.id)) {
          return `${p}.branches.${bi}`;
        }
        if ('label' in b && b.label !== undefined && typeof b.label !== 'string') {
          return `${p}.branches.${bi}.label`;
        }
        if ('convergeTo' in b && b.convergeTo !== undefined && b.convergeTo !== null) {
          if (typeof b.convergeTo !== 'string' || !b.convergeTo.trim()) {
            return `${p}.branches.${bi}.convergeTo`;
          }
          const targetIdx = turnMergeIndexById?.get(b.convergeTo);
          if (targetIdx === undefined || targetIdx <= minMergeIndex) {
            return `${p}.branches.${bi}.convergeTo`;
          }
        }
        branchIds.add(b.id);
        const actErr = validateInstructionListShape(
          b.actions,
          `${p}.branches.${bi}.actions`,
          turnMergeIndexById,
          minMergeIndex,
        );
        if (actErr) return actErr;
      }
      if (!Array.isArray(inst.routes)) return `${p}.routes`;
      for (let ri = 0; ri < inst.routes.length; ri++) {
        const route = inst.routes[ri];
        if (
          !isObject(route) ||
          typeof route.id !== 'string' ||
          !route.id ||
          typeof route.targetBranchId !== 'string' ||
          !branchIds.has(route.targetBranchId)
        ) {
          return `${p}.routes.${ri}`;
        }
        const condErr = validateConditionShape(route.when, `${p}.routes.${ri}.when`);
        if (condErr) return condErr;
      }
      if ('defaultBranchId' in inst && inst.defaultBranchId !== undefined && inst.defaultBranchId !== null) {
        if (typeof inst.defaultBranchId !== 'string' || !branchIds.has(inst.defaultBranchId)) {
          return `${p}.defaultBranchId`;
        }
      }
      if ('onUnknown' in inst && inst.onUnknown !== undefined) {
        if (!isObject(inst.onUnknown)) return `${p}.onUnknown`;
        if ('actions' in inst.onUnknown && inst.onUnknown.actions !== undefined) {
          const err = validateInstructionListShape(
            inst.onUnknown.actions,
            `${p}.onUnknown.actions`,
            turnMergeIndexById,
            minMergeIndex,
          );
          if (err) return err;
        }
      }
    } else if (inst.type === 'useSkill') {
      if (!validateMemberRefShape(inst.actor)) return `${p}.actor`;
      if (inst.skillSlot !== 1 && inst.skillSlot !== 2 && inst.skillSlot !== 3) return `${p}.skillSlot`;
      if ('target' in inst && inst.target !== null && inst.target !== undefined && !validateMemberRefShape(inst.target)) {
        return `${p}.target`;
      }
      if ('handEffects' in inst && inst.handEffects !== null && inst.handEffects !== undefined) {
        if (!Array.isArray(inst.handEffects) || !inst.handEffects.every((a) => typeof a === 'string' && HAND_CARD_ASPECT_SET.has(a))) {
          return `${p}.handEffects`;
        }
      }
    } else if (inst.type === 'masterSkill') {
      if (inst.skillSlot !== 1 && inst.skillSlot !== 2 && inst.skillSlot !== 3) return `${p}.skillSlot`;
      if ('target' in inst && inst.target !== null && inst.target !== undefined && !validateMemberRefShape(inst.target)) {
        return `${p}.target`;
      }
      if ('handEffects' in inst && inst.handEffects !== null && inst.handEffects !== undefined) {
        if (!Array.isArray(inst.handEffects) || !inst.handEffects.every((a) => typeof a === 'string' && HAND_CARD_ASPECT_SET.has(a))) {
          return `${p}.handEffects`;
        }
      }
    } else if (inst.type === 'orderChange') {
      if (!validateMemberRefShape(inst.starting)) return `${p}.starting`;
      if (!validateMemberRefShape(inst.sub)) return `${p}.sub`;
    } else if (inst.type === 'shuffle') {
      if ('actor' in inst && inst.actor !== undefined && !validateMemberRefShape(inst.actor)) {
        return `${p}.actor`;
      }
    } else if (inst.type === 'pickCards') {
      if ('slots' in inst && inst.slots !== undefined) {
        return `${p}.slots`;
      }
      if ('rules' in inst && inst.rules !== undefined) {
        if (!Array.isArray(inst.rules)) return `${p}.rules`;
        const ruleIds = new Set<string>();
        for (let ri = 0; ri < inst.rules.length; ri++) {
          const rule = inst.rules[ri];
          if (!isObject(rule) || typeof rule.id !== 'string' || !rule.id.trim() || ruleIds.has(rule.id)) {
            return `${p}.rules.${ri}`;
          }
          ruleIds.add(rule.id);
          if ('label' in rule && rule.label !== undefined && typeof rule.label !== 'string') {
            return `${p}.rules.${ri}.label`;
          }
          if ('when' in rule && rule.when !== undefined) {
            const condErr = validateConditionShape(rule.when, `${p}.rules.${ri}.when`);
            if (condErr) return condErr;
          }
          const pickErr = validateCardPickSelectionShape(rule.pick, `${p}.rules.${ri}.pick`);
          if (pickErr) return pickErr;
          if (
            'onUnmatched' in rule &&
            rule.onUnmatched !== undefined &&
            rule.onUnmatched !== 'fallthrough' &&
            rule.onUnmatched !== 'pause'
          ) {
            return `${p}.rules.${ri}.onUnmatched`;
          }
        }
      }
      if (!isObject(inst.defaultPick) || typeof inst.defaultPick.kind !== 'string') {
        return `${p}.defaultPick`;
      }
      if (inst.defaultPick.kind === 'pick') {
        const defPickErr = validateCardPickSelectionShape(inst.defaultPick.pick, `${p}.defaultPick.pick`);
        if (defPickErr) return defPickErr;
      } else if (inst.defaultPick.kind === 'pause') {
        if ('reason' in inst.defaultPick && inst.defaultPick.reason !== undefined && typeof inst.defaultPick.reason !== 'string') {
          return `${p}.defaultPick.reason`;
        }
      } else if (inst.defaultPick.kind === 'auto_max_damage') {
        if ('nps' in inst.defaultPick && inst.defaultPick.nps !== undefined) {
          if (!Array.isArray(inst.defaultPick.nps) || inst.defaultPick.nps.length > 3) {
            return `${p}.defaultPick.nps`;
          }
          for (let ni = 0; ni < inst.defaultPick.nps.length; ni++) {
            if (!validateMemberRefShape(inst.defaultPick.nps[ni])) {
              return `${p}.defaultPick.nps.${ni}`;
            }
          }
        }
        if (
          'objective' in inst.defaultPick &&
          inst.defaultPick.objective !== undefined &&
          inst.defaultPick.objective !== 'max_min_damage' &&
          inst.defaultPick.objective !== 'max_avg_damage'
        ) {
          return `${p}.defaultPick.objective`;
        }
      } else if (inst.defaultPick.kind !== 'standard_auto') {
        return `${p}.defaultPick.kind`;
      }
      if ('onUnknown' in inst && inst.onUnknown !== undefined) {
        if (!isObject(inst.onUnknown)) return `${p}.onUnknown`;
        if ('actions' in inst.onUnknown && inst.onUnknown.actions !== undefined) {
          const err = validateInstructionListShape(
            inst.onUnknown.actions,
            `${p}.onUnknown.actions`,
            turnMergeIndexById,
            minMergeIndex,
          );
          if (err) return err;
        }
      }
      if (
        'expectedNextWave' in inst &&
        inst.expectedNextWave !== undefined &&
        inst.expectedNextWave !== null &&
        typeof inst.expectedNextWave !== 'boolean'
      ) {
        return `${p}.expectedNextWave`;
      }
    } else if (inst.type === 'callGroup') {
      if (typeof inst.groupId !== 'string' || !inst.groupId) return `${p}.groupId`;
    } else if (inst.type === 'waitNextTurn') {
      if ('pickCards' in inst && inst.pickCards !== undefined) {
        const pickErr = validateCardPickSelectionShape(inst.pickCards, `${p}.pickCards`);
        if (pickErr) return pickErr;
      }
    } else if (inst.type === 'followUp') {
      const actErr = validateInstructionListShape(
        inst.actions,
        `${p}.actions`,
        turnMergeIndexById,
        minMergeIndex,
      );
      if (actErr) return actErr;
      if ('fallbackActions' in inst && inst.fallbackActions !== undefined) {
        const err = validateInstructionListShape(
          inst.fallbackActions,
          `${p}.fallbackActions`,
          turnMergeIndexById,
          minMergeIndex,
        );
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
    const turnMergeIndexById = new Map<string, number>();
    if ('merges' in turn && turn.merges !== undefined) {
      if (!Array.isArray(turn.merges)) return invalid(`turns.${i}.merges`);
      for (let mi = 0; mi < turn.merges.length; mi++) {
        const m = turn.merges[mi];
        if (!isObject(m) || typeof m.id !== 'string' || !m.id.trim() || turnMergeIndexById.has(m.id)) {
          return invalid(`turns.${i}.merges.${mi}`);
        }
        if ('label' in m && m.label !== undefined && typeof m.label !== 'string') {
          return invalid(`turns.${i}.merges.${mi}.label`);
        }
        if ('convergeTo' in m && m.convergeTo !== undefined && m.convergeTo !== null) {
          if (typeof m.convergeTo !== 'string' || !m.convergeTo.trim()) {
            return invalid(`turns.${i}.merges.${mi}.convergeTo`);
          }
        }
        turnMergeIndexById.set(m.id, mi);
      }
      for (let mi = 0; mi < turn.merges.length; mi++) {
        const m = turn.merges[mi] as Record<string, unknown>;
        if (typeof m.convergeTo === 'string') {
          const targetIdx = turnMergeIndexById.get(m.convergeTo);
          if (targetIdx === undefined || targetIdx <= mi) {
            return invalid(`turns.${i}.merges.${mi}.convergeTo`);
          }
        }
        const mergeActErr = validateInstructionListShape(
          m.actions,
          `turns.${i}.merges.${mi}.actions`,
          turnMergeIndexById,
          mi,
        );
        if (mergeActErr) return invalid(mergeActErr);
      }
    }
    const actErr = validateInstructionListShape(
      turn.actions,
      `turns.${i}.actions`,
      turnMergeIndexById,
      -1,
    );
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
  if (
    'totalWaves' in cloned &&
    cloned.totalWaves !== undefined &&
    cloned.totalWaves !== null &&
    (!isPosInt(cloned.totalWaves) || cloned.totalWaves > 15)
  ) {
    return invalid('totalWaves');
  }
  if (
    'forceGrandScore' in cloned &&
    cloned.forceGrandScore !== undefined &&
    cloned.forceGrandScore !== null &&
    typeof cloned.forceGrandScore !== 'boolean'
  ) {
    return invalid('forceGrandScore');
  }
  if ('servantMeta' in cloned && cloned.servantMeta !== undefined && cloned.servantMeta !== null) {
    if (!isObject(cloned.servantMeta)) return invalid('servantMeta');
    for (const [k, v] of Object.entries(cloned.servantMeta)) {
      if (!isObject(v)) return invalid(`servantMeta.${k}`);
      if ('classId' in v && v.classId !== undefined && v.classId !== null && !isPosInt(v.classId)) {
        return invalid(`servantMeta.${k}.classId`);
      }
      if (
        'npColor' in v &&
        v.npColor !== undefined &&
        (typeof v.npColor !== 'string' || !KNOWN_CARD_COLORS.has(v.npColor))
      ) {
        return invalid(`servantMeta.${k}.npColor`);
      }
      if ('isGrand' in v && v.isGrand !== undefined && typeof v.isGrand !== 'boolean') {
        return invalid(`servantMeta.${k}.isGrand`);
      }
    }
  }
  return { kind: 'ready', value: cloned as ConditionalBattlePlan };
}

// ============================================================================
// Reference & Condition Evaluation
// ============================================================================

function resolveMemberRefInstanceId(
  ref: MemberRef,
  roster: RosterSnapshot,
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
        case 'totalWaves': return p.totalWaves ?? obs.totalWaves ?? null;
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
          const id = resolveMemberRefInstanceId(cond.member, obs.roster);
          if (!id) return null;
          return obs.roster.frontline.some((m) => m?.instanceId === id);
        }
        case 'slotOf': {
          if (!cond.member) return null;
          const id = resolveMemberRefInstanceId(cond.member, obs.roster);
          if (!id) return null;
          const idx = obs.roster.frontline.findIndex((m) => m?.instanceId === id);
          return idx >= 0 ? idx + 1 : null;
        }
        case 'isSupport': {
          if (!cond.member) return null;
          const id = resolveMemberRefInstanceId(cond.member, obs.roster);
          if (!id) return null;
          const member = findMemberByInstanceId(obs.roster, id);
          return member ? member.isSupport : null;
        }
        default: return null;
      }
    }
    case 'enemy_roster': {
      switch (attr) {
        case 'remainingCount':
          return obs.enemyRoster?.remainingCount ?? null;
        case 'visibleCount':
          return obs.enemyRoster?.visibleCount ?? null;
        case 'unspawnedCount': {
          const rem = obs.enemyRoster?.remainingCount;
          const vis = obs.enemyRoster?.visibleCount;
          if (rem === null || rem === undefined || vis === null || vis === undefined) return null;
          return Math.max(0, rem - vis);
        }
        default:
          return null;
      }
    }
    case 'np': {
      switch (attr) {
        case 'memberNpUsable': {
          if (!cond.member) return null;
          const id = resolveMemberRefInstanceId(cond.member, obs.roster);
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
            const id = resolveMemberRefInstanceId(ref, obs.roster);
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

function countCritCardsDetailed(
  cards: ObservedCard[] | null,
  ownerId: string | null,
  filterOwner: boolean,
  colorArg: 'buster' | 'arts' | 'quick' | undefined,
  minCritRate: number,
  usableOnly: boolean,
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

    const usableState: TriBool = usableOnly ? triFromBool(card.usable) : 'true';
    if (usableState === 'false') continue;

    let colorState: TriBool = 'true';
    if (colorArg) {
      colorState = card.color === 'unknown' ? 'unknown' : card.color === colorArg ? 'true' : 'false';
    }
    if (colorState === 'false') continue;

    const critState: TriBool =
      typeof card.critRate === 'number'
        ? card.critRate >= minCritRate
          ? 'true'
          : 'false'
        : 'unknown';

    const combined = triAnd([ownerState, usableState, colorState, critState]);
    if (combined === 'true') definite++;
    else if (combined === 'unknown') unknown++;
  }
  return { definite, unknown };
}

function applyBooleanExpectation(tri: TriBool, op: ComparisonOp, value: JsonValue | undefined): TriBool {
  if (op === 'eq' && value === false) return triNot(tri);
  if (op === 'neq' && value === true) return triNot(tri);
  return tri;
}

export function evaluateCondition(
  expr: ConditionExpr,
  obs: BattleObservationSnapshot,
): TriBool {
  switch (expr.kind) {
    case 'all':
      return triAnd(expr.items.map((item) => evaluateCondition(item, obs)));
    case 'any':
      return triOr(expr.items.map((item) => evaluateCondition(item, obs)));
    case 'not':
      return triNot(evaluateCondition(expr.item, obs));
    case 'quantifier': {
      const candidates = expr.candidates;
      if (candidates.length === 0) {
        if (expr.mode === 'exists') return 'false';
        if (expr.mode === 'forAll') return expr.emptySetPolicy ?? 'unknown';
        return compareScalar(0, expr.op ?? 'eq', expr.value, expr.valueMax);
      }
      const results = candidates.map((candidate) => {
        const id = resolveMemberRefInstanceId(candidate, obs.roster);
        if (!id) return 'unknown' as TriBool;
        return evaluateCondition(expr.predicate, obs);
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
        if (expr.attribute === 'critCards') {
          const ownerId = expr.member
            ? resolveMemberRefInstanceId(expr.member, obs.roster)
            : null;
          const threshold =
            typeof expr.minCritRate === 'number' && Number.isFinite(expr.minCritRate)
              ? expr.minCritRate
              : 80;
          const detail = countCritCardsDetailed(
            obs.cards,
            ownerId,
            Boolean(expr.member),
            expr.color,
            threshold,
            usableOnly,
          );
          if (!detail) return 'unknown';
          return evaluateCountBounds(detail.definite, detail.unknown, expr.op, expr.value, expr.valueMax);
        }
        if (expr.attribute === 'canBraveChain') {
          const includeNp = expr.includeNp !== false;
          const evalOwnerBrave = (ownerId: string): TriBool => {
            const faceDetail = countCardsDetailed(obs.cards, ownerId, true, 'usable', undefined, true);
            if (!faceDetail) return 'unknown';
            let definite = faceDetail.definite;
            let unknown = faceDetail.unknown;
            if (includeNp) {
              const onFront = obs.roster.frontline.some((m) => m?.instanceId === ownerId);
              if (onFront) {
                const npReady = obs.npUsable[ownerId];
                if (npReady === true) definite++;
                else if (npReady === null || npReady === undefined) unknown++;
              }
            }
            return evaluateCountBounds(definite, unknown, 'gte', 3);
          };
          if (expr.member) {
            const ownerId = resolveMemberRefInstanceId(expr.member, obs.roster);
            if (!ownerId) return 'unknown';
            return applyBooleanExpectation(evalOwnerBrave(ownerId), expr.op, expr.value);
          }
          const frontlineIds = obs.roster.frontline
            .filter((m): m is MemberInstance => !!m && m.isOccupied)
            .map((m) => m.instanceId);
          if (frontlineIds.length === 0) return applyBooleanExpectation('false', expr.op, expr.value);
          return applyBooleanExpectation(triOr(frontlineIds.map(evalOwnerBrave)), expr.op, expr.value);
        }
        if (expr.attribute === 'canColorChain') {
          const ownerId = expr.member
            ? resolveMemberRefInstanceId(expr.member, obs.roster)
            : null;
          if (expr.member && !ownerId) return 'unknown';
          const evalColor = (color: 'buster' | 'arts' | 'quick'): TriBool => {
            const detail = countCardsDetailed(
              obs.cards,
              ownerId,
              Boolean(expr.member),
              color,
              undefined,
              usableOnly,
            );
            if (!detail) return 'unknown';
            return evaluateCountBounds(detail.definite, detail.unknown, 'gte', 3);
          };
          const tri = expr.color
            ? evalColor(expr.color)
            : triOr([evalColor('buster'), evalColor('arts'), evalColor('quick')]);
          return applyBooleanExpectation(tri, expr.op, expr.value);
        }
        if (expr.attribute === 'sameServantChain') {
          const ownerId = expr.member
            ? resolveMemberRefInstanceId(expr.member, obs.roster)
            : null;
          if (!ownerId) return 'unknown';
          const detail = countCardsDetailed(obs.cards, ownerId, true, 'usable', undefined, true);
          if (!detail) return 'unknown';
          const tri = evaluateCountBounds(detail.definite, detail.unknown, 'gte', 3);
          return applyBooleanExpectation(tri, expr.op, expr.value);
        }
        if (expr.attribute === 'colorChain') {
          if (!expr.color) return 'unknown';
          const ownerId = expr.member
            ? resolveMemberRefInstanceId(expr.member, obs.roster)
            : null;
          const detail = countCardsDetailed(obs.cards, ownerId, Boolean(expr.member), expr.color, undefined, usableOnly);
          if (!detail) return 'unknown';
          const tri = evaluateCountBounds(detail.definite, detail.unknown, 'gte', 3);
          return applyBooleanExpectation(tri, expr.op, expr.value);
        }
        const ownerId = expr.member
          ? resolveMemberRefInstanceId(expr.member, obs.roster)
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

      const lhs = readAtomicValue(expr, obs);
      if (expr.compareAttribute) {
        const rhs = readAtomicValue(expr, obs, expr.compareAttribute);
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

const CHAIN_GOAL_BONUS = 10_000_000;

function preferenceScore(card: ObservedCard, preferences: readonly CardPreference[]): number {
  let score = 0;
  const maxPrefs = Math.min(preferences.length, 4);
  for (let i = 0; i < maxPrefs; i++) {
    const pref = preferences[i];
    // Exact integer weights (10^5, 10^4, 10^3, 10^2) so floating-point addition never reorders ties.
    const weight = Math.pow(10, maxPrefs - i + 1);
    if (pref === 'buster' && card.color === 'buster') score += weight;
    else if (pref === 'arts' && card.color === 'arts') score += weight;
    else if (pref === 'quick' && card.color === 'quick') score += weight;
    else if (pref === 'effective' && card.effective === true) score += weight;
    else if (pref === 'crit' && typeof card.critRate === 'number') {
      score += Math.round(card.critRate) * (weight / 100);
    } else if (pref === 'left_to_right') {
      score += (5 - card.position) * Math.max(1, Math.floor(weight / 10));
    }
  }
  // Exact integer left-to-right tiebreaker (lower position = higher score).
  return score * 10 - card.position;
}

function computeChainGoalBonus(
  picks: readonly PickedCardChoice[],
  chainGoal: CardChainGoal,
): number {
  if (chainGoal === 'none' || picks.length !== 3) return 0;
  if (chainGoal === 'brave_chain') {
    const owners = picks.map((p) =>
      p.kind === 'face'
        ? p.card.ownerInstanceId
        : p.kind === 'np'
          ? p.member.instanceId
          : null,
    );
    if (owners[0] && owners[0] === owners[1] && owners[1] === owners[2]) {
      return CHAIN_GOAL_BONUS;
    }
    return 0;
  }
  const colors = picks.map((p) => (p.kind === 'face' ? p.card.color : null));
  if (colors.some((c) => c !== 'buster' && c !== 'arts' && c !== 'quick')) {
    return 0;
  }
  if (chainGoal === 'color_chain') {
    return colors[0] === colors[1] && colors[1] === colors[2] ? CHAIN_GOAL_BONUS : 0;
  }
  if (chainGoal === 'mighty_chain') {
    return new Set(colors).size === 3 ? CHAIN_GOAL_BONUS : 0;
  }
  return 0;
}

export function solveCardPickSelection(
  selection: CardPickSelection,
  obs: BattleObservationSnapshot,
): CardPickResult {
  const slots = selection.slots;
  const preferences: readonly CardPreference[] =
    selection.preferences && selection.preferences.length > 0
      ? selection.preferences
      : DEFAULT_CARD_PREFERENCES;
  const chainGoal: CardChainGoal = selection.chainGoal ?? 'none';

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
      const id = resolveMemberRefInstanceId(req.member, obs.roster);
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

    // Face card requirement: strict distinct position matching; unknown color/owner/usable/critRate NEVER matches!
    const requiredOwnerId = req.member
      ? resolveMemberRefInstanceId(req.member, obs.roster)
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
        if (req.minCritRate !== undefined) {
          if (typeof card.critRate !== 'number' || card.critRate < req.minCritRate) return false;
        }
        if (req.requireEffective && card.effective !== true) return false;
        if (req.avoidResist && card.resist === true) return false;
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
      const totalScore = scoreAcc + computeChainGoalBonus(current, chainGoal);
      if (totalScore > bestScore) {
        bestScore = totalScore;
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

export function solveCardPick(
  slots: [CardSlotRequirement, CardSlotRequirement, CardSlotRequirement],
  obs: BattleObservationSnapshot,
  preferences: CardPreference[] = [...DEFAULT_CARD_PREFERENCES],
  chainGoal: CardChainGoal = 'none',
): CardPickResult {
  return solveCardPickSelection({ slots, preferences, chainGoal }, obs);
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
      inst.routes.forEach((r, ri) => {
        collectConditionCapabilities(r.when, `${p}.routes.${ri}`, out);
      });
      inst.branches.forEach((b, bi) => {
        walkInstructionsForConditions(b.actions, `${p}.branches.${bi}.actions`, out);
      });
      if (inst.onUnknown?.actions) walkInstructionsForConditions(inst.onUnknown.actions, `${p}.onUnknown`, out);
    } else if (inst.type === 'pickCards') {
      inst.rules?.forEach((rule, ri) => {
        if (rule.when) collectConditionCapabilities(rule.when, `${p}.rules.${ri}.when`, out);
      });
      if (inst.onUnknown?.actions) walkInstructionsForConditions(inst.onUnknown.actions, `${p}.onUnknown`, out);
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
  plan.turns.forEach((turn, i) => {
    walkInstructionsForConditions(turn.actions, `turns.${i}`, used);
    turn.merges?.forEach((m, mi) => {
      walkInstructionsForConditions(m.actions, `turns.${i}.merges.${mi}.actions`, used);
    });
  });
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
  frontlineIds: Set<string> | null;
}

function clonePath(p: SymbolicPathState): SymbolicPathState {
  return {
    endedByPickCards: p.endedByPickCards,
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

function collectPickCardsFrontlineInstanceIds(inst: PickCardsInstruction): string[] {
  const ids = new Set<string>();
  const addSelection = (sel: CardPickSelection) => {
    for (const s of sel.slots) {
      if (s.kind !== 'auto' && s.member?.kind === 'instance') {
        ids.add(s.member.instanceId);
      }
    }
  };
  for (const r of inst.rules ?? []) {
    addSelection(r.pick);
  }
  if (inst.defaultPick.kind === 'pick') {
    addSelection(inst.defaultPick.pick);
  } else if (inst.defaultPick.kind === 'auto_max_damage' && Array.isArray(inst.defaultPick.nps)) {
    for (const ref of inst.defaultPick.nps) {
      if (ref.kind === 'instance') ids.add(ref.instanceId);
    }
  }
  return [...ids];
}

export function validateConditionalBattlePlan(
  plan: ConditionalBattlePlan,
  formation?: Formation | null,
  slotMeta?: PartySlotMeta[] | null,
  options?: { maxWaves?: number },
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
          inst.branches.forEach((b) => scanCalls(b.actions));
          if (inst.onUnknown?.actions) scanCalls(inst.onUnknown.actions);
        } else if (inst.type === 'pickCards' && inst.onUnknown?.actions) {
          scanCalls(inst.onUnknown.actions);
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

  // 2. Per-turn symbolic path-convergence & reachability check (with turn-level DAG merges).
  plan.turns.forEach((turn, idx) => {
    const turnMerges = turn.merges ?? [];
    const turnMergeIndexById = new Map<string, number>();
    const turnMergeIncoming = new Map<string, SymbolicPathState[]>();
    turnMerges.forEach((m, mi) => {
      if (turnMergeIndexById.has(m.id)) {
        issues.push({
          severity: 'error',
          code: 'duplicate_merge_id',
          path: `turns.${idx}(${turn.id}).merges.${mi}.id`,
          detail: m.id,
        });
      } else {
        turnMergeIndexById.set(m.id, mi);
        turnMergeIncoming.set(m.id, []);
      }
    });

    const validateList = (
      instructions: ConditionalInstruction[],
      paths: SymbolicPathState[],
      basePath: string,
      callStack: Set<string>,
      minMergeIndex: number,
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

        // Check frontline presence across surviving merge paths for direct instance actors/cards.
        const frontlineRequiredIds: string[] = [];
        if (inst.type === 'useSkill' && inst.actor.kind === 'instance') {
          frontlineRequiredIds.push(inst.actor.instanceId);
        } else if (inst.type === 'pickCards') {
          frontlineRequiredIds.push(...collectPickCardsFrontlineInstanceIds(inst));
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
            validateList(inst.actions, surviving, `${p}.actions`, callStack, minMergeIndex);
            if (inst.fallbackActions) {
              validateList(inst.fallbackActions, surviving, `${p}.fallback`, callStack, minMergeIndex);
            }
            break;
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
            inst.rules?.forEach((rule, ri) => {
              if (rule.when) validateConditionExpr(rule.when, `${p}.rules.${ri}.when`, inst.id, issues);
            });
            if (inst.onUnknown?.policy === 'fallback' && inst.onUnknown.actions) {
              validateList(inst.onUnknown.actions, surviving, `${p}.onUnknown`, callStack, minMergeIndex);
            }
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
              const afterGroup = validateList(
                groups[inst.groupId].actions,
                surviving,
                `${p}->group(${inst.groupId})`,
                nextStack,
                minMergeIndex,
              );
              activePaths = [...activePaths.filter((st) => st.endedByPickCards), ...afterGroup];
            }
            break;
          }
          case 'branch': {
            const merged: SymbolicPathState[] = [...activePaths.filter((st) => st.endedByPickCards)];
            const branchMap = new Map(inst.branches.map((b) => [b.id, b]));
            inst.routes.forEach((r, ri) => {
              validateConditionExpr(r.when, `${p}.routes.${ri}`, inst.id, issues);
              if (!branchMap.has(r.targetBranchId)) {
                issues.push({
                  severity: 'error',
                  code: 'dangling_branch_target',
                  instructionId: inst.id,
                  path: `${p}.routes.${ri}.targetBranchId`,
                  detail: r.targetBranchId,
                });
              }
            });
            if (inst.defaultBranchId != null && !branchMap.has(inst.defaultBranchId)) {
              issues.push({
                severity: 'error',
                code: 'dangling_branch_target',
                instructionId: inst.id,
                path: `${p}.defaultBranchId`,
                detail: inst.defaultBranchId,
              });
            }

            // Validate each unique branch target ONCE; branches with `convergeTo` jump out to turn-level `turn.merges`.
            inst.branches.forEach((b, bi) => {
              const afterBranch = validateList(
                b.actions,
                surviving,
                `${p}.branches.${bi}(${b.id}).actions`,
                callStack,
                minMergeIndex,
              );
              if (b.convergeTo != null) {
                const targetIdx = turnMergeIndexById.get(b.convergeTo);
                if (targetIdx === undefined) {
                  issues.push({
                    severity: 'error',
                    code: 'dangling_merge_target',
                    instructionId: inst.id,
                    path: `${p}.branches.${bi}.convergeTo`,
                    detail: b.convergeTo,
                  });
                  merged.push(...afterBranch);
                } else if (targetIdx <= minMergeIndex) {
                  issues.push({
                    severity: 'error',
                    code: 'cyclic_branch_merge',
                    instructionId: inst.id,
                    path: `${p}.branches.${bi}.convergeTo`,
                    detail: `${b.id} -> ${b.convergeTo}`,
                  });
                  merged.push(...afterBranch);
                } else {
                  turnMergeIncoming.get(b.convergeTo)!.push(...afterBranch);
                }
              } else {
                merged.push(...afterBranch);
              }
            });

            if (inst.defaultBranchId == null) {
              // Fallthrough path when all routes evaluate false and no default branch is configured.
              merged.push(...surviving.map(clonePath));
            }
            if (inst.onUnknown?.policy === 'fallback' && inst.onUnknown.actions) {
              merged.push(...validateList(inst.onUnknown.actions, surviving, `${p}.onUnknown`, callStack, minMergeIndex));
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

    const initialPath: SymbolicPathState = {
      endedByPickCards: false,
      frontlineIds: initialFrontIds ? new Set(initialFrontIds) : null,
    };
    validateList(
      turn.actions,
      [initialPath],
      `turns.${idx}(${turn.id})`,
      new Set(),
      -1,
    );

    // Validate turn-level convergence merges in strict forward topological order (guarantees acyclic DAG).
    turnMerges.forEach((m, mi) => {
      let forwardTargetId: string | null = null;
      if (m.convergeTo != null) {
        const targetIdx = turnMergeIndexById.get(m.convergeTo);
        if (targetIdx === undefined) {
          issues.push({
            severity: 'error',
            code: 'dangling_merge_target',
            path: `turns.${idx}(${turn.id}).merges.${mi}.convergeTo`,
            detail: m.convergeTo,
          });
        } else if (targetIdx <= mi) {
          issues.push({
            severity: 'error',
            code: 'cyclic_branch_merge',
            path: `turns.${idx}(${turn.id}).merges.${mi}.convergeTo`,
            detail: `${m.id} -> ${m.convergeTo}`,
          });
        } else {
          forwardTargetId = m.convergeTo;
        }
      }
      const incoming = turnMergeIncoming.get(m.id) ?? [];
      const afterMerge = validateList(
        m.actions,
        incoming.length > 0 ? incoming : [clonePath(initialPath)],
        `turns.${idx}(${turn.id}).merges.${mi}(${m.id}).actions`,
        new Set(),
        mi,
      );
      if (incoming.length > 0 && forwardTargetId) {
        turnMergeIncoming.get(forwardTargetId)!.push(...afterMerge);
      }
    });

    // 3. Static per-branch wave narrowing & convergence wave-mismatch warnings.
    const effectiveMaxWaves = resolveEffectiveMaxWaves({
      questWaveCount: options?.maxWaves,
      planTotalWaves: plan.totalWaves,
    });
    const waveFlow = computeTurnWaveFlow(turn, { maxWaves: effectiveMaxWaves });
    for (const warn of waveFlow.warnings) {
      issues.push({
        severity: 'warning',
        code: warn.code,
        path: `turns.${idx}(${turn.id})`,
        detail: `${warn.targetId}${warn.waves.length > 0 ? ` (${formatWaveList(warn.waves)})` : ''}`,
      });
    }
  });

  return issues;
}

/**
 * Resolves the effective battle wave ceiling using strict priority:
 * 1. Authoritative `questWaveCount` from Chaldea quest data (`>= 1`),
 * 2. User-configured `planTotalWaves` (`>= 1`) when no quest is bound,
 * 3. `fallback` (default `3`).
 */
export function resolveEffectiveMaxWaves(params?: {
  questWaveCount?: number | null;
  planTotalWaves?: number | null;
  fallback?: number;
}): number {
  const q = params?.questWaveCount;
  if (typeof q === 'number' && Number.isSafeInteger(q) && q >= 1) {
    return q;
  }
  const p = params?.planTotalWaves;
  if (typeof p === 'number' && Number.isSafeInteger(p) && p >= 1) {
    return p;
  }
  const fb = params?.fallback;
  return typeof fb === 'number' && Number.isSafeInteger(fb) && fb >= 1 ? fb : 3;
}

// ============================================================================
// Static Per-Branch Wave-Set Narrowing & Exit-Wave Computation
// ============================================================================

export interface BranchWaveInfo {
  entryWaves: number[];
  exitWaves: number[];
  endedByAttack: boolean;
}

export interface MergeWaveInfo {
  entryWaves: number[];
  exitWaves: number[];
  waveMismatch: boolean;
}

export interface TurnWaveFlowWarning {
  code: 'unreachable_wave_branch' | 'converge_wave_mismatch';
  targetId: string;
  waves: number[];
}

export interface TurnWaveFlow {
  byBranchKey: Record<string, BranchWaveInfo>;
  byMergeId: Record<string, MergeWaveInfo>;
  turnExitWaves: number[];
  warnings: TurnWaveFlowWarning[];
}

function uniqueSortedWaves(waves: Iterable<number>): number[] {
  return [...new Set(waves)].sort((a, b) => a - b);
}

function sameWaveSet(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((v, idx) => v === b[idx]);
}

function intersectWaves(a: readonly number[], b: readonly number[]): number[] {
  const bSet = new Set(b);
  return uniqueSortedWaves(a.filter((w) => bSet.has(w)));
}

function unionWaves(a: readonly number[], b: readonly number[]): number[] {
  return uniqueSortedWaves([...a, ...b]);
}

/** Formats a wave set for concise UI badges (e.g. `[2]` -> `'W2'`, `[1, 2]` -> `'W1/W2'`, `[]` -> `'—'`). */
export function formatWaveList(waves: readonly number[]): string {
  const sorted = uniqueSortedWaves(waves);
  if (sorted.length === 0) return '—';
  return sorted.map((w) => `W${w}`).join('/');
}

function evalWaveOp(w: number, expr: AtomicCondition): TriBool {
  if (expr.compareAttribute) return 'unknown';
  const rawOp = expr.op as string;
  const op: ComparisonOp = rawOp === 'notIn' ? 'not_in' : expr.op;
  return compareScalar(w, op, expr.value, expr.valueMax);
}

/**
 * Narrows a candidate wave set by a condition expression:
 * - `matched`: waves in `waves` that may satisfy `expr` (enter the route target).
 * - `guaranteedFalseForRemaining`: waves in `waves` that may fail `expr` (remain for subsequent
 *   `else-if` routes and `defaultBranchId`). Non-wave conditions leave `waves` unchanged.
 */
export function narrowWaveSetByCondition(
  waves: readonly number[],
  expr: ConditionExpr,
): { matched: number[]; guaranteedFalseForRemaining: number[] } {
  const base = uniqueSortedWaves(waves);
  if (base.length === 0) {
    return { matched: [], guaranteedFalseForRemaining: [] };
  }

  switch (expr.kind) {
    case 'atomic': {
      if (expr.subject !== 'battle_progress' || expr.attribute !== 'wave') {
        return { matched: base, guaranteedFalseForRemaining: base };
      }
      const mayBeTrue: number[] = [];
      const mayBeFalse: number[] = [];
      for (const w of base) {
        const tri = evalWaveOp(w, expr);
        if (tri === 'true') {
          mayBeTrue.push(w);
        } else if (tri === 'false') {
          mayBeFalse.push(w);
        } else {
          mayBeTrue.push(w);
          mayBeFalse.push(w);
        }
      }
      return { matched: mayBeTrue, guaranteedFalseForRemaining: mayBeFalse };
    }
    case 'all': {
      if (expr.items.length === 0) {
        return { matched: base, guaranteedFalseForRemaining: [] };
      }
      let mayBeTrue = base;
      let mayBeFalse: number[] = [];
      for (const item of expr.items) {
        const sub = narrowWaveSetByCondition(base, item);
        mayBeTrue = intersectWaves(mayBeTrue, sub.matched);
        mayBeFalse = unionWaves(mayBeFalse, sub.guaranteedFalseForRemaining);
      }
      return { matched: mayBeTrue, guaranteedFalseForRemaining: mayBeFalse };
    }
    case 'any': {
      if (expr.items.length === 0) {
        return { matched: [], guaranteedFalseForRemaining: base };
      }
      let mayBeTrue: number[] = [];
      let mayBeFalse = base;
      for (const item of expr.items) {
        const sub = narrowWaveSetByCondition(base, item);
        mayBeTrue = unionWaves(mayBeTrue, sub.matched);
        mayBeFalse = intersectWaves(mayBeFalse, sub.guaranteedFalseForRemaining);
      }
      return { matched: mayBeTrue, guaranteedFalseForRemaining: mayBeFalse };
    }
    case 'not': {
      const sub = narrowWaveSetByCondition(base, expr.item);
      return {
        matched: sub.guaranteedFalseForRemaining,
        guaranteedFalseForRemaining: sub.matched,
      };
    }
    case 'quantifier':
      return { matched: base, guaranteedFalseForRemaining: base };
  }
}

function conditionInspectsWave(expr: ConditionExpr | undefined): boolean {
  if (!expr) return false;
  switch (expr.kind) {
    case 'atomic':
      return expr.subject === 'battle_progress' && expr.attribute === 'wave';
    case 'all':
    case 'any':
      return expr.items.some((item) => conditionInspectsWave(item));
    case 'not':
      return conditionInspectsWave(expr.item);
    case 'quantifier':
      return conditionInspectsWave(expr.predicate);
  }
}

function listInspectsWave(instructions: readonly ConditionalInstruction[]): boolean {
  for (const inst of instructions) {
    if (inst.type === 'branch') {
      if (inst.routes.some((r) => conditionInspectsWave(r.when))) return true;
      if (inst.branches.some((b) => listInspectsWave(b.actions))) return true;
      if (inst.onUnknown?.actions && listInspectsWave(inst.onUnknown.actions)) return true;
    } else if (inst.type === 'pickCards') {
      if (inst.rules?.some((r) => conditionInspectsWave(r.when))) return true;
      if (inst.onUnknown?.actions && listInspectsWave(inst.onUnknown.actions)) return true;
    } else if (inst.type === 'followUp') {
      if (listInspectsWave(inst.actions)) return true;
      if (inst.fallbackActions && listInspectsWave(inst.fallbackActions)) return true;
    } else if (inst.type === 'assertOrPause') {
      if (conditionInspectsWave(inst.condition)) return true;
    }
  }
  return false;
}

function advanceWaveSet(
  waves: readonly number[],
  maxWaves: number,
  expectedNextWave?: boolean,
): number[] {
  if (waves.length === 0) return [];
  if (expectedNextWave === true) {
    return uniqueSortedWaves(waves.map((w) => Math.min(maxWaves, w + 1)));
  }
  if (expectedNextWave === false) {
    return uniqueSortedWaves(waves);
  }
  return uniqueSortedWaves(waves.flatMap((w) => [w, Math.min(maxWaves, w + 1)]));
}

/**
 * Computes static per-branch and per-merge entry/exit wave sets across a `ConditionalTurnBlock`,
 * propagating `battle_progress.wave` route narrowing, `pickCards.expectedNextWave` transitions,
 * and cross-fork `convergeTo` merges.
 */
export function computeTurnWaveFlow(
  turn: ConditionalTurnBlock,
  options?: { maxWaves?: number },
): TurnWaveFlow {
  const maxWaves = Math.max(1, turn.wave, Math.trunc(options?.maxWaves ?? 3));
  const inspectsWave =
    listInspectsWave(turn.actions) ||
    (turn.merges ?? []).some((m) => listInspectsWave(m.actions));
  const initialWaves = inspectsWave
    ? Array.from({ length: maxWaves }, (_, i) => i + 1)
    : [turn.wave];

  const turnMerges = turn.merges ?? [];
  const turnMergeIndexById = new Map(turnMerges.map((m, idx) => [m.id, idx]));
  const mergeIncomingSources = new Map<string, Array<{ sourceId: string; waves: number[] }>>();
  for (const m of turnMerges) mergeIncomingSources.set(m.id, []);

  const byBranchKey: Record<string, BranchWaveInfo> = {};
  const byMergeId: Record<string, MergeWaveInfo> = {};
  const warnings: TurnWaveFlowWarning[] = [];
  const turnExitWavesSet = new Set<number>();

  type ListWaveResult = {
    continuingWaves: number[];
    attackExitWaves: number[];
    exitWaves: number[];
    endedByAttack: boolean;
  };

  const walkList = (
    instructions: readonly ConditionalInstruction[],
    entryWaves: readonly number[],
    minMergeIndex: number,
  ): ListWaveResult => {
    let activeWaves = uniqueSortedWaves(entryWaves);
    const attackExitSet = new Set<number>();
    let endedByAttack = false;

    for (const inst of instructions) {
      if (inst.type === 'pickCards') {
        const nextWaves = advanceWaveSet(activeWaves, maxWaves, inst.expectedNextWave);
        for (const w of nextWaves) attackExitSet.add(w);
        activeWaves = [];
        endedByAttack = true;
      } else if (inst.type === 'branch') {
        const branchEntrySets = new Map<string, Set<number>>();
        for (const b of inst.branches) branchEntrySets.set(b.id, new Set());
        const emptyRouteIdsByTarget = new Map<string, string[]>();

        let remaining = [...activeWaves];
        for (const r of inst.routes) {
          const narrowed = narrowWaveSetByCondition(remaining, r.when);
          if (narrowed.matched.length === 0 && remaining.length > 0) {
            const list = emptyRouteIdsByTarget.get(r.targetBranchId) ?? [];
            list.push(r.id);
            emptyRouteIdsByTarget.set(r.targetBranchId, list);
          }
          const targetSet = branchEntrySets.get(r.targetBranchId);
          if (targetSet) {
            for (const w of narrowed.matched) targetSet.add(w);
          }
          remaining = narrowed.guaranteedFalseForRemaining;
        }
        if (inst.defaultBranchId != null) {
          const defSet = branchEntrySets.get(inst.defaultBranchId);
          if (defSet) {
            for (const w of remaining) defSet.add(w);
          }
        }

        const nextActiveSet = new Set<number>();
        let allBranchesEnded = inst.defaultBranchId != null;

        for (const b of inst.branches) {
          const key = `${inst.id}:${b.id}`;
          const bEntry = uniqueSortedWaves(branchEntrySets.get(b.id) ?? []);
          if (bEntry.length === 0 && activeWaves.length > 0) {
            warnings.push({
              code: 'unreachable_wave_branch',
              targetId: key,
              waves: [],
            });
          } else {
            const deadRoutes = emptyRouteIdsByTarget.get(b.id);
            if (deadRoutes) {
              for (const routeId of deadRoutes) {
                warnings.push({
                  code: 'unreachable_wave_branch',
                  targetId: `${inst.id}:${routeId}`,
                  waves: [],
                });
              }
            }
          }

          const bRes = walkList(b.actions, bEntry, minMergeIndex);
          byBranchKey[key] = {
            entryWaves: bEntry,
            exitWaves: bRes.exitWaves,
            endedByAttack: bRes.endedByAttack,
          };

          for (const w of bRes.attackExitWaves) attackExitSet.add(w);

          const targetMergeIdx = b.convergeTo ? turnMergeIndexById.get(b.convergeTo) : undefined;
          if (b.convergeTo && targetMergeIdx !== undefined && targetMergeIdx > minMergeIndex) {
            if (bRes.continuingWaves.length > 0) {
              mergeIncomingSources.get(b.convergeTo)!.push({
                sourceId: key,
                waves: bRes.continuingWaves,
              });
            }
          } else {
            if (!bRes.endedByAttack && bRes.continuingWaves.length > 0) {
              allBranchesEnded = false;
              for (const w of bRes.continuingWaves) nextActiveSet.add(w);
            }
          }
        }

        if (inst.defaultBranchId == null && remaining.length > 0) {
          allBranchesEnded = false;
          for (const w of remaining) nextActiveSet.add(w);
        }

        activeWaves = uniqueSortedWaves(nextActiveSet);
        if (allBranchesEnded && activeWaves.length === 0 && attackExitSet.size > 0) {
          endedByAttack = true;
        }
      } else if (inst.type === 'followUp') {
        const res = walkList(inst.actions, activeWaves, minMergeIndex);
        for (const w of res.attackExitWaves) attackExitSet.add(w);
        if (inst.fallbackActions) {
          const fb = walkList(inst.fallbackActions, activeWaves, minMergeIndex);
          for (const w of fb.attackExitWaves) attackExitSet.add(w);
        }
      }
    }

    const attackExitWaves = uniqueSortedWaves(attackExitSet);
    return {
      continuingWaves: activeWaves,
      attackExitWaves,
      exitWaves: unionWaves(activeWaves, attackExitWaves),
      endedByAttack: endedByAttack && activeWaves.length === 0,
    };
  };

  const trunkRes = walkList(turn.actions, initialWaves, -1);
  for (const w of trunkRes.continuingWaves) turnExitWavesSet.add(w);
  for (const w of trunkRes.attackExitWaves) turnExitWavesSet.add(w);

  turnMerges.forEach((m, mi) => {
    const incomingSources = (mergeIncomingSources.get(m.id) ?? []).filter(
      (s) => s.waves.length > 0,
    );
    const mEntry = uniqueSortedWaves(incomingSources.flatMap((s) => s.waves));
    const waveMismatch =
      incomingSources.length >= 2 &&
      incomingSources.some((s) => !sameWaveSet(s.waves, incomingSources[0].waves));
    if (waveMismatch) {
      warnings.push({
        code: 'converge_wave_mismatch',
        targetId: m.id,
        waves: mEntry,
      });
    }

    const mRes = walkList(m.actions, mEntry, mi);
    byMergeId[m.id] = {
      entryWaves: mEntry,
      exitWaves: mRes.exitWaves,
      waveMismatch,
    };

    for (const w of mRes.attackExitWaves) turnExitWavesSet.add(w);
    const nextIdx = m.convergeTo ? turnMergeIndexById.get(m.convergeTo) : undefined;
    if (m.convergeTo && nextIdx !== undefined && nextIdx > mi) {
      if (mRes.continuingWaves.length > 0) {
        mergeIncomingSources.get(m.convergeTo)!.push({
          sourceId: m.id,
          waves: mRes.continuingWaves,
        });
      }
    } else {
      for (const w of mRes.continuingWaves) turnExitWavesSet.add(w);
    }
  });

  return {
    byBranchKey,
    byMergeId,
    turnExitWaves: uniqueSortedWaves(turnExitWavesSet),
    warnings,
  };
}

// ============================================================================
// Deterministic Single-Turn Evaluator
// ============================================================================

/**
 * Computes the granular hand-card aspects required to evaluate `expr`.
 */
export function requiredHandAspectsForCondition(
  expr: ConditionExpr | undefined,
): Set<HandCardAspect> {
  const aspects = new Set<HandCardAspect>();
  if (!expr) return aspects;
  const visit = (node: ConditionExpr): void => {
    switch (node.kind) {
      case 'atomic':
        if (node.subject === 'command_cards') {
          const attr = node.attribute;
          if (attr === 'total') {
            aspects.add('owners');
          } else if (attr === 'usable' || attr === 'immobilized' || attr === 'sameServantChain') {
            aspects.add('owners');
            aspects.add('usable');
          } else if (attr === 'critCards') {
            aspects.add('crit_rates');
            if (node.usableOnly !== false) aspects.add('usable');
            if (node.member) aspects.add('owners');
            if (node.color) aspects.add('colors');
          } else if (attr === 'canBraveChain') {
            aspects.add('owners');
            aspects.add('usable');
            if (node.includeNp !== false) aspects.add('np_usable');
          } else if (attr === 'canColorChain') {
            aspects.add('colors');
            if (node.usableOnly !== false) aspects.add('usable');
            if (node.member) aspects.add('owners');
          } else {
            aspects.add('owners');
            aspects.add('colors');
            if (node.usableOnly !== false) {
              aspects.add('usable');
            }
          }
        } else if (node.subject === 'status_crit' && node.attribute === 'cardCritRate') {
          aspects.add('crit_rates');
        } else if (node.subject === 'np') {
          aspects.add('np_usable');
        }
        break;
      case 'all':
      case 'any':
        node.items.forEach(visit);
        break;
      case 'not':
        visit(node.item);
        break;
      case 'quantifier':
        visit(node.predicate);
        break;
    }
  };
  visit(expr);
  return aspects;
}

/**
 * Computes the granular hand-card aspects required to solve a single `CardPickSelection`.
 */
export function requiredHandAspectsForCardPickSelection(
  selection: CardPickSelection,
): Set<HandCardAspect> {
  const aspects = new Set<HandCardAspect>();
  let hasFaceSlot = false;
  for (const s of selection.slots) {
    if (s.kind === 'np') {
      aspects.add('np_usable');
    } else if (s.kind === 'face') {
      hasFaceSlot = true;
      aspects.add('usable');
      if (s.member) aspects.add('owners');
      if (s.colors && s.colors.length > 0) aspects.add('colors');
      if (s.minCritRate !== undefined) aspects.add('crit_rates');
    }
  }
  const prefs =
    selection.preferences && selection.preferences.length > 0
      ? selection.preferences
      : DEFAULT_CARD_PREFERENCES;
  if (hasFaceSlot && prefs.includes('crit')) {
    aspects.add('crit_rates');
  }
  if (
    hasFaceSlot &&
    (prefs.includes('buster') || prefs.includes('arts') || prefs.includes('quick'))
  ) {
    aspects.add('colors');
  }
  if (selection.chainGoal === 'brave_chain') {
    aspects.add('owners');
  } else if (selection.chainGoal === 'color_chain' || selection.chainGoal === 'mighty_chain') {
    aspects.add('colors');
  }
  return aspects;
}

/**
 * Statically unions all required hand-card aspects across every rule's `when` & `pick` and
 * `defaultPick` of a `PickCardsInstruction`.
 */
export function requiredHandAspectsForPickCards(
  inst: PickCardsInstruction,
): Set<HandCardAspect> {
  const aspects = new Set<HandCardAspect>();
  for (const rule of inst.rules ?? []) {
    if (rule.when) {
      for (const a of requiredHandAspectsForCondition(rule.when)) aspects.add(a);
    }
    for (const a of requiredHandAspectsForCardPickSelection(rule.pick)) aspects.add(a);
  }
  if (inst.defaultPick.kind === 'pick') {
    for (const a of requiredHandAspectsForCardPickSelection(inst.defaultPick.pick)) aspects.add(a);
  } else if (inst.defaultPick.kind === 'auto_max_damage') {
    aspects.add('owners');
    aspects.add('colors');
    aspects.add('usable');
    aspects.add('np_usable');
  }
  return aspects;
}

/**
 * Returns true if evaluating `expr` requires observing current hand cards or card crit rates
 * (`command_cards.*` or `status_crit.cardCritRate`).
 */
export function conditionRequiresHandObservation(expr: ConditionExpr | undefined): boolean {
  return requiredHandAspectsForCondition(expr).size > 0;
}

export function evaluateConditionalTurn(
  plan: ConditionalBattlePlan,
  turnIndex: number,
  initialObs: BattleObservationSnapshot,
): TurnEvaluationResult {
  const turn = plan.turns[turnIndex];
  const initialTurnHandCards: ObservedCard[] | null =
    initialObs.initialTurnHandCards !== undefined
      ? initialObs.initialTurnHandCards
        ? initialObs.initialTurnHandCards.map((c) => ({ ...c }))
        : null
      : initialObs.cards
        ? initialObs.cards.map((c) => ({ ...c }))
        : null;
  const freshHandAspects = new Set<HandCardAspect>(
    initialObs.handCardsValidForClicking === false || initialObs.cards === null
      ? []
      : HAND_CARD_ASPECTS,
  );
  const isAllHandFresh = (): boolean => freshHandAspects.size === HAND_CARD_ASPECTS.length;

  const resolvedObsTotalWaves =
    initialObs.progress.totalWaves !== undefined
      ? initialObs.progress.totalWaves
      : initialObs.totalWaves !== undefined
        ? initialObs.totalWaves
        : (plan.totalWaves ?? null);

  const obs: BattleObservationSnapshot = {
    ...initialObs,
    progress: {
      ...initialObs.progress,
      totalWaves: resolvedObsTotalWaves,
    },
    ...(initialObs.enemyRoster ? { enemyRoster: { ...initialObs.enemyRoster } } : {}),
    roster: {
      frontline: initialObs.roster.frontline.map((m) => (m ? { ...m } : null)),
      backline: initialObs.roster.backline.map((m) => (m ? { ...m } : null)),
      retreated: initialObs.roster.retreated.map((m) => ({ ...m })),
    },
    cards: initialObs.cards ? initialObs.cards.map((c) => ({ ...c })) : null,
    initialTurnHandCards,
    handCardsValidForClicking: isAllHandFresh(),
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

  const invalidateHandAspects = (effects?: readonly HandCardAspect[] | null): void => {
    if (effects == null) {
      freshHandAspects.clear();
    } else {
      for (const aspect of effects) {
        freshHandAspects.delete(aspect);
      }
    }
    obs.handCardsValidForClicking = isAllHandFresh();
  };

  const maybeRefreshHand = (
    reason: 'branch' | 'pickCards',
    instructionId: string,
    neededAspects: Iterable<HandCardAspect>,
  ): void => {
    let missing = false;
    for (const aspect of neededAspects) {
      if (!freshHandAspects.has(aspect)) {
        missing = true;
        break;
      }
    }
    if (!missing) return;
    if (!obs.onRefreshHand) return;
    const refreshed = obs.onRefreshHand({
      reason,
      instructionId,
      roster: obs.roster,
      executionLog: obs.executionLog,
    });
    if (!refreshed) return;
    if ('cards' in refreshed) {
      obs.cards = refreshed.cards ? refreshed.cards.map((c) => ({ ...c })) : null;
      freshHandAspects.clear();
      if (obs.cards !== null) {
        for (const aspect of HAND_CARD_ASPECTS) freshHandAspects.add(aspect);
      }
      obs.handCardsValidForClicking = isAllHandFresh();
    }
    if (refreshed.npUsable) {
      obs.npUsable = { ...obs.npUsable, ...refreshed.npUsable };
    }
  };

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
      initialTurnHandCards,
      freshHandAspects: [...freshHandAspects],
      handCardsValidForClicking: isAllHandFresh(),
    };
  }

  let pendingMergeId: string | null = null;
  const turnMergeMap = new Map((turn.merges ?? []).map((m) => [m.id, m]));

  const runList = (instructions: ConditionalInstruction[]): void => {
    for (const inst of instructions) {
      if (status !== 'completed' || turnEnded || pendingMergeId !== null) return;
      switch (inst.type) {
        case 'branch': {
          const branchMap = new Map(inst.branches.map((b) => [b.id, b]));
          const needed = new Set<HandCardAspect>();
          for (const r of inst.routes) {
            for (const a of requiredHandAspectsForCondition(r.when)) needed.add(a);
          }
          if (needed.size > 0) {
            maybeRefreshHand('branch', inst.id, needed);
          }
          let handled = false;
          for (const r of inst.routes) {
            const tri = evaluateCondition(r.when, obs);
            if (tri === 'true') {
              const target = branchMap.get(r.targetBranchId);
              if (!target) {
                status = 'paused_error';
                pauseReason = `branch_${inst.id}_missing_target_${r.targetBranchId}`;
                return;
              }
              branchHits[inst.id] = target.id;
              obs.executionLog.lastBranchHit[inst.id] = target.id;
              executedSteps.push({
                instructionId: inst.id,
                type: 'branch',
                detail: { hit: target.id, routeId: r.id },
              });
              runList(target.actions);
              if (status === 'completed' && !turnEnded && pendingMergeId === null && target.convergeTo) {
                pendingMergeId = target.convergeTo;
              }
              handled = true;
              break;
            }
            if (tri === 'unknown') {
              branchHits[inst.id] = 'onUnknown';
              obs.executionLog.lastBranchHit[inst.id] = 'onUnknown';
              executedSteps.push({
                instructionId: inst.id,
                type: 'branch',
                detail: { hit: 'onUnknown', unknownRoute: r.id },
              });
              const handler = inst.onUnknown ?? { policy: 'pause' as const };
              if (handler.policy === 'fallback' && handler.actions) {
                runList(handler.actions);
              } else {
                status = 'paused_unknown';
                pauseReason = `branch_${inst.id}_route_${r.id}_unknown`;
              }
              handled = true;
              break;
            }
          }
          if (!handled) {
            if (inst.defaultBranchId != null) {
              const defTarget = branchMap.get(inst.defaultBranchId);
              if (!defTarget) {
                status = 'paused_error';
                pauseReason = `branch_${inst.id}_missing_default_${inst.defaultBranchId}`;
                return;
              }
              branchHits[inst.id] = defTarget.id;
              obs.executionLog.lastBranchHit[inst.id] = defTarget.id;
              executedSteps.push({
                instructionId: inst.id,
                type: 'branch',
                detail: { hit: defTarget.id, isDefault: true },
              });
              runList(defTarget.actions);
              if (status === 'completed' && !turnEnded && pendingMergeId === null && defTarget.convergeTo) {
                pendingMergeId = defTarget.convergeTo;
              }
            } else {
              branchHits[inst.id] = 'none';
              obs.executionLog.lastBranchHit[inst.id] = 'none';
              executedSteps.push({ instructionId: inst.id, type: 'branch', detail: { hit: 'none' } });
            }
          }
          break;
        }
        case 'orderChange': {
          const startId = resolveMemberRefInstanceId(inst.starting, obs.roster);
          const subId = resolveMemberRefInstanceId(inst.sub, obs.roster);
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
          invalidateHandAspects(null);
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
          const actorId = resolveMemberRefInstanceId(inst.actor, obs.roster);
          const frontIdx = actorId ? obs.roster.frontline.findIndex((m) => m?.instanceId === actorId) : -1;
          if (frontIdx < 0) {
            status = 'paused_error';
            pauseReason = `useSkill_${inst.id}_actor_not_on_frontline`;
            return;
          }
          const targetId = inst.target ? resolveMemberRefInstanceId(inst.target, obs.roster) : null;
          obs.executionLog.confirmedSkills[inst.id] = 'confirmed';
          invalidateHandAspects(inst.handEffects);
          executedSteps.push({
            instructionId: inst.id,
            type: 'useSkill',
            detail: { actorInstanceId: actorId, frontSlot: frontIdx + 1, skillSlot: inst.skillSlot, targetInstanceId: targetId },
          });
          break;
        }
        case 'masterSkill': {
          const targetId = inst.target ? resolveMemberRefInstanceId(inst.target, obs.roster) : null;
          obs.executionLog.confirmedSkills[inst.id] = 'confirmed';
          invalidateHandAspects(inst.handEffects);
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
          invalidateHandAspects(['owners', 'colors', 'usable', 'crit_rates']);
          executedSteps.push({ instructionId: inst.id, type: 'shuffle' });
          break;
        }
        case 'pickCards': {
          const pickNeeded = requiredHandAspectsForPickCards(inst);
          if (pickNeeded.size > 0) {
            maybeRefreshHand('pickCards', inst.id, pickNeeded);
          }

          let resolved = false;
          for (const rule of inst.rules ?? []) {
            if (rule.when) {
              const tri = evaluateCondition(rule.when, obs);
              if (tri === 'false') continue;
              if (tri === 'unknown') {
                branchHits[inst.id] = 'onUnknown';
                obs.executionLog.lastBranchHit[inst.id] = 'onUnknown';
                const handler = inst.onUnknown ?? { policy: 'pause' as const };
                if (handler.policy === 'fallback' && handler.actions) {
                  runList(handler.actions);
                } else {
                  status = 'paused_unknown';
                  pauseReason = `pickCards_${inst.id}_rule_${rule.id}_unknown`;
                }
                resolved = true;
                break;
              }
            }
            const result = solveCardPickSelection(rule.pick, obs);
            if (result.ok) {
              pickedCards = result.picks;
              turnEnded = true;
              branchHits[inst.id] = rule.id;
              obs.executionLog.lastBranchHit[inst.id] = rule.id;
              executedSteps.push({
                instructionId: inst.id,
                type: 'pickCards',
                detail: { picks: result.picks, ruleId: rule.id },
              });
              resolved = true;
              break;
            }
            if (rule.onUnmatched === 'pause') {
              branchHits[inst.id] = rule.id;
              obs.executionLog.lastBranchHit[inst.id] = rule.id;
              status = 'paused_error';
              pauseReason = result.reason ?? `pickCards_${inst.id}_rule_${rule.id}_unmatched`;
              return;
            }
          }

          if (!resolved && status === 'completed' && !turnEnded) {
            const def = inst.defaultPick;
            if (def.kind === 'standard_auto') {
              pickedCards = [{ kind: 'auto' }, { kind: 'auto' }, { kind: 'auto' }];
              turnEnded = true;
              branchHits[inst.id] = 'default:standard_auto';
              obs.executionLog.lastBranchHit[inst.id] = 'default:standard_auto';
              executedSteps.push({
                instructionId: inst.id,
                type: 'pickCards',
                detail: { picks: pickedCards, defaultKind: 'standard_auto' },
              });
            } else if (def.kind === 'auto_max_damage') {
              const explicitNpFrontSlots: number[] | undefined =
                Array.isArray(def.nps) && def.nps.length > 0
                  ? def.nps
                      .map((ref) => {
                        const id = resolveMemberRefInstanceId(ref, obs.roster);
                        if (!id) return -1;
                        return obs.roster.frontline.findIndex((m) => m?.instanceId === id);
                      })
                      .filter((idx) => idx >= 0)
                  : undefined;
              const result = solveAutoMaxDamageFromObservation({
                obs,
                forceGrandScore: Boolean(plan.forceGrandScore),
                servantMeta: plan.servantMeta,
                explicitNpFrontSlots,
                objective: def.objective ?? 'max_min_damage',
              });
              if (!result.ok) {
                status = 'paused_error';
                pauseReason = result.reason ?? `pickCards_${inst.id}_auto_max_damage_failed`;
                return;
              }
              pickedCards = result.picks;
              turnEnded = true;
              branchHits[inst.id] = 'default:auto_max_damage';
              obs.executionLog.lastBranchHit[inst.id] = 'default:auto_max_damage';
              executedSteps.push({
                instructionId: inst.id,
                type: 'pickCards',
                detail: {
                  picks: result.picks,
                  defaultKind: 'auto_max_damage',
                  forceGrandScore: Boolean(plan.forceGrandScore),
                  ...(result.summaryLabel ? { summaryLabel: result.summaryLabel } : {}),
                },
              });
            } else if (def.kind === 'pause') {
              branchHits[inst.id] = 'default:pause';
              obs.executionLog.lastBranchHit[inst.id] = 'default:pause';
              status = 'paused_error';
              pauseReason = def.reason || `pickCards_${inst.id}_default_pause`;
              return;
            } else {
              const result = solveCardPickSelection(def.pick, obs);
              if (!result.ok) {
                status = 'paused_error';
                pauseReason = result.reason ?? `pickCards_${inst.id}_default_failed`;
                return;
              }
              pickedCards = result.picks;
              turnEnded = true;
              branchHits[inst.id] = 'default:pick';
              obs.executionLog.lastBranchHit[inst.id] = 'default:pick';
              executedSteps.push({
                instructionId: inst.id,
                type: 'pickCards',
                detail: { picks: result.picks, defaultKind: 'pick' },
              });
            }
          }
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
          const tri = evaluateCondition(inst.condition, obs);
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

  const visitedMerges = new Set<string>();
  while (
    pendingMergeId !== null &&
    status === 'completed' &&
    !turnEnded &&
    !visitedMerges.has(pendingMergeId)
  ) {
    const currentMergeId: string = pendingMergeId;
    pendingMergeId = null;
    visitedMerges.add(currentMergeId);
    const merge = turnMergeMap.get(currentMergeId);
    if (!merge) {
      status = 'paused_error';
      pauseReason = `turn_${turn.id}_missing_merge_${currentMergeId}`;
      break;
    }
    runList(merge.actions);
    if (status === 'completed' && !turnEnded && pendingMergeId === null && merge.convergeTo) {
      pendingMergeId = merge.convergeTo;
    }
  }

  return {
    status,
    pauseReason,
    branchHits,
    executedSteps,
    pickedCards,
    finalRoster: obs.roster,
    finalBindings: bindings,
    executionLog: obs.executionLog,
    initialTurnHandCards,
    freshHandAspects: [...freshHandAspects],
    handCardsValidForClicking: isAllHandFresh(),
  };
}
