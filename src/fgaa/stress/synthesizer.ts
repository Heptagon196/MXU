import { buildFormationRoster, type RosterSnapshot } from '../actionRoster';
import {
  CONDITIONAL_BATTLE_VERSION,
  validateConditionalBattlePlan,
  type CardPickRule,
  type CardSlotRequirement,
  type ConditionExpr,
  type ConditionalBattlePlan,
  type ConditionalBranchInstruction,
  type ConditionalInstruction,
  type ConditionalTurnBlock,
  type MemberRef,
  type PickCardsInstruction,
} from '../conditionalBattle';
import type { Formation } from '../formation';
import type { LaplaceWorkerClient } from '../laplace/laplaceWorkerClient';
import { simulationPlan, type PlanStep } from '../simulationPlan';
import {
  evaluatePlanCapabilityStatus,
  RUNTIME_CAPABILITY_MANIFEST,
} from './capabilities';
import { stableJsonStringify } from './reportStore';
import { BatchStressRunner } from './runner';
import { generateStressScenarios, resolveServantDecksForFormation } from './sampler';
import type {
  GuardPatchCandidate,
  GuardPatchDiffEntry,
  GuardSynthesisConstraints,
  GuardSynthesisResult,
  GuardTemplateKind,
  StressFailureCluster,
  StressPlanInput,
  StressReport,
  StressScenario,
  StressTestConfig,
} from './types';

// ============================================================================
// Defaults & Public Configuration Types
// ============================================================================

export const DEFAULT_GUARD_SYNTHESIS_CONSTRAINTS: GuardSynthesisConstraints = {
  allowUnusedSkills: true,
  allowMasterShuffle: false,
  maxFollowupTurns: 0,
  p0Only: true,
  forbidNewOrderChange: true,
  maxDepth: 2,
  maxAddedSteps: 3,
};

export type SlackSkillRole = 'atk_buff' | 'np_charge' | 'card_buff' | 'shuffle' | 'generic';

export interface SlackSkillHint {
  source: 'master' | 'servant';
  /** Required when source === 'servant', e.g. 'slot-1'. */
  actorInstanceId?: string;
  skillSlot: 1 | 2 | 3;
  role: SlackSkillRole;
  /** Optional NP charge magnitude (%) if role === 'np_charge'. */
  npChargePercent?: number;
  /** Optional display label for diff / rationale. */
  label?: string;
  /** Whether this skill targets a single ally (default true for servant/np_charge, false for party atk_buff). */
  requiresAllyTarget?: boolean;
}

export interface SlackPoolSummary {
  usedServantSkills: string[];
  usedMasterSkills: Array<1 | 2 | 3>;
  unusedServantSkills: Array<{
    actorInstanceId: string;
    skillSlot: 1 | 2 | 3;
    role: SlackSkillRole;
    npChargePercent?: number;
    label: string;
    requiresAllyTarget: boolean;
  }>;
  unusedMasterSkills: Array<{
    skillSlot: 1 | 2 | 3;
    role: SlackSkillRole;
    npChargePercent?: number;
    label: string;
    requiresAllyTarget: boolean;
  }>;
  hasUnlockedCardSlots: boolean;
  hasOrderChangeInPlan: boolean;
  availableBacklineMembers: string[];
  followupBudget: number;
}

export interface RawPatchProposal {
  id: string;
  templateKind: GuardTemplateKind;
  title: string;
  rationale: string;
  addedSteps: number;
  depth: number;
  patchedPlan: ConditionalBattlePlan;
  diffEntries: GuardPatchDiffEntry[];
  /** Optional override allowing follow-up turns beyond baseline turn limit during verification. */
  extraTurnAllowance?: number;
}

export interface SynthesizeGuardOptions {
  input: StressPlanInput;
  baselineReport: StressReport;
  constraints?: Partial<GuardSynthesisConstraints>;
  /** Stress test configuration used to re-verify candidate patches. */
  stressConfig?: Partial<StressTestConfig>;
  /** Optional pre-generated scenario list for deterministic apples-to-apples re-verification. */
  scenarios?: StressScenario[];
  client?: LaplaceWorkerClient;
  /** Optional explicit hints identifying unused skill roles (atk_buff / np_charge / shuffle). */
  skillHints?: SlackSkillHint[];
  /** Optional caller-supplied raw proposals to include in BFS verification & capability gating. */
  extraProposals?: RawPatchProposal[];
  /** Optional cap on total explored candidate plans (default 24) to keep local search snappy. */
  maxExploredCandidates?: number;
  signal?: AbortSignal;
}

export function normalizeGuardConstraints(
  partial?: Partial<GuardSynthesisConstraints>,
): GuardSynthesisConstraints {
  return {
    allowUnusedSkills: partial?.allowUnusedSkills ?? DEFAULT_GUARD_SYNTHESIS_CONSTRAINTS.allowUnusedSkills,
    allowMasterShuffle: partial?.allowMasterShuffle ?? DEFAULT_GUARD_SYNTHESIS_CONSTRAINTS.allowMasterShuffle,
    maxFollowupTurns: Math.max(0, Math.floor(partial?.maxFollowupTurns ?? DEFAULT_GUARD_SYNTHESIS_CONSTRAINTS.maxFollowupTurns)),
    p0Only: partial?.p0Only ?? DEFAULT_GUARD_SYNTHESIS_CONSTRAINTS.p0Only,
    forbidNewOrderChange: partial?.forbidNewOrderChange ?? DEFAULT_GUARD_SYNTHESIS_CONSTRAINTS.forbidNewOrderChange,
    maxDepth: Math.max(1, Math.min(3, Math.floor(partial?.maxDepth ?? DEFAULT_GUARD_SYNTHESIS_CONSTRAINTS.maxDepth))),
    maxAddedSteps: Math.max(1, Math.min(8, Math.floor(partial?.maxAddedSteps ?? DEFAULT_GUARD_SYNTHESIS_CONSTRAINTS.maxAddedSteps))),
  };
}

// ============================================================================
// Linear Plan -> ConditionalBattlePlan Conversion (Non-Mutating)
// ============================================================================

/**
 * Converts a linear FGA `skillCommand` into an equivalent `ConditionalBattlePlan`
 * so the synthesizer can generate minimal incremental guard patches even for
 * purely linear farming scripts.
 */
export function linearCommandToConditionalPlan(
  skillCommand: string,
  formation: Formation,
  partySlots?: StressPlanInput['partyEditor'],
): ConditionalBattlePlan {
  const steps: PlanStep[] = skillCommand.trim() ? simulationPlan(skillCommand) : [];
  const roster = buildFormationRoster(formation, partySlots?.slots);

  const grouped = new Map<string, { wave: number; turn: number; steps: PlanStep[] }>();
  let globalTurn = 0;
  let lastKey = '';
  for (const step of steps) {
    const key = `${step.wave}:${step.turn}`;
    if (key !== lastKey) {
      globalTurn += 1;
      lastKey = key;
    }
    const existing = grouped.get(key);
    if (existing) {
      existing.steps.push(step);
    } else {
      grouped.set(key, { wave: step.wave, turn: globalTurn, steps: [step] });
    }
  }

  const turns: ConditionalTurnBlock[] = [];
  let seq = 0;
  const nextId = (prefix: string) => `${prefix}-${++seq}`;

  for (const entry of grouped.values()) {
    const actions: ConditionalInstruction[] = [];
    for (const step of entry.steps) {
      const a = step.action;
      if (a.type === 'servantSkill') {
        const idx = 'abcdefghi'.indexOf(a.skill);
        if (idx < 0) continue;
        const frontSlot = (Math.floor(idx / 3) + 1) as 1 | 2 | 3;
        const skillSlot = ((idx % 3) + 1) as 1 | 2 | 3;
        const firstTarget = a.targets[0];
        const targetRef: MemberRef | undefined =
          firstTarget && ['1', '2', '3'].includes(firstTarget)
            ? { kind: 'frontSlot', slot: Number(firstTarget) as 1 | 2 | 3 }
            : undefined;
        actions.push({
          id: nextId('lin-sk'),
          type: 'useSkill',
          actor: { kind: 'frontSlot', slot: frontSlot },
          skillSlot,
          ...(targetRef ? { target: targetRef } : {}),
        });
      } else if (a.type === 'masterSkill') {
        const idx = 'jkl'.indexOf(a.skill);
        if (idx < 0) continue;
        const skillSlot = (idx + 1) as 1 | 2 | 3;
        const targetRef: MemberRef | undefined =
          a.target && ['1', '2', '3'].includes(a.target)
            ? { kind: 'frontSlot', slot: Number(a.target) as 1 | 2 | 3 }
            : undefined;
        actions.push({
          id: nextId('lin-ms'),
          type: 'masterSkill',
          skillSlot,
          ...(targetRef ? { target: targetRef } : {}),
        });
      } else if (a.type === 'enemyTarget') {
        const enemySlot = Math.max(1, Math.min(3, Number(a.target) || 1)) as 1 | 2 | 3;
        actions.push({
          id: nextId('lin-tgt'),
          type: 'switchTarget',
          strategy: 'slot',
          enemySlot,
        });
      } else if (a.type === 'orderChange') {
        const frontIdx = Math.max(0, Math.min(2, Number(a.starting) - 1));
        const subIdx = Math.max(0, Math.min(2, Number(a.sub) - 1));
        const startMember = roster.frontline[frontIdx];
        const subMember = roster.backline[subIdx];
        actions.push({
          id: nextId('lin-oc'),
          type: 'orderChange',
          starting: startMember
            ? { kind: 'instance', instanceId: startMember.instanceId }
            : { kind: 'frontSlot', slot: (frontIdx + 1) as 1 | 2 | 3 },
          sub: subMember
            ? { kind: 'instance', instanceId: subMember.instanceId }
            : { kind: 'instance', instanceId: `slot-${4 + subIdx}` },
        });
        // Track roster swap for subsequent turns
        const tmp = roster.frontline[frontIdx];
        roster.frontline[frontIdx] = roster.backline[subIdx];
        roster.backline[subIdx] = tmp;
      } else if (a.type === 'attack') {
        const nps = a.nps
          .map((n) => Number(n) - 3)
          .filter((s): s is 1 | 2 | 3 => s === 1 || s === 2 || s === 3);
        const faceCount = Math.max(0, 3 - nps.length);
        const before = Math.max(0, Math.min(faceCount, a.cardsBeforeNP));
        const slots: CardSlotRequirement[] = [];
        for (let i = 0; i < before; i++) slots.push({ kind: 'auto' });
        for (const npSlot of nps) {
          slots.push({ kind: 'np', member: { kind: 'frontSlot', slot: npSlot } });
        }
        while (slots.length < 3) slots.push({ kind: 'auto' });
        actions.push({
          id: nextId('lin-atk'),
          type: 'pickCards',
          defaultPick:
            nps.length > 0
              ? {
                  kind: 'pick',
                  pick: {
                    slots: [slots[0], slots[1], slots[2]],
                    preferences: ['left_to_right'],
                  },
                }
              : { kind: 'standard_auto' },
        });
      }
    }

    turns.push({
      id: `turn-w${entry.wave}-t${entry.turn}`,
      wave: entry.wave,
      turn: entry.turn,
      actions,
    });
  }

  return {
    version: CONDITIONAL_BATTLE_VERSION,
    turns,
    totalWaves: Math.max(...turns.map((t) => t.wave), 3),
  };
}

// ============================================================================
// Slack Pool Scanner
// ============================================================================

function walkAllInstructions(
  plan: ConditionalBattlePlan,
  visitor: (inst: ConditionalInstruction, turn: ConditionalTurnBlock, depth: number) => void,
): void {
  const walkList = (list: readonly ConditionalInstruction[], turn: ConditionalTurnBlock, depth: number) => {
    for (const inst of list) {
      visitor(inst, turn, depth);
      if (inst.type === 'branch') {
        for (const b of inst.branches) {
          walkList(b.actions, turn, depth + 1);
        }
        if (inst.onUnknown?.actions) {
          walkList(inst.onUnknown.actions, turn, depth + 1);
        }
      } else if (inst.type === 'pickCards' && inst.onUnknown?.actions) {
        walkList(inst.onUnknown.actions, turn, depth + 1);
      } else if (inst.type === 'followUp') {
        walkList(inst.actions, turn, depth + 1);
        if (inst.fallbackActions) {
          walkList(inst.fallbackActions, turn, depth + 1);
        }
      }
    }
  };

  for (const turn of plan.turns) {
    walkList(turn.actions, turn, 0);
    for (const merge of turn.merges ?? []) {
      walkList(merge.actions, turn, 0);
    }
  }
}

function resolveMemberRefForScan(ref: MemberRef, roster: RosterSnapshot): string | null {
  if (ref.kind === 'instance') return ref.instanceId;
  if (ref.kind === 'frontSlot') return roster.frontline[ref.slot - 1]?.instanceId ?? `slot-${ref.slot}`;
  if (ref.kind === 'support') {
    const found = [...roster.frontline, ...roster.backline].find((m) => m?.isSupport);
    return found?.instanceId ?? null;
  }
  return null;
}

function inferMasterSkillRolesFromBundle(
  input: StressPlanInput,
): Map<1 | 2 | 3, { role: SlackSkillRole; label: string; requiresAllyTarget: boolean; npChargePercent?: number }> {
  const map = new Map<
    1 | 2 | 3,
    { role: SlackSkillRole; label: string; requiresAllyTarget: boolean; npChargePercent?: number }
  >();

  // Inspect bundle mysticCodes if available
  const rawMcs = input.bundle?.mysticCodes as Record<string, Record<string, unknown>> | undefined;
  const mcList = rawMcs ? Object.values(rawMcs) : [];
  const mc = mcList[0];
  const skills = Array.isArray(mc?.skills) ? (mc.skills as Array<Record<string, unknown>>) : [];

  for (let i = 0; i < 3; i++) {
    const slot = (i + 1) as 1 | 2 | 3;
    const sk = skills[i];
    const name = typeof sk?.name === 'string' && sk.name.trim() ? sk.name.trim() : `御主技能 ${slot}`;
    const detail = `${name} ${typeof sk?.detail === 'string' ? sk.detail : ''}`.toLowerCase();
    const funcs = Array.isArray(sk?.functions) ? (sk.functions as Array<Record<string, unknown>>) : [];
    const funcTypes = funcs.map((f) => String(f.funcType ?? '').toLowerCase());

    if (funcTypes.some((ft) => ft.includes('cardreset')) || /shuffle|洗牌|重新发牌/.test(detail)) {
      map.set(slot, { role: 'shuffle', label: name, requiresAllyTarget: false });
    } else if (funcTypes.some((ft) => ft.includes('gainnp')) || /np|充能|宝具威力/.test(detail)) {
      map.set(slot, { role: 'np_charge', label: name, requiresAllyTarget: true, npChargePercent: 10 });
    } else if (
      funcTypes.some((ft) => ft.includes('atk') || ft.includes('addstate')) ||
      /atk|攻击|加攻|全体攻击|威力|魔放/.test(detail)
    ) {
      map.set(slot, { role: 'atk_buff', label: name, requiresAllyTarget: false });
    } else {
      // Conservative defaults: M1 is typically ATK/Card buff, M2 utility/NP, M3 shuffle/order-change
      const fallbackRole: SlackSkillRole = slot === 1 ? 'atk_buff' : slot === 2 ? 'np_charge' : 'shuffle';
      map.set(slot, {
        role: fallbackRole,
        label: name,
        requiresAllyTarget: fallbackRole === 'np_charge',
        ...(fallbackRole === 'np_charge' ? { npChargePercent: 10 } : {}),
      });
    }
  }
  return map;
}

export function scanSlackPool(params: {
  plan: ConditionalBattlePlan;
  input: StressPlanInput;
  targetWave: number;
  targetTurn: number;
  constraints: GuardSynthesisConstraints;
  skillHints?: SlackSkillHint[];
}): SlackPoolSummary {
  const { plan, input, targetWave, targetTurn, constraints, skillHints } = params;
  const roster = buildFormationRoster(input.formation, input.partyEditor?.slots);
  const usedServantSkills = new Set<string>();
  const usedMasterSkills = new Set<1 | 2 | 3>();
  let hasOrderChangeInPlan = false;
  let hasUnlockedCardSlots = false;

  // Scan the entire plan so we never steal a skill already scheduled for a later wave (e.g. W3 NP loop)
  walkAllInstructions(plan, (inst, turn) => {
    if (inst.type === 'useSkill') {
      const actorId = resolveMemberRefForScan(inst.actor, roster);
      if (actorId) {
        usedServantSkills.add(`${actorId}:s${inst.skillSlot}`);
      }
    } else if (inst.type === 'masterSkill') {
      usedMasterSkills.add(inst.skillSlot);
    } else if (inst.type === 'orderChange') {
      hasOrderChangeInPlan = true;
      // Order change mystic code occupies Master Skill 3
      usedMasterSkills.add(3);
    } else if (inst.type === 'shuffle' && inst.skillSource === 'master') {
      usedMasterSkills.add(inst.skillSlot);
    } else if (inst.type === 'pickCards' && turn.wave === targetWave && turn.turn === targetTurn) {
      if (inst.defaultPick.kind === 'standard_auto') {
        hasUnlockedCardSlots = true;
      } else if (inst.defaultPick.kind === 'pick') {
        if (inst.defaultPick.pick.slots.some((s) => s.kind === 'auto')) {
          hasUnlockedCardSlots = true;
        }
      }
      if (inst.rules?.some((r) => r.pick.slots.some((s) => s.kind === 'auto'))) {
        hasUnlockedCardSlots = true;
      }
    }
  });

  const hintByMaster = new Map<1 | 2 | 3, SlackSkillHint>();
  const hintByServant = new Map<string, SlackSkillHint>();
  for (const h of skillHints ?? []) {
    if (h.source === 'master') {
      hintByMaster.set(h.skillSlot, h);
    } else if (h.actorInstanceId) {
      hintByServant.set(`${h.actorInstanceId}:s${h.skillSlot}`, h);
    }
  }

  const inferredMaster = inferMasterSkillRolesFromBundle(input);
  const unusedMasterSkills: SlackPoolSummary['unusedMasterSkills'] = [];
  for (const slot of [1, 2, 3] as const) {
    if (usedMasterSkills.has(slot)) continue;
    const hint = hintByMaster.get(slot);
    const inferred = inferredMaster.get(slot);
    const role: SlackSkillRole = hint?.role ?? inferred?.role ?? (slot === 1 ? 'atk_buff' : slot === 2 ? 'np_charge' : 'shuffle');
    unusedMasterSkills.push({
      skillSlot: slot,
      role,
      npChargePercent: hint?.npChargePercent ?? inferred?.npChargePercent,
      label: hint?.label ?? inferred?.label ?? `御主技能 M${slot}`,
      requiresAllyTarget: hint?.requiresAllyTarget ?? inferred?.requiresAllyTarget ?? role === 'np_charge',
    });
  }

  const unusedServantSkills: SlackPoolSummary['unusedServantSkills'] = [];
  for (let i = 0; i < roster.frontline.length; i++) {
    const member = roster.frontline[i];
    if (!member) continue;
    for (const skSlot of [1, 2, 3] as const) {
      const key = `${member.instanceId}:s${skSlot}`;
      if (usedServantSkills.has(key)) continue;
      const hint = hintByServant.get(key);
      unusedServantSkills.push({
        actorInstanceId: member.instanceId,
        skillSlot: skSlot,
        role: hint?.role ?? 'generic',
        npChargePercent: hint?.npChargePercent,
        label: hint?.label ?? `${member.instanceId} 技能 ${skSlot}`,
        requiresAllyTarget: hint?.requiresAllyTarget ?? false,
      });
    }
  }

  const availableBacklineMembers = roster.backline
    .filter((m): m is NonNullable<typeof m> => m !== null && m.isOccupied)
    .map((m) => m.instanceId);

  return {
    usedServantSkills: [...usedServantSkills],
    usedMasterSkills: [...usedMasterSkills],
    unusedServantSkills,
    unusedMasterSkills,
    hasUnlockedCardSlots,
    hasOrderChangeInPlan,
    availableBacklineMembers,
    followupBudget: constraints.maxFollowupTurns,
  };
}

// ============================================================================
// Helper Utilities for Patch Construction
// ============================================================================

function findTargetTurnIndex(plan: ConditionalBattlePlan, wave: number, turn: number): number {
  const exact = plan.turns.findIndex((t) => t.wave === wave && t.turn === turn);
  if (exact >= 0) return exact;
  const byWave = plan.turns.findIndex((t) => t.wave === wave);
  if (byWave >= 0) return byWave;
  return plan.turns.length > 0 ? Math.min(plan.turns.length - 1, Math.max(0, turn - 1)) : -1;
}

function findPrimaryPickCardsInTurn(turn: ConditionalTurnBlock): {
  location: 'actions' | 'merge';
  mergeIndex?: number;
  actionIndex: number;
  instruction: PickCardsInstruction;
} | null {
  for (let i = turn.actions.length - 1; i >= 0; i--) {
    const inst = turn.actions[i];
    if (inst.type === 'pickCards') {
      return { location: 'actions', actionIndex: i, instruction: inst };
    }
  }
  const merges = turn.merges ?? [];
  for (let mi = merges.length - 1; mi >= 0; mi--) {
    const acts = merges[mi].actions;
    for (let i = acts.length - 1; i >= 0; i--) {
      const inst = acts[i];
      if (inst.type === 'pickCards') {
        return { location: 'merge', mergeIndex: mi, actionIndex: i, instruction: inst };
      }
    }
  }
  return null;
}

function inferAttackerRef(turn: ConditionalTurnBlock): MemberRef {
  const found = findPrimaryPickCardsInTurn(turn);
  if (found) {
    const pc = found.instruction;
    if (pc.defaultPick.kind === 'pick') {
      const npSlot = pc.defaultPick.pick.slots.find((s) => s.kind === 'np' && s.member);
      if (npSlot?.member) return structuredClone(npSlot.member);
    }
    for (const r of pc.rules ?? []) {
      const npSlot = r.pick.slots.find((s) => s.kind === 'np' && s.member);
      if (npSlot?.member) return structuredClone(npSlot.member);
    }
  }
  return { kind: 'frontSlot', slot: 1 };
}

function insertBeforePickCards(
  turn: ConditionalTurnBlock,
  instructions: ConditionalInstruction[],
): { insertIndex: number } {
  const pcIdx = turn.actions.findIndex((a) => a.type === 'pickCards');
  if (pcIdx >= 0) {
    turn.actions.splice(pcIdx, 0, ...instructions);
    return { insertIndex: pcIdx };
  }
  // If pickCards lives inside a merge, insert before the branch leading to it or at end of actions
  const branchIdx = turn.actions.findIndex((a) => a.type === 'branch');
  if (branchIdx >= 0) {
    turn.actions.splice(branchIdx, 0, ...instructions);
    return { insertIndex: branchIdx };
  }
  const idx = turn.actions.length;
  turn.actions.push(...instructions);
  return { insertIndex: idx };
}

function collectPlanDepth(plan: ConditionalBattlePlan): number {
  let maxD = 0;
  walkAllInstructions(plan, (inst, _turn, depth) => {
    if (inst.type === 'branch') {
      if (depth + 1 > maxD) maxD = depth + 1;
    }
  });
  return maxD;
}

// ============================================================================
// Template Generators
// ============================================================================

function generateProposalsForCluster(params: {
  basePlan: ConditionalBattlePlan;
  cluster: StressFailureCluster;
  slack: SlackPoolSummary;
  constraints: GuardSynthesisConstraints;
  input: StressPlanInput;
  parentDepth: number;
  parentAddedSteps: number;
  parentDiffs: GuardPatchDiffEntry[];
  seqStart: number;
}): RawPatchProposal[] {
  const {
    basePlan,
    cluster,
    slack,
    constraints,
    input,
    parentDepth,
    parentAddedSteps,
    parentDiffs,
  } = params;

  const proposals: RawPatchProposal[] = [];
  let seq = params.seqStart;
  const uid = (tag: string) => `guard_${tag}_${++seq}`;

  const turnIdx = findTargetTurnIndex(basePlan, cluster.wave, cluster.turn);
  if (turnIdx < 0) return proposals;

  const targetTurn = basePlan.turns[turnIdx];
  const attackerRef = inferAttackerRef(targetTurn);
  const roster = buildFormationRoster(input.formation, input.partyEditor?.slots);
  const remainingStepBudget = constraints.maxAddedSteps - parentAddedSteps;
  if (remainingStepBudget <= 0) return proposals;

  // --------------------------------------------------------------------------
  // Template 1: GuardNpTopUp (for np_shortfall)
  // --------------------------------------------------------------------------
  if (cluster.category === 'np_shortfall' && constraints.allowUnusedSkills && remainingStepBudget >= 1) {
    // 1a. Unused Master NP charge skills first, then generic unused master skills (slots 1, 2)
    const masterCandidates = slack.unusedMasterSkills
      .filter((m) => m.role === 'np_charge' || m.role === 'generic' || m.skillSlot !== 3)
      .sort((a, b) => (a.role === 'np_charge' ? 0 : 1) - (b.role === 'np_charge' ? 0 : 1));

    for (const ms of masterCandidates.slice(0, 2)) {
      const patched = structuredClone(basePlan);
      const t = patched.turns[turnIdx];
      const skillInst: ConditionalInstruction = {
        id: uid(`np_ms${ms.skillSlot}`),
        type: 'masterSkill',
        skillSlot: ms.skillSlot,
        ...(ms.requiresAllyTarget ? { target: structuredClone(attackerRef) } : {}),
        onUnavailable: 'skip_if_confirmed_unavailable',
        handEffects: ['np_usable'],
      };
      const { insertIndex } = insertBeforePickCards(t, [skillInst]);
      const diff: GuardPatchDiffEntry = {
        op: 'add',
        path: `turns[${turnIdx}].actions[${insertIndex}]`,
        wave: t.wave,
        turn: t.turn,
        summary: `W${t.wave}T${t.turn} 补开闲置${ms.label}补充 NP 缺口`,
        after: skillInst,
      };
      proposals.push({
        id: uid(`np_topup_m${ms.skillSlot}`),
        templateKind: 'GuardNpTopUp',
        title: `W${t.wave} 按需补开 ${ms.label} 补足 NP`,
        rationale: `针对 W${t.wave}T${t.turn} NP 缺口（差 ${cluster.worstDeficit.value.toFixed(1)}%），在出卡前插入闲置${ms.label}补足宝具充能，不占用后续波次技能。`,
        addedSteps: parentAddedSteps + 1,
        depth: parentDepth + 1,
        patchedPlan: patched,
        diffEntries: [...parentDiffs, diff],
      });
    }

    // 1b. Unused Servant skills (prioritize explicitly hinted np_charge skills, then frontline support skills)
    const servantCandidates = [...slack.unusedServantSkills]
      .sort((a, b) => {
        const score = (s: typeof a) => (s.role === 'np_charge' ? 0 : s.role === 'generic' ? 1 : 2);
        return score(a) - score(b);
      })
      .slice(0, 3);

    for (const sv of servantCandidates) {
      const patched = structuredClone(basePlan);
      const t = patched.turns[turnIdx];
      const skillInst: ConditionalInstruction = {
        id: uid(`np_sv_${sv.actorInstanceId}_s${sv.skillSlot}`),
        type: 'useSkill',
        actor: { kind: 'instance', instanceId: sv.actorInstanceId },
        skillSlot: sv.skillSlot,
        ...(sv.requiresAllyTarget ? { target: structuredClone(attackerRef) } : {}),
        onUnavailable: 'skip_if_confirmed_unavailable',
        handEffects: ['np_usable'],
      };
      const { insertIndex } = insertBeforePickCards(t, [skillInst]);
      const diff: GuardPatchDiffEntry = {
        op: 'add',
        path: `turns[${turnIdx}].actions[${insertIndex}]`,
        wave: t.wave,
        turn: t.turn,
        summary: `W${t.wave}T${t.turn} 补开闲置技能 ${sv.label} 补足 NP`,
        after: skillInst,
      };
      proposals.push({
        id: uid(`np_topup_${sv.actorInstanceId}_s${sv.skillSlot}`),
        templateKind: 'GuardNpTopUp',
        title: `W${t.wave} 补开 ${sv.label} 补足 NP`,
        rationale: `针对 W${t.wave}T${t.turn} NP 缺口（差 ${cluster.worstDeficit.value.toFixed(1)}%），插入闲置从者技能 ${sv.label} 补足宝具充能。`,
        addedSteps: parentAddedSteps + 1,
        depth: parentDepth + 1,
        patchedPlan: patched,
        diffEntries: [...parentDiffs, diff],
      });
    }
  }

  // --------------------------------------------------------------------------
  // Template 2: GuardCardOrder (for damage_shortfall)
  // --------------------------------------------------------------------------
  if (cluster.category === 'damage_shortfall') {
    // 2a. Inject unused ATK/Card buff Master Skill or Servant Skill
    if (constraints.allowUnusedSkills && remainingStepBudget >= 1) {
      const atkMasterSkills = slack.unusedMasterSkills
        .filter((m) => m.role === 'atk_buff' || m.role === 'card_buff' || m.skillSlot === 1)
        .sort((a, b) => (a.role === 'atk_buff' ? 0 : 1) - (b.role === 'atk_buff' ? 0 : 1));

      for (const ms of atkMasterSkills.slice(0, 2)) {
        const patched = structuredClone(basePlan);
        const t = patched.turns[turnIdx];
        const skillInst: ConditionalInstruction = {
          id: uid(`dmg_ms${ms.skillSlot}`),
          type: 'masterSkill',
          skillSlot: ms.skillSlot,
          ...(ms.requiresAllyTarget ? { target: structuredClone(attackerRef) } : {}),
          onUnavailable: 'skip_if_confirmed_unavailable',
          handEffects: [],
        };
        const { insertIndex } = insertBeforePickCards(t, [skillInst]);
        const diff: GuardPatchDiffEntry = {
          op: 'add',
          path: `turns[${turnIdx}].actions[${insertIndex}]`,
          wave: t.wave,
          turn: t.turn,
          summary: `W${t.wave}T${t.turn} 补开闲置${ms.label}提升低乱数伤害`,
          after: skillInst,
        };
        proposals.push({
          id: uid(`guard_atk_m${ms.skillSlot}`),
          templateKind: 'GuardCardOrder',
          title: `W${t.wave} 补开闲置${ms.label}补齐伤害缺口`,
          rationale: `W${t.wave} 0.90 乱数差 ${Math.round(cluster.worstDeficit.value).toLocaleString()} HP；在 W${t.wave} 出卡前补开闲置${ms.label}，不影响后续波次技能与 NP 循环。`,
          addedSteps: parentAddedSteps + 1,
          depth: parentDepth + 1,
          patchedPlan: patched,
          diffEntries: [...parentDiffs, diff],
        });

        // Also generate a P2-conditioned enemy_resource.hp variant so the capability gate
        // explicitly validates/labels/filters sim-only enemy-HP predicates per P4-1b spec.
        if (remainingStepBudget >= 2 && parentDepth + 1 <= constraints.maxDepth) {
          const p2Patched = structuredClone(basePlan);
          const pt = p2Patched.turns[turnIdx];
          const p2BranchId = uid('p2_hp_branch');
          const p2SkillInst: ConditionalInstruction = {
            id: uid(`p2_ms${ms.skillSlot}`),
            type: 'masterSkill',
            skillSlot: ms.skillSlot,
            ...(ms.requiresAllyTarget ? { target: structuredClone(attackerRef) } : {}),
            onUnavailable: 'skip_if_confirmed_unavailable',
            handEffects: [],
          };
          const p2Branch: ConditionalBranchInstruction = {
            id: p2BranchId,
            type: 'branch',
            onUnknown: {
              policy: 'fallback',
              actions: [structuredClone(p2SkillInst)],
            },
            branches: [
              {
                id: `${p2BranchId}_buff`,
                label: '敌方高血量时补开御主加攻',
                actions: [p2SkillInst],
              },
            ],
            routes: [
              {
                id: `${p2BranchId}_r1`,
                when: {
                  kind: 'atomic',
                  subject: 'enemy_resource',
                  attribute: 'hp',
                  op: 'gte',
                  value: Math.max(1, Math.round(cluster.worstDeficit.value)),
                },
                targetBranchId: `${p2BranchId}_buff`,
              },
            ],
            defaultBranchId: null,
          };
          const { insertIndex: p2Idx } = insertBeforePickCards(pt, [p2Branch]);
          proposals.push({
            id: uid(`guard_p2_hp_m${ms.skillSlot}`),
            templateKind: 'GuardCardOrder',
            title: `W${pt.wave} 按敌方精确 HP 条件补开${ms.label}（仅模拟可行）`,
            rationale: `依赖 P2 观测条件 enemy_resource.hp（精确读取敌方数值 HP），当前实战执行器不支持，仅供模拟参考。`,
            addedSteps: parentAddedSteps + 2,
            depth: parentDepth + 1,
            patchedPlan: p2Patched,
            diffEntries: [
              ...parentDiffs,
              {
                op: 'add',
                path: `turns[${turnIdx}].actions[${p2Idx}]`,
                wave: pt.wave,
                turn: pt.turn,
                summary: `W${pt.wave}T${pt.turn} 插入 P2 敌方 HP 条件分支补开${ms.label}`,
                after: p2Branch,
              },
            ],
          });
        }
      }

      const atkServantSkills = slack.unusedServantSkills
        .filter((s) => s.role === 'atk_buff' || s.role === 'card_buff' || s.role === 'generic')
        .sort((a, b) => {
          const rank = (r: SlackSkillRole) => (r === 'atk_buff' ? 0 : r === 'card_buff' ? 1 : 2);
          return rank(a.role) - rank(b.role);
        })
        .slice(0, 2);

      for (const sv of atkServantSkills) {
        const patched = structuredClone(basePlan);
        const t = patched.turns[turnIdx];
        const skillInst: ConditionalInstruction = {
          id: uid(`dmg_sv_${sv.actorInstanceId}_s${sv.skillSlot}`),
          type: 'useSkill',
          actor: { kind: 'instance', instanceId: sv.actorInstanceId },
          skillSlot: sv.skillSlot,
          ...(sv.requiresAllyTarget ? { target: structuredClone(attackerRef) } : {}),
          onUnavailable: 'skip_if_confirmed_unavailable',
          handEffects: [],
        };
        const { insertIndex } = insertBeforePickCards(t, [skillInst]);
        const diff: GuardPatchDiffEntry = {
          op: 'add',
          path: `turns[${turnIdx}].actions[${insertIndex}]`,
          wave: t.wave,
          turn: t.turn,
          summary: `W${t.wave}T${t.turn} 补开闲置技能 ${sv.label} 提升伤害`,
          after: skillInst,
        };
        proposals.push({
          id: uid(`guard_atk_sv_${sv.actorInstanceId}_s${sv.skillSlot}`),
          templateKind: 'GuardCardOrder',
          title: `W${t.wave} 补开闲置技能 ${sv.label}`,
          rationale: `W${t.wave} 差 ${Math.round(cluster.worstDeficit.value).toLocaleString()} HP；补开未使用的 ${sv.label} 提升该波次低乱数输出。`,
          addedSteps: parentAddedSteps + 1,
          depth: parentDepth + 1,
          patchedPlan: patched,
          diffEntries: [...parentDiffs, diff],
        });
      }
    }

    // 2b. Lock high-multiplier Buster / attacker face cards in unlocked pickCards slots (PlayExact)
    const foundPick = findPrimaryPickCardsInTurn(targetTurn);
    if (foundPick && remainingStepBudget >= 1) {
      const patched = structuredClone(basePlan);
      const t = patched.turns[turnIdx];
      const targetPick =
        foundPick.location === 'actions'
          ? (t.actions[foundPick.actionIndex] as PickCardsInstruction)
          : (t.merges![foundPick.mergeIndex!].actions[foundPick.actionIndex] as PickCardsInstruction);

      const beforePick = structuredClone(targetPick);
      const baseSlots: [CardSlotRequirement, CardSlotRequirement, CardSlotRequirement] =
        targetPick.defaultPick.kind === 'pick'
          ? structuredClone(targetPick.defaultPick.pick.slots)
          : [{ kind: 'auto' }, { kind: 'auto' }, { kind: 'auto' }];

      const npSlots = baseSlots.filter((s) => s.kind === 'np');
      const faceNeed = 3 - npSlots.length;
      if (faceNeed > 0) {
        const buildSlotsWithFace = (
          faceReq: CardSlotRequirement,
          secondFaceReq: CardSlotRequirement,
        ): [CardSlotRequirement, CardSlotRequirement, CardSlotRequirement] => {
          const out: CardSlotRequirement[] = [...npSlots];
          if (out.length < 3) out.push(faceReq);
          if (out.length < 3) out.push(secondFaceReq);
          while (out.length < 3) out.push({ kind: 'auto' });
          // Place Buster first when no NP occupies slot 0 for Buster-first bonus, or keep NP first then Buster/Arts follow-up
          return [out[0], out[1], out[2]];
        };

        const busterAttackerRule: CardPickRule = {
          id: uid('lock_attacker_buster'),
          label: '锁定输出红卡补刀',
          when: {
            kind: 'atomic',
            subject: 'command_cards',
            attribute: 'buster',
            member: structuredClone(attackerRef),
            op: 'gte',
            value: 1,
          },
          pick: {
            slots: buildSlotsWithFace(
              { kind: 'face', member: structuredClone(attackerRef), colors: ['buster'] },
              { kind: 'auto' },
            ),
            preferences: ['buster', 'effective', 'crit', 'left_to_right'],
            chainGoal: 'brave_chain',
          },
          onUnmatched: 'fallthrough',
        };

        const anyBusterRule: CardPickRule = {
          id: uid('lock_any_buster'),
          label: '锁定高倍率红卡补刀',
          when: {
            kind: 'atomic',
            subject: 'command_cards',
            attribute: 'buster',
            op: 'gte',
            value: 1,
          },
          pick: {
            slots: buildSlotsWithFace(
              { kind: 'face', colors: ['buster'] },
              { kind: 'auto' },
            ),
            preferences: ['buster', 'effective', 'crit', 'left_to_right'],
          },
          onUnmatched: 'fallthrough',
        };

        const existingRules = targetPick.rules ? structuredClone(targetPick.rules) : [];
        targetPick.rules = [busterAttackerRule, anyBusterRule, ...existingRules];
        const pathStr =
          foundPick.location === 'actions'
            ? `turns[${turnIdx}].actions[${foundPick.actionIndex}]`
            : `turns[${turnIdx}].merges[${foundPick.mergeIndex}].actions[${foundPick.actionIndex}]`;
        const diff: GuardPatchDiffEntry = {
          op: 'replace',
          path: pathStr,
          wave: t.wave,
          turn: t.turn,
          summary: `W${t.wave}T${t.turn} 锁定输出红卡 / 任意高倍率红卡优先出卡`,
          before: beforePick,
          after: structuredClone(targetPick),
        };
        proposals.push({
          id: uid('guard_card_order_buster'),
          templateKind: 'GuardCardOrder',
          title: `W${t.wave} 按需锁定输出红卡补伤害`,
          rationale: `W${t.wave} 低乱数差 ${Math.round(cluster.worstDeficit.value).toLocaleString()} HP；将自动补位升级为优先锁定输出红卡/高倍率红卡（纯 P0 观测）。`,
          addedSteps: parentAddedSteps + 1,
          depth: parentDepth + 1,
          patchedPlan: patched,
          diffEntries: [...parentDiffs, diff],
        });
      }
    }
  }

  // --------------------------------------------------------------------------
  // Template 3: GuardShuffleOnMiss (for card_condition_miss; requires allowMasterShuffle)
  // --------------------------------------------------------------------------
  if (
    cluster.category === 'card_condition_miss' &&
    constraints.allowMasterShuffle &&
    remainingStepBudget >= 1
  ) {
    const shuffleMaster =
      slack.unusedMasterSkills.find((m) => m.role === 'shuffle') ??
      slack.unusedMasterSkills.find((m) => m.skillSlot === 3) ??
      slack.unusedMasterSkills[0];

    if (shuffleMaster) {
      const patched = structuredClone(basePlan);
      const t = patched.turns[turnIdx];
      const foundPick = findPrimaryPickCardsInTurn(t);
      const firstRuleWhen = foundPick?.instruction.rules?.[0]?.when;

      // Build a bounded master shuffle guard before re-evaluating the card condition
      const shuffleInst: ConditionalInstruction = {
        id: uid('master_shuffle'),
        type: 'shuffle',
        skillSource: 'master',
        skillSlot: shuffleMaster.skillSlot,
        maxPerBattle: 1,
        maxPerWave: 1,
      };

      const missCondition: ConditionExpr = firstRuleWhen
        ? { kind: 'not', item: structuredClone(firstRuleWhen) }
        : {
            kind: 'atomic',
            subject: 'command_cards',
            attribute: 'usable',
            member: structuredClone(attackerRef),
            op: 'lt',
            value: 2,
          };

      const branchId = uid('shuffle_guard_branch');
      const guardBranch: ConditionalBranchInstruction = {
        id: branchId,
        type: 'branch',
        branches: [
          {
            id: `${branchId}_do_shuffle`,
            label: '缺牌时触发御主洗牌并重读',
            actions: [shuffleInst],
          },
        ],
        routes: [
          {
            id: `${branchId}_miss`,
            when: missCondition,
            targetBranchId: `${branchId}_do_shuffle`,
          },
        ],
        defaultBranchId: null,
      };

      const { insertIndex } = insertBeforePickCards(t, [guardBranch]);
      const diff: GuardPatchDiffEntry = {
        op: 'add',
        path: `turns[${turnIdx}].actions[${insertIndex}]`,
        wave: t.wave,
        turn: t.turn,
        summary: `W${t.wave}T${t.turn} 缺核心手牌时触发上限 1 次御主洗牌并重读`,
        after: guardBranch,
      };

      proposals.push({
        id: uid('guard_shuffle_on_miss'),
        templateKind: 'GuardShuffleOnMiss',
        title: `W${t.wave} 缺牌时御主洗牌兜底（上限 1 次）`,
        rationale: `针对 W${t.wave}T${t.turn} 手牌条件未命中，在御主洗牌就绪时插入 1 次有上限洗牌并重新读牌判定。`,
        addedSteps: parentAddedSteps + 2,
        depth: parentDepth + 1,
        patchedPlan: patched,
        diffEntries: [...parentDiffs, diff],
      });
    }
  }

  // --------------------------------------------------------------------------
  // Template 4: GuardFollowupTurn (for damage_shortfall / over_turn_limit; requires maxFollowupTurns > 0)
  // --------------------------------------------------------------------------
  if (
    (cluster.category === 'damage_shortfall' || cluster.category === 'over_turn_limit') &&
    constraints.maxFollowupTurns > 0 &&
    remainingStepBudget >= 2
  ) {
    const patched = structuredClone(basePlan);
    const t = patched.turns[turnIdx];
    const followupTurnNum = t.turn + 1;
    const followupBranchId = uid(`followup_w${t.wave}_t${followupTurnNum}`);
    const followupPick: PickCardsInstruction = {
      id: uid(`followup_pick_w${t.wave}`),
      type: 'pickCards',
      rules: [
        {
          id: uid('followup_buster'),
          label: '优先高倍率红卡普攻补刀',
          when: {
            kind: 'atomic',
            subject: 'command_cards',
            attribute: 'buster',
            op: 'gte',
            value: 1,
          },
          pick: {
            slots: [{ kind: 'face', colors: ['buster'] }, { kind: 'auto' }, { kind: 'auto' }],
            preferences: ['buster', 'effective', 'crit', 'left_to_right'],
          },
          onUnmatched: 'fallthrough',
        },
      ],
      defaultPick: { kind: 'standard_auto' },
    };

    const followupBranch: ConditionalBranchInstruction = {
      id: followupBranchId,
      type: 'branch',
      branches: [
        {
          id: `${followupBranchId}_attack`,
          label: `未换波：W${t.wave} 普攻补刀 1 回合`,
          actions: [followupPick],
        },
      ],
      routes: [
        {
          id: `${followupBranchId}_still_prev`,
          when: {
            kind: 'atomic',
            subject: 'battle_progress',
            attribute: 'stillInPrevWave',
            op: 'eq',
            value: true,
          },
          targetBranchId: `${followupBranchId}_attack`,
        },
      ],
      defaultBranchId: null,
    };

    const followupTurnBlock: ConditionalTurnBlock = {
      id: uid(`turn_followup_w${t.wave}_t${followupTurnNum}`),
      wave: t.wave,
      turn: followupTurnNum,
      actions: [followupBranch],
    };

    // Preserve existing subsequent wave turns (for on-time wave clears) AND add shifted (+1T) copies
    // so if the follow-up turn fires on W, subsequent wave W+1 cleanly matches `(W+1, origTurn + 1)`!
    const prefixIds = (list: ConditionalInstruction[], pfx: string): ConditionalInstruction[] =>
      list.map((inst) => {
        const cloned = structuredClone(inst);
        cloned.id = `${pfx}_${cloned.id}`;
        if (cloned.type === 'branch') {
          cloned.branches = cloned.branches.map((b) => ({
            ...b,
            id: `${pfx}_${b.id}`,
            ...(b.convergeTo ? { convergeTo: `${pfx}_${b.convergeTo}` } : {}),
            actions: prefixIds(b.actions, pfx),
          }));
          cloned.routes = cloned.routes.map((r) => ({
            ...r,
            id: `${pfx}_${r.id}`,
            targetBranchId: `${pfx}_${r.targetBranchId}`,
          }));
          if (cloned.defaultBranchId) {
            cloned.defaultBranchId = `${pfx}_${cloned.defaultBranchId}`;
          }
          if (cloned.onUnknown?.actions) {
            cloned.onUnknown = {
              ...cloned.onUnknown,
              actions: prefixIds(cloned.onUnknown.actions, pfx),
            };
          }
        } else if (cloned.type === 'pickCards' && cloned.onUnknown?.actions) {
          cloned.onUnknown = {
            ...cloned.onUnknown,
            actions: prefixIds(cloned.onUnknown.actions, pfx),
          };
        } else if (cloned.type === 'followUp') {
          cloned.actions = prefixIds(cloned.actions, pfx);
          if (cloned.fallbackActions) {
            cloned.fallbackActions = prefixIds(cloned.fallbackActions, pfx);
          }
        }
        return cloned;
      });

    const shiftedLaterTurns: ConditionalTurnBlock[] = [];
    for (const later of basePlan.turns) {
      if (later.wave > t.wave) {
        const shiftedTurnNum = later.turn + 1;
        const alreadyExists = patched.turns.some(
          (existing) => existing.wave === later.wave && existing.turn === shiftedTurnNum,
        );
        if (!alreadyExists) {
          const pfx = `fu${seq}`;
          shiftedLaterTurns.push({
            id: `${later.id}_after_${pfx}`,
            wave: later.wave,
            turn: shiftedTurnNum,
            actions: prefixIds(later.actions, pfx),
            ...(later.merges
              ? {
                  merges: later.merges.map((m) => ({
                    ...structuredClone(m),
                    id: `${pfx}_${m.id}`,
                    ...(m.convergeTo ? { convergeTo: `${pfx}_${m.convergeTo}` } : {}),
                    actions: prefixIds(m.actions, pfx),
                  })),
                }
              : {}),
          });
        }
      }
    }

    patched.turns.splice(turnIdx + 1, 0, followupTurnBlock);
    patched.turns.push(...shiftedLaterTurns);
    const baseMax = Math.max(
      patched.maxTotalTurns ?? 0,
      ...basePlan.turns.map((tb) => tb.turn),
      3,
    );
    patched.maxTotalTurns = baseMax + constraints.maxFollowupTurns;

    const diff: GuardPatchDiffEntry = {
      op: 'add',
      path: `turns[${turnIdx + 1}]`,
      wave: t.wave,
      turn: followupTurnNum,
      summary: `W${t.wave} 未换波时插入最多 ${constraints.maxFollowupTurns} 回合普攻补刀分支（换波则直接进入下一段）`,
      after: followupTurnBlock,
    };

    proposals.push({
      id: uid(`guard_followup_w${t.wave}`),
      templateKind: 'GuardFollowupTurn',
      title: `W${t.wave} 未清波普攻补刀兜底（最多 +${constraints.maxFollowupTurns}T）`,
      rationale: `当 W${t.wave} 低乱数残血未换波时，通过 P0 条件 stillInPrevWave 触发普攻补刀 1 回合；若正常换波则零额外步骤直达下一波。`,
      addedSteps: parentAddedSteps + 2,
      depth: parentDepth + 1,
      patchedPlan: patched,
      diffEntries: [...parentDiffs, diff],
      extraTurnAllowance: constraints.maxFollowupTurns,
    });
  }

  // --------------------------------------------------------------------------
  // Template 5: GuardSkillOrderBranch (Medusa-style owner count >= 2 swap branch)
  // --------------------------------------------------------------------------
  if (
    (cluster.category === 'card_condition_miss' || cluster.category === 'damage_shortfall') &&
    !constraints.forbidNewOrderChange &&
    !slack.hasOrderChangeInPlan &&
    slack.availableBacklineMembers.length > 0 &&
    remainingStepBudget >= 2
  ) {
    const frontMembers = roster.frontline.filter((m): m is NonNullable<typeof m> => m !== null);
    const backSubId = slack.availableBacklineMembers[0];
    if (frontMembers.length >= 2 && backSubId) {
      const patched = structuredClone(basePlan);
      const t = patched.turns[turnIdx];
      const swapBranchId = uid('owner_count_swap_branch');
      const mergeId = uid('owner_count_merge');
      const existingActions = structuredClone(t.actions);

      const branches = frontMembers.map((fm, idx) => ({
        id: `${swapBranchId}_b${idx + 1}`,
        label: `手牌 ≥2 张归属 ${fm.instanceId} → 换入 ${backSubId}`,
        convergeTo: mergeId,
        actions: [
          {
            id: uid(`oc_${idx + 1}`),
            type: 'orderChange' as const,
            starting: { kind: 'instance' as const, instanceId: fm.instanceId },
            sub: { kind: 'instance' as const, instanceId: backSubId },
          },
        ],
      }));

      const routes = frontMembers.slice(0, -1).map((fm, idx) => ({
        id: `${swapBranchId}_r${idx + 1}`,
        when: {
          kind: 'atomic' as const,
          subject: 'command_cards' as const,
          attribute: 'usable',
          member: { kind: 'instance' as const, instanceId: fm.instanceId },
          op: 'gte' as const,
          value: 2,
        },
        targetBranchId: branches[idx].id,
      }));

      const swapBranch: ConditionalBranchInstruction = {
        id: swapBranchId,
        type: 'branch',
        branches,
        routes,
        defaultBranchId: branches[branches.length - 1].id,
      };

      t.actions = [swapBranch];
      t.merges = [
        ...(t.merges ?? []),
        {
          id: mergeId,
          label: '换人后汇合出卡',
          actions: existingActions,
        },
      ];

      const diff: GuardPatchDiffEntry = {
        op: 'replace',
        path: `turns[${turnIdx}].actions`,
        wave: t.wave,
        turn: t.turn,
        summary: `W${t.wave}T${t.turn} 按首手归属计数 ≥2 自动选择换人目标换入 ${backSubId}`,
        before: existingActions,
        after: [swapBranch],
      };

      proposals.push({
        id: uid('guard_skill_order_branch'),
        templateKind: 'GuardSkillOrderBranch',
        title: `W${t.wave} 按手牌归属 ≥2 分支换人（${backSubId}）`,
        rationale: `依据首手从者卡数（Count(hand, owner) >= 2）自动挑选持有 ≥2 张牌的前排与 ${backSubId} 换人，最大化换入输出的手牌覆盖率。`,
        addedSteps: parentAddedSteps + 2,
        depth: parentDepth + 1,
        patchedPlan: patched,
        diffEntries: [...parentDiffs, diff],
      });
    }
  }

  return proposals;
}

// ============================================================================
// Pareto Ranking & Capability Tier Comparator
// ============================================================================

function capabilityTierRank(tier: 'P0' | 'P1' | 'sim_only'): number {
  if (tier === 'P0') return 0;
  if (tier === 'P1') return 1;
  return 2;
}

export function rankGuardCandidates(candidates: readonly GuardPatchCandidate[]): GuardPatchCandidate[] {
  return [...candidates].sort((a, b) => {
    // 1. Live-executable candidates that improve execSafePassRate strictly outrank sim_only candidates
    const aLiveGain = a.execSafe ? a.afterExecSafePassRate - a.beforeExecSafePassRate : -1;
    const bLiveGain = b.execSafe ? b.afterExecSafePassRate - b.beforeExecSafePassRate : -1;
    if (Math.abs(bLiveGain - aLiveGain) > 1e-6) {
      return bLiveGain - aLiveGain;
    }

    // 2. Absolute live-safe pass rate (or sim pass rate when comparing two sim_only candidates)
    const aPrimaryRate = a.execSafe ? a.afterExecSafePassRate : a.afterSimPassRate;
    const bPrimaryRate = b.execSafe ? b.afterExecSafePassRate : b.afterSimPassRate;
    if (Math.abs(bPrimaryRate - aPrimaryRate) > 1e-6) {
      return bPrimaryRate - aPrimaryRate;
    }

    // 3. Sim pass rate gain tie-breaker
    const aSimGain = a.afterSimPassRate - a.beforeSimPassRate;
    const bSimGain = b.afterSimPassRate - b.beforeSimPassRate;
    if (Math.abs(bSimGain - aSimGain) > 1e-6) {
      return bSimGain - aSimGain;
    }

    // 4. Fewer added clicks / animation steps
    if (a.addedSteps !== b.addedSteps) {
      return a.addedSteps - b.addedSteps;
    }

    // 5. Observation capability tier: P0 > P1 > sim_only
    const tierDiff = capabilityTierRank(a.capabilityTier) - capabilityTierRank(b.capabilityTier);
    if (tierDiff !== 0) {
      return tierDiff;
    }

    return a.id.localeCompare(b.id);
  });
}

// ============================================================================
// BoundedBranchSynthesizer
// ============================================================================

export class BoundedBranchSynthesizer {
  async synthesize(options: SynthesizeGuardOptions): Promise<GuardSynthesisResult> {
    const startMs = Date.now();
    const constraints = normalizeGuardConstraints(options.constraints);
    const { input, baselineReport, client, signal } = options;

    // Never mutate the caller's plan!
    const basePlan: ConditionalBattlePlan = input.conditionalPlan
      ? structuredClone(input.conditionalPlan)
      : linearCommandToConditionalPlan(input.skillCommand ?? '', input.formation, input.partyEditor);

    const verifyConfig: StressTestConfig = {
      profile: options.stressConfig?.profile ?? baselineReport.profile ?? 'fast',
      rngMode: options.stressConfig?.rngMode ?? 'min_0.9',
      critPolicy: options.stressConfig?.critPolicy ?? 'guaranteed_only',
      ...(options.stressConfig?.sampleCount !== undefined
        ? { sampleCount: options.stressConfig.sampleCount }
        : {}),
      ...(options.stressConfig?.customWaveRandoms
        ? { customWaveRandoms: options.stressConfig.customWaveRandoms }
        : {}),
      ...(options.stressConfig?.targetTurnLimit !== undefined
        ? { targetTurnLimit: options.stressConfig.targetTurnLimit }
        : {}),
      seed: options.stressConfig?.seed ?? `synth:${input.planId}`,
      p0Only: constraints.p0Only,
      allowLongTask: false,
      ...(options.stressConfig?.orderChangeColorMode
        ? { orderChangeColorMode: options.stressConfig.orderChangeColorMode }
        : {}),
      ...(options.stressConfig?.starsByTurn
        ? { starsByTurn: options.stressConfig.starsByTurn }
        : {}),
    };

    const initialRoster = buildFormationRoster(input.formation, input.partyEditor?.slots);
    const servantDecks = resolveServantDecksForFormation({
      formation: input.formation,
      roster: initialRoster,
      bundle: input.bundle,
      servantDecks: input.servantDecks,
    });

    const turnsToDeal = Math.max(
      verifyConfig.targetTurnLimit ?? 0,
      basePlan.turns.length + constraints.maxFollowupTurns,
      4,
    );

    const scenarios =
      options.scenarios ??
      generateStressScenarios({
        formation: input.formation,
        partySlots: input.partyEditor?.slots,
        bundle: input.bundle,
        servantDecks,
        config: verifyConfig,
        turnsToDeal,
      });

    // Shared BatchStressRunner deduplicates identical kernel action sequences across all candidate verifications
    const sharedRunner = new BatchStressRunner();

    const maxExplored = Math.max(1, options.maxExploredCandidates ?? 24);
    const visitedPlanHashes = new Set<string>([stableJsonStringify(basePlan)]);
    const verifiedCandidates: GuardPatchCandidate[] = [];
    let filteredSimOnlyCount = 0;
    let exploredCount = 0;
    let proposalSeq = 0;

    interface BfsFrontierItem {
      plan: ConditionalBattlePlan;
      report: StressReport;
      depth: number;
      addedSteps: number;
      diffEntries: GuardPatchDiffEntry[];
    }

    const frontier: BfsFrontierItem[] = [
      {
        plan: basePlan,
        report: baselineReport,
        depth: 0,
        addedSteps: 0,
        diffEntries: [],
      },
    ];

    const evaluateProposal = async (
      proposal: RawPatchProposal,
    ): Promise<GuardPatchCandidate | null> => {
      if (signal?.aborted) {
        throw new DOMException('Cancelled', 'AbortError');
      }
      if (proposal.addedSteps > constraints.maxAddedSteps) return null;
      if (collectPlanDepth(proposal.patchedPlan) > constraints.maxDepth + 1) return null;

      // Deduplicate structurally identical candidate plans
      const planHash = stableJsonStringify(proposal.patchedPlan);
      if (visitedPlanHashes.has(planHash)) return null;
      visitedPlanHashes.add(planHash);

      // 1. Static structural & convergence validation
      const validationIssues = validateConditionalBattlePlan(
        proposal.patchedPlan,
        input.formation,
        input.partyEditor?.slots,
      );
      if (validationIssues.some((issue) => issue.severity === 'error')) {
        return null;
      }

      // 2. Runtime capability static gate (synced with Kotlin ConditionalBattleRuntime.kt)
      const capStatus = evaluatePlanCapabilityStatus(proposal.patchedPlan, {
        manifest: RUNTIME_CAPABILITY_MANIFEST,
      });
      const capabilityTier = capStatus.tier;
      const execSafe = capStatus.liveExecutable && capabilityTier !== 'sim_only';

      if (constraints.p0Only && capabilityTier !== 'P0') {
        filteredSimOnlyCount += 1;
        return null;
      }

      exploredCount += 1;

      // 3. Full-suite re-verification through BatchStressRunner (prevents W2 fix from breaking W3!)
      const effectiveTargetLimit =
        verifyConfig.targetTurnLimit !== undefined && proposal.extraTurnAllowance
          ? verifyConfig.targetTurnLimit + proposal.extraTurnAllowance
          : verifyConfig.targetTurnLimit;

      const candidateConfig: StressTestConfig = {
        ...verifyConfig,
        ...(effectiveTargetLimit !== undefined ? { targetTurnLimit: effectiveTargetLimit } : {}),
        // Allow sim-only verification to measure true simPassRate while keeping execSafe accurately gated
        p0Only: constraints.p0Only,
      };

      const verificationReport = await sharedRunner.run({
        input: {
          ...input,
          conditionalPlan: proposal.patchedPlan,
        },
        config: candidateConfig,
        scenarios,
        client,
        signal,
      });

      const afterSimPassRate = verificationReport.simPassRate;
      const afterExecSafePassRate = execSafe ? verificationReport.execSafePassRate : 0;

      const improved =
        afterSimPassRate > baselineReport.simPassRate + 1e-6 ||
        afterExecSafePassRate > baselineReport.execSafePassRate + 1e-6;

      if (!improved) {
        return null;
      }

      return {
        id: proposal.id,
        templateKind: proposal.templateKind,
        title: proposal.title,
        rationale: proposal.rationale,
        addedSteps: proposal.addedSteps,
        capabilityTier,
        execSafe,
        beforeSimPassRate: baselineReport.simPassRate,
        afterSimPassRate,
        beforeExecSafePassRate: baselineReport.execSafePassRate,
        afterExecSafePassRate,
        patchedPlan: proposal.patchedPlan,
        diffEntries: proposal.diffEntries,
        verificationReport,
      };
    };

    // First evaluate any explicit extra proposals (e.g., caller-injected or custom guard candidates)
    for (const extra of options.extraProposals ?? []) {
      if (exploredCount >= maxExplored) break;
      const verified = await evaluateProposal(extra);
      if (verified) {
        verifiedCandidates.push(verified);
      }
    }

    // Template-Guided Bounded BFS (depth <= constraints.maxDepth)
    while (frontier.length > 0 && exploredCount < maxExplored) {
      const current = frontier.shift()!;
      if (current.depth >= constraints.maxDepth) continue;
      if (current.report.failureClusters.length === 0) continue;

      // Focus on top-2 highest-probability failure clusters at each BFS level
      const topClusters = current.report.failureClusters.slice(0, 2);
      for (const cluster of topClusters) {
        if (exploredCount >= maxExplored) break;
        const slack = scanSlackPool({
          plan: current.plan,
          input,
          targetWave: cluster.wave,
          targetTurn: cluster.turn,
          constraints,
          skillHints: options.skillHints,
        });

        const proposals = generateProposalsForCluster({
          basePlan: current.plan,
          cluster,
          slack,
          constraints,
          input,
          parentDepth: current.depth,
          parentAddedSteps: current.addedSteps,
          parentDiffs: current.diffEntries,
          seqStart: proposalSeq,
        });
        proposalSeq += proposals.length + 10;

        for (const prop of proposals) {
          if (exploredCount >= maxExplored) break;
          const verified = await evaluateProposal(prop);
          if (!verified) continue;

          verifiedCandidates.push(verified);

          // If partial improvement and BFS depth/step budget remains, enqueue for multi-wave compounding fix
          if (
            verified.afterSimPassRate < 1 - 1e-6 &&
            prop.depth < constraints.maxDepth &&
            prop.addedSteps < constraints.maxAddedSteps &&
            verified.verificationReport.failureClusters.length > 0
          ) {
            frontier.push({
              plan: verified.patchedPlan,
              report: verified.verificationReport,
              depth: prop.depth,
              addedSteps: prop.addedSteps,
              diffEntries: verified.diffEntries,
            });
          }
        }
      }
    }

    const ranked = rankGuardCandidates(verifiedCandidates).slice(0, 3);

    return {
      planId: input.planId,
      createdAt: new Date().toISOString(),
      constraints,
      baselineReport,
      candidates: ranked,
      filteredSimOnlyCount,
      exploredCount,
      elapsedMs: Math.max(0, Date.now() - startMs),
    };
  }
}

export async function synthesizeGuardPatches(
  options: SynthesizeGuardOptions,
): Promise<GuardSynthesisResult> {
  const synthesizer = new BoundedBranchSynthesizer();
  return synthesizer.synthesize(options);
}
