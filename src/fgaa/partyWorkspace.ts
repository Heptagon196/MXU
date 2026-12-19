import type { FgaConfig } from './battleLibrary';
import { swapFormationSlots, type Formation } from './formation';
import {
  resolveSkillPlanTimeline,
  swapSlotMeta,
  type SkillPlanTimeline,
} from './actionRoster';
import {
  calculatePartyCost,
  type PartyCatalogLookup,
  type PartyCostSummary,
} from './partyCost';
import {
  defaultSlotMeta,
  evaluatePartyEditorRuntimeGuard,
  partyEditorConfigKey,
  resolveEffectiveSupportSummary,
  validatePartySupportSlots,
  type EffectiveSupportSummary,
  type PartyEditorConfig,
  type PartyEditorRuntimeGuardResult,
} from './partyEditorConfig';
import {
  checkConditionalPlanCapabilities,
  readConditionalBattlePlan,
  validateConditionalBattlePlan,
  type CapabilityCheckResult,
  type ConditionalValidationIssue,
} from './conditionalBattle';
import { parseCommand } from './skillPlan';
import {
  checkSupportCandidateResources,
  type LocalTemplateInventory,
  type SupportResourceGateReport,
} from './supportResourceCheck';

export type WorkspaceTab = 'party' | 'turns' | 'check';
export type EquipDragSlotKind = 'normal' | 'bondEffect' | 'extra';

export type PartySwapResult =
  | { ok: true; formation: Formation; partyEditor: PartyEditorConfig }
  | {
      ok: false;
      reason:
        | 'invalid_slot_index'
        | 'bond_effect_slot_cannot_swap'
        | 'cannot_truncate_multi_candidate_ce_onto_own_slot';
    };

export interface WorkspaceCheckJump {
  tab: WorkspaceTab;
  slotIndex?: number;
  memberTab?: string;
  stepKey?: string;
}

export interface WorkspaceCheckIssue {
  category: 'blocking' | 'simulation_gap' | 'warning';
  code: string;
  detail?: string;
  jump?: WorkspaceCheckJump;
}

export interface WorkspaceCheckReport {
  cost: PartyCostSummary;
  support: EffectiveSupportSummary;
  runtimeGuard: PartyEditorRuntimeGuardResult;
  rosterTimeline: SkillPlanTimeline | null;
  skillPlanError: string | null;
  conditionalIssues: ConditionalValidationIssue[];
  liveCapabilityCheck: CapabilityCheckResult | null;
  resourceCheck: SupportResourceGateReport | null;
  blocking: WorkspaceCheckIssue[];
  simulationGaps: WorkspaceCheckIssue[];
  warnings: WorkspaceCheckIssue[];
}

/** Swaps full members (servant, CEs, growth, supportSlot, instanceId, memberType) atomically. */
export function swapPartyMembers(
  formation: Formation,
  partyEditor: PartyEditorConfig,
  from: number,
  to: number,
): PartySwapResult {
  if (from < 0 || from > 5 || to < 0 || to > 5) {
    return { ok: false, reason: 'invalid_slot_index' };
  }
  const nextFormation = swapFormationSlots(formation, from, to);
  const nextPartyEditor = structuredClone(partyEditor);
  const metas = nextPartyEditor.slots ?? defaultSlotMeta(formation.supportSlot);
  nextPartyEditor.slots = swapSlotMeta(metas, from, to);
  return { ok: true, formation: nextFormation, partyEditor: nextPartyEditor };
}

/**
 * Swaps ONLY normal Craft Essence fields (ceId, ceLv, ceLimitBreak) between two formation slots.
 * - Forbids swapping the bond-effect slot (slot 2).
 * - Refuses dropping multi-candidate support CE onto an own member slot without silent truncation.
 */
export function swapPartyCraftEssences(
  formation: Formation,
  partyEditor: PartyEditorConfig,
  from: number,
  to: number,
  options?: { fromEquipSlot?: EquipDragSlotKind; toEquipSlot?: EquipDragSlotKind },
): PartySwapResult {
  if (from < 0 || from > 5 || to < 0 || to > 5) {
    return { ok: false, reason: 'invalid_slot_index' };
  }
  const fromKind = options?.fromEquipSlot ?? 'normal';
  const toKind = options?.toEquipSlot ?? 'normal';
  if (fromKind === 'bondEffect' || toKind === 'bondEffect') {
    return { ok: false, reason: 'bond_effect_slot_cannot_swap' };
  }
  if (from === to && fromKind === toKind) {
    return {
      ok: true,
      formation: structuredClone(formation),
      partyEditor: structuredClone(partyEditor),
    };
  }

  const metas = partyEditor.slots ?? defaultSlotMeta(formation.supportSlot);
  const fromIsSupport = from === formation.supportSlot || metas[from]?.memberType !== 'own';
  const toIsSupport = to === formation.supportSlot || metas[to]?.memberType !== 'own';

  // Only inspect the active support source (never stale inactive criteria when supportSource === 'legacy').
  if (fromIsSupport !== toIsSupport) {
    const activeCriteria =
      partyEditor.supportSource === 'formation'
        ? partyEditor.formationSupportCriteria
        : partyEditor.supportSource === 'custom'
          ? partyEditor.customSupportCriteria
          : null;
    const supportKind = fromIsSupport ? fromKind : toKind;
    const candidateCount =
      supportKind === 'extra'
        ? (activeCriteria?.extraCeCandidates.length ?? 0)
        : (activeCriteria?.normalCeCandidates.length ?? 0);
    if (candidateCount > 1) {
      return { ok: false, reason: 'cannot_truncate_multi_candidate_ce_onto_own_slot' };
    }
  }

  const nextFormation = structuredClone(formation);
  const readEquip = (slotIndex: number, kind: 'normal' | 'extra') => {
    const slot = nextFormation.slots[slotIndex];
    if (kind === 'normal') {
      return { id: slot.ceId, level: slot.ceLv, limitBreak: slot.ceLimitBreak };
    }
    const eq = slot.rewardEquip;
    return { id: eq?.id ?? null, level: eq?.level ?? null, limitBreak: eq?.limitBreak ?? null };
  };
  const writeEquip = (
    slotIndex: number,
    kind: 'normal' | 'extra',
    value: { id: number | null; level: number | null; limitBreak: boolean | null },
  ) => {
    const slot = nextFormation.slots[slotIndex];
    if (kind === 'normal') {
      slot.ceId = value.id;
      slot.ceLv = value.level;
      slot.ceLimitBreak = value.limitBreak;
    } else {
      slot.rewardEquip = value.id === null ? null : { id: value.id, level: value.level, limitBreak: value.limitBreak };
    }
  };
  const fromVal = readEquip(from, fromKind);
  const toVal = readEquip(to, toKind);
  writeEquip(from, fromKind, toVal);
  writeEquip(to, toKind, fromVal);
  return {
    ok: true,
    formation: nextFormation,
    partyEditor: structuredClone(partyEditor),
  };
}

/** Builds a unified Check & Review report across COST, support, roster timeline, and conditional battle plan. */
export function buildWorkspaceCheckReport({
  formation,
  partyEditor,
  legacyConfig,
  catalog,
  templateInventory = null,
}: {
  formation: Formation;
  partyEditor: PartyEditorConfig;
  legacyConfig?: FgaConfig;
  catalog: PartyCatalogLookup;
  templateInventory?: LocalTemplateInventory | null;
}): WorkspaceCheckReport {
  const metas = partyEditor.slots ?? defaultSlotMeta(formation.supportSlot);
  const cost = calculatePartyCost(
    formation,
    catalog,
    partyEditor.costLimit ?? null,
    metas.map((m) => m.memberType),
  );
  const mergedConfig: FgaConfig = {
    ...(legacyConfig ?? {}),
    [partyEditorConfigKey]: partyEditor,
  };
  const support = resolveEffectiveSupportSummary(mergedConfig, partyEditor, formation);
  const supportSlotIssues = validatePartySupportSlots(formation, partyEditor);
  const runtimeGuard = evaluatePartyEditorRuntimeGuard(mergedConfig, formation);

  let rosterTimeline: SkillPlanTimeline | null = null;
  let skillPlanError: string | null = null;
  const cmd = String(legacyConfig?.autoskill_cmd ?? '');
  try {
    const plan = parseCommand(cmd);
    rosterTimeline = resolveSkillPlanTimeline(formation, plan, { slotMeta: metas });
  } catch (err) {
    skillPlanError = err instanceof Error ? err.message : String(err);
  }

  const conditionalState = readConditionalBattlePlan(partyEditor.conditionalBattle);
  let conditionalIssues: ConditionalValidationIssue[] = [];
  let liveCapabilityCheck: CapabilityCheckResult | null = null;
  if (conditionalState.kind === 'ready') {
    conditionalIssues = validateConditionalBattlePlan(conditionalState.value, formation, metas);
    liveCapabilityCheck = checkConditionalPlanCapabilities(conditionalState.value, 'live');
  }

  let resourceCheck: SupportResourceGateReport | null = null;
  if (templateInventory && support.activeCriteria) {
    resourceCheck = checkSupportCandidateResources(support.activeCriteria, templateInventory);
  }

  const blocking: WorkspaceCheckIssue[] = [];
  const simulationGaps: WorkspaceCheckIssue[] = [];
  const warnings: WorkspaceCheckIssue[] = [];

  if (resourceCheck && !resourceCheck.canLaunch) {
    for (const missing of resourceCheck.missingResources) {
      blocking.push({
        category: 'blocking',
        code: 'support_resource_missing',
        detail: `${missing.slot} #${missing.entityId} (${missing.status}; repair: ${missing.repairEntry})`,
        jump: { tab: 'party', slotIndex: formation.supportSlot, memberTab: 'supportFilter' },
      });
    }
  }

  // Runtime-unsupported guard
  if (runtimeGuard.blocked) {
    blocking.push({
      category: 'blocking',
      code: 'runtime_unsupported_guard',
      detail: runtimeGuard.reasons.join(', '),
      jump: { tab: 'party', slotIndex: formation.supportSlot, memberTab: 'supportFilter' },
    });
  }

  // Support slot uniqueness & extended support validation
  for (const issue of supportSlotIssues) {
    blocking.push({
      category: 'blocking',
      code: issue.code,
      detail: issue.field,
      jump: { tab: 'party', slotIndex: formation.supportSlot, memberTab: 'supportFilter' },
    });
  }
  for (const issue of support.issues) {
    const bucket = issue.severity === 'error' ? blocking : warnings;
    bucket.push({
      category: issue.severity === 'error' ? 'blocking' : 'warning',
      code: issue.code,
      detail: issue.field,
      jump: { tab: 'party', slotIndex: formation.supportSlot, memberTab: 'supportFilter' },
    });
  }

  // COST checks: over-limit is a warning (draft saveable); unknown COST is a simulation/check gap.
  if (cost.overLimit) {
    warnings.push({
      category: 'warning',
      code: 'party_cost_over_limit',
      detail: String(cost.overflowAmount),
      jump: { tab: 'party' },
    });
  }
  for (const unknown of cost.unknownSources) {
    simulationGaps.push({
      category: 'simulation_gap',
      code: `cost_unknown:${unknown.reason}`,
      detail: `slot ${unknown.slotIndex + 1} · ${unknown.kind} #${unknown.entityId}`,
      jump: {
        tab: 'party',
        slotIndex: unknown.slotIndex,
        memberTab: unknown.kind === 'servant' ? 'attributes' : 'equipment',
      },
    });
  }

  // Unspecified support servant identity is a simulation gap (simulation requires concrete instance).
  if (formation.slots[formation.supportSlot]?.svtId === null) {
    simulationGaps.push({
      category: 'simulation_gap',
      code: 'support_servant_unconfirmed_for_simulation',
      detail: `slot ${formation.supportSlot + 1}`,
      jump: { tab: 'party', slotIndex: formation.supportSlot, memberTab: 'attributes' },
    });
  }

  // Skill plan & roster conflicts
  if (skillPlanError) {
    blocking.push({
      category: 'blocking',
      code: 'invalid_skill_command',
      detail: skillPlanError,
      jump: { tab: 'turns' },
    });
  }
  if (rosterTimeline) {
    for (const conflict of rosterTimeline.conflicts) {
      blocking.push({
        category: 'blocking',
        code: conflict.code,
        detail: `W${conflict.address.wave + 1} T${conflict.address.turn + 1} #${conflict.address.actionIndex + 1}`,
        jump: {
          tab: 'turns',
          stepKey: `${conflict.address.wave}:${conflict.address.turn}:${conflict.address.actionIndex}`,
        },
      });
    }
  }

  // Conditional battle static, version, & capability checks
  if (conditionalState.kind === 'unsupported' || conditionalState.kind === 'invalid') {
    blocking.push({
      category: 'blocking',
      code: `conditional_battle_${conditionalState.kind}`,
      detail: conditionalState.kind === 'invalid' ? conditionalState.field : 'version',
      jump: { tab: 'turns' },
    });
  }
  for (const issue of conditionalIssues) {
    const bucket = issue.severity === 'error' ? blocking : warnings;
    bucket.push({
      category: issue.severity === 'error' ? 'blocking' : 'warning',
      code: issue.code,
      detail: issue.detail ? `${issue.path} (${issue.detail})` : issue.path,
      jump: { tab: 'turns' },
    });
  }
  if (liveCapabilityCheck && !liveCapabilityCheck.supported) {
    for (const cap of liveCapabilityCheck.unsupportedConditions) {
      blocking.push({
        category: 'blocking',
        code: 'live_capability_unsupported',
        detail: `${cap.capabilityKey} (${cap.priority}) @ ${cap.path}`,
        jump: { tab: 'turns' },
      });
    }
  }

  return {
    cost,
    support,
    runtimeGuard,
    rosterTimeline,
    skillPlanError,
    conditionalIssues,
    liveCapabilityCheck,
    resourceCheck,
    blocking,
    simulationGaps,
    warnings,
  };
}
