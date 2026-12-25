import {
  createLogicTokenId,
  type LogicAstNode,
  type LogicExprToken,
} from '../components/ui/logicExpression';
import { buildFormationRoster, type MemberInstance, type RosterSnapshot } from './actionRoster';
import {
  pickDefaultCatalogChoice,
  type CatalogEntry,
  type CatalogSkillChoice,
} from './chaldeaCatalog';
import type { Formation } from './formation';
import { MEDUSA_SABER_DECK } from './medusaFixture';
import type { PartyEditorConfig, PartySlotMeta } from './partyEditorConfig';
import type { Action } from './skillPlan';
import {
  CONDITIONAL_BATTLE_VERSION,
  DEFAULT_CARD_PREFERENCES,
  HAND_CARD_ASPECTS,
  evaluateConditionalTurn,
  type AtomicCondition,
  type BattleObservationSnapshot,
  type CardChainGoal,
  type CardColor,
  type CardPickRule,
  type CardPickSelection,
  type CardPreference,
  type CardSlotRequirement,
  type ComparisonOp,
  type ConditionExpr,
  type ConditionalBattlePlan,
  type ConditionalBranchInstruction,
  type ConditionalBranchRoute,
  type ConditionalBranchTarget,
  type ConditionalInstruction,
  type ConditionalTurnBlock,
  type ConditionalValidationIssue,
  type HandCardAspect,
  type MemberRef,
  type ObservedCard,
  type PickCardsInstruction,
  type PickedCardChoice,
  type TurnEvaluationResult,
  type UnknownBranchHandler,
} from './conditionalBattle';

export type P0Subject =
  | 'battle_progress'
  | 'ally_roster'
  | 'enemy_roster'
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
    { attribute: 'totalWaves', valueType: 'number', defaultOp: 'eq', defaultValue: 3 },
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
  enemy_roster: [
    { attribute: 'remainingCount', valueType: 'number', defaultOp: 'eq', defaultValue: 1 },
    { attribute: 'visibleCount', valueType: 'number', defaultOp: 'eq', defaultValue: 3 },
    { attribute: 'unspawnedCount', valueType: 'number', defaultOp: 'gte', defaultValue: 1 },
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
    { attribute: 'critCards', valueType: 'number', usesMember: false, defaultOp: 'gte', defaultValue: 1 },
    { attribute: 'canBraveChain', valueType: 'boolean', usesMember: false, defaultOp: 'eq', defaultValue: true },
    { attribute: 'canColorChain', valueType: 'boolean', usesColor: false, defaultOp: 'eq', defaultValue: true },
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
  'enemy_roster',
  'np',
  'execution_log',
];

export const CORE_INSTRUCTION_TYPES: readonly ConditionalInstruction['type'][] = [
  'branch',
  'useSkill',
  'masterSkill',
  'orderChange',
  'pickCards',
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
  | { kind: 'branch'; instId: string; branchId: string }
  | { kind: 'merge'; mergeId: string }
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

export function createDefaultBranchTarget(
  label = '',
  id?: string,
): ConditionalBranchTarget {
  return {
    id: id ?? nextConditionalId('branch-def'),
    label,
    actions: [],
  };
}

export function createDefaultBranchRoute(
  targetBranchId: string,
  id?: string,
): ConditionalBranchRoute {
  return {
    id: id ?? nextConditionalId('route'),
    when: createDefaultP0Condition('command_cards'),
    targetBranchId,
  };
}

export function createDefaultCardPickSelection(
  slots?: [CardSlotRequirement, CardSlotRequirement, CardSlotRequirement],
  preferences?: CardPreference[],
  chainGoal?: CardChainGoal,
): CardPickSelection {
  return {
    slots: slots
      ? structuredClone(slots)
      : [{ kind: 'auto' }, { kind: 'auto' }, { kind: 'np', member: { kind: 'frontSlot', slot: 1 } }],
    preferences: preferences ? [...preferences] : [...DEFAULT_CARD_PREFERENCES],
    ...(chainGoal && chainGoal !== 'none' ? { chainGoal } : {}),
  };
}

export function createDefaultCardPickRule(
  label = '',
  id?: string,
): CardPickRule {
  return {
    id: id ?? nextConditionalId('pick-rule'),
    ...(label ? { label } : {}),
    when: createDefaultP0Condition('command_cards'),
    pick: createDefaultCardPickSelection([
      { kind: 'face', member: { kind: 'frontSlot', slot: 1 } },
      { kind: 'face', member: { kind: 'frontSlot', slot: 1 } },
      { kind: 'np', member: { kind: 'frontSlot', slot: 1 } },
    ]),
    onUnmatched: 'fallthrough',
  };
}

export function createSimplePickCardsInstruction(
  slots: [CardSlotRequirement, CardSlotRequirement, CardSlotRequirement],
  opts?: {
    id?: string;
    preferences?: CardPreference[];
    chainGoal?: CardChainGoal;
    expectedNextWave?: boolean;
  },
): PickCardsInstruction {
  return {
    id: opts?.id ?? nextConditionalId('pickCards'),
    type: 'pickCards',
    rules: [],
    defaultPick: {
      kind: 'pick',
      pick: createDefaultCardPickSelection(slots, opts?.preferences ?? ['left_to_right'], opts?.chainGoal),
    },
    ...(opts?.expectedNextWave !== undefined ? { expectedNextWave: opts.expectedNextWave } : {}),
  };
}

export function createDefaultInstruction(
  type: ConditionalInstruction['type'],
  id?: string,
): ConditionalInstruction {
  const instId = id ?? nextConditionalId(type);
  switch (type) {
    case 'branch': {
      const b1 = createDefaultBranchTarget('分支 1');
      const b2 = createDefaultBranchTarget('分支 2');
      return {
        id: instId,
        type: 'branch',
        branches: [b1, b2],
        routes: [createDefaultBranchRoute(b1.id)],
        defaultBranchId: b2.id,
        onUnknown: { policy: 'pause' },
      };
    }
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
      return createSimplePickCardsInstruction(
        [{ kind: 'auto' }, { kind: 'auto' }, { kind: 'np', member: { kind: 'frontSlot', slot: 1 } }],
        { id: instId, preferences: [...DEFAULT_CARD_PREFERENCES] },
      );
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
        actions: [createDefaultInstruction('branch')],
      },
    ],
  };
}

// ============================================================================
// Linear Action Conversion & Guided Turn Templates
// ============================================================================

export interface LinearConversionOptions {
  idPrefix?: string;
  slotMeta?: PartySlotMeta[] | null;
}

export interface LinearConversionResult {
  instructions: ConditionalInstruction[];
  skippedCommandSpells: number;
}

function parseFrontSlotToken(token: string | null | undefined): 1 | 2 | 3 | null {
  if (token === '1') return 1;
  if (token === '2') return 2;
  if (token === '3') return 3;
  return null;
}

function resolveBacklineSubRef(
  subSlot: 1 | 2 | 3,
  slotMeta?: PartySlotMeta[] | null,
): MemberRef {
  const partyIndex = subSlot + 2; // sub 1..3 -> party slot index 3..5 (slot-4..slot-6)
  const instanceId = slotMeta?.[partyIndex]?.instanceId || `slot-${partyIndex + 1}`;
  return { kind: 'instance', instanceId };
}

/**
 * Detailed linear-to-conditional conversion reporting both converted instructions and
 * how many unsupported `commandSpell` actions were skipped.
 */
export function convertLinearActionsWithStats(
  actions: readonly Action[],
  options?: LinearConversionOptions,
): LinearConversionResult {
  const instructions: ConditionalInstruction[] = [];
  let skippedCommandSpells = 0;
  let seq = 1;

  const makeId = (type: ConditionalInstruction['type']): string =>
    options?.idPrefix ? `${options.idPrefix}-${seq++}` : nextConditionalId(type);

  for (const action of actions) {
    switch (action.type) {
      case 'servantSkill': {
        const index = 'abcdefghi'.indexOf(action.skill);
        if (index < 0) break;
        const actorSlot = (Math.floor(index / 3) + 1) as 1 | 2 | 3;
        const skillSlot = ((index % 3) + 1) as 1 | 2 | 3;

        let target: MemberRef | undefined;
        let choice: string | undefined;
        for (const tok of action.targets) {
          const slot = parseFrontSlotToken(tok);
          if (slot !== null && !target) {
            target = { kind: 'frontSlot', slot };
          } else if (slot === null && choice === undefined) {
            choice = tok;
          }
        }

        instructions.push({
          id: makeId('useSkill'),
          type: 'useSkill',
          actor: { kind: 'frontSlot', slot: actorSlot },
          skillSlot,
          ...(target ? { target } : {}),
          ...(choice !== undefined ? { choice } : {}),
        });
        break;
      }
      case 'masterSkill': {
        const idx = 'jkl'.indexOf(action.skill);
        if (idx < 0) break;
        const skillSlot = (idx + 1) as 1 | 2 | 3;
        const targetSlot = parseFrontSlotToken(action.target);
        instructions.push({
          id: makeId('masterSkill'),
          type: 'masterSkill',
          skillSlot,
          ...(targetSlot !== null ? { target: { kind: 'frontSlot', slot: targetSlot } } : {}),
        });
        break;
      }
      case 'enemyTarget': {
        const enemySlot = parseFrontSlotToken(action.target);
        if (enemySlot === null) break;
        instructions.push({
          id: makeId('switchTarget'),
          type: 'switchTarget',
          strategy: 'slot',
          enemySlot,
        });
        break;
      }
      case 'orderChange': {
        const startingSlot = parseFrontSlotToken(action.starting);
        const subSlot = parseFrontSlotToken(action.sub);
        if (startingSlot === null || subSlot === null) break;
        instructions.push({
          id: makeId('orderChange'),
          type: 'orderChange',
          starting: { kind: 'frontSlot', slot: startingSlot },
          sub: resolveBacklineSubRef(subSlot, options?.slotMeta),
        });
        break;
      }
      case 'attack': {
        const slotsList: CardSlotRequirement[] = [];
        const autoBefore = Math.min(3, Math.max(0, Math.trunc(action.cardsBeforeNP)));
        for (let i = 0; i < autoBefore; i++) {
          slotsList.push({ kind: 'auto' });
        }
        for (const npToken of action.nps) {
          if (slotsList.length >= 3) break;
          const npIdx = '456'.indexOf(npToken);
          if (npIdx < 0) continue;
          const npSlot = (npIdx + 1) as 1 | 2 | 3;
          slotsList.push({ kind: 'np', member: { kind: 'frontSlot', slot: npSlot } });
        }
        while (slotsList.length < 3) {
          slotsList.push({ kind: 'auto' });
        }
        instructions.push(
          createSimplePickCardsInstruction([slotsList[0], slotsList[1], slotsList[2]], {
            id: makeId('pickCards'),
            preferences: ['left_to_right'],
          }),
        );
        break;
      }
      case 'commandSpell':
        skippedCommandSpells++;
        break;
    }
  }

  return { instructions, skippedCommandSpells };
}

/** Converts a linear FGA turn's `Action[]` into valid `ConditionalInstruction[]`. */
export function convertLinearActionsToConditionalInstructions(
  actions: readonly Action[],
  options?: LinearConversionOptions,
): ConditionalInstruction[] {
  return convertLinearActionsWithStats(actions, options).instructions;
}

export type ConditionalTurnTemplate = 'hand_branch' | 'np_topup' | 'import_linear' | 'blank';

export interface CreateTemplateTurnOptions {
  linearActions?: readonly Action[];
  slotMeta?: PartySlotMeta[] | null;
  existingTurnIds?: readonly string[];
}

export interface CreateTemplateTurnResult {
  turn: ConditionalTurnBlock;
  skippedCommandSpells: number;
}

function generateUniqueTurnId(wave: number, turn: number, existingIds?: readonly string[]): string {
  const used = new Set(existingIds ?? []);
  let candidate = nextConditionalId(`w${wave}-t${turn}`);
  while (used.has(candidate)) {
    candidate = nextConditionalId(`w${wave}-t${turn}`);
  }
  return candidate;
}

/**
 * Guided 1-click turn template builder (zero manual `readState` steps; hand observation is automatic).
 */
export function createConditionalTemplateTurn(
  template: ConditionalTurnTemplate,
  wave: number,
  turn: number,
  opts?: CreateTemplateTurnOptions,
): CreateTemplateTurnResult {
  const safeWave = Number.isSafeInteger(wave) && wave >= 1 ? wave : 1;
  const safeTurn = Number.isSafeInteger(turn) && turn >= 1 ? turn : 1;
  const id = generateUniqueTurnId(safeWave, safeTurn, opts?.existingTurnIds);

  switch (template) {
    case 'hand_branch': {
      const b1 = createDefaultBranchTarget('分支 1');
      const b2 = createDefaultBranchTarget('分支 2');
      const b3 = createDefaultBranchTarget('默认');
      return {
        turn: {
          id,
          wave: safeWave,
          turn: safeTurn,
          actions: [
            {
              id: nextConditionalId('branch'),
              type: 'branch',
              branches: [b1, b2, b3],
              routes: [
                {
                  id: nextConditionalId('route'),
                  when: {
                    kind: 'atomic',
                    subject: 'command_cards',
                    attribute: 'usable',
                    member: { kind: 'frontSlot', slot: 1 },
                    op: 'gte',
                    value: 2,
                  },
                  targetBranchId: b1.id,
                },
                {
                  id: nextConditionalId('route'),
                  when: {
                    kind: 'atomic',
                    subject: 'command_cards',
                    attribute: 'usable',
                    member: { kind: 'frontSlot', slot: 2 },
                    op: 'gte',
                    value: 2,
                  },
                  targetBranchId: b2.id,
                },
              ],
              defaultBranchId: b3.id,
              onUnknown: { policy: 'pause' },
            },
            createSimplePickCardsInstruction(
              [
                { kind: 'face', member: { kind: 'frontSlot', slot: 1 } },
                { kind: 'face', member: { kind: 'frontSlot', slot: 1 } },
                { kind: 'np', member: { kind: 'frontSlot', slot: 1 } },
              ],
              { preferences: [...DEFAULT_CARD_PREFERENCES] },
            ),
          ],
        },
        skippedCommandSpells: 0,
      };
    }
    case 'np_topup': {
      const topupBranch: ConditionalBranchTarget = {
        id: nextConditionalId('branch-def'),
        label: '补充能',
        actions: [
          {
            id: nextConditionalId('useSkill'),
            type: 'useSkill',
            actor: { kind: 'frontSlot', slot: 2 },
            skillSlot: 1,
            target: { kind: 'frontSlot', slot: 1 },
          },
        ],
      };
      return {
        turn: {
          id,
          wave: safeWave,
          turn: safeTurn,
          actions: [
            {
              id: nextConditionalId('branch'),
              type: 'branch',
              branches: [topupBranch],
              routes: [
                {
                  id: nextConditionalId('route'),
                  when: {
                    kind: 'atomic',
                    subject: 'np',
                    attribute: 'memberNpUsable',
                    member: { kind: 'frontSlot', slot: 1 },
                    op: 'eq',
                    value: false,
                  },
                  targetBranchId: topupBranch.id,
                },
              ],
              defaultBranchId: null,
              onUnknown: { policy: 'pause' },
            },
          ],
        },
        skippedCommandSpells: 0,
      };
    }
    case 'import_linear': {
      const { instructions, skippedCommandSpells } = convertLinearActionsWithStats(
        opts?.linearActions ?? [],
        { slotMeta: opts?.slotMeta },
      );
      const b1: ConditionalBranchTarget = {
        id: nextConditionalId('branch-def'),
        label: '分支 1',
        actions: instructions,
      };
      const b2 = createDefaultBranchTarget('分支 2');
      return {
        turn: {
          id,
          wave: safeWave,
          turn: safeTurn,
          actions: [
            {
              id: nextConditionalId('branch'),
              type: 'branch',
              branches: [b1, b2],
              routes: [createDefaultBranchRoute(b1.id)],
              defaultBranchId: b2.id,
              onUnknown: { policy: 'pause' },
            },
          ],
        },
        skippedCommandSpells,
      };
    }
    case 'blank':
      return {
        turn: {
          id,
          wave: safeWave,
          turn: safeTurn,
          actions: [],
        },
        skippedCommandSpells: 0,
      };
  }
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
    actions: [],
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
  turn: ConditionalTurnBlock,
  segments: BranchSegment[],
): ConditionalInstruction[] | null {
  let current: ConditionalInstruction[] = turn.actions;
  let startIdx = 0;
  const firstSeg = segments[0];
  if (firstSeg?.kind === 'merge') {
    const merge = turn.merges?.find((m) => m.id === firstSeg.mergeId);
    if (!merge) return null;
    current = merge.actions;
    startIdx = 1;
  }
  for (let i = startIdx; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.kind === 'merge') return null;
    const branch = current.find(
      (inst): inst is ConditionalBranchInstruction => inst.id === seg.instId && inst.type === 'branch',
    );
    if (!branch) return null;
    if (seg.kind === 'branch') {
      const found = branch.branches.find((b) => b.id === seg.branchId);
      if (!found) return null;
      current = found.actions;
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
  const list = resolveListAtSegments(turn, path.segments);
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
  const list = resolveListAtSegments(turn, path.segments);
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
      inst.branches = inst.branches.map((b) => ({
        ...b,
        actions: mapInstructionTree(b.actions, targetId, fn),
      }));
      if (inst.onUnknown?.actions) {
        inst.onUnknown.actions = mapInstructionTree(inst.onUnknown.actions, targetId, fn);
      }
    } else if (inst.type === 'pickCards' && inst.onUnknown?.actions) {
      inst.onUnknown.actions = mapInstructionTree(inst.onUnknown.actions, targetId, fn);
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
  if (turn.merges) {
    turn.merges = turn.merges.map((m) => ({
      ...m,
      actions: mapInstructionTree(m.actions, instructionId, (inst) => updater(inst)),
    }));
  }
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
  if (turn.merges) {
    turn.merges = turn.merges.map((m) => ({
      ...m,
      actions: mapInstructionTree(m.actions, instructionId, () => null),
    }));
  }
  return next;
}

export function addBranchTarget(
  plan: ConditionalBattlePlan,
  turnIndex: number,
  branchInstId: string,
  target?: ConditionalBranchTarget,
): ConditionalBattlePlan {
  return updateInstructionById(plan, turnIndex, branchInstId, (inst) => {
    if (inst.type !== 'branch') return inst;
    inst.branches.push(
      structuredClone(target ?? createDefaultBranchTarget(`分支 ${inst.branches.length + 1}`)),
    );
    return inst;
  });
}

export function updateBranchTarget(
  plan: ConditionalBattlePlan,
  turnIndex: number,
  branchInstId: string,
  branchId: string,
  updater: (target: ConditionalBranchTarget) => ConditionalBranchTarget,
): ConditionalBattlePlan {
  return updateInstructionById(plan, turnIndex, branchInstId, (inst) => {
    if (inst.type !== 'branch') return inst;
    inst.branches = inst.branches.map((b) => (b.id === branchId ? updater(b) : b));
    return inst;
  });
}

export function removeBranchTarget(
  plan: ConditionalBattlePlan,
  turnIndex: number,
  branchInstId: string,
  branchId: string,
): ConditionalBattlePlan {
  return updateInstructionById(plan, turnIndex, branchInstId, (inst) => {
    if (inst.type !== 'branch' || inst.branches.length <= 1) return inst;
    inst.branches = inst.branches.filter((b) => b.id !== branchId);
    const fallbackId = inst.branches[0].id;
    inst.routes = inst.routes.map((r) =>
      r.targetBranchId === branchId ? { ...r, targetBranchId: fallbackId } : r,
    );
    if (inst.defaultBranchId === branchId) {
      inst.defaultBranchId = null;
    }
    return inst;
  });
}

export function addBranchRoute(
  plan: ConditionalBattlePlan,
  turnIndex: number,
  branchInstId: string,
  route?: ConditionalBranchRoute,
): ConditionalBattlePlan {
  return updateInstructionById(plan, turnIndex, branchInstId, (inst) => {
    if (inst.type !== 'branch' || inst.branches.length === 0) return inst;
    inst.routes.push(
      structuredClone(route ?? createDefaultBranchRoute(inst.branches[0].id)),
    );
    return inst;
  });
}

export function updateBranchRoute(
  plan: ConditionalBattlePlan,
  turnIndex: number,
  branchInstId: string,
  routeId: string,
  updater: (route: ConditionalBranchRoute) => ConditionalBranchRoute,
): ConditionalBattlePlan {
  return updateInstructionById(plan, turnIndex, branchInstId, (inst) => {
    if (inst.type !== 'branch') return inst;
    inst.routes = inst.routes.map((r) => (r.id === routeId ? updater(r) : r));
    return inst;
  });
}

export function removeBranchRoute(
  plan: ConditionalBattlePlan,
  turnIndex: number,
  branchInstId: string,
  routeId: string,
): ConditionalBattlePlan {
  return updateInstructionById(plan, turnIndex, branchInstId, (inst) => {
    if (inst.type !== 'branch') return inst;
    inst.routes = inst.routes.filter((r) => r.id !== routeId);
    return inst;
  });
}

export function moveBranchRoute(
  plan: ConditionalBattlePlan,
  turnIndex: number,
  branchInstId: string,
  fromIndex: number,
  toIndex: number,
): ConditionalBattlePlan {
  return updateInstructionById(plan, turnIndex, branchInstId, (inst) => {
    if (inst.type !== 'branch') return inst;
    if (
      fromIndex < 0 ||
      fromIndex >= inst.routes.length ||
      toIndex < 0 ||
      toIndex >= inst.routes.length ||
      fromIndex === toIndex
    ) {
      return inst;
    }
    const [moved] = inst.routes.splice(fromIndex, 1);
    inst.routes.splice(toIndex, 0, moved);
    return inst;
  });
}

export function setBranchDefault(
  plan: ConditionalBattlePlan,
  turnIndex: number,
  branchInstId: string,
  defaultBranchId: string | null,
): ConditionalBattlePlan {
  return updateInstructionById(plan, turnIndex, branchInstId, (inst) => {
    if (inst.type !== 'branch') return inst;
    if (defaultBranchId !== null && !inst.branches.some((b) => b.id === defaultBranchId)) {
      return inst;
    }
    inst.defaultBranchId = defaultBranchId;
    return inst;
  });
}

export function updateBranchOnUnknown(
  plan: ConditionalBattlePlan,
  turnIndex: number,
  branchInstId: string,
  policy: UnknownBranchHandler['policy'],
  maxRereads?: number,
): ConditionalBattlePlan {
  return updateInstructionById(plan, turnIndex, branchInstId, (inst) => {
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
  resist?: boolean | null;
  critRate?: number | null;
}

export interface HandTesterConfig {
  turnIndex: number;
  wave: number;
  turn: number;
  totalWaves?: number | null;
  remainingEnemyCount?: number | null;
  visibleEnemyCount?: number | null;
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

/**
 * Builds a 6-slot conditional battle roster.
 * When `formation` is present, delegates to `buildFormationRoster`;
 * when absent/null, constructs a clean 6-slot fallback roster (`slot-1..slot-6`,
 * `supportSlot = 2`, all occupied) so the Hand Tester & evaluator work without a Chaldea formation.
 */
export function buildEffectiveConditionalRoster(
  formation: Formation | null | undefined,
  slotMeta?: PartySlotMeta[] | null,
): RosterSnapshot {
  if (formation) {
    return buildFormationRoster(formation, slotMeta);
  }
  const meta: PartySlotMeta[] =
    slotMeta && slotMeta.length === 6
      ? slotMeta
      : Array.from({ length: 6 }, (_, index) => ({
          instanceId: `slot-${index + 1}`,
          memberType: index === 2 ? 'player_support' : 'own',
        }));
  const instances: MemberInstance[] = meta.map((entry, index) => {
    const memberType = entry?.memberType ?? (index === 2 ? 'player_support' : 'own');
    return {
      instanceId: entry?.instanceId || `slot-${index + 1}`,
      initialSlot: index,
      svtId: null,
      memberType,
      isSupport: memberType !== 'own',
      identityKnown: true,
      isOccupied: true,
    };
  });
  return {
    frontline: [instances[0], instances[1], instances[2]],
    backline: [instances[3], instances[4], instances[5]],
    retreated: [],
  };
}

export function createDefaultHandTesterConfig(
  formation: Formation | null | undefined,
  partyEditor: PartyEditorConfig | null | undefined,
  turnIndex = 0,
): HandTesterConfig {
  const roster = buildEffectiveConditionalRoster(formation, partyEditor?.slots);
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

  const rawPlanTotalWaves =
    partyEditor?.conditionalBattle &&
    typeof partyEditor.conditionalBattle === 'object' &&
    !Array.isArray(partyEditor.conditionalBattle)
      ? (partyEditor.conditionalBattle as Record<string, unknown>).totalWaves
      : undefined;
  const defaultTotalWaves =
    typeof rawPlanTotalWaves === 'number' &&
    Number.isSafeInteger(rawPlanTotalWaves) &&
    rawPlanTotalWaves >= 1
      ? rawPlanTotalWaves
      : 3;

  return {
    turnIndex,
    wave: 1,
    turn: 1,
    totalWaves: defaultTotalWaves,
    remainingEnemyCount: 3,
    visibleEnemyCount: 3,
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
  formation: Formation | null | undefined,
  partyEditor: PartyEditorConfig | null | undefined,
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

  const initialRoster = buildEffectiveConditionalRoster(formation, partyEditor?.slots);
  const initialCards: ObservedCard[] = config.cards.slice(0, 5).map((card, idx) => ({
    position: idx,
    ownerInstanceId: card.ownerInstanceId,
    color: card.color,
    usable: card.usable,
    effective: card.effective ?? null,
    resist: card.resist ?? null,
    critRate: card.critRate ?? null,
  }));

  let latestCards: ObservedCard[] | null = structuredClone(initialCards);

  const obs: BattleObservationSnapshot = {
    progress: {
      totalTurn: config.turn,
      waveTurn: config.turn,
      wave: config.wave,
      totalWaves: config.totalWaves !== undefined ? config.totalWaves : (plan.totalWaves ?? 3),
      justChangedWave: config.wave > 1 && config.turn === 1,
      stillInPrevWave: false,
      followUpTurn: false,
    },
    enemyRoster: {
      remainingCount: config.remainingEnemyCount !== undefined ? config.remainingEnemyCount : 3,
      visibleCount: config.visibleEnemyCount !== undefined ? config.visibleEnemyCount : 3,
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
  let outputSlot: number | null = null;
  let outputMember: MemberInstance | null = null;
  const npPick = evaluation.pickedCards?.find((p) => p.kind === 'np');
  if (npPick && npPick.kind === 'np') {
    outputSlot = npPick.frontSlot + 1;
    outputMember = npPick.member;
  } else {
    const swapStep = evaluation.executedSteps.find((s) => s.type === 'orderChange');
    const swappedInId = typeof swapStep?.detail?.swappedIn === 'string' ? swapStep.detail.swappedIn : null;
    if (swappedInId) {
      const idx = evaluation.finalRoster.frontline.findIndex((m) => m?.instanceId === swappedInId);
      if (idx >= 0) {
        outputSlot = idx + 1;
        outputMember = evaluation.finalRoster.frontline[idx];
      }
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

// ============================================================================
// LogicExprEditor Token / AST Bridge for ConditionExpr
// ============================================================================

/** Returns true if `expr` contains a `quantifier` node (not representable as flat boolean tokens). */
export function conditionContainsQuantifier(expr: ConditionExpr): boolean {
  switch (expr.kind) {
    case 'quantifier':
      return true;
    case 'atomic':
      return false;
    case 'not':
      return conditionContainsQuantifier(expr.item);
    case 'all':
    case 'any':
      return expr.items.some(conditionContainsQuantifier);
  }
}

/**
 * Serializes a `ConditionExpr` (`atomic` / `all` / `any` / `not`) into a linear
 * `LogicExprToken<AtomicCondition>[]` suitable for MXU's `LogicExprEditor`, inserting
 * minimal parentheses (`lparen` / `rparen`) wherever required to preserve exact precedence.
 */
export function conditionExprToLogicTokens(
  expr: ConditionExpr,
  formatAtomLabel: (atom: AtomicCondition) => string,
): LogicExprToken<AtomicCondition>[] {
  const sym = (symbolKey: string): LogicExprToken<AtomicCondition> => ({
    id: createLogicTokenId(),
    kind: 'symbol',
    symbolKey,
  });

  const emit = (node: ConditionExpr): LogicExprToken<AtomicCondition>[] => {
    switch (node.kind) {
      case 'atomic':
        return [
          {
            id: createLogicTokenId(),
            kind: 'operand',
            label: formatAtomLabel(node),
            value: structuredClone(node),
          },
        ];
      case 'all': {
        const out: LogicExprToken<AtomicCondition>[] = [];
        for (const child of node.items) {
          const childTokens = emit(child);
          if (childTokens.length === 0) continue;
          if (out.length > 0) out.push(sym('and'));
          if (child.kind === 'any') {
            out.push(sym('lparen'), ...childTokens, sym('rparen'));
          } else {
            out.push(...childTokens);
          }
        }
        return out;
      }
      case 'any': {
        const out: LogicExprToken<AtomicCondition>[] = [];
        for (const child of node.items) {
          const childTokens = emit(child);
          if (childTokens.length === 0) continue;
          if (out.length > 0) out.push(sym('or'));
          out.push(...childTokens);
        }
        return out;
      }
      case 'not': {
        const inner = emit(node.item);
        if (inner.length === 0) return [];
        if (node.item.kind === 'all' || node.item.kind === 'any' || node.item.kind === 'not') {
          return [sym('not'), sym('lparen'), ...inner, sym('rparen')];
        }
        return [sym('not'), ...inner];
      }
      case 'quantifier':
        return [];
    }
  };

  return emit(expr);
}

/**
 * Converts a parsed `LogicAstNode<AtomicCondition>` from `parseLogicTokens` back into a
 * normalized `ConditionExpr` (flattening adjacent `and` -> `all` and `or` -> `any` nodes).
 */
export function logicAstToConditionExpr(
  ast: LogicAstNode<AtomicCondition>,
): ConditionExpr {
  if (ast.kind === 'operand') {
    return structuredClone(ast.value);
  }
  if (ast.kind === 'unary') {
    const child = logicAstToConditionExpr(ast.operand);
    if (ast.symbolKey === 'not') {
      return { kind: 'not', item: child };
    }
    return child;
  }

  const left = logicAstToConditionExpr(ast.left);
  const right = logicAstToConditionExpr(ast.right);
  if (ast.symbolKey === 'or') {
    const items: ConditionExpr[] = [
      ...(left.kind === 'any' ? left.items : [left]),
      ...(right.kind === 'any' ? right.items : [right]),
    ];
    return { kind: 'any', items };
  }

  const items: ConditionExpr[] = [
    ...(left.kind === 'all' ? left.items : [left]),
    ...(right.kind === 'all' ? right.items : [right]),
  ];
  return { kind: 'all', items };
}

// ============================================================================
// Plain-Language Visual Step & Condition Formatters (i18n-driven)
// ============================================================================

export type ConditionalFormatT = (
  key: string,
  options?: Record<string, string | number>,
) => string;

export interface ConditionalFormatContext {
  t: ConditionalFormatT;
  resolveMemberLabel?: (ref: MemberRef) => string;
}

export function formatMemberRefReadable(
  ref: MemberRef | null | undefined,
  ctx: ConditionalFormatContext,
): string {
  if (!ref) return ctx.t('conditionalBattle.member.any');
  if (ctx.resolveMemberLabel) {
    const custom = ctx.resolveMemberLabel(ref);
    if (custom) return custom;
  }
  switch (ref.kind) {
    case 'frontSlot':
      return ctx.t('conditionalBattle.member.frontSlot', { slot: ref.slot });
    case 'support':
      return ctx.t('conditionalBattle.member.support');
    case 'instance': {
      const m = /^slot-([1-6])$/.exec(ref.instanceId);
      if (m) {
        const slot = Number(m[1]);
        return slot <= 3
          ? ctx.t('conditionalBattle.member.frontSlot', { slot })
          : ctx.t('conditionalBattle.member.backSlot', { slot });
      }
      return ref.instanceId;
    }
  }
}

export function formatComparisonOpReadable(op: ComparisonOp, t: ConditionalFormatT): string {
  switch (op) {
    case 'eq':
      return t('conditionalBattle.op.eq');
    case 'neq':
      return t('conditionalBattle.op.neq');
    case 'gte':
      return t('conditionalBattle.op.gte');
    case 'gt':
      return t('conditionalBattle.op.gt');
    case 'lte':
      return t('conditionalBattle.op.lte');
    case 'lt':
      return t('conditionalBattle.op.lt');
    case 'between':
      return t('conditionalBattle.op.between');
    case 'in':
      return t('conditionalBattle.op.in');
    case 'not_in':
      return t('conditionalBattle.op.notIn');
  }
}

function formatCardColorLabel(color: 'buster' | 'arts' | 'quick', t: ConditionalFormatT): string {
  return t(`conditionalBattle.card.${color}`);
}

export function formatCardSlotReadable(
  slot: CardSlotRequirement,
  ctx: ConditionalFormatContext,
): string {
  const { t } = ctx;
  if (slot.kind === 'auto') {
    return t('conditionalBattle.card.auto');
  }
  if (slot.kind === 'np') {
    return slot.member
      ? t('conditionalBattle.card.npOf', { member: formatMemberRefReadable(slot.member, ctx) })
      : t('conditionalBattle.card.np');
  }
  let cardLabel: string;
  if (slot.colors && slot.colors.length === 2) {
    const all: Array<'buster' | 'arts' | 'quick'> = ['buster', 'arts', 'quick'];
    const missing = all.find((c) => !slot.colors!.includes(c));
    cardLabel = missing
      ? t('conditionalBattle.card.nonColor', { color: formatCardColorLabel(missing, t) })
      : slot.colors.map((c) => formatCardColorLabel(c, t)).join('/');
  } else if (slot.colors && slot.colors.length > 0 && slot.colors.length < 3) {
    cardLabel = slot.colors.map((c) => formatCardColorLabel(c, t)).join('/');
  } else if (slot.requireEffective) {
    cardLabel = t('conditionalBattle.card.effective');
  } else {
    cardLabel = t('conditionalBattle.card.face');
  }
  if (slot.minCritRate !== undefined) {
    cardLabel = `${cardLabel} ≥${slot.minCritRate}%`;
  }
  return slot.member
    ? t('conditionalBattle.card.memberCard', {
        member: formatMemberRefReadable(slot.member, ctx),
        card: cardLabel,
      })
    : cardLabel;
}

function formatConditionValue(value: unknown, t: ConditionalFormatT): string {
  if (value === true) return t('conditionalBattle.logic.yes');
  if (value === false) return t('conditionalBattle.logic.no');
  if (Array.isArray(value)) return value.map((v) => String(v)).join(', ');
  if (value === null || value === undefined) return '—';
  return String(value);
}

export function formatConditionReadable(
  expr: ConditionExpr,
  ctx: ConditionalFormatContext,
): string {
  const { t } = ctx;
  switch (expr.kind) {
    case 'atomic': {
      const attrLabel =
        expr.attribute === 'nonColor' && expr.color
          ? t('conditionalBattle.card.nonColor', { color: formatCardColorLabel(expr.color, t) })
          : t(`conditionalBattle.attrs.${expr.attribute}`);
      const opLabel = formatComparisonOpReadable(expr.op, t);
      const valLabel = formatConditionValue(expr.value, t);
      const memberLabel = expr.member
        ? formatMemberRefReadable(expr.member, ctx)
        : expr.frontSlot
          ? ctx.t('conditionalBattle.member.frontSlot', { slot: expr.frontSlot })
          : null;

      if (expr.op === 'between' && expr.valueMax !== undefined) {
        const lhs = memberLabel ? `${memberLabel} · ${attrLabel}` : attrLabel;
        return t('conditionalBattle.readable.condBetween', {
          lhs,
          min: valLabel,
          max: String(expr.valueMax),
        });
      }
      if (memberLabel) {
        return t('conditionalBattle.readable.condWithMember', {
          member: memberLabel,
          attr: attrLabel,
          op: opLabel,
          value: valLabel,
        });
      }
      return t('conditionalBattle.readable.condBasic', {
        subject: attrLabel,
        op: opLabel,
        value: valLabel,
      });
    }
    case 'all':
      return expr.items.map((item) => formatConditionReadable(item, ctx)).join(` ${t('conditionalBattle.logic.and')} `);
    case 'any':
      return expr.items.map((item) => formatConditionReadable(item, ctx)).join(` ${t('conditionalBattle.logic.or')} `);
    case 'not':
      return t('conditionalBattle.logic.not', {
        expr: formatConditionReadable(expr.item, ctx),
      });
    case 'quantifier': {
      const pred = formatConditionReadable(expr.predicate, ctx);
      const modeKey =
        expr.mode === 'exists'
          ? 'conditionalBattle.logic.exists'
          : expr.mode === 'forAll'
            ? 'conditionalBattle.logic.forAll'
            : 'conditionalBattle.logic.count';
      return `${t(modeKey)}: ${pred}`;
    }
  }
}

export function formatInstructionReadable(
  inst: ConditionalInstruction,
  ctx: ConditionalFormatContext,
): string {
  const { t } = ctx;
  switch (inst.type) {
    case 'useSkill': {
      const actor = formatMemberRefReadable(inst.actor, ctx);
      if (inst.target) {
        return t('conditionalBattle.readable.useSkillTarget', {
          actor,
          slot: inst.skillSlot,
          target: formatMemberRefReadable(inst.target, ctx),
        });
      }
      return t('conditionalBattle.readable.useSkill', { actor, slot: inst.skillSlot });
    }
    case 'masterSkill': {
      if (inst.target) {
        return t('conditionalBattle.readable.masterSkillTarget', {
          slot: inst.skillSlot,
          target: formatMemberRefReadable(inst.target, ctx),
        });
      }
      return t('conditionalBattle.readable.masterSkill', { slot: inst.skillSlot });
    }
    case 'orderChange':
      return t('conditionalBattle.readable.orderChange', {
        starting: formatMemberRefReadable(inst.starting, ctx),
        sub: formatMemberRefReadable(inst.sub, ctx),
      });
    case 'pickCards': {
      const ruleCount = inst.rules?.length ?? 0;
      if (ruleCount > 0) {
        return t('conditionalBattle.readable.pickCardsRules', { count: ruleCount });
      }
      if (inst.defaultPick.kind === 'pick') {
        const cards = inst.defaultPick.pick.slots.map((s) => formatCardSlotReadable(s, ctx)).join(' / ');
        return t('conditionalBattle.readable.pickCards', { cards });
      }
      if (inst.defaultPick.kind === 'auto_max_damage') {
        const npList =
          Array.isArray(inst.defaultPick.nps) && inst.defaultPick.nps.length > 0
            ? inst.defaultPick.nps.map((ref) => formatMemberRefReadable(ref, ctx)).join(' + ')
            : '';
        const base = t('conditionalBattle.attackAdvanced.autoMaxDamage');
        return npList ? `${base} (${npList} ${t('conditionalBattle.card.np')})` : base;
      }
      if (inst.defaultPick.kind === 'pause') {
        return t('conditionalBattle.readable.pause', { reason: inst.defaultPick.reason ?? 'pickCards' });
      }
      return t('conditionalBattle.readable.pickCards', { cards: t('conditionalBattle.card.auto') });
    }
    case 'branch':
      return t('conditionalBattle.readable.branch', { count: inst.routes.length });
    case 'switchTarget':
      if (inst.strategy === 'slot' && inst.enemySlot) {
        return t('conditionalBattle.readable.switchTargetSlot', { slot: inst.enemySlot });
      }
      return t('conditionalBattle.readable.switchTargetStrategy', {
        strategy:
          inst.strategy === 'highest_hp'
            ? t('conditionalBattle.readable.targetStrategyHighestHp')
            : inst.strategy === 'closest_full_charge'
              ? t('conditionalBattle.readable.targetStrategyClosestFullCharge')
              : inst.strategy === 'danger'
                ? t('conditionalBattle.readable.targetStrategyDanger')
                : inst.strategy,
      });
    case 'shuffle':
      if (inst.skillSource === 'servant' && inst.actor) {
        return t('conditionalBattle.readable.shuffleServant', {
          actor: formatMemberRefReadable(inst.actor, ctx),
          slot: inst.skillSlot,
        });
      }
      return t('conditionalBattle.readable.shuffleMaster', { slot: inst.skillSlot });
    case 'assertOrPause':
      return inst.action === 'stop_task'
        ? t('conditionalBattle.readable.stopTask', { reason: inst.reason })
        : t('conditionalBattle.readable.pause', { reason: inst.reason });
    case 'callGroup':
      return t('conditionalBattle.readable.callGroup', { groupId: inst.groupId });
    case 'waitState':
      return t('conditionalBattle.readable.waitState', { targetState: inst.targetState });
    case 'waitNextTurn':
      return t('conditionalBattle.readable.waitNextTurn', { maxTurns: inst.maxTurns });
    case 'followUp':
      return t('conditionalBattle.readable.followUp', { maxTurns: inst.maxTurns });
  }
}

// ============================================================================
// Chaldea Skill Hand-Effect Classification & Plan Annotation
// ============================================================================

export interface ChaldeaSkillFunctionLike {
  funcType?: string;
  funcTargetType?: string;
  buffs?: Array<{ type?: string }>;
}

const FACE_CARD_SHUFFLE_FUNC_TYPES = new Set(['cardReset']);

const FULL_ROSTER_RESET_FUNC_TYPES = new Set([
  'replaceMember',
  'moveToLastSubmember',
  'ptShuffle',
  'transformServant',
  'shiftServant',
  'changeServant',
  'callServant',
  'lastUsePlayerSkillCopy',
  'swapFieldPosition',
]);

const ALLY_SACRIFICE_FUNC_TYPES = new Set(['instantDeath', 'forceInstantDeath']);
const CARD_COLOR_CHANGE_BUFF_TYPES = new Set(['changeCommandCardType', 'overwriteSvtCardType']);
const STAR_POOL_FUNC_TYPES = new Set(['gainStar', 'lossStar', 'addStar', 'reduceStar']);
const STAR_WEIGHT_BUFF_TYPES = new Set(['upStarweight', 'downStarweight']);
const CARD_SEAL_BUFF_TYPES = new Set([
  'donotAct',
  'donotActCommandtype',
  'donotSelectCommandcard',
  'donotActCommandcard',
]);
const NP_BLOCK_BUFF_TYPES = new Set([
  'donotNoble',
  'donotNobleCondMismatch',
  'donotAct',
  'limitMaxNp',
  'limitMinNp',
]);
const SKILL_TRIGGERED_FAILSAFE_BUFF_TYPES = new Set([
  'skillAfterFunction',
  'skillAfterFunctionMainOnly',
  'skillBeforeFunction',
  'skillTargetedBeforeFunction',
  'attackPhaseStartFunction',
]);
const NP_ANY_TARGET_FUNC_TYPES = new Set(['absorbNpturn', 'gainNpFromTargets']);
const NP_AND_CRIT_ANY_TARGET_FUNC_TYPES = new Set(['gainNpCriticalstarSum']);
const NP_CHANGE_ALLY_FUNC_TYPES = new Set([
  'gainNp',
  'lossNp',
  'reduceNp',
  'gainMultiplyNp',
  'lossMultiplyNp',
  'gainNpIndividualSum',
  'gainNpBuffIndividualSum',
  'gainNpTargetSum',
  'gainNpFromOtherUsedNpValue',
]);
const CLEANSE_FUNC_TYPES = new Set(['subState', 'releaseState', 'moveState']);
const SHORTEN_BUFF_FUNC_TYPES = new Set(['shortenBuffturn', 'shortenBuffcount']);

/**
 * Verified hand-neutral FGO `funcType`s (Plan A fail-safe allowlist mirroring `chaldea_data.rs`).
 * Any `funcType` not explicitly classified above AND not in this allowlist fails safe to all 5 aspects.
 */
const KNOWN_SAFE_HAND_FUNC_TYPES = new Set([
  'none',
  'addState',
  'addStateShort',
  'addStateToField',
  'addStateShortToField',
  'addStateUserEquipSkillAvailable',
  'addStateShortUserEquipSkillAvailable',
  'gainHp',
  'lossHp',
  'gainHpPer',
  'gainHpFromTargets',
  'gainHpPerTarget',
  'lossHpSafe',
  'lossHpPer',
  'lossHpPerSafe',
  'damage',
  'damageValue',
  'damageValueSafe',
  'damageValueSafeOnce',
  'damageFuncType164',
  'damageFuncType165',
  'shortenSkill',
  'extendSkill',
  'shortenUserEquipSkill',
  'extendUserEquipSkill',
  'extendBuffturn',
  'extendBuffcount',
  'hastenNpturn',
  'delayNpturn',
  'hastenNpturnFromOtherUsedNpturn',
  'fixCommandcard',
  'regainStar',
  'regainNp',
  'regainNpUsedNoble',
  'changeBgm',
  'displayBuffstring',
  'addFieldChangeToField',
  'addBattlePoint',
  'subBattlePoint',
  'servantFriendshipUp',
  'enemyEncountCopyRateUp',
  'eventDropUp',
  'eventDropRateUp',
  'eventFortificationPointUp',
  'generateBattleSkillDrop',
  'enableMasterSkill',
  'setNpExecutedState',
  'skillAdd',
  'overWriteSkillName',
  'overWriteTDName',
  'overWriteTDRank',
  'overWriteTDRuby',
  'overWriteTDTypeText',
  'tdLvUp',
  'tdChangeByBattlePoint',
  'skillLvUp',
  'skillRankUp',
]);

function isKnownSafeHandFuncType(funcType: string): boolean {
  return KNOWN_SAFE_HAND_FUNC_TYPES.has(funcType) || funcType.startsWith('damageNp');
}

function normalizeHandEffects(effects: Iterable<HandCardAspect>): HandCardAspect[] {
  const present = new Set<HandCardAspect>(effects);
  return HAND_CARD_ASPECTS.filter((aspect) => present.has(aspect));
}

/**
 * Canonical TS mirror of Rust `classify_skill_target` hand-effect classification (`chaldea_data.rs`, Plan A Fail-Safe).
 * Returns deduplicated `HandCardAspect[]` in canonical order
 * `['owners', 'colors', 'usable', 'crit_rates', 'np_usable']`.
 */
export function classifyChaldeaFunctionsHandEffects(
  functions: readonly ChaldeaSkillFunctionLike[],
): HandCardAspect[] {
  const effects = new Set<HandCardAspect>();
  const addFaceAspects = (): void => {
    effects.add('owners');
    effects.add('colors');
    effects.add('usable');
    effects.add('crit_rates');
  };
  const addAll = (): void => {
    for (const aspect of HAND_CARD_ASPECTS) effects.add(aspect);
  };

  for (const fn of functions) {
    const funcType = fn.funcType ?? '';
    const isEnemyOnly = (fn.funcTargetType ?? '').startsWith('enemy');
    let recognized = false;

    if (FACE_CARD_SHUFFLE_FUNC_TYPES.has(funcType)) {
      recognized = true;
      addFaceAspects();
    } else if (FULL_ROSTER_RESET_FUNC_TYPES.has(funcType)) {
      recognized = true;
      addAll();
    } else if (ALLY_SACRIFICE_FUNC_TYPES.has(funcType)) {
      recognized = true;
      if (!isEnemyOnly) addAll();
    }

    if (STAR_POOL_FUNC_TYPES.has(funcType)) {
      recognized = true;
      effects.add('crit_rates');
    }

    if (NP_ANY_TARGET_FUNC_TYPES.has(funcType)) {
      recognized = true;
      effects.add('np_usable');
    }
    if (NP_AND_CRIT_ANY_TARGET_FUNC_TYPES.has(funcType)) {
      recognized = true;
      effects.add('crit_rates');
      effects.add('np_usable');
    }
    if (NP_CHANGE_ALLY_FUNC_TYPES.has(funcType)) {
      recognized = true;
      if (!isEnemyOnly) effects.add('np_usable');
    }
    if (CLEANSE_FUNC_TYPES.has(funcType)) {
      recognized = true;
      if (!isEnemyOnly) {
        effects.add('usable');
        effects.add('crit_rates');
        effects.add('np_usable');
      }
    }
    if (SHORTEN_BUFF_FUNC_TYPES.has(funcType)) {
      recognized = true;
      if (!isEnemyOnly) {
        effects.add('usable');
        effects.add('np_usable');
      }
    }

    if (!recognized && !isKnownSafeHandFuncType(funcType)) {
      // Plan A Fail-Safe: unrecognized or future FGO funcType invalidates all 5 aspects.
      addAll();
    }

    if (!isEnemyOnly) {
      for (const buff of fn.buffs ?? []) {
        const buffType = buff.type ?? '';
        if (SKILL_TRIGGERED_FAILSAFE_BUFF_TYPES.has(buffType)) {
          addAll();
        }
        if (CARD_COLOR_CHANGE_BUFF_TYPES.has(buffType)) {
          effects.add('colors');
        }
        if (STAR_WEIGHT_BUFF_TYPES.has(buffType)) {
          effects.add('crit_rates');
        }
        if (CARD_SEAL_BUFF_TYPES.has(buffType)) {
          effects.add('usable');
        }
        if (NP_BLOCK_BUFF_TYPES.has(buffType)) {
          effects.add('np_usable');
        }
      }
    }
  }

  return normalizeHandEffects(effects);
}

function pickCatalogSkillChoice(
  entry: CatalogEntry | undefined,
  slotNum: number,
  configuredId: number | null,
): CatalogSkillChoice | null {
  const choices = (entry?.skillChoices ?? []).filter((c) => c.slot === slotNum);
  if (choices.length === 0) return null;
  if (configuredId !== null) {
    const exact = choices.find((c) => c.id === configuredId);
    if (exact) return exact;
  }
  return pickDefaultCatalogChoice(choices);
}

function findInitialSlotForRef(
  ref: MemberRef,
  formation: Formation,
  rosterBefore: RosterSnapshot | null | undefined,
): number | null {
  const findByInstanceId = (instanceId: string): number | null => {
    if (rosterBefore) {
      for (const m of [...rosterBefore.frontline, ...rosterBefore.backline, ...rosterBefore.retreated]) {
        if (m?.instanceId === instanceId) return m.initialSlot;
      }
    }
    const match = /^slot-([1-6])$/.exec(instanceId);
    if (match) return Number(match[1]) - 1;
    return null;
  };

  switch (ref.kind) {
    case 'instance':
      return findByInstanceId(ref.instanceId);
    case 'support':
      return formation.supportSlot >= 0 && formation.supportSlot < 6 ? formation.supportSlot : null;
    case 'frontSlot': {
      if (rosterBefore === null) return null; // Explicit null means post-branch/swap frontline is ambiguous.
      const effectiveRoster = rosterBefore ?? buildFormationRoster(formation);
      const member = effectiveRoster.frontline[ref.slot - 1];
      return member ? member.initialSlot : null;
    }
  }
}

/**
 * Resolves known `HandCardAspect[]` for a `useSkill` or `masterSkill` instruction using
 * Chaldea catalog entries (`entries['servant:' + svtId]` / `entries['mysticCode:' + mcId]`).
 *
 * Returns `[]` when the skill is known to have zero hand-card effects (allowing the runtime to
 * skip unnecessary hand re-reads), or `undefined` when servant/mystic-code/skill identity cannot
 * be uniquely determined (falling back to conservative invalidation).
 */
export function resolveSkillHandEffects(
  inst: Extract<ConditionalInstruction, { type: 'useSkill' | 'masterSkill' }>,
  formation: Formation | null | undefined,
  entries: Record<string, CatalogEntry>,
  rosterBefore?: RosterSnapshot | null,
): HandCardAspect[] | undefined {
  if (!formation) return undefined;

  if (inst.type === 'masterSkill') {
    const mcId = formation.mysticCode?.id;
    if (!mcId) return undefined;
    const mcEntry = entries[`mysticCode:${mcId}`];
    if (!mcEntry?.skills || mcEntry.skills.length === 0) return undefined;
    const skill =
      mcEntry.skills.find((s) => s.slot === inst.skillSlot) ?? mcEntry.skills[inst.skillSlot - 1];
    if (!skill || skill.handEffects === undefined) return undefined;
    return normalizeHandEffects(skill.handEffects);
  }

  const slotIndex = findInitialSlotForRef(inst.actor, formation, rosterBefore);
  if (slotIndex === null) return undefined;
  const slot = formation.slots[slotIndex];
  if (!slot || slot.svtId == null) return undefined;

  const entry =
    (slot.transformId != null && slot.transformId > 0
      ? entries[`servant:${slot.transformId}`]
      : undefined) ?? entries[`servant:${slot.svtId}`];
  const configuredSkillId = slot.skillIds?.[inst.skillSlot - 1] ?? null;
  const choice = pickCatalogSkillChoice(entry, inst.skillSlot, configuredSkillId);
  if (!choice || choice.handEffects === undefined) return undefined;
  return normalizeHandEffects(choice.handEffects);
}

function cloneRosterSnapshot(roster: RosterSnapshot): RosterSnapshot {
  return {
    frontline: roster.frontline.map((m) => (m ? { ...m } : null)),
    backline: roster.backline.map((m) => (m ? { ...m } : null)),
    retreated: roster.retreated.map((m) => ({ ...m })),
  };
}

function rosterFrontlineKey(roster: RosterSnapshot | null): string | null {
  if (!roster) return null;
  return roster.frontline.map((m) => m?.instanceId ?? 'empty').join('|');
}

function resolveRefInstanceId(
  ref: MemberRef,
  roster: RosterSnapshot | null,
): string | null {
  switch (ref.kind) {
    case 'instance':
      return ref.instanceId;
    case 'support': {
      if (!roster) return null;
      const all = [...roster.frontline, ...roster.backline, ...roster.retreated];
      return all.find((m) => m?.isSupport)?.instanceId ?? null;
    }
    case 'frontSlot':
      return roster?.frontline[ref.slot - 1]?.instanceId ?? null;
  }
}

/**
 * Walks a `ConditionalBattlePlan` and annotates every resolvable `useSkill` / `masterSkill`
 * instruction with precise `handEffects` from Chaldea catalog data (deleting `handEffects` on
 * any unresolvable skill so runtime safely falls back to conservative invalidation).
 */
export function annotatePlanHandEffects(
  plan: ConditionalBattlePlan,
  formation: Formation | null | undefined,
  entries: Record<string, CatalogEntry>,
  slotMeta?: PartySlotMeta[] | null,
): ConditionalBattlePlan {
  const next = structuredClone(plan);

  const mergeRosters = (
    states: (RosterSnapshot | null)[],
    fallbackRoster: RosterSnapshot | null,
  ): RosterSnapshot | null => {
    if (states.length === 0) {
      return fallbackRoster ? cloneRosterSnapshot(fallbackRoster) : null;
    }
    const firstKey = rosterFrontlineKey(states[0]);
    const allSameRoster =
      firstKey !== null && states.every((st) => rosterFrontlineKey(st) === firstKey);
    return allSameRoster && states[0] ? cloneRosterSnapshot(states[0]) : null;
  };

  const walkList = (
    list: ConditionalInstruction[],
    startRoster: RosterSnapshot | null,
    turnMergeIndexById?: Map<string, number>,
    turnMergeIncoming?: Map<string, (RosterSnapshot | null)[]>,
    minMergeIndex = -1,
  ): RosterSnapshot | null => {
    let roster = startRoster ? cloneRosterSnapshot(startRoster) : null;

    for (const inst of list) {
      switch (inst.type) {
        case 'useSkill':
        case 'masterSkill': {
          const resolved = resolveSkillHandEffects(inst, formation, entries, roster);
          if (resolved !== undefined) {
            inst.handEffects = resolved;
          } else {
            delete inst.handEffects;
          }
          break;
        }
        case 'orderChange': {
          if (roster) {
            const startId = resolveRefInstanceId(inst.starting, roster);
            const subId = resolveRefInstanceId(inst.sub, roster);
            const frontIdx = startId
              ? roster.frontline.findIndex((m) => m?.instanceId === startId)
              : -1;
            const backIdx = subId
              ? roster.backline.findIndex((m) => m?.instanceId === subId)
              : -1;
            if (frontIdx >= 0 && backIdx >= 0) {
              const tmp = roster.frontline[frontIdx];
              roster.frontline[frontIdx] = roster.backline[backIdx];
              roster.backline[backIdx] = tmp;
            } else {
              roster = null;
            }
          }
          break;
        }
        case 'branch': {
          const armStates: (RosterSnapshot | null)[] = [];
          for (const target of inst.branches) {
            const outState = walkList(
              target.actions,
              roster,
              turnMergeIndexById,
              turnMergeIncoming,
              minMergeIndex,
            );
            const targetMergeIdx = target.convergeTo
              ? turnMergeIndexById?.get(target.convergeTo)
              : undefined;
            if (
              target.convergeTo &&
              turnMergeIncoming &&
              targetMergeIdx !== undefined &&
              targetMergeIdx > minMergeIndex
            ) {
              turnMergeIncoming.get(target.convergeTo)!.push(outState);
            } else {
              armStates.push(outState);
            }
          }
          if (inst.defaultBranchId == null) {
            armStates.push(roster ? cloneRosterSnapshot(roster) : null);
          }
          if (inst.onUnknown?.actions) {
            armStates.push(
              walkList(
                inst.onUnknown.actions,
                roster,
                turnMergeIndexById,
                turnMergeIncoming,
                minMergeIndex,
              ),
            );
          }

          roster = mergeRosters(armStates, roster);
          break;
        }
        case 'pickCards': {
          if (inst.onUnknown?.actions) {
            walkList(
              inst.onUnknown.actions,
              roster,
              turnMergeIndexById,
              turnMergeIncoming,
              minMergeIndex,
            );
          }
          break;
        }
        case 'followUp': {
          walkList(inst.actions, roster, turnMergeIndexById, turnMergeIncoming, minMergeIndex);
          if (inst.fallbackActions) {
            walkList(inst.fallbackActions, roster, turnMergeIndexById, turnMergeIncoming, minMergeIndex);
          }
          roster = null;
          break;
        }
        default:
          break;
      }
    }

    return roster;
  };

  for (const turn of next.turns) {
    const initialRoster = formation ? buildFormationRoster(formation, slotMeta) : null;
    const turnMerges = turn.merges ?? [];
    const turnMergeIndexById = new Map(turnMerges.map((m, idx) => [m.id, idx]));
    const turnMergeIncoming = new Map<string, (RosterSnapshot | null)[]>();
    for (const m of turnMerges) turnMergeIncoming.set(m.id, []);

    walkList(turn.actions, initialRoster, turnMergeIndexById, turnMergeIncoming, -1);

    turnMerges.forEach((m, mi) => {
      const incoming = turnMergeIncoming.get(m.id) ?? [];
      const entryRoster = mergeRosters(incoming, initialRoster);
      const outRoster = walkList(
        m.actions,
        entryRoster,
        turnMergeIndexById,
        turnMergeIncoming,
        mi,
      );
      const nextIdx = m.convergeTo ? turnMergeIndexById.get(m.convergeTo) : undefined;
      if (incoming.length > 0 && m.convergeTo && nextIdx !== undefined && nextIdx > mi) {
        turnMergeIncoming.get(m.convergeTo)!.push(outRoster);
      }
    });
  }

  if (next.groups) {
    for (const group of Object.values(next.groups)) {
      walkList(group.actions, null);
    }
  }

  return next;
}
