import type {
  ConditionalBattlePlan,
  ConditionalInstruction,
  ConditionExpr,
  PickCardsInstruction,
} from '../conditionalBattle';
import type {
  PlanCapabilityStatus,
  RuntimeCapabilityEntry,
  RuntimeCapabilityManifest,
  RuntimeCapabilityTier,
  RuntimeInstructionCapability,
} from './types';

export const RUNTIME_CAPABILITY_MANIFEST_VERSION = 'fgaa-cond-v1' as const;

function cap(
  key: string,
  priority: RuntimeCapabilityTier,
  liveSupported: boolean,
  notes?: string,
): [string, RuntimeCapabilityEntry] {
  return [
    key,
    {
      key,
      priority,
      liveSupported,
      supportedIn: liveSupported
        ? (['live', 'simulation', 'manual_sample'] as const)
        : (['simulation', 'manual_sample'] as const),
      ...(notes ? { notes } : {}),
    },
  ];
}

/**
 * Versioned Runtime Capability Manifest synced 1:1 with
 * `engine/host/src/main/kotlin/io/github/fgaa/host/ConditionalBattleRuntime.kt` (`BattleCapabilityRegistry`).
 *
 * Key alignment notes:
 * - `command_cards.critCards` is P1 (liveSupported: true) matching Kotlin line 84.
 * - Non-live P1 (`skill.cooldown`, `ally_resource.*`) and all P2 keys (`enemy_resource.*`,
 *   `status_crit.*`, `simulation_only.*`) are strictly simulation/manual-only and MUST mark
 *   `execSafe = false` / `tier = 'sim_only'`.
 */
const CONDITIONS_MAP: Record<string, RuntimeCapabilityEntry> = Object.fromEntries([
  // P0 — live-supported (32 keys)
  cap('battle_progress.totalTurn', 'P0', true),
  cap('battle_progress.waveTurn', 'P0', true),
  cap('battle_progress.wave', 'P0', true),
  cap('battle_progress.totalWaves', 'P0', true),
  cap('battle_progress.justChangedWave', 'P0', true),
  cap('battle_progress.stillInPrevWave', 'P0', true),
  cap('battle_progress.followUpTurn', 'P0', true),
  cap('ally_roster.memberOnFrontline', 'P0', true),
  cap('ally_roster.slotOf', 'P0', true),
  cap('ally_roster.isSupport', 'P0', true),
  cap('ally_roster.memberAtSlot', 'P0', true),
  cap('ally_roster.orderChanged', 'P0', true),
  cap('ally_roster.backlineAvailable', 'P0', true),
  cap('command_cards.total', 'P0', true),
  cap('command_cards.usable', 'P0', true),
  cap('command_cards.buster', 'P0', true),
  cap('command_cards.arts', 'P0', true),
  cap('command_cards.quick', 'P0', true),
  cap('command_cards.nonColor', 'P0', true),
  cap('command_cards.effective', 'P0', true),
  cap('command_cards.immobilized', 'P0', true),
  cap('command_cards.sameServantChain', 'P0', true),
  cap('command_cards.colorChain', 'P0', true),
  cap('command_cards.canBraveChain', 'P0', true),
  cap('command_cards.canColorChain', 'P0', true),
  cap('np.memberNpUsable', 'P0', true),
  cap('np.usableNpCount', 'P0', true),
  cap('np.canChainOrderedNp', 'P0', true),
  cap('execution_log.groupExecuted', 'P0', true),
  cap('execution_log.lastBranchHit', 'P0', true),
  cap('execution_log.skillConfirmed', 'P0', true),
  cap('execution_log.followUpCount', 'P0', true),

  // P1 — live-supported (6 keys)
  cap('command_cards.critCards', 'P1', true, 'Aligned with Kotlin ConditionalBattleRuntime.kt (P1 live OCR)'),
  cap('skill.ready', 'P1', true),
  cap('enemy_roster.visibleCount', 'P1', true),
  cap('enemy_roster.remainingCount', 'P1', true),
  cap('enemy_roster.unspawnedCount', 'P1', true),
  cap('enemy_roster.hasDanger', 'P1', true),

  // P1 — simulation / manual sample only (4 keys)
  cap('skill.cooldown', 'P1', false, 'Exact numeric skill cooldown OCR not yet verified live'),
  cap('ally_resource.np', 'P1', false, 'Exact numeric ally NP% OCR not yet verified live'),
  cap('ally_resource.hpPercent', 'P1', false, 'Exact ally HP% OCR not yet verified live'),
  cap('ally_resource.stars', 'P1', false, 'Exact crit star count OCR not yet verified live'),

  // P2 — simulation / manual sample only (5 keys)
  cap('enemy_resource.hp', 'P2', false, 'Exact numeric enemy HP OCR unsupported in live runtime'),
  cap('enemy_resource.breakOccurred', 'P2', false, 'Break event observation unsupported in live runtime'),
  cap('status_crit.buffPresent', 'P2', false, 'Buff icon classification unsupported in live runtime'),
  cap('status_crit.cardCritRate', 'P2', false, 'Per-card numeric crit rate predicate unsupported in live runtime'),
  cap('simulation_only.damageEstimate', 'P2', false, 'Simulation-only damage projection'),
]);

const INSTRUCTIONS_MAP: Record<ConditionalInstruction['type'], RuntimeInstructionCapability> = {
  branch: { type: 'branch', priority: 'P0', liveSupported: true },
  useSkill: { type: 'useSkill', priority: 'P0', liveSupported: true },
  masterSkill: { type: 'masterSkill', priority: 'P0', liveSupported: true },
  orderChange: { type: 'orderChange', priority: 'P0', liveSupported: true },
  pickCards: { type: 'pickCards', priority: 'P0', liveSupported: true },
  callGroup: { type: 'callGroup', priority: 'P0', liveSupported: true },
  assertOrPause: { type: 'assertOrPause', priority: 'P0', liveSupported: true },
  switchTarget: { type: 'switchTarget', priority: 'P1', liveSupported: true },
  shuffle: {
    type: 'shuffle',
    priority: 'P1',
    liveSupported: true,
    notes: 'Maps to master/servant shuffle skill + mandatory hand re-read',
  },
  followUp: {
    type: 'followUp',
    priority: 'P1',
    liveSupported: true,
    notes: 'Multi-wave follow-up turn handled via BattleTurnHook',
  },
  waitState: {
    type: 'waitState',
    priority: 'P1',
    liveSupported: false,
    notes: 'Simulation/manual only; live wait-state polling not yet exposed in ConditionalNode',
  },
  waitNextTurn: {
    type: 'waitNextTurn',
    priority: 'P1',
    liveSupported: false,
    notes: 'Simulation/manual only; live wait-next-turn loop not yet exposed in ConditionalNode',
  },
};

export const RUNTIME_CAPABILITY_MANIFEST: RuntimeCapabilityManifest = {
  version: RUNTIME_CAPABILITY_MANIFEST_VERSION,
  conditions: CONDITIONS_MAP,
  instructions: INSTRUCTIONS_MAP,
  defaultLiveCapabilities: Object.values(CONDITIONS_MAP)
    .filter((entry) => entry.liveSupported)
    .map((entry) => entry.key),
};

export function lookupRuntimeCapability(
  key: string,
  manifest: RuntimeCapabilityManifest = RUNTIME_CAPABILITY_MANIFEST,
): RuntimeCapabilityEntry | null {
  return manifest.conditions[key] ?? null;
}

export function isCapabilityTierAllowed(
  status: PlanCapabilityStatus,
  p0Only = false,
): boolean {
  if (!status.liveExecutable || status.tier === 'sim_only') {
    return false;
  }
  if (p0Only && status.tier !== 'P0') {
    return false;
  }
  return true;
}

interface CollectedConditionRef {
  path: string;
  key: string;
}

function collectConditionRefs(
  expr: ConditionExpr | undefined,
  path: string,
  out: CollectedConditionRef[],
): void {
  if (!expr) return;
  if (expr.kind === 'atomic') {
    out.push({ path, key: `${expr.subject}.${expr.attribute}` });
    return;
  }
  if (expr.kind === 'all' || expr.kind === 'any') {
    expr.items.forEach((item, idx) => collectConditionRefs(item, `${path}.items[${idx}]`, out));
    return;
  }
  if (expr.kind === 'not') {
    collectConditionRefs(expr.item, `${path}.item`, out);
    return;
  }
  if (expr.kind === 'quantifier') {
    collectConditionRefs(expr.predicate, `${path}.predicate`, out);
  }
}

function inspectPickCardsCapabilities(
  inst: PickCardsInstruction,
  path: string,
  condRefs: CollectedConditionRef[],
): void {
  const inspectSelection = (
    slots: readonly { minCritRate?: number }[],
    selPath: string,
  ) => {
    slots.forEach((slot, idx) => {
      if (typeof slot.minCritRate === 'number') {
        condRefs.push({
          path: `${selPath}.slots[${idx}].minCritRate`,
          key: 'command_cards.critCards',
        });
      }
    });
  };

  inst.rules?.forEach((rule, ri) => {
    collectConditionRefs(rule.when, `${path}.rules[${ri}].when`, condRefs);
    inspectSelection(rule.pick.slots, `${path}.rules[${ri}].pick`);
  });
  if (inst.defaultPick.kind === 'pick') {
    inspectSelection(inst.defaultPick.pick.slots, `${path}.defaultPick.pick`);
  }
}

/**
 * Evaluates a `ConditionalBattlePlan` against the versioned `RuntimeCapabilityManifest`.
 * - Returns `tier: 'P0'` when all conditions & instructions are P0 live-supported (or plan is empty/linear).
 * - Returns `tier: 'P1'` when all used features are live-supported and at least one is P1.
 * - Returns `tier: 'sim_only'` and `liveExecutable: false` if any condition or instruction
 *   lacks live support (e.g. P1 non-live `ally_resource.np` or any P2 key such as `enemy_resource.hp`).
 */
export function evaluatePlanCapabilityStatus(
  plan: ConditionalBattlePlan | null | undefined,
  options?: {
    manifest?: RuntimeCapabilityManifest;
  },
): PlanCapabilityStatus {
  const manifest = options?.manifest ?? RUNTIME_CAPABILITY_MANIFEST;
  if (!plan) {
    return {
      tier: 'P0',
      liveExecutable: true,
      capabilityVersion: manifest.version,
      usedConditions: [],
      unsupportedConditions: [],
      unsupportedInstructions: [],
    };
  }

  const condRefs: CollectedConditionRef[] = [];
  const unsupportedInstructions: PlanCapabilityStatus['unsupportedInstructions'] = [];
  let sawP1 = false;
  let sawSimOnly = false;

  const walkInstructions = (list: readonly ConditionalInstruction[] | undefined, basePath: string) => {
    if (!list) return;
    list.forEach((inst, idx) => {
      const p = `${basePath}[${idx}]`;
      const instCap = manifest.instructions[inst.type];
      if (!instCap || !instCap.liveSupported) {
        sawSimOnly = true;
        unsupportedInstructions.push({
          path: p,
          instructionId: inst.id,
          type: inst.type,
          priority: instCap?.priority ?? 'P2',
        });
      } else if (instCap.priority === 'P1') {
        sawP1 = true;
      }

      if (inst.type === 'branch') {
        inst.routes.forEach((route, ri) => {
          collectConditionRefs(route.when, `${p}.routes[${ri}].when`, condRefs);
        });
        inst.branches.forEach((b, bi) => {
          walkInstructions(b.actions, `${p}.branches[${bi}].actions`);
        });
        if (inst.onUnknown?.actions) {
          walkInstructions(inst.onUnknown.actions, `${p}.onUnknown.actions`);
        }
      } else if (inst.type === 'pickCards') {
        inspectPickCardsCapabilities(inst, p, condRefs);
        if (inst.onUnknown?.actions) {
          walkInstructions(inst.onUnknown.actions, `${p}.onUnknown.actions`);
        }
      } else if (inst.type === 'followUp') {
        walkInstructions(inst.actions, `${p}.actions`);
        if (inst.fallbackActions) {
          walkInstructions(inst.fallbackActions, `${p}.fallbackActions`);
        }
      } else if (inst.type === 'assertOrPause') {
        collectConditionRefs(inst.condition, `${p}.condition`, condRefs);
      }
    });
  };

  plan.turns.forEach((turn, ti) => {
    walkInstructions(turn.actions, `turns[${ti}].actions`);
    turn.merges?.forEach((merge, mi) => {
      walkInstructions(merge.actions, `turns[${ti}].merges[${mi}].actions`);
    });
  });

  if (plan.groups) {
    for (const [groupId, group] of Object.entries(plan.groups)) {
      walkInstructions(group.actions, `groups.${groupId}.actions`);
    }
  }

  const usedConditionsSet = new Set<string>();
  const unsupportedConditions: PlanCapabilityStatus['unsupportedConditions'] = [];

  for (const ref of condRefs) {
    usedConditionsSet.add(ref.key);
    const entry = manifest.conditions[ref.key];
    if (!entry) {
      sawSimOnly = true;
      unsupportedConditions.push({ path: ref.path, key: ref.key, priority: 'unknown' });
    } else if (!entry.liveSupported) {
      sawSimOnly = true;
      unsupportedConditions.push({ path: ref.path, key: ref.key, priority: entry.priority });
    } else if (entry.priority === 'P1') {
      sawP1 = true;
    }
  }

  const tier: PlanCapabilityStatus['tier'] = sawSimOnly ? 'sim_only' : sawP1 ? 'P1' : 'P0';

  return {
    tier,
    liveExecutable: tier !== 'sim_only',
    capabilityVersion: manifest.version,
    usedConditions: [...usedConditionsSet].sort(),
    unsupportedConditions,
    unsupportedInstructions,
  };
}
