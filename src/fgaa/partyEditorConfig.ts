import type { FgaConfig, JsonValue } from './battleLibrary';
import { readChaldeaConfig } from './chaldeaConfig';
import {
  checkConditionalPlanCapabilities,
  readConditionalBattlePlan,
  validateConditionalBattlePlan,
  type ConditionExpr,
  type ConditionalBattlePlan,
  type ConditionalInstruction,
} from './conditionalBattle';
import type { Formation, FormationSlot } from './formation';

type JsonObject = { [key: string]: JsonValue };

/** Separate top-level versioned key so legacy FGA keys and v1 fgaa_chaldea stay untouched. */
export const partyEditorConfigKey = 'fgaa_party_editor';
export const PARTY_EDITOR_VERSION = 1;
export const MAX_SUPPORT_CE_CANDIDATES = 3;
export const SUPPORT_SCORE_MIN = 0;
export const SUPPORT_SCORE_MAX = 9999;

export const memberTypes = ['own', 'player_support', 'story_npc'] as const;
export type MemberType = (typeof memberTypes)[number];

export const supportMemberTypes = ['player_support', 'story_npc'] as const;
export type SupportMemberType = (typeof supportMemberTypes)[number];

export const supportCriteriaSources = ['legacy', 'formation', 'custom'] as const;
export type SupportCriteriaSource = (typeof supportCriteriaSources)[number];

export const supportClassTabs = ['current', 'class', 'all', 'mix'] as const;
export type SupportClassTab = (typeof supportClassTabs)[number];

export const bondCeEffects = ['any', 'original', 'np50'] as const;
export type BondCeEffect = (typeof bondCeEffects)[number];

export type SupportCeCandidate = JsonObject & {
  ceId: number;
  requireMlb: boolean;
  /** Original MLB status from imported plans (simulation reference only; runtime treats requireMlb=false as any). */
  recordedMlb?: boolean | null;
};

export type ExtendedSupportCriteria = JsonObject & {
  memberType: SupportMemberType;
  servantId: number | null;
  /** Optional form constraint (0 = base form, positive ID = specific form). Null = unlimited; never inferred from default art. */
  formId: number | null;
  minLevel: number | null;
  minNpLevel: number | null;
  minSkillLevels: (number | null)[];
  minAppendLevels: (number | null)[];
  maxAscended: boolean | null;
  classTab: SupportClassTab;
  alsoCheckAll?: boolean;
  alsoCheckMix?: boolean;
  /** 0..9999; null = unset/unlimited, explicit 0 = must read and satisfy >= 0. */
  classScore: number | null;
  /** 0..9999; null = unset/unlimited, explicit 0 = must read grand score after '/' and satisfy >= 0. */
  grandScore: number | null;
  grandSupport: boolean;
  /** Slot 1 normal CE candidates (0..3 unique CE IDs; 0 = unlimited). */
  normalCeCandidates: SupportCeCandidate[];
  /** Slot 2 bond CE effect (applies when grandSupport is true). */
  bondCeEffect: BondCeEffect;
  /** Slot 3 extra CE candidates (0..3 unique CE IDs; applies when grandSupport is true). */
  extraCeCandidates: SupportCeCandidate[];
  friendsOnly: boolean | null;
  friendNames: string[];
  allowStoryNpcFallback: boolean;
};

export type PartySlotMeta = JsonObject & {
  instanceId: string;
  memberType: MemberType;
};

export type PartyEditorConfig = JsonObject & {
  version: 1;
  costLimit?: number | null;
  slots?: PartySlotMeta[];
  supportSource?: SupportCriteriaSource;
  formationSupportCriteria?: ExtendedSupportCriteria | null;
  customSupportCriteria?: ExtendedSupportCriteria | null;
  /** Explicit serialized runtime-unsupported guard flag when extended execution features are active. */
  runtimeUnsupported?: boolean;
  /** Reserved versioned hook for Phase 3 conditional battle tree (docs/phase3-conditional-battle.md). */
  conditionalBattle?: JsonObject | null;
};

export type PartyEditorConfigState =
  | { kind: 'absent' }
  | { kind: 'ready'; value: PartyEditorConfig }
  | { kind: 'unsupported'; raw: JsonValue }
  | { kind: 'invalid'; field: string; raw: JsonValue };

export interface SupportCriteriaValidationIssue {
  severity: 'error' | 'warning';
  field: string;
  code: string;
}

export interface SupportCriteriaDiff {
  field: string;
  before: string | number | boolean | null;
  after: string | number | boolean | null;
}

export interface LegacySupportSummary {
  mode: string;
  supportClass: string;
  alsoCheckAll: boolean;
  servants: string[];
  craftEssences: string[];
  mlb: boolean;
  maxAscended: boolean;
  maxSkills: [boolean, boolean, boolean];
  grandServant: boolean;
  bondCeEffect: string;
  requireBothNormalAndRewardMatch: boolean;
  friendsOnly: boolean;
  friendNames: string[];
}

export interface EffectiveSupportSummary {
  source: SupportCriteriaSource;
  activeCriteria: ExtendedSupportCriteria | null;
  legacySummary: LegacySupportSummary | null;
  requiresExtendedRuntime: boolean;
  unsupportedReasons: string[];
  issues: SupportCriteriaValidationIssue[];
}

export interface PartyEditorRuntimeGuardResult {
  blocked: boolean;
  reasons: string[];
  /** True when fgaa_party_editor only stores non-runtime editor metadata (e.g. costLimit) and should be omitted from legacy host snapshots. */
  stripEditorMetadataForHost: boolean;
  /** True when valid v1 extended support and/or P0 live conditional battle is enabled and ready for the Kotlin host runtime. */
  hostRuntimeReady: boolean;
}

const isObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const isIntIn = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
const isNullableIntIn = (value: unknown, min: number, max: number): boolean =>
  value === null || isIntIn(value, min, max);
const isPositiveId = (value: unknown): value is number =>
  isIntIn(value, 1, Number.MAX_SAFE_INTEGER);
const isNullableId = (value: unknown): boolean => value === null || isPositiveId(value);
const isNullableBool = (value: unknown): boolean => value === null || typeof value === 'boolean';
const isIntVector = (value: unknown, length: number, min: number, max: number): boolean =>
  Array.isArray(value) && value.length === length && value.every((n) => isNullableIntIn(n, min, max));

export function defaultSlotMeta(supportSlot = 2): PartySlotMeta[] {
  return Array.from({ length: 6 }, (_, index) => ({
    instanceId: `slot-${index + 1}`,
    memberType: index === supportSlot ? 'player_support' : 'own',
  }));
}

export function emptyExtendedSupportCriteria(
  overrides?: Partial<ExtendedSupportCriteria>,
): ExtendedSupportCriteria {
  return {
    memberType: 'player_support',
    servantId: null,
    formId: null,
    minLevel: null,
    minNpLevel: null,
    minSkillLevels: [null, null, null],
    minAppendLevels: [null, null, null, null, null],
    maxAscended: null,
    classTab: 'current',
    alsoCheckAll: false,
    alsoCheckMix: false,
    classScore: null,
    grandScore: null,
    grandSupport: false,
    normalCeCandidates: [],
    bondCeEffect: 'any',
    extraCeCandidates: [],
    friendsOnly: null,
    friendNames: [],
    allowStoryNpcFallback: false,
    ...overrides,
  };
}

export function emptyPartyEditorConfig(supportSlot = 2): PartyEditorConfig {
  return {
    version: 1,
    costLimit: null,
    slots: defaultSlotMeta(supportSlot),
    supportSource: 'legacy',
    formationSupportCriteria: null,
    customSupportCriteria: null,
    runtimeUnsupported: false,
  };
}

function validateCeCandidateList(value: unknown, field: string): string | null {
  if (!Array.isArray(value) || value.length > MAX_SUPPORT_CE_CANDIDATES) return field;
  const seen = new Set<number>();
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (!isObject(item)) return `${field}.${i}`;
    if (!isPositiveId(item.ceId)) return `${field}.${i}.ceId`;
    if (seen.has(item.ceId)) return `${field}.${i}.duplicate`;
    seen.add(item.ceId);
    if (typeof item.requireMlb !== 'boolean') return `${field}.${i}.requireMlb`;
    if ('recordedMlb' in item && !isNullableBool(item.recordedMlb)) {
      return `${field}.${i}.recordedMlb`;
    }
  }
  return null;
}

function validateCriteriaShape(value: unknown, prefix: string): string | null {
  if (!isObject(value)) return prefix;
  if (!supportMemberTypes.includes(value.memberType as SupportMemberType)) {
    return `${prefix}.memberType`;
  }
  if (!isNullableId(value.servantId)) return `${prefix}.servantId`;
  if (!isNullableIntIn(value.formId, 0, Number.MAX_SAFE_INTEGER)) return `${prefix}.formId`;
  if (!isNullableIntIn(value.minLevel, 1, 120)) return `${prefix}.minLevel`;
  if (!isNullableIntIn(value.minNpLevel, 1, 5)) return `${prefix}.minNpLevel`;
  if (!isIntVector(value.minSkillLevels, 3, 1, 10)) return `${prefix}.minSkillLevels`;
  if (!isIntVector(value.minAppendLevels, 5, 1, 10)) return `${prefix}.minAppendLevels`;
  if (!isNullableBool(value.maxAscended)) return `${prefix}.maxAscended`;
  if (!supportClassTabs.includes(value.classTab as SupportClassTab)) return `${prefix}.classTab`;
  if ('alsoCheckAll' in value && typeof value.alsoCheckAll !== 'boolean') {
    return `${prefix}.alsoCheckAll`;
  }
  if ('alsoCheckMix' in value && typeof value.alsoCheckMix !== 'boolean') {
    return `${prefix}.alsoCheckMix`;
  }
  if (!isNullableIntIn(value.classScore, SUPPORT_SCORE_MIN, SUPPORT_SCORE_MAX)) {
    return `${prefix}.classScore`;
  }
  if (!isNullableIntIn(value.grandScore, SUPPORT_SCORE_MIN, SUPPORT_SCORE_MAX)) {
    return `${prefix}.grandScore`;
  }
  if (typeof value.grandSupport !== 'boolean') return `${prefix}.grandSupport`;
  const normalErr = validateCeCandidateList(
    value.normalCeCandidates,
    `${prefix}.normalCeCandidates`,
  );
  if (normalErr) return normalErr;
  if (!bondCeEffects.includes(value.bondCeEffect as BondCeEffect)) {
    return `${prefix}.bondCeEffect`;
  }
  const extraErr = validateCeCandidateList(value.extraCeCandidates, `${prefix}.extraCeCandidates`);
  if (extraErr) return extraErr;
  if (!isNullableBool(value.friendsOnly)) return `${prefix}.friendsOnly`;
  if (
    !Array.isArray(value.friendNames) ||
    !value.friendNames.every((name) => typeof name === 'string')
  ) {
    return `${prefix}.friendNames`;
  }
  if (typeof value.allowStoryNpcFallback !== 'boolean') {
    return `${prefix}.allowStoryNpcFallback`;
  }
  return null;
}

/** Reads versioned fgaa_party_editor while keeping unknown fields and future versions exportable. */
export function readPartyEditorConfig(data: FgaConfig): PartyEditorConfigState {
  if (!(partyEditorConfigKey in data)) return { kind: 'absent' };
  const raw = structuredClone(data[partyEditorConfigKey]);
  const invalid = (field: string): PartyEditorConfigState => ({ kind: 'invalid', field, raw });
  if (!isObject(raw)) return invalid(partyEditorConfigKey);
  if (!isPositiveId(raw.version)) return invalid('version');
  if (raw.version !== PARTY_EDITOR_VERSION) return { kind: 'unsupported', raw };
  if ('costLimit' in raw && !isNullableIntIn(raw.costLimit, 0, 999)) return invalid('costLimit');
  if ('slots' in raw) {
    if (!Array.isArray(raw.slots) || raw.slots.length !== 6) return invalid('slots');
    const seenIds = new Set<string>();
    for (let i = 0; i < raw.slots.length; i++) {
      const slot = raw.slots[i];
      if (!isObject(slot)) return invalid(`slots.${i}`);
      if (typeof slot.instanceId !== 'string' || !slot.instanceId.trim() || seenIds.has(slot.instanceId)) {
        return invalid(`slots.${i}.instanceId`);
      }
      seenIds.add(slot.instanceId);
      if (!memberTypes.includes(slot.memberType as MemberType)) {
        return invalid(`slots.${i}.memberType`);
      }
    }
  }
  if (
    'supportSource' in raw &&
    !supportCriteriaSources.includes(raw.supportSource as SupportCriteriaSource)
  ) {
    return invalid('supportSource');
  }
  if ('formationSupportCriteria' in raw && raw.formationSupportCriteria !== null) {
    const err = validateCriteriaShape(raw.formationSupportCriteria, 'formationSupportCriteria');
    if (err) return invalid(err);
  }
  if ('customSupportCriteria' in raw && raw.customSupportCriteria !== null) {
    const err = validateCriteriaShape(raw.customSupportCriteria, 'customSupportCriteria');
    if (err) return invalid(err);
  }
  if ('runtimeUnsupported' in raw && typeof raw.runtimeUnsupported !== 'boolean') {
    return invalid('runtimeUnsupported');
  }
  if ('conditionalBattle' in raw && raw.conditionalBattle !== null && !isObject(raw.conditionalBattle)) {
    return invalid('conditionalBattle');
  }
  return { kind: 'ready', value: raw as PartyEditorConfig };
}

/** Validates semantic rules for extended support criteria (bounds, dependent constraints, grand slots). */
export function validateExtendedSupportCriteria(
  criteria: ExtendedSupportCriteria,
): SupportCriteriaValidationIssue[] {
  const issues: SupportCriteriaValidationIssue[] = [];
  const shapeErr = validateCriteriaShape(criteria, 'criteria');
  if (shapeErr) {
    issues.push({ severity: 'error', field: shapeErr, code: 'invalid_shape' });
    return issues;
  }
  if (criteria.servantId === null) {
    const hasDependent =
      criteria.formId !== null ||
      criteria.minLevel !== null ||
      criteria.minNpLevel !== null ||
      criteria.minSkillLevels.some((v) => v !== null) ||
      criteria.minAppendLevels.some((v) => v !== null) ||
      criteria.maxAscended === true;
    if (hasDependent) {
      issues.push({
        severity: 'error',
        field: 'servantId',
        code: 'dependent_constraint_without_servant',
      });
    }
    if (criteria.classTab === 'class') {
      issues.push({
        severity: 'error',
        field: 'classTab',
        code: 'class_tab_requires_servant',
      });
    }
  }
  if (!criteria.grandSupport) {
    if (criteria.extraCeCandidates.length > 0) {
      issues.push({
        severity: 'warning',
        field: 'extraCeCandidates',
        code: 'grand_extra_ce_inactive',
      });
    }
    if (criteria.bondCeEffect !== 'any') {
      issues.push({
        severity: 'warning',
        field: 'bondCeEffect',
        code: 'grand_bond_effect_inactive',
      });
    }
  }
  if (criteria.classTab !== 'class' && (criteria.alsoCheckAll || criteria.alsoCheckMix)) {
    issues.push({
      severity: 'warning',
      field: 'classTab',
      code: 'extra_tab_flag_only_applies_to_class_tab',
    });
  }
  return issues;
}

const knownPartyEditorKeys = new Set([
  'version',
  'costLimit',
  'slots',
  'supportSource',
  'formationSupportCriteria',
  'customSupportCriteria',
  'runtimeUnsupported',
  'conditionalBattle',
]);

const knownSlotMetaKeys = new Set(['instanceId', 'memberType']);

const knownSupportCriteriaKeys = new Set([
  'memberType',
  'servantId',
  'formId',
  'minLevel',
  'minNpLevel',
  'minSkillLevels',
  'minAppendLevels',
  'maxAscended',
  'classTab',
  'alsoCheckAll',
  'alsoCheckMix',
  'classScore',
  'grandScore',
  'grandSupport',
  'normalCeCandidates',
  'bondCeEffect',
  'extraCeCandidates',
  'friendsOnly',
  'friendNames',
  'allowStoryNpcFallback',
]);

const knownCeCandidateKeys = new Set(['ceId', 'requireMlb', 'recordedMlb']);

const knownCondPlanKeys = new Set(['version', 'groups', 'turns', 'maxTotalTurns', 'totalWaves']);
const knownCondTurnKeys = new Set(['id', 'wave', 'turn', 'actions', 'merges']);
const knownCondGroupKeys = new Set(['id', 'label', 'actions']);
const knownCondBranchTargetKeys = new Set(['id', 'label', 'actions', 'convergeTo']);
const knownCondBranchMergeKeys = new Set(['id', 'label', 'actions', 'convergeTo']);
const knownCondBranchRouteKeys = new Set(['id', 'when', 'targetBranchId']);
const knownUnknownHandlerKeys = new Set(['policy', 'maxRereads', 'actions']);
const knownCardSlotReqKeys = new Set([
  'kind',
  'member',
  'colors',
  'minCritRate',
  'requireEffective',
  'avoidResist',
]);
const knownCardPickSelectionKeys = new Set(['slots', 'preferences', 'chainGoal']);
const knownCardPickRuleKeys = new Set(['id', 'label', 'when', 'pick', 'onUnmatched']);
const knownCardPickDefaultKeysByKind: Record<string, Set<string>> = {
  pick: new Set(['kind', 'pick']),
  standard_auto: new Set(['kind']),
  pause: new Set(['kind', 'reason']),
};

const knownMemberRefKeysByKind: Record<string, Set<string>> = {
  instance: new Set(['kind', 'instanceId']),
  support: new Set(['kind']),
  frontSlot: new Set(['kind', 'slot']),
};

const knownCondExprKeysByKind: Record<string, Set<string>> = {
  atomic: new Set([
    'kind',
    'subject',
    'attribute',
    'op',
    'value',
    'valueMax',
    'compareAttribute',
    'member',
    'members',
    'frontSlot',
    'color',
    'minCritRate',
    'includeNp',
    'usableOnly',
    'actionId',
    'groupId',
    'branchId',
  ]),
  quantifier: new Set([
    'kind',
    'mode',
    'candidates',
    'emptySetPolicy',
    'bindAs',
    'predicate',
    'op',
    'value',
    'valueMax',
  ]),
  all: new Set(['kind', 'items']),
  any: new Set(['kind', 'items']),
  not: new Set(['kind', 'item']),
};

const knownInstructionKeysByType: Record<string, Set<string>> = {
  branch: new Set(['id', 'type', 'branches', 'routes', 'defaultBranchId', 'onUnknown']),
  useSkill: new Set(['id', 'type', 'actor', 'skillSlot', 'target', 'choice', 'onUnavailable', 'handEffects']),
  masterSkill: new Set(['id', 'type', 'skillSlot', 'target', 'onUnavailable', 'handEffects']),
  switchTarget: new Set(['id', 'type', 'strategy', 'enemySlot']),
  orderChange: new Set(['id', 'type', 'starting', 'sub']),
  shuffle: new Set(['id', 'type', 'skillSource', 'actor', 'skillSlot', 'maxPerBattle', 'maxPerWave']),
  pickCards: new Set(['id', 'type', 'rules', 'defaultPick', 'onUnknown', 'expectedNextWave']),
  callGroup: new Set(['id', 'type', 'groupId', 'frequency']),
  waitState: new Set(['id', 'type', 'targetState', 'maxRereads']),
  waitNextTurn: new Set(['id', 'type', 'maxTurns', 'cardPolicy', 'pickCards']),
  followUp: new Set(['id', 'type', 'maxTurns', 'actions', 'onLimitReached', 'fallbackActions']),
  assertOrPause: new Set(['id', 'type', 'condition', 'reason', 'action']),
};

function hasUnknownKeys(obj: Record<string, unknown>, allowlist: Set<string>): boolean {
  return Object.keys(obj).some((key) => !allowlist.has(key));
}

function hasUnknownMemberRefKeys(ref: unknown): boolean {
  if (!isObject(ref) || typeof ref.kind !== 'string') return true;
  const allow = knownMemberRefKeysByKind[ref.kind];
  return !allow || hasUnknownKeys(ref, allow);
}

function hasUnknownCardSlotReqKeys(slot: unknown): boolean {
  if (!isObject(slot) || hasUnknownKeys(slot, knownCardSlotReqKeys)) return true;
  if ('member' in slot && slot.member !== undefined && hasUnknownMemberRefKeys(slot.member)) return true;
  return false;
}

function hasUnknownCardPickSelectionKeys(selection: unknown): boolean {
  if (!isObject(selection) || hasUnknownKeys(selection, knownCardPickSelectionKeys)) return true;
  if (!Array.isArray(selection.slots) || selection.slots.some((s) => hasUnknownCardSlotReqKeys(s))) {
    return true;
  }
  return false;
}

function hasUnknownConditionKeys(expr: ConditionExpr): boolean {
  const allow = knownCondExprKeysByKind[expr.kind];
  if (!allow || hasUnknownKeys(expr, allow)) return true;
  if (expr.kind === 'atomic') {
    if (expr.member !== undefined && hasUnknownMemberRefKeys(expr.member)) return true;
    if (expr.members !== undefined && (!Array.isArray(expr.members) || expr.members.some((m) => hasUnknownMemberRefKeys(m)))) return true;
    return false;
  }
  if (expr.kind === 'all' || expr.kind === 'any') {
    return !Array.isArray(expr.items) || expr.items.some((item) => hasUnknownConditionKeys(item));
  }
  if (expr.kind === 'not') {
    return hasUnknownConditionKeys(expr.item);
  }
  if (expr.kind === 'quantifier') {
    if (!Array.isArray(expr.candidates) || expr.candidates.some((c) => hasUnknownMemberRefKeys(c))) return true;
    return hasUnknownConditionKeys(expr.predicate);
  }
  return true;
}

function hasUnknownInstructionListKeys(list: ConditionalInstruction[]): boolean {
  if (!Array.isArray(list)) return true;
  for (const inst of list) {
    const allow = knownInstructionKeysByType[inst.type];
    if (!allow || hasUnknownKeys(inst, allow)) return true;
    if (inst.type === 'branch') {
      if (!Array.isArray(inst.branches)) return true;
      for (const b of inst.branches) {
        if (hasUnknownKeys(b, knownCondBranchTargetKeys)) return true;
        if (hasUnknownInstructionListKeys(b.actions)) return true;
      }
      if (!Array.isArray(inst.routes)) return true;
      for (const route of inst.routes) {
        if (hasUnknownKeys(route, knownCondBranchRouteKeys)) return true;
        if (hasUnknownConditionKeys(route.when)) return true;
      }
      if (inst.onUnknown) {
        if (hasUnknownKeys(inst.onUnknown, knownUnknownHandlerKeys)) return true;
        if (inst.onUnknown.actions && hasUnknownInstructionListKeys(inst.onUnknown.actions)) return true;
      }
    } else if (inst.type === 'useSkill') {
      if (hasUnknownMemberRefKeys(inst.actor)) return true;
      if (inst.target != null && hasUnknownMemberRefKeys(inst.target)) return true;
    } else if (inst.type === 'masterSkill') {
      if (inst.target != null && hasUnknownMemberRefKeys(inst.target)) return true;
    } else if (inst.type === 'orderChange') {
      if (hasUnknownMemberRefKeys(inst.starting) || hasUnknownMemberRefKeys(inst.sub)) return true;
    } else if (inst.type === 'shuffle') {
      if (inst.actor !== undefined && hasUnknownMemberRefKeys(inst.actor)) return true;
    } else if (inst.type === 'pickCards') {
      if (inst.rules !== undefined) {
        if (!Array.isArray(inst.rules)) return true;
        for (const rule of inst.rules) {
          if (hasUnknownKeys(rule, knownCardPickRuleKeys)) return true;
          if (rule.when && hasUnknownConditionKeys(rule.when)) return true;
          if (hasUnknownCardPickSelectionKeys(rule.pick)) return true;
        }
      }
      if (!isObject(inst.defaultPick) || typeof inst.defaultPick.kind !== 'string') return true;
      const defAllow = knownCardPickDefaultKeysByKind[inst.defaultPick.kind];
      if (!defAllow || hasUnknownKeys(inst.defaultPick, defAllow)) return true;
      if (inst.defaultPick.kind === 'pick' && hasUnknownCardPickSelectionKeys(inst.defaultPick.pick)) {
        return true;
      }
      if (inst.onUnknown) {
        if (hasUnknownKeys(inst.onUnknown, knownUnknownHandlerKeys)) return true;
        if (inst.onUnknown.actions && hasUnknownInstructionListKeys(inst.onUnknown.actions)) return true;
      }
    } else if (inst.type === 'waitNextTurn') {
      if (inst.pickCards && hasUnknownCardPickSelectionKeys(inst.pickCards)) {
        return true;
      }
    } else if (inst.type === 'followUp') {
      if (hasUnknownInstructionListKeys(inst.actions)) return true;
      if (inst.fallbackActions && hasUnknownInstructionListKeys(inst.fallbackActions)) return true;
    } else if (inst.type === 'assertOrPause') {
      if (inst.condition && hasUnknownConditionKeys(inst.condition)) return true;
    }
  }
  return false;
}

function hasUnknownConditionalBattleKeys(plan: ConditionalBattlePlan): boolean {
  if (hasUnknownKeys(plan, knownCondPlanKeys)) return true;
  for (const turn of plan.turns) {
    if (hasUnknownKeys(turn, knownCondTurnKeys)) return true;
    if (hasUnknownInstructionListKeys(turn.actions)) return true;
    if (turn.merges !== undefined) {
      if (!Array.isArray(turn.merges)) return true;
      for (const merge of turn.merges) {
        if (hasUnknownKeys(merge, knownCondBranchMergeKeys)) return true;
        if (hasUnknownInstructionListKeys(merge.actions)) return true;
      }
    }
  }
  if (plan.groups) {
    for (const group of Object.values(plan.groups)) {
      if (hasUnknownKeys(group, knownCondGroupKeys)) return true;
      if (hasUnknownInstructionListKeys(group.actions)) return true;
    }
  }
  return false;
}

function hasUnknownCriteriaKeys(criteria: ExtendedSupportCriteria): string[] {
  const reasons: string[] = [];
  if (hasUnknownKeys(criteria, knownSupportCriteriaKeys)) {
    reasons.push('unknown_support_criteria_fields_unsupported');
  }
  if (
    criteria.normalCeCandidates.some((c) => hasUnknownKeys(c, knownCeCandidateKeys)) ||
    criteria.extraCeCandidates.some((c) => hasUnknownKeys(c, knownCeCandidateKeys))
  ) {
    reasons.push('unknown_support_ce_candidate_fields_unsupported');
  }
  return reasons;
}

/**
 * Checks whether extended support criteria contain unsupported/unknown fields or blocking semantic errors.
 * Valid v1 extended support criteria (scores, grand CEs, class/ALL/MIX tabs, story NPC, etc.) are supported
 * by the Phase 3 Kotlin host runtime and return [].
 */
export function listUnsupportedCriteriaReasons(criteria: ExtendedSupportCriteria | null | undefined): string[] {
  if (!criteria) return [];
  const reasons = hasUnknownCriteriaKeys(criteria);
  for (const issue of validateExtendedSupportCriteria(criteria)) {
    if (issue.severity === 'error') {
      reasons.push(`invalid_support_criteria:${issue.code}`);
    }
  }
  return [...new Set(reasons)];
}

/**
 * Computes all reasons why a PartyEditorConfig cannot be executed by the Phase 3 host runtime.
 * Valid v1 extended support and valid P0-only live conditional battle plans return [].
 */
export function computePartyEditorUnsupportedReasons(
  config: PartyEditorConfig,
  formation?: Formation | null,
): string[] {
  const reasons: string[] = [];
  if (Object.keys(config).some((key) => !knownPartyEditorKeys.has(key))) {
    reasons.push('unknown_party_editor_fields_unsupported');
  }
  if (config.slots?.some((slot) => Object.keys(slot).some((key) => !knownSlotMetaKeys.has(key)))) {
    reasons.push('unknown_party_slot_fields_unsupported');
  }
  if (config.formationSupportCriteria != null) {
    reasons.push(...hasUnknownCriteriaKeys(config.formationSupportCriteria));
  }
  if (config.customSupportCriteria != null) {
    reasons.push(...hasUnknownCriteriaKeys(config.customSupportCriteria));
  }

  const source = config.supportSource ?? 'legacy';
  if (source === 'formation') {
    if (!config.formationSupportCriteria) {
      reasons.push('missing_active_support_criteria');
    } else {
      reasons.push(...listUnsupportedCriteriaReasons(config.formationSupportCriteria));
    }
  } else if (source === 'custom') {
    if (!config.customSupportCriteria) {
      reasons.push('missing_active_support_criteria');
    } else {
      reasons.push(...listUnsupportedCriteriaReasons(config.customSupportCriteria));
    }
  }

  if (config.conditionalBattle != null) {
    const condState = readConditionalBattlePlan(config.conditionalBattle);
    if (condState.kind === 'unsupported') {
      reasons.push('conditional_battle_unsupported_version');
    } else if (condState.kind === 'invalid') {
      reasons.push(`conditional_battle_invalid_shape:${condState.field}`);
    } else if (condState.kind === 'ready') {
      if (hasUnknownConditionalBattleKeys(condState.value)) {
        reasons.push('unknown_conditional_battle_fields_unsupported');
      }
      const staticIssues = validateConditionalBattlePlan(
        condState.value,
        formation ?? undefined,
        config.slots,
      );
      for (const issue of staticIssues) {
        if (issue.severity === 'error') {
          reasons.push(`conditional_battle_static_error:${issue.code}`);
        }
      }
      const liveCap = checkConditionalPlanCapabilities(condState.value, 'live');
      if (!liveCap.supported) {
        for (const unsupported of liveCap.unsupportedConditions) {
          reasons.push(`conditional_battle_non_live_capability:${unsupported.capabilityKey}`);
        }
      }
    }
  }

  if (formation && (source !== 'legacy' || config.conditionalBattle != null)) {
    for (const issue of validatePartySupportSlots(formation, config)) {
      if (issue.severity === 'error') {
        reasons.push(`party_support_slot_invalid:${issue.code}`);
      }
    }
  }

  return [...new Set(reasons)];
}

/** True when config contains only default values and no unknown keys, so v1 configs can omit fgaa_party_editor. */
export function isDefaultPartyEditorConfig(config: PartyEditorConfig, supportSlot = 2): boolean {
  if (Object.keys(config).some((key) => !knownPartyEditorKeys.has(key))) return false;
  if (config.costLimit != null) return false;
  if ((config.supportSource ?? 'legacy') !== 'legacy') return false;
  if (config.formationSupportCriteria != null) return false;
  if (config.customSupportCriteria != null) return false;
  if (config.conditionalBattle != null) return false;
  if (config.runtimeUnsupported === true) return false;
  if (config.slots) {
    const defaults = defaultSlotMeta(supportSlot);
    for (let i = 0; i < 6; i++) {
      const slot = config.slots[i];
      if (!slot) return false;
      if (Object.keys(slot).some((k) => k !== 'instanceId' && k !== 'memberType')) return false;
      if (slot.instanceId !== defaults[i].instanceId || slot.memberType !== defaults[i].memberType) {
        return false;
      }
    }
  }
  return true;
}

/** Isolated atomic edit of fgaa_party_editor preserving unknown fields and never mutating source. */
export function editPartyEditorConfig(
  data: FgaConfig,
  edit: (draft: PartyEditorConfig) => void,
  options?: { supportSlot?: number; pruneIfDefault?: boolean },
): FgaConfig {
  const state = readPartyEditorConfig(data);
  if (state.kind === 'invalid' || state.kind === 'unsupported') {
    throw new Error(`partyEditorConfig:${state.kind}`);
  }
  const supportSlot = options?.supportSlot ?? 2;
  const draft: PartyEditorConfig =
    state.kind === 'ready' ? state.value : emptyPartyEditorConfig(supportSlot);
  edit(draft);
  const chaldea = readChaldeaConfig(data);
  const formation = chaldea.kind === 'ready' ? (chaldea.value.formation ?? null) : null;
  const reasons = computePartyEditorUnsupportedReasons(draft, formation);
  draft.runtimeUnsupported = reasons.length > 0;
  const next = structuredClone(data);
  if (options?.pruneIfDefault && isDefaultPartyEditorConfig(draft, supportSlot)) {
    delete next[partyEditorConfigKey];
    return next;
  }
  next[partyEditorConfigKey] = draft;
  const validated = readPartyEditorConfig(next);
  if (validated.kind !== 'ready') {
    throw new Error(
      `partyEditorConfig:${validated.kind === 'invalid' ? validated.field : validated.kind}`,
    );
  }
  return { ...next, [partyEditorConfigKey]: validated.value };
}

/**
 * Sets or clears the support servant ID on extended criteria.
 * Clearing servantId (null) synchronously clears dependent level/form constraints
 * while preserving independent constraints (class/grand scores, CEs, tab, friends, grand flag).
 */
export function setSupportCriteriaServant(
  source: ExtendedSupportCriteria,
  servantId: number | null,
): ExtendedSupportCriteria {
  if (!isNullableId(servantId)) throw new Error('invalid_servant_id');
  const next = structuredClone(source);
  if (next.servantId === servantId) return next;
  next.servantId = servantId;
  next.formId = null;
  next.minLevel = null;
  next.minNpLevel = null;
  next.minSkillLevels = [null, null, null];
  next.minAppendLevels = [null, null, null, null, null];
  next.maxAscended = null;
  if (servantId === null) {
    if (next.classTab === 'class') {
      next.classTab = 'current';
      next.alsoCheckAll = false;
      next.alsoCheckMix = false;
    }
  } else if (next.classTab === 'current') {
    next.classTab = 'class';
  }
  return next;
}

/** Adds a unique CE candidate up to MAX_SUPPORT_CE_CANDIDATES (3); never silently truncates. */
export function addSupportCeCandidate(
  candidates: SupportCeCandidate[],
  candidate: SupportCeCandidate,
): SupportCeCandidate[] {
  if (!isPositiveId(candidate.ceId)) throw new Error('invalid_ce_id');
  if (candidates.some((c) => c.ceId === candidate.ceId)) {
    throw new Error('duplicate_ce_candidate');
  }
  if (candidates.length >= MAX_SUPPORT_CE_CANDIDATES) {
    throw new Error('too_many_ce_candidates');
  }
  return [...structuredClone(candidates), structuredClone(candidate)];
}

/** Removes a CE candidate by ID; deleting primary promotes the next candidate in order. */
export function removeSupportCeCandidate(
  candidates: SupportCeCandidate[],
  ceId: number,
): SupportCeCandidate[] {
  return structuredClone(candidates).filter((item) => item.ceId !== ceId);
}

/** Toggles per-candidate MLB requirement without modifying other candidates. */
export function setSupportCeCandidateMlb(
  candidates: SupportCeCandidate[],
  ceId: number,
  requireMlb: boolean,
): SupportCeCandidate[] {
  return structuredClone(candidates).map((item) =>
    item.ceId === ceId ? { ...item, requireMlb } : item,
  );
}

/** Clears slot 1 (normal) or slot 3 (extra) without affecting the other slot or bond effect. */
export function clearSupportCeSlot(
  source: ExtendedSupportCriteria,
  slot: 'normal' | 'extra',
): ExtendedSupportCriteria {
  const next = structuredClone(source);
  if (slot === 'normal') next.normalCeCandidates = [];
  else next.extraCeCandidates = [];
  return next;
}

/** Compatibility import: skill level 0 (or null/undefined) means unlimited (null); 1..10 kept. */
export function importCompatSkillLevel(value: number | null | undefined): number | null {
  if (value === null || value === undefined || value === 0) return null;
  if (!isIntIn(value, 1, 10)) throw new Error('invalid_skill_level');
  return value;
}

/** Parses a score pair string such as "50/10", "/0", "0/", "/", or "" while preserving blank vs 0. */
export function parseScorePair(raw: string): { classScore: number | null; grandScore: number | null } {
  const trimmed = raw.trim();
  if (trimmed === '') return { classScore: null, grandScore: null };
  const parts = trimmed.split('/');
  if (parts.length > 2) throw new Error('invalid_score_pair');
  const parsePart = (part: string | undefined): number | null => {
    if (part === undefined || part.trim() === '') return null;
    const text = part.trim();
    if (!/^\d{1,4}$/.test(text)) throw new Error('invalid_score_value');
    const n = Number(text);
    if (!isIntIn(n, SUPPORT_SCORE_MIN, SUPPORT_SCORE_MAX)) throw new Error('invalid_score_value');
    return n;
  };
  return { classScore: parsePart(parts[0]), grandScore: parsePart(parts[1]) };
}

export function formatScorePair(classScore: number | null, grandScore: number | null): string {
  if (classScore === null && grandScore === null) return '';
  return `${classScore === null ? '' : classScore}/${grandScore === null ? '' : grandScore}`;
}

/**
 * Prepares a preview of copying confirmed simulation growth from a FormationSlot into ExtendedSupportCriteria.
 * Callers must show diffs and obtain explicit confirmation before applying `next`.
 */
export function buildCriteriaFromSimulationSlot(
  slot: FormationSlot,
  current: ExtendedSupportCriteria,
): { next: ExtendedSupportCriteria; diffs: SupportCriteriaDiff[] } {
  let next = setSupportCriteriaServant(current, slot.svtId);
  if (slot.svtId !== null) {
    next.formId = slot.transformId ?? null;
    next.minLevel = slot.lv;
    next.minNpLevel = slot.tdLv;
    next.minSkillLevels = slot.skillLvs.map((v) => v ?? null);
    next.minAppendLevels = slot.appendLvs.map((v) => (v === 0 ? null : (v ?? null)));
    next.maxAscended = slot.limitCount === 4 ? true : null;
  }
  next.grandSupport = slot.grandSvt === true;
  if (slot.ceId !== null) {
    next.normalCeCandidates = [
      {
        ceId: slot.ceId,
        requireMlb: slot.ceLimitBreak === true,
        recordedMlb: slot.ceLimitBreak,
      },
    ];
  } else {
    next.normalCeCandidates = [];
  }
  if (slot.grandSvt === true) {
    next.bondCeEffect = slot.grandBondEquipSkillChange === true ? 'np50' : 'any';
    next.extraCeCandidates = slot.rewardEquip?.id
      ? [
          {
            ceId: slot.rewardEquip.id,
            requireMlb: slot.rewardEquip.limitBreak === true,
            recordedMlb: slot.rewardEquip.limitBreak,
          },
        ]
      : [];
  }

  const diffs: SupportCriteriaDiff[] = [];
  const push = (
    field: string,
    before: string | number | boolean | null,
    after: string | number | boolean | null,
  ) => {
    if (before !== after) diffs.push({ field, before, after });
  };
  const summarizeCes = (list: SupportCeCandidate[]): string | null =>
    list.length === 0
      ? null
      : list.map((c) => `${c.ceId}${c.requireMlb ? ':MLB' : ''}`).join(', ');
  push('servantId', current.servantId, next.servantId);
  push('formId', current.formId, next.formId);
  push('minLevel', current.minLevel, next.minLevel);
  push('minNpLevel', current.minNpLevel, next.minNpLevel);
  push('maxAscended', current.maxAscended, next.maxAscended);
  push('grandSupport', current.grandSupport, next.grandSupport);
  push('normalCeCandidates', summarizeCes(current.normalCeCandidates), summarizeCes(next.normalCeCandidates));
  push('bondCeEffect', current.bondCeEffect, next.bondCeEffect);
  push('extraCeCandidates', summarizeCes(current.extraCeCandidates), summarizeCes(next.extraCeCandidates));
  for (let i = 0; i < 3; i++) {
    push(`minSkillLevels.${i}`, current.minSkillLevels[i] ?? null, next.minSkillLevels[i] ?? null);
  }
  for (let i = 0; i < 5; i++) {
    push(
      `minAppendLevels.${i}`,
      current.minAppendLevels[i] ?? null,
      next.minAppendLevels[i] ?? null,
    );
  }
  return { next, diffs };
}

/** Validates support-slot uniqueness and member-type consistency across 6 slots. */
export function validatePartySupportSlots(
  formation: Formation,
  partyEditor: PartyEditorConfig | null,
): SupportCriteriaValidationIssue[] {
  const issues: SupportCriteriaValidationIssue[] = [];
  const slots = partyEditor?.slots ?? defaultSlotMeta(formation.supportSlot);
  const supportIndices: number[] = [];
  for (let i = 0; i < 6; i++) {
    const type = slots[i]?.memberType ?? (i === formation.supportSlot ? 'player_support' : 'own');
    if (type !== 'own') supportIndices.push(i);
  }
  if (supportIndices.length === 0) {
    issues.push({ severity: 'error', field: 'slots', code: 'no_support_slot' });
  } else if (supportIndices.length > 1) {
    issues.push({ severity: 'error', field: 'slots', code: 'multiple_support_slots' });
  } else if (supportIndices[0] !== formation.supportSlot) {
    issues.push({ severity: 'error', field: 'supportSlot', code: 'support_slot_mismatch' });
  }
  return issues;
}

/** Maps Chaldea numeric classId to standard support class tab (extra classes map to 'extra'). */
export function mapClassIdToSupportTab(
  classId: number | null | undefined,
): 'saber' | 'archer' | 'lancer' | 'rider' | 'caster' | 'assassin' | 'berserker' | 'extra' | 'unknown' {
  switch (classId) {
    case 1: return 'saber';
    case 2: return 'archer';
    case 3: return 'lancer';
    case 4: return 'rider';
    case 5: return 'caster';
    case 6: return 'assassin';
    case 7: return 'berserker';
    case 8:  // Shielder
    case 9:  // Ruler
    case 10: // AlterEgo
    case 11: // Avenger
    case 23: // MoonCancer
    case 25: // Foreigner
    case 28: // Pretender
    case 33: // Beast
    case 34: // Beast (Eresh / etc.)
    case 35: // Unbeast / Extra
      return 'extra';
    default:
      return 'unknown';
  }
}

export function extractLegacySupportSummary(data: FgaConfig): LegacySupportSummary {
  const list = (key: string): string[] =>
    Array.isArray(data[key]) ? (data[key] as string[]).filter((v) => typeof v === 'string') : [];
  return {
    mode: String(data.support_mode ?? 'Preferred'),
    supportClass: String(data.autoskill_support_class ?? 'None'),
    alsoCheckAll: data.also_check_all === true,
    servants: list('support_pref_servant_list'),
    craftEssences: list('support_pref_ce_list'),
    mlb: data.support_pref_ce_mlb === true,
    maxAscended: data.support_max_ascended === true,
    maxSkills: [
      data.support_skill_max_1 === true,
      data.support_skill_max_2 === true,
      data.support_skill_max_3 === true,
    ],
    grandServant: data.support_grand_servant === true,
    bondCeEffect: String(data.support_bond_ce_effect ?? 'Ignore'),
    requireBothNormalAndRewardMatch: data.support_require_both_normal_and_reward_match === true,
    friendsOnly: data.support_friends_only === true,
    friendNames: list('support_friend_names_list'),
  };
}

/**
 * Resolves ONE effective support summary from the active source without merging residual fields
 * from inactive sources.
 */
export function resolveEffectiveSupportSummary(
  data: FgaConfig,
  partyEditorOverride?: PartyEditorConfig | null,
  formationOverride?: Formation | null,
): EffectiveSupportSummary {
  const state = partyEditorOverride !== undefined
    ? (partyEditorOverride === null ? { kind: 'absent' as const } : { kind: 'ready' as const, value: partyEditorOverride })
    : readPartyEditorConfig(data);

  if (state.kind === 'unsupported' || state.kind === 'invalid') {
    return {
      source: 'legacy',
      activeCriteria: null,
      legacySummary: null,
      requiresExtendedRuntime: true,
      unsupportedReasons: [state.kind === 'unsupported' ? 'unsupported_party_editor_version' : `invalid_party_editor:${state.field}`],
      issues: [{ severity: 'error', field: partyEditorConfigKey, code: state.kind }],
    };
  }
  const config = state.kind === 'ready' ? state.value : null;
  const source: SupportCriteriaSource = config?.supportSource ?? 'legacy';
  if (source === 'legacy') {
    return {
      source: 'legacy',
      activeCriteria: null,
      legacySummary: extractLegacySupportSummary(data),
      requiresExtendedRuntime: false,
      unsupportedReasons: [],
      issues: [],
    };
  }
  const formation =
    formationOverride !== undefined
      ? formationOverride
      : (() => {
          const chaldea = readChaldeaConfig(data);
          return chaldea.kind === 'ready' ? (chaldea.value.formation ?? null) : null;
        })();
  const activeCriteria =
    source === 'formation'
      ? (config?.formationSupportCriteria ?? null)
      : (config?.customSupportCriteria ?? null);
  const issues = activeCriteria ? validateExtendedSupportCriteria(activeCriteria) : [];
  const unsupportedReasons = computePartyEditorUnsupportedReasons(
    config ?? emptyPartyEditorConfig(),
    formation,
  );
  return {
    source,
    activeCriteria: activeCriteria ? structuredClone(activeCriteria) : null,
    legacySummary: null,
    requiresExtendedRuntime: true,
    unsupportedReasons,
    issues,
  };
}

/**
 * Host launch guard:
 * - Purely editor-only fgaa_party_editor (supportSource: 'legacy', no conditionalBattle, no unknown keys)
 *   strips cleanly for legacy host compatibility.
 * - Valid v1 extended support criteria and/or P0-only live conditional battle plans pass through intact
 *   to the Phase 3 Kotlin host runtime (blocked: false, stripEditorMetadataForHost: false, hostRuntimeReady: true).
 * - Unknown versions, unknown keys, malformed configs, static/convergence errors, and non-live P1/P2
 *   conditions remain strictly blocked.
 */
export function evaluatePartyEditorRuntimeGuard(
  data: FgaConfig,
  formationOverride?: Formation | null,
): PartyEditorRuntimeGuardResult {
  const state = readPartyEditorConfig(data);
  if (state.kind === 'absent') {
    return { blocked: false, reasons: [], stripEditorMetadataForHost: false, hostRuntimeReady: false };
  }
  if (state.kind === 'unsupported') {
    return {
      blocked: true,
      reasons: ['unsupported_party_editor_version'],
      stripEditorMetadataForHost: false,
      hostRuntimeReady: false,
    };
  }
  if (state.kind === 'invalid') {
    return {
      blocked: true,
      reasons: [`invalid_party_editor_config:${state.field}`],
      stripEditorMetadataForHost: false,
      hostRuntimeReady: false,
    };
  }
  const formation =
    formationOverride !== undefined
      ? formationOverride
      : (() => {
          const chaldea = readChaldeaConfig(data);
          return chaldea.kind === 'ready' ? (chaldea.value.formation ?? null) : null;
        })();
  const reasons = computePartyEditorUnsupportedReasons(state.value, formation);
  if (reasons.length > 0) {
    return { blocked: true, reasons, stripEditorMetadataForHost: false, hostRuntimeReady: false };
  }
  const usesHostRuntime =
    (state.value.supportSource ?? 'legacy') !== 'legacy' || state.value.conditionalBattle != null;
  if (usesHostRuntime) {
    return { blocked: false, reasons: [], stripEditorMetadataForHost: false, hostRuntimeReady: true };
  }
  return { blocked: false, reasons: [], stripEditorMetadataForHost: true, hostRuntimeReady: false };
}
