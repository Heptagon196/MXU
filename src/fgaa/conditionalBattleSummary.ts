import type { FgaConfig, JsonValue } from './battleLibrary';
import { readChaldeaConfig } from './chaldeaConfig';
import {
  CONDITIONAL_BATTLE_VERSION,
  checkConditionalPlanCapabilities,
  readConditionalBattlePlan,
  validateConditionalBattlePlan,
  type ConditionalBattlePlan,
  type ConditionalBranchInstruction,
  type ConditionalInstruction,
  type ConditionalTurnBlock,
  type ConditionalValidationIssue,
} from './conditionalBattle';
import {
  convertLinearActionsToConditionalInstructions,
  convertLinearActionsWithStats,
  createDefaultBranchRoute,
  createDefaultBranchTarget,
  createDefaultInstruction,
  nextConditionalId,
  type LinearConversionOptions,
  type LinearConversionResult,
} from './conditionalBattleEditor';
import {
  editPartyEditorConfig,
  evaluatePartyEditorRuntimeGuard,
  partyEditorConfigKey,
  readPartyEditorConfig,
  type PartyEditorConfig,
} from './partyEditorConfig';
import type { Action } from './skillPlan';

export {
  convertLinearActionsToConditionalInstructions,
  convertLinearActionsWithStats,
  type LinearConversionOptions,
  type LinearConversionResult,
};

export type ConditionalBattleStatus = 'absent' | 'ready' | 'invalid' | 'unsupported';

export type ConditionalTurnPlan = ConditionalTurnBlock;

export interface ConditionalTurnSummary {
  id: string;
  wave: number;
  turn: number;
  instructionCount: number;
  /** Number of `branch` fork nodes in this turn. */
  forkCount: number;
  /** Number of unique branch targets (`branches.length`) across all forks in this turn. */
  branchCount: number;
  /** Number of routing rules (`routes.length`) across all forks in this turn. */
  routeCount: number;
  /** Number of `pickCards` instructions across unique branches in this turn. */
  cardPickCount: number;
  hasFlowControl: boolean;
  hasCardPick: boolean;
  hasPlayExact: boolean;
  hasOrderChange: boolean;
  stepKinds: ConditionalInstruction['type'][];
}

export interface ConditionalTurnMeta {
  turnIndex: number;
  turn: ConditionalTurnPlan;
  /** Total unique branches across all forks in this turn. */
  branchCount: number;
  /** Total routing rules across all forks in this turn. */
  routeCount: number;
  /** Total `pickCards` instructions in this turn (each unique branch counted once). */
  cardPickCount: number;
  /** True when this turn contains at least one branch fork (`branchCount > 0`). */
  hasFlowControl: boolean;
  /** True when this turn contains at least one `pickCards` instruction (`cardPickCount > 0`). */
  hasCardPick: boolean;
  /** Errors + warnings scoped to this turn. */
  issueCount: number;
  summary: ConditionalTurnSummary;
}

export interface ConditionalBattleInspection {
  status: ConditionalBattleStatus;
  /** Alias of `status` matching Battle UI selector contracts. */
  state: ConditionalBattleStatus;
  plan: ConditionalBattlePlan | null;
  turnCount: number;
  /** Total unique branch targets across all turns. */
  branchCount: number;
  /** Total routing rules across all turns. */
  routeCount: number;
  /** Total `pickCards` instructions across all turns (each unique branch counted once). */
  totalCardPicks: number;
  hasFlowControl: boolean;
  hasCardPick: boolean;
  totalInstructions: number;
  /** Alias of `totalInstructions` matching Battle UI selector contracts. */
  instructionCount: number;
  hasPlayExact: boolean;
  errorCount: number;
  warningCount: number;
  liveUnsupportedCount: number;
  /** Compact 1-based labels such as `['W1T1', 'W2T1']`. */
  turnKeys: string[];
  /** Lookup keyed by `${wave}:${turn}` (1-based). */
  turnsByWaveTurn: Map<string, ConditionalTurnMeta>;
  hostRuntimeReady: boolean;
  blocked: boolean;
  turnSummaries: ConditionalTurnSummary[];
  issues: ConditionalValidationIssue[];
  errorField?: string;
}

export type ConditionalBattleSummary = ConditionalBattleInspection;

export interface ConditionalTurnMatch {
  turnIndex: number;
  turn: ConditionalTurnPlan;
}

export interface UpsertConditionalTurnResult {
  plan: ConditionalBattlePlan;
  turnIndex: number;
  skippedCommandSpells: number;
}

const isRecord = (value: unknown): value is Record<string, JsonValue> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function emptyInspection(
  status: ConditionalBattleStatus,
  opts?: { errorField?: string; hostRuntimeReady?: boolean; blocked?: boolean },
): ConditionalBattleInspection {
  const result: ConditionalBattleInspection = {
    status,
    state: status,
    plan: null,
    turnCount: 0,
    branchCount: 0,
    routeCount: 0,
    totalCardPicks: 0,
    hasFlowControl: false,
    hasCardPick: false,
    totalInstructions: 0,
    instructionCount: 0,
    hasPlayExact: false,
    errorCount: 0,
    warningCount: 0,
    liveUnsupportedCount: 0,
    turnKeys: [],
    turnsByWaveTurn: new Map(),
    hostRuntimeReady: opts?.hostRuntimeReady ?? false,
    blocked: opts?.blocked ?? (status === 'invalid' || status === 'unsupported'),
    turnSummaries: [],
    issues: [],
  };
  if (opts?.errorField !== undefined) {
    result.errorField = opts.errorField;
  }
  return result;
}

function collectTurnSummaryAndIds(turn: ConditionalTurnPlan): {
  summary: ConditionalTurnSummary;
  instructionIds: Set<string>;
} {
  let instructionCount = 0;
  let forkCount = 0;
  let branchCount = 0;
  let routeCount = 0;
  let cardPickCount = 0;
  let hasPlayExact = false;
  let hasOrderChange = false;
  const seenKinds = new Set<ConditionalInstruction['type']>();
  const stepKinds: ConditionalInstruction['type'][] = [];
  const instructionIds = new Set<string>();

  const visitList = (list: ConditionalInstruction[]): void => {
    for (const inst of list) {
      instructionCount++;
      instructionIds.add(inst.id);
      if (!seenKinds.has(inst.type)) {
        seenKinds.add(inst.type);
        stepKinds.push(inst.type);
      }
      switch (inst.type) {
        case 'pickCards':
          cardPickCount++;
          hasPlayExact = true;
          if (inst.onUnknown?.actions) {
            visitList(inst.onUnknown.actions);
          }
          break;
        case 'waitNextTurn':
          if (inst.cardPolicy === 'pickCards') {
            hasPlayExact = true;
          }
          break;
        case 'orderChange':
          hasOrderChange = true;
          break;
        case 'branch':
          forkCount++;
          branchCount += inst.branches.length;
          routeCount += inst.routes.length;
          for (const target of inst.branches) {
            visitList(target.actions);
          }
          if (inst.onUnknown?.actions) {
            visitList(inst.onUnknown.actions);
          }
          break;
        case 'followUp':
          visitList(inst.actions);
          if (inst.fallbackActions) {
            visitList(inst.fallbackActions);
          }
          break;
        default:
          break;
      }
    }
  };

  visitList(turn.actions);
  if (turn.merges) {
    for (const merge of turn.merges) {
      visitList(merge.actions);
    }
  }

  return {
    summary: {
      id: turn.id,
      wave: turn.wave,
      turn: turn.turn,
      instructionCount,
      forkCount,
      branchCount,
      routeCount,
      cardPickCount,
      hasFlowControl: forkCount > 0,
      hasCardPick: cardPickCount > 0,
      hasPlayExact,
      hasOrderChange,
      stepKinds,
    },
    instructionIds,
  };
}

/** Summarizes a single conditional turn block by walking its canonical branch tree. */
export function summarizeConditionalTurn(turn: ConditionalTurnPlan): ConditionalTurnSummary {
  return collectTurnSummaryAndIds(turn).summary;
}

/**
 * Safely inspects `fgaa_party_editor.conditionalBattle` on an FGA config.
 * Validates against `fgaa_chaldea.formation` when present, or skips formation-occupancy
 * checks gracefully when formation is absent/invalid so inspection never throws.
 */
export function inspectConfigConditionalBattle(
  config: FgaConfig | null | undefined,
): ConditionalBattleInspection {
  if (!config) return emptyInspection('absent');
  if (partyEditorConfigKey in config && config[partyEditorConfigKey] === undefined) {
    return emptyInspection('absent');
  }

  const partyState = readPartyEditorConfig(config);
  if (partyState.kind === 'absent') {
    return emptyInspection('absent');
  }
  if (partyState.kind === 'unsupported') {
    if (isRecord(partyState.raw) && partyState.raw.conditionalBattle === null) {
      return emptyInspection('absent', { blocked: true, hostRuntimeReady: false });
    }
    return emptyInspection('unsupported', {
      errorField: `${partyEditorConfigKey}.version`,
      blocked: true,
      hostRuntimeReady: false,
    });
  }
  if (partyState.kind === 'invalid') {
    if (
      partyState.field === partyEditorConfigKey ||
      partyState.field === 'conditionalBattle' ||
      (isRecord(partyState.raw) && partyState.raw.conditionalBattle != null)
    ) {
      return emptyInspection('invalid', {
        errorField: partyState.field,
        blocked: true,
        hostRuntimeReady: false,
      });
    }
    return emptyInspection('absent', { blocked: true, hostRuntimeReady: false });
  }

  const guard = evaluatePartyEditorRuntimeGuard(config);
  const condState = readConditionalBattlePlan(partyState.value.conditionalBattle);
  if (condState.kind === 'absent') {
    return emptyInspection('absent', {
      hostRuntimeReady: guard.hostRuntimeReady,
      blocked: guard.blocked,
    });
  }
  if (condState.kind === 'unsupported') {
    return emptyInspection('unsupported', {
      errorField: 'conditionalBattle.version',
      hostRuntimeReady: false,
      blocked: true,
    });
  }
  if (condState.kind === 'invalid') {
    return emptyInspection('invalid', {
      errorField: condState.field,
      hostRuntimeReady: false,
      blocked: true,
    });
  }

  const plan = condState.value;
  const chaldeaState = readChaldeaConfig(config);
  const formation =
    chaldeaState.kind === 'ready' && chaldeaState.value.formation
      ? chaldeaState.value.formation
      : undefined;

  const issues = validateConditionalBattlePlan(plan, formation, partyState.value.slots);
  const liveCap = checkConditionalPlanCapabilities(plan, 'live');
  const liveUnsupportedCount = liveCap.unsupportedConditions.length;

  let errorCount = 0;
  let warningCount = 0;
  for (const issue of issues) {
    if (issue.severity === 'error') errorCount++;
    else warningCount++;
  }

  const turnSummaries: ConditionalTurnSummary[] = [];
  const turnKeys: string[] = [];
  const turnsByWaveTurn = new Map<string, ConditionalTurnMeta>();

  let totalBranches = 0;
  let totalRoutes = 0;
  let totalCardPicks = 0;
  let totalInstructions = 0;
  let hasFlowControl = false;
  let hasPlayExact = false;

  plan.turns.forEach((turn, turnIndex) => {
    const { summary, instructionIds } = collectTurnSummaryAndIds(turn);
    turnSummaries.push(summary);
    turnKeys.push(`W${turn.wave}T${turn.turn}`);

    const pathPrefix = `turns.${turnIndex}(`;
    let turnIssueCount = 0;
    for (const issue of issues) {
      if (
        issue.path.startsWith(pathPrefix) ||
        (issue.instructionId !== undefined && instructionIds.has(issue.instructionId))
      ) {
        turnIssueCount++;
      }
    }

    const waveTurnKey = `${turn.wave}:${turn.turn}`;
    if (!turnsByWaveTurn.has(waveTurnKey)) {
      turnsByWaveTurn.set(waveTurnKey, {
        turnIndex,
        turn,
        branchCount: summary.branchCount,
        routeCount: summary.routeCount,
        cardPickCount: summary.cardPickCount,
        hasFlowControl: summary.hasFlowControl,
        hasCardPick: summary.hasCardPick,
        issueCount: turnIssueCount,
        summary,
      });
    }

    totalBranches += summary.branchCount;
    totalRoutes += summary.routeCount;
    totalCardPicks += summary.cardPickCount;
    totalInstructions += summary.instructionCount;
    if (summary.hasFlowControl) hasFlowControl = true;
    if (summary.hasPlayExact) hasPlayExact = true;
  });

  return {
    status: 'ready',
    state: 'ready',
    plan,
    turnCount: turnSummaries.length,
    branchCount: totalBranches,
    routeCount: totalRoutes,
    totalCardPicks,
    hasFlowControl,
    hasCardPick: totalCardPicks > 0,
    totalInstructions,
    instructionCount: totalInstructions,
    hasPlayExact,
    errorCount,
    warningCount,
    liveUnsupportedCount,
    turnKeys,
    turnsByWaveTurn,
    hostRuntimeReady: guard.hostRuntimeReady,
    blocked: guard.blocked,
    turnSummaries,
    issues,
  };
}

/** Alias of `inspectConfigConditionalBattle` matching the Battle UI selector contract. */
export const summarizeConditionalBattle = inspectConfigConditionalBattle;

/** Finds the first conditional turn block matching 1-based `(wave, turn)`. */
export function findConditionalTurnFor(
  plan: ConditionalBattlePlan | null | undefined,
  wave1Based: number,
  turn1Based: number,
): ConditionalTurnMatch | null {
  if (!plan || !Array.isArray(plan.turns)) return null;
  if (!Number.isSafeInteger(wave1Based) || wave1Based < 1) return null;
  if (!Number.isSafeInteger(turn1Based) || turn1Based < 1) return null;

  const turnIndex = plan.turns.findIndex(
    (entry) => entry.wave === wave1Based && entry.turn === turn1Based,
  );
  if (turnIndex < 0) return null;
  return { turnIndex, turn: plan.turns[turnIndex] };
}

function resolveSupportSlot(config: FgaConfig): number {
  const chaldeaState = readChaldeaConfig(config);
  if (chaldeaState.kind === 'ready' && chaldeaState.value.formation) {
    return chaldeaState.value.formation.supportSlot;
  }
  return 2;
}

/**
 * Atomically updates `fgaa_party_editor.conditionalBattle` (or applies a custom `PartyEditorConfig`
 * draft updater) and returns `{ [partyEditorConfigKey]: nextPartyEditor }` suitable for direct
 * use with `useBattleStore.getState().update(changes)` (which shallow-merges changes via
 * `updateEntry`).
 */
export function updateConfigConditionalBattle(
  config: FgaConfig,
  nextPlanOrUpdater:
    | ConditionalBattlePlan
    | null
    | ((draft: PartyEditorConfig) => void),
): FgaConfig {
  if (nextPlanOrUpdater === null && !(partyEditorConfigKey in config)) {
    return {};
  }

  const supportSlot = resolveSupportSlot(config);
  const updated = editPartyEditorConfig(
    config,
    (draft) => {
      if (typeof nextPlanOrUpdater === 'function') {
        nextPlanOrUpdater(draft);
      } else if (nextPlanOrUpdater === null) {
        draft.conditionalBattle = null;
      } else {
        draft.conditionalBattle = structuredClone(nextPlanOrUpdater);
      }
    },
    { supportSlot, pruneIfDefault: false },
  );

  return { [partyEditorConfigKey]: updated[partyEditorConfigKey] };
}

function buildStarterBranchInstruction(
  firstBranchActions?: ConditionalInstruction[],
  idPrefix?: string,
): ConditionalBranchInstruction {
  const b1 = createDefaultBranchTarget('分支 1', idPrefix ? `${idPrefix}-b1` : undefined);
  b1.actions =
    firstBranchActions && firstBranchActions.length > 0
      ? firstBranchActions
      : [createDefaultInstruction('pickCards', idPrefix ? `${idPrefix}-pick` : undefined)];
  const b2 = createDefaultBranchTarget('分支 2', idPrefix ? `${idPrefix}-b2` : undefined);
  return {
    id: idPrefix ? `${idPrefix}-branch` : nextConditionalId('branch'),
    type: 'branch',
    branches: [b1, b2],
    routes: [createDefaultBranchRoute(b1.id, idPrefix ? `${idPrefix}-route-1` : undefined)],
    defaultBranchId: b2.id,
    onUnknown: { policy: 'pause' },
  };
}

/**
 * Creates a new `ConditionalBattlePlan` (when `plan` is `null`) or appends a conditional turn
 * block for 1-based `(wave1Based, turn1Based)` onto a cloned copy of `plan`.
 */
export function createConditionalTurnFromLinear(
  plan: ConditionalBattlePlan | null,
  wave1Based: number,
  turn1Based: number,
  actions?: readonly Action[],
  options?: LinearConversionOptions,
): { plan: ConditionalBattlePlan; turnIndex: number } {
  const wave = Number.isSafeInteger(wave1Based) && wave1Based >= 1 ? wave1Based : 1;
  const turn = Number.isSafeInteger(turn1Based) && turn1Based >= 1 ? turn1Based : 1;

  const nextPlan: ConditionalBattlePlan = plan
    ? structuredClone(plan)
    : { version: CONDITIONAL_BATTLE_VERSION, turns: [] };

  const converted =
    actions && actions.length > 0
      ? convertLinearActionsToConditionalInstructions(actions, options)
      : [];

  const turnInstructions: ConditionalInstruction[] =
    converted.length > 0
      ? converted
      : [buildStarterBranchInstruction(undefined, options?.idPrefix)];

  const turnId = options?.idPrefix
    ? `${options.idPrefix}-turn`
    : nextConditionalId(`w${wave}-t${turn}`);

  nextPlan.turns.push({
    id: turnId,
    wave,
    turn,
    actions: turnInstructions,
  });

  return {
    plan: nextPlan,
    turnIndex: nextPlan.turns.length - 1,
  };
}

/**
 * Finds or creates a conditional turn for 1-based `(wave1Based, turn1Based)`.
 * When `importActions` is provided and converts to non-empty instructions, adds a new branch
 * target + route seeded with those converted instructions (creating a `branch` instruction if
 * the turn does not have one yet).
 */
export function upsertConditionalTurn(
  plan: ConditionalBattlePlan | null,
  wave1Based: number,
  turn1Based: number,
  importActions?: readonly Action[],
  options?: LinearConversionOptions,
): UpsertConditionalTurnResult {
  const wave = Number.isSafeInteger(wave1Based) && wave1Based >= 1 ? wave1Based : 1;
  const turn = Number.isSafeInteger(turn1Based) && turn1Based >= 1 ? turn1Based : 1;

  const nextPlan: ConditionalBattlePlan = plan
    ? structuredClone(plan)
    : { version: CONDITIONAL_BATTLE_VERSION, turns: [] };

  const { instructions: converted, skippedCommandSpells } =
    importActions && importActions.length > 0
      ? convertLinearActionsWithStats(importActions, options)
      : { instructions: [], skippedCommandSpells: 0 };

  const existingIndex = nextPlan.turns.findIndex(
    (entry) => entry.wave === wave && entry.turn === turn,
  );

  if (existingIndex >= 0) {
    if (converted.length > 0) {
      const targetTurn = nextPlan.turns[existingIndex];
      const existingBranch = targetTurn.actions.find(
        (inst): inst is ConditionalBranchInstruction => inst.type === 'branch',
      );
      if (existingBranch) {
        const newTarget = createDefaultBranchTarget(
          `分支 ${existingBranch.branches.length + 1}`,
          options?.idPrefix ? `${options.idPrefix}-b` : undefined,
        );
        newTarget.actions = converted;
        existingBranch.branches.push(newTarget);
        existingBranch.routes.push(
          createDefaultBranchRoute(
            newTarget.id,
            options?.idPrefix ? `${options.idPrefix}-route` : undefined,
          ),
        );
      } else {
        targetTurn.actions.push(buildStarterBranchInstruction(converted, options?.idPrefix));
      }
    }
    return { plan: nextPlan, turnIndex: existingIndex, skippedCommandSpells };
  }

  const turnId = options?.idPrefix
    ? `${options.idPrefix}-turn`
    : nextConditionalId(`w${wave}-t${turn}`);

  nextPlan.turns.push({
    id: turnId,
    wave,
    turn,
    actions: [
      buildStarterBranchInstruction(
        converted.length > 0 ? converted : undefined,
        options?.idPrefix,
      ),
    ],
  });

  return {
    plan: nextPlan,
    turnIndex: nextPlan.turns.length - 1,
    skippedCommandSpells,
  };
}
